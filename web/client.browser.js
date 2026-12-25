// Talks to the API. The page and the command line tool both use this file.
import { encode, decode, createReadToken, authProof, encrypt, encryptFiles, CHUNK, KDF } from './crypto.browser.js';

const PARALLEL = 3;
const ATTEMPTS = 5;

export class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

// `origin` is empty in the browser, where all addresses belong to the page.
export async function post(url, body, headers = {}) {
  const raw = body instanceof ArrayBuffer;
  const response = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': raw ? 'application/octet-stream' : 'application/json', ...headers },
    body: raw ? body : JSON.stringify(body), cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer',
  });
  if (response.ok) return response;
  const error = await response.json().catch(() => ({}));
  throw new ApiError(error.error || 'Request failed', response.status);
}

// Files arrive as raw ciphertext, with everything else about them in a header.
async function receive(response, onProgress) {
  const { size, ...meta } = JSON.parse(new TextDecoder().decode(decode(response.headers.get('x-paste-meta'))));
  const reader = response.body.getReader();
  const parts = [];
  let pending = [];
  let length = 0;
  let received = 0;
  // Small Blobs are collected instead of one large buffer, because browsers can move Blobs out of memory.
  const flush = () => {
    parts.push(new Blob(pending));
    pending = [];
    length = 0;
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    pending.push(value);
    length += value.length;
    received += value.length;
    if (length >= CHUNK) flush();
    if (size) onProgress(received / size);
  }
  flush();
  if (size && received !== size) throw new Error('The download was interrupted');
  return { ...meta, file: true, bytes: new Blob(parts) };
}

export async function fetchPaste(url, body, onProgress = () => {}) {
  const response = await post(url, body);
  return response.headers.get('content-type')?.startsWith('application/octet-stream') ? receive(response, onProgress) : response.json();
}

// `send` posts bytes and reports how many of them have been sent. The page uses its own, because fetch cannot tell.
const sendBytes = async (url, bytes, headers) => (await post(url, bytes, headers)).json();

export async function retry(action) {
  for (let attempt = 1; ; attempt++) {
    try { return await action(); } catch (error) {
      // Only a lost connection, a server error, or too many requests can go away by themselves.
      const passing = error.status === undefined || error.status === 429 || [500, 502, 503, 504, 520, 522, 524].includes(error.status);
      if (!passing || attempt === ATTEMPTS) throw error;
      await new Promise(resolve => setTimeout(resolve, error.status === 429 ? 15_000 : 1000 * 2 ** (attempt - 1)));
    }
  }
}

async function upload(sealed, options, { origin, onProgress, send }) {
  const meta = { ...options, version: sealed.version, iv: sealed.iv };
  const sent = Array(sealed.count).fill(0);
  const report = (index, bytes) => {
    sent[index] = bytes;
    onProgress(Math.min(1, sent.reduce((sum, part) => sum + part, 0) / sealed.size));
  };
  if (sealed.count === 1) {
    const { value } = await sealed.chunks.next();
    return send(`${origin}/api/upload`, value.bytes, { 'X-Paste-Meta': encode(new TextEncoder().encode(JSON.stringify(meta))) }, bytes => report(0, bytes));
  }
  const { id } = await (await post(`${origin}/api/upload/start`, { ...meta, size: sealed.size })).json();
  const etags = [];
  let failed = false;
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    try {
      for (;;) {
        const { value, done } = await sealed.chunks.next();
        if (done || failed) return;
        const { index, bytes } = value;
        const part = await retry(() => send(`${origin}/api/upload/${id}/${index + 1}`, bytes, {}, count => report(index, count)));
        etags[index] = part.etag;
        report(index, bytes.byteLength);
      }
    } catch (error) {
      failed = true;
      throw error;
    }
  }));
  return retry(async () => (await post(`${origin}/api/upload/${id}/finish`, { etags })).json());
}

// Encrypts a text or a list of files and stores it. Returns what is needed to show the link.
export async function createPaste({ text, markdown = false, files = [], expiresIn, maxReads = null, password = null, short = false },
  { origin = '', onProgress = () => {}, onSend = () => {}, send = sendBytes } = {}) {
  const sealed = files.length ? await encryptFiles(files, password) : await encrypt(text, password, markdown);
  const access = await createReadToken();
  // A short link has no key in it, so it exists only on request and only with a password.
  // The server stores the public salt and a hash of a password-derived proof. It releases
  // a short-link message only for a matching proof, so guessing a code gets nothing.
  const proof = short ? await authProof(password, sealed.secret) : null;
  onSend();
  const options = {
    expiresIn, burnAfterRead: maxReads === 1, maxReads, hasPassword: sealed.hasPassword, readTokenHash: access.readTokenHash,
    ...(proof ? { short: true, kdf: KDF, salt: sealed.secret, authHash: proof.hash } : {}),
  };
  const { id, expiresAt, shortCode } = files.length
    ? await upload(sealed, options, { origin, onProgress, send })
    : await (await post(`${origin}/api/create`, { ...options, encryptedData: sealed.encryptedData })).json();
  return { expiresAt, shortCode, hasPassword: sealed.hasPassword, fragment: `#v3:${id}:${sealed.secret}:${access.readToken}${sealed.hasPassword ? ':pwd3' : ''}` };
}
