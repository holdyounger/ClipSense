'use strict';

/**
 * @file type-filter.dom.test.js - 类型快捷筛选行为契约（2026-12-07）
 *
 * 规格来源：archive/类型快捷筛选-2026-12-07/需求文档/spec-类型快捷筛选-2026-12-07.md
 *           plan-类型快捷筛选-2026-12-07.md §T1（TF-01 ~ TF-17）
 *
 * DOM 桩 harness 与 tests/search-ux.dom.test.js 同源（最小 document/window 桩 +
 * new Function 依次加载 dist/renderer/*.js，直接驱动真实渲染代码，不改写源码）。
 *
 * 覆盖（对应 spec §6 验收标准）：
 *   - V1/V2 类型分区恒在 + 点 chip 过滤            - V3 命令带图片直达按钮与 chip 同步
 *   - V4 徽标文案（类型 / 类型+标签 / 全部）         - V5 类型 ∧ 标签 ∧ 搜索 三者交集
 *   - V6 置顶口径：符合筛选才显示，且留在置顶区      - V7 筛选空态 + 清除筛选
 *   - V8 普通区空 + 置顶区非空的提示行               - V9 筛选态 header 显示 x / N
 *   - V11 Esc 不清类型筛选                           - 边界：type 缺失按 text
 *
 * 桩的已知近似（沿用 search-ux.dom.test.js 口径，不影响被测行为）：
 *   - getElementById 创建的元素互相独立（未连树），故用 getElementById 取容器
 *   - querySelector 仅支持 `.class`、closest 不支持属性选择器 → 用例一律用
 *     children 遍历 + dataset 做定位与断言
 *   - innerHTML 桩不解析 HTML：空态断言走 innerHTML 字符串包含性
 *
 * 红灯纪律：类型筛选尚未实现时，用例在**第一个功能断言**处独立失败
 * （「类型 chip 不存在」「直达按钮不存在」等 ERR_ASSERTION），而不是整文件崩溃。
 * 注意 getState 是箭头函数——其中的 activeTypeFilter 未声明时只在**调用
 * getState() 的那一刻**才抛 ReferenceError，factory 调用本身不抛，所以不能靠
 * 「api 为 null」判定红灯（2026-12-07 实测纠正）；红灯判定以功能断言为准。
 * 实现落地后自然转绿。
 */

const { test, describe, before } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const RENDERER_DIR = path.join(__dirname, '..', 'dist', 'renderer');
// 与 search-ux.dom.test.js 同序：spring-anim / header-hover-ui / entry-anim 必须先于 main.js
const SOURCES = ['i18n.js', 'renderer.js', 'spring-anim.js', 'header-hover-ui.js', 'entry-anim.js', 'dock-anim.js', 'main.js']
  .map(f => fs.readFileSync(path.join(RENDERER_DIR, f), 'utf8'))
  .join('\n;\n');

