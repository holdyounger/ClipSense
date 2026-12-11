'use strict';

/**
 * @file quick-access.contract.test.js - 头部直达按钮组 + 徽标入口语义（2026-12-07）
 *
 * 背景（unslop 质疑，小M 2026-12-07 17:35）：原先只有图片一个直达按钮，时间/置顶
 * 藏在浮层里（交互层级不对称）；且无筛选时徽标显示「全部」，无法代表时间/置顶维度（语义含糊）。
 *
 * 修正（2026-12-07 交互层级修正）：
 *   ① #typeQuickImage 单按钮扩展为 图片/文件/置顶 三按钮组（.type-quick-group），
 *      各自与浮层对应 chip 同态双视图；点亮的直达再点一次 = 取消回「全部」。
 *   ② 徽标无筛选显示「筛选」（入口语义），有筛选维持「类型 · 时间 · 置顶 · 标签」分段。
 *
 * DOM 桩 harness 与 tests/type-filter.dom.test.js 同源（最小 document/window 桩 +
 * new Function 加载 dist/renderer/*.js，直接驱动真实渲染代码，不改写源码）。
 *
 * 红灯纪律：修正落地前，用例在第一个功能断言处独立失败
 *（「直达按钮未同步」「徽标仍显示全部」等 ERR_ASSERTION），不是整文件崩溃。
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

// ==================== 静态契约：index.html / i18n 结构（2026-12-07 交互层级修正） ====================

describe('静态契约：直达按钮组结构（2026-12-07）', () => {
  const html = fs.readFileSync(path.join(ROOT, 'src/renderer/index.html'), 'utf8');
  const i18nSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/i18n.ts'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/main.css'), 'utf8');

  test('QA-C1 三按钮齐全且各有 aria-pressed + title', () => {
    for (const id of ['typeQuickImage', 'typeQuickFile', 'typeQuickPinned']) {
      const i = html.indexOf(`id="${id}"`);
      assert.ok(i > 0, `#${id} 存在`);
      const tag = html.slice(html.lastIndexOf('<', i), html.indexOf('>', i) + 1);
      assert.match(tag, /^<button\b/, `#${id} 必须是 <button>`);
      assert.match(tag, /type="button"/, `#${id} 显式 type=button`);
      assert.match(tag, /aria-pressed=/, `#${id} 带 aria-pressed（切换态语义）`);
      assert.match(tag, /title=/, `#${id} 带 title（可访问名称，由 i18n 接管）`);
    }
  });

  test('QA-C2 三按钮在 .type-quick-group 容器内，容器位于 filterTrigger 之前', () => {
    const iGroup = html.indexOf('id="typeQuickGroup"');
    const iImage = html.indexOf('id="typeQuickImage"');
    const iFile = html.indexOf('id="typeQuickFile"');
    const iPinned = html.indexOf('id="typeQuickPinned"');
    const iFilter = html.indexOf('id="filterTrigger"');
    assert.ok(iGroup > 0, '#typeQuickGroup 容器存在');
    assert.ok(iGroup < iImage && iImage < iFile && iFile < iPinned && iPinned < iFilter,
      '源顺序应为 typeQuickGroup → 三按钮 → filterTrigger（TF-C1 锚点不破坏）');
  });

  test('QA-C3 i18n 新 key 中英齐全（R12 同口径）', () => {
    for (const key of ['quickFile', 'quickPinned', 'filterEntry']) {
      const re = new RegExp(`\\b${key}\\s*:`, 'g');
      const hits = i18nSrc.match(re) || [];
      assert.ok(hits.length >= 2, `key "${key}" 应在 zh 与 en 字典各出现一次（实际 ${hits.length} 次）`);
    }
  });

  test('QA-C4 CSS：组容器存在，搜索展开让位规则落在组容器上（4px 网格间距）', () => {
    assert.match(cssSrc, /\.cmd-row \.type-quick-group\s*\{[^}]*gap:\s*4px/, '组容器 gap 4px');
    assert.match(cssSrc, /\.cmd-row\.search-expanded \.type-quick-group\s*\{\s*display:\s*none/,
      '搜索展开时整组让位（继承单按钮时代语义）');
  });
});

// ==================== DOM 桩 harness（与 type-filter.dom.test.js 同源） ====================

const RENDERER_DIR = path.join(__dirname, '..', 'dist', 'renderer');
// 与 type-filter.dom.test.js 同序：spring-anim / header-hover-ui / entry-anim 必须先于 main.js
const SOURCES = ['i18n.js', 'renderer.js', 'spring-anim.js', 'header-hover-ui.js', 'entry-anim.js', 'dock-anim.js', 'main.js']
  .map(f => fs.readFileSync(path.join(RENDERER_DIR, f), 'utf8'))
  .join('\n;\n');

function makeClassList(el) {
  const read = () => new Set(String(el.className || '').split(/\s+/).filter(Boolean));
  const write = (set) => { el.className = [...set].join(' '); };
  return {
    add(...cs) { const s = read(); cs.forEach(c => s.add(c)); write(s); },
    remove(...cs) { const s = read(); cs.forEach(c => s.delete(c)); write(s); },
    toggle(c, force) {
      const s = read();
      const has = s.has(c);
      const target = force === undefined ? !has : !!force;
      if (target) s.add(c); else s.delete(c);
      write(s);
      return target;
    },
    contains(c) { return read().has(c); },
  };
}

function makeElement(tagName, docRef) {
  const el = {
    tagName: String(tagName || 'div').toUpperCase(),
    children: [],
    parentNode: null,
    className: '',
    id: '',
    textContent: '',
    title: '',
    type: '',
    value: '',
    placeholder: '',
    hidden: false,
    scrollTop: 0,
    style: {},
    dataset: {},
    isConnected: true,
    listeners: {},
    _innerHTML: '',
    _selection: null,
    _attrs: {},
  };
  el.classList = makeClassList(el);
  el.addEventListener = (type, fn) => { (el.listeners[type] = el.listeners[type] || []).push(fn); };
  el.removeEventListener = () => {};
  el.dispatch = (type, evt) => {
    const base = { target: el, currentTarget: el, stopPropagation() {}, preventDefault() {} };
    for (const fn of (el.listeners[type] || [])) fn(Object.assign(base, evt || {}));
  };
  el.appendChild = (child) => { child.parentNode = el; el.children.push(child); return child; };
  el.closest = (sel) => {
    if (typeof sel !== 'string') return null;
    const match = (n) => {
      if (!n) return false;
      if (sel.startsWith('.')) return String(n.className || '').split(/\s+/).includes(sel.slice(1));
      if (sel.startsWith('#')) return n.id === sel.slice(1);
      return n.tagName === sel.toUpperCase();
    };
    let node = el;
    while (node) {
      if (match(node)) return node;
      node = node.parentNode;
    }
    return null;
  };
  el.contains = (node) => { let n = node; while (n) { if (n === el) return true; n = n.parentNode; } return false; };
  el.querySelector = (sel) => {
    if (typeof sel !== 'string' || !sel.startsWith('.')) return null;
    const cls = sel.slice(1);
    const walk = (node) => {
      for (const c of node.children) {
        if (String(c.className || '').split(/\s+/).includes(cls)) return c;
        const found = walk(c);
        if (found) return found;
      }
      return null;
    };
    return walk(el);
  };
  el.querySelectorAll = () => [];
  el.setAttribute = (k, v) => {
    el._attrs[k] = String(v);
    if (k === 'title') el.title = v;
  };
  el.getAttribute = (k) => (Object.prototype.hasOwnProperty.call(el._attrs, k) ? el._attrs[k] : null);
  el.hasAttribute = (k) => Object.prototype.hasOwnProperty.call(el._attrs, k);
  el.removeAttribute = (k) => { delete el._attrs[k]; };
  el.focus = () => {};
  el.blur = () => {};
  el.setSelectionRange = (start, end) => { el._selection = [start, end]; };
  el.scrollTo = () => {};
  el.remove = () => {};
  Object.defineProperty(el, 'innerHTML', {
    get() { return el._innerHTML; },
    set(v) {
      el._innerHTML = String(v);
      if (!el._innerHTML) el.children.length = 0;
    },
  });
  return el;
}

function makeDocument() {
  const registry = new Map();
  const doc = {
    visibilityState: 'visible',
    activeElement: null,
    listeners: {},
    body: null,
    createElement: (tag) => makeElement(tag, doc),
    getElementById(id) {
      if (!registry.has(id)) {
        const el = makeElement('div', doc);
        el.id = id;
        registry.set(id, el);
      }
      return registry.get(id);
    },
    addEventListener(type, fn) { (doc.listeners[type] = doc.listeners[type] || []).push(fn); },
    removeEventListener() {},
    querySelectorAll: () => [],
    dispatch(type, evt) {
      const base = { target: doc.body, stopPropagation() {}, preventDefault() {} };
      for (const fn of (doc.listeners[type] || [])) fn(Object.assign(base, evt || {}));
    },
  };
  doc.body = makeElement('body', doc);
  return doc;
}

function makeWindow() {
  const handlers = {};
  const win = {
    _handlers: handlers,
    _history: [],
    clipboardAPI: {
      getHistory: async () => win._history,
      copyItem: async () => ({ ok: true }),
      simulateInput: async () => ({ ok: true }),
      removeItem: async () => ({}),
      clearHistory: async () => ({}),
      openExternal: async () => ({ ok: true }),
      openFileLocation: async () => ({ ok: true }),
      getFileIcon: async () => null,
      focusSearch: async () => true,
      blurSearch: async () => true,
      setSearchActive: () => {},
      setPinned: async () => true,
      verifyPinned: async () => false,
      getCountdown: async () => ({ isCountingDown: false, remainingMs: null }),
      mouseEnter: () => {},
      mouseLeave: () => {},
      diagHit: () => {},
      getWindowBounds: async () => null,
      updateDraggedPosition: async () => true,
      dragStart: async () => true,
      dragEnd: async () => true,
      onHistoryUpdated: (cb) => { handlers.historyUpdated = cb; },
      onCountdownUpdate: (cb) => { handlers.countdownUpdated = cb; },
      getTagSettings: async () => null,
      onTagSettingsUpdated: (cb) => { handlers.tagSettingsUpdated = cb; },
      onLangChanged: (cb) => { handlers.langChanged = cb; },
      getLang: async () => 'zh-CN',
      setLang: async (lang) => ({ ok: true, lang }),
      getWelcomeState: async () => null,
    },
  };
  return win;
}

function loadHarness({ history = [] } = {}) {
  const document = makeDocument();
  const window = makeWindow();
  window._history = history;
  const navigator = { language: 'zh-CN' };
  const localStorage = { getItem: () => null, setItem() {}, removeItem() {} };

  const factory = new Function(
    'document', 'window', 'navigator', 'localStorage', 'module',
    'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
    SOURCES + '\n;return { t, getLang, filterHistory, refresh, updateStats,'
    + ' getState: () => ({ searchQuery, activeTagFilter, activeTypeFilter, activeTimeFilter, activePinnedFilter, fullHistory, tagSettings }) };',
  );
  const api = factory(
    document, window, navigator, localStorage, undefined,
    setTimeout, clearTimeout, setInterval, clearInterval,
  );
  return { api, document, window, handlers: window._handlers };
}

const flushAsync = () => new Promise(resolve => setImmediate(resolve));

// ==================== 查询/操作辅助 ====================

const NOW = Date.now();

/** 数据集与 type-filter.dom.test.js makeHistory 同构（p1/p2 置顶，四类型覆盖） */
function makeHistory() {
  return [
    { id: 'p1', type: 'text', timestamp: NOW - 1000, text: 'pinned link text', length: 16, tags: ['link'], pinned: true, pinnedAt: NOW },
    { id: 'p2', type: 'image', timestamp: NOW - 2000, dataUrl: 'data:image/png;base64,AAAA', width: 10, height: 10, preview: '[图片 10×10]', tags: null, pinned: true, pinnedAt: NOW },
    { id: 'n1', type: 'image', timestamp: NOW - 3000, dataUrl: 'data:image/png;base64,BBBB', width: 20, height: 20, preview: '[图片 20×20]', tags: null },
    { id: 'n2', type: 'text', timestamp: NOW - 4000, text: 'plain note', length: 10, tags: null },
    { id: 'n3', type: 'file', timestamp: NOW - 5000, name: 'report.pdf', path: '/tmp/report.pdf', files: [{ path: '/tmp/report.pdf' }], preview: '📄 report.pdf', tags: null },
    { id: 'n4', type: 'rich-text', timestamp: NOW - 6000, html: '<b>hi</b>', plainText: 'hi', text: 'hi', length: 2, preview: 'hi', tags: null },
    { id: 'n5', type: 'text', timestamp: NOW - 7000, text: 'https://example.com', length: 19, tags: ['link'] },
  ];
}

