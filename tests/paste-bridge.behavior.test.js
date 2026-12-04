'use strict';
/**
 * @file paste-bridge.behavior.test.js
 * @brief PasteBridge / FocusTracker 行为级直测：koffi FFI 桩 + 平台覆盖，真执行 dist 编译产物
 * @author Montarius
 * @date 2026-12-04
 *
 * 背景（Docs/测试用例矩阵-2026-12-04.md §1 现状取证）：paste-bridge.ts 此前只有
 * resolvePasteTarget 纯函数直测（tests/pet-interaction.test.js:126）与源码文本断言
 * （tests/paste-target.test.js 等只做 regex）；PasteBridge 类的抓前台 / Z 序下探 /
 * 焦点恢复 / 键注入时序零直测。本文件把 FFI 边界换成「可编排、可记录」的 koffi 桩，
 * 逐条固化当前实现行为（characterization，红检口径：对当前实现全绿）。
 *
 * 加载方式：paste-bridge.ts:30-31 的 IS_WIN / IS_MAC 是模块级常量（加载时读
 * process.platform），故每个用例用 loadBridge(platform) 清 require.cache 重新加载，
 * 并在加载期间用 Object.defineProperty 临时覆盖 process.platform（该属性不可写、可配置）。
 * captureBelow 在调用时读 process.platform（paste-bridge.ts:380），调用期间同样覆盖。
 *
 * 【特征钉死·疑似缺陷】用例沿 tests/live2d-audit.dom.test.js 先例：断言的是当前实现
 * 行为（含已知偏差），非验收期望；修复后行为改变须同步修订并在矩阵文档登记。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const Module = require('node:module');

const ROOT = path.join(__dirname, '..');
/** dist/main 目录：默认仓库产物；红检（变异验证）时用 CS_TEST_DIST_MAIN 指向变异副本 */
const DIST_MAIN = process.env.CS_TEST_DIST_MAIN ? path.resolve(process.env.CS_TEST_DIST_MAIN) : path.join(ROOT, 'dist', 'main');
const DIST_BRIDGE = path.join(DIST_MAIN, 'paste-bridge.js');
const DIST_TRACKER = path.join(DIST_MAIN, 'focus-tracker.js');
for (const p of [DIST_BRIDGE, DIST_TRACKER]) {
  if (!fs.existsSync(p)) throw new Error(`${path.basename(p)} 不存在——先跑 tsc（npm run build:ts）`);
}

// Win32 常量（与 Windows SDK 10.0.26100.0 um/WinUser.h 一致，测试内不引用被测模块私有常量）
const VK = { LSHIFT: 0xa0, LCONTROL: 0xa2, LMENU: 0xa4, LWIN: 0x5b, V: 0x56, INSERT: 0x2d };
const INPUT_KEYBOARD = 1;
const KEYEVENTF_KEYUP = 0x0002;
const GW_HWNDNEXT = 2;
const SW_RESTORE = 9;

// ---------------- koffi 桩：按函数名分发到场景实现，并按序记录每次 FFI 调用 ----------------

/** 当前用例的 koffi 桩（被测模块 require('koffi') 经 Module._load 钩子取到） */
let currentKoffi = null;
const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'koffi') return currentKoffi;
  return origLoad.call(this, request, ...rest);
};

/**
 * @brief 按 Win32 约定把类名/标题写入调用方缓冲（UTF-16LE，不含结尾 NUL）
 * @param {Buffer} buf 调用方传入的缓冲
 * @param {string} s 字符串（未知窗口为空串）
 * @param {number} max 缓冲可容纳的最大字符数
 * @return {number} 实际写入的字符数；空串返回 0（Win32 语义：无类名）
 */
function writeUtf16(buf, s, max) {
  if (!Buffer.isBuffer(buf) || !s) return 0;
  const n = Math.min(s.length, max);
  buf.write(s.slice(0, n), 0, 'utf16le');
  return n;
}

/**
 * @brief user32 / kernel32 假实现集合（读写在 world 上，用例可随时改场景）
 * @param {object} world 场景对象（makeWorld 产物）
 * @return {Record<string, Function>} 函数名 → 假实现
 */
function winImpls(world) {
  const info = (h) => world.hwnds.get(Number(h));
  return {
    GetCurrentProcessId: () => world.selfPid,
    GetCurrentThreadId: () => world.selfTid,
    GetForegroundWindow: () => { world.fgPolls += 1; const f = world.fg; return typeof f === 'function' ? f(world.fgPolls) : f; },
    IsWindow: (h) => !world.dead.has(Number(h)) && info(h) !== undefined,
    IsWindowVisible: (h) => { const i = info(h); return i ? i.visible : false; },
    IsIconic: (h) => { const i = info(h); return i ? i.iconic : false; },
    GetWindow: (h, cmd) => (cmd === GW_HWNDNEXT ? (world.zNext.get(Number(h)) || 0) : 0),
    GetWindowThreadProcessId: (h, pidBuf) => {
      const i = info(h);
      if (Buffer.isBuffer(pidBuf)) pidBuf.writeUInt32LE(i ? i.pid : 0, 0);
      return i ? i.tid : 0;
    },
    GetClassNameW: (h, buf, max) => writeUtf16(buf, info(h) ? info(h).cls : '', max),
    GetWindowTextW: (h, buf, max) => writeUtf16(buf, info(h) ? info(h).title : '', max),
    BringWindowToTop: (h) => { world.broughtToTop.push(Number(h)); return true; },
    SetForegroundWindow: (h) => {
      world.setForegroundCalls.push(Number(h));
      const ok = !!world.setForeground(Number(h));
      if (ok) world.fg = Number(h);
      return ok;
    },
    ShowWindow: (h, cmd) => { world.showWindowCalls.push([Number(h), cmd]); return true; },
    AttachThreadInput: (a, b, attach) => { world.attachCalls.push([a, b, !!attach]); return true; },
    GetAsyncKeyState: (vk) => world.keyState(vk),
    SystemParametersInfoW: (action, param, pv, winIni) => { world.spiCalls.push({ action, param, pv, winIni }); return true; },
    SendInput: (nInputs, pInputs, cbSize) => {
      world.sendInputCalls.push({ nInputs, bytes: Buffer.from(pInputs), cbSize });
      return typeof world.sendInputResult === 'function' ? world.sendInputResult(nInputs) : world.sendInputResult;
    },
  };
}

/**
 * @brief CoreGraphics / ApplicationServices / CoreFoundation 假实现集合（macOS 路径）
 * @param {object} world 场景对象
 * @return {Record<string, Function>} 函数名 → 假实现
 */
