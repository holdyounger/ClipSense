'use strict';
/**
 * todo-edit.contract.test.js - 待办行内编辑契约（2026-12-02 小M「待办支持编辑」）
 *
 * 真实执行 main.ts（TS 转译 + 最小 DOM 桩，与 todo-first-switch.contract.test.js 同构）：
 * ① 点「编辑」进入行内编辑态且预填当前值；
 * ② 保存合成完整 todo（completed/createdAt/tags/sourceLine 原值保留）并调 setItemTodo，
 *    dueLabel 复用 todo-utils.parseTodo 同一推导口径；
 * ③ 空 title 保存禁用（点击也不回传）；
 * ④ Esc 取消不回传、原样重绘；Enter 保存；
 * ⑤ 已完成行可编辑且 completed 保持；
 * ⑥ 编辑态行不触发条目双击粘贴（renderer.ts 双击委托只认 .item，todo-row 不是 .item）。
 *
 * 红检：MAIN_TS 指向剥除编辑实现的前置副本 → ①②⑤⑥ 应红（见文件尾注释）。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const ROOT = path.join(__dirname, '..');
const MAIN_TS = process.env.MAIN_TS || 'src/renderer/main.ts';
const read = (p) => fs.readFileSync(path.isAbsolute(p) ? p : path.join(ROOT, p), 'utf8');
const rendererTs = read('src/renderer/renderer.ts');

// ---- 真实源码装载（TS 转译；todo-utils 置于 main 之前，供 getTodoUtils 取到 parseTodo）----
const transpile = (p) => ts.transpileModule(read(p), {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None },
}).outputText;
const SOURCES = ['src/renderer/i18n.ts', 'src/renderer/todo-utils.ts', 'src/renderer/renderer.ts',
  'src/renderer/spring-anim.ts', 'src/renderer/entry-anim.ts', 'src/renderer/dock-anim.ts',
  'src/renderer/header-hover-ui.ts', MAIN_TS].map(transpile).join('\n;\n');

// ---- 最小 DOM 桩（与 todo-first-switch.contract.test.js 同构，按需裁剪）----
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
      // 组合选择器（[data-..]、逗号列表）桩不支持，返回 null——与双击委托的互斥断言配套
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
  const todoCalls = []; // setItemTodo 调用记录
  const pasteCalls = []; // simulateInput 调用记录（双击粘贴互斥断言）
  const win = {
    _handlers: handlers, _history: history, _todoCalls: todoCalls, _pasteCalls: pasteCalls,
    clipboardAPI: {
      platform: 'win32',
      getHistory: async () => win._history,
      copyItem: async () => ({ ok: true }), copyItemPath: async () => ({ ok: true }),
      simulateInput: async (...a) => { pasteCalls.push(a); return { ok: true }; },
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

const NOW = Date.now();
const TODO_ITEM = {
  id: 't1', type: 'text', timestamp: NOW - 2000, text: '明天上午同步评审纪要', length: 11, tags: [],
  todo: { title: '同步评审纪要', dueText: '', dueLabel: '', priority: 'medium', tags: [], completed: false, createdAt: NOW },
};
const TODO_DONE = {
  id: 't2', type: 'text', timestamp: NOW - 3000, text: '周五下午3点前交周报', length: 10, tags: ['snippet'],
  todo: { title: '交周报', dueText: '周五下午3点前', dueLabel: '周五 15:00', priority: 'high', tags: ['snippet'], completed: true, createdAt: NOW - 100, sourceLine: 0 },
};
const CLIP_ITEMS = [
  { id: 'c1', type: 'text', timestamp: NOW, text: 'clipboard item one', length: 18, tags: [] },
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

// ---- 桩 DOM 辅助 ----
const hasClass = (el, cls) => String(el.className || '').split(/\s+/).includes(cls);
function findAll(el, cls, out = []) {
  for (const c of el.children) {
    if (hasClass(c, cls)) out.push(c);
    findAll(c, cls, out);
  }
  return out;
}
const findByClass = (el, cls) => findAll(el, cls)[0] || null;

/** 切到待办视图并返回 #list */
async function openTodoView(document) {
  await flushAsync();
  document.getElementById('viewSwitch').dispatch('click');
  const listEl = document.getElementById('list');
  assert.ok(findAll(listEl, 'todo-row').length >= 1, '待办视图应有 todo-row');
  return listEl;
}

/** 点行内「编辑」按钮进入编辑态，返回 editing 态的 todo-row */
function clickEdit(listEl, rowIndex) {
  const rows = findAll(listEl, 'todo-row');
  const row = rows[rowIndex];
  const editBtn = findByClass(row, 'todo-row-edit');
  assert.ok(editBtn, '待办行应有「编辑」按钮');
  editBtn.dispatch('click');
  return findAll(listEl, 'todo-row').find((r) => hasClass(r, 'editing')) || null;
}

