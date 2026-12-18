import {createHash,randomUUID} from 'node:crypto';
import {mkdir,readFile,rename,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');

export const defaultBattleSongs=[
  'back-water',
  'burning-heart',
  'hayate-no-sei',
  'ice-eyes',
  'ima-koso',
  'risky-area',
  'chiheisen-wo-koete',
  'moyase-toushi-yobisamase-tamashii',
  'naraku-heno-abyssmaze',
  'samurai-sword',
  'super-machine-soul',
  'uchuu-5239',
  'ultra-super-heros',
];

export function extractBattleSongs(tetrioSource){
  const match=tetrioSource?.match(/battle:\[([^\]]+)\]/);
  if(!match)return defaultBattleSongs;
  const list=[...match[1].matchAll(/"([^"]+)"/g)].map(m=>m[1]);
  return list.length?list:defaultBattleSongs;
}

export function selectBattleSong(seed,songs=defaultBattleSongs){
  const list=songs?.length?songs:defaultBattleSongs;
  const index=Math.abs(Number(seed)||0)%list.length;
  return list[index];
}

function manifestPathSet(manifest){
  const paths=new Set();
  for(const key of Object.keys(manifest.entries||{})){
    const space=key.indexOf(' ');
    if(space>0)try{paths.add(new URL(key.slice(space+1)).pathname);}catch{}
  }
  return paths;
}

async function fetchWithRetry(url,{signal,fetchImpl=fetch,optional=false}={}){
  let lastError;
  for(let attempt=0;attempt<3;attempt++){
    if(signal?.aborted)throw Error('Download cancelled');
    try{
      const response=await fetchImpl(url,{signal});
      if(response.status===404&&optional)return null;
      if(!response.ok)throw Error(`HTTP ${response.status}`);
      const bytes=Buffer.from(await response.arrayBuffer());
      const type=response.headers.get('content-type')||'application/octet-stream';
      return {bytes,type};
    }catch(error){
      if(signal?.aborted)throw Error('Download cancelled');
      lastError=error;
    }
  }
  if(optional)return null;
  throw Error(`Could not download ${new URL(url).pathname}: ${lastError.message}`);
}

export async function ensureLiveVersusExtras({
  directory,
  seed=0,
  isLeague=false,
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
  const battleSongs=extractBattleSongs(tetrioSource);
  const battleSong=selectBattleSong(seed,battleSongs);
  const existingPaths=manifestPathSet(manifest);
  const objectsDir=path.join(directory,'objects');
  await mkdir(objectsDir,{recursive:true});

  const desired=[
    {assetPath:`/res/bgm/${battleSong}.mp3`,optional:false},
    ...(isLeague?[
      {assetPath:'/res/bgm/asayake-no-taiyou.mp3',optional:false},
      {assetPath:'/res/bgm/in-sorrow-and-pains.mp3',optional:false},
      {assetPath:'/res/crystal.png',optional:true},
    ]:[]),
  ];

  const missing=desired.filter(item=>!existingPaths.has(item.assetPath));
  if(!missing.length){
    return {battleSong,downloaded:0,total:desired.length,bytes:0};
  }

  const updatedEntries={...manifest.entries};
  let downloaded=0,bytesDownloaded=0,completed=0;
  const total=missing.length;
  onProgress({stage:`Downloading live versus assets (0 / ${total})`,progress:0.05,files:0,bytes:0});

  await Promise.all(missing.map(async ({assetPath,optional})=>{
    if(signal?.aborted)throw Error('Download cancelled');
    const url=`https://tetr.io${assetPath}`;
    const fetched=await fetchWithRetry(url,{signal,fetchImpl,optional});
    completed++;
    if(fetched){
      const hash=digest(fetched.bytes);
      await writeFile(path.join(objectsDir,hash),fetched.bytes);
      updatedEntries[`GET ${url}`]={hash,status:200,type:fetched.type};
      downloaded++;
      bytesDownloaded+=fetched.bytes.length;
    }
    onProgress({
      stage:`Downloading live versus assets (${completed} / ${total})`,
      progress:Math.min(0.98,completed/Math.max(1,total)),
      files:completed,
      bytes:bytesDownloaded,
    });
  }));

  if(signal?.aborted)throw Error('Download cancelled');
  if(downloaded>0){
    const nextManifest={...manifest,entries:updatedEntries};
    const staged=path.join(directory,`.manifest.${randomUUID()}.json`);
    try{
      await writeFile(staged,JSON.stringify(nextManifest,null,2));
      await rename(staged,manifestFile);
    }catch(error){
      await rm(staged,{force:true}).catch(()=>{});
      throw error;
    }
  }
  onProgress({stage:'Live versus assets ready',progress:1,files:completed,bytes:bytesDownloaded});
  return {battleSong,downloaded,total:desired.length,bytes:bytesDownloaded};
}