function macImpls(world) {
  return {
    CGEventSourceCreate: (state) => { world.mac.push(['CGEventSourceCreate', state]); return 'SRC'; },
    CGEventCreateKeyboardEvent: (src, vk, down) => {
      world.mac.push(['CGEventCreateKeyboardEvent', src, vk, down]);
      return world.failEventCreate && down ? null : { vk, down };
    },
    CGEventSetFlags: (ev, flags) => { world.mac.push(['CGEventSetFlags', ev.down, flags]); },
    CGEventPost: (tap, ev) => { world.mac.push(['CGEventPost', tap, ev.down]); },
    CGEventSourceFlagsState: () => world.macFlags,
    AXIsProcessTrusted: () => world.trusted,
    CFRelease: (obj) => { world.mac.push(['CFRelease', obj]); },
  };
}

/**
 * @brief 构造场景对象：默认「前台=1001（外部应用）、目标存活、修饰键已松开、切焦必成功」
 * @param {number} selfPid 自身进程 id
 * @return {object} 场景对象
 */
function makeWorld(selfPid = 4242) {
  return {
    selfPid, selfTid: 77,
    hwnds: new Map(), dead: new Set(), zNext: new Map(),
    fg: 0, fgPolls: 0,
    keyState: () => 0,
    setForeground: () => true, setForegroundCalls: [],
    broughtToTop: [], showWindowCalls: [], attachCalls: [],
    spiCalls: [], sendInputCalls: [], sendInputResult: 4,
    mac: [], macFlags: 0, trusted: true,
    throwIn: new Set(), failEventCreate: false,
    loads: [], calls: [], seq: 0,
  };
}

/**
 * @brief 往场景登记一个「窗口」
 * @param {object} world 场景对象
 * @param {number} hwnd 句柄
 * @param {object} [spec] { pid, tid, cls, title, visible, iconic }
 * @return {number} 句柄（便于链式）
 */
function addWindow(world, hwnd, spec = {}) {
  world.hwnds.set(hwnd, {
    pid: spec.pid === undefined ? 7000 : spec.pid,
    tid: spec.tid === undefined ? 9000 : spec.tid,
    cls: spec.cls === undefined ? 'Chrome_WidgetWin_1' : spec.cls,
    title: spec.title === undefined ? 'App' : spec.title,
    visible: spec.visible !== false,
    iconic: !!spec.iconic,
  });
  return hwnd;
}

/**
 * @brief 构造 koffi 桩：load(name) 返回 { func(sig) }，func 按签名里的函数名绑定假实现
 * @param {object} world 场景对象
 * @param {object} [opts] { loadThrows: 加载即抛错（模拟 koffi.node 缺失） }
 * @return {object} koffi 桩（含 load 方法）
 */
function makeKoffi(world, opts = {}) {
  const impls = Object.assign({}, winImpls(world), macImpls(world));
  return {
    load(name) {
      world.loads.push(name);
      if (opts.loadThrows) throw new Error('Cannot locate module (koffi.node)');
      return {
        func(sig) {
          const m = /([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(sig);
          const fnName = m ? m[1] : sig;
          const impl = impls[fnName];
          if (!impl) throw new Error('koffi 桩未实现签名: ' + sig);
          return (...args) => {
            world.calls.push({ fn: fnName, args, seq: world.seq++ });
            if (world.throwIn.has(fnName)) throw new Error('boom-from-' + fnName);
            return impl(...args);
          };
        },
      };
    },
  };
}

/**
 * @brief 临时覆盖 process.platform 执行 fn（process.platform 不可写，须 defineProperty）
 * @param {string} value 目标平台标识（win32 / darwin / linux）
 * @param {Function} fn 同步回调
 * @return {*} fn 的返回值
 */
function withPlatform(value, fn) {
  const desc = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value, configurable: true, enumerable: desc.enumerable });
  try { return fn(); } finally { Object.defineProperty(process, 'platform', desc); }
}

/**
 * @brief 以指定平台重新加载 dist/main/paste-bridge.js（清 require.cache，拿到全新模块实例）
 * @param {string} platform 平台标识
 * @param {object} [opts] 透传 makeKoffi
 * @return {{ bridge: object, api: object, world: object }} PasteBridge 实例 + 模块导出（resolvePasteTarget）+ 场景对象
 */
function setup(platform = 'win32', opts = {}) {
  const world = makeWorld();
  currentKoffi = makeKoffi(world, opts);
  const key = require.resolve(DIST_BRIDGE);
  delete require.cache[key];
  const mod = withPlatform(platform, () => require(DIST_BRIDGE));
  return { bridge: new mod.PasteBridge(), api: mod, world };
}

/**
 * @brief 在指定平台下调用一次（供调用期读 process.platform 的方法使用，如 captureBelow）
 * @param {string} platform 平台标识
 * @param {Function} fn 回调
 * @return {*} fn 的返回值
 */
function callOn(platform, fn) { return withPlatform(platform, fn); }

/**
 * @brief 静音 console.log/warn/error 并收集日志（paste-bridge 归因日志较多，且可用于断言）
 * @param {Function} fn 同步回调
 * @return {{ value: *, logs: string[] }} fn 返回值 + 捕获的日志行
 */
function silence(fn) {
  const logs = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  const cap = (lvl) => (...a) => { logs.push(lvl + ' ' + a.map((x) => (x instanceof Error ? x.message : String(x))).join(' ')); };
  console.log = cap('log'); console.warn = cap('warn'); console.error = cap('error');
  try { return { value: fn(), logs }; } finally { console.log = orig.log; console.warn = orig.warn; console.error = orig.error; }
}

/**
 * @brief silence 的异步版
 * @param {Promise<*>} p 被测调用返回的 Promise
 * @return {Promise<{ value: *, logs: string[] }>}
 */
async function silenceAsync(p) {
  const logs = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  const cap = (lvl) => (...a) => { logs.push(lvl + ' ' + a.map((x) => (x instanceof Error ? x.message : String(x))).join(' ')); };
  console.log = cap('log'); console.warn = cap('warn'); console.error = cap('error');
  try { return { value: await p, logs }; } finally { console.log = orig.log; console.warn = orig.warn; console.error = orig.error; }
}

/**
 * @brief 让 Date.now() 每次调用前进 stepMs（加速 1500ms 修饰键等待超时，不改被测代码）
 * @param {number} stepMs 每次调用推进的毫秒数
 * @param {Function} fn 异步回调
 * @return {Promise<*>} fn 的返回值
 */
async function withFastClock(stepMs, fn) {
  const realNow = Date.now;
  let virtual = realNow();
  Date.now = () => (virtual += stepMs);
  try { return await fn(); } finally { Date.now = realNow; }
}

/** @brief 从调用记录里取指定函数名的调用（保持先后顺序） @param {object[]} calls 调用记录 @param {string} name 函数名 @return {object[]} */
const callsOf = (calls, name) => calls.filter((c) => c.fn === name);
/** @brief 调用记录的函数名序列（过滤只保留关注的名字） @param {object[]} calls 调用记录 @param {string[]} [names] 关注的函数名 @return {string[]} */
const orderOf = (calls, names) => calls.filter((c) => !names || names.includes(c.fn)).map((c) => c.fn);
/** @brief 断言「a 先于 b」 @param {string[]} seq orderOf 结果 @param {string} a @param {string} b */
function assertBefore(seq, a, b) {
  const ia = seq.indexOf(a);
  const ib = seq.lastIndexOf(b);
  assert.ok(ia >= 0 && ib >= 0 && ia < ib, `调用顺序应为 ${a} 先于 ${b}，实际：${seq.join(' → ')}`);
}

