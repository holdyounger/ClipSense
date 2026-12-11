'use strict';
/**
 * todo-first-switch.contract.test.js - 首次剪切板→待办切换契约（2026-12-02 小M 实机报告）
 *
 * 症状：首次从剪切板切到待办，主面板仍显示为剪切板（之后的切换疑似正常）。
 *
 * 取证结论（本文件两部分对应两类成因）：
 * ① 逻辑类：真实执行 main.ts（TS 转译）+ 最小 DOM 桩，覆盖冷启动空数据、有数据、
 *    切换瞬间推送三条时序——switchPanel/renderActiveList/renderTodoList 分流在所有
 *    场景下都把待办内容画进 #list（修复前即绿，作为逻辑回归守卫保留）。
 * ② 视觉类：根因在转场 ghost——HEAD 版 CSS ghost 以默认 opacity:1 的旧内容快照盖满
 *    #list（动画未运行/卡顿时持续到 400ms 兜底摘除），且旧入场关键帧 from 带
 *    opacity:0，新内容在起始位移 38% 处不可见——首切的主导视觉仍是剪贴板。
 *    2026-12-02 修复：.view-ghost 基础态 opacity:0（只有滑出动画运行期间才由关键帧
 *    给出不透明度），动画不打跑/卡顿/被禁时 ghost 结构上不可能遮挡新视图。
 *    修复前该守卫用例应失败（红检见文件尾注释）。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const ROOT = path.join(__dirname, '..');
const CSS_PATH = process.env.MAIN_CSS || 'src/renderer/main.css';
const read = (p) => fs.readFileSync(path.isAbsolute(p) ? p : path.join(ROOT, p), 'utf8');
const css = read(CSS_PATH);
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '');

// ---- 真实源码装载（TS 转译，不依赖 dist 构建时点）----
const transpile = (p) => ts.transpileModule(read(path.join(ROOT, 'src/renderer', p)), {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None },
}).outputText;
const SOURCES = ['i18n.ts', 'renderer.ts', 'spring-anim.ts', 'entry-anim.ts', 'dock-anim.ts', 'header-hover-ui.ts', 'main.ts']
  .map(transpile).join('\n;\n');

// ---- 最小 DOM 桩（与 renderer-tags.dom.test.js 同构，按需增强）----
function makeClassList(el) {
  const readSet = () => new Set(String(el.className || '').split(/\s+/).filter(Boolean));
  const write = (set) => { el.className = [...set].join(' '); };
  return {
    add(...cs) { const s = readSet(); cs.forEach((c) => s.add(c)); write(s); },
    remove(...cs) { const s = readSet(); cs.forEach((c) => s.delete(c)); write(s); },
    toggle(c, force) {
      const s = readSet(); const has = s.has(c);
      const target = force === undefined ? !has : !!force;
      if (target) s.add(c); else s.delete(c); write(s); return target;
    },
    contains(c) { return readSet().has(c); },
  };
}

function makeElement(tagName) {
  const el = {
    tagName: String(tagName || 'div').toUpperCase(),
    children: [], parentNode: null, className: '', id: '', textContent: '', title: '',
    type: '', value: '', placeholder: '', hidden: false, scrollTop: 0, scrollHeight: 0,
    clientHeight: 100, style: {}, dataset: {}, isConnected: true, listeners: {}, _innerHTML: '',
    offsetWidth: 100,
  };
  el.classList = makeClassList(el);
  el.addEventListener = (t, fn) => { (el.listeners[t] = el.listeners[t] || []).push(fn); };
  el.removeEventListener = () => {};
  el.dispatch = (t, evt) => {
    const base = { target: el, currentTarget: el, stopPropagation() {}, preventDefault() {} };
    for (const fn of (el.listeners[t] || [])) fn(Object.assign(base, evt || {}));
  };
  el.appendChild = (child) => { child.parentNode = el; el.children.push(child); return child; };
  el.insertBefore = (child, ref) => {
    child.parentNode = el;
    const i = ref ? el.children.indexOf(ref) : -1;
    if (i >= 0) el.children.splice(i, 0, child); else el.children.push(child);
    return child;
  };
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
  el.querySelector = (sel) => {
    if (typeof sel !== 'string' || !sel.startsWith('.')) return null;
    const cls = sel.slice(1);
    const walk = (node) => {
      for (const c of node.children) {
        if (String(c.className || '').split(/\s+/).includes(cls)) return c;
        const f = walk(c); if (f) return f;
      }
      return null;
    };
    return walk(el);
  };
  el.querySelectorAll = (sel) => {
    if (typeof sel !== 'string' || !sel.startsWith('.')) return [];
    const cls = sel.slice(1); const out = [];
    const walk = (node) => { for (const c of node.children) { if (String(c.className || '').split(/\s+/).includes(cls)) out.push(c); walk(c); } };
    walk(el); return out;
  };
  el.setAttribute = (k, v) => { if (k === 'title') el.title = v; else el['_attr_' + k] = v; };
  el.getAttribute = (k) => (k === 'title' ? el.title : el['_attr_' + k]);
  el.getBoundingClientRect = () => ({ top: 0, bottom: 10, height: 10, width: 100, left: 0, right: 100 });
  el.focus = () => {}; el.blur = () => {}; el.scrollTo = () => {};
  el.remove = () => {
    if (!el.parentNode) return;
    const i = el.parentNode.children.indexOf(el);
    if (i >= 0) el.parentNode.children.splice(i, 1);
    el.parentNode = null; el.isConnected = false;
  };
  Object.defineProperty(el, 'innerHTML', {
    get() { return el._innerHTML; },
    set(v) {
      el._innerHTML = String(v);
      el.children.length = 0; // 仿真真实 DOM：innerHTML 全量重建清空子节点
      if (el._innerHTML) {
        const marks = el._innerHTML.match(/class="([^"]+)"/g) || [];
        for (const m of marks.slice(0, 20)) {
          const c = makeElement('div');
          c.className = m.slice(7, -1).split(' ')[0];
          c.parentNode = el; el.children.push(c);
        }
      }
    },
  });
  return el;
}

function makeDocument() {
  const registry = new Map();
  const doc = {
    visibilityState: 'visible', listeners: {}, body: makeElement('body'),
    createElement: (t) => makeElement(t),
    getElementById(id) {
      if (!registry.has(id)) { const el = makeElement('div'); el.id = id; registry.set(id, el); }
      return registry.get(id);
    },
    addEventListener(t, fn) { (doc.listeners[t] = doc.listeners[t] || []).push(fn); },
    removeEventListener() {},
    querySelectorAll: () => [],
    activeElement: null,
    dispatch(t, evt) {
      const base = { target: doc.body, stopPropagation() {}, preventDefault() {} };
      for (const fn of (doc.listeners[t] || [])) fn(Object.assign(base, evt || {}));
    },
  };
  return doc;
}

function makeWindow(history) {
  const handlers = {};
  const win = {
    _handlers: handlers, _history: history,
    clipboardAPI: {
      platform: 'win32',
      getHistory: async () => win._history,
      copyItem: async () => ({ ok: true }), copyItemPath: async () => ({ ok: true }),
      simulateInput: async () => ({ ok: true }), removeItem: async () => ({}),
      clearHistory: async () => ({}), openExternal: async () => ({ ok: true }),
      openFileLocation: async () => ({ ok: true }), openPath: async () => ({}),
      getFileIcon: async () => null, getFilePreview: async () => null,
      focusSearch: async () => true, blurSearch: async () => true,
      setSearchActive: () => {}, setPinned: async () => true, verifyPinned: async () => false,
      getCountdown: async () => ({ isCountingDown: false, remainingMs: null }),
      mouseEnter: () => {}, mouseLeave: () => {}, diagHit: () => {},
      getWindowBounds: async () => null, updateDraggedPosition: async () => true,
      dragStart: async () => true, dragEnd: async () => true,
      getBackgroundPattern: async () => null, getTagRules: async () => [],
      getTagSettings: async () => null, getWelcomeState: async () => ({}),
      getLang: async () => 'zh-CN', setWelcomeShown: async () => ({}),
      setAltPassTipShown: async () => ({}), setOverlayActive: () => {},
      setItemTodo: async () => ({ ok: true }), removeItemTodo: async () => ({ ok: true }),
      toggleTodoComplete: async () => ({ ok: true }), toggleItemPin: async () => ({ ok: true }),
      requestEntryPulse: () => {}, validateTagRule: async () => ({ ok: true }),
      setTagRules: async () => ({ ok: true }),
      onHistoryUpdated: (cb) => { handlers.historyUpdated = cb; },
      onCountdownUpdate: () => {}, onTagSettingsUpdated: (cb) => { handlers.tagSettingsUpdated = cb; },
      onTagRulesUpdated: () => {}, onLangChanged: () => {}, onWindowOpacity: () => {},
      onWindowVisibility: () => {}, onHeaderHover: () => {}, onAboutShow: () => {},
      onBackgroundPatternChanged: () => {}, onModifierPassthrough: () => {},
      onTagRulesManagerOpen: () => {},
    },
  };
  return win;
}

const NOW = Date.now();
const TODO_ITEM = {
  id: 't1', type: 'text', timestamp: NOW - 2000, text: '明天上午同步评审纪要', length: 11, tags: [],
  todo: { title: '同步评审纪要', dueText: '', dueLabel: '', priority: 'medium', tags: [], completed: false, createdAt: NOW },
};
const CLIP_ITEMS = [
  { id: 'c1', type: 'text', timestamp: NOW, text: 'clipboard item one', length: 18, tags: ['snippet'] },
  { id: 'c2', type: 'text', timestamp: NOW - 1000, text: 'clipboard item two', length: 18, tags: [] },
];

function loadHarness({ history = [] } = {}) {
  const document = makeDocument();
  const window = makeWindow(history);
  const navigator = { language: 'zh-CN' };
  const localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  const factory = new Function(
    'document', 'window', 'navigator', 'localStorage', 'module',
    'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
    'requestAnimationFrame', 'MutationObserver', 'getComputedStyle',
    SOURCES + '\n;return { getState: () => ({ activePanel, fullHistory }) };',
  );
  const api = factory(
    document, window, navigator, localStorage, undefined,
    setTimeout, clearTimeout, setInterval, clearInterval,
    (fn) => setTimeout(fn, 0),
    function MutationObserverStub() { this.observe = () => {}; this.disconnect = () => {}; },
    () => ({}),
  );
  return { api, document, window };
}

const flushAsync = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
const classNames = (el) => el.children.map((c) => String(c.className));
const hasTodoRows = (listEl) => classNames(listEl).some((c) => c.includes('todo-row'));
const hasClipItems = (listEl) => classNames(listEl).some((c) => c.includes('item') && !c.includes('view-ghost'));

// ==================== ① 逻辑类：真实执行 main.ts ====================
describe('首次剪切板→待办切换·逻辑契约（真执行 main.ts）', () => {
  test('冷启动：fullHistory 空 → 数据经推送填充后，首次点击胶囊 #list 为待办视图', async () => {
    const { api, document, window } = loadHarness({ history: [] });
    await flushAsync();
    const listEl = document.getElementById('list');
    window._handlers.historyUpdated([CLIP_ITEMS[0], TODO_ITEM]); // 冷启动首条数据经 onHistoryUpdated 到达
    await flushAsync();
    assert.equal(api.getState().activePanel, 'clipboard');
    document.getElementById('viewSwitch').dispatch('click'); // 首次切换（main.ts 胶囊入口）
    assert.equal(api.getState().activePanel, 'todo');
    assert.ok(hasTodoRows(listEl), '首次切换后 #list 应为待办行');
    assert.ok(!hasClipItems(listEl), '首次切换后 #list 不得残留剪贴板条目（ghost 快照除外）');
  });

  test('有数据冷启动（getHistory 已填充）：首次切换内容正确，直系子节点除 ghost 外全是待办结构', async () => {
    const { api, document } = loadHarness({ history: [...CLIP_ITEMS, TODO_ITEM] });
    await flushAsync();
    const listEl = document.getElementById('list');
    assert.ok(hasClipItems(listEl), '启动后应为剪贴板视图');
    document.getElementById('viewSwitch').dispatch('click');
    assert.equal(api.getState().activePanel, 'todo');
    const nonGhost = listEl.children.filter((c) => !String(c.className).includes('view-ghost'));
    assert.ok(nonGhost.length > 0, '应有新视图内容');
    assert.ok(nonGhost.every((c) => /todo-|empty/.test(String(c.className))),
      '除 ghost 外的直系子节点应为待办结构，实际: ' + nonGhost.map((c) => c.className).join(','));
    assert.ok(hasTodoRows(listEl));
  });

  test('切换瞬间 onHistoryUpdated 推送不得冲掉待办视图（renderActiveList 分流）', async () => {
    const { api, document, window } = loadHarness({ history: [...CLIP_ITEMS, TODO_ITEM] });
    await flushAsync();
    const listEl = document.getElementById('list');
    document.getElementById('viewSwitch').dispatch('click');
    window._handlers.historyUpdated([CLIP_ITEMS[0], TODO_ITEM]); // 600ms 轮询/新剪贴板在转场窗口内到达
    await flushAsync();
    assert.equal(api.getState().activePanel, 'todo');
    assert.ok(hasTodoRows(listEl), '推送后 #list 仍应为待办视图');
    assert.ok(!hasClipItems(listEl), '推送不得把剪贴板条目画回 #list');
  });

  test('转场结束后：ghost 被摘除、#list 无 view-enter-* 残留类、待办内容完整', async () => {
    const { document } = loadHarness({ history: [...CLIP_ITEMS, TODO_ITEM] });
    await flushAsync();
    const listEl = document.getElementById('list');
    document.getElementById('viewSwitch').dispatch('click');
    await new Promise((r) => setTimeout(r, 450)); // > switchPanel 400ms 兜底清理
    assert.ok(!classNames(listEl).some((c) => c.includes('view-ghost')), 'ghost 应被摘除');
    assert.ok(!listEl.classList.contains('view-enter-right') && !listEl.classList.contains('view-enter-left'),
      '不得残留 view-enter-* 类');
    assert.ok(hasTodoRows(listEl), '转场结束后待办内容完整');
  });
});

// ==================== ② 视觉类：转场 CSS 契约（红检来源） ====================
describe('首次切换·转场 CSS 视觉安全契约', () => {
  test('C1 .view-ghost 基础态必须 opacity:0——动画未运行/卡顿时不得遮挡新视图（2026-12-02 修复）', () => {
    const base = css.slice(css.indexOf('.view-ghost {'), css.indexOf('.view-ghost {') + 600);
    const block = stripComments(base.slice(0, base.indexOf('}')));
    assert.match(block, /opacity:\s*0/, 'ghost 基础态必须不可见：不透明度只由滑出动画关键帧给出，'
      + '否则动画未运行时以默认 opacity:1 盖住新视图（首切「还是剪贴板」的兜底根因）');
  });

  test('C2 新内容滑入关键帧不得含 opacity 渐变（首帧即可见，不只依赖 ghost 淡出）', () => {
    for (const kf of ['view-ghost-in-right', 'view-ghost-in-left']) {
      const seg = css.slice(css.indexOf('@keyframes ' + kf), css.indexOf('@keyframes ' + kf) + 160);
      assert.doesNotMatch(seg, /opacity/, kf + ' 不得依赖 opacity 渐显——ghost 未按预期淡出时新内容必须可读');
    }
  });

  test('C3 reduced-motion 下 ghost 显式隐藏（不回归 2026-12-02 修复）', () => {
    const rm = css.indexOf('prefers-reduced-motion');
    const ghostRule = css.indexOf('.view-ghost.out-left, .view-ghost.out-right', rm);
    assert.ok(ghostRule > 0, '减弱动效块内应有 ghost 专属规则');
    assert.match(css.slice(ghostRule, ghostRule + 200), /opacity:\s*0\s*!important/,
      'animation:none 会让 ghost 停在默认 opacity，必须显式隐藏');
  });

  test('C4 转场设计意图保留：滑入/滑出关键帧与 ghost 覆盖机制存在（不回归胶囊滑动转场）', () => {
    assert.match(css, /@keyframes\s+view-slide-out-left/);
    assert.match(css, /@keyframes\s+view-slide-out-right/);
    assert.match(css, /\.view-ghost\s*\{[^}]*position:\s*absolute/);
    assert.match(css, /\.list\.view-enter-right > :not\(\.view-ghost\)\s*\{[^}]*animation:/);
  });
});

// ==================== ③ 滚动重绘类：真实元素桩复现「首切+下滑」链路（2026-12-02） ====================
// 旧桩三盲区导致本链路假绿：① getElementById 对未知 id 凭空造元素（掩盖真实 DOM null）；
// ② querySelector 只认 .class（[data-load-more] 永远找不到）；③ click 不冒泡（哨兵 click
// 到不了 #list 委托）且 innerHTML getter 不序列化程序化子树（oldHtml 快照恒空 → ghost
// 永远不带哨兵）。本节桩按 index.html 真实 id 建表、支持 [data-x] 选择器与事件冒泡、
// innerHTML 读序列化/写解析（对齐真实 DOM），使「切待办 → 钉制 scroll 事件 → ghost 内哨兵
// 被代点 → renderHistory 直调绕过 renderActiveList」整条链路可达。

const HTML_IDS = new Set((read('src/renderer/index.html').match(/id="([^"]+)"/g) || [])
  .map((s) => s.slice(4, -1)));

const escHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const kebab = (k) => k.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
const camel = (k) => k.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

function matchesReal(el, sel) {
  if (sel.startsWith('.')) return String(el.className || '').split(/\s+/).includes(sel.slice(1));
  if (sel.startsWith('#')) return el.id === sel.slice(1);
  if (sel.startsWith('[data-')) return el.dataset[camel(sel.slice(6, -1))] !== undefined;
  return el.tagName === sel.toUpperCase();
}
function queryAllReal(el, sel, out) {
  for (const c of el.children) { if (matchesReal(c, sel)) out.push(c); queryAllReal(c, sel, out); }
  return out;
}
function serializeReal(el) {
  const attrs = [];
  if (el.id) attrs.push(`id="${el.id}"`);
  if (el.className) attrs.push(`class="${el.className}"`);
  for (const [k, v] of Object.entries(el.dataset)) attrs.push(`data-${kebab(k)}="${v}"`);
  if (el.title) attrs.push(`title="${el.title}"`);
  const tag = el.tagName.toLowerCase();
  const inner = el.children.length
    ? el.children.map(serializeReal).join('')
    : escHtml(el.textContent || '');
  return `<${tag}${attrs.length ? ' ' + attrs.join(' ') : ''}>${inner}</${tag}>`;
}
// 极简解析：只消费本桩 serializeReal 的良构输出（测试自产自销，不需通用 HTML 解析器）
function parseRealInto(parent, html) {
  const stack = [parent];
  const tokenRe = /<\/?([a-zA-Z][a-zA-Z0-9]*)((?:\s+[a-zA-Z-]+(?:="[^"]*")?)*)\s*>|([^<]+)/g;
  let m;
  while ((m = tokenRe.exec(String(html))) !== null) {
    if (m[3] !== undefined) {
      const top = stack[stack.length - 1];
      top.textContent = (top.textContent || '') + m[3];
      continue;
    }
    if (m[0].startsWith('</')) { if (stack.length > 1) stack.pop(); continue; }
    const el = makeRealElement(m[1]);
    const attrRe = /([a-zA-Z-]+)(?:="([^"]*)")?/g;
    let a;
    while ((a = attrRe.exec(m[2] || '')) !== null) {
      if (a[1] === 'class') el.className = a[2] !== undefined ? a[2] : '';
      else if (a[1] === 'id') el.id = a[2] || '';
      else if (a[1].startsWith('data-')) el.dataset[camel(a[1].slice(5))] = a[2] || '';
      else if (a[1] === 'title') el.title = a[2] || '';
    }
    const top = stack[stack.length - 1];
    el.parentNode = top; top.children.push(el);
    stack.push(el);
  }
}

function makeRealElement(tagName) {
  const el = {
    tagName: String(tagName || 'div').toUpperCase(),
    children: [], parentNode: null, className: '', id: '', textContent: '', title: '',
    type: '', value: '', hidden: false, scrollTop: 0, scrollHeight: 0, clientHeight: 100,
    dataset: {}, listeners: {}, isConnected: true, offsetWidth: 100, _itemData: undefined,
    style: { setProperty() {}, removeProperty() {} },
  };
  el.classList = makeClassList(el);
  el.addEventListener = (t, fn) => { (el.listeners[t] = el.listeners[t] || []).push(fn); };
  el.removeEventListener = () => {};
  // 事件冒泡：真实 DOM 中 sentinel.click() 从哨兵逐层冒泡到 #list 委托（旧桩不冒泡=盲区）
  el.dispatch = (t, evt) => {
    let node = el;
    while (node) {
      for (const fn of (node.listeners[t] || [])) {
        fn(Object.assign({}, evt || {}, {
          target: el, currentTarget: node, stopPropagation() {}, preventDefault() {},
        }));
      }
      node = node.parentNode;
    }
  };
  el.click = () => el.dispatch('click');
  el.appendChild = (child) => { child.parentNode = el; el.children.push(child); return child; };
  el.insertBefore = (child, ref) => {
    child.parentNode = el;
    const i = ref ? el.children.indexOf(ref) : -1;
    if (i >= 0) el.children.splice(i, 0, child); else el.children.push(child);
    return child;
  };
  el.closest = (sel) => {
    if (typeof sel !== 'string') return null;
    let node = el;
    while (node) { if (matchesReal(node, sel)) return node; node = node.parentNode; }
    return null;
  };
  el.contains = (node) => { let n = node; while (n) { if (n === el) return true; n = n.parentNode; } return false; };
  el.querySelector = (sel) => (typeof sel === 'string' ? queryAllReal(el, sel, [])[0] || null : null);
  el.querySelectorAll = (sel) => (typeof sel === 'string' ? queryAllReal(el, sel, []) : []);
  el.setAttribute = (k, v) => { if (k === 'title') el.title = v; else if (k.startsWith('data-')) el.dataset[camel(k.slice(5))] = v; else el['_attr_' + k] = v; };
  el.getAttribute = (k) => (k === 'title' ? el.title : k.startsWith('data-') ? el.dataset[camel(k.slice(5))] : el['_attr_' + k]);
  el.getBoundingClientRect = () => ({ top: 0, bottom: 10, height: 10, width: 100, left: 0, right: 100 });
  el.focus = () => {}; el.blur = () => {}; el.scrollTo = () => {};
  el.remove = () => {
    if (!el.parentNode) return;
    const i = el.parentNode.children.indexOf(el);
    if (i >= 0) el.parentNode.children.splice(i, 1);
    el.parentNode = null; el.isConnected = false;
  };
  Object.defineProperty(el, 'innerHTML', {
    get() { return serializeReal(el); }, // 真实 DOM 语义：程序化子树也可序列化（旧桩返回空串=盲区）
    set(v) {
      el.children.length = 0;
      el.textContent = '';
      parseRealInto(el, String(v));
    },
  });
  return el;
}

/** getElementById 按 index.html 真实 id 建表，未知 id 返回 null（对齐真实 DOM，旧桩盲区） */
function makeRealDocument() {
  const registry = new Map();
  for (const id of HTML_IDS) { const el = makeRealElement('div'); el.id = id; registry.set(id, el); }
  return {
    visibilityState: 'visible', listeners: {}, body: makeRealElement('body'),
    createElement: (t) => makeRealElement(t),
    getElementById: (id) => registry.get(id) || null,
    addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); },
    removeEventListener() {},
    querySelectorAll: () => [],
    activeElement: null,
  };
}