// ==================== 最小 DOM 桩（与 search-ux.dom.test.js 同源） ====================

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
    const found = walk(el);
    // innerHTML 桩不解析 HTML：buildDateDivider 先写 innerHTML 再 querySelector 取子节点
    if (!found && el._innerHTML) {
      const auto = makeElement('span', docRef);
      auto.className = cls;
      el.appendChild(auto);
      return auto;
    }
    return found;
  };
  el.querySelectorAll = () => [];
  // aria-* 等属性统一存 _attrs（spec R12 要求 chip/按钮带 aria-pressed，用例需可读）
  el.setAttribute = (k, v) => {
    el._attrs[k] = String(v);
    if (k === 'title') el.title = v;
  };
  el.getAttribute = (k) => (Object.prototype.hasOwnProperty.call(el._attrs, k) ? el._attrs[k] : null);
  el.hasAttribute = (k) => Object.prototype.hasOwnProperty.call(el._attrs, k);
  el.removeAttribute = (k) => { delete el._attrs[k]; };
  el.focus = () => {
    if (docRef && docRef.activeElement === el) return;
    if (docRef) docRef.activeElement = el;
    el.dispatch('focus');
  };
  el.blur = () => {
    const was = !!(docRef && docRef.activeElement === el);
    if (was) docRef.activeElement = null;
    if (was) el.dispatch('blur');
  };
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
    _tagSettings: undefined,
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
      getTagSettings: async () => (win._tagSettings === undefined ? null : win._tagSettings),
      onTagSettingsUpdated: (cb) => { handlers.tagSettingsUpdated = cb; },
      onLangChanged: (cb) => { handlers.langChanged = cb; },
      getLang: async () => 'zh-CN',
      setLang: async (lang) => ({ ok: true, lang }),
      // 欢迎态（桩缺省时 main.ts 仅告警不阻塞；补上以消除测试输出噪音）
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
    + ' getState: () => ({ searchQuery, activeTagFilter, activeTypeFilter, fullHistory, tagSettings }) };',
  );
  // factory 调用本身在红灯阶段不抛（getState 是箭头函数，惰性求值）；
  // 这里只捕获真正的加载错误（桩缺陷等），红灯由各用例的功能断言给出。
  const api = factory(
    document, window, navigator, localStorage, undefined,
    setTimeout, clearTimeout, setInterval, clearInterval,
  );
  return { api, document, window, handlers: window._handlers };
}

const flushAsync = () => new Promise(resolve => setImmediate(resolve));

// ==================== 查询/操作辅助 ====================

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();

/**
 * 标准数据集（spec §2.3 置顶口径示例的扩展版）
 * p1/p2 置顶（type 各异），n1..n5 普通（覆盖四类型 + type 缺失）
 */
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

const ids = (list) => list.map(i => i.id);
const itemIds = (listEl) => listEl.children
  .filter(c => String(c.className).split(/\s+/).includes('item'))
  .map(c => c._itemData && c._itemData.id);
const hasClass = (el, cls) => String(el.className || '').split(/\s+/).includes(cls);
const metaText = (doc) => {
  const el = doc.getElementById('headerMetaText');
  return el ? String(el.textContent || '') : '';
};

/** 取类型分区容器（spec R1：#tagFilter 的兄弟容器 #typeFilter） */
function typeFilterOf(doc) {
  const el = doc.getElementById('typeFilter');
  return (el && el.children.length > 0) ? el : null;
}

/** 按 data-type 取类型 chip */
function typeChip(doc, type) {
  const box = typeFilterOf(doc);
  if (!box) return null;
  return box.children.find(c => c.dataset && c.dataset.type === type) || null;
}

/** 标签分区按 data-tag 取标签 chip（'' = 「全部」） */
function tagChip(doc, tag) {
  return doc.getElementById('tagFilter').children.find(c => c.dataset && c.dataset.tag === tag) || null;
}

function clickType(doc, type) {
  const chip = typeChip(doc, type);
  if (!chip) assert.fail(`类型 chip "${type}" 不存在（红灯：类型分区未实现）`);
  typeFilterOf(doc).dispatch('click', { target: chip });
}

function clickTag(doc, tag) {
  const box = doc.getElementById('tagFilter');
  const chip = tagChip(doc, tag);
  if (!chip) assert.fail(`标签 chip "${tag}" 不存在`);
  box.dispatch('click', { target: chip });
}

/**
 * 命令带图片直达按钮（spec R2）。
 * 桩的 getElementById 不解析 HTML、一律造 div，故不能断言 tagName；
 * 「它确实是 <button type=button>」由 contract 测试 TF-C1 对 index.html 源码断言。
 */
function quickBtn(doc) {
  return doc.getElementById('typeQuickImage') || null;
}

function clickQuick(doc) {
  const b = quickBtn(doc);
  if (!b) assert.fail('图片直达按钮 #typeQuickImage 不存在（红灯：未实现）');
  b.dispatch('click', { target: b });
}

