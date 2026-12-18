// Parallel offscreen Chromium DOM overlay renderer for --live-versus.
// Renders TETR.IO's real HTML/CSS overlays (#referee, .globalshouts mission,
// #majorshouts FINISH!/GAME!/VICTORY/DEFEAT, #scoreslide, #victory, #leagueoverlay)
// across parallel offscreen transparent BrowserWindows and writes cropped
// premultiplied RGBA clips for zero-stall GPU upload on the main renderer.
const { app, BrowserWindow, protocol, powerSaveBlocker } = require('electron');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

if (process.argv.includes('--software')) app.disableHardwareAcceleration();
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'replay-dom-overlay-')));

const configPath = process.env.REPLAY_DOM_OVERLAY_CONFIG || process.argv[2];
if (!configPath) {
  console.error('Usage: electron dom-overlay-worker.cjs <config.json>');
  process.exit(1);
}
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
const {
  clientDirectory,
  outputDir,
  width,
  height,
  fps = 60,
  cssR,
  meta,
  selectedRounds = null,
  concurrency = 4,
} = config;

// Keep worker lightweight, hidden, and unthrottled under heavy CPU export load
app.dock?.hide?.();
app.commandLine.appendSwitch('force-color-profile', 'srgb');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

function bgraToRgbaInPlace(buf) {
  const u32 = new Uint32Array(buf.buffer, buf.byteOffset, buf.byteLength >>> 2);
  for (let i = 0; i < u32.length; i++) {
    const v = u32[i];
    // Little-endian BGRA (0xAARRGGBB) -> RGBA (0xAABBGGRR)
    u32[i] = (v & 0xff00ff00) | ((v & 0x00ff0000) >>> 16) | ((v & 0x000000ff) << 16);
  }
  return buf;
}

function clampRect(rect) {
  let x = Math.max(0, Math.floor(rect.x) & ~1);
  let y = Math.max(0, Math.floor(rect.y) & ~1);
  let r = Math.min(width, Math.ceil(rect.x + rect.w));
  let b = Math.min(height, Math.ceil(rect.y + rect.h));
  let w = Math.max(2, (r - x + 1) & ~1);
  let h = Math.max(2, (b - y + 1) & ~1);
  if (x + w > width) w = (width - x) & ~1;
  if (y + h > height) h = (height - y) & ~1;
  return { x, y, w: Math.max(2, w), h: Math.max(2, h) };
}

