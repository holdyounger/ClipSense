'use strict';

/**
 * todo-notify-page.contract.test.js - 待办到期提醒窗页面契约（2026-12-07）
 *
 * 被测：src/renderer/todo-notify.html（REQ-20261207-待办手动添加与到期提醒 · D1 提醒窗页面）
 * 规格：archive/待办手动添加与到期提醒-2026-12-07/需求文档/spec-待办手动添加与到期提醒-2026-12-07.md
 *       §2-C（到期提醒）/ §5.2（IPC）/ §5.3（DOM 锚点）/ §5.4（窗口参数）
 *
 * 覆盖（静态契约 + 把页面内联脚本抽出来在 vm / 最小 DOM 桩里真执行）：
 *   ① DOM 锚点 8 个 id 齐全；窗口/卡片几何与透明底；主题变量暗色兜底；todo-utils 引入顺序；
 *   ② IPC 通道名与载荷形态（show / hide / action / ready，逐字契约）；
 *   ③ 交互：show 填充并入场（先移除 .out → 强制重排 → 加 .in）、open / done / snooze / dismiss /
 *      超时 各回传正确 action 与 id（退场动画 180ms 内不提前发）、卡片悬停暂停倒计时（假定时器推进验证）、
 *      hide 立即退场、同一帧防重入、reduced-motion 分支、敏感正文与空标题文案、标题不做二次截断、
 *      到期行文案（稍后提醒前缀 / 已到期后缀 / 今天明天后天 M月D日）；
 *   ④ 降级：无 ipcRenderer 时走 window.__todoNotifyTest / __todoNotifyLastAction；#demo 预览不抛错。
 *
 * 不依赖 dist：todo-utils.ts 由 typescript 现场转译（沿 todo-due-date.contract.test.js 范式）。
 * 运行：node --test tests/todo-notify-page.contract.test.js
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const PAGE = path.join(ROOT, 'src', 'renderer', 'todo-notify.html');

// ==================== 契约常量 ====================

/** spec §5.3：提醒窗页 DOM 锚点（id 不得改） */
const ANCHORS = ['notifyCard', 'notifyIcon', 'notifyTitle', 'notifyDue', 'notifyOpen', 'notifyDone', 'notifySnooze', 'notifyClose'];
/** spec §5.2：IPC 通道（逐字契约） */
const CH_SHOW = 'todo-notify:show';
const CH_HIDE = 'todo-notify:hide';
const CH_ACTION = 'todo-notify:action';
const CH_READY = 'todo-notify:ready';
const SENSITIVE_TEXT = '来自剪贴板的待办，点击查看';
const EMPTY_TITLE_TEXT = '待办到期';
/** 交互常量：8s 自动收起；退场动画 180ms（与 CSS #notifyCard.out 对齐）后回传 */
const AUTO_MS = 8000;
const EXIT_MS = 180;

/** 基准「现在」= 2026-12-07 10:00（本地时区构造，用例不依赖运行机器时区） */
const at = (h, m, dayOffset = 0) => new Date(2026, 11, 7 + dayOffset, h, m, 0, 0).getTime();
const NOW = at(10, 0);
const hhmm = (h, m) => String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');

/** spec §5.2 show 载荷形态 */
const PAYLOAD = Object.freeze({ id: 'todo-1', title: '提交周报', dueAt: at(15, 0), snoozeUntil: null, sensitive: false, overdueMs: 0 });

// ==================== 源码读取与内联脚本抽取 ====================

/** 页面源码；文件不存在返回 null（各用例据此红，失败原因比裸 ENOENT 更直白） */
function readPage() {
  try {
    return fs.readFileSync(PAGE, 'utf8');
  } catch (_err) {
    return null;
  }
}

function need() {
  const html = readPage();
  assert.ok(html, 'src/renderer/todo-notify.html 应存在（D1 白名单交付物）');
  return html;
}

/** 抽取页面内联脚本（无 src 属性的 <script>），拼接为一段可执行文本 */
function inlineScript(html) {
  const blocks = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/g;
  let m;
  while ((m = re.exec(html))) {
    if (/\bsrc\s*=/i.test(m[1])) continue; // 外链（todo-utils.js）不算内联
    blocks.push(m[2]);
  }
  return blocks.join('\n;\n');
}

// ==================== 最小 DOM 桩（含迷你 HTML 解析器，结构即真实嵌套） ====================

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const RAW_TAGS = new Set(['script', 'style']);

class ClassList {
  constructor(el) { this._el = el; this._set = new Set(); }
  add(...names) { for (const n of names) { if (n) { this._set.add(n); this._el.doc.log('add:' + n); } } }
  remove(...names) { for (const n of names) { if (n) { this._set.delete(n); this._el.doc.log('remove:' + n); } } }
  contains(n) { return this._set.has(n); }
  toString() { return [...this._set].join(' '); }
}

class StubElement {
  constructor(doc, tag, attrs) {
    this.doc = doc;
    this.tagName = String(tag).toUpperCase();
    this.parentNode = null;
    this.childNodes = [];
    this._text = '';
    this.classList = new ClassList(this);
    this.attrs = { ...attrs };
    if (attrs.id) this.id = attrs.id;
    this.hidden = Object.prototype.hasOwnProperty.call(attrs, 'hidden');
    this.style = {
      setProperty: (k, v) => { this._style = this._style || {}; this._style[k] = v; },
      getPropertyValue: (k) => (this._style || {})[k] || '',
    };
  }
  get className() { return this.classList.toString(); }
  set className(v) { this.classList._set = new Set(String(v).split(/\s+/).filter(Boolean)); }
  /** :hover 桩：卡片常驻仅透明度变化，光标可先于 show 停在卡片上 */
  setHover(v) { this._hover = !!v; }
  matches(sel) { return sel === ':hover' && !!this._hover; }
  /** 读 offsetWidth 视为一次强制重排（show 用例验证「移除 .out → 重排 → 加 .in」次序） */
  get offsetWidth() { this.doc.log('reflow'); return 0; }
  set textContent(v) { this._text = String(v); this.childNodes = []; }
  get textContent() { return this._text + this.childNodes.map((c) => c.textContent).join(''); }
  appendChild(child) { child.parentNode = this; this.childNodes.push(child); if (child.id) this.doc._byId.set(child.id, child); return child; }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'id') this.id = String(v); if (k === 'hidden') this.hidden = true; }
  addEventListener(type, fn) { (this._l = this._l || {}); (this._l[type] = this._l[type] || []).push(fn); }
  removeEventListener(type, fn) { const a = this._l && this._l[type]; if (a) this._l[type] = a.filter((f) => f !== fn); }
  /** 派发事件：目标监听 → 沿 parentNode 冒泡（真实 DOM 语义；卡片主体点击用例依赖按钮嵌套在卡片内） */
  dispatch(type, init) {
    const evt = { type, target: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    if (init) Object.assign(evt, init);
    const run = (node) => {
      evt.currentTarget = node;
      for (const fn of [...((node._l && node._l[type]) || [])]) fn(evt);
    };
    run(this);
    for (let p = this.parentNode; p; p = p.parentNode) run(p);
    return evt;
  }
}

