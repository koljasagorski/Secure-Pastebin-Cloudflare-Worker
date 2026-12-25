import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDecipheriv, createPrivateKey, createPublicKey, diffieHellman, hkdfSync } from 'node:crypto';
import { askFragment, boxFragment, createRequestKeys, openAnswer, parseRequest, sealAnswer } from '../web/request.browser.js';
import { encode } from '../web/crypto.browser.js';

const ID = 'a'.repeat(32);

test('an answer opens only with the private key of its request', async () => {
  const keys = await createRequestKeys();
  const text = `v3:${'b'.repeat(32)}:secret`;
  const answer = await sealAnswer(keys.publicKey, text);
  assert.equal(await openAnswer(keys.privateKey, answer), text);
  assert.notEqual(await sealAnswer(keys.publicKey, text), answer);
  await assert.rejects(openAnswer((await createRequestKeys()).privateKey, answer), { name: 'OperationError' });
  // Every byte is protected: the public key of the sender, the nonce, the ciphertext, and the tag.
  const bytes = Buffer.from(answer, 'base64url');
  for (const position of [0, 31, 32, 43, 44, bytes.length - 1]) {
    const changed = Buffer.from(bytes);
    changed[position] ^= 1;
    await assert.rejects(openAnswer(keys.privateKey, encode(changed)));
  }
});

test('the protocol is X25519, HKDF-SHA-256, and AES-256-GCM as documented', async () => {
  const keys = await createRequestKeys();
  const answer = Buffer.from(await sealAnswer(keys.publicKey, 'independent check'), 'base64url');
  const sender = answer.subarray(0, 32);
  const shared = diffieHellman({
    privateKey: createPrivateKey({ key: { kty: 'OKP', crv: 'X25519', d: keys.privateKey, x: keys.publicKey }, format: 'jwk' }),
    publicKey: createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: sender.toString('base64url') }, format: 'jwk' }),
  });
  const info = Buffer.concat([Buffer.from('paste-request-v1'), sender, Buffer.from(keys.publicKey, 'base64url')]);
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(hkdfSync('sha256', shared, '', info, 32)), answer.subarray(32, 44));
  decipher.setAuthTag(answer.subarray(-16));
  assert.equal(decipher.update(answer.subarray(44, -16), null, 'utf8') + decipher.final('utf8'), 'independent check');
});

test('weak public keys and incomplete links are refused', async () => {
  // These give the same shared secret for every private key.
  for (const first of [0, 1]) {
    const weak = new Uint8Array(32);
    weak[0] = first;
    await assert.rejects(sealAnswer(encode(weak), 'x'), /Invalid request link/);
  }
  const keys = await createRequestKeys();
  const ask = askFragment(ID, keys);
  const box = boxFragment(ID, keys);
  assert.deepEqual(parseRequest(ask), { id: ID, publicKey: keys.publicKey });
  assert.deepEqual(parseRequest(box), { id: ID, privateKey: keys.privateKey, readToken: keys.readToken });
  assert.ok(!ask.includes(keys.privateKey) && !ask.includes(keys.readToken));
  for (const link of [ask.slice(0, -1), `${ask}:x`, box.slice(0, -10), box.replace(ID, 'x'), '#ask1', '#box1:', ask.replace('ask1', 'box1'), box.replace('box1', 'ask1')]) {
    assert.throws(() => parseRequest(link));
  }
  for (const other of ['', '#', `#v3:${ID}:x:y`, `#${ID}:x`]) assert.equal(parseRequest(other), null);
});
