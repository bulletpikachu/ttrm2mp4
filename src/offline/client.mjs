import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {appearanceResponse} from './appearance.mjs';
import {patchAudioOnlyParticles} from './audio-particles.mjs';

export function patchClient(source,{audioOnlyParticles=false,appearance=null}={}) {
  function replace(needle, replacement) {
    if (source.split(needle).length !== 2) throw Error(`Pinned client patch mismatch: ${needle.slice(0, 80)}`);
    source = source.replace(needle, replacement);
  }
  replace('vt("entry_button").addEventListener("click",(function(e){let t=', 'vt("entry_button").addEventListener("click",(window.__offlineEntryBound=true,function(e){if(window.__offlineMode){An.login("offline","000000000000000000000000","offline-replay",!1);An.setRole("anon");document.body.classList.add("anon");vt("entry_form").classList.add("hidden");Dn.finish();return}let t=');
  replace('const s={get id(){return n.id},get state()', 'const s={get _ctx(){return n},get id(){return n.id},get state()');
  replace('oc=new o.Application({','window.__nativePixi=o,oc=new o.Application({');
  replace('window.DEVHOOK_LOAD_REPLAY_RAW=e=>', `window.__native={get games(){return ga},get soloReplay(){return Si},get app(){return oc},get foreground(){return ac},get pixi(){return window.__nativePixi},get settings(){return rt},get audio(){return Ia},get bgmCatalog(){return wa},get effects(){return Rl},get Zenith(){return tr.Zenith},get zenithAudioParams(){return {La,Sa,Ta,za}},get zenithEngine(){return fe},get zenithStats(){return ni.getZenithStats()},get background(){return Jl},get backgroundContainer(){return ec},hideMenus(){ji(!1)}};window.DEVHOOK_LOAD_REPLAY_RAW=e=>`);
  // The countdown can reveal a replay board after the tick that updates animations.
  // Give it the opening slide position before the exporter can draw it.
  replace(
    'case"slow":Tc.animate(this.self.hm.H.holder,{0:{"pivot.y":zs(Ic.x*this.H+1600)},1:{"pivot.y":zs(Ic.x*this.Hh)}},.5,a(.06,.18,.42,1.16));break;',
    `case "slow": {
      const holder = this.self.hm.H.holder;
      const startPivot = zs(Ic.x * this.H + 1600);
      if (this.options.display_replay || window.__liveVersus) holder.pivot.y = startPivot;
      Tc.animate(holder, {0: {"pivot.y": startPivot}, 1: {"pivot.y": zs(Ic.x * this.Hh)}}, .5, a(.06, .18, .42, 1.16));
      break;
    }`,
  );
  replace('if(a<=0)return null;const r=e.createBufferSource();r.buffer=b;', 'if(a<=0)return null;if(window.__offlineSfx){const q={buffer:b,offset:o.offset,length:o.len,gain:a,pan:s,rate:i,time:e.currentTime,stop:Infinity};window.__offlineSfx.push(q);const token={};C.set(token,{stop:(t=0)=>{q.stop=Math.min(q.stop,t||e.currentTime)}});return token}const r=e.createBufferSource();r.buffer=b;');
  replace('BgmKill:h,BgmFadeOut:_', '_context:e,BgmKill:h,BgmFadeOut:_');
  replace('async function p(t,l,p){if(o===t)return;', 'function p(...args){const task=__offlinePlayBgm(...args),jobs=window.__offlineBgmJobs??=new Set;jobs.add(task);task.then(()=>jobs.delete(task),()=>jobs.delete(task));return task}async function __offlinePlayBgm(t,l,p){if(o===t)return;if(window.__shardSfxOnly){(window.__shardBgmEvents??=[]).push({type:"play",song:t,time:e.currentTime+(p||0)});o=t;return;}');
  replace('function _(t=u){if(!0===rt.volume.disable)return;if(null==o)return;', 'function _(t=u){if(!0===rt.volume.disable)return;if(null==o)return;if(window.__shardSfxOnly){(window.__shardBgmEvents??=[]).push({type:"fadeOut",song:o,duration:t,time:e.currentTime});o=null;return;}');
  replace('await d(t);const u=await e.decodeAudioData(s.get(t).slice(0));','await d(t);const u=window.__offlineDecodedBgm?.get(t)??await e.decodeAudioData(s.get(t).slice(0));');
  replace('BgmLoadFile:d,BgmSetVolume:', 'BgmLoadFile:d,BgmPreloadDecoded:async t=>{await d(t);const buffers=window.__offlineDecodedBgm??=new Map;if(!buffers.has(t))buffers.set(t,await e.decodeAudioData(s.get(t).slice(0)))},BgmPreloadDynamic:async name=>{const cache=window.__offlineDecodedDynamic??=new Map;if(cache.has(name))return;const rcd=await(await fetch(`res/bgm/${name}.rcd${n}`)).arrayBuffer();const view=new DataView(rcd);let pos=14;const u8=()=>view.getUint8(pos++);const tc=u8();pos+=tc*5;const pc=u8();for(let i=0;i<pc;i++){const len=u8();pos+=len;}const bc=u8();const names=[];for(let i=0;i<bc;i++){const len=u8();let label="";for(let j=0;j<len;j++)label+=String.fromCharCode(u8());names.push(label)}const audioFiles=new Map,audioBuffers=new Map;for(let i=0;i<names.length;i++){const raw=await(await fetch(`res/bgm/${name}/${names[i]}.${t.extension}`)).arrayBuffer();audioFiles.set(i,raw);audioBuffers.set(i,await e.decodeAudioData(raw.slice(0)))}cache.set(name,{rcd,audioFiles,audioBuffers})},BgmSetVolume:');
  // Dynamic Zenith Tower music support for offline Quick Play extras rendering.
  replace(
    'if(wa[t].type===va.DYNAMIC)return void async function(t,s){if(!0===rt.volume.disable)return;const i=await(await fetch(`res/bgm/${t}.rcd${n}`)).arrayBuffer(),a=function(t,n){',
    'if(wa[t].type===va.DYNAMIC){const __buildDynamic=function(t,n){',
  );
  replace(
    'coding:new Set,queue:[],primaryGain:i,sameLayerGains:a,dynLayerGains:r,dynLayersList:l,randomStates:p,nextGcTime:0,requiredBuffers:new Set}}(i,t),l=a.comp.parts[a.comp.entry];if(await H(a,l.buffer),await N(a,l.buffer),r!==s)return;a.primaryGain.connect(c),o=t,B=a,L.push(a)}(t,l);',
    'coding:new Set,queue:[],primaryGain:i,sameLayerGains:a,dynLayerGains:r,dynLayersList:l,randomStates:p,nextGcTime:0,requiredBuffers:new Set}};const __cached=window.__offlineDecodedDynamic?.get(t);if(__cached){if(!0===rt.volume.disable)return;const a=__buildDynamic(__cached.rcd,t);for(const [k,v] of __cached.audioFiles)a.audioFiles.set(k,v);for(const [k,v] of __cached.audioBuffers)a.audioBuffers.set(k,v);if(r!==l)return;a.primaryGain.connect(c),o=t,B=a,L.push(a);return;}return void async function(t,s){if(!0===rt.volume.disable)return;const i=await(await fetch(`res/bgm/${t}.rcd${n}`)).arrayBuffer(),a=__buildDynamic(i,t),u=a.comp.parts[a.comp.entry];if(await H(a,u.buffer),await N(a,u.buffer),r!==s)return;a.primaryGain.connect(c),o=t,B=a,L.push(a)}(t,l);}',
  );
  replace(
    'function R(t,n,s){if(t.state===n)return;const i=e.currentTime,o=t.node.gain.value,a=n?1:0,r=s*Math.abs(a-o);t.node.gain.cancelScheduledValues(i),t.node.gain.setValueAtTime(o,i),t.node.gain.linearRampToValueAtTime(a,i+r),t.state=n;t.disableAtTime=n?Number.MAX_SAFE_INTEGER:i+r}',
    'function R(t,n,s){if(t.state===n)return;const i=e.currentTime,o=window.__quickplayExtras?(t._t1>t._t0?t._v0+(t._v1-t._v0)*Math.max(0,Math.min(1,(i-t._t0)/(t._t1-t._t0))):(t._v1??t.node.gain.value)):t.node.gain.value,a=n?1:0,r=s*Math.abs(a-o);t.node.gain.cancelScheduledValues(i),t.node.gain.setValueAtTime(o,i),t.node.gain.linearRampToValueAtTime(a,i+r),t._v0=o,t._t0=i,t._v1=a,t._t1=i+r,t.state=n;t.disableAtTime=n?Number.MAX_SAFE_INTEGER:i+r}',
  );
  replace(
    'function D(e,t=0){e.src.stop(t);for(let n=0;n<e.sameLayers.length;n++)e.sameLayers[n].stop(t);for(let n=0;n<e.part.dynLayers.length;n++){const s=e.dynLayers.get(e.part.dynLayers[n]);null!=s&&s.stop(t)}}',
    'function D(n,s=0){const when=window.__quickplayExtras?(s||e.currentTime):s;if(window.__quickplayExtras){if(when>=(n._stoppedAt??Infinity))return;n._stoppedAt=when;}n.src.stop(when);for(let i=0;i<n.sameLayers.length;i++)n.sameLayers[i].stop(when);for(let i=0;i<n.part.dynLayers.length;i++){const a=n.dynLayers.get(n.part.dynLayers[i]);null!=a&&a.stop(when)}}',
  );
  replace(
    'if(r&&l){n.dynLayers.get(o).stop(),n.dynLayers.delete(o)}',
    'if(r&&l){n.dynLayers.get(o).stop(window.__quickplayExtras?e.currentTime:0),n.dynLayers.delete(o)}',
  );
  replace(
    'n.requiredBuffers.has(s)||n.audioBuffers.delete(s)',
    'window.__quickplayExtras||n.requiredBuffers.has(s)||n.audioBuffers.delete(s)',
  );
  replace(
    'Si.on("start",(function(){vt("replaytools").classList.remove("disabled"),Ia.BgmPlaySmoothly("shiroi-hyoutan");',
    'Si.on("start",(function(){vt("replaytools").classList.remove("disabled"),window.__quickplayExtras||Ia.BgmPlaySmoothly("shiroi-hyoutan");',
  );
  replace(
    'Ia.BgmPlaySmoothly(document.body.classList.contains("inpair")||document.body.classList.contains("matchmaking")?"touhoudaiensei":t||"shikiichi-made-mousukoshi")',
    'window.__quickplayExtras?Ia.BgmFadeOut(.5):Ia.BgmPlaySmoothly(document.body.classList.contains("inpair")||document.body.classList.contains("matchmaking")?"touhoudaiensei":t||"shikiichi-made-mousukoshi")',
  );
  // Live versus presentation support (canonical layout, countdown, battle BGM, targeting, and Chromium DOM overlays).
  replace(
    'GlobalShout:function(t,n,s){if(e.c.IsServer())return;if(!e.hm.IsFullMode())return;if(!e.iom.IsLocal()&&!s)return;',
    'GlobalShout:function(t,n,s){if(e.c.IsServer())return;if(!e.hm.IsFullMode())return;if(!e.iom.IsLocal()&&!s)return;if(window.__liveVersus&&String(t).startsWith("mission"))window.__liveVersusHUD?.onMission(t,n);',
  );
  replace(
    'r.on("start",(function(){vt("replaytools").classList.remove("disabled"),Ia.BgmPlaySmoothly("shiroi-hyoutan");',
    'r.on("start",(function(){vt("replaytools").classList.remove("disabled"),Ia.BgmPlaySmoothly(window.__liveVersus&&window.__liveVersusBattleSong?window.__liveVersusBattleSong:"shiroi-hyoutan");',
  );
  replace(
    'r.on("garbage",(()=>l.getPos())),l.on("garbage",(()=>r.getPos()));',
    'r.on("garbage",(()=>l.getPos())),l.on("garbage",(()=>r.getPos())),window.__liveVersus&&(r.on("target",((e,t)=>{e===l.id&&l.setTargeted(t)})),r.on("enemy",((e,t)=>{e===l.id&&l.setEnemy(t)})),l.on("target",((e,t)=>{e===r.id&&r.setTargeted(t)})),l.on("enemy",((e,t)=>{e===r.id&&r.setEnemy(t)})));',
  );
  replace(
    'if(t=Qt(t),"multi"===e)t.display_replay=!0,t.countdown=!0,t.countdown_count=0,t.precountdown=700,t.prestart=50,t.mission="",t.zoominto="slow";',
    'if(t=Qt(t),"multi"===e){if(window.__liveVersus){const cinematic="cinematic"===t.zoominto;t.display_replay=!1,t.countdown=!0,t.countdown_count=Number.isFinite(t.countdown_count)?t.countdown_count:3,t.countdown_interval=Number.isFinite(t.countdown_interval)?t.countdown_interval:1e3,t.precountdown=Math.min(Number.isFinite(t.precountdown)?t.precountdown:700,cinematic?5e3:1e3),t.prestart=cinematic?Math.min(Number.isFinite(t.prestart)?t.prestart:1e3,1e3):50,t.mission=t.mission||"",t.zoominto=t.zoominto||"slow";}else t.display_replay=!0,t.countdown=!0,t.countdown_count=0,t.precountdown=700,t.prestart=50,t.mission="",t.zoominto="slow";}',
  );
  replace(
    'r.setGame(Zo[0].options),r.createGameHolder(),r.location(-.35,-.1,1,!0),r.startGame(),Zo[1].options.nosound=!0,l.setGame(Zo[1].options),l.createGameHolder(),l.location(.45,-.1,1,!0),l.startGame()',
    'window.__liveVersusHUD?.onRoundStart(o),r.setGame(Zo[0].options),r.createGameHolder(),r.location(window.__liveVersus?-.4:-.35,window.__liveVersus?0:-.1,1,!0),r.startGame(),Zo[1].options.nosound=!0,window.__liveVersus&&(Zo[1].options.mission=""),l.setGame(Zo[1].options),l.createGameHolder(),l.location(window.__liveVersus?.4:.45,window.__liveVersus?0:-.1,1,!0),l.startGame()',
  );
  replace(
    '("next"===oa||"normal"===oa&&vt("replaytools_button_nextround").classList.contains("active"))&&ca?(ni.setUnsafeTimeout((()=>{Zo=[],ea=null,sa=!1,ga.length=0}),"next"===oa?50:500),void ni.setUnsafeTimeout((()=>{t.endNow(),ca()}),"next"===oa?100:1e3)):',
    '("next"===oa||"normal"===oa&&vt("replaytools_button_nextround").classList.contains("active"))&&ca?(window.__liveVersus?(window.__liveVersusHUD?.onRoundEnd({hasNext:!0}),ni.setUnsafeTimeout((()=>{la.forEach((e=>e.endNow()))}),4500),ni.setUnsafeTimeout((()=>{Zo=[],ea=null,sa=!1,ga.length=0}),5900),void ni.setUnsafeTimeout((()=>{ca()}),6100)):(ni.setUnsafeTimeout((()=>{Zo=[],ea=null,sa=!1,ga.length=0}),"next"===oa?50:500),void ni.setUnsafeTimeout((()=>{t.endNow(),ca()}),"next"===oa?100:1e3))):',
  );
  replace(
    'Ia.BgmFadeOut(.2),ni.setUnsafeTimeout((()=>{ji(!0),Ia.BgmPlaySmoothly(document.body.classList.contains("inpair")||document.body.classList.contains("matchmaking")?"touhoudaiensei":ra||aa||"shikiichi-made-mousukoshi"),vt("replay").classList.add("hidden"),vt("replaytools").classList.add("hidden"),Zo=[],ea=null,sa=!1,ga.length=0}),500),void ni.setUnsafeTimeout((()=>{t.endNow()}),1e3)',
    'window.__liveVersus?(()=>{if(window.__shardHasNextRound){window.__liveVersusHUD?.onRoundEnd({hasNext:!0});ni.setUnsafeTimeout((()=>{la.forEach((e=>e.endNow()))}),4500);ni.setUnsafeTimeout((()=>{vt("replay").classList.add("hidden"),vt("replaytools").classList.add("hidden"),Zo=[],ea=null,sa=!1,ga.length=0}),6100);return;}const d=window.__liveVersusHUD?.onRoundEnd({hasNext:!1})||8e3;Ia.BgmFadeOut(.5);d>=6e3&&ni.setUnsafeTimeout((()=>{la.forEach((e=>e.endNow()))}),2800);ni.setUnsafeTimeout((()=>{ji(!0),vt("replay").classList.add("hidden"),vt("replaytools").classList.add("hidden"),Zo=[],ea=null,sa=!1,ga.length=0}),d);ni.setUnsafeTimeout((()=>{t.endNow()}),d+200)})():window.__shardHasNextRound?(ni.setUnsafeTimeout((()=>{vt("replay").classList.add("hidden"),vt("replaytools").classList.add("hidden"),Zo=[],ea=null,sa=!1,ga.length=0}),1e3),void ni.setUnsafeTimeout((()=>{t.endNow()}),1e3)):(Ia.BgmFadeOut(.2),ni.setUnsafeTimeout((()=>{ji(!0),Ia.BgmPlaySmoothly(document.body.classList.contains("inpair")||document.body.classList.contains("matchmaking")?"touhoudaiensei":ra||aa||"shikiichi-made-mousukoshi"),vt("replay").classList.add("hidden"),vt("replaytools").classList.add("hidden"),Zo=[],ea=null,sa=!1,ga.length=0}),500),void ni.setUnsafeTimeout((()=>{t.endNow()}),1e3))',
  );
  replace('i||document.body.classList.contains("banstatus_restrict")||hr.connect()', 'void 0');
  const video=appearance?.video;
  if (video && Object.keys(video).length) {
    replace('function bt(){const e=localStorage.getItem("userConfig");',
      'function bt(){__offlineLoadConfig();Object.assign(rt.video,'+JSON.stringify(video)+')}function __offlineLoadConfig(){const e=localStorage.getItem("userConfig");');
  }
  const minos=appearance?.assets?.['/res/skins/minos/connected.png'];
  const ghost=appearance?.assets?.['/res/skins/ghost/connected.png'];
  if (minos || ghost) {
    const start='Hc=(()=>{function e(e,t,n=255,s=1,i={}){let a=Wc[e]';
    const connected=(minos?'Wc.tetrio=Wc.connected_test;':'')+(ghost?'Rc.tetrio=Rc.connected_test;':'');
    replace(start,'Hc=(()=>{'+connected+start.slice('Hc=(()=>{'.length));
  }
  return audioOnlyParticles?patchAudioOnlyParticles(source):source;
}

