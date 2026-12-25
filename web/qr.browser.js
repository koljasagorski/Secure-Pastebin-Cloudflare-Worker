// Draws a link as a QR code, so that a phone can open it from the screen.
//
// The rules are those of ISO/IEC 18004. The text is always stored as UTF-8 bytes with error correction level M, which
// survives damage to about 15 % of the code. The shorter modes for digits and capital letters are left out, because
// links rarely gain from them.

const MARGIN = 4; // Scanners need this much light space around the code.

// Level M for versions 1 to 40: how many check bytes each block has, and into how many blocks the data is split.
const CHECK_BYTES = [
  10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26,
  26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28,
];
const BLOCKS = [
  1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16,
  17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49,
];

// A mask flips some of the data, so that it has no large plain areas and nothing that looks like a corner square.
const MASKS = [
  (x, y) => (x + y) % 2 === 0,
  (x, y) => y % 2 === 0,
  x => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => x * y % 6 === 0,
  (x, y) => (x * y % 2 + x * y % 3) % 2 === 0,
  (x, y) => ((x + y) % 2 + x * y % 3) % 2 === 0,
];

// Reed-Solomon codes calculate with bytes in a finite field, where multiplying means adding logarithms.
const POWERS = [];
const LOGS = [];
for (let i = 0, value = 1; i < 255; i++) {
  POWERS[i] = value;
  LOGS[value] = i;
  value = value << 1 ^ (value >> 7) * 0x11d;
}
const multiply = (a, b) => (a && b ? POWERS[(LOGS[a] + LOGS[b]) % 255] : 0);

// The check bytes of a block are what is left after dividing it by (x - 1)(x - 2)(x - 4)…
function divisorOf(length) {
  let factors = [1];
  for (let i = 0; i < length; i++) factors = [...factors, 0].map((factor, k) => factor ^ multiply(factors[k - 1] ?? 0, POWERS[i]));
  return factors.slice(1);
}
function checkBytes(block, divisor) {
  let rest = divisor.map(() => 0);
  for (const byte of block) {
    const first = byte ^ rest[0];
    rest = divisor.map((factor, i) => (rest[i + 1] ?? 0) ^ multiply(factor, first));
  }
  return rest;
}

// The same idea for the few bits that describe the code itself.
function withCheckBits(value, length, divisor) {
  let rest = value;
  for (let i = 0; i < length; i++) rest = rest << 1 ^ (rest >> length - 1) * divisor;
  return value << length | rest;
}

// The rows and columns in which the small squares are centered. Version 1 has none.
function squareCenters(version) {
  const count = version > 1 ? Math.floor(version / 7) + 2 : 0;
  const step = Math.floor((version * 8 + count * 3 + 5) / (count * 4 - 4)) * 2;
  return Array.from({ length: count }, (_, i) => (i ? version * 4 + 10 - (i - 1) * step : 6));
}

// How many bytes fit into the modules that are not needed for anything else.
function totalBytes(version) {
  const squares = squareCenters(version).length;
  const patterns = squares && (squares * 25 - 10) * squares - 55 + (version > 6 ? 36 : 0);
  return Math.floor(((version * 16 + 128) * version + 64 - patterns) / 8);
}

// Adds what is needed around the text and mixes the blocks, so that a scratch damages each of them only a little.
function encode(text) {
  const bytes = new TextEncoder().encode(text);
  for (let version = 1; version <= 40; version++) {
    const count = BLOCKS[version - 1];
    const capacity = totalBytes(version) - count * CHECK_BYTES[version - 1];
    const header = version < 10 ? [bytes.length] : [bytes.length >> 8, bytes.length & 255];
    if (header.length + bytes.length + 1 > capacity) continue;

    // The mode, 0100 for bytes, takes half a byte. It shifts everything else, and 0000 marks the end.
    const content = [...header, ...bytes];
    const data = [4, ...content].map((byte, i) => (byte << 4 | (content[i] ?? 0) >> 4) & 255);
    for (let i = 0; data.length < capacity; i++) data.push(i % 2 ? 0x11 : 0xec);

    // If the data does not split evenly, the last blocks are one byte longer.
    const blocks = [];
    for (let i = 0, at = 0; i < count; i++) {
      const length = Math.floor((capacity + i) / count);
      blocks.push(data.slice(at, at += length));
    }
    const divisor = divisorOf(CHECK_BYTES[version - 1]);
    const checks = blocks.map(block => checkBytes(block, divisor));
    const mix = lists => lists.at(-1).flatMap((_, i) => lists.filter(list => i < list.length).map(list => list[i]));
    return { version, bytes: [...mix(blocks), ...mix(checks)] };
  }
  throw new Error('Too long for a QR code');
}