describe('待办行内编辑·行为契约（真执行 main.ts）', () => {
  test('① 点「编辑」进入行内编辑态且预填当前值', async () => {
    const { document } = loadHarness({ history: [...CLIP_ITEMS, TODO_ITEM, TODO_DONE] });
    const listEl = await openTodoView(document);
    const editingRow = clickEdit(listEl, 0);
    assert.ok(editingRow, '点击编辑后该行应变为 editing 态');
    const titleInput = findByClass(editingRow, 'todo-edit-title');
    const dueInput = findByClass(editingRow, 'todo-edit-due');
    const saveBtn = findByClass(editingRow, 'todo-edit-save');
    const cancelBtn = findByClass(editingRow, 'todo-edit-cancel');
    const prActive = findAll(editingRow, 'todo-edit-pr-btn').filter((b) => hasClass(b, 'active'));
    assert.ok(titleInput && dueInput && saveBtn && cancelBtn, '编辑态应有 title/due 输入框与保存/取消按钮');
    assert.equal(titleInput.value, '同步评审纪要', 'title 应预填当前值');
    assert.equal(dueInput.value, '', 'dueText 应预填当前值（空）');
    assert.equal(prActive.length, 1, '应有且仅有一个激活的 priority 按钮');
    assert.equal(prActive[0] && prActive[0].dataset.priority, 'medium', 'priority 应预填当前值');
  });

  test('② 保存合成完整 todo（不可编辑字段原值保留）并调 setItemTodo；dueLabel 走 parseTodo 同口径', async () => {
    const { document, window } = loadHarness({ history: [...CLIP_ITEMS, TODO_ITEM, TODO_DONE] });
    const listEl = await openTodoView(document);
    // 用已完成行（t2）验证：tags/createdAt/completed/sourceLine 原值保留
    const editingRow = clickEdit(listEl, 1);
    const titleInput = findByClass(editingRow, 'todo-edit-title');
    const dueInput = findByClass(editingRow, 'todo-edit-due');
    titleInput.value = '  新标题（已编辑） ';
    titleInput.dispatch('input');
    dueInput.value = '明天 下午3点';
    const highBtn = findAll(editingRow, 'todo-edit-pr-btn').find((b) => b.dataset.priority === 'high');
    highBtn.dispatch('click');
    const tBefore = Date.now(); // （2026-12-03）parseTodo 以运行时刻为「现在」，跨天抖动容差用
    findByClass(editingRow, 'todo-edit-save').dispatch('click');
    await flushAsync();
    const tAfter = Date.now();
    assert.equal(window._todoCalls.length, 1, '应恰好调用一次 setItemTodo');
    const { id, todo } = window._todoCalls[0];
    assert.equal(id, 't2');
    // （2026-12-03）dueAt 存在性先单独断言，再以占位符比对全量形态
    assert.equal(typeof todo.dueAt, 'number', '保存应写入绝对到期时间 dueAt');
    assert.deepEqual({ ...todo, dueAt: '<DUE_AT>' }, {
      title: '新标题（已编辑）', // 去首尾空格
      dueText: '明天下午3点',    // parseTodo 归一化（与转待办路径同口径）
      dueLabel: '明天 15:00',   // parseTodo 推导的展示标签
      dueAt: '<DUE_AT>',        // （2026-12-03）绝对到期时间，值由下方单独断言
      notify: true,             // （2026-12-07 REQ-待办手动添加与到期提醒 F2）截止时间可解析且未手动改过 → 默认勾选保存
      priority: 'high',
      tags: ['snippet'],        // 原值保留
      completed: true,          // 编辑不改变 completed
      createdAt: NOW - 100,     // 原值保留
      sourceLine: 0,            // 原值保留
    });
    // dueAt 值断言：明天 15:00（容忍测试跨天抖动）
    const dueAtOf = (ts) => {
      const d = new Date(ts); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() + 1);
      return d.getTime() + 15 * 3600000;
    };
    assert.ok(todo.dueAt === dueAtOf(tBefore) || todo.dueAt === dueAtOf(tAfter),
      'dueAt 应为明天 15:00，实际 ' + todo.dueAt);
  });

  test('③ 空 title 保存禁用；点击保存也不回传', async () => {
    const { document, window } = loadHarness({ history: [...CLIP_ITEMS, TODO_ITEM, TODO_DONE] });
    const listEl = await openTodoView(document);
    const editingRow = clickEdit(listEl, 0);
    const titleInput = findByClass(editingRow, 'todo-edit-title');
    const saveBtn = findByClass(editingRow, 'todo-edit-save');
    titleInput.value = '   ';
    titleInput.dispatch('input');
    assert.equal(saveBtn.disabled, true, 'title 为空白时保存按钮应禁用');
    saveBtn.dispatch('click'); // 桩不模拟 disabled 语义，保存函数自身须兜底拒绝
    await flushAsync();
    assert.equal(window._todoCalls.length, 0, '空 title 不得回传 setItemTodo');
  });

  test('④ Esc 取消不回传、原样重绘；Enter 保存', async () => {
    const { document, window } = loadHarness({ history: [...CLIP_ITEMS, TODO_ITEM, TODO_DONE] });
    const listEl = await openTodoView(document);
    const editingRow = clickEdit(listEl, 0);
    const titleInput = findByClass(editingRow, 'todo-edit-title');
    titleInput.value = '临时改动';
    titleInput.dispatch('keydown', { key: 'Escape' });
    await flushAsync();
    assert.equal(window._todoCalls.length, 0, 'Esc 取消不得回传 setItemTodo');
    assert.equal(findAll(listEl, 'todo-row').some((r) => hasClass(r, 'editing')), false, '取消后应退出编辑态');
    const row = findAll(listEl, 'todo-row')[0];
    assert.equal(findByClass(row, 'todo-row-title').textContent, '同步评审纪要', '取消后原样重绘');
    // Enter 保存路径
    const editingRow2 = clickEdit(listEl, 0);
    const titleInput2 = findByClass(editingRow2, 'todo-edit-title');
    titleInput2.value = '回车保存的标题';
    titleInput2.dispatch('keydown', { key: 'Enter' });
    await flushAsync();
    assert.equal(window._todoCalls.length, 1, 'Enter 应触发保存');
    assert.equal(window._todoCalls[0].todo.title, '回车保存的标题');
  });

  test('⑤ 已完成行同样有编辑入口（编辑不改变 completed）', async () => {
    const { document } = loadHarness({ history: [...CLIP_ITEMS, TODO_ITEM, TODO_DONE] });
    const listEl = await openTodoView(document);
    const doneRows = findAll(listEl, 'todo-row').filter((r) => hasClass(r, 'done'));
    assert.ok(doneRows.length >= 1, '应有已完成分组行');
    const editBtn = findByClass(doneRows[0], 'todo-row-edit');
    assert.ok(editBtn, '已完成行也应有「编辑」按钮');
    editBtn.dispatch('click');
    assert.ok(findAll(listEl, 'todo-row').some((r) => hasClass(r, 'editing')), '已完成行可进入编辑态');
  });

  test('⑥ 编辑态行/待办行不触发条目双击粘贴（双击委托只认 .item）', async () => {
    const { document, window } = loadHarness({ history: [...CLIP_ITEMS, TODO_ITEM, TODO_DONE] });
    const listEl = await openTodoView(document);
    const editingRow = clickEdit(listEl, 0);
    const titleInput = findByClass(editingRow, 'todo-edit-title');
    // 编辑态输入框内双击（浏览器默认行为 = 文本选择）不得触发条目双击粘贴
    listEl.dispatch('dblclick', { target: titleInput });
    // 普通待办行双击同样不得触发
    listEl.dispatch('dblclick', { target: findAll(listEl, 'todo-row').find((r) => !hasClass(r, 'editing')) });
    await flushAsync();
    assert.equal(window._pasteCalls.length, 0, '待办行（含编辑态）双击不得触发 simulateInput');
  });

  test('⑦ 列表 mousedown 夺焦遮蔽对编辑表单放行（否则输入框无法取光标），其余区域维持原行为', async () => {
    const { document } = loadHarness({ history: [...CLIP_ITEMS, TODO_ITEM, TODO_DONE] });
    const listEl = await openTodoView(document);
    const editingRow = clickEdit(listEl, 0);
    const titleInput = findByClass(editingRow, 'todo-edit-title');
    const inside = listEl.dispatch('mousedown', { target: titleInput });
    assert.equal(inside.prevented, false, '编辑表单内 mousedown 不得 preventDefault（保留原生光标/选中文本）');
    const outside = listEl.dispatch('mousedown', { target: findAll(listEl, 'todo-row').find((r) => !hasClass(r, 'editing')) });
    assert.equal(outside.prevented, true, '非编辑区 mousedown 维持防 blur 原行为');
  });

  test('⑧ 编辑态下 historyUpdated 推送到达：重建表单保留未保存输入（title/dueText/priority）', async () => {
    const { document, window } = loadHarness({ history: [...CLIP_ITEMS, TODO_ITEM, TODO_DONE] });
    const listEl = await openTodoView(document);
    const editingRow = clickEdit(listEl, 0);
    const titleInput = findByClass(editingRow, 'todo-edit-title');
    const dueInput = findByClass(editingRow, 'todo-edit-due');
    titleInput.value = '未保存的新标题';
    titleInput.dispatch('input');
    dueInput.value = '明天 上午9点';
    const highBtn = findAll(editingRow, 'todo-edit-pr-btn').find((b) => b.dataset.priority === 'high');
    highBtn.dispatch('click');
    // 新剪贴板内容到达（本工具主业务流）→ 主进程推送 historyUpdated，列表重绘不得丢输入
    window._handlers.historyUpdated([
      ...CLIP_ITEMS,
      { id: 'c2', type: 'text', timestamp: NOW, text: 'new clip arrives while editing', length: 29, tags: [] },
      TODO_ITEM, TODO_DONE,
    ]);
    await flushAsync();
    const rebuilt = findAll(listEl, 'todo-row').find((r) => hasClass(r, 'editing'));
    assert.ok(rebuilt, '推送重绘后该行应仍处于编辑态');
    const newTitle = findByClass(rebuilt, 'todo-edit-title');
    const newDue = findByClass(rebuilt, 'todo-edit-due');
    const newPr = findAll(rebuilt, 'todo-edit-pr-btn').filter((b) => hasClass(b, 'active'));
    assert.ok(newTitle && newDue, '重建后的编辑表单应存在');
    assert.equal(newTitle.value, '未保存的新标题', '重建表单应保留未保存的 title 输入');
    assert.equal(newDue.value, '明天 上午9点', '重建表单应保留未保存的 dueText 输入');
    assert.equal(newPr.length, 1, '重建表单应有且仅有一个激活 priority 按钮');
    assert.equal(newPr[0].dataset.priority, 'high', '重建表单应保留未保存的 priority 选择');
  });

  test('⑨ 编辑条目被删除后推送到达：编辑态退出；同 id 条目重现也不回编辑态', async () => {
    const { document, window } = loadHarness({ history: [...CLIP_ITEMS, TODO_ITEM, TODO_DONE] });
    const listEl = await openTodoView(document);
    clickEdit(listEl, 0); // 进入 t1 编辑态
    // t1 被删除（撤销转换/主进程删除）后推送到达：应退出编辑态、列表正常重绘
    window._handlers.historyUpdated([...CLIP_ITEMS, TODO_DONE]);
    await flushAsync();
    assert.equal(findAll(listEl, 'todo-row').some((r) => hasClass(r, 'editing')), false, '条目删除后编辑态应退出');
    assert.equal(findAll(listEl, 'todo-row').length, 1, '列表应正常重绘（仅剩 t2 一行）');
    // 同 id 条目随后重现（多端同步回拉场景）：编辑会话已结束，不得回到编辑态
    window._handlers.historyUpdated([...CLIP_ITEMS, TODO_ITEM, TODO_DONE]);
    await flushAsync();
    const row = findAll(listEl, 'todo-row')[0];
    assert.ok(findByClass(row, 'todo-row-title'), '重现条目应渲染为普通待办行');
    assert.equal(findByClass(row, 'todo-row-title').textContent, '同步评审纪要', '重现条目按保存值展示');
    assert.equal(findAll(listEl, 'todo-row').some((r) => hasClass(r, 'editing')), false, '重现的同 id 条目不得回编辑态');
  });
});

