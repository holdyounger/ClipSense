/**
 * pet-panel-exclusive.contract.test.js - 桌宠 / 主面板同屏回归锁（2026-12-02）
 *
 * 偶发症状：桌宠与主面板同时显示，复现场景不明。
 * 根因：互斥原先只靠 setOnShown 单次 hide 桌宠；但桌宠显示有三条异步路径
 *   （pet-paint-ready / 1200ms 兑底 / 50ms 显隐自愈）直接调 _showPetWindow()，
 *   一旦面板在舞台创建后才唤起，迟到的 paint-ready 或自愈轮询把桌宠重新 show 出来 → 同屏。
 * 修法：在所有路径的汇聚点 _showPetWindow() 以 mainWindow.isVisible() 为权威统一拦截。
 *
 * 本套锁死：①守卫存在且判据为原生可见性；②守卫早于 showInactive；
 * ③所有异步显示路径都汇聚 _showPetWindow（不得旁路直接 show 舞台）；
 * ④setOnHidden 时序：mainWindow.hide() 先于 _onHidden 调用（守卫不误拦正常登场）。
 */
'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const mainTs = read('src/main/index.ts');
const edgeTs = read('src/main/edge-detector.ts');

describe('桌宠/主面板互斥：汇聚点守卫（2026-12-02 同屏修复）', () => {
  test('_showPetWindow 汇聚点含面板可见守卫，判据用 mainWindow 原生可见性', () => {
    const start = mainTs.indexOf('_showPetWindow(): void');
    assert.ok(start > 0, '须有 _showPetWindow 汇聚点');
    const fn = mainTs.slice(start, start + 1800);
    assert.match(fn, /this\.mainWindow\.isVisible\(\)/, '守卫判据为原生可见性（与 edge-detector 定位链同口径）');
    assert.match(fn, /if \(win\.isVisible\(\)\) win\.hide\(\)/, '面板在场时确保桌宠隐藏，不留残影');
    assert.match(fn, /return;/, '面板在场直接返回，不播显示链');
  });

  test('守卫早于真正 showInactive（不能show完再判定）', () => {
    const start = mainTs.indexOf('_showPetWindow(): void');
    const fn = mainTs.slice(start, start + 2200);
    const guard = fn.indexOf('this.mainWindow.isVisible()');
    const show = fn.indexOf('win.showInactive()');
    assert.ok(guard > -1 && show > -1, '守卫与显示动作都须存在');
    assert.ok(guard < show, '守卫必须在 showInactive 之前拦截，否则仍会短暂同屏');
  });

  test('三条异步显示路径都汇聚 _showPetWindow，无旁路直接 show 桌宠舞台', () => {
    // paint-ready / 兑底 timer / 显隐自愈轮询：均经 _showPetWindow，守卫才能覆盖
    const paintReady = mainTs.slice(mainTs.indexOf("ipcMain.on('pet-paint-ready'"), mainTs.indexOf("ipcMain.on('pet-paint-ready'") + 160);
    assert.match(paintReady, /_showPetWindow\(\)/, 'pet-paint-ready 走汇聚点');
    const fallback = mainTs.slice(mainTs.indexOf('_petShowFallback = setTimeout'), mainTs.indexOf('_petShowFallback = setTimeout') + 90);
    assert.match(fallback, /_showPetWindow\(\)/, '1200ms 兑底走汇聚点');
    assert.match(mainTs, /if \(!win\.isVisible\(\)\)[\s\S]{0,260}?_showPetWindow\(\)/, '50ms 显隐自愈走汇聚点');
  });

  test('setOnHidden 链路：mainWindow.hide() 先于 _onHidden 回调，守卫不误拦正常登场', () => {
    // 取推出完成段（_onHidden 调用处）核对先后顺序
    const hiddenCb = edgeTs.indexOf('if (this._onHidden) this._onHidden()');
    assert.ok(hiddenCb > 0, '须有 _onHidden 调用点');
    const hideCall = edgeTs.lastIndexOf('this.mainWindow.hide();', hiddenCb);
    assert.ok(hideCall > -1 && hideCall < hiddenCb,
      '面板 hide 必须先于 _onHidden，否则 setOnHidden→桌宠登场会被面板可见守卫误拦');
    const flagFalse = edgeTs.lastIndexOf('this.isWindowVisible = false;', hiddenCb);
    assert.ok(flagFalse > -1 && flagFalse < hiddenCb, 'isWindowVisible 同步置 false 也须先于回调');
  });

  test('setOnShown 仍保留单次隐藏桌宠（双保险：入场即收，配合汇聚点守卫）', () => {
    const start = mainTs.indexOf('setOnShown(() => {');
    const fn = mainTs.slice(start, start + 420);
    assert.match(fn, /this\.petStage\.hide\(\)/, '面板显示时立即隐藏桌宠（第一道）');
    assert.match(fn, /this\._petModeOn/, '仅桌宠模式执行，避免影响贴边/纯隐藏');
  });
});