/**
 * @brief 把 SendInput 调用里的 INPUT 结构数组解出来（x64 INPUT：40 字节/条）
 * @param {object} call SendInput 调用记录
 * @return {Array<{type: number, wVk: number, wScan: number, dwFlags: number, time: number, extra: bigint}>}
 */
function decodeInputs(call) {
  const out = [];
  const size = call.cbSize;
  for (let i = 0; i < call.nInputs; i += 1) {
    const off = i * size;
    out.push({
      type: call.bytes.readUInt32LE(off + 0),
      wVk: call.bytes.readUInt16LE(off + 8),
      wScan: call.bytes.readUInt16LE(off + 10),
      dwFlags: call.bytes.readUInt32LE(off + 12),
      time: call.bytes.readUInt32LE(off + 16),
      extra: call.bytes.readBigInt64LE(off + 24),
    });
  }
  return out;
}

/**
 * @brief 构造「目标 1001 在前台、其余默认」的标准粘贴场景
 * @param {object} [opts] setup 选项
 * @return {{ bridge: object, world: object }}
 */
function pasteSetup(opts) {
  const s = setup('win32', opts);
  addWindow(s.world, 1001, { cls: 'Chrome_WidgetWin_1', title: 'WorkBuddy' });
  s.world.fg = 1001;
  return s;
}

const SELF_WINDOW = { pid: 4242, tid: 77, cls: 'Chrome_WidgetWin_1', title: 'ClipSense' };

// ==================== 惰性绑定与平台分支 ====================

describe('paste-bridge: 惰性绑定（首次使用才 require koffi，模块内只绑定一次）', () => {
  test('win32：构造后零加载；首次调用加载 user32.dll + kernel32.dll 各一次，再次调用不重复', async () => {
    const { bridge, world } = pasteSetup();
    assert.deepStrictEqual(world.loads, [], '构造/加载模块阶段不得触发 koffi.load（惰性绑定契约）');
    await silenceAsync(bridge.pasteTo(1001));
    assert.deepStrictEqual(world.loads, ['user32.dll', 'kernel32.dll']);
    await silenceAsync(bridge.pasteTo(1001));
    silence(() => bridge.captureForeground());
    assert.strictEqual(world.loads.length, 2, '模块级缓存 _user32/_kernel32：同一模块实例只绑定一次');
  });

  test('koffi 原生绑定缺失（load 抛错）：全部能力安全降级，不向上抛异常', async () => {
    // 2026-12-01 实机事故同构：@koromix/koffi-win32-x64 的 koffi.node 缺失 → 所有 FFI 静默失效
    const { bridge } = pasteSetup({ loadThrows: true });
    const r = silence(() => ({
      retry: bridge.captureForegroundRetry(),
      cap: bridge.captureForeground(),
      verbose: bridge.captureForegroundVerbose(),
      alive: bridge.isAlive(1001),
    }));
    assert.strictEqual(r.value.retry, 0);
    assert.strictEqual(r.value.cap, 0);
    assert.deepStrictEqual(r.value.verbose, { hwnd: 0, reason: 'error:Cannot locate module (koffi.node)' });
    assert.strictEqual(r.value.alive, false, '绑定失败时 isAlive 必须为 false（调用方据此走 Z 序兜底）');
    const pr = await silenceAsync(bridge.pasteTo(1001));
    assert.deepStrictEqual(pr.value, { ok: false, error: 'Cannot locate module (koffi.node)' });
    assert.ok(r.logs.some((l) => l.includes('[PasteBridge] captureForeground 失败')), '抓前台降级须留 warn 痕迹可归因');
  });

  test('非 win32/darwin 平台：抓前台 0、pasteTo=non-win32、isAccessibilityTrusted=true，且不加载 koffi', async () => {
    const { bridge, world } = setup('linux');
    const r = await silenceAsync(bridge.pasteTo(1001));
    assert.deepStrictEqual(r.value, { ok: false, error: 'non-win32' });
    assert.strictEqual(bridge.captureForegroundRetry(), 0);
    assert.strictEqual(bridge.captureForeground(), 0);
    assert.deepStrictEqual(bridge.captureForegroundVerbose(), { hwnd: 0, reason: 'non-win32' });
    assert.strictEqual(bridge.isAlive(1001), false);
    assert.strictEqual(bridge.isAccessibilityTrusted(), true, '非 mac 平台不做 AX 授权探测');
    assert.strictEqual(callOn('linux', () => bridge.captureBelow(99)), 0);
    assert.deepStrictEqual(world.loads, [], '非目标平台不得触发 koffi.load');
  });
});

// ==================== captureForegroundRetry（双击瞬间抓前台，paste-bridge.ts:252） ====================

describe('paste-bridge: captureForegroundRetry 双击瞬间抓前台', () => {
  test('前台=自身进程窗口：立即返回 0（不重试），交调用方回退 tracked', () => {
    const { bridge, world } = setup('win32');
    addWindow(world, 5001, SELF_WINDOW);
    world.fg = 5001;
    const r = silence(() => bridge.captureForegroundRetry());
    assert.strictEqual(r.value, 0);
    assert.strictEqual(world.fgPolls, 1, '自身窗口等待无意义：只读一次前台即返回');
    assert.ok(r.logs.some((l) => l.includes('前台=自身进程窗口')), '须留归因日志');
  });

  test('前台真空态：前两次为 0、第三次有值 → 轮询拿到句柄（15ms 间隔）', () => {
    const { bridge, world } = setup('win32');
    addWindow(world, 1001);
    world.fg = (poll) => (poll >= 3 ? 1001 : 0);
    const t0 = Date.now();
    const hwnd = bridge.captureForegroundRetry();
    const elapsed = Date.now() - t0;
    assert.strictEqual(hwnd, 1001);
    assert.strictEqual(world.fgPolls, 3);
    assert.ok(elapsed >= 25, `两次 15ms 轮询间隔应累计 ≥25ms，实际 ${elapsed}ms`);
  });

  test('前台持续为 0：约 120ms 后放弃返回 0（有界等待）', () => {
    const { bridge, world } = setup('win32');
    world.fg = 0;
    const t0 = Date.now();
    const r = silence(() => bridge.captureForegroundRetry());
    const elapsed = Date.now() - t0;
    assert.strictEqual(r.value, 0);
    assert.ok(elapsed >= 100 && elapsed < 3000, `应在 ~120ms 放弃，实际 ${elapsed}ms`);
    assert.ok(world.fgPolls >= 5, '真空态须真实轮询过多次');
    assert.ok(r.logs.some((l) => l.includes('仍无前台')), '放弃须留日志');
  });

  test('maxMs 可注入：0ms 预算下前台为 0 → 不轮询直接返回 0', () => {
    const { bridge, world } = setup('win32');
    world.fg = 0;
    assert.strictEqual(bridge.captureForegroundRetry(0), 0);
    assert.strictEqual(world.fgPolls, 0);
  });

  test('macOS：恒返回 1（目标由面板失焦归还前台保证，不依赖句柄）', () => {
    const { bridge, world } = setup('darwin');
    assert.strictEqual(bridge.captureForegroundRetry(), 1);
    assert.deepStrictEqual(world.loads, []);
  });
});

