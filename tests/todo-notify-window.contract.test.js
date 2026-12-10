'use strict';
/**
 * @file todo-notify-window.contract.test.js
 * @brief 待办提醒窗生命周期契约（REQ-20261207 M3）
 * @author Montarius
 * @date 2026-12-07
 *
 * 方式：src/main/todo-notify-window.ts 经 typescript.transpileModule 转译后真执行（不依赖 dist）；
 * electron（BrowserWindow / screen）用记录调用的假对象经 deps 注入。装载时注入「任何 require 都抛错」
 * 的 require，锁死「模块不 require electron」。
 *
 * 覆盖 plan §4 M3：定位公式；队列逐条；只调 showInactive 且从不调 show / focus；超时兜底 hide；
 * 动作回调；窗口已销毁时安全重建；以及 spec §3-5 / §3-7（不抢焦点、异常不外抛）。
 * M5（2026-12-07 编排裁定）：签名删 margin（M5-c）；主题闸门 themeGate——首条展示等主题注入完成（M5-d）。
 * M6（2026-12-07 独立评审）：出队前复核 shouldShow（R-04）；就绪超时 + loadFile reject 计失败（R-05）；
 * 停用后冷却自愈（R-18）；兜底时长 60s（R-06）；照搬桌宠窗口配方——show 后 NOACTIVATE 重申钩子、
 * 输入面自碰、darwin 参数分支（R-07 / R-08 / R-09）；hide() 接通 todo-notify:hide（R-10）。
 * M7：darwin 不夺焦守卫（focusable 普通窗口 + 聚焦后延迟 120ms blur，桌宠同款）。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const ROOT = path.join(__dirname, '..');
const MODULE_TS = process.env.TODO_NOTIFY_WINDOW_TS || 'src/main/todo-notify-window.ts';
const read = (p) => fs.readFileSync(path.isAbsolute(p) ? p : path.join(ROOT, p), 'utf8');

let mod = {};
let loadError = null;
try {
  const out = ts.transpileModule(read(MODULE_TS), {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const m = { exports: {} };
  new Function('exports', 'require', 'module', out)(
    m.exports,
    () => { throw new Error('todo-notify-window.ts 不得 require 任何模块（electron 必须经参数注入）'); },
    m,
  );
  mod = m.exports;
} catch (err) {
  loadError = err;
}

// ---------------- 假 electron ----------------

const HTML_PATH = '/fake/dist/renderer/todo-notify.html';
/** spec §5.4 的窗口参数（非 darwin 平台口径；darwin 分支见 M6-7(c)） */
const BASE_OPTIONS = {
  width: 352,
  height: 150,
  frame: false,
  transparent: true,
  resizable: false,
  minimizable: false,
  maximizable: false,
  fullscreenable: false,
  skipTaskbar: true,
  focusable: false,
  show: false,
  backgroundColor: '#00000000',
  webPreferences: {
    backgroundThrottling: false,
    nodeIntegration: true,
    contextIsolation: false,
    sandbox: false,
  },
};
const T = 1_700_000_000_000;
/** 主显示器工作区（1920×1080 屏，底部 40px 任务栏）与右侧副屏工作区 */
const PRIMARY = { workArea: { x: 0, y: 0, width: 1920, height: 1040 } };
const RIGHT = { workArea: { x: 1920, y: 40, width: 1920, height: 1000 } };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tick = () => sleep(0);
/** 轮询直到条件成立（超时抛错），避免依赖精确毫秒的脆弱 sleep */
async function waitUntil(pred, timeoutMs = 2000) {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > timeoutMs) throw new Error('waitUntil 超时');
    await sleep(2);
  }
}

/**
 * 假 BrowserWindow 构造器：记录每个方法调用与 webContents.send；loadFile 后处于 loading，
 * 直到用例触发 todo-notify:ready / did-finish-load。
 */
function makeFakeElectron(opts = {}) {
  const wins = [];
  return {
    wins,
    FakeBrowserWindow: class FakeBrowserWindow {
      constructor(options) {
        if (opts.ctorThrows) throw new Error('ctor exploded');
        this.options = options;
        this.calls = {
          setBounds: [], setAlwaysOnTop: [], showInactive: 0, show: 0, focus: 0, hide: 0, destroy: 0, loadFile: [], moveTop: 0, blur: 0,
        };
        this.ops = []; // 方法调用时序（setBounds → showInactive → setAlwaysOnTop → … → send）
        this.sent = []; // [channel, payload]
        this.destroyed = false;
        this.visible = false;
        this.loading = false;
        this.winListeners = new Map();
        this.wcListeners = new Map();
        const self = this;
        this.webContents = {
          send(channel, payload) {
            if (opts.sendThrows) throw new Error('Object has been destroyed');
            self.ops.push('send:' + channel);
            self.sent.push([channel, payload]);
          },
          on(event, fn) {
            if (!self.wcListeners.has(event)) self.wcListeners.set(event, []);
            self.wcListeners.get(event).push(fn);
          },
          isLoading: () => self.loading,
        };
        wins.push(this);
      }
      isDestroyed() { return this.destroyed; }
      setBounds(b) {
        if (opts.setBoundsThrows) throw new Error('setBounds failed');
        this.ops.push('setBounds');
        this.calls.setBounds.push({ ...b });
        this.bounds = { x: b.x, y: b.y, width: b.width, height: b.height };
      }
      /** 输入面自碰用：返回最近一次 setBounds 的位置（零几何变化） */
      getBounds() {
        this.ops.push('getBounds');
        return this.bounds || { x: 0, y: 0, width: 352, height: 150 };
      }
      moveTop() { this.ops.push('moveTop'); this.calls.moveTop++; }
      setAlwaysOnTop(flag, level) { this.ops.push('setAlwaysOnTop'); this.calls.setAlwaysOnTop.push([flag, level]); }
      showInactive() {
        if (opts.showInactiveThrows) throw new Error('showInactive failed');
        this.ops.push('showInactive');
        this.calls.showInactive++;
        this.visible = true;
      }
      show() { this.calls.show++; this.visible = true; }
      focus() { this.calls.focus++; }
      /** macOS 不夺焦守卫用：记录调用次数；blurThrows 故障注入 */
      blur() {
        if (opts.blurThrows) throw new Error('blur failed');
        this.calls.blur++;
      }
      /** 派发窗口级事件（focus / closed …）：与真实 EventEmitter 同形，按注册序回调 */
      emitWin(event, ...args) { for (const fn of (this.winListeners.get(event) || []).slice()) fn(...args); }
      hide() { this.calls.hide++; this.visible = false; }
      destroy() {
        if (this.destroyed) return;
        this.calls.destroy++;
        this.destroyed = true;
        this.visible = false;
        for (const fn of (this.winListeners.get('closed') || []).slice()) fn();
      }
      loadFile(p) {
        this.calls.loadFile.push(p);
        if (opts.log) opts.log.push('loadFile');
        this.loading = true;
        return opts.loadRejects ? Promise.reject(new Error('ERR_FILE_NOT_FOUND')) : Promise.resolve();
      }
      on(event, fn) {
        if (!this.winListeners.has(event)) this.winListeners.set(event, []);
        this.winListeners.get(event).push(fn);
      }
      emitWc(event, ...args) { for (const fn of (this.wcListeners.get(event) || []).slice()) fn({}, ...args); }
    },
  };
}

/** 假 electron.screen：光标在右侧副屏；可切 current 改变光标所在显示器 */
function makeFakeScreen(opts = {}) {
  const state = { current: RIGHT, calls: { nearest: 0, primary: 0 } };
  return {
    state,
    calls: state.calls,
    getCursorScreenPoint() { return { x: 2500, y: 500 }; },
    getDisplayNearestPoint() {
      state.calls.nearest++;
      if (opts.nearestThrows) throw new Error('display failed');
      return state.current;
    },
    getPrimaryDisplay() {
      state.calls.primary++;
      if (opts.primaryThrows) throw new Error('primary failed');
      return PRIMARY;
    },
  };
}

