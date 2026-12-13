import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createContext, Script } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import { validateConfig } from '../src/config/loader.js';
import { Gateway } from '../src/gateway/index.js';

const html = readFileSync(new URL('../dashboard/index.html', import.meta.url), 'utf8');
const code = html.slice(html.indexOf('// ─── Config editor'), html.indexOf('// ─── Live connection'));
let gateway: Gateway;
afterEach(async () => { await gateway?.stop(); });

// Minimal element dispatch around the shipped Dashboard JS; actual operator
// requests, config mutations, revision checks and dry runs use a live Gateway.
class Control {
  hidden = false;
  disabled = false;
  innerHTML = '';
  value = '';
  dataset: Record<string, string> = {};
  constructor(public id: string) {}
  closest(selector: string) { return selector === 'tr[data-i]' ? null : this; }
  hasAttribute(name: string) { return name === 'data-num' && this.dataset.cf?.startsWith('rateLimit.'); }
}

async function editor() {
  const secret = randomBytes(32).toString('base64url');
  gateway = new Gateway({...validateConfig({
    version:13, host:'127.0.0.1', servers:[], logLevel:'error', controlPlane:{configApi:true},
    auth:{strategy:'api-key',apiKeys:[{name:'operator',key:secret}]},
    mcp:{toolNaming:'auto'}, rateLimit:{limit:120,windowSeconds:60},
  }),port:0});
  await gateway.start();
  const url = 'http://127.0.0.1:'+gateway.address()!.port+'/api/v1';
  async function send(path:string, init:RequestInit={}, metadata=false) {
    const res = await fetch(url+path,{...init,headers:{authorization:'Bearer '+secret,...init.headers}});
    const body = await res.json();
    if (!res.ok) throw Object.assign(Error('config request failed'),{status:res.status,body});
    return metadata ? {body,etag:res.headers.get('etag')} : body;
  }
  const read = () => send('/admin/config',{},true);
  async function otherEdit(changes:object) {
    const {body,etag} = await read();
    await send('/admin/config',{method:'PUT', headers:{'content-type':'application/json','If-Match':etag},
      body:JSON.stringify({...body.config,...changes})});
    return read();
  }
  const controls = new Map<string, Control>();
  function el(selector:string) {
    if (!controls.has(selector)) controls.set(selector,new Control(selector.slice(1)));
    return controls.get(selector)!;
  }
  const listeners: Record<string,(event:{target:Control})=>Promise<void>> = {};
  const api = vi.fn(send), confirm = vi.fn(()=>false);
  const ctx = createContext({
    api, confirm, $:el, t:String, esc:String, HTMLElement:Control, Element:Control, state:{view:'config'},
    window:{addEventListener:vi.fn()},
    document:{addEventListener:(name:string, fn:typeof listeners[string])=>{ listeners[name]=fn; }},
  });
  new Script(code).runInContext(ctx);
  await ctx.loadConfigEditor();
  expect(el('#cfApply').disabled).toBe(false);
  expect(el('#cfJson').value).not.toContain(secret);
  const click = (id:string) => listeners.click({target:el('#'+id)});
  async function edit(path:string, value:string) {
    const target = new Control(path);
    target.dataset.cf=path;
    target.value=value;
    await listeners.change({target});
  }
  return {api,send,read,otherEdit,click,edit,el,confirm,draft:()=>JSON.parse(el('#cfJson').value)};
}

