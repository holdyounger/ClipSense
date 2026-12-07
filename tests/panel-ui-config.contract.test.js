'use strict';

/**
 * @file panel-ui-config.contract.test.js - 主面板 UI 元素托盘可配（2026-12-07 小M 拍板）
 *
 * 背景：小M 拍板主面板三个 UI 元素做成托盘菜单「界面」组可配显隐：
 *   ①统计徽章（showStatsBadge）③日期分组（showDateGroups）④标签 chips（showTagChips）；
 * ②待办角标/⑥搜索折叠/⑦视图胶囊明确不做。实现完全对齐昨日 quickAccess 直达项模式：
 * storage 扁平键 + 托盘 checkbox（keepOpen）+ 勾选写盘并广播 + 渲染层启动拉取 + 广播实时生效。
 *
 * 覆盖：
 *   ① 托盘「面板元素」三个 checkbox 勾选写对应扁平键并广播 panel-ui-changed
 *     （真执行 click 回调 → 真 _setPanelUi，storage 桩）
 *   ② 默认值全 true（未配置归一回落，老用户无感）+ setPanelUiConfig 扁平键浅合并写
 *   ③ 渲染层按配置生效：关日期分组 → renderHistory 不产分组头（条目平铺不丢）；
 *     关标签 chips → 条目无标签片（筛选浮层 #tagFilter 不受影响）；关徽章 → statsBadge 不显示
 *   ④ 托盘广播 panel-ui-changed 后实时生效（不经重拉）
 *
 * 做法：主进程侧直接读 src/main/index.ts / storage.ts 按方法名抽取方法体真执行
 *（同 quick-access-config.contract.test.js 口径，不依赖 dist 是否同步，行号漂移不影响）；
 * 渲染层侧用 ts.transpileModule 即时转译 src/renderer/*.ts 拼接装载（不经 dist）
 * + 最小 DOM 桩（querySelectorAll 按类名递归匹配，供包装层摘除断言）。
 *
 * 红灯纪律：①③在改动前失败——①找不到「面板元素」节点、③panelUiChanged 通道不存在
 *（ERR_ASSERTION），不是整文件崩溃（②的方法体抽取惰性执行，改动前仅②自身红）。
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

// ==================== 主进程侧：方法体抽取（同 quick-access-config 口径） ====================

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

// 面板元素方法体惰性抽取（2026-12-07）：改动前方法不存在 → 仅用到它的用例红，不炸整文件
let _panelUiStoreFns = null;
function panelUiStoreFns() {
  if (!_panelUiStoreFns) {
    _panelUiStoreFns = {
      get: new Function('ctx', methodBody(storageSrc,
        /\n  getPanelUiConfig\(\): PanelUiConfig \{([\s\S]*?)\n  \}/)),
      set: new Function('ctx', 'key', 'value', methodBody(storageSrc,
        /\n  setPanelUiConfig\(key: keyof PanelUiConfig, value: boolean\): void \{([\s\S]*?)\n  \}/,
        [[/: Record<keyof PanelUiConfig, string>/g, '']])),
    };
  }
  return _panelUiStoreFns;
}
function traySetPanelUiFn() {
  return new Function('ctx', 'console', 'key', 'value', methodBody(mainSrc,
    /\n  _setPanelUi\(key: 'showStatsBadge' \| 'showDateGroups' \| 'showTagChips', value: boolean\): void \{([\s\S]*?)\n  \}/,
    [[/_modDiag/g, 'console.warn']]));
}

const PANEL_UI_KEYS = ['showStatsBadge', 'showDateGroups', 'showTagChips'];

/** storage 桩：quickAccess 与 panelUi 两族 getter/setter 真（方法体），_writeConfig 记录扁平键 */
function makeStorage(over = {}) {
  const written = [];
  const state = {
    qa: { image: true, link: true, file: false, pinned: false },
    ...over,
  };
  const store = {
    _readConfig: () => ({ ...state.cfg }),
    _writeConfig: (patch) => { Object.assign(state.cfg, patch); written.push({ ...patch }); },
    getQuickAccess: () => ({ ...state.qa }),
    setQuickAccess: (k, v) => { state.qa[k] = v; },
    getPanelUiConfig: () => panelUiStoreFns().get(store),
    setPanelUiConfig: (k, v) => panelUiStoreFns().set(store, k, v),
    ...over,
  };
  state.cfg = over.cfg || {};
  return { store, written, state };
}

