// Finds the comments, strings, keywords, and so on in a code block, so that they can be shown in different colors.
//
// Each language is a list of rules. They are joined into one regular expression that reads the code from start to end,
// and what no rule matches is plain text. This is not a parser: it can color a word wrongly, but it never changes one.
//
// A message can be written to be slow to read, so a rule must not search the same text again and again. That is why an
// unclosed string or comment matches up to the end of the line or the text. If it did not match, the next quote would
// start the same search again. A rule that can fail after reading a word is followed by one that takes this word.

const POP = Symbol('back to the rules before');
const ROOT = Symbol('rules of the language itself');
const END = '(?![^])'; // With the m flag, $ is also the end of a line.

const until = (open, close) => new RegExp(`${open}[^]*?(?:${close}|${END})`);

const LINE = ['comment', /\/\/.*/];
const BLOCK = ['comment', until('\\/\\*', '\\*\\/')];
const HASH = ['comment', /#.*/];
const DOUBLE = ['string', /"(?:[^"\\\n]|\\[^])*"?/];
const SINGLE = ['string', /'(?:[^'\\\n]|\\[^])*'?/];
const LONG_DOUBLE = ['string', /"(?:[^"\\]|\\[^])*"?/]; // These may contain line breaks.
const LONG_SINGLE = ['string', /'(?:[^'\\]|\\[^])*'?/];
const PLAIN_SINGLE = ['string', /'[^'\n]*'?/];
const TRIPLE = ['string', new RegExp(`(?<quote>"""|''')(?:\\\\[^]|[^])*?(?:\\k<quote>|${END})`)];
const HEREDOC = ['string', new RegExp(`<<<?[~-]?["']?(?<tag>[A-Za-z_]\\w*)[^]*?(?:^[ \\t]*\\k<tag>\\b|${END})`)];
const DIRECTIVE = ['keyword', /#[ \t]*[a-z]+/];
const VARIABLE = ['name', /\$(?:\{[^}\n]*\}?|\w+|[#?@*!$-])/];
const NUMBER = ['number', /(?:0[xX][\da-fA-F_]+|\d(?:[\d_]|'\d)*(?:\.\d[\d_]*)*(?:[eE][+-]?\d+)?)\w*/];

const WORD = '[A-Za-z_$\\u0080-\\uffff][\\w$\\u0080-\\uffff]*';
const CALL = new RegExp(`${WORD}(?=!?[ \\t]*\\()`);
const WORDS = [
  ['', /\.\.+/],
  ['', /(?:\.|->|::)(?=[A-Za-z_$])/, 'member'],
  ['name', /@@?[A-Za-z_][\w.]*/],
  NUMBER,
  ['name', CALL],
  ['', new RegExp(WORD)],
];

// A slash after one of these starts a regular expression. After any other word or a bracket it is a division.
const REGEXP = ['', /(?:=[>~]|[=(,:[!&|?])\s*(?=\/(?![/*]))/, 'regexp'];
const SCRIPT = [
  LINE, BLOCK, DOUBLE, SINGLE, REGEXP,
  ['keyword', /(?:return|typeof|case|void|yield|await|throw|delete|in|of|else|do)\b(?=[ \t]*\/(?![/*]))/, 'regexp'],
  ['', /^[ \t]*(?=\/[^\s/*])/, 'regexp'], // A division that goes on in the next line has a space after the slash.
  ['string', /`/, 'template'],
  ['', /\{/, ROOT],
  ['', /\}/, POP],
  ...WORDS,
];
const C = [LINE, BLOCK, TRIPLE, DOUBLE, SINGLE, ...WORDS];

const SHELL = [
  ['', /\\["'`#$\\]|<<</],
  HASH, LONG_DOUBLE, ['string', /'[^']*'?/], HEREDOC, VARIABLE,
  ['name', /[A-Za-z_]\w*(?=\+?=|\(\))/],
  ['number', /[+-]?\d[\d.]*(?![\w./:%@+-])/], // Not a part of a date or a path.
  ['', /[\w./~@%:+\u0080-\uffff-][\w./~@%:+#=,\u0080-\uffff-]*/],
];
const KEY = ['name', /(?:"(?:[^"\\\n]|\\[^])*"|'[^'\n]*')(?=[ \t]*:)/];
// The values in configuration files. A word can contain almost anything, for example an address, and a number is one that
// does not go on.
const VALUES = [
  DOUBLE, PLAIN_SINGLE,
  ['', /=[#;]/],
  ['number', /[+-]?\d[\d.]*(?![^\s,[\]{}=])/],
  ['', /[^\s,[\]{}"'#;&*!:=][^\s,[\]{}=]*/],
];

const TAG = [
  ['string', /"[^"]*"?|'[^']*'?/],
  ['keyword', /[/?]?>|(?=<)/, POP],
  ['', /=\s*(?=[^\s"'>])/, 'value'],
  ['name', /[^\s"'<>/=?]+/],
];

const COMMON = 'break case const continue default do else enum false for if return static switch true while';
const OBJECTS = `${COMMON} catch class finally import interface new null private protected public this throw try`;
const JAVASCRIPT = `${OBJECTS} as async await debugger delete export extends from function in instanceof let of super typeof undefined var
  void with yield`;
const TYPESCRIPT = `${JAVASCRIPT} abstract any asserts bigint boolean declare implements infer is keyof namespace never number object
  override readonly satisfies string symbol type unknown`;
const SH = `alias break case cd continue declare do done echo elif else esac eval exec exit export fi for function if in local readonly
  return select set shift source sudo then trap unset until while`;
const CC = `${COMMON} auto bool char double extern float goto inline int long NULL register restrict short signed sizeof struct typedef
  union unsigned void volatile`;

// All names of a language, its rules, its keywords, and 'i' if upper and lower case do not matter. The first rule that
// matches wins. A word that a rule finds is shown as a keyword if it is in the list.
const LANGUAGES = {
  'javascript js jsx mjs cjs': [SCRIPT, JAVASCRIPT],
  'typescript ts tsx mts cts': [SCRIPT, TYPESCRIPT],
  'json jsonc json5': [[LINE, BLOCK, KEY, DOUBLE, SINGLE, ...WORDS], 'false null true'],
  'python py python3': [[
    HASH,
    ['string', new RegExp(`[rbufRBUF]{0,2}(?:${TRIPLE[1].source}|${DOUBLE[1].source}|${SINGLE[1].source})`)],
    ...WORDS,
  ], `and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None
    nonlocal not or pass raise return True try while with yield`],
  'bash sh shell zsh console shellscript': [SHELL, SH],
  'html xml svg htm xhtml vue': [[
    ['comment', until('<!--', '-->')],
    ['', until('<!\\[CDATA\\[', '\\]\\]>')],
    ['keyword', /<script(?![\w:.-])/, 'script'],
    ['keyword', /<style(?![\w:.-])/, 'style'],
    ['keyword', /<[/?!]?[a-z][\w:.-]*/, 'tag'],
    ['number', /&#?\w{1,31};/],
  ], '', 'i'],
  'css scss less': [[
    ['string', /url\([^)"'\n]*\)?/],
    LINE, BLOCK, DOUBLE, SINGLE,
    ['keyword', /[@!][a-z][\w-]*/],
    ['number', /#[\da-f]{3,8}(?![\w-])|[+-]?\.?\d[\d.]*(?:%|[a-z]+)?/],
    ['keyword', /[.#][a-z_-][\w-]*/],
    ['name', /(?:\$|--)[\w-]+/],
    ['name', /[\w-]+(?=[ \t]*:\s|\()/],
    ['', /[\w-]+/],
  ], '', 'i'],
  'sql mysql postgresql postgres sqlite plsql tsql': [[
    ['comment', /--.*/],
    BLOCK,
    ['string', /'[^']*'?/],
    ['name', /"[^"\n]*"?|`[^`\n]*`?/],
    ...WORDS,
  ], `add all alter and as asc begin between bigint boolean by case cast char check column commit constraint create cross database date
    decimal default delete desc distinct drop else end except exists false float foreign from full function grant group having if in index inner
    insert int integer intersect interval into is join json jsonb key left like limit not null numeric offset on or order outer over partition
    primary real references returning returns revoke right rollback select serial set table text then time timestamp to transaction trigger true
    truncate union unique update using uuid values varchar view when where with`, 'i'],
  'yaml yml': [[
    KEY, HASH,
    ['name', /[^\s,[\]{}"'#;&*!:=][^\s,[\]{}=:]*(?=[ \t]*:(?:\s|$))/],
    ['keyword', /[&*!][\w.!/:-]*/],
    ...VALUES,
  ], 'false null true ~', 'i'],
  'toml ini env dotenv properties conf cfg editorconfig': [[
    ['comment', /[#;].*/],
    ['keyword', /^[ \t]*\[\[?[^[\]\n]+\]\]?(?=[ \t]*(?:[#;]|$))/],
    ['name', /^[ \t]*[\w.$/@-]+(?:[ \t]+[\w.$/@-]+)*(?=[ \t]*[=:])/],
    TRIPLE,
    ...VALUES,
  ], 'false no null off on true yes', 'i'],
  'go golang': [[['string', /`[^`]*`?/], ...C], `any bool break byte case chan const continue default defer else error fallthrough false float32
    float64 for func go goto if import int int8 int16 int32 int64 interface iota map nil package range return rune select string struct switch
    true type uint uint8 uint16 uint32 uint64 uintptr var`],
  'rust rs': [[
    LINE, BLOCK,
    ['string', new RegExp(`b?r(?<hashes>#*)"[^]*?(?:"\\k<hashes>|${END})`)],
    LONG_DOUBLE,
    // A single quote starts a character or the name of a lifetime.
    ['string', /'(?:\\(?:u\{\w{0,8}\}|x\w\w|[!-~])|[\ud800-\udbff][\udc00-\udfff]|[^\\'\n])'/],
    ['name', /'[A-Za-z_]\w*|#!?\[[^\]\n]*\]?/],
    ...WORDS,
  ], `as async await bool break char const continue crate dyn else enum extern f32 f64 false fn for i8 i16 i32 i64 i128 if impl in isize let
    loop match mod move mut pub ref return self Self static str struct super trait true type u8 u16 u32 u64 u128 unsafe use usize where while`],
  java: [C, `${OBJECTS} abstract assert boolean byte char double extends final float implements instanceof int long native package permits
    record sealed short super synchronized throws transient var void volatile yield`],
  'kotlin kt kts': [C, `abstract as break by catch class companion const constructor continue data do else enum false finally for fun if import
    in init inline interface internal is lateinit null object open operator out override package private protected public return sealed super
    suspend this throw true try typealias val var when while`],
  swift: [[DIRECTIVE, ...C], `actor any as associatedtype async await break case catch class continue default defer deinit do else enum extension
    fallthrough false fileprivate final for func guard if import in indirect init inout internal is lazy let mutating nil open operator override
    private protocol public repeat rethrows return self Self some static struct subscript super switch throw throws true try typealias unowned
    var weak where while`],
  'c h': [[DIRECTIVE, ...C], CC],
  'cpp c++ cc cxx hpp': [[
    ['string', new RegExp(`R"(?<tag>[^()\\\\\\s"]{0,16})\\([^]*?(?:\\)\\k<tag>"|${END})`)],
    DIRECTIVE, ...C,
  ], `${CC} and catch class co_await co_return co_yield concept const_cast constexpr decltype delete dynamic_cast explicit final friend
    mutable namespace new noexcept not nullptr operator or override private protected public reinterpret_cast requires static_assert
    static_cast template this throw try typeid typename using virtual`],
  'csharp cs c#': [[
    ['string', /\$?@\$?"[^"]*"?/],
    DIRECTIVE, ...C,
  ], `${OBJECTS} abstract as async await base bool byte char decimal delegate double dynamic event explicit extern fixed float foreach
    from get goto implicit in init int internal is lock long nameof namespace object operator out override params partial readonly record ref
    required sealed select set short sizeof string struct typeof uint ulong unsafe ushort using var virtual void volatile when where with
    yield`],
  php: [[
    ['keyword', /<\?(?:php|=)?|\?>/],
    ['comment', /#(?!\[).*/],
    LINE, BLOCK, LONG_DOUBLE, LONG_SINGLE, HEREDOC, VARIABLE,
    ...WORDS,
  ], `${OBJECTS} abstract and array as bool clone declare echo elseif empty extends final float fn foreach function global implements
    include include_once instanceof int isset list match mixed namespace or print readonly require require_once self string trait unset use
    var void yield`],
  'ruby rb': [[
    ['comment', until('^=begin', '^=end')],
    HASH, LONG_DOUBLE, LONG_SINGLE, HEREDOC, REGEXP, VARIABLE,
    ['', /::/],
    ['string', /:[A-Za-z_]\w*/],
    ...WORDS,
  ], `alias and attr_accessor attr_reader attr_writer begin break case class def do else elsif end ensure extend false for if in include module
    next nil not or private protected public raise redo require require_relative rescue retry return self super then true undef unless until when
    while yield`],
  'dockerfile docker containerfile': [[
    ['keyword', /^[ \t]*(?:add|arg|cmd|copy|entrypoint|env|expose|from|healthcheck|label|onbuild|run|shell|stopsignal|user|volume|workdir)\b/],
    ...SHELL,
  ], `${SH} as`, 'i'],
  'diff patch': [[
    ['comment', /^--- .*\n\+\+\+ .*|^(?:diff|index|similarity|rename|copy|Binary|Only) .*|^(?:new|deleted|old) (?:file )?mode .*|^\\ .*/],
    ['name', /^@@[^@\n]*(?:@@)?/],
    ['added', /^(?:\+|> ).*\n?/],
    ['removed', /^(?:-|< ).*\n?/],
  ]],
  'powershell ps1 pwsh': [[
    ['comment', until('<#', '#>')],
    HASH,
    ['string', new RegExp(`@(?<quote>["'])[^]*?(?:^\\k<quote>@|${END})`)],
    ['string', /"(?:[^"`]|`[^])*"?|'[^']*'?/],
    ['name', /\$(?:\{[^}\n]*\}?|[\w:]+)|[a-z]+-[a-z][\w-]*/],
    ['', /-[a-z]\w*/],
    ...WORDS,
  ], `begin break catch class continue do else elseif end enum exit finally for foreach function if in param process return switch throw trap try
    until using while $true $false $null -and -contains -eq -ge -gt -in -is -join -le -like -lt -match -ne -not -notin -notlike -notmatch -or
    -replace -split`, 'i'],
  nginx: [[['keyword', /^[ \t]*[a-z]\w*(?=[\s;{]|$)/], ...SHELL], 'if off on'],
};

// Parts of a language with rules of their own. The third entry of a rule switches to one, or back. If the kind of a rule
// is a language, the text is read as that language.
const PARTS = {
  // A keyword after a dot is the name of a member, as in map.delete(key).
  member: [[['name', CALL, POP], ['', new RegExp(WORD), POP]]],
  regexp: [[['string', /\/(?:[^/\\[\n]|\\.|\[(?:[^\]\\\n]|\\.)*\]?)*\/?[a-z]*/, POP]]],
  template: [[
    ['string', /`/, POP],
    ['', /\$\{/, ROOT],
    ['string', /(?:[^`\\$]|\\[^]|\$(?!\{))+/],
  ]],
  tag: [TAG],
  value: [[['string', /[^\s>]+/, POP]]],
  script: [[['javascript', new RegExp(`>[^]*?(?=<\\/script|${END})`), POP], ...TAG], '', 'i'],
  style: [[['css', new RegExp(`>[^]*?(?=<\\/style|${END})`), POP], ...TAG], '', 'i'],
};

// The result is a map, because an object would also have entries for names like "constructor".
const compile = table => new Map(Object.entries(table).flatMap(([names, [rules, keywords = '', flags = '']]) => {
  const grammar = {
    // Found by the number of the group that matched. A rule with a group of its own takes up two numbers.
    rules: rules.flatMap(rule => [rule, ...Array(rule[1].source.split('(?<').length - 1)]),
    keywords: new Set(keywords.split(/\s+/)),
    anyCase: flags === 'i',
    pattern: new RegExp(rules.map(([, { source }]) => `(${source})`).join('|'), `gm${flags}`),
  };
  return names.split(' ').map(name => [name, grammar]);
}));
const languages = compile(LANGUAGES);
const parts = compile(PARTS);

function read(code, language, add) {
  const stack = [language]; // The rules in use are the last ones. The others are those to go back to.
  let at = 0;
  while (at < code.length) {
    const { rules, keywords, anyCase, pattern } = stack.at(-1);
    pattern.lastIndex = at;
    const match = pattern.exec(code);
    add('', code.slice(at, match?.index));
    if (!match) return;
    const [text] = match;
    const [kind, , next] = rules[match.indexOf(text, 1) - 1];
    if (languages.has(kind)) read(text, languages.get(kind), add);
    else add(keywords.has(anyCase ? text.toLowerCase() : text) ? 'keyword' : kind, text);
    at = match.index + text.length;
    if (next === ROOT) stack.push(language);
    else if (parts.has(next)) stack.push(parts.get(next));
    else if (next === POP && stack.length > 1) stack.pop();
  }
}

// Returns the code as a list of [kind, text], or null if the language is not known. The kind is '' for plain text,
// otherwise comment, string, keyword, number, name, added, or removed. All texts together are exactly the code.
export function highlight(code, language) {
  const grammar = languages.get(String(language).toLowerCase());
  if (!grammar) return null;
  const result = [];
  read(code, grammar, (kind, text) => {
    if (!text) return;
    if (result.at(-1)?.[0] === kind) result.at(-1)[1] += text;
    else result.push([kind, text]);
  });
  return result;
}
