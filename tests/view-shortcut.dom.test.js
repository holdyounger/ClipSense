'use strict';
/**
 * view-shortcut.dom.test.js - 视图切换快捷键契约（2026-12-16）
 *
 * 真实执行 main.ts（TS 转译）+ 最小 DOM 桩，覆盖：
 *   - Ctrl/⌘+1/2/3/4 直达四视图（clipboard/todo/frequent/trash）
 *   - Ctrl/⌘+Tab 循环下一个、+Shift+Tab 循环上一个
 *   - 排除规则：输入框/可编辑区持焦、确认弹窗打开、lightbox 活跃、IME 组合态、Alt 组合
 *   - 状态点 title 快捷键提示
 * 静态守卫：源码常量、监听器接线、preventDefault、不做 globalShortcut。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.isAbsolute(p) ? p : path.join(ROOT, p), 'utf8');
const transpile = (p) => ts.transpileModule(read(path.join(ROOT, 'src/renderer', p)), {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None },
}).outputText;
const SOURCES = ['i18n.ts', 'renderer.ts', 'spring-anim.ts', 'entry-anim.ts', 'dock-anim.ts', 'header-hover-ui.ts', 'main.ts']
  .map(transpile).join('\n;\n');

// ---- 最小 DOM 桩（同构 todo-first-switch.contract.test.js）----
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
    offsetWidth: 100, isContentEditable: false,
  };
  el.classList = makeClassList(el);
  el.addEventListener = (t, fn) => { (el.listeners[t] = el.listeners[t] || []).push(fn); };
  el.removeEventListener = () => {};
  el.dispatch = (t, evt) => {
    const base = { target: el, currentTarget: el, stopPropagation() {}, preventDefault() {} };
    for (const fn of (el.listeners[t] || [])) fn(Object.assign(base, evt || {}));
  };
  el.appendChild = (child) => { child.parentNode = el; el.children.push(child); return child; };
  el.insertBefore = (child, ref) => { child.parentNode = el; const i = ref ? el.children.indexOf(ref) : -1; if (i >= 0) el.children.splice(i, 0, child); else el.children.push(child); return child; };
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
    const walk = (node) => { for (const c of node.children) { if (String(c.className || '').split(/\s+/).includes(cls)) return c; const f = walk(c); if (f) return f; } return null; };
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
  el.focus = () => { if (el.ownerDocumentRef) el.ownerDocumentRef.activeElement = el; };
  el.blur = () => { if (el.ownerDocumentRef && el.ownerDocumentRef.activeElement === el) el.ownerDocumentRef.activeElement = null; };
  el.scrollTo = () => {};
  el.remove = () => { if (!el.parentNode) return; const i = el.parentNode.children.indexOf(el); if (i >= 0) el.parentNode.children.splice(i, 1); el.parentNode = null; el.isConnected = false; };
  Object.defineProperty(el, 'innerHTML', {
    get() { return el._innerHTML; },
    set(v) { el._innerHTML = String(v); el.children.length = 0; if (el._innerHTML) { const marks = el._innerHTML.match(/class="([^"]+)"/g) || []; for (const m of marks.slice(0, 20)) { const c = makeElement('div'); c.className = m.slice(7, -1).split(' ')[0]; c.parentNode = el; el.children.push(c); } } },
  });
  return el;
}
function makeDocument() {
  const registry = new Map();
  const doc = {
    visibilityState: 'visible', listeners: {}, body: makeElement('body'), activeElement: null,
    createElement: (t) => { const e = makeElement(t); e.ownerDocumentRef = doc; return e; },
    getElementById(id) { if (!registry.has(id)) { const el = makeElement('div'); el.id = id; el.ownerDocumentRef = doc; registry.set(id, el); } return registry.get(id); },
    addEventListener(t, fn) { (doc.listeners[t] = doc.listeners[t] || []).push(fn); },
    removeEventListener() {},
    querySelectorAll: () => [],
    dispatch(t, evt) { const base = { target: doc.body, stopPropagation() {}, preventDefault() {} }; for (const fn of (doc.listeners[t] || [])) fn(Object.assign(base, evt || {})); },
    documentElement: makeElement('html'),
  };
  doc.body.ownerDocumentRef = doc;
  return doc;
}
function makeWindow(platform) {
  const handlers = {};
  const win = {
    _handlers: handlers,
    clipboardAPI: {
      platform: platform || 'win32',
      getHistory: async () => [], copyItem: async () => ({ ok: true }), copyItemPath: async () => ({ ok: true }),
      simulateInput: async () => ({ ok: true }), removeItem: async () => ({}), clearHistory: async () => ({}),
      openExternal: async () => ({ ok: true }), openFileLocation: async () => ({ ok: true }), openPath: async () => ({}),
      getFileIcon: async () => null, getFilePreview: async () => null,
      focusSearch: async () => true, blurSearch: async () => true, setSearchActive: () => {},
      setPinned: async () => true, verifyPinned: async () => false,
      getCountdown: async () => ({ isCountingDown: false, remainingMs: null }),
      mouseEnter: () => {}, mouseLeave: () => {}, diagHit: () => {},
      getWindowBounds: async () => null, updateDraggedPosition: async () => true, dragStart: async () => true, dragEnd: async () => true,
      getBackgroundPattern: async () => null, getTagRules: async () => [], getTagSettings: async () => null,
      getWelcomeState: async () => ({}), getLang: async () => 'zh-CN', setWelcomeShown: async () => ({}),
      setAltPassTipShown: async () => ({}), setOverlayActive: () => {},
      setItemTodo: async () => ({ ok: true }), removeItemTodo: async () => ({ ok: true }),
      toggleTodoComplete: async () => ({ ok: true }), toggleItemPin: async () => ({ ok: true }),
      requestEntryPulse: () => {}, validateTagRule: async () => ({ ok: true }), setTagRules: async () => ({ ok: true }),
      getFrequent: async () => ({ items: [], groups: [], coldStart: true }), getTrash: async () => [],
      onHistoryUpdated: (cb) => { handlers.historyUpdated = cb; }, onCountdownUpdate: () => {},
      onTagSettingsUpdated: () => {}, onTagRulesUpdated: () => {}, onLangChanged: () => {},
      onWindowOpacity: () => {}, onWindowVisibility: () => {}, onHeaderHover: () => {}, onAboutShow: () => {},
      onBackgroundPatternChanged: () => {}, onModifierPassthrough: () => {}, onTagRulesManagerOpen: () => {},
      onViewShortcut: (cb) => { handlers.viewShortcut = cb; }, // 2026-12-16 修复：主进程全局快捷键推送
    },
  };
  return win;
}
function loadHarness({ platform = 'win32', lightboxActive = false } = {}) {
  const document = makeDocument();
  const window = makeWindow(platform);
  const navigator = { language: 'zh-CN' };
  const localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  if (lightboxActive) window.isLightboxActive = () => true;
  const factory = new Function(
    'document', 'window', 'navigator', 'localStorage', 'module',
    'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
    'requestAnimationFrame', 'MutationObserver', 'getComputedStyle',
    SOURCES + '\n;return { getState: () => ({ activePanel, confirmOpen }) };',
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
/** 派发 keydown（默认携带 preventDefault 记录器） */
function press(doc, evt) {
  let prevented = false;
  doc.dispatch('keydown', Object.assign({ preventDefault: () => { prevented = true; } }, evt));
  return () => prevented;
}