function loadRealHarness({ history = [] } = {}) {
  const document = makeRealDocument();
  const window = makeWindow(history);
  const navigator = { language: 'zh-CN' };
  const localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  const factory = new Function(
    'document', 'window', 'navigator', 'localStorage', 'module',
    'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
    'requestAnimationFrame', 'MutationObserver', 'getComputedStyle',
    SOURCES + '\n;return { getState: () => ({ activePanel, fullHistory }), getPageRendered: () => pageRendered };',
  );
  const api = factory(
    document, window, navigator, localStorage, undefined,
    setTimeout, clearTimeout, setInterval, clearInterval,
    (fn) => setTimeout(fn, 0),
    function MutationObserverStub() { this.observe = () => {}; this.disconnect = () => {}; },
    () => ({}),
  );
  return { api, document, window };
}

// >50 条普通条目：PAGE_SIZE=50、pageRendered 初始 50 → 首屏剪贴板渲染带 [data-load-more] 哨兵
const CLIP_MANY = Array.from({ length: 60 }, (_, i) => ({
  id: 'm' + i, type: 'text', timestamp: NOW - 3000 - i * 1000, text: 'batch item ' + i, length: 13, tags: [],
}));
const countItems = (listEl) => listEl.children.filter((c) => String(c.className).split(/\s+/).includes('item')).length;