/** 组装 handle：短 autoHideMs / gapMs 便于真定时器下快速验证 */
function makeHarness(t, opts = {}) {
  const order = [];
  const electron = makeFakeElectron({ ...opts, log: order });
  const screen = makeFakeScreen(opts);
  const actions = [];
  const diags = [];
  const handle = mod.createTodoNotifyWindow({
    BrowserWindow: electron.FakeBrowserWindow,
    screen,
    htmlPath: HTML_PATH,
    ...(opts.platform === undefined ? {} : { platform: opts.platform }),
    onAction: (action, id) => {
      actions.push([action, id]);
      if (opts.onActionThrows) throw new Error('onAction failed');
    },
    onCreated: (win) => {
      order.push('onCreated');
      win.createdOrderMark = order.length;
      if (opts.onCreatedThrows) throw new Error('onCreated failed');
    },
    diag: (line) => diags.push(line),
    ...(opts.autoHideMs === undefined ? {} : { autoHideMs: opts.autoHideMs }),
    ...(opts.gapMs === undefined ? {} : { gapMs: opts.gapMs }),
  });
  const dispose = () => handle.destroy();
  if (t) t.after(dispose);
  return { handle, ...electron, screen, actions, diags, order, dispose };
}

/** 一条合法的提醒载荷（spec §5.2 todo-notify:show 形态） */
const payload = (id, extra = {}) => ({
  id, title: '待办 ' + id, dueAt: T, snoozeUntil: null, sensitive: false, overdueMs: 1000, ...extra,
});
/** 页面握手：结束 loading 并发 todo-notify:ready */
function pageReady(win, event = 'todo-notify:ready') {
  win.loading = false;
  win.emitWc(event);
}
const shown = (win) => win.sent.filter(([ch]) => ch === 'todo-notify:show').map(([, p]) => p.id);

// ==================== computeNotifyBounds ====================

describe('computeNotifyBounds：光标所在屏工作区右下角定位', () => {
  test('窗口右下角对齐工作区右下角（卡片 320×118 在 352×150 窗口内四边留 16px 给阴影）', () => {
    assert.deepStrictEqual(
      mod.computeNotifyBounds({ x: 0, y: 0, width: 1920, height: 1040 }),
      { x: 1920 - 352, y: 1040 - 150, width: 352, height: 150 },
    );
    assert.strictEqual(352 - 320, 32, '左右各 16px');
    assert.strictEqual(150 - 118, 32, '上下各 16px');
  });

  test('副屏工作区（带偏移）与负坐标左侧屏按各自工作区计算', () => {
    assert.deepStrictEqual(
      mod.computeNotifyBounds({ x: 1920, y: 40, width: 1920, height: 1000 }),
      { x: 1920 + 1920 - 352, y: 40 + 1000 - 150, width: 352, height: 150 },
    );
    assert.deepStrictEqual(
      mod.computeNotifyBounds({ x: -1280, y: 0, width: 1280, height: 800 }),
      { x: -352, y: 650, width: 352, height: 150 },
    );
  });

  test('W / H 可注入，默认 352 × 150', () => {
    assert.deepStrictEqual(
      mod.computeNotifyBounds({ x: 100, y: 100, width: 1000, height: 600 }, 400, 200),
      { x: 700, y: 500, width: 400, height: 200 },
    );
  });
});

// ==================== 窗口创建 ====================

