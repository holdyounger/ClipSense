'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const main = process.env.CS_TEST_DIST_MAIN || path.resolve(__dirname, '../dist/main');

function fixture(t, platform = 'win32') {
  let seq = 1, text = '', picture = null;
  const image = url => ({
    isEmpty: () => !url.endsWith('YQ=='), getSize: () => ({ width: 1, height: 1 }),
    toDataURL: () => url, toPNG: () => Buffer.from(url),
  });
  const clipboard = {
    availableFormats: () => picture ? ['image/png'] : ['text/plain'],
    writeText(value) { text = value; picture = null; seq++; },
    writeImage(value) { picture = value; text = ''; seq++; },
    readText: () => text, readImage: () => picture,
  };
  const orig = Module._load;
  const desc = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform });
  Module._load = function (id, ...args) {
    if (id === 'electron') return { clipboard, nativeImage: { createFromDataURL: image } };
    if (id === 'koffi') return { load: () => ({ func: () => () => seq }) };
    return orig.call(this, id, ...args);
  };
  t.after(() => {
    Module._load = orig;
    Object.defineProperty(process, 'platform', desc);
  });
  const file = require.resolve(path.join(main, 'clipboard-monitor'));
  delete require.cache[file];
  const Monitor = require(file);
  return { m: new Monitor(), clipboard };
}

test('快捷回写保留原文及计数，不漏掉紧随的同内容外部复制', t => {
  const { m, clipboard } = fixture(t);
  clipboard.writeText('source');
  const source = m.tick().item;
  const before = structuredClone(source);
  const text = '  \tx\u3000 \r\n  y\u00a0 ';
  assert.equal(m.writeActionResult({ text }), true);
  assert.equal(clipboard.readText(), text);
  assert.equal(m.tick().changed, false);
  assert.deepEqual(m.getHistory(), [before]);
  clipboard.writeText(text);
  assert.equal(m.tick().item.text, text);
});

test('无序号时仅排除当前结果图片，外部复制立即入库', t => {
  const { m, clipboard } = fixture(t, 'linux');
  assert.equal(m.writeActionResult({ image: 'data:image/png;base64,YQ==' }), true);
  assert.equal(m.tick().changed, false);
  clipboard.writeText('external');
  assert.equal(m.tick().item.text, 'external');
});

test('macOS changeCount 变化时重新收录同内容的外部复制', t => {
  const { m, clipboard } = fixture(t, 'darwin');
  assert.equal(m.writeActionResult({ text: 'A' }), true);
  assert.equal(m.tick().changed, false);
  clipboard.writeText('A');
  assert.equal(m.tick().item.text, 'A');
});

test('写入后短暂无法读取时，不注入也不在下次轮询归档结果', t => {
  const { m, clipboard } = fixture(t);
  const read = clipboard.readText;
  clipboard.readText = () => { throw new Error('busy'); };
  assert.equal(m.writeActionResult({ text: 'temporary' }), false);
  clipboard.readText = read;
  assert.equal(m.tick().changed, false);
  clipboard.writeText('external');
  assert.equal(m.tick().item.text, 'external');
});

test('拒绝混合结果、损坏图片与失败回写，外部抢写不得被吞', t => {
  const { m, clipboard } = fixture(t);
  clipboard.writeText('original');
  assert.equal(m.writeActionResult({ text: 'a', image: 'bad' }), false);
  assert.equal(m.writeActionResult({ image: 'data:image/png;base64,WA==' }), false);
  assert.equal(clipboard.readText(), 'original');
  const write = clipboard.writeText;
  clipboard.writeText = () => { throw new Error('busy'); };
  assert.equal(m.writeActionResult({ text: 'a' }), false);
  clipboard.writeText = value => { write(value); write('other'); };
  assert.equal(m.writeActionResult({ text: 'a' }), false);
  assert.equal(m.tick().item.text, 'other');
});
