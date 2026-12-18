'use strict';
/**
 * note-dialog.dom.test.js - 备注/确认浮层行为契约（2026-12-17）
 *
 * 背景：面板常态 WS_EX_NOACTIVATE 不夺焦，原生 window.prompt/confirm 弹不出
 *（备注按钮「点击不生效」真机问题）。改为同窗口 overlay + focusSearch 临时夺焦。
 *
 * 真实执行 main.ts（TS 转译）+ 最小 DOM 桩，覆盖：
 *   - onEditNote 打开浮层：填值、置 overlay-active、await focusSearch 后聚焦输入框
 *   - 保存：setItemNote 落库、就地更新三数据源、重绘、blurSearch 恢复可聚焦
 *   - 取消 / 点遮罩 / Esc：关闭且不落库
 *   - 永久删除确认浮层：确认回调触发 purgeTrash，取消不触发
 *   - 静态守卫：renderer main.ts 不再调用 window.prompt / window.confirm
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const SOURCES = ['i18n.ts', 'renderer.ts', 'spring-anim.ts', 'entry-anim.ts', 'dock-anim.ts', 'header-hover-ui.ts', 'main.ts']
  .map((p) => ts.transpileModule(read(path.join('src/renderer', p)), {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None },
  }).outputText).join('\n;\n');

function makeClassList(el) {
  const readSet = () => new Set(String(el.className || '').split(/\s+/).filter(Boolean));
  const write = (s) => { el.className = [...s].join(' '); };
  return {
    add(...cs) { const s = readSet(); cs.forEach((c) => s.add(c)); write(s); },
    remove(...cs) { const s = readSet(); cs.forEach((c) => s.delete(c)); write(s); },
    toggle(c, f) { const s = readSet(); const t = f === undefined ? !s.has(c) : !!f; if (t) s.add(c); else s.delete(c); write(s); return t; },
    contains(c) { return readSet().has(c); },
  };
}
function makeElement(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(), children: [], parentNode: null,
    className: '', id: '', textContent: '', value: '', title: '', hidden: false,
    type: '', placeholder: '', scrollTop: 0, scrollHeight: 0, clientHeight: 100,
    style: {}, dataset: {}, isConnected: true, listeners: {}, _innerHTML: '',
    offsetWidth: 100, isContentEditable: false, selectionStart: 0,
  };
  el.classList = makeClassList(el);
  el.addEventListener = (t, fn) => { (el.listeners[t] = el.listeners[t] || []).push(fn); };
  el.removeEventListener = () => {};
  el.dispatch = (t, evt) => {
    const base = { target: el, currentTarget: el, stopPropagation() {}, preventDefault() {} };
    for (const fn of (el.listeners[t] || [])) fn(Object.assign(base, evt || {}));
  };
  el.focus = () => { el.__focused = true; if (el.ownerDocumentRef) el.ownerDocumentRef.activeElement = el; };
  el.blur = () => { if (el.ownerDocumentRef && el.ownerDocumentRef.activeElement === el) el.ownerDocumentRef.activeElement = null; };
  el.select = () => { el.__selected = true; };
  el.closest = (sel) => {
    if (typeof sel !== 'string') return null;
    const match = (n) => {
      if (!n) return false;
      if (sel.startsWith('.')) return String(n.className || '').split(/\s+/).includes(sel.slice(1));
      if (sel.startsWith('#')) return n.id === sel.slice(1);
      if (sel.startsWith('[')) return Object.prototype.hasOwnProperty.call(n.dataset || {}, sel.slice(1, -1));
      return n.tagName === sel.toUpperCase();
    };
    let node = el; while (node) { if (match(node)) return node; node = node.parentNode; } return null;
  };
  el.contains = (node) => { let n = node; while (n) { if (n === el) return true; n = n.parentNode; } return false; };
  el.appendChild = (c) => { c.parentNode = el; el.children.push(c); return c; };
  el.insertBefore = (c, ref) => { c.parentNode = el; const i = ref ? el.children.indexOf(ref) : -1; if (i >= 0) el.children.splice(i, 0, c); else el.children.push(c); return c; };
  el.querySelector = () => null;
  el.querySelectorAll = () => [];
  el.setAttribute = (k, v) => { if (k === 'title') el.title = v; else el['_attr_' + k] = v; };
  el.getAttribute = (k) => (k === 'title' ? el.title : el['_attr_' + k]);
  el.getBoundingClientRect = () => ({ top: 0, bottom: 10, height: 10, width: 100, left: 0, right: 100 });
  el.scrollTo = () => {};
  el.remove = () => { if (!el.parentNode) return; const i = el.parentNode.children.indexOf(el); if (i >= 0) el.parentNode.children.splice(i, 1); el.parentNode = null; el.isConnected = false; };
  Object.defineProperty(el, 'innerHTML', {
    get() { return el._innerHTML; },
    set(v) { el._innerHTML = String(v); el.children.length = 0; if (el._innerHTML) { const marks = el._innerHTML.match(/class="([^"]+)"/g) || []; for (const m of marks.slice(0, 20)) { const c = makeElement('div'); c.className = m.slice(7, -1).split(' ')[0]; c.parentNode = el; el.children.push(c); } } },
  });
  return el;
}
function loadHarness({ noteResult = true, history = [] } = {}) {
  const registry = new Map();
  const calls = { focusSearch: 0, blurSearch: 0, setOverlayActive: [], setItemNote: [], purgeTrash: [] };
  const doc = {
    listeners: {}, body: makeElement('body'), activeElement: null, visibilityState: 'visible',
    createElement: (t) => { const el = makeElement(t); el.ownerDocumentRef = doc; return el; },
    getElementById(id) {
      if (!registry.has(id)) { const el = makeElement('div'); el.id = id; el.ownerDocumentRef = doc; registry.set(id, el); }
      return registry.get(id);
    },
    addEventListener(t, fn) { (doc.listeners[t] = doc.listeners[t] || []).push(fn); },
    removeEventListener() {}, querySelectorAll: () => [],
    dispatch(t, evt) { const base = { target: doc.body, stopPropagation() {}, preventDefault() {} }; for (const fn of (doc.listeners[t] || [])) fn(Object.assign(base, evt || {})); },
    documentElement: makeElement('html'),
  };
  const win = {
    clipboardAPI: {
      platform: 'win32',
      getHistory: async () => history,
      getFrequent: async () => ({ items: [], groups: [], coldStart: true }),
      getTrash: async () => [],
      focusSearch: async () => { calls.focusSearch++; return true; },
      blurSearch: async () => { calls.blurSearch++; return true; },
      setOverlayActive: (a) => calls.setOverlayActive.push(a),
      setSearchActive: () => {},
      setItemNote: async (id, note) => { calls.setItemNote.push([id, note]); return noteResult; },
      purgeTrash: async (id) => { calls.purgeTrash.push(id); return true; },
      removeItem: async () => ({}), copyItem: async () => ({ ok: true }), copyItemPath: async () => ({ ok: true }),
      simulateInput: async () => ({ ok: true }), clearHistory: async () => ({}), openExternal: async () => ({ ok: true }),
      openFileLocation: async () => ({ ok: true }), openPath: async () => ({}), getFileIcon: async () => null,
      getFilePreview: async () => null, getWindowBounds: async () => null, getCountdown: async () => ({ isCountingDown: false }),
      getBackgroundPattern: async () => null, getTagRules: async () => [], getTagSettings: async () => null,
      getWelcomeState: async () => ({}), getLang: async () => 'zh-CN', setWelcomeShown: async () => ({}),
      setAltPassTipShown: async () => ({}), setItemTodo: async () => ({ ok: true }), removeItemTodo: async () => ({ ok: true }),
      toggleTodoComplete: async () => ({ ok: true }), toggleItemPin: async () => ({ ok: true }),
      validateTagRule: async () => ({ ok: true }), setTagRules: async () => ({ ok: true }),
      onHistoryUpdated: () => {}, onCountdownUpdate: () => {}, onTagSettingsUpdated: () => {},
      onTagRulesUpdated: () => {}, onLangChanged: () => {}, onWindowOpacity: () => {},
      onWindowVisibility: () => {}, onHeaderHover: () => {}, onAboutShow: () => {},
      onBackgroundPatternChanged: () => {}, onModifierPassthrough: () => {}, onTagRulesManagerOpen: () => {},
      onViewShortcut: () => {}, requestEntryPulse: () => {}, setPinned: async () => true,
      verifyPinned: async () => false, mouseEnter: () => {}, mouseLeave: () => {}, diagHit: () => {},
      updateDraggedPosition: async () => true, dragStart: async () => true, dragEnd: async () => true,
    },
  };
  const factory = new Function(
    'document', 'window', 'navigator', 'localStorage', 'module',
    'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
    'requestAnimationFrame', 'MutationObserver', 'getComputedStyle',
    SOURCES + '\n;return { renderHandlers, openNoteDialog, saveNoteDialog, closeNoteDialog, openConfirmDialog, closeConfirmDialog, getState: () => ({ noteDialogItemId, confirmDialogAction }) };',
  );
  const api = factory(doc, win, { language: 'zh-CN' }, { getItem: () => null, setItem() {}, removeItem() {} }, undefined,
    setTimeout, clearTimeout, setInterval, clearInterval, (fn) => setTimeout(fn, 0),
    function MutationObserverStub() { this.observe = () => {}; this.disconnect = () => {}; }, () => ({}));
  return { api, doc, win, calls, registry };
}
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0)); };
const item = (id, note) => ({ id, type: 'text', text: '内容-' + id, timestamp: Date.now(), count: 1, ...(note ? { note } : {}) });

describe('备注浮层（2026-12-17）', () => {
  test('打开：填值 + 挂起 overlay + focusSearch + 聚焦输入框', async () => {
    const h = loadHarness();
    await flush();
    h.api.openNoteDialog(item('a', '旧备注'));
    await flush();
    assert.equal(h.registry.get('noteDialogOverlay').hidden, false);
    assert.equal(h.registry.get('noteDialogInput').value, '旧备注');
    assert.equal(h.calls.focusSearch >= 1, true, '应临时夺焦拿键盘焦点');
    assert.ok(h.calls.setOverlayActive.includes(true), '应挂起自动隐藏');
    assert.equal(h.registry.get('noteDialogInput').__focused, true, '应聚焦输入框');
    assert.equal(h.api.getState().noteDialogItemId, 'a');
  });

  test('保存：setItemNote 落库 + 关闭 + blurSearch + 恢复 overlay', async () => {
    const h = loadHarness();
    await flush();
    h.api.openNoteDialog(item('b'));
    await flush();
    h.registry.get('noteDialogInput').value = '新备注';
    await h.api.saveNoteDialog();
    await flush();
    assert.deepEqual(h.calls.setItemNote, [['b', '新备注']]);
    assert.equal(h.registry.get('noteDialogOverlay').hidden, true, '保存后关闭');
    assert.equal(h.calls.blurSearch >= 1, true, '应恢复不夺焦');
    assert.ok(h.calls.setOverlayActive.includes(false));
    assert.equal(h.api.getState().noteDialogItemId, null);
  });

  test('清空保存 → note 传空串（清除语义）', async () => {
    const h = loadHarness();
    await flush();
    h.api.openNoteDialog(item('c', '旧'));
    await flush();
    h.registry.get('noteDialogInput').value = '   ';
    await h.api.saveNoteDialog();
    await flush();
    assert.deepEqual(h.calls.setItemNote, [['c', '']], 'trim 后空串=清除');
  });

  test('取消 / 点遮罩 / Esc：关闭且不落库', async () => {
    const h = loadHarness();
    await flush();
    h.api.openNoteDialog(item('d'));
    await flush();
    h.registry.get('noteDialogCancel').dispatch('click');
    assert.equal(h.registry.get('noteDialogOverlay').hidden, true);
    assert.equal(h.calls.setItemNote.length, 0);

    h.api.openNoteDialog(item('e'));
    await flush();
    h.registry.get('noteDialogOverlay').dispatch('click', { target: h.registry.get('noteDialogOverlay') });
    assert.equal(h.registry.get('noteDialogOverlay').hidden, true);
    assert.equal(h.calls.setItemNote.length, 0);

    h.api.openNoteDialog(item('f'));
    await flush();
    h.registry.get('noteDialogInput').dispatch('keydown', { key: 'Escape', isComposing: false });
    assert.equal(h.registry.get('noteDialogOverlay').hidden, true);
    assert.equal(h.calls.setItemNote.length, 0);
  });

  test('保存失败：仍关闭浮层并提示，不抛错', async () => {
    const h = loadHarness({ noteResult: false });
    await flush();
    h.api.openNoteDialog(item('g'));
    await flush();
    h.registry.get('noteDialogInput').value = 'x';
    await h.api.saveNoteDialog();
    await flush();
    assert.equal(h.registry.get('noteDialogOverlay').hidden, true);
    assert.deepEqual(h.calls.setItemNote, [['g', 'x']]);
  });
});

describe('通用确认浮层（2026-12-17）', () => {
  test('确认：执行回调（purgeTrash）+ 关闭 + 恢复', async () => {
    const h = loadHarness();
    await flush();
    let fired = 0;
    await h.api.openConfirmDialog({ title: '永久删除', message: '不可恢复', onConfirm: () => { fired++; } });
    await flush();
    assert.equal(h.registry.get('confirmDialogOverlay').hidden, false);
    assert.equal(h.registry.get('confirmDialogTitle').textContent, '永久删除');
    h.registry.get('confirmDialogOk').dispatch('click');
    await flush();
    assert.equal(fired, 1);
    assert.equal(h.registry.get('confirmDialogOverlay').hidden, true);
    assert.equal(h.calls.blurSearch >= 1, true);
  });

  test('取消：不执行回调', async () => {
    const h = loadHarness();
    await flush();
    let fired = 0;
    await h.api.openConfirmDialog({ title: 'x', message: 'y', onConfirm: () => { fired++; } });
    await flush();
    h.registry.get('confirmDialogCancel').dispatch('click');
    assert.equal(fired, 0);
    assert.equal(h.registry.get('confirmDialogOverlay').hidden, true);
  });
});

describe('静态守卫', () => {
  test('renderer main.ts 不再使用 window.prompt / window.confirm', () => {
    const src = read('src/renderer/main.ts');
    assert.ok(!/window\.prompt\s*\(/.test(src), '不得残留原生 prompt');
    assert.ok(!/window\.confirm\s*\(/.test(src), '不得残留原生 confirm');
  });
  test('index.html 含两个浮层结构', () => {
    const html = read('src/renderer/index.html');
    assert.match(html, /id="noteDialogOverlay"/);
    assert.match(html, /id="confirmDialogOverlay"/);
  });
});
