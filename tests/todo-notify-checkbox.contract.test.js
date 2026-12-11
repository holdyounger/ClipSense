'use strict';
/**
 * todo-notify-checkbox.contract.test.js - 「到时间通知」勾选框契约（2026-12-07 REQ-待办手动添加与到期提醒 F2）
 *
 * 真实执行 main.ts（TS 转译 + 最小 DOM 桩，与 todo-edit.contract.test.js 同构）：
 * ① 表单勾选框随截止时间可解析性联动：可解析 → 可用且默认勾选；不可解析/为空 → 置灰不勾选 +
 *   title「填写截止时间后可提醒」；dueInput input 事件实时重算；
 * ② 用户手动改过（change）后不再被默认值覆盖；
 * ③ 编辑态初值：条目已存 notify 为布尔 → 以它为准且视为已改过；
 * ④ 保存载荷：可解析 → notify true/false；不可解析 → 不带 notify 字段；改期清 snoozeUntil、未改期保留；
 * ⑤ 新建行同款联动与载荷；
 * ⑥ 确认卡片：#todoDueRow 内勾选框默认勾选、「移除」随行隐藏、重新识别重置；onConfirmTodo 载荷；
 * ⑦ 行 meta 🔔：notify !== false 且 dueAt 数值的未完成待办在 ⏰ 前加「🔔 」；notify:false / 已完成不显示；
 * ⑧ 草稿：取消勾选后推送重绘仍保持不勾选（touched 随草稿保留）。
 *
 * 红灯：实现前运行 → 应红（见 /tmp/cs-todo-notify-f-red.log）。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const ROOT = path.join(__dirname, '..');
const MAIN_TS = process.env.MAIN_TS || 'src/renderer/main.ts';
const read = (p) => fs.readFileSync(path.isAbsolute(p) ? p : path.join(ROOT, p), 'utf8');
const html = read('src/renderer/index.html');
const css = read('src/renderer/main.css');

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
  const createCalls = [];
  const win = {
    _handlers: handlers, _history: history, _todoCalls: todoCalls, _createCalls: createCalls,
    clipboardAPI: {
      platform: 'win32',
      getHistory: async () => win._history,
      copyItem: async () => ({ ok: true }), copyItemPath: async () => ({ ok: true }),
      simulateInput: async () => ({ ok: true }),
      removeItem: async () => win._history, clearHistory: async () => ({}),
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
      createTodo: async (todo) => {
        createCalls.push(todo);
        const id = 'm' + createCalls.length;
        win._history = [{ id, type: 'text', timestamp: Date.now(), text: '', length: 0, tags: [], origin: 'manual', todo: { ...todo } }, ...win._history];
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

function loadHarness({ history = [], expose = false } = {}) {
  const document = makeDocument();
  const window = makeWindow(history);
  const navigator = { language: 'zh-CN' };
  const localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  const factory = new Function(
    'document', 'window', 'navigator', 'localStorage', 'module',
    'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
    'requestAnimationFrame', 'MutationObserver', 'getComputedStyle',
    SOURCES + (expose ? '\n;return { api: { openTodoConfirm, onConfirmTodo } };' : ''),
  );
  const api = factory(
    document, window, navigator, localStorage, undefined,
    setTimeout, clearTimeout, setInterval, clearInterval,
    (fn) => setTimeout(fn, 0),
    function MutationObserverStub() { this.observe = () => {}; this.disconnect = () => {}; },
    () => ({}),
  );
  return { document, window, api: api && api.api };
}

const flushAsync = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
const settle = async () => { await flushAsync(); await new Promise((r) => setTimeout(r, 15)); await flushAsync(); };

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

/** 递归聚合 textContent（stub 不自动聚合父子文本） */
function allText(el, out = []) {
  if (el.textContent) out.push(el.textContent);
  for (const c of el.children) allText(c, out);
  return out;
}

async function openTodoView(document) {
  await flushAsync();
  document.getElementById('viewSwitch').dispatch('click');
  return document.getElementById('list');
}

