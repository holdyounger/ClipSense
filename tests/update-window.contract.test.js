/**
 * update-window.contract.test.js - 检查更新独立窗口（2026-12-01）
 *
 * 覆盖：
 *   ① 主进程托盘入口改走 _showUpdateWindow()，懒创建单例 BrowserWindow；
 *   ② update:init / update:close IPC 存在，撤销窗口警告下发；
 *   ③ 进度仍由 event.sender 精确推到调用窗口（复用 update-download 链路）；
 *   ④ 渲染层状态机：checking → available → downloading(进度条) → ready → install；
 *   ⑤ 不静默安装：安装需按钮 + 二次确认（window.confirm）。
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const mainTs = read('src/main/index.ts');
const html = read('src/renderer/update-window.html');

describe('检查更新独立窗口（静态契约）', () => {
  test('托盘「检查更新」入口唯一走开窗，旧气泡入口已移除', () => {
    assert.match(mainTs, /label: '检查更新', click: \(\) => this\._showUpdateWindow\(\)/);
    assert.match(mainTs, /_showUpdateWindow\(\): void \{/);
    assert.ok(!mainTs.includes('_checkUpdateFromTray'), '旧气泡入口不应残留');
  });

  test('懒创建单例 BrowserWindow，加载 update-window.html', () => {
    const start = mainTs.indexOf('_showUpdateWindow(): void {');
    // 2026-12-02 窗口收窄 + DevTools 钩子令注释变长，切片放宽到 2600 覆盖 center()
    const body = mainTs.slice(start, start + 2600);
    assert.match(body, /new BrowserWindow\(\{/);
    assert.match(body, /renderer\/update-window\.html/);
    assert.match(body, /if \(!this\.updateWindow \|\| this\.updateWindow\.isDestroyed\(\)\)/, '懒创建单例');
    assert.match(body, /win\.on\('closed', \(\) => \{ this\.updateWindow = null; \}\)/);
    assert.match(body, /center\(\)/);
    assert.match(body, /webPreferences:[\s\S]*?nodeIntegration: true[\s\S]*?contextIsolation: false/, '沿用独立窗口 nodeIntegration 范式');
  });

  test('窗口尺寸收紧为 320×360（2026-12-02 二轮，原 420×500 过大）', () => {
    const start = mainTs.indexOf('_showUpdateWindow(): void {');
    const body = mainTs.slice(start, start + 1200);
    assert.match(body, /width:\s*320\s*,/, '宽应为 320');
    assert.match(body, /height:\s*360\s*,/, '高应为 360');
    assert.doesNotMatch(body, /width:\s*420\s*,/, '不得残留旧宽 420');
    assert.doesNotMatch(body, /height:\s*500\s*,/, '不得残留旧高 500');
    assert.doesNotMatch(body, /height:\s*420\s*,/, '不得残留上一轮高 420');
    // CSS 同步收紧，保证内容在 360 高度内不溢出（锚点：CDP 实测常态 315.5 / 下载态 330.6）
    assert.match(html, /padding:\s*14px 26px 12px/, 'card 内边距已收紧');
    assert.match(html, /\.hero\s*\{\s*font-size:\s*34px/, 'hero 字号收紧');
    assert.match(html, /min-height:\s*92px/, 'status-box 最小高度收紧');
    // 页脚去掉 margin-top:auto（曾制造 ~90px 空白），改 12px 紧跟按钮
    assert.match(html, /\.foot\s*\{\s*margin-top:\s*12px/, '页脚不得再 auto 顶到底部');
    assert.doesNotMatch(html, /\.foot\s*\{\s*margin-top:\s*auto/, '不得残留 auto 留白');
  });

  test('ready 态撤销警告增高走 IPC setBounds（非 DOM 改高）', () => {
    // 主进程：sender 校验 + 360/392 切换 + 中心锚定 setBounds
    const rz = mainTs.slice(mainTs.indexOf("ipcMain.on('update:resize'"), mainTs.indexOf("ipcMain.on('update:resize'") + 800);
    assert.match(rz, /event\.sender !== win\.webContents/, '只处理本窗 sender');
    assert.match(rz, /tall === true \? 392 : 360/, '392 增高 / 360 复原');
    assert.match(rz, /win\.setBounds\(\{[\s\S]*?height:\s*h/, '主进程 setBounds');
    assert.match(rz, /y:\s*b\.y - Math\.round\(\(h - b\.height\) \/ 2\)/, '中心锚定');
    // 渲染层：警告显示时增高，检查/关窗时复原
    assert.match(html, /function resizeForWarning\(on\)\s*\{\s*ipcRenderer\.send\('update:resize', on\);\s*\}/);
    assert.match(html, /el\.warnNote\.classList\.remove\('hidden'\);\s*resizeForWarning\(true\)/, '警告出现时增高');
    assert.match(html, /resizeForWarning\(false\);[^\n]*\n\s*ipcRenderer\.send\('update:close'\)/, '关窗时复原');
    assert.match(html, /resizeForWarning\(false\);[^\n]*\n\s*setStatus\('正在检查更新/, '重新检查时复原');
    assert.doesNotMatch(html, /el\.win\.style\.height\s*=/, '真实窗口不得用 DOM 改高');
  });

  test('update:init 下发版本与撤销警告，update:close 关窗', () => {
    assert.match(mainTs, /ipcMain\.handle\('update:init'/);
    const init = mainTs.slice(mainTs.indexOf("ipcMain.handle('update:init'"), mainTs.indexOf("ipcMain.handle('", mainTs.indexOf("ipcMain.handle('update:init'") + 10));
    assert.match(init, /currentVersion: app\.getVersion\(\)/);
    assert.match(init, /canUndoClear\(\)/);
    assert.match(init, /永久删除这些待恢复记录/);
    assert.match(mainTs, /ipcMain\.on\('update:close'/);
  });

  test('下载进度按 event.sender 推送（落本窗口，不广播）', () => {
    assert.match(mainTs, /ipcMain\.handle\('update-download',\s*async \(event, downloadUrl\)/);
    const dl = mainTs.slice(mainTs.indexOf("ipcMain.handle('update-download'"), mainTs.indexOf("ipcMain.handle('update-install'"));
    assert.match(dl, /const sender = event\.sender/);
    assert.match(dl, /sender\.send\('update-download-progress', p\)/);
    assert.match(dl, /updater\.downloadUpdate\(downloadUrl, \(p\) => sendProgress\(p\)\)/);
  });

  test('渲染层状态机覆盖 checking / available / downloading / ready / error', () => {
    for (const st of ['checking', 'available', 'downloading', 'ready', 'error', 'up-to-date']) {
      assert.ok(html.includes(st), `状态 ${st} 应存在`);
    }
    assert.match(html, /ipcRenderer\.invoke\('update-check'\)/);
    assert.match(html, /ipcRenderer\.invoke\('update-download', pending\.downloadUrl\)/);
    assert.match(html, /ipcRenderer\.invoke\('update-install', downloadPath\)/);
    assert.match(html, /ipcRenderer\.on\('update-download-progress'/);
    assert.match(html, /ipcRenderer\.send\('update:close'\)/);
  });

  test('下载进度条与百分比实时展示', () => {
    assert.match(html, /class="progress-fill" id="progressFill"/);
    assert.match(html, /class="progress-meta"/);
    assert.match(html, /id="progressPct"/);
    assert.match(html, /el\.progressFill\.style\.width = pct \+ '%'/);
    assert.match(html, /el\.progressPct\.textContent = Math\.round\(pct\) \+ '%'/);
    assert.match(html, /showProgress\(true\)/);
  });

  test('进度条默认隐藏，仅 downloading 态显示（2026-12-02 修复默认显示）', () => {
    // 根因：HTML 带 hidden 类，但 CSS 漏定义 .progress-wrap.hidden → 一直可见。
    assert.match(html, /class="progress-wrap hidden" id="progressWrap"/, '初始应带 hidden 类');
    assert.match(html, /\.progress-wrap\.hidden\s*\{\s*display:\s*none;?\s*\}/, '必须有 .progress-wrap.hidden 隐藏规则');
    // 状态机：非下载态一律 showProgress(false)，仅 doDownload 里 showProgress(true)
    assert.match(html, /function doCheck\(\)[\s\S]*?showProgress\(false\)/);
    const dl = html.slice(html.indexOf('async function doDownload()'), html.indexOf('async function doDownload()') + 400);
    assert.match(dl, /showProgress\(true\)/, '仅下载开始才显示进度条');
    assert.match(html, /ipcRenderer\.on\('update-download-progress'[\s\S]*?state === 'downloading'/, '进度事件须在 downloading 态才消费');
  });

  test('绝不静默安装：打开安装向导按钮 + window.confirm 二次确认', () => {
    assert.match(html, /window\.confirm\(/);
    assert.match(html, /打开安装向导/, '按钮改为打开向导，决定权交用户');
    assert.match(html, /稍后再说/);
    assert.doesNotMatch(html, /安装并重启/, '不得残留自动重启误导');
    const doInstall = html.slice(html.indexOf('function doInstall()'), html.indexOf('function doInstall()') + 600);
    assert.match(doInstall, /if \(!window\.confirm\(/, '安装前必须二次确认');
    assert.match(doInstall, /return;/, '取消确认则直接返回');
  });

  test('开窗即自动检查，主题色与 Esc 关闭齐备', () => {
    assert.match(html, /ipcRenderer\.invoke\('update:init'\)[\s\S]*?doCheck\(\)/);
    assert.match(html, /var\(--accent, #6c5ce7\)/, '主题色跟随 --accent');
    assert.match(html, /e\.key === 'Escape'[\s\S]*?closeWindow\(\)/);
    assert.match(mainTs, /this\._hookThemeInjection\(win\)/, '懒创建窗口补主题注入');
  });

  test('更新窗口 DevTools 调试开关齐备（2026-12-02 补，原唯一无入口窗口）', () => {
    assert.match(mainTs, /_updateWindowDebugMode:\s*boolean\s*= false/, '独立字段声明');
    const itemStart = mainTs.indexOf("label: '调试模式（更新窗口 DevTools）'");
    const item = mainTs.slice(itemStart, itemStart + 1000);
    assert.match(item, /visible:\s*this\._debugAllowed\(\)/, '仅 start:dev 可见');
    assert.match(item, /checked:\s*this\._updateWindowDebugMode/);
    assert.match(item, /updateWindowDebugMode:\s*menuItem\.checked/, '写回 config');
    assert.match(item, /uw\.webContents\.openDevTools\(\{ mode: 'detach' \}\)/);
    assert.match(item, /uw\.webContents\.closeDevTools\(\)/);
    assert.match(item, /窗口未开：配置已落盘/, '懒创建窗口未开时仅落盘');
    // 自动弹（did-finish-load）+ 直接关窗复位 + blur 让位纳入
    assert.match(mainTs, /if \(!this\._debugAllowed\(\) \|\| !this\._updateWindowDebugMode\) return;/);
    assert.match(mainTs, /_updateWindowDebugMode\s*=\s*false;[\s\S]{0,120}updateWindowDebugMode:\s*false/);
    const anyFn = mainTs.slice(mainTs.indexOf('_anyDebugDevToolsOpen(): boolean'), mainTs.indexOf('_anyDebugDevToolsOpen(): boolean') + 400);
    assert.match(anyFn, /this\.updateWindow/, 'blur 让位须覆盖更新窗口');
    assert.match(mainTs, /this\._updateWindowDebugMode\s*=\s*cfg\.updateWindowDebugMode === true/, '从 config 恢复');
    const detach = mainTs.match(/openDevTools\(\{\s*mode:\s*'detach'\s*\}\)/g) || [];
    assert.ok(detach.length >= 4, `四处调试开关均需 detach 自动弹（实际 ${detach.length}）`);
  });
});