// ==================== ① 快捷键直达（数字键）====================
describe('视图快捷键·数字直达', () => {
  test('初始为 clipboard，Ctrl+1/2/3/4 分别直达四视图', async () => {
    const { api, document } = loadHarness();
    await flushAsync();
    assert.equal(api.getState().activePanel, 'clipboard');
    for (const [code, expected] of [['Digit2', 'todo'], ['Digit3', 'frequent'], ['Digit4', 'trash'], ['Digit1', 'clipboard']]) {
      press(document, { code, ctrlKey: true, altKey: false, shiftKey: false, isComposing: false });
      assert.equal(api.getState().activePanel, expected, `Ctrl+${code} → ${expected}`);
    }
  });
  test('只给 key（桩环境）也能识别：code 缺失时回退 key', async () => {
    const { api, document } = loadHarness();
    await flushAsync();
    press(document, { key: '4', ctrlKey: true, altKey: false, shiftKey: false, isComposing: false });
    assert.equal(api.getState().activePanel, 'trash');
  });
  test('命中数字键时调用 preventDefault（阻止浏览器切标签）', async () => {
    const { document } = loadHarness();
    await flushAsync();
    const prevented = press(document, { code: 'Digit3', ctrlKey: true, altKey: false, shiftKey: false, isComposing: false });
    assert.equal(prevented(), true);
  });
});