/** 序列化真执行：ctx 组装与 quick-access-config 同构 + 主面板发送桩 */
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
  const proxy = new Proxy(ctx, {
    get(target, prop) {
      if (prop in target) return target[prop];
      return () => []; // 未桩的模板依赖（toggleWindow/子菜单构造等）返回空数组（truthy 且可 .map）
    },
  });
  ctx._trayTemplate = () => runTemplate(proxy);
  proxy._setQuickAccess = (k, v) => { storage.setQuickAccess(k, v); };
  proxy._setPanelUi = (k, v) => traySetPanelUiFn()(proxy, quietConsole, k, v);
  // 模板经 self 缝 _panelUiPrefs 取面板元素初值（不直调 storage，兼容旧桩模式）
  proxy._panelUiPrefs = () => storage.getPanelUiConfig();
  const out = runSerialize(proxy);
  return { out, ctx, sent };
}

// ==================== 渲染层侧：TS 源码即时转译装载（不经 dist） ====================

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
  el.querySelector = (sel) => (el.querySelectorAll(sel) || [])[0] || null;
  // 类名选择器递归匹配（2026-12-07）：面板元素包装层经 querySelectorAll 摘除节点，断言同走此路径
  el.querySelectorAll = (sel) => {
    if (typeof sel !== 'string' || !sel.startsWith('.')) return [];
    const cls = sel.slice(1);
    const out = [];
    const walk = (n) => {
      for (const c of (n.children || [])) {
        if (String(c.className || '').split(/\s+/).includes(cls)) out.push(c);
        walk(c);
      }
    };
    walk(el);
    return out;
  };
  el.setAttribute = (k, v) => { el._attrs[k] = String(v); if (k === 'title') el.title = v; };
  el.getAttribute = (k) => (Object.prototype.hasOwnProperty.call(el._attrs, k) ? el._attrs[k] : null);
  el.hasAttribute = (k) => Object.prototype.hasOwnProperty.call(el._attrs, k);
  el.removeAttribute = (k) => { delete el._attrs[k]; };
  el.focus = () => {}; el.blur = () => {};
  el.remove = () => {
    if (!el.parentNode) return;
    const i = el.parentNode.children.indexOf(el);
    if (i >= 0) el.parentNode.children.splice(i, 1);
    el.parentNode = null;
  };
  el.setSelectionRange = (s, e) => { el._selection = [s, e]; };
  el.scrollTo = () => {};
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
      getQuickAccessConfig: async () => tagState.quickAccess,
      onQuickAccessChanged: (cb) => { handlers.quickAccessChanged = cb; },
      // 面板元素显隐配置通道（2026-12-07）：初值 null = 未配置（渲染层按默认降级）
      getPanelUiConfig: async () => tagState.panelUi,
      onPanelUiChanged: (cb) => { handlers.panelUiChanged = cb; },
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
  const tagState = { current: tagSettings, quickAccess: null, panelUi: null };
  const window = makeWindow(tagState);
  window._history = history;
  const navigator = { language: 'zh-CN' };
  const localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  const factory = new Function(
    'document', 'window', 'navigator', 'localStorage', 'module',
    'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
    SOURCES + '\n;return { t, getLang, filterHistory, refresh, updateStats,'
    + ' getState: () => ({ searchQuery, activeTagFilter, activeTypeFilter, fullHistory, panelUiCfg }) };',
  );
  const api = factory(document, window, navigator, localStorage, undefined,
    setTimeout, clearTimeout, setInterval, clearInterval);
  return { api, document, window, handlers: window._handlers, tagState };
}

const flushAsync = () => new Promise((resolve) => setImmediate(resolve));
const hasClass = (el, cls) => String(el.className || '').split(/\s+/).includes(cls);
const NOW = Date.now();

/** 数据集：跨两个自然日（分组头红检素材）+ link 标签条目（chips 红检素材） */
function makeHistory() {
  return [
    { id: 'd1', type: 'text', timestamp: NOW - 1000, text: 'today note', length: 10, tags: null },
    { id: 'd2', type: 'text', timestamp: NOW - 26 * 3600 * 1000, text: 'yesterday note', length: 14, tags: null },
    { id: 'd3', type: 'text', timestamp: NOW - 26 * 3600 * 1000 - 5000, text: 'https://example.com', length: 19, tags: ['link'] },
  ];
}
const listChildren = (doc) => doc.getElementById('list').children || [];
const listItems = (doc) => listChildren(doc).filter((c) => hasClass(c, 'item'));
const listDividers = (doc) => listChildren(doc).filter((c) => hasClass(c, 'date-divider'));
const listChipWraps = (doc) => doc.getElementById('list').querySelectorAll('.tag-chips');

