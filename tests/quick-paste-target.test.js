'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const main = process.env.CS_TEST_DIST_MAIN || path.resolve(__dirname, '../dist/main');

// 仅替换 FFI 边界，实际经过焦点恢复、修饰键等待和按键投递分支。
function fixture(t, platform) {
  const world = {
    fg: 20, pid: process.pid + 1, trusted: true, alive: true,
    events: [], released: [], window: { id: 20 },
  };
  const api = {
    GetCurrentProcessId: () => process.pid,
    GetCurrentThreadId: () => 1,
    GetWindowThreadProcessId: (hwnd, out) => {
      if (out) out.writeUInt32LE(hwnd === 1 ? process.pid : world.pid);
      return 2;
    },
    GetForegroundWindow: () => world.fg,
    GetClassNameW: () => 0, GetWindowTextW: () => 0,
    IsWindow: () => world.alive, IsWindowVisible: () => true,
    IsIconic: () => false, GetAsyncKeyState: () => 0,
    SetForegroundWindow: h => { world.fg = h; return true; },
    BringWindowToTop: () => true, SystemParametersInfoW: () => true,
    SendInput: n => { world.events.push('ctrl-v'); return n; },
    AXIsProcessTrusted: () => world.trusted,
    AXUIElementCreateSystemWide: () => 'system',
    CFStringCreateWithCString: (_, key) => key,
    AXUIElementCopyAttributeValue: (owner, key, out) => {
      if (owner === 'system' && key === 'AXFocusedApplication') out[0] = 'app';
      else if (owner === 'app' && key === 'AXFocusedWindow') out[0] = world.window;
      else return -1;
      return 0;
    },
    AXUIElementGetPid: (_, out) => { out.writeInt32LE(world.pid); return 0; },
    CFEqual: (a, b) => a.id === b.id,
    CFRelease: obj => world.released.push(obj),
    CGEventSourceFlagsState: () => 0, CGEventSourceCreate: () => 'src',
    CGEventCreateKeyboardEvent: (_, __, down) => down ? 'down' : 'up',
    CGEventSetFlags: () => {}, CGEventPost: (_, ev) => world.events.push(ev),
  };
  const koffi = { load: () => ({
    func: sig => api[/(\w+)\s*\(/.exec(sig)[1]],
  }) };
  const orig = Module._load;
  const desc = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform });
  Module._load = function (id, ...args) {
    return id === 'koffi' ? koffi : orig.call(this, id, ...args);
  };
  t.after(() => {
    Module._load = orig;
    Object.defineProperty(process, 'platform', desc);
  });
  const bridge = path.join(main, 'paste-bridge.js');
  const quick = path.join(main, 'quick-paste.js');
  delete require.cache[bridge];
  delete require.cache[quick];
  return { world, bridge: new (require(bridge).PasteBridge)(), quick: () => require(quick) };
}

for (const os of ['win32', 'darwin']) {
  test(os + ' 回写失败时不发键', async t => {
    const { world, bridge } = fixture(t, os);
    const result = await bridge.pasteTo(20, { beforeSend: () => false });
    assert.equal(result.ok, false);
    assert.deepEqual(world.events, []);
  });

  test(os + ' 仅向绑定窗口投递一次，释放后拒绝复用', async t => {
    const { world, quick } = fixture(t, os);
    const { captureTarget, pasteTarget, releaseTarget } = quick();
    const target = captureTarget();
    if (os === 'win32') world.fg = 1;
    const write = () => { world.events.push('write'); return true; };
    assert.equal(await pasteTarget(target, write), true);
    releaseTarget(target);
    releaseTarget(target);
    assert.equal(await pasteTarget(target, write), false);
    assert.deepEqual(world.events, os === 'win32' ? ['write', 'ctrl-v'] : ['write', 'down', 'up']);
    if (os === 'darwin') assert.ok(world.released.includes(world.window));
  });

  test(os + ' 切窗、原 PID 变化、目标消失或撤权时不回写不投递', async t => {
    const { world, quick } = fixture(t, os);
    const { captureTarget, pasteTarget, releaseTarget } = quick();
    const target = captureTarget();
    const write = () => { world.events.push('write'); return true; };
    world.fg = 21;
    world.window = { id: 21 };
    assert.equal(await pasteTarget(target, write), false);
    world.fg = 20;
    world.window = { id: 20 };
    world.pid++;
    assert.equal(await pasteTarget(target, write), false);
    world.pid--;
    world.alive = world.trusted = false;
    assert.equal(await pasteTarget(target, write), false);
    assert.equal(captureTarget(), null);
    releaseTarget(target);
    assert.deepEqual(world.events, []);
  });

  test(os + ' 回写过程中焦点丢失时不发键', async t => {
    const { world, quick } = fixture(t, os);
    const { captureTarget, pasteTarget, releaseTarget } = quick();
    const target = captureTarget();
    assert.equal(await pasteTarget(target, () => {
      world.fg = 21;
      world.window = { id: 21 };
      return true;
    }), false);
    assert.deepEqual(world.events, []);
    releaseTarget(target);
  });
}
