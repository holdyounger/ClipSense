'use strict';

/**
 * @file filter-dimensions.contract.test.js - 筛选维度扩展：时间段 + 置顶（2026-12-07）
 *
 * 规格来源：spec-类型快捷筛选（2026-12-07 上午落地）之上的维度扩展需求
 *（小M 原话「除了图片，也应该添加一些其他常用的」），与类型筛选同 UI 同语义（交集叠加）。
 *
 * DOM 桩 harness 与 tests/type-filter.dom.test.js 同源（最小 document/window 桩 +
 * new Function 加载 dist/renderer/*.js，直接驱动真实渲染代码）。
 *
 * 覆盖：
 *   ① 时间筛选「今天」边界（本地零点两侧各一条，今天 chip 只含今天）
 *   ② 近 7 天边界（第 7 天 23:59 在内 / 第 8 天 00:00 在外）
 *   ③ 置顶筛选只含 pinned
 *   ④ 类型 ∩ 时间 ∩ 置顶 ∩ 标签 ∩ 搜索 全交集
 *   ⑤ 筛空走 R9 分支（「没有符合筛选的条目」+ 清除筛选），清除含新维度
 *   ⑥ 生命周期：窗口重显（visibilitychange）重置新维度
 *
 * 红灯纪律：实现落地前，用例在第一个功能断言处独立失败
 *（「时间段 chip 不存在」「置顶 chip 不存在」等 ERR_ASSERTION），不是整文件崩溃。
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const RENDERER_DIR = path.join(__dirname, '..', 'dist', 'renderer');
// 与 type-filter.dom.test.js 同序：spring-anim / header-hover-ui / entry-anim 必须先于 main.js
const SOURCES = ['i18n.js', 'renderer.js', 'spring-anim.js', 'header-hover-ui.js', 'entry-anim.js', 'dock-anim.js', 'main.js']
  .map(f => fs.readFileSync(path.join(RENDERER_DIR, f), 'utf8'))
  .join('\n;\n');

// ==================== 最小 DOM 桩（与 type-filter.dom.test.js 同源） ====================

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
    + ' getSearchOpen: () => searchOpen,'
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

const DAY = 24 * 60 * 60 * 1000;
/** 本地零点（测试运行日的 00:00:00.000） */
const MIDNIGHT = (() => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); })();

function makeHistory() {
  return [
    // p1：唯一同时满足 类型text ∧ 今天 ∧ 仅置顶 ∧ link标签 ∧ 搜索「alpha」的条目（用例④锚点）
    { id: 'p1', type: 'text', timestamp: MIDNIGHT + 60 * 1000, text: 'alpha target note', length: 16, tags: ['link'], pinned: true, pinnedAt: Date.now() },
    // p2：置顶但无 link 标签
    { id: 'p2', type: 'text', timestamp: MIDNIGHT + 120 * 1000, text: 'alpha beta note', length: 15, tags: null, pinned: true, pinnedAt: Date.now() },
    // n1：文本 ∧ link ∧ alpha 但时间在昨天（今天窗口外）
    { id: 'n1', type: 'text', timestamp: MIDNIGHT - 12 * 60 * 60 * 1000, text: 'alpha target note', length: 16, tags: ['link'] },
    // n2：今天 ∧ link ∧ alpha 但是图片（类型不符）
    { id: 'n2', type: 'image', timestamp: MIDNIGHT + 180 * 1000, dataUrl: 'data:image/png;base64,AAAA', width: 10, height: 10, preview: '[图片 10×10]', tags: ['link'] },
    // n3：今天 ∧ link ∧ 置顶？否——正文不含 alpha（搜索不符）
    { id: 'n3', type: 'text', timestamp: MIDNIGHT + 240 * 1000, text: 'unrelated body', length: 14, tags: ['link'] },
    // n4：今天 ∧ link ∧ alpha 但未置顶（置顶筛选不符）
    { id: 'n4', type: 'text', timestamp: MIDNIGHT + 300 * 1000, text: 'alpha target note', length: 16, tags: ['link'] },
  ];
}

const ids = (list) => list.map(i => i.id);
const itemIds = (listEl) => listEl.children
  .filter(c => String(c.className).split(/\s+/).includes('item'))
  .map(c => c._itemData && c._itemData.id);
const hasClass = (el, cls) => String(el.className || '').split(/\s+/).includes(cls);

/** 取 chip 行容器：#typeFilter / #timeFilter / #pinFilter / #tagFilter */
function chipBox(doc, id) {
  const el = doc.getElementById(id);
  return (el && el.children.length > 0) ? el : null;
}

function chipOf(doc, boxId, key) {
  const box = chipBox(doc, boxId);
  if (!box) return null;
  return box.children.find(c => c.dataset && (c.dataset.type === key || c.dataset.range === key || c.dataset.tag === key || c.dataset.mode === key)) || null;
}

function clickChip(doc, boxId, key, kind) {
  const box = chipBox(doc, boxId);
  const chip = chipOf(doc, boxId, key);
  if (!box || !chip) {
    assert.fail(`${kind || boxId} chip "${key}" 不存在（红灯：对应筛选维度未实现）`);
  }
  box.dispatch('click', { target: chip });
}