function clickEdit(listEl, rowIndex) {
  const rows = findAll(listEl, 'todo-row');
  const row = rows[rowIndex];
  findByClass(row, 'todo-row-edit').dispatch('click');
  return findAll(listEl, 'todo-row').find((r) => hasClass(r, 'editing')) || null;
}

function clickAdd(listEl) {
  findByClass(listEl, 'todo-add-btn').dispatch('click');
  return findAll(listEl, 'todo-row').find((r) => hasClass(r, 'creating')) || null;
}

function notifyOf(row) {
  const label = findByClass(row, 'todo-edit-notify');
  const check = findByClass(row, 'todo-edit-notify-check');
  return { label, check };
}

// ---- 固定装置 ----
const NOW = Date.now();
const startOfToday = (ts) => { const d = new Date(ts); d.setHours(0, 0, 0, 0); return d.getTime(); };
const DAY = 86400000;
const mkTodoItem = (id, title, todoPatch) => ({
  id, type: 'text', timestamp: NOW, text: title, length: title.length, tags: [],
  todo: Object.assign({ title, dueText: '', dueLabel: '', priority: 'medium', tags: [], completed: false, createdAt: NOW }, todoPatch || {}),
});
const CLIP_ITEMS = [{ id: 'c1', type: 'text', timestamp: NOW, text: 'clipboard item one', length: 18, tags: [] }];

describe('表单勾选框·联动（编辑行，真执行 main.ts）', () => {
  test('① 截止时间可解析 → 可用且默认勾选；为空 → 置灰不勾选 + title；input 事件实时联动', async () => {
    const { document } = loadHarness({ history: [...CLIP_ITEMS, mkTodoItem('t1', '同步评审纪要')] });
    const listEl = await openTodoView(document);
    const row = clickEdit(listEl, 0);
    const { label, check } = notifyOf(row);
    assert.ok(label && check, '编辑行应有 label.todo-edit-notify > input.todo-edit-notify-check');
    assert.ok(allText(label).join('').includes('到时间通知'), '勾选框文案「到时间通知」');
    // 条目无 dueText → 不可解析：置灰、不勾选
    assert.equal(check.disabled, true, '无截止时间应禁用');
    assert.equal(check.checked, false, '无截止时间不勾选');
    assert.ok(hasClass(label, 'disabled'), '置灰态 label 带 .disabled');
    assert.ok(!hasClass(label, 'checked'), '未选中态 label 不带 .checked');
    assert.equal(check.title, '填写截止时间后可提醒', '置灰态 input.title');
    // 输入可解析时间（input 事件实时联动）→ 可用且默认勾选
    const dueInput = findByClass(row, 'todo-edit-due');
    dueInput.value = '明天 下午3点';
    dueInput.dispatch('input');
    assert.equal(check.disabled, false, '可解析后应可用');
    assert.equal(check.checked, true, '未手动改过 → 默认勾选');
    assert.ok(hasClass(label, 'checked'), '选中态 label 带 .checked');
    assert.ok(!hasClass(label, 'disabled'), '可用态不带 .disabled');
    // 清空 → 回到置灰
    dueInput.value = '   ';
    dueInput.dispatch('input');
    assert.equal(check.disabled, true, '清空后回到置灰');
    assert.equal(check.checked, false, '清空后不勾选');
  });

  test('② 手动改过（change）后不再被默认值覆盖；往复联动保持用户选择', async () => {
    const { document } = loadHarness({ history: [...CLIP_ITEMS, mkTodoItem('t1', '同步评审纪要')] });
    const listEl = await openTodoView(document);
    const row = clickEdit(listEl, 0);
    const { label, check } = notifyOf(row);
    const dueInput = findByClass(row, 'todo-edit-due');
    dueInput.value = '明天 下午3点';
    dueInput.dispatch('input');
    assert.equal(check.checked, true, '默认勾选');
    // 用户取消勾选（change）→ touched
    check.checked = false;
    check.dispatch('change');
    // 换一个可解析时间 → 仍保持用户选择（不勾选）
    dueInput.value = '后天 上午9点';
    dueInput.dispatch('input');
    assert.equal(check.checked, false, '手动改过后不再被默认值覆盖');
    // 用户再勾选 → 清空再重填 → 保持勾选
    check.checked = true;
    check.dispatch('change');
    dueInput.value = '';
    dueInput.dispatch('input');
    assert.equal(check.disabled, true, '清空 → 置灰');
    dueInput.value = '周五 下午2点';
    dueInput.dispatch('input');
    assert.equal(check.disabled, false, '重填 → 可用');
    assert.equal(check.checked, true, '用户勾选的选择保留');
    assert.ok(hasClass(label, 'checked'), 'label .checked 同步');
  });

  test('③ 编辑态初值：条目已存 notify 为布尔 → 以它为准且视为已改过', async () => {
    const { document } = loadHarness({
      history: [...CLIP_ITEMS, mkTodoItem('tOff', '不提醒的一条', { dueText: '明天下午3点', dueLabel: '明天 15:00', notify: false })],
    });
    const listEl = await openTodoView(document);
    const row = clickEdit(listEl, 0);
    const { check } = notifyOf(row);
    assert.equal(check.checked, false, '已存 notify:false → 不勾选');
    assert.equal(check.disabled, false, '截止时间可解析 → 可用');
    // 视为已改过：换个可解析时间仍保持 false
    const dueInput = findByClass(row, 'todo-edit-due');
    dueInput.value = '后天 上午9点';
    dueInput.dispatch('input');
    assert.equal(check.checked, false, '已存值视为用户选择，不被默认值覆盖');
    // notify:true 对称
    const { document: doc2 } = loadHarness({
      history: [...CLIP_ITEMS, mkTodoItem('tOn', '要提醒的一条', { dueText: '明天下午3点', dueLabel: '明天 15:00', notify: true })],
    });
    const listEl2 = await openTodoView(doc2);
    const row2 = clickEdit(listEl2, 0);
    assert.equal(notifyOf(row2).check.checked, true, '已存 notify:true → 勾选');
  });
});