class StubDocument {
  constructor() {
    this.readyState = 'complete'; // 桩里先解析完整 HTML 再执行内联脚本，等价「脚本于 body 末尾、文档已就绪」
    this.documentElement = null;
    this.body = null;
    this._byId = new Map();
    this._l = {};
    this.ops = []; // classList / 重排操作流水（次序断言用）
    this.root = new StubElement(this, '#document', {});
  }
  log(op) { this.ops.push(op); }
  getElementById(id) { return this._byId.get(id) || null; }
  createElement(tag) { return new StubElement(this, tag, {}); }
  addEventListener(type, fn) { (this._l[type] = this._l[type] || []).push(fn); }
  dispatch(type, init) {
    const evt = { type, target: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    if (init) Object.assign(evt, init);
    for (const fn of [...(this._l[type] || [])]) fn(evt);
    return evt;
  }
}

/** 解析无值属性文本（双引号 / 单引号 / 无引号） */
function parseAttrs(text) {
  const attrs = {};
  const re = /([^\s=/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  let m;
  while ((m = re.exec(text))) {
    const v = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : (m[4] !== undefined ? m[4] : ''));
    attrs[m[1].toLowerCase()] = v;
  }
  return attrs;
}

/**
 * 迷你 HTML 解析器 → StubDocument（保证桩结构与页面真实嵌套一致）。
 * 只支持本页面用到的形态：注释 / doctype / 常规开始结束标签 / void / 自闭合 / script、style 原文跳过。
 */
function parseHtml(src) {
  const doc = new StubDocument();
  const stack = [doc.root];
  let i = 0;
  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt < 0) break;
    if (src.startsWith('<!--', lt)) { const end = src.indexOf('-->', lt + 4); i = end < 0 ? src.length : end + 3; continue; }
    if (src.startsWith('<!', lt)) { const end = src.indexOf('>', lt); i = end < 0 ? src.length : end + 1; continue; }
    const m = /^<(\/?)([a-zA-Z][\w:-]*)([^>]*)>/.exec(src.slice(lt, lt + 4096));
    if (!m) { i = lt + 1; continue; }
    const [, solidus, rawName, attrText] = m;
    const name = rawName.toLowerCase();
    i = lt + m[0].length;
    if (solidus) {
      const idx = stack.map((e) => e.tagName.toLowerCase()).lastIndexOf(name);
      if (idx > 0) stack.length = idx; // 弹到匹配标签（idx>0 跳过 #document 根）
      continue;
    }
    const el = new StubElement(doc, name, parseAttrs(attrText));
    stack[stack.length - 1].appendChild(el);
    if (name === 'html') doc.documentElement = el;
    if (name === 'body') doc.body = el;
    if (VOID_TAGS.has(name) || /\/\s*$/.test(attrText)) continue;
    if (RAW_TAGS.has(name)) {
      const end = src.toLowerCase().indexOf('</' + name, i);
      i = end < 0 ? src.length : end;
      continue;
    }
    stack.push(el);
  }
  return doc;
}

// ==================== 假时钟（验证 8s 倒计时 / 悬停暂停 / 180ms 退场） ====================

function createFakeClock(startTs) {
  let now = startTs;
  let seq = 0;
  const timers = new Map();
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...args) { if (args.length === 0) super(now); else super(...args); }
    static now() { return now; }
  }
  return {
    Date: FakeDate,
    now: () => now,
    setTimeout: (fn, ms) => { const id = ++seq; timers.set(id, { id, at: now + Math.max(0, Number(ms) || 0), fn }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    /** 把时钟推进 ms；沿途到期定时器按到期时刻依次触发 */
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let next = null;
        for (const t of timers.values()) {
          if (t.at <= target && (!next || t.at < next.at)) next = t;
        }
        if (!next) break;
        timers.delete(next.id);
        now = Math.max(now, next.at);
        next.fn();
      }
      now = target;
    },
    /** 未触发的定时器（按到期先后），remaining 相对当前时刻 */
    pending() {
      return [...timers.values()].sort((a, b) => a.at - b.at).map((t) => ({ at: t.at, remaining: t.at - now }));
    },
  };
}

function createIpcStub() {
  const listeners = new Map();
  const sent = [];
  return {
    listeners,
    sent,
    on(channel, fn) { if (!listeners.has(channel)) listeners.set(channel, []); listeners.get(channel).push(fn); },
    send(channel, ...args) { sent.push({ channel, args }); },
    /** 模拟主进程 → 页面 */
    emitIn(channel, ...args) { for (const fn of [...(listeners.get(channel) || [])]) fn({ sender: null }, ...args); },
  };
}

/** 跨 realm 对象转本 realm（assert.deepStrictEqual 严格比较原型） */
const plain = (x) => JSON.parse(JSON.stringify(x));

/**
 * 启动页面：迷你 DOM + 假时钟 + ipc 桩 + vm 真执行内联脚本。
 * @param {object} opts - ipc:false 走降级路径；hash:'#demo' 预览；reducedMotion 模拟系统偏好；utils 注入 __clipSenseTodoUtils
 */
