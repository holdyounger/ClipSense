'use strict';
/** 契约：托盘菜单批次三·交互续篇（2026-12-02 小M）
 *
 * 背景：核心交互（依赖置灰 / 状态补丁 / 关窗竞态）落地后，主会话审计出渲染层
 * （src/renderer/tray-menu.html）一批交互缺陷，交交互续篇子代理修复。与主进程约定的协议：
 *   P-3 渲染层 → 主进程通道 tray-menu:hold-blur，负载 boolean：true 表示系统取色器打开期间
 *       请勿因 blur 收起菜单（主进程侧 120 秒自动清除兜底）。
 *
 * 契约：
 * C   退出确认统一（2026-12-11 反转：段条键唯一入口）：退出唯一入口是段条末端 tm-exit 键；
 *     带 confirm 时点键切菜单层、临时造一行换成就地确认条（完整告警 + 取消 / 确认退出），
 *     取消则连临时行一起移除（不留第二个「退出」）；确认后回传 (action, undefined, true) 关窗。
 *     无 confirm 配置直接回传 + 关窗（兼容精简载荷）。
 * C2  段条退出键预览滞留：移入退出键清掉预览层并回弹锁定层；没有预览层时不重绘。
 * F   取色器期间不让菜单失焦收起：四个原生取色器输入点击发 hold-blur true；change / cancel /
 *     窗口 focus 发 false；点击 400ms 后窗口仍有焦点也发 false。夹具缺 DOM API 不抛错。
 *     收尾 F8（2026-12-02）收紧：400ms 复查可能早于系统对话框夺焦，增加「点击后是否发生过
 *     window blur」跟踪 —— 发生过 blur 则复查不解除，等 change / cancel / focus。
 * G   键盘可达：行 tabIndex 0（置灰行 -1 + aria-disabled）、role menuitem(check|radio)、aria-checked；
 *     Enter / Space 与点击走同一激活函数（Space preventDefault）；方向键 / Home / End 层内移焦；
 *     返回行 role button；页内下拉触发器 tabindex 0、键盘可开可选、Esc 先关列表；隐藏的原生
 *     select tabindex -1。不自动抢焦点，保留 focus-visible 焦点环。
 * J   重开保持当前层：菜单打开态下重发 tray-menu:init，留在用户当前所在的层（含下钻路径逐级
 *     按 label 找回）；找不到路径回退到仍有效的原段，再不行回菜单层；关窗 / 隐藏后的 init 回菜单层。
 * K2  返回行「← 回到哪一层」+ 吸顶（position: sticky）；一级下钻点段名、二级以上点栈顶属主名（收尾 F7）。
 *
 * 红检：行为用例在修复前的代码上应失败。修复前副本可用 TRAY_MENU_HTML=<路径> 指向
 *（做法：复制一份 tray-menu.html，把各项修复还原后另存）。⚠️ 系统取色器是否真的让浮窗 blur、
 * 吸顶与焦点环的实际观感、Space 防滚动均需实机验证，本文件只守卫渲染层逻辑。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.isAbsolute(p) ? p : path.join(ROOT, p), 'utf8');
const HTML_PATH = process.env.TRAY_MENU_HTML || 'src/renderer/tray-menu.html';
const HTML = read(HTML_PATH);
const SCRIPT = HTML.match(/<script>([\s\S]*?)<\/script>/)[1];

// ---- 最小 DOM 桩（与 tray-batch3-core.contract.test.js 同构，直接读 src 不依赖 dist）----
// 相对核心夹具的增强：① 属性走独立 attrs 对象（setAttribute / getAttribute / removeAttribute 齐全），
// 行的 role / aria-* 要能读回来；② focus() 计数（_focused），方向键移焦要能断言「焦点到了哪一行」；
// ③ tabIndex 普通属性。children 仍是只有 length / 下标的 HTMLCollection 仿真。
function mkEl(tag) {
  const listeners = {};
  const kids = [];
  const queried = {};
  const classes = new Set();
  const attrs = {};
  let html = '';
  const collection = function () {
    const o = { length: kids.length };
    for (let i = 0; i < kids.length; i++) o[i] = kids[i];
    return o;
  };
  const el = {
    tagName: tag || 'div', parentNode: null, dataset: {}, value: '', title: '', textContent: '',
    options: [], type: '', checked: false, disabled: false, open: false, tabIndex: undefined,
    offsetWidth: 254, offsetHeight: 200, clientWidth: 238,
    style: { setProperty() {} },
    classList: {
      add(...cs) { cs.forEach((c) => classes.add(c)); },
      remove(...cs) { cs.forEach((c) => classes.delete(c)); },
      contains(c) { return classes.has(c); },
      toggle(c, force) {
        const on = force === undefined ? !classes.has(c) : !!force;
        if (on) classes.add(c); else classes.delete(c);
        return on;
      },
    },
    _classes: classes,
    get className() { return Array.from(classes).join(' '); },
    set className(v) {
      classes.clear();
      String(v).split(/\s+/).filter(Boolean).forEach((c) => classes.add(c));
    },
    set innerHTML(v) { html = v; kids.length = 0; }, get innerHTML() { return html; },
    get children() { return collection(); }, get childNodes() { return collection(); },
    appendChild(c) { c.parentNode = el; kids.push(c); return c; },
    insertBefore(c) { c.parentNode = el; kids.unshift(c); return c; },
    cloneNode() { return mkEl(tag); },
    remove() {
      if (!el.parentNode) return;
      const i = el.parentNode._kids.indexOf(el);
      if (i >= 0) el.parentNode._kids.splice(i, 1);
      el.parentNode = null;
    },
    _kids: kids,
    scrollTo() {},
    focus() { el._focused = (el._focused || 0) + 1; },
    getBoundingClientRect() { return { height: 100, width: 300, top: 0, bottom: 100, left: 0 }; },
    querySelector(sel) {
      const m = /^\.([\w-]+)$/.exec(sel);
      if (m) {
        const hit = (function find(root) {
          for (const c of Array.from(root.children || [])) {
            if (!c || !c._classes) continue;
            if (c._classes.has(m[1])) return c;
            const deep = c.children && c.children.length ? find(c) : null;
            if (deep) return deep;
          }
          return null;
        })(el);
        if (hit) return hit;
      }
      if (!queried[sel]) queried[sel] = mkEl('div');
      return queried[sel];
    },
    querySelectorAll() { return []; },
    setAttribute(k, v) { attrs[k] = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null; },
    removeAttribute(k) { delete attrs[k]; },
    addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); },
    removeEventListener() {},
    dispatch(t, evt) { for (const fn of (listeners[t] || []).slice()) fn(evt || { stopPropagation() {} }); },
    _listeners: listeners,
  };
  return el;
}

// 受控时钟：关窗 120ms / 悬停预览 300ms / 回弹 250ms / 取色器复查 400ms 全部进虚拟队列。
function makeClock() {
  let now = 0, seq = 0;
  const timers = new Map();
  return {
    setTimeout(fn, ms) { const id = ++seq; timers.set(id, { at: now + (Number(ms) || 0), fn }); return id; },
    clearTimeout(id) { timers.delete(id); },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let pick = null;
        for (const [id, t] of timers) {
          if (t.at <= target && (!pick || t.at < pick.t.at || (t.at === pick.t.at && id < pick.id))) pick = { id, t };
        }
        if (!pick) break;
        now = pick.t.at; timers.delete(pick.id); pick.t.fn();
      }
      now = target;
    },
  };
}

/**
 * 载入渲染层脚本。
 * opts.hasFocus    —— 给 document 装 hasFocus()，返回值由 h.hasFocus.value 控制（缺省不装，模拟无此 API 的夹具）
 * opts.windowEvents —— 给 window 装 addEventListener（缺省是只有 matchMedia 的普通对象），监听收在 h.winListeners
 */
