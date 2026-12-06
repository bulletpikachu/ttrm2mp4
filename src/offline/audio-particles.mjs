import {createHash} from 'node:crypto';

// Only the separate audio-only process installs this hook. Leaf particles keep
// their lifetime, removal/reuse order and the original XY update (including its
// random draws). Their unused visual properties need no animation. Non-leaf
// particles and subclasses retain the complete original update.
export function patchAudioOnlyParticles(source){
  const marker='},h.ParseSimpleParticleOptions=function(e){';
  if(source.split(marker).length!==2)throw Error('Pinned audio-only particle patch mismatch');
  const start=source.indexOf('h.Particle=class'),end=source.indexOf(marker,start);
  if(start<0||createHash('sha256').update(source.slice(start,end+1)).digest('hex')!=='bb74dac60221896a55c2f508472fe75fcdd65cc1c171fc452883cefb359b3b6a')throw Error('Pinned particle implementation changed; audio-only optimization requires revalidation');
  const hook=`},window.__installAudioOnlyParticles=()=>{if(window.__audioOnlyParticleStats)throw Error("Audio-only particles already installed");const prototype=h.Particle.prototype,original=prototype.progress,stats=window.__audioOnlyParticleStats={enabled:true,updates:0,fallbacks:0};prototype.progress=function(e){stats.updates++;if(this.children.length||Object.getPrototypeOf(this)!==prototype){stats.fallbacks++;return original.call(this,e)}this.progressLifetime(e)||this.progressXYSpeed(e)}},h.ParseSimpleParticleOptions=function(e){`;
  return source.replace(marker,hook);
}
