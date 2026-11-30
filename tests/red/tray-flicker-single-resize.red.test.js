'use strict';
/**
 * tray-flicker-single-resize.red.test.js - 切层 resize 单发运行时红灯锁（2026-11-30）
 *
 * 小M 铁律：根治切层闪烁 = 渲染层每方向恰发 1 条 tray-menu:resize。
 * 此前 6 轮只锁「不发超限值」/「clamp 对齐」，都拦不住「预测值 ≠ 补测值」的双发
 * （temp/flicker-4px-source.json 实证 4px = viewMax 公式漏 seg margin-top，
 * 造成切界面层发 [660,656] 两条 = 窗口两次调整 = 闪烁）。
 *
 * 本锁的机制（vm 真跑 dist 渲染层内联脚本，tray-height-pin.red.test.js 同款沙箱）：
 *   ① 每次切层走完整 measure 生命周期：select 即时首测（rAF）→ 120ms 补测 → 400ms 补测
 *   ② 断言整个生命周期窗口内（含 400ms 补测后）该方向 tray-menu:resize 恰 1 条
 *   ③ 首发高度 == 稳态真实高（对应真实主进程 setBounds + 400ms 补测重发同值被去抖吞掉）
 *
 * 为什么 vm 能抓这个回归：双发的根因是「select 时的 targetH」≠「释放后的真实显示高」，
 * 两个值都在渲染层算出并进 measure 口径（send 的 hClamped），不依赖真实合成器 ——
 * 几何台账 + 虚拟时钟足以复现（见 flicker-single-resize-evidence：修复前本测试红，
 * 修复后绿）。CDP 六方向探针（temp/flicker-six-dir.mjs）作运行时旁证。
 *
 * 运行：node --test tests/red/（红灯目录不进全量门禁 glob，见 tests/red/index.js）
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const DIST_HTML = path.join(ROOT, 'dist', 'renderer', 'tray-menu.html');
const SRC_HTML = path.join(ROOT, 'src', 'renderer', 'tray-menu.html');

function extractInlineScript(html) {
  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m, 'tray-menu.html 未找到内联 <script>');
  return m[1];
}

/**
 * 实测类高表（CDP 实证，temp/flicker-unbound.json）：桩叶子元素的真实渲染高度。
 * 桩不跑 CSS；没有这张表，离屏探针克隆的内容高恒 0 → probeH=0 → select 首发假高度
 * → measure 生命周期出现 [假高, 补测真高] 双发假阳性（2026-11-30 三轮实证）。
 */
const DEFAULT_CLASS_H = {
  item: 32,
  sep: 9,
  foot: 23,
  'theme-box': 242.3,
  'background-pattern-picker': 237,
  'slider-box': 127,
};