function buildJobs() {
  const jobs = [];
  const rounds = meta.rounds || [];
  const showReferee = !(meta.ft === 1 && meta.wb === 1);
  const headerLabel = `${meta.modename || 'VERSUS'} FT${meta.ft}${meta.wb !== 1 ? `+${meta.wb}${meta.gp ? `(${meta.gp})` : ''}` : ''}`;
  const leftName = String(meta.left?.username || 'PLAYER 1').toUpperCase();
  const rightName = String(meta.right?.username || 'PLAYER 2').toUpperCase();

  // Parallel workers only render their assigned rounds (plus the tail warmup of each preceding round).
  const wantedRounds = Array.isArray(selectedRounds)
    ? new Set(selectedRounds.flatMap(r => (r > 1 ? [r - 1, r] : [r])))
    : null;
  const needRound = idx => !wantedRounds || wantedRounds.has(idx + 1);

  // Priority 1: Round 1 opening + reusable FINISH!
  if (meta.isLeague) {
    jobs.push({ type: 'league_watermark', name: 'league_watermark', roundGate: 0 });
  }
  if (showReferee && rounds.length && needRound(0)) {
    jobs.push({
      type: 'referee_static',
      name: 'referee_r0',
      roundGate: 0,
      headerLabel,
      leftName,
      rightName,
      leftWins: rounds[0].leftBefore,
      rightWins: rounds[0].rightBefore,
    });
  }
  if (meta.firstMission && needRound(0)) {
    jobs.push({
      type: 'mission',
      name: 'mission',
      roundGate: 0,
      missionType: meta.firstMissionType || 'mission_league',
      missionText: meta.firstMission,
    });
  }
  if (rounds.some((r, idx) => needRound(idx) && (idx < rounds.length - 1 || !r.isMatchEnd))) {
    jobs.push({ type: 'shout', name: 'finish', roundGate: 0, className: 'shout gameshort', text: 'FINISH!', durationMs: 1750 });
  }

  // Priority 2: Chronological round-by-round transitions + subsequent referee states
  for (let i = 0; i < rounds.length; i++) {
    if (!needRound(i)) continue;
    const r = rounds[i];
    if (i > 0 && showReferee) {
      jobs.push({
        type: 'referee_static',
        name: `referee_r${i}`,
        roundGate: i - 1,
        headerLabel,
        leftName,
        rightName,
        leftWins: r.leftBefore,
        rightWins: r.rightBefore,
      });
      jobs.push({
        type: 'referee_slide',
        name: `referee_in_r${i}`,
        roundGate: i - 1,
        direction: 'in',
        headerLabel,
        leftName,
        rightName,
        leftWins: r.leftBefore,
        rightWins: r.rightBefore,
      });
    }
    if (i < rounds.length - 1) {
      jobs.push({
        type: 'scoreslide',
        name: `scoreslide_r${i}`,
        roundGate: i,
        headerLabel,
        leftName,
        rightName,
        isLeague: !!meta.isLeague,
        ft: meta.ft,
        wb: meta.wb,
        gp: meta.gp,
        round: r,
      });
    }
  }

  // Priority 3: Match end (GAME! + VICTORY/DEFEAT or #victory)
  const endRoundIdx = rounds.findIndex(r => r.isMatchEnd);
  const endRound = endRoundIdx >= 0 && needRound(endRoundIdx) ? rounds[endRoundIdx] : null;
  if (endRound) {
    jobs.push({ type: 'shout', name: 'game', roundGate: endRoundIdx, className: 'shout game', text: 'GAME!', durationMs: 3000 });
    if (meta.isLeague) {
      const leftWon = endRound.leftAfter >= endRound.rightAfter;
      jobs.push({
        type: 'shout_full',
        name: 'match_end',
        roundGate: endRoundIdx,
        className: leftWon ? 'shout lg_victory' : 'shout lg_defeat',
        text: leftWon ? 'VICTORY' : 'DEFEAT',
        durationMs: 5000,
      });
    } else {
      const leftWon = endRound.leftAfter >= endRound.rightAfter;
      const winnerName = leftWon ? leftName : rightName;
      const w0 = Math.max(endRound.leftAfter, endRound.rightAfter);
      const w1 = Math.min(endRound.leftAfter, endRound.rightAfter);
      jobs.push({
        type: 'victory_screen',
        name: 'match_end',
        roundGate: endRoundIdx,
        winnerName,
        subText: `${w0} - ${w1} POINTS`,
        alsoText: headerLabel,
        durationMs: 5000,
      });
    }
  }
  return jobs;
}

async function writeClip(name, rect, frameMap, uniqueBuffers) {
  const rgbaPath = path.join(outputDir, `${name}.rgba`);
  const jsonTmp = path.join(outputDir, `.${name}.json.tmp`);
  const jsonPath = path.join(outputDir, `${name}.json`);
  const handle = await fsp.open(rgbaPath, 'w');
  try {
    for (let i = 0; i < uniqueBuffers.length; i += 8) {
      const slice = uniqueBuffers.slice(i, i + 8);
      await handle.write(slice.length === 1 ? slice[0] : Buffer.concat(slice));
    }
  } finally {
    await handle.close();
  }
  const frameBytes = rect.w * rect.h * 4;
  const metaJson = {
    name,
    x: rect.x,
    y: rect.y,
    w: rect.w,
    h: rect.h,
    fps,
    frameCount: frameMap.length,
    uniqueCount: uniqueBuffers.length,
    frameMap,
    frameBytes,
  };
  await fsp.writeFile(jsonTmp, JSON.stringify(metaJson));
  await fsp.rename(jsonTmp, jsonPath);
  if (process.connected) process.send({ type: 'clip-ready', name });
}

