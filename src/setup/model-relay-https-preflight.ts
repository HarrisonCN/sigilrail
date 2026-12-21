import { X509Certificate } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isIP } from 'node:net';
import { blocksModelHub } from '../gateway/model-hub-boundary.js';
import type { GatewayConfig } from '../utils/types.js';

const maxCertificateBytes=16*1024;
const dnsLabel=/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const dnsSuffix=/^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const certificatePem=/^-----BEGIN CERTIFICATE-----\r?\n([A-Za-z0-9+/=\r\n]+)\r?\n-----END CERTIFICATE-----(?:\r?\n)?$/;

export function parsePlannedModelRelayBaseUrl(value:string):URL {
  const invalid=()=>new Error('Use an explicit canonical HTTPS DNS address ending in /v1. Do not include credentials, a query, or a fragment.');
  if (typeof value!=='string'||value.length>275||!/^[\x21-\x7e]+$/.test(value)) throw invalid();
  let url:URL;
  try {url=new URL(value);} catch {throw invalid();}
  const parts=url.hostname.split('.');
  if (url.protocol!=='https:'||value!==url.origin+'/v1'||url.href!==value||url.username||url.password||
      url.hostname.length>253||isIP(url.hostname)||parts.length<2||parts.some(part=>!dnsLabel.test(part))||
      !dnsSuffix.test(parts[parts.length-1]!)||['localhost','local','internal','lan','home'].includes(parts[parts.length-1]!)||
      (url.port!==''&&Number(url.port)<1)) throw invalid();
  return url;
}

async function readPublicCertificate(path:string,role:'leaf'|'CA'):Promise<X509Certificate> {
  const invalid=()=>new Error('Supply one readable public PEM '+role+' certificate (at most 16 KiB), not a directory, private key or bundle.');
  try {
    const file=await open(path,constants.O_RDONLY|constants.O_NONBLOCK);
    try {
      const info=await file.stat();
      if(!info.isFile()||info.size<1||info.size>maxCertificateBytes)throw invalid();
      const bytes=Buffer.alloc(info.size+1);
      try {
        let used=0;
        while(used<bytes.length){
          const {bytesRead}=await file.read(bytes,used,bytes.length-used,used);
          if(!bytesRead)break;
          used+=bytesRead;
        }
        if(used!==info.size||bytes.subarray(0,used).some(c=>c>127))throw invalid();
        const match=certificatePem.exec(bytes.toString('ascii',0,used));
        if(!match)throw invalid();
        const base64=match[1]!.replace(/[\r\n]/g,'');
        const der=Buffer.from(base64,'base64');
        if(der.toString('base64')!==base64)throw invalid();
        const leaf=new X509Certificate(der);
        if(leaf.ca!==(role==='CA')||!leaf.raw.equals(der))throw invalid();
        return leaf;
      } finally {bytes.fill(0);}
    } finally {await file.close();}
  } catch {throw invalid();}
}

