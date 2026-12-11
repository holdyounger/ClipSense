/**
 * update-confirm.test.js - 检查更新不静默安装（2026-11-30，2026-12-01 迁移到独立窗口）
 *
 * 覆盖：
 *   ① 旧气泡入口 _checkUpdateFromTray 已彻底移除（唯一入口是独立更新窗口）；
 *   ② 主进程 update:init 下发撤销窗口告警；
 *   ③ 窗口内「安装并重启」需 window.confirm 二次确认，取消不安装；
 *   ④ 默认提供「稍后再说」退出按钮，文案不含自动安装误导。
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

describe('检查更新不静默安装（静态守卫）', () => {
  test('旧气泡入口已移除，唯一入口是独立更新窗口', () => {
    const src = read('src/main/index.ts');
    assert.ok(!src.includes('_checkUpdateFromTray'), '不应再有旧气泡检查入口');
    assert.match(src, /label: '检查更新', click: \(\) => this\._showUpdateWindow\(\)/);
  });

  test('主进程 update:init 下发撤销窗口告警', () => {
    const src = read('src/main/index.ts');
    const at = src.indexOf("ipcMain.handle('update:init'");
    assert.ok(at > 0, '应存在 update:init');
    const body = src.slice(at, at + 900);
    assert.match(body, /canUndoClear\(\)/, '应读取撤销窗口状态');
    assert.match(body, /永久删除这些待恢复记录/, '撤销窗口内应明确告警');
  });

  test('安装需二次确认，取消直接返回', () => {
    const html = read('src/renderer/update-window.html');
    const doInstall = html.slice(html.indexOf('function doInstall()'), html.indexOf('function doInstall()') + 700);
    assert.match(doInstall, /if \(!window\.confirm\(/, '安装前必须二次确认');
    assert.match(doInstall, /return;/, '取消确认则直接返回');
    assert.match(doInstall, /ipcRenderer\.invoke\('update-install'/, '确认通过才调用安装 IPC');
  });

  test('提供「稍后再说」退出按钮，文案不含自动安装/自动启动误导（2026-12-02）', () => {
    const html = read('src/renderer/update-window.html');
    assert.match(html, /打开安装向导/, '按钮改为打开安装向导，决定权交用户');
    assert.match(html, /稍后再说/);
    assert.match(html, /是否安装由你在向导中决定/, '二次确认明确由用户决定');
    assert.doesNotMatch(html, /安装并重启/, '不得残留自动重启误导');
    assert.doesNotMatch(html, /替换为新版本后自动重启/, '不得残留自动重启误导');
    const dist = read('dist/main/index.js');
    assert.ok(!/完成后将自动安装并重启/.test(dist), '不应再提示自动安装');
  });
});