async function captureRectRgba(win, rect) {
  const img = await win.webContents.capturePage({ x: rect.x, y: rect.y, width: rect.w, height: rect.h });
  const size = img.getSize();
  const bmp = Buffer.from(img.toBitmap());
  bgraToRgbaInPlace(bmp);
  if (size.width === rect.w && size.height === rect.h) return bmp;
  // Defensive crop/pad if DPI rounding ever shifts by 1px
  const out = Buffer.alloc(rect.w * rect.h * 4);
  const copyW = Math.min(rect.w, size.width) * 4;
  const copyH = Math.min(rect.h, size.height);
  for (let row = 0; row < copyH; row++) {
    bmp.copy(out, row * rect.w * 4, row * size.width * 4, row * size.width * 4 + copyW);
  }
  return out;
}

async function resetWindow(win) {
  await win.webContents.executeJavaScript(`(() => {
    for (const a of document.getAnimations()) a.cancel();
    document.body.className = 'inmulti';
    const ref = document.getElementById('referee');
    ref.className = 'hiding hidden ns';
    ref.style.cssText = '';
    document.getElementById('referee_top').textContent = '';
    document.getElementById('referee_points').innerHTML = '';
    const ss = document.getElementById('scoreslide');
    ss.className = 'hidden hiding ns';
    ss.style.cssText = '';
    for (const id of ['scoreslide_header', 'scoreslide_duel_p1', 'scoreslide_duel_p2', 'scoreslide_duel_match', 'leagueoverlay', 'leagueoverlay_white']) {
      const el = document.getElementById(id);
      if (el) el.style.cssText = '';
    }
    const dm = document.getElementById('scoreslide_duel_match');
    if (dm) { dm.className = ''; dm.textContent = ''; }
    document.getElementById('majorshouts').innerHTML = '';
    const gs = document.querySelector('.globalshouts');
    if (gs) gs.innerHTML = '';
    const v = document.getElementById('victory');
    if (v) v.className = 'ns hidden';
    const lw = document.getElementById('leagueoverlay_white');
    const lc = document.getElementById('leagueoverlay');
    if (lw) lw.style.display = 'none';
    if (lc) lc.style.display = 'none';
  })()`);
}

async function waitFrame(win) {
  await win.webContents.executeJavaScript('new Promise(r => requestAnimationFrame(() => r()))');
}

