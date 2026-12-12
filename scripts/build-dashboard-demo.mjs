/** Assemble the public Pages fixture from the same checkout as its version and provenance. */
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const dest = resolve(process.argv[2] ?? '_site');
const input = (path) => readFileSync(resolve(root, path), 'utf8');
const copy = (from, to) => copyFileSync(resolve(root, from), resolve(dest, to));
const write = (path, value) => writeFileSync(resolve(dest, path), value);

const { version } = JSON.parse(input('package.json'));
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
// Both values enter HTML attributes. Fail the build rather than guessing or serving stale metadata.
if (typeof version !== 'string' || version.length > 128 ||
    !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) {
  throw new Error('Invalid source package version');
}
if (!/^[a-f0-9]{40}$/.test(commit) || (process.env.GITHUB_SHA && process.env.GITHUB_SHA !== commit)) {
  throw new Error('Demo checkout does not match the expected source commit');
}

const asset = 'demo.' + commit + '.js';
function assemblePage(from, to, prefix) {
  const page = input(from);
  const marker = /^<script(?: data-sigilrail-core)?>$/m;
  if (!marker.test(page)) throw new Error('Missing page script in ' + from);
  const demo = '<script src="' + prefix + asset + '" data-demo-version="' + version +
    '" data-demo-commit="' + commit + '"></script>';
  write(to, page.replace(marker, (match) => demo + '\n' + match));
}
mkdirSync(resolve(dest, 'dashboard'), { recursive: true });
mkdirSync(resolve(dest, 'brand'), { recursive: true });
copy('site/index.html', 'index.html');
for (const name of ['social-preview.png', 'favicon.svg', 'logo-mark.svg']) {
  copy('assets/brand/' + name, 'brand/' + name);
}
copy('dashboard/demo/mock.js', asset);
assemblePage('dashboard/index.html', 'dashboard/index.html', '../');
assemblePage('dashboard/portal.html', 'portal.html', '');
write('.nojekyll', '');
