import assert from 'node:assert/strict';
import test from 'node:test';
import { format, renderMarkdown } from '../web/markdown.browser.js';

// Just enough of a document to see which elements and attributes the renderer creates.
class Element {
  constructor(name) {
    this.name = name;
    this.children = [];
  }
  append(...nodes) { this.children.push(...nodes); }
  get lastChild() { return this.children.at(-1); }
  setAttribute(name, value) { this[name] = value; }
}
const doc = { createElement: name => new Element(name), createDocumentFragment: () => new Element('') };
const render = text => renderMarkdown(text, doc);

function* elements(node, depth = 0) {
  if (typeof node === 'string') return;
  if (node.name) yield { ...node, depth };
  for (const child of node.children) yield* elements(child, depth + 1);
}
const escape = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
function html(node) {
  if (typeof node === 'string') return escape(node);
  const inner = node.children.map(html).join('');
  if (!node.name) return inner;
  const attributes = [['class', node.className], ['start', node.start], ['href', node.href]].filter(([, value]) => value !== undefined);
  const tag = [node.name, ...attributes.map(([name, value]) => `${name}="${value}"`)].join(' ');
  return ['br', 'hr'].includes(node.name) ? `<${tag}>` : `<${tag}>${inner}</${node.name}>`;
}
const content = node => (typeof node === 'string' ? node : node.children.map(content).join(''));
const site = host => `<bdi class="link-target"> (${host})</bdi>`;

