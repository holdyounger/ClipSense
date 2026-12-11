'use strict';
/** 契约：三处 DevTools 调试模式拆分（2026-12-01 小M）
 *
 * 背景：主面板/桌宠两个调试项此前共用 `_petDebugMode` + config.petDebugMode，
 * 启动只有 petStage 的 did-finish-load 会据此自动弹 DevTools → 「两个都勾着、
 * 只弹 pet」。托盘菜单项虽独立，但 blur 让位只看托盘自己的 DevTools，
 * 勾主面板/桌宠 DevTools（Detach 抢焦点）仍会把菜单收起，无法连续勾选。
 *
 * 契约：
 * DBG-S1 三处独立状态/配置键：mainPanelDebugMode / petDebugMode / trayMenuDebugMode
 *        各自的字段声明、checked 读取、click 写回互不串用。
 * DBG-S2 三窗口启动自动弹：mainWindow / petStage / trayMenuWindow 各自 did-finish-load
 *        按「_debugAllowed() && 自身字段」决定是否 openDevTools，勾哪个弹哪个。
 * DBG-S3 勾选不关菜单：调试项序列化带 keepOpen 标记，渲染层据此跳过 requestClose。
 * DBG-S4 blur 让位用 _anyDebugDevToolsOpen()：任一窗口 DevTools 存活即不 hide。
 * DBG-S5 init 从 config 恢复三个字段（含托盘菜单，不再强制 false）。
 * 2026-12-02 扩充：更新窗口补第四处调试开关 updateWindowDebugMode（详见
 * update-window.contract.test.js），_anyDebugDevToolsOpen() 同步覆盖第四窗口。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

describe('三处 DevTools 调试模式拆分', () => {
  const main = read('src/main/index.ts');
  const html = read('src/renderer/tray-menu.html');

  // 截取某个 label 起到下一个同级菜单项 `{` 起始的块
  const itemBlock = (label) => {
    const i = main.indexOf("label: '" + label + "'");
    if (i < 0) return null;
    const next = main.indexOf('\n      {\n', i + 10);
    return main.slice(i, next > 0 ? next : i + 2000);
  };

  const MAIN_LABEL = '调试模式（主面板 DevTools）';
  const PET_LABEL = '调试模式（桌宠 DevTools）';
  const TRAY_LABEL = '调试模式（托盘菜单 DevTools）';

  test('DBG-S1：三处各自独立字段与配置键，不串用 petDebugMode', () => {
    // 字段声明
    assert.match(main, /_mainPanelDebugMode:\s*boolean\s*=\s*false/, '需声明独立字段 _mainPanelDebugMode');
    assert.match(main, /_petDebugMode:\s*boolean\s*=\s*false/, '桌宠字段 _petDebugMode 保留');
    assert.match(main, /_trayMenuDebugMode:\s*boolean\s*=\s*false/, '需声明独立字段 _trayMenuDebugMode');

    const mainBlock = itemBlock(MAIN_LABEL);
    const petBlock = itemBlock(PET_LABEL);
    const trayBlock = itemBlock(TRAY_LABEL);
    assert.ok(mainBlock && petBlock && trayBlock, '三个调试菜单项都应存在');

    // 主面板：checked / 写回各自独立
    assert.match(mainBlock, /checked:\s*this\._mainPanelDebugMode/, '主面板勾选态读 _mainPanelDebugMode');
    assert.match(mainBlock, /mainPanelDebugMode:\s*menuItem\.checked/, '主面板写回 mainPanelDebugMode');
    // 桌宠：仍用 petDebugMode
    assert.match(petBlock, /checked:\s*this\._petDebugMode/, '桌宠勾选态读 _petDebugMode');
    assert.match(petBlock, /petDebugMode:\s*menuItem\.checked/, '桌宠写回 petDebugMode');
    // 托盘：独立，禁止串用 petDebugMode
    assert.match(trayBlock, /checked:\s*this\._trayMenuDebugMode/, '托盘勾选态读 _trayMenuDebugMode');
    assert.match(trayBlock, /trayMenuDebugMode:\s*menuItem\.checked/, '托盘写回 trayMenuDebugMode');
    assert.doesNotMatch(trayBlock, /petDebugMode/, '托盘项不得串用 petDebugMode');
  });

  test('DBG-S2：三窗口启动按各自字段自动弹 DevTools（勾哪个弹哪个）', () => {
    // 每处 did-finish-load 门控必须是「_debugAllowed() && 自身字段」双门槛，
    // 写法因历史原因不同（主面板/托盘用 early return，桌宠用 const dbg），逐个精确锁定。
    assert.match(main, /if\s*\(!this\._debugAllowed\(\)\s*\|\|\s*!this\._mainPanelDebugMode\)\s*return;/,
      '主面板 did-finish-load 须按 _mainPanelDebugMode 门控');
    assert.match(main, /const dbg\s*=\s*this\._debugAllowed\(\)\s*&&\s*this\._petDebugMode;/,
      '桌宠 did-finish-load 须按 _petDebugMode 门控');
    assert.match(main, /if\s*\(!this\._debugAllowed\(\)\s*\|\|\s*!this\._trayMenuDebugMode\)\s*return;/,
      '托盘菜单 did-finish-load 须按 _trayMenuDebugMode 门控');
    // 三处 openDevTools 均 detach 模式，且各窗口各一次
    const detachOpens = main.match(/openDevTools\(\{\s*mode:\s*'detach'\s*\}\)/g) || [];
    assert.ok(detachOpens.length >= 3, `应有至少三处 detach 自动弹（实际 ${detachOpens.length}）`);
  });

  test('DBG-S3：调试项序列化带 keepOpen，渲染层据此跳过 requestClose', () => {
    // 主进程：label 以「调试模式（」开头的节点打 keepOpen 标记
    assert.match(main, /label\.indexOf\('调试模式（'\)\s*===\s*0\)\s*node\.keepOpen\s*=\s*true/,
      '序列化节点时须给调试模式项打 keepOpen=true');
    // 渲染层：点击后若 keepOpen 则不 requestClose
    assert.match(html, /if\s*\(!node\.keepOpen\)\s*requestClose\(\)/,
      '渲染层调试项勾选后须保持菜单打开，便于连续勾选');
  });

  test('DBG-S4：blur 让位用 _anyDebugDevToolsOpen() 覆盖三窗口', () => {
    const i = main.indexOf("_anyDebugDevToolsOpen(): boolean");
    assert.ok(i >= 0, '需定义 _anyDebugDevToolsOpen()');
    const fn = main.slice(i, i + 500);
    assert.match(fn, /this\.mainWindow/, '须检查主面板窗口');
    assert.match(fn, /this\.petStage/, '须检查桌宠舞台');
    assert.match(fn, /this\.trayMenuWindow/, '须检查托盘菜单窗口');
    assert.match(fn, /devToolsWebContents/, '用 devToolsWebContents 存活判定');
    // blur 处理器调用新判定
    const blurI = main.indexOf('win.setIgnoreMouseEvents(false, { forward: true });');
    const blur = main.slice(Math.max(0, blurI - 200), blurI + 400);
    assert.match(blur, /_anyDebugDevToolsOpen\(\)/, '托盘菜单 blur 须走三窗口判定');
    assert.doesNotMatch(blur, /if\s*\(this\._trayMenuDevToolsOpen\(\)\)\s*return/,
      '不得再用只看托盘自身的旧判定');
  });

  test('DBG-S5：init 从 config 恢复三个调试字段（托盘不再强制 false）', () => {
    assert.match(main, /this\._mainPanelDebugMode\s*=\s*cfg\.mainPanelDebugMode\s*===\s*true/);
    assert.match(main, /this\._petDebugMode\s*=\s*cfg\.petDebugMode\s*===\s*true/);
    assert.match(main, /this\._trayMenuDebugMode\s*=\s*cfg\.trayMenuDebugMode\s*===\s*true/,
      '托盘菜单调试态须跨重启恢复，不再强制 false');
    assert.doesNotMatch(main, /this\._trayMenuDebugMode\s*=\s*false;\s*\/\/.*不跨重启/,
      '旧「托盘调试态不跨重启恢复」逻辑应已移除');
  });
});
