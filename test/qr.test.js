import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { qrMatrix, renderQr } from '../web/qr.browser.js';

// The start of a long link that looks random but is always the same.
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
let longLink = 'https://paste.example/#';
for (let seed = 1; longLink.length < 2331; longLink += ALPHABET[seed % 64]) seed = seed * 48271 % 2147483647;
const link = length => longLink.slice(0, length);

const lines = rows => rows.map(row => row.map(Number).join(''));
const versionOf = rows => (rows.length - 17) / 4;
// How many bytes fit into versions 1 to 40 at level M, from the tables of the standard.
const CAPACITIES = [
  14, 26, 42, 62, 84, 106, 122, 152, 180, 213, 251, 287, 331, 362, 412, 450, 504, 560, 624, 666,
  711, 779, 857, 911, 997, 1059, 1125, 1190, 1264, 1370, 1452, 1538, 1628, 1722, 1809, 1911, 1989, 2099, 2213, 2331,
];

test('QR code: the same modules as other encoders', () => {
  // SHA-256 of the rows as 0 and 1, joined by line breaks. The values come from the npm package qrcode 1.5.4 with the
  // mask given here. segno 1.6.6 for Python has the same ones once it stops adding a zero byte before the padding.
  // They cover all masks, versions with and without version bits, both sizes of the length field, and uneven blocks.
  for (const [text, version, mask, hash] of [
    [link(59), 4, 0, '6dd59cbb1eb970f30d151cc74733a38d41f6c59a3b42b33d413a1495596f0439'],
    // Mask 7 would win here if two lines that look like corner squares and share a module counted as one.
    [link(71), 5, 0, 'a4861cd150cad4700a1a603b5652d785d9ba9515042b27bcf0bd0af5e061faa1'],
    [link(122), 7, 6, '03b4ad6add7fe902dae6da92644f605661530f2da026a95be54e3d9b62ccfb70'],
    [link(169), 9, 2, '24c4b71a7f9f5d24f0103da93ff6d92a7692604086849db2e835c162f8843840'],
    [link(213), 10, 1, '32ea3b2a16f002e1380bc0cc67edd034c613fbd2b36e675795226d4ed04416a6'],
    [link(350), 14, 7, '4d6f37dcfc055f7a4194f8d922e87c999b880e874beb328753a4747ac8f0cc2c'],
    [link(707), 21, 5, 'eab80bdec4dcc439ed6888ca619cc31ae9388cde2254b1cbed887baf60bd4212'],
    [link(1538), 32, 4, 'af612f0be699d9bdcc7831ecfe0e8931367cad69326f9dee69a4983f802f5fde'],
    [link(2331), 40, 3, 'a23352fb95471447c54528ecc62ddd248b5a67e9438ea2db99304334df82bca0'],
    ['Grüße, 你好 😀', 2, 6, '5995a7746dea53adbe896cd9186eca6973fa76eb40a600f92df9a0ea59117851'],
  ]) {
    const rows = qrMatrix(text);
    const name = `${text.length} characters`;
    assert.equal(versionOf(rows), version, name);
    // Three of the format bits next to the first corner square are the mask.
    assert.equal(parseInt(lines(rows)[8].slice(2, 5), 2) ^ 0b101, mask, name);
    assert.equal(createHash('sha256').update(lines(rows).join('\n')).digest('hex'), hash, name);
  }
});

test('QR code: the smallest version that fits, up to the limit', () => {
  CAPACITIES.forEach((capacity, index) => {
    assert.equal(versionOf(qrMatrix(link(capacity))), index + 1);
    if (index < 39) assert.equal(versionOf(qrMatrix(link(capacity + 1))), index + 2);
  });
  // Bytes count, not characters.
  assert.equal(versionOf(qrMatrix('€'.repeat(777))), 40);
  for (const text of [`${link(2331)}a`, '€'.repeat(778), 'a'.repeat(100000)]) {
    assert.throws(() => qrMatrix(text), { message: 'Too long for a QR code' });
  }
});

