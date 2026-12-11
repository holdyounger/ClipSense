'use strict';
/**
 * todo-due-date.contract.test.js - 待办到期日随时间更新契约（2026-12-03）
 *
 * 缺陷：相对日期在创建时刻被固化为 dueLabel 文本快照——昨天添加的待办写「明天」，
 *       今天仍显示「明天」，永不过期、永不更新。
 * 修复：parseTodo 额外产绝对到期时间 dueAt（epoch ms）；renderTodoList 的 meta 按
 *       当前日期动态推导（今天/明天/后天/M月D日 + 已过期）；无 dueAt 的遗留条目用
 *       createdAt 作参考时间现场重算（不写盘）。
 *
 * 红检（修复前 ①② 应红；/tmp 下放 git show HEAD: 的修复前副本）：
 *   TODO_UTILS_TS=/tmp/todo-redcheck/todo-utils.ts MAIN_TS=/tmp/todo-redcheck/main.ts \
 *     node --test tests/todo-due-date.contract.test.js
 * 真实执行源码：todo-utils.ts（纯函数直载）+ main.ts（TS 转译 + 最小 DOM 桩，
 * 与 todo-edit.contract.test.js 同构）。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const ROOT = path.join(__dirname, '..');
const UTILS_TS = process.env.TODO_UTILS_TS || 'src/renderer/todo-utils.ts';
const MAIN_TS = process.env.MAIN_TS || 'src/renderer/main.ts';
const read = (p) => fs.readFileSync(path.isAbsolute(p) ? p : path.join(ROOT, p), 'utf8');
const DAY = 86400000;
const startOfToday = (ts) => { const d = new Date(ts); d.setHours(0, 0, 0, 0); return d.getTime(); };

// ---- Part A：todo-utils 纯函数直载（转译后挂 module.exports） ----
function loadUtils() {
  const out = ts.transpileModule(read(UTILS_TS), {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None },
  }).outputText;
  const m = { exports: {} };
  new Function('module', 'window', out)(m, undefined);
  return m.exports;
}

describe('parseTodo 产出绝对到期时间 dueAt（2026-12-03）', () => {
  test('① parseTodo 带 reference：昨天 23:59 创建的「明天下午3点」→ 次日 15:00', () => {
    const utils = loadUtils();
    const ref = new Date(2026, 11, 2, 23, 59, 0).getTime(); // 2026-12-02 23:59（创建时刻）
    const p = utils.parseTodo('明天下午3点交报告', ref);
    assert.equal(typeof p.dueAt, 'number', 'parseTodo 应产 dueAt（修复前无此字段 → 红）');
    assert.equal(p.dueAt, new Date(2026, 11, 3, 15, 0, 0).getTime(),
      'dueAt 应为创建日 +1 天的 15:00，而非按运行时刻漂移');
    assert.equal(p.createdAt, ref, 'reference 同时注入 createdAt（确定性）');
    assert.equal(p.dueLabel, '明天 15:00', 'dueLabel 静态口径不变（兼容回退用）');
  });

  test('①b dueAt 词汇表覆盖（与抽取器同词汇，不发明新词）', () => {
    const utils = loadUtils();
    const refD = new Date(2026, 11, 3, 10, 0, 0); // 2026-12-03 10:00（星期几由 Date 自身决定）
    const ref = refD.getTime();
    const eq = (a, b, msg) => assert.equal(a, b, msg);
    eq(utils.parseTodo('今天下午3点开会', ref).dueAt, new Date(2026, 11, 3, 15, 0).getTime(), '今天→当日');
    eq(utils.parseTodo('后天上午9点', ref).dueAt, new Date(2026, 11, 5, 9, 0).getTime(), '后天→+2天');
    // 周X → 下一个对应星期（动态推导，不依赖真实日历）
    const friAhead = (5 - refD.getDay() + 7) % 7;
    const friBase = new Date(2026, 11, 3); friBase.setDate(friBase.getDate() + friAhead);
    eq(utils.parseTodo('周五交周报', ref).dueAt, friBase.getTime(), '周X→下一个对应星期');
    // 周X 同日：钟点未过 → 当日；钟点已过 → 下周同日（「下一个对应星期」）
    const thuAhead = (4 - refD.getDay() + 7) % 7;
    const thuBase = new Date(2026, 11, 3); thuBase.setDate(thuBase.getDate() + thuAhead);
    eq(utils.parseTodo('周四下午3点', ref).dueAt, thuBase.getTime() + 15 * 3600000, '同日钟点未过→当日');
    const thuLate = new Date(2026, 11, 3, 16, 0, 0).getTime();
    const thuLateExpect = thuAhead === 0
      ? (() => { const d = new Date(2026, 11, 3); d.setDate(d.getDate() + 7); return d.getTime() + 15 * 3600000; })()
      : thuBase.getTime() + 15 * 3600000;
    eq(utils.parseTodo('周四下午3点', thuLate).dueAt, thuLateExpect, '同日钟点已过→下周同日');
    eq(utils.parseTodo('12月5日交报告', ref).dueAt, new Date(2026, 11, 5, 0, 0).getTime(), 'M月D日→今年');
    eq(utils.parseTodo('1月5日交报告', ref).dueAt, new Date(2027, 0, 5, 0, 0).getTime(), '跨年→明年');
    // 仅钟点（今晚8点抽出为「晚上8点」）：未过→当日；已过→顺延一天
    eq(utils.parseTodo('晚上8点跑步', ref).dueAt, new Date(2026, 11, 3, 20, 0).getTime(), '仅钟点未过→当日');
    const late = new Date(2026, 11, 3, 21, 0, 0).getTime();
    eq(utils.parseTodo('晚上8点跑步', late).dueAt, new Date(2026, 11, 4, 20, 0).getTime(), '仅钟点已过→次日');
  });

  test('①c 不可解析日期片段不带 dueAt', () => {
    const utils = loadUtils();
    const p = utils.parseTodo('修复登录页报错', new Date(2026, 11, 3, 10, 0).getTime());
    assert.equal(Object.prototype.hasOwnProperty.call(p, 'dueAt'), false, '无日期片段不得产 dueAt');
  });
});

describe('formatTodoDueLabel 动态推导（2026-12-03）', () => {
  const utils = loadUtils();
  const now = new Date(2026, 11, 3, 10, 0, 0).getTime(); // 2026-12-03 10:00
  const eq = (a, b, msg) => assert.equal(a, b, msg);

  test('diff 0/1/2 → 今天/明天/后天，时刻保留原有时分', () => {
    eq(utils.formatTodoDueLabel({ dueAt: new Date(2026, 11, 3, 15).getTime(), dueText: '明天下午3点' }, now), '今天 15:00');
    eq(utils.formatTodoDueLabel({ dueAt: new Date(2026, 11, 4, 15).getTime(), dueText: '明天下午3点' }, now), '明天 15:00');
    eq(utils.formatTodoDueLabel({ dueAt: new Date(2026, 11, 5, 15).getTime(), dueText: '明天下午3点' }, now), '后天 15:00');
  });

  test('超出 → M月D日（跨年加年份）；已过 → 追加「· 已过期」', () => {
    eq(utils.formatTodoDueLabel({ dueAt: new Date(2026, 11, 20, 15).getTime(), dueText: '明天下午3点' }, now), '12月20日 15:00');
    eq(utils.formatTodoDueLabel({ dueAt: new Date(2027, 0, 5, 15).getTime(), dueText: '明天下午3点' }, now), '2027年1月5日 15:00');
    eq(utils.formatTodoDueLabel({ dueAt: new Date(2026, 11, 2, 15).getTime(), dueText: '明天下午3点' }, now), '12月2日 15:00 · 已过期');
    eq(utils.formatTodoDueLabel({ dueAt: new Date(2026, 11, 3, 0).getTime(), dueText: '明天' }, now), '今天', '当日零点不算过期');
  });

  test('无钟点保留时段词；遗留无 dueAt 用 createdAt 现场重算；都取不到回退 dueLabel', () => {
    eq(utils.formatTodoDueLabel({ dueAt: new Date(2026, 11, 4, 0).getTime(), dueText: '明天中午' }, now), '明天 中午');
    eq(utils.formatTodoDueLabel(
      { dueText: '明天下午3点', dueLabel: '明天 15:00', createdAt: new Date(2026, 11, 2, 23, 59).getTime() }, now,
    ), '今天 15:00', '昨天 23:59 创建的「明天」今天显示今天');
    eq(utils.formatTodoDueLabel({ dueLabel: '随时跟进' }, now), '随时跟进', '取不到绝对时间回退 dueLabel 原文');
    eq(utils.formatTodoDueLabel({}, now), '', '无任何到期信息为空');
  });
});

// ---- Part B：真实执行 main.ts 的展示/编辑契约（最小 DOM 桩，与 todo-edit.contract.test.js 同构） ----
const rendererTs = read('src/renderer/renderer.ts');
const transpile = (p) => ts.transpileModule(read(p), {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None },
}).outputText;
const SOURCES = ['src/renderer/i18n.ts', UTILS_TS, 'src/renderer/renderer.ts',
  'src/renderer/spring-anim.ts', 'src/renderer/entry-anim.ts', 'src/renderer/dock-anim.ts',
  'src/renderer/header-hover-ui.ts', MAIN_TS].map(transpile).join('\n;\n');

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
    type: '', value: '', placeholder: '', hidden: false, disabled: false,
    scrollTop: 0, scrollHeight: 0, clientHeight: 100, style: {}, dataset: {},
    isConnected: true, listeners: {}, _innerHTML: '', offsetWidth: 100,
  };
  el.classList = makeClassList(el);
  el.addEventListener = (t, fn) => { (el.listeners[t] = el.listeners[t] || []).push(fn); };
  el.removeEventListener = () => {};
  el.dispatch = (t, evt) => {
    let prevented = false;
    const base = { target: el, currentTarget: el, stopPropagation() {}, preventDefault() { prevented = true; } };
    for (const fn of (el.listeners[t] || [])) fn(Object.assign(base, evt || {}));
    return { prevented };
  };
  el.appendChild = (child) => { child.parentNode = el; el.children.push(child); return child; };
  el.insertBefore = (child, ref) => {
    child.parentNode = el;
    const i = ref ? el.children.indexOf(ref) : -1;
    if (i >= 0) el.children.splice(i, 0, child); else el.children.push(child);
    return child;
  };
  el.closest = (sel) => {
    if (typeof sel !== 'string' || !/^[.#]/.test(sel) || sel.includes('[')) {
      if (typeof sel !== 'string' || /^[a-z]+$/i.test(sel)) {
        let node = el;
        while (node) { if (node.tagName === String(sel).toUpperCase()) return node; node = node.parentNode; }
      }
      return null;
    }
    const match = (n) => {
      if (!n) return false;
      if (sel.startsWith('.')) return String(n.className || '').split(/\s+/).includes(sel.slice(1));
      return n.id === sel.slice(1);
    };
    let node = el;
    while (node) { if (match(node)) return node; node = node.parentNode; }
    return null;
  };
  el.querySelector = (sel) => {
    const out = el.querySelectorAll(sel);
    return out.length ? out[0] : null;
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
      el.children.length = 0;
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
  const todoCalls = [];
  const win = {
    _handlers: handlers, _history: history, _todoCalls: todoCalls,
    clipboardAPI: {
      platform: 'win32',
      getHistory: async () => win._history,
      copyItem: async () => ({ ok: true }), copyItemPath: async () => ({ ok: true }),
      simulateInput: async () => ({ ok: true }),
      removeItem: async () => ({}), clearHistory: async () => ({}),
      openExternal: async () => ({ ok: true }), openFileLocation: async () => ({ ok: true }),
      openPath: async () => ({}), getFileIcon: async () => null, getFilePreview: async () => null,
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
      setItemTodo: async (id, todo) => { todoCalls.push({ id, todo }); return { ok: true }; },
      removeItemTodo: async () => ({ ok: true }), toggleTodoComplete: async () => ({ ok: true }),
      toggleItemPin: async () => ({ ok: true }),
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

function loadHarness({ history = [] } = {}) {
  const document = makeDocument();
  const window = makeWindow(history);
  const navigator = { language: 'zh-CN' };
  const localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  const factory = new Function(
    'document', 'window', 'navigator', 'localStorage', 'module',
    'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
    'requestAnimationFrame', 'MutationObserver', 'getComputedStyle',
    SOURCES,
  );
  factory(
    document, window, navigator, localStorage, undefined,
    setTimeout, clearTimeout, setInterval, clearInterval,
    (fn) => setTimeout(fn, 0),
    function MutationObserverStub() { this.observe = () => {}; this.disconnect = () => {}; },
    () => ({}),
  );
  return { document, window };
}

const flushAsync = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

const hasClass = (el, cls) => String(el.className || '').split(/\s+/).includes(cls);
function findAll(el, cls, out = []) {
  for (const c of el.children) {
    if (hasClass(c, cls)) out.push(c);
    findAll(c, cls, out);
  }
  return out;
}
const findByClass = (el, cls) => findAll(el, cls)[0] || null;

async function openTodoView(document) {
  await flushAsync();
  document.getElementById('viewSwitch').dispatch('click');
  const listEl = document.getElementById('list');
  assert.ok(findAll(listEl, 'todo-row').length >= 1, '待办视图应有 todo-row');
  return listEl;
}

function clickEdit(listEl, rowIndex) {
  const rows = findAll(listEl, 'todo-row');
  const row = rows[rowIndex];
  const editBtn = findByClass(row, 'todo-row-edit');
  assert.ok(editBtn, '待办行应有「编辑」按钮');
  editBtn.dispatch('click');
  return findAll(listEl, 'todo-row').find((r) => hasClass(r, 'editing')) || null;
}

function rowByTitle(listEl, title) {
  return findAll(listEl, 'todo-row').find((r) => {
    const t = findByClass(r, 'todo-row-title');
    return t && t.textContent === title;
  }) || null;
}

// ---- 固定装置：dueLabel 全部预置为陈旧快照「明天 15:00」（复刻缺陷现场） ----
const NOW = Date.now();
const S0 = startOfToday(NOW);
function mkTodoItem(id, title, todoPatch) {
  return {
    id, type: 'text', timestamp: NOW, text: title, length: title.length, tags: [],
    todo: Object.assign(
      { title, dueText: '', dueLabel: '', priority: 'medium', tags: [], completed: false, createdAt: NOW },
      todoPatch || {},
    ),
  };
}
const CLIP_ITEMS = [{ id: 'c1', type: 'text', timestamp: NOW, text: 'clipboard item one', length: 18, tags: [] }];

describe('待办 meta 展示随时间动态推导（真执行 main.ts）', () => {
  test('② dueAt 昨天→「已过期」、今天→「今天 …」、明天→「明天 …」（修复前静态快照 → 红）', async () => {
    const items = [
      ...CLIP_ITEMS,
      mkTodoItem('tExp', '过期周报', { dueText: '明天下午3点', dueLabel: '明天 15:00', dueAt: S0 - DAY + 15 * 3600000 }),
      mkTodoItem('tToday', '今天周报', { dueText: '明天下午3点', dueLabel: '明天 15:00', dueAt: S0 + 15 * 3600000 }),
      mkTodoItem('tTomorrow', '明天周报', { dueText: '明天上午9点30分', dueLabel: '明天 15:00', dueAt: S0 + DAY + 9 * 3600000 + 30 * 60000 }),
    ];
    const { document } = loadHarness({ history: items });
    const listEl = await openTodoView(document);
    const metaOf = (title) => {
      const row = rowByTitle(listEl, title);
      assert.ok(row, '应找到待办行 ' + title);
      const meta = findByClass(row, 'todo-row-meta');
      assert.ok(meta, title + ' 应有 meta 行');
      return meta.textContent;
    };
    const mExp = metaOf('过期周报');
    assert.ok(mExp.includes('已过期'), 'dueAt 为昨天 → meta 应含「已过期」，实际：' + mExp);
    assert.ok(mExp.includes('15:00'), '过期标签保留原有时分，实际：' + mExp);
    const mToday = metaOf('今天周报');
    assert.ok(mToday.includes('今天') && mToday.includes('15:00'), 'dueAt 为今天 → 「今天 15:00」，实际：' + mToday);
    const mTomorrow = metaOf('明天周报');
    assert.ok(mTomorrow.includes('明天') && mTomorrow.includes('09:30'), 'dueAt 为明天 → 按片段时刻展示，实际：' + mTomorrow);
  });

  test('③ 无 dueAt 遗留条目：用 createdAt 现场重算（昨天建的「明天」今天显示今天）', async () => {
    const createdAt = startOfToday(Date.now()) - 60000; // 昨天 23:59，稳定落在昨天
    const items = [
      ...CLIP_ITEMS,
      mkTodoItem('tLegacy', '遗留周报', { dueText: '明天下午3点', dueLabel: '明天 15:00', createdAt }),
    ];
    const { document } = loadHarness({ history: items });
    const listEl = await openTodoView(document);
    const row = rowByTitle(listEl, '遗留周报');
    const meta = findByClass(row, 'todo-row-meta');
    assert.ok(meta, '遗留条目应有 meta 行');
    assert.ok(meta.textContent.includes('今天 15:00'),
      '昨天创建的「明天下午3点」今天应显示「今天 15:00」，实际：' + meta.textContent);
  });

  test('⑤ 不可解析日期片段：展示回退 dueLabel 现状，无 ⏰ 时不渲染日期', async () => {
    const items = [
      ...CLIP_ITEMS,
      mkTodoItem('tStatic', '静态回退', { dueText: '', dueLabel: '随时跟进' }),
      mkTodoItem('tNone', '无日期待办', { dueText: '随便写写', dueLabel: '' }),
    ];
    const { document } = loadHarness({ history: items });
    const listEl = await openTodoView(document);
    const rowStatic = rowByTitle(listEl, '静态回退');
    const metaStatic = findByClass(rowStatic, 'todo-row-meta');
    assert.ok(metaStatic && metaStatic.textContent.includes('随时跟进'),
      '有 dueLabel 无 dueAt/dueText → 原样回退展示，实际：' + (metaStatic ? metaStatic.textContent : ''));
    const rowNone = rowByTitle(listEl, '无日期待办');
    assert.ok(!String(rowNone.textContent).includes('⏰'), '无到期信息不得凭空渲染 ⏰ 行');
  });
});

describe('待办编辑与 dueAt 联动（真执行 main.ts）', () => {
  test('④ 编辑保存后 dueAt 更新为按新 dueText 的新值', async () => {
    const t0 = Date.now();
    const items = [
      ...CLIP_ITEMS,
      mkTodoItem('tEdit', '同步评审纪要', { dueText: '', dueLabel: '' }),
    ];
    const { document, window } = loadHarness({ history: items });
    const listEl = await openTodoView(document);
    const editingRow = clickEdit(listEl, 0);
    const dueInput = findByClass(editingRow, 'todo-edit-due');
    dueInput.value = '后天 上午9点';
    findByClass(editingRow, 'todo-edit-save').dispatch('click');
    await flushAsync();
    const t1 = Date.now();
    assert.equal(window._todoCalls.length, 1, '应恰好调用一次 setItemTodo');
    const { todo } = window._todoCalls[0];
    const expAt = (ts) => {
      const d = new Date(startOfToday(ts));
      d.setDate(d.getDate() + 2);
      return d.getTime() + 9 * 3600000;
    };
    assert.ok(todo.dueAt === expAt(t0) || todo.dueAt === expAt(t1),
      'dueAt 应为后天 09:00（容忍跨天抖动），实际：' + todo.dueAt);
    assert.equal(todo.dueText, '后天上午9点', 'dueText 归一化口径不变');
    assert.equal(todo.dueLabel, '后天 09:00', 'dueLabel 推导口径不变');
    assert.equal(todo.createdAt, items[1].todo.createdAt, 'createdAt 原值保留');
  });

  test('⑤b 编辑清空到期时间：dueAt 一并移除（不得残留陈旧值）', async () => {
    const items = [
      ...CLIP_ITEMS,
      mkTodoItem('tClear', '待清空周报', { dueText: '明天下午3点', dueLabel: '明天 15:00', dueAt: S0 + DAY + 15 * 3600000 }),
    ];
    const { document, window } = loadHarness({ history: items });
    const listEl = await openTodoView(document);
    const editingRow = clickEdit(listEl, 0);
    const dueInput = findByClass(editingRow, 'todo-edit-due');
    dueInput.value = '   ';
    findByClass(editingRow, 'todo-edit-save').dispatch('click');
    await flushAsync();
    assert.equal(window._todoCalls.length, 1, '应恰好调用一次 setItemTodo');
    const { todo } = window._todoCalls[0];
    assert.equal(Object.prototype.hasOwnProperty.call(todo, 'dueAt'), false,
      '清空 dueText 后不得残留 dueAt');
    assert.equal(todo.dueText, '', 'dueText 应清空');
    assert.equal(todo.dueLabel, '', 'dueLabel 应清空');
  });
});

describe('到期日动态化·静态契约', () => {
  test('renderTodoList 走 formatTodoDueLabel 动态推导，不再直读静态 dueLabel', () => {
    const mainTs = read(MAIN_TS);
    assert.match(mainTs, /formatTodoDueLabel/, 'main.ts 应调用 formatTodoDueLabel 动态推导');
    assert.doesNotMatch(mainTs, /bits\.push\('⏰ '\s*\+\s*item\.todo!\.dueLabel\)/,
      'meta 不得直读静态 dueLabel（日期会固化为快照）');
    const utilsTs = read(UTILS_TS);
    assert.match(utilsTs, /dueAt\?: number/, 'todo-utils 应声明 dueAt 字段');
    assert.match(utilsTs, /已过期/, '应含过期标记文案');
    assert.match(rendererTs, /closest\('\.item'\)/, '双击粘贴委托契约不受影响');
  });
});

/*
 * 红检（2026-12-03）：TODO_UTILS_TS / MAIN_TS 指向修复前副本（git show HEAD: 提取）：
 *   mkdir -p /tmp/todo-redcheck
 *   git show HEAD:src/renderer/todo-utils.ts > /tmp/todo-redcheck/todo-utils.ts
 *   git show HEAD:src/renderer/main.ts > /tmp/todo-redcheck/main.ts
 *   TODO_UTILS_TS=/tmp/todo-redcheck/todo-utils.ts MAIN_TS=/tmp/todo-redcheck/main.ts \
 *     node --test tests/todo-due-date.contract.test.js
 *   → ①（parseTodo 无 dueAt）、②（meta 为静态「明天 15:00」快照，无「已过期/今天/09:30」）、
 *     ③（遗留重算缺失）应红；修复后全绿。
 */
