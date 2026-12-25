import assert from 'node:assert/strict';
import test from 'node:test';
import { highlight } from '../web/highlight.browser.js';

// Marks every colored part with the first two letters of its kind.
const marked = (code, language) => highlight(code, language).map(([kind, text]) => (kind ? `‹${kind.slice(0, 2)}:${text}›` : text)).join('');

const examples = {
  js: [
    ["const a = 'b'; // c", "‹ke:const› a = ‹st:'b'›; ‹co:// c›"],
    ['`a${f({ b: `c` })}` + 1_000', '‹st:`a›${‹na:f›({ b: ‹st:`c`› })}‹st:`› + ‹nu:1_000›'],
    // A slash starts a regular expression or is a division.
    [`return /['"]/.test(a) ? b / c / d : e;`, `‹ke:return› ‹st:/['"]/›.‹na:test›(a) ? b / c / d : e;`],
    ["/it's/.test(x)\na\n  / 2 + 'x'", "‹st:/it's/›.‹na:test›(x)\na\n  / ‹nu:2› + ‹st:'x'›"],
    ['map.delete(key).return / 2', 'map.‹na:delete›(key).return / ‹nu:2›'],
  ],
  json: [['{"a": [1, true, "b"]}', '{‹na:"a"›: [‹nu:1›, ‹ke:true›, ‹st:"b"›]}']],
  python: [['def f():\n  """it\'s"""\n  return r"\\" # c', '‹ke:def› ‹na:f›():\n  ‹st:"""it\'s"""›\n  ‹ke:return› ‹st:r"\\" # c›']],
  bash: [["echo $# \"$a's\" https://a.example/x#y # it's", "‹ke:echo› ‹na:$#› ‹st:\"$a's\"› https://a.example/x#y ‹co:# it's›"]],
  html: [["<b>it's</b><script>let a;</script>", "‹ke:<b>›it's‹ke:</b><script›>‹ke:let› a;‹ke:</script>›"]],
  css: [['#id { color: #fff; }', '‹ke:#id› { ‹na:color›: ‹nu:#fff›; }']],
  sql: [["select 'it''s' FROM t -- c", "‹ke:select› ‹st:'it''s'› ‹ke:FROM› t ‹co:-- c›"]],
  yaml: [["# c\nurl: https://a.example/x#y\nname: it's", "‹co:# c›\n‹na:url›: https://a.example/x#y\n‹na:name›: it's"]],
  rust: [["fn f<'a>(x: &'a str) { 'x' }", "‹ke:fn› f<‹na:'a›>(x: &‹na:'a› ‹ke:str›) { ‹st:'x'› }"]],
  diff: [['@@ -1 +1 @@\n-a\n+b\n c', '‹na:@@ -1 +1 @@›\n‹re:-a\n›‹ad:+b\n› c']],
  dockerfile: [['FROM a AS b\nRUN echo "x"', '‹ke:FROM› a ‹ke:AS› b\n‹ke:RUN› ‹ke:echo› ‹st:"x"›']],
};
for (const [language, cases] of Object.entries(examples)) {
  test(`highlighting: ${language}`, () => {
    for (const [code, expected] of cases) assert.equal(marked(code, language), expected);
  });
}

test('highlighting: only known languages, in any spelling', () => {
  assert.equal(marked('let', 'JavaScript'), '‹ke:let›');
  for (const language of [undefined, null, '', 'unknown', '__proto__', 'constructor', 'toString', 'member', 'regexp']) assert.equal(highlight('let', language), null);
});

const LANGUAGES = 'js ts json python bash html css sql yaml toml go rust java kotlin swift c cpp csharp php ruby dockerfile diff powershell nginx'.split(' ');
const KINDS = new Set(['', 'comment', 'string', 'keyword', 'number', 'name', 'added', 'removed']);
const parts = ['a', ' ', '\n', "'", '"', '`', '/', '/*', '*/', '//', '\\', '#', '$', '${', '{', '}', '(', '<', '<!--', '<script', '<style>', '</', '=', ':', '-', '1', '.', '@', "'''", '"""', '<<A\n', 'A\n',
  'return ', 'return /', '[', '&', 'r#"', 'R"(', '\u2028', '😀', '\ud83d', '\r\n', '\0', '%', '|'];

test('highlighting never changes the code', () => {
  let seed = 1;
  const random = limit => (seed = seed * 48271 % 2147483647) % limit;
  for (let round = 0; round < 24000; round++) {
    const code = Array.from({ length: random(20) }, () => parts[random(parts.length)]).join('');
    const language = LANGUAGES[round % LANGUAGES.length];
    const result = highlight(code, language);
    assert.equal(result.map(([, text]) => text).join(''), code, language);
    assert.ok(result.every(([kind, text], i) => KINDS.has(kind) && text && result[i - 1]?.[0] !== kind), `${language} ${JSON.stringify(code)}`);
  }
});

test('highlighting stays fast for code that is written to be slow', () => {
  for (const language of LANGUAGES) {
    for (const part of [...parts, '= ', "1'", '\n ', '\n/a', ' \t', "a'", '/[', '$a']) {
      const code = part.repeat(Math.ceil(65536 / part.length));
      const start = performance.now();
      highlight(code, language);
      assert.ok(performance.now() - start < 1000, `${language}: ${JSON.stringify(part)}`);
    }
  }
});