const itemIds = (listEl) => listEl.children
  .filter(c => String(c.className).split(/\s+/).includes('item'))
  .map(c => c._itemData && c._itemData.id);
const hasClass = (el, cls) => String(el.className || '').split(/\s+/).includes(cls);
const pressedOf = (el) => String(el.getAttribute('aria-pressed'));

/** 浮层 chip 定位：kind = type | range | mode | tag */
function chipOf(doc, boxId, key, attr) {
  const box = doc.getElementById(boxId);
  if (!box) return null;
  return box.children.find(c => c.dataset && c.dataset[attr] === key) || null;
}
function clickChip(doc, boxId, key, attr, label) {
  const box = doc.getElementById(boxId);
  const chip = chipOf(doc, boxId, key, attr);
  if (!box || !chip) assert.fail(`${label || boxId} chip "${key}" 不存在`);
  box.dispatch('click', { target: chip });
}

/** 头部直达按钮：按 id 定位并点击（红灯=按钮无点击行为时由后续断言给出失败） */
function clickQuick(doc, id) {
  const b = doc.getElementById(id);
  if (!b) assert.fail(`直达按钮 #${id} 不存在`);
  b.dispatch('click', { target: b });
  return b;
}

// ==================== 用例 ====================

describe('① 三个直达按钮与浮层 chip 同态（交互层级对称，2026-12-07）', () => {
  test('QA-01 三按钮存在且初始未激活（aria-pressed=false）', async () => {
    const { api, document } = loadHarness({ history: makeHistory() });
    await flushAsync();
    for (const id of ['typeQuickImage', 'typeQuickFile', 'typeQuickPinned']) {
      const btn = document.getElementById(id);
      assert.ok(btn, `#${id} 可定位`);
      assert.equal(pressedOf(btn), 'false', `#${id} 初始未激活（aria-pressed=false）`);
      assert.ok(!hasClass(btn, 'active'), `#${id} 初始无 active 类`);
    }
    assert.equal(api.getState().activeTypeFilter, 'all');
    assert.equal(api.getState().activePinnedFilter, 'all');
  });

  test('QA-02 点图片直达 → 浮层「图片」chip active + 列表仅图片；再点 → 取消回全量', async () => {
    const { api, document } = loadHarness({ history: makeHistory() });
    await flushAsync();
    const btn = clickQuick(document, 'typeQuickImage');
    assert.equal(api.getState().activeTypeFilter, 'image', '直达按钮激活图片筛选');
    const imgChip = chipOf(document, 'typeFilter', 'image', 'type');
    assert.ok(imgChip, '浮层「图片」chip 存在');
    assert.ok(hasClass(imgChip, 'active'), '浮层 chip 同步 active（同态双视图）');
    assert.equal(pressedOf(imgChip), 'true');
    assert.equal(pressedOf(btn), 'true', '按钮自身按下态');
    assert.deepEqual(itemIds(document.getElementById('list')), ['p2', 'n1'], '列表 = 仅图片条目');

    clickQuick(document, 'typeQuickImage'); // 再点取消回「全部」
    assert.equal(api.getState().activeTypeFilter, 'all');
    assert.equal(pressedOf(btn), 'false', '取消后按钮弹起');
    // renderTypeFilter 全量重建 chip，须重查而非沿用旧引用（重建后旧节点已游离）
    const imgChipAfter = chipOf(document, 'typeFilter', 'image', 'type');
    assert.ok(imgChipAfter, '重建后「图片」chip 存在');
    assert.ok(!hasClass(imgChipAfter, 'active'), '浮层 chip 同步取消');
    assert.equal(itemIds(document.getElementById('list')).length, 7, '恢复全量');
  });

  test('QA-03 点文件直达 → 浮层「文件」chip active + 列表仅文件；再点 → 取消', async () => {
    const { api, document } = loadHarness({ history: makeHistory() });
    await flushAsync();
    const btn = clickQuick(document, 'typeQuickFile');
    assert.equal(api.getState().activeTypeFilter, 'file', '文件直达生效（红灯：单按钮时代无此行为）');
    const fileChip = chipOf(document, 'typeFilter', 'file', 'type');
    assert.ok(fileChip, '浮层「文件」chip 存在');
    assert.ok(hasClass(fileChip, 'active'), '浮层「文件」chip 同步 active');
    assert.equal(pressedOf(fileChip), 'true');
    assert.deepEqual(itemIds(document.getElementById('list')), ['n3'], '列表 = 仅文件条目');

    clickQuick(document, 'typeQuickFile');
    assert.equal(api.getState().activeTypeFilter, 'all', '再点取消回「全部」');
    const fileChipAfter = chipOf(document, 'typeFilter', 'file', 'type');
    assert.ok(fileChipAfter, '重建后「文件」chip 存在');
    assert.ok(!hasClass(fileChipAfter, 'active'), '浮层 chip 同步取消');
    assert.equal(itemIds(document.getElementById('list')).length, 7);
  });

  test('QA-04 点置顶直达 → 浮层「仅置顶」chip active + 列表仅 pinned；再点 → 取消', async () => {
    const { api, document } = loadHarness({ history: makeHistory() });
    await flushAsync();
    const btn = clickQuick(document, 'typeQuickPinned');
    assert.equal(api.getState().activePinnedFilter, 'pinned-only', '置顶直达生效（红灯：单按钮时代无此行为）');
    const pinChip = chipOf(document, 'pinFilter', 'pinned-only', 'mode');
    assert.ok(pinChip, '浮层「仅置顶」chip 存在');
    assert.ok(hasClass(pinChip, 'active'), '浮层「仅置顶」chip 同步 active');
    assert.equal(pressedOf(pinChip), 'true');
    assert.deepEqual(itemIds(document.getElementById('list')), ['p1', 'p2'], '列表 = 仅置顶条目（置顶区在前）');

    clickQuick(document, 'typeQuickPinned');
    assert.equal(api.getState().activePinnedFilter, 'all', '再点取消回「全部」');
    const pinChipAfter = chipOf(document, 'pinFilter', 'pinned-only', 'mode');
    assert.ok(pinChipAfter, '重建后「仅置顶」chip 存在');
    assert.ok(!hasClass(pinChipAfter, 'active'), '浮层 chip 同步取消');
    assert.equal(itemIds(document.getElementById('list')).length, 7);
  });

  test('QA-05 反向同步：浮层 chip 激活 → 直达按钮按下；切换其它类型 → 非对应按钮熄灭', async () => {
    const { api, document } = loadHarness({ history: makeHistory() });
    await flushAsync();
    clickChip(document, 'typeFilter', 'file', 'type', '类型'); // 从浮层侧激活文件
    const fileBtn = document.getElementById('typeQuickFile');
    const imgBtn = document.getElementById('typeQuickImage');
    const pinBtn = document.getElementById('typeQuickPinned');
    assert.equal(pressedOf(fileBtn), 'true', '浮层激活文件 → 文件直达按钮按下');
    assert.ok(hasClass(fileBtn, 'active'));
    assert.equal(pressedOf(imgBtn), 'false', '图片按钮不受影响');

    clickChip(document, 'pinFilter', 'pinned-only', 'mode', '置顶'); // 浮层激活仅置顶
    assert.equal(pressedOf(pinBtn), 'true', '浮层激活仅置顶 → 置顶直达按钮按下');
    assert.equal(pressedOf(fileBtn), 'true', '文件类型筛选不受置顶维度影响（独立维度）');

    clickChip(document, 'typeFilter', 'text', 'type', '类型'); // 切到文本
    assert.equal(pressedOf(fileBtn), 'false', '切到文本 → 文件按钮熄灭');
    assert.equal(pressedOf(imgBtn), 'false', '图片按钮仍熄灭');
    assert.equal(pressedOf(pinBtn), 'true', '置顶按钮不受类型切换影响');

    assert.equal(api.getState().activeTypeFilter, 'text');
    assert.equal(api.getState().activePinnedFilter, 'pinned-only');
  });
});