describe('提醒窗创建（懒创建 + spec §5.4 窗口参数）', () => {
  test('模块可装载且不 require electron（经参数注入）', () => {
    assert.strictEqual(loadError, null, loadError && loadError.message);
    assert.strictEqual(typeof mod.createTodoNotifyWindow, 'function');
    assert.doesNotMatch(read(MODULE_TS), /require\(/, '模块内不得出现 require(');
    assert.doesNotMatch(read(MODULE_TS), /\bfrom 'electron'/, '模块内不得 import electron');
  });

  test('ensure()：构造 handle 不建窗；首次 ensure 创建，窗口参数逐项符合 spec §5.4', (t) => {
    const h = makeHarness(t);
    assert.strictEqual(h.wins.length, 0, '懒创建：构造 handle 时不建窗');
    const win = h.handle.ensure();
    assert.strictEqual(h.wins.length, 1);
    assert.ok(win);
    assert.deepStrictEqual(win.options, {
      width: 352,
      height: 150,
      frame: false,
      transparent: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      focusable: false,
      show: false,
      backgroundColor: '#00000000',
      webPreferences: {
        backgroundThrottling: false,
        nodeIntegration: true,
        contextIsolation: false,
        sandbox: false,
      },
    });
    assert.deepStrictEqual(win.calls.setAlwaysOnTop, [[true, 'screen-saver']], '创建后置顶 screen-saver 带');
    assert.deepStrictEqual(win.calls.loadFile, [HTML_PATH], '加载提醒窗页面');
    assert.strictEqual(h.handle.ensure(), win, '重复 ensure 复用同一窗口');
    assert.strictEqual(h.wins.length, 1);
    assert.strictEqual(win.calls.showInactive, 0, 'ensure 只建窗不展示');
    assert.strictEqual(win.calls.show, 0);
  });

  test('onCreated 在 loadFile 发起之后回调（主进程挂主题注入时 isLoading 为真）', (t) => {
    const h = makeHarness(t);
    const win = h.handle.ensure();
    assert.strictEqual(win.loading, true, 'loadFile 已发起');
    assert.deepStrictEqual(h.order, ['loadFile', 'onCreated'], '先发起 loadFile 再 onCreated，各恰好一次');
  });

  test('onCreated 先于模块自身的页面监听注册：主进程在 onCreated 里挂的握手监听先于展示触发（主题注入先于卡片入场）', (t) => {
    const electron = makeFakeElectron();
    const events = [];
    const handle = mod.createTodoNotifyWindow({
      BrowserWindow: electron.FakeBrowserWindow,
      screen: makeFakeScreen(),
      htmlPath: HTML_PATH,
      onAction() {},
      onCreated: (win) => {
        events.push('onCreated');
        // 主进程主题注入的等价物：在握手时刻注入 CSS 变量
        win.webContents.on('todo-notify:ready', () => { events.push('theme-inject'); });
      },
      autoHideMs: 1000,
    });
    t.after(() => handle.destroy());
    handle.enqueue(payload('a'));
    const win = electron.wins[0];
    const origSend = win.webContents.send;
    win.webContents.send = (channel, p) => { events.push('send:' + channel); return origSend(channel, p); };
    pageReady(win, 'todo-notify:ready');
    assert.deepStrictEqual(events, ['onCreated', 'theme-inject', 'send:todo-notify:show'], '握手监听顺序：主进程的注入先于模块的展示');
  });

  test('onCreated 回调抛错不丢窗口：仍可就绪并展示', async (t) => {
    const h = makeHarness(t, { onCreatedThrows: true });
    h.handle.enqueue(payload('a'));
    const win = h.wins[0];
    pageReady(win);
    await tick();
    assert.deepStrictEqual(shown(win), ['a']);
    assert.ok(h.diags.some((l) => l.includes('onCreated')), '异常进诊断');
  });

  test('BrowserWindow 构造抛错：ensure 返回 null、enqueue 不抛，diag 记录', (t) => {
    const h = makeHarness(t, { ctorThrows: true });
    assert.strictEqual(h.handle.ensure(), null);
    assert.strictEqual(h.handle.enqueue(payload('a')), true, '入队不抛（等待下次机会）');
    assert.strictEqual(h.handle.pending, 1);
    assert.ok(h.diags.some((l) => l.includes('ctor exploded')));
  });
});

// ==================== 展示流程 ====================

describe('展示流程：握手 → 定位 → 置顶 → showInactive → 下发 show', () => {
  test('窗口未就绪时入队不展示；收到 todo-notify:ready 后自动开始展示', async (t) => {
    const h = makeHarness(t);
    assert.strictEqual(h.handle.enqueue(payload('a')), true);
    const win = h.wins[0];
    assert.strictEqual(win.calls.showInactive, 0, '未就绪不展示');
    assert.strictEqual(h.handle.pending, 1);
    pageReady(win, 'todo-notify:ready');
    await tick();
    assert.strictEqual(h.handle.pending, 0);
    assert.strictEqual(win.calls.showInactive, 1);
    assert.deepStrictEqual(win.sent, [['todo-notify:show', payload('a')]], '下发 todo-notify:show 载荷');
  });

  test('页面未发握手时，did-finish-load 同样置就绪', async (t) => {
    const h = makeHarness(t);
    h.handle.enqueue(payload('a'));
    const win = h.wins[0];
    assert.strictEqual(win.calls.showInactive, 0);
    pageReady(win, 'did-finish-load');
    await tick();
    assert.deepStrictEqual(shown(win), ['a']);
  });

  test('定位到光标所在显示器工作区右下角（取得到不回退主显示器）', async (t) => {
    const h = makeHarness(t);
    h.handle.enqueue(payload('a'));
    const win = h.wins[0];
    pageReady(win);
    const expected = { x: 1920 + 1920 - 352, y: 40 + 1000 - 150, width: 352, height: 150 };
    assert.deepStrictEqual(win.calls.setBounds[0], expected, '首次 setBounds = 定位');
    // M6-7(b)：showInactive 后输入面自碰（零几何变化）
    assert.strictEqual(win.calls.setBounds.length, 2, 'showInactive 后恰好一次零几何自碰');
    assert.deepStrictEqual(win.calls.setBounds[1], expected, '自碰不改变位置');
    assert.strictEqual(h.screen.calls.nearest, 1, '经 getCursorScreenPoint → getDisplayNearestPoint 取工作区');
    assert.strictEqual(h.screen.calls.primary, 0, '取得到就不回退主显示器');
  });

  test('每次展示重新定位：光标移到另一块屏后按新工作区计算', async (t) => {
    const h = makeHarness(t, { autoHideMs: 20, gapMs: 10 });
    h.handle.enqueue(payload('a'));
    const win = h.wins[0];
    pageReady(win);
    h.screen.state.current = PRIMARY;
    h.handle.enqueue(payload('b'));
    await waitUntil(() => shown(win).length === 2);
    // 每次展示两次 setBounds（定位 + 自碰）：第二次展示的定位在索引 2
    assert.deepStrictEqual(win.calls.setBounds[2], { x: 1920 - 352, y: 1040 - 150, width: 352, height: 150 });
    assert.deepStrictEqual(win.calls.setBounds[3], win.calls.setBounds[2], '自碰与定位同值');
  });

  test('单次展示内的调用时序（桌宠同款）：定位 → showInactive → 重申置顶 → 自碰 → send', async (t) => {
    const h = makeHarness(t);
    h.handle.enqueue(payload('a'));
    const win = h.wins[0];
    win.ops.length = 0;
    pageReady(win);
    assert.deepStrictEqual(win.ops, [
      'setBounds', 'showInactive', 'setAlwaysOnTop', 'getBounds', 'setBounds', 'moveTop', 'send:todo-notify:show',
    ]);
    assert.deepStrictEqual(win.calls.setAlwaysOnTop.at(-1), [true, 'screen-saver'], 'show 后重申置顶（hide→show 周期是 alwaysOnTop 丢失的高频路径）');
  });

  test('光标所在显示器取不到 → 回退主显示器；主显示器也取不到 → 仍展示（系统默认位置）且不抛', async (t) => {
    const fallback = makeHarness(t, { nearestThrows: true });
    fallback.handle.enqueue(payload('a'));
    const w1 = fallback.wins[0];
    pageReady(w1);
    await tick();
    assert.deepStrictEqual(w1.calls.setBounds[0], { x: 1920 - 352, y: 1040 - 150, width: 352, height: 150 }, '回退主显示器工作区');
    assert.strictEqual(fallback.screen.calls.primary, 1);
    assert.deepStrictEqual(shown(w1), ['a']);
    fallback.dispose();

    const none = makeHarness(t, { nearestThrows: true, primaryThrows: true, setBoundsThrows: true });
    none.handle.enqueue(payload('b'));
    const w2 = none.wins[0];
    assert.doesNotThrow(() => pageReady(w2));
    assert.deepStrictEqual(shown(w2), ['b'], '定位失败不影响展示');
    assert.ok(none.diags.some((l) => l.includes('显示器') || l.includes('setBounds')), '降级过程进诊断');
    none.dispose();
  });
});

// ==================== 队列 ====================

describe('显示队列：多条到期逐条展示（spec C10）', () => {
  test('入队三条只展示第一条；动作收尾后间隔 gapMs 再展示下一条', async (t) => {
    const h = makeHarness(t, { autoHideMs: 400, gapMs: 60 });
    h.handle.enqueue(payload('a'));
    h.handle.enqueue(payload('b'));
    h.handle.enqueue(payload('c'));
    const win = h.wins[0];
    pageReady(win);
    assert.deepStrictEqual(shown(win), ['a'], '只展示第一条');
    assert.strictEqual(h.handle.pending, 2, 'pending = 排队未展示条数');
    assert.strictEqual(h.handle.handleAction({ action: 'done', id: 'a' }), true);
    assert.deepStrictEqual(h.actions, [['done', 'a']]);
    assert.strictEqual(win.visible, false, '收尾即 hide');
    await sleep(15);
    assert.deepStrictEqual(shown(win), ['a'], 'gap 间隔内不展示下一条');
    await waitUntil(() => shown(win).length === 2);
    assert.deepStrictEqual(shown(win), ['a', 'b']);
    assert.strictEqual(win.visible, true, '下一条重新 showInactive');
    assert.strictEqual(h.handle.pending, 1);
    // b 超时兜底 → dismiss → 间隔后展示 c
    await waitUntil(() => shown(win).length === 3);
    assert.deepStrictEqual(shown(win), ['a', 'b', 'c']);
    assert.deepStrictEqual(h.actions.slice(0, 2), [['done', 'a'], ['dismiss', 'b']]);
    assert.strictEqual(h.handle.pending, 0);
    assert.strictEqual(win.calls.show, 0, '全程不调 show()');
    assert.strictEqual(win.calls.focus, 0, '全程不调 focus()');
  });

  test('展示中的条目不计入 pending；队列排空后 pending = 0', async (t) => {
    const h = makeHarness(t, { autoHideMs: 400 });
    h.handle.enqueue(payload('a'));
    h.handle.enqueue(payload('b'));
    assert.strictEqual(h.handle.pending, 2, '未就绪时全部在排队');
    pageReady(h.wins[0]);
    assert.strictEqual(h.handle.pending, 1, 'a 展示中，仅 b 在排队');
  });

  test('缺省 gapMs = 300：动作后 299ms 不展示下一条，300ms 展示', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = makeHarness(null);
    t.after(() => h.handle.destroy());
    h.handle.enqueue(payload('a'));
    h.handle.enqueue(payload('b'));
    const win = h.wins[0];
    pageReady(win);
    assert.deepStrictEqual(shown(win), ['a']);
    h.handle.handleAction({ action: 'dismiss', id: 'a' });
    t.mock.timers.tick(299);
    assert.deepStrictEqual(shown(win), ['a'], '间隔内不展示');
    t.mock.timers.tick(1);
    assert.deepStrictEqual(shown(win), ['a', 'b']);
  });
});

// ==================== 超时兜底 ====================

describe('超时兜底：页面未回传动作', () => {
  test('autoHideMs 到点 → hide 窗口并按 dismiss 收尾', async (t) => {
    const h = makeHarness(t, { autoHideMs: 30 });
    h.handle.enqueue(payload('a'));
    const win = h.wins[0];
    pageReady(win);
    assert.strictEqual(win.visible, true);
    assert.deepStrictEqual(h.actions, []);
    await waitUntil(() => h.actions.length === 1);
    assert.deepStrictEqual(h.actions, [['dismiss', 'a']]);
    assert.strictEqual(win.visible, false, '兜底收起');
    assert.strictEqual(win.calls.hide, 1);
  });

  test('缺省 autoHideMs = 60000（评审 R-06）：59999ms 不收尾，60000ms 视为 dismiss', (t) => {
    assert.strictEqual(mod.NOTIFY_AUTO_HIDE_MS, 60_000, '兜底从 15s 放到 60s：页面 8s 自动收起不变，鼠标悬停暂停时由主进程兜底');
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = makeHarness(null);
    t.after(() => h.handle.destroy());
    h.handle.enqueue(payload('a'));
    const win = h.wins[0];
    pageReady(win);
    assert.strictEqual(win.visible, true);
    t.mock.timers.tick(59_999);
    assert.deepStrictEqual(h.actions, []);
    t.mock.timers.tick(1);
    assert.deepStrictEqual(h.actions, [['dismiss', 'a']]);
    assert.strictEqual(win.visible, false);
  });

  test('动作收尾会清掉兜底定时器：不会在 autoHideMs 后再补一次 dismiss', async (t) => {
    const h = makeHarness(t, { autoHideMs: 25, gapMs: 200 });
    h.handle.enqueue(payload('a'));
    const win = h.wins[0];
    pageReady(win);
    h.handle.handleAction({ action: 'open', id: 'a' });
    await sleep(90);
    assert.deepStrictEqual(h.actions, [['open', 'a']], '只有用户动作，无多余 dismiss');
  });
});

// ==================== 动作分发 ====================

