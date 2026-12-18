// Real Chromium DOM overlay player for --live-versus.
// Streams premultiplied RGBA overlay clips rendered in parallel by
// dom-overlay-worker.cjs (using TETR.IO's own index.html + tetrio.css) into
// cropped PIXI.Sprite layers on app.stage, synchronized to virtual timeline time
// alongside TETR.IO's real SFX, battle/end BGM, and particle effects (Rl).
window.__installLiveVersusHUD = function (meta, overlayConfig) {
  const native = window.__native;
  const PIXI = native.pixi;
  const stage = native.app.stage;
  const height = native.app.renderer.height;
  const scaleY = height / 1080;
  const fps = overlayConfig.fps || 60;
  const overlayDir = overlayConfig.dir;
  const sharedOverlay = !!overlayConfig.shared;
  const nodeFs = typeof require === 'function' ? require('node:fs') : null;
  const nodePath = typeof require === 'function' ? require('node:path') : null;

  const root = new PIXI.Container();
  root.name = 'liveVersusDOMOverlay';
  root.interactive = false;
  root.interactiveChildren = false;
  stage.addChild(root);

  const rounds = meta.rounds || [];
  const isLeague = !!meta.isLeague;
  const showReferee = !(meta.ft === 1 && meta.wb === 1);

  // Clip cache: Map<clipName, { meta, fd, buffer }>
  const clipCache = new Map();

  async function loadClip(name) {
    let entry = clipCache.get(name);
    if (entry) return entry;
    await window.__waitOverlayClip(name);
    if (nodeFs && nodePath) {
      const jsonPath = nodePath.join(overlayDir, `${name}.json`);
      const rgbaPath = nodePath.join(overlayDir, `${name}.rgba`);
      const clipMeta = JSON.parse(nodeFs.readFileSync(jsonPath, 'utf8'));
      const fd = nodeFs.openSync(rgbaPath, 'r');
      entry = { meta: clipMeta, fd, buffer: null };
    } else {
      const [metaRes, rgbaRes] = await Promise.all([
        fetch(`https://tetr.io/__overlay_clips__/${name}.json`),
        fetch(`https://tetr.io/__overlay_clips__/${name}.rgba`),
      ]);
      if (!metaRes.ok || !rgbaRes.ok) throw Error(`Failed to fetch DOM overlay clip ${name}`);
      const clipMeta = await metaRes.json();
      const buffer = new Uint8Array(await rgbaRes.arrayBuffer());
      entry = { meta: clipMeta, fd: null, buffer };
    }
    clipCache.set(name, entry);
    return entry;
  }

  function closeClip(name) {
    const entry = clipCache.get(name);
    if (!entry) return;
    if (entry.fd !== null) {
      try { nodeFs.closeSync(entry.fd); } catch {}
    }
    clipCache.delete(name);
  }

  function makeLayerSlot(slotName) {
    let sprite = null;
    let baseTex = null;
    let pixelBuf = null;
    let curW = 0;
    let curH = 0;
    let lastKey = null;

    function hide() {
      if (sprite) sprite.visible = false;
      lastKey = null;
    }

    async function show(clipName, frameIdx) {
      const entry = await loadClip(clipName);
      const cm = entry.meta;
      const clamped = Math.max(0, Math.min(cm.frameCount - 1, frameIdx | 0));
      const uniqueIdx = cm.frameMap[clamped];
      const key = `${clipName}:${uniqueIdx}`;

      if (!sprite || curW !== cm.w || curH !== cm.h) {
        if (sprite) {
          root.removeChild(sprite);
          sprite.destroy({ texture: true, baseTexture: true });
        }
        curW = cm.w;
        curH = cm.h;
        pixelBuf = new Uint8Array(cm.frameBytes);
        baseTex = PIXI.BaseTexture.fromBuffer(pixelBuf, curW, curH, {
          alphaMode: PIXI.ALPHA_MODES.PMA,
          scaleMode: PIXI.SCALE_MODES.LINEAR,
          mipmap: PIXI.MIPMAP_MODES.OFF,
        });
        sprite = new PIXI.Sprite(new PIXI.Texture(baseTex));
        sprite.name = slotName;
        sprite.interactive = false;
        // Maintain deterministic z-order inside root
        const order = ['refSlot', 'missionSlot', 'leagueSlot', 'slideSlot', 'shoutSlot'];
        const targetRank = order.indexOf(slotName);
        let insertAt = root.children.length;
        for (let i = 0; i < root.children.length; i++) {
          if (order.indexOf(root.children[i].name) > targetRank) {
            insertAt = i;
            break;
          }
        }
        root.addChildAt(sprite, insertAt);
        lastKey = null;
      }

      sprite.position.set(cm.x, cm.y);
      sprite.visible = true;

      if (key !== lastKey) {
        const offset = uniqueIdx * cm.frameBytes;
        if (entry.fd !== null) {
          nodeFs.readSync(entry.fd, pixelBuf, 0, cm.frameBytes, offset);
        } else {
          pixelBuf.set(entry.buffer.subarray(offset, offset + cm.frameBytes));
        }
        baseTex.update();
        lastKey = key;
      }
    }

    function destroy() {
      if (sprite) {
        root.removeChild(sprite);
        sprite.destroy({ texture: true, baseTexture: true });
        sprite = null;
        baseTex = null;
        pixelBuf = null;
      }
    }

    return { show, hide, destroy };
  }

  // Independent cropped sprite slots matching TETR.IO's exact DOM z-order
  const refSlot = makeLayerSlot('refSlot');
  const missionSlot = makeLayerSlot('missionSlot');
  const leagueSlot = makeLayerSlot('leagueSlot');
  const slideSlot = makeLayerSlot('slideSlot');
  const shoutSlot = makeLayerSlot('shoutSlot');

  let currentRoundIndex = 0;
  let refVisible = showReferee;
  let refSlideIn = null; // { clipName, startAt, duration }
  let missionState = null; // { startAt, duration }
  let shoutState = null; // { clipName, startAt, duration }
  let slideState = null;
  let matchEndState = null;

  function now() {
    return window.__timeline ? window.__timeline.time : performance.now();
  }

  function getRound(index) {
    return rounds[index] || {
      leftBefore: 0,
      rightBefore: 0,
      winner: null,
      leftAfter: 0,
      rightAfter: 0,
      isMatchEnd: false,
    };
  }

  function hasSpecialBadge(round) {
    let target = Math.max(meta.ft, Math.min(round.leftAfter, round.rightAfter) + meta.wb);
    if (meta.wb > 1 && meta.gp) target = Math.min(target, meta.gp);
    const leftNeed = target - round.leftAfter;
    const rightNeed = target - round.rightAfter;
    if (leftNeed === 1 && rightNeed === 1) return 'tiebreaker';
    if (meta.wb === 2 && round.leftAfter >= meta.ft - 1 && leftNeed === 2 && rightNeed === 2) return 'deuce';
    return null;
  }

  function onMission(type, text) {
    if (!text || !meta.firstMission) return;
    missionState = {
      startAt: now(),
      duration: type === 'mission_free' ? 2500 : 4000,
    };
  }

  function clipRoundIdx(index) {
    const info = getRound(index);
    return Math.max(0, (Number(info.sourceRound) || (index + 1)) - 1);
  }

  function onRoundStart(roundNumber) {
    const nextIdx = Math.max(0, (Number(roundNumber) || 1) - 1);
    if (nextIdx > currentRoundIndex) {
      const finishedClipIdx = clipRoundIdx(currentRoundIndex);
      closeClip(`scoreslide_r${finishedClipIdx}`);
      closeClip(`referee_r${finishedClipIdx}`);
      closeClip(`referee_in_r${finishedClipIdx}`);
      if (finishedClipIdx === 0) closeClip('mission');
      if (!sharedOverlay) void window.__releaseOverlayRound?.(finishedClipIdx);
    }
    currentRoundIndex = nextIdx;
    slideState = null;
    shoutState = null;
    matchEndState = null;
    slideSlot.hide();
    shoutSlot.hide();
    const cIdx = clipRoundIdx(nextIdx);
    if (showReferee) {
      refVisible = true;
      if (cIdx > 0) {
        refSlideIn = { clipName: `referee_in_r${cIdx}`, startAt: now(), duration: 500 };
      } else {
        refSlideIn = null;
      }
    }
  }

  function onRoundEnd({ hasNext }) {
    const t = now();
    const info = getRound(currentRoundIndex);
    const isGameEnd = !hasNext && info.isMatchEnd;

    if (isGameEnd) {
      refVisible = false;
      refSlideIn = null;
      shoutState = { clipName: 'game', startAt: t, duration: 3000 };
      const leftWon = info.leftAfter >= info.rightAfter;
      matchEndState = {
        startAt: t + 3000,
        duration: 5000,
        endAt: t + 8000,
        burstAt: t + 4250,
        leftWon,
        startedAudio: false,
        playedBurst: false,
      };
      slideState = null;
      return 8000;
    }

    shoutState = { clipName: 'finish', startAt: t, duration: 1750 };
    if (hasNext) {
      const special = hasSpecialBadge(info);
      const cIdx = clipRoundIdx(currentRoundIndex);
      slideState = {
        clipName: `scoreslide_r${cIdx}`,
        startAt: t + 1500,
        impactAt: t + 1750,
        pingAt: t + 3000,
        allClearAt: t + 3350,
        hideAt: t + 5500,
        endAt: t + 5850,
        info,
        playAllClear: !!special,
        playedIn: false,
        playedImpact: false,
        playedPing: false,
        playedAllClear: false,
        playedOut: false,
      };
      return 6100;
    }
    slideState = null;
    return 1800;
  }

  async function update(t = now(), renderVisuals = true) {
    // --- Audio & native Pixi particle triggers (ALWAYS run, even on audio-only/skipped workers) ---
    let shaking = false;

    if (slideState) {
      const s = slideState;
      if (t >= s.startAt && !s.playedIn) {
        s.playedIn = true;
        native.audio.SePlay('scoreslide_in');
        refVisible = false;
        refSlideIn = null;
      }
      if (isLeague && t >= s.impactAt && !s.playedImpact) {
        s.playedImpact = true;
        native.audio.SePlay('impact');
      }
      if (t >= s.pingAt && !s.playedPing) {
        s.playedPing = true;
        native.audio.SePlay('showscore');
        if (s.info.winner) {
          try { native.effects?.play('scoreslide_ultra', { right: s.info.winner === 'right' }); } catch {}
        }
      }
      if (s.playAllClear && t >= s.allClearAt && !s.playedAllClear) {
        s.playedAllClear = true;
        native.audio.SePlay('allclear');
      }
      if (t >= s.hideAt && !s.playedOut) {
        s.playedOut = true;
        native.audio.SePlay('scoreslide_out');
      }
      if ((isLeague && t >= s.impactAt && t < s.impactAt + 50) || (s.playAllClear && t >= s.allClearAt && t < s.allClearAt + 50)) {
        shaking = true;
      }
    }

    if (matchEndState) {
      const m = matchEndState;
      if (t >= m.startAt && !m.startedAudio) {
        m.startedAudio = true;
        if (isLeague) {
          native.audio.BgmPlaySmoothly(m.leftWon ? 'asayake-no-taiyou' : 'in-sorrow-and-pains', 0);
        } else {
          native.audio.SePlay('victory');
        }
      }
      if (isLeague && m.leftWon && t >= m.burstAt && !m.playedBurst) {
        m.playedBurst = true;
        try {
          native.effects?.play('bgcircle', { amt: 300, speed: 300 });
          native.effects?.play('confetti', { gui: false, count: 15, hue: [30, 60] });
        } catch {}
      }
      if (isLeague && m.leftWon && t >= m.burstAt && t < m.burstAt + 100) {
        shaking = true;
      }
    }

    if (!renderVisuals) return;

    // Subtle deterministic screen shake matching document.body.classList.add('shaking')
    if (shaking) {
      const phase = Math.floor(t / 16);
      root.position.set(((phase % 2) * 2 - 1) * 4 * scaleY, ((((phase >> 1) % 2) * 2) - 1) * 3 * scaleY);
    } else if (root.position.x !== 0 || root.position.y !== 0) {
      root.position.set(0, 0);
    }

    // 1. #referee top bar
    if (showReferee && refVisible) {
      const cIdx = clipRoundIdx(currentRoundIndex);
      if (refSlideIn) {
        const elapsed = t - refSlideIn.startAt;
        if (elapsed >= refSlideIn.duration) {
          refSlideIn = null;
          await refSlot.show(`referee_r${cIdx}`, 0);
        } else {
          await refSlot.show(refSlideIn.clipName, Math.max(0, Math.floor((elapsed / 1000) * fps)));
        }
      } else {
        await refSlot.show(`referee_r${cIdx}`, 0);
      }
    } else {
      refSlot.hide();
    }

    // 2. Round 1 mission banner
    if (missionState) {
      const elapsed = t - missionState.startAt;
      if (elapsed < 0 || elapsed >= missionState.duration) {
        missionSlot.hide();
        if (elapsed >= missionState.duration) missionState = null;
      } else {
        await missionSlot.show('mission', Math.floor((elapsed / 1000) * fps));
      }
    } else {
      missionSlot.hide();
    }

    // 3. #scoreslide (full-screen, includes #leagueoverlay color logo)
    const slideActive = slideState && t >= slideState.startAt && t < slideState.endAt;
    if (slideActive) {
      const elapsed = t - slideState.startAt;
      await slideSlot.show(slideState.clipName, Math.floor((elapsed / 1000) * fps));
      leagueSlot.hide();
    } else {
      slideSlot.hide();
      if (slideState && t >= slideState.endAt) slideState = null;
      if (isLeague) {
        await leagueSlot.show('league_watermark', 0);
      } else {
        leagueSlot.hide();
      }
    }

    // 4. #majorshouts (FINISH! / GAME! / VICTORY / DEFEAT / #victory)
    if (matchEndState && t >= matchEndState.startAt && t < matchEndState.endAt) {
      const elapsed = t - matchEndState.startAt;
      await shoutSlot.show('match_end', Math.floor((elapsed / 1000) * fps));
    } else if (shoutState) {
      const elapsed = t - shoutState.startAt;
      if (elapsed < 0 || elapsed >= shoutState.duration) {
        shoutSlot.hide();
        if (elapsed >= shoutState.duration) shoutState = null;
      } else {
        await shoutSlot.show(shoutState.clipName, Math.floor((elapsed / 1000) * fps));
      }
    } else {
      shoutSlot.hide();
    }
  }

  function destroy() {
    for (const name of [...clipCache.keys()]) closeClip(name);
    refSlot.destroy();
    missionSlot.destroy();
    leagueSlot.destroy();
    slideSlot.destroy();
    shoutSlot.destroy();
  }

  window.__liveVersusHUD = { onMission, onRoundStart, onRoundEnd, update, destroy, root };
};
