'use strict';

/**
 * @file quick-access-config.contract.test.js - 筛选直达项托盘可配（2026-12-07 调研落地）
 *
 * 背景：调研（Docs/调研-筛选维度用户需求-2026-12-07.md）拍板：图片维持、链接递补直达
 *（复用 link 规则标签）、文件/置顶撤出直达组但浮层 chip 保留；小M 补充要求：四项全部
 * 做成托盘菜单「界面·筛选直达项」可配，勾选即写配置并实时生效。
 *
 * 覆盖：
 *   ① 托盘 checkbox 勾选写配置并广播（真执行 click 回调 → 真 _setQuickAccess，storage 桩）
 *   ② 默认值：未配置时 图片/链接 开、文件/置顶 关（storage.getQuickAccess 归一）
 *   ③ 渲染层按配置渲染按钮组（配置关的按钮不出现 display:none）
 *   ④ 链接直达 = 设置标签筛选 link（与浮层「链接」chip 同态双视图，再点取消回「全部」）；
 *      link 标签停用/不可用时链接按钮不渲染
 *   ⑤ 配置广播后按钮组实时重建，正在激活的被撤按钮筛选被清（activeTypeFilter 回 'all' + 列表刷新）
 *
 * 做法：主进程侧直接读 src/main/index.ts / storage.ts 按方法名抽取方法体真执行
 *（同 tray-batch3-main.contract.test.js 口径，不依赖 dist 是否同步，行号漂移不影响）；
 * 渲染层侧用 ts.transpileModule 即时转译 src/renderer/*.ts 拼接装载（不经 dist，
 * 同 empty-item-guard.contract.test.js 的「TS 源码即时装载」思路）+ 最小 DOM 桩
 *（与 quick-access.contract.test.js 同源）。
 *
 * 红灯纪律：①②③ 在改动前失败——①找不到「筛选直达项」节点、②getQuickAccess 不存在、
 * ③广播/配置通道不存在（ERR_ASSERTION），不是整文件崩溃。
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const mainSrc = read('src/main/index.ts');
const storageSrc = read('src/main/storage.ts');

// ==================== 主进程侧：方法体抽取（同 tray-batch3-main 口径） ====================

/** 抽取方法体：签名正则定位，体取到首个 2 空格缩进的 `}`；this → ctx；strip 剥 TS 标注 */
function methodBody(src, signatureRe, strip) {
  const m = src.match(signatureRe);
  assert.ok(m, '未找到方法体：' + signatureRe);
  let body = m[1].replace(/this\./g, 'ctx.');
  for (const [re, rep] of strip || []) body = body.replace(re, rep);
  return body;
}
const byLabel = (list, label) => list.find((n) => n && n.label === label);
const quietConsole = { warn() {}, log() {}, error() {} };

const runTemplate = new Function('ctx', methodBody(mainSrc,
  /\n  _trayTemplate\(\): any\[\] \{([\s\S]*?)\n  \}/,
  [[/\(menuItem: \{ checked: boolean \}\)/g, '(menuItem)'], [/ as const/g, '']]));
const runSerialize = new Function('ctx', methodBody(mainSrc,
  /\n  _serializeTrayTemplate\(\): Record<string, unknown>\[\] \{([\s\S]*?)\n  \}/,
  [[/\(items: any\[\]\)/g, '(items)'], [/: Record<string, unknown>\[\]/g, ''], [/: Record<string, unknown>/g, '']]));
// 真 _setQuickAccess：_modDiag 是模块级函数不在 ctx 上，剥成 console.warn；其余原样真执行
const runSetQuickAccess = new Function('ctx', 'console', 'key', 'value', methodBody(mainSrc,
  /\n  _setQuickAccess\(key: 'image' \| 'link' \| 'file' \| 'pinned', value: boolean\): void \{([\s\S]*?)\n  \}/,
  [[/_modDiag/g, 'console.warn']]));
const runGetQuickAccess = new Function('ctx', methodBody(storageSrc,
  /\n  getQuickAccess\(\): QuickAccessConfig \{([\s\S]*?)\n  \}/));
const runSetQuickAccessStore = new Function('ctx', 'key', 'value', methodBody(storageSrc,
  /\n  setQuickAccess\(key: keyof QuickAccessConfig, value: boolean\): void \{([\s\S]*?)\n  \}/,
  [[/: Record<keyof QuickAccessConfig, string>/g, '']]));

