import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encrypt, decrypt, encryptFiles, decryptFiles, checkFiles, readMessage, textLimit, parseFragment, createReadToken, encode, decode, CHUNK, MAX_FILES, MAX_PLAINTEXT, MAX_UPLOAD } from '../web/crypto.browser.js';

test('AES-GCM roundtrip preserves whitespace, Unicode, and code literally', async () => {
  const text = '  <script>alert("x")</script>\nمرحبا 👋\n\t  ';
  const encrypted = await encrypt(text);
  assert.equal(await decrypt(encrypted.encryptedData, encrypted.secret), text);
  assert.ok(!JSON.stringify(encrypted.encryptedData).includes(text));
  assert.deepEqual(parseFragment('#' + 'a'.repeat(32) + ':' + encrypted.secret), {
    id: 'a'.repeat(32), secret: encrypted.secret, hasPassword: false,
  });
});

test('Markdown is marked inside the encrypted text, which stays the same', async () => {
  const text = '\n# Grüße\n';
  for (const markdown of [true, false]) {
    const { encryptedData, secret } = await encrypt(text, null, markdown);
    assert.deepEqual(Object.keys(encryptedData), ['version', 'iv', 'data']);
    assert.deepEqual(readMessage(await decrypt(encryptedData, secret)), { text, markdown });
    // The mark counts towards the limit, so the server accepts every message the browser creates.
    const longest = await encrypt('x'.repeat(textLimit(markdown)), null, markdown);
    assert.equal(decode(longest.encryptedData.data).length, MAX_PLAINTEXT + 16);
    await assert.rejects(encrypt('x'.repeat(textLimit(markdown) + 1), null, markdown), /64 KiB/);
    await assert.rejects(encrypt(' \n', null, markdown), /enter content/);
  }
});

test('password-derived encryption rejects wrong password and allows retry', async () => {
  const encrypted = await encrypt('password test', 'long test password');
  await assert.rejects(decrypt(encrypted.encryptedData, encrypted.secret, 'incorrect password'));
  assert.equal(await decrypt(encrypted.encryptedData, encrypted.secret, 'long test password'), 'password test');
  assert.equal(parseFragment('a'.repeat(32) + ':' + encrypted.secret + ':pwd2').hasPassword, true);
});

test('tampered ciphertext fails authentication', async () => {
  const encrypted = await encrypt('integrity');
  const bytes = decode(encrypted.encryptedData.data);
  bytes[0] ^= 1;
  await assert.rejects(decrypt({ ...encrypted.encryptedData, data: encode(bytes) }, encrypted.secret));
});

test('encryption uses independent random keys and IVs', async () => {
  const a = await encrypt('same');
  const b = await encrypt('same');
  assert.notEqual(a.secret, b.secret);
  assert.notEqual(a.encryptedData.iv, b.encryptedData.iv);
  assert.notEqual(a.encryptedData.data, b.encryptedData.data);
});

test('size limits are based on UTF-8 bytes and boundary can be decrypted', async () => {
  const text = 'x'.repeat(MAX_PLAINTEXT);
  const encrypted = await encrypt(text);
  assert.equal(await decrypt(encrypted.encryptedData, encrypted.secret), text);
  await assert.rejects(encrypt(text + 'x'), /64 KiB/);
  await assert.rejects(encrypt('🦊'.repeat(17000)), /64 KiB/);
  await assert.rejects(encrypt('  '), /enter content/);
  await assert.rejects(encrypt('x', 'short'), /12 characters/);
});

test('malformed and legacy fragment formats fail before fetching', () => {
  for (const fragment of ['invalid', 'x:abc', 'a'.repeat(32) + ':AA', 'a'.repeat(32) + ':' + 'A'.repeat(22) + ':pwd', 'a'.repeat(32) + ':' + 'A'.repeat(43) + ':unknown']) {
    assert.throws(() => parseFragment(fragment));
  }
});

test('v3 links carry an independent read token and only its SHA-256 digest is stored', async () => {
  const access = await createReadToken();
  const other = await createReadToken();
  assert.equal(decode(access.readToken).length, 32);
  assert.notEqual(access.readToken, other.readToken);
  assert.equal(access.readTokenHash, encode(await crypto.subtle.digest('SHA-256', decode(access.readToken))));
  assert.notEqual(access.readTokenHash, access.readToken);
  for (const password of [null, 'long test password']) {
    const encrypted = await encrypt('v3 message', password);
    assert.notEqual(access.readToken, encrypted.secret);
    const fragment = `#v3:${'a'.repeat(32)}:${encrypted.secret}:${access.readToken}${password ? ':pwd3' : ''}`;
    assert.deepEqual(parseFragment(fragment), {
      id: 'a'.repeat(32), secret: encrypted.secret, readToken: access.readToken, hasPassword: password !== null, ...(password ? { kdf: 'argon2id' } : {}),
    });
    if (password) assert.equal(parseFragment(fragment.replace(':pwd3', ':pwd2')).kdf, 'pbkdf2');
    assert.throws(() => parseFragment(fragment.replace(access.readToken, 'AA')));
    assert.throws(() => parseFragment(fragment.replace(access.readToken, '')));
    assert.throws(() => parseFragment(fragment + ':extra'));
  }
  assert.throws(() => parseFragment('x'.repeat(257)));
});