it('previews General edits on the current revision, keeps other edits and still requires explicit confirmation', async () => {
  const h = await editor(), first = await h.read();
  await h.edit('mcp.toolNaming','prefix');
  const current = await h.otherEdit({logLevel:'warn'});
  await h.click('cfDiff');
  expect(h.api.mock.calls.at(-1)).toMatchObject(['/admin/config?dryRun=true',{headers:{'If-Match':first.etag}}]);
  expect(h.el('#cfApply').disabled).toBe(true);
  expect(h.el('#cfRebase').hidden).toBe(false);
  await h.click('cfRebase');
  expect(h.api.mock.calls.at(-1)).toMatchObject(['/admin/config?dryRun=true',{headers:{'If-Match':current.etag}}]);
  expect(h.el('#cfResult').innerHTML).toContain('cfRebased');
  expect(h.el('#cfApply').disabled).toBe(false);
  expect(h.draft()).toMatchObject({mcp:{toolNaming:'prefix'},logLevel:'warn'});
  expect(h.confirm).not.toHaveBeenCalled();
  await h.click('cfApply'); // decline
  expect(h.confirm).toHaveBeenCalledOnce();
  expect((await h.read()).etag).toBe(current.etag);
  h.confirm.mockReturnValue(true);
  await h.click('cfApply');
  const writes = h.api.mock.calls.filter(([url,opts])=>url==='/admin/config' && opts?.method==='PUT');
  expect(writes).toHaveLength(1);
  expect(writes[0][1]?.headers).toMatchObject({'If-Match':current.etag});
  expect((await h.read()).body.config).toMatchObject({mcp:{toolNaming:'prefix'},logLevel:'warn'});
});

it('treats a limit and its window as one policy and never merges server or pending JSON edits', async () => {
  const h = await editor();
  await h.edit('rateLimit.limit','100');
  const current = await h.otherEdit({rateLimit:{limit:120,windowSeconds:90}});
  await h.click('cfApply');
  await h.click('cfRebase');
  expect(h.el('#cfResult').innerHTML).toContain('cfOverlap');
  expect(h.draft().rateLimit).toMatchObject({limit:100,windowSeconds:60});
  h.api.mockClear();
  await h.click('cfAdd');
  await h.click('cfRebase');
  expect(h.el('#cfResult').innerHTML).toContain('cfUnsupported');
  h.el('#cfJson').value='{"unfinished"';
  await h.click('cfRebase');
  expect(h.el('#cfResult').innerHTML).toContain('cfJsonPending');
  await h.edit('logLevel','warn');
  await h.click('cfAdd');
  expect(h.el('#cfJson').value).toBe('{"unfinished"');
  h.el('#cfJson').value='null';
  await h.click('cfUseJson');
  expect(h.el('#cfResult').innerHTML).toContain('cfBadJson');
  expect(h.api).not.toHaveBeenCalled();
  expect(h.el('#cfApply').disabled).toBe(true);
  await h.click('cfReadLatest');
  expect(h.draft()).toEqual(current.body.config);
});

it('keeps the original draft locked across another writer, malformed previews and previous process revisions', async () => {
  const h = await editor();
  await h.edit('logLevel','warn');
  const current = await h.otherEdit({mcp:{toolNaming:'prefix'}});
  await h.click('cfApply');
  const originalDraft = h.draft();
  h.api.mockImplementationOnce(async () => {
    await h.otherEdit({rateLimit:{limit:100,windowSeconds:90}});
    return current;
  });
  await h.click('cfRebase'); // actual 412 on latest GET → dry-run race
  expect(h.el('#cfResult').innerHTML).toContain('cfRetry');
  expect(h.draft()).toEqual(originalDraft);
  const next = await h.read();
  for (const etag of [null, 'W/'+next.etag, next.etag.replace(/[a-f0-9-]{36}:/,'0'.repeat(36)+':')]) {
    h.api.mockResolvedValueOnce({...next,etag});
    await h.click('cfRebase');
    expect(h.el('#cfApply').disabled).toBe(true);
    expect(h.draft()).toEqual(originalDraft);
  }
  h.api.mockImplementationOnce(h.send).mockResolvedValueOnce({dryRun:true,applied:false,changes:[{path:'auth'}]});
  await h.click('cfRebase');
  expect(h.el('#cfApply').disabled).toBe(true);
  expect(h.draft()).toEqual(originalDraft);
  expect((await h.read()).etag).toBe(next.etag);
});