function loadTray(opts) {
  opts = opts || {};
  const clock = makeClock();
  const sent = [];
  const listeners = {};
  const docQueries = {};
  const winListeners = {};
  const els = { card: mkEl('div'), view: mkEl('div'), seg: mkEl('div') };
  const hasFocus = { value: true };
  const doc = {
    documentElement: mkEl('html'),
    body: mkEl('body'),
    getElementById: (id) => els[id],
    createElement: (tag) => mkEl(tag),
    addEventListener(t, fn) { (listeners['doc:' + t] = listeners['doc:' + t] || []).push(fn); },
    querySelector: (sel) => { if (!docQueries[sel]) docQueries[sel] = mkEl('div'); return docQueries[sel]; },
  };
  if (opts.hasFocus) doc.hasFocus = () => hasFocus.value;
  const win = { matchMedia: () => ({ matches: false }) };
  if (opts.windowEvents) {
    win.addEventListener = (t, fn) => { (winListeners[t] = winListeners[t] || []).push(fn); };
  }
  const fakeRequire = (n) => n === 'electron'
    ? {
      ipcRenderer: {
        on(ch, fn) { (listeners[ch] = listeners[ch] || []).push(fn); },
        send(ch, ...args) { sent.push([ch, ...args]); },
        invoke: () => Promise.resolve(null),
      },
    }
    : require(n);
  // 红检指向修复前副本时，新增函数 / 变量不存在：一律用 typeof 守卫，让各用例各跑各的
  const api = new Function('require', 'document', 'getComputedStyle', 'requestAnimationFrame', 'window',
    'setTimeout', 'clearTimeout',
    SCRIPT + '\n;return {render, select, renderNode, view, seg, requestClose, makeThemePicker, makeThemeAutoPanel,' +
    ' installSelectFallback: typeof installSelectFallback === \'function\' ? installSelectFallback : null,' +
    ' guardNativeColorPicker: typeof guardNativeColorPicker === \'function\' ? guardNativeColorPicker : null,' +
    ' applyStatePatch: typeof applyStatePatch === \'function\' ? applyStatePatch : null,' +
    ' model: () => model, pinned: () => pinnedKey, preview: () => previewKey, isClosing: () => closing,' +
    ' menuOpen: () => (typeof menuOpen === \'boolean\' ? menuOpen : null),' +
    ' drill: () => ({ label: submenuNode && submenuNode.label, returnKey: submenuReturnKey,' +
    '   stack: submenuStack.map(function (s) { return s.node.label; }) })};'
  )(fakeRequire, doc, () => ({ maxHeight: '640px', paddingTop: '8', paddingBottom: '8' }),
    (fn) => fn(), win, clock.setTimeout, clock.clearTimeout);
  return { api, sent, listeners, els, clock, doc, win, winListeners, hasFocus };
}

// ---- 载荷与取行工具 ----
function basePayload() {
  return {
    items: [
      { label: '显示/隐藏', action: 'act_toggle' },
      { label: '主题色…', type: 'theme' },
    ],
    pinned: 0.6, passthrough: 0.5, themeColor: null,
  };
}
const EXIT_CONFIRM = { title: '退出 ClipSense？', message: '退出会永久删除待恢复的历史。', okText: '确认退出', cancelText: '取消' };
// 退出项：主进程真实下发形态（tail + confirm）；confirm=false 模拟精简载荷
function exitPayload(withConfirm) {
  const p = basePayload();
  const exit = { label: '退出', action: 'act_quit' };
  if (withConfirm) exit.confirm = EXIT_CONFIRM;
  p.items.push(exit);
  return p;
}
// 两级下钻：更多层 → ZZ 一级组 → ZZ 二级组 → 二级开关
function drillPayload() {
  return {
    items: [
      { label: '显示/隐藏', action: 'act_toggle' },
      { label: 'ZZ 一级组', hasSubmenu: true, children: [
        { label: 'ZZ 二级组', hasSubmenu: true, children: [
          { label: '二级开关', type: 'checkbox', checked: false, keepOpen: true, action: 'b1' },
        ] },
        { label: '一级开关', type: 'checkbox', checked: true, keepOpen: true, action: 'a1' },
      ] },
    ],
    pinned: 0.6, passthrough: 0.5, themeColor: null,
  };
}

const kidsOf = (el) => Array.from(el.children || []);
// view 内全部菜单行（含界面层卡片里的嵌套行），与渲染层 collectRows 同口径
function rowsOf(root) {
  const out = [];
  (function walk(el) {
    for (const c of Array.from(el.children || [])) {
      if (!c) continue;
      if (c._menuNode) out.push(c);
      if (c.children && c.children.length) walk(c);
    }
  })(root);
  return out;
}
const rowByLabel = (view, label) => rowsOf(view).find((c) => c._menuNode.label === label);
const layerLabels = (view) => rowsOf(view).map((c) => c._menuNode.label);
const hasClass = (el, c) => el._classes.has(c);
const backRow = (view) => kidsOf(view).find((c) => c.className === 'item submenu-back');
const actions = (sent) => sent.filter((c) => c[0] === 'tray-menu:action');
const closes = (sent) => sent.filter((c) => c[0] === 'tray-menu:close');
const holds = (sent) => sent.filter((c) => c[0] === 'tray-menu:hold-blur');
const click = (el) => el.dispatch('click', { stopPropagation() {} });
const init = (h, cfg) => { for (const fn of (h.listeners['tray-menu:init'] || [])) fn(null, cfg); };
const segButtonByText = (seg, text) => kidsOf(seg).find((b) => b.children[1] && b.children[1].textContent === text);
const segExit = (seg) => kidsOf(seg).find((b) => b._classes.has('tm-exit'));
const confirmBox = (row) => row.children[0]; // .confirm-box：[title, msg, actions[cancel, ok]]
// 键盘事件：记录 preventDefault / stopPropagation 调用次数
const press = (el, key) => {
  const e = { key, prevented: 0, stopped: 0,
    preventDefault() { e.prevented++; }, stopPropagation() { e.stopped++; } };
  el.dispatch('keydown', e);
  return e;
};
// 整文件「不得出现 / 必须出现」类守卫：用 ok(test) 而非 doesNotMatch / match，失败时不必把整份 HTML 打进报告
const absent = (re, msg) => assert.ok(!re.test(HTML), msg + '（命中 ' + re + '）');
const present = (re, msg) => assert.ok(re.test(HTML), msg + '（未命中 ' + re + '）');
const fnBody = (sig) => {
  const i = HTML.indexOf(sig);
  assert.ok(i >= 0, '应有 ' + sig);
  return HTML.slice(i, HTML.indexOf('\n  }', i));
};