/** storage 桩：getQuickAccess/setQuickAccess 真（方法体），_writeConfig 记录扁平键 */
function makeStorage(over = {}) {
  const written = [];
  const state = { qa: { image: true, link: true, file: false, pinned: false }, ...over };
  const store = {
    _readConfig: () => ({ ...state.cfg }),
    _writeConfig: (patch) => { Object.assign(state.cfg, patch); written.push({ ...patch }); },
    getQuickAccess: () => runGetQuickAccess(store),
    setQuickAccess: (k, v) => runSetQuickAccessStore(store, k, v),
    ...over,
  };
  state.cfg = over.cfg || {};
  return { store, written, state };
}

/** 序列化真执行：ctx 组装与 tray-batch3-main 同构 + 真 _setQuickAccess + 主面板发送桩 */
function serializeTray(storage) {
  const sent = [];
  const ctx = {
    _trayActions: {},
    _trayConfirmActions: new Set(),
    _trayActionMeta: {},
    storage,
    mainWindow: { isDestroyed: () => false, webContents: { send: (ch, payload) => sent.push([ch, payload]) } },
    edgeDetector: { isPinned: () => false },
    monitor: { clear() {}, getHistory: () => [], canUndoClear: () => false, finalizeClear() {}, flushSync() {} },
  };
  runSetQuickAccessStore; // （保持引用一致性；真入口经 storage 桩）
  const proxy = new Proxy(ctx, {
    get(target, prop) {
      if (prop in target) return target[prop];
      return () => []; // 未桩的模板依赖（toggleWindow/子菜单构造等）返回空数组（truthy 且可 .map）
    },
  });
  ctx._trayTemplate = () => runTemplate(proxy);
  proxy._setQuickAccess = (k, v) => runSetQuickAccess(proxy, quietConsole, k, v);
  const out = runSerialize(proxy);
  return { out, ctx, sent };
}

// ==================== 渲染层侧：TS 源码即时转译装载（不经 dist） ====================

const RENDERER_SRC = path.join(ROOT, 'src', 'renderer');
const RENDERER_FILES = ['i18n.ts', 'renderer.ts', 'spring-anim.ts', 'header-hover-ui.ts', 'entry-anim.ts', 'dock-anim.ts', 'main.ts'];
const COMPILER = { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None, esModuleInterop: true };
const SOURCES = RENDERER_FILES
  .map((f) => ts.transpileModule(read(path.join('src/renderer', f)), { compilerOptions: COMPILER }).outputText)
  .join('\n;\n');

function makeClassList(el) {
  const readCls = () => new Set(String(el.className || '').split(/\s+/).filter(Boolean));
  const write = (set) => { el.className = [...set].join(' '); };
  return {
    add(...cs) { const s = readCls(); cs.forEach((c) => s.add(c)); write(s); },
    remove(...cs) { const s = readCls(); cs.forEach((c) => s.delete(c)); write(s); },
    toggle(c, force) {
      const s = readCls(); const has = s.has(c);
      const target = force === undefined ? !has : !!force;
      if (target) s.add(c); else s.delete(c);
      write(s); return target;
    },
    contains(c) { return readCls().has(c); },
  };
}

function makeElement(tagName) {
  const el = {
    tagName: String(tagName || 'div').toUpperCase(), children: [], parentNode: null,
    className: '', id: '', textContent: '', title: '', type: '', value: '', placeholder: '',
    hidden: false, scrollTop: 0, style: {}, dataset: {}, isConnected: true, listeners: {},
    _innerHTML: '', _selection: null, _attrs: {},
  };
  el.classList = makeClassList(el);
  el.addEventListener = (t, fn) => { (el.listeners[t] = el.listeners[t] || []).push(fn); };
  el.removeEventListener = () => {};
  el.dispatch = (t, evt) => {
    const base = { target: el, currentTarget: el, stopPropagation() {}, preventDefault() {} };
    for (const fn of (el.listeners[t] || [])) fn(Object.assign(base, evt || {}));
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
    while (node) { if (match(node)) return node; node = node.parentNode; }
    return null;
  };
  el.contains = (node) => { let n = node; while (n) { if (n === el) return true; n = n.parentNode; } return false; };
  el.querySelector = () => null;
  el.querySelectorAll = () => [];
  el.setAttribute = (k, v) => { el._attrs[k] = String(v); if (k === 'title') el.title = v; };
  el.getAttribute = (k) => (Object.prototype.hasOwnProperty.call(el._attrs, k) ? el._attrs[k] : null);
  el.hasAttribute = (k) => Object.prototype.hasOwnProperty.call(el._attrs, k);
  el.removeAttribute = (k) => { delete el._attrs[k]; };
  el.focus = () => {}; el.blur = () => {};
  el.setSelectionRange = (s, e) => { el._selection = [s, e]; };
  el.scrollTo = () => {}; el.remove = () => {};
  Object.defineProperty(el, 'innerHTML', {
    get() { return el._innerHTML; },
    set(v) { el._innerHTML = String(v); if (!el._innerHTML) el.children.length = 0; },
  });
  return el;
}

