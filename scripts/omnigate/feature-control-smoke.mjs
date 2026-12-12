/** Build first. Pass playwright-core entry file and Chromium executable. */
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Gateway } from '../../dist/gateway/index.js';
const [playwright,executablePath,mode]=process.argv.slice(2);
if (!playwright || !executablePath) throw Error('Pass playwright-core entry file and Chromium executable');
const {chromium}=await import(pathToFileURL(playwright).href);
const key='feature-control-fixture-operator';
const dir=mode==='--managed'?mkdtempSync(join(tmpdir(),'feature-control-browser-')):undefined;
const file=dir?join(dir,'control.sqlite'):undefined;
const gateway=new Gateway({host:'127.0.0.1',port:0,logLevel:'error',servers:[],controlPlane:{configApi:true},
  auth:{strategy:'api-key',apiKeys:[{name:'feature-control-fixture',key}],protect:{metrics:true}}},{managedMetricsFile:file});
let browser;
try {
  if (file) {
    process.env.SIGILRAIL_MANAGED_METRICS_KEY=randomBytes(32).toString('base64url');
    const {ManagedMetricsStore}=await import('../../dist/config/managed-metrics.js');
    ManagedMetricsStore.open(file,true).close();
  }
  await gateway.start();
  const base='http://127.0.0.1:'+gateway.address().port;
  const scrape=()=>fetch(base+'/metrics',{headers:{authorization:'Bearer '+key}});
  browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox','--disable-dev-shm-usage']});
  const page=await browser.newPage({viewport:{width:393,height:873},reducedMotion:'reduce'});
  const errors=[];
  page.on('pageerror',err=>errors.push(err.message));
  await page.addInitScript(key=>{
    sessionStorage.setItem('mcp-gateway.apiKey',key);
    localStorage.setItem('mcp-gateway.onboarded.v2','1');
    localStorage.setItem('mcp-gateway.lang','en');
  },key);
  await page.goto(base+'/dashboard#feature-control');
  const toggle=page.getByRole('switch',{name:'Prometheus metrics export'});
  await toggle.waitFor();
  assert.equal(await toggle.getAttribute('aria-checked'),'false');
  await toggle.focus();
  await page.keyboard.press('Space');
  await page.locator('#fcConfirm').waitFor();
  assert.match(await page.locator('#fcChange').textContent(),file?/survives restart/:/does not save to disk/);
  assert.equal(await toggle.getAttribute('aria-checked'),'false');
  assert.equal((await scrape()).status,404);
  await page.keyboard.press('Enter');
  await page.waitForFunction(()=>document.querySelector('[data-feature="prometheus-export"]')?.getAttribute('aria-checked')==='true');
  assert.equal((await scrape()).status,200);
  if (file) await page.getByText('Saved in managed settings',{exact:true}).waitFor();
  assert.equal((await fetch(base+'/metrics')).status,401);
  await page.locator('#fcAdvanced').check();
  await page.getByText('Trusted audit evidence',{exact:true}).waitFor();
  assert.equal(await page.getByRole('switch',{name:'Authentication'}).count(),0);
  assert.equal(await page.getByRole('switch',{name:'Native streaming'}).count(),0);
  await toggle.click();
  await page.locator('#fcConfirm').click();
  await page.waitForFunction(()=>document.querySelector('[data-feature="prometheus-export"]')?.getAttribute('aria-checked')==='false');
  assert.equal((await scrape()).status,404);
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  assert.deepEqual(errors,[]);
  console.log('Feature Control: 393px, keyboard preview/apply, real authenticated scrape enabled/disabled, locked rows have no switches.');
} finally {
  await browser?.close();
  await gateway.stop();
  if (dir) rmSync(dir,{recursive:true,force:true});
}
