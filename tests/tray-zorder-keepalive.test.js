/**
 * tray-zorder-keepalive.test.js - 托盘浮窗 z-order 会话期保活（2026-11-30 小M）
 *
 * 背景：主面板与托盘浮窗同处 screen-saver 置顶带，带内「最后 moveTop 者在上」。
 * 主面板在 focus-search 等路径 moveTop 后会把浮窗盖住；浮窗原先只在首帧 moveTop
 * 一次，无恢复机制。修复对齐桌宠菜单的 120ms moveTop 保活口径。
 *
 * 覆盖：① 源码静态守卫（show/hide/closed/before-quit 挂点齐全）；
 *      ② 真跑 dist/main/index.js 里的方法体，验证起表/重复起表幂等/销毁停表/停表。
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

describe('托盘浮窗 z-order 保活', () => {
  test('静态守卫：窗口事件挂点 + 定时器字段 + 退出清理', () => {
    for (const p of ['src/main/index.ts', 'dist/main/index.js']) {
      const src = read(p);
      assert.match(src, /_trayMenuTopKeepId/, p + ' 保活句柄声明');
      assert.match(src, /_startTrayMenuTopKeep\(\)/, p + ' 起表方法');
      assert.match(src, /_stopTrayMenuTopKeep\(\)/, p + ' 停表方法');
      assert.match(src, /win\.on\('show', \(\) => this\._startTrayMenuTopKeep\(\)\)/, p + ' show 起表');
      assert.match(src, /win\.on\('hide', \(\) => \{\s*this\._stopTrayMenuTopKeep\(\);/, p + ' hide 停表');
      assert.match(src, /win\.on\('closed', \(\) => \{\s*this\._stopTrayMenuTopKeep\(\);/, p + ' closed 停表');
      assert.match(src, /spikeApp\._stopTrayMenuTopKeep\(\)/, p + ' before-quit 清理');
    }
  });

  /**
   * 从 dist 提取两个方法的函数体，包成可 call 的函数放进受控沙箱真跑。
   * 用「下一个方法声明」作终止锚点，不受缩进/换行格式影响。
   */
  function loadKeepAliveMethods() {
    const src = read('dist/main/index.js');
    // 大括号配对提取方法体（跟随的注释块不影响定位）
    const pick = (name) => {
      const from = src.indexOf(`    ${name}() {`);
      assert.ok(from >= 0, 'dist 中应有 ' + name);
      const open = src.indexOf('{', from);
      let depth = 0, i = open;
      for (; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}' && --depth === 0) break;
      }
      assert.ok(i > open && depth === 0, name + ' 方法体括号配对');
      return src.slice(open + 1, i); // 不含首尾大括号
    };
    return {
      startBody: pick('_startTrayMenuTopKeep'),
      stopBody: pick('_stopTrayMenuTopKeep'),
    };
  }

  function makeApp(win, timers, periodOk) {
    const { startBody, stopBody } = loadKeepAliveMethods();
    let seq = 0;
    const sandbox = {
      setInterval: (fn, ms) => {
        if (periodOk) assert.strictEqual(ms, 120, '保活周期 120ms');
        const id = ++seq; timers.set(id, fn); return id;
      },
      clearInterval: (id) => { timers.delete(id); },
      console,
      __win: win,
    };
    const ctx = vm.createContext(sandbox);
    // 在 vm 上下文里定义真方法，this 自然指向 app（with 不改变 this 绑定）
    vm.runInContext(`
      globalThis.app = {
        trayMenuWindow: __win,
        _trayMenuTopKeepId: null,
        _stopTrayMenuTopKeep() { ${stopBody} },
        _startTrayMenuTopKeep() { ${startBody} },
      };
    `, ctx);
    return sandbox.app;
  }

  test('起表后周期 moveTop；重复起表幂等；窗口销毁自动停表', () => {
    const timers = new Map();
    let moves = 0;
    const win = {
      isDestroyed: () => false,
      isVisible: () => true,
      moveTop: () => { moves++; },
    };
    const app = makeApp(win, timers, true);
    app._startTrayMenuTopKeep();
    assert.strictEqual(timers.size, 1, '起表成功');

    // 重复起表：先停旧表再起新表，句柄数恒为 1
    app._startTrayMenuTopKeep();
    assert.strictEqual(timers.size, 1, '重复起表幂等，不叠加定时器');

    for (let i = 0; i < 3; i++) [...timers.values()].forEach((fn) => fn());
    assert.strictEqual(moves, 3, '每次 tick 都 moveTop');

    // 窗口销毁 → tick 内自动停表，不再 moveTop
    win.isDestroyed = () => true;
    [...timers.values()].forEach((fn) => fn());
    assert.strictEqual(timers.size, 0, '销毁后自动停表');
    assert.strictEqual(moves, 3, '销毁后不再 moveTop');

    // 显式停表幂等
    app._stopTrayMenuTopKeep();
    assert.strictEqual(app._trayMenuTopKeepId, null);
  });

  test('隐藏态 tick 也停表（避免浮窗隐藏后空转）', () => {
    const timers = new Map();
    let moves = 0;
    const win = { isDestroyed: () => false, isVisible: () => false, moveTop: () => { moves++; } };
    const app = makeApp(win, timers, false);
    app._startTrayMenuTopKeep();
    [...timers.values()].forEach((fn) => fn());
    assert.strictEqual(timers.size, 0, '隐藏态首帧即停表');
    assert.strictEqual(moves, 0, '隐藏态不 moveTop');
  });
});