describe('handleAction：提醒窗动作回传（spec C6–C9）', () => {
  test('open / done / snooze / dismiss 四种动作原样回调 onAction(action, id)', async (t) => {
    const h = makeHarness(t, { autoHideMs: 400, gapMs: 5 });
    h.handle.enqueue(payload('a'));
    h.handle.enqueue(payload('b'));
    h.handle.enqueue(payload('c'));
    h.handle.enqueue(payload('d'));
    const win = h.wins[0];
    pageReady(win);
    const order = ['open', 'done', 'snooze', 'dismiss'];
    for (let k = 0; k < order.length; k++) {
      const action = order[k];
      const id = shown(win).at(-1);
      assert.strictEqual(h.handle.handleAction({ action, id }), true);
      if (k < order.length - 1) await waitUntil(() => shown(win).length === k + 2);
    }
    assert.deepStrictEqual(h.actions, [['open', 'a'], ['done', 'b'], ['snooze', 'c'], ['dismiss', 'd']]);
  });

  test('非法载荷忽略：非对象 / 动作不在集合内 / 缺 id / id 与当前展示不一致', async (t) => {
    const h = makeHarness(t, { autoHideMs: 400 });
    h.handle.enqueue(payload('a'));
    const win = h.wins[0];
    pageReady(win);
    const bad = [
      null, undefined, 'open', 42, [],
      {}, { action: 'like', id: 'a' }, { action: 'open' }, { action: 'open', id: undefined },
      { action: 'open', id: 'zzz' }, { action: 'open', id: 123 }, { id: 'a' },
    ];
    for (const b of bad) assert.strictEqual(h.handle.handleAction(b), false, '应忽略：' + JSON.stringify(b));
    assert.deepStrictEqual(h.actions, []);
    assert.strictEqual(win.visible, true, '非法载荷不影响当前展示');
    assert.strictEqual(h.handle.handleAction({ action: 'snooze', id: 'a' }), true);
    assert.deepStrictEqual(h.actions, [['snooze', 'a']]);
    // 当前项已收尾：同一 id 的迟到 / 重复动作忽略（页面倒计时晚到的 dismiss 不误伤下一条）
    assert.strictEqual(h.handle.handleAction({ action: 'dismiss', id: 'a' }), false);
    assert.deepStrictEqual(h.actions, [['snooze', 'a']]);
  });

  test('onAction 回调抛错被吞掉：不外抛，队列继续', async (t) => {
    const h = makeHarness(t, { onActionThrows: true, autoHideMs: 400, gapMs: 5 });
    h.handle.enqueue(payload('a'));
    h.handle.enqueue(payload('b'));
    const win = h.wins[0];
    pageReady(win);
    assert.strictEqual(h.handle.handleAction({ action: 'done', id: 'a' }), true, '回调抛错不影响返回');
    assert.ok(h.diags.some((l) => l.includes('onAction failed')), '异常进诊断');
    await waitUntil(() => shown(win).length === 2);
    assert.deepStrictEqual(shown(win), ['a', 'b'], '下一条照常展示');
  });

  test('页面倒计时晚到的 dismiss 不会误伤正在展示的下一条（按 id 匹配）', async (t) => {
    const h = makeHarness(t, { autoHideMs: 400, gapMs: 5 });
    h.handle.enqueue(payload('a'));
    h.handle.enqueue(payload('b'));
    const win = h.wins[0];
    pageReady(win);
    h.handle.handleAction({ action: 'done', id: 'a' });
    await waitUntil(() => shown(win).length === 2);
    assert.strictEqual(h.handle.handleAction({ action: 'dismiss', id: 'a' }), false, 'a 的迟到 dismiss 被忽略');
    assert.strictEqual(win.visible, true, 'b 仍在展示');
    assert.deepStrictEqual(h.actions, [['done', 'a']]);
  });
});

// ==================== 队列入口校验 ====================

describe('enqueue 载荷校验', () => {
  test('非法载荷不入队且不抛：非对象 / 缺 id / id 非字符串', (t) => {
    const h = makeHarness(t);
    for (const bad of [null, undefined, 'a', 42, {}, { id: '' }, { id: 123 }]) {
      assert.strictEqual(h.handle.enqueue(bad), false, '应拒绝：' + JSON.stringify(bad));
    }
    assert.strictEqual(h.handle.pending, 0);
    assert.strictEqual(h.wins.length, 0, '没有合法载荷不建窗');
  });

  test('载荷归一化：缺省字段补齐，入队的是副本（调用方后续改动不影响展示）', async (t) => {
    const h = makeHarness(t);
    const input = { id: 'a', title: '原始标题' };
    h.handle.enqueue(input);
    input.title = '被改动的标题';
    const win = h.wins[0];
    pageReady(win);
    assert.deepStrictEqual(win.sent, [['todo-notify:show', {
      id: 'a', title: '原始标题', dueAt: null, snoozeUntil: null, sensitive: false, overdueMs: 0,
    }]]);
  });
});

// ==================== 窗口销毁与重建 ====================

describe('窗口被销毁 / 加载失败时的安全重建', () => {
  test('展示期间窗口被销毁（closed）→ 清空状态且不触发动作回调；下次 enqueue 重建并照常展示', async (t) => {
    const h = makeHarness(t);
    h.handle.enqueue(payload('a'));
    h.handle.enqueue(payload('b'));
    const w1 = h.wins[0];
    pageReady(w1);
    assert.deepStrictEqual(shown(w1), ['a']);
    w1.destroy(); // 外部销毁（展示 a、排队 b）
    assert.strictEqual(h.handle.pending, 0, '状态已清空（排队项一并丢弃——均已写过 remindedFor，不重复打扰）');
    await sleep(40);
    assert.deepStrictEqual(h.actions, [], '窗口被销毁不触发动作回调');
    assert.strictEqual(h.wins.length, 1, '销毁后不立即重建，等下一次 enqueue');

    assert.strictEqual(h.handle.enqueue(payload('c')), true);
    assert.strictEqual(h.wins.length, 2, '下次 enqueue 重建');
    const w2 = h.wins[1];
    assert.notStrictEqual(w2, w1);
    assert.deepStrictEqual(w2.calls.loadFile, [HTML_PATH]);
    assert.strictEqual(w2.calls.showInactive, 0, '新窗口未就绪不展示');
    pageReady(w2);
    await tick();
    assert.deepStrictEqual(shown(w2), ['c'], '只展示新入队的条目');
    assert.deepStrictEqual(shown(w1), ['a'], '旧窗口不再被使用');
  });

  test('陈旧窗口的就绪回调不触发展示（旧窗 closed 后其迟到事件被忽略）', async (t) => {
    const h = makeHarness(t);
    h.handle.enqueue(payload('a'));
    const w1 = h.wins[0];
    w1.destroy();
    h.handle.enqueue(payload('b'));
    const w2 = h.wins[1];
    w1.emitWc('todo-notify:ready'); // 旧窗口迟到的握手
    assert.deepStrictEqual(shown(w1), [], '旧窗口未展示');
    assert.deepStrictEqual(shown(w2), [], '新窗口未就绪也不展示');
    pageReady(w2);
    assert.deepStrictEqual(shown(w2), ['b']);
  });

  test('页面加载失败（did-fail-load）：销毁窗口，下次 enqueue 重建；连续失败达上限后停止建窗', async (t) => {
    const h = makeHarness(t);
    h.handle.enqueue(payload('a'));
    const w1 = h.wins[0];
    w1.emitWc('did-fail-load', -6, 'ERR_FILE_NOT_FOUND');
    await tick();
    assert.strictEqual(w1.destroyed, true, '加载失败的窗口被销毁');
    assert.strictEqual(h.handle.pending, 0);

    h.handle.enqueue(payload('b'));
    assert.strictEqual(h.wins.length, 2, '下次 enqueue 重建');
    h.wins[1].emitWc('did-fail-load', -6, 'ERR_FILE_NOT_FOUND');
    await tick();
    assert.strictEqual(h.wins[1].destroyed, true);

    h.handle.enqueue(payload('c'));
    assert.strictEqual(h.wins.length, 2, '连续失败达上限：不再反复建窗');
    assert.ok(h.diags.some((l) => l.includes('did-fail-load')), '失败进诊断');
    assert.ok(h.diags.some((l) => l.includes('上限')), '停用原因进诊断');
  });

  test('页面渲染进程崩溃（render-process-gone）：窗口销毁，下次 enqueue 重建', async (t) => {
    const h = makeHarness(t);
    h.handle.enqueue(payload('a'));
    const w1 = h.wins[0];
    pageReady(w1);
    h.wins[0].emitWc('render-process-gone', { reason: 'crash' });
    await tick();
    assert.strictEqual(w1.destroyed, true);
    h.handle.enqueue(payload('b'));
    assert.strictEqual(h.wins.length, 2);
    pageReady(h.wins[1]);
    assert.deepStrictEqual(shown(h.wins[1]), ['b']);
  });
});