/** 与 tray-height-pin.red.test.js 同构的几何桩（保持最小差异） */
function makeGeomDom() {
  const reg = new Map();
  const geomMap = new Map();
  function setGeom(el, g) { geomMap.set(el, g); }
  function mkEl(tag, id) {
    const el = {
      tagName: String(tag || 'div').toUpperCase(),
      id: id || '',
      className: '', dataset: {}, hidden: false,
      innerHTML: '', textContent: '', value: '', title: '',
      offsetWidth: 254, offsetHeight: 0,
      clientWidth: 254, clientHeight: 0, clientTop: 0, clientLeft: 0,
      style: {
        _s: {},
        setProperty(k, v) { this._s[k] = v; },
        getPropertyValue(k) { return this._s[k] || ''; },
      },
      children: [],
      childNodes: [],
      classList: {
        _s: new Set(),
        add(...c) { c.forEach((x) => this._s.add(x)); },
        remove(...c) { c.forEach((x) => this._s.delete(x)); },
        toggle(c, f) { const want = f === undefined ? !this._s.has(c) : !!f; if (want) this._s.add(c); else this._s.delete(c); return want; },
        contains(c) { return this._s.has(c); },
      },
      options: [],
      listeners: {},
      addEventListener(ch, fn) { (el.listeners[ch] = el.listeners[ch] || []).push(fn); },
      removeEventListener(ch, fn) {
        const l = el.listeners[ch]; if (!l) return;
        const i = l.indexOf(fn); if (i >= 0) l.splice(i, 1);
      },
      dispatch(ch, ev) { (el.listeners[ch] || []).forEach((fn) => fn(ev || { target: el, propertyName: 'height' })); },
      appendChild(c) {
        el.children.push(c); el.childNodes.push(c);
        c.parentNode = el;
        return c;
      },
      remove() {
        if (el.parentNode) {
          const i = el.parentNode.children.indexOf(el);
          if (i >= 0) el.parentNode.children.splice(i, 1);
          const j = el.parentNode.childNodes.indexOf(el);
          if (j >= 0) el.parentNode.childNodes.splice(j, 1);
          el.parentNode = null;
        }
      },
      // cloneNode(true) 同语义：复制子树（tweenViewHeight 的离屏探针依赖它量高；
      // 桩若返回空壳会让 probeH=0 → 首发假高度 → 双发假阳性，2026-11-30 实证）
      cloneNode(deep) {
        const c = mkEl(el.tagName, el.id);
        c.className = el.className;
        // cloneNode(true) 同语义：复制子树 + **共享源元素的台账几何引用**
        // （离屏探针克隆 view 内容后，探针高 = Σ 克隆子元素的台账高 = view 真实自然高；
        //   若克隆体几何归零，probeH=0 → select 首发假高度 → 双发假阳性，2026-11-30 实证）
        const srcGeom = geomMap.get(el);
        if (srcGeom) setGeom(c, srcGeom);
        if (deep) {
          for (const n of el.childNodes) c.appendChild(n.cloneNode(true));
        }
        return c;
      },
      querySelector() { return mkEl('div'); },
      querySelectorAll() { return []; },
      getAttribute(n) { return n === 'style' ? (el.__styleAttr || null) : (el.getAttributeImpl ? el.getAttributeImpl(n) : null); },
      scrollTo() {},
      getBoundingClientRect() {
        const g = geomMap.get(el);
        if (g) return { x: 0, y: g.y, width: 254, height: g.height, left: 0, top: g.y, right: 254, bottom: g.y + g.height };
        // 未登记几何的元素（离屏探针容器等动态节点）：先按「实测类高表」自洽，
        // 再按块级流布局派生（子元素之和）。类高表数值 = CDP 实测真实渲染高度
        // （temp/flicker-unbound.json items：item 32 / sep 9 / foot 23 /
        //  theme-box 242 / background-pattern-picker 237 / slider-box 127；
        //  .tm-seg button 段条钮 51 由 seg 台账承担）。桩若全 0 会让 probeH=0 →
        //  select 首发假高度 → 双发假阳性（2026-11-30 实证）。
        const self = DEFAULT_CLASS_H[el.className];
        if (self !== undefined) return { x: 0, y: 0, width: 254, height: self, left: 0, top: 0, right: 254, bottom: self };
        const sum = el.children.reduce((acc, c) => acc + c.getBoundingClientRect().height, 0);
        return { x: 0, y: 0, width: 254, height: sum, left: 0, top: 0, right: 254, bottom: sum };
      },
      focus() {},
      setAttribute(n, v) { if (n === 'style') el.__styleAttr = String(v); },
      // 桩 click：真实浏览器派发 click 事件（select 由段条按钮 click 监听器驱动）
      click() { el.dispatch('click', { target: el, stopPropagation() {} }); },
      // textContent 语义：真实 DOM 赋值会替换全部子节点为单个文本节点。
      // buildSegBar 是 b.appendChild(ic); b.appendChild(lb)（lb.textContent=label），
      // 真实浏览器里 b.textContent = ic文本(空) + label —— 测试侧按钮查找需要这个聚合语义。
      // 简化实现：聚合 children 的 textContent（无子时返回自有 _text）。
      get textContent() { return el.children.map((c) => c.textContent || '').join('') || (el._text || ''); },
      set textContent(v) { el._text = String(v); el.children.length = 0; el.childNodes.length = 0; },
    };
    ['height', 'transition', 'overflow', 'opacity', 'transform'].forEach((prop) => {
      Object.defineProperty(el.style, prop, {
        get() { return el.style._s[prop] || ''; },
        set(v) { el.style._s[prop] = v; syncStyleAttr(el); },
        configurable: true,
      });
    });
    if (id) reg.set(id, el);
    return el;
  }
  function syncStyleAttr(el) {
    const parts = [];
    for (const [k, v] of Object.entries(el.style._s)) if (v !== '') parts.push(k + ': ' + v);
    el.__styleAttr = parts.join('; ') + (parts.length ? ';' : '');
  }
  const view = mkEl('div', 'view');
  const card = mkEl('div', 'card');
  const seg = mkEl('div', 'seg');
  card.children.push(view); view.parentNode = card;
  card.children.push(seg); seg.parentNode = card;
  const body = mkEl('body', '');
  body.appendChild(card); card.parentNode = body;
  const htmlEl = mkEl('html', '');
  htmlEl.appendChild(body); body.parentNode = htmlEl;
  return { mkEl, reg, setGeom, view, card, seg, body, htmlEl, syncStyleAttr };
}