/** 输入搜索词并等防抖落地（与 type-filter.dom.test.js typeWord 同口径） */
async function typeWord(doc, word) {
  const input = doc.getElementById('searchInput');
  input.value = word;
  input.dispatch('input');
  await new Promise(r => setTimeout(r, 400));
  return input;
}

function listButtonByClass(doc, cls) {
  return doc.getElementById('list').children
    .find(c => c.tagName === 'BUTTON' && hasClass(c, cls)) || null;
}

// ==================== 用例 ====================

describe('① 时间筛选「今天」（本地零点为界）', () => {
  test('FD-01 零点两侧各一条：今天 chip 只含今天（零点整点在内）', () => {
    const { api, document } = loadHarness({
      history: [
        { id: 'yest', type: 'text', timestamp: MIDNIGHT - 1000, text: 'yesterday tail', length: 14, tags: null },
        { id: 'edge', type: 'text', timestamp: MIDNIGHT, text: 'exactly midnight', length: 16, tags: null },
        { id: 'now', type: 'text', timestamp: MIDNIGHT + 60 * 1000, text: 'today morning', length: 13, tags: null },
      ],
    });
    return flushAsync().then(() => {
      clickChip(document, 'timeFilter', 'today', '时间段');
      assert.equal(api.getState().activeTimeFilter, 'today');
      assert.deepEqual(ids(api.filterHistory(api.getState().fullHistory)), ['edge', 'now'],
        '今天 chip 只含本地零点起的条目（零点整点在内，昨天 23:59:59 在外）');
    });
  });

  test('FD-02 再点同 chip / 点「全部」取消回全量；徽标同步', () => {
    const { api, document } = loadHarness({ history: makeHistory() });
    return flushAsync().then(() => {
      clickChip(document, 'timeFilter', 'today', '时间段');
      assert.ok(ids(api.filterHistory(api.getState().fullHistory)).every(id => id !== 'n1'),
        '昨天条目被过滤');
      assert.equal(String(document.getElementById('filterBadge').textContent), '今天', '徽标显示时间段名');
      clickChip(document, 'timeFilter', 'today', '时间段'); // 再点取消
      assert.equal(api.getState().activeTimeFilter, 'all');
      assert.equal(String(document.getElementById('filterBadge').textContent), '筛选', '取消后回入口语义「筛选」（2026-12-07 交互层级修正）');
      clickChip(document, 'timeFilter', 'today', '时间段');
      clickChip(document, 'timeFilter', 'all', '时间段');
      assert.equal(api.getState().activeTimeFilter, 'all');
    });
  });
});

describe('② 近 7 天边界', () => {
  test('FD-03 第 7 天 23:59:59 在内 / 第 8 天 00:00:00 在外', () => {
    const lastMomentOfDay7 = MIDNIGHT - 6 * DAY + (23 * 3600 + 59 * 60 + 59) * 1000;
    const firstMomentOfDay8 = MIDNIGHT - 6 * DAY - 1000; // 第 8 天的 00:00:00 前后 1s 内
    const { api, document } = loadHarness({
      history: [
        { id: 'in7', type: 'text', timestamp: lastMomentOfDay7, text: 'inside week window', length: 18, tags: null },
        { id: 'out8', type: 'text', timestamp: firstMomentOfDay8, text: 'outside week window', length: 19, tags: null },
        { id: 'today', type: 'text', timestamp: MIDNIGHT + 60 * 1000, text: 'today item', length: 10, tags: null },
      ],
    });
    return flushAsync().then(() => {
      clickChip(document, 'timeFilter', 'week', '时间段');
      assert.equal(api.getState().activeTimeFilter, 'week');
      const got = ids(api.filterHistory(api.getState().fullHistory));
      assert.ok(got.includes('in7'), '第 7 天 23:59:59 在内');
      assert.ok(!got.includes('out8'), '第 8 天 00:00:00 在外');
      assert.ok(got.includes('today'), '今天恒在内');
    });
  });
});

describe('③ 置顶筛选', () => {
  test('FD-04 「仅置顶」chip 只含 pinned 条目，且留在置顶区', () => {
    const { api, document } = loadHarness({ history: makeHistory() });
    return flushAsync().then(() => {
      clickChip(document, 'pinFilter', 'pinned-only', '置顶');
      assert.equal(api.getState().activePinnedFilter, 'pinned-only');
      const got = api.filterHistory(api.getState().fullHistory);
      assert.deepEqual(ids(got), ['p1', 'p2'], '只含 pinned，置顶在前');
      const listChildren = document.getElementById('list').children;
      assert.ok(listChildren.some(c => hasClass(c, 'pin-group')), '置顶分组线仍在');
      const gotIds = itemIds(document.getElementById('list'));
      assert.deepEqual(gotIds, ['p1', 'p2']);
    });
  });

  test('FD-05 再点取消回全部；无 pinned 条目时走 R9 空态', () => {
    const { api, document } = loadHarness({
      history: [{ id: 'n1', type: 'text', timestamp: Date.now(), text: 'plain', length: 5, tags: null }],
    });
    return flushAsync().then(() => {
      clickChip(document, 'pinFilter', 'pinned-only', '置顶');
      const html = document.getElementById('list').innerHTML;
      assert.ok(html.includes('没有符合筛选的条目'), '无 pinned 可显示时走筛选空态（R9）');
      clickChip(document, 'pinFilter', 'pinned-only', '置顶');
      assert.equal(api.getState().activePinnedFilter, 'all');
      assert.equal(itemIds(document.getElementById('list')).length, 1, '恢复全量');
    });
  });
});