/** Read-only planning check. No DNS, sockets, forwarded headers, credentials, or writes. */
export async function inspectPlannedModelRelayHttps(config:GatewayConfig,baseUrl:string,leafFile:string,
  expectedFingerprint?:string,now=Date.now()) {
  const hub=config.modelHub;
  if(blocksModelHub(config)||!hub?.universalKeys||!hub.openaiCompatibleCatalog||!hub.openaiCompatibleInference)
    throw new Error('Preflight requires an existing direct-loopback SI Key relay configuration; it does not enable proxy or remote inference.');
  const url=parsePlannedModelRelayBaseUrl(baseUrl);
  if(expectedFingerprint!==undefined&&!/^[a-f0-9]{64}$/.test(expectedFingerprint))
    throw new Error('Expected certificate fingerprint must be 64 lowercase hexadecimal digits, without separators.');
  const leaf=await readPublicCertificate(leafFile,'leaf');
  if(!leaf.checkHost(url.hostname,{subject:'never',wildcards:true,partialWildcards:false,multiLabelWildcards:false,singleLabelSubdomains:false}))
    throw new Error('The leaf certificate DNS SAN does not match the explicitly selected host.');
  const from=Date.parse(leaf.validFrom), expiry=Date.parse(leaf.validTo);
  if(!Number.isFinite(now)||!Number.isFinite(from)||!Number.isFinite(expiry)||now<from||now>=expiry)
    throw new Error('The leaf certificate is not currently valid according to this machine clock.');
  const fingerprintSha256=leaf.fingerprint256.replaceAll(':','').toLowerCase();
  if(expectedFingerprint!==undefined&&expectedFingerprint!==fingerprintSha256)
    throw new Error('The leaf certificate does not match the expected SHA-256 fingerprint.');
  return {
    result:'offline-leaf-match' as const,
    plannedBaseUrl:url.href,
    leafFingerprintSha256:fingerprintSha256,
    leafNotAfter:new Date(expiry).toISOString(),
    fingerprintPinned:expectedFingerprint!==undefined,
    dns:'not-checked' as const,
    certificateChain:'not-checked' as const,
    liveTlsAndProxy:'not-checked' as const,
    siKeyRemoteAccess:'disabled' as const,
  };
}

const loopback='127.0.0.1';
const tlsDeadlineMs=3500;

export function parseModelRelayLoopbackPort(raw:string):number {
  if(typeof raw!=='string'||!/^[1-9][0-9]{0,4}$/.test(raw)||Number(raw)>65535)
    throw new Error('Loopback TLS port must be an explicit integer from 1 to 65535.');
  return Number(raw);
}

/** Optional authenticated TLS handshake only, to one explicitly chosen IPv4 loopback port. */
export async function inspectModelRelayLoopbackTls(
  report:Awaited<ReturnType<typeof inspectPlannedModelRelayHttps>>,port:number,caFile:string,
) {
  const host=parsePlannedModelRelayBaseUrl(report.plannedBaseUrl).hostname;
  parseModelRelayLoopbackPort(String(port));
  const ca=await readPublicCertificate(caFile,'CA');
  const {connect,checkServerIdentity}=await import('node:tls');
  await new Promise<void>((resolve,reject)=>{
    const failed=()=>new Error('Loopback TLS verification failed. Check the local listener, supplied CA chain and planned hostname.');
    let socket;
    try {
      socket=connect({host:loopback,port,servername:host,ca:ca.toString(),
        minVersion:'TLSv1.3',rejectUnauthorized:true,
        checkServerIdentity:(_name,certificate)=>checkServerIdentity(host,certificate)});
    } catch {reject(failed());return;}
    const peer=socket;
    let settled=false, authenticated=false;
    const finish=(error?:Error)=>{
      if(settled)return;
      settled=true;clearTimeout(timer);peer.destroy();
      if(error)reject(error);
      else resolve();
    };
    const timer=setTimeout(()=>finish(new Error('Loopback TLS verification timed out.')),tlsDeadlineMs);
    peer.once('error',()=>finish(failed()));
    peer.once('close',()=>finish(authenticated?undefined:failed()));
    peer.once('secureConnect',()=>{
      if(!peer.authorized||peer.remoteAddress!==loopback||peer.getProtocol()!=='TLSv1.3')
        return finish(failed());
      const certificate=peer.getPeerX509Certificate();
      if(!certificate||certificate.fingerprint256.replaceAll(':','').toLowerCase()!==report.leafFingerprintSha256)
        return finish(new Error('The local TLS listener did not serve the exact preflight leaf certificate.'));
      authenticated=true;
      peer.end(()=>finish());
    });
    // Deliberately do not send HTTP, forward an identity, or make another connection.
  });
  return {...report,result:'loopback-tls-match' as const,
    certificateChain:'verified-on-loopback-with-supplied-ca' as const,
    liveTlsAndProxy:'loopback-tls-only' as const,
    loopbackTls:{address:loopback,port,protocol:'TLSv1.3' as const,verifiedHostname:host},
  };
}