function loadSandbox() {
  const html = fs.readFileSync(DIST_HTML, 'utf8');
  const code = extractInlineScript(html);
  const dom = makeGeomDom();
  const handlers = {};
  const sent = [];
  let now = 0;
  const timers = new Map();
  let timerSeq = 1;
  const rafQueue = [];

  const sandbox = {
    require(mod) {
      assert.equal(mod, 'electron');
      return { ipcRenderer: {
        on(ch, fn) { handlers[ch] = fn; },
        send(ch, p) { sent.push([ch, p]); },
        invoke() { return Promise.resolve({}); },
      } };
    },
    document: {
      createElement: (t) => dom.mkEl(t, ''),
      getElementById(id) { return dom.reg.get(id) || dom.mkEl(id, id); },
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {}, removeEventListener() {},
      elementFromPoint: () => null,
      body: dom.body,
      documentElement: dom.htmlEl,
    },
    navigator: { platform: 'Win32' },
    requestAnimationFrame(fn) { rafQueue.push(fn); return rafQueue.length; },
    cancelAnimationFrame() { /* done 闸门兜底 */ },
    getComputedStyle(el) {
      const g = (el === dom.view) ? { maxHeight: '640px' } : {};
      return {
        paddingTop: '8', paddingBottom: '8', paddingLeft: '8', paddingRight: '8',
        maxHeight: '640px', ...g,
      };
    },
    matchMedia: () => ({ matches: false }),
    console, setTimeout: undefined, clearTimeout: undefined,
    setInterval: undefined, clearInterval: undefined,
    performance: { now: () => now },
  };
  sandbox.setTimeout = (fn, ms) => { const id = timerSeq++; timers.set(id, { fn, at: now + (ms || 0) }); return id; };
  sandbox.clearTimeout = (id) => { timers.delete(id); };
  sandbox.setInterval = () => { throw new Error('vm 沙箱不允许 setInterval'); };
  sandbox.clearInterval = () => {};

  sandbox.window = sandbox;
  sandbox.self = sandbox;
  vm_run(code, sandbox);
  /** 步进 1 帧（16.7ms）：推时间 → 跑到期定时器 → 跑一轮 rAF */
  function tick(step = 16.7) {
    now += step;
    for (const [id, t] of [...timers]) {
      if (t.at <= now) { timers.delete(id); t.fn(); }
    }
    const q = rafQueue.splice(0, rafQueue.length);
    q.forEach((fn) => fn());
  }
  function ticks(n) { for (let i = 0; i < n; i++) tick(); }
  return { dom, handlers, sent, tick, ticks, getNow: () => now };
}
function vm_run(code, sandbox) {
  const vm = require('node:vm');
  vm.runInNewContext(code, sandbox, { filename: 'dist/renderer/tray-menu.html#inline', timeout: 5000 });
}

