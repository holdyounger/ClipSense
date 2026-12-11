/**
 * edge-bar-occlusion-size.contract.test.js - 贴边条遮挡修复 + 显示区域放大（2026-12-01）
 *
 * 背景①（遮挡）：贴边触发条 triggerWindow 创建时只有构造器默认 alwaysOnTop:true
 *  （normal 级别），会被其他 screen-saver 级窗口 / 全屏应用盖住；且同置顶带内按
 *  「最后 moveTop 者在上」排序，本应用主面板/桌宠 self-heal moveTop 后也会把贴边条
 *  压到后面。修复：Windows 升 screen-saver 带 + 可见期 120ms moveTop 保活。
 *
 * 背景②（显示区域，2026-12-01 规范定稿）：原 Windows 贴边条可见宽 6px / 高 32px
 *  （贴 header 静止态）。曾按「再大一点」无依据试错到 10×48 → 16×72，其中 72px
 *  越过 header hover 上限 60px、视觉层级倒挂。回归设计约束定稿：
 *   - 高度 ∈ [静止 header 32, hover header 60]，取 56（与 macOS 既有规格对齐）；
 *   - 宽度取克制中值 12（原 6 → 试错 16 之间），热区同步 12；
 *   - 抽屉行程 travel=18 恒定（舞台 24→30px），动画节奏零改动。
 * 本测试同时锁定「高度不得越过 header hover 上限」这条规范（SZ-05）。
 *
 * 覆盖：源码静态守卫（src + dist）+ 真跑 dist 的保活方法体验证起表/幂等/停表。
 *
 * 运行：node --test tests/edge-bar-occlusion-size.contract.test.js
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

/** 从 src 截取 [startMark, endMark) 区间源码 */
function section(src, startMark, endMark) {
  const a = src.indexOf(startMark);
  const b = src.indexOf(endMark, a);
  assert.ok(a >= 0 && b > a, `源码区间未找到：${startMark} → ${endMark}`);
  return src.slice(a, b);
}