describe('② 徽标入口语义（无筛选 ≠ 「全部」，2026-12-07）', () => {
  const badge = (doc) => String(doc.getElementById('filterBadge').textContent || '');

  test('QA-06 无筛选 → 徽标显示「筛选」（入口语义），不得显示「全部」', async () => {
    const { document } = loadHarness({ history: makeHistory() });
    await flushAsync();
    assert.equal(badge(document), '筛选', '无筛选 → 「筛选」（红灯：旧实现显示「全部」）');
  });

  test('QA-07 有筛选 → 分段文案（类型 · 时间 · 置顶）', async () => {
    const { document } = loadHarness({ history: makeHistory() });
    await flushAsync();
    clickChip(document, 'typeFilter', 'image', 'type', '类型');
    assert.equal(badge(document), '图片', '仅类型 → 类型名');
    clickChip(document, 'timeFilter', 'today', 'range', '时间段');
    assert.equal(badge(document), '图片 · 今天', '类型 + 时间 → 分段');
    clickChip(document, 'pinFilter', 'pinned-only', 'mode', '置顶');
    assert.equal(badge(document), '图片 · 今天 · 仅置顶', '类型 + 时间 + 置顶 → 三段');
    // 逐一取消 → 回到「筛选」入口语义
    clickChip(document, 'pinFilter', 'all', 'mode', '置顶');
    clickChip(document, 'timeFilter', 'all', 'range', '时间段');
    clickChip(document, 'typeFilter', 'all', 'type', '类型');
    assert.equal(badge(document), '筛选', '全部维度取消 → 回「筛选」入口语义');
  });
});

describe('③ 图片直达行为不回归（对齐 type-filter TF-05 口径）', () => {
  test('QA-08 图片直达筛选结果与既有口径一致（p2/n1，置顶在上）', async () => {
    const { api, document } = loadHarness({ history: makeHistory() });
    await flushAsync();
    clickQuick(document, 'typeQuickImage');
    assert.equal(api.getState().activeTypeFilter, 'image');
    assert.deepEqual(itemIds(document.getElementById('list')), ['p2', 'n1']);
    assert.deepEqual(itemIds(document.getElementById('list')).filter(id => id.startsWith('p')), ['p2'],
      '符合筛选的置顶条目仍留在置顶区（V6 口径）');
    clickQuick(document, 'typeQuickImage');
    assert.equal(api.getState().activeTypeFilter, 'all');
    assert.equal(itemIds(document.getElementById('list')).length, 7);
  });
});
