#!/usr/bin/env node
// Apple Silicon independent round-sharded native export:
// Shards multiplayer rounds across parallel Electron ANGLE+x264 workers (zero
// simulation of earlier rounds), mixes continuous browser-decoded BGM in C++
// across exact round SFX PCM slices, and stream-muxes the master MP4 + round clips.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { access, copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import ffmpeg from 'ffmpeg-static';
import { readAppearance } from './offline/appearance.mjs';
import { ensureLiveVersusExtras } from './offline/prepare-versus.mjs';
import { hostResources, macParallelPlan, positiveInteger } from './offline/render-policy.mjs';
import { buildLiveVersusMeta, readReplay, replayExtension, roundFrameCount } from './offline/replay.mjs';
import {
  audioCacheDirectory,
  defaultClientDirectory,
  electronExecutable,
  emitRenderEvent,
  engineEnvironment,
  forwardRenderEvents,
} from './offline/runtime.mjs';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const renderWorker = path.join(here, 'render.mjs');
const fastFallback = path.join(here, 'render-fast.mjs');

async function publishFile(source, target) {
  try {
    await rename(source, target);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    const staged = path.join(path.dirname(target), `.${path.basename(target)}.${randomUUID()}.partial`);
    try {
      await copyFile(source, staged, fsConstants.COPYFILE_EXCL);
      await rename(staged, target);
    } finally {
      await rm(staged, { force: true });
    }
  }
}

function splitAdtsFrames(buf) {
  const frames = [];
  let off = 0;
  while (off + 7 <= buf.length) {
    if (buf[off] !== 0xff || (buf[off + 1] & 0xf0) !== 0xf0) throw Error(`Invalid ADTS sync at byte ${off}`);
    const len = ((buf[off + 3] & 0x03) << 11) | (buf[off + 4] << 3) | ((buf[off + 5] & 0xe0) >> 5);
    if (len < 7 || off + len > buf.length) throw Error(`Truncated ADTS frame at byte ${off}`);
    frames.push(buf.subarray(off, off + len));
    off += len;
  }
  return frames;
}

function slicePcmBuffers(buffers, byteStart, byteEnd) {
  const parts = [];
  let cursor = 0;
  for (const buf of buffers) {
    const next = cursor + buf.length;
    if (next > byteStart && cursor < byteEnd) {
      const s = Math.max(0, byteStart - cursor);
      const e = Math.min(buf.length, byteEnd - cursor);
      parts.push(buf.subarray(s, e));
    }
    cursor = next;
    if (cursor >= byteEnd) break;
  }
  return parts;
}

async function encodeParallelAdts(pcmBuffers, totalSamples, sampleRate, chunkCount) {
  const totalAacFrames = Math.ceil(totalSamples / 1024);
  const chunks = totalAacFrames < 128 ? 1 : Math.min(chunkCount, Math.max(1, Math.floor(totalAacFrames / 64)));
  const perChunk = Math.ceil(totalAacFrames / chunks);

  const tasks = Array.from({ length: chunks }, async (_, c) => {
    const fStart = c * perChunk;
    const fEnd = Math.min(totalAacFrames, (c + 1) * perChunk);
    if (fStart >= fEnd) return [];
    const isFirst = c === 0;
    const isLast = fEnd >= totalAacFrames;
    const leadFrames = isFirst ? 0 : 4;
    const trailFrames = isLast ? 0 : 2;
    const sStart = (fStart - leadFrames) * 1024;
    const sEnd = isLast ? totalSamples : Math.min(totalSamples, (fEnd + trailFrames) * 1024);
    const slices = slicePcmBuffers(pcmBuffers, sStart * 8, sEnd * 8);

    const child = spawn(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      '-f', 'f32le', '-ar', String(sampleRate), '-ac', '2', '-i', 'pipe:0',
      '-c:a', 'aac', '-threads', '1', '-b:a', '192k', '-f', 'adts', 'pipe:1',
    ], { stdio: ['pipe', 'pipe', 'pipe'] });

    const outChunks = [];
    let errText = '';
    child.stdout.on('data', d => outChunks.push(d));
    child.stderr.on('data', d => { errText = (errText + d).slice(-4000); });
    const exitPromise = once(child, 'exit');

    const chunkSize = 4 * 1024 * 1024;
    for (const slice of slices) {
      for (let off = 0; off < slice.length; off += chunkSize) {
        const part = slice.subarray(off, Math.min(slice.length, off + chunkSize));
        if (!child.stdin.write(part)) await once(child.stdin, 'drain');
      }
    }
    child.stdin.end();

    const [code] = await exitPromise;
    if (code !== 0) throw Error(`Parallel AAC chunk ${c} failed (${code}): ${errText}`);
    const frames = splitAdtsFrames(Buffer.concat(outChunks));
    const dropFront = 1 + leadFrames;
    return isLast ? frames.slice(dropFront) : frames.slice(dropFront, dropFront + (fEnd - fStart));
  });

  const parts = await Promise.all(tasks);
  return Buffer.concat(parts.flat());
}

