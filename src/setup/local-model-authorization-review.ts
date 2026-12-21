import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readSync, realpathSync, unlinkSync,
  writeFileSync, type BigIntStats } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { normalizeApiKeys } from '../auth/middleware.js';
import { validateConfig } from '../config/loader.js';
import { modelProviderIds } from '../providers/model-hub-config.js';
import { requireModelHubStoragePlatform } from '../secrets/model-hub-storage-platform.js';
import { assertLocalRelayPromptProfile, defaultLocalRelayPort, explicitRelayModels, makeLocalRelayConfig, serializeLocalRelayConfig } from './local-model-relay.js';

const configLimit=16_384;
const sha256=(text:string)=>createHash('sha256').update(text,'utf8').digest('hex');
const sameObject=(a:BigIntStats,b:BigIntStats)=>a.dev===b.dev&&a.ino===b.ino;
const sameRevision=(a:BigIntStats,b:BigIntStats)=>
  sameObject(a,b)&&a.ctimeNs===b.ctimeNs&&a.mtimeNs===b.mtimeNs&&a.size===b.size;
const badConfig=()=>new Error('Use an unmodified private gateway.json from setup-model-relay. No active configuration was changed.');
const reviewMismatch=()=>new Error('The review digest does not match the current configuration and exact models. Run the preview again.');
const isDigest=(value:string)=>/^[0-9a-f]{64}$/.test(value);

function readPrivateConfig(path:string,uid:bigint){
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const stat=fstatSync(fd,{bigint:true});
    if(!stat.isFile()||stat.uid!==uid||(stat.mode&0o7777n)!==0o600n||stat.nlink!==1n||
      stat.size<1n||stat.size>BigInt(configLimit)) throw badConfig();
    const bytes=Buffer.alloc(Number(stat.size)+1);
    let read=0;
    while(read<bytes.length){
      const count=readSync(fd,bytes,read,bytes.length-read,read);
      if(!count) break;
      read+=count;
    }
    if(BigInt(read)!==stat.size||!sameRevision(stat,fstatSync(fd,{bigint:true}))||
      !sameRevision(stat,lstatSync(path,{bigint:true}))) throw badConfig();
    const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes.subarray(0,read));
    return {text,stat};
  } finally {closeSync(fd);}
}

function interpret(source:string,dir:string){
  // Only the exact installer shape is accepted. Do not copy deployment
  // overrides, arbitrary configuration, alternate authors, or plaintext keys.
  try {
    const raw=JSON.parse(source);
    const config=validateConfig(raw);
    assertLocalRelayPromptProfile(config);
    const hub=config.modelHub!;
    const auth=normalizeApiKeys(config.auth?.apiKeys);
    const id=hub.credentialManagement?.mode==='encrypted-local'?hub.credentialManagement.storeId:undefined;
    const issuance=hub.universalKeys?.storeId;
    if(auth.length!==2||!id||!issuance||id===issuance||auth[0]!.key===auth[1]!.key||
      !auth.every(entry=>/^sha256:[a-f0-9]{64}$/.test(entry.key))) throw badConfig();
    const approved:string[]=[], discovery:string[]=[];
    for (const name of Object.keys(raw.modelHub)) {
      const provider=modelProviderIds.find(id=>id===name);
      if(!provider) continue;
      const slot=hub[provider]!;
      if(!slot.models.length) discovery.push(provider);
      else approved.push(...slot.models.map(model=>provider+'/'+model));
    }
    const build=(aliases:readonly string[],remaining:readonly string[])=>makeLocalRelayConfig(dir,
      explicitRelayModels(aliases,remaining),auth[0]!.key,auth[1]!.key,{vault:id,issuance},config.port);
    if(serializeLocalRelayConfig(build(approved,discovery))!==source) throw badConfig();
    return {approved,discovery,build,config};
  } catch {throw badConfig();}
}

