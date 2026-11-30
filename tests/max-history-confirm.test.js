/**
 * max-history-confirm.test.js - 历史上限调小保护（2026-11-30）
 *
 * 覆盖：
 *   ① ClipboardMonitor.setMaxHistory 真执行：用 trimWithPinned 裁剪，
 *      固定（置顶）条目受 PIN_LIMIT 保护，不被裸 slice 误删；
 *   ② 主进程静态守卫：调小选项下发 confirm，序列化透传 + 令牌兜底。
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const Module = require('node:module');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const electronStub = {
  clipboard: {
    availableFormats: () => [], readText: () => '', writeText: () => {},
    readImage: () => ({ isEmpty: () => true }), writeImage: () => {},
    writeBuffer: () => {}, readBuffer: () => Buffer.alloc(0), readHTML: () => '',
  },
  nativeImage: {
    createFromDataURL: () => ({
      isEmpty: () => true, getSize: () => ({ width: 0, height: 0 }),
      toDataURL: () => '', toPNG: () => Buffer.alloc(0),
    }),
  },
};
const stubModule = new Module('test-electron-stub', null);
stubModule.filename = path.join(ROOT, 'test-electron-stub.js');
stubModule.paths = Module._nodeModulePaths(ROOT);
stubModule.exports = electronStub;
const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'electron') return electronStub;
  return origLoad.call(this, request, ...rest);
};
const ClipboardMonitor = require(path.join(ROOT, 'dist', 'main', 'clipboard-monitor.js'));
Module._load = origLoad;

function pushText(monitor, text) {
  monitor._lastClipSeq = -1;
  monitor._lastHash = null;
  electronStub.clipboard.readText = () => text;
  electronStub.clipboard.availableFormats = () => ['text/plain'];
  return monitor.tick();
}

describe('setMaxHistory 固定项保护（真执行）', () => {
  test('调小上限：置顶条目保留，普通条目按新上限裁剪', () => {
    const saved = [];
    const storage = { load: () => [], save: (h) => saved.push(h.slice()) };
    const monitor = new ClipboardMonitor({ intervalMs: 100, maxHistory: 100, storage });
    // 12 条普通 + 1 条置顶
    for (let i = 0; i < 12; i++) pushText(monitor, 'plain-' + i);
    const pinnedId = monitor.getHistory()[0].id;
    const pinResult = monitor.togglePin(pinnedId);
    assert.strictEqual(pinResult.ok, true, '应能置顶');
    const beforeCount = monitor.getHistory().length;
    assert.ok(beforeCount >= 5, '应先攒够多于新上限的条目');

    monitor.setMaxHistory(5); // 调小到 5
    const ids = monitor.getHistory().map((i) => i.id);
    assert.ok(ids.includes(pinnedId), '置顶项必须保留（裸 slice 会误删）');
    assert.ok(ids.length <= 6, '总体应被裁剪到新上限附近（含受保护置顶项）');
    monitor.finalizeClear();
  });

  test('调大上限不裁剪：条目数不变', () => {
    const storage = { load: () => [], save: () => {} };
    const monitor = new ClipboardMonitor({ intervalMs: 100, maxHistory: 5, storage });
    for (let i = 0; i < 3; i++) pushText(monitor, 'x-' + i);
    const before = monitor.getHistory().length;
    monitor.setMaxHistory(500);
    assert.strictEqual(monitor.getHistory().length, before, '调大不应丢条目');
  });
});

describe('历史上限确认接线（静态守卫）', () => {
  test('_buildMaxHistorySubmenu 给调小选项下发 confirm，调大与当前值不确认', () => {
    const src = read('src/main/index.ts');
    assert.match(src, /if \(opt < current\)/, '只有调小才要求确认');
    const block = src.slice(src.indexOf('if (opt < current)'), src.indexOf('if (opt < current)') + 500);
    assert.match(block, /node\.confirm = \{/, '调小项应带 confirm 配置');
    assert.match(block, /永久裁剪/, '文案应说明不可恢复');
    assert.match(block, /置顶项最多保留 10 条/, '文案应说明置顶保护');
  });

  test('序列化通用透传 it.confirm 并登记令牌白名单', () => {
    const src = read('src/main/index.ts');
    assert.match(src, /it\.label === '退出'[\s\S]{0,700}else if \(it\.confirm && typeof it\.confirm === 'object'\)/,
      '退出之后应有通用 confirm 透传分支');
    const dist = read('dist/main/index.js');
    assert.match(dist, /永久裁剪/, 'dist 应含历史上限确认文案');
  });
});