// ==================== M6-3 出队前复核 ====================

/**
 * 可挂 shouldShow / onShown 钩子的句柄工具（M6-3 / M6-7 共用）。
 * rule(id) = false 表示该条不该再展示；checks 记录每次复核的 id。
 */
function hookHarness(t, opts = {}) {
  const electron = makeFakeElectron();
  const checks = [];
  const diags = [];
  const actions = [];
  const deps = {
    BrowserWindow: electron.FakeBrowserWindow,
    screen: makeFakeScreen(),
    htmlPath: HTML_PATH,
    onAction: (action, id) => { actions.push([action, id]); },
    diag: (line) => diags.push(line),
    autoHideMs: 1000,
    gapMs: 5,
  };
  if (opts.rule) deps.shouldShow = (id) => { checks.push(id); return opts.rule(id); };
  if (opts.onShown) deps.onShown = opts.onShown;
  const handle = mod.createTodoNotifyWindow(deps);
  if (t) t.after(() => handle.destroy());
  return { handle, wins: electron.wins, checks, diags, actions, deps };
}

describe('M6-3 出队前复核 shouldShow（评审 R-04：排队期间已完成 / 已删除的待办不再弹）', () => {

  test('排队期间条目已在面板被完成 / 删除 → 出队时直接丢弃：不展示、不回调，只落一行诊断', async (t) => {
    const gone = new Set(['b']);
    const h = hookHarness(t, { rule: (id) => !gone.has(id) });
    ['a', 'b', 'c'].forEach((id) => h.handle.enqueue(payload(id)));
    const win = h.wins[0];
    pageReady(win);
    assert.deepStrictEqual(shown(win), ['a']);
    assert.deepStrictEqual(h.checks, ['a'], '出队时才复核');
    h.handle.handleAction({ action: 'dismiss', id: 'a' });
    await waitUntil(() => shown(win).length === 2);
    assert.deepStrictEqual(shown(win), ['a', 'c'], 'b 被跳过，不占一次展示');
    assert.deepStrictEqual(h.checks, ['a', 'b', 'c'], '每条出队各复核一次');
    assert.deepStrictEqual(h.actions, [['dismiss', 'a']], '丢弃不触发 onAction');
    assert.strictEqual(h.diags.filter((l) => l.includes('b') && l.includes('丢弃')).length, 1, '丢弃只落一行诊断');
    assert.strictEqual(h.handle.pending, 0);
    assert.strictEqual(win.calls.showInactive, 2, 'b 没有被 showInactive');
  });

  test('连续多条都不通过 → 逐条丢弃后排空，不卡死', (t) => {
    const h = hookHarness(t, { rule: () => false });
    ['a', 'b', 'c'].forEach((id) => h.handle.enqueue(payload(id)));
    const win = h.wins[0];
    assert.doesNotThrow(() => pageReady(win));
    assert.deepStrictEqual(shown(win), []);
    assert.strictEqual(win.calls.showInactive, 0);
    assert.strictEqual(h.handle.pending, 0, '队列排空');
    assert.strictEqual(h.diags.filter((l) => l.includes('丢弃')).length, 3, '每条一行诊断');
  });

  test('复核钩子抛错 → 视为通过（不拦展示）且不外抛；缺省钩子 → 行为不变', (t) => {
    const throwing = hookHarness(t, { rule: () => { throw new Error('lookup failed'); } });
    throwing.handle.enqueue(payload('a'));
    pageReady(throwing.wins[0]);
    assert.deepStrictEqual(shown(throwing.wins[0]), ['a']);
    assert.ok(throwing.diags.some((l) => l.includes('lookup failed')), '钩子异常进诊断');

    const none = hookHarness(t, {});
    none.handle.enqueue(payload('b'));
    pageReady(none.wins[0]);
    assert.deepStrictEqual(shown(none.wins[0]), ['b']);
  });
});

// ==================== M6-4 就绪超时 + loadFile reject 计失败 ====================

describe('M6-4 就绪超时与 loadFile reject（评审 R-05：页面「已创建但永不就绪」不得让队列永久滞留）', () => {
  test('页面永不就绪：建窗 10s 后 abort——窗口销毁、队列清空、计入一次加载失败', (t) => {
    assert.strictEqual(mod.NOTIFY_READY_TIMEOUT_MS, 10_000);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = makeHarness(null);
    t.after(() => h.handle.destroy());
    h.handle.enqueue(payload('a'));
    h.handle.enqueue(payload('b'));
    const win = h.wins[0];
    t.mock.timers.tick(9_999);
    assert.strictEqual(win.destroyed, false, '未到超时不 abort');
    assert.strictEqual(h.handle.pending, 2);
    t.mock.timers.tick(1);
    assert.strictEqual(win.destroyed, true, '就绪超时 → abort：窗口销毁');
    assert.strictEqual(h.handle.pending, 0, '队列清空');
    assert.ok(h.diags.some((l) => l.includes('就绪超时')), '超时原因进诊断');
    assert.ok(h.diags.some((l) => l.includes('累计加载失败 1 次')), '计入 loadFailures');
  });

  test('成功路径清掉就绪超时：页面就绪后过再久也不会被超时 abort', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = makeHarness(null, { autoHideMs: 5000 });
    t.after(() => h.handle.destroy());
    h.handle.enqueue(payload('a'));
    const win = h.wins[0];
    pageReady(win);
    t.mock.timers.tick(120_000); // 越过 10s 就绪超时与 5s 兜底
    assert.strictEqual(win.destroyed, false, '已就绪的窗口不会被超时 abort');
    assert.ok(!h.diags.some((l) => l.includes('就绪超时')));
    assert.deepStrictEqual(h.actions, [['dismiss', 'a']], '兜底照常收尾');
  });

  test('loadFile 返回的 Promise 被拒绝 → abort 并计一次失败；连续两次进入停用', async (t) => {
    const h = makeHarness(t, { loadRejects: true });
    assert.strictEqual(h.handle.enqueue(payload('a')), true);
    const w1 = h.wins[0];
    await tick();
    await tick();
    assert.strictEqual(w1.destroyed, true, 'reject → abort：窗口销毁');
    assert.strictEqual(h.handle.pending, 0, '队列清空');
    assert.ok(h.diags.some((l) => l.includes('ERR_FILE_NOT_FOUND')), '拒绝原因进诊断');
    assert.ok(h.diags.some((l) => l.includes('累计加载失败 1 次')), 'reject 计入 loadFailures');

    h.handle.enqueue(payload('b'));
    assert.strictEqual(h.wins.length, 2, '下次入队重建');
    await tick();
    await tick();
    assert.strictEqual(h.wins[1].destroyed, true);
    assert.ok(h.diags.some((l) => l.includes('上限')), '连续失败达上限 → 停用');
  });

  test('did-fail-load 事件与 reject 同时到达只计一次失败', async (t) => {
    const h = makeHarness(t, { loadRejects: true });
    h.handle.enqueue(payload('a'));
    const w1 = h.wins[0];
    w1.emitWc('did-fail-load', -6, 'ERR_FILE_NOT_FOUND'); // 事件先到
    await tick();
    await tick(); // 随后 Promise reject
    assert.strictEqual(w1.destroyed, true);
    assert.strictEqual(h.diags.filter((l) => l.includes('累计加载失败 1 次')).length, 1, '只计一次');
    assert.ok(!h.diags.some((l) => l.includes('累计加载失败 2 次')));
  });
});

// ==================== M6-5 停用后冷却自愈 ====================

