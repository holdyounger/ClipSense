/**
 * tag-meta-source.contract.test.js - 标签来源元数据（2026-12-02 标签适配 P0）
 *
 * 覆盖：规则标签入库标 rule、语义合并幂等且规则优先、分数记录、
 *       总开关/单项关闭时 semantic 来源精确回退、无 meta 旧数据保守处理。
 * 直接 require dist/main/clipboard-monitor.js（与生产同一份编译产物）。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const electronStub = {
  nativeImage: {
    createFromDataURL: () => ({ isEmpty: () => true, getSize: () => ({ width: 0, height: 0 }) }),
  },
  ipcMain: { on() {}, handle() {} },
};
const originalRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  return id === 'electron' ? electronStub : originalRequire.apply(this, arguments);
};
const ClipboardMonitor = require(path.join(ROOT, 'dist/main/clipboard-monitor.js'));

function makeMonitor(items = []) {
  const m = new ClipboardMonitor({});
  m.history = items;
  m._persist = () => {};
  return m;
}

function item(tags, tagMeta) {
  const base = { id: Math.random().toString(36).slice(2), type: 'text', text: '明天中午提醒我去洗牙' };
  if (tags !== undefined) base.tags = tags;
  if (tagMeta !== undefined) base.tagMeta = tagMeta;
  return base;
}

describe('入库：规则标签来源标记', () => {
  test('规则命中的标签写入 tagMeta.source=rule', () => {
    const m = makeMonitor();
    const built = m._buildItem({ kind: 'text', text: 'https://example.com 联系 a@b.com' });
    assert.ok(built.tags && built.tags.length > 0, '规则应命中标签');
    assert.ok(built.tagMeta, '须写入 tagMeta');
    for (const t of built.tags) assert.strictEqual(built.tagMeta[t].source, 'rule', `${t} 应为 rule 来源`);
  });
});

describe('语义合并：幂等、规则优先、分数记录', () => {
  test('语义标签写入 tagMeta.score，且不覆盖 rule 来源标签', () => {
    const m = makeMonitor([item(['link', 'todo'], { link: { source: 'rule' }, todo: { source: 'rule' } })]);
    const id = m.history[0].id;
    assert.strictEqual(m.applySemanticResult(id, ['meeting'], 48, { meeting: 62 }), true);
    const it = m.history[0];
    assert.deepStrictEqual(it.tags, ['link', 'todo', 'meeting']);
    assert.strictEqual(it.tagMeta.link.source, 'rule', '规则标签不得被语义覆盖');
    assert.strictEqual(it.tagMeta.todo.source, 'rule');
    assert.strictEqual(it.tagMeta.meeting.source, 'semantic');
    assert.strictEqual(it.tagMeta.meeting.score, 62);
    assert.strictEqual(it.semanticScore, 48);
  });

  test('重复合并同一 id 不累积：旧 semantic 标签被新结果替换', () => {
    const m = makeMonitor([item(['link'], { link: { source: 'rule' } })]);
    const id = m.history[0].id;
    m.applySemanticResult(id, ['meeting'], 48, { meeting: 70 });
    m.applySemanticResult(id, ['todo'], 55, { todo: 55 });
    assert.deepStrictEqual(m.history[0].tags, ['link', 'todo'], '旧 meeting 须被剔除');
    assert.strictEqual(m.history[0].tagMeta.meeting, undefined);
    assert.strictEqual(m.history[0].tagMeta.todo.score, 55);
  });

  test('无 tagMeta 的旧数据一律按 rule 处理，不被丢弃', () => {
    const m = makeMonitor([item(['link', 'todo'])]);
    const id = m.history[0].id;
    m.applySemanticResult(id, ['meeting'], 48, {});
    assert.deepStrictEqual(m.history[0].tags, ['link', 'todo', 'meeting']);
    assert.strictEqual(m.history[0].tagMeta.link.source, 'rule');
  });

  test('条目已被删除时静默返回 false', () => {
    const m = makeMonitor([]);
    assert.strictEqual(m.applySemanticResult('missing', ['meeting'], 48), false);
  });
});

describe('开关回退：semantic 来源精确清除', () => {
  test('标签总开关关闭只清 semantic 标签，保留 Todo 打分（2026-12-02 解耦）', () => {
    const m = makeMonitor([item(['link', 'meeting', 'todo'], {
      link: { source: 'rule' },
      meeting: { source: 'semantic', score: 62 },
      todo: { source: 'semantic', score: 55 },
    })]);
    m.history[0].semanticScore = 55;
    assert.strictEqual(m.clearSemanticTags(), 1);
    const it = m.history[0];
    assert.deepStrictEqual(it.tags, ['link']);
    assert.deepStrictEqual(it.tagMeta, { link: { source: 'rule' } });
    assert.strictEqual(it.semanticScore, 55, '标签开关不得误删 Todo 打分');
  });

  test('单项关闭只清该标签，其他 semantic 标签保留', () => {
    const m = makeMonitor([item(['meeting', 'todo'], {
      meeting: { source: 'semantic', score: 62 },
      todo: { source: 'semantic', score: 55 },
    })]);
    assert.strictEqual(m.clearSemanticTags(['meeting']), 1);
    assert.deepStrictEqual(m.history[0].tags, ['todo']);
    assert.strictEqual(m.history[0].tagMeta.todo.source, 'semantic');
  });

  test('无 semantic 标签时零改动', () => {
    const m = makeMonitor([item(['link'], { link: { source: 'rule' } })]);
    assert.strictEqual(m.clearSemanticTags(), 0);
    assert.deepStrictEqual(m.history[0].tags, ['link']);
  });

  test('单项关闭清标签时同样保留 Todo 打分', () => {
    const m = makeMonitor([item(['meeting', 'todo'], {
      meeting: { source: 'semantic', score: 62 },
      todo: { source: 'semantic', score: 55 },
    })]);
    m.history[0].semanticScore = 55;
    m.clearSemanticTags(['meeting']);
    assert.strictEqual(m.history[0].semanticScore, 55);
  });
});

describe('AI 语义识别独立开关：整体清理', () => {
  test('clearSemanticResults 同时清 semantic 标签与 Todo 打分，保留 rule', () => {
    const m = makeMonitor([item(['link', 'meeting'], {
      link: { source: 'rule' },
      meeting: { source: 'semantic', score: 62 },
    })]);
    m.history[0].semanticScore = 48;
    assert.strictEqual(m.clearSemanticResults(), 1);
    const it = m.history[0];
    assert.deepStrictEqual(it.tags, ['link']);
    assert.deepStrictEqual(it.tagMeta, { link: { source: 'rule' } });
    assert.strictEqual(it.semanticScore, undefined);
  });

  test('纯规则条目零改动', () => {
    const m = makeMonitor([item(['link'], { link: { source: 'rule' } })]);
    m.history[0].semanticScore = 0;
    assert.strictEqual(m.clearSemanticResults(), 1, 'semanticScore 字段本身也须清');
    assert.strictEqual(m.history[0].semanticScore, undefined);
    assert.deepStrictEqual(m.history[0].tags, ['link']);
    assert.strictEqual(m.clearSemanticResults(), 0, '二次调用幂等');
  });
});