/** 输入搜索词并等 150ms 防抖落地（与 search-ux.dom.test.js typeWord 同口径） */
async function typeWord(doc, word) {
  const input = doc.getElementById('searchInput');
  input.value = word;
  input.dispatch('input');
  await new Promise(r => setTimeout(r, 400));
  return input;
}

/** 空态/提示行按钮：按 class 在 #list 直接子级中找 */
function listButtonByClass(doc, cls) {
  return doc.getElementById('list').children
    .find(c => c.tagName === 'BUTTON' && hasClass(c, cls)) || null;
}

/** 筛选无匹配提示行（spec R10） */
function noMatchNormalRow(doc) {
  return doc.getElementById('list').children.find(c => hasClass(c, 'filter-no-match')) || null;
}

/** 置顶分组线文案（「📌 已置顶 (n)」） */
function pinDividerText(doc) {
  const d = doc.getElementById('list').children.find(c => hasClass(c, 'pin-group'));
  return d ? String(d.textContent || '') : null;
}

// ==================== 用例 ====================

describe('V1/V2 类型分区与 chip 过滤', () => {
  test('TF-01 类型分区含 5 个 chip，顺序 全部/文本/图片/文件/富文本', async () => {
    const { api, document } = loadHarness({ history: makeHistory() });
    await flushAsync();
    const box = typeFilterOf(document);
    assert.ok(box, '#typeFilter 存在且有 chip');
    assert.deepEqual(box.children.map(c => c.dataset.type), ['all', 'text', 'image', 'file', 'rich-text']);
    assert.deepEqual(box.children.map(c => c.textContent), ['全部', '文本', '图片', '文件', '富文本']);
  });

  test('TF-02 历史无任何标签时，类型分区仍在（D-05：浮层不再为空）', async () => {
    const { api, document } = loadHarness({
      history: [{ id: 'x', type: 'text', timestamp: NOW, text: 'plain', length: 5, tags: null }],
    });
    await flushAsync();
    assert.equal(document.getElementById('tagFilter').hidden, true, '标签分区无 chip 时隐藏（既有行为不变）');
    assert.equal(document.getElementById('tagFilter').children.length, 0);
    const box = typeFilterOf(document);
    assert.ok(box, '类型分区恒在');
    assert.equal(box.children.length, 5, '类型分区不受标签有无影响');
  });

  test('TF-03 点「图片」chip → 只显示 image 条目', async () => {
    const { api, document } = loadHarness({ history: makeHistory() });
    await flushAsync();
    clickType(document, 'image');
    assert.equal(api.getState().activeTypeFilter, 'image');
    assert.deepEqual(ids(api.filterHistory(api.getState().fullHistory)), ['p2', 'n1']);
    assert.deepEqual(itemIds(document.getElementById('list')), ['p2', 'n1'], '列表 = 仅图片条目');
  });

  test('TF-04 再点同 chip / 点「全部」→ 取消回全量；置顶区在上、普通区在下的顺序不变', async () => {
    const { api, document } = loadHarness({ history: makeHistory() });
    await flushAsync();
    clickType(document, 'file');
    assert.deepEqual(itemIds(document.getElementById('list')), ['n3']);
    clickType(document, 'file'); // 再点同 chip 取消
    assert.equal(api.getState().activeTypeFilter, 'all');
    clickType(document, 'rich-text');
    assert.deepEqual(itemIds(document.getElementById('list')), ['n4']);
    clickType(document, 'all');
    assert.equal(api.getState().activeTypeFilter, 'all');
    assert.deepEqual(itemIds(document.getElementById('list')), ['p1', 'p2', 'n1', 'n2', 'n3', 'n4', 'n5']);
  });

  test('TF-17 item.type 缺失时按 text 处理', async () => {
    const { api, document } = loadHarness({
      history: [
        { id: 'a', timestamp: NOW, text: 'no type field', length: 13, tags: null },
        { id: 'b', type: 'image', timestamp: NOW - 10, preview: '[图片 1×1]', tags: null },
      ],
    });
    await flushAsync();
    clickType(document, 'text');
    assert.deepEqual(itemIds(document.getElementById('list')), ['a'], 'type 缺失归入文本');
  });
});

