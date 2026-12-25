import { argon2idAsync } from './argon2.browser.js';
import { WORDS } from './words.browser.js';

export const MAX_PLAINTEXT = 65536;
// Marks a message as Markdown. It is encrypted with the text, so the server cannot tell. Text from the page
// contains no carriage returns, so no other message starts like this.
const MARKDOWN = '\rmarkdown\n';
export const textLimit = markdown => MAX_PLAINTEXT - (markdown ? MARKDOWN.length : 0);
// Passwords use Argon2id (RFC 9106): 64 MiB of memory, 3 passes. Links created before that
// used PBKDF2. They still open and have all expired 30 days after the switch (2027-01-25).
export const KDF = 'argon2id';
export const LEGACY_KDF = 'pbkdf2';
const ARGON2 = { m: 65536, t: 3, p: 1, dkLen: 32, asyncTick: 20 };
export const ITERATIONS = 600000;
// Cloudflare Workers accept at most 100 MB per request on Free/Pro, so all files go up together in one request.
export const MAX_REQUEST = 100_000_000;
export const MAX_FILES = 100;
const GCM_TAG = 16;
// The metadata counts towards the limit too; encryptFiles checks the exact size.
export const MAX_FILE_BYTES = MAX_REQUEST - GCM_TAG - 4;
const TOO_LARGE = 'The files exceed the 100 MB limit';

export function encode(bytes) {
  let raw = '';
  for (const byte of new Uint8Array(bytes)) raw += String.fromCharCode(byte);
  return btoa(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decode(value) {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('Invalid share link');
  const raw = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = Uint8Array.from(raw, char => char.charCodeAt(0));
  if (encode(bytes) !== value) throw new Error('Invalid share link');
  return bytes;
}

// Six words from a list of 1,295 give 62 bits of entropy.
export function createPassphrase(count = 6) {
  // Values at or above the largest multiple of the list size are redrawn, so every word is equally likely.
  const limit = 65536 - 65536 % WORDS.length;
  const words = [];
  while (words.length < count) {
    const [value] = crypto.getRandomValues(new Uint16Array(1));
    if (value < limit) words.push(WORDS[value % WORDS.length]);
  }
  return words.join('-');
}

export async function createReadToken() {
  const token = crypto.getRandomValues(new Uint8Array(32));
  return { readToken: encode(token), readTokenHash: encode(await crypto.subtle.digest('SHA-256', token)) };
}

// One Argon2id run yields a master secret. HKDF splits it into the AES key and the short-link
// proof, so neither can be computed from the other. The last run is kept so that creating or
// opening a short link costs one run instead of two; forgetPassword() drops it.
let lastRun = null;
function master(password, salt) {
  const id = `${encode(salt)}:${password}`;
  if (lastRun?.id !== id) {
    lastRun = { id, key: argon2idAsync(new TextEncoder().encode(password), salt, ARGON2)
      .then(bytes => crypto.subtle.importKey('raw', bytes, 'HKDF', false, ['deriveKey', 'deriveBits'])) };
  }
  return lastRun.key;
}
export function forgetPassword() {
  lastRun = null;
}
function hkdf(info) {
  return { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: new TextEncoder().encode(info) };
}

async function derive(password, salt, kdf) {
  if (kdf === KDF) {
    return crypto.subtle.deriveKey(hkdf('paste-key'), await master(password, salt), { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }
  if (kdf !== LEGACY_KDF) throw new Error('Unsupported password format');
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: ITERATIONS, hash: 'SHA-256' },
    material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

async function newKey(password) {
  if (password !== null && password.length < 12) throw new Error('Use a password with at least 12 characters');
  const secret = crypto.getRandomValues(new Uint8Array(password === null ? 32 : 16));
  const key = password === null
    ? await crypto.subtle.importKey('raw', secret, 'AES-GCM', false, ['encrypt'])
    : await derive(password, secret, KDF);
  return { secret, key };
}

async function openKey(secret, password, kdf) {
  const bytes = decode(secret);
  return password === null
    ? crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['decrypt'])
    : derive(password, bytes, kdf);
}

// Proves knowledge of the password to the server without revealing it or the encryption key.
// Both are derived separately, so the proof cannot be turned into the AES key. The server stores only its SHA-256.
export async function authProof(password, salt, kdf = KDF) {
  if (kdf === KDF) {
    const bits = await crypto.subtle.deriveBits(hkdf('short-link-auth'), await master(password, decode(salt)), 256);
    return { proof: encode(bits), hash: encode(await crypto.subtle.digest('SHA-256', bits)) };
  }
  if (kdf !== LEGACY_KDF) throw new Error('Unsupported password format');
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const domain = new TextEncoder().encode('short-link-auth');
  const saltBytes = decode(salt);
  const input = new Uint8Array(saltBytes.length + domain.length);
  input.set(saltBytes);
  input.set(domain, saltBytes.length);
  const proof = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: input, iterations: ITERATIONS, hash: 'SHA-256' }, material, 256));
  return { proof: encode(proof), hash: encode(await crypto.subtle.digest('SHA-256', proof)) };
}