function proposedConfig(source:ReturnType<typeof interpret>,aliases:readonly string[]){
  const targets=new Set(aliases.map(alias=>alias.split('/')[0]!));
  if(!aliases.length||[...targets].some(provider=>!source.discovery.includes(provider)))
    throw new Error('Select only models whose provider is currently configured as discovery-only.');
  const candidate=source.build([...source.approved,...aliases],source.discovery.filter(provider=>!targets.has(provider)));
  assertLocalRelayPromptProfile(validateConfig(candidate));
  return serializeLocalRelayConfig(candidate);
}

type CandidateSlot = 'primary'|'next';

function candidateSlot(value:unknown):CandidateSlot {
  if(value==='primary'||value==='next') return value;
  throw new Error('Use primary or next for --candidate-slot.');
}

function candidateFilename(slot:CandidateSlot):string {
  return slot==='next' ? 'gateway.authorized.next.json' : 'gateway.authorized.json';
}

function reviewDigests(source:string,candidate:string,slot:CandidateSlot) {
  const sourceSha256=sha256(source), candidateSha256=sha256(candidate);
  // Preserve every existing primary-slot review. A next-slot approval is not
  // a primary-slot approval even when both configurations have the same bytes.
  const commitment=slot==='primary'
    ? ['sigilrail:local-relay-configuration-review:v1',sourceSha256,candidateSha256]
    : ['sigilrail:local-relay-configuration-review:v2',slot,sourceSha256,candidateSha256];
  return {sourceSha256,candidateSha256,reviewDigest:sha256(JSON.stringify(commitment))};
}

type PrivateRelayFiles = {
  uid:bigint; directory:number; dir:string; candidatePath:string; source:string;
  checkDirectory:()=>void; checkSource:()=>void;
};

