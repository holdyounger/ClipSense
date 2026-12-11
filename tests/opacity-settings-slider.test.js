/**
 * opacity-settings-slider.test.js - 统一托盘菜单浮窗 + 内嵌透明度滑块（2026-11-16 小M）
 *
 * 形态演进：原生托盘菜单（不支持滑块）→ 独立滑块弹窗 → 托盘锚定浮层 → 最终
 * 「整份托盘菜单 HTML 浮窗化」：托盘右键弹 tray-menu.html（沿用圆角阴影弹窗观感），
 * 整份菜单项 + 两条透明度滑块（可拖/点位可点）都在同一个浮窗里，视觉统一。
 *
 * 覆盖四处：
 *  ① computeOpacity 自定义 pinnedOpacity（固定档 60% 硬编码 → 可配置）；
 *  ② 纯函数防呆（非法 pinnedOpacity 回落默认，与 passthroughOpacity 同口径）；
 *  ③ 浮窗渲染层 tray-menu.html：菜单树渲染 + 两条内嵌 range 滑块 + 点位 + 即时写回；
 *  ④ wiring 静态守卫：菜单模板序列化 + action 分发 + 浮窗形态与定位 + opacity IPC +
 *     配置持久化 + 桌宠形象回退「比熊（内置）」不为空 + 原生菜单已弃用。
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
const { computeOpacity, OPACITY_PINNED } = require(
  path.join(ROOT, 'dist', 'main', 'window-opacity.js')
);

describe('computeOpacity 自定义固定档（pinnedOpacity）', () => {
  test('固定态默认仍为 60%（既有契约不破）', () => {
    assert.strictEqual(computeOpacity({ pinned: true }), OPACITY_PINNED);
    assert.strictEqual(computeOpacity({ pinned: true }), 0.6);
  });

  test('固定态自定义值覆盖默认', () => {
    assert.strictEqual(computeOpacity({ pinned: true, pinnedOpacity: 0.35 }), 0.35);
    assert.strictEqual(computeOpacity({ pinned: true, pinnedOpacity: 0.9 }), 0.9);
    assert.strictEqual(computeOpacity({ pinned: true, pinnedOpacity: 1 }), 1);
  });

  test('非法 pinnedOpacity 防呆回落默认', () => {
    assert.strictEqual(computeOpacity({ pinned: true, pinnedOpacity: 0 }), 0.6);
    assert.strictEqual(computeOpacity({ pinned: true, pinnedOpacity: -0.5 }), 0.6);
    assert.strictEqual(computeOpacity({ pinned: true, pinnedOpacity: 1.5 }), 0.6);
    assert.strictEqual(computeOpacity({ pinned: true, pinnedOpacity: NaN }), 0.6);
  });

  test('非固定态 pinnedOpacity 不生效', () => {
    assert.strictEqual(computeOpacity({ pinned: false, pinnedOpacity: 0.3 }), 1);
  });

  test('固定 + 穿透同时激活：自定义固定档仍与穿透取小值', () => {
    assert.strictEqual(computeOpacity({ pinned: true, pinnedOpacity: 0.35, passthroughActive: true, passthroughOpacity: 0.5 }), 0.35);
    assert.strictEqual(computeOpacity({ pinned: true, pinnedOpacity: 0.8, passthroughActive: true, passthroughOpacity: 0.5 }), 0.5);
  });
});

describe('统一托盘菜单浮窗渲染层（tray-menu.html）', () => {
  const html = read('dist/renderer/tray-menu.html');

  test('产物存在 + 圆角卡片 + 透明底 + 内部滚动（D 形态单列）', () => {
    assert.match(html, /background: transparent/, '窗体透明底');
    assert.match(html, /\.card\s*\{[^}]*border-radius/, '卡片圆角');
    assert.match(html, /overflow-y:\s*auto/, '菜单项多时内部滚动（滚动容器 = .tm-view）');
    // D 形态：滚动容器收敛到 .tm-view，卡片本体不滚（段条钉底不随滚）
    assert.match(html, /\.tm-view\s*\{[^}]*overflow-y:\s*auto/, '内容区内部滚动');
  });

  test('渲染菜单树：普通/radio/checkbox/分隔线（hasSubmenu 父项可下钻）', () => {
    assert.match(html, /node\.type === 'separator'/);
    assert.match(html, /node\.type === 'checkbox'/);
    assert.match(html, /node\.type === 'radio'/);
    // 2026-11-30：D 形态重构后父项只剩标签、children 无渲染入口，语言/自动隐藏
    // 等子项无法点击。恢复下钻：点父项进入 __submenu__ 层渲染 children + 返回行。
    assert.match(html, /node\.hasSubmenu && Array\.isArray\(node\.children\)/,
      'hasSubmenu 父项点击进入下钻层');
    assert.match(html, /key === '__submenu__'/);
    assert.match(html, /item submenu-back/, '下钻层提供返回行');
    assert.match(html, /node\.action/);
  });

  test('勾选/单选控件化 + checked 回传（修复开关不生效）', () => {
    assert.match(html, /\.item \.mark\.checkbox, \.item \.mark\.radio/, '方框/圆框控件样式');
    assert.match(html, /function syncMark\(mark, node\)/, '标记外观统一同步函数');
    assert.match(html, /mark\.className = 'mark checkbox' \+ \(node\.checked \? ' on' : ''\)/, 'checkbox 选中态类');
    assert.match(html, /checkedArg = !node\.checked/, 'checkbox 点击取反');
    assert.match(html, /checkedArg = true;[\s\S]{0,60}node\.checked = true/, 'radio 点击选中');
    assert.match(html, /sib\._menuNode\.type === 'radio'/, '同组 radio 互斥');
    assert.match(html, /ipcRenderer\.send\('tray-menu:action', node\.action, checkedArg\)/,
      '新 checked 随 action 回传主进程');
    assert.match(html, /row\._menuNode = node/, '节点回挂供互斥定位');
  });

  test('两条内嵌透明度滑块（range + 固定点位 + 拖动）', () => {
    assert.match(html, /node\.type === 'slider'/, '滑块作为菜单节点内嵌');
    assert.match(html, /const STOPS = \[[^\]]{10,}\]/, '固定点位多档');
    assert.match(html, /input type=\\?"range\\?"/, 'range 滑块');
    assert.match(html, /input\.addEventListener\('input'/);
    assert.match(html, /b\.addEventListener\('click'/, '点位可点');
  });

  test('滑块即时写回 + 默认值 null 回落语义', () => {
    assert.match(html, /ipcRenderer\.send\('opacity:set'/);
    assert.match(html, /DEFAULT = \{ pinned: 60, passthrough: 50 \}/);
    assert.match(html, /\? null : pctToValue/, '默认档写 null');
  });

  test('菜单动作回传 + Esc 关闭 + 接收 init 模型', () => {
    assert.match(html, /ipcRenderer\.send\('tray-menu:action'/);
    assert.match(html, /ipcRenderer\.send\('tray-menu:close'/);
    assert.match(html, /ipcRenderer\.on\('tray-menu:init'/);
    assert.match(html, /e\.key === 'Escape'/);
  });

  test('聚合编排：扁平项编排成常驻项 + 4 个分组（一页显示）', () => {
    assert.match(html, /function compose\(items\)/, '存在编排函数');
    assert.match(html, /const TOP_LABELS = \['显示\/隐藏', '固定窗口'\]/, '高频项常驻顶层');
    assert.match(html, /const TAIL_LABELS = \['退出'\]/, '退出置底');
    assert.match(html, /key: 'opacity', label: '透明度'/, '透明度分组');
    assert.match(html, /key: 'window', label: '窗口与界面'/);
    assert.match(html, /key: 'pet', label: '桌宠'/);
    assert.match(html, /key: 'system', label: '系统'/);
    assert.match(html, /if \(!placed\) rest\.push\(n\)/, '未识别项兜底不丢');
    assert.match(html, /n\.type === 'separator'\) return/, '原分隔线由分组边界取代');
  });

  test('D 形态分段控件：段条切层取代侧飞子面板（卡片单列 view+seg）', () => {
    assert.match(html, /function renderGroup\(node\)/, '分组兼容渲染函数保留（段条切层语义）');
    assert.match(html, /node\.type === 'group'\) return renderGroup\(node\)/, 'group 节点走分组渲染');
    assert.match(html, /class="card" id="card"/, '卡片容器');
    assert.match(html, /class="tm-view" id="view"/, '内容区 view（D 形态）');
    assert.match(html, /class="tm-seg" id="seg"/, '段条 seg（D 形态，取代 subpanel）');
    assert.doesNotMatch(html, /subpanel/, '侧飞子面板整体退役');
    assert.doesNotMatch(html, /kids\.style\.display = node\.open/, '不再内嵌下展撑高主列表');
    assert.match(html, /function syncSegStates\(\)/, '段条两态同步（active/preview）');
  });

  test('D 形态切层与 Esc：select(key, pin) 换层、Esc 任何层直接关窗', () => {
    assert.match(html, /function select\(key, pin\)/, '段切换函数');
    // 2026-11-30：旧「非菜单层 Esc 先回菜单层」导致界面层按 Esc 关不掉，
    // 改为任何层直接 requestClose；段条键与 document 的 Esc 均为直接关窗。
    // 2026-12-10 退出入口唯一化：段条退出键已移除，其 keydown 分支随之删除，
    // 段条导航键与 document 两处仍直接 requestClose。
    const escCloseBlocks = html.match(/e\.key === 'Escape'[\s\S]{0,260}?requestClose\(\)/g) || [];
    assert.ok(escCloseBlocks.length >= 2, '段条键与 document 的 Escape 分支都应直接 requestClose');
    assert.doesNotMatch(html, /if \(e\.key !== 'Escape'\) return;[\s\S]{0,120}?requestClose\(\)/, '段条退出键的 Escape 分支已随键移除');
    assert.doesNotMatch(html, /Escape[\s\S]{0,200}?else\s*\{\s*pinnedKey = 'menu'/, '不再保留非菜单层仅回菜单层的旧语义');
  });

  test('内容尺寸实测回传：贴合内容 + 消除底部空白', () => {
    assert.match(html, /function measure\(\)/, '测量函数');
    // 2026-11-30 口径变更：body 底对齐（min-height:100vh）后 scrollHeight 恒 ≥ 窗口高，
    // 改量卡片自身尺寸 + body padding。意图不变：实测内容尺寸贴合窗口。
    assert.match(html, /card\.offsetWidth/, '实测宽（卡片自身 + body padding）');
    assert.match(html, /card\.offsetHeight/, '实测高（卡片自身 + body padding）');
    assert.doesNotMatch(html, /document\.body\.scrollHeight/,
      '禁止用 body.scrollHeight 做内容高（底对齐后自锁，窗口缩不回）');
    assert.match(html, /ipcRenderer\.send\('tray-menu:resize'/, '回传主进程收缩窗口');
    assert.match(html, /requestAnimationFrame/, '布局后测量');
  });

  test('D 形态单列布局：卡片 flex column 段条钉底，右缘恒贴托盘不位移', () => {
    // D 形态（2026-11-27 小M拍板）：双栏 row-reverse 退役，卡片单列
    // flex column（view 上、seg 钉底），窗口仍右缘+底边锚定托盘 → 坐标恒定。
    assert.match(html, /\.card\s*\{[^}]*display:\s*flex;\s*flex-direction:\s*column/,
      '卡片单列：内容区在上、段条钉底，窗口底边锚定不变 → 段条屏幕位置恒定');
    assert.match(html, /<div class="card" id="card">[\s\S]*?<div class="tm-view" id="view">[\s\S]*?<div class="tm-seg" id="seg">/,
      'DOM 顺序 card→view→seg（段条 DOM 末位=钉底）；旧 card→subpanel 双栏 DOM 退役');
    assert.doesNotMatch(html, /row-reverse/, '双栏 row-reverse 布局退役');
    assert.doesNotMatch(html, /caret\.textContent = '\\u25B6'/,
      '不得残留朝右箭头（旧二级展开方向）');
  });

  test('透明度两条滑块合并进同一分组（regex 匹配两入口 label）', () => {
    assert.match(html, /\/透明度…\$\/\.test\(l\)/, '透明度分组按 label 正则归并两入口');
    assert.match(html, /makeSlider\(node\.kind/, '分组子项仍走滑块渲染');
  });
});

describe('wiring 静态守卫（index.ts）', () => {
  const src = read('src/main/index.ts');

  test('托盘右键弹统一浮窗（原生 setContextMenu 已弃用）', () => {
    assert.match(src, /this\.tray!\.on\('right-click', \(\) => this\._showTrayMenu\(\)\)/);
    assert.doesNotMatch(src, /this\.tray!\.setContextMenu\(Menu\.buildFromTemplate/);
    assert.match(src, /_showTrayMenu\(\): void/);
  });

  test('菜单模板抽成数据方法（原 click 业务逻辑保留）', () => {
    assert.match(src, /_trayTemplate\(\): any\[\] \{/);
    assert.match(src, /label: '显示\/隐藏', click: \(\) => this\.toggleWindow\(\)/);
    assert.match(src, /label: '退出', click: \(\) => \{ this\.monitor\.finalizeClear\(\); this\.monitor\.flushSync\(\); app\.exit\(0\); \}/);
  });

  test('序列化 + action 分发（click 跨 IPC 零重写）', () => {
    assert.match(src, /_serializeTrayTemplate\(\): Record<string, unknown>\[\]/);
    assert.match(src, /this\._trayActions\[id\] = it\.click/, 'click 存入 action 表');
    assert.match(src, /node\.action = id/);
    assert.match(src, /_dispatchTrayAction\(id: unknown, checked\?: unknown, confirmed\?: unknown\)/);
    assert.match(src, /this\._trayActions\[id\]/);
    assert.match(src, /if \(typeof checked === 'boolean'\) fn\(\{ checked: checked \}\)/,
      'checkbox/radio 的 checked 合成 menuItem 传入 click 回调');
    assert.match(src, /_trayActions: Record<string, \(menuItem\?: \{ checked: boolean \}\) => void>/,
      'action 表签名允许 menuItem 参数');
  });

  test('透明度入口序列化为 slider 节点（内嵌）', () => {
    assert.match(src, /\/透明度…\$\/\.test\(it\.label\)/);
    assert.match(src, /type: 'slider', kind:/);
    assert.match(src, /label: '固定透明度…'/);
    assert.match(src, /label: '穿透透明度…'/);
  });

  test('浮窗形态：无边框/透明/不入任务栏/延迟显示 + 加载 tray-menu.html', () => {
    assert.match(src, /loadFile\(path\.join\(__dirname, '\.\.\/renderer\/tray-menu\.html'\)\)/);
    assert.match(src, /frame: false/);
    assert.match(src, /transparent: true/);
    assert.match(src, /skipTaskbar: true/);
    assert.match(src, /show: false/);
  });

  test('浮窗定位：托盘图标锚点 + 右缘对齐 + 越屏 clamp', () => {
    assert.match(src, /_positionTrayPopup\(win\)/, '显示前调用定位');
    assert.match(src, /this\.tray.*getBounds\(\)/, '以托盘矩形为锚点');
    assert.match(src, /ar = tb\.x \+ tb\.width/, '记录托盘右缘');
    assert.match(src, /let x = ar \? ar - w : ax - w \/ 2/, '菜单右缘对齐图标右缘，避免居中左偏');
    assert.match(src, /let y = ay - h - GAP/, '底边贴图标上方');
    assert.match(src, /getDisplayMatching\(anchor\)/, '取所在显示器工作区');
    assert.match(src, /Math\.max\(wa\.x, Math\.min\(x, wa\.x \+ wa\.width - w\)\)/, '水平越屏收拢');
  });

  test('尺寸自适应：渲染回传实测尺寸，贴合内容收缩窗口', () => {
    assert.match(src, /ipcMain\.on\('tray-menu:resize'/, '注册尺寸回传 IPC');
    assert.match(src, /_resizeTrayPopup\(size\.width, size\.height\)/, '接线到处理方法');
    assert.match(src, /_resizeTrayPopup\(w: unknown, h: unknown\): void/, '处理方法存在');
    assert.match(src, /Math\.max\(210, Math\.min\(560, Math\.round\(w\)\)\)/, '宽度上下限保护（2026-12-01 收窄：下限 240→210）');
    assert.match(src, /_computeTrayPopupRect\(w: number, h: number\)/, '定位计算抽成纯函数供 resize 复用');
    assert.match(src, /const \{ x, y \} = this\._computeTrayPopupRect\(width, height\)/, '按新尺寸算目标坐标');
    assert.match(src, /win\.setBounds\(\{ x, y, width, height \}\)/, '单次 setBounds 落地尺寸+坐标（消除两跳抖动）');
    assert.doesNotMatch(src, /setBounds\(\{ x: b\.x, y: b\.y, width, height \}\);\s*\n\s*this\._positionTrayPopup/,
      'resize 路径不得再「旧坐标 setBounds → 另一次 setPosition」两次几何变更');
    assert.match(src, /height: 440/, '初始窗高按内容收缩，非固定 520');
  });

  test('浮窗关闭：失焦隐藏 + Esc/关闭 IPC', () => {
    assert.match(src, /win\.on\('blur', \(\) => \{[^}]*win\.hide\(\)/, '失焦即隐藏');
    assert.match(src, /ipcMain\.on\('tray-menu:close'/);
  });

  test('tray-menu:action / opacity:get / opacity:set IPC 接线', () => {
    assert.match(src, /ipcMain\.on\('tray-menu:action', \(_event: unknown, id: unknown, checked\?: unknown, confirmed\?: unknown\)/,
      'IPC handler 接收渲染层回传的 checked 与确认令牌');
    assert.match(src, /this\._dispatchTrayAction\(id, checked, confirmed\)/);
    assert.match(src, /ipcMain\.handle\('opacity:get'/);
    assert.match(src, /ipcMain\.on\('opacity:set'/);
    assert.match(src, /this\._setPinnedOpacity\(value\)/);
    assert.match(src, /this\._setPassthroughOpacity\(value\)/);
  });

  test('固定档配置持久化 + 启动应用', () => {
    assert.match(src, /_getPinnedOpacity\(\): number \| null/);
    assert.match(src, /_writeConfig\(\{ pinnedOpacity: v \}\)/);
    assert.match(src, /this\.edgeDetector\.setPinnedOpacity\(this\._getPinnedOpacity\(\)\)/);
  });

  test('edge-detector 接 pinnedOpacity 透传给 computeOpacity', () => {
    const ed = read('src/main/edge-detector.ts');
    assert.match(ed, /_pinnedOpacity: number \| null = null/);
    assert.match(ed, /setPinnedOpacity\(v: number \| null\)/);
    assert.match(ed, /pinnedOpacity: this\._pinnedOpacity \?\? undefined/);
  });

  test('桌宠形象回退内置比熊（菜单不为空）', () => {
    assert.match(src, /const builtin = '比熊（内置）'/);
    assert.match(src, /return \[builtin, \.\.\.filtered\]/);
    assert.match(src, /name === '比熊（内置）' \? null : name/, '选中内置比熊清除 Live2D 覆盖');
  });
});
