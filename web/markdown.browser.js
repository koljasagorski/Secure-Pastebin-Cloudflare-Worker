// Shows a message as formatted text if its sender switched Markdown on.
//
// This never produces HTML. The text becomes a tree, and the tree becomes elements from a fixed list. Whatever comes
// from the message is set as text, except link addresses, which must be web or mail addresses. HTML is shown as typed
// and images turn into links, so reading a message never contacts another site.
//
// The rules are those of CommonMark, plus tables, strikethrough, task lists, and bare links as on GitHub. Single line
// breaks are kept. HTML, entities, link references, and footnotes are not supported and stay as typed.
// A message can be written to be slow to read, so nesting is limited and no step scans the same text again and again.

import { highlight } from './highlight.browser.js';

const MAX_DEPTH = 20; // Quotes and lists in each other, or formatting in formatting. Anything deeper stays text.
const MAX_COLUMNS = 100; // Browsers need seconds to lay out tables that are much wider and have thousands of rows.
const MAX_LABEL = 300; // Where a link leads is shown after its text. A longer text could push that out of view.
const ESCAPABLE = /[!-/:-@[-`{-~]/;

const isBlank = text => /^[ \t]*$/.test(text);

// Splits a table row at its | signs. \| is a literal one.
function splitRow(row) {
  const text = row.trim();
  const cells = [];
  let cell = '';
  let at = 0;
  let closed = false;
  for (const { 0: token, index } of text.matchAll(/\\.|\|/gs)) {
    cell += text.slice(at, index);
    at = index + token.length;
    closed = token === '|' && at === text.length;
    if (token === '|') {
      cells.push(cell.trim());
      cell = '';
    } else { cell += token === '\\|' ? '|' : token; }
  }
  if (!closed) cells.push((cell + text.slice(at)).trim());
  if (text[0] === '|') cells.shift();
  return cells;
}

// The alignment of each column if these two lines start a table, otherwise null.
function tableColumns(header, line) {
  if (!header.includes('|') || !line.includes('|') || !/^[ \t|:-]+$/.test(line)) return null;
  const columns = splitRow(line);
  if (!columns.length || columns.length > MAX_COLUMNS || !columns.every(cell => /^:?-+:?$/.test(cell)) || splitRow(header).length !== columns.length) return null;
  return columns.map(cell => cell.endsWith(':') ? (cell[0] === ':' ? 'center' : 'end') : '');
}

// Removes the closing # signs of a heading.
function headingText(text) {
  const trimmed = text.trim();
  let end = trimmed.length;
  while (end && trimmed[end - 1] === '#') end--;
  return !end || /[ \t]/.test(trimmed[end - 1]) ? trimmed.slice(0, end).trim() : trimmed;
}

// Reads the text line by line, as described in the appendix of the CommonMark specification.
function parseBlocks(source) {
  const root = { type: 'root', children: [] };
  const open = [root]; // The blocks that can still grow, from the document to the innermost one.
  let depth; // How many of them the current line belongs to.
  let rest; // The part of the line that has not been read yet.
  let column; // Where it starts. A tab reaches to the next multiple of four.
  let afterBlank = false;

  const indent = () => {
    let to = column;
    for (const char of rest) {
      if (char === ' ') to++;
      else if (char === '\t') to += 4 - to % 4;
      else break;
    }
    return to - column;
  };
  // Skips white space up to this width. If a tab reaches further, the rest of it counts as spaces.
  const skip = width => {
    const to = column + width;
    let i = 0;
    while (column < to && (rest[i] === ' ' || rest[i] === '\t')) column += rest[i++] === ' ' ? 1 : 4 - column % 4;
    rest = ' '.repeat(Math.max(0, column - to)) + rest.slice(i);
    column = Math.min(column, to);
  };
  const takeMarker = length => {
    skip(indent());
    rest = rest.slice(length);
    column += length;
  };

  const continues = block => {
    if (block.type === 'list') return true;
    if (block.type === 'quote') {
      if (indent() > 3 || !/^[ \t]*>/.test(rest)) return false;
      takeMarker(1);
      skip(1);
      return true;
    }
    if (block.type === 'item') {
      // An item without any text ends at an empty line.
      if (isBlank(rest) ? !block.children.length : indent() < block.indent) return false;
      skip(block.indent);
      return true;
    }
    if (block.type === 'code') {
      if (!block.fence && indent() < 4 && !isBlank(rest)) return false;
      skip(block.fence ? block.indent : 4);
      return true;
    }
    return !isBlank(rest);
  };

  const add = block => {
    open.length = depth;
    while (open.at(-1).type === 'list' ? block.type !== 'item' : !open.at(-1).children) open.pop();
    const parent = open.at(-1);
    // An empty line between two items, or between two blocks of an item, spaces out the whole list.
    if (afterBlank && parent.children.length) {
      if (parent.type === 'list') parent.loose = true;
      if (parent.type === 'item') open.at(-2).loose = true;
    }
    parent.children.push(block);
    open.push(block);
    depth = open.length;
  };

  // Starts the blocks that begin in this line. Returns true if nothing is left to read.
  const startBlocks = () => {
    for (;;) {
      const container = open[depth - 1];
      if (container.type === 'code' || isBlank(rest)) return false;
      const width = indent();
      if (width > 3) {
        // Indented code cannot interrupt a paragraph.
        if (open.at(-1).type === 'text') return false;
        skip(4);
        add({ type: 'code', lines: [] });
        return false;
      }
      const text = rest.replace(/^[ \t]+/, '');
      const nestable = depth < MAX_DEPTH || container.type === 'list';
      if (text[0] === '>' && nestable) {
        takeMarker(1);
        skip(1);
        add({ type: 'quote', children: [] });
        continue;
      }
      const heading = /^#{1,6}(?=[ \t]|$)/.exec(text)?.[0];
      if (heading) {
        add({ type: 'heading', level: heading.length, text: headingText(text.slice(heading.length)) });
        return true;
      }
      const fence = /^(?:`{3,}|~{3,})/.exec(text)?.[0];
      if (fence && !(fence[0] === '`' && text.includes('`', fence.length))) {
        const language = /^[ \t]*([\w+#-]+)/.exec(text.slice(fence.length))?.[1];
        add({ type: 'code', fence, language, indent: width, lines: [] });
        return true;
      }
      if (container.type === 'text' && /^(?:=+|-+)[ \t]*$/.test(text)) {
        Object.assign(container, { type: 'heading', level: text[0] === '=' ? 1 : 2, text: container.lines.join('\n').trim() });
        return true;
      }
      if (/^(?:(?:\*[ \t]*){3,}|(?:_[ \t]*){3,}|(?:-[ \t]*){3,})$/.test(text)) {
        add({ type: 'rule' });
        return true;
      }
      const marker = /^(?:[-+*]|(\d{1,9})[.)])(?=[ \t]|$)/.exec(text);
      if (!marker || !nestable) return false;
      const [bullet, number] = marker;
      const empty = isBlank(text.slice(bullet.length));
      // Within a paragraph, "14. March" at the start of a line is a date and a lone "-" is a dash.
      if (container.type === 'text' && (empty || (number && Number(number) !== 1))) return false;
      takeMarker(bullet.length);
      const gap = empty || indent() > 4 ? 1 : indent();
      skip(gap);
      const kind = bullet.at(-1);
      if (container.type !== 'list' || container.kind !== kind) add({ type: 'list', kind, start: number && Number(number), children: [] });
      add({ type: 'item', indent: width + bullet.length + gap, children: [] });
    }
  };

  const readLine = line => {
    rest = line;
    column = 0;
    depth = 1;
    while (depth < open.length) {
      const { fence } = open[depth];
      const text = fence && indent() < 4 ? rest.trim() : '';
      if (text && text.length >= fence.length && text === fence[0].repeat(text.length)) {
        open.length = depth;
        afterBlank = false;
        return;
      }
      if (!continues(open[depth])) break;
      depth++;
    }
    const innermost = open[depth - 1];
    if (startBlocks()) {
      afterBlank = false;
      return;
    }
    const text = rest.replace(/^[ \t]+/, '');
    // A paragraph goes on even if the next line leaves out the > or the indentation.
    if (depth < open.length && open.at(-1).type === 'text' && text) {
      open.at(-1).lines.push(text);
      afterBlank = false;
      return;
    }
    open.length = depth;
    const container = open.at(-1);
    if (container.type === 'code') container.lines.push(rest);
    else if (container.type === 'table') container.rows.push(splitRow(text));
    else if (container.type === 'text') {
      const columns = tableColumns(container.lines.at(-1), text);
      if (columns) {
        const header = container.lines.pop();
        if (!container.lines.length) open.at(-2).children.pop();
        add({ type: 'table', columns, rows: [splitRow(header)] });
      } else { container.lines.push(text); }
    } else if (text) add({ type: 'text', lines: [text] });
    // An empty line inside a quote or between ``` does not separate the items of the list around it.
    afterBlank = !text && container === innermost && container.type !== 'quote' && !container.fence;
  };

  for (const line of source.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n')) readLine(line);
  return root.children;
}

