import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { startWorker } from '../scripts/local.js';

let mf;
before(async () => { ({ mf } = await startWorker()); });
after(async () => { await mf?.dispose(); });

const get = path => mf.dispatchFetch(`https://paste.test${path}`);
const hash = (algorithm, body, encoding = 'base64') => createHash(algorithm).update(body).digest(encoding);

test('the page names the hash of everything it loads, and its policy allows only that map', async () => {
  const response = await get('/');
  const page = await response.text();
  const [, map] = /<script type="importmap">(.*?)<\/script>/s.exec(page);
  const { integrity, ...rest } = JSON.parse(map);
  assert.deepEqual(rest, {});
  assert.ok(response.headers.get('content-security-policy').includes(`script-src 'self' 'sha256-${hash('sha256', map)}';`));
  assert.ok(page.indexOf('type="importmap"') < page.indexOf('type="module"'));

  for (const [path, expected] of Object.entries(integrity)) assert.equal(`sha384-${hash('sha384', await (await get(path)).text())}`, expected);
  assert.ok(page.includes(`<script type="module" src="/app.js" integrity="${integrity['/app.js']}"`));
  assert.ok(page.includes(`href="/style.css" integrity="sha384-${hash('sha384', await (await get('/style.css')).text())}"`));

  // Follow every import, so that no module is loaded without a hash.
  const seen = new Set();
  const visit = async path => {
    if (seen.has(path)) return;
    seen.add(path);
    const code = await (await get(path)).text();
    for (const [, target] of code.matchAll(/^(?:import|export)\b[^'";]*?from\s*['"]([^'"]+)['"]/gm)) await visit(new URL(target, `https://paste.test${path}`).pathname);
    assert.ok(!/\bimport\s*\(/.test(code), `${path} imports dynamically`);
  };
  await visit('/app.js');
  assert.deepEqual([...seen].sort(), Object.keys(integrity).sort());
  assert.deepEqual([...page.matchAll(/<script\b[^>]*>/g)].length, 2);
});

test('/verify and /version.json list the SHA-256 of every file', async () => {
  const { commit, files } = await (await get('/version.json')).json();
  assert.ok(commit === null || /^[a-f0-9]{40}$/.test(commit));
  const page = await (await get('/verify')).text();
  assert.ok(page.includes(commit ?? 'Not built from a published commit'));
  assert.ok(!page.includes('<!--'));
  for (const [path, expected] of Object.entries(files)) {
    assert.equal(hash('sha256', Buffer.from(await (await get(path)).arrayBuffer()), 'hex'), expected);
    assert.ok(page.includes(`<td>${path}</td><td>${expected}</td>`));
  }
  for (const path of ['/', '/style.css', '/app.js', '/font.woff2', '/spaste.mjs']) assert.ok(files[path]);
  // Every address that shows the page serves the same bytes with the same policy.
  const main = await get('/');
  const body = await main.text();
  for (const path of ['/index.html', '/abcdef']) {
    const other = await get(path);
    assert.equal(await other.text(), body);
    assert.equal(other.headers.get('content-security-policy'), main.headers.get('content-security-policy'));
  }
});
