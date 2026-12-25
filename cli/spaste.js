#!/usr/bin/env node
// spaste: sends and opens encrypted messages in the terminal. Links work here and on the website.
import { constants, openAsBlob, openSync } from 'node:fs';
import { access, mkdir, open, rm, stat } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { ReadStream } from 'node:tty';
import { parseArgs } from 'node:util';
import { createPaste, fetchPaste, post } from '../web/client.browser.js';
import { authProof, createPassphrase, decrypt, decryptFiles, forgetPassword, parseFragment, readMessage } from '../web/crypto.browser.js';

const HELP = `Usage:
  command | spaste [options]     send text from standard input
  spaste [options] <file>...     send files (up to 1 GB, for at most 2 days)
  spaste get [options] <link>    open a link ("-" reads it from standard input)

Options for sending:
  -e, --expires <time>   5m, 15m, 1h, 1d, 2d, 7d, or 30d (default: 1d)
  -r, --reads <number>   how often it can be opened, 1 to 100 (default: until it expires)
  -m, --markdown         show the text formatted
  -p, --password         ask for a password, or take it from SPASTE_PASSWORD
  -P, --passphrase       protect it with a new random passphrase
  -s, --short            also create a short link (needs a password or passphrase)
      --server <url>     another server, also SPASTE_SERVER (default: https://p.sgr.ski)

Options for opening:
  -o, --output <folder>  where received files are saved (default: the current folder)

Everything is encrypted and decrypted on this computer.`;
const TIMES = { '5m': 300, '15m': 900, '1h': 3600, '1d': 86400, '2d': 172800, '7d': 604800, '30d': 2592000 };

const say = text => process.stderr.write(`${text}\n`);
// Messages and file names come from someone else. Control characters in them could take over the terminal.
const printable = text => text.replace(/\r\n/g, '\n').replace(/[^\P{Cc}\n\t]|[\u202a-\u202e\u2066-\u2069]/gu, '\ufffd');

function progress(label) {
  if (!process.stderr.isTTY) return () => {};
  return fraction => process.stderr.write(`\r${label} ${Math.round(fraction * 100)}%${fraction >= 1 ? '\n' : ''}`);
}

// Standard input can be the message, so the password comes from the terminal itself.
function askPassword(question, again = false) {
  if (process.env.SPASTE_PASSWORD && !again) return Promise.resolve(process.env.SPASTE_PASSWORD);
  let terminal;
  try { terminal = new ReadStream(openSync(process.platform === 'win32' ? '\\\\.\\CONIN$' : '/dev/tty', 'r')); }
  catch { throw new Error(again ? 'Wrong password' : 'There is no terminal to ask for a password. Set SPASTE_PASSWORD instead'); }
  process.stderr.write(question);
  terminal.setRawMode(true);
  terminal.setEncoding('utf8');
  return new Promise((resolve, reject) => {
    let password = '';
    const finish = action => {
      terminal.setRawMode(false);
      terminal.destroy();
      process.stderr.write('\n');
      action();
    };
    terminal.on('data', input => {
      for (const char of input) {
        if (char === '\r' || char === '\n') return finish(() => resolve(password));
        if (char === '\u0003' || char === '\u0004') return finish(() => reject(new Error('Cancelled')));
        if (char === '\u007f' || char === '\b') password = [...password].slice(0, -1).join('');
        else password += char;
      }
    });
  });
}

async function readInput() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks)); }
  catch { throw new Error('Standard input is not text. Send it as a file instead: spaste <file>'); }
}

function serverOrigin(address) {
  const url = new URL(address);
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('The server address must start with https://');
  return url.origin;
}

async function openFile(path) {
  const info = await stat(path).catch(() => { throw new Error(`Cannot open ${path}`); });
  if (!info.isFile()) throw new Error(`${path} is not a file. Pack a folder into an archive first`);
  return new File([await openAsBlob(path)], basename(path));
}

async function send(paths, values) {
  const expiresIn = Object.hasOwn(TIMES, values.expires) && TIMES[values.expires];
  if (!expiresIn) throw new Error(`Unknown time "${values.expires}". Use one of ${Object.keys(TIMES).join(', ')}`);
  if (paths.length && ![3600, 86400, 172800].includes(expiresIn)) throw new Error('Files can be kept for 1h, 1d, or 2d');
  const maxReads = values.reads === undefined ? null : Number(values.reads);
  if (maxReads !== null && !(Number.isInteger(maxReads) && maxReads >= 1 && maxReads <= 100)) throw new Error('--reads takes a number from 1 to 100');
  if (values.short && !values.password && !values.passphrase) throw new Error('A short link needs --password or --passphrase');
  if (values.password && values.passphrase) throw new Error('Use either --password or --passphrase');
  const origin = serverOrigin(values.server);

  if (!paths.length && process.stdin.isTTY) say('Type your message. End with Ctrl+D on an empty line.');
  const files = await Promise.all(paths.map(openFile));
  const text = files.length ? '' : await readInput();
  const passphrase = values.passphrase ? createPassphrase() : null;
  const password = passphrase ?? (values.password ? await askPassword('Password: ') : null);
  const result = await createPaste({ text, files, markdown: values.markdown, expiresIn, maxReads, password, short: values.short },
    { origin, onProgress: files.length ? progress('Uploading') : undefined });

  // Only links go to standard output, so that they can be piped into other commands.
  console.log(`${origin}/${result.fragment}`);
  if (result.shortCode) console.log(`${origin}/${result.shortCode}`);
  if (passphrase) say(`Passphrase: ${passphrase} (send it separately)`);
  say(`Available until ${new Date(result.expiresAt).toLocaleString()}`);
}