// 渲染后进入「更多」层的下钻组
function drillInto(h, payload, labels) {
  init(h, payload);
  h.api.select('__rest__', true);
  labels.forEach((l) => click(rowByLabel(h.api.view, l)));
}

describe('C 退出确认统一：段条退出键临时行走就地确认条（唯一入口）', () => {
  test('C-1 带 confirm：点段条键 → 切菜单层、临时行换成确认条（完整告警）、不回传；确认后回传 (action, undefined, true) 并关窗', () => {
    const h = loadTray();
    init(h, exitPayload(true));
    h.api.select('window', true); // 先离开菜单层，验证点退出键会把视图带回菜单层
    assert.strictEqual(rowByLabel(h.api.view, '退出'), undefined, '起点：界面层，菜单层无退出行');
    const exitKey = segExit(h.els.seg);
    assert.ok(exitKey, '段条末端应有唯一退出键');

    click(exitKey);
    assert.strictEqual(actions(h.sent).length, 0, '点退出键不得直接回传 action');
    assert.strictEqual(h.api.pinned(), 'menu', '应切到菜单层');
    assert.strictEqual(hasClass(exitKey, 'confirm-armed'), false, '退出键不自带待确认态');
    assert.strictEqual(exitKey.children[1].textContent, '退出', '退出键文案不变（完整告警走确认条）');

    const row = rowByLabel(h.api.view, '退出');
    assert.ok(row, '应临时造一行承载确认条');
    assert.strictEqual(hasClass(row, 'confirming'), true, '临时行应已换成确认条');
    const box = confirmBox(row);
    assert.strictEqual(box.children[0].textContent, EXIT_CONFIRM.title, '确认条标题来自主进程下发');
    assert.strictEqual(box.children[1].textContent, EXIT_CONFIRM.message,
      '必须显示完整告警（退出会永久删除待恢复的历史）');
    assert.strictEqual(box.children[2].children[0].textContent, EXIT_CONFIRM.cancelText);
    assert.strictEqual(box.children[2].children[1].textContent, EXIT_CONFIRM.okText);

    click(box.children[2].children[1]); // 确认退出
    assert.deepStrictEqual(actions(h.sent), [['tray-menu:action', 'act_quit', undefined, true]],
      '确认后回传 action + 令牌');
    assert.strictEqual(closes(h.sent).length, 0, 'close 走 120ms 延时');
    h.clock.advance(130);
    assert.strictEqual(closes(h.sent).length, 1, '确认后应关窗');
  });

  test('C-1b 确认条上点取消：临时行连节点移除、零 action、不关窗', () => {
    const h = loadTray();
    init(h, exitPayload(true));
    click(segExit(h.els.seg));
    const row = rowByLabel(h.api.view, '退出');
    assert.ok(row, '取消前临时行应在');
    click(confirmBox(row).children[2].children[0]); // 取消
    assert.strictEqual(rowByLabel(h.api.view, '退出'), undefined, '取消后临时行须移除，不留第二个退出');
    assert.strictEqual(actions(h.sent).length, 0, '取消不得回传 action');
    h.clock.advance(1000);
    assert.strictEqual(closes(h.sent).length, 0, '取消不关窗');
  });

  // 收尾 F9（2026-12-02）：确认条点取消后，取消按钮随确认条一起被销毁，焦点原本丢到 body。
  // restore 还原原行后应把焦点还给该行（行 tabIndex 为 0）；临时行随即被移除，焦点无害。
  test('C-1c 取消后焦点回到临时行（收尾 F9）', () => {
    const h = loadTray();
    init(h, exitPayload(true));
    click(segExit(h.els.seg));
    const row = rowByLabel(h.api.view, '退出');
    assert.ok(!row._focused, '展开确认条不把焦点放到行上');
    click(confirmBox(row).children[2].children[0]); // 取消
    assert.ok(row._focused >= 1, '取消后焦点应归还临时行（随后节点移除）');
    assert.strictEqual(hasClass(row, 'confirming'), false);
  });

  test('C-2 无 confirm 配置（精简载荷）：点段条键直接回传 (action, undefined, true) 并关窗，不切层', () => {
    const h = loadTray();
    init(h, exitPayload(false));
    h.api.select('window', true);
    click(segExit(h.els.seg));
    assert.deepStrictEqual(actions(h.sent), [['tray-menu:action', 'act_quit', undefined, true]], '直接回传带令牌');
    assert.strictEqual(h.api.pinned(), 'window', '无确认时不切层');
    assert.strictEqual(rowByLabel(h.api.view, '退出'), undefined, '无 confirm 不造临时行');
    h.clock.advance(130);
    assert.strictEqual(closes(h.sent).length, 1, '关窗');
  });

  test('C-S 静态：段条退出键存在、armed 清零、临时行走 showRowConfirm 且取消自清理', () => {
    const code = HTML.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    absent(/exitArmed|exitArmTimer/, 'armed 待确认态变量应删除');
    absent(/tm-exit\.confirm-armed/, 'confirm-armed 样式应删除');
    absent(/'确认退出？'/, '「确认退出？」旧文案应删除');
    assert.match(code, /const exitNode = \(m\.tail \|\| \[\]\)\[0\];/, '段条退出键分支应存在');
    assert.match(code, /className = 'tm-exit'/, '段条退出键构建应存在');
    assert.doesNotMatch(code, /function appendExit\(el\)/, '菜单层退出行应移除');
    assert.match(code, /showRowConfirm\(tempRow, exitNode/, 'confirm 走临时行就地确认条');
    assert.match(code, /typeof onCancel === 'function'\) onCancel\(\)/, '取消回调须执行');
    assert.match(code, /ipcRenderer\.send\('tray-menu:action', node\.action, checkedArg, true\)/,
      '确认后带令牌回传');
  });
});

describe('C2 退出键预览滞留', () => {
  test('C2-1 预览层上移入退出键：清预览并回弹到锁定层', () => {
    const h = loadTray();
    init(h, exitPayload(true));
    assert.ok(rowByLabel(h.api.view, '显示/隐藏'), '起点：菜单层（锁定）');
    const win = segButtonByText(h.els.seg, '界面');
    win.dispatch('mouseenter');
    h.clock.advance(300);
    assert.strictEqual(h.api.preview(), 'window', '悬停 300ms 进入预览层');
    assert.strictEqual(rowByLabel(h.api.view, '显示/隐藏'), undefined, '预览层已换成界面内容');

    segExit(h.els.seg).dispatch('mouseenter');
    assert.strictEqual(h.api.preview(), null, '移入退出键应清掉预览态');
    assert.strictEqual(h.api.pinned(), 'menu', '锁定层不变');
    assert.ok(rowByLabel(h.api.view, '显示/隐藏'), '应回弹到锁定层，预览层不得滞留');
  });

  test('C2-2 没有预览层时移入退出键不重绘（临时确认条原样保留）', () => {
    const h = loadTray();
    init(h, exitPayload(true));
    click(segExit(h.els.seg)); // 点段条键造出临时确认行
    const row = rowByLabel(h.api.view, '退出');
    assert.strictEqual(hasClass(row, 'confirming'), true);
    const before = h.sent.length;
    segExit(h.els.seg).dispatch('mouseenter');
    assert.strictEqual(h.api.preview(), null);
    assert.strictEqual(rowByLabel(h.api.view, '退出'), row, '未重绘：仍是同一个临时行节点');
    assert.strictEqual(hasClass(row, 'confirming'), true, '确认条不得被重绘冲掉');
    assert.strictEqual(h.sent.slice(before).some((c) => c[0] === 'tray-menu:resize'), false, '未重绘不发 resize');
  });
});