/** 代表性 init 载荷（与 tray-height-pin 同款；含全部段位成员） */
function representativePayload() {
  return {
    items: [
      { label: '显示/隐藏', type: 'normal', checked: false, hasSubmenu: false, action: 'act_0' },
      { label: '检查更新', type: 'normal', checked: false, hasSubmenu: false, action: 'act_1' },
      { label: '语言 / Language', type: 'normal', checked: false, hasSubmenu: true, children: [
        { label: '中文', type: 'radio', checked: true, hasSubmenu: false },
        { label: 'English', type: 'radio', checked: false, hasSubmenu: false },
      ] },
      { label: '隐藏模式', type: 'normal', checked: false, hasSubmenu: true, children: [
        { label: '桌宠（实验）', type: 'radio', checked: true, hasSubmenu: false },
        { label: '贴边', type: 'radio', checked: false, hasSubmenu: false },
      ] },
      { label: '点击桌宠时唤出面板', type: 'checkbox', checked: true, hasSubmenu: false, action: 'act_2' },
      { label: '桌宠大小', type: 'normal', checked: false, hasSubmenu: true, children: [
        { label: '标准（1×）', type: 'radio', checked: true, hasSubmenu: false },
      ] },
      { label: '桌宠形象', type: 'normal', checked: false, hasSubmenu: true, children: [
        { label: 'hiyori', type: 'radio', checked: true, hasSubmenu: false },
      ] },
      { type: 'theme', label: '主题色…' },
      { type: 'background-pattern', label: '背景图案…' },
      { type: 'slider', kind: 'pinned', label: '固定透明度…' },
      { type: 'slider', kind: 'passthrough', label: '穿透透明度…' },
      { label: '自动隐藏倒计时', type: 'normal', checked: false, hasSubmenu: true, children: [
        { label: '30 秒', type: 'radio', checked: false, hasSubmenu: false },
        { label: '1 分钟', type: 'radio', checked: true, hasSubmenu: false },
      ] },
      { label: '历史上限', type: 'normal', checked: false, hasSubmenu: true, children: [
        { label: '200 条', type: 'radio', checked: true, hasSubmenu: false },
      ] },
      { label: '自动打标签', type: 'normal', checked: false, hasSubmenu: true, children: [
        { label: '开启', type: 'radio', checked: true, hasSubmenu: false },
      ] },
      { label: '关于 ClipSense', type: 'normal', checked: false, hasSubmenu: false, action: 'act_3' },
      { label: '固定窗口', type: 'checkbox', checked: false, hasSubmenu: false, action: 'act_4' },
      { label: '退出', type: 'normal', checked: false, hasSubmenu: false, action: 'act_5' },
    ],
    pinned: 0.6,
    passthrough: 0.5,
    themeColor: null,
    themePresets: [{ name: '默认紫', hex: '#6c5ce7' }],
    backgroundPattern: { patternId: 'none', density: 'sparse', strength: 'low', colorMode: 'follow-accent' },
  };
}

/** 稳态几何台账（与 tray-height-pin 同款口径） */
function setSteadyMenu(dom) {
  // 菜单层稳态：view 128 / seg 56 / card 198（窗口 213）
  dom.setGeom(dom.view, { y: 14, height: 128 });
  dom.setGeom(dom.seg, { y: 142, height: 56 });
  dom.setGeom(dom.card, { y: 8, height: 198 });
}
function setSteadyWindow(dom) {
  // 界面层稳态：view 571 / seg 56 / card 641（窗口 656）
  dom.setGeom(dom.view, { y: 14, height: 571 });
  dom.setGeom(dom.seg, { y: 585, height: 56 });
  dom.setGeom(dom.card, { y: 8, height: 641 });
}

/**
 * 核心用例工具：界面层稳态下触发一次完整生命周期（init 渲染 → select('menu') 等价的
 * 全 measure 链），断言该周期内 resize 恰 1 条。
 * select 在 vm 里不可直接调用（段条按钮是桩元素）；真实链路等价物 = init 渲染
 * （render() → select('menu') → measure()），几何台账在 init 前设为目标层稳态，
 * 模拟「当前窗口已在目标层尺寸，渲染层重渲染同层」——此时 predict 与补测若不相等
 * （闪烁根因形态），measure 会发出第 2 条（不同高度），断言立刻红。
 */
function lifecycleResizeCount(ctx) {
  ctx.sent.length = 0;
  const pump = mainProcGeomPump(ctx);
  let thrown = null;
  try {
    ctx.handlers['tray-menu:init'](null, representativePayload());
    for (let i = 0; i < 45; i++) { ctx.tick(); pump(); } // rAF 首测 + 120ms + 400ms 补测全过期
  } catch (e) { thrown = e; }
  assert.ok(!thrown, `vm 生命周期抛错: ${thrown && thrown.stack}`);
  return ctx.sent.filter((s) => s[0] === 'tray-menu:resize');
}