describe('M6-5 停用后冷却自愈（评审 R-18：blocked 不是进程内永久）', () => {
  test('连续失败停用：5 分钟内入队被拒、不重建；冷却期满后入队自动恢复重建且失败计数清零', (t) => {
    assert.strictEqual(mod.NOTIFY_BLOCK_COOLDOWN_MS, 5 * 60 * 1000);
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    const h = makeHarness(null, { autoHideMs: 1000 });
    t.after(() => h.handle.destroy());
    const fail = (win) => win.emitWc('did-fail-load', -6, 'ERR_FILE_NOT_FOUND');
    h.handle.enqueue(payload('a'));
    fail(h.wins[0]);
    h.handle.enqueue(payload('b'));
    fail(h.wins[1]);
    assert.ok(h.diags.some((l) => l.includes('上限')), '两次连续失败 → 停用');

    t.mock.timers.tick(4 * 60_000);
    assert.strictEqual(h.handle.enqueue(payload('c')), false, '冷却期内拒绝入队');
    assert.strictEqual(h.wins.length, 2, '冷却期内不重建');
    assert.strictEqual(h.handle.ensure(), null, '冷却期内 ensure 不建窗');

    t.mock.timers.tick(60_000 + 1);
    assert.strictEqual(h.handle.enqueue(payload('d')), true, '冷却期满恢复入队');
    assert.strictEqual(h.wins.length, 3, '自动重建');
    assert.ok(h.diags.some((l) => l.includes('冷却已结束')), '恢复原因进诊断');

    // 失败计数已清零：恢复后单次失败不再立即停用
    fail(h.wins[2]);
    assert.strictEqual(h.handle.enqueue(payload('e')), true, '恢复后单次失败不停用');
    assert.strictEqual(h.wins.length, 4);
  });

  test('恢复后页面加载成功 → 就绪、展示照常', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
    const h = makeHarness(null, { autoHideMs: 1000 });
    t.after(() => h.handle.destroy());
    const fail = (win) => win.emitWc('did-fail-load', -6, 'ERR_FILE_NOT_FOUND');
    h.handle.enqueue(payload('a'));
    fail(h.wins[0]);
    h.handle.enqueue(payload('b'));
    fail(h.wins[1]);
    t.mock.timers.tick(5 * 60_000 + 1);
    h.handle.enqueue(payload('c'));
    const w3 = h.wins[2];
    pageReady(w3);
    assert.deepStrictEqual(shown(w3), ['c']);
    assert.strictEqual(w3.destroyed, false);
  });
});

// ==================== M6-7 照搬桌宠窗口成熟配方 ====================

describe('M6-7 照搬桌宠窗口成熟配方（评审 R-07 / R-08 / R-09 / R-10）', () => {
  test('(a) onShown：showInactive 且重申置顶之后、下发 show 之前回调，每次展示一次；回调抛错不外抛', async (t) => {
    const shownWins = [];
    const h = hookHarness(t, { onShown: (win) => { win.ops.push('onShown'); shownWins.push(win); } });
    ['a', 'b'].forEach((id) => h.handle.enqueue(payload(id)));
    const win = h.wins[0];
    win.ops.length = 0;
    pageReady(win);
    assert.deepStrictEqual(win.ops, ['setBounds', 'showInactive', 'setAlwaysOnTop', 'onShown', 'getBounds', 'setBounds', 'moveTop', 'send:todo-notify:show'],
      '桌宠同款顺序：show → 重申置顶 → NOACTIVATE 重申钩子 → 输入面自碰 → 下发');
    assert.deepStrictEqual(shownWins, [win], '回调拿到窗口实例');
    h.handle.handleAction({ action: 'dismiss', id: 'a' });
    await waitUntil(() => shown(win).length === 2);
    assert.strictEqual(shownWins.length, 2, '每次展示一次');

    const broken = hookHarness(t, { onShown: () => { throw new Error('noactivate failed'); } });
    broken.handle.enqueue(payload('x'));
    assert.doesNotThrow(() => pageReady(broken.wins[0]));
    assert.deepStrictEqual(shown(broken.wins[0]), ['x'], 'onShown 抛错不影响展示');
    assert.ok(broken.diags.some((l) => l.includes('noactivate failed')), '异常进诊断');
  });

  test('(b) 输入面自碰：getBounds 后原值 setBounds 再 moveTop；moveTop 不存在则跳过；自碰抛错不外抛', (t) => {
    const h = makeHarness(t);
    h.handle.enqueue(payload('a'));
    const win = h.wins[0];
    pageReady(win);
    assert.strictEqual(win.calls.moveTop, 1, 'moveTop 被调用一次');

    const noMove = makeHarness(t);
    noMove.handle.enqueue(payload('b'));
    const w2 = noMove.wins[0];
    delete w2.moveTop; // 类型上可选
    assert.doesNotThrow(() => pageReady(w2));
    assert.deepStrictEqual(shown(w2), ['b'], '没有 moveTop 照常展示');

    const broken = makeHarness(t);
    broken.handle.enqueue(payload('c'));
    const w3 = broken.wins[0];
    w3.getBounds = () => { throw new Error('getBounds failed'); };
    assert.doesNotThrow(() => pageReady(w3));
    assert.deepStrictEqual(shown(w3), ['c'], '自碰失败不影响展示');
    assert.ok(broken.diags.some((l) => l.includes('getBounds failed')), '异常进诊断');
  });

  test('(c) 平台参数：非 darwin → focusable:false 且无 hasShadow / roundedCorners；darwin → focusable:true + hasShadow:false + roundedCorners:false', (t) => {
    assert.strictEqual(typeof mod.buildNotifyWindowOptions, 'function');
    for (const p of ['win32', 'linux']) {
      const o = mod.buildNotifyWindowOptions(p);
      assert.strictEqual(o.focusable, false, p + '：focusable:false');
      assert.ok(!('hasShadow' in o) && !('roundedCorners' in o), p + '：不加 darwin 专属开关');
      for (const k of ['width', 'height', 'frame', 'transparent', 'resizable', 'minimizable', 'maximizable', 'fullscreenable', 'skipTaskbar', 'show', 'backgroundColor', 'webPreferences']) {
        assert.deepStrictEqual(o[k], BASE_OPTIONS[k], p + '：' + k + ' 与 spec §5.4 一致');
      }
    }
    const mac = mod.buildNotifyWindowOptions('darwin');
    assert.strictEqual(mac.focusable, true, 'darwin：普通窗口（focusable:false 走 NSPanel 渲染白底）');
    assert.strictEqual(mac.hasShadow, false);
    assert.strictEqual(mac.roundedCorners, false);
    for (const k of ['width', 'height', 'frame', 'transparent', 'resizable', 'show', 'backgroundColor', 'webPreferences']) {
      assert.deepStrictEqual(mac[k], BASE_OPTIONS[k], 'darwin：' + k + ' 不变');
    }

    // deps.platform 注入 → 实际建窗参数
    for (const [platform, focusable] of [['darwin', true], ['win32', false]]) {
      const electron = makeFakeElectron();
      const handle = mod.createTodoNotifyWindow({
        BrowserWindow: electron.FakeBrowserWindow, screen: makeFakeScreen(), htmlPath: HTML_PATH, onAction() {}, platform,
      });
      t.after(() => handle.destroy());
      handle.ensure();
      assert.strictEqual(electron.wins[0].options.focusable, focusable, 'deps.platform=' + platform);
      assert.strictEqual('hasShadow' in electron.wins[0].options, platform === 'darwin');
    }
    // 缺省取 process.platform（测试机为 linux → 非 darwin 参数）
    const d = makeHarness(t);
    d.handle.ensure();
    assert.strictEqual(d.wins[0].options.focusable, process.platform === 'darwin');
  });

  test('(e) hide()：展示中先发 todo-notify:hide 再本地收尾（不回调）；页面随后回传的 dismiss 被忽略；非展示中不发', async (t) => {
    const h = makeHarness(t, { autoHideMs: 400 });
    h.handle.enqueue(payload('a'));
    h.handle.enqueue(payload('b'));
    const win = h.wins[0];
    pageReady(win);
    assert.deepStrictEqual(win.sent, [['todo-notify:show', payload('a')]]);
    h.handle.hide();
    assert.strictEqual(win.sent.at(-1)[0], 'todo-notify:hide', '展示中 hide：先通知页面退场');
    assert.strictEqual(win.sent.at(-1)[1], undefined, 'todo-notify:hide 无载荷');
    assert.strictEqual(win.sent.filter(([ch]) => ch === 'todo-notify:hide').length, 1, '恰发一次');
    assert.strictEqual(win.visible, false, '随后本地收尾：窗口 hide');
    assert.deepStrictEqual(h.actions, [], 'hide() 不回调 onAction');
    assert.strictEqual(h.handle.handleAction({ action: 'dismiss', id: 'a' }), false, '页面随后的 dismiss：已不在展示，忽略');
    assert.deepStrictEqual(h.actions, []);
    await waitUntil(() => shown(win).length === 2);
    assert.deepStrictEqual(shown(win), ['a', 'b'], '排队项照常继续');

    const sentCount = win.sent.length;
    h.handle.hide(); // b 展示中 → 再发一次 hide
    assert.strictEqual(win.sent.length, sentCount + 1);
    const idle = makeHarness(t);
    idle.handle.ensure();
    idle.handle.hide(); // 非展示中：不发
    assert.deepStrictEqual(idle.wins[0].sent, [], '非展示中 hide 不发 todo-notify:hide');
  });
});