// ==================== captureForeground / captureForegroundVerbose（唤出前记录目标，:292 / :332） ====================

describe('paste-bridge: captureForeground / captureForegroundVerbose 目标过滤', () => {
  /**
   * @brief 构造带「自身/桌面/任务栏/IME/正常应用」五类窗口的场景
   * @return {{ bridge: object, world: object }}
   */
  const mixed = () => {
    const { bridge, world } = setup('win32');
    addWindow(world, 5001, { ...SELF_WINDOW });
    addWindow(world, 2001, { pid: 101, cls: 'Progman', title: 'Program Manager' });
    addWindow(world, 2002, { pid: 102, cls: 'Shell_TrayWnd', title: '' });
    addWindow(world, 2003, { pid: 103, cls: 'MSCTFIME UI', title: '' });
    addWindow(world, 1001, { pid: 7000, cls: 'Chrome_WidgetWin_1', title: 'WorkBuddy' });
    return { bridge, world };
  };

  test('自身进程 / 桌面 Progman / 任务栏 / IME 瞬态类 → captureForeground 返回 0', () => {
    const { bridge, world } = mixed();
    for (const hwnd of [5001, 2001, 2002, 2003]) {
      world.fg = hwnd;
      assert.strictEqual(silence(() => bridge.captureForeground()).value, 0, `hwnd=${hwnd} 应被过滤`);
    }
  });

  test('captureForegroundVerbose 给出判定原因：self-process / shell-or-transient / no-foreground', () => {
    const { bridge, world } = mixed();
    world.fg = 5001;
    assert.deepStrictEqual(bridge.captureForegroundVerbose(), { hwnd: 0, reason: 'self-process', pid: 4242, cls: 'Chrome_WidgetWin_1' });
    world.fg = 2002;
    assert.deepStrictEqual(bridge.captureForegroundVerbose(), { hwnd: 0, reason: 'shell-or-transient', pid: 102, cls: 'Shell_TrayWnd' });
    world.fg = 0;
    assert.deepStrictEqual(bridge.captureForegroundVerbose(), { hwnd: 0, reason: 'no-foreground' });
  });

  test('正常应用前台：两者都返回句柄，verbose 附带 pid 与类名', () => {
    const { bridge, world } = mixed();
    world.fg = 1001;
    assert.strictEqual(silence(() => bridge.captureForeground()).value, 1001);
    assert.deepStrictEqual(silence(() => bridge.captureForegroundVerbose()).value, { hwnd: 1001, pid: 7000, cls: 'Chrome_WidgetWin_1' });
  });

  test('类名取不到（GetClassNameW 返回 0）：按 ? 处理，不在瞬态集合内 → 仍作为目标返回', () => {
    const { bridge, world } = setup('win32');
    addWindow(world, 1001, { cls: '' });
    world.fg = 1001;
    assert.strictEqual(silence(() => bridge.captureForeground()).value, 1001);
    assert.deepStrictEqual(silence(() => bridge.captureForegroundVerbose()).value, { hwnd: 1001, pid: 7000, cls: '?' });
  });

  test('macOS：captureForeground=1，verbose reason=mac-focus-release', () => {
    const { bridge } = setup('darwin');
    assert.strictEqual(bridge.captureForeground(), 1);
    assert.deepStrictEqual(bridge.captureForegroundVerbose(), { hwnd: 1, reason: 'mac-focus-release' });
  });
});

// ==================== captureBelow（Z 序下探，:379） ====================

describe('paste-bridge: captureBelow Z 序下探（面板正下方第一个合法窗口）', () => {
  /**
   * @brief 构造 Z 序链：面板 → [自身 DevTools] → [隐藏宿主] → [任务栏] → 用户应用
   * @param {string} [platform] 平台标识
   * @return {{ bridge: object, world: object }}
   */
  const chain = (platform = 'win32') => {
    const { bridge, world } = setup(platform);
    addWindow(world, 3000, { ...SELF_WINDOW, title: 'Panel' });
    addWindow(world, 3001, { ...SELF_WINDOW, title: 'DevTools' });
    addWindow(world, 3002, { pid: 55, cls: 'ApplicationFrameWindow', title: 'HiddenHost', visible: false });
    addWindow(world, 3003, { pid: 102, cls: 'Shell_TrayWnd', title: '' });
    addWindow(world, 3004, { pid: 7000, cls: 'Notepad', title: 'Untitled - Notepad' });
    world.zNext.set(3000, 3001); world.zNext.set(3001, 3002);
    world.zNext.set(3002, 3003); world.zNext.set(3003, 3004);
    return { bridge, world };
  };

  test('跳过自身进程 / 隐藏窗口 / Shell 瞬态类，取第一个合法者', () => {
    const { bridge } = chain();
    assert.strictEqual(callOn('win32', () => bridge.captureBelow(3000)), 3004);
  });

  test('链到尽头无合法窗口 → 0；GW_HWNDNEXT=2 是唯一被使用的遍历命令', () => {
    const { bridge, world } = chain();
    world.zNext.delete(3003); // 任务栏之后无窗口
    assert.strictEqual(callOn('win32', () => bridge.captureBelow(3000)), 0);
    assert.ok(callsOf(world.calls, 'GetWindow').every((c) => c.args[1] === GW_HWNDNEXT),
      'Z 序下探必须用 GW_HWNDNEXT(2)（2026-12-01 曾误用 GW_OWNER=4）');
  });

  test('深度上限 12：前 12 个全为自身窗口时不再下探 → 0', () => {
    const { bridge, world } = chain();
    let prev = 3000;
    for (let i = 0; i < 12; i += 1) { const h = 3100 + i; addWindow(world, h, SELF_WINDOW); world.zNext.set(prev, h); prev = h; }
    world.zNext.set(prev, 3004); // 第 13 跳才是合法窗口
    assert.strictEqual(callOn('win32', () => bridge.captureBelow(3000)), 0);
    assert.strictEqual(callsOf(world.calls, 'GetWindow').length, 12, '有界遍历，防 Z 序环导致死循环');
  });

  test('面板句柄 0 / 非 win32 → 0', () => {
    const { bridge } = chain();
    assert.strictEqual(callOn('win32', () => bridge.captureBelow(0)), 0);
    assert.strictEqual(callOn('linux', () => bridge.captureBelow(3000)), 0);
  });
});