const examples = {
  'paragraphs keep their line breaks': [
    ['a\nb\n\nc', '<p>a<br>b</p><p>c</p>'],
    ['a  \r\n  b\\\rc', '<p>a<br>b<br>c</p>'],
  ],
  'bold, italics, strikethrough, and code': [
    ['**a** *b* __c__ _d_ ~~e~~ `f`', '<p><strong>a</strong> <em>b</em> <strong>c</strong> <em>d</em> <del>e</del> <code>f</code></p>'],
    ['***a** b* **c*', '<p><em><strong>a</strong> b</em> *<em>c</em></p>'],
    ['snake_case_name 2 * 3 * 4 ~a~ \\*b\\*', '<p>snake_case_name 2 * 3 * 4 ~a~ *b*</p>'],
    ['`` a`b `` `*c*` `d', '<p><code>a`b</code> <code>*c*</code> `d</p>'],
  ],
  'headings start below those of the page': [
    ['# a\n## b ##\n###### c', '<h3>a</h3><h4>b</h4><h6>c</h6>'],
    ['a\n===\nb\n---', '<h3>a</h3><h4>b</h4>'],
    ['#a', '<p>#a</p>'],
  ],
  'lists, nested lists, and tasks': [
    ['- a\n- b\n\nc', '<ul><li>a</li><li>b</li></ul><p>c</p>'],
    ['- a\n\n- b', '<ul><li><p>a</p></li><li><p>b</p></li></ul>'],
    ['- a\n* b', '<ul><li>a</li></ul><ul><li>b</li></ul>'],
    ['3. a\n   - b\n\t- c\n4. d', '<ol start="3"><li>a<ul><li>b</li><li>c</li></ul></li><li>d</li></ol>'],
    ['- [ ] a\n- [x] b\n- [c]', '<ul><li class="task">☐ a</li><li class="task">☑ b</li><li>[c]</li></ul>'],
    ['On the\n14. of March\n-', '<h4>On the<br>14. of March</h4>'],
  ],
  'quotes, code blocks, and rules': [
    ['> a\nb\n> - c\n\n---', '<blockquote><p>a<br>b</p><ul><li>c</li></ul></blockquote><hr>'],
    ['```js\n<b>\n\n  *c*\n```\nd', '<pre><code>&lt;b&gt;\n\n  *c*</code></pre><p>d</p>'],
    ['    a\n\n\tb\n\nc', '<pre><code>a\n\nb</code></pre><p>c</p>'],
    ['``` JS title\nlet a = 1;\n```', '<pre><code><span class="hl-keyword">let</span> a = <span class="hl-number">1</span>;</code></pre>'],
    ['~~~unknown\nlet\n~~~\n```\nlet\n```', '<pre><code>let</code></pre><pre><code>let</code></pre>'],
    ['- ~~~\n  a\n   b\n  ~~~~', '<ul><li><pre><code>a\n b</code></pre></li></ul>'],
  ],
  'tables': [
    ['x\n| a | b | c |\n|:-:|--:|---|\n| 1 | `2\\|3` |\n4 | 5 | 6 | 7\n\ny', '<p>x</p><div class="table-frame"><table>'
      + '<thead><tr><th class="align-center">a</th><th class="align-end">b</th><th>c</th></tr></thead>'
      + '<tbody><tr><td class="align-center">1</td><td class="align-end"><code>2|3</code></td></tr>'
      + '<tr><td class="align-center">4</td><td class="align-end">5</td><td>6</td></tr></tbody></table></div><p>y</p>'],
    ['a | b\n---', '<h4>a | b</h4>'],
    ['a | b\n|---|', '<p>a | b<br>|---|</p>'],
  ],
  'links show where they lead': [
    ['[a *b*](https://a.example/x "title")', `<p><a href="https://a.example/x">a <em>b</em>${site('a.example')}</a></p>`],
    ['[https://bank.example](https://evil.example/)', `<p><a href="https://evil.example/">https://bank.example${site('evil.example')}</a></p>`],
    ['[](<https://a.example/x y>)', `<p><a href="https://a.example/x%20y">${site('a.example')}</a></p>`],
    ['https://b\u0430nk.example', `<p><a href="https://xn--bnk-6cd.example/">https://b\u0430nk.example${site('xn--bnk-6cd.example')}</a></p>`],
    ['[a](mailto:me@a.example?subject=x) <me@a.example>', `<p><a href="mailto:me@a.example?subject=x">a${site('me@a.example')}</a> <a href="mailto:me@a.example">me@a.example</a></p>`],
    ['(see https://a.example/x_(y)). **https://a.example/z**', '<p>(see <a href="https://a.example/x_(y)">https://a.example/x_(y)</a>). <strong><a href="https://a.example/z">https://a.example/z</a></strong></p>'],
    // An address must not look like another one, and nothing in a link may hide where it leads.
    ['\u202ehttps://evil.example/\u2069=txen?nigol/elpmaxe.knab//:sptth', '<p><a href="https://evil.example/=txen?nigol/elpmaxe.knab//:sptth">https://evil.example/=txen?nigol/elpmaxe.knab//:sptth</a></p>'],
    ['https://b\u0430nk.example/?xn--bnk-6cd.example', `<p><a href="https://xn--bnk-6cd.example/?xn--bnk-6cd.example">https://b\u0430nk.example/?xn--bnk-6cd.example${site('xn--bnk-6cd.example')}</a></p>`],
    ['https://evil.example\\@bank.example', `<p><a href="https://evil.example/@bank.example">https://evil.example\\@bank.example${site('evil.example')}</a></p>`],
    ['[https://bank.example\n\u3000\nb\u2800](https://evil.example)', `<p><a href="https://evil.example/">https://bank.example  b ${site('evil.example')}</a></p>`],
    [`[${'a'.repeat(301)}](https://a.example)`, `<p>[${'a'.repeat(301)}](<a href="https://a.example/">https://a.example</a>)</p>`],
    ['[a](mailto:me@a.example?bcc=me@evil.example&subject=x&attach=y)', `<p><a href="mailto:me@a.example?subject=x">a${site('me@a.example')}</a></p>`],
    ['„https://a.example/x“ [a](https://a.example', '<p>„<a href="https://a.example/x">https://a.example/x</a>“ [a](<a href="https://a.example/">https://a.example</a></p>'],
  ],
  'images are links and never load': [
    ['![a](https://a.example/a.png) ![](https://a.example/b.png)', `<p><a href="https://a.example/a.png">a${site('a.example')}</a> <a href="https://a.example/b.png">Image${site('a.example')}</a></p>`],
    ['[![a](https://a.example/a.png)](https://b.example/)', `<p><a href="https://b.example/">a${site('b.example')}</a></p>`],
  ],
  'HTML, entities, and references stay text': [
    ['<img src=x onerror=alert(1)><script>alert(1)</script>', '<p>&lt;img src=x onerror=alert(1)&gt;&lt;script&gt;alert(1)&lt;/script&gt;</p>'],
    ['&lt;b&gt; [a][b]\n\n[b]: https://a.example/', '<p>&amp;lt;b&amp;gt; [a][b]</p><p>[b]: <a href="https://a.example/">https://a.example/</a></p>'],
  ],
};
for (const [name, cases] of Object.entries(examples)) {
  test(`Markdown: ${name}`, () => {
    for (const [text, expected] of cases) assert.equal(html(render(text)), expected, text);
  });
}

