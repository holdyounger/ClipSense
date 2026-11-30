/**
 * pet-menu-window.red.test.js - 桌宠互动二级菜单独立窗口化 · 红灯测试（2026-11-15）
 *
 * L3 第 2 站红灯先行：当前代码未实现独立菜单窗 → 本文件 11 项断言全部失败（红灯 ✓）。
 * 实现后（T1 骨架 → T3 IPC → copy-assets）逐面转绿。
 *
 * 隔离纪律（铁律 2）：放 tests/red/ 子目录，全量门禁 glob（node --test tests/*.test.js）
 * 不递归子目录 → 不会被误扫；单独跑：node --test tests/red/
 *
 * 用例映射：Docs/测试用例-互动菜单独立窗口-2026-11-15.md（每条断言标注 WIN-* 编号）
 * 断言面 1 → WIN-02 / WIN-M2 / WIN-R1 / WIN-R2 / WIN-E2（menuWindow BrowserWindow 规格）
 * 断言面 2 → WIN-M1 / WIN-M5 / WIN-M8 / WIN-M9（三通道注册）
 * 断言面 3 → WIN-M1 / WIN-08（渲染层 pet-menu:show + menu-window.html 资产）
 * 断言面 4 → WIN-02（src+dist 产物 interact 7 叶 DOM）
 *
 * 口径依据：
 * - 菜单窗动态环自适应（v14.3 现行，2026-11-16 落地）：创建初始 240×240 占位，
 *   显示时按环半径动态 setBounds——mW = Math.round(2*(radius+78))，radius=105*scale+32
 *   （_computeMenuLayout，2026-11-15 spec §4.1 固定 260 口径已被 v14.3 推翻）
 * - 窗口选项：plan T1 原文（transparent, frame:false, alwaysOnTop 'screen-saver',
 *   skipTaskbar, focusable:false, resizable:false, show:false）
 * - 三通道：plan T3（pet-menu:show/action/close）
 * - 7 叶：interact 叶 back/p1/p2/p3/p4/p5/light0song（menu-window.html MENUS.interact 现值，
 *   旧 webm 5 叶 click/hover/song/light/heart 口径已被 v14.3 环形悬浮叶推翻）
 * - 静态断言（源码/产物 grep），非运行时 e2e——真窗口径 e2e 属 P5 验证轮（WIN-R4 红线）
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const DIST_MAIN = path.join(ROOT, 'dist', 'main', 'index.js');
const SRC_STAGE = path.join(ROOT, 'src', 'renderer', 'pet-stage.html');
const SRC_MENU_ASSET = path.join(ROOT, 'src', 'renderer', 'menu-window.html');
const DIST_MENU_WIN = path.join(ROOT, 'dist', 'renderer', 'menu-window.html');

function readOrNull(p, label) {
  if (!fs.existsSync(p)) {
    assert.fail(`红灯[${label}] 文件不存在: ${path.relative(ROOT, p)}`);
  }
  return fs.readFileSync(p, 'utf8');
}

describe('断言面 1：menuWindow BrowserWindow 创建规格（240 占位 + 动态环自适应）', () => {
  const src = readOrNull(DIST_MAIN, '面1 dist/main/index.js');
  const m = src.match(/_ensureMenuWindow\(\)[\s\S]{0,600}new\s+BrowserWindow\(/);

  test('WIN-M2/T1：dist/main/index.js 含 menuWindow = new BrowserWindow 创建', () => {
    assert.ok(m, '红灯[WIN-M2] dist/main/index.js 未找到 menuWindow = new BrowserWindow（独立菜单窗未创建）');
  });

  test('WIN-02/E2：菜单窗动态环自适应（v14.3）：创建初始 240 占位，显示时按 radius 动态 setBounds', () => {
    assert.ok(m, '红灯[WIN-02] menuWindow 创建缺失，无法断言尺寸');
    const opts = src.slice(m.index, m.index + 1200);
    assert.match(opts, /width:\s*240/, '红灯[WIN-02] 菜单窗创建初始宽度须为 240（占位）');
    assert.match(opts, /height:\s*240/, '红灯[WIN-02] 菜单窗创建初始高度须为 240（占位）');
    assert.match(src, /_computeMenuLayout\s*\(/, '红灯[WIN-02] 主进程未找到 _computeMenuLayout（动态环布局缺失）');
    assert.match(
      src,
      /mW\s*=\s*Math\.round\(\s*2\s*\*\s*\(\s*radius\s*\+\s*78\s*\)\s*\)/,
      '红灯[WIN-02] 主进程未找到动态 setBounds 尺寸 mW=Math.round(2*(radius+78))（v14.3 环自适应）',
    );
  });

  test('WIN-R2：透明无框 + screen-saver 置顶带（transparent + frame:false + alwaysOnTop）', () => {
    assert.ok(m, '红灯[WIN-R2] menuWindow 创建缺失，无法断言窗口选项');
    const opts = src.slice(m.index, m.index + 1200);
    assert.match(opts, /transparent:\s*true/, '红灯[WIN-R2] 菜单窗须 transparent:true（与 petStage 同配方）');
    assert.match(opts, /frame:\s*false/, '红灯[WIN-R2] 菜单窗须 frame:false');
    assert.ok(
      /['"]screen-saver['"]/.test(opts) || /setAlwaysOnTop\(\s*true\s*,\s*['"]screen-saver['"]/.test(src),
      '红灯[WIN-R2] 菜单窗须落在 screen-saver 置顶带（alwaysOnTop level）',
    );
  });

  test('WIN-R2/M4：不夺焦不进任务栏不 resize 不自显（skipTaskbar/focusable:false/resizable:false/show:false）', () => {
    assert.ok(m, '红灯[WIN-R2] menuWindow 创建缺失，无法断言焦点选项');
    const opts = src.slice(m.index, m.index + 1200);
    assert.match(opts, /skipTaskbar:\s*true/, '红灯[WIN-R2] 菜单窗须 skipTaskbar:true');
    assert.match(opts, /focusable:\s*false/, '红灯[WIN-R2] 菜单窗须 focusable:false（禁键盘焦点链，NOACTIVATE 正交维度）');
    assert.match(opts, /resizable:\s*false/, '红灯[WIN-R2] 菜单窗须 resizable:false（永不 resize——透明窗 resize 闪烁教训）');
    assert.match(opts, /show:\s*false/, '红灯[WIN-M4] 菜单窗须 show:false（池化 hide/show，按需 showInactive）');
  });
});

describe('断言面 2：IPC 三频道注册（pet-menu:show / action / close）', () => {
  const src = readOrNull(DIST_MAIN, '面2 dist/main/index.js');

  test('WIN-M1：主进程注册/消费 pet-menu:show（猫几何+档位 → 菜单窗定位）', () => {
    assert.ok(
      src.includes('pet-menu:show'),
      '红灯[WIN-M1] dist/main/index.js 未发现 pet-menu:show 通道（主进程中继缺失）',
    );
  });

  test('WIN-M5：主进程注册 pet-menu:action（叶点击回传 → 转发 petStage 播放）', () => {
    assert.ok(
      src.includes('pet-menu:action'),
      '红灯[WIN-M5] dist/main/index.js 未发现 pet-menu:action 通道（动作回传链路缺失）',
    );
  });

  test('WIN-M8：主进程注册/消费 pet-menu:close（关闭原因 + petStage 状态复位）', () => {
    assert.ok(
      src.includes('pet-menu:close'),
      '红灯[WIN-M8] dist/main/index.js 未发现 pet-menu:close 通道（关闭状态复位链路缺失）',
    );
  });
});

describe('断言面 3：渲染层接线（pet-stage 发 pet-menu:show 含猫几何 + menu-window.html 资产）', () => {
  test('WIN-M1：src/renderer/pet-stage.html 发 pet-menu:show 且载荷含猫几何标记', () => {
    const stage = readOrNull(SRC_STAGE, '面3 src/renderer/pet-stage.html');
    const idx = stage.indexOf('pet-menu:show');
    assert.ok(idx >= 0, '红灯[WIN-M1] pet-stage.html 未发送 pet-menu:show（仍停留旧 pet:open-ctx 单窗链路）');
    const vicinity = stage.slice(Math.max(0, idx - 200), idx + 600);
    assert.match(
      vicinity,
      /catX|catY|bodyRect|getBounds|anchor/i,
      '红灯[WIN-M1] pet-menu:show 载荷未含猫几何（catX/catY/bodyRect/anchor 任一标记）',
    );
  });

  test('WIN-08：src/renderer/menu-window.html 资产存在（copy-assets 源 → dist 产物前置）', () => {
    assert.ok(
      fs.existsSync(SRC_MENU_ASSET),
      '红灯[WIN-08] src/renderer/menu-window.html 不存在（copy-assets 无源可复制，dist 产物无从落地）',
    );
  });
});

describe('断言面 4：menu-window.html 产物（copy-assets 同步 + interact 7 叶 DOM）', () => {
  test('WIN-02：dist/renderer/menu-window.html 存在', () => {
    assert.ok(
      fs.existsSync(DIST_MENU_WIN),
      '红灯[WIN-02] dist/renderer/menu-window.html 不存在（菜单窗加载目标缺失）',
    );
  });

  test('WIN-02：interact 7 叶定义完整（back/p1/p2/p3/p4/p5/light0song，src+dist 同步）', () => {
    const leaves = ['back', 'p1', 'p2', 'p3', 'p4', 'p5', 'light0song'];
    for (const [label, p] of [['src', SRC_MENU_ASSET], ['dist', DIST_MENU_WIN]]) {
      const html = readOrNull(p, `面4 ${label}/renderer/menu-window.html`);
      for (const k of leaves) {
        const leafDef = new RegExp(`act:\\s*['"]${k}['"]`);
        assert.match(
          html,
          leafDef,
          `红灯[WIN-02] ${label}/renderer/menu-window.html 缺 interact 叶「${k}」的定义（v14.3 7 叶须完整）`,
        );
      }
    }
  });
});
