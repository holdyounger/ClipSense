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
    const body = mainTs.slice(start, start + 1800);
    assert.match(body, /new BrowserWindow\(\{/);
    assert.match(body, /renderer\/update-window\.html/);
    assert.match(body, /if \(!this\.updateWindow \|\| this\.updateWindow\.isDestroyed\(\)\)/, '懒创建单例');
    assert.match(body, /win\.on\('closed', \(\) => \{ this\.updateWindow = null; \}\)/);
    assert.match(body, /center\(\)/);
    assert.match(body, /webPreferences:[\s\S]*?nodeIntegration: true[\s\S]*?contextIsolation: false/, '沿用独立窗口 nodeIntegration 范式');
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

  test('绝不静默安装：安装按钮 + window.confirm 二次确认', () => {
    assert.match(html, /window\.confirm\(/);
    assert.match(html, /安装并重启/);
    assert.match(html, /稍后再说/);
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
});