// Never overwrites a file, and never creates a hidden one or one outside of the folder. Windows would write "con.txt" to
// the console and ignore dots and spaces at the end. File systems allow 255 bytes.
async function save(folder, original, data) {
  const name = [...printable(original).replace(/[\\/:*?"<>|\n\t\ufffd]/g, '_')].slice(0, 255).join('')
    .replace(/^\.+/, '_').replace(/[. ]+$/, '').replace(/^(?:con|prn|aux|nul|com\d|lpt\d) *(?=\.|$)/i, '_$&') || 'file';
  const extension = extname(name).length > 20 ? '' : extname(name);
  for (let number = 1; ; number++) {
    const ending = `${number === 1 ? '' : ` (${number})`}${extension}`;
    const stem = [...name.slice(0, name.length - extension.length)];
    while (Buffer.byteLength(stem.join('') + ending) > 255) stem.pop();
    const path = join(folder, stem.join('') + ending);
    let file;
    try { file = await open(path, 'wx'); } catch (error) {
      if (error.code === 'EEXIST') continue;
      throw error;
    }
    try {
      await file.writeFile(data.stream());
      return say(`Saved ${path}`);
    } catch (error) {
      await rm(path, { force: true });
      throw error;
    } finally { await file.close(); }
  }
}

// The message may be gone from the server already, so a file that cannot be saved must not take the others with it.
async function saveAll(folder, files) {
  let lost = 0;
  for (const { name, data } of files) {
    try { await save(folder, name, data).catch(() => save(folder, 'file', data)); } catch (error) {
      say(`Could not save ${printable(name)}: ${printable(error.message)}`);
      lost++;
    }
  }
  if (lost) throw new Error(`${lost} of ${files.length} files could not be saved`);
}

async function get(address, folder) {
  const url = new URL(address === '-' ? (await readInput()).trim() : address);
  const origin = serverOrigin(url.origin);
  const shortCode = !url.hash && /^\/([2-9a-hj-km-np-z]{6})$/i.exec(url.pathname)?.[1].toLowerCase();
  const link = shortCode ? { hasPassword: true } : parseFragment(url.hash);
  // Retrieving a message can delete it from the server, so everything that can fail comes before that.
  await mkdir(folder, { recursive: true });
  await access(folder, constants.W_OK).catch(() => { throw new Error(`Cannot write to ${folder}. Choose another folder with --output`); });
  const onProgress = progress('Downloading');

  let { secret, kdf } = link;
  let password = link.hasPassword ? await askPassword('Password: ') : null;
  let data;
  if (shortCode) {
    ({ salt: secret, kdf } = await (await post(`${origin}/api/short/${shortCode}`, {})).json());
    const { proof } = await authProof(password, secret, kdf);
    try { data = await fetchPaste(`${origin}/api/short/${shortCode}`, { proof }, onProgress); }
    catch (error) { throw error.status === 404 ? new Error('Wrong password, or the message is no longer available') : error; }
  } else {
    data = await fetchPaste(`${origin}/api/read/${link.id}`, link.readToken ? { readToken: link.readToken } : {}, onProgress);
  }
  // The message may be gone from the server already, so a wrong password must not end the program.
  for (;;) {
    try {
      if (data.file) {
        await saveAll(folder, await decryptFiles(data, data.bytes, secret, password, kdf));
      } else {
        const { text } = readMessage(await decrypt(data.data, secret, password, kdf));
        process.stdout.write(process.stdout.isTTY ? `${printable(text).replace(/\n$/, '')}\n` : text);
      }
      break;
    } catch (error) {
      if (error.name !== 'OperationError') throw error;
      if (password === null) throw new Error('The message could not be decrypted');
      say(`That password did not work.${data.burnAfterRead ? ' The message can no longer be retrieved again, so do not close this program.' : ''}`);
      password = await askPassword('Password: ', true);
    }
  }
  if (data.burnAfterRead) say('This message can no longer be opened again.');
}

try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    expires: { type: 'string', short: 'e', default: '1d' },
    reads: { type: 'string', short: 'r' },
    markdown: { type: 'boolean', short: 'm', default: false },
    password: { type: 'boolean', short: 'p', default: false },
    passphrase: { type: 'boolean', short: 'P', default: false },
    short: { type: 'boolean', short: 's', default: false },
    server: { type: 'string', default: process.env.SPASTE_SERVER || 'https://p.sgr.ski' },
    output: { type: 'string', short: 'o', default: '.' },
    help: { type: 'boolean', short: 'h', default: false },
  } });
  if (values.help) console.log(HELP);
  else if (positionals[0] === 'get') {
    if (positionals.length !== 2) throw new Error('Use: spaste get <link>');
    await get(positionals[1], values.output);
  } else { await send(positionals, values); }
  forgetPassword();
} catch (error) {
  say(`spaste: ${printable(error.message)}`);
  process.exitCode = 1;
}
