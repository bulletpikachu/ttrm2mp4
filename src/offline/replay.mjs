import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';

export const replayExtension = /\.ttrm?$/i;

const hasFrames = replay => Number.isFinite(replay?.frames) && replay.frames > 0 && Array.isArray(replay.events);
export const roundFrameCount = round => Math.max(...round.map(player => player.replay.frames));

export function validateRoundSelection(selection, roundCount) {
  if (!Array.isArray(selection) || !selection.length || selection.length > roundCount ||
      selection.some(round => !Number.isInteger(round) || round < 1 || round > roundCount) ||
      new Set(selection).size !== selection.length) {
    throw Error(`Choose one or more distinct rounds from 1 to ${roundCount}`);
  }
  return [...selection].sort((a, b) => a - b);
}

export function buildLiveVersusMeta(replay, sourceRounds, roundNumbers) {
  const leaderboard = Array.isArray(replay?.replay?.leaderboard) && replay.replay.leaderboard.length === 2
    ? replay.replay.leaderboard : null;
  const fallbackRound = sourceRounds?.[0] || [];
  const leftSource = leaderboard?.[0] || fallbackRound[0] || { id: '', username: 'PLAYER 1', wins: 0 };
  const rightSource = leaderboard?.[1] || fallbackRound[1] || { id: '', username: 'PLAYER 2', wins: 0 };
  const left = { id: leftSource.id ?? '', username: leftSource.username ?? 'PLAYER 1', wins: Number(leftSource.wins) || 0 };
  const right = { id: rightSource.id ?? '', username: rightSource.username ?? 'PLAYER 2', wins: Number(rightSource.wins) || 0 };

  let leftWins = 0, rightWins = 0;
  const timeline = (sourceRounds || []).map((round, index) => {
    const leftEntry = round.find(p => (left.id && p.id === left.id) || (left.username && p.username === left.username)) || round[0];
    const rightEntry = round.find(p => p !== leftEntry) || round[1];
    let winner = null;
    if (leftEntry?.alive && leftEntry?.active !== false && !(rightEntry?.alive && rightEntry?.active !== false)) winner = 'left';
    else if (rightEntry?.alive && rightEntry?.active !== false && !(leftEntry?.alive && leftEntry?.active !== false)) winner = 'right';
    else if (leftEntry?.alive && !rightEntry?.alive) winner = 'left';
    else if (rightEntry?.alive && !leftEntry?.alive) winner = 'right';
    const leftBefore = leftWins, rightBefore = rightWins;
    if (winner === 'left') leftWins++;
    else if (winner === 'right') rightWins++;
    return { sourceRound: index + 1, leftBefore, rightBefore, winner, leftAfter: leftWins, rightAfter: rightWins };
  });

  const opts = replay?.replay?.options || replay?.options || {};
  const maxWins = Math.max(left.wins, right.wins, leftWins, rightWins);
  const ft = Number.isInteger(opts.ft) && opts.ft > 0 ? opts.ft : Math.max(1, maxWins || timeline.length);
  const wb = Number.isInteger(opts.wb) && opts.wb > 0 ? opts.wb : 1;
  const gp = Number.isInteger(opts.gp) && opts.gp >= 0 ? opts.gp : 0;
  const gamemode = typeof replay?.gamemode === 'string' && replay.gamemode.trim() ? replay.gamemode.trim().toLowerCase() : '';
  const isLeague = gamemode === 'league';
  const modename = isLeague ? 'TETRA LEAGUE' : gamemode ? gamemode.toUpperCase() : 'VERSUS';
  for (let i = 0; i < timeline.length; i++) {
    const entry = timeline[i];
    let target = Math.max(ft, Math.min(entry.leftAfter, entry.rightAfter) + wb);
    if (wb > 1 && gp) target = Math.min(target, gp);
    const reachedWin = entry.leftAfter >= target || entry.rightAfter >= target;
    entry.isMatchEnd = reachedWin || (i === timeline.length - 1 && maxWins === 0);
  }
  const selected = roundNumbers ? roundNumbers.map(n => timeline[n - 1]) : timeline;
  const firstRoundOpts = (roundNumbers ? sourceRounds[roundNumbers[0] - 1] : sourceRounds?.[0])?.[0]?.replay?.options || {};
  const firstMission = typeof firstRoundOpts.mission === 'string' && firstRoundOpts.mission ? firstRoundOpts.mission : '';
  const firstMissionType = typeof firstRoundOpts.mission_type === 'string' && firstRoundOpts.mission_type ? firstRoundOpts.mission_type : 'mission_league';
  return { left, right, isLeague, modename, ft, wb, gp, firstMission, firstMissionType, rounds: selected };
}

export async function readReplay(file, roundList) {
  if (!replayExtension.test(file)) throw Error('Choose a .ttr or .ttrm replay file');
  const raw = await readFile(file);
  const seed = createHash('sha256').update(raw).digest().readUInt32BE(0);
  const replay = JSON.parse(raw.toString('utf8'));
  if (/\.ttr$/i.test(file)) {
    if (roundList !== undefined) throw Error('Round selection requires a multiplayer .ttrm replay');
    // Older exports carry the same frame data under data and a single user.
    // Leave the replay itself intact for the native client's format upgrade.
    const legacy = replay?.version == null && !Array.isArray(replay?.users);
    const game = legacy ? replay?.data ?? replay?.replay : replay.replay;
    const users = legacy && !replay?.ismulti && replay?.endcontext ? [replay.user] : replay?.users;
    if (!hasFrames(game) || !Array.isArray(users) || users.length !== 1 || typeof users[0]?.username !== 'string') {
      throw Error('Expected a complete single-player replay');
    }
    if (!legacy && replay.version !== 0 && replay.version !== 1) throw Error('Unsupported single-player replay format version');
    const quickplay = Boolean(replay?.gamemode === 'zenith' || replay?.gamemode === 'zenithex' || game?.options?.zenith);
    return {replay, seed, singleplayer: true, quickplay, rounds: [[{replay: game}]]};
  }
  const rounds = replay?.replay?.rounds;
  if (!Array.isArray(rounds) || !rounds.length || rounds.some(round => !Array.isArray(round) || round.length !== 2 || round.some(player => !hasFrames(player?.replay)))) {
    throw Error('Expected complete two-player multiplayer replay data');
  }
  if (roundList === undefined) return {replay, seed, singleplayer: false, quickplay: false, rounds, sourceRounds: rounds};
  const roundNumbers = validateRoundSelection(roundList.split(',').map(Number), rounds.length);
  if (roundNumbers.length === rounds.length) return {replay, seed, singleplayer: false, quickplay: false, rounds, sourceRounds: rounds};

  // Run the native match player on the chosen rounds in their original order.
  // Keep the original numbering for filenames and the video overlay.
  const chosen = roundNumbers.map(round => rounds[round - 1]);
  replay.replay.rounds = chosen;
  return {replay, seed, singleplayer: false, quickplay: false, rounds: chosen, sourceRounds: rounds, roundNumbers, sourceRoundCount: rounds.length};
}