test('QR code: every version has the fixed patterns', () => {
  const corner = ['1111111', '1000001', '1011101', '1011101', '1011101', '1000001', '1111111'];
  const small = ['11111', '10001', '10101', '10001', '11111'];
  // Where the small squares are centered, for a few versions from the table of the standard.
  const centers = { 1: [], 2: [6, 18], 7: [6, 22, 38], 14: [6, 26, 46, 66], 22: [6, 26, 50, 74, 98], 32: [6, 34, 60, 86, 112, 138], 40: [6, 30, 58, 86, 114, 142, 170] };
  CAPACITIES.forEach((capacity, index) => {
    const rows = qrMatrix(link(capacity));
    const size = rows.length;
    assert.ok(rows.every(row => row.length === size && row.every(module => typeof module === 'boolean')));
    const text = lines(rows);
    const part = (x, y, width) => text.slice(y, y + width).map(line => line.slice(x, x + width));
    for (const [x, y] of [[0, 0], [size - 7, 0], [0, size - 7]]) assert.deepEqual(part(x, y, 7), corner);
    // Each corner square has a light frame.
    for (let i = 0; i < 8; i++) {
      assert.deepEqual([rows[7][i], rows[i][7], rows[7][size - 1 - i], rows[i][size - 8], rows[size - 8][i], rows[size - 1 - i][7]], Array(6).fill(false));
    }
    for (let i = 8; i < size - 8; i++) assert.deepEqual([rows[6][i], rows[i][6]], [i % 2 === 0, i % 2 === 0]);
    assert.equal(rows[size - 8][8], true);
    for (const y of centers[index + 1] ?? []) {
      for (const x of centers[index + 1]) {
        if ([[6, 6], [6, size - 7], [size - 7, 6]].some(([a, b]) => a === x && b === y)) continue;
        assert.deepEqual(part(x - 2, y - 2, 5), small, `version ${index + 1}, ${x}, ${y}`);
      }
    }
    // Both copies of the format bits are one of the eight that the standard lists for level M.
    const format = text[8].slice(0, 6) + text[8].slice(7, 9) + text[7][8] + [5, 4, 3, 2, 1, 0].map(y => text[y][8]).join('');
    const copy = [1, 2, 3, 4, 5, 6, 7].map(y => text[size - y][8]).join('') + text[8].slice(size - 8);
    assert.equal(format, copy);
    assert.ok([0x5412, 0x5125, 0x5e7c, 0x5b4b, 0x45f9, 0x40ce, 0x4f97, 0x4aa0].includes(parseInt(format, 2)), format);
    if (index < 6) return;
    // From version 7 on, the version is stored twice as well.
    const bits = part(size - 11, 0, 6).map(line => line.slice(0, 3)).reverse().map(line => [...line].reverse().join('')).join('');
    const turned = [5, 4, 3, 2, 1, 0].flatMap(x => [9, 10, 11].map(y => text[size - y][x])).join('');
    assert.equal(bits, turned);
    assert.equal(parseInt(bits.slice(0, 6), 2), index + 1);
    if (index === 6) assert.equal(parseInt(bits, 2), 0x07c94);
  });
});

test('QR code: the picture shows the modules with a margin', () => {
  const svg = 'http://www.w3.org/2000/svg';
  class Element {
    constructor(space, name) { Object.assign(this, { space, name, attributes: {}, children: [] }); }
    setAttribute(name, value) { this.attributes[name] = String(value); }
    append(...nodes) { this.children.push(...nodes); }
  }
  const doc = { createElementNS: (space, name) => new Element(space, name) };
  for (const length of [20, 60, 300]) {
    const rows = qrMatrix(link(length));
    const size = rows.length + 8;
    const picture = renderQr(link(length), doc);
    const [background, code] = picture.children;
    assert.deepEqual([picture, ...picture.children].map(({ space, name }) => [space, name]), [[svg, 'svg'], [svg, 'rect'], [svg, 'path']]);
    assert.deepEqual(picture.attributes, { viewBox: `0 0 ${size} ${size}`, role: 'img', 'aria-label': 'QR code of the link' });
    assert.deepEqual(background.attributes, { width: `${size}`, height: `${size}`, fill: '#fff' });
    const { d, ...rest } = code.attributes;
    assert.deepEqual(rest, { fill: '#000', 'shape-rendering': 'crispEdges' });
    assert.match(d, /^(?:M\d+ \d+h(\d+)v1h-\1z)+$/);
    const drawn = Array.from({ length: size }, () => Array(size).fill(false));
    for (const [, x, y, width] of d.matchAll(/M(\d+) (\d+)h(\d+)/g)) drawn[y].fill(true, Number(x), Number(x) + Number(width));
    assert.deepEqual(drawn.slice(4, -4).map(row => row.slice(4, -4)), rows);
    assert.equal(drawn.flat().filter(Boolean).length, rows.flat().filter(Boolean).length);
  }
  assert.throws(() => renderQr('a'.repeat(2332), doc), { message: 'Too long for a QR code' });
});