// ==================== isAlive（:409） ====================

describe('paste-bridge: isAlive 句柄存活校验', () => {
  test('win32：IsWindow 判定；0 / 已销毁 / 未知句柄 → false', () => {
    const { bridge, world } = setup('win32');
    addWindow(world, 1001);
    world.dead.add(1002);
    assert.strictEqual(bridge.isAlive(1001), true);
    assert.strictEqual(bridge.isAlive(1002), false, '已关闭的目标窗口');
    assert.strictEqual(bridge.isAlive(0), false);
    assert.strictEqual(bridge.isAlive(0x7fffffff), false, '从未登记的句柄');
  });

  test('macOS：句柄 > 0 即视为存活；非 win32：恒 false', () => {
    const mac = setup('darwin');
    assert.strictEqual(mac.bridge.isAlive(5), true);
    assert.strictEqual(mac.bridge.isAlive(0), false);
    const linux = setup('linux');
    assert.strictEqual(linux.bridge.isAlive(5), false);
  });
});

// ==================== pasteTo：防御短路与错误结构（:464） ====================

describe('paste-bridge: pasteTo 防御短路与错误结构', () => {
  test('目标窗口已关闭（IsWindow=false）→ target-window-closed，带类名现场，不发任何键', async () => {
    const { bridge, world } = pasteSetup();
    world.dead.add(1001);
    const r = await silenceAsync(bridge.pasteTo(1001));
    assert.deepStrictEqual(r.value, { ok: false, restored: 'dead', error: 'target-window-closed(hwnd=1001,class=Chrome_WidgetWin_1)' });
    assert.strictEqual(world.sendInputCalls.length, 0);
    assert.strictEqual(world.spiCalls.length, 0, '短路发生在前台锁定超时改写之前');
  });

  test('句柄为 0 → target-window-closed(hwnd=0,class=?)', async () => {
    const { bridge, world } = pasteSetup();
    const r = await silenceAsync(bridge.pasteTo(0));
    assert.deepStrictEqual(r.value, { ok: false, restored: 'dead', error: 'target-window-closed(hwnd=0,class=?)' });
    assert.strictEqual(world.sendInputCalls.length, 0);
  });

  test('目标是自身进程窗口 → target-is-self（宁可拒绝也不把 Ctrl+V 发进面板）', async () => {
    const { bridge, world } = pasteSetup();
    addWindow(world, 5001, SELF_WINDOW);
    const r = await silenceAsync(bridge.pasteTo(5001));
    assert.deepStrictEqual(r.value, { ok: false, error: 'target-is-self' });
    assert.strictEqual(world.sendInputCalls.length, 0);
    assert.strictEqual(world.setForegroundCalls.length, 0);
  });

  test('修饰键 1500ms 内未松开 → modifiers-held：不切焦、不发键（放弃注入更安全）', async () => {
    const { bridge, world } = pasteSetup();
    world.keyState = () => -32768; // int16 最高位=按住
    const r = await withFastClock(250, () => silenceAsync(bridge.pasteTo(1001)));
    assert.deepStrictEqual(r.value, { ok: false, restored: 'none', error: 'modifiers-held' });
    assert.strictEqual(world.setForegroundCalls.length, 0, '等待期间不得先把目标窗口抢到前台');
    assert.strictEqual(world.sendInputCalls.length, 0);
    assert.strictEqual(world.spiCalls.length, 0);
    assert.ok(r.logs.some((l) => l.includes('修饰键 1500ms 内未松开')));
  });

  test('SendInput 返回 < 4 → sendinput-failed（仍带 restored 归因）', async () => {
    const { bridge, world } = pasteSetup();
    world.sendInputResult = 2;
    const r = await silenceAsync(bridge.pasteTo(1001));
    assert.deepStrictEqual(r.value, { ok: false, restored: 'same', error: 'sendinput-failed' });
  });

  test('SendInput 返回 0 → sendinput-failed', async () => {
    const { bridge, world } = pasteSetup();
    world.sendInputResult = 0;
    const r = await silenceAsync(bridge.pasteTo(1001));
    assert.strictEqual(r.value.ok, false);
    assert.strictEqual(r.value.error, 'sendinput-failed');
  });

  test('FFI 中途抛错 → 错误消息透传、不向上抛，且在途标记复位（下一次不是 busy）', async () => {
    const { bridge, world } = pasteSetup();
    addWindow(world, 1002, { pid: 8000, tid: 8000, title: 'VSCode' });
    world.fg = 1002; // 需要切焦路径
    world.throwIn.add('BringWindowToTop');
    const r = await silenceAsync(bridge.pasteTo(1001));
    assert.deepStrictEqual(r.value, { ok: false, error: 'boom-from-BringWindowToTop' });
    assert.strictEqual(world.spiCalls.length, 3, '异常路径也必须恢复前台锁定超时（finally）');
    world.fg = 1001;
    world.throwIn.clear();
    const again = await silenceAsync(bridge.pasteTo(1001));
    assert.strictEqual(again.value.ok, true, '_pasting 必须在 finally 复位');
  });
});

// ==================== pasteTo：前台切换与键注入时序 ====================

