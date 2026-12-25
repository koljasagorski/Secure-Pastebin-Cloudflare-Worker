// Checks that a website serves exactly what this checkout builds: npm run verify [-- https://p.sgr.ski]
import { startWorker } from './local.js';

const origin = new URL(process.argv[2] ?? 'https://p.sgr.ski').origin;
const { mf } = await startWorker();
const local = path => mf.dispatchFetch(`https://local.test${path}`);
const live = path => fetch(origin + path, { redirect: 'error', cache: 'no-store' });

async function describe(response) {
  const body = Buffer.from(await response.arrayBuffer());
  const hash = Buffer.from(await crypto.subtle.digest('SHA-256', body)).toString('hex');
  // Refresh and Link could lead a browser to something else than this file. A correct website sends neither of them.
  return { hash, status: response.status, type: response.headers.get('content-type'), csp: response.headers.get('content-security-policy'),
    refresh: response.headers.get('refresh'), link: response.headers.get('link') };
}

async function run() {
  const expected = await (await local('/version.json')).json();
  if (!expected.commit) throw new Error('This checkout has changes that are not committed. Commit or remove them and build again.');
  const actual = await (await live('/version.json')).json();
  if (actual.commit !== expected.commit) {
    const known = /^[a-f0-9]{40}$/.test(actual.commit) ? actual.commit : 'an unknown commit';
    throw new Error(`${origin} says that it runs ${known}, this checkout is ${expected.commit}.\nCheck out that commit, then run: npm ci && npm run build && npm run verify`);
  }
  let different = 0;
  for (const path of [...Object.keys(expected.files), '/index.html', '/abcdef', '/verify', '/version.json']) {
    const [here, there] = await Promise.all([local(path).then(describe), live(path).then(describe)]);
    const problems = Object.keys(here).filter(key => here[key] !== there[key]);
    if (problems.length) different++;
    console.log(`${problems.length ? 'DIFFERENT' : 'same     '} ${there.hash}  ${path}${problems.length ? ` (${problems.join(', ')})` : ''}`);
  }
  if (different) throw new Error(`${different} files at ${origin} are not what commit ${expected.commit} builds.`);
  console.log(`\n${origin} serves exactly what commit ${expected.commit} builds.`);
}

try { await run(); } catch (error) {
  console.error(`\n${error.message}`);
  process.exitCode = 1;
} finally { await mf.dispose(); }
