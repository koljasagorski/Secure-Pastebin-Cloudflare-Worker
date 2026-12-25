// Uses the same client code as the page, against the built Worker.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createPaste, fetchPaste, post } from '../web/client.browser.js';
import { CHUNK, createReadToken, decrypt, decryptFiles, encode, encrypt, parseFragment } from '../web/crypto.browser.js';
import { askFragment, boxFragment, createRequestKeys, openAnswer, parseRequest, sealAnswer } from '../web/request.browser.js';
import { startWorker } from '../scripts/local.js';

const origin = 'https://paste.test';
const DAY = 86400_000;
let mf, db, bucket;
let ip = 0;
before(async () => {
  ({ mf, db } = await startWorker());
  bucket = await mf.getR2Bucket('FILES');
  // Every request comes from another address, so the rate limits do not interfere.
  globalThis.fetch = (url, options) => mf.dispatchFetch(url, { ...options, headers: { 'CF-Connecting-IP': `198.51.100.${++ip}`, ...options.headers } });
});
after(async () => { await mf?.dispose(); });

const fails = (promise, status, message = /./) => assert.rejects(promise, error => error.status === status && message.test(error.message));
const cleanUp = async (offset = 0) => (await mf.getWorker()).scheduled({ cron: '*/15 * * * *', scheduledTime: new Date(Date.now() + offset) });
const row = id => db.prepare('SELECT * FROM pastes WHERE id = ?').bind(id).first();
async function until(condition) {
  for (let i = 0; i < 100; i++) {
    if (await condition()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail('The expected state was not reached');
}
async function create(options) {
  const { fragment, ...result } = await createPaste({ text: 'hello', expiresIn: 3600, ...options }, { origin });
  const link = parseFragment(fragment);
  const open = () => fetchPaste(`${origin}/api/read/${link.id}`, { readToken: link.readToken });
  return { ...result, link, open };
}
const bytes = size => new Uint8Array(size).map((_, i) => i * 31 >> 8);

test('a message can be opened exactly as often as chosen, also by parallel requests', async () => {
  const { link, open } = await create({ maxReads: 3 });
  const results = (await Promise.allSettled(Array.from({ length: 20 }, open)));
  const opened = results.filter(result => result.status === 'fulfilled').map(result => result.value);
  assert.equal(opened.length, 3);
  assert.ok(results.filter(result => result.status === 'rejected').every(result => result.reason.status === 404));
  assert.deepEqual(opened.map(paste => [paste.readsLeft, paste.burnAfterRead]).sort((a, b) => b[0] - a[0]), [[2, false], [1, false], [0, true]]);
  for (const paste of opened) assert.equal(await decrypt(paste.data, link.secret), 'hello');
  assert.equal(await row(link.id), null);
  const unlimited = await create();
  for (let i = 0; i < 4; i++) assert.equal((await unlimited.open()).readsLeft, null);
  const once = await create({ maxReads: 1 });
  assert.equal((await once.open()).burnAfterRead, true);
  await fails(once.open(), 404);
});

test('the number of retrievals must be plausible', async () => {
  const { encryptedData } = await encrypt('x');
  const { readTokenHash } = await createReadToken();
  const send = options => post(`${origin}/api/create`, { encryptedData, readTokenHash, expiresIn: 3600, burnAfterRead: false, hasPassword: false, ...options });
  for (const maxReads of [0, -1, 1, 1.5, 101, '3', true, [3]]) await fails(send({ maxReads }), 400, /retrievals/);
  await fails(send({ maxReads: 3, burnAfterRead: true }), 400, /retrievals/);
  for (const maxReads of [2, 100, null, undefined]) assert.equal((await send({ maxReads })).status, 201);
});

test('a counted file stays until its last download, and wrong tokens do not count', async () => {
  const { link, open } = await create({ files: [new File(['abc'], 'a.txt')], maxReads: 2 });
  await fails(fetchPaste(`${origin}/api/read/${link.id}`, { readToken: (await createReadToken()).readToken }), 404);
  assert.equal((await open()).readsLeft, 1);
  assert.ok(await bucket.head(link.id));
  const last = await open();
  assert.equal(last.burnAfterRead, true);
  assert.equal(await (await decryptFiles(last, last.bytes, link.secret))[0].data.text(), 'abc');
  await until(async () => !await bucket.head(link.id));
  await fails(open(), 404);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM downloads').first()).n, 0);
});

test('the last download does not delete a file that someone else is still downloading', async () => {
  const content = bytes(6_000_000);
  const { link, open } = await create({ files: [new File([content], 'a.bin')], maxReads: 2 });
  const slow = await post(`${origin}/api/read/${link.id}`, { readToken: link.readToken });
  // Begin to read. Miniflare cancels a response that nobody reads as soon as Node.js collects garbage.
  const reader = slow.body.getReader();
  const parts = [(await reader.read()).value];
  // The buffers of the network can take the rest at once, which ends this download early. So this row stands for one that goes on.
  const { n } = await db.prepare('INSERT INTO downloads (id, until) VALUES (?, ?) RETURNING n').bind(link.id, Date.now() + 3600_000).first();
  const fast = await open();
  assert.equal(fast.burnAfterRead, true);
  assert.equal(await row(link.id), null);
  for (let part; !(part = await reader.read()).done;) parts.push(part.value);
  const meta = JSON.parse(Buffer.from(slow.headers.get('x-paste-meta'), 'base64url'));
  const [file] = await decryptFiles(meta, new Blob(parts), link.secret);
  assert.ok(Buffer.from(await file.data.arrayBuffer()).equals(Buffer.from(content)));
  await until(async () => (await db.prepare('SELECT COUNT(*) AS n FROM downloads').first()).n === 1);
  // Cleanup must leave the file alone too, although its message is gone.
  await cleanUp(2 * 3600_000);
  assert.ok(await bucket.head(link.id));
  await db.prepare('UPDATE downloads SET until = 1 WHERE n = ?').bind(n).run();
  await cleanUp(2 * 3600_000);
  assert.equal(await bucket.head(link.id), null);
});

test('a cancelled one-time download still deletes the file', async () => {
  const { link } = await create({ files: [new File([bytes(6_000_000)], 'a.bin')], maxReads: 1 });
  const response = await post(`${origin}/api/read/${link.id}`, { readToken: link.readToken });
  await response.body.cancel();
  await until(async () => !await bucket.head(link.id));
  // Even if the end of a download is never recorded, cleanup removes the file later.
  const lost = await create({ files: [new File(['x'], 'x')] });
  await db.prepare('INSERT INTO downloads (id, until) VALUES (?, ?)').bind(lost.link.id, Date.now() + 3600_000).run();
  await db.prepare('UPDATE pastes SET expires_at = 1 WHERE id = ?').bind(lost.link.id).run();
  await cleanUp();
  assert.ok(await bucket.head(lost.link.id));
  await db.prepare('UPDATE downloads SET until = 1').run();
  await cleanUp();
  assert.equal(await bucket.head(lost.link.id), null);
  assert.equal(await row(lost.link.id), null);
});

test('large files travel in parts, survive a failed part, and open again', async () => {
  const content = bytes(2 * CHUNK + 5000);
  const progress = [];
  let failures = 0;
  const send = async (url, body, headers) => {
    if (url.endsWith('/2') && failures++ < 1) throw new TypeError('connection lost');
    return (await post(url, body, headers)).json();
  };
  const { fragment } = await createPaste({ files: [new File([content], 'large.bin')], expiresIn: 3600, maxReads: 1 }, { origin, send, onProgress: value => progress.push(value) });
  assert.equal(failures, 2);
  assert.equal(progress.at(-1), 1);
  const link = parseFragment(fragment);
  assert.equal((await bucket.head(link.id)).size, content.length + 3 * 16 + 4 + JSON.stringify({ files: [{ name: 'large.bin', type: '', size: content.length }] }).length);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM uploads').first()).n, 0);
  const seen = [];
  const paste = await fetchPaste(`${origin}/api/read/${link.id}`, { readToken: link.readToken }, value => seen.push(value));
  assert.equal(seen.at(-1), 1);
  const [file] = await decryptFiles(paste, paste.bytes, link.secret);
  assert.ok(Buffer.from(await file.data.arrayBuffer()).equals(Buffer.from(content)));
});

test('uploads in parts reject wrong sizes, unknown uploads, and incomplete or repeated ends', async () => {
  const { readTokenHash } = await createReadToken();
  const options = { version: 3, iv: encode(new Uint8Array(7)), size: CHUNK + 100, expiresIn: 3600, burnAfterRead: false, hasPassword: false, readTokenHash };
  const start = changes => post(`${origin}/api/upload/start`, { ...options, ...changes }).then(response => response.json());
  await fails(start({ size: CHUNK }), 400);
  await fails(start({ size: 1.5 * CHUNK + .5 }), 400);
  await fails(start({ size: 1_000_000_001 }), 413, /1 GB/);
  await fails(start({ version: undefined, iv: encode(new Uint8Array(12)) }), 400);
  await fails(start({ expiresIn: 604800 }), 400, /expiration/);
  const { id } = await start();
  const part = (number, size, key = id) => post(`${origin}/api/upload/${key}/${number}`, new ArrayBuffer(size)).then(response => response.json());
  await fails(part(1, 100), 400);
  await fails(part(2, 101), 400);
  await fails(part(3, 100), 400);
  await fails(part(1, 100, 'a'.repeat(32)), 404, /no longer active/);
  const etags = [(await part(1, CHUNK)).etag, (await part(2, 100)).etag];
  const finish = (key, list) => post(`${origin}/api/upload/${key}/finish`, { etags: list }).then(response => response.json());
  await fails(finish(id, [1, 2]), 400);
  assert.equal((await finish(id, etags)).id, id);
  // The first answer can get lost, so the same end gives the same result again, but not for long.
  const again = await finish(id, etags);
  assert.deepEqual([again.id, again.expiresAt], [id, (await row(id)).expires_at]);
  await db.prepare('UPDATE pastes SET created = created - 3600000 WHERE id = ?').bind(id).run();
  await fails(finish(id, etags), 404);
  assert.ok(await bucket.head(id));
  assert.equal(JSON.parse((await row(id)).encrypted_data).version, 3);

  const incomplete = (await start()).id;
  const [only] = [(await part(1, CHUNK, incomplete)).etag];
  await fails(finish(incomplete, [only]), 400, /Incomplete/);
  assert.equal(await bucket.head(incomplete), null);
  assert.equal(await row(incomplete), null);
  await fails(part(2, 100, incomplete), 404);

  const stale = (await start()).id;
  await db.prepare('UPDATE uploads SET created = ? WHERE id = ?').bind(Date.now() - 7 * 3600_000, stale).run();
  // Not the large part: a connection can break if its answer comes before all of it was sent.
  await fails(part(2, 100, stale), 404);
  await fails(finish(stale, etags), 404);
  await cleanUp();
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM uploads').first()).n, 0);
});

test('an upload survives a lost connection at its very end, and parallel ends create one message', async () => {
  const previous = globalThis.fetch;
  let lost = 0;
  globalThis.fetch = async (url, options) => {
    const response = await previous(url, options);
    if (!url.endsWith('/finish') || lost++) return response;
    await response.arrayBuffer();
    throw new TypeError('connection lost');
  };
  try {
    const { link, open } = await create({ files: [new File([bytes(CHUNK + 5)], 'x')] });
    assert.equal(lost, 2);
    assert.equal((await decryptFiles(await open(), (await open()).bytes, link.secret))[0].data.size, CHUNK + 5);
  } finally { globalThis.fetch = previous; }

  const { id } = await (await post(`${origin}/api/upload/start`, { version: 3, iv: encode(new Uint8Array(7)), size: CHUNK + 1, expiresIn: 3600, burnAfterRead: false, hasPassword: false, readTokenHash: (await createReadToken()).readTokenHash })).json();
  const etags = [];
  for (const [i, size] of [CHUNK, 1].entries()) etags.push((await (await post(`${origin}/api/upload/${id}/${i + 1}`, new ArrayBuffer(size))).json()).etag);
  const ends = await Promise.allSettled(Array.from({ length: 6 }, () => post(`${origin}/api/upload/${id}/finish`, { etags })));
  // Whoever comes too early is told to ask again.
  assert.ok(ends.some(({ status }) => status === 'fulfilled'));
  assert.ok(ends.every(({ status, reason }) => status === 'fulfilled' || reason.status === 503));
  assert.equal((await post(`${origin}/api/upload/${id}/finish`, { etags })).status, 201);
  assert.equal((await bucket.head(id)).size, CHUNK + 1);
});

test('sending a tiny last part again and again uses up the daily limit', async () => {
  const used = () => db.prepare("SELECT bytes FROM usage WHERE kind = 'file'").first('bytes');
  const { id } = await (await post(`${origin}/api/upload/start`, { version: 3, iv: encode(new Uint8Array(7)), size: CHUNK + 1, expiresIn: 3600, burnAfterRead: false, hasPassword: false, readTokenHash: (await createReadToken()).readTokenHash })).json();
  const before = await used();
  for (let i = 0; i < 3; i++) await post(`${origin}/api/upload/${id}/2`, new ArrayBuffer(1));
  assert.equal(await used() - before, 3_000_000);
});

test('pages from before this release can still upload in one piece', async () => {
  const { readTokenHash, readToken } = await createReadToken();
  const upload = (version, length) => post(`${origin}/api/upload`, new ArrayBuffer(30), { 'X-Paste-Meta': encode(new TextEncoder().encode(JSON.stringify(
    { version, iv: encode(new Uint8Array(length)), expiresIn: 3600, burnAfterRead: false, hasPassword: false, readTokenHash }))) });
  const { id } = await (await upload(undefined, 12)).json();
  const paste = await fetchPaste(`${origin}/api/read/${id}`, { readToken });
  assert.equal(paste.version, 2);
  assert.equal(paste.bytes.size, 30);
  for (const [version, length] of [[undefined, 7], [3, 12], [2, 12], [4, 7]]) await fails(upload(version, length), 400);
});

test('the daily limits hold, also for parallel requests, and refused files are not kept', async () => {
  const small = await startWorker({ vars: { DAILY_UPLOAD_MB: 3, DAILY_TEXT_MB: 0.005 } });
  const previous = globalThis.fetch;
  globalThis.fetch = (url, options) => small.mf.dispatchFetch(url, { ...options, headers: { 'CF-Connecting-IP': `203.0.113.${++ip % 250}`, ...options.headers } });
  try {
    const files = [new File(['x'], 'x')];
    const settle = async (count, options) => (await Promise.allSettled(Array.from({ length: count }, () => create(options)))).map(({ reason }) => reason?.status ?? 201).sort();
    // Each small file counts as 1 MB.
    assert.deepEqual(await settle(8, { files }), [201, 201, 201, 507, 507, 507, 507, 507]);
    const store = await small.mf.getR2Bucket('FILES');
    assert.equal((await store.list()).objects.length, 3);
    await fails(create({ files }), 507, /daily limit/);
    await fails(create({ files: [new File([bytes(CHUNK + 1)], 'x')] }), 507, /daily limit/);
    assert.equal((await small.db.prepare('SELECT COUNT(*) AS n FROM uploads').first()).n, 0);
    // Texts have their own limit, which files cannot use up. A short one counts as about 530 bytes.
    const texts = await settle(12, {});
    assert.equal(texts.filter(status => status === 201).length, 9);
    // The next day starts at zero, and cleanup forgets the old one.
    await small.db.prepare('UPDATE usage SET day = day - 1').run();
    assert.ok(await create({ files }));
    await (await small.mf.getWorker()).scheduled({ cron: '*/15 * * * *' });
    assert.deepEqual((await small.db.prepare('SELECT day, kind FROM usage').all()).results, [{ day: Math.floor(Date.now() / DAY), kind: 'file' }]);
  } finally {
    globalThis.fetch = previous;
    await small.mf.dispose();
  }
});

test('an upload in parts that exceeds the daily limit midway is discarded', async () => {
  const { id } = await (await post(`${origin}/api/upload/start`, { version: 3, iv: encode(new Uint8Array(7)), size: CHUNK + 100, expiresIn: 3600, burnAfterRead: false, hasPassword: false, readTokenHash: (await createReadToken()).readTokenHash })).json();
  const used = await db.prepare("SELECT bytes FROM usage WHERE kind = 'file'").first('bytes');
  await db.prepare("UPDATE usage SET bytes = 20000000000 WHERE kind = 'file'").run();
  await fails(post(`${origin}/api/upload/${id}/2`, new ArrayBuffer(100)), 507);
  await db.prepare("UPDATE usage SET bytes = ? WHERE kind = 'file'").bind(used).run();
  assert.equal((await post(`${origin}/api/upload/${id}/2`, new ArrayBuffer(100))).status, 200);
});

test('a requested secret reaches only the person who asked', async () => {
  const keys = await createRequestKeys();
  const { id, expiresAt } = await (await post(`${origin}/api/request`, { expiresIn: 86400, readTokenHash: keys.readTokenHash })).json();
  const ask = parseRequest(askFragment(id, keys));
  const box = parseRequest(boxFragment(id, keys));
  const read = async readToken => (await post(`${origin}/api/request/${box.id}/read`, { readToken })).json();
  const status = async () => (await post(`${origin}/api/request/${ask.id}`, {})).json();
  assert.deepEqual(await status(), { answered: false, expiresAt });
  assert.deepEqual(await read(box.readToken), { answer: null, expiresAt });

  const { fragment } = await createPaste({ text: 'the password', expiresIn: 3600, maxReads: 1 }, { origin });
  const answer = await sealAnswer(ask.publicKey, fragment.slice(1));
  for (const invalid of [undefined, '', 'x', '!'.repeat(100), encode(new Uint8Array(513))]) await fails(post(`${origin}/api/request/${id}/answer`, { answer: invalid }), 400);
  // The same answer can arrive twice if a connection broke.
  for (let i = 0; i < 2; i++) assert.equal((await post(`${origin}/api/request/${id}/answer`, { answer })).status, 201);
  // It stays for as long as any message can exist, even though the request was open for only one day.
  assert.ok((await read(box.readToken)).expiresAt > Date.now() + 29.9 * DAY);
  // The first answer stays, and only the read token gives access to it.
  await fails(post(`${origin}/api/request/${id}/answer`, { answer: await sealAnswer(ask.publicKey, 'another one') }), 409, /already/);
  assert.equal((await status()).answered, true);
  await fails(read((await createReadToken()).readToken), 404);
  await fails(read(keys.readTokenHash), 404);

  const received = parseFragment(await openAnswer(box.privateKey, (await read(box.readToken)).answer));
  const paste = await fetchPaste(`${origin}/api/read/${received.id}`, { readToken: received.readToken });
  assert.equal(await decrypt(paste.data, received.secret), 'the password');

  // The server never sees a key, or anything that leads to the message.
  const stored = JSON.stringify(await db.prepare('SELECT * FROM requests WHERE id = ?').bind(id).first());
  for (const secret of [keys.publicKey, keys.privateKey, keys.readToken, received.secret, received.readToken, received.id]) assert.ok(!stored.includes(secret));
});

test('requests expire, are cleaned up, and need valid options', async () => {
  const { readTokenHash, readToken } = await createRequestKeys();
  for (const body of [{}, { expiresIn: 300, readTokenHash }, { expiresIn: 86400 }, { expiresIn: 86400, readTokenHash: 'x' }]) await fails(post(`${origin}/api/request`, body), 400);
  const { id } = await (await post(`${origin}/api/request`, { expiresIn: 3600, readTokenHash })).json();
  await db.prepare('UPDATE requests SET expires_at = ? WHERE id = ?').bind(Date.now() - 1, id).run();
  await fails(post(`${origin}/api/request/${id}`, {}), 404);
  await fails(post(`${origin}/api/request/${id}/read`, { readToken }), 404);
  await fails(post(`${origin}/api/request/${id}/answer`, { answer: encode(new Uint8Array(100)) }), 409);
  await cleanUp();
  assert.equal(await db.prepare('SELECT id FROM requests WHERE id = ?').bind(id).first(), null);
});