describe('paste-bridge: pasteTo 前台切换与键注入时序', () => {
  test('前台已是目标 → restored=same：零切焦调用，直接注入 Ctrl+V', async () => {
    const { bridge, world } = pasteSetup();
    const r = await silenceAsync(bridge.pasteTo(1001));
    assert.deepStrictEqual(r.value, { ok: true, restored: 'same' });
    assert.strictEqual(world.setForegroundCalls.length, 0);
    assert.strictEqual(world.broughtToTop.length, 0);
    assert.strictEqual(world.showWindowCalls.length, 0);
    assert.strictEqual(world.attachCalls.length, 0);
    assert.strictEqual(world.sendInputCalls.length, 1);
    assert.ok(r.logs.some((l) => l.includes('restored=same') && l.includes('sent=4') && l.includes('key=ctrl-v')));
  });

  test('需要切焦且成功 → restored=ok：BringWindowToTop → SetForegroundWindow，再注入', async () => {
    const { bridge, world } = pasteSetup();
    addWindow(world, 1002, { pid: 8000, tid: 8000, title: 'VSCode' });
    world.fg = 1002;
    const r = await silenceAsync(bridge.pasteTo(1001));
    assert.strictEqual(r.value.ok, true);
    assert.strictEqual(r.value.restored, 'ok');
    const seq = orderOf(world.calls, ['BringWindowToTop', 'SetForegroundWindow', 'AttachThreadInput', 'SendInput']);
    assertBefore(seq, 'BringWindowToTop', 'SetForegroundWindow');
    assertBefore(seq, 'SetForegroundWindow', 'SendInput');
    assert.deepStrictEqual(world.attachCalls, [[8000, 77, true], [8000, 77, false]], '异线程前台：附加输入队列后必须对称解除');
    assert.ok(r.logs.some((l) => l.includes('需要切焦点') && l.includes('WorkBuddy') && l.includes('1002(Chrome_WidgetWin_1)')),
      '切焦现场日志须含目标标题与当前前台句柄/类名');
  });

  test('目标最小化 → 先 ShowWindow(SW_RESTORE=9) 再置顶', async () => {
    const { bridge, world } = pasteSetup();
    addWindow(world, 1002, { pid: 8000, tid: 8000, title: 'VSCode' });
    addWindow(world, 1001, { pid: 7000, tid: 9000, title: 'WorkBuddy', iconic: true });
    world.fg = 1002;
    const r = await silenceAsync(bridge.pasteTo(1001));
    assert.strictEqual(r.value.restored, 'ok');
    assert.deepStrictEqual(world.showWindowCalls, [[1001, SW_RESTORE]]);
    const seq = orderOf(world.calls, ['ShowWindow', 'BringWindowToTop']);
    assertBefore(seq, 'ShowWindow', 'BringWindowToTop');
  });

  test('自附加守卫：前台线程就是自身线程 → 不调 AttachThreadInput（自附加会死锁输入队列）', async () => {
    const { bridge, world } = pasteSetup();
    addWindow(world, 1002, { pid: 8000, tid: 77, title: 'OwnThreadHost' }); // tid === selfTid
    world.fg = 1002;
    await silenceAsync(bridge.pasteTo(1001));
    assert.strictEqual(world.attachCalls.length, 0, 'fg 线程=自身线程时严禁 AttachThreadInput');
    assert.strictEqual(world.setForegroundCalls.length, 1);
  });

  test('前台为 0（真空态）仍尝试切焦：不附加（线程 id 为 0），直接置顶 + SetForegroundWindow', async () => {
    const { bridge, world } = pasteSetup();
    world.fg = 0;
    const r = await silenceAsync(bridge.pasteTo(1001));
    assert.strictEqual(r.value.restored, 'ok');
    assert.strictEqual(world.attachCalls.length, 0);
    assert.deepStrictEqual(world.setForegroundCalls, [1001]);
  });

  test('切焦被拒 → ALT-tap 解锁重试一次成功 → restored=ok-alt', async () => {
    const { bridge, world } = pasteSetup();
    addWindow(world, 1002, { pid: 8000, tid: 8000, title: 'VSCode' });
    world.fg = 1002;
    let attempts = 0;
    world.setForeground = () => (attempts += 1) >= 2; // 首次被拒，ALT-tap 后放行
    const r = await silenceAsync(bridge.pasteTo(1001));
    assert.deepStrictEqual(r.value, { ok: true, restored: 'ok-alt' });
    assert.deepStrictEqual(world.setForegroundCalls, [1001, 1001]);
    assert.deepStrictEqual(world.sendInputCalls.map((c) => c.nInputs), [1, 1, 4], 'ALT down / ALT up / Ctrl+V 四条');
    const tap = decodeInputs(world.sendInputCalls[0]).concat(decodeInputs(world.sendInputCalls[1]));
    assert.deepStrictEqual(tap.map((i) => [i.wVk, i.dwFlags]), [[VK.LMENU, 0], [VK.LMENU, KEYEVENTF_KEYUP]]);
  });

  test('切焦被拒且 ALT-tap 无效 → restore-denied：绝不把键发往错误窗口', async () => {
    const { bridge, world } = pasteSetup();
    addWindow(world, 1002, { pid: 8000, tid: 8000, title: 'VSCode' });
    world.fg = 1002;
    world.setForeground = () => false;
    const r = await silenceAsync(bridge.pasteTo(1001));
    assert.deepStrictEqual(r.value, { ok: false, restored: 'denied', error: 'restore-denied' });
    assert.deepStrictEqual(world.sendInputCalls.map((c) => c.nInputs), [1, 1], '只有 ALT-tap 两条单键，不得出现 4 条组合键');
    assert.strictEqual(world.spiCalls.length, 3, '被拒路径同样恢复前台锁定超时');
    assert.ok(r.logs.some((l) => l.includes('焦点恢复被拒')));
  });

  test('前台锁定超时调用在三段路径上对称：成功 / 被拒 / 注入失败均为 读→置零→恢复 三次', async () => {
    for (const mode of ['ok', 'denied', 'sendinput-failed']) {
      const { bridge, world } = pasteSetup();
      addWindow(world, 1002, { pid: 8000, tid: 8000, title: 'VSCode' });
      world.fg = 1002;
      if (mode === 'denied') world.setForeground = () => false;
      if (mode === 'sendinput-failed') world.sendInputResult = 0;
      await silenceAsync(bridge.pasteTo(1001));
      assert.strictEqual(world.spiCalls.length, 3, `${mode} 路径应恰有 3 次 SystemParametersInfoW`);
      const bufs = world.spiCalls.map((c) => c.pv);
      assert.ok(bufs.every((b) => Buffer.isBuffer(b) && b.length === 4));
      assert.strictEqual(bufs[2], bufs[0], 'finally 恢复必须写回「读到的原值缓冲」（同一缓冲对象）');
    }
  });

  test('key=shift-insert 降级：组合键为 Shift down → Insert down/up → Shift up', async () => {
    const { bridge, world } = pasteSetup();
    const r = await silenceAsync(bridge.pasteTo(1001, { key: 'shift-insert' }));
    assert.strictEqual(r.value.ok, true);
    const chord = decodeInputs(world.sendInputCalls[0]);
    assert.deepStrictEqual(chord.map((i) => [i.wVk, i.dwFlags]), [
      [VK.LSHIFT, 0], [VK.INSERT, 0], [VK.INSERT, KEYEVENTF_KEYUP], [VK.LSHIFT, KEYEVENTF_KEYUP],
    ]);
    assert.ok(r.logs.some((l) => l.includes('key=shift-insert')));
  });
});

// ==================== pasteTo：修饰键等待异步化（2026-11-26） ====================