// ==================== M7 macOS 不夺焦守卫 ====================

describe('M7 macOS 不夺焦守卫（darwin：focusable 普通窗口 + 聚焦后延迟 blur，桌宠同款）', () => {
  /** 建一个指定平台的窗口并返回句柄 / 假窗口 / 诊断（假定时器由用例自己 enable） */
  function build(platform, opts = {}) {
    const h = makeHarness(null, { ...opts, platform });
    const win = h.handle.ensure();
    return { ...h, win };
  }
  const focusListeners = (win) => win.winListeners.get('focus') || [];

  test('常量 NOTIFY_DARWIN_BLUR_DELAY_MS = 120', () => {
    assert.strictEqual(mod.NOTIFY_DARWIN_BLUR_DELAY_MS, 120);
  });

  test('darwin：建窗后注册 focus 监听；派发 focus 后约 120ms 才 blur（之前不 blur）', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = build('darwin');
    t.after(() => h.handle.destroy());
    assert.strictEqual(h.win.options.focusable, true, '前置：darwin 为 focusable 普通窗口');
    assert.strictEqual(focusListeners(h.win).length, 1, '建窗后注册恰好一个 focus 监听');
    h.win.emitWin('focus');
    assert.strictEqual(h.win.calls.blur, 0, 'focus 当刻不 blur');
    t.mock.timers.tick(119);
    assert.strictEqual(h.win.calls.blur, 0, '119ms 仍未 blur');
    t.mock.timers.tick(1);
    assert.strictEqual(h.win.calls.blur, 1, '120ms 到点 blur 一次');
    t.mock.timers.tick(5_000);
    assert.strictEqual(h.win.calls.blur, 1, '只 blur 一次');
  });

  test('darwin：连续两次 focus 只 blur 一次（前一个定时器被清，从最后一次 focus 起算 120ms）', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = build('darwin');
    t.after(() => h.handle.destroy());
    h.win.emitWin('focus');
    t.mock.timers.tick(100);
    h.win.emitWin('focus'); // 距第一次 100ms：清掉前一个定时器
    t.mock.timers.tick(19); // 距第一次 focus 已 119ms
    assert.strictEqual(h.win.calls.blur, 0, '前一个定时器已被清：不在第一次 focus 后 120ms 触发');
    t.mock.timers.tick(101); // 距第二次 focus 满 120ms
    assert.strictEqual(h.win.calls.blur, 1, '只 blur 一次');
  });

  test('darwin：blur 缺失或抛错都不向外抛（抛错进诊断）', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const missing = build('darwin');
    t.after(() => missing.handle.destroy());
    delete missing.win.blur; // 类型上可选
    assert.doesNotThrow(() => missing.win.emitWin('focus'));
    assert.doesNotThrow(() => t.mock.timers.tick(120));

    const throwing = build('darwin', { blurThrows: true });
    t.after(() => throwing.handle.destroy());
    assert.doesNotThrow(() => throwing.win.emitWin('focus'));
    assert.doesNotThrow(() => t.mock.timers.tick(120));
    assert.ok(throwing.diags.some((l) => l.includes('blur failed')), 'blur 抛错进诊断');
  });

  test('darwin：窗口在定时器触发前被销毁 → 不再对已销毁窗口 blur', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const h = build('darwin');
    h.win.emitWin('focus');
    h.win.destroy();
    assert.doesNotThrow(() => t.mock.timers.tick(120));
    assert.strictEqual(h.win.calls.blur, 0, '已销毁窗口不 blur');
  });

  test('非 darwin（win32 / linux）：不注册 focus 监听，从不调 blur', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const platform of ['win32', 'linux']) {
      const h = build(platform);
      t.after(() => h.handle.destroy());
      assert.strictEqual(h.win.options.focusable, false, platform + '：仍 focusable:false');
      assert.strictEqual(focusListeners(h.win).length, 0, platform + '：无 focus 监听');
      h.win.emitWin('focus'); // 即便外部派发，也没有监听
      t.mock.timers.tick(1_000);
      assert.strictEqual(h.win.calls.blur, 0, platform + '：从不 blur（靠 onShown 里的 NOACTIVATE）');
    }
  });
});

// ==================== 不抢焦点 / 异常不外抛 ====================

describe('不抢键盘焦点（spec §3-5）与异常不外抛（spec §3-7）', () => {
  test('源码不含 .show() / .focus() 调用：展示只走 showInactive()', () => {
    const src = read(MODULE_TS);
    assert.doesNotMatch(src, /\w\.show\(\)/, '不得调用 show()');
    assert.doesNotMatch(src, /\w\.focus\(\)/, '不得调用 focus()');
    assert.match(src, /showInactive\(\)/, '展示走 showInactive()');
  });

  test('showInactive 抛错：按收尾处理、不外抛、队列不卡死', async (t) => {
    const h = makeHarness(t, { showInactiveThrows: true, gapMs: 5 });
    assert.strictEqual(h.handle.enqueue(payload('a')), true);
    assert.strictEqual(h.handle.enqueue(payload('b')), true);
    const win = h.wins[0];
    assert.doesNotThrow(() => pageReady(win));
    await waitUntil(() => h.diags.filter((l) => l.includes('showInactive failed')).length >= 2);
    assert.strictEqual(h.handle.pending, 0, '两条都走完收尾，队列不卡死');
    assert.deepStrictEqual(h.actions, [], '展示失败不算 dismiss（不回调）');
  });

  test('webContents.send 抛错：按收尾处理（窗口随即 hide），不外抛', async (t) => {
    const h = makeHarness(t, { sendThrows: true });
    h.handle.enqueue(payload('a'));
    const win = h.wins[0];
    assert.doesNotThrow(() => pageReady(win));
    await tick();
    assert.strictEqual(win.visible, false, '下发失败的窗口立即收起');
    assert.ok(h.diags.some((l) => l.includes('send') || l.includes('destroyed')), '异常进诊断');
  });

  test('hide() 与 destroy()：hide 丢弃当前项（不回调）后队列继续；destroy 清理全部且之后拒绝入队', async (t) => {
    const h = makeHarness(t, { autoHideMs: 400, gapMs: 5 });
    h.handle.enqueue(payload('a'));
    h.handle.enqueue(payload('b'));
    const win = h.wins[0];
    pageReady(win);
    h.handle.hide();
    assert.strictEqual(win.visible, false);
    assert.deepStrictEqual(h.actions, [], 'hide() 不回调 onAction');
    await waitUntil(() => shown(win).length === 2);
    assert.deepStrictEqual(shown(win), ['a', 'b'], '排队项在间隔后继续展示');

    h.handle.enqueue(payload('c'));
    h.handle.destroy();
    assert.strictEqual(h.handle.pending, 0, '队列清空');
    assert.strictEqual(win.destroyed, true, '窗口销毁');
    assert.strictEqual(h.handle.enqueue(payload('d')), false, 'destroy 后拒绝入队');
    assert.strictEqual(h.handle.ensure(), null, 'destroy 后不再建窗');
    assert.strictEqual(h.wins.length, 1);
    h.handle.destroy(); // 幂等
  });
});

// ==================== M5-c 签名收敛 ====================

describe('M5-c computeNotifyBounds 签名收敛（编排裁定：删掉不参与运算的 margin）', () => {
  test('签名只剩 (workArea, W = 352, H = 150)：模块源码与转译产物都不再出现 margin，定位公式不变', () => {
    assert.doesNotMatch(read(MODULE_TS), /margin/i, '不参与运算的 margin 形参属误导性 API，应删掉（注释同步）');
    assert.doesNotMatch(mod.computeNotifyBounds.toString(), /margin/, '转译产物的形参表同样无 margin');
    assert.deepStrictEqual(
      mod.computeNotifyBounds({ x: 0, y: 0, width: 1920, height: 1040 }),
      { x: 1920 - 352, y: 1040 - 150, width: 352, height: 150 },
      '定位公式不变（留白已折算进 W/H 默认值：卡片 320×118 + 两侧 16）',
    );
    assert.deepStrictEqual(
      mod.computeNotifyBounds({ x: 100, y: 100, width: 1000, height: 600 }, 400, 200),
      { x: 700, y: 500, width: 400, height: 200 },
      'W / H 仍可注入',
    );
  });
});

