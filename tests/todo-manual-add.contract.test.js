'use strict';
/**
 * todo-manual-add.contract.test.js - 待办手动新建契约（2026-12-07 REQ-待办手动添加与到期提醒 F1）
 *
 * 真实执行 main.ts（TS 转译 + 最小 DOM 桩，与 todo-edit.contract.test.js 同构）：
 * ① 「＋ 新建待办」入口行常驻（空列表也在，且为 #list 首行）；
 * ② 点入口展开新建行 .todo-row.creating（复用 .todo-edit-form 与既有输入类名）并聚焦标题；
 * ③ 保存 / Enter 调 createTodo 且载荷正确（title/priority/dueText/dueLabel/dueAt/tags/completed/createdAt）；
 * ④ Esc / 再点入口收起不落库；空标题禁用保存；
 * ⑤ 保存失败 toast 报错且表单与输入保留；
 * ⑥ 手动待办（origin:'manual'）不出现在剪贴板视图、不计入「共 N 条」；
 * ⑦ 手动待办行「删除」→ removeItem → toast「已删除待办 · 撤销」→ 撤销以原 todo 数据重建（createdAt 保留）；
 * ⑧ 新建表单输入中推送重绘不丢草稿；
 * ⑨ onTodoFocus：切待办视图 + 高亮该行；已在待办视图时不重复切、不丢编辑/新建态。
 *
 * 红灯：实现前运行 → ①②③⑥⑦⑧⑨ 应红（见 /tmp/cs-todo-notify-f-red.log）。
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

// ---- 最小 DOM 桩（与 todo-edit.contract.test.js 同构，按需增强）----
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

/** focus 调用记录（聚焦断言用；main.ts 经 setTimeout(0) 聚焦，测试用 tick 等待） */
const focusLog = [];