describe('paste-bridge: 修饰键等待不冻结主进程 + 并发守卫', () => {
  test('修饰键按住 3 拍后松开：等待期间事件循环仍可运行（定时器照常触发）', async () => {
    const { bridge, world } = pasteSetup();
    let heldPolls = 3;
    world.keyState = () => (heldPolls > 0 ? (heldPolls -= 1, -32768) : 0);
    const pending = bridge.pasteTo(1001); // 同步执行到第一个 await（第 1 拍按住）
    let timerFired = false;
    const t = setTimeout(() => { timerFired = true; }, 20);
    const r = await silenceAsync(pending);
    clearTimeout(t);
    assert.strictEqual(r.value.ok, true, '松开后继续完成注入');
    assert.strictEqual(timerFired, true, '等待必须让出事件循环（同步自旋会让 20ms 定时器饿死到注入之后）');
    assert.ok(callsOf(world.calls, 'GetAsyncKeyState').length >= 3, '至少轮询 3 拍');
  });

  test('只检查 4 个左修饰键（Ctrl/Shift/Alt/Win）：任一按住即判定未松开', async () => {
    const { bridge, world } = pasteSetup();
    for (const held of [VK.LCONTROL, VK.LSHIFT, VK.LMENU, VK.LWIN]) {
      world.keyState = (vk) => (vk === held ? -32768 : 0);
      const r = await withFastClock(400, () => silenceAsync(bridge.pasteTo(1001)));
      assert.strictEqual(r.value.error, 'modifiers-held', `按住 vk=0x${held.toString(16)} 应判未松开`);
    }
    const probed = new Set(callsOf(world.calls, 'GetAsyncKeyState').map((c) => c.args[0]));
    assert.deepStrictEqual([...probed].sort((a, b) => a - b), [VK.LSHIFT, VK.LCONTROL, VK.LMENU, VK.LWIN].sort((a, b) => a - b));
  });

  test('并发守卫：在途 pasteTo 未完成时第二次调用直接 busy，完成后恢复可用', async () => {
    const { bridge, world } = pasteSetup();
    let release = false;
    world.keyState = () => (release ? 0 : -32768);
    const first = bridge.pasteTo(1001);
    const second = await bridge.pasteTo(1001);
    assert.deepStrictEqual(second, { ok: false, error: 'busy' }, '重叠注入会互踩焦点与键序，宁可拒绝后一次');
    release = true;
    const r = await silenceAsync(first);
    assert.strictEqual(r.value.ok, true);
    assert.strictEqual(world.sendInputCalls.length, 1, '只有第一次调用真正注入');
    const third = await silenceAsync(bridge.pasteTo(1001));
    assert.strictEqual(third.value.ok, true, '在途标记在 finally 复位');
  });
});

// ==================== SendInput INPUT 结构布局（:672 / :696） ====================

describe('paste-bridge: SendInput INPUT 结构布局（x64：40 字节/条，union 8 对齐）', () => {
  test('Ctrl+V 四条 INPUT：type@0=1、wVk@8、wScan@10=0、dwFlags@12、time@16=0、dwExtraInfo@24=0，cbSize=40', async () => {
    const { bridge, world } = pasteSetup();
    await silenceAsync(bridge.pasteTo(1001));
    const c = world.sendInputCalls[0];
    assert.strictEqual(c.nInputs, 4);
    assert.strictEqual(c.cbSize, 40, 'cbSize=24 时真实 SendInput 直接拒绝（sent=0），已踩坑');
    assert.strictEqual(c.bytes.length, 160);
    const chord = decodeInputs(c);
    assert.deepStrictEqual(chord.map((i) => [i.type, i.wVk, i.dwFlags]), [
      [INPUT_KEYBOARD, VK.LCONTROL, 0], [INPUT_KEYBOARD, VK.V, 0],
      [INPUT_KEYBOARD, VK.V, KEYEVENTF_KEYUP], [INPUT_KEYBOARD, VK.LCONTROL, KEYEVENTF_KEYUP],
    ]);
    for (const i of chord) {
      assert.strictEqual(i.wScan, 0); assert.strictEqual(i.time, 0); assert.strictEqual(i.extra, 0n);
    }
    // 填充字节必须清零（Buffer.alloc 语义），偏移 4-7 / 20-23
    for (let k = 0; k < 4; k += 1) {
      const off = k * 40;
      assert.deepStrictEqual([...c.bytes.subarray(off + 4, off + 8)], [0, 0, 0, 0]);
      assert.deepStrictEqual([...c.bytes.subarray(off + 20, off + 24)], [0, 0, 0, 0]);
      assert.strictEqual(c.bytes.readUInt32LE(off + 28), 0); assert.strictEqual(c.bytes.readUInt32LE(off + 32), 0); assert.strictEqual(c.bytes.readUInt32LE(off + 36), 0);
    }
  });
});

// ==================== macOS CoreGraphics 路径（:610 / :624 / :659） ====================

describe('paste-bridge: macOS CoreGraphics 路径', () => {
  test('AX 未授权 → accessibility-required（CGEventPost 未授权会被系统静默丢弃，必须显式拒绝）', async () => {
    const { bridge, world } = setup('darwin');
    world.trusted = false;
    assert.strictEqual(bridge.isAccessibilityTrusted(), false);
    const r = await silenceAsync(bridge.pasteTo(1));
    assert.deepStrictEqual(r.value, { ok: false, error: 'accessibility-required' });
    assert.strictEqual(world.mac.filter((m) => m[0] === 'CGEventPost').length, 0);
  });

  test('已授权 → 投递 ⌘V：down/up 各带 Command 标志，HID 层投递，对象全部 CFRelease', async () => {
    const { bridge, world } = setup('darwin');
    assert.strictEqual(bridge.isAccessibilityTrusted(), true);
    const t0 = Date.now();
    const r = await silenceAsync(bridge.pasteTo(1));
    assert.strictEqual(Date.now() - t0 >= 10, true, 'down/up 之间有 12ms 间隔');
    assert.deepStrictEqual(r.value, { ok: true, restored: 'mac-focus-release' });
    assert.deepStrictEqual(world.loads, [
      '/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics',
      '/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation',
      '/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices',
    ]);
    const ev = world.mac.filter((m) => m[0] === 'CGEventCreateKeyboardEvent').map((m) => [m[2], m[3]]);
    assert.deepStrictEqual(ev, [[0x09, true], [0x09, false]], 'kVK_ANSI_V down/up');
    const flags = world.mac.filter((m) => m[0] === 'CGEventSetFlags').map((m) => m[2]);
    assert.deepStrictEqual(flags, [0x00100000, 0x00100000], 'CGEventFlagCommand');
    const posts = world.mac.filter((m) => m[0] === 'CGEventPost').map((m) => [m[1], m[2]]);
    assert.deepStrictEqual(posts, [[0, true], [0, false]], 'kCGHIDEventTap：先 down 后 up');
    const order = world.mac.map((m) => m[0]);
    assert.ok(order.indexOf('CGEventPost') < order.lastIndexOf('CGEventPost'), 'down/up 先后');
    assert.strictEqual(order.filter((n) => n === 'CFRelease').length, 3, 'down / up / source 各释放一次');
    assert.ok(order.lastIndexOf('CGEventPost') < order.indexOf('CFRelease'), '投递完成后才释放事件对象');
  });

  test('key=shift-insert 仅改变 restored 标签，实际仍投递 ⌘V（mac 路径无 Shift+Insert 变体）', async () => {
    const { bridge, world } = setup('darwin');
    const r = await silenceAsync(bridge.pasteTo(1, { key: 'shift-insert' }));
    assert.strictEqual(r.value.restored, 'mac-shift-insert');
    assert.deepStrictEqual(world.mac.filter((m) => m[0] === 'CGEventCreateKeyboardEvent').map((m) => [m[2], m[3]]), [[0x09, true], [0x09, false]]);
  });

  test('修饰键（⌘/⇧/⌃/⌥）未松开 → modifiers-held，不创建/投递事件', async () => {
    const { bridge, world } = setup('darwin');
    world.macFlags = 0x00020000; // Shift
    const r = await withFastClock(250, () => silenceAsync(bridge.pasteTo(1)));
    assert.deepStrictEqual(r.value, { ok: false, error: 'modifiers-held' });
    assert.strictEqual(world.mac.filter((m) => m[0] === 'CGEventPost').length, 0);
    world.macFlags = 0x00100000 | 0x00040000; // ⌘⌃
    const r2 = await withFastClock(250, () => silenceAsync(bridge.pasteTo(1)));
    assert.strictEqual(r2.value.error, 'modifiers-held');
  });

  test('事件创建失败（down/up 为空）→ event-create-failed，非空对象仍释放', async () => {
    const { bridge, world } = setup('darwin');
    world.failEventCreate = true; // down 事件创建返回 NULL，up 正常
    const r = await silenceAsync(bridge.pasteTo(1));
    assert.deepStrictEqual(r.value, { ok: false, error: 'event-create-failed' });
    const released = world.mac.filter((m) => m[0] === 'CFRelease').map((m) => m[1]);
    assert.strictEqual(released.length, 2, 'down 为空不释放；up 与 source 各释放一次');
    assert.deepStrictEqual(released[0], { vk: 0x09, down: false });
    assert.strictEqual(released[1], 'SRC');
    assert.strictEqual(world.mac.filter((m) => m[0] === 'CGEventPost').length, 0);
  });
});

