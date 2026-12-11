/**
 * main-window-close.contract.test.js - 主面板关窗恢复契约（2026-12-11）
 *
 * 现象：偶发主面板出现在任务栏，用户用 Windows 关窗后，托盘/Alt+V/贴边
 * 均无法再唤出面板。根因是 mainWindow 被销毁且无拦截/重建，所有唤出入口
 * 在 isDestroyed() 处静默早退（tests/edge-detector.test.js:4-8 早有同类记录）。
 *
 * 契约：
 *  1. 非退出态 close 被拦截：preventDefault + notifyExternalHide + hide；
 *  2. 退出态（before-quit 置 _isQuitting）放行销毁；
 *  3. show 后重申 setSkipTaskbar(true)，堵住任务栏按钮偶发出现；
 *  4. second-instance/activate 不再直接 show() 已销毁窗口，统一走 _summonMainPanel；
 *  5. toggleWindow 兜底路径同样防销毁、不夺焦。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const mainTs = fs.readFileSync(path.join(root, 'src', 'main', 'index.ts'), 'utf8');

const closeAt = mainTs.indexOf("this.mainWindow!.on('close'");
const closeEnd = mainTs.indexOf('    });', closeAt) + '    });'.length;
const closeSrc = mainTs.slice(closeAt, closeEnd);

test('createWindow 注册 close 拦截器（非退出态不销毁窗口）', () => {
  assert.ok(closeAt >= 0, 'mainWindow 必须注册 close 事件');
  assert.match(closeSrc, /if \(this\._isQuitting\) return;/, '退出态必须放行');
  assert.match(closeSrc, /e\.preventDefault\(\)/, '非退出态必须阻止销毁');
  assert.match(closeSrc, /if \(this\._isQuitting\) return;\s*e\.preventDefault\(\)/,
    '先判退出态再拦截');
  assert.match(closeSrc, /this\.edgeDetector\.notifyExternalHide\(\)/, '复位在途 show/hide 链与可见标记');
  assert.match(closeSrc, /mw\.isVisible\(\)\s*\)\s*mw\.hide\(\)/, '可见窗口改为隐藏');
});

test('before-quit 最先置退出标志，避免托盘应用退出被 close 拦截挂住', () => {
  assert.match(mainTs, /_isQuitting:\s*boolean\s*=\s*false/, '退出标志声明');
  const bqStart = mainTs.indexOf("app.on('before-quit'");
  assert.ok(bqStart >= 0, '必须存在 before-quit 清理');
  const bq = mainTs.slice(bqStart, mainTs.indexOf('});', bqStart));
  assert.match(bq, /spikeApp\._isQuitting\s*=\s*true/, '退出前置位');
  assert.ok(bq.indexOf('_isQuitting') < bq.indexOf('globalShortcut.unregisterAll()'),
    '标志置位必须早于清理逻辑');
});

test('show 后重申 setSkipTaskbar(true)（任务栏按钮偶发出现的兜底）', () => {
  const showStart = mainTs.indexOf("this.mainWindow!.on('show'");
  assert.ok(showStart >= 0, '必须存在 show 事件');
  const showHook = mainTs.slice(showStart, mainTs.indexOf('    });', showStart));
  assert.match(showHook, /process\.platform === 'win32'/, '仅 Windows 需要');
  assert.match(showHook, /setSkipTaskbar\(true\)/, '每次 show 幂等重申不入任务栏');
});

test('外部入口统一走 _summonMainPanel，不再直戳已销毁窗口', () => {
  assert.match(mainTs, /_summonMainPanel\(focusOnShow = false\): void/, '统一唤出助手存在');
  const summon = mainTs.slice(mainTs.indexOf('_summonMainPanel(focusOnShow = false): void'),
    mainTs.indexOf('toggleWindow() {'));
  assert.match(summon, /this\.edgeDetector\.forceShow\(null, focusOnShow\)/, '走 EdgeDetector 标准显示链');
  assert.match(summon, /mw\.isDestroyed\(\)/, '兜底路径防销毁');
  assert.match(summon, /mw\.showInactive\(\)/, '兜底路径不夺焦');

  const secondStart = mainTs.indexOf("app.on('second-instance'");
  const second = mainTs.slice(secondStart, mainTs.indexOf('app.whenReady()', secondStart));
  assert.match(second, /spikeApp\._summonMainPanel\(\)/, 'second-instance 改走统一助手');
  assert.doesNotMatch(second, /mainWindow\.show\(\)/, '不得对已销毁窗口直接 show');

  const activateStart = mainTs.indexOf("app.on('activate'");
  const activate = mainTs.slice(activateStart, mainTs.indexOf("app.on('before-quit'", activateStart));
  assert.match(activate, /_summonMainPanel\(\)/, 'activate 改走统一助手');
  assert.doesNotMatch(activate, /mainWindow\.show\(\)/, '不得对已销毁窗口直接 show');
});

test('toggleWindow 兜底分支防销毁且不夺焦', () => {
  const toggle = mainTs.slice(mainTs.indexOf('toggleWindow() {'), mainTs.indexOf('registerShortcut()'));
  assert.match(toggle, /mw\.isDestroyed\(\)/, '先判销毁');
  assert.match(toggle, /mw\.showInactive\(\)/, '无 EdgeDetector 时也用 showInactive');
  assert.doesNotMatch(toggle, /mw\.show\(\)/, '不得直接 show()');
});

// 直接执行源码里的 close 回调体（剥掉 TS 参数标注），验证三个分支真实行为。
const closeBodyMatch = closeSrc.match(/\(e:\s*\{[\s\S]*?\}\)\s*=>\s*\{([\s\S]*)\}\);\s*$/);
assert.ok(closeBodyMatch, 'close 回调可被提取执行');
const closeBody = closeBodyMatch[1].replace(/this\./g, 'self.');

function invokeClose(ctx) {
  let prevented = 0;
  const e = { preventDefault() { prevented++; } };
  new Function('e', `const self = this;\n${closeBody}`).call(ctx, e);
  return prevented;
}

function makeCtx({ quitting, destroyed = false, visible = true }) {
  const calls = [];
  return {
    calls,
    ctx: {
      _isQuitting: quitting,
      edgeDetector: { notifyExternalHide: () => calls.push('notify') },
      mainWindow: {
        isDestroyed: () => destroyed,
        isVisible: () => visible,
        hide: () => calls.push('hide'),
      },
    },
  };
}

test('运行时：非退出态关窗 → 拦截 + 状态复位 + 隐藏', () => {
  const { ctx, calls } = makeCtx({ quitting: false });
  assert.equal(invokeClose(ctx), 1, 'preventDefault 调用一次');
  assert.deepEqual(calls, ['notify', 'hide'], '先复位状态再隐藏');
});

test('运行时：退出态关窗 → 完全放行，不改隐藏、不复位', () => {
  const { ctx, calls } = makeCtx({ quitting: true });
  assert.equal(invokeClose(ctx), 0, '不得 preventDefault');
  assert.deepEqual(calls, [], '退出态不做任何窗口操作');
});

test('运行时：窗口已销毁时关窗事件不再触碰 hide', () => {
  const { ctx, calls } = makeCtx({ quitting: false, destroyed: true });
  assert.equal(invokeClose(ctx), 1, '仍拦截事件');
  assert.deepEqual(calls, ['notify'], '不触碰已销毁窗口');
});

// ==================== 任务栏图标：所有窗口强制 TOOLWINDOW ====================

test('_ensureNoTaskbar 置 WS_EX_TOOLWINDOW、清 WS_EX_APPWINDOW 且保留其余位', () => {
  const helperAt = mainTs.indexOf('_ensureNoTaskbar(win:');
  assert.ok(helperAt >= 0, '必须存在统一任务栏隔离助手');
  const helperSrc = mainTs.slice(helperAt,
    mainTs.indexOf('   * 切换 WS_EX_NOACTIVATE', helperAt));
  assert.match(helperSrc, /WS_EX_TOOLWINDOW\s*=\s*0x00000080/);
  assert.match(helperSrc, /WS_EX_APPWINDOW\s*=\s*0x00040000/);
  assert.match(helperSrc, /\(cur \| BigInt\(WS_EX_TOOLWINDOW\)\) & ~BigInt\(WS_EX_APPWINDOW\)/,
    '置 TOOLWINDOW 同时清 APPWINDOW，保留 TOPMOST/NOACTIVATE/LAYERED');
  assert.match(helperSrc, /readBigInt64LE\(0\)/, '读原生 HWND');
});

test('所有窗口 show 后统一隔离任务栏，且注册早于窗口创建', () => {
  const spikeAt = mainTs.indexOf('const spikeApp = new ClipboardSpikeApp()');
  const hookAt = mainTs.indexOf("app.on('browser-window-created'", spikeAt);
  assert.ok(hookAt >= 0, '必须存在全局窗口创建钩子');
  const readyAt = mainTs.indexOf('app.whenReady()', hookAt);
  assert.ok(hookAt < readyAt, '钩子必须早于 createWindow() 的调用时机');
  const hook = mainTs.slice(hookAt, mainTs.indexOf('// JS 层异常快照接线', hookAt));
  assert.match(hook, /_ensureNoTaskbar\(win\)/, '统一走隔离助手');
  assert.match(hook, /if \(!win\.isDestroyed\(\)\) spikeApp\._ensureNoTaskbar\(win\)/,
    '创建当下先写一次（隐藏触发条等不常 show 的窗口）');
  assert.match(hook, /win\.on\('show'/, '在每次 show 后重申');
});

test('运行时：EXSTYLE 0x8 → 0x88（TOOLWINDOW 置位、APPWINDOW 清零）', () => {
  const helperAt = mainTs.indexOf('_ensureNoTaskbar(win:');
  const helperSrc = mainTs.slice(helperAt,
    mainTs.indexOf('   * 切换 WS_EX_NOACTIVATE', helperAt));
  const sigEnd = helperSrc.indexOf('): void {') + '): void {'.length;
  const body = helperSrc.slice(sigEnd, helperSrc.lastIndexOf('\n  }'))
    .replace(/\s+as number \| bigint/g, ''); // 剥掉 TS 类型标注供运行时执行

  let written = null;
  const fakeKoffi = {
    load: () => ({
      func: (sig) => sig.includes('GetWindowLongPtrW')
        ? () => 0x8
        : (_hwnd, _index, value) => { written = value; },
    }),
  };
  const fakeProcess = { platform: 'win32' };
  const win = { getNativeWindowHandle: () => Buffer.alloc(8) };
  const fakeRequire = (id) => {
    if (id === 'koffi') return fakeKoffi;
    throw new Error('unexpected require: ' + id);
  };
  new Function('require', 'process', 'win', body)(fakeRequire, fakeProcess, win);
  assert.equal(written, 0x88, '0x8 TOPMOST | 0x80 TOOLWINDOW，且不得带 0x40000 APPWINDOW');
});