describe('V3 命令带图片直达按钮', () => {
  test('TF-05 点一次筛图片、再点取消', async () => {
    const { api, document } = loadHarness({ history: makeHistory() });
    await flushAsync();
    clickQuick(document);
    assert.equal(api.getState().activeTypeFilter, 'image');
    assert.deepEqual(itemIds(document.getElementById('list')), ['p2', 'n1']);
    clickQuick(document);
    assert.equal(api.getState().activeTypeFilter, 'all');
    assert.equal(itemIds(document.getElementById('list')).length, 7);
  });

  test('TF-06 直达按钮与浮层 chip 状态互相同步（同一状态的两个视图）', async () => {
    const { api, document } = loadHarness({ history: makeHistory() });
    await flushAsync();
    const btn = quickBtn(document);
    assert.ok(btn, '直达按钮存在');
    const pressedOf = (el) => String(el.getAttribute('aria-pressed'));

    assert.equal(pressedOf(btn), 'false', '初始未激活');
    clickType(document, 'image'); // 从 chip 侧激活
    assert.equal(pressedOf(btn), 'true', 'chip 激活图片 → 直达按钮同步为按下');
    assert.ok(hasClass(btn, 'active'), '直达按钮带 active 类（高亮态）');
    assert.ok(hasClass(typeChip(document, 'image'), 'active'), 'chip 高亮');
    assert.equal(pressedOf(typeChip(document, 'image')), 'true');

    clickQuick(document); // 从按钮侧取消
    assert.equal(pressedOf(btn), 'false');
    assert.ok(!hasClass(btn, 'active'));
    assert.ok(!hasClass(typeChip(document, 'image'), 'active'), '按钮取消 → chip 同步取消');
    assert.ok(hasClass(typeChip(document, 'all'), 'active'), '「全部」恢复高亮');

    clickType(document, 'file'); // 选其它类型 → 图片按钮不得保持按下
    assert.equal(pressedOf(btn), 'false', '选了文件：图片直达按钮不按下');
  });
});

describe('V4 筛选徽标', () => {
  const badge = (doc) => String(doc.getElementById('filterBadge').textContent || '');
  test('TF-07 仅类型 → 类型名；类型+标签 → 「图片 · 链接」；无 → 「全部」', async () => {
    const { api, document } = loadHarness({ history: makeHistory() });
    await flushAsync();
    assert.equal(badge(document), '筛选', '无筛选 → 入口语义「筛选」（2026-12-07 交互层级修正，不再用「全部」）');
    assert.ok(!hasClass(document.getElementById('filterTrigger'), 'has-filter'));

    clickType(document, 'image');
    assert.equal(badge(document), '图片', '仅类型筛选 → 类型名');
    assert.ok(hasClass(document.getElementById('filterTrigger'), 'has-filter'));

    clickTag(document, 'link');
    assert.equal(badge(document), '图片 · 链接', '类型 + 标签 → 「类型 · 标签名」');

    clickType(document, 'all');
    assert.equal(badge(document), '链接', '只剩标签筛选 → 标签名（既有行为不变）');
  });
});