function draw({ version, bytes }, mask) {
  const size = version * 4 + 17;
  const rows = Array.from({ length: size }, () => Array(size).fill(null)); // null means still free.

  // The three corner squares, each with a light frame.
  for (const [left, top] of [[0, 0], [size - 7, 0], [0, size - 7]]) {
    for (let y = -1; y < 8; y++) {
      for (let x = -1; x < 8; x++) {
        const ring = Math.max(Math.abs(x - 3), Math.abs(y - 3));
        if (rows[top + y]?.[left + x] === null) rows[top + y][left + x] = ring !== 2 && ring !== 4;
      }
    }
  }
  const centers = squareCenters(version);
  for (const top of centers) {
    for (const left of centers) {
      if (rows[top][left] !== null) continue; // A corner square is here.
      for (let y = -2; y < 3; y++) {
        for (let x = -2; x < 3; x++) rows[top + y][left + x] = Math.max(Math.abs(x), Math.abs(y)) !== 1;
      }
    }
  }
  // Dotted lines from corner to corner show how large a module is.
  for (let i = 0; i < size; i++) {
    rows[6][i] ??= i % 2 === 0;
    rows[i][6] ??= i % 2 === 0;
  }

  // The level and the mask, stored twice. Level M is 00, and the fixed pattern avoids that all bits are light.
  const format = withCheckBits(mask, 10, 0x537) ^ 0x5412;
  for (let i = 0; i < 15; i++) {
    const dark = (format >> i & 1) === 1;
    if (i < 8) rows[i < 6 ? i : i + 1][8] = rows[8][size - 1 - i] = dark;
    else rows[8][i === 8 ? 7 : 14 - i] = rows[size - 15 + i][8] = dark;
  }
  rows[size - 8][8] = true;
  if (version > 6) {
    const bits = withCheckBits(version, 12, 0x1f25);
    for (let i = 0; i < 18; i++) {
      const across = Math.floor(i / 3);
      const along = size - 11 + i % 3;
      rows[across][along] = rows[along][across] = (bits >> i & 1) === 1;
    }
  }

  // The data fills the rest from the bottom right, two columns at a time, going up and down in turn.
  let bit = 0;
  let up = true;
  for (let right = size - 1; right > 0; right -= 2) {
    if (right === 6) right--; // This column is a dotted line.
    for (let i = 0; i < size; i++) {
      const y = up ? size - 1 - i : i;
      for (const x of [right, right - 1]) {
        if (rows[y][x] !== null) continue;
        // A few modules can be left at the end. They count as light.
        const dark = (bytes[bit >> 3] >> 7 - bit % 8 & 1) === 1;
        rows[y][x] = dark !== MASKS[mask](x, y);
        bit++;
      }
    }
    up = !up;
  }
  return rows;
}

// How much there is that could confuse a scanner. Lower is better.
function penalty(rows) {
  const lines = rows.map(row => row.map(Number).join(''));
  const columns = rows.map((_, x) => lines.map(line => line[x]).join(''));
  let score = 0;
  for (const line of [...lines, ...columns]) {
    // Five or more modules of the same color in a row.
    for (const [run] of line.matchAll(/0{5,}|1{5,}/g)) score += run.length - 2;
    // Lines that look like the middle of a corner square, with light space before or after them. The space around the
    // code is light as well. Only looking ahead also finds lines that share modules.
    score += 40 * (`0000${line}0000`.match(/(?=00001011101|.{4}10111010000)/g)?.length ?? 0);
  }
  let dark = 0;
  rows.forEach((row, y) => row.forEach((module, x) => {
    if (module) dark++;
    // Squares of four modules of the same color. They may overlap.
    if (x && y && module === row[x - 1] && module === rows[y - 1][x] && module === rows[y - 1][x - 1]) score += 3;
  }));
  // Each full 5 % by which the dark share differs from one half.
  const area = rows.length ** 2;
  return score + 10 * Math.floor(Math.abs(dark * 20 - area * 10) / area);
}

// Returns rows of modules without the margin. true is dark.
export function qrMatrix(text) {
  const code = encode(text);
  let best;
  let lowest = Infinity;
  for (let mask = 0; mask < MASKS.length; mask++) {
    const rows = draw(code, mask);
    const score = penalty(rows);
    if (score < lowest) [best, lowest] = [rows, score];
  }
  return best;
}

export function renderQr(text, doc = document) {
  const rows = qrMatrix(text);
  const size = rows.length + MARGIN * 2;
  const create = (name, attributes) => {
    const element = doc.createElementNS('http://www.w3.org/2000/svg', name);
    for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
    return element;
  };
  // One rectangle for each run of dark modules in a row.
  const path = rows.flatMap((row, y) => [...row.map(Number).join('').matchAll(/1+/g)]
    .map(({ 0: { length }, index }) => `M${index + MARGIN} ${y + MARGIN}h${length}v1h-${length}z`)).join('');
  const svg = create('svg', { viewBox: `0 0 ${size} ${size}`, role: 'img', 'aria-label': 'QR code of the link' });
  // The colors stay the same in dark mode. Many scanners cannot read light on dark.
  svg.append(
    create('rect', { width: size, height: size, fill: '#fff' }),
    create('path', { d: path, fill: '#000', 'shape-rendering': 'crispEdges' }),
  );
  return svg;
}