describe('保存载荷·notify 与 snoozeUntil（编辑行，真执行 main.ts）', () => {
  test('④ 勾选 → notify true；取消 → notify false；不可解析/清空 → 不带 notify 字段', async () => {
    const { document, window } = loadHarness({
      history: [...CLIP_ITEMS, mkTodoItem('t1', '同步评审纪要', { dueText: '明天下午3点', dueLabel: '明天 15:00' })],
    });
    const listEl = await openTodoView(document);
    // 勾选（默认）→ notify true
    let row = clickEdit(listEl, 0);
    findByClass(row, 'todo-edit-save').dispatch('click');
    await settle();
    assert.equal(window._todoCalls.length, 1);
    assert.equal(window._todoCalls[0].todo.notify, true, '默认勾选保存 → notify true');
    // 取消勾选 → notify false
    row = clickEdit(listEl, 0);
    const { check } = notifyOf(row);
    check.checked = false;
    check.dispatch('change');
    findByClass(row, 'todo-edit-save').dispatch('click');
    await settle();
    assert.equal(window._todoCalls.length, 2);
    assert.equal(window._todoCalls[1].todo.notify, false, '取消勾选保存 → notify false');
    // 不可解析片段（有 dueText 无 dueAt）→ 不带 notify 字段
    row = clickEdit(listEl, 0);
    const dueInput = findByClass(row, 'todo-edit-due');
    dueInput.value = '13月40日交';
    dueInput.dispatch('input');
    findByClass(row, 'todo-edit-save').dispatch('click');
    await settle();
    assert.equal(window._todoCalls.length, 3);
    const todo3 = window._todoCalls[2].todo;
    assert.equal(Object.prototype.hasOwnProperty.call(todo3, 'notify'), false, '不可解析 → 不带 notify 字段');
    assert.equal(Object.prototype.hasOwnProperty.call(todo3, 'dueAt'), false, '不可解析 → 不带 dueAt');
    // 清空 → 不带 notify 字段
    row = clickEdit(listEl, 0);
    const dueInput2 = findByClass(row, 'todo-edit-due');
    dueInput2.value = '';
    dueInput2.dispatch('input');
    findByClass(row, 'todo-edit-save').dispatch('click');
    await settle();
    assert.equal(window._todoCalls.length, 4);
    assert.equal(Object.prototype.hasOwnProperty.call(window._todoCalls[3].todo, 'notify'), false, '清空 → 不带 notify 字段');
  });

  test('⑤ 改期清除 snoozeUntil；未改期保留', async () => {
    const dueAt = startOfToday(NOW) + DAY + 15 * 3600000;
    const { document, window } = loadHarness({
      history: [...CLIP_ITEMS, mkTodoItem('t1', '稍后过的一条', { dueText: '明天下午3点', dueLabel: '明天 15:00', dueAt, snoozeUntil: dueAt + 600000 })],
    });
    const listEl = await openTodoView(document);
    // 未改期（同一解析结果）→ snoozeUntil 保留
    let row = clickEdit(listEl, 0);
    findByClass(row, 'todo-edit-save').dispatch('click');
    await settle();
    assert.equal(window._todoCalls[0].todo.snoozeUntil, dueAt + 600000, '未改期 → snoozeUntil 保留');
    // 改期 → snoozeUntil 清除
    row = clickEdit(listEl, 0);
    const dueInput = findByClass(row, 'todo-edit-due');
    dueInput.value = '后天 上午9点';
    dueInput.dispatch('input');
    findByClass(row, 'todo-edit-save').dispatch('click');
    await settle();
    assert.equal(Object.prototype.hasOwnProperty.call(window._todoCalls[1].todo, 'snoozeUntil'), false, '改期 → snoozeUntil 清除');
  });
});