describe('待办行内编辑·静态契约', () => {
  test('编辑按钮与双击粘贴互斥：renderer.ts 双击委托按 .item 收敛，todo 编辑行不用 .item 类', () => {
    assert.match(rendererTs, /closest\('\.item'\)/, '双击粘贴委托应只命中 .item 条目');
    const mainTs = read(MAIN_TS);
    for (const cls of ['todo-row-edit', 'todo-edit-title', 'todo-edit-due', 'todo-edit-save', 'todo-edit-cancel']) {
      assert.match(mainTs, new RegExp(cls), `main.ts 应含编辑态类 ${cls}`);
    }
    assert.doesNotMatch(mainTs, /todo-edit[\w-]*\s*item/, '编辑态元素不得复用 .item 类（防双击粘贴误触）');
  });

  test('编辑态样式锚点存在（main.css）且保存禁用有样式反馈', () => {
    const css = read('src/renderer/main.css');
    for (const sel of ['.todo-row.editing', '.todo-edit-title', '.todo-edit-due', '.todo-edit-save:disabled']) {
      assert.match(css, new RegExp(sel.replace(/\./g, '\\.')), `main.css 应含 ${sel}`);
    }
  });
});

/*
 * 红检（2026-12-02）：MAIN_TS 指向剥除编辑实现的前置副本（仅移除本次新增的
 * editingTodoId / buildTodoEditRow / saveTodoEdit / 编辑按钮，其余与修复后工作区一致）：
 *   MAIN_TS=/tmp/main.ts.prefix node --test tests/todo-edit.contract.test.js
 *   → ①②④(Enter 段)⑤⑥ 静态契约失败（行为③④(Esc 段)在前置代码上无编辑入口，编辑按钮
 *     找不到即红）；修复后全绿。
 */
