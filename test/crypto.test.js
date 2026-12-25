import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encrypt, decrypt, parseFragment, createReadToken, encode, decode, MAX_PLAINTEXT } from '../web/crypto.browser.js';

test('AES-GCM roundtrip preserves whitespace, Unicode, and code literally', async () => {
  const text = '  <script>alert("x")</script>\nمرحبا 👋\n\t  ';
  const encrypted = await encrypt(text);
  assert.equal(await decrypt(encrypted.encryptedData, encrypted.secret), text);
  assert.ok(!JSON.stringify(encrypted.encryptedData).includes(text));
  assert.deepEqual(parseFragment('#' + 'a'.repeat(32) + ':' + encrypted.secret), {
    id: 'a'.repeat(32), secret: encrypted.secret, hasPassword: false,
  });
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
    const fragment = `#v3:${'a'.repeat(32)}:${encrypted.secret}:${access.readToken}${password ? ':pwd2' : ''}`;
    assert.deepEqual(parseFragment(fragment), {
      id: 'a'.repeat(32), secret: encrypted.secret, readToken: access.readToken, hasPassword: password !== null,
    });
    assert.throws(() => parseFragment(fragment.replace(access.readToken, 'AA')));
    assert.throws(() => parseFragment(fragment.replace(access.readToken, '')));
    assert.throws(() => parseFragment(fragment + ':extra'));
  }
  assert.throws(() => parseFragment('x'.repeat(257)));
});

test('file encryption keeps names, types, and bytes; password and wrong key behave', async () => {
  const { encryptFiles, decryptFiles } = await import('../web/crypto.browser.js');
  const bytes = new Uint8Array(70000);
  for (let i = 0; i < bytes.length; i += 65536) crypto.getRandomValues(bytes.subarray(i, i + 65536));
  const sealed = await encryptFiles([
    new File([bytes], 'rändom.bin', { type: 'application/x-test' }), new File(['two'], 'same'), new File(['three'], 'same'),
  ]);
  const [first, ...rest] = await decryptFiles(sealed.iv, sealed.ciphertext, sealed.secret);
  assert.equal(first.name, 'rändom.bin');
  assert.equal(first.type, 'application/x-test');
  assert.deepEqual(first.data, bytes);
  assert.deepEqual(rest.map(file => [file.name, new TextDecoder().decode(file.data)]), [['same', 'two'], ['same', 'three']]);
  const locked = await encryptFiles([new File(['x'], 'x')], 'a long enough password');
  assert.equal((await decryptFiles(locked.iv, locked.ciphertext, locked.secret, 'a long enough password'))[0].name, 'x');
  await assert.rejects(decryptFiles(locked.iv, locked.ciphertext, locked.secret, 'another long password'));
  await assert.rejects(encryptFiles([new File(['x'], 'x')], 'short'));
});

test('file selections are limited in count and total size, and empty files are named', async () => {
  const { checkFiles, encryptFiles, MAX_FILES, MAX_FILE_BYTES } = await import('../web/crypto.browser.js');
  const file = size => ({ name: 'x', type: '', size });
  checkFiles(Array(MAX_FILES).fill(file(1)));
  checkFiles([file(MAX_FILE_BYTES - 1), file(1)]);
  assert.throws(() => checkFiles([]), /at least one/);
  assert.throws(() => checkFiles(Array(MAX_FILES + 1).fill(file(1))), /at most/);
  assert.throws(() => checkFiles([file(MAX_FILE_BYTES), file(1)]), /100 MB/);
  await assert.rejects(encryptFiles([new File(['x'], 'x'), new File([], 'blank.txt')]), /blank\.txt/);
  // The metadata pushes this one over the request limit.
  await assert.rejects(encryptFiles([new File([new Uint8Array(MAX_FILE_BYTES)], 'x')]), /100 MB/);
});

test('single-file links from before multi-file support still open; inconsistent sizes are rejected', async () => {
  const { decryptFiles, encode } = await import('../web/crypto.browser.js');
  const seal = async (meta, content) => {
    const json = new TextEncoder().encode(JSON.stringify(meta));
    const secret = crypto.getRandomValues(new Uint8Array(32));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await crypto.subtle.importKey('raw', secret, 'AES-GCM', false, ['encrypt']);
    const plain = await new Blob([new Uint8Array([0, 0, 0, json.length]), json, content]).arrayBuffer();
    return [encode(iv), await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain), encode(secret)];
  };
  const [old] = await decryptFiles(...await seal({ name: 'old.txt', type: 'text/plain', size: 3 }, 'abc'));
  assert.equal(old.name, 'old.txt');
  assert.equal(new TextDecoder().decode(old.data), 'abc');
  for (const size of [2, 4, -1, '3']) await assert.rejects(decryptFiles(...await seal({ files: [{ name: 'x', type: '', size }] }, 'abc')), /Invalid file/);
  await assert.rejects(decryptFiles(...await seal({ files: [] }, '')), /Invalid file/);
});