describe('新建行勾选框（真执行 main.ts）', () => {
  test('⑥ 新建行同款联动与载荷：默认勾选 → notify true；取消 → false；不可解析 → 无字段', async () => {
    const { document, window } = loadHarness({ history: [...CLIP_ITEMS] });
    const listEl = await openTodoView(document);
    const row = clickAdd(listEl);
    const { label, check } = notifyOf(row);
    assert.ok(label && check, '新建行应有通知勾选框');
    assert.equal(check.disabled, true, '初始无截止时间 → 置灰');
    assert.equal(check.checked, false, '初始不勾选');
    const dueInput = findByClass(row, 'todo-edit-due');
    dueInput.value = '明天 下午3点';
    dueInput.dispatch('input');
    assert.equal(check.checked, true, '可解析 → 默认勾选');
    const titleInput = findByClass(row, 'todo-edit-title');
    titleInput.value = '新建的提醒待办';
    titleInput.dispatch('input');
    findByClass(row, 'todo-edit-save').dispatch('click');
    await settle();
    assert.equal(window._createCalls.length, 1);
    assert.equal(window._createCalls[0].notify, true, '新建载荷 notify true');
    // 再建一条：取消勾选 → notify false
    const row2 = clickAdd(listEl);
    const { check: check2 } = notifyOf(row2);
    const dueInput2 = findByClass(row2, 'todo-edit-due');
    dueInput2.value = '明天 下午3点';
    dueInput2.dispatch('input');
    check2.checked = false;
    check2.dispatch('change');
    const titleInput2 = findByClass(row2, 'todo-edit-title');
    titleInput2.value = '不提醒的新建';
    titleInput2.dispatch('input');
    findByClass(row2, 'todo-edit-save').dispatch('click');
    await settle();
    assert.equal(window._createCalls[1].notify, false, '新建载荷 notify false');
    // 再建一条：不可解析时间 → 不带 notify 字段
    const row3 = clickAdd(listEl);
    const dueInput3 = findByClass(row3, 'todo-edit-due');
    dueInput3.value = '13月40日';
    dueInput3.dispatch('input');
    const titleInput3 = findByClass(row3, 'todo-edit-title');
    titleInput3.value = '无解析时间';
    titleInput3.dispatch('input');
    findByClass(row3, 'todo-edit-save').dispatch('click');
    await settle();
    assert.equal(Object.prototype.hasOwnProperty.call(window._createCalls[2], 'notify'), false, '不可解析 → 不带 notify 字段');
  });

  test('⑦ 取消勾选后推送重绘：草稿保留不勾选（touched 随草稿）', async () => {
    const { document, window } = loadHarness({ history: [...CLIP_ITEMS] });
    const listEl = await openTodoView(document);
    const row = clickAdd(listEl);
    const { check } = notifyOf(row);
    const dueInput = findByClass(row, 'todo-edit-due');
    dueInput.value = '明天 下午3点';
    dueInput.dispatch('input');
    check.checked = false;
    check.dispatch('change');
    const titleInput = findByClass(row, 'todo-edit-title');
    titleInput.value = '草稿里取消提醒';
    titleInput.dispatch('input');
    window._handlers.historyUpdated([...CLIP_ITEMS, { id: 'c2', type: 'text', timestamp: NOW, text: 'new clip', length: 8, tags: [] }]);
    await settle();
    const rebuilt = findAll(listEl, 'todo-row').find((r) => hasClass(r, 'creating'));
    assert.ok(rebuilt, '推送重绘后新建行仍在');
    const { check: check2 } = notifyOf(rebuilt);
    assert.equal(findByClass(rebuilt, 'todo-edit-title').value, '草稿里取消提醒', 'title 草稿保留');
    assert.equal(findByClass(rebuilt, 'todo-edit-due').value, '明天 下午3点', 'due 草稿保留');
    assert.equal(check2.checked, false, '取消勾选的选择随草稿保留');
    assert.equal(check2.disabled, false, '截止时间仍可解析 → 可用');
  });
});

