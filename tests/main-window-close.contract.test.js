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