describe('F 取色器期间不让菜单失焦收起（P-3 tray-menu:hold-blur）', () => {
  // 主题色面板里的四个原生取色器：主题色 / 边框色 / 标题栏色 + 定时换色的「加入色表」取色器
  function colorInputs(h) {
    const picker = h.api.makeThemePicker();
    const panel = picker.children[picker.children.length - 1]; // 定时换色面板（DOM 末尾）
    return [picker.querySelector('.theme-native'), picker.querySelector('.theme-border'),
      picker.querySelector('.theme-title'), panel.querySelector('.auto-add-color')];
  }

  test('F-1 四个取色器输入：点击发 hold-blur true；change 后发 false', () => {
    const h = loadTray();
    assert.strictEqual(typeof h.api.guardNativeColorPicker, 'function', '应有 guardNativeColorPicker');
    const inputs = colorInputs(h);
    inputs.forEach((el, i) => {
      click(el);
      assert.deepStrictEqual(holds(h.sent).pop(), ['tray-menu:hold-blur', true], '输入 ' + i + '：点击应请求置位');
      assert.strictEqual(typeof el._listeners.change, 'object', '输入 ' + i + '：应监听 change');
      el.dispatch('change');
      assert.deepStrictEqual(holds(h.sent).pop(), ['tray-menu:hold-blur', false], '输入 ' + i + '：change 应解除');
    });
  });

  test('F-2 cancel 事件解除置位', () => {
    const h = loadTray();
    const el = colorInputs(h)[0];
    click(el);
    el.dispatch('cancel');
    assert.deepStrictEqual(holds(h.sent), [['tray-menu:hold-blur', true], ['tray-menu:hold-blur', false]]);
  });

  test('F-3 点击 400ms 后复查：窗口仍有焦点（取色器没有夺焦）→ 发 false；已失焦 → 保持置位', () => {
    const h = loadTray({ hasFocus: true });
    const el = colorInputs(h)[0];
    click(el);
    h.clock.advance(399);
    assert.strictEqual(holds(h.sent).length, 1, '400ms 前不解除');
    h.clock.advance(1);
    assert.deepStrictEqual(holds(h.sent).pop(), ['tray-menu:hold-blur', false], '窗口仍有焦点：解除置位');

    const el2 = colorInputs(h)[1];
    h.hasFocus.value = false; // 取色器对话框夺走了焦点
    h.sent.length = 0;
    click(el2);
    h.clock.advance(1000);
    assert.deepStrictEqual(holds(h.sent), [['tray-menu:hold-blur', true]], '已失焦：保持置位，等 change / focus 解除');
  });

  test('F-4 窗口重新拿到焦点（focus 事件）发 false；监听只挂一次', () => {
    const h = loadTray({ hasFocus: false, windowEvents: true });
    const el = colorInputs(h)[0];
    click(el);
    assert.strictEqual(holds(h.sent).length, 1, '置位后尚未解除');
    for (const fn of h.winListeners.focus || []) fn();
    assert.deepStrictEqual(holds(h.sent).pop(), ['tray-menu:hold-blur', false], 'focus 应解除置位');
    for (const fn of h.winListeners.focus || []) fn();
    assert.strictEqual(holds(h.sent).length, 2, '未置位时 focus 不重复发解除消息');
    colorInputs(h); // 再建一次主题色面板
    assert.strictEqual((h.winListeners.focus || []).length, 1, 'window focus 监听只挂一次（选择器切层会重建）');
  });

  test('F-5 夹具缺 DOM API（无 hasFocus / window.addEventListener）不抛错，解除仍可经 change 送达', () => {
    const h = loadTray(); // 默认夹具：document 无 hasFocus，window 是普通对象
    assert.strictEqual(typeof h.doc.hasFocus, 'undefined');
    assert.strictEqual(typeof h.win.addEventListener, 'undefined');
    const el = colorInputs(h)[0];
    assert.doesNotThrow(() => { click(el); h.clock.advance(1000); });
    assert.deepStrictEqual(holds(h.sent), [['tray-menu:hold-blur', true]], '无 hasFocus 时 400ms 复查不解除');
    assert.doesNotThrow(() => el.dispatch('change'));
    assert.deepStrictEqual(holds(h.sent).pop(), ['tray-menu:hold-blur', false]);
    assert.doesNotThrow(() => h.api.guardNativeColorPicker(null));
  });

  // 收尾 F8（2026-12-02）：400ms 复查可能早于系统对话框夺焦而提前解除。增加 blur 跟踪：
  // 点击后发生过 window blur → 复查不解除（即使 hasFocus 为真）；未发生过 blur 且仍有焦点
  // → 照常解除（既有口径不变）。window.addEventListener 在夹具里可能不存在，实现须存在性判断。
  test('F-6 收紧：点击后发生过 window blur → 400ms 复查不解除，等 change / focus；未发生 blur 照常解除', () => {
    const h = loadTray({ hasFocus: true, windowEvents: true });
    const el = colorInputs(h)[0];
    click(el);
    for (const fn of h.winListeners.blur || []) fn(); // 系统对话框夺焦
    h.clock.advance(400);
    assert.deepStrictEqual(holds(h.sent), [['tray-menu:hold-blur', true]],
      '发生过 blur：即使 hasFocus 为真也不提前解除');
    el.dispatch('change');
    assert.deepStrictEqual(holds(h.sent).pop(), ['tray-menu:hold-blur', false], 'change 仍解除');

    const el2 = colorInputs(h)[1];
    h.sent.length = 0;
    click(el2); // 点击重置 blur 跟踪，本周期未发生过 blur
    h.clock.advance(400);
    assert.deepStrictEqual(holds(h.sent).pop(), ['tray-menu:hold-blur', false],
      '未发生 blur 且仍有焦点：照常解除（既有口径）');
    assert.strictEqual((h.winListeners.blur || []).length, 1, 'window blur 监听只挂一次');
  });

  test('F-S 静态：四个取色器都挂守卫，通道名与负载一字不差', () => {
    present(/function guardNativeColorPicker\(el\)/, '守卫函数');
    present(/guardNativeColorPicker\(addColorEl\)/, '自定义色表加色取色器');
    present(/guardNativeColorPicker\(nativeEl\); guardNativeColorPicker\(borderEl\); guardNativeColorPicker\(titleEl\)/,
      '主题色 / 边框色 / 标题栏色三个取色器');
    present(/ipcRenderer\.send\('tray-menu:hold-blur', true\)/, '置位负载 true');
    present(/ipcRenderer\.send\('tray-menu:hold-blur', false\)/, '解除负载 false');
  });
});