describe('V5 类型 ∧ 标签 ∧ 搜索 三者交集', () => {
  test('TF-08 类型 ∧ 标签取交集；「图片 + 链接」为空（非文本条目无标签）', async () => {
    const { api, document } = loadHarness({ history: makeHistory() });
    await flushAsync();
    clickTag(document, 'link');
    clickType(document, 'text');
    // 置顶口径（p1 是否显示）由 TF-10/TF-11 专门验证；此处只断言普通区的交集结果
    assert.deepEqual(itemIds(document.getElementById('list')).filter(id => !id.startsWith('p')), ['n5'],
      '文本 ∧ 链接：普通区只剩 n5');
    clickType(document, 'image');
    assert.deepEqual(ids(api.filterHistory(api.getState().fullHistory)), [], '图片 ∧ 链接 = 空');
    assert.equal(api.getState().activeTagFilter, 'link', '标签筛选态不被类型筛选清除（独立维度）');
  });

  test('TF-09 类型 ∧ 搜索词交集；date: / # 语法不回归', async () => {
    const { api, document } = loadHarness({ history: makeHistory() });
    await flushAsync();
    clickType(document, 'text');
    await typeWord(document, 'plain');
    assert.deepEqual(itemIds(document.getElementById('list')), ['n2'], '文本 ∧ plain = n2');

    await typeWord(document, '');
    clickType(document, 'all');
    await typeWord(document, '#链接');
    assert.deepEqual(itemIds(document.getElementById('list')), ['p1', 'n5'], '#链接 语法不回归');

    await typeWord(document, 'date:今天');
    assert.equal(itemIds(document.getElementById('list')).length, 7, 'date:今天 不回归（全部命中）');
    clickType(document, 'file');
    assert.deepEqual(itemIds(document.getElementById('list')), ['n3'], 'date: ∧ 类型 交集');
  });
});

describe('V6 置顶口径（小M 拍板：符合筛选才参与，且留在置顶区）', () => {
  test('TF-10 符合筛选的置顶条目留在置顶区，分组计数更新', async () => {
    const { api, document } = loadHarness({ history: makeHistory() });
    await flushAsync();
    assert.equal(pinDividerText(document), '📌 已置顶 (2)', '无筛选：置顶区 2 条');
    clickType(document, 'image');
    assert.equal(pinDividerText(document), '📌 已置顶 (1)', '筛图片：置顶区只剩 p2，计数更新');
    const listChildren = document.getElementById('list').children;
    const pinIdx = listChildren.findIndex(c => hasClass(c, 'pin-group'));
    const firstItem = itemIds(document.getElementById('list'))[0];
    assert.equal(firstItem, 'p2', 'p2 仍在置顶区（列表首位，未降级到普通区）');
    assert.ok(pinIdx === 0, '置顶分组线仍在列表顶部');
  });

  test('TF-11 不符合筛选的置顶条目不显示（不再无条件豁免）', async () => {
    const { api, document } = loadHarness({ history: makeHistory() });
    await flushAsync();
    clickType(document, 'image');
    assert.ok(!itemIds(document.getElementById('list')).includes('p1'), '置顶文本 p1 不符合「图片」→ 不显示');
    clickType(document, 'all');
    clickTag(document, 'link');
    assert.ok(!itemIds(document.getElementById('list')).includes('p2'), '置顶图片 p2 无 link 标签 → 不显示');
    assert.deepEqual(itemIds(document.getElementById('list')), ['p1', 'n5']);
  });
});

