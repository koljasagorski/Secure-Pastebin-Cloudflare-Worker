// "Send me a secret": someone asks for a message that only they can read.
//
// The browser that asks creates an X25519 key pair. The public key goes into the link for the other person, the private
// key into a second link that stays with whoever asked. Both are in the part after #, so the server sees neither of them.
// An answer is a normal one-time message. Its link is encrypted for the public key and stored with the request. The
// server cannot swap an answer for its own, because it does not know the public key.
import { encode, decode, createReadToken } from './crypto.browser.js';

const X25519 = { name: 'X25519' };
const BASE_POINT = Uint8Array.from({ length: 32 }, (_, i) => (i ? 0 : 9));
// Web Crypto imports private keys only in this wrapping (RFC 8410).
const PKCS8 = Uint8Array.of(0x30, 0x2e, 2, 1, 0, 0x30, 5, 6, 3, 0x2b, 0x65, 0x6e, 4, 0x22, 4, 0x20);
const ID = /^[a-f0-9]{32}$/;

function join(...parts) {
  const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.length;
  }
  return bytes;
}

async function agree(privateKey, publicKey) {
  try {
    const own = await crypto.subtle.importKey('pkcs8', join(PKCS8, privateKey), X25519, false, ['deriveBits']);
    const other = await crypto.subtle.importKey('raw', publicKey, X25519, false, []);
    return new Uint8Array(await crypto.subtle.deriveBits({ ...X25519, public: other }, own, 256));
  } catch (error) {
    if (error.name === 'NotSupportedError') throw new Error('This browser is too old for secret requests. Please update it');
    throw new Error('Invalid request link');
  }
}

// Both public keys are part of the derivation, so an answer opens only for the request it was written for.
async function sealKey(shared, sender, receiver, usage) {
  const material = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const info = join(new TextEncoder().encode('paste-request-v1'), sender, receiver);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info }, material, { name: 'AES-GCM', length: 256 }, false, [usage]);
}

export async function createRequestKeys() {
  const privateKey = crypto.getRandomValues(new Uint8Array(32));
  const publicKey = await agree(privateKey, BASE_POINT);
  return { privateKey: encode(privateKey), publicKey: encode(publicKey), ...await createReadToken() };
}

export async function sealAnswer(publicKey, text) {
  const receiver = decode(publicKey);
  const own = crypto.getRandomValues(new Uint8Array(32));
  const sender = await agree(own, BASE_POINT);
  const key = await sealKey(await agree(own, receiver), sender, receiver, 'encrypt');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(text));
  return encode(join(sender, iv, new Uint8Array(data)));
}

export async function openAnswer(privateKey, answer) {
  const own = decode(privateKey);
  const bytes = decode(answer);
  const sender = bytes.subarray(0, 32);
  const key = await sealKey(await agree(own, sender), sender, await agree(own, BASE_POINT), 'decrypt');
  const text = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(32, 44) }, key, bytes.subarray(44));
  return new TextDecoder('utf-8', { fatal: true }).decode(text);
}

// #ask1:<id>:<public key> is for the person who answers, #box1:<id>:<private key>:<read token> for whoever asked.
export const askFragment = (id, { publicKey }) => `#ask1:${id}:${publicKey}`;
export const boxFragment = (id, { privateKey, readToken }) => `#box1:${id}:${privateKey}:${readToken}`;

// Returns null if this is not a request link at all, so that it can be read as the link of a message.
export function parseRequest(fragment) {
  const [kind, id, ...values] = fragment.split(':');
  if (kind !== '#ask1' && kind !== '#box1') return null;
  if (fragment.length > 256 || !ID.test(id) || values.length !== (kind === '#ask1' ? 1 : 2) || values.some(value => decode(value).length !== 32)) {
    throw new Error('Invalid or incomplete request link');
  }
  return kind === '#ask1' ? { id, publicKey: values[0] } : { id, privateKey: values[0], readToken: values[1] };
}
