'use strict';
/** 契约：托盘菜单批次三·核心交互（2026-12-02 小M）
 *
 * 背景：批次二修完下钻返回栈 / forceShow / 调试项分组后，主会话审计出渲染层
 * （src/renderer/tray-menu.html）一批交互缺陷，交核心交互子代理修复。主进程
 * （src/main/index.ts）由另一子代理并行开发，两侧按协议对接，字段名/通道名一字不差：
 *   P-1 序列化节点可带 dependsOn（string，控制它的勾选框 label）/ disabled / danger（boolean）；
 *   P-2 tray-menu:state-patch → Array<{ label, checked }>：按 label 改 model 并同步已渲染行；
 *   P-4 带 confirm 的 checkbox/radio：关闭方向（新选中态 false / radio / 命令项）确认后才回传
 *       (action, 新选中态, true)；checkbox 开启方向不弹确认，带令牌直接回传并保持打开（F1）。
 *
 * 契约：
 * B3-B  存量开关就地确认·方向契约（2026-12-02 收尾 F1）：带 confirm 的勾选项关闭方向首次点击
 *       不回传、不本地翻转；确认后回传 (action, 新选中态, true) 并发 close；取消恢复原行、零
 *       action。checkbox 开启方向不弹确认、带令牌直传且 keepOpen 不关窗；同一次打开内先开启
 *       再关闭必须弹确认。普通命令项仍回传 undefined。
 * B3-E  依赖置灰：node.disabled 或 dependsOn 的控制勾选框未勾选 → 行加 disabled、点击无效、
 *       title「需先开启「X」」；控制者取消勾选后子行置灰，重新勾选恢复。带 dependsOn 的行以
 *       控制者实时勾选态为准——主进程同带的 disabled 只是打开时的快照，不得永久锁死。
 * B3-P2 applyStatePatch：按 label 更新 model 节点 checked（含嵌套 children），已渲染行同步
 *       勾标与行底色；监听 tray-menu:state-patch；依赖行随控制者重算。
 * B3-N  关窗竞态：requestClose 的 120ms 定时器可被新一次 render 取消，回调内复查 closing。
 * B3-H  段条 mouseleave 250ms 回弹到锁定层（不再把预览层升格为锁定层）。
 * B3-S  静态守卫：X0 去「完成」按钮 / K 勾选行悬停 / M3 危险色钩子 / E 置灰样式 / N、P-2 接线。
 *
 * 红检：修复前副本可用 TRAY_MENU_HTML=<路径> 指向；各行为用例在修复前代码上应失败
 *（回退守卫用例除外，已在用例名注明「不回归」）。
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

// ---- 最小 DOM 桩（与 tray-design-fixes.contract.test.js 同构，直接读 src 不依赖 dist）----
// 三处增强：① className 与 classList 联动（源码里「row.className = …」与 classList.toggle 混用）；
// ② 单类名选择器真正遍历子节点——row.querySelector('.mark') 要拿到真实勾标节点，
//    才能断言「补丁后勾标同步 / 取消确认后勾标还原」；其余选择器懒建兜底（picker 的 innerHTML 桩）。
// ③ children 仿真 HTMLCollection：只有 length / 下标，没有数组方法——真实 DOM 的 el.children
//    没有 forEach，源码若直接 .children.forEach 会抛，数组桩会把这个错误吞掉（实际踩过）。
function mkEl(tag) {
  const listeners = {};
  const kids = [];
  const queried = {};
  const classes = new Set();
  let html = '';
  const collection = function () {
    const o = { length: kids.length };
    for (let i = 0; i < kids.length; i++) o[i] = kids[i];
    return o;
  };
  const el = {
    tagName: tag || 'div', parentNode: null, dataset: {}, value: '', title: '', textContent: '',
    options: [], type: '', checked: false, disabled: false, open: false,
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
    scrollTo() {}, focus() {},
    getBoundingClientRect() { return { height: 100, width: 300, top: 0, left: 0 }; },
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
    setAttribute(k, v) { el[k] = v; }, getAttribute(k) { return el[k] ?? null; },
    addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); },
    removeEventListener() {},
    dispatch(t, evt) { for (const fn of (listeners[t] || []).slice()) fn(evt || { stopPropagation() {} }); },
    _listeners: listeners,
  };
  return el;
}

// 受控时钟：关窗 120ms / 悬停预览 300ms / 回弹 250ms 全部进虚拟队列，按到期顺序执行。
function makeClock() {
  let now = 0, seq = 0;
  const timers = new Map();
  const clock = {
    // 模拟「回调已出队、clearTimeout 晚到」的竞态：置真后 clearTimeout 不再撤销定时器
    ignoreClear: false,
    setTimeout(fn, ms) { const id = ++seq; timers.set(id, { at: now + (Number(ms) || 0), fn }); return id; },
    clearTimeout(id) { if (!clock.ignoreClear) timers.delete(id); },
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
  return clock;
}

function loadTray() {
  const clock = makeClock();
  const sent = [];
  const listeners = {};
  const docQueries = {};
  const els = { card: mkEl('div'), view: mkEl('div'), seg: mkEl('div') };
  const doc = {
    documentElement: mkEl('html'),
    body: mkEl('body'),
    getElementById: (id) => els[id],
    createElement: (tag) => mkEl(tag),
    addEventListener(t, fn) { (listeners['doc:' + t] = listeners['doc:' + t] || []).push(fn); },
    querySelector: (sel) => { if (!docQueries[sel]) docQueries[sel] = mkEl('div'); return docQueries[sel]; },
  };
  const fakeRequire = (n) => n === 'electron'
    ? {
      ipcRenderer: {
        on(ch, fn) { (listeners[ch] = listeners[ch] || []).push(fn); },
        send(ch, ...args) { sent.push([ch, ...args]); },
        invoke: () => Promise.resolve(null),
      },
    }
    : require(n);
  const api = new Function('require', 'document', 'getComputedStyle', 'requestAnimationFrame', 'window',
    'setTimeout', 'clearTimeout',
    SCRIPT + '\n;return {render, select, renderNode, view, seg, footEl, nodesHaveSettings, requestClose,' +
    // applyStatePatch 为本批次新增；红检指向修复前副本时不存在，用 typeof 守卫让其余用例各跑各的
    ' applyStatePatch: typeof applyStatePatch === \'function\' ? applyStatePatch : null,' +
    ' model: () => model, pinned: () => pinnedKey, preview: () => previewKey, isClosing: () => closing};'
  )(fakeRequire, doc, () => ({ maxHeight: '640px', paddingTop: '8', paddingBottom: '8' }),
    (fn) => fn(), { matchMedia: () => ({ matches: false }) }, clock.setTimeout, clock.clearTimeout);
  return { api, sent, listeners, els, clock };
}

// ---- 载荷与取行工具 ----
// 未归组的标签落「更多」层（__rest__），这里借它承载各类节点；带 hasSubmenu 的父项点开即下钻层。
function basePayload() {
  return {
    items: [
      { label: '显示/隐藏', action: 'act_toggle' },
      { label: '主题色…', type: 'theme' },
    ],
    pinned: 0.6, passthrough: 0.5, themeColor: null,
  };
}
const kidsOf = (el) => Array.from(el.children || []);
const rowByLabel = (view, label) => kidsOf(view).find((c) => c._menuNode && c._menuNode.label === label);
const actions = (sent) => sent.filter((c) => c[0] === 'tray-menu:action');
const closes = (sent) => sent.filter((c) => c[0] === 'tray-menu:close');
const click = (el) => el.dispatch('click');
const esc = (h) => { for (const fn of (h.listeners['doc:keydown'] || [])) fn({ key: 'Escape' }); };
const segButtonByText = (seg, text) => kidsOf(seg).find((b) => b.children[1] && b.children[1].textContent === text);
const confirmButtons = (row) => row.children[0].children[2].children;

// 控制者 + 依赖项放进同一下钻层（对应「自动打标签」子菜单的真实形态）
function depPayload(mainChecked) {
  return {
    label: 'ZZ 功能组', hasSubmenu: true, children: [
      { label: '主开关', type: 'checkbox', checked: mainChecked, keepOpen: true, action: 'm1' },
      { label: '子功能', type: 'checkbox', checked: false, keepOpen: true, action: 's1', dependsOn: '主开关' },
    ],
  };
}
// 渲染并下钻进「ZZ 功能组」
function drill(h, mainChecked) {
  const p = basePayload();
  p.items.push(depPayload(mainChecked));
  h.api.render(p);
  h.api.select('__rest__', true);
  click(rowByLabel(h.api.view, 'ZZ 功能组'));
}
// 整文件「不得出现 / 必须出现」类守卫：用 ok(test) 而非 doesNotMatch / match——
// 失败时不必把整份 HTML 打进报告
const absent = (re, msg) => assert.ok(!re.test(HTML), msg + '（命中 ' + re + '）');
const present = (re, msg) => assert.ok(re.test(HTML), msg + '（未命中 ' + re + '）');

describe('B3-B 存量开关就地确认·方向契约：开启直传不弹 / 关闭先确认（P-4 + F1）', () => {
  const CONFIRM = { title: '关闭该开关？', message: '关闭后相关功能停用。', okText: '确认关闭', cancelText: '取消' };
  // layer='menu' 用于 system 归类的标签（如「清空历史」：2026-12-01 起并入菜单层 front）
  function loadWith(node, layer) {
    const h = loadTray();
    const p = basePayload();
    p.items.push(node);
    h.api.render(p);
    h.api.select(layer || '__rest__', true);
    return h;
  }

  test('开启方向（未勾选 → 勾选）不弹确认且不关窗：带令牌直接回传 (action, true, true) 并本地翻转', () => {
    const node = { label: '危险开关', type: 'checkbox', checked: false, keepOpen: true, action: 'c1', confirm: CONFIRM };
    const { api, sent, clock } = loadWith(node);
    const row = rowByLabel(api.view, '危险开关');
    assert.ok(row, '「更多」层应渲染出带 confirm 的勾选行');

    click(row);
    assert.deepStrictEqual(actions(sent), [['tray-menu:action', 'c1', true, true]],
      '开启方向不弹确认：直接回传新选中态 true + 确认令牌（须过主进程 _trayConfirmActions 兜底闸）');
    assert.strictEqual(row.classList.contains('confirming'), false, '开启方向不得展开确认条');
    assert.strictEqual(node.checked, true, '开启方向应就地翻转选中态');
    assert.strictEqual(row.classList.contains('checked'), true, '行底色同步为已选');
    clock.advance(500);
    assert.strictEqual(closes(sent).length, 0, 'keepOpen：开启方向点完不关窗');
  });

  test('同一次打开内先开启再关闭必须弹确认：第二次点击（关闭方向）展开就地确认，确认才回传 false', () => {
    const node = { label: '危险开关', type: 'checkbox', checked: false, keepOpen: true, action: 'c3', confirm: CONFIRM };
    const { api, sent, clock } = loadWith(node);
    const row = rowByLabel(api.view, '危险开关');

    click(row); // 第一次：开启方向，不弹确认
    assert.deepStrictEqual(actions(sent), [['tray-menu:action', 'c3', true, true]], '第一次点击直接开启');
    assert.strictEqual(node.checked, true);

    click(row); // 第二次：关闭方向，必须弹确认（数据会清，不得无确认直传）
    assert.ok(row.classList.contains('confirming'), '同一次打开内关→开→关，关闭方向必须弹就地确认');
    assert.strictEqual(actions(sent).length, 1, '确认前不得再回传 action（语义标签数据不清）');
    assert.strictEqual(node.checked, true, '确认前不得本地翻转回 false');
    confirmButtons(row)[1].dispatch('click'); // 确认关闭
    assert.deepStrictEqual(actions(sent),
      [['tray-menu:action', 'c3', true, true], ['tray-menu:action', 'c3', false, true]],
      '确认后回传新选中态 false + 令牌');
    clock.advance(130);
    assert.strictEqual(closes(sent).length, 1, '确认关闭后关窗');
  });

  test('已勾选 checkbox：取消恢复原行且零 action；再点并确认回传 (action, false, true)', () => {
    const node = { label: '危险开关', type: 'checkbox', checked: true, keepOpen: true, action: 'c2', confirm: CONFIRM };
    const { api, sent, clock } = loadWith(node);
    const row = rowByLabel(api.view, '危险开关');

    click(row);
    confirmButtons(row)[0].dispatch('click'); // 取消
    assert.strictEqual(actions(sent).length, 0, '取消不得回传 action');
    assert.strictEqual(row.classList.contains('confirming'), false, '取消应收起确认条');
    assert.strictEqual(row.querySelector('.mark').className, 'mark checkbox on', '取消应恢复原行的勾标');
    assert.strictEqual(node.checked, true, '取消后选中态不变');
    clock.advance(500);
    assert.strictEqual(closes(sent).length, 0, '取消不关窗');

    click(row);
    confirmButtons(row)[1].dispatch('click'); // 确认
    assert.deepStrictEqual(actions(sent), [['tray-menu:action', 'c2', false, true]], '已勾选 → 确认回传 false');
    clock.advance(130);
    assert.strictEqual(closes(sent).length, 1, '确认后应关窗');
  });

  test('radio 带 confirm：确认后回传 (action, true, true)', () => {
    const node = { label: '危险单选', type: 'radio', checked: false, keepOpen: true, action: 'r1', confirm: CONFIRM };
    const { api, sent } = loadWith(node);
    const row = rowByLabel(api.view, '危险单选');
    click(row);
    assert.strictEqual(actions(sent).length, 0, '首次点击不得回传 action');
    assert.strictEqual(node.checked, false, '确认前不得本地选中');
    confirmButtons(row)[1].dispatch('click');
    assert.deepStrictEqual(actions(sent), [['tray-menu:action', 'r1', true, true]]);
  });

  test('普通命令项（清空历史）确认仍回传 undefined + 令牌（行为不变，不回归）', () => {
    const node = { label: '清空历史', action: 'act_clear',
      confirm: { title: '清空全部历史？', message: '不可撤销。', okText: '确认清空', cancelText: '取消' } };
    const { api, sent } = loadWith(node, 'menu');
    click(rowByLabel(api.view, '清空历史'));
    assert.strictEqual(actions(sent).length, 0, '首次点击不得清空历史');
    confirmButtons(rowByLabel(api.view, '清空历史'))[1].dispatch('click');
    assert.deepStrictEqual(actions(sent), [['tray-menu:action', 'act_clear', undefined, true]]);
  });
});

describe('B3-E 依赖置灰：控制开关未开时子行不可点', () => {
  test('控制者取消勾选 → 子行加 disabled + title，点击无效；重新勾选 → 恢复可点', () => {
    const h = loadTray();
    drill(h, true);
    const main = rowByLabel(h.api.view, '主开关');
    const sub = rowByLabel(h.api.view, '子功能');
    assert.ok(main && sub, '下钻层应渲染出控制者与依赖行');
    assert.strictEqual(sub.classList.contains('disabled'), false, '控制者已勾选：子行初始可点');

    click(main); // 取消勾选控制者
    assert.deepStrictEqual(actions(h.sent).slice(-1), [['tray-menu:action', 'm1', false]]);
    assert.strictEqual(sub.classList.contains('disabled'), true, '控制者取消勾选后子行应置灰');
    assert.strictEqual(sub.title, '需先开启「主开关」', 'title 应点名要先开启的开关');

    const before = actions(h.sent).length;
    click(sub);
    assert.strictEqual(actions(h.sent).length, before, '置灰行点击不得回传 action');
    assert.strictEqual(sub._menuNode.checked, false, '置灰行点击不得本地翻转');

    click(main); // 重新勾选控制者
    assert.strictEqual(sub.classList.contains('disabled'), false, '重新勾选控制者后子行恢复');
    assert.strictEqual(sub.title, '', '恢复后不再提示');
    click(sub);
    assert.deepStrictEqual(actions(h.sent).slice(-1), [['tray-menu:action', 's1', true]], '恢复后子行可点');
  });

  test('控制者初始未勾选：下钻层渲染即置灰；勾上控制者后恢复', () => {
    const h = loadTray();
    drill(h, false);
    const sub = rowByLabel(h.api.view, '子功能');
    assert.strictEqual(sub.classList.contains('disabled'), true, '渲染即置灰（不等点击）');
    assert.strictEqual(sub.title, '需先开启「主开关」');
    click(sub);
    assert.strictEqual(actions(h.sent).length, 0, '置灰行点击无效');
    click(rowByLabel(h.api.view, '主开关'));
    assert.strictEqual(sub.classList.contains('disabled'), false, '勾上控制者后恢复');
  });

  test('node.disabled 为真：恒置灰、点击无效；无 dependsOn 时不写 title', () => {
    const h = loadTray();
    const node = { label: '停用项', type: 'checkbox', checked: false, keepOpen: true, action: 'd1', disabled: true };
    const p = basePayload();
    p.items.push(node);
    h.api.render(p);
    h.api.select('__rest__', true);
    const row = rowByLabel(h.api.view, '停用项');
    assert.strictEqual(row.classList.contains('disabled'), true, 'disabled 节点应置灰');
    assert.strictEqual(row.title, '', '无 dependsOn 时不写「需先开启」提示');
    click(row);
    assert.strictEqual(actions(h.sent).length, 0, '置灰行点击无效');
    assert.strictEqual(node.checked, false, '不得本地翻转');
  });

  test('置灰的父项（带子菜单）不可下钻', () => {
    const h = loadTray();
    const p = basePayload();
    p.items.push({ label: 'ZZ 锁定组', hasSubmenu: true, disabled: true, children: [
      { label: '组内项', type: 'checkbox', checked: false, keepOpen: true, action: 'g1' },
    ] });
    h.api.render(p);
    h.api.select('__rest__', true);
    click(rowByLabel(h.api.view, 'ZZ 锁定组'));
    assert.strictEqual(rowByLabel(h.api.view, '组内项'), undefined, '置灰父项点击不得下钻');
    assert.strictEqual(h.api.pinned(), '__rest__', '仍停在原层');
  });

  test('控制者先在本层按 label 找：另一层的同名已勾选开关不生效', () => {
    const h = loadTray();
    const p = basePayload();
    p.items.push(depPayload(false)); // 本层控制者未勾选
    p.items.push({ label: 'ZZ 别的组', hasSubmenu: true, children: [
      { label: '主开关', type: 'checkbox', checked: true, keepOpen: true, action: 'm2' }, // 同名、已勾选，但在别的层
    ] });
    h.api.render(p);
    h.api.select('__rest__', true);
    click(rowByLabel(h.api.view, 'ZZ 功能组'));
    const sub = rowByLabel(h.api.view, '子功能');
    assert.strictEqual(sub.classList.contains('disabled'), true, '本层控制者未勾选 → 置灰，不得借用别层同名开关');
  });

  // 主进程真实下发形态（_serializeTrayTemplate）：dependsOn 与「打开那一刻」的快照 disabled 同带
  test('dependsOn + 快照 disabled:true：勾上控制者后子行必须恢复可点（快照不得永久锁死）', () => {
    const h = loadTray();
    const p = basePayload();
    p.items.push({ label: 'ZZ 功能组', hasSubmenu: true, children: [
      { label: '总开关', type: 'checkbox', checked: false, keepOpen: true, action: 't1' },
      { label: '标签项', type: 'checkbox', checked: true, keepOpen: true, action: 'g1', dependsOn: '总开关', disabled: true },
    ] });
    h.api.render(p);
    h.api.select('__rest__', true);
    click(rowByLabel(h.api.view, 'ZZ 功能组'));
    const tag = rowByLabel(h.api.view, '标签项');
    assert.strictEqual(tag.classList.contains('disabled'), true, '打开时控制者关着：渲染即置灰');

    click(rowByLabel(h.api.view, '总开关')); // 本次打开中把控制者勾上
    assert.strictEqual(tag.classList.contains('disabled'), false,
      '以控制者实时勾选态为准；disabled 只是打开时的快照，不得把子行永久锁死');
    click(tag);
    assert.deepStrictEqual(actions(h.sent).slice(-1), [['tray-menu:action', 'g1', false]], '恢复后可点');
  });

  test('dependsOn 指向不存在的开关：不置灰、仍可点（宽松策略，不回归）', () => {
    const h = loadTray();
    const p = basePayload();
    p.items.push({ label: '孤儿项', type: 'checkbox', checked: false, keepOpen: true, action: 'o1', dependsOn: '不存在的开关' });
    h.api.render(p);
    h.api.select('__rest__', true);
    const row = rowByLabel(h.api.view, '孤儿项');
    assert.strictEqual(row.classList.contains('disabled'), false);
    assert.strictEqual(row.title, '');
    click(row);
    assert.deepStrictEqual(actions(h.sent), [['tray-menu:action', 'o1', true]]);
  });
});

describe('B3-P2 applyStatePatch：主进程纠正勾选态（P-2）', () => {
  function loadWithSwitch() {
    const h = loadTray();
    const p = basePayload();
    p.items.push({ label: '开关X', type: 'checkbox', checked: false, keepOpen: true, action: 'x1' });
    h.api.render(p);
    h.api.select('__rest__', true);
    return h;
  }

  test('更新 model 节点与已渲染行：勾标 + 行底色同步', () => {
    const h = loadWithSwitch();
    const row = rowByLabel(h.api.view, '开关X');
    const node = row._menuNode;
    assert.strictEqual(typeof h.api.applyStatePatch, 'function', '应有 applyStatePatch');
    assert.strictEqual(row.classList.contains('checked'), false);

    h.api.applyStatePatch([{ label: '开关X', checked: true }]);
    assert.strictEqual(node.checked, true, 'model 节点应更新');
    assert.strictEqual(row.classList.contains('checked'), true, '已渲染行底色同步');
    assert.strictEqual(row.querySelector('.mark').className, 'mark checkbox on', '勾标同步');

    h.api.applyStatePatch([{ label: '开关X', checked: false }]);
    assert.strictEqual(node.checked, false);
    assert.strictEqual(row.classList.contains('checked'), false);
    assert.strictEqual(row.querySelector('.mark').className, 'mark checkbox', '勾标同步回未选');
    assert.strictEqual(actions(h.sent).length, 0, '补丁只纠正显示，不回传 action');
  });

  test('监听 tray-menu:state-patch：嵌套子菜单里的节点按 label 命中，未渲染层只改 model', () => {
    const h = loadTray();
    const p = basePayload();
    p.items.push({ label: '固定窗口', type: 'checkbox', checked: false, action: 'pin' }); // TOP_LABELS → 菜单层
    p.items.push({ label: 'ZZ 嵌套组', hasSubmenu: true, children: [
      { label: '嵌套开关', type: 'checkbox', checked: false, keepOpen: true, action: 'n1' },
    ] });
    h.api.render(p);
    const handler = (h.listeners['tray-menu:state-patch'] || [])[0];
    assert.strictEqual(typeof handler, 'function', '应监听 tray-menu:state-patch（通道名一字不差）');

    handler(null, [{ label: '嵌套开关', checked: true }, { label: '固定窗口', checked: true }]);
    const byLabel = (l) => h.api.model().front.find((n) => n.label === l)
      || h.api.model().rest.find((n) => n.label === l);
    assert.strictEqual(byLabel('固定窗口').checked, true, '菜单层节点（front）被更新');
    const nested = byLabel('ZZ 嵌套组').children[0];
    assert.strictEqual(nested.checked, true, '嵌套 children 里的节点被更新');

    // 菜单层此刻正渲染着「固定窗口」行：已渲染行应同步勾标与底色
    const pinRow = rowByLabel(h.api.view, '固定窗口');
    assert.ok(pinRow.classList.contains('checked'), '已渲染行底色同步');
    assert.strictEqual(pinRow.querySelector('.mark').className, 'mark checkbox on', '已渲染行勾标同步');

    // 嵌套层尚未渲染：下钻后按更新后的 model 渲染
    h.api.select('__rest__', true);
    click(rowByLabel(h.api.view, 'ZZ 嵌套组'));
    const nestedRow = rowByLabel(h.api.view, '嵌套开关');
    assert.ok(nestedRow.classList.contains('checked'), '下钻后按纠正后的勾选态渲染');
    assert.strictEqual(nestedRow.querySelector('.mark').className, 'mark checkbox on');
  });

  test('控制者被补丁关掉 → 依赖行随之置灰；补丁打开 → 恢复', () => {
    const h = loadTray();
    drill(h, true);
    const sub = rowByLabel(h.api.view, '子功能');
    assert.strictEqual(sub.classList.contains('disabled'), false);

    h.api.applyStatePatch([{ label: '主开关', checked: false }]);
    assert.strictEqual(sub.classList.contains('disabled'), true, '依赖行随控制者重算');
    assert.strictEqual(sub.title, '需先开启「主开关」');
    h.api.applyStatePatch([{ label: '主开关', checked: true }]);
    assert.strictEqual(sub.classList.contains('disabled'), false, '控制者恢复后依赖行可点');
  });

  test('非法载荷不抛错：非数组 / 缺 label / 非对象项一律忽略', () => {
    const h = loadWithSwitch();
    const node = rowByLabel(h.api.view, '开关X')._menuNode;
    assert.doesNotThrow(() => {
      h.api.applyStatePatch(null);
      h.api.applyStatePatch('x');
      h.api.applyStatePatch([{ checked: true }, null, 7]);
    });
    assert.strictEqual(node.checked, false, '忽略的补丁不改任何状态');
  });
});

describe('B3-N 关窗竞态：Esc 后 120ms 内重开菜单不被旧 close 关掉', () => {
  test('Esc 关窗 → 立刻重开（render）：旧关窗定时器作废，不发 close', () => {
    const h = loadTray();
    h.api.render(basePayload());
    h.sent.length = 0;
    esc(h);
    assert.strictEqual(h.api.isClosing(), true, 'Esc 进入关窗流程');
    h.api.render(basePayload()); // 用户在 120ms 内再次点托盘：主进程下发新一次 tray-menu:init
    assert.strictEqual(h.api.isClosing(), false, '新一次 render 复位 closing');
    h.clock.advance(500);
    assert.strictEqual(closes(h.sent).length, 0, '旧关窗定时器不得把刚重开的菜单关掉');
  });

  test('回调已出队（clearTimeout 晚到）时复查 closing：仍不发 close', () => {
    const h = loadTray();
    h.api.render(basePayload());
    h.sent.length = 0;
    h.api.requestClose();
    h.clock.ignoreClear = true; // 模拟 render 的 clearTimeout 没拦住已出队的回调
    h.api.render(basePayload());
    h.clock.advance(500);
    assert.strictEqual(closes(h.sent).length, 0, '关窗回调须复查 closing，被复位则不发');
  });

  test('不重开时仍在 120ms 后发且只发一次 close（不回归）', () => {
    const h = loadTray();
    h.api.render(basePayload());
    h.sent.length = 0;
    h.api.requestClose();
    h.api.requestClose(); // 重复调用不重复排定时器
    h.clock.advance(119);
    assert.strictEqual(closes(h.sent).length, 0, '120ms 延时淡出后才发');
    h.clock.advance(1);
    assert.strictEqual(closes(h.sent).length, 1, '到点发一次');
    h.clock.advance(1000);
    assert.strictEqual(closes(h.sent).length, 1, '只发一次');
    assert.strictEqual(h.sent.some((c) => c[0] === 'tray-menu:resize'), false, '关窗流程不得回灌 resize');
  });
});

describe('B3-H 段条 mouseleave 回弹到锁定层', () => {
  test('悬停 300ms 出预览层 → 离开 250ms 回到锁定层（菜单层），不把预览层升格为锁定', () => {
    const h = loadTray();
    h.api.render(basePayload());
    assert.ok(rowByLabel(h.api.view, '显示/隐藏'), '起点：菜单层');
    const win = segButtonByText(h.els.seg, '界面');
    assert.ok(win, '段条应有「界面」段');

    win.dispatch('mouseenter');
    h.clock.advance(300);
    assert.strictEqual(h.api.preview(), 'window', '悬停 300ms 进入预览层');
    assert.strictEqual(h.api.pinned(), 'menu', '预览不锁定');
    assert.strictEqual(rowByLabel(h.api.view, '显示/隐藏'), undefined, '预览层已换成界面内容');

    win.dispatch('mouseleave');
    h.clock.advance(250);
    assert.strictEqual(h.api.preview(), null, '离开后预览态清空');
    assert.strictEqual(h.api.pinned(), 'menu', '不得把预览层升格为锁定层（回弹语义）');
    assert.ok(rowByLabel(h.api.view, '显示/隐藏'), '应回弹到锁定层（菜单层）');
  });

  test('预览后移入内容区仍升格锁定，离开段条后停在锁定层（不回归）', () => {
    const h = loadTray();
    h.api.render(basePayload());
    const win = segButtonByText(h.els.seg, '界面');
    win.dispatch('mouseenter');
    h.clock.advance(300);
    h.api.view.dispatch('mouseenter'); // 进入内容区：预览升格锁定
    assert.strictEqual(h.api.pinned(), 'window');
    win.dispatch('mouseleave');
    h.clock.advance(250);
    assert.strictEqual(h.api.pinned(), 'window', '升格后的锁定层不回弹');
    assert.strictEqual(rowByLabel(h.api.view, '显示/隐藏'), undefined, '仍停在界面层');
  });
});

describe('B3-S 静态守卫', () => {
  const fnBody = (sig) => {
    const i = HTML.indexOf(sig);
    assert.ok(i >= 0, '应有 ' + sig);
    return HTML.slice(i, HTML.indexOf('\n  }', i));
  };

  test('X0：去掉「完成」按钮——无 makeDoneButton / done-btn / done-bar，footEl 固定一行提示', () => {
    absent(/makeDoneButton/, '「完成」按钮工厂应删除（不符合菜单设计规范）');
    absent(/done-btn|done-bar/, '「完成」按钮样式应删除');
    const foot = fnBody('function footEl(');
    assert.match(foot, /'Esc 关闭 · 改动自动保存'/, '设置层提示文案');
    assert.match(foot, /'Esc 关闭'/, '纯命令层提示文案');
    assert.ok(!/button|makeDoneButton|appendChild/.test(foot), 'foot 不再创建任何控件（只建 foot 容器本身）');
    present(/\.foot\s*\{/, '.foot 样式保留');
    // 四处调用都传设置判定，不再传 showDone
    present(/footEl\(nodesHaveSettings\(subChildren\)\)/, '下钻层 foot 传设置判定');
    present(/footEl\(nodesHaveSettings\(model\.front\)\)/, '菜单层 foot 传设置判定');
    present(/footEl\(nodesHaveSettings\(model\.rest\)\)/, '更多层 foot 传设置判定');
    present(/footEl\(nodesHaveSettings\(children\)\)/, '分组层 foot 传设置判定');
  });

  test('K：勾选行悬停保留主题色浅底 + 以 --accent 调出的内描边', () => {
    const rule = HTML.match(/\.item\.checked:hover\s*\{([^}]*)\}/);
    assert.ok(rule, '应有 .item.checked:hover 规则');
    present(/\.item\.checked:hover\s*\{[^}]*background:\s*var\(--accent-soft\)/, '悬停时保留主题色浅底');
    absent(/\.item\.checked:hover\s*\{[^}]*var\(--hover\)/, '不得换成中性 hover 底');
    present(/\.item\.checked:hover\s*\{[^}]*box-shadow:\s*inset[^;]*color-mix\(in srgb,\s*var\(--accent\)/, '内描边由 --accent 调出');
  });

  test('M3：node.danger → 行加 class danger；标签色 var(--danger, #b8372a)', () => {
    present(/\.item\.danger \.label\s*\{[^}]*color:\s*var\(--danger,\s*#b8372a\)/, '危险色钩子带回退值');
    const h = loadTray();
    const p = basePayload();
    p.items.push({ label: '危险动作', type: 'normal', action: 'da1', danger: true });
    p.items.push({ label: '普通动作', type: 'normal', action: 'na1' });
    h.api.render(p);
    h.api.select('__rest__', true);
    assert.strictEqual(rowByLabel(h.api.view, '危险动作').classList.contains('danger'), true, 'danger 节点行加 class');
    assert.strictEqual(rowByLabel(h.api.view, '普通动作').classList.contains('danger'), false, '普通行不加');
    // 菜单层退出行同口径
    const e = loadTray();
    e.api.render({ items: [{ label: '退出', action: 'act_quit', danger: true }], pinned: 0.6, passthrough: 0.5 });
    const exitRow = kidsOf(e.api.view).find((c) => c._classes.has('item') && kidsOf(c).some((x) => x.textContent === '退出'));
    assert.ok(exitRow, '菜单层应渲染退出行');
    assert.strictEqual(exitRow.classList.contains('danger'), true, '退出行同样接 danger 钩子');
  });

  test('E：.item.disabled 半透明不可点，hover 背景透明', () => {
    present(/\.item\.disabled\s*\{[^}]*opacity:\s*\.?\d/, '置灰半透明');
    present(/\.item\.disabled\s*\{[^}]*cursor:\s*default/, '不可点光标');
    present(/\.item\.disabled:hover\s*\{[^}]*background:\s*transparent/, 'hover 背景透明');
  });

  test('N：requestClose 记录关窗定时器 + 回调复查 closing；render 开头取消在途定时器', () => {
    const rc = fnBody('function requestClose()');
    assert.match(rc, /closeTimer = setTimeout\(function \(\) \{/, '关窗定时器须记下来');
    assert.match(rc, /if \(!closing\) return;(?:\s*\/\/[^\n]*)?\s*ipcRenderer\.send\('tray-menu:close'\)/, '回调内复查 closing 才发 close');
    const render = HTML.slice(HTML.indexOf('function render(cfg)'), HTML.indexOf('function render(cfg)') + 200);
    assert.match(render, /function render\(cfg\) \{\s*cancelCloseTimer\(\);/, 'render 开头取消在途关窗定时器');
  });

  test('P-2 / P-1 / P-4 接线：通道名与字段名一字不差', () => {
    present(/ipcRenderer\.on\('tray-menu:state-patch', function \(_e, list\) \{\s*applyStatePatch\(list\);?\s*\}\)/, 'state-patch 监听');
    present(/node\.dependsOn/, '依赖字段 dependsOn');
    present(/node\.disabled === true/, '禁用字段 disabled');
    present(/node\.danger === true/, '危险字段 danger');
    present(/const nextChecked = nextCheckedOf\(node\);[\s\S]*?showRowConfirm\(row, node, Array\.prototype\.slice\.call\(row\.children\), nextChecked\)/,
      '带 confirm 的勾选项把新选中态交给确认条（F1：先算新选中态，关闭方向才弹）');
    present(/ipcRenderer\.send\('tray-menu:action', node\.action, checkedArg, true\)/,
      '确认按钮回传 (action, 新选中态, true)');
  });
});