export async function importReplay(page, {replay, singleplayer, rounds}) {
  // Local files do not need the online replay ID check.
  const raw = JSON.stringify({...replay, id: null, shortid: null});
  await page.evaluate(({raw, filename}) => {
    const data = new DataTransfer();
    data.items.add(new File([raw], filename, {type: 'application/json'}));
    document.getElementById('menus').dispatchEvent(new DragEvent('drop', {bubbles: true, dataTransfer: data}));
  }, {raw, filename: singleplayer ? 'input.ttr' : 'input.ttrm'});
  const startSelector = singleplayer ? '#watchreplay_results' : '#multilog .multilog_result';
  const controls = page.locator(startSelector);
  await controls.first().waitFor({state: 'visible'});
  if (!singleplayer && await controls.count() !== rounds.length) throw Error('Native client did not import every round.');
  return startSelector;
}

export async function createLocalClientStore(directory, options={}) {
  const manifest = JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8'));
  if (manifest.format !== 1) throw Error('Unsupported local client format. Run npm run prepare-client -- replay.ttrm.');
  const entries = new Map(Object.entries(manifest.entries));
  const byPath = new Map();
  for (const [key, value] of entries) {
    const space = key.indexOf(' '), url = new URL(key.slice(space + 1));
    byPath.set(`${key.slice(0, space)} ${url.origin}${url.pathname}`, value);
  }
  const bodies = new Map(), missing = new Set(), appearanceUsed = new Set();
  async function body(entry) {
    if (!bodies.has(entry.hash)) {
      const bytes = await readFile(path.join(directory, 'objects', entry.hash));
      if (createHash('sha256').update(bytes).digest('hex') !== entry.hash) throw Error(`Corrupt local client object ${entry.hash}`);
      bodies.set(entry.hash, bytes);
    }
    return bodies.get(entry.hash);
  }
  return {manifest,missing,appearanceUsed,async response(method,address){
    const url=new URL(address),key=`${method} ${url.href}`;
    const custom=method==='GET'?appearanceResponse(options.appearance,url):null;
    if(custom){appearanceUsed.add(url.pathname);return custom;}
    const entry=entries.get(key)||byPath.get(`${method} ${url.origin}${url.pathname}`);
    if(!entry){missing.add(key);return null;}
    let bytes=await body(entry);
    if(url.pathname==='/js/tetrio.js')bytes=Buffer.from(patchClient(bytes.toString('utf8'),options));
    return{status:entry.status,headers:{'content-type':entry.type,'access-control-allow-origin':'*'},body:bytes};
  }};
}

export async function attachLocalClient(context, directory, {appearanceFile,...options}={}, electronApp=null) {
  let cache;
  if(electronApp){
    const {audioOnlyParticles}=options;
    const manifest=await electronApp.evaluate(async(_,config)=>global.__replayInstallLocalClient(config),{directory,appearanceFile,options:{audioOnlyParticles}});
    const missing=new Set(),appearanceUsed=new Set();
    cache={manifest,missing,appearanceUsed,transport:'electron-protocol',async refresh(){
      const stats=await electronApp.evaluate(()=>global.__replayLocalClientStats());
      for(const key of stats.missing)missing.add(key);
      for(const address of stats.appearanceUsed)appearanceUsed.add(address);
    }};
  }else{
    cache=await createLocalClientStore(directory,options);cache.transport='playwright-route';
    await context.route('**/*', async route => {
      const req=route.request(),response=await cache.response(req.method(),req.url());
      if(!response){await route.abort('internetdisconnected');return;}
      await route.fulfill(response);
    });
  }
  await context.routeWebSocket('**/*', ws => ws.close());
  // Stronger than a request allowlist: Chromium's network itself is offline.
  // Cached routes/protocol responses remain available; accidental requests fail.
  await context.setOffline(true);
  return cache;
}
