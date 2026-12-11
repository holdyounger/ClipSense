'use strict';
/**
 * @file todo-reminder-main.contract.test.js
 * @brief 待办手动添加与到期提醒 · 主进程接线契约（REQ-20261207 M4）
 * @author Montarius
 * @date 2026-12-07
 *
 * 做法（不依赖 dist，行号漂移不影响）：
 *   ① 源码契约：读 src/main/index.ts / src/renderer/preload.ts，按锚点切片正则断言；
 *   ② 可执行片段：按方法名抽取 index.ts 的方法体（签名单行 + 体到首个 2 空格缩进的 `}`），
 *      经 typescript.transpileModule 转成类后真执行，this 用可记录的桩；
 *   ③ todo:create 校验直接真执行 src/main/todo-reminder.ts 的 normalizeManualTodo（src 转译）。
 *
 * 覆盖 plan §4 M4：IPC 通道与载荷；扫描器 5s；resume 触发；「查看」= forceShow + todo:focus；
 * 扫描器异常被捕获；init 在 loadFromStorage 之后且被 try/catch 包住；todo:create 校验。
 * M5（2026-12-07 编排裁定）：升级首启一次性迁移（不补弹存量过期待办）；启动后 3s 空闲预热提醒窗；
 * 主题闸门 index 侧（_themeGateForWindow）。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.isAbsolute(p) ? p : path.join(ROOT, p), 'utf8');
const main = read(process.env.CS_INDEX_TS || 'src/main/index.ts');
const preload = read('src/renderer/preload.ts');

// ---------------- 纯逻辑模块装载（src 转译，零依赖） ----------------

let pure = {};
try {
  const out = ts.transpileModule(read('src/main/todo-reminder.ts'), {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const m = { exports: {} };
  new Function('exports', 'require', 'module', out)(m.exports, () => { throw new Error('todo-reminder 不得依赖模块'); }, m);
  pure = m.exports;
} catch (_) { pure = {}; }

/**
 * 抽取 index.ts 方法并转成可执行函数。
 * @param {string} name 方法名（签名须单行且不含 `{`，返回类型用 void / 类型别名）
 * @param {object} [freeVars] 方法体引用的模块级标识符 → 桩
 * @return {Function} 以 .call(ctx, ...) 调用的方法
 */