describe('贴边条遮挡修复', () => {
  const idxSrc = read('src/main/index.ts');

  test('OC-01：Windows 触发条升 screen-saver 带（创建期 + show 重申 + resume 重申）', () => {
    // 创建期：win32 分支显式 setAlwaysOnTop(true,'screen-saver')
    assert.match(idxSrc, /process\.platform === 'win32'[\s\S]{0,400}setAlwaysOnTop\(true, 'screen-saver'\)/,
      '创建期须升 screen-saver（构造器默认 normal 会被盖住）');
    // show 时重申（hide→show 可能重置置顶带资格）
    assert.match(idxSrc, /triggerWindow!\.on\('show'[\s\S]{0,300}setAlwaysOnTop\(true, 'screen-saver'\)/,
      'show 事件须重申 screen-saver');
    // resume 后重申带 level（不带 level 会落到 normal）
    assert.match(idxSrc, /powerMonitor\.on\('resume'[\s\S]{0,500}process\.platform === 'win32' \? 'screen-saver' : 'floating'/,
      '睡眠恢复重申须带 level');
  });

  test('OC-02：src + dist 均含 z-order 保活挂点（字段/方法/show/hide/closed/before-quit）', () => {
    for (const p of ['src/main/index.ts', 'dist/main/index.js']) {
      const src = read(p);
      assert.match(src, /_triggerTopKeepId/, p + ' 保活句柄声明');
      assert.match(src, /_startTriggerTopKeep\(\)/, p + ' 起表方法');
      assert.match(src, /_stopTriggerTopKeep\(\)/, p + ' 停表方法');
      // dist 编译后非空断言 `!` 被抹去，正则用 `!?` 兼容 src/dist
      assert.match(src, /triggerWindow!?\.on\('show', \(\) => \{[\s\S]{0,400}_startTriggerTopKeep\(\)/, p + ' show 起表');
      assert.match(src, /triggerWindow!?\.on\('hide', \(\) => this\._stopTriggerTopKeep\(\)\)/, p + ' hide 停表');
      assert.match(src, /triggerWindow!?\.on\('closed', \(\) => this\._stopTriggerTopKeep\(\)\)/, p + ' closed 停表');
      assert.match(src, /spikeApp\._stopTriggerTopKeep\(\)/, p + ' before-quit 清理');
    }
  });

  /** 大括号配对提取 dist 中方法体（不受缩进/后续注释影响） */
  function pickMethod(src, name) {
    const from = src.indexOf(`    ${name}() {`);
    assert.ok(from >= 0, 'dist 中应有 ' + name);
    const open = src.indexOf('{', from);
    let depth = 0, i = open;
    for (; i < src.length; i++) {
      if (src[i] === '{') depth++;
      else if (src[i] === '}' && --depth === 0) break;
    }
    assert.ok(i > open && depth === 0, name + ' 方法体括号配对');
    return src.slice(open + 1, i);
  }

  /** 从 dist 真跑保活方法：起表周期 120ms、重复起表幂等、窗口销毁/隐藏停表 */
  function runKeepAlive(win, periodOk = true) {
    const src = read('dist/main/index.js');
    const startBody = pickMethod(src, '_startTriggerTopKeep');
    const stopBody = pickMethod(src, '_stopTriggerTopKeep');
    const timers = new Map();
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
    // 在 vm 上下文定义真方法，this 自然指向 app（start 内部调 this._stopTriggerTopKeep）
    vm.runInContext(`
      globalThis.app = {
        triggerWindow: __win,
        _triggerTopKeepId: null,
        _stopTriggerTopKeep() { ${stopBody} },
        _startTriggerTopKeep() { ${startBody} },
      };
    `, ctx);
    return { app: sandbox.app, timers, tick: () => { for (const fn of [...timers.values()]) fn(); } };
  }

  test('OC-03：真跑 dist 保活——120ms moveTop、重复起表幂等、隐藏即停表', () => {
    let moved = 0;
    const win = { isDestroyed: () => false, isVisible: () => true, moveTop: () => { moved++; } };
    const { app, timers, tick } = runKeepAlive(win);

    app._startTriggerTopKeep();
    assert.strictEqual(timers.size, 1, '起表后恰有 1 个 interval');
    tick(); assert.strictEqual(moved, 1, '可见期每 tick moveTop 一次');
    const id1 = app._triggerTopKeepId;
    app._startTriggerTopKeep(); // 重复起表（show 重申路径）应幂等
    assert.strictEqual(timers.size, 1, '重复起表不叠加 interval');
    assert.notStrictEqual(app._triggerTopKeepId, id1, '旧 interval 被清、句柄换新');

    win.isVisible = () => false;
    tick();
    assert.strictEqual(timers.size, 0, '窗口隐藏后下一 tick 自动停表');
    assert.strictEqual(app._triggerTopKeepId, null, '停表后句柄清空');
    const before = moved;
    tick();
    assert.strictEqual(moved, before, '停表后不再 moveTop');
  });

  test('OC-04：窗口销毁后 tick 停表且不调 moveTop（销毁竞态静默）', () => {
    let moved = 0;
    const win = { isDestroyed: () => true, isVisible: () => true, moveTop: () => { moved++; } };
    const { app, timers, tick } = runKeepAlive(win);
    app._startTriggerTopKeep();
    tick();
    assert.strictEqual(moved, 0, '已销毁窗口不 moveTop');
    assert.strictEqual(timers.size, 0, '已销毁窗口立即停表');
  });
});

describe('贴边条显示区域放大', () => {
  test('SZ-01：DRAWER.restWidth 规范定稿 12、travel 保持 18（舞台 30px，动画节奏不变）', () => {
    const anim = require(path.join(ROOT, 'dist', 'main', 'trigger-anim.js'));
    assert.strictEqual(anim.DRAWER.restWidth, 12, '静止可见宽度定稿 12px');
    assert.strictEqual(anim.DRAWER.travel, 18, '抽屉行程保持 18px 不变');
    assert.strictEqual(anim.DRAWER.restWidth + anim.DRAWER.travel, 30, '舞台宽度 30px');
  });

  test('SZ-02：edge-detector 命中热区 triggerWidth=12、显示高度=56', () => {
    const src = read('src/main/edge-detector.ts');
    assert.match(src, /this\.triggerWidth = 12;/, '命中热区定稿 12px');
    assert.match(src, /TRIGGER_BAR_HEIGHT_WIN = 56/, 'Windows 显示高度常量 56px');
    // _finishHideAnimation 使用常量而非 header 高度
    const finish = section(src, '_finishHideAnimation(', "this._headerHover.reset()");
    assert.match(finish, /process\.platform === 'darwin' \? TRIGGER_BAR_HEIGHT_MAC : TRIGGER_BAR_HEIGHT_WIN/,
      '显示高度走放大常量，不再跟随 header 32px');
  });

  test('SZ-03：测试锁定的 constructor 两行未动（header hover 状态机仍吃 HEADER_REST_HEIGHT）', () => {
    const src = read('src/main/edge-detector.ts');
    assert.match(src, /this\.triggerHeight = HEADER_REST_HEIGHT/, 'triggerHeight 初值仍用常量');
    assert.match(src, /this\._headerHeight = HEADER_REST_HEIGHT/, '_headerHeight 初值仍用常量');
    assert.ok(!/this\.triggerHeight = 56/.test(src), '不回退硬编码 56');
  });

  test('SZ-04：触发条 CSS 可见宽 12px、cavity 30px（src + dist 同步）', () => {
    for (const p of ['src/main/index.ts', 'dist/main/index.js']) {
      const src = read(p);
      assert.match(src, /#bar \{ position:fixed; top:0; bottom:0; left:0; width:12px;/,
        p + ' Windows 辉光条可见宽 12px');
      assert.match(src, /width:30px; pointer-events:none;/, p + ' cavity 宽度随舞台 30px');
    }
  });

  test('SZ-05：设计规范守卫——贴边条高度落在 [静止 header, hover header] 且不越 hover 上限', () => {
    // 规范来源：贴边条 = 收起态 header 的把手，高度必须 ≤ HEADER_HOVER_HEIGHT，
    // 否则比展开后的 header 还大、视觉层级倒挂（试错值 72px 即越界）。
    const hh = read('src/main/header-hover.ts');
    const restM = hh.match(/HEADER_REST_HEIGHT\s*=\s*(\d+)/);
    const hoverM = hh.match(/HEADER_HOVER_HEIGHT\s*=\s*(\d+)/);
    assert.ok(restM && hoverM, 'header 两档高度常量可解析');
    const rest = Number(restM[1]), hover = Number(hoverM[1]);

    const ed = read('src/main/edge-detector.ts');
    const winM = ed.match(/TRIGGER_BAR_HEIGHT_WIN\s*=\s*(\d+)/);
    const macM = ed.match(/TRIGGER_BAR_HEIGHT_MAC\s*=\s*(\d+)/);
    assert.ok(winM && macM, '两平台贴边条高度常量可解析');
    const winH = Number(winM[1]), macH = Number(macM[1]);

    assert.ok(winH >= rest && winH <= hover,
      `Windows 贴边条高度 ${winH} 须落在 [${rest}, ${hover}]（header 静止~hover 区间）`);
    assert.strictEqual(winH, macH, '两平台高度对齐（macOS 既有 56px 规格）');
    assert.ok(winH <= hover, '不得越过 header hover 上限——防把手比展开 header 还大');
  });
});
