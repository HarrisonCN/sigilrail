import { randomBytes, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { hashApiKey } from '../auth/middleware.js';
import { validateConfig } from '../config/loader.js';
import type { GatewayConfig } from '../utils/types.js';
import { assertModelHubSecretIsolation, blocksModelHub } from '../gateway/model-hub-boundary.js';
import { geminiModelId, hasModelDiscovery, modelProviderIds } from '../providers/model-hub-config.js';
import { assertIndependentLocalRelayRoots, importUniversalIntegrityKey, relayRootNames,
  type LocalRelayRoots } from '../secrets/model-hub-key-custody.js';
import { requireModelHubStoragePlatform } from '../secrets/model-hub-storage-platform.js';
import { EncryptedModelHubCredentials } from '../secrets/model-hub-vault.js';
import { UniversalModelKeys } from '../secrets/universal-model-keys.js';

export { relayRootNames };

const manager = 'provider-manager', issuer = 'model-issuer';
const storeNames = ['provider-vault.sqlite','si-keys.sqlite'] as const;
const randomBearer = () => 'sr-local-'+randomBytes(32).toString('base64url');

function requireRoots(roots?:LocalRelayRoots) {
  if (roots) return assertIndependentLocalRelayRoots(roots);
  const vault = process.env[relayRootNames.vault], issuance = process.env[relayRootNames.issuance];
  try {
    if (vault===issuance) throw Error();
    // Both stores use this canonical encoding, but derive/import differently.
    importUniversalIntegrityKey(vault);
    importUniversalIntegrityKey(issuance);
  } catch {
    throw new Error('Provide separate canonical 32-byte Base64URL roots in '+relayRootNames.vault+
      ' and '+relayRootNames.issuance+'. Do not put root values in command arguments or configuration.');
  }
}

const maxRelayModels = 16;
export const defaultLocalRelayPort = 4000;

function assertLocalRelayPort(port:number): number {
  if (!Number.isInteger(port) || port < 1024 || port > 65535)
    throw new Error('Choose a local relay port from 1024 to 65535.');
  return port;
}

export function parseLocalRelayPort(value:string|undefined):number {
  if (value===undefined) return defaultLocalRelayPort;
  if (!/^[1-9][0-9]{3,4}$/.test(value))
    throw new Error('Choose a local relay port from 1024 to 65535.');
  return assertLocalRelayPort(Number(value));
}

export function explicitRelayModels(exactAliases: readonly string[], discoveryProviders:readonly string[]) {
  const invalid = () => new Error('Specify 1–16 distinct supported provider/exact-model-id entries. Never enter a credential as the model ID.');
  if ((!exactAliases.length&&!discoveryProviders.length) || exactAliases.length>maxRelayModels ||
      new Set(exactAliases).size!==exactAliases.length)
    throw invalid();
  const providers = new Map<string,string[]>();
  for (const alias of exactAliases) {
    if (typeof alias!=='string' || alias.length>140) throw invalid();
    const [name, model, ...extra] = alias.split('/');
    const provider = modelProviderIds.find(id=>id===name);
    if (!provider || extra.length || !model || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(model) ||
        /^(?:sk-|sr-local-|AIza|sha256:|[A-Za-z0-9_-]{43}$)/i.test(model) ||
        provider==='gemini' && !geminiModelId.test(model)) throw invalid();
    const models = providers.get(provider);
    if (models) models.push(model);
    else providers.set(provider,[model]);
  }
  if (new Set(discoveryProviders).size!==discoveryProviders.length || discoveryProviders.length>modelProviderIds.length ||
      discoveryProviders.some(provider=>!hasModelDiscovery(provider)||providers.has(provider)))
    throw new Error('Choose distinct catalog-enabled discovery providers and do not also set --model for those slots.');
  const allowed = [...providers].map(([provider,models])=>[
    provider, {credentialSource:'managed-encrypted',clientIds:['key:'+issuer],models},
  ]);
  const discovery = discoveryProviders.map(provider=>[
    provider, {discoveryOnly:true,credentialSource:'managed-encrypted',clientIds:[],models:[]},
  ]);
  return Object.fromEntries([...allowed,...discovery]);
}

/** Prompted keys are for the existing dedicated loopback relay profile only. */
export function assertLocalRelayPromptProfile(config:GatewayConfig):void {
  requireModelHubStoragePlatform('Model Hub encrypted credential store');
  const hub=config.modelHub, vault=hub?.credentialManagement, keys=hub?.universalKeys;
  if (blocksModelHub(config) || config.servers.length!==0 || !hub?.openaiCompatibleCatalog || !hub.openaiCompatibleInference ||
      vault?.mode!=='encrypted-local' || vault.masterKeyEnv!==relayRootNames.vault ||
      keys?.integrityKeyEnv!==relayRootNames.issuance || hub.openaiTextAttemptQuote ||
      !modelProviderIds.some(id=>hub[id]?.credentialSource==='managed-encrypted') ||
      modelProviderIds.some(id=>hub[id] && hub[id]?.credentialSource!=='managed-encrypted'))
    throw new Error('--prompt-roots requires the dedicated local model relay configuration.');
  assertModelHubSecretIsolation(config);
}

/** Local preflight before asking an operator to type or paste any secret. */
export function checkLocalRelaySetupTarget(directory:string, exactAliases:readonly string[], discoveryProviders:readonly string[] = []) {
  requireModelHubStoragePlatform('Model Hub encrypted credential store');
  if (typeof process.getuid!=='function') throw new Error('Local model relay setup requires private POSIX storage.');
  const providers=explicitRelayModels(exactAliases,discoveryProviders);
  const target=resolve(directory), parent=dirname(target);
  try {
    const stat=lstatSync(parent);
    if (!stat.isDirectory() || stat.uid!==process.getuid() || (stat.mode&0o022)!==0 ||
        realpathSync(parent)!==parent || lstatSync(target,{throwIfNoEntry:false})) throw Error();
  } catch {
    throw new Error('Choose a new private directory under a canonical parent owned by this user, not writable by others. Existing files were not changed.');
  }
  return {providers,target};
}

/** Prepare the exact manifest before showing the browser confirmation. No files are created. */
export function prepareLocalModelRelay(directory:string, exactAliases:readonly string[], roots?:LocalRelayRoots,
  discoveryProviders:readonly string[] = [], port=defaultLocalRelayPort) {
  assertLocalRelayPort(port);
  const {providers,target}=checkLocalRelaySetupTarget(directory,exactAliases,discoveryProviders);
  requireRoots(roots);
  return (managerVerifier:string,issuerVerifier:string) => {
    if (managerVerifier===issuerVerifier || !/^sha256:[a-f0-9]{64}$/.test(managerVerifier) ||
        !/^sha256:[a-f0-9]{64}$/.test(issuerVerifier)) throw new Error('Two separate Gateway verifiers are required.');
    requireRoots(roots);
    return installRelay(target,providers,managerVerifier,issuerVerifier,roots,port);
  };
}

/** New private POSIX preview only. Existing deployment config and credentials are never read or overwritten. */
export async function provisionLocalModelRelay(directory:string, exactAliases:readonly string[], roots?:LocalRelayRoots,
  discoveryProviders:readonly string[] = [], port=defaultLocalRelayPort) {
  const install=prepareLocalModelRelay(directory,exactAliases,roots,discoveryProviders,port);
  const managerKey=randomBearer(), issuerKey=randomBearer();
  const configPath=await install(hashApiKey(managerKey),hashApiKey(issuerKey));
  return {configPath,managerKey,issuerKey};
}

/** Stable installer shape, also used to recognize an unmodified relay for offline review. */
export function makeLocalRelayConfig(target:string,providers:ReturnType<typeof explicitRelayModels>,
  managerVerifier:string,issuerVerifier:string,storeIds:{vault:string;issuance:string},port=defaultLocalRelayPort) {
  return {
    version:13, host:'127.0.0.1', port:assertLocalRelayPort(port), servers:[],
    auth:{strategy:'api-key',apiKeys:[
      {name:manager,key:managerVerifier}, {name:issuer,key:issuerVerifier},
    ]},
    security:{dnsRebindingProtection:true,authLockout:true},
    modelHub:{
      credentialManagement:{mode:'encrypted-local',managerClientIds:['key:'+manager],file:join(target,storeNames[0]),
        storeId:storeIds.vault,masterKeyEnv:relayRootNames.vault,keyId:'local-relay',keyVersion:1},
      universalKeys:{file:join(target,storeNames[1]),storeId:storeIds.issuance,
        integrityKeyEnv:relayRootNames.issuance,issuerClientIds:['key:'+issuer]},
      openaiCompatibleCatalog:true,openaiCompatibleInference:true,
      ...providers,
    },
  };
}

export const serializeLocalRelayConfig = (raw:ReturnType<typeof makeLocalRelayConfig>)=>JSON.stringify(raw,null,2)+'\n';

async function installRelay(target:string,providers:ReturnType<typeof explicitRelayModels>,
  managerVerifier:string,issuerVerifier:string,roots:LocalRelayRoots|undefined,port:number):Promise<string> {
  const parent=dirname(target);
  const flags=constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  const configPath = join(target,'gateway.json');
  const raw=makeLocalRelayConfig(target,providers,managerVerifier,issuerVerifier,{vault:randomUUID(),issuance:randomUUID()},port);
  const full = validateConfig(raw);
  assertModelHubSecretIsolation(full);
  const hub = full.modelHub!;
  let parentDir:number|undefined, dir:number|undefined, created=false, staged=false;
  let check:(()=>void)|undefined;
  const stage = join(target,'.relay-'+randomUUID());
  try {
    // Open first and pin the descriptors. Permission checks use the objects the
    // process actually opened, not lstat results from before open().
    parentDir = openSync(parent,flags);
    const parentIdentity = fstatSync(parentDir);
    const checkParent = () => {
      const current = lstatSync(parent);
      if (!parentIdentity.isDirectory() || parentIdentity.uid!==process.getuid!() || (parentIdentity.mode&0o022)!==0 ||
          current.uid!==parentIdentity.uid || (current.mode&0o022)!==0 || current.dev!==parentIdentity.dev ||
          current.ino!==parentIdentity.ino || realpathSync(parent)!==parent) throw Error();
    };
    checkParent();
    // mkdir is exclusive: never lstat-and-create, nor open an old target.
    mkdirSync(target,{mode:0o700});
    created=true;
    dir = openSync(target,flags);
    const original = fstatSync(dir);
    check = () => {
      checkParent();
      const current = lstatSync(target);
      if (!original.isDirectory() || original.uid!==process.getuid!() || (original.mode&0o077)!==0 ||
          current.uid!==original.uid || (current.mode&0o077)!==0 || current.dev!==original.dev ||
          current.ino!==original.ino || realpathSync(target)!==target) throw Error();
    };
    check();
    fsyncSync(parentDir);
    (await EncryptedModelHubCredentials.open(hub,true,roots?.vault)).clear();
    check();
    UniversalModelKeys.open(hub.universalKeys!,true,roots?.issuance).clear();
    check();
    const names = readdirSync(target);
    if (names.length!==storeNames.length || !storeNames.every(name=>names.includes(name))) throw Error();
    const fd = openSync(stage,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
    staged=true;
    try { writeFileSync(fd,serializeLocalRelayConfig(raw)); fsyncSync(fd); } finally { closeSync(fd); }
    check();
    linkSync(stage,configPath);
    unlinkSync(stage); staged=false;
    fsyncSync(dir);
  } catch {
    throw new Error(created
      ? 'Could not confirm setup. Inspect the new private directory; do not overwrite its files or start an uncertain configuration.'
      : 'Choose a new private directory under a canonical parent owned by this user, not writable by others. Existing files were not changed.');
  } finally {
    if (staged) { try { check?.(); unlinkSync(stage); } catch { /* leave uncertain data untouched */ } }
    if (dir!==undefined) closeSync(dir);
    if (parentDir!==undefined) closeSync(parentDir);
  }
  return configPath;
}