function loadMethod(name, freeVars = {}) {
  const m = new RegExp('\\n  ' + name + '\\(([^\\n]*)\\)([^\\n{]*)\\{([\\s\\S]*?)\\n  \\}').exec(main);
  assert.ok(m, 'index.ts 未找到方法 ' + name + '（签名须单行）');
  const out = ts.transpileModule('class _T {\n  ' + name + '(' + m[1] + ')' + m[2] + '{' + m[3] + '\n}\n', {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const keys = Object.keys(freeVars);
  const T = new Function(...keys, out + '\nreturn _T;')(...keys.map((k) => freeVars[k]));
  return T.prototype[name];
}

/**
 * 取 index.ts 方法的完整源码文本（签名单行 → 首个 2 空格缩进的 `}`）。
 * 源码契约切片一律用它，方法因需求迭代变长时断言不受影响。
 * @param {string} name 方法名
 * @return {string} 方法源码（含签名的 "\n  name(...)" 起始换行）
 */
function methodSource(name) {
  const m = new RegExp('\\n  ' + name + '\\(([^\\n]*)\\)([^\\n{]*)\\{([\\s\\S]*?)\\n  \\}').exec(main);
  assert.ok(m, 'index.ts 未找到方法 ' + name + '（签名须单行）');
  return m[0];
}

/** 可记录的诊断出口 */
function makeDiag() {
  const lines = [];
  const fn = (line) => lines.push(String(line));
  return { lines, fn };
}

/**
 * 取 ipcMain.on(channel, …) 这一条注册语句的源码（语句起点 → 其后的首个空行；语句须自平衡）。
 * 用于把单个 IPC handler 抽出来真执行。
 * @param {string} channel 通道名
 * @return {string} 注册语句源码
 */
function handlerSource(channel) {
  const at = main.indexOf("ipcMain.on('" + channel + "'");
  assert.ok(at !== -1, 'index.ts 未注册 ipcMain.on ' + channel);
  const end = main.indexOf('\n\n', at);
  assert.ok(end > at, 'ipcMain.on ' + channel + ' 之后应有空行作为语句边界');
  return main.slice(at, end);
}

// ==================== ① IPC 通道与载荷形态 ====================

describe('IPC 通道与载荷形态（spec §5.2）', () => {
  test("todo:create：主进程 handle → _createTodo；preload createTodo invoke 同名通道", () => {
    assert.match(main, /ipcMain\.handle\('todo:create', \(_e, todo: unknown\) => this\._createTodo\(todo\)\);/);
    assert.match(preload, /createTodo: \(todo: unknown\): Promise<IpcResult> =>\s*ipcRenderer\.invoke\('todo:create', todo\) as Promise<IpcResult>/);
  });

  test('todo-notify:action：先校验 event.sender 是提醒窗自己的 webContents，再转 _todoNotify.handleAction（句柄缺席静默）', () => {
    const block = handlerSource('todo-notify:action');
    assert.match(block, /this\._todoNotify\?\.isSender\(event\.sender\)/, '评审 R-21：只认提醒窗自己的页面');
    assert.match(block, /this\._todoNotify\.handleAction\(payload\)/, '通过校验才转交');
    assert.doesNotMatch(block, /path|fetch|http/, '零路径、零出网');
  });

  test('todo-notify:action 真执行：sender 是提醒窗 → handleAction；其他渲染进程 → 丢弃；句柄缺席静默', () => {
    const stmt = handlerSource('todo-notify:action');
    const out = ts.transpileModule('class _H {\n  register(ipcMain) {\n' + stmt + '\n  }\n}\n', {
      compilerOptions: { target: ts.ScriptTarget.ES2020 },
    }).outputText;
    const H = new Function(out + '\nreturn _H;')();
    const listeners = {};
    const ipcMain = { on: (channel, fn) => { listeners[channel] = fn; } };
    const sent = [];
    H.prototype.register.call(
      { _todoNotify: { isSender: (wc) => wc === 'NOTIFY-WC', handleAction: (p) => sent.push(p) } },
      ipcMain,
    );
    const listener = listeners['todo-notify:action'];
    assert.strictEqual(typeof listener, 'function');
    listener({ sender: 'NOTIFY-WC' }, { action: 'done', id: 'a' });
    assert.deepStrictEqual(sent, [{ action: 'done', id: 'a' }], '提醒窗自己的页面 → 转交');
    listener({ sender: 'MAIN-PANEL-WC' }, { action: 'done', id: 'a' });
    listener({ sender: 'TRAY-MENU-WC' }, { action: 'dismiss', id: 'a' });
    assert.strictEqual(sent.length, 1, '其他渲染进程发来的同名消息一律丢弃');
    // 句柄缺席（初始化失败）：静默
    const listeners2 = {};
    H.prototype.register.call({ _todoNotify: null }, { on: (channel, fn) => { listeners2[channel] = fn; } });
    assert.doesNotThrow(() => listeners2['todo-notify:action']({ sender: 'NOTIFY-WC' }, { action: 'open', id: 'x' }));
  });

  test("todo:focus：主进程推送 + preload onTodoFocus 订阅（渲染层切待办视图并高亮）", () => {
    assert.match(preload, /onTodoFocus: \(callback: \(id: string\) => void\): void =>\s*subscribe<string>\('todo:focus', callback\)/);
    const focus = main.slice(main.indexOf('\n  _focusTodo(id: string): void {'), main.indexOf('\n  _focusTodo(id: string): void {') + 900);
    assert.match(focus, /webContents\.send\('todo:focus', id\)/, '主进程应推送 todo:focus');
  });

  test('两条新 handler 只收纯数据：零路径、零出网', () => {
    const handlers = main.split('\n').filter((l) => l.includes("ipcMain.handle('todo:create'") || l.includes("ipcMain.on('todo-notify:action'"));
    assert.strictEqual(handlers.length, 2);
    for (const line of handlers) assert.doesNotMatch(line, /path|fetch|http|require\(|shell\./, line.trim());
  });

  test('既有 todo 三件套「零路径」守卫不受新增 handler 影响（500 字符切片内不夹带新代码）', () => {
    const at = main.indexOf("ipcMain.handle('set-item-todo'");
    assert.ok(at !== -1);
    const block = main.slice(at, at + 500);
    assert.doesNotMatch(block, /path|fetch|http|https/, 'set-item-todo 之后 500 字符内不得出现路径 / 网络字样');
  });
});

// ==================== ② 扫描器 / resume / 生命周期挂点 ====================

describe('扫描器与生命周期挂点', () => {
  test('5s 扫描器：_initTodoReminder 先跑升级首启迁移，再以 setInterval(…, TODO_REMINDER_SCAN_MS) 驱动 _scanTodoReminders，常量 = 5000', () => {
    const scanMs = /const TODO_REMINDER_SCAN_MS = (\d+);/.exec(main);
    assert.ok(scanMs, '应声明扫描间隔常量');
    assert.strictEqual(Number(scanMs[1]), 5000);
    const body = methodSource('_initTodoReminder');
    assert.match(body, /setInterval\(\(\) => this\._scanTodoReminders\(\), TODO_REMINDER_SCAN_MS\)/);
    assert.match(body, /this\._todoReminderTimer = setInterval\(/, '定时器句柄落到字段（退出时可清）');
    const bootstrapAt = body.indexOf('this._bootstrapTodoReminderOnce();');
    assert.ok(bootstrapAt !== -1, '_initTodoReminder 开头应调用升级首启迁移');
    assert.ok(bootstrapAt < body.indexOf('setInterval('), '迁移须先于扫描器启动');
    assert.ok(bootstrapAt < body.indexOf('createTodoNotifyWindow('), '迁移须先于句柄创建');
  });

  test('空闲预热：_initTodoReminder 起 setTimeout(…, TODO_NOTIFY_WARMUP_MS) 预建提醒窗，常量 = 3000 且早于首次扫描，并 unref', () => {
    const warmMs = /const TODO_NOTIFY_WARMUP_MS = (\d+);/.exec(main);
    assert.ok(warmMs, '应声明预热延时常量 TODO_NOTIFY_WARMUP_MS');
    assert.strictEqual(Number(warmMs[1]), 3000);
    assert.ok(Number(warmMs[1]) < 5000, '预热须早于首次扫描（init 后 5s），保证页面在首条提醒前就绪');
    const body = methodSource('_initTodoReminder');
    assert.match(body, /this\._todoNotifyWarmupTimer = setTimeout\(/, '预热定时器句柄落到字段');
    assert.match(body, /\}, TODO_NOTIFY_WARMUP_MS\);/, '延时取常量');
    assert.match(body, /this\._todoNotify\?\.ensure\(\);/, '到点 ensure() 建窗');
    assert.match(body, /\.unref\(\)/, 'unref：不拖住进程退出');
    assert.match(main, /_todoNotifyWarmupTimer: ReturnType<typeof setTimeout> \| null = null;/, '字段声明');
  });

  test("睡眠唤醒补发：既有 powerMonitor.on('resume') 监听内追加一次 _scanTodoReminders()", () => {
    const at = main.indexOf("powerMonitor.on('resume'");
    assert.ok(at !== -1, 'resume 监听应存在');
    const block = main.slice(at, main.indexOf('\n    });', at));
    assert.match(block, /this\._scanTodoReminders\(\);/, 'resume 回调内应触发补扫');
    assert.match(block, /this\.petStage\.setAlwaysOnTop\(true\)/, '既有置顶重申逻辑保留');
  });

  test('init 在历史恢复（loadFromStorage）之后调用 _initTodoReminder，且被 try/catch 包住（异常只 _modDiag）', () => {
    const restore = main.indexOf('this.monitor.loadFromStorage()');
    const init = main.indexOf('this._initTodoReminder();');
    assert.ok(restore !== -1 && init !== -1);
    assert.ok(restore < init, '先恢复历史，再初始化提醒');
    assert.match(main, /try \{\s*this\._initTodoReminder\(\);\s*\} catch \(err\) \{\s*_modDiag\(/, '初始化调用须被 try/catch 包住并落诊断');
  });

  test('退出清理：before-quit 调用 _disposeTodoReminder（停扫描器 + 销毁提醒窗）', () => {
    const at = main.indexOf("app.on('before-quit'");
    assert.ok(at !== -1);
    const block = main.slice(at, main.indexOf('\n});', at));
    assert.match(block, /spikeApp\._disposeTodoReminder\(\);/);
    assert.match(block, /spikeApp\.monitor\.stop\(\);/, '既有清理保留');
  });

  test('_initTodoReminder 真执行：先跑升级首启迁移 → 建句柄（依赖注入 + 主题闸门）→ 3s 预热（unref）→ 5s 扫描器', async () => {
    const scanMs = Number(/const TODO_REMINDER_SCAN_MS = (\d+);/.exec(main)[1]);
    const warmMatch = /const TODO_NOTIFY_WARMUP_MS = (\d+);/.exec(main);
    assert.ok(warmMatch, '应声明预热延时常量 TODO_NOTIFY_WARMUP_MS');
    const warmMs = Number(warmMatch[1]);
    const captured = {};
    const calls = [];
    let ensureCalls = 0;
    let unrefCalls = 0;
    const fakeHandle = { enqueue() {}, destroy() {}, ensure: () => { ensureCalls++; return 'WIN'; } };
    const intervals = [];
    const timeouts = [];
    const run = loadMethod('_initTodoReminder', {
      createTodoNotifyWindow: (deps) => { calls.push('createHandle'); captured.deps = deps; return fakeHandle; },
      path,
      __dirname: '/fake/dist/main',
      setInterval: (fn, ms) => { intervals.push({ fn, ms }); return 777; },
      setTimeout: (fn, ms) => { const timer = { fn, ms, unref: () => { unrefCalls++; } }; timeouts.push(timer); return timer; },
      TODO_REMINDER_SCAN_MS: scanMs,
      TODO_NOTIFY_WARMUP_MS: warmMs,
      BrowserWindow: 'FAKE-BW',
      screen: 'FAKE-SCREEN',
      _modDiag: (line) => { captured.diagLine = line; },
    });
    const ctx = {
      _todoNotify: null,
      _todoReminderTimer: null,
      _todoNotifyWarmupTimer: null,
      _bootstrapTodoReminderOnce: () => { calls.push('bootstrap'); return 0; },
      _hookThemeInjection: (win) => { captured.hooked = win; },
      _applyThemeToWindow: (win) => { (captured.applied = captured.applied || []).push(win); },
      _themeGateForWindow: (win) => { calls.push('themeGate'); return Promise.resolve('gated:' + (win && win.id)); },
      _applyNoActivate: (w) => { (captured.noActivate = captured.noActivate || []).push(w); },
      _onTodoNotifyAction: (action, id) => { captured.action = [action, id]; },
      _scanTodoReminders: () => { captured.scanned = (captured.scanned || 0) + 1; },
    };
    run.call(ctx);
    assert.deepStrictEqual(calls, ['bootstrap', 'createHandle'], '迁移先于句柄创建（也就先于扫描器启动）');
    assert.strictEqual(ctx._todoNotify, fakeHandle);
    assert.strictEqual(ctx._todoReminderTimer, 777);
    assert.deepStrictEqual(intervals.map((x) => x.ms), [scanMs], '恰好一个 5000ms 扫描定时器');
    intervals[0].fn();
    intervals[0].fn();
    assert.strictEqual(captured.scanned, 2, '定时器回调驱动扫描');
    // 空闲预热（M5-b）：init 时不建窗，3s 后 ensure()，页面与主题在首次扫描（5s）前就绪
    assert.deepStrictEqual(timeouts.map((x) => x.ms), [warmMs], '恰好一个预热定时器');
    assert.strictEqual(warmMs, 3000);
    assert.strictEqual(unrefCalls, 1, '预热定时器 unref（不拖住进程退出）');
    assert.strictEqual(ctx._todoNotifyWarmupTimer, timeouts[0], '预热定时器句柄落到字段（退出时可清）');
    assert.strictEqual(ensureCalls, 0, 'init 时不立即建窗（不拖慢开机首秒）');
    timeouts[0].fn();
    assert.strictEqual(ensureCalls, 1, '到点预热：ensure() 建窗');
    assert.strictEqual(ctx._todoNotifyWarmupTimer, null, '到点后字段复位');
    assert.strictEqual(captured.deps.htmlPath, path.join('/fake/dist', 'renderer', 'todo-notify.html'));
    const onceEvents = [];
    const win = { id: 'w1', isDestroyed: () => false, webContents: { once: (event, fn) => { onceEvents.push([event, fn]); } } };
    captured.deps.onCreated(win);
    assert.strictEqual(captured.hooked, win, 'onCreated 走既有 _hookThemeInjection');
    // 二保险：握手时刻补注入一次（幂等）；首条展示的「等注入完成」由主题闸门负责（见 M5-d）
    const readyHook = onceEvents.find(([event]) => event === 'todo-notify:ready');
    assert.ok(readyHook, 'onCreated 应在握手时刻补挂一次主题注入');
    readyHook[1]();
    assert.deepStrictEqual(captured.applied, [win], '握手监听触发 _applyThemeToWindow');
    // 主题闸门（M5-d）：deps 提供 themeGate，转交 _themeGateForWindow 并返回其 Promise；
    // 何时调用由句柄模块决定（页面就绪后、首次展示前，每窗一次）
    assert.strictEqual(typeof captured.deps.themeGate, 'function', 'deps 应提供 themeGate');
    assert.deepStrictEqual(calls.filter((c) => c === 'themeGate'), [], 'init 时不调闸门');
    assert.strictEqual(await captured.deps.themeGate(win), 'gated:w1', '闸门转交 _themeGateForWindow 并返回其 Promise');
    assert.deepStrictEqual(calls.filter((c) => c === 'themeGate').length, 1, '调用一次转交一次');
    captured.deps.onAction('done', 't-1');
    assert.deepStrictEqual(captured.action, ['done', 't-1'], '动作回调转交 _onTodoNotifyAction');
    assert.strictEqual(captured.deps.BrowserWindow, 'FAKE-BW', 'electron 经参数注入');
    assert.strictEqual(captured.deps.screen, 'FAKE-SCREEN');
    captured.deps.diag('probe');
    assert.strictEqual(captured.diagLine, '[TodoNotify] probe', '诊断出口带模块前缀');
    // M6-7(a)：每次展示后的钩子 → 重申 NOACTIVATE（桌宠 / 主面板同款配方）
    assert.strictEqual(typeof captured.deps.onShown, 'function', 'deps 应提供 onShown');
    captured.deps.onShown(win);
    assert.deepStrictEqual(captured.noActivate, [win], 'onShown 转交 _applyNoActivate');
    // M6-7(c)：平台经 deps 注入（缺省 process.platform）
    assert.strictEqual(captured.deps.platform, process.platform);
    // M6-3：出队前复核钩子（语义见下一条用例）
    assert.strictEqual(typeof captured.deps.shouldShow, 'function', 'deps 应提供 shouldShow');
  });

  test('M6-3 出队前复核（index 侧 shouldShow）：条目存在 ∧ 带 todo ∧ 未完成 才展示', () => {
    const captured = {};
    const run = loadMethod('_initTodoReminder', {
      createTodoNotifyWindow: (deps) => { captured.deps = deps; return { enqueue() {}, destroy() {}, ensure() {} }; },
      path,
      __dirname: '/fake/dist/main',
      setInterval: () => 1,
      setTimeout: () => ({ unref() {} }),
      TODO_REMINDER_SCAN_MS: 5000,
      TODO_NOTIFY_WARMUP_MS: 3000,
      BrowserWindow: 'FAKE-BW',
      screen: 'FAKE-SCREEN',
      _modDiag: () => {},
    });
    const history = [
      todoItem('pending', { title: 'a', completed: false, dueAt: NOW - MIN }),
      todoItem('done', { title: 'b', completed: true, dueAt: NOW - MIN }),
      { id: 'clip', type: 'text', text: '普通剪贴板条目', timestamp: NOW },
    ];
    const ctx = {
      _todoNotify: null,
      _todoReminderTimer: null,
      _todoNotifyWarmupTimer: null,
      _bootstrapTodoReminderOnce: () => 0,
      monitor: { getHistory: () => history },
      _hookThemeInjection() {},
      _applyThemeToWindow() {},
      _themeGateForWindow: () => Promise.resolve(),
      _onTodoNotifyAction() {},
    };
    run.call(ctx);
    const shouldShow = captured.deps.shouldShow;
    assert.strictEqual(typeof shouldShow, 'function', 'deps 应提供 shouldShow');
    assert.strictEqual(shouldShow('pending'), true, '存在 ∧ 带 todo ∧ 未完成 → 展示');
    assert.strictEqual(shouldShow('done'), false, '排队期间已勾选完成 → 不展示');
    assert.strictEqual(shouldShow('clip'), false, '不带 todo → 不展示');
    assert.strictEqual(shouldShow('deleted'), false, '排队期间已删除（查无此条）→ 不展示');
  });

  test('_disposeTodoReminder 真执行：清扫描器与预热定时器 + 销毁句柄 + 字段复位；重复调用无副作用；预热已触发过也安全', () => {
    const cleared = [];
    const record = (id) => cleared.push(id);
    const run = loadMethod('_disposeTodoReminder', { clearInterval: record, clearTimeout: record });
    let destroyed = 0;
    const ctx = { _todoReminderTimer: 777, _todoNotifyWarmupTimer: 888, _todoNotify: { destroy: () => { destroyed++; } } };
    run.call(ctx);
    assert.deepStrictEqual(cleared.slice().sort(), [777, 888], '扫描器与预热定时器都清');
    assert.strictEqual(destroyed, 1);
    assert.strictEqual(ctx._todoReminderTimer, null);
    assert.strictEqual(ctx._todoNotifyWarmupTimer, null);
    assert.strictEqual(ctx._todoNotify, null);
    run.call(ctx); // 幂等
    assert.deepStrictEqual(cleared.slice().sort(), [777, 888]);
    assert.strictEqual(destroyed, 1);

    const fired = { _todoReminderTimer: null, _todoNotifyWarmupTimer: null, _todoNotify: { destroy: () => { destroyed++; } } };
    run.call(fired); // 预热已触发过（字段已复位）：无定时器可清
    assert.deepStrictEqual(cleared.slice().sort(), [777, 888]);
    assert.strictEqual(destroyed, 2);
  });
});

// ==================== M5-a 升级首启一次性迁移 ====================

describe('M5-a 升级首启一次性迁移（_bootstrapTodoReminderOnce：提醒功能从升级后首启此刻起算）', () => {
  const MIN = 60_000;

  /** 可编排的 storage / monitor 桩：cfg.value 为 _readConfig() 返回值 */
  function harness(cfg = {}, history = []) {
    const calls = [];
    const diag = makeDiag();
    const run = loadMethod('_bootstrapTodoReminderOnce', { effectiveReminderAt: pure.effectiveReminderAt, _modDiag: diag.fn });
    const storage = {
      _readConfig: () => { if (cfg.readThrows) throw new Error('read failed'); return cfg.value; },
      _writeConfig: (patch) => { if (cfg.writeThrows) throw new Error('write failed'); calls.push(['write', patch]); },
    };
    const monitor = {
      getHistory: () => { calls.push(['getHistory']); return history; },
      markTodoReminded: (id, at) => { calls.push(['mark', id, at]); return cfg.markResult || { ok: true }; },
    };
    const ctx = { storage, monitor };
    return { calls, diag, ctx, boot: () => run.call(ctx) };
  }
  const item = (id, todo) => ({ id, type: 'text', text: id, timestamp: 0, todo });
  const overdue = () => item('overdue', { title: 'a', completed: false, dueAt: Date.now() - MIN });
  const WRITES = (calls) => calls.filter((c) => c[0] === 'write');

  test('首次（配置无键）：只标记「未完成 ∧ 已过生效时间 ∧ remindedFor ≠ 生效时间」的待办，随后写键一次，返回条数并落一行诊断', () => {
    const now = Date.now();
    const duePast = now - 5 * MIN;
    const snoozePast = now - MIN;
    const veryOld = now - 72 * MIN;
    const h = harness({ value: { lang: 'zh-CN', petClickSummon: false } }, [
      item('overdue', { title: 'a', completed: false, dueAt: duePast }),
      item('done', { title: 'b', completed: true, dueAt: duePast }),
      item('future', { title: 'c', completed: false, dueAt: now + 60 * MIN }),
      item('nodue', { title: 'd', completed: false }),
      item('seen', { title: 'e', completed: false, dueAt: duePast, remindedFor: duePast }),
      item('snoozed', { title: 'f', completed: false, dueAt: now - 30 * MIN, snoozeUntil: snoozePast }),
      item('veryold', { title: 'g', completed: false, dueAt: veryOld }),
      { id: 'clip', type: 'text', text: '普通剪贴板条目', timestamp: 0 },
      null, // 脏数据防御
    ]);
    assert.strictEqual(h.boot(), 3, '标记 3 条：overdue + snoozed + veryold（存量不看 24h 窗口：提醒从此刻起算）');
    assert.deepStrictEqual(h.calls, [
      ['getHistory'],
      ['mark', 'overdue', duePast],
      ['mark', 'snoozed', snoozePast], // 生效时间取 snoozeUntil
      ['mark', 'veryold', veryOld],
      ['write', { todoReminderBootstrapped: true }], // 键名与既有配置键同为 camelCase 扁平键
    ], '先标记后写键；已完成 / 未来 / 无数值 dueAt / 已提醒过 / 非待办条目不碰');
    assert.strictEqual(h.diag.lines.length, 1, '恰好一行诊断');
    assert.match(h.diag.lines[0], /3/);
  });

  test('一次性：配置键已为 true → 返回 0，不遍历、不标记、不写键、不落诊断', () => {
    const h = harness({ value: { todoReminderBootstrapped: true } }, [overdue()]);
    assert.strictEqual(h.boot(), 0);
    assert.deepStrictEqual(h.calls, [], '已迁移过：完全不动（此后重启 / 唤醒按 spec C4 正常补发）');
    assert.deepStrictEqual(h.diag.lines, []);
  });

  test('配置键非 true（false / 字符串 / 数字 / 缺键）→ 视为未迁移', () => {
    for (const value of [{ todoReminderBootstrapped: false }, { todoReminderBootstrapped: 'true' }, { todoReminderBootstrapped: 1 }, {}]) {
      const h = harness({ value }, [overdue()]);
      assert.strictEqual(h.boot(), 1, '应标记 1 条：' + JSON.stringify(value));
      assert.deepStrictEqual(WRITES(h.calls), [['write', { todoReminderBootstrapped: true }]]);
    }
  });

  test('_readConfig() 返回非对象 / undefined / null / 数组 → 防御：视为未迁移，照常标记并写键', () => {
    for (const value of [undefined, null, 'x', 42, [], () => {}]) {
      const h = harness({ value }, [overdue()]);
      assert.strictEqual(h.boot(), 1, '应标记 1 条：' + String(value));
      assert.deepStrictEqual(WRITES(h.calls), [['write', { todoReminderBootstrapped: true }]]);
    }
  });

  test('读配置抛错：不外抛，按「尚未迁移」处理（多标不多弹），诊断记录', () => {
    const duePast = Date.now() - MIN;
    const h = harness({ readThrows: true }, [item('overdue', { title: 'a', completed: false, dueAt: duePast })]);
    assert.strictEqual(h.boot(), 1);
    assert.deepStrictEqual(h.calls.filter((c) => c[0] === 'mark'), [['mark', 'overdue', duePast]]);
    assert.strictEqual(WRITES(h.calls).length, 1, '仍写键');
    assert.ok(h.diag.lines.some((l) => l.includes('read failed')), '读失败进诊断');
  });

  test('写配置抛错：不外抛，返回标记条数，诊断记录', () => {
    const h = harness({ writeThrows: true }, [overdue()]);
    assert.strictEqual(h.boot(), 1, '标记条数照常返回');
    assert.strictEqual(h.calls.filter((c) => c[0] === 'mark').length, 1);
    assert.ok(h.diag.lines.some((l) => l.includes('write failed')), '写失败进诊断');
  });

  test('空历史（全新安装）：标记 0 条仍写键；标记失败不计入条数、不外抛，迁移仍写键', () => {
    const empty = harness({ value: {} }, []);
    assert.strictEqual(empty.boot(), 0);
    assert.deepStrictEqual(empty.calls, [['getHistory'], ['write', { todoReminderBootstrapped: true }]]);

    const failing = harness({ markResult: { ok: false, error: '未找到该条目' } }, [overdue()]);
    assert.strictEqual(failing.boot(), 0, 'markTodoReminded 返回 ok=false 不计数');
    assert.strictEqual(WRITES(failing.calls).length, 1, '迁移仍视为完成（写键，保证只跑一次）');
  });

  test('源码契约：签名单行返回条数；写键 todoReminderBootstrapped；读 / 写各自 try/catch 且只落 _modDiag', () => {
    const body = methodSource('_bootstrapTodoReminderOnce');
    assert.match(body.slice(0, body.indexOf('{')), /_bootstrapTodoReminderOnce\(\): number\s*$/, '签名单行、返回标记条数');
    assert.match(body, /try \{\s*const cfg = this\.storage\._readConfig\(\);[^}]*\} catch \(err\) \{\s*_modDiag\(/, '读配置独立 try/catch');
    assert.match(body, /try \{\s*this\.storage\._writeConfig\(\{ todoReminderBootstrapped: true \}\);\s*\} catch \(err\) \{\s*_modDiag\(/, '写配置独立 try/catch');
  });
});

// ==================== M5-d 主题闸门（index.ts 侧） ====================

describe('M5-d 主题闸门（index.ts 侧 _themeGateForWindow）', () => {
  /** 真实 theme.ts 纯函数（src 转译，零依赖）：themeInjectScript / deriveTheme */
  const theme = (() => {
    try {
      const out = ts.transpileModule(read('src/main/theme.ts'), {
        compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
      }).outputText;
      const m = { exports: {} };
      new Function('exports', 'require', 'module', out)(m.exports, () => { throw new Error('theme.ts 不得依赖模块'); }, m);
      return m.exports;
    } catch (_) { return {}; }
  })();

  /** 可编排的窗口桩：记录注入脚本；rejects / syncThrows / destroyed 故障注入 */
  function harness(over = {}) {
    const scripts = [];
    const state = { themeColor: '#3366ff', themeBorderColor: null, themeTitleColor: null };
    const win = {
      isDestroyed: () => !!over.destroyed,
      webContents: {
        executeJavaScript: (code) => {
          scripts.push(code);
          if (over.syncThrows) throw new Error('sync boom');
          return over.rejects ? Promise.reject(new Error('frame gone')) : Promise.resolve('ok');
        },
      },
    };
    const run = loadMethod('_themeGateForWindow', { themeInjectScript: theme.themeInjectScript, deriveTheme: theme.deriveTheme });
    const ctx = { _getThemeOverrides: () => state };
    return { run, ctx, win, scripts };
  }

  test('执行一次主题注入脚本并返回其 Promise：脚本与 _applyThemeToWindow 同源（themeInjectScript + deriveTheme + _getThemeOverrides）', async () => {
    assert.strictEqual(typeof theme.themeInjectScript, 'function', 'theme.ts 应可从 src 转译装载');
    const h = harness();
    const p = h.run.call(h.ctx, h.win);
    assert.strictEqual(typeof p.then, 'function', '返回 Promise（供闸门等待）');
    assert.strictEqual(h.scripts.length, 1, '只注入一次');
    assert.strictEqual(
      h.scripts[0],
      theme.themeInjectScript(theme.deriveTheme('#3366ff', { border: null, title: null })),
      '与 _applyThemeToWindow 同一注入脚本',
    );
    assert.match(h.scripts[0], /setProperty\('--accent'/);
    assert.strictEqual(await p, 'ok', '随 executeJavaScript 的结果 settle');
  });

  test('注入失败（reject / 同步抛错 / 窗口已销毁）也 resolve：闸门不阻塞展示', async () => {
    const rejected = harness({ rejects: true });
    assert.strictEqual(await rejected.run.call(rejected.ctx, rejected.win), undefined, 'reject 后 resolve');
    const thrown = harness({ syncThrows: true });
    assert.strictEqual(await thrown.run.call(thrown.ctx, thrown.win), undefined, '同步抛错后 resolve');
    const dead = harness({ destroyed: true });
    assert.strictEqual(await dead.run.call(dead.ctx, dead.win), undefined, '窗口已销毁直接 resolve');
    assert.strictEqual(dead.scripts.length, 0, '已销毁窗口不执行注入');
  });

  test('接线：_initTodoReminder 的句柄依赖提供 themeGate（转交 _themeGateForWindow）；握手补注入的二保险保留', () => {
    const body = methodSource('_initTodoReminder');
    assert.match(body, /themeGate: \(win\) => this\._themeGateForWindow\(win as unknown as MenuWindowWindow\),/);
    assert.match(body, /this\._hookThemeInjection\(w\);/);
    assert.match(body, /w\.webContents\.once\('todo-notify:ready', \(\) => this\._applyThemeToWindow\(w\)\);/);
  });
});

// ==================== ③ _scanTodoReminders 真执行 ====================

/** 可记录的 monitor 桩：history 可编排，写操作按序记录（flushSync 也入日志，用于核对「标记 → 同步落盘 → 展示」次序） */
function makeScanHarness(history, opts = {}) {
  const log = [];
  const diag = makeDiag();
  const monitor = {
    getHistory: () => history,
    markTodoReminded: (id, at) => { log.push(['mark', id, at]); return { ok: true }; },
    flushSync: () => { log.push(['flushSync']); if (opts.flushThrows) throw new Error('flush failed'); },
  };
  const enqueued = [];
  const handle = { enqueue: (p) => { log.push(['enq', p.id]); enqueued.push(p); return true; } };
  const run = loadMethod('_scanTodoReminders', {
    scanDueReminders: pure.scanDueReminders,
    effectiveReminderAt: pure.effectiveReminderAt,
    isSensitiveTodo: pure.isSensitiveTodo,
    truncateNotifyTitle: pure.truncateNotifyTitle,
    _modDiag: diag.fn,
  });
  const ctx = { monitor, _todoNotify: handle };
  const scan = (c = ctx) => run.call(c);
  return { ctx, monitor, handle, log, enqueued, diag, scan };
}

const NOW = Date.now();
const MIN = 60_000;
const H = 3_600_000;
const todoItem = (id, todo, extra = {}) => ({ id, type: 'text', text: todo.title, timestamp: NOW, tags: [], ...extra, todo });

describe('_scanTodoReminders 真执行（spec C1–C4 / C10 / C11）', () => {
  test('到期待办：先 markTodoReminded(id, 生效时间) → flushSync 同步落盘 → 再 enqueue（标记落盘先于展示），载荷形态符合 §5.2', () => {
    const dueAt = NOW - 2 * MIN;
    const h = makeScanHarness([todoItem('a', { title: '交周报', completed: false, dueAt })]);
    h.scan();
    assert.deepStrictEqual(h.log.map((e) => e.slice(0, 2)), [['mark', 'a'], ['flushSync'], ['enq', 'a']], '标记 → 落盘 → 入队（评审 R-15：落盘级保证）');
    assert.strictEqual(h.log[0][2], dueAt, '标记键 = 生效时间');
    assert.strictEqual(h.enqueued.length, 1);
    const p = h.enqueued[0];
    assert.deepStrictEqual(Object.keys(p).sort(), ['dueAt', 'id', 'overdueMs', 'sensitive', 'snoozeUntil', 'title']);
    assert.strictEqual(p.id, 'a');
    assert.strictEqual(p.title, '交周报');
    assert.strictEqual(p.dueAt, dueAt);
    assert.strictEqual(p.snoozeUntil, null);
    assert.strictEqual(p.sensitive, false);
    assert.ok(p.overdueMs >= 2 * MIN && p.overdueMs < 2 * MIN + 5000, 'overdueMs = now − 生效时间');
  });

  test('错过超过 24h → silent：只标记不入队（不弹窗）', () => {
    const dueAt = NOW - 30 * H;
    const h = makeScanHarness([todoItem('old', { title: '很久以前', completed: false, dueAt })]);
    h.scan();
    assert.deepStrictEqual(h.log.map((e) => e.slice(0, 2)), [['mark', 'old'], ['flushSync']], '只标记（落盘），不入队');
    assert.strictEqual(h.enqueued.length, 0);
  });

  test('未到期 / 已完成 / notify=false / 已提醒过 / 无 todo 的条目：不标记不入队；非待办条目被跳过', () => {
    const h = makeScanHarness([
      todoItem('future', { title: 'a', completed: false, dueAt: NOW + H }),
      todoItem('done', { title: 'b', completed: true, dueAt: NOW - MIN }),
      todoItem('off', { title: 'c', completed: false, notify: false, dueAt: NOW - MIN }),
      todoItem('seen', { title: 'd', completed: false, dueAt: NOW - MIN, remindedFor: NOW - MIN }),
      todoItem('nodue', { title: 'e', completed: false }),
      { id: 'clip', type: 'text', text: '普通剪贴板条目', timestamp: NOW },
      null, // 脏数据防御
    ]);
    h.scan();
    assert.deepStrictEqual(h.log, [], '没有任何标记写入 → 不标记、不落盘、不入队');
  });

  test('生效时间取 snoozeUntil：标记键与 overdueMs 均按 snoozeUntil 计算', () => {
    const dueAt = NOW - 2 * H;
    const snoozeUntil = NOW - 3 * MIN;
    const h = makeScanHarness([todoItem('s', { title: '稍后提醒', completed: false, dueAt, snoozeUntil })]);
    h.scan();
    assert.strictEqual(h.log[0][2], snoozeUntil, '标记键 = snoozeUntil');
    assert.strictEqual(h.enqueued[0].snoozeUntil, snoozeUntil);
    assert.strictEqual(h.enqueued[0].dueAt, dueAt);
    assert.ok(h.enqueued[0].overdueMs >= 3 * MIN && h.enqueued[0].overdueMs < 3 * MIN + 5000);
  });

  test('敏感标签待办：标题不外发（空串）+ sensitive=true；普通标题截断 40 字加 …', () => {
    const longTitle = '字'.repeat(60);
    const h = makeScanHarness([
      todoItem('sec', { title: '验证码 123456', completed: false, dueAt: NOW - MIN, tags: ['otp'] }, { tags: ['otp'] }),
      todoItem('long', { title: longTitle, completed: false, dueAt: NOW - MIN, tags: [] }),
    ]);
    h.scan();
    assert.deepStrictEqual(h.enqueued.map((p) => [p.id, p.title, p.sensitive]), [
      ['sec', '', true],
      ['long', '字'.repeat(40) + '…', false],
    ], '保持输入顺序（排队逐条展示）');
  });

  test('多条同时到期：全部先标记 → 一次 flushSync → 按序入队（每轮扫描至多同步落盘一次）', () => {
    const h = makeScanHarness(['a', 'b', 'c'].map((id, i) => todoItem(id, { title: id, completed: false, dueAt: NOW - MIN - i })));
    h.scan();
    assert.deepStrictEqual(h.log.map((e) => e.slice(0, 2)), [
      ['mark', 'a'], ['mark', 'b'], ['mark', 'c'], ['flushSync'], ['enq', 'a'], ['enq', 'b'], ['enq', 'c'],
    ]);
    assert.strictEqual(h.log.filter((e) => e[0] === 'flushSync').length, 1, '一轮扫描只同步落盘一次');
  });

  test('flushSync 抛错：不外抛、落诊断，且不阻断入队；标记失败则不落盘', () => {
    const h = makeScanHarness([todoItem('a', { title: 'a', completed: false, dueAt: NOW - MIN })], { flushThrows: true });
    assert.doesNotThrow(() => h.scan());
    assert.deepStrictEqual(h.log.map((e) => e.slice(0, 2)), [['mark', 'a'], ['flushSync'], ['enq', 'a']], '落盘失败不影响提醒链路');
    assert.ok(h.diag.lines.some((l) => l.includes('flush failed')), '落盘失败进诊断');
    assert.strictEqual(h.enqueued.length, 1);
  });

  test('标记失败（条目已被删除）→ 不展示该条；提醒窗句柄缺席（初始化失败）→ 仍写标记、只标记不弹', () => {
    const h = makeScanHarness([todoItem('a', { title: 'a', completed: false, dueAt: NOW - MIN })]);
    h.monitor.markTodoReminded = () => ({ ok: false, error: '未找到该条目' });
    h.scan();
    assert.deepStrictEqual(h.log, [], '标记失败不入队');

    const h2 = makeScanHarness([todoItem('b', { title: 'b', completed: false, dueAt: NOW - MIN })]);
    h2.scan({ monitor: h2.monitor, _todoNotify: null });
    assert.deepStrictEqual(h2.log.map((e) => e.slice(0, 2)), [['mark', 'b'], ['flushSync']], '句柄缺席：只标记 + 落盘');
    assert.strictEqual(h2.enqueued.length, 0);
  });

  test('扫描器整体 try/catch：getHistory 抛错不外抛，异常落诊断', () => {
    const h = makeScanHarness([]);
    h.monitor.getHistory = () => { throw new Error('history exploded'); };
    assert.doesNotThrow(() => h.scan());
    assert.ok(h.diag.lines.some((l) => l.includes('history exploded')), '异常信息进诊断');
  });
});

// ==================== ④ 动作分发真执行 ====================

describe('_onTodoNotifyAction / _focusTodo 真执行（spec C6–C9）', () => {
  function makeActionHarness(over = {}) {
    const calls = [];
    const diag = makeDiag();
    const run = loadMethod('_onTodoNotifyAction', { _modDiag: diag.fn });
    const monitor = {
      completeTodo: (id) => { calls.push(['completeTodo', id]); return over.completeResult || { ok: true }; },
      snoozeTodo: (id, now, ms) => {
        calls.push(ms === undefined ? ['snoozeTodo', id, now] : ['snoozeTodo', id, now, ms]);
        return { ok: true };
      },
    };
    const ctx = {
      monitor,
      pushHistory: () => { calls.push(['pushHistory']); },
      _focusTodo: (id) => { calls.push(['focusTodo', id]); },
    };
    return { calls, diag, ctx, act: (action, id) => run.call(ctx, action, id) };
  }

  test('open → _focusTodo(id)（唤面板 + todo:focus）；不碰待办数据', () => {
    const h = makeActionHarness();
    h.act('open', 't-1');
    assert.deepStrictEqual(h.calls, [['focusTodo', 't-1']]);
  });

  test('done → monitor.completeTodo(id) 成功后 pushHistory() 同步面板；失败不推送', () => {
    const ok = makeActionHarness();
    ok.act('done', 't-2');
    assert.deepStrictEqual(ok.calls, [['completeTodo', 't-2'], ['pushHistory']]);
    const fail = makeActionHarness({ completeResult: { ok: false, error: '未找到该条目' } });
    fail.act('done', 't-3');
    assert.deepStrictEqual(fail.calls, [['completeTodo', 't-3']], '置完成失败不推送');
  });

  test('snooze → monitor.snoozeTodo(id, Date.now())（默认 10 分钟）；dismiss → 无任何动作', () => {
    const h = makeActionHarness();
    const before = Date.now();
    h.act('snooze', 't-4');
    assert.strictEqual(h.calls.length, 1);
    assert.strictEqual(h.calls[0][0], 'snoozeTodo');
    assert.strictEqual(h.calls[0][1], 't-4');
    assert.ok(h.calls[0][2] >= before && h.calls[0][2] <= Date.now(), 'now 取当前时刻');
    assert.strictEqual(h.calls[0].length, 3, '不传第三参（用 monitor 默认 10 分钟）');
    h.calls.length = 0;
    h.act('dismiss', 't-4');
    assert.deepStrictEqual(h.calls, []);
  });

  test('未知动作与 monitor 抛错都不外抛：异常落诊断', () => {
    const h = makeActionHarness();
    h.act('like', 'x');
    assert.deepStrictEqual(h.calls, []);
    h.ctx.monitor.completeTodo = () => { throw new Error('monitor down'); };
    assert.doesNotThrow(() => h.act('done', 't-5'));
    assert.ok(h.diag.lines.some((l) => l.includes('monitor down')));
  });

  test('「查看」= forceShow + todo:focus：有 edgeDetector 走 forceShow（不调 mainWindow.show）', () => {
    const diag = makeDiag();
    const run = loadMethod('_focusTodo', { _modDiag: diag.fn });
    const sent = [];
    const calls = [];
    const ctx = {
      edgeDetector: { forceShow: () => { calls.push('forceShow'); } },
      mainWindow: {
        isDestroyed: () => false,
        show: () => { calls.push('show'); },
        webContents: { send: (channel, payload) => { sent.push([channel, payload]); } },
      },
    };
    run.call(ctx, 't-9');
    assert.deepStrictEqual(calls, ['forceShow'], '唤面板走既有 forceShow 链');
    assert.deepStrictEqual(sent, [['todo:focus', 't-9']], '推送 todo:focus 让渲染层切待办视图 + 高亮');
  });

  test('「查看」无 edgeDetector 时回退 mainWindow.showInactive()（不夺焦，评审 R-14）；主窗口不存在 / 已销毁时静默', () => {
    const diag = makeDiag();
    const run = loadMethod('_focusTodo', { _modDiag: diag.fn });
    const calls = [];
    const sent = [];
    const ctx = {
      edgeDetector: null,
      mainWindow: {
        isDestroyed: () => false,
        show: () => { calls.push('show'); },
        showInactive: () => { calls.push('showInactive'); },
        webContents: { send: (channel, payload) => { sent.push([channel, payload]); } },
      },
    };
    run.call(ctx, 't-1');
    assert.deepStrictEqual(calls, ['showInactive'], '兜底分支用 showInactive，不抢键盘焦点');
    assert.deepStrictEqual(sent, [['todo:focus', 't-1']]);

    const gone = { edgeDetector: { forceShow: () => { calls.push('forceShow'); } }, mainWindow: { isDestroyed: () => true, show: () => { calls.push('show'); }, showInactive: () => { calls.push('showInactive'); }, webContents: { send: () => { calls.push('send'); } } } };
    assert.doesNotThrow(() => run.call(gone, 't-2'));
    assert.deepStrictEqual(calls, ['showInactive', 'forceShow'], '已销毁窗口不 show 不 send');
    assert.strictEqual(sent.length, 1);

    const none = { edgeDetector: null, mainWindow: null };
    assert.doesNotThrow(() => run.call(none, 't-3'));
    assert.strictEqual(diag.lines.length, 0, '静默不算异常');
  });

  test('「查看」推送抛错（窗口竞态销毁）不外抛：异常落诊断', () => {
    const diag = makeDiag();
    const run = loadMethod('_focusTodo', { _modDiag: diag.fn });
    const ctx = {
      edgeDetector: { forceShow: () => {} },
      mainWindow: { isDestroyed: () => false, webContents: { send: () => { throw new Error('Object has been destroyed'); } } },
    };
    assert.doesNotThrow(() => run.call(ctx, 't-6'));
    assert.ok(diag.lines.some((l) => l.includes('destroyed')));
  });
});

// ==================== ⑤ todo:create 校验 ====================

describe('todo:create 载荷校验（spec §5.2 / A3–A4）', () => {
  function makeCreateHarness(over = {}) {
    const calls = [];
    const diag = makeDiag();
    const run = loadMethod('_createTodo', { normalizeManualTodo: pure.normalizeManualTodo, _modDiag: diag.fn });
    const created = [];
    const monitor = {
      createTodoItem: (todo) => {
        calls.push(['createTodoItem', todo]);
        if (over.throwOnCreate) throw new Error('storage down');
        const item = over.nullItem ? null : { id: 'new-' + created.length, todo };
        if (item) created.push(item);
        return item;
      },
    };
    const ctx = { monitor, pushHistory: () => { calls.push(['pushHistory']); } };
    return { calls, diag, created, create: (todo) => run.call(ctx, todo) };
  }

  test('合法载荷：归一化后入库（白名单字段），pushHistory 一次，返回 { ok: true, id }；completed 为 true 才为 true（评审 R-03）', () => {
    const h = makeCreateHarness();
    const createdAt = 1_700_000_000_000;
    const r = h.create({
      title: '  买牛奶  ', dueText: '明天下午3点', dueLabel: '明天 15:00', dueAt: NOW + H,
      priority: 'high', tags: ['home'], completed: true, createdAt, notify: true,
      // 以下非白名单字段一律丢弃
      path: 'C:/Windows', sourceLine: 3, remindedFor: 123, snoozeUntil: 456, foo: 'bar',
    });
    assert.deepStrictEqual(r, { ok: true, id: 'new-0' });
    assert.deepStrictEqual(h.calls, [
      ['createTodoItem', {
        title: '买牛奶', dueText: '明天下午3点', dueLabel: '明天 15:00', dueAt: NOW + H,
        priority: 'high', tags: ['home'], completed: true, createdAt, notify: true,
      }],
      ['pushHistory'],
    ], '载荷 completed:true 原样入库（撤销删除还原语义）；remindedFor / snoozeUntil 仍被剥掉');
  });

  test('completed：载荷为 true 才为 true——新建表单（恒传 false / 不带）→ false；非 true 值 → false', () => {
    const h = makeCreateHarness();
    for (const payload of [{ title: 'x', completed: false }, { title: 'x' }, { title: 'x', completed: 'yes' }, { title: 'x', completed: 1 }]) {
      assert.strictEqual(h.create(payload).ok, true);
      assert.strictEqual(h.calls[0][1].completed, false, '应归一为 false：' + JSON.stringify(payload));
      h.calls.length = 0;
    }
  });

  test('撤销删除还原：以原 todo 数据重建 → completed / createdAt 等原值保留', () => {
    const h = makeCreateHarness();
    const original = {
      title: '已完成的待办', dueText: '', dueLabel: '', priority: 'low', tags: [], completed: true,
      createdAt: 1_700_000_000_000, notify: true,
    };
    assert.strictEqual(h.create(original).ok, true);
    const restored = h.calls[0][1];
    assert.deepStrictEqual(restored, {
      title: '已完成的待办', dueText: '', dueLabel: '', priority: 'low', tags: [], completed: true,
      createdAt: 1_700_000_000_000, notify: true,
    }, '除白名单外原样还原，completed 仍为 true');
  });

  test('缺省值：priority 非法 → medium；tags 非数组 → []；createdAt 非有限数 → now；dueAt / notify 非法 → 省略', () => {
    const h = makeCreateHarness();
    const before = Date.now();
    const r = h.create({ title: 'x', priority: 'urgent', tags: 'home', createdAt: 'y', dueAt: 'soon', notify: 'yes' });
    assert.strictEqual(r.ok, true);
    const todo = h.calls[0][1];
    assert.strictEqual(todo.priority, 'medium');
    assert.deepStrictEqual(todo.tags, []);
    assert.ok(todo.createdAt >= before && todo.createdAt <= Date.now());
    assert.strictEqual('dueAt' in todo, false);
    assert.strictEqual('notify' in todo, false);
    assert.strictEqual(todo.completed, false, '载荷未带 completed → false（新建表单语义不变）');
  });

  test('非法载荷 → { ok: false, error }，不入库不推送：非对象 / 空标题 / 标题超 500 字', () => {
    const h = makeCreateHarness();
    const bad = [null, undefined, '买牛奶', 42, [], {}, { title: '' }, { title: '   ' }, { title: 123 }, { title: '字'.repeat(501) }];
    for (const b of bad) {
      const r = h.create(b);
      assert.strictEqual(r.ok, false, '应拒绝：' + JSON.stringify(b));
      assert.ok(typeof r.error === 'string' && r.error.length > 0, '错误文案供 toast');
    }
    assert.deepStrictEqual(h.calls, []);
    const edge = h.create({ title: '字'.repeat(500) });
    assert.strictEqual(edge.ok, true, '恰好 500 字允许');
  });

  test('入库失败：createTodoItem 返回 null 或抛错 → { ok: false, error } 且不推送；异常落诊断', () => {
    const nullH = makeCreateHarness({ nullItem: true });
    assert.deepStrictEqual(nullH.create({ title: 'x' }), { ok: false, error: '待办数据非法' });
    assert.deepStrictEqual(nullH.calls.map((c) => c[0]), ['createTodoItem'], '失败不推送');

    const throwH = makeCreateHarness({ throwOnCreate: true });
    const r = throwH.create({ title: 'x' });
    assert.deepStrictEqual(r, { ok: false, error: 'storage down' });
    assert.deepStrictEqual(throwH.calls.map((c) => c[0]), ['createTodoItem']);
    assert.ok(throwH.diag.lines.some((l) => l.includes('storage down')));
  });

  test('normalizeManualTodo 纯函数面：标题按 Unicode 码点计 500 字；dueText / dueLabel / tags 做长度卫生；completed 载荷为 true 才为 true', () => {
    const n = pure.normalizeManualTodo;
    assert.strictEqual(n({ title: '😀'.repeat(500) }, 1).ok, true);
    assert.strictEqual(n({ title: '😀'.repeat(501) }, 1).ok, false, '501 个码点拒绝');
    const r = n({ title: 't', dueText: '字'.repeat(300), dueLabel: 7, tags: [1, '', '  otp  ', 'x'.repeat(60), null] }, 1);
    assert.deepStrictEqual(r.todo, {
      title: 't', dueText: '字'.repeat(200), dueLabel: '', priority: 'medium',
      tags: ['otp', 'x'.repeat(40)], completed: false, createdAt: 1,
    });
    assert.strictEqual(n({ title: 't', completed: true }, 1).todo.completed, true, 'true → true（撤销还原）');
    assert.strictEqual(n({ title: 't', completed: 'yes' }, 1).todo.completed, false);
    assert.strictEqual(n({ title: 't', completed: 1 }, 1).todo.completed, false);
  });
});
