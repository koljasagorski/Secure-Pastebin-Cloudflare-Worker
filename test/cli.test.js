// Runs the command line tool as people download it: as a single file, in its own process.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createPaste } from '../web/client.browser.js';
import { startWorker } from '../scripts/local.js';

let mf, server, folder;
before(async () => {
  ({ mf } = await startWorker());
  server = (await mf.ready).origin;
  folder = await mkdtemp(join(tmpdir(), 'spaste-'));
});
after(async () => {
  await mf?.dispose();
  if (folder) await rm(folder, { recursive: true });
});

function run(args, { input = '', password } = {}) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [resolve('web/spaste.browser.js'), ...args], {
      // Without a terminal of its own. The tool would otherwise ask for a password there, and the test would wait.
      cwd: folder, detached: true, env: { ...process.env, SPASTE_SERVER: server, SPASTE_PASSWORD: password ?? '' },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', data => { out += data; });
    child.stderr.on('data', data => { err += data; });
    child.on('error', fail).on('close', code => done({ code, out, err }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

test('text goes in and comes out unchanged, and only the link is on standard output', async () => {
  const text = '\ufeff  first line\n\tümläut 👋\n\n';
  const sent = await run(['--reads', '1', '--expires', '5m'], { input: text });
  assert.equal(sent.code, 0, sent.err);
  assert.match(sent.out, new RegExp(`^${server}/#v3:[a-f0-9]{32}:[\\w-]{43}:[\\w-]{43}\n$`));
  assert.match(sent.err, /Available until/);
  const got = await run(['get', '-'], { input: sent.out });
  assert.equal(got.code, 0, got.err);
  assert.equal(got.out, text);
  assert.match(got.err, /can no longer be opened/);
  const again = await run(['get', sent.out.trim()]);
  assert.equal(again.code, 1);
  assert.equal(again.out, '');
  assert.match(again.err, /not found/);
});

test('files are saved under their names without overwriting anything', async () => {
  await writeFile(join(folder, 'a.txt'), 'first');
  await writeFile(join(folder, 'b.bin'), new Uint8Array(9_000_000).fill(7));
  const sent = await run(['a.txt', 'b.bin']);
  assert.equal(sent.code, 0, sent.err);
  assert.equal((await run(['get', sent.out.trim()])).code, 0);
  assert.equal((await run(['get', '-o', 'new', sent.out.trim()])).code, 0);
  assert.deepEqual((await readdir(folder)).sort(), ['a (2).txt', 'a.txt', 'b (2).bin', 'b.bin', 'new']);
  assert.deepEqual((await readdir(join(folder, 'new'))).sort(), ['a.txt', 'b.bin']);
  assert.ok((await readFile(join(folder, 'new', 'b.bin'))).equals(await readFile(join(folder, 'b.bin'))));
});

test('names from a stranger cannot leave the folder, hide a file, or control the terminal', async () => {
  const names = ['../../outside', '/etc/passwd', '..', '.bashrc', 'a\\b', 'x\u202etxt.exe'];
  const { fragment } = await createPaste({ files: names.map(name => new File(['x'], name)), expiresIn: 3600 }, { origin: server });
  const got = await run(['get', '-o', 'safe', `${server}/${fragment}`]);
  assert.equal(got.code, 0, got.err);
  assert.deepEqual((await readdir(join(folder, 'safe'))).sort(), ['_', '__.._outside', '_bashrc', '_etc_passwd', 'a_b', 'x_txt.exe'].sort());
  assert.ok(!got.err.includes('\u202e'));
});

test('names that a file system does not accept are changed instead of losing the file', async () => {
  const long = '\u00e4'.repeat(200);
  const { fragment } = await createPaste({ files: [`${long}.txt`, `${long}.txt`, 'con.txt', 'NUL', 'end. . '].map(name => new File(['x'], name)), expiresIn: 3600 }, { origin: server });
  const got = await run(['get', '-o', 'odd', `${server}/${fragment}`]);
  assert.equal(got.code, 0, got.err);
  const names = await readdir(join(folder, 'odd'));
  assert.deepEqual(names.sort(), ['_NUL', '_con.txt', 'end', `${'\u00e4'.repeat(123)} (2).txt`, `${'\u00e4'.repeat(125)}.txt`].sort());
  assert.ok(names.every(name => Buffer.byteLength(name) <= 255));
});

test('a password is needed before a one-time message is retrieved', async () => {
  const sent = await run(['--password', '--reads', '1'], { input: 'once', password: 'long enough password' });
  assert.equal(sent.code, 0, sent.err);
  const refused = await run(['get', sent.out.trim()]);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /no terminal/);
  assert.equal((await run(['get', sent.out.trim()], { password: 'long enough password' })).out, 'once');
});

test('a passphrase also gives a short link, and wrong passwords fail', async () => {
  const sent = await run(['--passphrase', '--short'], { input: 'locked' });
  assert.equal(sent.code, 0, sent.err);
  const [full, short] = sent.out.trim().split('\n');
  const password = /Passphrase: ([a-z-]+)/.exec(sent.err)[1];
  assert.match(short, new RegExp(`^${server}/[2-9a-z]{6}$`));
  const results = await Promise.all([run(['get', full], { password }), run(['get', short], { password }), run(['get', full], { password: 'wrong password' }), run(['get', short], { password: 'wrong password' })]);
  assert.deepEqual(results.map(({ code, out }) => [code, out]), [[0, 'locked'], [0, 'locked'], [1, ''], [1, '']]);
  assert.ok(results.slice(2).every(({ err }) => /Wrong password/.test(err)));
});

test('mistakes are explained before anything is sent', async () => {
  const cases = [
    [['--expires', '3h'], /Unknown time/], [['--reads', '0'], /1 to 100/], [['--expires', '7d', 'a.txt'], /Files can be kept/], [['--short'], /needs --password/],
    [['missing.txt'], /missing\.txt/], [['.'], /not a file/], [['get'], /spaste get <link>/], [['get', 'nonsense'], /Invalid URL/], [['--unknown'], /unknown/],
    [['--server', 'http://example.com'], /https/], [['get', `http://example.com/#v3:${'a'.repeat(32)}`], /https/], [['get', `${server}/#v3:abc`], /Invalid/],
  ];
  const results = await Promise.all(cases.map(([args]) => run(args, { input: 'x' })));
  results.forEach(({ code, out, err }, i) => {
    assert.equal(code, 1, cases[i][0].join(' '));
    assert.equal(out, '');
    assert.match(err, cases[i][1]);
  });
  const binary = await run([], { input: Buffer.from([0xff, 0xfe, 0]) });
  assert.match(binary.err, /not text/);
  assert.match((await run(['--help'])).out, /^Usage:/);
});