/**
 * 真实主进程同构几何泵：渲染层每发一条 resize，主进程 clamp 后 setBounds
 * → 视口变化 → body(100vh)+card(flex/上限) 重排。桩内等价 = 更新台账：
 *   card.height = clamp(sentH) − bodyPad(16)；view.height = card − chrome(70 实测层常数，
 *   = cardPad 12 + border 2 + seg 51 + seg margin-top 4，temp/flicker-unbound.json 实证
 *   菜单 198−128 与界面 641−571 同为 70)。
 * 没有这个泵，补测发生时台账仍是「上一窗口态」，vm 会算出真实链路不存在的第 2 值
 * （假阳性，2026-11-30 实证 [214,657]）。
 */
const VM_BODY_PAD = 16;
const VM_CHROME = 70;   // card − view 实测层常数（temp/flicker-unbound.json：198−128=641−571=70）
const VM_CARD_MAX = 640; // .card max-height
function clampH(h) { return Math.max(160, Math.min(660, Math.round(h))); }
function mainProcGeomPump(ctx) {
  const resizes = () => ctx.sent.filter((s) => s[0] === 'tray-menu:resize');
  let applied = null;
  const before = resizes().length;
  return function pump() {
    const rs = resizes();
    if (rs.length > before) {
      const last = rs[rs.length - 1][1].height;
      if (applied !== clampH(last)) {
        applied = clampH(last);
        // 布局铁律（2026-11-30 变体 A/B 实证后修正）：card 高不是「窗口裁到的可用高」，
        // 而是 **min(内容自然高 + chrome, max-height)** —— 窗口小于内容时 card 溢出被裁，
        // 但 card.offsetHeight 仍是内容高（补测口径 = cardH + padY）。
        // view 高 = card − chrome（真 chrome=70，层常数；变体改「预测用 chromeH」
        // 不改真布局，释放后 flex 塌陷差 = 双发根因，本泵必须如实建模才能抓到）。
        const contentH = ctx.dom.view.children.reduce((acc, c) => acc + c.getBoundingClientRect().height, 0);
        const cardH = Math.min(contentH + VM_CHROME, VM_CARD_MAX);
        ctx.dom.setGeom(ctx.dom.card, { y: 8, height: cardH });
        ctx.dom.setGeom(ctx.dom.view, { y: 14, height: cardH - VM_CHROME });
        ctx.dom.setGeom(ctx.dom.seg, { y: 8 + cardH - 56, height: 56 });
      }
    }
  };
}