// ==================== ② Tab 循环 ====================
describe('视图快捷键·Tab 循环', () => {
  test('Ctrl+Tab 循环下一个（clipboard→todo→frequent→trash→clipboard）', async () => {
    const { api, document } = loadHarness();
    await flushAsync();
    const seq = ['todo', 'frequent', 'trash', 'clipboard'];
    for (const expected of seq) {
      press(document, { code: 'Tab', ctrlKey: true, altKey: false, shiftKey: false, isComposing: false });
      assert.equal(api.getState().activePanel, expected, `Ctrl+Tab → ${expected}`);
    }
  });
  test('Ctrl+Shift+Tab 循环上一个（clipboard→trash）', async () => {
    const { api, document } = loadHarness();
    await flushAsync();
    press(document, { code: 'Tab', ctrlKey: true, shiftKey: true, altKey: false, isComposing: false });
    assert.equal(api.getState().activePanel, 'trash');
  });
});

// ==================== ③ 排除规则 ====================
describe('视图快捷键·排除规则', () => {
  test('输入框持焦时不切换', async () => {
    const { api, document } = loadHarness();
    await flushAsync();
    const input = document.createElement('input');
    document.activeElement = input;
    press(document, { code: 'Digit2', ctrlKey: true, altKey: false, shiftKey: false, isComposing: false });
    assert.equal(api.getState().activePanel, 'clipboard', 'input 持焦：不切换');
    document.activeElement = null;
    press(document, { code: 'Digit2', ctrlKey: true, altKey: false, shiftKey: false, isComposing: false });
    assert.equal(api.getState().activePanel, 'todo', '失焦后：恢复正常切换');
  });
  test('可编辑区（contentEditable）持焦时不切换', async () => {
    const { api, document } = loadHarness();
    await flushAsync();
    const ce = document.createElement('div'); ce.isContentEditable = true;
    document.activeElement = ce;
    press(document, { code: 'Digit3', ctrlKey: true, altKey: false, shiftKey: false, isComposing: false });
    assert.equal(api.getState().activePanel, 'clipboard');
  });
  test('Alt 组合不触发（避开 Alt+V 唤出语义）', async () => {
    const { api, document } = loadHarness();
    await flushAsync();
    press(document, { code: 'Digit2', ctrlKey: true, altKey: true, shiftKey: false, isComposing: false });
    assert.equal(api.getState().activePanel, 'clipboard');
  });
  test('IME 组合态不触发', async () => {
    const { api, document } = loadHarness();
    await flushAsync();
    press(document, { code: 'Digit2', ctrlKey: true, altKey: false, shiftKey: false, isComposing: true });
    assert.equal(api.getState().activePanel, 'clipboard');
  });
  test('无修饰键的裸数字/Tab 不触发', async () => {
    const { api, document } = loadHarness();
    await flushAsync();
    press(document, { code: 'Digit2', ctrlKey: false, altKey: false, shiftKey: false, isComposing: false });
    press(document, { code: 'Tab', ctrlKey: false, altKey: false, shiftKey: false, isComposing: false });
    assert.equal(api.getState().activePanel, 'clipboard');
  });
  test('lightbox 活跃时不切换', async () => {
    const { api, document } = loadHarness({ lightboxActive: true });
    await flushAsync();
    press(document, { code: 'Digit4', ctrlKey: true, altKey: false, shiftKey: false, isComposing: false });
    assert.equal(api.getState().activePanel, 'clipboard');
  });
  test('Shift+数字不触发（留给系统）', async () => {
    const { api, document } = loadHarness();
    await flushAsync();
    press(document, { code: 'Digit2', ctrlKey: true, altKey: false, shiftKey: true, isComposing: false });
    assert.equal(api.getState().activePanel, 'clipboard');
  });
  test('越界数字（Ctrl+9）不切换', async () => {
    const { api, document } = loadHarness();
    await flushAsync();
    press(document, { code: 'Digit9', ctrlKey: true, altKey: false, shiftKey: false, isComposing: false });
    assert.equal(api.getState().activePanel, 'clipboard');
  });
});