async function collect(sealed) {
  const parts = [];
  for await (const { index, bytes } of sealed.chunks) parts[index] = new Uint8Array(bytes);
  return parts;
}
const contents = files => Promise.all(files.map(async file => [file.name, file.type, await file.data.text()]));

test('file encryption keeps names, types, and bytes; password and wrong key behave', async () => {
  const sealed = await encryptFiles([
    new File(['ü'.repeat(70000)], 'rändom.bin', { type: 'application/x-test' }), new File(['two'], 'same'), new File(['three'], 'same'),
  ]);
  const ciphertext = new Blob(await collect(sealed));
  assert.equal(sealed.count, 1);
  assert.equal(ciphertext.size, sealed.size);
  assert.ok(!Buffer.from(await ciphertext.arrayBuffer()).includes('same'));
  assert.deepEqual(await contents(await decryptFiles(sealed, ciphertext, sealed.secret)),
    [['rändom.bin', 'application/x-test', 'ü'.repeat(70000)], ['same', '', 'two'], ['same', '', 'three']]);
  const locked = await encryptFiles([new File(['x'], 'x')], 'a long enough password');
  const data = new Blob(await collect(locked));
  assert.equal((await decryptFiles(locked, data, locked.secret, 'a long enough password'))[0].name, 'x');
  await assert.rejects(decryptFiles(locked, data, locked.secret, 'another long password'));
  await assert.rejects(decryptFiles({ ...locked, version: 4 }, data, locked.secret, 'a long enough password'), /Unsupported/);
  await assert.rejects(encryptFiles([new File(['x'], 'x')], 'short'));
});

test('large files are encrypted in chunks that cannot be reordered, repeated, left out, or cut off', async () => {
  const bytes = new Uint8Array(2 * CHUNK + 1000).map((_, i) => i * 31 >> 8);
  const sealed = await encryptFiles([new File([bytes], 'large.bin'), new File(['end'], 'small.txt')]);
  const chunks = await collect(sealed);
  assert.equal(sealed.count, 3);
  assert.deepEqual(chunks.map(chunk => chunk.length === CHUNK), [true, true, false]);
  assert.equal(chunks.reduce((sum, chunk) => sum + chunk.length, 0), sealed.size);
  const open = parts => decryptFiles(sealed, new Blob(parts), sealed.secret);
  const progress = [];
  const [large, small] = await decryptFiles(sealed, new Blob(chunks), sealed.secret, null, undefined, fraction => progress.push(fraction));
  assert.ok(Buffer.from(await large.data.arrayBuffer()).equals(Buffer.from(bytes)));
  assert.equal(await small.data.text(), 'end');
  assert.equal(progress.length, 3);
  assert.equal(progress.at(-1), 1);
  const [a, b, c] = chunks;
  for (const parts of [[b, a, c], [a, a, c], [a, c], [a, b], [a], [b, c], [a, b, c, c], [a, b, c.subarray(0, -1)], []]) await assert.rejects(open(parts));
  // Recompute the first and last chunk independently: AES-256-GCM, nonce = prefix, 32-bit position, last flag.
  const key = await crypto.subtle.importKey('raw', decode(sealed.secret), 'AES-GCM', false, ['decrypt']);
  const additionalData = new TextEncoder().encode('paste-files-v3');
  for (const [chunk, end] of [[a, [0, 0, 0, 0, 0]], [c, [0, 0, 0, 2, 1]]]) {
    await crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array([...decode(sealed.iv), ...end]), additionalData }, key, chunk);
  }
});

test('file selections are limited in count and total size, and empty files are named', async () => {
  const file = size => ({ name: 'x', type: '', size });
  checkFiles(Array(MAX_FILES).fill(file(1)));
  checkFiles([file(MAX_UPLOAD - 1), file(1)]);
  assert.throws(() => checkFiles([]), /at least one/);
  assert.throws(() => checkFiles(Array(MAX_FILES + 1).fill(file(1))), /at most/);
  assert.throws(() => checkFiles([file(MAX_UPLOAD), file(1)]), /1 GB/);
  await assert.rejects(encryptFiles([new File(['x'], 'x'), new File([], 'blank.txt')]), /blank\.txt/);
  // The metadata and the authentication tags push this one over the limit.
  const block = new Blob([new Uint8Array(MAX_UPLOAD / 100)]);
  await assert.rejects(encryptFiles([new File(Array(100).fill(block), 'x')]), /1 GB/);
});