async function renderJob(win, job) {
  await resetWindow(win);

  if (job.type === 'league_watermark') {
    const rawRect = await win.webContents.executeJavaScript(`(() => {
      document.body.classList.add('inmulti', 'inpair');
      const lw = document.getElementById('leagueoverlay_white');
      lw.style.display = 'block';
      lw.style.opacity = '1';
      const r = lw.getBoundingClientRect();
      return { x: r.x - 16, y: r.y - 16, w: r.width + 32, h: r.height + 32 };
    })()`);
    await waitFrame(win);
    const rect = clampRect(rawRect);
    const buf = await captureRectRgba(win, rect);
    await writeClip(job.name, rect, [0], [buf]);
    return;
  }

  if (job.type === 'referee_static' || job.type === 'referee_slide') {
    const rawRect = await win.webContents.executeJavaScript(`((j) => {
      const ref = document.getElementById('referee');
      ref.classList.remove('hidden', 'hiding', 'ft1');
      ref.classList.add('duel');
      ref.style.transition = 'none';
      document.getElementById('referee_top').textContent = j.headerLabel;
      document.getElementById('referee_points').innerHTML =
        '<div class="referee_point" style="--r: 0; --g: 90; --b: 255;"><h1>' + j.leftWins + '</h1><p>' + j.leftName + '</p></div>' +
        '<div class="referee_sep">-</div>' +
        '<div class="referee_point" style="--r: 255; --g: 0; --b: 0;"><h1>' + j.rightWins + '</h1><p>' + j.rightName + '</p></div>';
      const r = ref.getBoundingClientRect();
      return { x: r.x - 20, y: 0, w: r.width + 40, h: r.y + r.height + 20 };
    })(${JSON.stringify(job)})`);
    const rect = clampRect(rawRect);
    if (job.type === 'referee_static') {
      await waitFrame(win);
      const buf = await captureRectRgba(win, rect);
      await writeClip(job.name, rect, [0], [buf]);
      return;
    }
    const frameCount = Math.round(0.5 * fps);
    await win.webContents.executeJavaScript(`((dir) => {
      const ref = document.getElementById('referee');
      const frames = dir === 'in'
        ? [{ transform: 'translate(-50%, -150%)' }, { transform: 'translate(-50%, 0)' }]
        : [{ transform: 'translate(-50%, 0)' }, { transform: 'translate(-50%, -150%)' }];
      const anim = ref.animate(frames, { duration: 500, easing: 'ease', fill: 'both' });
      anim.pause();
      window.__overlayAnims = [anim];
    })(${JSON.stringify(job.direction)})`);
    const unique = [];
    const map = [];
    for (let f = 0; f < frameCount; f++) {
      const tMs = (f / fps) * 1000;
      await win.webContents.executeJavaScript(`(() => { for (const a of window.__overlayAnims) a.currentTime = ${tMs}; return new Promise(r => requestAnimationFrame(() => r())); })()`);
      unique.push(await captureRectRgba(win, rect));
      map.push(f);
    }
    await writeClip(job.name, rect, map, unique);
    return;
  }

  if (job.type === 'mission') {
    const durationMs = job.missionType === 'mission_free' ? 2500 : 4000;
    const frameCount = Math.ceil((durationMs / 1000) * fps);
    await win.webContents.executeJavaScript(`((j) => {
      const gs = document.querySelector('.globalshouts');
      const div = document.createElement('div');
      div.className = 'ns shout ' + j.missionType;
      div.textContent = j.missionText;
      gs.appendChild(div);
      for (const a of document.getAnimations()) { a.pause(); a.currentTime = 0; }
    })(${JSON.stringify(job)})`);
    const bandH = Math.ceil(160 * cssR);
    const rect = clampRect({ x: 0, y: Math.floor(height / 2 - bandH / 2), w: width, h: bandH });
    const unique = [];
    const map = [];
    for (let f = 0; f < frameCount; f++) {
      const tMs = Math.min(durationMs - 1, (f / fps) * 1000);
      await win.webContents.executeJavaScript(`(() => { for (const a of document.getAnimations()) a.currentTime = ${tMs}; return new Promise(r => requestAnimationFrame(() => r())); })()`);
      unique.push(await captureRectRgba(win, rect));
      map.push(f);
    }
    await writeClip(job.name, rect, map, unique);
    return;
  }

  if (job.type === 'shout' || job.type === 'shout_full') {
    const durationMs = job.durationMs;
    const frameCount = Math.ceil((durationMs / 1000) * fps);
    await win.webContents.executeJavaScript(`((j) => {
      const ms = document.getElementById('majorshouts');
      const div = document.createElement('div');
      div.className = j.className;
      div.innerText = j.text;
      ms.appendChild(div);
      for (const a of document.getAnimations()) { a.pause(); a.currentTime = 0; }
    })(${JSON.stringify(job)})`);
    const rect = job.type === 'shout_full'
      ? clampRect({ x: 0, y: Math.floor(height * 0.25), w: width, h: Math.ceil(height * 0.50) })
      : await (async () => {
          const raw = await win.webContents.executeJavaScript(`(() => {
            const d = document.querySelector('#majorshouts .shout');
            for (const a of document.getAnimations()) a.currentTime = ${durationMs * 0.1};
            const r = d.getBoundingClientRect();
            const pad = Math.ceil(64 * ${height / 1080});
            // #majorshouts .shout has width: 100% centered; measure tight glyph width via Range
            const range = document.createRange();
            range.selectNodeContents(d);
            const tr = range.getBoundingClientRect();
            const x = Math.min(r.x, tr.x) === r.x && tr.width > 0 ? tr.x : r.x;
            const w = tr.width > 0 ? tr.width : r.width;
            return { x: x - pad, y: r.y - pad, w: w + pad * 2, h: r.height + pad * 2 };
          })()`);
          return clampRect(raw);
        })();
    const unique = [];
    const map = [];
    for (let f = 0; f < frameCount; f++) {
      const tMs = Math.min(durationMs - 1, (f / fps) * 1000);
      await win.webContents.executeJavaScript(`(() => { for (const a of document.getAnimations()) a.currentTime = ${tMs}; return new Promise(r => requestAnimationFrame(() => r())); })()`);
      unique.push(await captureRectRgba(win, rect));
      map.push(f);
    }
    await writeClip(job.name, rect, map, unique);
    return;
  }

  if (job.type === 'victory_screen') {
    const durationMs = job.durationMs || 5000;
    const frameCount = Math.ceil((durationMs / 1000) * fps);
    await win.webContents.executeJavaScript(`((j) => {
      document.getElementById('victory_header').innerHTML = 'WINNER!';
      document.getElementById('victory_victor').innerHTML = j.winnerName;
      document.getElementById('victory_sub').innerHTML = j.subText;
      document.getElementById('victory_also').innerHTML = j.alsoText;
      document.getElementById('victory').classList.remove('hidden');
      for (const a of document.getAnimations()) { a.pause(); a.currentTime = 0; }
    })(${JSON.stringify(job)})`);
    const rect = { x: 0, y: 0, w: width, h: height };
    const unique = [];
    const map = [];
    for (let f = 0; f < frameCount; f++) {
      const tMs = Math.min(durationMs - 1, (f / fps) * 1000);
      await win.webContents.executeJavaScript(`(() => { for (const a of document.getAnimations()) a.currentTime = ${tMs}; return new Promise(r => requestAnimationFrame(() => r())); })()`);
      unique.push(await captureRectRgba(win, rect));
      map.push(f);
    }
    await writeClip(job.name, rect, map, unique);
    return;
  }

  if (job.type === 'scoreslide') {
    const { headerLabel, leftName, rightName, isLeague, ft, wb, gp, round } = job;
    let target = Math.max(ft, Math.min(round.leftAfter, round.rightAfter) + wb);
    if (wb > 1 && gp) target = Math.min(target, gp);
    const leftNeed = target - round.leftAfter;
    const rightNeed = target - round.rightAfter;
    let matchText = '', matchClass = '';
    if (leftNeed === 1 && rightNeed === 1) { matchText = 'TIEBREAKER'; matchClass = 'ssdm_p3'; }
    else if (leftNeed === 1) { matchText = 'MATCH POINT'; matchClass = 'ssdm_p1'; }
    else if (rightNeed === 1) { matchText = 'MATCH POINT'; matchClass = 'ssdm_p2'; }
    else if (wb === 2 && round.leftAfter >= ft - 1 && leftNeed === 2 && rightNeed === 2) { matchText = 'DEUCE'; matchClass = 'ssdm_p4'; }

    const totalMs = 4350;
    const frameCount = Math.ceil((totalMs / 1000) * fps);
    const rect = { x: 0, y: 0, w: width, h: height };

    await win.webContents.executeJavaScript(`((j) => {
      document.body.classList.add('inmulti');
      if (j.isLeague) document.body.classList.add('inpair');
      const ss = document.getElementById('scoreslide');
      ss.classList.remove('hidden', 'hiding');
      ss.classList.add('duel');
      ss.style.transition = 'none';
      const hdr = document.getElementById('scoreslide_header');
      const p1 = document.getElementById('scoreslide_duel_p1');
      const p2 = document.getElementById('scoreslide_duel_p2');
      hdr.style.transition = 'none';
      p1.style.transition = 'none';
      p2.style.transition = 'none';
      hdr.textContent = j.headerLabel;
      p1.querySelector('h1').textContent = String(j.leftBefore);
      p1.querySelector('p').textContent = j.leftName;
      p2.querySelector('h1').textContent = String(j.rightBefore);
      p2.querySelector('p').textContent = j.rightName;
      const lw = document.getElementById('leagueoverlay_white');
      const lc = document.getElementById('leagueoverlay');
      if (j.isLeague) {
        lw.style.display = 'block';
        lc.style.display = 'block';
        lc.style.transition = 'none';
        lc.style.opacity = '0';
      }
      // Deterministic enter WAAPI animations matching tetrio.css exact transitions
      const aBg = ss.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 300, easing: 'ease', fill: 'both' });
      const aHdr = hdr.animate([{ transform: 'translate(-50%, -100%)' }, { transform: 'translate(-50%, 0)' }], { duration: 300, easing: 'ease', fill: 'both' });
      const aP1 = p1.animate([{ transform: 'translateX(-50vw)' }, { transform: 'translateX(0)' }], { duration: 250, easing: 'ease-out', fill: 'both' });
      const aP2 = p2.animate([{ transform: 'translateX(50vw)' }, { transform: 'translateX(0)' }], { duration: 250, easing: 'ease-out', fill: 'both' });
      const enterAnims = [aBg, aHdr, aP1, aP2];
      if (j.isLeague) {
        enterAnims.push(lc.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 100, easing: 'ease', fill: 'both' }));
      }
      for (const a of enterAnims) { a.pause(); a.currentTime = 0; }
      window.__ssState = { enterAnims, pingAnims: [], exitAnims: [], leaguess: false, pinged: false, exiting: false };
    })(${JSON.stringify({ headerLabel, leftName, rightName, isLeague, leftBefore: round.leftBefore, rightBefore: round.rightBefore })})`);

    const unique = [];
    const map = [];
    let holdPreIdx = -1;
    let holdPostIdx = -1;

    for (let f = 0; f < frameCount; f++) {
      const tMs = (f / fps) * 1000;
      // Deduplicate static hold regions:
      // 1) t in [320, 1500): enter animations + leaguess (at 250ms) are completely settled!
      if (tMs >= 320 && tMs < 1500) {
        if (holdPreIdx === -1) {
          await win.webContents.executeJavaScript(`(() => {
            const st = window.__ssState;
            if (${isLeague} && !st.leaguess) { document.getElementById('scoreslide').classList.add('leaguess'); st.leaguess = true; }
            for (const a of st.enterAnims) a.currentTime = 350;
            return new Promise(r => requestAnimationFrame(() => r()));
          })()`);
          holdPreIdx = unique.length;
          unique.push(await captureRectRgba(win, rect));
        }
        map.push(holdPreIdx);
        continue;
      }
      // 2) t in [3520, 4000) when there is no match badge: DBPing/DAPing (2000ms from 1500) settled!
      if (!matchClass && tMs >= 3520 && tMs < 4000) {
        if (holdPostIdx === -1) {
          await win.webContents.executeJavaScript(`(() => {
            const st = window.__ssState;
            for (const a of st.pingAnims) a.currentTime = 2050;
            return new Promise(r => requestAnimationFrame(() => r()));
          })()`);
          holdPostIdx = unique.length;
          unique.push(await captureRectRgba(win, rect));
        }
        map.push(holdPostIdx);
        continue;
      }

      await win.webContents.executeJavaScript(`((p) => {
        const st = window.__ssState;
        const ss = document.getElementById('scoreslide');
        if (p.isLeague && p.tMs >= 250 && !st.leaguess) {
          ss.classList.add('leaguess');
          st.leaguess = true;
        }
        if (p.tMs < 1500) {
          for (const a of st.enterAnims) a.currentTime = p.tMs;
        } else {
          for (const a of st.enterAnims) a.currentTime = 350;
          if (!st.pinged) {
            st.pinged = true;
            document.querySelector('#scoreslide_duel_p1 h1').textContent = String(p.leftAfter);
            document.querySelector('#scoreslide_duel_p2 h1').textContent = String(p.rightAfter);
            if (p.winner === 'left') ss.classList.add('pingedp1');
            else if (p.winner === 'right') ss.classList.add('pingedp2');
            if (p.matchClass) {
              const dm = document.getElementById('scoreslide_duel_match');
              dm.textContent = p.matchText;
              dm.classList.add(p.matchClass);
            }
            const known = new Set(st.enterAnims);
            st.pingAnims = document.getAnimations().filter(a => !known.has(a));
            for (const a of st.pingAnims) { a.pause(); a.currentTime = 0; }
          }
          const pingT = p.tMs - 1500;
          for (const a of st.pingAnims) a.currentTime = pingT;
        }
        if (p.tMs >= 4000) {
          if (!st.exiting) {
            st.exiting = true;
            for (const a of st.enterAnims) a.cancel();
            const hdr = document.getElementById('scoreslide_header');
            const p1 = document.getElementById('scoreslide_duel_p1');
            const p2 = document.getElementById('scoreslide_duel_p2');
            const lc = document.getElementById('leagueoverlay');
            st.exitAnims = [
              ss.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 300, easing: 'ease', fill: 'both' }),
              hdr.animate([{ transform: 'translate(-50%, 0)' }, { transform: 'translate(-50%, -100%)' }], { duration: 300, easing: 'ease', fill: 'both' }),
              p1.animate([{ transform: 'translateX(0)' }, { transform: 'translateX(-50vw)' }], { duration: 800, easing: 'ease-out', fill: 'both' }),
              p2.animate([{ transform: 'translateX(0)' }, { transform: 'translateX(50vw)' }], { duration: 800, easing: 'ease-out', fill: 'both' }),
            ];
            if (p.isLeague) {
              st.exitAnims.push(lc.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 3000, easing: 'ease', fill: 'both' }));
            }
            for (const a of st.exitAnims) { a.pause(); a.currentTime = 0; }
          }
          const exitT = p.tMs - 4000;
          for (const a of st.exitAnims) a.currentTime = exitT;
        }
        return new Promise(r => requestAnimationFrame(() => r()));
      })(${JSON.stringify({
        tMs,
        isLeague,
        leftAfter: round.leftAfter,
        rightAfter: round.rightAfter,
        winner: round.winner,
        matchText,
        matchClass,
      })})`);

      map.push(unique.length);
      unique.push(await captureRectRgba(win, rect));
    }
    await writeClip(job.name, rect, map, unique);
  }
}