test('Markdown: other addresses never become links', () => {
  for (const address of [
    'javascript:alert(1)', 'JaVaScRiPt:alert(1)', '<java\\\tscript:alert(1)>', 'data:text/html,x', 'vbscript:x',
    'file:///etc/passwd', 'file://a.example/x', 'ftp://a.example/x', 'app://a.example/x', 'blob:x', 'about:blank', '//evil.example', '/x', '#x', '?x', '',
    'https://bank.example@evil.example', 'https://user:password@evil.example', 'https://', 'https://a,b.example', 'mailto:?to=me@a.example', 'mailto:me@a.example,me@evil.example',
  ]) {
    for (const text of [`[a](${address})`, `![a](${address})`, `<${address}>`, address]) {
      assert.deepEqual([...elements(render(text))].filter(({ name }) => name === 'a'), [], text);
    }
  }
});

test('Markdown: links open in a new tab, isolated from the text around them', () => {
  const [{ target, rel, dir }] = [...elements(render('\u202e[a](https://a.example)'))].filter(({ name }) => name === 'a');
  assert.deepEqual({ target, rel, dir }, { target: '_blank', rel: 'noopener noreferrer', dir: 'auto' });
});

test('Markdown: any text renders with known elements and safe links only', () => {
  const parts = ['a', ' ', '\n', '\n\n', '\t', '    ', '*', '**', '_', '~~', '`', '```', '- ', '1. ', '> ', '# ', '---', '|', '|-|-|\n', '|a|b|\n', '[', ']', '![', '(', ')',
    '](', '](https://a.example)', '](javascript:x)', '<', '>', '<https://a.example>', 'https://a.example', 'javascript:', '"', '\\', '\u202e', '\u2069', '\u3000', '\ud83d', '\0', '😀',
    'https://\u0430.example/', 'xn--80a.example', '\\@', '```js\n'];
  const names = new Set(['span', 'p', 'br', 'hr', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'em', 'strong', 'del', 'a', 'bdi', 'div', 'table', 'thead', 'tbody', 'tr', 'th', 'td']);
  const attributes = new Set(['name', 'children', 'depth', 'className', 'dir', 'start', 'href', 'target', 'rel', 'tabIndex', 'role', 'aria-label']);
  let seed = 1;
  const random = limit => (seed = seed * 48271 % 2147483647) % limit;
  for (let round = 0; round < 5000; round++) {
    const text = Array.from({ length: 1 + random(24) }, () => parts[random(parts.length)]).join('');
    let links = 0;
    for (const element of elements(render(text))) {
      assert.ok(names.has(element.name), `${element.name} from ${JSON.stringify(text)}`);
      assert.deepEqual(Object.keys(element).filter(key => !attributes.has(key)), [], text);
      if (element.name !== 'a') continue;
      links++;
      const { protocol, host } = new URL(element.href);
      assert.equal(protocol, 'https:', text);
      // Every link says where it leads: after its text, or because its text is that address.
      const shown = content(element);
      const last = element.children.at(-1);
      const start = `https://${host}`;
      assert.ok(last.name === 'bdi' ? content(last) === ` (${host})` : shown === host || (shown.startsWith(start) && '/?#'.includes(shown[start.length] ?? '/')), JSON.stringify([text, shown]));
      assert.doesNotMatch(shown, /[\u202a-\u202e\u2066-\u2069]/, text);
    }
    assert.ok(links <= (text.match(/https:/g) ?? []).length, text);
  }
});