// ==================== 用例 ====================

describe('① 托盘「面板元素」checkbox 勾选写扁平键并广播（真执行 click 回调）', () => {
  test('PU-01 界面组含「面板元素」节点，三个 checkbox（统计徽章/日期分组/标签 chips）初值全开', () => {
    const { store } = makeStorage();
    const { out } = serializeTray(store);
    const node = byLabel(out, '面板元素');
    assert.ok(node, '托盘模板含「面板元素」节点（红检：改动前此断言失败）');
    assert.equal(node.hasSubmenu, true, '面板元素为子菜单（checkbox 组）');
    const kids = node.children || [];
    assert.deepEqual(kids.map((k) => k.label), ['统计徽章', '日期分组', '标签 chips'], '三个 checkbox 顺序');
    for (const k of kids) {
      assert.equal(k.type, 'checkbox', `${k.label} 是 checkbox`);
      assert.equal(k.keepOpen, true, `${k.label} 点完不关窗（keepOpen 连续勾选语义）`);
    }
    assert.deepEqual(kids.map((k) => k.checked), [true, true, true], '初值全开（默认显示三元素）');
  });

  test('PU-02 勾选/取消「统计徽章」→ storage 写扁平键 showStatsBadge + 广播 panel-ui-changed', () => {
    const { store, written } = makeStorage();
    const { out, ctx, sent } = serializeTray(store);
    const node = byLabel(out, '面板元素');
    const badgeNode = (node.children || []).find((k) => k.label === '统计徽章');
    assert.ok(badgeNode && badgeNode.action, '「统计徽章」checkbox 带可回传 action');
    ctx._trayActions[badgeNode.action]({ checked: false });
    assert.deepEqual(written, [{ showStatsBadge: false }], '扁平键 showStatsBadge=false 落盘');
    assert.deepEqual(sent, [['panel-ui-changed', { showStatsBadge: false, showDateGroups: true, showTagChips: true }]],
      '广播 panel-ui-changed 且载荷含最新全量配置');
    ctx._trayActions[badgeNode.action]({ checked: true });
    assert.deepEqual(written[1], { showStatsBadge: true }, '重新勾选写 true');
    assert.equal(sent[1][1].showStatsBadge, true, '广播载荷同步回 true');
  });

  test('PU-03 取消「日期分组」「标签 chips」→ 各自扁平键落盘并广播', () => {
    const { store, written } = makeStorage();
    const { out, ctx, sent } = serializeTray(store);
    const node = byLabel(out, '面板元素');
    const groupsNode = (node.children || []).find((k) => k.label === '日期分组');
    const chipsNode = (node.children || []).find((k) => k.label === '标签 chips');
    ctx._trayActions[groupsNode.action]({ checked: false });
    ctx._trayActions[chipsNode.action]({ checked: false });
    assert.deepEqual(written, [{ showDateGroups: false }, { showTagChips: false }], '逐键独立落盘');
    assert.equal(sent.length, 2, '每次勾选各广播一次');
    assert.deepEqual(sent[1][1], { showStatsBadge: true, showDateGroups: false, showTagChips: false },
      '广播载荷为最新全量配置');
  });
});

describe('② storage.getPanelUiConfig 默认值与归一', () => {
  test('PU-04 未配置时三项全 true（归一回落，老用户无感）', () => {
    const { store } = makeStorage({ cfg: {} });
    assert.deepEqual(panelUiStoreFns().get(store),
      { showStatsBadge: true, showDateGroups: true, showTagChips: true }, '缺省回落全开');
  });

  test('PU-05 存量显式 false 逐键保留（不被默认吞掉）', () => {
    const { store } = makeStorage({ cfg: { showStatsBadge: false, showTagChips: false } });
    assert.deepEqual(panelUiStoreFns().get(store),
      { showStatsBadge: false, showDateGroups: true, showTagChips: false });
  });

  test('PU-06 setPanelUiConfig 写扁平键（_writeConfig 浅合并 patch 口径）', () => {
    const { store, written } = makeStorage({ cfg: { tagSettings: { enabled: true } } });
    panelUiStoreFns().set(store, 'showDateGroups', false);
    assert.deepEqual(written, [{ showDateGroups: false }]);
    assert.deepEqual(store._readConfig().tagSettings, { enabled: true }, '浅合并不动其他配置');
  });
});