app.whenReady().then(async () => {
  powerSaveBlocker.start('prevent-app-suspension');
  await fsp.mkdir(outputDir, { recursive: true });
  const manifest = JSON.parse(fs.readFileSync(path.join(clientDirectory, 'manifest.json'), 'utf8'));
  const byPath = new Map();
  for (const [k, v] of Object.entries(manifest.entries || {})) {
    const space = k.indexOf(' ');
    if (space > 0) {
      const u = new URL(k.slice(space + 1));
      byPath.set(u.pathname, v);
    }
  }
  const cacheBodies = new Map();
  function readCached(entry) {
    if (!cacheBodies.has(entry.hash)) {
      cacheBodies.set(entry.hash, fs.readFileSync(path.join(clientDirectory, 'objects', entry.hash)));
    }
    return cacheBodies.get(entry.hash);
  }

  const indexEntry = byPath.get('/');
  if (!indexEntry) throw Error('Client manifest is missing index.html');
  const overlayHtml = readCached(indexEntry).toString('utf8')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(
      '</head>',
      `<style>
        html,body{background:transparent!important;overflow:hidden!important}
        body>*:not(#referee):not(#scoreslide):not(#majorshouts):not(.globalshouts):not(#victory):not(#leagueoverlay):not(#leagueoverlay_white){display:none!important}
      </style></head>`,
    );

  protocol.handle('https', async req => {
    const u = new URL(req.url);
    if (u.pathname === '/__overlay__.html') {
      return new Response(overlayHtml, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    const entry = byPath.get(u.pathname);
    if (!entry) return new Response('', { status: 404 });
    return new Response(readCached(entry), { headers: { 'content-type': entry.type } });
  });

  const allJobs = buildJobs();
  const shardCount = Number.isInteger(config.shardCount) && config.shardCount > 1 ? config.shardCount : 1;
  const shardIndex = Number.isInteger(config.shardIndex) && config.shardIndex >= 0 ? config.shardIndex : 0;
  // Order clips by when render workers need them:
  // 1) tiny frame-0/intro clips (league_watermark, referee_r*, mission)
  // 2) finish + scoreslide_r* (distributed evenly across shards)
  // 3) game + match_end (only needed at the end of the final round)
  const prio = j => {
    if (j.type === 'league_watermark' || j.type === 'referee' || j.type === 'mission') return 0;
    if (j.name === 'finish') return 1;
    if (j.type === 'scoreslide') return 2;
    return 3;
  };
  const orderedJobs = [...allJobs].sort((a, b) => prio(a) - prio(b));
  const jobs = shardCount > 1 ? orderedJobs.filter((_, idx) => idx % shardCount === shardIndex) : allJobs;
  if (!jobs.length) {
    if (process.connected) process.send({ type: 'all-done', clips: 0 });
    app.quit();
    return;
  }
  const workerCount = Math.max(1, Math.min(concurrency, jobs.length));
  const windows = await Promise.all(Array.from({ length: workerCount }, async () => {
    const win = new BrowserWindow({
      width,
      height,
      show: false,
      frame: false,
      transparent: true,
      enableLargerThanScreen: true,
      webPreferences: {
        offscreen: true,
        backgroundThrottling: false,
      },
    });
    win.webContents.setFrameRate(240);
    await win.loadURL('https://tetr.io/__overlay__.html');
    await win.webContents.executeJavaScript(`document.fonts.ready.then(() => {
      document.documentElement.style.setProperty('--r', ${JSON.stringify(String(cssR))});
      document.body.className = 'inmulti';
    })`);
    return win;
  }));

  let cursor = 0;
  let maxAllowedRound = process.connected && config.backpressure !== false ? 2 : Infinity;
  const gateWaiters = [];
  if (process.connected) {
    process.on('message', msg => {
      if (msg?.type === 'advance' && Number.isFinite(msg.maxRound)) {
        maxAllowedRound = Math.max(maxAllowedRound, msg.maxRound);
        while (gateWaiters.length) gateWaiters.shift()();
      } else if (msg?.type === 'stop') {
        maxAllowedRound = Infinity;
        cursor = jobs.length;
        while (gateWaiters.length) gateWaiters.shift()();
      }
    });
  }
  async function waitGate(roundGate) {
    while (roundGate > maxAllowedRound) {
      await new Promise(resolve => gateWaiters.push(resolve));
    }
  }
  async function runWorker(win) {
    while (true) {
      const idx = cursor++;
      if (idx >= jobs.length) break;
      const job = jobs[idx];
      await waitGate(job.roundGate ?? 0);
      if (cursor > jobs.length && idx >= jobs.length) break;
      await renderJob(win, job);
    }
  }

  await Promise.all(windows.map(runWorker));
  for (const win of windows) win.destroy();
  if (process.connected) process.send({ type: 'all-done', clips: jobs.length });
  app.quit();
}).catch(err => {
  console.error('DOM overlay worker failed:', err?.stack || err);
  process.exit(1);
});
