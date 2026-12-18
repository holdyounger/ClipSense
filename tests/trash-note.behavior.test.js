'use strict';
/**
 * @file trash-note.behavior.test.js
 * @brief 回收站 + 备注行为直测（2026-12-16 手边面板配套）
 *
 * 覆盖：
 *   - remove 软删除：条目移出主历史、打 trashedAt、进回收站，去重集合重建
 *   - restoreTrash：回收站条目恢复到主历史头部、清 trashedAt、重建去重
 *   - purgeTrash / clearTrash：永久删除与清空
 *   - setNote：备注写入/清除（空串/null），长度截断，主历史与回收站均可改
 *   - LRU 裁剪：超上限的普通条目被裁时进回收站，置顶/待办豁免
 *   - loadFromStorage：回收站加载 + 30 天过期清理
 *
 * 方式：electron 桩（Module._load 钩子）+ 真执行 dist/main/clipboard-monitor.js。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const Module = require('node:module');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist', 'main', 'clipboard-monitor.js');
if (!fs.existsSync(DIST)) throw new Error('dist/main/clipboard-monitor.js 不存在——先跑 tsc');

const electronStub = {
  clipboard: {
    availableFormats: () => [], readText: () => '', readHTML: () => '', readImage: () => null,
    readBuffer: () => Buffer.alloc(0), writeText: () => {}, writeHTML: () => {},
    writeImage: () => {}, writeBuffer: () => {},
  },
  nativeImage: { createFromDataURL: () => ({ isEmpty: () => true }) },
};
const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'electron') return electronStub;
  if (request === 'koffi') return null;
  return origLoad.call(this, request, ...rest);
};
const ClipboardMonitor = require(DIST);
const TRASH_LIMIT = ClipboardMonitor.TRASH_LIMIT;

function mk(opts = {}) {
  const trashSaves = [];
  const storage = {
    load: () => opts.loadItems || [],
    save: () => {},
    loadTrash: () => opts.loadTrash || [],
    saveTrash: (t) => { trashSaves.push(t.map((x) => ({ ...x }))); },
    getTagSchemaVersion: () => 2,
    setTagSchemaVersion: () => {},
  };
  const m = new ClipboardMonitor({ intervalMs: 999999, maxHistory: opts.maxHistory || 100, storage });
  m._lastClipSeq = -1;
  return { m, trashSaves, storage };
}
function item(id, extra = {}) {
  return { id, type: 'text', text: '内容-' + id, timestamp: Date.now(), count: 1, ...extra };
}

describe('回收站（2026-12-16）', () => {
  test('remove：软删除进回收站，主历史移除，打 trashedAt', () => {
    const { m } = mk();
    m.history = [item('a'), item('b'), item('c')];
    m._rebuildSeenHashes();
    m.remove('b');
    assert.deepEqual(m.history.map((i) => i.id), ['a', 'c']);
    assert.equal(m.trash.length, 1);
    assert.equal(m.trash[0].id, 'b');
    assert.equal(typeof m.trash[0].trashedAt, 'number');
    assert.equal(m.trash[0].trashedAt > 0, true);
  });

  test('restoreTrash：恢复到主历史头部、清 trashedAt，回收站移除', () => {
    const { m } = mk();
    m.history = [item('a')];
    m.trash = [{ ...item('b'), trashedAt: Date.now() }];
    const ok = m.restoreTrash('b');
    assert.equal(ok, true);
    assert.deepEqual(m.history.map((i) => i.id), ['b', 'a']);
    assert.equal(m.history[0].trashedAt, undefined);
    assert.equal(m.trash.length, 0);
    assert.equal(m.restoreTrash('nonexistent'), false);
  });

  test('purgeTrash / clearTrash：永久删除与清空', () => {
    const { m } = mk();
    m.trash = [{ ...item('a'), trashedAt: 1 }, { ...item('b'), trashedAt: 2 }];
    assert.equal(m.purgeTrash('a'), true);
    assert.equal(m.purgeTrash('a'), false);
    assert.deepEqual(m.trash.map((i) => i.id), ['b']);
    assert.equal(m.clearTrash(), 1);
    assert.equal(m.trash.length, 0);
  });

  test('LRU 裁剪：被裁普通条目进回收站，置顶/待办豁免', () => {
    const { m } = mk({ maxHistory: 2 });
    // 历史新→旧：a(置顶), b(普通), c(普通，最旧应被裁)
    m.history = [
      item('a', { pinned: true }),
      item('b'),
      item('c'),
    ];
    m.history = m._trimHistoryWithTrash();
    assert.deepEqual(m.history.map((i) => i.id), ['a', 'b']);
    assert.equal(m.trash.length, 1);
    assert.equal(m.trash[0].id, 'c');
    assert.equal(typeof m.trash[0].trashedAt, 'number');
  });

  test('LRU 裁剪：待办条目豁免，不进回收站', () => {
    const { m } = mk({ maxHistory: 2 });
    m.history = [
      item('a', { todo: { title: 'x' } }),
      item('b'),
      item('c'),
    ];
    m.history = m._trimHistoryWithTrash();
    assert.equal(m.history.some((i) => i.id === 'a'), true);
    assert.equal(m.trash.some((i) => i.id === 'a'), false);
  });

  test('回收站容量上限：超出淘汰最旧，保留最新', () => {
    const { m } = mk();
    const many = Array.from({ length: 8 }, (_, i) => item('x' + i));
    m._trashItems(many);
    // 新增一批，总数 > TRASH_LIMIT 时截断
    const more = Array.from({ length: TRASH_LIMIT - 5 }, (_, i) => item('y' + i));
    m._trashItems(more);
    assert.equal(m.trash.length, TRASH_LIMIT);
    assert.equal(m.trash[0].id.startsWith('y'), true, '最新一批在前');
  });

  test('loadFromStorage：30 天过期条目被清理', () => {
    const now = Date.now();
    const fresh = { ...item('fresh'), trashedAt: now - 1000 };
    const stale = { ...item('stale'), trashedAt: now - 31 * 24 * 3600 * 1000 };
    const { m, trashSaves } = mk({ loadTrash: [stale, fresh] });
    m.loadFromStorage();
    assert.deepEqual(m.trash.map((i) => i.id), ['fresh']);
    assert.equal(trashSaves.length, 1, '清理后回写一次落盘');
  });
});

describe('备注（2026-12-16）', () => {
  test('setNote：写入 / 清除 / 截断，主历史与回收站均可改', () => {
    const { m } = mk();
    m.history = [item('a')];
    m.trash = [{ ...item('b'), trashedAt: 1 }];
    assert.equal(m.setNote('a', '工作邮箱'), true);
    assert.equal(m.history[0].note, '工作邮箱');
    assert.equal(m.setNote('b', '回收站备注'), true);
    assert.equal(m.trash[0].note, '回收站备注');
    assert.equal(m.setNote('a', ''), true);
    assert.equal(m.history[0].note, undefined, '空串清除');
    assert.equal(m.setNote('b', null), true);
    assert.equal(m.trash[0].note, undefined, 'null 清除');
    assert.equal(m.setNote('a', 'x'.repeat(600)), true);
    assert.equal(m.history[0].note.length, 500, '截断到 500 字');
    assert.equal(m.setNote('nonexistent', 'x'), false);
  });

  test('restoreTrash：恢复时保留备注', () => {
    const { m } = mk();
    m.history = [];
    m.trash = [{ ...item('b'), note: '重要', trashedAt: 1 }];
    m.restoreTrash('b');
    assert.equal(m.history[0].note, '重要');
    assert.equal(m.history[0].trashedAt, undefined);
  });
});