describe('首切必现·滚动重绘链路（真实元素桩，2026-12-02）', () => {
  test('R1 滚动重绘：切到待办后 ghost 存活窗内的 scroll 事件不得把 #list 重绘成剪贴板', async () => {
    const { api, document } = loadRealHarness({ history: [...CLIP_MANY, TODO_ITEM] });
    await flushAsync();
    const listEl = document.getElementById('list');
    assert.ok(listEl.querySelector('[data-load-more]'), '前置：>50 条普通条目时剪贴板视图应有分页哨兵');
    listEl.scrollTop = 60; // 「下滑一点」：列表被滚动过（钉制 scroll 的前提条件）
    document.getElementById('viewSwitch').dispatch('click'); // 真实胶囊入口首切
    assert.equal(api.getState().activePanel, 'todo');
    assert.ok(hasTodoRows(listEl), '切换本身应画出待办行');
    // 切视图清空 innerHTML → scrollTop 钉制/惯性 → 异步 scroll（待办列表矮，nearBottom 恒真）
    listEl.scrollTop = 0; listEl.scrollHeight = 200; listEl.clientHeight = 500;
    listEl.dispatch('scroll');
    assert.ok(hasTodoRows(listEl), 'ghost 窗内 scroll 不得触发剪贴板重绘（触发端守卫）');
    const ghost = listEl.children.find((c) => String(c.className).includes('view-ghost'));
    if (ghost) {
      assert.equal(ghost.querySelectorAll('[data-load-more]').length, 0, 'ghost 快照不得携带哨兵（载体端净化）');
    }
    assert.ok(!hasClipItems(listEl), '#list 不得被剪贴板内容覆盖');
  });

  test('R2 载体端净化：切待办后 ghost 快照不携带 [data-load-more]（2026-12-02）', async () => {
    const { document } = loadRealHarness({ history: [...CLIP_MANY, TODO_ITEM] });
    await flushAsync();
    const listEl = document.getElementById('list');
    assert.ok(listEl.querySelector('[data-load-more]'), '前置：剪贴板视图有哨兵');
    document.getElementById('viewSwitch').dispatch('click');
    const ghost = listEl.children.find((c) => String(c.className).includes('view-ghost'));
    assert.ok(ghost, '应有转场 ghost');
    assert.equal(ghost.querySelectorAll('[data-load-more]').length, 0, 'ghost 内不得残留分页哨兵');
  });

  test('R3 不回归：剪贴板视图贴底滚动仍自动加载下一页（守卫不得误伤正常分页）', async () => {
    const { api, document } = loadRealHarness({ history: [...CLIP_MANY, TODO_ITEM] });
    await flushAsync();
    const listEl = document.getElementById('list');
    assert.equal(api.getState().activePanel, 'clipboard');
    const before = countItems(listEl);
    listEl.scrollTop = 400; listEl.scrollHeight = 1000; listEl.clientHeight = 500; // 距底 100 < 120
    listEl.dispatch('scroll');
    assert.equal(api.getPageRendered(), Math.min(100, 61), 'pageRendered 应增长到数据量上限');
    const after = countItems(listEl);
    assert.ok(after > before, `贴底滚动应追加条目（${before} → ${after}）`);
    assert.equal(listEl.querySelector('[data-load-more]'), null, '全部加载完后哨兵消失');
  });

  test('R4 真实元素桩：未知 id 返回 null，模块装载与首切不依赖桩盲区', async () => {
    const { api, document } = loadRealHarness({ history: [CLIP_ITEMS[0], TODO_ITEM] });
    await flushAsync();
    assert.equal(document.getElementById('no-such-id-anywhere'), null, '未知 id 必须返回 null（真实 DOM 语义）');
    const listEl = document.getElementById('list');
    document.getElementById('viewSwitch').dispatch('click');
    assert.equal(api.getState().activePanel, 'todo');
    assert.ok(hasTodoRows(listEl), '真实 id 注册表下首切仍应成功');
  });

  test('R5 静态守卫：滚动自动加载必须带视图/ghost 双守卫，ghost 快照必须剥离哨兵（防回归）', () => {
    const src = read('src/renderer/main.ts');
    assert.match(src, /activePanel === 'clipboard' && !sentinel\.closest\('\.view-ghost'\)/,
      'listEl.scroll 自动加载缺视图/ghost 守卫会复现首切覆盖');
    assert.match(src, /ghost\.querySelectorAll\('\[data-load-more\]'\)\.forEach/,
      'ghost 快照必须剥离分页哨兵');
  });
});

/*
 * 红检（2026-12-02）：修复前副本 /tmp/main.css.prefix（仅缺 .view-ghost 基础 opacity:0）：
 *   MAIN_CSS=/tmp/main.css.prefix node --test tests/todo-first-switch.contract.test.js
 *   → C1 失败（其余用例通过：逻辑层经夹具实证无缺陷，C2/C3/C4 为 2026-12-02 12:35
 *     批次已落盘的守卫，本文件收编防回退）。修复后全绿。
 */