test('Markdown: a message cannot make the page hang or nest too deeply', () => {
  const fill = part => part.repeat(Math.ceil(65536 / part.length)).slice(0, 65536);
  for (const text of [
    ...['*', '*a ', 'a* ', '**a *b ', '_a_b', '~~a ', '[', '![', '[a](', '[a](b "', '[a](<b', '<a', '<a@b.', 'https://a@', 'https://a.example/(', '`a', '\\', '> ', '>', '- ', '- a\n', '> - ', '-\n',
      '# ', '    a\n', '```\n', '|a|\n|-|\n\n', '|a|b|\n|-|\n', ' ', '\t', '\n'].map(fill),
    Array.from({ length: 360 }, (_, i) => '`'.repeat(i + 1)).join(' '),
    Array.from({ length: 250 }, (_, i) => `${'  '.repeat(i)}- a`).join('\n'),
    `${'*a '.repeat(8000)}${'b* '.repeat(8000)}`,
    `${'['.repeat(20000)}a${'](https://a.example)'.repeat(2200)}`,
    `\` ${fill('a')}\``,
    `\`\`\`js\n${fill('1 a ')}`,
    `|${'a|'.repeat(100)}\n|${'-|'.repeat(100)}\n${'|a|\n'.repeat(16000)}`,
    `|${'a|'.repeat(2000)}\n|${'-|'.repeat(2000)}\n${'|a|\n'.repeat(12000)}`,
  ]) {
    const start = performance.now();
    const tree = render(text);
    assert.ok(performance.now() - start < 3000, `${JSON.stringify(text.slice(0, 40))} is slow`);
    assert.ok([...elements(tree)].every(({ depth }) => depth < 50), `${JSON.stringify(text.slice(0, 40))} is deep`);
  }
  // The browser has to lay out the result as well, and very wide tables take it too long.
  const table = columns => [...elements(render(`|${'a|'.repeat(columns)}\n|${'-|'.repeat(columns)}`))].some(({ name }) => name === 'table');
  assert.deepEqual([table(100), table(101)], [true, false]);
});

test('formatting buttons change the selected text and keep a useful selection', () => {
  // « and » mark the selection before and after.
  const press = (kind, marked) => {
    const value = marked.replace(/[«»]/g, '');
    const change = format(kind, value, marked.indexOf('«'), marked.indexOf('»') - 1);
    const result = value.slice(0, change.start) + change.text + value.slice(change.end);
    return `${result.slice(0, change.from)}«${result.slice(change.from, change.to)}»${result.slice(change.to)}`;
  };
  for (const [kind, before, after] of [
    ['bold', 'a «b» c', 'a **«b»** c'],
    ['bold', 'a **«b»** c', 'a «b» c'],
    ['bold', 'a« b »c', 'a **«b»** c'],
    ['bold', 'a «»', 'a **«bold text»**'],
    ['heading', 'a\nb«»c\nd', 'a\n## bc«»\nd'],
    ['heading', '## a«»', 'a«»'],
    ['heading', '«»', '## «Heading»'],
    ['list', 'a\n«b\n\n  c\n»d', 'a\n«- b\n\n  - c»\nd'],
    ['list', '«- a\n* b»', '«a\nb»'],
    ['list', '«- a\nb»', '«- a\n- b»'],
    ['list', 'a\n«»', 'a\n- «List item»'],
    ['link', 'a «b [c]»', 'a [b \\[c\\]](«https://»)'],
    ['link', '«https://a.example/x»', '[«link text»](https://a.example/x)'],
    ['link', '«https://a.example/x_(y»', '[«link text»](<https://a.example/x_(y>)'],
    ['link', '«»', '[«link text»](https://)'],
    ['link', '«C:\\a\\»', '[C:\\a\\\\](«https://»)'],
    ['link', '«a \\[b\\]»', '[a \\[b\\]](«https://»)'],
    ['code', '«a`b»', '``«a`b»``'],
    ['code', '`«a»`', '«a»'],
    ['code', '«`a`»', '`` «`a`» ``'],
    ['code', '«a\n```\nb\n»c', '````\n«a\n```\nb»\n````\nc'],
    ['code', 'a «b\nc» d', 'a \n```\n«b\nc»\n```\n d'],
    ['code', '```\n«a\nb»\n```', '«a\nb»'],
    ['code', 'x\n```sh\n«a\n»```\ny', 'x\n«a»\ny'],
    ['code', '````\n«a\n```\nb»\n````\nc', '«a\n```\nb»\nc'],
    ['code', '```\na\n```\n«b»\n```\nc\n```', '```\na\n```\n`«b»`\n```\nc\n```'],
  ]) assert.equal(press(kind, before), after, `${kind}: ${before}`);
});
