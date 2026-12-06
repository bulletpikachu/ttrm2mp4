import {createHash,randomUUID} from 'node:crypto';
import {mkdir,readFile,rename,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');

const minimalBgNames=[
  '1fa','2fa','2fb','3fa','3fb','4fa','4fb','5fa','5fb','5fc',
  '6fa','6fb','7fa','7fb','7fc','7fd','8fa','8fb','9fa','9fb','9fc','10fa',
];

const sharedExtrasPaths=[
  '/res/ruler.png',
  '/res/rulerpb.png',
  '/res/panelsoil/stars.png',
  '/res/panelsoil/stars_mask.png',
  '/res/panelsoil/moon.png',
  '/res/panelsoil/gradient.png',
  '/res/panelsoil/edge.png',
  ...minimalBgNames.map(name=>`/res/bg/zenith/${name}.jpg`),
];

export function zenithPanelTier(width,graphics='high',nozenithanim=false){
  if(graphics==='minimal'||nozenithanim)return null;
  const preset=graphics??'low';
  if(width>2048)return {low:'1x',medium:'2x',high:'4x',ultra:'4x'}[preset]??'4x';
  if(width>1400)return {low:'hx',medium:'1x',high:'2x',ultra:'2x'}[preset]??'2x';
  return {low:'hx',medium:'1x',high:'1x',ultra:'2x'}[preset]??'1x';
}

export function extractPanelSoilUrls(tetrioSource,tier){
  if(!tier)return [];
  const pattern=new RegExp(`/res/panelsoil/zenith/${tier}/[^"'\`\\s]+`,'g');
  const matches=tetrioSource.match(pattern);
  if(!matches?.length)throw Error(`Could not locate Zenith tower ${tier} assets in pinned client`);
  return [...new Set(matches)].sort();
}

export function parseDynamicBgmBuffers(bytes){
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  let offset=0;
  const u8=()=>{if(offset>=view.byteLength)throw Error('Unexpected end of RCD file');return view.getUint8(offset++);};
  const u16=()=>{if(offset+2>view.byteLength)throw Error('Unexpected end of RCD file');const value=view.getUint16(offset,true);offset+=2;return value;};
  const u32=()=>{if(offset+4>view.byteLength)throw Error('Unexpected end of RCD file');const value=view.getUint32(offset,true);offset+=4;return value;};
  const f32=()=>{if(offset+4>view.byteLength)throw Error('Unexpected end of RCD file');const value=view.getFloat32(offset,true);offset+=4;return value;};
  const str=length=>{let text='';for(let i=0;i<length;i++)text+=String.fromCharCode(u8());return text;};
  if(str(4)!=='tRCD')throw Error('Invalid Zenith dynamic music descriptor');
  const major=u32(),minor=u32();
  if(major!==1||minor!==0)throw Error(`Unsupported RCD version ${major}.${minor}`);
  u16(); // entry
  const timingCount=u8();
  for(let i=0;i<timingCount;i++){f32();u8();}
  const paramCount=u8();
  for(let i=0;i<paramCount;i++)str(u8());
  const bufferCount=u8();
  const buffers=[];
  for(let i=0;i<bufferCount;i++)buffers.push(str(u8()));
  return buffers;
}

function manifestPathSet(manifest){
  const paths=new Set();
  for(const key of Object.keys(manifest.entries||{})){
    const space=key.indexOf(' ');
    if(space>0)try{paths.add(new URL(key.slice(space+1)).pathname);}catch{}
  }
  return paths;
}

async function fetchWithRetry(url,{signal,fetchImpl=fetch}={}){
  let lastError;
  for(let attempt=0;attempt<3;attempt++){
    if(signal?.aborted)throw Error('Download cancelled');
    try{
      const response=await fetchImpl(url,{signal});
      if(!response.ok)throw Error(`HTTP ${response.status}`);
      const bytes=Buffer.from(await response.arrayBuffer());
      const type=response.headers.get('content-type')||'application/octet-stream';
      return {bytes,type};
    }catch(error){
      if(signal?.aborted)throw Error('Download cancelled');
      lastError=error;
    }
  }
  throw Error(`Could not download ${new URL(url).pathname}: ${lastError.message}`);
}

export async function ensureQuickPlayExtras({
  directory,
  width=1920,
  graphics='high',
  nozenithanim=false,
  signal,
  onProgress=()=>{},
  fetchImpl=fetch,
}){
  directory=path.resolve(directory);
  const manifestFile=path.join(directory,'manifest.json');
  const manifest=JSON.parse(await readFile(manifestFile,'utf8'));
  if(manifest.format!==1||!manifest.entries||typeof manifest.game!=='string'||!manifest.entries[manifest.game]){
    throw Error('Incomplete TETR.IO game files. Run prepare-client first.');
  }
  const gameEntry=manifest.entries[manifest.game];
  const tetrioSource=await readFile(path.join(directory,'objects',gameEntry.hash),'utf8');
  const tier=zenithPanelTier(width,graphics,nozenithanim);
  const existingPaths=manifestPathSet(manifest);
  const objectsDir=path.join(directory,'objects');
  await mkdir(objectsDir,{recursive:true});

  const hardVersionQuery=manifest.hardVersion?`?hv=${encodeURIComponent(manifest.hardVersion)}`:'';
  const rcdPath='/res/bgm/zenith.rcd';
  const rcdUrl=`https://tetr.io${rcdPath}${hardVersionQuery}`;
  const updatedEntries={...manifest.entries};
  let downloaded=0,bytesDownloaded=0;

  let rcdBytes;
  if(existingPaths.has(rcdPath)){
    const key=Object.keys(manifest.entries).find(entryKey=>new URL(entryKey.slice(4)).pathname===rcdPath);
    rcdBytes=await readFile(path.join(objectsDir,manifest.entries[key].hash));
  }else{
    onProgress({stage:'Downloading Quick Play extras',progress:0.02,files:0,bytes:0});
    const fetched=await fetchWithRetry(rcdUrl,{signal,fetchImpl});
    rcdBytes=fetched.bytes;
    const hash=digest(rcdBytes);
    await writeFile(path.join(objectsDir,hash),rcdBytes);
    updatedEntries[`GET ${rcdUrl}`]={hash,status:200,type:fetched.type};
    existingPaths.add(rcdPath);
    downloaded++;bytesDownloaded+=rcdBytes.length;
  }

  const stemPaths=parseDynamicBgmBuffers(rcdBytes).map(name=>`/res/bgm/zenith/${name}.ogg`);
  const panelPaths=extractPanelSoilUrls(tetrioSource,tier);
  const requiredPaths=[...sharedExtrasPaths,...stemPaths,...panelPaths];
  const missingPaths=requiredPaths.filter(assetPath=>!existingPaths.has(assetPath));

  if(!missingPaths.length&&downloaded===0){
    return {tier,downloaded:0,total:requiredPaths.length+1,bytes:0};
  }

  const totalToDownload=missingPaths.length+downloaded;
  let completed=downloaded,lastReport=0;
  const report=(force=false)=>{
    const now=Date.now();
    if(!force&&now-lastReport<150)return;
    lastReport=now;
    onProgress({
      stage:`Downloading Quick Play extras (${completed} / ${totalToDownload})`,
      progress:Math.min(0.98,completed/Math.max(1,totalToDownload)),
      files:completed,
      bytes:bytesDownloaded,
    });
  };
  report(true);

  const concurrency=16;
  let cursor=0;
  async function worker(){
    while(cursor<missingPaths.length){
      if(signal?.aborted)throw Error('Download cancelled');
      const assetPath=missingPaths[cursor++];
      const url=`https://tetr.io${assetPath}`;
      const {bytes,type}=await fetchWithRetry(url,{signal,fetchImpl});
      const hash=digest(bytes);
      await writeFile(path.join(objectsDir,hash),bytes);
      updatedEntries[`GET ${url}`]={hash,status:200,type};
      completed++;downloaded++;bytesDownloaded+=bytes.length;
      report();
    }
  }
  await Promise.all(Array.from({length:Math.min(concurrency,missingPaths.length)},worker));
  if(signal?.aborted)throw Error('Download cancelled');

  const nextManifest={...manifest,entries:updatedEntries};
  const staged=path.join(directory,`.manifest.${randomUUID()}.json`);
  try{
    await writeFile(staged,JSON.stringify(nextManifest,null,2));
    await rename(staged,manifestFile);
  }catch(error){
    await rm(staged,{force:true}).catch(()=>{});
    throw error;
  }
  onProgress({stage:'Quick Play extras ready',progress:1,files:completed,bytes:bytesDownloaded});
  return {tier,downloaded,total:requiredPaths.length+1,bytes:bytesDownloaded};
}