// ==================== resolvePasteTarget 边界（:714，基础三例见 pet-interaction.test.js:126） ====================

describe('paste-bridge: resolvePasteTarget 边界补强', () => {
  test('fgNow 只有严格 > 0 才优先；负数/NaN 视为无前台回退 tracked；双无效 → 0', () => {
    const { api } = pasteSetup();
    assert.strictEqual(api.resolvePasteTarget(1, 9999), 1, '最小合法句柄优先于 tracked');
    assert.strictEqual(api.resolvePasteTarget(-5, 777), 777);
    assert.strictEqual(api.resolvePasteTarget(NaN, 777), 777);
    assert.strictEqual(api.resolvePasteTarget(NaN, 0), 0);
    assert.strictEqual(api.resolvePasteTarget(0, -1), -1, 'tracked 原样透传，由调用方 isAlive 兜底');
  });
});

// ==================== FocusTracker（focus-tracker.ts，粘贴目标记录侧） ====================

describe('FocusTracker: 原目标窗口记录（capture / refresh / clear）', () => {
  const { FocusTracker } = require(DIST_TRACKER);

  /**
   * @brief 构造可控句柄的假桥与追踪器
   * @return {{ tracker: object, set: Function, calls: number[] }}
   */
  const mk = () => {
    let hwnd = 0;
    const calls = [];
    const tracker = new FocusTracker({ captureForeground: () => { calls.push(hwnd); return hwnd; } });
    return { tracker, set: (v) => { hwnd = v; }, calls };
  };

  test('capture：抓到有效前台 → true 并记录；抓到 0 → false 且清空旧记录（不返回陈旧句柄）', () => {
    const { tracker, set } = mk();
    set(1001);
    assert.strictEqual(tracker.capture(), true);
    assert.strictEqual(tracker.getHwnd(), 1001);
    set(0);
    assert.strictEqual(tracker.capture(), false);
    assert.strictEqual(tracker.getHwnd(), 0, '前台不可用（自身/Shell 被过滤）时必须清空');
  });

  test('refresh：抓到有效前台 → 覆盖刷新；抓到 0 → 保留旧记录（绝不清空）', () => {
    const { tracker, set } = mk();
    set(1001); tracker.capture();
    set(1002); assert.strictEqual(tracker.refresh(), true);
    assert.strictEqual(tracker.getHwnd(), 1002, '用户切窗后刷新不得停留在陈旧目标');
    set(0); assert.strictEqual(tracker.refresh(), false);
    assert.strictEqual(tracker.getHwnd(), 1002, '面板抢焦瞬间前台=自身 → 保留旧目标（paste 才有句柄可用）');
  });

  test('getHwnd 无时间过期：记录 13 分钟后仍返回（2026-12-01 移除 5 分钟过期）', () => {
    const { tracker, set } = mk();
    const realNow = Date.now;
    let virtual = realNow();
    Date.now = () => virtual;
    try {
      set(1001); tracker.capture();
      virtual += 13 * 60 * 1000;
      assert.strictEqual(tracker.getHwnd(), 1001);
      virtual += 24 * 3600 * 1000;
      assert.strictEqual(tracker.getHwnd(), 1001, '有效性交给 simulate-input 的 isAlive，不靠时间判死');
    } finally { Date.now = realNow; }
  });

  test('clear → 0；无桥实例 capture/refresh 安全返回 false', () => {
    const { tracker, set } = mk();
    set(1001);
    tracker.capture();
    tracker.clear();
    assert.strictEqual(tracker.getHwnd(), 0);
    const bare = new FocusTracker(null);
    assert.strictEqual(bare.capture(), false);
    assert.strictEqual(bare.refresh(), false);
    assert.strictEqual(bare.getHwnd(), 0);
  });
});

// ==================== 【特征钉死·疑似缺陷】（矩阵文档 §12 X-01；修复后须改为断言过滤） ====================

describe('【特征钉死·疑似缺陷 X-01】captureForegroundRetry 不复用 Shell/瞬态类过滤', () => {
  test('前台=任务栏（非自身）时 Retry 原样返回句柄，而 captureForeground 对同一前台返回 0', () => {
    const { bridge, api, world } = setup('win32');
    addWindow(world, 2002, { pid: 102, cls: 'Shell_TrayWnd', title: '' });
    addWindow(world, 1001, { pid: 7000, title: 'WorkBuddy' });
    world.fg = 2002;
    const fgNow = bridge.captureForegroundRetry();
    assert.strictEqual(fgNow, 2002, '当前实现：Retry 仅过滤自身进程（paste-bridge.ts:272-275），瞬态类前台原样返回');
    assert.strictEqual(silence(() => bridge.captureForeground()).value, 0, '对照：captureForeground 同一前台被 TRANSIENT_CLASSES 过滤（:346-352）');
    assert.strictEqual(api.resolvePasteTarget(fgNow, 1001), 2002,
      'index.ts:3382 的 fgNow > tracked 优先级下，任务栏/桌面/IME 句柄会压过有效 tracked → Ctrl+V 发往错误窗口');
  });
});