function makeDocument() {
  const registry = new Map();
  const doc = {
    visibilityState: 'visible', activeElement: null, listeners: {}, body: null,
    createElement: (tag) => makeElement(tag),
    getElementById(id) {
      if (!registry.has(id)) { const el = makeElement('div'); el.id = id; registry.set(id, el); }
      return registry.get(id);
    },
    addEventListener(t, fn) { (doc.listeners[t] = doc.listeners[t] || []).push(fn); },
    removeEventListener() {},
    querySelectorAll: () => [],
    dispatch(t, evt) {
      const base = { target: doc.body, stopPropagation() {}, preventDefault() {} };
      for (const fn of (doc.listeners[t] || [])) fn(Object.assign(base, evt || {}));
    },
  };
  doc.body = makeElement('body');
  return doc;
}

function makeWindow(tagState) {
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
      mouseEnter: () => {}, mouseLeave: () => {},
      diagHit: () => {},
      getWindowBounds: async () => null,
      updateDraggedPosition: async () => true,
      dragStart: async () => true, dragEnd: async () => true,
      onHistoryUpdated: (cb) => { handlers.historyUpdated = cb; },
      onCountdownUpdate: (cb) => { handlers.countdownUpdated = cb; },
      getTagSettings: async () => tagState.current,
      onTagSettingsUpdated: (cb) => { handlers.tagSettingsUpdated = cb; },
      // 筛选直达项配置通道（2026-12-07）：初值 null = 未配置（渲染层按默认降级）
      getQuickAccessConfig: async () => tagState.quickAccess,
      onQuickAccessChanged: (cb) => { handlers.quickAccessChanged = cb; },
      onLangChanged: (cb) => { handlers.langChanged = cb; },
      getLang: async () => 'zh-CN',
      setLang: async (lang) => ({ ok: true, lang }),
      getWelcomeState: async () => null,
    },
  };
  return win;
}

function loadHarness({ history = [], tagSettings = null } = {}) {
  const document = makeDocument();
  const tagState = { current: tagSettings, quickAccess: null };
  const window = makeWindow(tagState);
  window._history = history;
  const navigator = { language: 'zh-CN' };
  const localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  const factory = new Function(
    'document', 'window', 'navigator', 'localStorage', 'module',
    'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
    SOURCES + '\n;return { t, getLang, filterHistory, refresh, updateStats,'
    + ' getState: () => ({ searchQuery, activeTagFilter, activeTypeFilter, activeTimeFilter, activePinnedFilter, fullHistory, tagSettings }) };',
  );
  const api = factory(document, window, navigator, localStorage, undefined,
    setTimeout, clearTimeout, setInterval, clearInterval);
  return { api, document, window, handlers: window._handlers, tagState };
}

const flushAsync = () => new Promise((resolve) => setImmediate(resolve));
const hiddenOf = (doc, id) => {
  const el = doc.getElementById(id);
  assert.ok(el, `#${id} 可定位`);
  return el.style.display === 'none';
};
const hasClass = (el, cls) => String(el.className || '').split(/\s+/).includes(cls);
const NOW = Date.now();

/** 数据集与 quick-access.contract.test.js makeHistory 同构（含 link 标签条目） */
function makeHistory() {
  return [
    { id: 'p2', type: 'image', timestamp: NOW - 2000, dataUrl: 'data:image/png;base64,AAAA', width: 10, height: 10, preview: '[图片 10×10]', tags: null, pinned: true, pinnedAt: NOW },
    { id: 'n1', type: 'image', timestamp: NOW - 3000, dataUrl: 'data:image/png;base64,BBBB', width: 20, height: 20, preview: '[图片 20×20]', tags: null },
    { id: 'n2', type: 'text', timestamp: NOW - 4000, text: 'plain note', length: 10, tags: null },
    { id: 'n5', type: 'text', timestamp: NOW - 7000, text: 'https://example.com', length: 19, tags: ['link'] },
  ];
}
const itemIds = (doc) => doc.getElementById('list').children
  .filter((c) => String(c.className).split(/\s+/).includes('item'))
  .map((c) => c._itemData && c._itemData.id);

