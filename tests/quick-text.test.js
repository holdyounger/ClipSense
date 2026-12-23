'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const textActions = (...args) => require('../dist/main/quick-text').textActions(...args);
const run = (...args) => require('../dist/main/quick-text').runText(...args);

test('recommendations do not depend on visible tags and never hide common actions', () => {
  for (const [sample, id] of [
    ['123456 是你的验证码', 'otp'], ['http://example.org', 'domain'],
    ['test@example.org', 'emails'], ['a\tb\r\n1\t2', 'table'],
    ['  {"ok":1}', 'json-pretty'], ['1712000000000', 'timestamp'],
    ['#abc', 'color'], ['C:\\Work\\A.TXT', 'filename'], ['x   y', 'space-collapse']
  ]) {
    const list = textActions(sample, false);
    assert.ok(list.some(a => a.recommended && a.id === id), id);
    assert.ok(list.some(a => a.id === 'plain'));
    assert.equal(list.length, new Set(list.map(a => a.id)).size);
  }
  assert.ok(textActions('x', false).some(a => a.id === 'join-custom' && a.param === 'separator'));
  assert.deepEqual(textActions('/tmp/a', true).map(a => a.id), ['filename', 'extension', 'parent']);
  assert.throws(() => run('constructor', 'sample'));
});

test('plain, spaces, tabs and line terminators stay distinct', () => {
  const raw = '  x \r\n\t  y\u3000 \n \u00a0 \r';
  assert.equal(run('plain', raw), raw);
  assert.equal(run('plain', ''), '');
  assert.equal(run('space-left', raw), 'x \r\n\t  y\u3000 \n\u00a0 \r');
  assert.equal(run('space-right', raw), '  x\r\n\t  y\u3000\n \u00a0\r');
  assert.equal(run('space-both', raw), 'x\r\n\t  y\u3000\n\u00a0\r');
  assert.equal(run('space-collapse', raw), ' x \r\n\t y\u3000 \n \u00a0 \r');
  assert.equal(run('space-blank', 'a\r\n  \r\n\t\nb\n\n'), 'a\r\nb\n');
  assert.equal(run('space-tab2', '\tx\r\n'), '  x\r\n');
  assert.equal(run('space-tab4', '\t \t'), '         ');
  assert.equal(run('unique', 'a\r\n a\r\na\r\nA\r\n'), 'a\r\n a\r\nA\r\n');
  assert.equal(run('unique', 'a\na'), 'a');
  assert.equal(run('unique', '\na\n\na\n'), '\na\n');
  assert.equal(run('unique', 'a\ra\r\nb\nc'), 'a\rb\nc');
  assert.equal(run('space-blank', '\nA\r\nB\rC\n'), 'A\r\nB\rC\n');
  assert.equal(run('space-both', ' '.repeat(100000)), '');
});

test('line tools, English casing, statistics and tables', () => {
  assert.equal(run('sort-asc', 'c\r\na\r\nB\r\n'), 'B\r\na\r\nc\r\n');
  assert.equal(run('sort-desc', 'b\na\nc'), 'c\nb\na');
  assert.equal(run('join-space', 'a\nb\n'), 'a b');
  assert.equal(run('join-comma', 'a\n\nb'), 'a,,b');
  assert.equal(run('join-custom', 'a\nb', '$&'), 'a$&b');
  assert.equal(run('join-custom', 'a\nb', ''), 'ab');
  assert.throws(() => run('join-custom', 'x\ny'));
  assert.equal(run('upper', 'x汉'), 'X汉');
  assert.equal(run('lower', 'Ab'), 'ab');
  assert.equal(run('title', "hi WORLd. it's me"), "Hi World. It's Me");
  assert.equal(run('stats', '中文🙂\nabc de'), '字符数：10\n行数：2\n中文字符：2\n英文单词：2');
  assert.equal(run('table', 'a\tb\r\n1\tp|q\r\n'), '| a | b |\r\n| --- | --- |\r\n| 1 | p\\|q |\r\n');
  assert.equal(run('table', 'a\tb\n"1\n2"\t"x""y"'), '| a | b |\n| --- | --- |\n| 1<br>2 | x"y |');
  assert.throws(() => run('join-custom', 'a\nb', 'x'.repeat(129)));
  assert.throws(() => run('table', 'only text'));
});

test('extraction rejects absent tokens and never opens links', () => {
  assert.equal(run('links', '见 https://a.com 和 https://b.com'), 'https://a.com\nhttps://b.com');
  assert.equal(run('emails', '寄往 x+y@example.org'), 'x+y@example.org');
  assert.equal(run('otp', '2026年验证码为 0ab42'), '0ab42');
  assert.equal(run('otp', '验证码 023456'), '023456');
  assert.throws(() => run('otp', '2020年'));
  for (const id of ['links', 'emails', 'otp']) assert.throws(() => run(id, ''));
});