describe('V7/V8/V9 筛选状态反馈', () => {
  test('TF-12 筛选空 → 显示「没有符合筛选的条目」+ 清除筛选按钮，不显示「暂无剪贴板历史」', async () => {
    const { api, document } = loadHarness({
      history: [
        { id: 'a', type: 'text', timestamp: NOW, text: 'only text', length: 9, tags: null },
      ],
    });
    await flushAsync();
    clickType(document, 'image');
    const html = document.getElementById('list').innerHTML;
    assert.ok(html.includes('没有符合筛选的条目'), `空态文案错误：${html.slice(0, 80)}`);
    assert.ok(!html.includes('暂无剪贴板历史'), '筛空不得误报为「暂无剪贴板历史」（D-03）');
    const btn = listButtonByClass(document, 'clear-filters-btn');
    assert.ok(btn, '带「清除筛选」按钮');
    assert.equal(btn.textContent, '清除筛选');
  });

  test('TF-13 点「清除筛选」→ 类型/标签清空、搜索词保留、列表恢复', async () => {
    const { api, document } = loadHarness({ history: makeHistory() });
    await flushAsync();
    clickType(document, 'image');
    clickTag(document, 'link'); // 图片 ∧ 链接 = 空
    const btn = listButtonByClass(document, 'clear-filters-btn');
    assert.ok(btn, '清除筛选按钮存在');
    btn.dispatch('click', { target: btn, stopPropagation() {} });
    await flushAsync();
    assert.equal(api.getState().activeTypeFilter, 'all');
    assert.equal(api.getState().activeTagFilter, null);
    assert.equal(itemIds(document.getElementById('list')).length, 7, '恢复全量');
    assert.equal(String(document.getElementById('filterBadge').textContent), '筛选', '徽标复位（2026-12-07 交互层级修正：入口语义「筛选」）');

    // 搜索词保留：类型筛选 + 搜索词 → 清除筛选只清类型/标签
    clickType(document, 'image');
    await typeWord(document, 'nothing-matches');
    const btn2 = listButtonByClass(document, 'clear-filters-btn');
    if (btn2) {
      btn2.dispatch('click', { target: btn2, stopPropagation() {} });
      await flushAsync();
      assert.equal(api.getState().searchQuery, 'nothing-matches', '清除筛选不得清搜索词');
      assert.equal(api.getState().activeTypeFilter, 'all');
    }
  });

  test('TF-14 普通区空 + 置顶区非空 → 出现筛选无匹配提示行', async () => {
    const { api, document } = loadHarness({
      history: [
        { id: 'p2', type: 'image', timestamp: NOW, preview: '[图片 1×1]', tags: null, pinned: true, pinnedAt: NOW },
        { id: 'n2', type: 'text', timestamp: NOW - 10, text: 'text only', length: 9, tags: null },
      ],
    });
    await flushAsync();
    clickType(document, 'image');
    assert.deepEqual(itemIds(document.getElementById('list')), ['p2'], '置顶图片显示，普通区无图片');
    assert.equal(pinDividerText(document), '📌 已置顶 (1)');
    const row = noMatchNormalRow(document);
    assert.ok(row, '应出现 .filter-no-match 提示行（D-12）');
    assert.ok(String(row.textContent).includes('筛选无匹配'), `提示文案：${row.textContent}`);
  });

  test('TF-15 筛选生效时 header 显示 x / N；无筛选时格式不变', async () => {
    const { api, document } = loadHarness({ history: makeHistory() });
    await flushAsync();
    const before = metaText(document);
    assert.ok(before.startsWith('共 7 条'), `无筛选时保持原格式：${before}`);
    clickType(document, 'image');
    assert.equal(metaText(document), '2 / 7 项', '筛选态显示「已筛出 x / N」');
    clickType(document, 'all');
    assert.equal(metaText(document), before, '取消筛选后恢复原文案');
  });
});

describe('V11 Esc 与类型筛选', () => {
  test('TF-16 Esc 关浮层/清搜索词，但不清类型筛选（与标签同口径，历史拍板 #1）', async () => {
    const { api, document } = loadHarness({ history: makeHistory() });
    await flushAsync();
    clickType(document, 'image');
    await typeWord(document, 'plain'); // 文本 ∧ 图片 = 空
    const input = document.getElementById('searchInput');
    input.dispatch('keydown', { key: 'Escape' });
    await flushAsync();
    assert.equal(api.getState().searchQuery, '', 'Esc 清搜索词');
    assert.equal(api.getState().activeTypeFilter, 'image', '类型筛选态不被 Esc 清除');
    assert.deepEqual(itemIds(document.getElementById('list')), ['p2', 'n1']);
  });
});