const HOST = /^[a-z0-9._:[\]-]+$/;
const MAIL = /^[\w.!#$%&'*+/=?^`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*$/i;

// Accepts complete web addresses and single mail addresses only. A user name in front of the host is refused, because
// https://bank.example@other.example leads to other.example.
function checkUrl(address) {
  try {
    const url = new URL(address);
    if (url.protocol === 'mailto:') return MAIL.test(url.pathname) ? url : null;
    return ['http:', 'https:'].includes(url.protocol) && HOST.test(url.host) && !url.username && !url.password ? url : null;
  } catch { return null; }
}

const textLength = nodes => nodes.reduce((sum, node) => sum + (node.length ?? node.count ?? textLength(node.children ?? [])), 0);

// Where a link leads is shown after it, unless its text already is that address.
function link(address, label, children) {
  const url = checkUrl(address);
  if (!url) return null;
  const mail = url.protocol === 'mailto:';
  const target = mail ? url.pathname : url.host;
  // An address speaks for itself only if it starts with the real host. With look-alike letters, for example, it does not.
  const start = `${url.protocol}${mail ? '' : '//'}${target}`;
  const obvious = label === target || (label === address
    && address.slice(0, start.length).toLowerCase() === start.toLowerCase() && '/?#'.includes(address[start.length] ?? '/'));
  if (!obvious && textLength(children) > MAX_LABEL) return null;
  // A mail address can bring along more recipients or attachments, which nobody would see here.
  const fields = url.search.slice(1).split('&').filter(field => /^(?:subject|body)=/i.test(field)).join('&');
  const href = mail ? start + (fields && `?${fields}`) : url.href;
  return { type: 'a', href, target: obvious ? '' : target, children };
}

const skipSpace = (source, at) => {
  while (at < source.length && ' \t\n'.includes(source[at])) at++;
  return at;
};

// Reads (address "title") after a link text. The title is dropped.
function readTarget(source, start) {
  let at = skipSpace(source, start + 1);
  let address;
  if (source[at] === '<') {
    const pattern = /<((?:\\.|[^\\<>\n])*)>/y;
    pattern.lastIndex = at;
    const match = pattern.exec(source);
    if (!match) return null;
    address = match[1];
    at = pattern.lastIndex;
  } else {
    const from = at;
    let nested = 0;
    for (; at < source.length; at++) {
      const char = source[at];
      if (char === '\\' && ESCAPABLE.test(source[at + 1] ?? '')) at++;
      else if (char === '(') {
        if (++nested > MAX_DEPTH) return null;
      } else if (char === ')') {
        if (!nested) break;
        nested--;
      } else if (char <= ' ') break;
    }
    if (nested) return null;
    address = source.slice(from, at);
  }
  const end = skipSpace(source, at);
  const close = { '"': '"', '\'': '\'', '(': ')' }[source[end]];
  if (end > at && close) {
    for (at = end + 1; at < source.length && source[at] !== close; at++) {
      if (source[at] === '\\') at++;
      else if (source[at] === '(' && close === ')') return null;
    }
    at = skipSpace(source, at + 1);
  } else { at = end; }
  return source[at] === ')' ? { address: address.replace(/\\([!-/:-@[-`{-~])/g, '$1'), end: at + 1 } : null;
}

// Punctuation after a bare address belongs to the sentence, and so does a ) without its (.
function trimAddress(address) {
  let open = 0;
  for (const char of address) open += char === '(' ? 1 : char === ')' ? -1 : 0;
  let end = address.length;
  for (;;) {
    const char = address[end - 1];
    if (char === ')' && open < 0) open++;
    else if (!'?!.,:;*_~\'"“”„‘’‚«»‹›…'.includes(char)) return address.slice(0, end);
    end--;
  }
}

// Whether a run of * _ or ~ can open or close formatting depends on the characters next to it.
function readRun(source, at, run) {
  const end = at + run.length;
  const before = /[^]$/u.exec(source.slice(Math.max(0, at - 2), at))?.[0] ?? ' ';
  const after = end < source.length ? String.fromCodePoint(source.codePointAt(end)) : ' ';
  const space = /\s/;
  const punctuation = /[\p{P}\p{S}]/u;
  const left = !space.test(after) && (!punctuation.test(after) || space.test(before) || punctuation.test(before));
  const right = !space.test(before) && (!punctuation.test(before) || space.test(after) || punctuation.test(after));
  const word = run[0] === '_';
  return {
    run: run[0], size: run.length, count: run.length, at,
    opens: left && (!word || !right || punctuation.test(before)),
    closes: right && (!word || !left || punctuation.test(after)),
  };
}

// CommonMark: if one of two runs could both open and close, their lengths must not add up to a multiple of three.
const pairs = (opener, closer) => opener.run === closer.run
  && !((opener.closes || closer.opens) && closer.size % 3 && (opener.size + closer.size) % 3 === 0);

const deepest = nodes => nodes.reduce((most, { depth = 0 }) => Math.max(most, depth), 0);

// Turns matching runs into em, strong, and del. The others stay in the list and are shown as text.
function emphasize(items) {
  const out = [];
  const openers = []; // The depth of an opener is that of the formatting between it and the next one.
  const searched = {}; // For each kind of closing run: openers before this position do not match it.
  const push = item => {
    out.push(item);
    if (openers.length) openers.at(-1).depth = Math.max(openers.at(-1).depth, item.depth ?? 0);
  };
  for (const item of items) {
    if (!item.run) {
      push(item);
      continue;
    }
    const kind = `${item.run}${item.opens}${item.size % 3}`;
    while (item.closes && item.count) {
      const from = searched[kind] ?? 0;
      let k = openers.length - 1;
      while (k >= 0 && openers[k].at >= from && !pairs(openers[k], item)) k--;
      if (k < 0 || openers[k].at < from) {
        searched[kind] = item.at;
        break;
      }
      const opener = openers[k];
      const depth = 1 + deepest(openers.splice(k));
      if (depth > MAX_DEPTH) {
        if (k) openers[k - 1].depth = Math.max(openers[k - 1].depth, depth - 1);
        break;
      }
      const size = item.run === '~' || (opener.count > 1 && item.count > 1) ? 2 : 1;
      const type = item.run === '~' ? 'del' : size === 2 ? 'strong' : 'em';
      const node = { type, depth, children: out.splice(opener.index + 1) };
      opener.count -= size;
      item.count -= size;
      if (opener.count) openers.push(Object.assign(opener, { depth: 0 }));
      else out.pop();
      push(node);
    }
    if (!item.count) continue;
    push(item);
    if (item.opens) openers.push(Object.assign(item, { index: out.length - 1, depth: 0 }));
  }
  return out;
}

// Returns a list of strings, nodes, and runs that did not match.
function parseInline(text) {
  // Characters that reverse the reading direction are dropped. They could make an address look like another one.
  const source = text.replace(/[\u202a-\u202e\u2066-\u2069]/g, '');
  const nodes = [];
  const brackets = []; // Every [ or ![ that has no ] yet.
  let linksFrom = 0; // The brackets before this one cannot become links, because links do not contain links.
  let at = 0;
  // Where the runs of backticks are, by length, so that looking for the closing one does not scan the text again.
  const ticks = new Map();
  for (const { 0: { length }, index } of source.matchAll(/`+/g)) {
    if (!ticks.has(length)) ticks.set(length, { positions: [], next: 0 });
    ticks.get(length).positions.push(index);
  }
  const special = /[\\`*_[\]<\n]|!\[|~~+|https?:\/\//gi;
  while (at < source.length) {
    special.lastIndex = at;
    const match = special.exec(source);
    const start = match?.index ?? source.length;
    if (start > at) nodes.push(source.slice(at, start));
    if (!match) break;
    const [token] = match;
    at = start + token.length;

    if (token === '\\') {
      if (ESCAPABLE.test(source[at] ?? '')) nodes.push(source[at++]);
      else if (source[at] !== '\n') nodes.push(token);
    } else if (token === '\n') {
      if (typeof nodes.at(-1) === 'string') nodes.push(nodes.pop().trimEnd());
      nodes.push({ type: 'br' });
    } else if (token === '`') {
      while (source[at] === '`') at++;
      const run = source.slice(start, at);
      const list = ticks.get(run.length);
      while (list && list.positions[list.next] < at) list.next++;
      const close = list?.positions[list.next];
      if (close === undefined) nodes.push(run);
      else {
        const code = source.slice(at, close).replaceAll('\n', ' ');
        const padded = code.startsWith(' ') && code.endsWith(' ') && /[^ ]/.test(code);
        nodes.push({ type: 'code', children: [padded ? code.slice(1, -1) : code] });
        at = close + run.length;
      }
    } else if (token === '*' || token === '_') {
      while (source[at] === token) at++;
      nodes.push(readRun(source, start, source.slice(start, at)));
    } else if (token[0] === '~') {
      nodes.push(token.length === 2 ? readRun(source, start, token) : token);
    } else if (token === '[' || token === '![') {
      if (brackets.length === MAX_DEPTH) {
        brackets.shift();
        linksFrom = Math.max(0, linksFrom - 1);
      }
      brackets.push({ index: nodes.length, at, image: token === '![' });
      nodes.push(token);
    } else if (token === ']') {
      const opener = brackets.pop();
      const allowed = opener && (opener.image || brackets.length >= linksFrom);
      linksFrom = Math.min(linksFrom, brackets.length);
      const target = allowed && source[at] === '(' ? readTarget(source, at) : null;
      const inner = target ? nodes.slice(opener.index + 1) : [];
      const node = target && deepest(inner) < MAX_DEPTH ? link(target.address, source.slice(opener.at, start), inner) : null;
      if (node) {
        node.children = inner.length ? emphasize(inner) : opener.image ? ['Image'] : [];
        node.depth = 1 + deepest(node.children);
        nodes.length = opener.index;
        nodes.push(node);
        at = target.end;
        if (!opener.image) linksFrom = brackets.length;
      } else { nodes.push(token); }
    } else if (token === '<') {
      const pattern = /<([^\s<>]+)>/y;
      pattern.lastIndex = start;
      const address = pattern.exec(source)?.[1];
      const node = address ? link(MAIL.test(address) ? `mailto:${address}` : address, address, [address]) : null;
      nodes.push(node ?? token);
      if (node) at = pattern.lastIndex;
    } else if (/[\p{L}\p{N}]$/u.test(source.slice(Math.max(0, start - 2), start))) {
      nodes.push(token);
    } else {
      // Inside brackets the address ends at ], because this may be the text of a link.
      const pattern = brackets.length ? /[^\s<>`\]]+/y : /[^\s<>`]+/y;
      pattern.lastIndex = start;
      const address = trimAddress(pattern.exec(source)[0]);
      nodes.push(link(address, address, [address]) ?? address);
      at = start + address.length;
    }
  }
  return emphasize(nodes);
}

// Blank characters. Browsers join normal spaces, but not the others.
const BLANK = /[\s\p{Cc}\u115f\u1160\u2800\u3164\uffa0]/gu;

function appendInline(doc, parent, nodes, inLink = false) {
  for (const node of nodes) {
    // In a link, line breaks and blank characters turn into normal spaces. They could push away where it leads.
    if (typeof node === 'string') parent.append(inLink ? node.replace(BLANK, ' ') : node);
    else if (node.run) parent.append(node.run.repeat(node.count));
    else if (inLink && node.type === 'br') parent.append(' ');
    else if (inLink && node.type === 'a') appendInline(doc, parent, node.children, true);
    else {
      const element = doc.createElement(node.type);
      parent.append(element);
      if (node.type === 'a') {
        element.href = node.href;
        // A new tab keeps this page open. A one-time message could not be opened again.
        element.target = '_blank';
        element.rel = 'noopener noreferrer';
        // Right-to-left text around a link must not change how its address looks.
        element.dir = 'auto';
      }
      if (node.children) appendInline(doc, element, node.children, inLink || node.type === 'a');
      if (node.target) {
        const target = doc.createElement('bdi');
        target.className = 'link-target';
        target.append(` (${node.target})`);
        element.append(target);
      }
    }
  }
  return parent;
}

function buildTable(doc, { columns, rows }) {
  const table = doc.createElement('table');
  rows.forEach((cells, index) => {
    const row = doc.createElement('tr');
    // Missing cells are not filled in. A wide header and many short rows would otherwise add up to millions.
    cells.slice(0, columns.length).forEach((text, column) => {
      const cell = doc.createElement(index ? 'td' : 'th');
      if (columns[column]) cell.className = `align-${columns[column]}`;
      row.append(appendInline(doc, cell, parseInline(text)));
    });
    if (index < 2) table.append(doc.createElement(index ? 'tbody' : 'thead'));
    table.lastChild.append(row);
  });
  // Wide tables scroll on their own, also with the keyboard.
  const frame = doc.createElement('div');
  frame.className = 'table-frame';
  frame.tabIndex = 0;
  frame.setAttribute('role', 'region');
  frame.setAttribute('aria-label', 'Table');
  frame.append(table);
  return frame;
}

function buildList(doc, { start, loose, children: items }) {
  const list = doc.createElement(start === undefined ? 'ul' : 'ol');
  if (start !== undefined && start !== 1) list.start = start;
  for (const { children } of items) {
    const item = doc.createElement('li');
    const task = children[0]?.type === 'text' && /^\[([ xX])\](?=[ \t]+[^ \t])/.exec(children[0].lines[0]);
    if (task) {
      children[0].lines[0] = (task[1] === ' ' ? '☐' : '☑') + children[0].lines[0].slice(task[0].length);
      item.className = 'task';
    }
    for (const child of children) {
      if (child.type === 'text' && !loose) appendInline(doc, item, parseInline(child.lines.join('\n').trimEnd()));
      else item.append(buildBlock(doc, child));
    }
    list.append(item);
  }
  return list;
}

function buildBlock(doc, block) {
  if (block.type === 'list') return buildList(doc, block);
  if (block.type === 'table') return buildTable(doc, block);
  if (block.type === 'text') return appendInline(doc, doc.createElement('p'), parseInline(block.lines.join('\n').trimEnd()));
  // The page has its own h1 and h2.
  if (block.type === 'heading') return appendInline(doc, doc.createElement(`h${Math.min(6, block.level + 2)}`), parseInline(block.text));
  if (block.type === 'quote') {
    const quote = doc.createElement('blockquote');
    for (const child of block.children) quote.append(buildBlock(doc, child));
    return quote;
  }
  if (block.type === 'code') {
    const { fence, language, lines } = block;
    while (!fence && isBlank(lines.at(-1))) lines.pop();
    const frame = doc.createElement('pre');
    const code = doc.createElement('code');
    const text = lines.join('\n');
    for (const [kind, part] of highlight(text, language) ?? [['', text]]) {
      if (!kind) {
        code.append(part);
        continue;
      }
      const span = doc.createElement('span');
      span.className = `hl-${kind}`;
      span.append(part);
      code.append(span);
    }
    frame.append(code);
    return frame;
  }
  return doc.createElement('hr');
}

export function renderMarkdown(text, doc = document) {
  const result = doc.createDocumentFragment();
  for (const block of parseBlocks(text)) {
    const element = buildBlock(doc, block);
    element.dir = 'auto';
    result.append(element);
  }
  return result;
}

const longestTicks = text => (text.match(/`+/g) ?? []).reduce((most, run) => Math.max(most, run.length), 0);

// If the selection is all of a code block, the change that removes the lines around it, otherwise null.
function unwrapBlock(value, start, end) {
  let opening = null;
  for (const fence of value.matchAll(/^(`{3,})(.*)$/gm)) {
    if (!opening) {
      if (!fence[2].includes('`')) opening = fence;
      continue;
    }
    if (fence[1].length < opening[1].length || fence[2].trim()) continue;
    const from = opening.index;
    const first = from + opening[0].length + 1;
    const last = fence.index - 1;
    if (start === first && (end === last || end === last + 1)) {
      const text = value.slice(first, last);
      return { start: from, end: fence.index + fence[0].length, text, from, to: from + text.length };
    }
    opening = null;
  }
  return null;
}

// What a formatting button does with the selected text. The characters from start to end are replaced by `text`,
// and then everything from `from` to `to` is selected.
export function format(kind, value, start, end) {
  if (kind === 'heading' || kind === 'list') {
    // These work on whole lines. A selection that ends right after a line break does not include the next line.
    if (end > start && value[end - 1] === '\n') end--;
    const first = start ? value.lastIndexOf('\n', start - 1) + 1 : 0;
    const last = `${value}\n`.indexOf('\n', end);
    const [mark, pattern, sample] = kind === 'list' ? ['- ', /^([ \t]*)[-*+] +/, 'List item'] : ['## ', /^([ \t]*)#{1,6} +/, 'Heading'];
    const lines = value.slice(first, last).split('\n');
    const filled = lines.filter(line => line.trim());
    if (!filled.length) return { start: first, end: last, text: mark + sample, from: first + mark.length, to: first + mark.length + sample.length };
    const remove = filled.every(line => pattern.test(line));
    const text = lines.map(line => {
      if (remove) return line.replace(pattern, '$1');
      return !line.trim() || pattern.test(line) ? line : line.replace(/^[ \t]*/, `$&${mark}`);
    }).join('\n');
    return { start: first, end: last, text, from: end > start ? first : first + text.length, to: first + text.length };
  }

  const block = kind === 'code' && unwrapBlock(value, start, end);
  if (block) return block;
  let inner = value.slice(start, end);
  if (kind === 'code' && inner.includes('\n')) {
    inner = inner.replace(/\n$/, '');
    end = start + inner.length;
    const fence = '`'.repeat(Math.max(3, longestTicks(inner) + 1));
    const before = `${start && value[start - 1] !== '\n' ? '\n' : ''}${fence}\n`;
    const after = `\n${fence}${end < value.length && value[end] !== '\n' ? '\n' : ''}`;
    return { start, end, text: before + inner + after, from: start + before.length, to: start + before.length + inner.length };
  }

  // Spaces at the edges stay outside. "** word**" would not be bold.
  start += inner.length - inner.trimStart().length;
  inner = inner.trim();
  end = start + inner.length;
  if (kind === 'link') {
    const address = /^[^\s<>]+$/.test(inner) && checkUrl(inner)?.host ? inner : '';
    // An open bracket or a backslash at the end would keep the link text from ending where it should.
    const label = address || !inner ? 'link text' : inner.replace(/\\.|[[\]\\]/gs, match => (match.length > 1 ? match : `\\${match}`));
    const target = /[()]/.test(address) ? `<${address}>` : address || 'https://';
    const text = `[${label}](${target})`;
    // The part that is still missing is selected: the text of the link or its address.
    const from = start + (address || !inner ? 1 : label.length + 3);
    return { start, end, text, from, to: from + (address || !inner ? label : target).length };
  }
  const mark = kind === 'bold' ? '**' : '`'.repeat(longestTicks(inner) + 1);
  if (inner && value.slice(Math.max(0, start - mark.length), start) === mark && value.slice(end, end + mark.length) === mark) {
    return { start: start - mark.length, end: end + mark.length, text: inner, from: start - mark.length, to: end - mark.length };
  }
  const pad = /^`|`$/.test(inner) && kind === 'code' ? ' ' : '';
  const content = inner || (kind === 'bold' ? 'bold text' : 'code');
  const from = start + mark.length + pad.length;
  return { start, end, text: mark + pad + content + pad + mark, from, to: from + content.length };
}