test('JSON preserves key order, duplicate keys, raw numbers, escapes and string whitespace', () => {
  const value = '{"n":12345678901234567890,"n":-1.00e+456,"a":"x  { \\" }","nest":[{},[]]}';
  const formatted = run('json-pretty', value);
  assert.ok(formatted.includes('\n  "n": 12345678901234567890,'));
  assert.equal(run('json-minify', formatted), value);
  assert.equal(run('json-pretty', '[1,\r\n2]'), '[\r\n  1,\r\n  2\r\n]');
  assert.equal(run('json-check', value), 'JSON 格式正确');
  assert.throws(() => run('json-minify', '{"x":\n}'), /第 2 行.*第 1 列/);
  assert.throws(() => run('json-check', '{"x":'), /第 1 行.*第 6 列/);
  assert.throws(() => run('json-pretty', '{secret'), e => !e.message.includes('secret'));
  assert.throws(() => run('json-pretty', '['.repeat(300) + ']'.repeat(300)), /嵌套/);
  assert.throws(() => run('json-minify', '{"x":[1,2,]}'), /第 1 行.*第 11 列/);
});

test('URL cleaning strips known trackers while preserving opaque encodings, signed links and fragments', () => {
  const tracked = 'https://Example.com/a?x=~%20%2b&UTM_source=mail&x=2#frag';
  assert.equal(run('url-clean', tracked), 'https://Example.com/a?x=~%20%2b&x=2#frag');
  assert.equal(run('url-clean', 'https://a.com?gclid=x#frag'), 'https://a.com#frag');
  for (const key of ['X-Amz-Signature', 'sig', 'hmac', '%73ign', 'token', 'key-pair-id', 'x-goog-algorithm']) {
    const signed = 'https://a.com?utm_source=mail&' + key + '=opaque';
    assert.equal(run('url-clean', signed), signed);
  }
  assert.equal(run('domain', tracked), 'example.com');
  assert.equal(run('url-encode', 'a &+'), 'a%20%26%2B');
  assert.equal(run('url-decode', '%E5%AD%97'), '字');
  assert.throws(() => run('url-decode', '%Q'));
  assert.throws(() => run('domain', 'not a URL'));
});

test('unix seconds, milliseconds, RGB, HSL and HEX conversion', () => {
  assert.equal(run('timestamp', '1704067200'), run('timestamp', '1704067200000'));
  assert.match(run('timestamp', '1704067200123'), /本地.*\nUTC.*2024-01-01T00:00:00.123Z/);
  assert.throws(() => run('timestamp', '2024-01-01'));
  for (const input of ['#0f0', 'rgb(0,255,0)', 'hsl(120, 100%, 50%)']) {
    assert.equal(run('color', input), '#00FF00\nrgb(0, 255, 0)\nhsl(120, 100%, 50%)');
  }
  assert.match(run('color', '#808080'), /hsl\(0, 0%, 50\.2%\)/);
  assert.match(run('color', 'hsl(-60,100%,50%)'), /^#FF00FF/);
  for (const bad of ['#xx0', 'rgb(256,0,0)', 'hsl(123,101%,0%)']) assert.throws(() => run('color', bad));
});

test('file paths, code fences and terminal newline preservation', () => {
  const paths = 'C:\\work\\x.tar.gz\n/tmp/y.md';
  assert.equal(run('filename', paths), 'x.tar.gz\ny.md');
  assert.equal(run('parent', paths), 'C:\\work\n/tmp');
  assert.equal(run('extension', paths), '.gz\n.md');
  assert.equal(run('extension', '/tmp/.gitignore'), '');
  assert.equal(run('filename', 'file:///C:/Users/Hello%20World.txt'), 'Hello World.txt');
  assert.equal(run('parent', 'file:///tmp/a.txt'), '/tmp');
  const fence = '\x60\x60\x60';
  assert.equal(run('code', '  ' + fence + '\r\n'), fence + '\x60\r\n  ' + fence + '\r\n' + fence + '\x60');
});

test('every registered action rejects non-text input and has an explicit empty behavior', () => {
  const errors = new Set(['table', 'json-check', 'json-minify', 'json-pretty', 'domain', 'url-clean', 'otp', 'links', 'emails', 'color', 'timestamp']);
  const nonEmpty = new Map([['stats', '字符数：0\n行数：0\n中文字符：0\n英文单词：0'], ['code', '\x60\x60\x60\n\n\x60\x60\x60']]);
  for (const { id } of textActions('sample', false)) {
    assert.throws(() => run(id, null), /文本条目/);
    if (errors.has(id)) assert.throws(() => run(id, ''));
    else assert.equal(run(id, '', '--'), nonEmpty.get(id) ?? '', id);
  }
});