function boot(opts = {}) {
  const html = need();
  const script = inlineScript(html);
  assert.ok(script.trim(), '页面应有内联脚本');
  const clock = createFakeClock(opts.now !== undefined ? opts.now : NOW);
  const doc = parseHtml(html);
  if (opts.readyState) doc.readyState = opts.readyState;
  const ipc = opts.ipc === false ? null : createIpcStub();
  const matchMedia = (q) => ({ matches: q === '(prefers-reduced-motion: reduce)' && !!opts.reducedMotion, media: q, addEventListener() {}, removeEventListener() {} });
  const sandbox = {
    console,
    document: doc,
    setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimeout: (id) => clock.clearTimeout(id),
    Date: clock.Date,
    matchMedia,
    location: { hash: opts.hash || '' },
  };
  const winListeners = {}; // window 级监听（hashchange）
  sandbox.addEventListener = (type, fn) => { (winListeners[type] = winListeners[type] || []).push(fn); };
  if (opts.noMatchMedia) delete sandbox.matchMedia;
  if (opts.utils) sandbox.__clipSenseTodoUtils = opts.utils;
  if (ipc) sandbox.require = (name) => {
    if (name !== 'electron') throw new Error('页面只应 require("electron")，实际：' + name);
    return { ipcRenderer: ipc };
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(script, sandbox, { filename: 'todo-notify.html#inline' });
  const el = (id) => { const n = doc.getElementById(id); assert.ok(n, `#${id} 应存在`); return n; };
  return {
    sandbox, doc, ipc, clock, el,
    card: () => el('notifyCard'),
    click: (id) => el(id).dispatch('click'),
    hover: () => el('notifyCard').dispatch('mouseenter'),
    leave: () => el('notifyCard').dispatch('mouseleave'),
    show: (p) => (ipc ? ipc.emitIn(CH_SHOW, p) : sandbox.__todoNotifyTest.show(p)),
    /** 改 hash 后派发 window hashchange（模拟地址栏补 #demo 回车） */
    rehash: (hash) => { sandbox.location.hash = hash; for (const fn of [...(winListeners.hashchange || [])]) fn({ type: 'hashchange' }); },
    hide: () => (ipc ? ipc.emitIn(CH_HIDE) : sandbox.__todoNotifyTest.hide()),
    actions: () => (ipc
      ? ipc.sent.filter((s) => s.channel === CH_ACTION).map((s) => plain(s.args))
      : [...sandbox.__todoNotifyLastAction].map((a) => [plain(a)])),
    sends: () => ipc.sent.map((s) => ({ channel: s.channel, args: plain(s.args) })),
  };
}

// ==================== CSS 静态辅助 ====================

/** 取样式表中「选择器逐字等于 selector」规则的声明文本（去注释、压空白）；找不到返回空串 */
function decls(html, selector) {
  const css = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  const out = [];
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const sels = m[1].split(',').map((s) => s.trim());
    if (sels.includes(selector)) out.push(m[2].replace(/\s+/g, ' ').trim());
  }
  return out.join(' || ');
}

/** 取指定媒体查询块的内文（花括号配平） */
function mediaBlock(html, query) {
  const css = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  const start = css.indexOf('@media ' + query);
  if (start < 0) return '';
  const open = css.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}') { depth--; if (depth === 0) return css.slice(open + 1, i); }
  }
  return '';
}

// ==================== 真实 todo-utils（src 转译，不依赖 dist） ====================

/** 转译 src/renderer/todo-utils.ts 并挂载（沿 todo-due-date.contract.test.js 的 loadUtils 范式） */
function loadRealTodoUtils() {
  const ts = require('typescript');
  const out = ts.transpileModule(fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'todo-utils.ts'), 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None },
  }).outputText;
  const win = {};
  new Function('module', 'window', out)({ exports: {} }, win);
  return win.__clipSenseTodoUtils;
}

// ==================== 静态契约 ====================

