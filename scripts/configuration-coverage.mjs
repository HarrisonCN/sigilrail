/** Static configuration inventory. Never load a deployment, read environment values or call a Gateway. */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const schemaPath = 'schema/v13/config.schema.json';
export const outputPath = 'docs/architecture/configuration-coverage-v13.json';
const repo = new URL('../', import.meta.url);
const byName = (a,b) => a < b ? -1 : a > b ? 1 : 0;
const escapePointer = key => String(key).replaceAll('~','~0').replaceAll('/','~1');
const child = (pointer,...segments) => pointer + segments.map(key=>'/'+escapePointer(key)).join('');
const lf = text => text.replaceAll('\r\n','\n');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const typeOf = value => value===null?'null':Array.isArray(value)?'array':Number.isInteger(value)?'integer':typeof value;
const moduleOf = path => path.match(/^features\.[^.\[{}]+|^[^.\[{}]+/)?.[0] ?? 'root';
const safeDefault = item => Object.hasOwn(item,'default') ? 'declared-at-schema-pointer' : 'not-declared-here';
const assertedTypes = item => {
  if (typeof item.type==='string') return [item.type];
  if (Array.isArray(item.type)) return [...item.type].sort(byName);
  if (Array.isArray(item.enum)) return [...new Set(item.enum.map(typeOf))].sort(byName);
  if (Object.hasOwn(item,'const')) return [typeOf(item.const)];
  return [];
};

const rules = {
  'modelHub': {
    classification:'deployment-owned',
    reason:'Feature Control reports this feature; enabling it is an operator deployment decision.',
    scopes:'This row describes enabling the Model Hub section, not all its nested settings.',
    web:'read-only-feature-status', adminApi:'read-only-feature-status', apply:'deployment-restart',
    evidence:['src/gateway/feature-control.ts','docs/guides/model-hub-text-preview.md'],
  },
  'modelHub.openaiCompatibleCatalog': {
    classification:'deployment-owned', reason:'Feature Control reports state; SDK catalog has explicit operator opt-in.',
    web:'read-only-feature-status', adminApi:'read-only-feature-status', apply:'deployment-restart',
    evidence:['src/gateway/feature-control.ts','src/providers/model-hub-config.ts'],
  },
  'modelHub.openaiCompatibleInference': {
    classification:'deployment-owned', reason:'Feature Control reports state; SDK text inference has a separate operator opt-in.',
    web:'read-only-feature-status', adminApi:'read-only-feature-status', apply:'deployment-restart',
    evidence:['src/gateway/feature-control.ts','src/providers/model-hub-config.ts'],
  },
  'modelHub.openaiResponsesStreaming': {
    classification:'deployment-owned', reason:'Single-turn Responses text streaming requires OpenAI, SDK inference and an explicit deployment opt-in.',
    web:'read-only-feature-status', adminApi:'read-only-feature-status', apply:'deployment-restart',
    evidence:['src/gateway/feature-control.ts','src/providers/model-hub-config.ts'],
  },
  'modelHub.xaiResponsesStreaming': {
    classification:'deployment-owned', reason:'Single-turn Responses text streaming requires Grok and explicit SDK inference/streaming opt-ins.',
    web:'read-only-feature-status', adminApi:'read-only-feature-status', apply:'deployment-restart',
    evidence:['src/gateway/feature-control.ts','src/providers/model-hub-config.ts'],
  },
  'modelHub.anthropicChatStreaming': {
    classification:'deployment-owned', reason:'Single-turn Chat text streaming requires Anthropic and explicit SDK inference/streaming opt-ins.',
    web:'read-only-feature-status', adminApi:'read-only-feature-status', apply:'deployment-restart',
    evidence:['src/gateway/feature-control.ts','src/providers/model-hub-config.ts'],
  },
  'modelHub.geminiChatStreaming': {
    classification:'deployment-owned', reason:'Single-turn Chat text streaming requires Gemini and explicit SDK inference/streaming opt-ins.',
    web:'read-only-feature-status', adminApi:'read-only-feature-status', apply:'deployment-restart',
    evidence:['src/gateway/feature-control.ts','src/providers/model-hub-config.ts'],
  },
  'modelHub.deepseekChatStreaming': {
    classification:'deployment-owned', reason:'Single-turn Chat text streaming requires DeepSeek and explicit SDK inference/streaming opt-ins.',
    web:'read-only-feature-status', adminApi:'read-only-feature-status', apply:'deployment-restart',
    evidence:['src/gateway/feature-control.ts','src/providers/model-hub-config.ts'],
  },
  'modelHub.moonshotChatStreaming': {
    classification:'deployment-owned', reason:'Single-turn Chat text streaming requires Kimi and explicit SDK inference/streaming opt-ins.',
    web:'read-only-feature-status', adminApi:'read-only-feature-status', apply:'deployment-restart',
    evidence:['src/gateway/feature-control.ts','src/providers/model-hub-config.ts'],
  },
  'modelHub.qwenChatStreaming': {
    classification:'deployment-owned', reason:'Single-turn Chat text streaming requires Qwen and explicit SDK inference/streaming opt-ins.',
    web:'read-only-feature-status', adminApi:'read-only-feature-status', apply:'deployment-restart',
    evidence:['src/gateway/feature-control.ts','src/providers/model-hub-config.ts'],
  },
  'modelHub.zaiChatStreaming': {
    classification:'deployment-owned', reason:'Single-turn Chat text streaming requires Z.ai and explicit SDK inference/streaming opt-ins.',
    web:'read-only-feature-status', adminApi:'read-only-feature-status', apply:'deployment-restart',
    evidence:['src/gateway/feature-control.ts','src/providers/model-hub-config.ts'],
  },
  'modelHub.openaiTextAttemptQuote': {
    classification:'deployment-owned',
    reason:'Explicit operator tariff and per-attempt limit for the pinned OpenAI SI Key text path; not a durable budget.',
    web:'not-exposed', adminApi:'read-only-preview', apply:'deployment-restart',
    evidence:['src/gateway/model-hub.ts','src/costs/model-attempt-quote.ts','docs/guides/model-budget-foundation.md'],
  },
  'modelHub.openaiTextAttemptQuote.lifetimeReservation': {
    classification:'deployment-owned',
    reason:'Explicit deployment allowance with a private authenticated store. Consumes the full quote; no refund or settlement.',
    web:'not-exposed', adminApi:'read-only-preview', apply:'deployment-restart',
    evidence:['src/costs/model-lifetime-hold.ts','src/gateway/model-hub.ts','docs/guides/model-budget-foundation.md'],
  },
  'modelHub.openaiTextAttemptQuote.lifetimeReservation.observerClientIds': {
    classification:'deployment-owned',
    reason:'Explicit trusted named operators only; deployment-level reservation totals, not bills or SI Key usage.',
    web:'not-exposed', adminApi:'read-only-preview', apply:'deployment-restart',
    evidence:['src/gateway/model-hub.ts','src/providers/model-hub-config.ts','docs/guides/model-budget-foundation.md'],
  },
  'modelHub.universalKeys': {
    classification:'deployment-owned', reason:'Feature Control reports state; this setting provisions the issuer store. Key lifecycle is a distinct admin operation.',
    scopes:'This row describes enabling the issuer feature, not whether keys can be managed.',
    web:'read-only-feature-status', adminApi:'read-only-feature-status', apply:'deployment-restart',
    evidence:['src/gateway/feature-control.ts','src/providers/model-hub-config.ts'],
  },
  'modelHub.universalKeys.restartRpmSafetyHold': {
    classification:'deployment-owned',
    reason:'Conservative single-writer restart wait for delegated requests, not a persisted RPM accounting ledger.',
    web:'read-only-feature-status', adminApi:'read-only-feature-status', apply:'deployment-restart',
    evidence:['src/gateway/feature-control.ts','src/gateway/model-hub.ts'],
  },
  'runtimeTrust': {
    classification:'security-locked', reason:'Independent strict execution admission and audit evidence remain operator-provisioned.',
    scopes:'This row describes the strict-trust section switch, not each file reference.',
    web:'read-only-feature-status', adminApi:'read-only-feature-status', apply:'deployment-restart',
    evidence:['src/gateway/feature-control.ts','src/config/v13-schema.ts'],
  },
};
const runtimeRows = [{
  path:'monitor.prometheus', module:'monitor', types:['boolean'], coverage:'runtime-source-reviewed',
  source:'src/config/loader.ts', default:'runtime-default-false',
  classification:'conditional-web-managed',
  reason:'Protected feature switch only: process-local by default, durable with explicitly delegated managed store.',
  web:'feature-control-center', adminApi:'/api/v1/admin/feature-control', apply:'revision-checked-live',
  controlledRestart:'not-needed-for-this-switch',
  persistence:'managed-store-conditional', rollback:'retained-revision-with-managed-store',
  requiredPermission:'authenticated-operator',
  securityConstraints:['literal IPv4 loopback direct peer','no trust proxy','exact origin guard','protected metrics','compare-and-swap revision'],
  sensitivity:'non-secret-boolean',
  evidence:['src/config/loader.ts','src/gateway/feature-control.ts','test/feature-control.test.ts','scripts/dashboard-runtime-smoke.mjs'],
}];

export function inventory(schema) {
  const rows = [], gaps = [];
  const walk = (item, path, pointer, role, required, activeRefs=[]) => {
    if (!object(item) && typeof item!=='boolean') throw Error('Invalid schema node: '+pointer);
    if (role) {
      rows.push({
        path:path || '$', module:moduleOf(path),
        schemaPointer:pointer, role, requiredAtParent: required ?? null,
        types:object(item)?assertedTypes(item):[],
        default:object(item)?safeDefault(item):'not-declared-here',
        ...(object(item) && Object.hasOwn(item,'$comment') ? {coverage:'runtime-detail-unverified'} : {}),
        ...(role==='property' && Object.hasOwn(rules,path) ? rules[path] : {}),
      });
    }
    if (!object(item)) return;
    if (Object.hasOwn(item,'$comment')) gaps.push({path, schemaPointer:pointer, reason:'schema-comment-may-delegate-detail-to-runtime'});
    if (item.$ref !== undefined) {
      if (typeof item.$ref!=='string' || !item.$ref.startsWith('#/')) {
        gaps.push({path,schemaPointer:pointer,reason:'external-or-unresolved-schema-reference'});
      } else {
        const ref = item.$ref.slice(1);
        if (activeRefs.includes(ref)) {
          gaps.push({path,schemaPointer:pointer,reason:'recursive-schema-reference'});
        } else {
          const target = ref.slice(1).split('/').reduce((value,k)=>{
            const key = k.replaceAll('~1','/').replaceAll('~0','~');
            return value !== undefined && value!==null && Object.hasOwn(value,key)?value[key]:undefined;
          },schema);
          if (target===undefined) throw Error('Missing local schema pointer: '+ref);
          // Keep the referencing record as well as a traced source occurrence.
          walk(target,path,ref,'referenced-value',null,[...activeRefs,ref]);
        }
      }
      // Draft-07 ignores sibling keywords of $ref.
      return;
    }
    const p = object(item.properties)?item.properties:{};
    const needed = new Set(Array.isArray(item.required)?item.required:[]);
    for (const key of Object.keys(p).sort(byName)) {
      const field = /^[A-Za-z0-9_-]+$/.test(key) ? (path ? path+'.' : '')+key : path+'['+JSON.stringify(key)+']';
      walk(p[key],field,child(pointer,'properties',key),'property',needed.has(key),activeRefs);
    }
    if (Array.isArray(item.items)) {
      item.items.forEach((value,i)=>walk(value,path+'['+i+']',child(pointer,'items',i),'tuple-slot',null,activeRefs));
      if (object(item.additionalItems)) walk(item.additionalItems,path+'[]',child(pointer,'additionalItems'),'array-item',null,activeRefs);
    } else if (object(item.items) || typeof item.items==='boolean') {
      walk(item.items,path+'[]',child(pointer,'items'),'array-item',null,activeRefs);
    }
    const patterns = object(item.patternProperties)?item.patternProperties:{};
    for (const pattern of Object.keys(patterns).sort(byName)) {
      walk(patterns[pattern],path+'{key:'+JSON.stringify(pattern)+'}',child(pointer,'patternProperties',pattern),'dynamic-map-value',null,activeRefs);
    }
    if (object(item.additionalProperties) || item.additionalProperties===true) {
      walk(item.additionalProperties,path+'{key}',child(pointer,'additionalProperties'),'dynamic-map-value',null,activeRefs);
      if (item.additionalProperties===true) gaps.push({path,schemaPointer:pointer,reason:'dynamic-keys-without-field-schema'});
    }
    for (const op of ['oneOf','anyOf','allOf']) {
      if (Array.isArray(item[op])) item[op].forEach((value,i)=>
        walk(value,path,child(pointer,op,i),'variant',null,activeRefs));
    }
    for (const op of ['then','else']) {
      if (object(item[op]) || typeof item[op]==='boolean') walk(item[op],path,child(pointer,op),'conditional',null,activeRefs);
    }
    if (object(item.dependencies)) for (const key of Object.keys(item.dependencies).sort(byName)) {
      const value = item.dependencies[key];
      if (object(value) || typeof value==='boolean') walk(value,path,child(pointer,'dependencies',key),'conditional',null,activeRefs);
    }
    // "if"/"not" are tests, not authoring branches. Their full constraints are preserved by the pointer.
  };
  walk(schema,'','',null,null);
  return {rows,gaps};
}

export function buildReport(raw) {
  raw = lf(raw);
  const schema = JSON.parse(raw);
  if (schema?.properties?.version?.const!==13) throw Error('Expected canonical v13 schema');
  const {rows,gaps} = inventory(schema);
  const fields = rows.filter(row=>row.role==='property');
  for (const path of Object.keys(rules)) {
    if (!fields.some(row=>row.path===path)) throw Error('Management evidence references a missing property: '+path);
  }
  const uniqueFields = new Set(fields.map(row=>row.path));
  const reviewedFields = new Set(fields.filter(row=>row.classification).map(row=>row.path));
  return {
    version:1,
    scope:'canonical-v13-static-schema-plus-explicitly-reviewed-runtime-rows',
    source:{file:schemaPath,sha256:createHash('sha256').update(raw).digest('hex')},
    summary:{
      schemaPropertyOccurrences:fields.length, uniqueSchemaPropertyPaths:uniqueFields.size,
      schemaReviewedPropertyPaths:reviewedFields.size, schemaUnreviewedPropertyPaths:uniqueFields.size-reviewedFields.size,
      schemaOtherOccurrences:rows.length-fields.length, schemaDetailGaps:gaps.length,
      separatelyReviewedRuntimePaths:runtimeRows.length, wholeRepositoryClassificationCoverage:null, ordinaryWebCoverage:null,
    },
    inheritedRowMetadata:{
      classification:'unreviewed', reason:'No management and ownership evidence recorded for this path.',
      currentValue:'not-collected', effectiveValue:'not-collected', deploymentSource:'not-collected',
      sensitivity:'unreviewed-do-not-expose', web:'unreviewed', adminApi:'unreviewed',
      apply:'unreviewed', controlledRestart:'unreviewed', persistence:'unreviewed', rollback:'unreviewed',
      requiredPermission:'unreviewed', securityConstraints:'unreviewed', evidence:[],
    },
    uncoveredScopes:['runtime loader fields not expanded in the published schema','environment variable names and overrides',
      'CLI flags','external deployment resources','legacy config compatibility schemas','actual deployment current/effective values',
      'field-by-field browser, mutation, persistence and rollback acceptance'],
    rows,
    runtimeRows,
    gaps,
  };
}

export function renderReport(raw) {
  const report = buildReport(raw);
  // One line per occurrence keeps generated diffs local to the changed path.
  const part = value => Array.isArray(value) && value.length
    ? '[\n'+value.map(item=>'    '+JSON.stringify(item)).join(',\n')+'\n  ]'
    : JSON.stringify(value,null,2).replaceAll('\n','\n  ');
  return '{\n'+Object.entries(report).map(([key,value])=>'  '+JSON.stringify(key)+': '+part(value)).join(',\n')+'\n}\n';
}

export function reportMatches(raw, artifact) {
  return artifact!==undefined && lf(artifact)===renderReport(raw);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const args = process.argv.slice(2);
  if (args.length>1 || args.some(arg=>arg!=='--check')) {
    console.error('Usage: node scripts/configuration-coverage.mjs [--check]');
    process.exitCode = 1;
  } else {
    const raw = readFileSync(new URL(schemaPath,repo),'utf8');
    const target = new URL(outputPath,repo);
    if (args.length===0) {
      writeFileSync(target,renderReport(raw));
    } else {
      let current;
      try { current = readFileSync(target,'utf8'); }
      catch (error) { if (error?.code!=='ENOENT') throw error; }
      if (!reportMatches(raw,current)) {
        console.error(outputPath+' is missing or stale; run node scripts/configuration-coverage.mjs');
        process.exitCode = 1;
      }
    }
  }
}