test('file links from before the chunked format still open; inconsistent sizes are rejected', async () => {
  const seal = async (meta, content) => {
    const json = new TextEncoder().encode(JSON.stringify(meta));
    const secret = crypto.getRandomValues(new Uint8Array(32));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await crypto.subtle.importKey('raw', secret, 'AES-GCM', false, ['encrypt']);
    const plain = await new Blob([new Uint8Array([0, 0, 0, json.length]), json, content]).arrayBuffer();
    return [{ version: 2, iv: encode(iv) }, new Blob([await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain)]), encode(secret)];
  };
  assert.deepEqual(await contents(await decryptFiles(...await seal({ name: 'old.txt', type: 'text/plain', size: 3 }, 'abc'))), [['old.txt', 'text/plain', 'abc']]);
  assert.deepEqual(await contents(await decryptFiles(...await seal({ files: [{ name: 'a', type: '', size: 1 }, { name: 'b', type: '', size: 2 }] }, 'abc'))), [['a', '', 'a'], ['b', '', 'bc']]);
  for (const size of [2, 4, -1, '3']) await assert.rejects(decryptFiles(...await seal({ files: [{ name: 'x', type: '', size }] }, 'abc')), /Invalid file/);
  await assert.rejects(decryptFiles(...await seal({ files: [] }, '')), /Invalid file/);
  // One byte for the length allows only short metadata here.
  await assert.rejects(decryptFiles(...await seal({ files: Array(101).fill(0) }, '')), /Invalid file/);
});

test('Argon2id matches the reference and RFC 9106 test vectors', async () => {
  const { argon2idAsync } = await import('../web/argon2.browser.js');
  const hex = bytes => Buffer.from(bytes).toString('hex');
  assert.equal(hex(await argon2idAsync('password', 'somesalt', { t: 2, m: 65536, p: 1, dkLen: 32 })),
    '09316115d5cf24ed5a15a31a3ba326e5cf32edc24702987c02b6566f61913cf7');
  assert.equal(hex(await argon2idAsync(new Uint8Array(32).fill(1), new Uint8Array(16).fill(2), {
    t: 3, m: 32, p: 4, dkLen: 32, key: new Uint8Array(8).fill(3), personalization: new Uint8Array(12).fill(4),
  })), '0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659');
});

test('passwords use Argon2id; key and short-link proof are separate; PBKDF2 links still open', async () => {
  const { encrypt, decrypt, authProof, forgetPassword, decode, encode } = await import('../web/crypto.browser.js');
  const password = 'long test password';
  const sealed = await encrypt('argon2 message', password);
  const salt = decode(sealed.secret);
  // Recompute the key independently: Argon2id, then HKDF with the documented label.
  const { argon2idAsync } = await import('../web/argon2.browser.js');
  const master = await crypto.subtle.importKey('raw', await argon2idAsync(password, salt, { m: 65536, t: 3, p: 1, dkLen: 32 }), 'HKDF', false, ['deriveKey', 'deriveBits']);
  const hkdf = info => ({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: new TextEncoder().encode(info) });
  const key = await crypto.subtle.deriveKey(hkdf('paste-key'), master, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: decode(sealed.encryptedData.iv) }, key, decode(sealed.encryptedData.data));
  assert.equal(new TextDecoder().decode(plain), 'argon2 message');
  const auth = await authProof(password, sealed.secret);
  assert.equal(auth.proof, encode(await crypto.subtle.deriveBits(hkdf('short-link-auth'), master, 256)));
  forgetPassword();
  assert.deepEqual(await authProof(password, sealed.secret), auth);
  assert.notEqual((await authProof('another password!!', sealed.secret)).proof, auth.proof);
  await assert.rejects(decrypt(sealed.encryptedData, sealed.secret, password, 'pbkdf2'));
  await assert.rejects(decrypt(sealed.encryptedData, sealed.secret, password, 'scrypt'), /Unsupported/);

  // A message sealed the old way: PBKDF2-HMAC-SHA-256, 600,000 iterations.
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey', 'deriveBits']);
  const oldKey = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 600000, hash: 'SHA-256' }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, oldKey, new TextEncoder().encode('old message'));
  const envelope = { version: 2, iv: encode(iv), data: encode(data) };
  assert.equal(await decrypt(envelope, sealed.secret, password, 'pbkdf2'), 'old message');
  await assert.rejects(decrypt(envelope, sealed.secret, password));
  const oldProof = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: new Uint8Array([...salt, ...new TextEncoder().encode('short-link-auth')]), iterations: 600000, hash: 'SHA-256' }, material, 256);
  assert.equal((await authProof(password, sealed.secret, 'pbkdf2')).proof, encode(oldProof));
});

test('suggested passphrases are six list words, long enough, and drawn from the whole list', async () => {
  const { createPassphrase } = await import('../web/crypto.browser.js');
  const { WORDS } = await import('../web/words.browser.js');
  assert.equal(new Set(WORDS).size, 1295);
  assert.ok(WORDS.every(word => /^[a-z]{3,5}$/.test(word)));
  const seen = new Set();
  for (let i = 0; i < 5000; i++) {
    const words = createPassphrase().split('-');
    assert.equal(words.length, 6);
    for (const word of words) seen.add(word);
  }
  assert.deepEqual([...seen].sort(), [...WORDS].sort());
  assert.ok(createPassphrase().length >= 12);
});