it('ignores a late refresh after the operator has edited the draft or chosen to discard it', async () => {
  const h = await editor();
  await h.edit('logLevel','warn');
  const next = await h.otherEdit({mcp:{toolNaming:'prefix'}});
  await h.click('cfDiff');
  for (const discard of [false,true]) {
    let finish!: (v:unknown)=>void;
    h.api.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
    const pending = h.click('cfRebase');
    if (discard) await h.click('cfReadLatest');
    else await h.edit('logLevel','info');
    finish(next);
    await pending;
    expect(h.draft().logLevel).toBe(discard?'error':'info');
    expect(h.el('#cfApply').disabled).toBe(!discard);
    expect(h.el('#cfRebase').disabled).toBe(false);
  }
  expect((await h.read()).etag).toBe(next.etag);
});

it('distinguishes restart-only settings in preview, confirmation and the actual live result', async () => {
  const h = await editor(), first = await h.read();
  const draft = {...h.draft(),health:{intervalMs:60000},logLevel:'warn'};
  h.el('#cfJson').value=JSON.stringify(draft);
  await h.click('cfUseJson');
  await h.click('cfDiff');
  const preview = h.el('#cfResult').innerHTML;
  expect(preview).toContain('health <span class="badge warn">cfRestartRequired</span>');
  expect(preview.match(/cfRestartRequired/g)).toHaveLength(1);
  expect(preview).toContain('logLevel');
  expect(preview).not.toContain('60000');
  await h.click('cfApply'); // decline
  expect(h.confirm).toHaveBeenCalledWith('cfConfirmRestart');
  expect((await h.read()).etag).toBe(first.etag);
  expect(h.draft()).toEqual(draft);
  h.confirm.mockReturnValue(true);
  await h.click('cfApply');
  expect(h.el('#cfResult').innerHTML).toContain('cfRestartAccepted');
  expect(h.el('#cfResult').innerHTML).not.toContain('cfApplied');
  const {body} = await h.read();
  expect(body.config.logLevel).toBe('warn');
  expect(body.config.health).toBeUndefined();
});

it('only maps a typed Model Hub cost rejection after a matching preview; keeps the draft on errors', async () => {
  const h = await editor(), first = await h.read();
  const draft = {...h.draft(),costs:{currency:'USD'}};
  h.el('#cfJson').value=JSON.stringify(draft);
  await h.click('cfUseJson');
  h.confirm.mockReturnValue(true);
  const known = 'MODEL_HUB_COST_RESTART_REQUIRED';
  for (const [status,code,path,expected] of [
    [409,known,'costs','cfCostRestart'],
    [409,known,'health','cfRequestFailed'],
    [409,'OTHER','costs','cfRequestFailed'],
    [500,known,'costs','cfRequestFailed'],
    [412,known,'costs','cfConflict'],
  ] as const) {
    h.api.mockResolvedValueOnce({applied:false,dryRun:true,changes:[{path,change:'added',restart:true}]})
      .mockRejectedValueOnce({status,message:'[object Object]',body:{error:{code,message:'opaque'},errors:['opaque']}});
    await h.click('cfApply');
    const result = h.el('#cfResult').innerHTML;
    expect(result).toContain(expected);
    expect(result).not.toMatch(/opaque|\[object Object\]|cfApplied/);
    expect(h.draft()).toEqual(draft);
  }
  expect(h.el('#cfApply').disabled).toBe(true);
  expect((await h.read()).etag).toBe(first.etag);
});

it('does not confirm malformed config previews or present server errors as validation output', async () => {
  const h = await editor();
  await h.edit('logLevel','warn');
  h.api.mockResolvedValueOnce({changes:[{path:'health',change:'added',restart:'true'}]});
  await h.click('cfApply');
  expect(h.confirm).not.toHaveBeenCalled();
  expect(h.el('#cfResult').innerHTML).toContain('cfRequestFailed');
  h.api.mockRejectedValueOnce({status:400,message:'opaque',body:{errors:['opaque']}});
  await h.click('cfDiff');
  expect(h.el('#cfResult').innerHTML).toContain('cfCheckDraft');
  expect(h.el('#cfResult').innerHTML).not.toContain('opaque');
  expect((await h.read()).body.config.logLevel).toBe('error');
});