// ==================== ④ Mac 平台（⌘）====================
describe('视图快捷键·Mac ⌘ 修饰键', () => {
  test('metaKey 生效、ctrlKey 不生效（darwin）', async () => {
    const { api, document } = loadHarness({ platform: 'darwin' });
    await flushAsync();
    press(document, { code: 'Digit2', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, isComposing: false });
    assert.equal(api.getState().activePanel, 'clipboard', 'darwin 下 Ctrl 不生效');
    press(document, { code: 'Digit2', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false });
    assert.equal(api.getState().activePanel, 'todo', 'darwin 下 ⌘ 生效');
  });
  test('Mac 状态点 title 用 ⌘ 前缀', async () => {
    const { document } = loadHarness({ platform: 'darwin' });
    await flushAsync();
    const dots = document.getElementById('viewDots').children.filter((c) => c.classList.contains('view-dot'));
    assert.ok(dots.length >= 4, '生成 4 个状态点');
    assert.match(dots[0].title, /^⌘\+1 /);
  });
});

// ==================== ⑤ 状态点 title 提示（Win）====================
describe('视图快捷键·状态点提示', () => {
  test('Win 状态点 title 含 Ctrl+N 提示', async () => {
    const { document } = loadHarness();
    await flushAsync();
    const dots = document.getElementById('viewDots').children.filter((c) => c.classList.contains('view-dot'));
    assert.equal(dots.length, 4);
    assert.equal(dots[0].title, 'Ctrl+1 剪贴板');
    assert.equal(dots[3].title, 'Ctrl+4 回收站');
  });
});

// ==================== ⑤b 主进程推送（实际生效路径）行为验证 ====================
describe('视图快捷键·主进程推送行为', () => {
  test('onViewShortcut 推送 index=1/2/3 直达对应视图', async () => {
    const { api, window } = loadHarness();
    await flushAsync();
    assert.equal(typeof window._handlers.viewShortcut, 'function', '渲染层已订阅 onViewShortcut');
    for (const [index, expected] of [[1, 'todo'], [2, 'frequent'], [3, 'trash'], [0, 'clipboard']]) {
      window._handlers.viewShortcut({ index });
      assert.equal(api.getState().activePanel, expected, `IPC index=${index} → ${expected}`);
    }
  });
  test('越界 index 被忽略，不切视图', async () => {
    const { api, window } = loadHarness();
    await flushAsync();
    window._handlers.viewShortcut({ index: 99 });
    assert.equal(api.getState().activePanel, 'clipboard');
  });
});

