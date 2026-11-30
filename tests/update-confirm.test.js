/**
 * update-confirm.test.js - 检查更新不再静默安装（2026-11-30）
 *
 * 覆盖：
 *   ① 主进程 _checkUpdateFromTray 检查 + 下载后弹模态确认，用户点「安装并重启」
 *      才 installUpdate；失败/取消分支不安装。
 *   ② 文案含撤销窗口告警，默认按钮为「稍后再说」。
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

describe('检查更新拆分两步（静态守卫）', () => {
  test('checkUpdateFromTray 下载后弹确认，不再无条件 installUpdate', () => {
    const src = read('src/main/index.ts');
    const start = src.indexOf('async _checkUpdateFromTray()');
    assert.ok(start > 0, '应存在 _checkUpdateFromTray');
    const body = src.slice(start, start + 4500); // 到方法结束
    assert.match(body, /downloadUpdate/, '仍应下载');
    assert.match(body, /dialog\.showMessageBox/, '下载后应弹模态确认');
    assert.match(body, /installNow = answer && answer\.response === 0/, '只有确认才安装');
    assert.match(body, /if \(!installNow\) \{ notify[\s\S]{0,120}return; \}/, '取消分支应直接返回不安装');
    const installCall = body.indexOf('updater.installUpdate');
    const confirmIdx = body.indexOf('installNow = answer');
    assert.ok(installCall > confirmIdx, 'installUpdate 必须在确认判断之后');
  });

  test('默认按钮稍后再说，撤销窗口内文案告警', () => {
    const src = read('src/main/index.ts');
    const body = src.slice(src.indexOf('async _checkUpdateFromTray()'), src.indexOf('async _checkUpdateFromTray()') + 4500);
    assert.match(body, /defaultId: 1/, '默认选中「稍后再说」');
    assert.match(body, /cancelId: 1/);
    assert.match(body, /稍后再说/);
    assert.match(body, /canUndoClear\(\)/, '应读取撤销窗口状态');
    assert.match(body, /永久删除这些待恢复记录/, '撤销窗口内应明确告警');
  });

  test('编译产物不再含自动安装提示', () => {
    const dist = read('dist/main/index.js');
    assert.match(dist, /安装并重启/, 'dist 应含确认按钮文案');
    assert.ok(!/完成后将自动安装并重启/.test(dist), '不应再提示自动安装');
  });
});