export async function encrypt(text, password = null, markdown = false) {
  const bytes = new TextEncoder().encode(markdown ? MARKDOWN + text : text);
  if (!text.trim()) throw new Error('Please enter content to encrypt');
  if (bytes.length > MAX_PLAINTEXT) throw new Error('Message exceeds the 64 KiB limit');
  const { secret, key } = await newKey(password);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes);
  return { encryptedData: { version: 2, iv: encode(iv), data: encode(data) }, secret: encode(secret), hasPassword: password !== null };
}

// Throws a readable message if the files cannot be sent together.
export function checkFiles(files) {
  if (!files.length) throw new Error('Choose at least one file');
  if (files.length > MAX_FILES) throw new Error(`Choose at most ${MAX_FILES} files`);
  const empty = files.find(file => !file.size);
  if (empty) throw new Error(`The file “${empty.name}” is empty`);
  if (files.reduce((sum, file) => sum + file.size, 0) > MAX_FILE_BYTES) throw new Error(TOO_LARGE);
}

// Layout before encryption: 4-byte big-endian metadata length, metadata JSON, then the bytes of all files in order.
// Names, types, sizes, and the number of files are therefore encrypted together with the content.
export async function encryptFiles(files, password = null) {
  checkFiles(files);
  const meta = new TextEncoder().encode(JSON.stringify({
    files: files.map(file => ({
      name: file.name.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 255) || 'file',
      type: file.type.slice(0, 127), size: file.size,
    })),
  }));
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, meta.length);
  const bundle = new Blob([length, meta, ...files]);
  if (bundle.size + GCM_TAG > MAX_REQUEST) throw new Error(TOO_LARGE);
  const { secret, key } = await newKey(password);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, await bundle.arrayBuffer());
  return { iv: encode(iv), ciphertext, secret: encode(secret), hasPassword: password !== null };
}

export async function decryptFiles(iv, ciphertext, secret, password = null, kdf = KDF) {
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: decode(iv) }, await openKey(secret, password, kdf), ciphertext));
  let offset = 4 + new DataView(plain.buffer).getUint32(0);
  if (offset > plain.length) throw new Error('Invalid file');
  const meta = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain.subarray(4, offset)));
  // Links created before multi-file support hold the metadata of their only file at the top level.
  const files = (meta.files ?? [meta]).map(({ name, type, size }) => {
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > plain.length) throw new Error('Invalid file');
    return { name: String(name), type: String(type), data: plain.subarray(offset, offset += size) };
  });
  if (!files.length || offset !== plain.length) throw new Error('Invalid file');
  return files;
}

export function parseFragment(fragment) {
  if (fragment.length > 256) throw new Error('Invalid share link');
  const parts = fragment.replace(/^#/, '').split(':');
  const protectedLink = parts[0] === 'v3';
  if (protectedLink) parts.shift();
  const readToken = protectedLink ? parts.splice(2, 1)[0] : undefined;
  if (protectedLink && (!readToken || decode(readToken).length !== 32)) throw new Error('Invalid read token');
  const [id, secret, mode] = parts;
  if (!/^[a-f0-9]{32}$/.test(id) || (parts.length !== 2 && parts.length !== 3) || (parts.length === 3 && mode !== 'pwd2' && mode !== 'pwd3')) {
    throw new Error('Invalid or unsupported share link');
  }
  const hasPassword = parts.length === 3;
  if (decode(secret).length !== (hasPassword ? 16 : 32)) throw new Error('Invalid share link');
  return { id, secret, hasPassword, ...(hasPassword ? { kdf: mode === 'pwd3' ? KDF : LEGACY_KDF } : {}), ...(protectedLink ? { readToken } : {}) };
}

export async function decrypt(envelope, secret, password = null, kdf = KDF) {
  if (envelope.version !== 2) throw new Error('Unsupported message format');
  const key = await openKey(secret, password, kdf);
  const data = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: decode(envelope.iv) }, key, decode(envelope.data));
  return new TextDecoder('utf-8', { fatal: true }).decode(data);
}

// Separates the text of a decrypted message from the mark that it is Markdown.
export function readMessage(plaintext) {
  const markdown = plaintext.startsWith(MARKDOWN);
  return { text: markdown ? plaintext.slice(MARKDOWN.length) : plaintext, markdown };
}
