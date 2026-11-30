/**
 * history-undo.test.js - 可撤销清空 / 延迟删除（2026-11-30）
 *
 * 覆盖：
 *   ① ClipboardMonitor 真执行：clear 进入 60s 撤销窗口，磁盘不提前丢数据；
 *      undo 恢复快照并保留清空后新条目；finalize / 超时后真正落空。
 *   ② 主进程 + 托盘渲染静态守卫：撤销入口只在窗口内可见，退出路径落实清空。
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const Module = require('node:module');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

// monitor 顶部 require('electron')：node:test 无 electron，用最小桩注入
const electronStub = {
  clipboard: {
    availableFormats: () => [],
    readText: () => '',
    writeText: () => {},
    readImage: () => ({ isEmpty: () => true }),
    writeImage: () => {},
    writeBuffer: () => {},
    readBuffer: () => Buffer.alloc(0),
    readHTML: () => '',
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
const distPath = path.join(ROOT, 'dist', 'main', 'clipboard-monitor.js');
if (!fs.existsSync(distPath)) throw new Error('先跑 npm run build:ts');
const ClipboardMonitor = require(distPath);
Module._load = origLoad;

function makeMonitor() {
  const saved = [];
  const storage = { load: () => [], save: (history) => saved.push(history.slice()) };
  const monitor = new ClipboardMonitor({ intervalMs: 100, maxHistory: 100, storage });
  return { monitor, saved };
}

function pushText(monitor, text) {
  // 绕开 Win32 剪贴板序号快速路径的测试环境噪声，强制走内容 hash 分支
  monitor._lastClipSeq = -1;
  monitor._lastHash = null;
  electronStub.clipboard.readText = () => text;
  electronStub.clipboard.availableFormats = () => ['text/plain'];
  return monitor.tick();
}

describe('ClipboardMonitor 可撤销清空（真执行）', () => {
  test('clear 进入撤销窗口：内存清空但磁盘仍保留旧数据', () => {
    const { monitor, saved } = makeMonitor();
    pushText(monitor, 'old-1');
    pushText(monitor, 'old-2');
    const before = monitor.getHistory().map((i) => i.id).sort();
    assert.strictEqual(before.length, 2);

    monitor.clear();
    assert.strictEqual(monitor.getHistory().length, 0, '界面上已清空');
    assert.strictEqual(monitor.canUndoClear(), true, '应出现撤销入口');
    monitor.flushSync();
    assert.deepStrictEqual(saved[saved.length - 1].map((i) => i.id).sort(), before,
      '撤销窗口内落盘仍写旧数据，不能提前删图片/历史');
    monitor.finalizeClear(); // 收掉测试定时器，避免拖住 60s 窗口
  });

  test('undoClear 恢复快照并保留清空后新复制的条目', () => {
    const { monitor, saved } = makeMonitor();
    pushText(monitor, 'old-1');
    const oldId = monitor.getHistory()[0].id;
    monitor.clear();
    pushText(monitor, 'new-after-clear');
    const newId = monitor.getHistory()[0].id;

    assert.strictEqual(monitor.undoClear(), true);
    assert.strictEqual(monitor.canUndoClear(), false, '撤销后入口消失');
    const ids = monitor.getHistory().map((i) => i.id);
    assert.deepStrictEqual(ids.slice().sort(), [oldId, newId].sort(), '旧+新都要在');
    assert.strictEqual(new Set(ids).size, ids.length, '按 id 去重');
    assert.ok(monitor.getHistory().some((i) => i.text === 'old-1'));
    assert.ok(monitor.getHistory().some((i) => i.text === 'new-after-clear'));
    monitor.flushSync();
    assert.deepStrictEqual(saved[saved.length - 1].map((i) => i.id).sort(), ids.slice().sort());
  });

  test('finalizeClear 后真正落空；重复撤销/最终化安全', () => {
    const { monitor, saved } = makeMonitor();
    pushText(monitor, 'old-1');
    monitor.clear();
    monitor.finalizeClear();
    assert.strictEqual(monitor.canUndoClear(), false);
    assert.strictEqual(monitor.undoClear(), false, '最终化后不能再撤销');
    monitor.flushSync();
    assert.deepStrictEqual(saved[saved.length - 1], [], '落盘为空，storage 才会清孤儿图片');
    monitor.finalizeClear(); // 幂等
  });

  test('超时自动最终化', async () => {
    const { monitor, saved } = makeMonitor();
    pushText(monitor, 'old-1');
    monitor._clearUndoMs = 20;
    monitor.clear();
    assert.strictEqual(monitor.canUndoClear(), true);
    await new Promise((r) => setTimeout(r, 80));
    assert.strictEqual(monitor.canUndoClear(), false, '超时后撤销入口应消失');
    monitor.flushSync();
    assert.deepStrictEqual(saved[saved.length - 1], []);
  });
});

describe('撤销清空接线（静态守卫）', () => {
  test('托盘模板提供撤销入口，且只在可撤销时可见', () => {
    const src = read('src/main/index.ts');
    assert.match(src, /label: '撤销清空'/);
    assert.match(src, /visible: this\.monitor\.canUndoClear\(\)/);
    assert.match(src, /click: \(\) => this\._undoClear\(\)/);
    assert.match(src, /_undoClear\(\): void \{[\s\S]{0,200}this\.monitor\.undoClear\(\)/);
  });

  test('退出路径落实清空，不让撤销窗口跨重启复活数据', () => {
    const src = read('src/main/index.ts');
    assert.match(src, /spikeApp\.monitor\.finalizeClear\(\); \/\/ 退出即落实清空/);
    assert.match(src, /pet:quit'[\s\S]{0,160}spikeApp\.monitor\.finalizeClear\(\); spikeApp\.monitor\.flushSync\(\)/);
    assert.match(src, /label: '退出', click: \(\) => \{ this\.monitor\.finalizeClear\(\); this\.monitor\.flushSync\(\); app\.exit\(0\); \}/);
  });

  test('渲染层把撤销项归入系统组', () => {
    const html = read('src/renderer/tray-menu.html');
    assert.match(html, /'清空历史', '撤销清空'/);
  });
});