describe('④ 五维度交集：类型 ∩ 时间 ∩ 置顶 ∩ 标签 ∩ 搜索', () => {
  test('FD-06 全交集只留 p1；单维度逐一退出不互相清除（独立维度）', async () => {
    const { api, document } = loadHarness({ history: makeHistory() });
    await flushAsync();
    clickChip(document, 'typeFilter', 'text', '类型');
    clickChip(document, 'timeFilter', 'today', '时间段');
    clickChip(document, 'pinFilter', 'pinned-only', '置顶');
    clickChip(document, 'tagFilter', 'link', '标签');
    await typeWord(document, 'alpha');
    assert.equal(api.getState().searchQuery, 'alpha');
    const got = ids(api.filterHistory(api.getState().fullHistory));
    assert.deepEqual(got, ['p1'], '五维度交集只剩 p1');

    // 摘掉置顶维度 → n4（未置顶的 alpha target）进入结果，其余态保留
    clickChip(document, 'pinFilter', 'pinned-only', '置顶');
    assert.equal(api.getState().activePinnedFilter, 'all');
    assert.equal(api.getState().activeTimeFilter, 'today', '其它维度不被清除');
    assert.ok(ids(api.filterHistory(api.getState().fullHistory)).includes('n4'),
      '解除置顶筛选后 n4（今天 ∧ 文本 ∧ link ∧ alpha）进来');

    // 摘掉时间维度 → n1（昨天的 alpha target）进入结果
    clickChip(document, 'timeFilter', 'today', '时间段');
    assert.equal(api.getState().activeTimeFilter, 'all');
    const after = ids(api.filterHistory(api.getState().fullHistory));
    assert.ok(after.includes('n1'), '解除时间筛选后昨天的 n1 进来');
    assert.equal(api.getState().activeTagFilter, 'link', '标签筛选仍保留');
    assert.equal(api.getState().searchQuery, 'alpha', '搜索词不受 chip 影响');
  });
});

describe('⑤ 筛选空态走 R9 分支', () => {
  test('FD-07 交集筛空 → 「没有符合筛选的条目」+ 清除筛选（含新维度复位）', async () => {
    const { api, document } = loadHarness({ history: makeHistory() });
    await flushAsync();
    clickChip(document, 'typeFilter', 'rich-text', '类型');
    clickChip(document, 'tagFilter', 'link', '标签'); // 富文本 ∧ 链接 = 空（无 rich-text 条目带 link）
    const html = document.getElementById('list').innerHTML;
    assert.ok(html.includes('没有符合筛选的条目'), `空态文案错误：${html.slice(0, 80)}`);
    assert.ok(!html.includes('暂无剪贴板历史'), '筛空不得误报为「暂无剪贴板历史」');
    const btn = listButtonByClass(document, 'clear-filters-btn');
    assert.ok(btn, '「清除筛选」按钮存在');
    // 先叠上时间/置顶维度再清除，验证 clearChipFilters 覆盖全部 chip 维度
    clickChip(document, 'timeFilter', 'today', '时间段');
    clickChip(document, 'pinFilter', 'pinned-only', '置顶');
    btn.dispatch('click', { target: btn, stopPropagation() {} });
    await flushAsync();
    assert.equal(api.getState().activeTypeFilter, 'all');
    assert.equal(api.getState().activeTimeFilter, 'all', '清除筛选复位时间段');
    assert.equal(api.getState().activePinnedFilter, 'all', '清除筛选复位置顶');
    assert.equal(api.getState().activeTagFilter, null);
    assert.equal(itemIds(document.getElementById('list')).length, 6, '恢复全量');
  });
});

describe('⑥ 生命周期：窗口重显重置', () => {
  test('FD-08 visibilitychange → visible 后时间段/置顶与类型标签一并重置', async () => {
    const { api, document } = loadHarness({ history: makeHistory() });
    await flushAsync();
    clickChip(document, 'typeFilter', 'text', '类型');
    clickChip(document, 'timeFilter', 'today', '时间段');
    clickChip(document, 'pinFilter', 'pinned-only', '置顶');
    document.visibilityState = 'visible';
    document.dispatch('visibilitychange');
    assert.equal(api.getState().activeTimeFilter, 'all', '时间段筛选重显重置');
    assert.equal(api.getState().activePinnedFilter, 'all', '置顶筛选重显重置');
    assert.equal(api.getState().activeTypeFilter, 'all', '类型筛选重显重置（既有语义不回归）');
    assert.equal(itemIds(document.getElementById('list')).length, 6, '列表恢复全量');
  });
});
