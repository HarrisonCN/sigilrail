import { type KeyObject } from 'node:crypto';
import { type ReadStream, type WriteStream } from 'node:tty';
import { assertIndependentLocalRelayRoots, assertNoInheritedLocalRelayRoots,
  importUniversalIntegrityKey, type LocalRelayRoots } from '../secrets/model-hub-key-custody.js';
import { requireModelHubStoragePlatform } from '../secrets/model-hub-storage-platform.js';

const size=43;
const promptTimeoutMs=120_000;
const promptSignals=['SIGINT','SIGTERM','SIGHUP','SIGQUIT'] as const;

function unpaddedBase64UrlByte(c:number):boolean {
  return (c>=65&&c<=90)||(c>=97&&c<=122)||(c>=48&&c<=57)||c===45||c===95;
}

/** One bounded root with terminal echo disabled. Never log the input or interpolate it into an error. */
function readLocalRoot(input:ReadStream,output:WriteStream,label:string):Promise<KeyObject> {
  const priorMode=input.isRaw;
  return new Promise((resolve,reject)=>{
    const bytes=Buffer.alloc(size);
    let used=0, finished=false;
    const invalid=()=>new Error('Expected one canonical 32-byte Base64URL root. No changes were made.');
    const cancelled=()=>new Error('Local relay root entry cancelled. No changes were made.');
    const timer=setTimeout(()=>finish(new Error('Local relay root entry timed out. No changes were made.')),promptTimeoutMs);
    const onCancel=()=>finish(cancelled());
    const finish=(error?:Error,key?:KeyObject)=>{
      if(finished)return;
      finished=true;clearTimeout(timer);bytes.fill(0);
      input.removeListener('data',onData);
      input.removeListener('end',onCancel);
      input.removeListener('error',onCancel);
      for(const signal of promptSignals)process.removeListener(signal,onCancel);
      input.pause();
      try {input.setRawMode(priorMode);output.write('\n');}
      catch {reject(new Error('Could not restore the interactive terminal. No changes were made.'));return;}
      if(error)reject(error);
      else resolve(key!);
    };
    const onData=(chunk:Buffer)=>{
      if(!Buffer.isBuffer(chunk)){finish(invalid());return;}
      try {
        for(let i=0;i<chunk.length;i++){
          const c=chunk[i]!;
          if(c===3||c===4){finish(cancelled());return;}
          if(c===8||c===127){if(used>0)bytes[--used]=0;continue;}
          if(c===10||c===13){
            // Ignore the LF of a single CRLF only, never silently consume a second paste.
            if(used!==size || (i+1!==chunk.length && !(c===13&&i+2===chunk.length&&chunk[i+1]===10))){
              finish(invalid());return;
            }
            try {finish(undefined,importUniversalIntegrityKey(bytes.toString('ascii')));}
            catch {finish(invalid());}
            return;
          }
          if(!unpaddedBase64UrlByte(c)||used===size){finish(invalid());return;}
          bytes[used++]=c;
        }
      } finally {chunk.fill(0);}
    };
    try {
      input.setRawMode(true);
      for(const signal of promptSignals)process.once(signal,onCancel);
      input.once('end',onCancel);
      input.once('error',onCancel);
      input.on('data',onData);
      output.write(label+' (hidden; Ctrl+C cancels): ');
      input.resume();
    } catch {finish(new Error('Could not start protected terminal input. No changes were made.'));}
  });
}

/** Privileged foreground operator handoff. The two roots are never exported to process.env or saved. */
export async function promptLocalRelayRoots():Promise<LocalRelayRoots> {
  requireModelHubStoragePlatform('Model Hub encrypted credential store');
  if (!process.stdin.isTTY || !process.stdout.isTTY || process.stdin.isRaw || process.stdin.readableEnded ||
      typeof process.stdin.setRawMode!=='function')
    throw new Error('--prompt-roots requires a private interactive terminal.');
  assertNoInheritedLocalRelayRoots();
  const vault=await readLocalRoot(process.stdin,process.stdout,'Provider Vault storage root');
  const issuance=await readLocalRoot(process.stdin,process.stdout,'SI Key store storage root');
  const roots=Object.freeze({vault,issuance});
  assertIndependentLocalRelayRoots(roots);
  return roots;
}