// ==================== M5-d 主题闸门 ====================

/** 闸门用例工具：themeGate 返回受控 Promise（resolveGate / rejectGate 由用例驱动） */
function gateHarness(t, opts = {}) {
  const calls = [];
  let resolveGate;
  let rejectGate;
  const gatePromise = new Promise((res, rej) => { resolveGate = res; rejectGate = rej; });
  const electron = makeFakeElectron();
  const diags = [];
  const gate = (win) => {
    calls.push(['themeGate', win]);
    if (opts.syncThrows) throw new Error('gate exploded');
    return opts.nonPromise ? 'injected' : gatePromise;
  };
  const handle = mod.createTodoNotifyWindow({
    BrowserWindow: electron.FakeBrowserWindow,
    screen: makeFakeScreen(),
    htmlPath: HTML_PATH,
    onAction() {},
    ...(opts.noGate ? {} : { themeGate: gate }),
    diag: (line) => diags.push(line),
    autoHideMs: 1000,
    gapMs: 5,
  });
  if (t) t.after(() => handle.destroy());
  return { handle, wins: electron.wins, calls, diags, resolveGate, rejectGate };
}

/** 让 Promise 回调（微任务）跑完 */
const microticks = async () => { await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r)); };

describe('M5-d 主题闸门 themeGate（首条展示等主题注入完成，防首帧闪兜底紫）', () => {
  test('themeGate 未 resolve 前不 showInactive；resolve 后才展示（待展示项保留在队列）', async (t) => {
    const h = gateHarness(t);
    h.handle.enqueue(payload('a'));
    const win = h.wins[0];
    assert.deepStrictEqual(h.calls, [], '页面未就绪前不问闸门（此时 document 还不存在，注入会落空）');
    pageReady(win, 'todo-notify:ready');
    assert.strictEqual(h.calls.length, 1, '页面就绪后恰好调用一次 themeGate');
    assert.deepStrictEqual(h.calls[0], ['themeGate', win], '把窗口实例交给闸门');
    assert.strictEqual(win.calls.showInactive, 0, '闸门未开：不展示');
    assert.deepStrictEqual(win.sent, [], '闸门未开：不下发 show');
    assert.strictEqual(h.handle.pending, 1, '待展示项仍在队列，不丢');
    // 诊断链路（实机归因用）：建窗 → 页面就绪等闸门 → 闸门通过
    assert.ok(h.diags.some((l) => l.includes('提醒窗已创建')), '建窗落诊断');
    assert.ok(h.diags.some((l) => l.includes('等待主题闸门')), '页面就绪、等闸门落诊断');
    assert.ok(!h.diags.some((l) => l.includes('主题闸门通过')), '未 resolve 不记通过');
    h.resolveGate();
    await microticks();
    assert.ok(h.diags.some((l) => l.includes('主题闸门通过')), '闸门通过落诊断');
    assert.strictEqual(win.calls.showInactive, 1, '闸门 resolve 后展示');
    assert.deepStrictEqual(shown(win), ['a']);
    assert.strictEqual(h.handle.pending, 0);
  });

  test('闸门等待期间入队的条目在开闸后立即展示（只展示一次）', async (t) => {
    const h = gateHarness(t);
    const win0 = h.handle.ensure();
    pageReady(win0, 'todo-notify:ready');
    assert.strictEqual(win0.calls.showInactive, 0);
    h.handle.enqueue(payload('a'));
    h.handle.enqueue(payload('b'));
    assert.strictEqual(win0.calls.showInactive, 0, '开闸前不展示');
    assert.strictEqual(h.handle.pending, 2);
    h.resolveGate();
    await microticks();
    assert.deepStrictEqual(shown(win0), ['a'], '开闸后立即展示队首');
    assert.strictEqual(h.handle.pending, 1);
  });

  test('每窗只调一次 themeGate：握手与 did-finish-load 相继到达、后续多条展示都不再调', async (t) => {
    const h = gateHarness(t);
    h.handle.enqueue(payload('a'));
    h.handle.enqueue(payload('b'));
    const win = h.wins[0];
    pageReady(win, 'todo-notify:ready');
    h.resolveGate();
    await microticks();
    pageReady(win, 'did-finish-load'); // 同一页面的第二个就绪信号
    assert.strictEqual(h.calls.length, 1, '重复就绪信号不再调闸门');
    assert.strictEqual(h.handle.handleAction({ action: 'dismiss', id: 'a' }), true);
    await waitUntil(() => shown(win).length === 2);
    assert.deepStrictEqual(shown(win), ['a', 'b']);
    assert.strictEqual(h.calls.length, 1, '后续展示不再调闸门');
  });

  test('窗口重建后对新窗再调一次（每窗一次）', async (t) => {
    const h = gateHarness(t);
    h.handle.enqueue(payload('a'));
    const w1 = h.wins[0];
    pageReady(w1, 'todo-notify:ready');
    h.resolveGate();
    await microticks();
    assert.deepStrictEqual(shown(w1), ['a']);
    w1.destroy();
    h.handle.enqueue(payload('b'));
    const w2 = h.wins[1];
    assert.notStrictEqual(w2, w1);
    pageReady(w2, 'todo-notify:ready');
    assert.strictEqual(h.calls.length, 2, '新窗口重新过一次闸门');
    assert.deepStrictEqual(h.calls[1], ['themeGate', w2]);
    await microticks();
    assert.deepStrictEqual(shown(w2), ['b'], '新窗闸门（同一 Promise，已 resolve）通过后展示');
  });

  test('themeGate reject → 视为通过，不阻塞展示', async (t) => {
    const h = gateHarness(t);
    h.handle.enqueue(payload('a'));
    const win = h.wins[0];
    pageReady(win, 'todo-notify:ready');
    assert.strictEqual(win.calls.showInactive, 0);
    h.rejectGate(new Error('inject failed'));
    assert.doesNotReject(() => microticks());
    await microticks();
    assert.deepStrictEqual(shown(win), ['a'], '注入失败也照常展示（主题回落页面默认值）');
  });

  test('themeGate 同步抛错 / 返回非 Promise → 视为通过，不外抛', async (t) => {
    const thrown = gateHarness(t, { syncThrows: true });
    thrown.handle.enqueue(payload('a'));
    assert.doesNotThrow(() => pageReady(thrown.wins[0], 'todo-notify:ready'));
    await microticks();
    assert.deepStrictEqual(shown(thrown.wins[0]), ['a']);

    const sync = gateHarness(t, { nonPromise: true });
    sync.handle.enqueue(payload('b'));
    assert.doesNotThrow(() => pageReady(sync.wins[0], 'did-finish-load'));
    assert.deepStrictEqual(shown(sync.wins[0]), ['b'], '非 Promise 返回值：当场视为通过');
  });

  test('缺省 themeGate：无闸门不阻塞（懒建排队路径不变）', async (t) => {
    const h = gateHarness(t, { noGate: true });
    h.handle.enqueue(payload('a'));
    const win = h.wins[0];
    assert.strictEqual(win.calls.showInactive, 0, '未就绪不展示');
    pageReady(win, 'todo-notify:ready');
    assert.deepStrictEqual(shown(win), ['a'], '页面就绪即展示');
    assert.deepStrictEqual(h.calls, []);
    assert.ok(h.diags.some((l) => l.includes('页面就绪') && !l.includes('等待主题闸门')), '无闸门：就绪诊断不带「等待」');
  });

  test('闸门等待期间窗口被销毁：迟到的 resolve 不触发展示（陈旧窗口回调被忽略）', async (t) => {
    const h = gateHarness(t);
    h.handle.enqueue(payload('a'));
    const win = h.wins[0];
    pageReady(win, 'todo-notify:ready');
    win.destroy();
    h.resolveGate();
    await microticks();
    assert.deepStrictEqual(shown(win), [], '已销毁的窗口不展示');
    assert.strictEqual(h.wins.length, 1, '迟到回调不触发重建');

    const h2 = gateHarness(null);
    h2.handle.enqueue(payload('b'));
    pageReady(h2.wins[0], 'todo-notify:ready');
    h2.handle.destroy();
    h2.resolveGate();
    await microticks();
    assert.deepStrictEqual(shown(h2.wins[0]), [], 'destroy 后迟到回调同样不展示');
  });
});