// ==================== ⑥ 静态守卫 ====================
describe('视图快捷键·渲染层兜底静态守卫', () => {
  const mainTs = read('src/renderer/main.ts');
  const ANCHOR = '// 视图快捷键·渲染层兜底（2026-12-16）';
  const seg = () => mainTs.slice(mainTs.indexOf(ANCHOR), mainTs.indexOf(ANCHOR) + 2000);
  test('存在 document keydown 兜底监听且含数字与 Tab 分支', () => {
    assert.match(seg(), /^\/\/ 视图快捷键·渲染层兜底（2026-12-16）[\s\S]{0,700}document\.addEventListener\('keydown'/);
    assert.match(seg(), /Digit\|Numpad/);
    assert.match(seg(), /key === 'Tab'[\s\S]{0,200}shiftKey \? -1 : 1/);
  });
  test('排除规则齐备：confirmOpen / activeElement / isContentEditable / lightbox / isComposing / altKey', () => {
    for (const token of ['confirmOpen', 'activeElement', 'isContentEditable', 'isLightboxActive', 'isComposing', 'e.altKey']) {
      assert.ok(seg().includes(token), `快捷键兜底段应含 ${token}`);
    }
  });
  test('使用 switchPanel 复用动画与幂等，渲染层不直接调 globalShortcut', () => {
    assert.match(seg(), /switchPanel\(target\.id/);
    assert.match(seg(), /switchPanel\(next\.id/);
    assert.ok(!/globalShortcut\.register|require\(['"]electron['"]\)/.test(seg()), '渲染层不调用 globalShortcut.register');
  });
  test('命中时 preventDefault', () => {
    assert.ok((seg().match(/e\.preventDefault/g) || []).length >= 2);
  });
});

// ==================== ⑦ 主进程全局注册 + IPC 推送（2026-12-16 修复）====================
describe('视图快捷键·主进程全局注册契约', () => {
  const indexTs = read('src/main/index.ts');
  const preloadTs = read('src/renderer/preload.ts');
  const mainTs = read('src/renderer/main.ts');

  test('主进程注册 4 个全局快捷键（平台修饰键 Ctrl/Command）', () => {
    assert.match(indexTs, /const VIEW_MOD = process\.platform === 'darwin' \? 'Command' : 'Ctrl'/);
    assert.match(indexTs, /const VIEWS_COUNT = 4/);
    assert.match(indexTs, /globalShortcut\.register\(`\$\{VIEW_MOD\}\+\$\{i\}`/);
    assert.match(indexTs, /for \(let i = 1; i <= VIEWS_COUNT; i\+\+\)/);
  });
  test('命中时校验面板可见 + 窗口未销毁 + 推送 view:shortcut', () => {
    const at = indexTs.indexOf('const VIEW_MOD =');
    const seg = indexTs.slice(at, at + 900);
    for (const token of ['ed.isWindowVisible', 'mw.isDestroyed()', "webContents.send('view:shortcut'", 'index: idx']) {
      assert.ok(seg.includes(token), `全局注册段应含 ${token}`);
    }
  });
  test('隐藏时不动作（isWindowVisible 守卫在 send 之前）', () => {
    const at = indexTs.indexOf('const VIEW_MOD =');
    const seg = indexTs.slice(at, at + 900);
    assert.ok(seg.indexOf('isWindowVisible') < seg.indexOf("webContents.send('view:shortcut'"),
      '可见性守卫必须先于推送');
  });
  test('preload 桥接 onViewShortcut 订阅 view:shortcut', () => {
    assert.match(preloadTs, /onViewShortcut:[\s\S]{0,120}subscribe<\{ index: number \}>\('view:shortcut'/);
  });
  test('渲染层订阅 onViewShortcut 并调 switchPanel（实际生效路径）', () => {
    const at = mainTs.indexOf('// 视图快捷键·主进程通道');
    const seg = mainTs.slice(at, at + 700);
    assert.match(seg, /onViewShortcut\(\(\{ index \}\) =>/);
    assert.match(seg, /switchPanel\(target\.id/);
  });
  test('渲染层订阅带 VIEWS[index] 越界防护', () => {
    const at = mainTs.indexOf('// 视图快捷键·主进程通道');
    const seg = mainTs.slice(at, at + 700);
    assert.match(seg, /const target = VIEWS\[index\]/);
    assert.match(seg, /if \(!target\) return/);
  });
});