// ==================== 用例 ====================

describe('① 托盘「筛选直达项」checkbox 勾选写配置并广播（真执行 click 回调）', () => {
  test('QAQ-01 界面组含筛选直达项节点，四个 checkbox 初值 图片/链接 开、文件/置顶 关', () => {
    const { store } = makeStorage();
    const { out } = serializeTray(store);
    const node = byLabel(out, '筛选直达项');
    assert.ok(node, '托盘模板含「筛选直达项」节点（红检：改动前此断言失败）');
    assert.equal(node.hasSubmenu, true, '筛选直达项为子菜单（checkbox 组）');
    const kids = node.children || [];
    assert.deepEqual(kids.map((k) => k.label), ['图片', '链接', '文件', '置顶'], '四个 checkbox 顺序');
    for (const k of kids) {
      assert.equal(k.type, 'checkbox', `${k.label} 是 checkbox`);
      assert.equal(k.keepOpen, true, `${k.label} 点完不关窗（keepOpen 连续勾选语义）`);
    }
    assert.deepEqual(kids.map((k) => k.checked), [true, true, false, false], '初值 图片/链接 开、文件/置顶 关');
  });

  test('QAQ-02 勾选「文件」→ storage 写扁平键 quickAccessFile + 广播 quick-access-changed', () => {
    const { store, written } = makeStorage();
    const { out, ctx, sent } = serializeTray(store);
    const node = byLabel(out, '筛选直达项');
    const fileNode = (node.children || []).find((k) => k.label === '文件');
    assert.ok(fileNode && fileNode.action, '「文件」checkbox 带可回传 action');
    // 真执行 click 回调（checkbox 由渲染层带 checked 回传，主进程合成 menuItem）
    ctx._trayActions[fileNode.action]({ checked: true });
    assert.deepEqual(written, [{ quickAccessFile: true }], '扁平键 quickAccessFile=true 落盘');
    assert.deepEqual(sent, [['quick-access-changed', { image: true, link: true, file: true, pinned: false }]],
      '广播 quick-access-changed 且载荷含最新配置');
  });

  test('QAQ-03 取消勾选「置顶」→ quickAccessPinned=false 落盘并广播', () => {
    const { store, written } = makeStorage();
    const { out, ctx, sent } = serializeTray(store);
    const node = byLabel(out, '筛选直达项');
    const pinnedNode = (node.children || []).find((k) => k.label === '置顶');
    ctx._trayActions[pinnedNode.action]({ checked: false });
    assert.deepEqual(written, [{ quickAccessPinned: false }]);
    assert.equal(sent[0][0], 'quick-access-changed');
    assert.equal(sent[0][1].pinned, false);
  });
});

describe('② storage.getQuickAccess 默认值与归一', () => {
  test('QAQ-04 未配置时 图片/链接 开、文件/置顶 关（老用户升级后直达组两按钮为预期）', () => {
    const { store } = makeStorage({ cfg: {} });
    assert.deepEqual(runGetQuickAccess(store),
      { image: true, link: true, file: false, pinned: false }, '缺省回落调研拍板默认');
  });

  test('QAQ-05 存量配置显式值逐键归一（显式 false 不被默认吞掉）', () => {
    const { store } = makeStorage({ cfg: { quickAccessImage: false, quickAccessFile: true } });
    assert.deepEqual(runGetQuickAccess(store),
      { image: false, link: true, file: true, pinned: false });
  });

  test('QAQ-06 setQuickAccess 写扁平键（_writeConfig 浅合并 patch 口径）', () => {
    const { store, written } = makeStorage({ cfg: { tagSettings: { enabled: true } } });
    runSetQuickAccessStore(store, 'link', false);
    assert.deepEqual(written, [{ quickAccessLink: false }]);
    assert.deepEqual(store._readConfig().tagSettings, { enabled: true }, '浅合并不动其他配置');
  });
});