async function muxMasterFast(h264Files, aacFile, outputFile, fps, sampleRate, totalFrames) {
  const reservedMoov = Math.max(2097152, Math.ceil(totalFrames * 64 + 2097152));
  const concatInput = `concat:${h264Files.join('|')}`;
  const child = spawn(ffmpeg, [
    '-hide_banner', '-loglevel', 'warning', '-nostdin', '-y',
    '-f', 'h264', '-r', String(fps), '-i', concatInput,
    '-f', 'aac', '-i', aacFile,
    '-map', '0:v:0', '-map', '1:a:0',
    '-c:v', 'copy', '-c:a', 'copy', '-bsf:a', 'aac_adtstoasc',
    '-movie_timescale', String(sampleRate),
    '-moov_size', String(reservedMoov),
    outputFile,
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  let errors = '';
  child.stderr.on('data', d => { errors = (errors + d).slice(-4000); });
  const [code] = await once(child, 'exit');
  if (code !== 0) throw Error(`Master MP4 mux failed (${code}): ${errors}`);
  return { reservedMoov };
}

async function runFFmpegRound(videoFile, pcmBuf, outputFile, fps, sampleRate, frameCount) {
  const index = process.env.REPLAY_RESERVE_MOOV === '1'
    ? ['-moov_size', String(Math.max(1048576, Math.ceil(frameCount * 64 + 1048576)))]
    : ['-movflags', '+faststart'];
  const child = spawn(ffmpeg, [
    '-hide_banner', '-loglevel', 'warning', '-nostdin', '-y',
    '-filter_threads', '1',
    '-r', String(fps), '-i', videoFile,
    '-f', 'f32le', '-ar', String(sampleRate), '-ac', '2', '-i', 'pipe:0',
    '-map', '0:v:0', '-map', '1:a:0',
    '-c:v', 'copy', '-c:a', 'aac', '-threads', '1', '-b:a', '192k',
    '-movie_timescale', String(sampleRate), ...index, outputFile,
  ], { stdio: ['pipe', 'ignore', 'pipe'] });
  let errors = '';
  child.stderr.on('data', d => { errors = (errors + d).slice(-4000); });
  const exitPromise = once(child, 'exit');
  const chunkSize = 4 * 1024 * 1024;
  for (let off = 0; off < pcmBuf.length; off += chunkSize) {
    const part = pcmBuf.subarray(off, Math.min(pcmBuf.length, off + chunkSize));
    if (!child.stdin.write(part)) await once(child.stdin, 'drain');
  }
  child.stdin.end();
  const [code] = await exitPromise;
  if (code !== 0) throw Error(`Round MP4 mux failed (${code}): ${errors}`);
}

async function loadCachedBgmChannels(clientDirectory, songName, sampleRate, electronVersion) {
  const manifest = JSON.parse(await readFile(path.join(clientDirectory, 'manifest.json'), 'utf8'));
  const targetPath = `/res/bgm/${songName}.mp3`;
  let entry = null;
  for (const [key, val] of Object.entries(manifest.entries || {})) {
    const space = key.indexOf(' ');
    if (space > 0) {
      try {
        if (new URL(key.slice(space + 1)).pathname === targetPath) { entry = val; break; }
      } catch {}
    }
  }
  if (!entry) throw Error(`BGM asset missing from client manifest: ${targetPath}`);
  const cacheKey = `${entry.hash}-${sampleRate}-${electronVersion}-v1`;
  const metaFile = path.join(audioCacheDirectory, `${cacheKey}.json`);
  const pcmFile = path.join(audioCacheDirectory, `${cacheKey}.f32`);
  const meta = JSON.parse(await readFile(metaFile, 'utf8'));
  const pcm = await readFile(pcmFile);
  if (meta.sampleRate !== sampleRate || pcm.length !== meta.length * meta.channels * 4) {
    throw Error(`Invalid decoded BGM cache for ${songName}`);
  }
  const f32 = new Float32Array(pcm.buffer, pcm.byteOffset, pcm.length / 4);
  const left = f32.subarray(0, meta.length);
  const right = meta.channels > 1 ? f32.subarray(meta.length, meta.length * 2) : left;
  return { left, right, length: meta.length };
}

// Partition rounds into strictly contiguous ranges via exact 1D minimax DP so
// no worker ever jumps across non-adjacent rounds. When leadInWeight > 0 (standard
// replay mode), each mid-match shard simulates 1 preceding round headless so the
// previous round's winning board & debris fade out overlapping the next round's
// boards identically to the real replay viewer; the DP accounts for that lead-in
// cost and naturally prefers cutting after shorter rounds.
function partitionRoundsContiguous(roundNumbers, rounds, workerCount, leadInWeight = 0) {
  const n = rounds.length;
  const k = Math.max(1, Math.min(workerCount, n));
  const items = rounds.map((round, i) => ({
    sourceRound: roundNumbers ? roundNumbers[i] : i + 1,
    frames: roundFrameCount(round),
  }));
  const prefix = new Array(n + 1).fill(0);
  for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i] + items[i].frames;

  // dp[g][i] = min possible max effective bin cost partitioning items[0..i-1] into g contiguous bins
  const dp = Array.from({ length: k + 1 }, () => new Array(n + 1).fill(Infinity));
  const split = Array.from({ length: k + 1 }, () => new Array(n + 1).fill(0));
  dp[0][0] = 0;
  for (let g = 1; g <= k; g++) {
    for (let i = g; i <= n; i++) {
      for (let j = g - 1; j < i; j++) {
        const leadCost = (leadInWeight > 0 && j > 0) ? Math.round(items[j - 1].frames * leadInWeight) : 0;
        const cost = Math.max(dp[g - 1][j], prefix[i] - prefix[j] + leadCost);
        if (cost < dp[g][i]) {
          dp[g][i] = cost;
          split[g][i] = j;
        }
      }
    }
  }

  const bins = [];
  let cur = n;
  for (let g = k; g >= 1; g--) {
    const prev = split[g][cur];
    const slice = items.slice(prev, cur);
    const leadInRound = (leadInWeight > 0 && prev > 0) ? items[prev - 1].sourceRound : null;
    const leadInFrames = (leadInWeight > 0 && prev > 0) ? items[prev - 1].frames : 0;
    bins.push({
      rounds: slice.map(x => x.sourceRound),
      frames: prefix[cur] - prefix[prev],
      leadInRound,
      leadInFrames,
    });
    cur = prev;
  }
  bins.reverse();
  return bins;
}

function chooseHybridVtBins(bins, vtCount, vtShare) {
  const m = bins.length;
  const useVT = new Array(m).fill(false);
  if (vtCount <= 0 || m <= vtCount) return useVT;
  const total = bins.reduce((s, b) => s + b.frames, 0) || 1;
  const target = total * vtShare;

  if (vtCount === 1) {
    let bestIdx = 0;
    let bestErr = Infinity;
    for (let i = 0; i < m; i++) {
      const err = Math.abs(bins[i].frames - target);
      if (err < bestErr) { bestErr = err; bestIdx = i; }
    }
    useVT[bestIdx] = true;
    return useVT;
  }

  // vtCount === 2: both VT workers share the Media Engine pool, so total VT frames
  // determines wall time; prefer totals close to target without overshooting.
  let bestPair = [0, 1];
  let bestScore = Infinity;
  for (let i = 0; i < m; i++) {
    for (let j = i + 1; j < m; j++) {
      const sum = bins[i].frames + bins[j].frames;
      const diff = sum - target;
      const score = diff > 0 ? diff * 1.4 : -diff;
      if (score < bestScore) { bestScore = score; bestPair = [i, j]; }
    }
  }
  useVT[bestPair[0]] = true;
  useVT[bestPair[1]] = true;
  return useVT;
}

async function delegateSolo(rawArgs) {
  const child = spawn(process.execPath, [fastFallback, ...rawArgs], {
    stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    env: { ...process.env, REPLAY_MAC_SOLO: '1' },
  });
  forwardRenderEvents(child);
  const stop = sig => () => child.kill(sig);
  const onInt = stop('SIGINT'), onTerm = stop('SIGTERM');
  process.once('SIGINT', onInt); process.once('SIGTERM', onTerm);
  const [code] = await once(child, 'exit');
  process.removeListener('SIGINT', onInt); process.removeListener('SIGTERM', onTerm);
  process.exitCode = code ?? 1;
}

async function main() {
  const wallStart = performance.now();
  const rawArgs = process.argv.slice(2);
  if (rawArgs.includes('--help')) {
    console.log('Usage: npm run render-fast -- input.ttr|input.ttrm output.mp4 [options]\n\nApple Silicon parallel native export across independent round shards.');
    return;
  }
  if (process.platform !== 'darwin' || process.arch !== 'arm64') {
    throw Error('Apple Silicon parallel renderer requires macOS arm64');
  }
  for (const name of ['angle-surface', 'x264-surface-encoder', 'audio-mixer']) {
    try { await access(path.join(here, `experimental/native/${name}.node`)); }
    catch { throw Error('Native modules are missing. Run npm run prepare-native before exporting.'); }
  }

  const { values: o, positionals: p } = parseArgs({
    allowPositionals: true,
    options: {
      width: { type: 'string', default: '1920' },
      height: { type: 'string', default: '1080' },
      fps: { type: 'string', default: '60' },
      client: { type: 'string', default: defaultClientDirectory },
      appearance: { type: 'string' },
      rounds: { type: 'string' },
      round: { type: 'string' },
      duration: { type: 'string' },
      jobs: { type: 'string' },
      threads: { type: 'string' },
      'quickplay-extras': { type: 'boolean' },
      'live-versus': { type: 'boolean' },
      report: { type: 'boolean' },
      overwrite: { type: 'boolean' },
      profile: { type: 'string' },
      help: { type: 'boolean' },
    },
  });

  if (p.length < 1 || p.length > 2) throw Error('Provide a replay file and output.mp4');
  const input = path.resolve(p[0]);
  const output = path.resolve(p[1] || input.replace(replayExtension, '-offline.mp4'));
  if (!/\.mp4$/i.test(output)) throw Error('Output must be an MP4.');
  const width = positiveInteger(o.width, 'width', 3840);
  const height = positiveInteger(o.height, 'height', 2160);
  const fps = positiveInteger(o.fps, 'fps', 60);
  if (width % 2 || height % 2) throw Error('Video dimensions must be even.');

  const replayInput = await readReplay(input, o.rounds);
  const { replay, seed, rounds, sourceRounds = rounds, singleplayer, roundNumbers, sourceRoundCount = rounds.length } = replayInput;
  const resources = hostResources();
  const liveVersus = !!o['live-versus'];
  const requestedJobs = o.jobs !== undefined ? positiveInteger(o.jobs, 'jobs', 16) : null;
  const hybridEnabled = process.env.REPLAY_MAC_HYBRID !== '0';
  let hasVTAddon = false;
  if (hybridEnabled) {
    try { await access(path.join(here, 'experimental/native/vt-surface-encoder.node')); hasVTAddon = true; } catch {}
  }
  const plan = macParallelPlan(resources, { width, height, roundCount: rounds.length, liveVersus, hasVT: hasVTAddon, requestedJobs });
  const workerCount = plan.workerCount;

  // Single-player, single-round, duration preview, profile, or 1-worker runs use solo render-fast.
  if (singleplayer || rounds.length < 2 || o.duration || o.round || o.profile || workerCount < 2) {
    return delegateSolo(rawArgs);
  }

  const clientDirectory = path.resolve(o.client);
  const appearanceFile = o.appearance ? path.resolve(o.appearance) : null;
  const appearance = await readAppearance(appearanceFile);
  const reportFile = o.report ? output.replace(/\.mp4$/i, '.json') : null;
  const roundsDirectory = output.replace(/\.mp4$/i, '-rounds');
  if (!o.overwrite) {
    for (const target of [output, roundsDirectory, ...(reportFile ? [reportFile] : [])]) {
      try { await access(target); throw Error(`Output exists: ${target}. Use --overwrite.`); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }

  const leftPlayer = process.env.REPLAY_LEFT_PLAYER;
  if (leftPlayer) {
    const lb = replay.replay.leaderboard;
    if (Array.isArray(lb) && lb.length === 2 && lb.some(pl => pl?.id === leftPlayer) && lb[0].id !== leftPlayer) {
      lb.reverse();
    }
  }
  const liveVersusMeta = liveVersus ? buildLiveVersusMeta(replay, sourceRounds, roundNumbers) : null;
  let battleSong = null;
  if (liveVersus) {
    const extras = await ensureLiveVersusExtras({
      directory: clientDirectory,
      seed,
      isLeague: liveVersusMeta.isLeague,
      onProgress: event => {
        emitRenderEvent('stage', { stage: event.stage, progress: event.progress, files: event.files, bytes: event.bytes });
        console.log(event.stage);
      },
    });
    battleSong = extras.battleSong;
    if (extras.downloaded > 0) console.log(`Cached ${extras.downloaded} live versus asset(s) (${(extras.bytes / 1024 / 1024).toFixed(1)} MB).`);
  }

  await mkdir(path.dirname(output), { recursive: true });
  await mkdir(roundsDirectory, { recursive: true });
  const temp = await mkdtemp(path.join(tmpdir(), 'replay-mac-parallel-'));
  const rawDirectory = path.join(temp, 'raw');
  await mkdir(rawDirectory, { recursive: true });

  const explicitThreads = o.threads !== undefined && process.env.REPLAY_AUTO_DEFAULT_THREADS !== '1'
    ? positiveInteger(o.threads, 'threads', 32)
    : null;
  // Standard replay mode transitions overlap the outgoing winning board with the
  // incoming round's boards; include a 1-round headless lead-in on mid-match shards
  // (live-versus clears boards completely during #scoreslide so needs no lead-in).
  const leadInWeight = liveVersus ? 0 : 0.22;
  const bins = partitionRoundsContiguous(roundNumbers, rounds, workerCount, leadInWeight);
  const binUseVT = chooseHybridVtBins(bins, plan.vtCount, plan.vtShare);
  const cpuTotalFrames = bins.reduce((sum, b, i) => sum + (binUseVT[i] ? 0 : b.frames), 0) || 1;
  const maxCpuThreads = Math.min(12, Math.max(plan.maxThreadsPerBin, Math.ceil(resources.cores * 0.45)));
  const binThreads = bins.map((b, i) => binUseVT[i]
    ? 1
    : (explicitThreads ?? Math.max(2, Math.min(maxCpuThreads, Math.round((b.frames / cpuTotalFrames) * plan.threadBudget)))));
  const x264Threads = Math.max(...binThreads);
  const firstSourceRound = roundNumbers ? roundNumbers[0] : 1;

  const vtSummary = binUseVT.some(Boolean) ? ` (${binUseVT.filter(Boolean).length} HW VideoToolbox + ${binUseVT.filter(v => !v).length} CPU x264)` : '';
  console.log(`Parallel Apple Silicon export: ${bins.length} independent round worker(s)${vtSummary}, threads [${binThreads.join(',')}].`);
  emitRenderEvent('stage', { stage: `Rendering ${rounds.length} rounds across ${bins.length} workers` });

  const children = new Set();
  const domOverlayWorkers = new Set();
  let overlayDir = null;
  let cancelled = false;
  const stopAll = () => {
    cancelled = true;
    for (const w of domOverlayWorkers) {
      try { if (w.connected) w.send({ type: 'stop' }); } catch {}
      try { w.kill('SIGTERM'); } catch {}
    }
    domOverlayWorkers.clear();
    for (const child of children) {
      try { child.kill('SIGTERM'); } catch {}
    }
  };
  process.once('SIGINT', stopAll);
  process.once('SIGTERM', stopAll);

  try {
    // Launch parallel sharded Chromium DOM overlay workers at t = 0 for --live-versus so overlays finish well ahead of gameplay renderers.
    if (liveVersus) {
      overlayDir = path.join(temp, 'dom-overlays');
      await mkdir(overlayDir, { recursive: true });
      const is = width - 60, as = height - 60;
      const ds = (is / Math.max(1, as)) < 2 ? is : 2 * as;
      const cssR = (ds / 1600) * (appearance?.video?.zoom || 1);
      const domProcs = plan.domProcs;
      const domConcurrency = plan.domConcurrency;
      const overlayEntry = path.join(here, 'offline/dom-overlay-worker.cjs');
      const electronBinary = await electronExecutable();
      for (let s = 0; s < domProcs; s++) {
        const configFile = path.join(overlayDir, `config-${s}.json`);
        await writeFile(configFile, JSON.stringify({
          clientDirectory,
          outputDir: overlayDir,
          width,
          height,
          fps,
          cssR,
          meta: liveVersusMeta,
          concurrency: domConcurrency,
          backpressure: false,
          shardIndex: s,
          shardCount: domProcs,
        }));
        const worker = spawn(electronBinary, [overlayEntry, configFile], {
          env: { ...engineEnvironment(overlayEntry), REPLAY_DOM_OVERLAY_CONFIG: configFile },
          stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
          windowsHide: true,
        });
        let domErr = '';
        worker.stderr.on('data', d => { domErr = (domErr + d).slice(-4000); });
        domOverlayWorkers.add(worker);
        worker.once('exit', code => {
          domOverlayWorkers.delete(worker);
          if (!cancelled && code && code !== 0) {
            console.error(`DOM overlay worker ${s} failed (${code}): ${domErr}`);
          }
        });
      }
    }

    const baseEnv = {
      REPLAY_GL_BATCH: '1',
      REPLAY_GL_ASYNC: '1',
      REPLAY_GL_POOL: '1',
      REPLAY_GL_DEFER_FLUSH: '1',
      REPLAY_GL_SPECIALIZE: '1',
      REPLAY_FAST_YIELD: '1',
      REPLAY_NATIVE_GL_TRUSTED: '1',
      REPLAY_NATIVE_CLIENT: '1',
      REPLAY_ENCODER_QOS: '1',
      REPLAY_MAIN_INTERACTIVE: '1',
      REPLAY_GPU_QOS: 'initiated',
      REPLAY_CPU_ACTIVITY: '1',
      REPLAY_CHROMIUM_SOFTWARE: '1',
      REPLAY_CODEC_WORKER_QOS: 'initiated',
      REPLAY_DIRECT_TEXTURE: '1',
      REPLAY_FORMAT_CACHE: '1',
      REPLAY_IMPLICIT_RESOLVE: '1',
      REPLAY_PACKED_NV12: '1',
      REPLAY_GPU_BATCH: '4',
      REPLAY_SURFACES: String(plan.surfaces),
      REPLAY_AUDIO_DECODE_CACHE: '1',
      REPLAY_NATIVE_INTERLEAVE: '1',
      REPLAY_WAIT_TEXTURES: '1',
      REPLAY_RESERVE_MOOV: '1',
      REPLAY_X264_QP: '18',
      REPLAY_VT_QUALITY: '0.80',
      ...process.env,
      REPLAY_WORKER_RESULT: '1',
    };

    const completedRounds = new Map();
    const workerTasks = bins.map((bin, idx) => {
      const hasFirstRound = bin.rounds.includes(firstSourceRound);
      const workerSourceRounds = bin.leadInRound !== null ? [bin.leadInRound, ...bin.rounds] : bin.rounds;
      const workerRenderLocalIndices = bin.leadInRound !== null
        ? bin.rounds.map((_, i) => i + 2).join(',')
        : null;
      const args = [
        renderWorker, input, path.join(temp, `shard-${idx}.mp4`),
        '--engine', 'electron', '--native-webgl', '--native-encoder',
        '--export-rounds', '--deterministic',
        '--shard-mode', '--shard-sfx-only',
        ...(hasFirstRound ? ['--shard-preload-bgm'] : []),
        '--rounds', workerSourceRounds.join(','),
        ...(workerRenderLocalIndices ? ['--worker-rounds', workerRenderLocalIndices] : []),
        '--width', String(width), '--height', String(height), '--fps', String(fps),
        '--client', clientDirectory,
        '--worker-video-dir', rawDirectory,
        '--overwrite',
      ];
      if (appearanceFile) args.push('--appearance', appearanceFile);
      if (liveVersus) args.push('--live-versus', '--overlay-dir', overlayDir);

      const workerEnv = {
        ...baseEnv,
        REPLAY_X264_THREADS: String(binThreads[idx]),
        ...(binUseVT[idx] ? { REPLAY_VT_ENCODER: '1', REPLAY_PACKED_NV12: '0' } : { REPLAY_VT_ENCODER: '0' }),
      };
      const child = spawn(process.execPath, args, {
        env: workerEnv,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        windowsHide: true,
      });
      children.add(child);
      let log = '';
      const onLog = d => { log = (log + d).slice(-8000); };
      child.stdout.on('data', onLog);
      child.stderr.on('data', onLog);

      let result = null;
      child.on('message', msg => {
        if (msg?.type === 'shard-round' && msg.report) {
          const sr = msg.report.sourceRound;
          completedRounds.set(sr, msg.report);
          // Clean up large per-round scoreslide clip once its worker has finished it
          if (overlayDir) {
            const cIdx = sr - 1;
            rm(path.join(overlayDir, `scoreslide_r${cIdx}.rgba`), { force: true }).catch(() => {});
            rm(path.join(overlayDir, `scoreslide_r${cIdx}.json`), { force: true }).catch(() => {});
          }
        } else if (msg?.type === 'render-result') {
          result = msg.report;
        }
      });

      return (async () => {
        const [code] = await once(child, 'close');
        children.delete(child);
        if (code !== 0) throw Error(`Shard worker ${idx} (rounds ${bin.rounds.join(',')}) failed (${code}): ${log}`);
        if (!result) throw Error(`Shard worker ${idx} did not return a result`);
        return { bin, result };
      })();
    });

    const workerResults = await Promise.all(workerTasks);
    if (cancelled) throw Error('Render cancelled');

    // Stop shared DOM workers if still alive
    for (const w of domOverlayWorkers) {
      try { if (w.connected) w.send({ type: 'stop' }); } catch {}
      try { w.kill('SIGTERM'); } catch {}
    }
    domOverlayWorkers.clear();

    const renderDoneAt = (performance.now() - wallStart) / 1000;
    console.log(`${renderDoneAt.toFixed(2)}s: all ${rounds.length} rounds rendered; mixing continuous BGM & muxing…`);

    // Gather BGM metadata & decoded PCM buffers from Round-1 worker
    const firstWorker = workerResults.find(w => w.bin.rounds.includes(firstSourceRound));
    const bgmMeta = firstWorker?.result?.shardBgmMetadata;
    if (!bgmMeta) throw Error('Round-1 worker did not report BGM metadata');
    const sampleRate = bgmMeta.sampleRate || 48000;
    const musicVolume = bgmMeta.volume ?? 1;

    // Order all rounds in match sequence & compute exact global frame/sample offsets
    const orderedSourceRounds = roundNumbers ? [...roundNumbers] : Array.from({ length: rounds.length }, (_, i) => i + 1);
    let totalFrames = 0;
    const timeline = [];
    for (const sr of orderedSourceRounds) {
      const rep = completedRounds.get(sr);
      if (!rep) throw Error(`Missing completed shard report for round ${sr}`);
      const frameCount = rep.endFrame - rep.startFrame;
      const startFrame = totalFrames;
      totalFrames += frameCount;
      timeline.push({ sourceRound: sr, rep, startFrame, endFrame: totalFrames, frameCount });
    }
    const totalSamples = Math.round((totalFrames / fps) * sampleRate);

    // Map shard-local BGM events to exact global match timeline!
    // Main track starts at Round 1's first 'play' event and fades out at the last round's 'fadeOut' event.
    const mainSongName = liveVersus ? (battleSong || 'shiroi-hyoutan') : 'shiroi-hyoutan';
    const firstEvents = firstWorker.result.shardBgmEvents || [];
    const mainPlayEvent = firstEvents.find(ev => ev.type === 'play' && ev.song === mainSongName) || firstEvents.find(ev => ev.type === 'play');
    const mainStartSample = mainPlayEvent ? Math.max(0, Math.round(mainPlayEvent.time * sampleRate)) : 0;

    const lastSourceRound = orderedSourceRounds[orderedSourceRounds.length - 1];
    const lastEntry = timeline[timeline.length - 1];
    const lastWorker = workerResults.find(w => w.bin.rounds.includes(lastSourceRound));
    const lastWorkerEvents = lastWorker?.result?.shardBgmEvents || [];
    const lastRoundLocalStartSec = lastEntry.rep.startFrame / fps;
    const lastGlobalStartSec = lastEntry.startFrame / fps;

    // Find fadeOut of main track in last round (if any)
    const fadeEvents = lastWorkerEvents.filter(ev => ev.type === 'fadeOut' && ev.time >= lastRoundLocalStartSec - 0.05);
    const mainFade = fadeEvents[fadeEvents.length - 1] || null;
    const mainFadeStartSample = mainFade
      ? Math.round((lastGlobalStartSec + (mainFade.time - lastRoundLocalStartSec)) * sampleRate)
      : totalSamples;
    const mainFadeEndSample = mainFade
      ? Math.min(totalSamples, Math.round((lastGlobalStartSec + (mainFade.time - lastRoundLocalStartSec) + (mainFade.duration || 0.2)) * sampleRate))
      : totalSamples;

    const bgmTracks = [];
    const decodedSongs = new Map();
    async function getSong(name) {
      if (!decodedSongs.has(name)) {
        decodedSongs.set(name, await loadCachedBgmChannels(clientDirectory, name, sampleRate, bgmMeta.electronVersion));
      }
      return decodedSongs.get(name);
    }

    const mainSongInfo = bgmMeta.songs[mainSongName] || { loop: true, loopStart: 0, loopEnd: 0, normalizeDb: 0 };
    const mainDecoded = await getSong(mainSongName);
    bgmTracks.push({
      left: mainDecoded.left,
      right: mainDecoded.right,
      startSample: mainStartSample,
      fadeStartSample: mainFadeStartSample,
      fadeEndSample: mainFadeEndSample,
      loop: mainSongInfo.loop,
      loopStart: mainSongInfo.loopStart,
      loopEnd: mainSongInfo.loopEnd,
      gain: musicVolume * Math.pow(10, (-2 + (mainSongInfo.normalizeDb || 0)) / 20),
    });

    // Live versus Tetra League end song (asayake-no-taiyou / in-sorrow-and-pains)
    if (liveVersus && liveVersusMeta?.isLeague) {
      const endPlay = lastWorkerEvents.find(ev =>
        ev.type === 'play' && (ev.song === 'asayake-no-taiyou' || ev.song === 'in-sorrow-and-pains') && ev.time >= lastRoundLocalStartSec,
      );
      if (endPlay && bgmMeta.songs[endPlay.song]) {
        const endInfo = bgmMeta.songs[endPlay.song];
        const endDecoded = await getSong(endPlay.song);
        const endStartSample = Math.round((lastGlobalStartSec + (endPlay.time - lastRoundLocalStartSec)) * sampleRate);
        bgmTracks.push({
          left: endDecoded.left,
          right: endDecoded.right,
          startSample: endStartSample,
          fadeStartSample: totalSamples,
          fadeEndSample: totalSamples,
          loop: endInfo.loop,
          loopStart: endInfo.loopStart,
          loopEnd: endInfo.loopEnd,
          gain: musicVolume * Math.pow(10, (-2 + (endInfo.normalizeDb || 0)) / 20),
        });
      }
    }

    // Mix continuous BGM into each round's SFX PCM in native C++ in parallel, then run parallel ADTS AAC + stream-copy master mux + round muxes!
    const muxStart = performance.now();
    const audioMixer = require(path.join(here, 'experimental/native/audio-mixer.node'));
    const roundPcmBuffers = new Array(timeline.length);
    const h264Files = new Array(timeline.length);
    const finalRoundReports = new Array(timeline.length);
    const roundMuxTasks = [];

    await Promise.all(timeline.map(async (item, i) => {
      const sr = item.sourceRound;
      const h264Path = path.join(rawDirectory, `round-${sr}.h264`);
      const sfxPath = path.join(rawDirectory, `round-${sr}-sfx.f32`);
      h264Files[i] = h264Path;

      const globalStartSample = Math.round((item.startFrame / fps) * sampleRate);
      const globalEndSample = Math.round((item.endFrame / fps) * sampleRate);
      const expectedSamples = globalEndSample - globalStartSample;
      const expectedBytes = expectedSamples * 8;

      const sfxRaw = await readFile(sfxPath);
      const pcmBuf = Buffer.alloc(expectedBytes);
      sfxRaw.copy(pcmBuf, 0, 0, Math.min(sfxRaw.length, expectedBytes));
      const interleaved = new Float32Array(pcmBuf.buffer, pcmBuf.byteOffset, expectedSamples * 2);

      audioMixer.mixBgm({
        target: interleaved,
        globalStartSample,
        sampleRate,
        tracks: bgmTracks,
      });

      const pcmSha256 = createHash('sha256').update(pcmBuf).digest('hex');
      roundPcmBuffers[i] = pcmBuf;
      await rm(sfxPath, { force: true }).catch(() => {});

      const roundMeta = {
        round: i + 1,
        sourceRound: sr,
        startFrame: item.startFrame,
        endFrame: item.endFrame,
        fps,
        sampleRate,
        partial: !!item.rep.partial,
        pcmSha256,
        pcmMatchesMaster: true,
        path: path.join(roundsDirectory, `round-${String(sr).padStart(2, '0')}.mp4`),
        publishedSeconds: null,
      };
      finalRoundReports[i] = roundMeta;

      const stagedRound = path.join(temp, `round-${sr}.mp4`);
      roundMuxTasks.push((async () => {
        await runFFmpegRound(h264Path, pcmBuf, stagedRound, fps, sampleRate, item.frameCount);
        await publishFile(stagedRound, roundMeta.path);
        roundMeta.publishedSeconds = (performance.now() - wallStart) / 1000;
        emitRenderEvent('round', { round: sr, path: roundMeta.path, partial: roundMeta.partial });
        console.log(`Round ${sr} saved: ${roundMeta.path}`);
      })());
    }));

    const masterAudioHash = createHash('sha256');
    let totalPcmBytes = 0;
    for (const buf of roundPcmBuffers) {
      masterAudioHash.update(buf);
      totalPcmBytes += buf.length;
    }
    const masterPcmHash = masterAudioHash.digest('hex');
    const aacChunkCount = plan.aacChunks;

    const masterMuxTask = (async () => {
      const aacStart = performance.now();
      const adtsBuf = await encodeParallelAdts(roundPcmBuffers, totalSamples, sampleRate, aacChunkCount);
      const aacSeconds = (performance.now() - aacStart) / 1000;
      const aacFile = path.join(temp, 'movie.aac');
      await writeFile(aacFile, adtsBuf);
      const mStart = performance.now();
      const muxInfo = await muxMasterFast(h264Files, aacFile, path.join(temp, 'movie.mp4'), fps, sampleRate, totalFrames);
      const mp4MuxSeconds = (performance.now() - mStart) / 1000;
      return {
        pcmSha256: masterPcmHash,
        bytes: totalPcmBytes,
        frames: totalFrames,
        verified: true,
        videoCopied: true,
        parallelAacChunks: aacChunkCount,
        aacEncodeSeconds: aacSeconds,
        mp4MuxSeconds,
        reservedIndexBytes: muxInfo.reservedMoov,
        finishedSeconds: (performance.now() - muxStart) / 1000,
      };
    })();

    const [continuousResult] = await Promise.all([
      masterMuxTask,
      ...roundMuxTasks,
    ]);

    await publishFile(path.join(temp, 'movie.mp4'), output);
    const elapsedSeconds = (performance.now() - wallStart) / 1000;
    const duration = totalFrames / fps;

    const report = {
      input,
      output,
      clientVersion: firstWorker.result.clientVersion,
      networkingDisabled: true,
      width,
      height,
      fps,
      pipeline: 'parallel-mac-independent-shards-x264',
      jobs: bins.length,
      threads: x264Threads,
      deterministic: true,
      count: totalFrames,
      samples: totalSamples,
      duration,
      sampleRate,
      audioPCMHash: masterPcmHash,
      continuousMux: continuousResult,
      rounds: finalRoundReports,
      elapsedSeconds,
      renderSeconds: renderDoneAt,
      speedup: duration / elapsedSeconds,
      renderSpeedup: duration / renderDoneAt,
      workers: workerResults.map(({ bin, result }) => ({
        rounds: bin.rounds,
        elapsedSeconds: result.elapsedSeconds,
        renderSeconds: result.renderSeconds,
        hostTimings: result.hostTimings,
        timings: result.timings,
        glThread: result.nativeWebGL?.thread || null,
        encoderMetrics: result.nativeWebGL?.encoder?.metrics || null,
      })),
      missingAssets: workerResults.flatMap(w => w.result.missingAssets || []),
      clientErrors: workerResults.flatMap(w => w.result.clientErrors || []),
    };
    if (roundNumbers) report.sourceRounds = roundNumbers;
    if (reportFile) await writeFile(reportFile, JSON.stringify(report, null, 2) + '\n');
    emitRenderEvent('completed', reportFile ? { output, report: reportFile } : { output });
    console.log(`Saved ${output}\n${duration.toFixed(2)}s video in ${elapsedSeconds.toFixed(2)}s total (${report.speedup.toFixed(2)}× real time; rendering ${report.renderSpeedup.toFixed(2)}×).`);
  } finally {
    process.removeListener('SIGINT', stopAll);
    process.removeListener('SIGTERM', stopAll);
    stopAll();
    await rm(temp, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch(error => {
  console.error(error?.stack || error?.message || error);
  process.exit(1);
});