describe('G 键盘可达', () => {
  // 下钻层：复选 / 单选 / 命令 三种行
  function rowsPayload() {
    const p = basePayload();
    p.items.push({ label: 'ZZ 组', hasSubmenu: true, children: [
      { label: '复选', type: 'checkbox', checked: true, keepOpen: true, action: 'c1' },
      { label: '单选', type: 'radio', checked: false, keepOpen: true, action: 'r1' },
      { label: '命令', type: 'normal', action: 'n1' },
    ] });
    return p;
  }
  function intoRows() {
    const h = loadTray();
    drillInto(h, rowsPayload(), ['ZZ 组']);
    return h;
  }

  test('G-1 行有 tabIndex 0、role（menuitemcheckbox / menuitemradio / menuitem）、可勾选的有 aria-checked', () => {
    const h = intoRows();
    const cb = rowByLabel(h.api.view, '复选');
    const rd = rowByLabel(h.api.view, '单选');
    const cmd = rowByLabel(h.api.view, '命令');
    assert.strictEqual(cb.tabIndex, 0); assert.strictEqual(cb.getAttribute('role'), 'menuitemcheckbox');
    assert.strictEqual(cb.getAttribute('aria-checked'), 'true', 'checkbox 已勾选 → true');
    assert.strictEqual(rd.tabIndex, 0); assert.strictEqual(rd.getAttribute('role'), 'menuitemradio');
    assert.strictEqual(rd.getAttribute('aria-checked'), 'false', 'radio 未选 → false');
    assert.strictEqual(cmd.tabIndex, 0); assert.strictEqual(cmd.getAttribute('role'), 'menuitem');
    assert.strictEqual(cmd.getAttribute('aria-checked'), null, '不可勾选的行不设 aria-checked');

    // 父项（带子菜单）与菜单层退出行同口径
    h.api.select('__rest__', true);
    const parent = rowByLabel(h.api.view, 'ZZ 组');
    assert.strictEqual(parent.tabIndex, 0);
    assert.strictEqual(parent.getAttribute('role'), 'menuitem');
    assert.strictEqual(parent.getAttribute('aria-haspopup'), 'menu', '带子菜单的行标注 aria-haspopup');
    h.api.select('menu', true);
    const exit = rowByLabel(h.api.view, '显示/隐藏');
    assert.strictEqual(exit.tabIndex, 0); assert.strictEqual(exit.getAttribute('role'), 'menuitem');
  });

  test('G-2 Enter 与 Space 触发与点击相同的回传；Space preventDefault', () => {
    const run = (how) => {
      const h = intoRows();
      const row = rowByLabel(h.api.view, '复选');
      if (how === 'click') click(row);
      else return { h, e: press(row, how) };
      return { h, e: null };
    };
    const expected = [['tray-menu:action', 'c1', false]]; // 已勾选的 keepOpen 复选框 → 回传 false，不关窗
    assert.deepStrictEqual(actions(run('click').h.sent), expected, '点击口径');
    const enter = run('Enter');
    assert.deepStrictEqual(actions(enter.h.sent), expected, 'Enter 与点击同口径');
    assert.strictEqual(enter.h.api.view.children[1].getAttribute('aria-checked'), 'false', '激活后 aria-checked 跟随');
    assert.strictEqual(enter.e.prevented, 1);
    const space = run(' ');
    assert.deepStrictEqual(actions(space.h.sent), expected, 'Space 与点击同口径');
    assert.strictEqual(space.e.prevented, 1, 'Space 须 preventDefault 防滚动');
    assert.strictEqual(closes(space.h.sent).length, 0, 'keepOpen 项不关窗（既有语义不变）');

    // radio：回传 true；普通命令：回传 undefined + 关窗
    const r = intoRows();
    press(rowByLabel(r.api.view, '单选'), 'Enter');
    assert.deepStrictEqual(actions(r.sent), [['tray-menu:action', 'r1', true]], 'radio 经键盘回传 true');
    const n = intoRows();
    press(rowByLabel(n.api.view, '命令'), 'Enter');
    assert.deepStrictEqual(actions(n.sent), [['tray-menu:action', 'n1', undefined]], '普通命令经键盘回传 undefined');
    n.clock.advance(130);
    assert.strictEqual(closes(n.sent).length, 1, '普通命令经键盘激活同样关窗');
  });

  test('G-2b 父项 / 返回行 / 退出行：Enter 与 Space 等价于点击', () => {
    // 父项：Enter 下钻
    const h = loadTray();
    init(h, rowsPayload());
    h.api.select('__rest__', true);
    press(rowByLabel(h.api.view, 'ZZ 组'), 'Enter');
    assert.deepStrictEqual(layerLabels(h.api.view), ['复选', '单选', '命令'], '父项 Enter 应下钻');
    // 返回行：role button、tabIndex 0；Space 返回上一级
    const back = backRow(h.api.view);
    assert.strictEqual(back.getAttribute('role'), 'button');
    assert.strictEqual(back.tabIndex, 0);
    assert.strictEqual(press(back, ' ').prevented, 1, '返回行 Space preventDefault');
    assert.deepStrictEqual(layerLabels(h.api.view), ['ZZ 组'], '返回行 Space 应回到「更多」层');
    // 退出键（段条 button）：Enter / Space 走原生 click → 无 confirm 时回传 action + 令牌并关窗
    const e = loadTray();
    init(e, exitPayload(false));
    const exitKey = segExit(e.els.seg);
    assert.ok(exitKey, '段条应有退出键');
    click(exitKey); // button 原生键盘激活等价于 click
    assert.deepStrictEqual(actions(e.sent), [['tray-menu:action', 'act_quit', undefined, true]], '退出键激活等价点击');
    e.clock.advance(130);
    assert.strictEqual(closes(e.sent).length, 1);
  });

  test('G-3 ArrowDown / ArrowUp 在层内可聚焦行间移动焦点（含返回行），Home / End 到首尾', () => {
    const h = intoRows();
    const [back, cb, rd, cmd] = kidsOf(h.api.view).slice(0, 4);
    assert.strictEqual(back._backRow, true, '首行应为返回行');
    const e = press(cb, 'ArrowDown');
    assert.strictEqual(e.prevented, 1, '方向键 preventDefault');
    assert.strictEqual(rd._focused, 1, 'ArrowDown：焦点到下一行');
    assert.ok(!cb._focused, '原行不失焦');
    press(rd, 'ArrowUp');
    assert.strictEqual(cb._focused, 1, 'ArrowUp：焦点到上一行');
    press(cb, 'Home');
    assert.strictEqual(back._focused, 1, 'Home：到首行（返回行）');
    press(back, 'End');
    assert.strictEqual(cmd._focused, 1, 'End：到末行');
    press(cmd, 'ArrowDown');
    assert.strictEqual(back._focused, 2, '末行 ArrowDown 首尾循环');
    press(back, 'ArrowUp');
    assert.strictEqual(cmd._focused, 2, '首行 ArrowUp 首尾循环');
  });

  test('G-4 置灰行 tabIndex -1 + aria-disabled；方向键跳过、Enter 不激活；控制者勾上后恢复可聚焦', () => {
    const h = loadTray();
    const p = basePayload();
    p.items.push({ label: 'ZZ 依赖组', hasSubmenu: true, children: [
      { label: '总开关', type: 'checkbox', checked: false, keepOpen: true, action: 'm1' },
      { label: '子项', type: 'checkbox', checked: false, keepOpen: true, action: 's1', dependsOn: '总开关' },
    ] });
    drillInto(h, p, ['ZZ 依赖组']);
    const main = rowByLabel(h.api.view, '总开关');
    const sub = rowByLabel(h.api.view, '子项');
    assert.strictEqual(main.tabIndex, 0, '控制者可聚焦');
    assert.strictEqual(sub.tabIndex, -1, '依赖置灰行移出 Tab 序');
    assert.strictEqual(sub.getAttribute('aria-disabled'), 'true');
    assert.strictEqual(main.getAttribute('aria-disabled'), null, '可点行不带 aria-disabled');

    press(main, 'ArrowDown');
    assert.ok(backRow(h.api.view)._focused === 1 && !sub._focused, '方向键跳过置灰行（层内只有返回行可去）');
    press(sub, 'Enter');
    assert.strictEqual(actions(h.sent).length, 0, '置灰行键盘不得激活');

    press(main, 'Enter'); // 勾上控制者
    assert.deepStrictEqual(actions(h.sent), [['tray-menu:action', 'm1', true]]);
    assert.strictEqual(sub.tabIndex, 0, '控制者勾上后子行回到 Tab 序');
    assert.strictEqual(sub.getAttribute('aria-disabled'), null, 'aria-disabled 同步移除');
    press(sub, 'Enter');
    assert.deepStrictEqual(actions(h.sent).pop(), ['tray-menu:action', 's1', true], '恢复后键盘可激活');
  });

  test('G-5 主进程勾选态补丁后 aria-checked 跟随（只读监听，不改 applyStatePatch）', () => {
    const h = intoRows();
    const cb = rowByLabel(h.api.view, '复选');
    const handlers = h.listeners['tray-menu:state-patch'] || [];
    assert.ok(handlers.length >= 2, '除核心监听外应另挂一个只读同步监听');
    for (const fn of handlers) fn(null, [{ label: '复选', checked: false }]);
    assert.strictEqual(cb.getAttribute('aria-checked'), 'false', '补丁后 aria-checked 同步');
  });

  test('G-6 页内下拉：触发器可聚焦、Enter / ArrowDown 打开并聚焦当前项、箭头移动、Enter 选中、Esc 先关列表', () => {
    const h = loadTray();
    assert.strictEqual(typeof h.api.installSelectFallback, 'function');
    // 三个选项的下拉，当前值 b：直接驱动 installSelectFallback，选项可控
    //（DOM 桩不会把 <option> 解析进 select.options，真面板的 tabindex 由 G-S 静态 + 真执行覆盖）
    const select = mkEl('select');
    select.options = [{ value: 'a', textContent: 'A 档' }, { value: 'b', textContent: 'B 档' }, { value: 'c', textContent: 'C 档' }];
    select.value = 'b';
    const changes = [];
    select.addEventListener('change', function () { changes.push(select.value); });
    const wrapper = mkEl('div');
    const fb = h.api.installSelectFallback(select, wrapper);
    const trigger = wrapper.querySelector('.select-fallback-trigger');
    const menu = wrapper.querySelector('.select-fallback-menu');
    const opts = kidsOf(menu);
    assert.strictEqual(opts.length, 3, '每个原生 option 对应一个页内选项按钮');
    assert.deepStrictEqual(opts.map((b) => b.getAttribute('role')), ['option', 'option', 'option'], '列表是 listbox，子项是 option');
    assert.deepStrictEqual(opts.map((b) => b.getAttribute('aria-selected')), ['false', 'true', 'false'], '当前项 aria-selected');
    assert.strictEqual(select.tabIndex, -1, '被隐藏的原生 select 移出 Tab 序');
    assert.strictEqual(trigger.getAttribute('aria-haspopup'), 'listbox');
    assert.strictEqual(trigger.getAttribute('aria-expanded'), 'false', '初始收起');

    // 打开：Enter（阻断原生 click，否则会把刚开的列表再切回去）
    let e = press(trigger, 'Enter');
    assert.strictEqual(e.prevented, 1, 'Enter 应 preventDefault（阻断 button 原生激活）');
    assert.strictEqual(hasClass(wrapper, 'open'), true, 'Enter 应打开列表');
    assert.strictEqual(trigger.getAttribute('aria-expanded'), 'true');
    const current = opts[1];
    assert.strictEqual(current._focused, 1, '打开后焦点交给当前项');
    press(trigger, 'Enter');
    assert.strictEqual(hasClass(wrapper, 'open'), true, '列表已开时再按 Enter 不切回');
    // 箭头在选项间移动（首尾循环）；焦点计数以箭头操作前的值为基准
    press(current, 'ArrowDown');
    assert.strictEqual(opts[2]._focused, 1, 'ArrowDown 到下一项');
    const base = current._focused;
    press(opts[2], 'ArrowUp');
    assert.strictEqual(current._focused, base + 1, 'ArrowUp 回上一项');
    press(current, 'ArrowUp');
    assert.strictEqual(opts[0]._focused, 1, 'ArrowUp 到首项');
    press(opts[0], 'ArrowUp');
    assert.strictEqual(opts[2]._focused, 2, '首项 ArrowUp 循环到末项');
    // Esc：先关列表、不冒泡到关窗
    e = press(opts[2], 'Escape');
    assert.strictEqual(e.stopped, 1, 'Esc 须 stopPropagation（否则冒泡到关窗）');
    assert.strictEqual(hasClass(wrapper, 'open'), false, 'Esc 先关列表');
    assert.strictEqual(trigger._focused, 1, '关列表后焦点回到触发器');
    assert.strictEqual(h.api.isClosing(), false, '关列表不等于关窗');
    e = press(trigger, 'Escape');
    assert.strictEqual(e.stopped, 0, '列表没开时 Esc 不拦截（交给关窗）');
    // 触发器上 Esc（列表开着）：同样先关列表
    click(trigger);
    e = press(trigger, 'Escape');
    assert.strictEqual(e.stopped, 1);
    assert.strictEqual(hasClass(wrapper, 'open'), false, '触发器上 Esc 先关列表');
    // Space 打开
    e = press(trigger, ' ');
    assert.strictEqual(hasClass(wrapper, 'open'), true, 'Space 应打开列表');
    assert.strictEqual(e.prevented, 1, 'Space 应 preventDefault');
    press(trigger, 'Escape');
    // ArrowDown 打开 + Enter 选中：Enter 不拦，走 button 原生 click（选中 + change + 关列表）
    h.doc.activeElement = null;
    press(trigger, 'ArrowDown');
    assert.strictEqual(hasClass(wrapper, 'open'), true, 'ArrowDown 应打开列表');
    assert.ok(current._focused >= 3, '打开后焦点落在当前项');
    h.doc.activeElement = opts[2]; // 模拟焦点在选项上，按 Enter 即原生 click
    click(opts[2]);
    assert.strictEqual(select.value, 'c', '选中写入原生 select');
    assert.deepStrictEqual(changes, ['c'], 'change 语义照常触发');
    assert.strictEqual(hasClass(wrapper, 'open'), false, '选中后关列表');
    assert.strictEqual(trigger._focused, 2, '键盘选中后焦点接回触发器（选项已隐藏）');
    assert.strictEqual(trigger.getAttribute('aria-expanded'), 'false');
    fb.refresh();
    assert.deepStrictEqual(kidsOf(menu).map((b) => b.getAttribute('aria-selected')), ['false', 'false', 'true'],
      '刷新后 aria-selected 跟随新值');
    // 鼠标点选（焦点不在选项上）不挪焦点
    trigger._focused = 0; h.doc.activeElement = null;
    click(trigger);
    assert.strictEqual(hasClass(wrapper, 'open'), true, '点击触发器展开');
    click(opts[0]);
    assert.strictEqual(select.value, 'a');
    assert.strictEqual(trigger._focused, 0, '鼠标点选不抢焦点');
    // 整控件禁用：触发器同步 disabled（不可聚焦）
    select.disabled = true;
    fb.refresh();
    assert.strictEqual(trigger.disabled, true, '禁用态同步到触发器');
  });

  test('G-S 静态：隐藏的原生 select tabindex -1；触发器 tabindex 0；不自动抢焦点；保留 focus-visible 焦点环', () => {
    present(/if \(selectEl\) selectEl\.tabIndex = -1;/, '被隐藏的原生 select 移出 Tab 序');
    assert.strictEqual((HTML.match(/select-fallback-trigger" tabindex="0"/g) || []).length, 6,
      '六个页内下拉触发器的 tabindex 均为 0');
    absent(/select-fallback-trigger" tabindex="-1"/, '触发器不再写死 tabindex -1');
    const picker = loadTray().api.makeThemeAutoPanel();
    assert.strictEqual(picker.querySelector('.auto-interval').tabIndex, -1, '真执行：原生 select tabIndex -1');
    // 不自动抢焦点：render / select 的函数体不调用 focus
    assert.ok(!/\.focus\(/.test(fnBody('function render(cfg)')), 'render 不得抢焦点');
    assert.ok(!/\.focus\(/.test(fnBody('function select(key, pin)')), 'select 不得抢焦点');
    // 既有焦点环保留
    present(/\.tm-view :focus-visible \{[^}]*outline: 2px solid var\(--brand\)/, '内容区 focus-visible 焦点环');
    present(/\.tm-seg button:focus-visible \{[^}]*outline: 2px solid var\(--brand\)/, '段条 focus-visible 焦点环');
  });
});

describe('J 重开保持当前层：菜单打开态下重发 tray-menu:init', () => {
  test('J-1 下钻两层后重发 init：仍停在第二层，返回键可逐级弹回', () => {
    const h = loadTray();
    drillInto(h, drillPayload(), ['ZZ 一级组', 'ZZ 二级组']);
    assert.deepStrictEqual(layerLabels(h.api.view), ['二级开关'], '起点：第二层');
    assert.strictEqual(h.api.menuOpen(), true, 'render 末尾应置打开态');

    init(h, drillPayload()); // 菜单开着再右击托盘：主进程重新序列化并下发（全新对象）
    assert.strictEqual(h.api.pinned(), '__submenu__', '应仍在下钻层');
    assert.deepStrictEqual(layerLabels(h.api.view), ['二级开关'], '仍停在第二层');
    assert.deepStrictEqual(h.api.drill().stack, ['ZZ 一级组'], '返回栈按新 model 恢复');
    assert.strictEqual(h.api.drill().label, 'ZZ 二级组');
    assert.strictEqual(h.api.drill().returnKey, '__rest__', '返回键按顶层父项所在桶推出（更多层）');
    assert.ok(h.sent.some((c) => c[0] === 'tray-menu:resize'), '重发 init 仍应 measure 回传尺寸');

    click(backRow(h.api.view));
    assert.deepStrictEqual(layerLabels(h.api.view), ['ZZ 二级组', '一级开关'], '返回：回到第一层');
    click(backRow(h.api.view));
    assert.deepStrictEqual(layerLabels(h.api.view), ['ZZ 一级组'], '再返回：回到「更多」层');
    assert.strictEqual(h.api.pinned(), '__rest__');
  });

  test('J-2 父项在分组里（自动打标签）：下钻两层重发 init 后仍可返回到「界面」层', () => {
    const h = loadTray();
    const p = basePayload();
    p.items.push({ label: '自动打标签', hasSubmenu: true, children: [
      { label: '自定义标签', hasSubmenu: true, children: [
        { label: '二级开关', type: 'checkbox', checked: false, keepOpen: true, action: 't1' },
      ] },
    ] });
    init(h, p);
    h.api.select('window', true);
    click(rowByLabel(h.api.view, '自动打标签'));
    click(rowByLabel(h.api.view, '自定义标签'));
    assert.deepStrictEqual(layerLabels(h.api.view), ['二级开关']);

    init(h, JSON.parse(JSON.stringify(p)));
    assert.deepStrictEqual(layerLabels(h.api.view), ['二级开关'], '仍停在第二层');
    assert.strictEqual(h.api.drill().returnKey, 'window', '顶层父项在界面分组 → 返回键为该分组');
    click(backRow(h.api.view));
    assert.strictEqual(backRow(h.api.view).textContent, '← 界面', '返回一级后指向返回目标层（收尾 F7：段名）');
    click(backRow(h.api.view));
    assert.strictEqual(h.api.pinned(), 'window', '逐级返回落到原来的界面层');
  });

  test('J-3 停在普通段（非下钻）重发 init：留在原段，预览态清空', () => {
    const h = loadTray();
    init(h, basePayload());
    h.api.select('window', true);
    init(h, basePayload());
    assert.strictEqual(h.api.pinned(), 'window', '仍停在界面层');
    assert.strictEqual(h.api.preview(), null, '预览态清空');
    assert.strictEqual(rowByLabel(h.api.view, '显示/隐藏'), undefined, '没有回菜单层');
  });

  test('J-4 下钻路径在新 model 里不存在：回退菜单层；原段已消失：也回退菜单层', () => {
    const h = loadTray();
    drillInto(h, drillPayload(), ['ZZ 一级组', 'ZZ 二级组']);
    init(h, basePayload()); // 新载荷里没有这两个组
    assert.strictEqual(h.api.pinned(), 'menu', '路径找不到 → 回菜单层');
    assert.ok(rowByLabel(h.api.view, '显示/隐藏'), '应渲染菜单层');
    assert.strictEqual(backRow(h.api.view), undefined, '不再有返回行');
    assert.deepStrictEqual(h.api.drill().stack, [], '陈旧返回栈不得残留');

    const g = loadTray();
    init(g, basePayload());
    g.api.select('window', true);
    init(g, { items: [{ label: '显示/隐藏', action: 'act_toggle' }], pinned: 0.6, passthrough: 0.5, themeColor: null });
    assert.strictEqual(g.api.pinned(), 'menu', '界面段在新 model 里已消失 → 回菜单层');
  });

  test('J-5 下钻路径不完整：不恢复半截下钻，回退菜单层（不落进只剩返回行的空层）', () => {
    const clone = (o) => JSON.parse(JSON.stringify(o));
    const h = loadTray();
    const p = drillPayload();
    drillInto(h, p, ['ZZ 一级组', 'ZZ 二级组']);
    assert.deepStrictEqual(layerLabels(h.api.view), ['二级开关'], '起点：第二层');

    // 路径中间一级（二级组）在新 model 里消失
    const broken = clone(p);
    broken.items[1].children.shift();
    init(h, broken);
    assert.strictEqual(h.api.pinned(), 'menu', '路径不完整 → 回菜单层');
    assert.strictEqual(backRow(h.api.view), undefined, '不得落进只剩返回行的空层');
    assert.ok(rowByLabel(h.api.view, '显示/隐藏'), '应渲染菜单层');

    // 路径首节点（一级组）消失
    drillInto(h, broken, ['ZZ 一级组']); // 二级组已没了，只能到第一层
    assert.deepStrictEqual(layerLabels(h.api.view), ['一级开关']);
    const gone = clone(broken);
    gone.items.splice(1, 1);
    init(h, gone);
    assert.strictEqual(h.api.pinned(), 'menu', '首节点不在 → 回菜单层');

    // 末级节点还在但已被掏空（没有 children）：按 label 找得到也不恢复，否则落进空层
    drillInto(h, p, ['ZZ 一级组', 'ZZ 二级组']);
    const emptied = clone(p);
    emptied.items[1].children[0].children = [];
    init(h, emptied);
    assert.strictEqual(h.api.pinned(), 'menu', '末级没有子项 → 不恢复空层，回菜单层');
    assert.strictEqual(backRow(h.api.view), undefined);
  });

  test('J-6 关窗（requestClose）或页面隐藏后的 init 回菜单层；非打开态的首次 init 也从菜单层开始', () => {
    const h = loadTray();
    init(h, basePayload());
    h.api.select('window', true);
    assert.strictEqual(h.api.pinned(), 'window', '首次 init 后可切层');
    h.api.requestClose(); // Esc
    assert.strictEqual(h.api.menuOpen(), false, 'requestClose 应置非打开态');
    h.clock.advance(130);
    init(h, basePayload());
    assert.strictEqual(h.api.pinned(), 'menu', '关窗后再弹出：从菜单层开始');
    assert.ok(rowByLabel(h.api.view, '显示/隐藏'));

    h.api.select('window', true);
    h.doc.hidden = true;
    for (const fn of (h.listeners['doc:visibilitychange'] || [])) fn();
    assert.strictEqual(h.api.menuOpen(), false, 'visibilitychange 变 hidden 应置非打开态（失焦隐藏路径）');
    init(h, basePayload());
    assert.strictEqual(h.api.pinned(), 'menu', '失焦隐藏后再弹出：从菜单层开始');

    const f = loadTray();
    assert.strictEqual(f.api.menuOpen(), false, '脚本刚加载：非打开态');
    f.api.select('window', true);
    init(f, basePayload());
    assert.strictEqual(f.api.pinned(), 'menu', '非打开态的 init 保持「每次弹出回菜单层」');
  });

  test('J-7 重发 init 不带入陈旧悬停定时器', () => {
    const h = loadTray();
    init(h, basePayload());
    const win = segButtonByText(h.els.seg, '界面');
    win.dispatch('mouseenter'); // 悬停未满 300ms
    h.clock.advance(100);
    init(h, basePayload());
    h.clock.advance(400);
    assert.strictEqual(h.api.pinned(), 'menu');
    assert.strictEqual(h.api.preview(), null, '旧段条的悬停定时器不得在重绘后把层切到预览');
    assert.ok(rowByLabel(h.api.view, '显示/隐藏'), '仍是菜单层');
  });

  test('J-S 静态：打开态标志在 render 末尾置真，requestClose / visibilitychange 置假', () => {
    const render = fnBody('function render(cfg)');
    assert.match(render, /restoreLayer\(prevPinned, drillPath\)/, 'render 按打开态恢复当前层');
    assert.match(render, /menuOpen = true;\s*$/, 'render 末尾置打开态');
    assert.match(fnBody('function requestClose()'), /menuOpen = false;/, 'requestClose 置非打开态');
    present(/document\.addEventListener\('visibilitychange'[\s\S]{0,200}?menuOpen = false;/, '页面隐藏置非打开态');
    present(/function restoreLayer\(prevPinned, path\)/, '恢复函数');
  });
});

describe('K2 返回行「← 回到哪一层」+ 吸顶', () => {
  // 收尾 F7（2026-12-02）：返回行文案从「本层属主名」改为「返回目标层的名字」——
  // 二级以上取返回栈顶 node 的 label；一级取返回目标层的段名（menu=菜单 / __rest__=更多 /
  // 其余按 segments 的 label）。
  test('K2-1 返回行文本为「← 返回目标层」，随层级切换', () => {
    const h = loadTray();
    drillInto(h, drillPayload(), ['ZZ 一级组']);
    assert.strictEqual(backRow(h.api.view).textContent, '← 更多', '一级：指向返回目标层（更多）');
    click(rowByLabel(h.api.view, 'ZZ 二级组'));
    assert.strictEqual(backRow(h.api.view).textContent, '← ZZ 一级组', '二级：弹栈回去的那一级属主名');
    click(backRow(h.api.view));
    assert.strictEqual(backRow(h.api.view).textContent, '← 更多', '返回一级后回到指向段名');
  });

  test('K2-2 className 不变（item submenu-back），仍可点击返回', () => {
    const h = loadTray();
    drillInto(h, drillPayload(), ['ZZ 一级组']);
    const back = backRow(h.api.view);
    assert.strictEqual(back.className, 'item submenu-back');
    click(back);
    assert.deepStrictEqual(layerLabels(h.api.view), ['ZZ 一级组'], '点击返回到「更多」层');
  });

  test('K2-S 静态：吸顶定位与背景，间距字号未动', () => {
    const rule = HTML.match(/\.item\.submenu-back\s*\{([^}]*)\}/);
    assert.ok(rule, '应有 .item.submenu-back 规则');
    assert.match(rule[1], /position:\s*sticky/, '返回行吸顶');
    assert.match(rule[1], /top:\s*0/, '钉在内容区顶部');
    assert.match(rule[1], /z-index:\s*\d+/, '盖在普通行之上');
    assert.match(rule[1], /background:\s*var\(--surface/, '背景引用表面令牌（回退值为卡片底色）');
    assert.match(rule[1], /color:\s*var\(--sub\); font-size:\s*11px; border-bottom:\s*1px solid var\(--line\)/,
      '原有文字色 / 字号 / 分隔线不动，未新增 padding / margin');
    assert.ok(!/padding|margin|gap/.test(rule[1]), '只加定位与背景，不改间距');
    absent(/'← 返回'/, '旧的「← 返回」文案应替换');
  });
});