function makeElement(tagName) {
  const el = {
    tagName: String(tagName || 'div').toUpperCase(),
    children: [], parentNode: null, className: '', id: '', textContent: '', title: '',
    type: '', value: '', placeholder: '', hidden: false, disabled: false, checked: false,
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
  el.focus = () => { focusLog.push(el); };
  el.blur = () => {}; el.scrollTo = () => {};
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
  const todoCalls = [];   // setItemTodo 调用记录
  const createCalls = []; // createTodo 调用记录（手动新建）
  const removeCalls = []; // removeItem 调用记录（手动待办删除）
  const win = {
    _handlers: handlers, _history: history, _todoCalls: todoCalls,
    _createCalls: createCalls, _removeCalls: removeCalls,
    /** createTodo 返回值（测试注入失败场景）；缺省成功并入厷新条目 */
    _createResult: null,
    clipboardAPI: {
      platform: 'win32',
      getHistory: async () => win._history,
      copyItem: async () => ({ ok: true }), copyItemPath: async () => ({ ok: true }),
      simulateInput: async () => ({ ok: true }),
      removeItem: async (id) => {
        removeCalls.push(id);
        win._history = win._history.filter((i) => i.id !== id);
        return win._history;
      },
      clearHistory: async () => ({}),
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
      // 手动新建（2026-12-07）：主进程建 origin:'manual' 宿主条目并置顶 → 推送回渲染层
      createTodo: async (todo) => {
        createCalls.push(todo);
        if (win._createResult) return win._createResult;
        const id = 'm' + (createCalls.length);
        win._history = [{
          id, type: 'text', timestamp: Date.now(), text: '', length: 0, tags: [],
          origin: 'manual', todo: { ...todo },
        }, ...win._history];
        return { ok: true, id };
      },
      onTodoFocus: (cb) => { handlers.todoFocus = cb; },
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
  focusLog.length = 0;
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
/** 等待 setTimeout(0) 级宏任务（标题聚焦走 setTimeout(0)） */
const tick = () => new Promise((r) => setTimeout(r, 15));
const settle = async () => { await flushAsync(); await tick(); await flushAsync(); };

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

/** 递归聚合 textContent（stub 不会自动聚合父子文本，renderHistory 走程序化 appendChild） */
function allText(el, out = []) {
  if (el.textContent) out.push(el.textContent);
  for (const c of el.children) allText(c, out);
  return out;
}
const listText = (listEl) => allText(listEl).join('\n');

/** 切到待办视图并返回 #list */
async function openTodoView(document) {
  await flushAsync();
  document.getElementById('viewSwitch').dispatch('click');
  const listEl = document.getElementById('list');
  assert.ok(findByClass(listEl, 'todo-add-btn'), '待办视图应有「＋ 新建待办」入口');
  return listEl;
}

/** 点入口展开新建表单，返回 creating 态行 */
function clickAdd(listEl) {
  findByClass(listEl, 'todo-add-btn').dispatch('click');
  return findAll(listEl, 'todo-row').find((r) => hasClass(r, 'creating')) || null;
}

/** 展开 → 填表 → 保存（点「保存」按钮） */
function fillAndSave(row, { title, due, priority }) {
  const titleInput = findByClass(row, 'todo-edit-title');
  const dueInput = findByClass(row, 'todo-edit-due');
  titleInput.value = title;
  titleInput.dispatch('input');
  if (due !== undefined) { dueInput.value = due; dueInput.dispatch('input'); }
  if (priority) {
    const btn = findAll(row, 'todo-edit-pr-btn').find((b) => b.dataset.priority === priority);
    btn.dispatch('click');
  }
  findByClass(row, 'todo-edit-save').dispatch('click');
}

// ---- 固定装置 ----
const NOW = Date.now();
const TODO_ITEM = {
  id: 't1', type: 'text', timestamp: NOW - 2000, text: '明天上午同步评审纪要', length: 11, tags: [],
  todo: { title: '同步评审纪要', dueText: '', dueLabel: '', priority: 'medium', tags: [], completed: false, createdAt: NOW },
};
const MANUAL_ITEM = {
  id: 'mn1', type: 'text', timestamp: NOW - 1000, text: '', length: 0, tags: [], origin: 'manual',
  todo: { title: '手动建的一条', dueText: '明天下午3点', dueLabel: '明天 15:00', priority: 'medium', tags: [], completed: false, createdAt: NOW - 900 },
};
const CLIP_ITEMS = [
  { id: 'c1', type: 'text', timestamp: NOW, text: 'clipboard item one', length: 18, tags: [] },
  { id: 'c2', type: 'text', timestamp: NOW - 500, text: 'clipboard item two', length: 18, tags: [] },
];

describe('手动新建·入口与展开（真执行 main.ts）', () => {
  test('① 入口行常驻且为 #list 首行；空列表也有，空态文案指向新建入口', async () => {
    const { document } = loadHarness({ history: [] });
    await flushAsync();
    document.getElementById('viewSwitch').dispatch('click');
    const listEl = document.getElementById('list');
    const bar = findByClass(listEl, 'todo-add-bar');
    assert.ok(bar, '空列表也应有入口行 .todo-add-bar');
    assert.equal(listEl.children[0], bar, '入口行应为 #list 首行');
    const btn = findByClass(bar, 'todo-add-btn');
    assert.ok(btn, '入口行内应有 button.todo-add-btn');
    assert.equal(btn.textContent, '＋ 新建待办', '入口按钮文案');
    const empty = findByClass(listEl, 'empty');
    assert.ok(empty, '空列表应有 .empty 容器');
    assert.match(empty.textContent, /＋ 新建待办/, '空态文案应指向「＋ 新建待办」');
    assert.match(empty.textContent, /✦ 转待办/, '空态文案保留转待办指引');
    // 有数据时入口行仍在首行
    const { document: doc2 } = loadHarness({ history: [...CLIP_ITEMS, TODO_ITEM] });
    const listEl2 = await openTodoView(doc2);
    assert.ok(hasClass(listEl2.children[0], 'todo-add-bar'), '有数据时入口行仍为 #list 首行');
    assert.ok(findAll(listEl2, 'todo-row').length >= 1, '待办行正常渲染');
  });

  test('② 点入口展开新建行 .todo-row.creating：复用表单类名、默认值、聚焦标题、空标题禁用保存', async () => {
    const { document } = loadHarness({ history: [...CLIP_ITEMS, TODO_ITEM] });
    const listEl = await openTodoView(document);
    const bar = listEl.children[0];
    const row = clickAdd(listEl);
    assert.ok(row, '点击入口后应出现 .todo-row.creating 新建行');
    assert.ok(findByClass(row, 'todo-edit-form'), '新建行应复用 .todo-edit-form');
    const titleInput = findByClass(row, 'todo-edit-title');
    const dueInput = findByClass(row, 'todo-edit-due');
    const saveBtn = findByClass(row, 'todo-edit-save');
    const cancelBtn = findByClass(row, 'todo-edit-cancel');
    assert.ok(titleInput && dueInput && saveBtn && cancelBtn, '新建行应有 title/due 输入框与保存/取消按钮');
    assert.equal(titleInput.value, '', '新建行标题初始为空');
    assert.equal(dueInput.value, '', '新建行截止时间初始为空');
    const prActive = findAll(row, 'todo-edit-pr-btn').filter((b) => hasClass(b, 'active'));
    assert.equal(prActive.length, 1, '应有且仅有一个激活 priority 按钮');
    assert.equal(prActive[0].dataset.priority, 'medium', '新建行默认优先级 medium');
    assert.equal(saveBtn.disabled, true, '空标题时保存按钮禁用');
    await settle();
    assert.ok(focusLog.includes(titleInput), '展开后标题输入框应被聚焦');
    // 新建行应紧跟入口行之后
    assert.equal(listEl.children[1], row, '新建行应位于入口行下方');
    // 再点入口 → 收起，不落库
    findByClass(bar, 'todo-add-btn').dispatch('click');
    assert.equal(findAll(listEl, 'todo-row').some((r) => hasClass(r, 'creating')), false, '再点入口应收起新建行');
  });

  test('③ Esc 收起不落库；输入内容不产生任何 IPC', async () => {
    const { document, window } = loadHarness({ history: [...CLIP_ITEMS, TODO_ITEM] });
    const listEl = await openTodoView(document);
    const row = clickAdd(listEl);
    const titleInput = findByClass(row, 'todo-edit-title');
    titleInput.value = '不保存的一条';
    titleInput.dispatch('input');
    titleInput.dispatch('keydown', { key: 'Escape' });
    await settle();
    assert.equal(findAll(listEl, 'todo-row').some((r) => hasClass(r, 'creating')), false, 'Esc 应收起新建行');
    assert.equal(window._createCalls.length, 0, 'Esc 收起不得调 createTodo');
    assert.equal(window._todoCalls.length, 0, 'Esc 收起不得调 setItemTodo');
  });
});

describe('手动新建·保存（真执行 main.ts）', () => {
  test('④ 点「保存」调 createTodo 且载荷正确；成功后收起并高亮新条目', async () => {
    const { document, window } = loadHarness({ history: [...CLIP_ITEMS, TODO_ITEM] });
    const listEl = await openTodoView(document);
    const row = clickAdd(listEl);
    const tBefore = Date.now();
    fillAndSave(row, { title: '  买牛奶 ', due: '明天 下午3点', priority: 'high' });
    await settle();
    const tAfter = Date.now();
    assert.equal(window._createCalls.length, 1, '应恰好调用一次 createTodo');
    const todo = window._createCalls[0];
    assert.equal(todo.title, '买牛奶', 'title 去首尾空格');
    assert.equal(todo.priority, 'high', 'priority 取所选');
    assert.equal(todo.dueText, '明天下午3点', 'dueText 走 parseTodo 归一化口径');
    assert.equal(todo.dueLabel, '明天 15:00', 'dueLabel 走 parseTodo 推导口径');
    assert.equal(todo.tags.length, 0, 'tags 为空数组');
    assert.equal(todo.completed, false, 'completed 初始 false');
    const dueAtOf = (ts) => {
      const d = new Date(ts); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() + 1);
      return d.getTime() + 15 * 3600000;
    };
    assert.ok(todo.dueAt === dueAtOf(tBefore) || todo.dueAt === dueAtOf(tAfter),
      'dueAt 应为明天 15:00，实际 ' + todo.dueAt);
    assert.ok(typeof todo.createdAt === 'number' && todo.createdAt >= tBefore && todo.createdAt <= tAfter,
      'createdAt 为当前时刻');
    // 成功后：收起表单 + 新条目高亮（stub 已把 origin:'manual' 条目推入历史）
    assert.equal(findAll(listEl, 'todo-row').some((r) => hasClass(r, 'creating')), false, '成功后新建行应收起');
    const highlighted = findAll(listEl, 'todo-row').find((r) => hasClass(r, 'highlight'));
    assert.ok(highlighted, '新待办行应带 .highlight');
    assert.equal(findByClass(highlighted, 'todo-row-title').textContent, '买牛奶', '高亮的是新条目');
  });

  test('⑤ Enter 保存：与点「保存」同路径', async () => {
    const { document, window } = loadHarness({ history: [...CLIP_ITEMS, TODO_ITEM] });
    const listEl = await openTodoView(document);
    const row = clickAdd(listEl);
    const titleInput = findByClass(row, 'todo-edit-title');
    titleInput.value = '回车新建的待办';
    titleInput.dispatch('input');
    titleInput.dispatch('keydown', { key: 'Enter' });
    await settle();
    assert.equal(window._createCalls.length, 1, 'Enter 应触发 createTodo');
    assert.equal(window._createCalls[0].title, '回车新建的待办');
    assert.equal(window._todoCalls.length, 0, '手动新建不走 setItemTodo');
  });

  test('⑥ 空标题：保存按钮禁用，点击/Enter 均不落库', async () => {
    const { document, window } = loadHarness({ history: [...CLIP_ITEMS, TODO_ITEM] });
    const listEl = await openTodoView(document);
    const row = clickAdd(listEl);
    const titleInput = findByClass(row, 'todo-edit-title');
    const saveBtn = findByClass(row, 'todo-edit-save');
    titleInput.value = '   ';
    titleInput.dispatch('input');
    assert.equal(saveBtn.disabled, true, '空白标题时保存按钮禁用');
    saveBtn.dispatch('click');
    titleInput.dispatch('keydown', { key: 'Enter' });
    await settle();
    assert.equal(window._createCalls.length, 0, '空标题不得调 createTodo');
  });

  test('⑦ 保存失败（ok:false）：toast 报错、表单与输入保留', async () => {
    const { document, window } = loadHarness({ history: [...CLIP_ITEMS, TODO_ITEM] });
    window._createResult = { ok: false, error: '写盘失败' };
    const listEl = await openTodoView(document);
    const row = clickAdd(listEl);
    fillAndSave(row, { title: '会失败的待办', due: '明天 上午9点', priority: 'low' });
    await settle();
    assert.equal(window._createCalls.length, 1, 'createTodo 已发出');
    const kept = findAll(listEl, 'todo-row').find((r) => hasClass(r, 'creating'));
    assert.ok(kept, '失败后新建行应保留');
    assert.equal(findByClass(kept, 'todo-edit-title').value, '会失败的待办', 'title 输入保留');
    assert.equal(findByClass(kept, 'todo-edit-due').value, '明天 上午9点', 'dueText 输入保留');
    const pr = findAll(kept, 'todo-edit-pr-btn').filter((b) => hasClass(b, 'active'));
    assert.equal(pr[0].dataset.priority, 'low', 'priority 选择保留');
    const toast = findByClass(document.body, 'app-toast');
    assert.ok(toast, '失败应有 toast');
    assert.match(toast.textContent, /写盘失败/, 'toast 显示错误信息');
  });
});

describe('手动待办·视图隔离与删除（真执行 main.ts）', () => {
  test('⑧ 仅手动待办时：剪贴板视图为空态（.empty），不出现在剪贴板列表', async () => {
    const { document } = loadHarness({ history: [MANUAL_ITEM] });
    await flushAsync(); // 默认剪贴板视图
    const listEl = document.getElementById('list');
    assert.ok(findByClass(listEl, 'empty'), '只有手动待办时剪贴板视图应显示空态');
    assert.ok(findAll(listEl, 'item').length === 0, '剪贴板视图不得出现条目');
    assert.ok(!listText(listEl).includes('手动建的一条'), '手动待办内容不得出现在剪贴板视图');
  });

  test('⑨ 手动待办与普通条目并存：剪贴板列表只显示普通条目', async () => {
    const { document } = loadHarness({ history: [MANUAL_ITEM, ...CLIP_ITEMS] });
    await flushAsync();
    const listEl = document.getElementById('list');
    const items = findAll(listEl, 'item');
    assert.equal(items.length, 2, '剪贴板视图应只显示 2 条普通条目');
    const text = listText(listEl);
    assert.ok(text.includes('clipboard item one') && text.includes('clipboard item two'), '普通条目正常显示');
    assert.ok(!text.includes('手动建的一条'), '手动待办不得出现在剪贴板视图');
  });

  test('⑩ 手动待办不计入「共 N 条」', async () => {
    const { document } = loadHarness({ history: [MANUAL_ITEM, ...CLIP_ITEMS] });
    await flushAsync();
    const meta = document.getElementById('headerMetaText');
    assert.match(meta.textContent, /共 2 条/, '「共 N 条」应只计普通条目（2 条），实际：' + meta.textContent);
    assert.doesNotMatch(meta.textContent, /共 3 条/, '手动待办不得计入总数');
  });

  test('⑪ 手动待办行「删除」替代「撤销转换」；删除 → removeItem → toast「已删除待办 · 撤销」', async () => {
    const { document, window } = loadHarness({ history: [MANUAL_ITEM, TODO_ITEM, ...CLIP_ITEMS] });
    const listEl = await openTodoView(document);
    const rows = findAll(listEl, 'todo-row');
    const manualRow = rows.find((r) => findByClass(r, 'todo-row-title') && findByClass(r, 'todo-row-title').textContent === '手动建的一条');
    const normalRow = rows.find((r) => findByClass(r, 'todo-row-title') && findByClass(r, 'todo-row-title').textContent === '同步评审纪要');
    assert.ok(manualRow && normalRow, '两行都应渲染');
    const del = findByClass(manualRow, 'todo-row-delete');
    assert.ok(del, '手动待办行应有 button.todo-row-delete');
    assert.equal(del.textContent, '删除', '删除按钮文案');
    assert.equal(del.title, '删除这条待办', '删除按钮 title');
    assert.ok(!String(manualRow.textContent).includes('撤销转换'), '手动待办行不得出现「撤销转换」');
    assert.ok(findByClass(normalRow, 'todo-row-undo'), '普通待办行保留「撤销转换」');
    del.dispatch('click');
    await settle();
    assert.deepEqual(window._removeCalls, ['mn1'], '应调 removeItem(id)');
    assert.equal(findAll(listEl, 'todo-row').some((r) => findByClass(r, 'todo-row-title') && findByClass(r, 'todo-row-title').textContent === '手动建的一条'), false, '删除后行消失');
    const toastHost = document.getElementById('appToastHost');
    const toast = findByClass(toastHost, 'app-toast--action');
    assert.ok(toast, '删除应有带操作按钮的 toast');
    assert.match(allText(toast).join(''), /已删除待办/, 'toast 文案');
    const actBtn = toast.children.find((c) => c.tagName === 'BUTTON');
    assert.ok(actBtn && actBtn.textContent === '撤销', 'toast 应带「撤销」操作');
    // 撤销：以原 todo 数据重建（createdAt 保留）
    actBtn.dispatch('click');
    await settle();
    assert.equal(window._createCalls.length, 1, '撤销应调 createTodo 重建');
    assert.deepEqual({ ...window._createCalls[0] }, { ...MANUAL_ITEM.todo }, '撤销重建载荷 = 原 todo 数据（createdAt 保留）');
    const restored = findAll(listEl, 'todo-row').find((r) => findByClass(r, 'todo-row-title') && findByClass(r, 'todo-row-title').textContent === '手动建的一条');
    assert.ok(restored, '撤销后待办行恢复');
  });

  test('⑪b 待办行子元素顺序 = 勾选、正文、编辑、尾部按钮（尾部按钮不得串到行首）', async () => {
    const { document } = loadHarness({ history: [MANUAL_ITEM, TODO_ITEM, ...CLIP_ITEMS] });
    const listEl = await openTodoView(document);
    for (const title of ['手动建的一条', '同步评审纪要']) {
      const row = findAll(listEl, 'todo-row').find((r) => {
        const t = findByClass(r, 'todo-row-title');
        return t && t.textContent === title;
      });
      assert.ok(row, '行应渲染：' + title);
      const order = row.children.map((c) => String(c.className || ''));
      const dump = title + ' → [' + order.join(' | ') + ']';
      assert.equal(order.length, 4, '待办行应恰有 4 个直接子元素：' + dump);
      assert.match(order[0], /(^|\s)todo-check(\s|$)/, '第 1 个应是勾选按钮：' + dump);
      assert.match(order[1], /(^|\s)todo-row-body(\s|$)/, '第 2 个应是正文：' + dump);
      assert.match(order[2], /(^|\s)todo-row-edit(\s|$)/, '第 3 个应是编辑按钮：' + dump);
      assert.match(order[3], /(^|\s)todo-row-undo(\s|$)/, '第 4 个（末位）应是尾部按钮：' + dump);
    }
  });

  test('⑪c 删除「已完成」的手动待办后撤销：载荷保留 completed:true，还原行仍为已完成态', async () => {
    const doneManual = { ...MANUAL_ITEM, id: 'mn-done', todo: { ...MANUAL_ITEM.todo, title: '做完的一条', completed: true } };
    const { document, window } = loadHarness({ history: [doneManual, ...CLIP_ITEMS] });
    const listEl = await openTodoView(document);
    const row = () => findAll(listEl, 'todo-row').find((r) => {
      const t = findByClass(r, 'todo-row-title');
      return t && t.textContent === '做完的一条';
    });
    assert.ok(hasClass(row(), 'done'), '前置：已完成的手动待办行带 .done');
    findByClass(row(), 'todo-row-delete').dispatch('click');
    await settle();
    assert.equal(row(), undefined, '删除后行消失');
    const toast = findByClass(document.getElementById('appToastHost'), 'app-toast--action');
    assert.ok(toast, '删除应有带操作按钮的 toast');
    toast.children.find((c) => c.tagName === 'BUTTON').dispatch('click');
    await settle();
    assert.equal(window._createCalls.length, 1, '撤销应调 createTodo 重建');
    assert.equal(window._createCalls[0].completed, true, '撤销载荷应保留 completed:true（主进程按原数据还原，评审 R-03）');
    const restored = row();
    assert.ok(restored, '撤销后行恢复');
    assert.ok(hasClass(restored, 'done'), '还原行应仍为已完成态（.done）');
  });
});

describe('手动新建·草稿保留与 todo:focus（真执行 main.ts）', () => {
  test('⑫ 新建表单输入中推送重绘不丢草稿（title/dueText/priority）', async () => {
    const { document, window } = loadHarness({ history: [...CLIP_ITEMS, TODO_ITEM] });
    const listEl = await openTodoView(document);
    const row = clickAdd(listEl);
    const titleInput = findByClass(row, 'todo-edit-title');
    const dueInput = findByClass(row, 'todo-edit-due');
    titleInput.value = '未保存的新待办';
    titleInput.dispatch('input');
    dueInput.value = '明天 上午9点';
    dueInput.dispatch('input');
    const highBtn = findAll(row, 'todo-edit-pr-btn').find((b) => b.dataset.priority === 'high');
    highBtn.dispatch('click');
    // 新剪贴板内容到达 → 主进程推送 historyUpdated → 重绘不得丢新建草稿
    window._handlers.historyUpdated([
      ...CLIP_ITEMS,
      { id: 'c3', type: 'text', timestamp: NOW, text: 'new clip arrives while creating', length: 29, tags: [] },
      TODO_ITEM,
    ]);
    await settle();
    const rebuilt = findAll(listEl, 'todo-row').find((r) => hasClass(r, 'creating'));
    assert.ok(rebuilt, '推送重绘后新建行应仍在');
    assert.equal(findByClass(rebuilt, 'todo-edit-title').value, '未保存的新待办', 'title 草稿保留');
    assert.equal(findByClass(rebuilt, 'todo-edit-due').value, '明天 上午9点', 'dueText 草稿保留');
    const pr = findAll(rebuilt, 'todo-edit-pr-btn').filter((b) => hasClass(b, 'active'));
    assert.equal(pr[0].dataset.priority, 'high', 'priority 草稿保留');
  });

  test('⑬ onTodoFocus：剪贴板视图 → 切待办并高亮；待办视图 → 不重复切、收起新建/编辑态', async () => {
    const { document, window } = loadHarness({ history: [MANUAL_ITEM, TODO_ITEM, ...CLIP_ITEMS] });
    const listEl = await openTodoView(document);
    // 待办视图内：打开新建表单 + 进入编辑态，再收 todo:focus → 两者都应退出且高亮目标行
    clickAdd(listEl);
    const rows = findAll(listEl, 'todo-row');
    const editBtn = findByClass(rows.find((r) => findByClass(r, 'todo-row-title') && findByClass(r, 'todo-row-title').textContent === '同步评审纪要'), 'todo-row-edit');
    editBtn.dispatch('click');
    window._handlers.todoFocus('mn1');
    await settle();
    assert.equal(findAll(listEl, 'todo-row').some((r) => hasClass(r, 'creating')), false, 'todo:focus 应收起新建表单');
    assert.equal(findAll(listEl, 'todo-row').some((r) => hasClass(r, 'editing')), false, 'todo:focus 应退出编辑态');
    const highlighted = findAll(listEl, 'todo-row').find((r) => hasClass(r, 'highlight'));
    assert.ok(highlighted, '目标行应高亮');
    assert.equal(findByClass(highlighted, 'todo-row-title').textContent, '手动建的一条', '高亮的是 todo:focus 指向的行');
    assert.equal(findAll(listEl, 'view-ghost').length, 0, '已在待办视图不得再触发视图切换转场');
    // 剪贴板视图 → todo:focus 切视图并高亮
    document.getElementById('viewSwitch').dispatch('click'); // → 剪贴板
    await settle();
    window._handlers.todoFocus('mn1');
    await settle();
    assert.equal(findAll(listEl, 'todo-row').length >= 1, true, '切回待办视图');
    const hl2 = findAll(listEl, 'todo-row').find((r) => hasClass(r, 'highlight'));
    assert.ok(hl2, '切视图后目标行应高亮');
    assert.equal(findByClass(hl2, 'todo-row-title').textContent, '手动建的一条', '高亮行正确');
  });
});

describe('手动新建·静态契约', () => {
  test('类型与 IPC 声明：renderer.ts 增 origin/todo 三字段；main.ts 声明 createTodo/onTodoFocus 并带运行时守卫', () => {
    assert.match(rendererTs, /origin\?:\s*'manual'/, 'ClipboardItem 应有 origin 手动标记');
    assert.match(rendererTs, /notify\?:\s*boolean/, 'todo 应有 notify 字段');
    assert.match(rendererTs, /remindedFor\?:\s*number/, 'todo 应有 remindedFor 字段');
    assert.match(rendererTs, /snoozeUntil\?:\s*number/, 'todo 应有 snoozeUntil 字段');
    const mainTs = read(MAIN_TS);
    assert.match(mainTs, /createTodo:\s*\(todo:\s*MainTodoData\)/, 'Window.clipboardAPI 应声明 createTodo');
    assert.match(mainTs, /onTodoFocus:\s*\(cb:\s*\(id:\s*string\)\s*=>\s*void\)/, 'Window.clipboardAPI 应声明 onTodoFocus');
    assert.match(mainTs, /typeof window\.clipboardAPI\.createTodo (===|!==) 'function'/, 'createTodo 调用前应有运行时守卫（兼容旧桩）');
    assert.match(mainTs, /typeof window\.clipboardAPI\.onTodoFocus === 'function'/, 'onTodoFocus 注册前应有运行时守卫');
  });

  test('DOM/CSS 锚点（spec §5.3）：入口行 / 新建行 / 删除按钮', () => {
    const mainTs = read(MAIN_TS);
    for (const cls of ['todo-add-bar', 'todo-add-btn', 'todo-row-delete', 'creating']) {
      assert.match(mainTs, new RegExp(cls), `main.ts 应含 ${cls}`);
    }
    const css = read('src/renderer/main.css');
    for (const sel of ['.todo-add-bar', '.todo-add-btn', '.todo-row.creating', '.todo-row-delete']) {
      assert.match(css, new RegExp(sel.replace(/\./g, '\\.')), `main.css 应含 ${sel}`);
    }
  });

  test('样式契约（评审 R-01）：新建行与编辑行同为纵向拉伸布局，表单满宽', () => {
    const css = read('src/renderer/main.css');
    const block = css.match(/\.todo-row\.creating\s*\{([^}]*)\}/);
    assert.ok(block, '.todo-row.creating 规则块可提取');
    const ref = css.match(/\.todo-row\.editing\s*\{([^}]*)\}/);
    assert.ok(ref, '.todo-row.editing 规则块可提取（对照基准）');
    for (const decl of ['flex-direction: column', 'align-items: stretch']) {
      assert.ok(ref[1].includes(decl), '对照基准 .todo-row.editing 应含 ' + decl);
      assert.ok(block[1].includes(decl), '.todo-row.creating 应与 .todo-row.editing 同款：' + decl + '（.todo-row 基样式是横向 flex，缺了它表单退化为内容宽度子项）');
    }
  });

  test('剪贴板视图隔离：filterHistory 排除手动待办；统计排除手动待办', () => {
    const mainTs = read(MAIN_TS);
    const fh = mainTs.match(/function filterHistory\([\s\S]*?\n\}/);
    assert.ok(fh, 'filterHistory 函数体可提取');
    assert.match(fh[0], /origin !== 'manual'/, 'filterHistory 应排除手动待办');
    const us = mainTs.match(/function updateStats\(\): void \{[\s\S]*?\n\}/);
    assert.ok(us, 'updateStats 函数体可提取');
    assert.match(us[0], /origin !== 'manual'/, 'updateStats 应排除手动待办');
    assert.ok(!mainTs.includes('statCount'), 'main.ts 无历史遗留计数变量名（header-hover.wiring I3 守卫）');
  });
});
