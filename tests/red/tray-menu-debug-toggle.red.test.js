'use strict';
/** 红灯：托盘菜单调试模式开关（2026-11-30 小M）
 *
 * 背景：托盘菜单窗此前无任何 DevTools 入口（现有两个调试项只覆盖主面板/桌宠舞台）。
 * 难点：托盘菜单窗失焦即隐藏（blur → hide），DevTools 一获得焦点菜单就消失，
 * 开关本身失去意义。故开关必须与「DevTools 打开时暂停 blur 隐藏」成对。
 *
 * 契约：
 * DBG-01 菜单项存在：label 含「托盘菜单」，type checkbox，visible 走 _debugAllowed()
 * DBG-02 独立状态：config 键 trayMenuDebugMode，禁止复用 petDebugMode
 *       （现有两个调试项共用 _petDebugMode，勾一个另一个跟着变——第三个不得再挂上去）
 * DBG-03 DevTools 开/关：勾选 openDevTools、取消 closeDevTools，均作用于 trayMenuWindow
 * DBG-04 blur 让位：DevTools 打开时 blur 处理器不得 hide（否则点 DevTools 即消失）
 *        2026-12-01 三状态拆分后升级为「任一窗口 DevTools 存活即不 hide」，
 *        保证勾主面板/桌宠 DevTools（Detach 抢焦点）时菜单不被收起，可连续勾选。
 * DBG-05 自动复位：DevTools 被直接关闭（devtools-closed 事件）时开关回 false 并写回 config
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..', '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

describe('托盘菜单调试模式开关', () => {
  const main = read('src/main/index.ts');
  // 定位菜单项块：从 label 起到下一个同级菜单项的 label（不依赖固定字符窗口，
  // 避免注释/逻辑长度变化造成误报——2026-11-30 首版用 400 字符窗口即被自身实现撑爆）
  const LABEL_RE = /label:\s*'调试模式（托盘菜单 DevTools）'/;
  const itemBlock = () => {
    const i = main.search(LABEL_RE);
    if (i < 0) return null;
    const next = main.indexOf("\n      {\n", i + 10); // 下一个菜单项起始
    return main.slice(i, next > 0 ? next : i + 1500);
  };

  test('DBG-01：菜单项存在，仅 dev 环境可见，类型 checkbox', () => {
    const block = itemBlock();
    assert.ok(block, '未找到「调试模式（托盘菜单 DevTools）」菜单项');
    assert.match(block, /visible:\s*this\._debugAllowed\(\)/,
      '调试入口必须走 _debugAllowed()（仅 start:dev 可见，与另两个调试项同口径）');
    assert.match(block, /type:\s*'checkbox'/, '开关类型必须是 checkbox');
  });

  test('DBG-02：独立状态与 config 键，不复用 petDebugMode', () => {
    const block = itemBlock();
    assert.ok(block, '未找到托盘菜单调试项');
    assert.match(block, /checked:\s*this\._trayMenuDebugMode/, '勾选态读独立字段 _trayMenuDebugMode');
    assert.match(block, /trayMenuDebugMode:\s*menuItem\.checked/, '写回独立 config 键 trayMenuDebugMode');
    assert.doesNotMatch(block, /petDebugMode/,
      '禁止复用 petDebugMode：现有两个调试项已因共用该键而联动，第三个必须独立');
    assert.match(main, /_trayMenuDebugMode:\s*boolean/, '需声明 _trayMenuDebugMode 字段');
  });

  test('DBG-03：勾选开 DevTools、取消关 DevTools，作用于托盘菜单窗', () => {
    const block = itemBlock();
    assert.ok(block, '未找到托盘菜单调试项');
    assert.match(block, /this\.trayMenuWindow/, '必须操作 trayMenuWindow（非主面板/桌宠）');
    assert.match(block, /openDevTools\(\{\s*mode:\s*'detach'\s*\}\)/, '勾选：detach 模式打开（独立窗口便于对照）');
    assert.match(block, /closeDevTools\(\)/, '取消：关闭 DevTools');
  });

  test('DBG-04：DevTools 打开时 blur 处理器不得隐藏托盘菜单', () => {
    // 定位托盘菜单窗的 blur 处理器：创建块内含穿透重置 setIgnoreMouseEvents(false) 的那一个
    const i = main.indexOf("win.setIgnoreMouseEvents(false, { forward: true });");
    assert.ok(i >= 0, '未找到托盘菜单窗 blur 处理器（穿透重置处）');
    const blur = main.slice(Math.max(0, i - 200), i + 400);
    assert.match(blur, /win\.on\('blur'/, '穿透重置应位于 blur 处理器内');
    assert.match(blur, /_anyDebugDevToolsOpen\(\)/,
      'blur 处理器须先判 _anyDebugDevToolsOpen()：任一窗口 DevTools 存活就不隐藏，'
      + '否则勾主面板/桌宠 DevTools 抢焦点时菜单被收起，无法连续勾选');
    // 判定函数：用 devToolsWebContents 存活判定（与 F12 主面板同法），不得用不可靠的 capturePage
    const fn = main.slice(main.indexOf('_anyDebugDevToolsOpen(): boolean'), main.indexOf('_anyDebugDevToolsOpen(): boolean') + 600);
    assert.match(fn, /devToolsWebContents/, 'DevTools 打开判定须用 devToolsWebContents 存活判定');
    assert.doesNotMatch(fn, /capturePage/, '禁止用 capturePage 判定（主面板 F12 已踩过不可靠）');
  });

  test('DBG-05：DevTools 被直接关闭时开关自动复位', () => {
    assert.match(main, /devtools-closed/,
      '须监听 devtools-closed：用户直接关 DevTools 窗口时开关复位（否则勾选态与实际脱节）');
    const i = main.indexOf("webContents.on('devtools-closed'");
    assert.ok(i >= 0, '未找到 devtools-closed 监听');
    const h = main.slice(i, i + 500);
    assert.match(h, /_trayMenuDebugMode\s*=\s*false/, 'devtools-closed 必须把开关置回 false');
    assert.match(h, /trayMenuDebugMode:\s*false/, '并写回 config');
  });
});