function withPrivateRelayFiles<T>(configFile:string,slot:CandidateSlot,run:(files:PrivateRelayFiles)=>T):T {
  requireModelHubStoragePlatform('Model Hub encrypted credential store');
  const processUid=process.getuid?.();
  if(processUid===undefined) throw badConfig();
  const sourcePath=resolve(configFile), dir=dirname(sourcePath), uid=BigInt(processUid);
  if(basename(sourcePath)!=='gateway.json') throw badConfig();
  let directory:number|undefined;
  try {
    directory=openSync(dir,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
    const originalDirectory=fstatSync(directory,{bigint:true});
    const checkDirectory=()=>{
      const current=lstatSync(dir,{bigint:true});
      if(!current.isDirectory()||!sameObject(current,originalDirectory)||current.uid!==uid||
        (current.mode&0o7777n)!==0o700n||realpathSync(dir)!==dir) throw badConfig();
    };
    checkDirectory();
    const {text:source,stat}=readPrivateConfig(sourcePath,uid);
    const candidatePath=join(dir,candidateFilename(slot));
    const checkSource=()=>{
      checkDirectory();
      const current=readPrivateConfig(sourcePath,uid);
      if(!sameRevision(stat,current.stat)||current.text!==source) throw reviewMismatch();
    };
    return run({uid,directory,dir,candidatePath,source,checkDirectory,checkSource});
  } catch (error) {
    // Never echo operating system details involving caller-controlled paths.
    if((error as NodeJS.ErrnoException).code) throw badConfig();
    throw error;
  } finally {
    if(directory!==undefined) closeSync(directory);
  }
}

/** Offline deployment review only. Never starts or modifies a running Gateway or either store. */
export function reviewLocalModelRelayAuthorization(configFile:string,aliases:readonly string[],approvedDigest?:string,slotValue:unknown='primary'){
  const slot=candidateSlot(slotValue);
  // Fail before reflecting invalid or credential-like command arguments in the review.
  if(!aliases.length) throw new Error('Specify at least one exact provider/model alias to authorize.');
  explicitRelayModels(aliases,[]);
  if(approvedDigest!==undefined&&!isDigest(approvedDigest)) throw reviewMismatch();
  return withPrivateRelayFiles(configFile,slot,({uid,directory,dir,candidatePath,source,checkDirectory,checkSource})=>{
    const active=interpret(source,dir);
    const bytes=proposedConfig(active,aliases);
    const digests=reviewDigests(source,bytes,slot);
    const status={authorizationApplied:false,...digests,addedAliases:[...aliases],
      preservedAliases:active.approved,caller:'key:model-issuer',candidatePath,
      ...(slot==='next'?{candidateSlot:slot}:{}),
      ...(active.config.port!==defaultLocalRelayPort?{loopbackPort:active.config.port}:{})};
    checkSource();
    if(approvedDigest===undefined) return {mode:'preview-only',...status};
    if(approvedDigest!==digests.reviewDigest) throw reviewMismatch();

    // Separate file, create only. Never rename over a user's config or open an
    // existing output, and never write half a candidate under its public name.
    const temporary=join(dir,'.local-relay-review-'+randomUUID());
    let fd:number|undefined, created:BigIntStats|undefined, published=false;
    try {
      fd=openSync(temporary,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
      created=fstatSync(fd,{bigint:true});
      if(!created.isFile()||created.uid!==uid||(created.mode&0o7777n)!==0o600n||created.nlink!==1n) throw badConfig();
      writeFileSync(fd,bytes,'utf8');
      fsyncSync(fd);
      checkSource();
      const staged=fstatSync(fd,{bigint:true});
      if(!sameRevision(staged,lstatSync(temporary,{bigint:true}))) throw badConfig();
      linkSync(temporary,candidatePath);
      published=true;
      checkDirectory();
      unlinkSync(temporary);
      created=undefined;
      fsyncSync(directory);
    } catch (error) {
      if(published) throw new Error('A candidate file may exist. Inspect it before use; no active configuration was changed.');
      if((error as NodeJS.ErrnoException).code==='EEXIST')
        throw new Error('The candidate path already exists. It was not overwritten.');
      throw new Error('Could not write a private authorization candidate. No active configuration was changed.');
    } finally {
      if(fd!==undefined) closeSync(fd);
      if(created) try {
        checkDirectory();
        if(sameObject(created,lstatSync(temporary,{bigint:true}))) unlinkSync(temporary);
      } catch { /* Leave uncertain data untouched. */ }
    }
    return {mode:'candidate-created',...status};
  });
}

/** Return the exact reviewed snapshot for one local startup, not a path to load again. */
export function loadReviewedLocalModelRelay(configFile:string,digest:string,slotValue:unknown='primary'){
  const slot=candidateSlot(slotValue);
  if(!isDigest(digest)) throw reviewMismatch();
  return withPrivateRelayFiles(configFile,slot,({uid,dir,candidatePath,source,checkSource})=>{
    const original=interpret(source,dir);
    const readCandidate=()=>{
      try { return readPrivateConfig(candidatePath,uid); }
      catch { throw new Error('The reviewed '+candidateFilename(slot)+' is missing, nonprivate, or changed while reading. No listener was started.'); }
    };
    const candidate=readCandidate();
    if(reviewDigests(source,candidate.text,slot).reviewDigest!==digest) throw reviewMismatch();
    const evaluated=interpret(candidate.text,dir);
    const retained=new Set(original.approved);
    const additions=evaluated.approved.filter(alias=>!retained.has(alias));
    // Reconstruct rather than trusting a matching digest to approve arbitrary
    // changes. This rejects removals, alternate principals/stores, and grants
    // outside the discovery-only slots of the same original installation.
    if(!additions.length||proposedConfig(original,additions)!==candidate.text) throw reviewMismatch();
    checkSource();
    const current=readCandidate();
    if(!sameRevision(candidate.stat,current.stat)||candidate.text!==current.text) throw reviewMismatch();
    return evaluated.config;
  });
}