describe('③ 渲染层按配置渲染按钮组（配置关的按钮不出现）', () => {
  test('QAQ-07 默认（未配置）→ 图片/链接显示，文件/置顶 display:none', async () => {
    const { document } = loadHarness({ history: makeHistory() });
    await flushAsync();
    assert.equal(hiddenOf(document, 'typeQuickImage'), false, '图片默认显示');
    assert.equal(hiddenOf(document, 'typeQuickLink'), false, '链接默认显示（递补直达）');
    assert.equal(hiddenOf(document, 'typeQuickFile'), true, '文件默认不展示');
    assert.equal(hiddenOf(document, 'typeQuickPinned'), true, '置顶默认不展示');
  });

  test('QAQ-08 托盘勾选广播后按钮组实时重建（开文件/置顶、关图片均即时生效）', async () => {
    const { document, handlers } = loadHarness({ history: makeHistory() });
    await flushAsync();
    handlers.quickAccessChanged({ image: false, link: true, file: true, pinned: true });
    assert.equal(hiddenOf(document, 'typeQuickImage'), true, '图片被关 → 不出现');
    assert.equal(hiddenOf(document, 'typeQuickFile'), false, '文件被开 → 出现');
    assert.equal(hiddenOf(document, 'typeQuickPinned'), false, '置顶被开 → 出现');
  });
});

describe('④ 链接直达 = 标签筛选 link（与浮层「链接」chip 同态）', () => {
  test('QAQ-09 点链接直达 → activeTagFilter=link + 浮层「链接」chip active；再点取消回「全部」', async () => {
    const { api, document } = loadHarness({ history: makeHistory() });
    await flushAsync();
    const btn = document.getElementById('typeQuickLink');
    btn.dispatch('click', { target: btn });
    assert.equal(api.getState().activeTagFilter, 'link', '链接直达设置标签筛选 link');
    const linkChip = (document.getElementById('tagFilter').children || [])
      .find((c) => c.dataset && c.dataset.tag === 'link');
    assert.ok(linkChip, '浮层「链接」chip 存在');
    assert.ok(hasClass(linkChip, 'active'), '浮层 chip 同步 active（同态双视图）');
    const linkIds = itemIds(document);
    assert.ok(linkIds.length > 0 && linkIds.every((id) => id === 'n5'), '列表仅剩 link 标签条目');
    btn.dispatch('click', { target: btn });
    assert.equal(api.getState().activeTagFilter, null, '再点取消回「全部」');
    assert.equal(itemIds(document).length, api.getState().fullHistory.length, '列表恢复全量');
  });

  test('QAQ-10 link 标签被停用 → 链接按钮不渲染（display:none）', async () => {
    const { document, handlers } = loadHarness({ history: makeHistory() });
    await flushAsync();
    assert.equal(hiddenOf(document, 'typeQuickLink'), false, '停用前链接按钮显示');
    handlers.tagSettingsUpdated({ enabled: true, tags: { link: false } });
    assert.equal(hiddenOf(document, 'typeQuickLink'), true, 'link 停用后链接按钮不渲染');
    handlers.tagSettingsUpdated({ enabled: true, tags: { link: true } });
    assert.equal(hiddenOf(document, 'typeQuickLink'), false, 'link 恢复后按钮随之回归');
  });
});

describe('⑤ 配置广播实时重建 + 被撤按钮的激活筛选被清', () => {
  test('QAQ-11 激活文件筛选后广播关文件 → 筛选清回 all、按钮隐藏、列表刷新', async () => {
    const { api, document, handlers } = loadHarness({ history: makeHistory() });
    await flushAsync();
    handlers.quickAccessChanged({ image: true, link: true, file: true, pinned: false });
    const fileBtn = document.getElementById('typeQuickFile');
    fileBtn.dispatch('click', { target: fileBtn });
    assert.equal(api.getState().activeTypeFilter, 'file', '文件直达先激活筛选');
    handlers.quickAccessChanged({ image: true, link: true, file: false, pinned: false });
    assert.equal(hiddenOf(document, 'typeQuickFile'), true, '按钮实时撤下');
    assert.equal(api.getState().activeTypeFilter, 'all', '被撤按钮的激活筛选被清');
    assert.equal(itemIds(document).length, api.getState().fullHistory.length, '列表同步刷新为全量');
  });

  test('QAQ-12 激活链接筛选后广播关链接 → activeTagFilter 清空、列表刷新', async () => {
    const { api, document, handlers } = loadHarness({ history: makeHistory() });
    await flushAsync();
    const linkBtn = document.getElementById('typeQuickLink');
    linkBtn.dispatch('click', { target: linkBtn });
    assert.equal(api.getState().activeTagFilter, 'link');
    handlers.quickAccessChanged({ image: true, link: false, file: false, pinned: false });
    assert.equal(hiddenOf(document, 'typeQuickLink'), true);
    assert.equal(api.getState().activeTagFilter, null, '被撤链接按钮的标签筛选被清');
    assert.equal(itemIds(document).length, api.getState().fullHistory.length, '列表同步刷新');
  });
});
