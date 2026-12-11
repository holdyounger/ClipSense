/**
 * 双击粘贴夺焦根因修复契约（2026-12-01）
 *
 * 现象：WorkBuddy 输入框中唤出面板后，第一次点击列表条目就把前台焦点
 * 抢成面板，第二次点击时目标窗口已失焦，Ctrl+V 注入落空（双击失效）。
 * 契约：
 *  1. 主面板常态 WS_EX_NOACTIVATE，鼠标点击不激活窗口；
 *  2. 仅搜索输入（focus-search）临时移除 NOACTIVATE 以恢复键盘可达；
 *  3. blur-search / 面板隐藏后恢复 NOACTIVATE；
 *  4. 渲染层列表区域 pointerdown 跳过 focusSearch，其它区域保留。
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const mainTs = read('src/main/index.ts');
const rendererTs = read('src/renderer/main.ts');
const edgeTs = read('src/main/edge-detector.ts');

test('主面板创建时即套用 NOACTIVATE（常态点击不夺焦）', () => {
  const createWindow = mainTs.slice(mainTs.indexOf('new BrowserWindow({'), mainTs.indexOf('const isMacBar'));
  assert.match(createWindow, /this\._applyNoActivate\(this\.mainWindow!?\)/,
    'createWindow 内必须给主面板加 NOACTIVATE');
});

test('_setNoActivate 支持双向切换且保留 TOPMOST', () => {
  assert.match(mainTs, /_setNoActivate\(win:[\s\S]*?enabled:\s*boolean\)/, '双向切换方法存在');
  const body = mainTs.slice(mainTs.indexOf('_setNoActivate(win:'), mainTs.indexOf('_applyNoActivate(win:'));
  assert.match(body, /cur\s*&\s*~BigInt\(WS_EX_NOACTIVATE\)/, '切换前先清旧位（移除时才真正去掉）');
  assert.match(body, /enabled\s*\?\s*\(base\s*\|\s*BigInt\(WS_EX_NOACTIVATE\)\)\s*:\s*base/,
    '按 enabled 置位/清位');
  assert.match(body, /BigInt\(WS_EX_TOPMOST\)/, 'TOPMOST 位不能被 NOACTIVATE 切换覆盖');
});

test('focus-search 抢焦前临时移除 NOACTIVATE，刷新目标仍先于聚焦', () => {
  const handler = mainTs.slice(mainTs.indexOf("ipcMain.handle('focus-search'"), mainTs.indexOf("ipcMain.handle('blur-search'"));
  assert.match(handler, /focusTracker\.refresh\(\)/, '抢焦前刷新粘贴目标');
  assert.match(handler, /_setNoActivate\(this\.mainWindow,\s*false\)/, '临时移除 NOACTIVATE 恢复键盘输入');
  const refreshAt = handler.indexOf('focusTracker.refresh()');
  const noActivateAt = handler.indexOf('_setNoActivate(');
  const focusAt = handler.indexOf('this.mainWindow.focus()');
  assert.ok(refreshAt >= 0 && noActivateAt > refreshAt && focusAt > noActivateAt,
    '顺序必须是 refresh → 移除 NOACTIVATE → focus');
});

test('blur-search 与面板隐藏都恢复 NOACTIVATE', () => {
  const blurStart = mainTs.indexOf("ipcMain.handle('blur-search'");
  const blur = mainTs.slice(blurStart, mainTs.indexOf("ipcMain.handle('", blurStart + 10));
  assert.match(blur, /_setNoActivate\(this\.mainWindow,\s*true\)/, '搜索结束恢复不夺焦');

  const hidden = mainTs.slice(mainTs.indexOf("setOnHidden(() => {"), mainTs.indexOf('setOnVisibilityChanged'));
  assert.match(hidden, /_setNoActivate\(this\.mainWindow,\s*true\)/, '面板隐藏兜底恢复不夺焦');
});

test('show 事件重申 NOACTIVATE（show 可能重置 EXSTYLE），搜索态豁免', () => {
  assert.match(mainTs, /_mainPanelKeepNoActivate:\s*boolean\s*=\s*true/, '常态标志存在');
  const showHook = mainTs.slice(mainTs.indexOf("this.mainWindow!.on('show'"), mainTs.indexOf('const isMacBar'));
  assert.match(showHook, /if\s*\(this\._mainPanelKeepNoActivate/, 'show 事件按标志重申 NOACTIVATE');
  assert.match(showHook, /_applyNoActivate\(this\.mainWindow!?\)/, '重申走常开入口');

  const focusHandler = mainTs.slice(mainTs.indexOf("ipcMain.handle('focus-search'"), mainTs.indexOf("ipcMain.handle('blur-search'"));
  assert.match(focusHandler, /_mainPanelKeepNoActivate\s*=\s*false/, '搜索输入时豁免重申');
  const blurStart = mainTs.indexOf("ipcMain.handle('blur-search'");
  const blurHandler = mainTs.slice(blurStart, mainTs.indexOf("ipcMain.handle('", blurStart + 10));
  assert.match(blurHandler, /_mainPanelKeepNoActivate\s*=\s*true/, '搜索结束恢复常态');
});

test('Alt+V 显式唤出也不抢焦（NOACTIVATE 挡不住程序化 focus）', () => {
  const reveal = edgeTs.slice(edgeTs.indexOf('_beginShowTransition('), edgeTs.indexOf('_hideWindow(') > 0 ? edgeTs.indexOf('_hideWindow(') : undefined);
  assert.match(reveal, /showInactive\(\)/, '显式唤出统一 showInactive');
  assert.ok(!/this\.mainWindow\.focus\(\)/.test(reveal), '显示链路不得程序化 focus()');
  const early = edgeTs.slice(edgeTs.indexOf('已可见时消费挂起的显式唤出意图'), edgeTs.indexOf('return;', edgeTs.indexOf('已可见时消费挂起的显式唤出意图')));
  assert.ok(!/mainWindow\.focus\(\)/.test(early), '已可见再按 Alt+V 也不得抢焦');
  assert.match(early, /_onShown/, '但仍重抓粘贴目标');
});

test('渲染层列表 pointerdown 不调 focusSearch，其它区域保留', () => {
  const listGuard = rendererTs.indexOf('listEl.contains(target)');
  assert.ok(listGuard >= 0, '全局 pointerdown 含列表守卫');
  const body = rendererTs.slice(listGuard - 200, listGuard + 400);
  assert.match(body, /listEl\.contains\(target\)[\s\S]*?return/, '列表命中直接返回');
  assert.match(body, /return;[\s\S]*?window\.clipboardAPI\.focusSearch\(\)/, '非列表区域仍启用键盘焦点');
});