describe('③ 渲染层按配置生效（非 CSS 硬藏）', () => {
  test('PU-07 默认（未配置）→ 日期分组头与条目标签片正常渲染，徽章显示', async () => {
    const { document } = loadHarness({ history: makeHistory() });
    await flushAsync();
    assert.ok(listDividers(document).length >= 1, '默认有日期分组头');
    assert.equal(listItems(document).length, 3, '条目全渲染');
    assert.ok(listChipWraps(document).length >= 1, 'link 条目带标签片');
    assert.ok(hasClass(document.getElementById('statsBadge'), 'stats-show'), '默认徽章显示');
  });

  test('PU-08 关日期分组 → renderHistory 不产分组头，条目平铺不丢', async () => {
    const { document, handlers } = loadHarness({ history: makeHistory() });
    await flushAsync();
    assert.equal(typeof handlers.panelUiChanged, 'function', 'panelUiChanged 广播通道存在（红检：改动前失败）');
    handlers.panelUiChanged({ showStatsBadge: true, showDateGroups: false, showTagChips: true });
    assert.equal(listDividers(document).length, 0, '分组头不再出现');
    assert.equal(listItems(document).length, 3, '条目平铺不丢（时间倒序本身不变）');
    handlers.panelUiChanged({ showStatsBadge: true, showDateGroups: true, showTagChips: true });
    assert.ok(listDividers(document).length >= 1, '重新开启分组头恢复');
  });

  test('PU-09 关标签 chips → 条目无标签片，筛选浮层 #tagFilter 不受影响', async () => {
    const { document, handlers } = loadHarness({ history: makeHistory() });
    await flushAsync();
    const filterChip = (document.getElementById('tagFilter').children || [])
      .find((c) => c.dataset && c.dataset.tag === 'link');
    assert.ok(filterChip, '浮层「链接」筛选 chip 存在（前置）');
    handlers.panelUiChanged({ showStatsBadge: true, showDateGroups: true, showTagChips: false });
    assert.equal(listChipWraps(document).length, 0, '条目上不再渲染标签片');
    const filterChipAfter = (document.getElementById('tagFilter').children || [])
      .find((c) => c.dataset && c.dataset.tag === 'link');
    assert.ok(filterChipAfter, '筛选浮层标签筛选功能不受影响（只是条目装饰不显示）');
    handlers.panelUiChanged({ showStatsBadge: true, showDateGroups: true, showTagChips: true });
    assert.ok(listChipWraps(document).length >= 1, '重新开启标签片恢复');
  });

  test('PU-10 关统计徽章 → statsBadge 不显示（stats-show 类摘除）；重开恢复', async () => {
    const { document, handlers } = loadHarness({ history: makeHistory() });
    await flushAsync();
    const badge = document.getElementById('statsBadge');
    assert.ok(hasClass(badge, 'stats-show'), '默认徽章显示（前置）');
    handlers.panelUiChanged({ showStatsBadge: false, showDateGroups: true, showTagChips: true });
    assert.equal(hasClass(badge, 'stats-show'), false, '徽章不渲染（回 display:none 基态）');
    handlers.panelUiChanged({ showStatsBadge: true, showDateGroups: true, showTagChips: true });
    assert.equal(hasClass(badge, 'stats-show'), true, '重开后徽章恢复');
  });
});

describe('④ 托盘广播后实时生效（不经重拉）', () => {
  test('PU-11 一次广播即生效：配置对象归一（缺省回落 true）+ 列表/徽章同步刷新', async () => {
    const { api, document, handlers } = loadHarness({ history: makeHistory() });
    await flushAsync();
    // 载荷缺键 → 防御性归一回落 true（与 storage 缺省口径一致）
    handlers.panelUiChanged({ showDateGroups: false });
    assert.equal(listDividers(document).length, 0, '广播关日期分组即时生效');
    assert.equal(api.getState().panelUiCfg.showTagChips, true, '缺键归一回 true');
    assert.equal(api.getState().panelUiCfg.showStatsBadge, true, '缺键归一回 true');
    // 非对象载荷 → 整体回落默认
    handlers.panelUiChanged(null);
    assert.ok(listDividers(document).length >= 1, '非法载荷回落默认后分组头恢复');
  });
});