describe('切层 resize 单发运行时锁（vm 真跑 dist 渲染层）', () => {
  test('FLK-1：菜单层完整 measure 生命周期（rAF+120ms+400ms）恰发 1 条 resize', () => {
    const ctx = loadSandbox();
    setSteadyMenu(ctx.dom);
    const resizes = lifecycleResizeCount(ctx);
    const hs = resizes.map((r) => r[1].height);
    assert.ok(resizes.length >= 1, '未发出任何 resize（沙箱链路自检失败）');
    assert.equal(new Set(hs).size, 1,
      `同一生命周期内 resize 高度必须唯一（预测值==补测值）：实测 ${JSON.stringify(hs)} —— 出现双值即小M「窗口两次调整闪烁」回归`);
    assert.ok(resizes.length <= 1,
      `同一生命周期内 resize 必须恰 1 条（去抖吞补测）：实测 ${resizes.length} 条 ${JSON.stringify(hs)}`);
  });

  test('FLK-2：界面层完整生命周期恰发 1 条（历史双发 [660,656] 回归锁）', () => {
    const ctx = loadSandbox();
    setSteadyWindow(ctx.dom);
    const resizes = lifecycleResizeCount(ctx);
    const hs = resizes.map((r) => r[1].height);
    assert.ok(resizes.length >= 1, '未发出任何 resize（沙箱链路自检失败）');
    assert.equal(new Set(hs).size, 1,
      `界面层历史闪烁形态 = 切层发预测高 + 400ms 补测发真实高（如 [660,656]）。实测 ${JSON.stringify(hs)}`);
    assert.ok(resizes.length <= 1,
      `界面层完整生命周期 resize 必须恰 1 条：实测 ${resizes.length} 条`);
  });

  test('FLK-3：viewMax 公式必须由「card 实时 − view 实时」派生（含 seg margin，防逐项列举漏项回归）', () => {
    // flicker-4px-source.json 实证：逐项列举 card padding/border + seg 高的公式漏了
    // .tm-seg margin-top 4px → 预测终高 660 ≠ 补测终高 656 = 双发。锁差值口径。
    for (const [label, file] of [['src', SRC_HTML], ['dist', DIST_HTML]]) {
      const code = extractInlineScript(fs.readFileSync(file, 'utf8'));
      const start = code.indexOf('function tweenViewHeight');
      const block = code.slice(start, start + 3200);
      assert.match(block, /card\.getBoundingClientRect\(\)\.height\s*-\s*view\.getBoundingClientRect\(\)\.height/,
        `[${label}] viewMax 的 chrome 必须用「card 实时高 − view 实时高」差值量出（逐项列举公式已实证漏 seg margin-top 4px = 闪烁根因）`);
      assert.doesNotMatch(block, /cardChrome\s*=|segH\s*=/,
        `[${label}] 禁止恢复逐项列举（cardChrome/segH 局部变量 = 4px 漏项形态回归）`);
    }
  });

  test('FLK-5：菜单→界面切层完整生命周期恰发 1 条（触顶层预测路径，真实闪烁形态）', () => {
    // 真实闪烁只发生在「内容自然高 > viewMax 触顶」的层（界面层 662 > 570）——
    // 菜单层内容 128 << 570，viewMax 公式对它透明（数学事实，变体 A/B 实证）。
    // 本场景驱动真实切层路径：段条按钮 click → select('window') → tween/measure 生命周期。
    const ctx = loadSandbox();
    setSteadyMenu(ctx.dom);
    const pump = mainProcGeomPump(ctx);
    ctx.handlers['tray-menu:init'](null, representativePayload());
    for (let i = 0; i < 45; i++) { ctx.tick(); pump(); }
    ctx.sent.length = 0;
    // 找到「界面」段条按钮（buildSegBar 用 createElement('button') + textContent=label）
    const segKids = ctx.dom.seg.children;
    const winBtn = segKids.find((b) => (b.textContent || '') === '界面');
    assert.ok(winBtn, `段条里没有「界面」按钮：${segKids.map((b) => b.textContent)}`);
    winBtn.click();
    for (let i = 0; i < 45; i++) { ctx.tick(); pump(); }
    const hs = ctx.sent.filter((s) => s[0] === 'tray-menu:resize').map((r) => r[1].height);
    assert.ok(hs.length >= 1, '切层未发 resize（沙箱链路自检失败）');
    assert.equal(new Set(hs).size, 1,
      `触顶层切层历史闪烁形态 = 预测高 + 补测高双发（如 [660,656]）。实测 ${JSON.stringify(hs)}`);
    assert.equal(hs.length, 1,
      `触顶层切层完整生命周期 resize 必须恰 1 条：实测 ${hs.length} 条 ${JSON.stringify(hs)}`);
  });

  test('FLK-4：双轮 init（隐藏态重新弹出）每轮各恰 1 条 + 高度一致', () => {
    const ctx = loadSandbox();
    setSteadyMenu(ctx.dom);
    const pump = mainProcGeomPump(ctx);
    ctx.handlers['tray-menu:init'](null, representativePayload());
    for (let i = 0; i < 45; i++) { ctx.tick(); pump(); }
    const round1 = ctx.sent.filter((s) => s[0] === 'tray-menu:resize').map((r) => r[1].height);
    ctx.sent.length = 0;
    ctx.handlers['tray-menu:init'](null, representativePayload());
    for (let i = 0; i < 45; i++) { ctx.tick(); pump(); }
    const round2 = ctx.sent.filter((s) => s[0] === 'tray-menu:resize').map((r) => r[1].height);
    assert.equal(new Set(round1).size, 1, `第一轮高度唯一：${JSON.stringify(round1)}`);
    assert.equal(new Set(round2).size, 1, `第二轮高度唯一：${JSON.stringify(round2)}`);
    // 隐藏态 render() 重置哨兵 → 每轮必须首发（不许 0 条）
    assert.ok(round1.length >= 1, '第一轮未发 resize（隐藏态首发被吞 = 第二次永不弹出回归）');
    assert.ok(round2.length >= 1, '第二轮未发 resize（隐藏态首发被吞 = 第二次永不弹出回归）');
  });
});