describe('确认卡片勾选框（真执行 main.ts）', () => {
  const CONFIRM_ITEM = { id: 'c9', type: 'text', timestamp: NOW, text: '明天下午3点交周报', length: 12, tags: [] };

  test('⑧ 识别到时间 → #todoDueRow 显示且默认勾选；「移除」随行隐藏；载荷 notify 正确', async () => {
    const { document, window, api } = loadHarness({ history: [CONFIRM_ITEM], expose: true });
    await flushAsync();
    assert.ok(api && typeof api.openTodoConfirm === 'function', '应暴露 openTodoConfirm 供契约测试');
    api.openTodoConfirm(CONFIRM_ITEM);
    const dueRow = document.getElementById('todoDueRow');
    const check = document.getElementById('todoNotifyCheck');
    assert.equal(dueRow.hidden, false, '识别到时间 → 截止时间行显示');
    assert.equal(check.checked, true, '勾选框默认勾选');
    assert.equal(check.disabled, false, '时间可解析 → 可用');
    // 取消勾选 → 确认 → 载荷 notify false
    check.checked = false;
    await api.onConfirmTodo();
    await settle();
    assert.equal(window._todoCalls.length, 1);
    assert.equal(window._todoCalls[0].todo.notify, false, '确认卡片取消勾选 → notify false');
    assert.equal(window._todoCalls[0].todo.dueText, '明天下午3点', 'dueText 正常');
    // 重新打开 → 重置为勾选；不取消 → notify true
    api.openTodoConfirm(CONFIRM_ITEM);
    assert.equal(document.getElementById('todoNotifyCheck').checked, true, '重新识别 → 重置为勾选');
    await api.onConfirmTodo();
    await settle();
    assert.equal(window._todoCalls[1].todo.notify, true, '确认卡片勾选 → notify true');
    // 「移除」时间 → 行隐藏（勾选框随行）→ 载荷不带 notify
    api.openTodoConfirm(CONFIRM_ITEM);
    document.getElementById('todoDueClear').dispatch('click');
    assert.equal(dueRow.hidden, true, '移除时间 → 行隐藏');
    await api.onConfirmTodo();
    await settle();
    const todo3 = window._todoCalls[2].todo;
    assert.equal(Object.prototype.hasOwnProperty.call(todo3, 'notify'), false, '移除时间 → 不带 notify 字段');
    assert.equal(Object.prototype.hasOwnProperty.call(todo3, 'dueAt'), false, '移除时间 → 不带 dueAt');
  });

  test('⑨ 识别到但不可解析的时间（如 13月40日）→ 勾选框置灰，载荷不带 notify', async () => {
    const { document, window, api } = loadHarness({ history: [], expose: true });
    await flushAsync();
    const weird = { id: 'c8', type: 'text', timestamp: NOW, text: '13月40日交周报', length: 11, tags: [] };
    api.openTodoConfirm(weird);
    const dueRow = document.getElementById('todoDueRow');
    const check = document.getElementById('todoNotifyCheck');
    assert.equal(dueRow.hidden, false, '识别到时间片段 → 行显示（既有行为）');
    assert.equal(check.disabled, true, '时间不可解析 → 置灰');
    assert.equal(check.checked, false, '时间不可解析 → 不勾选');
    await api.onConfirmTodo();
    await settle();
    assert.equal(Object.prototype.hasOwnProperty.call(window._todoCalls[0].todo, 'notify'), false, '不可解析 → 不带 notify 字段');
  });
});