describe('todo-notify.html · 静态契约', () => {
  test('文件存在且 8 个 DOM 锚点各恰有一次；四个动作控件为 <button>', () => {
    const html = need();
    for (const id of ANCHORS) {
      const n = (html.match(new RegExp(`\\bid="${id}"`, 'g')) || []).length;
      assert.strictEqual(n, 1, `#${id} 应恰出现一次，实际 ${n}`);
    }
    for (const id of ['notifyOpen', 'notifyDone', 'notifySnooze', 'notifyClose']) {
      assert.match(html, new RegExp(`<button\\b[^>]*\\bid="${id}"`), `#${id} 应为 <button>`);
    }
  });

  test('窗口几何：卡片绝对定位四边 16px（352×150 窗口 → 320×118 卡片），页面底色全透明、不可拖拽', () => {
    const html = need();
    const card = decls(html, '#notifyCard');
    assert.match(card, /position: absolute;/, '卡片应绝对定位');
    assert.match(card, /inset: 16px;/, '四边留 16px（spec §5.4）');
    assert.match(decls(html, 'html'), /background: transparent;/, '页面背景全透明（契约）');
    assert.doesNotMatch(html, /-webkit-app-region/, '提醒窗非拖拽窗，不得声明 app-region');
  });

  test(':root 自带 9 个同名主题变量的暗色兜底（主进程注入前/失败时兜底）', () => {
    const html = need();
    const root = decls(html, ':root');
    const expect = {
      '--accent': '#6c5ce7',
      '--accent-hover': '#a29bfe',
      '--accent-soft': 'rgba(108, 92, 231, 0.2)',
      '--border': '#3d3d48',
      '--brand': '#6c5ce7',
      '--brand-soft': '#a29bfe',
      '--hover': 'rgba(108, 92, 231, 0.09)',
      '--title-start': '#6c5ce7',
      '--title-end': '#4834d4',
    };
    for (const [k, v] of Object.entries(expect)) {
      const m = new RegExp(k.replace(/-/g, '\\-') + ':\\s*([^;]+);').exec(root);
      assert.ok(m, `:root 应定义 ${k}`);
      assert.strictEqual(m[1].trim(), v, `${k} 兜底值应取 main.css/theme.ts 现值`);
    }
  });

  test('先引入 todo-utils.js，再执行内联脚本（到期行日期词与主面板同源）', () => {
    const html = need();
    const ext = html.indexOf('<script src="todo-utils.js"></script>');
    assert.ok(ext >= 0, '应有 <script src="todo-utils.js"></script>');
    const inline = html.search(/<script(?![^>]*\bsrc=)[^>]*>/);
    assert.ok(inline > ext, '内联脚本必须在 todo-utils.js 之后（依赖 window.__clipSenseTodoUtils）');
  });

  test('IPC 通道名逐字齐备且不越契约；文案常量与按钮文字齐备', () => {
    const html = need();
    const script = inlineScript(html);
    const used = new Set(script.match(/todo-notify:[a-z]+/g) || []);
    assert.deepStrictEqual([...used].sort(), [CH_ACTION, CH_HIDE, CH_READY, CH_SHOW],
      '页面只允许使用契约内的 4 个 todo-notify 通道');
    for (const text of [SENSITIVE_TEXT, EMPTY_TITLE_TEXT, '稍后提醒 · ', ' · 已到期 ', '待办到期', '完成', '稍后 10 分钟', '查看', '✕']) {
      assert.ok(html.includes(text), `页面应包含文案「${text}」`);
    }
  });

  test('卡片视觉 token：同族底色 / 主题描边 / Fluent 圆角 / 内边距 / backdrop-filter 增强', () => {
    const html = need();
    const card = decls(html, '#notifyCard');
    assert.match(card, /background: rgba\(30, 26, 48, 0.98\)/, '底色与 .app-toast--action 同族');
    assert.match(card, /border: 1px solid color-mix\(in srgb, var\(--accent-hover\) 40%, transparent\)/);
    assert.match(decls(html, '#notifyCard:hover'), /border-color: color-mix\(in srgb, var\(--accent-hover\) 60%, transparent\)/, 'hover 提亮到 60%');
    assert.match(card, /border-radius: 12px;/);
    assert.match(card, /padding: 12px 12px 10px 14px;/);
    assert.match(card, /backdrop-filter: blur\(14px\) saturate\(1.15\)/, 'backdrop-filter 增强（不支持时靠底色兜底）');
    assert.match(card, /box-shadow:/, '应有投影');
  });

  test('动效契约：默认藏于下方，.in 260ms 弹性入场，.out 180ms ease-in 下滑 10px 淡出；reduced-motion 全关', () => {
    const html = need();
    const card = decls(html, '#notifyCard');
    assert.match(card, /opacity: 0;/, '默认不可见');
    assert.match(card, /transform: translateY\(14px\) scale\(0.96\)/);
    const enter = decls(html, '#notifyCard.in');
    assert.match(enter, /opacity: 1;/);
    assert.match(enter, /transform: translateY\(0\) scale\(1\)/);
    assert.match(enter, /opacity 260ms cubic-bezier\(0.34, 1.56, 0.64, 1\)/, '弹性入场曲线（同 --scs-tile-pop）');
    const out = decls(html, '#notifyCard.out');
    assert.match(out, /opacity: 0;/);
    assert.match(out, /transform: translateY\(10px\)/, '退场下滑 10px');
    assert.match(out, /180ms ease-in/, '退场 180ms ease-in（JS 同步等 180ms 回传）');
    const rm = mediaBlock(html, '(prefers-reduced-motion: reduce)');
    assert.ok(rm, '应有 prefers-reduced-motion: reduce 块');
    assert.match(rm.replace(/\s+/g, ' '), /transition: none !important/, 'reduced-motion 下无过渡');
    assert.match(rm.replace(/\s+/g, ' '), /animation: none !important/, 'reduced-motion 下无动画');
  });

  test('内容排版 token：标题 12.5px/600/1.45/两行截断；到期行 11px 琥珀；图标 28×28 圆角 8 accent-soft', () => {
    const html = need();
    const title = decls(html, '#notifyTitle');
    assert.match(title, /font-size: 12.5px;/);
    assert.match(title, /font-weight: 600;/);
    assert.match(title, /line-height: 1.45;/);
    assert.match(title, /color: #e8e8f0;/);
    assert.match(title, /-webkit-line-clamp: 2;/, '最多两行');
    const due = decls(html, '#notifyDue');
    assert.match(due, /font-size: 11px;/);
    assert.match(due, /color: #f0b429;/, '待办 meta 琥珀色');
    const icon = decls(html, '#notifyIcon');
    assert.match(icon, /width: 28px;/);
    assert.match(icon, /height: 28px;/);
    assert.match(icon, /border-radius: 8px;/);
    assert.match(icon, /background: var\(--accent-soft\)/);
    assert.match(icon, /font-size: 15px;/, '🔔 15px');
  });

  test('按钮 token：主按钮 accent/白字/圆角 8/padding 4px 11px/11.5px；幽灵按钮描边；✕ 22×22；focus-visible 轮廓', () => {
    const html = need();
    const btn = decls(html, '.notify-btn');
    assert.match(btn, /font: inherit;/);
    assert.match(btn, /cursor: pointer;/);
    assert.match(btn, /font-size: 11.5px;/);
    assert.match(btn, /padding: 4px 11px;/);
    assert.match(btn, /border-radius: 8px;/);
    const open = decls(html, '#notifyOpen');
    assert.match(open, /background: var\(--accent\)/);
    assert.match(open, /color: #fff/);
    assert.match(decls(html, '#notifyOpen:hover'), /background: var\(--accent-hover\)/, 'hover 提亮');
    const ghost = decls(html, '#notifyDone') + ' ' + decls(html, '#notifySnooze');
    assert.match(ghost, /background: transparent/);
    assert.match(ghost, /color: #cfc7ff/);
    assert.match(ghost, /rgba\(255, 255, 255, 0.14\)/, '1px 描边');
    const ghostHover = decls(html, '#notifyDone:hover') + ' ' + decls(html, '#notifySnooze:hover');
    assert.match(ghostHover, /rgba\(255, 255, 255, 0.06\)/);
    const close = decls(html, '#notifyClose');
    assert.match(close, /width: 22px;/);
    assert.match(close, /height: 22px;/);
    assert.match(close, /border-radius: 6px;/);
    assert.match(close, /color: #8a8a96;/);
    assert.match(decls(html, '#notifyClose:hover'), /color: #e8e8f0;/);
    const fv = decls(html, '.notify-btn:focus-visible') + ' ' + decls(html, '#notifyClose:focus-visible');
    assert.match(fv, /outline: 2px solid var\(--accent-hover\)/, '键盘焦点轮廓');
  });

  test('安全契约：标题/到期行只能走 textContent，禁止 innerHTML / eval / new Function（标题源自剪贴板）', () => {
    const html = need();
    const script = inlineScript(html);
    assert.doesNotMatch(script, /\.innerHTML\s*=/, '不得用 innerHTML（防剪贴板内容注入）');
    assert.doesNotMatch(script, /insertAdjacentHTML/);
    assert.doesNotMatch(script, /\beval\s*\(/);
    assert.doesNotMatch(script, /new Function\s*\(/);
    assert.match(script, /title\.textContent\s*=/, '标题应经 textContent 写入');
    assert.match(script, /due\.textContent\s*=/, '到期行应经 textContent 写入');
  });

  test('无二次截断：脚本不得对标题做 slice/substring/substr（截断由主进程负责）', () => {
    const html = need();
    const script = inlineScript(html);
    assert.doesNotMatch(script, /[Tt]itle\s*\.\s*(slice|substring|substr)\s*\(/, '页面不得截断标题');
  });
});

// ==================== 行为契约（vm 真执行） ====================

describe('todo-notify.html · IPC 握手与载荷形态', () => {
  test('加载完成先 send todo-notify:ready（无载荷），并监听 show / hide', () => {
    const h = boot({ now: NOW });
    assert.deepStrictEqual([...h.ipc.listeners.keys()].sort(), [CH_HIDE, CH_SHOW], '只监听 show / hide');
    assert.deepStrictEqual(h.sends(), [{ channel: CH_READY, args: [] }], 'ready 无载荷且只发一次');
  });

  test('readyState=loading 时等 DOMContentLoaded 再握手（脚本位于 body 末尾的兜底路径）', () => {
    const h = boot({ now: NOW, readyState: 'loading' });
    assert.deepStrictEqual(h.sends(), [], '文档未就绪不得提前握手');
    h.doc.dispatch('DOMContentLoaded');
    assert.deepStrictEqual(h.sends(), [{ channel: CH_READY, args: [] }]);
  });

  test('动作只经 todo-notify:action 回传，载荷恰为 { action, id } 且 id 原样（含数字 id）', () => {
    const h = boot({ now: NOW });
    h.show({ id: 42, title: '提交周报', dueAt: at(15, 0), snoozeUntil: null, sensitive: false, overdueMs: 0 });
    h.click('notifyOpen');
    h.clock.advance(EXIT_MS);
    const acts = h.actions();
    assert.strictEqual(acts.length, 1);
    assert.deepStrictEqual(acts[0], [{ action: 'open', id: 42 }]);
    for (const s of h.sends()) {
      assert.ok([CH_READY, CH_ACTION].includes(s.channel), '只允许契约通道：' + s.channel);
      if (s.channel === CH_ACTION) {
        assert.strictEqual(s.args.length, 1, 'action 恰一个载荷');
        assert.deepStrictEqual(Object.keys(s.args[0]).sort(), ['action', 'id']);
      }
    }
  });
});

describe('todo-notify.html · show 填充与入场', () => {
  test('show：记 id → 填充标题/到期行 → 移除 .out → 强制重排 → 加 .in → 启动 8s 倒计时', () => {
    const h = boot({ now: NOW, ipc: false });
    h.show({ id: 't1', title: '提交周报', dueAt: at(15, 0), snoozeUntil: null, sensitive: false, overdueMs: 0 });
    assert.strictEqual(h.el('notifyTitle').textContent, '提交周报');
    assert.strictEqual(h.el('notifyDue').textContent, '今天 15:00');
    assert.ok(h.card().classList.contains('in'), '应加 .in');
    assert.ok(!h.card().classList.contains('out'), '不得残留 .out');
    assert.deepStrictEqual(h.doc.ops.slice(-3), ['remove:out', 'reflow', 'add:in'], '入场次序：移除 .out → 重排 → 加 .in');
    assert.deepStrictEqual(h.clock.pending().map((t) => t.remaining), [AUTO_MS], '应启动 8s 自动收起');
  });

  test('标题为空显示「待办到期」；标题不做二次截断（40 字与 120 字均原样渲染）', () => {
    const h = boot({ now: NOW, ipc: false });
    h.show({ id: 'e1', title: '', dueAt: at(15, 0), snoozeUntil: null, sensitive: false, overdueMs: 0 });
    assert.strictEqual(h.el('notifyTitle').textContent, EMPTY_TITLE_TEXT);
    const long40 = '把季度复盘文档发给老板并抄送全组'.repeat(5).slice(0, 40);
    h.show({ id: 'e2', title: long40, dueAt: at(15, 0), snoozeUntil: null, sensitive: false, overdueMs: 0 });
    assert.strictEqual(h.el('notifyTitle').textContent, long40, '40 字标题应原样显示（截断由主进程负责）');
    const long120 = long40 + long40 + long40;
    h.show({ id: 'e3', title: long120, dueAt: at(15, 0), snoozeUntil: null, sensitive: false, overdueMs: 0 });
    assert.strictEqual(h.el('notifyTitle').textContent, long120, '超长标题也不得二次截断（视觉上由 line-clamp 兜底）');
  });

  test('sensitive=true：正文固定敏感文案，真实标题不出现在任何 DOM 文本/属性', () => {
    const h = boot({ now: NOW, ipc: false });
    h.show({ id: 's1', title: '银行尾号 8888 转账验证码 123456', dueAt: at(15, 0), snoozeUntil: null, sensitive: true, overdueMs: 0 });
    assert.strictEqual(h.el('notifyTitle').textContent, SENSITIVE_TEXT);
    const dump = JSON.stringify({
      ops: h.doc.ops,
      nodes: [...h.doc._byId.values()].map((n) => ({ text: n.textContent, attrs: n.attrs, cls: n.className })),
    });
    assert.ok(!dump.includes('8888') && !dump.includes('123456'), '敏感标题不得进入 DOM');
  });

  test('show 载荷非法（null / 缺 id）不抛错、不入场、不回传', () => {
    const h = boot({ now: NOW });
    assert.doesNotThrow(() => h.ipc.emitIn(CH_SHOW, null));
    assert.doesNotThrow(() => h.ipc.emitIn(CH_SHOW));
    assert.ok(!h.card().classList.contains('in'), '不得入场');
    assert.deepStrictEqual(h.actions(), [], '不得回传');
  });
});

describe('todo-notify.html · 动作回传与退场', () => {
  const cases = [
    ['notifyOpen', 'open'],
    ['notifyDone', 'done'],
    ['notifySnooze', 'snooze'],
    ['notifyClose', 'dismiss'],
  ];
  for (const [anchor, action] of cases) {
    test(`点击 #${anchor} → ${action}：退场动画 180ms 内不提前发，180ms 后回传并带当前 id`, () => {
      const h = boot({ now: NOW });
      h.show(PAYLOAD);
      h.click(anchor);
      assert.deepStrictEqual(h.actions(), [], '退场动画期间不得提前回传');
      assert.ok(!h.card().classList.contains('in') && h.card().classList.contains('out'), '应切到退场态');
      assert.deepStrictEqual(h.clock.pending().map((t) => t.remaining), [EXIT_MS], '仅剩 180ms 回传定时器');
      h.clock.advance(EXIT_MS - 1);
      assert.deepStrictEqual(h.actions(), [], '差 1ms 仍不得提前');
      h.clock.advance(1);
      assert.deepStrictEqual(h.actions(), [[{ action, id: PAYLOAD.id }]]);
      assert.deepStrictEqual(h.clock.pending(), [], '回传后不得残留定时器');
    });
  }

  test('点击卡片主体（非按钮区域）→ open', () => {
    const h = boot({ now: NOW });
    h.show(PAYLOAD);
    h.el('notifyTitle').dispatch('click'); // 冒泡到卡片
    h.clock.advance(EXIT_MS);
    assert.deepStrictEqual(h.actions(), [[{ action: 'open', id: PAYLOAD.id }]]);
  });

  test('8s 超时 → 统一退场（先 .out，180ms 后回传 dismiss）', () => {
    const h = boot({ now: NOW });
    h.show(PAYLOAD);
    h.clock.advance(AUTO_MS - 1);
    assert.ok(h.card().classList.contains('in'), '差 1ms 仍应在场');
    h.clock.advance(1);
    assert.ok(!h.card().classList.contains('in') && h.card().classList.contains('out'), '到点即退场');
    assert.deepStrictEqual(h.actions(), [], '180ms 内不回传');
    h.clock.advance(EXIT_MS);
    assert.deepStrictEqual(h.actions(), [[{ action: 'dismiss', id: PAYLOAD.id }]]);
  });

  test('同一帧重复点击只回传一次（防重入）', () => {
    const h = boot({ now: NOW });
    h.show(PAYLOAD);
    h.click('notifyOpen');
    h.click('notifyDone');
    h.click('notifyClose');
    h.el('notifyTitle').dispatch('click');
    h.clock.advance(EXIT_MS);
    assert.deepStrictEqual(h.actions(), [[{ action: 'open', id: PAYLOAD.id }]], '只回传第一次点击');
  });

  test('回传 id 用当前展示那条；退场动画中来了新 show → 先立即补发旧 action 再展示新条', () => {
    const h = boot({ now: NOW });
    h.show({ ...PAYLOAD, id: 'a' });
    h.click('notifyOpen'); // 退场中，action 未发
    h.show({ ...PAYLOAD, id: 'b', title: '第二条' });
    assert.deepStrictEqual(h.actions(), [[{ action: 'open', id: 'a' }]], '旧 action 应立即补发，不丢');
    assert.strictEqual(h.el('notifyTitle').textContent, '第二条');
    assert.ok(h.card().classList.contains('in'), '新条应入场');
    h.click('notifyDone');
    h.clock.advance(EXIT_MS);
    assert.deepStrictEqual(h.actions(), [[{ action: 'open', id: 'a' }], [{ action: 'done', id: 'b' }]]);
  });

  test('连续两条逐条展示：各自回传各自的 id', () => {
    const h = boot({ now: NOW });
    h.show({ ...PAYLOAD, id: 'a' });
    h.clock.advance(AUTO_MS + EXIT_MS);
    h.show({ ...PAYLOAD, id: 'b' });
    h.clock.advance(AUTO_MS + EXIT_MS);
    assert.deepStrictEqual(h.actions(), [
      [{ action: 'dismiss', id: 'a' }],
      [{ action: 'dismiss', id: 'b' }],
    ]);
  });
});

describe('todo-notify.html · 悬停暂停倒计时', () => {
  test('mouseenter 暂停（推进再久也不触发），mouseleave 从剩余时间续', () => {
    const h = boot({ now: NOW });
    h.show(PAYLOAD);
    h.clock.advance(5000); // 剩 3000
    h.hover();
    assert.deepStrictEqual(h.clock.pending(), [], '暂停即清定时器');
    h.clock.advance(20000);
    assert.deepStrictEqual(h.actions(), [], '悬停期间不得超时');
    h.leave();
    assert.deepStrictEqual(h.clock.pending().map((t) => t.remaining), [3000], '应从剩余 3s 续跑');
    h.clock.advance(2999);
    assert.deepStrictEqual(h.actions(), []);
    h.clock.advance(1);
    h.clock.advance(EXIT_MS);
    assert.deepStrictEqual(h.actions(), [[{ action: 'dismiss', id: PAYLOAD.id }]]);
  });

  test('悬停中点击按钮正常回传（倒计时已清不干扰）；mouseleave 未暂停时不起定时器', () => {
    const h = boot({ now: NOW });
    h.show(PAYLOAD);
    h.leave(); // 未暂停：应为空操作
    assert.deepStrictEqual(h.clock.pending().map((t) => t.remaining), [AUTO_MS], '倒计时应不受影响');
    h.hover();
    h.click('notifyDone');
    h.clock.advance(EXIT_MS);
    assert.deepStrictEqual(h.actions(), [[{ action: 'done', id: PAYLOAD.id }]]);
    assert.deepStrictEqual(h.clock.pending(), [], '退场后不得残留倒计时');
  });

  test('未经退场直接再 show（重复推送/替换条目）：旧倒计时必须清掉，只留一个新的 8s', () => {
    const h = boot({ now: NOW });
    h.show(PAYLOAD);
    h.clock.advance(3000);
    h.show({ ...PAYLOAD, id: 'b' });
    assert.deepStrictEqual(h.clock.pending().map((t) => t.remaining), [AUTO_MS], '只应有一个 8s 倒计时（旧定时器不得残留）');
    h.clock.advance(5000); // 距首次 show 已 8s：旧定时器若未清会在此误触发
    assert.ok(h.card().classList.contains('in'), '旧倒计时不得误触发退场');
    assert.deepStrictEqual(h.actions(), []);
    h.clock.advance(3000);
    h.clock.advance(EXIT_MS);
    assert.deepStrictEqual(h.actions(), [[{ action: 'dismiss', id: 'b' }]], '新条目满 8s 才收起，且只回传一次');
  });

  test('show 时鼠标已停在卡片上（不会再触发 mouseenter）→ 以暂停态开始，离开后才续跑', () => {
    const h = boot({ now: NOW });
    h.card().setHover(true);
    h.show(PAYLOAD);
    assert.ok(h.card().classList.contains('in'), '照常入场');
    assert.deepStrictEqual(h.clock.pending(), [], '已悬停时不应起倒计时');
    h.clock.advance(60000);
    assert.deepStrictEqual(h.actions(), [], '悬停期间不得自动收起');
    h.card().setHover(false);
    h.leave();
    assert.deepStrictEqual(h.clock.pending().map((t) => t.remaining), [AUTO_MS], '离开后从完整 8s 续跑');
    h.clock.advance(AUTO_MS);
    h.clock.advance(EXIT_MS);
    assert.deepStrictEqual(h.actions(), [[{ action: 'dismiss', id: PAYLOAD.id }]]);
  });
});

describe('todo-notify.html · todo-notify:hide', () => {
  test('展示中收到 hide → 不等动画立即回传 dismiss（0ms）', () => {
    const h = boot({ now: NOW });
    h.show(PAYLOAD);
    h.hide();
    assert.deepStrictEqual(h.actions(), [[{ action: 'dismiss', id: PAYLOAD.id }]], 'hide 应立即回传');
    assert.ok(h.card().classList.contains('out'), '应立即退场');
  });

  test('退场动画进行中收到 hide → 立即补发已选动作（不吞、不换成 dismiss）', () => {
    const h = boot({ now: NOW });
    h.show(PAYLOAD);
    h.click('notifyOpen'); // 已选 open，180ms 未到
    h.hide();
    assert.deepStrictEqual(h.actions(), [[{ action: 'open', id: PAYLOAD.id }]]);
    h.clock.advance(EXIT_MS);
    assert.deepStrictEqual(h.actions(), [[{ action: 'open', id: PAYLOAD.id }]], '不得重复回传');
  });

  test('未展示时收到 hide → 静默忽略，不回传', () => {
    const h = boot({ now: NOW });
    h.hide();
    assert.deepStrictEqual(h.actions(), []);
    h.show(PAYLOAD);
    h.clock.advance(AUTO_MS + EXIT_MS); // 已自然退场
    h.hide();
    assert.deepStrictEqual(h.actions(), [[{ action: 'dismiss', id: PAYLOAD.id }]], '退场后 hide 不再回传');
  });
});

describe('todo-notify.html · 到期行文案', () => {
  test('基础日期词：今天 / 明天 / 后天 / M月D日 / 跨年补年份，均带 HH:MM', () => {
    const h = boot({ now: NOW, ipc: false });
    const cases = [
      [at(15, 0, 0), '今天 15:00'],
      [at(9, 5, 1), '明天 09:05'],
      [at(23, 59, 2), '后天 23:59'],
      [at(15, 0, 3), '12月10日 15:00'],
      [at(15, 0, 40), '2027年1月16日 15:00'],
    ];
    for (const [dueAt, expected] of cases) {
      h.show({ id: 'd', title: '提交周报', dueAt, snoozeUntil: null, sensitive: false, overdueMs: 0 });
      assert.strictEqual(h.el('notifyDue').textContent, expected, `dueAt=${new Date(dueAt).toString()}`);
    }
  });

  test('前缀：snoozeUntil ≥ dueAt 且 overdueMs ≤ 60s → 「稍后提醒 · 」；不满足则无前缀', () => {
    const h = boot({ now: NOW, ipc: false });
    h.show({ id: 'p1', title: '提交周报', dueAt: at(15, 0), snoozeUntil: at(15, 10), sensitive: false, overdueMs: 3000 });
    assert.strictEqual(h.el('notifyDue').textContent, '稍后提醒 · 今天 15:00');
    h.show({ id: 'p2', title: '提交周报', dueAt: at(15, 0), snoozeUntil: at(14, 0), sensitive: false, overdueMs: 0 });
    assert.strictEqual(h.el('notifyDue').textContent, '今天 15:00', 'snoozeUntil < dueAt 无前缀');
    h.show({ id: 'p3', title: '提交周报', dueAt: at(15, 0), snoozeUntil: at(15, 10), sensitive: false, overdueMs: 61000 });
    assert.strictEqual(h.el('notifyDue').textContent, '今天 15:00 · 已到期 1 分钟', 'overdueMs > 60s 无前缀、有后缀');
    h.show({ id: 'p4', title: '提交周报', dueAt: at(15, 0), snoozeUntil: null, sensitive: false, overdueMs: 0 });
    assert.strictEqual(h.el('notifyDue').textContent, '今天 15:00');
  });

  test('后缀「 · 已到期 X」：<60 分→N 分钟，否则 N 小时，≥48h→N 天；恰好 60s 无后缀', () => {
    const h = boot({ now: NOW, ipc: false });
    const cases = [
      [0, '今天 15:00'],
      [60000, '今天 15:00'],
      [60001, '今天 15:00 · 已到期 1 分钟'],
      [3599000, '今天 15:00 · 已到期 59 分钟'],
      [3600000, '今天 15:00 · 已到期 1 小时'],
      [7200000, '今天 15:00 · 已到期 2 小时'],
      [47 * 3600000 + 59 * 60000, '今天 15:00 · 已到期 47 小时'],
      [48 * 3600000, '今天 15:00 · 已到期 2 天'],
      [72 * 3600000, '今天 15:00 · 已到期 3 天'],
    ];
    for (const [overdueMs, expected] of cases) {
      h.show({ id: 'o', title: '提交周报', dueAt: at(15, 0), snoozeUntil: null, sensitive: false, overdueMs });
      assert.strictEqual(h.el('notifyDue').textContent, expected, `overdueMs=${overdueMs}`);
    }
  });

  test('dueAt 缺失：退而展示 snoozeUntil；两者皆缺 → 到期行隐藏，不占位', () => {
    const h = boot({ now: NOW, ipc: false });
    h.show({ id: 'n1', title: '提交周报', dueAt: null, snoozeUntil: at(15, 30), sensitive: false, overdueMs: 0 });
    assert.strictEqual(h.el('notifyDue').textContent, '今天 15:30');
    h.show({ id: 'n2', title: '提交周报', dueAt: null, snoozeUntil: null, sensitive: false, overdueMs: 0 });
    assert.strictEqual(h.el('notifyDue').textContent, '');
    assert.ok(h.el('notifyDue').hidden, '无到期时间应隐藏到期行');
  });

  test('与真实 todo-utils 同源：注入 __clipSenseTodoUtils 后文案与兜底路径逐字一致', (t) => {
    let utils;
    try {
      utils = loadRealTodoUtils();
    } catch (err) {
      t.skip('typescript 不可用，跳过同源校验：' + err.message);
      return;
    }
    const cases = [
      { dueAt: at(15, 0, 0), overdueMs: 0 },
      { dueAt: at(9, 5, 1), overdueMs: 0 },
      { dueAt: at(23, 59, 2), overdueMs: 0 },
      { dueAt: at(15, 0, 3), overdueMs: 0 },
      { dueAt: at(15, 0, 40), overdueMs: 0 },
      { dueAt: at(15, 0, -2), overdueMs: 47 * 3600000 }, // 过期日：工具的「· 已过期」应被页面口径替换
    ];
    const fallback = boot({ now: NOW, ipc: false });
    const withUtils = boot({ now: NOW, ipc: false, utils });
    cases.forEach((c, i) => {
      const payload = { id: 'u' + i, title: '提交周报', snoozeUntil: null, sensitive: false, ...c };
      fallback.show(payload);
      withUtils.show(payload);
      assert.strictEqual(withUtils.el('notifyDue').textContent, fallback.el('notifyDue').textContent,
        `dueAt=${c.dueAt} 两条路径文案应一致（util 路径=「${withUtils.el('notifyDue').textContent}」兜底=「${fallback.el('notifyDue').textContent}」）`);
    });
  });
});

describe('todo-notify.html · reduced-motion 与降级', () => {
  test('reduced-motion：动作 0ms 立即回传（无 180ms 等待），超时同理', () => {
    const h = boot({ now: NOW, reducedMotion: true });
    h.show(PAYLOAD);
    h.click('notifyOpen');
    assert.deepStrictEqual(h.actions(), [[{ action: 'open', id: PAYLOAD.id }]], 'reduced 下点击即回传');
    h.show({ ...PAYLOAD, id: 'b' });
    h.clock.advance(AUTO_MS);
    assert.deepStrictEqual(h.actions(), [
      [{ action: 'open', id: PAYLOAD.id }],
      [{ action: 'dismiss', id: 'b' }],
    ], 'reduced 下超时即回传');
    assert.deepStrictEqual(h.clock.pending(), [], '不得残留定时器');
  });

  test('matchMedia 不可用（极旧环境）不抛错，按非 reduced 处理', () => {
    const h = boot({ now: NOW, noMatchMedia: true });
    h.show(PAYLOAD);
    h.click('notifyOpen');
    assert.deepStrictEqual(h.actions(), [], '无 matchMedia 时走 180ms 正常路径');
    h.clock.advance(EXIT_MS);
    assert.deepStrictEqual(h.actions(), [[{ action: 'open', id: PAYLOAD.id }]]);
  });

  test('无 ipcRenderer：暴露 __todoNotifyTest { show, hide }，动作写 __todoNotifyLastAction，全程不抛错', () => {
    const h = boot({ now: NOW, ipc: false });
    assert.strictEqual(typeof h.sandbox.__todoNotifyTest.show, 'function');
    assert.strictEqual(typeof h.sandbox.__todoNotifyTest.hide, 'function');
    h.show(PAYLOAD);
    h.click('notifySnooze');
    h.clock.advance(EXIT_MS);
    assert.deepStrictEqual(h.actions(), [[{ action: 'snooze', id: PAYLOAD.id }]]);
    h.hide();
    assert.deepStrictEqual(h.actions(), [[{ action: 'snooze', id: PAYLOAD.id }]], '降级路径 hide 语义一致');
  });
});

describe('todo-notify.html · #demo 预览', () => {
  test('hash=#demo：自动渲染示例（提交周报 / dueAt=now+2min / 非敏感），带预览注释，不抛错', () => {
    const h = boot({ now: NOW, ipc: false, hash: '#demo' });
    assert.strictEqual(h.el('notifyTitle').textContent, '提交周报');
    assert.strictEqual(h.el('notifyDue').textContent, '今天 10:02');
    assert.ok(!h.el('notifyTitle').textContent.includes(SENSITIVE_TEXT), '示例非敏感：应显示真实示例标题而非敏感占位文案');
    const note = h.doc.getElementById('demoNote');
    assert.ok(note, '应有预览注释行');
    assert.ok(note.textContent.includes('预览'), '注释应说明这是预览');
    assert.ok(h.card().classList.contains('in'), '示例应入场');
  });

  test('#demo 循环演示：超时退场回传 dismiss 后自动重新入场（便于观感确认入场/退场动效）', () => {
    const h = boot({ now: NOW, ipc: false, hash: '#demo' });
    h.clock.advance(AUTO_MS + EXIT_MS);
    assert.deepStrictEqual(h.actions(), [[{ action: 'dismiss', id: 'demo' }]]);
    h.clock.advance(1000);
    assert.ok(h.card().classList.contains('in'), '应重新入场');
  });

  test('#demo + Electron（有 ipc）同样不抛错：ready 正常、示例照渲染', () => {
    const h = boot({ now: NOW, hash: '#demo' });
    assert.deepStrictEqual(h.sends()[0], { channel: CH_READY, args: [] });
    assert.strictEqual(h.el('notifyTitle').textContent, '提交周报');
  });

  test('页面已打开后再补 #demo（地址栏改 hash 回车）也应进入预览，且只搭一次预览 DOM', () => {
    const h = boot({ now: NOW, ipc: false });
    assert.ok(!h.doc.getElementById('demoNote'), '无 hash 不应进预览');
    h.rehash('#demo');
    assert.ok(h.doc.getElementById('demoNote'), 'hashchange 后应进入预览');
    assert.strictEqual(h.el('notifyTitle').textContent, '提交周报');
    h.rehash('#demo');
    const notes = [...h.doc._byId.values()].filter((n) => n.id === 'demoNote');
    assert.strictEqual(notes.length, 1, '重复 hashchange 不得重复搭预览 DOM');
    assert.deepStrictEqual(h.clock.pending().map((t) => t.remaining).filter((r) => r <= AUTO_MS), [AUTO_MS], '倒计时只应有一个');
  });
});