describe('行 meta 🔔（真执行 main.ts）', () => {
  const rowByTitle = (listEl, title) => findAll(listEl, 'todo-row').find((r) => {
    const t = findByClass(r, 'todo-row-title');
    return t && t.textContent === title;
  }) || null;
  const metaOf = (listEl, title) => {
    const row = rowByTitle(listEl, title);
    assert.ok(row, '应找到待办行 ' + title);
    const meta = findByClass(row, 'todo-row-meta');
    return meta ? meta.textContent : '';
  };

  test('⑩ 通知开启（notify !== false 且 dueAt 数值）→ ⏰ 前有 🔔；notify:false / 已完成无 🔔', async () => {
    const dueAt = startOfToday(NOW) + DAY + 15 * 3600000;
    const { document } = loadHarness({
      history: [
        ...CLIP_ITEMS,
        mkTodoItem('tOn', '要提醒的', { dueText: '明天下午3点', dueLabel: '明天 15:00', dueAt }),
        mkTodoItem('tOff', '不提醒的', { dueText: '明天下午3点', dueLabel: '明天 15:00', dueAt, notify: false }),
        mkTodoItem('tDone', '已完成提醒的', { dueText: '明天下午3点', dueLabel: '明天 15:00', dueAt, completed: true }),
        mkTodoItem('tLegacy', '存量无 notify 的', { dueText: '明天下午3点', dueLabel: '明天 15:00', dueAt }),
      ],
    });
    const listEl = await openTodoView(document);
    const mOn = metaOf(listEl, '要提醒的');
    assert.ok(mOn.startsWith('🔔 ⏰ '), '通知开启 → meta 以「🔔 ⏰ 」开头，实际：' + mOn);
    const mOff = metaOf(listEl, '不提醒的');
    assert.ok(mOff.includes('⏰') && !mOff.includes('🔔'), 'notify:false → 无 🔔，实际：' + mOff);
    const mDone = metaOf(listEl, '已完成提醒的');
    assert.ok(mDone.includes('⏰') && !mDone.includes('🔔'), '已完成行不显示 🔔，实际：' + mDone);
    const mLegacy = metaOf(listEl, '存量无 notify 的');
    assert.ok(mLegacy.startsWith('🔔 ⏰ '), '存量（无 notify 字段）按默认口径显示 🔔，实际：' + mLegacy);
  });
});

describe('到时间通知·静态契约', () => {
  test('DOM/CSS 锚点（spec §5.3）：表单勾选框与确认卡片勾选框', () => {
    const mainTs = read(MAIN_TS);
    assert.match(mainTs, /todo-edit-notify/, 'main.ts 应含表单勾选框 label 类');
    assert.match(mainTs, /todo-edit-notify-check/, 'main.ts 应含勾选框 input 类');
    assert.match(html, /id="todoDueRow"[\s\S]*?todo-notify-pick[\s\S]*?id="todoNotifyCheck"/, '确认卡片勾选框应在 #todoDueRow 内');
    assert.match(css, /\.todo-edit-notify/, 'main.css 应含表单勾选框样式');
    assert.match(css, /\.todo-notify-pick/, 'main.css 应含确认卡片勾选框样式');
    assert.match(css, /\.todo-edit-notify\.disabled/, 'main.css 应含置灰态样式');
  });
});
