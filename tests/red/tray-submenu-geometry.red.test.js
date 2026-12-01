'use strict';
/**
 * 红灯：托盘菜单几何模型（2026-11-27 D 方案分段控件重构 · 第二版）
 *
 * v2（2026-11-27 小M 拍板）：一二级交互从「双栏并排（card+subpanel row-reverse）」
 * 改为 **D 分段控件形态**（archive/托盘菜单D形态-2026-11-30/原始demo/tray-menu-ux-demos.html demoD 已验收）：
 *   - 卡片单列 flex column：内容区 view 在上、分段条 seg 钉底；
 *   - 窗口仍底边锚定托盘（_computeTrayPopupRect 不变）→ 段条屏幕位置恒定；
 *   - 分组头（group-head）被段条按钮取代，侧飞子面板（subpanel）整体退役；
 *   - 悬停 300ms 预览（previewKey）/进入内容区升格锁定（pinnedKey）/离开 250ms 回弹；
 *   - 键盘 ←→ 循环切层锁定 + 焦点跟随、Escape 回菜单层。
 *
 * 症状存档（v1 红灯背景，穿透链路契约原样保留）：
 *   症状 2：透明区域有遮罩，一级菜单窗口外下方透明区域无法点击。
 *     根因：顶对齐 + 二级更高 → 一级卡片下方到窗底出现完全透明但属于弹窗窗口的
 *     区域（Windows 下透明窗 alpha-0 区域不保证点击穿透）。
 *     锁：主进程必须有该弹窗的动态点击穿透（setIgnoreMouseEvents(true) 使能点），
 *     渲染层必须在 pointermove 上按元素命中动态切换（离开可点元素 → 穿透），
 *     且初次显示 / 关闭时不能把穿透置回 false 卡死。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.join(__dirname, '..', '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

describe('托盘菜单 D 分段控件几何模型', () => {
  test('GEO-01：卡片单列钉底贴托盘——view 上 / seg 下，双栏 row-reverse 布局退役', () => {
    const html = read('src/renderer/tray-menu.html');
    // 契约①：卡片 flex column，内容区在上、段条在下；窗口底边锚定不变 → 段条屏幕位置恒定
    assert.match(html, /\.card\s*\{[^}]*flex-direction:\s*column/, '卡片必须 flex column（view 上、seg 下钉底）');
    assert.match(html, /\.tm-view|\.view\s*\{[^}]*order:\s*1/, '内容区必须排在前（order:1）');
    assert.match(html, /\.tm-seg\s*\{[^}]*order:\s*2/, '段条必须钉底（order:2，flex column 末位）');
    // 旧双栏布局必须退役：row-reverse / flex-end / subpanel 并排
    assert.doesNotMatch(html, /row-reverse/, '双栏 row-reverse 必须移除（D 形态单列）');
    assert.doesNotMatch(html, /align-items:\s*flex-end/, '旧 body 底对齐布局必须移除');
    assert.doesNotMatch(html, /class="subpanel"/, '侧飞子面板 DOM 必须移除');
    assert.doesNotMatch(html, /flex-direction:\s*row-reverse/, '禁止任何 row-reverse 残留');
  });

  test('GEO-08a：分段控件契约——DOM 顺序 view→seg、5 段、icon+label 纵排 10px', () => {
    const html = read('src/renderer/tray-menu.html');
    // 契约⑦：骨架与段位
    assert.match(html, /<div class="card" id="card">[\s\S]*?<\/div>\s*<script>/, '骨架为单 card 容器（无 subpanel）');
    assert.ok(!/subpanel/.test(html), 'subpanel 概念必须整体退役（DOM/CSS/JS 不残留）');
    assert.match(html, /getElementById\('card'\)/, '渲染层持有 card 引用');
    assert.match(html, /key: 'menu', label: '菜单'/, '段条第 1 段=菜单（list 图标）');
    assert.match(html, /key: 'opacity', label: '透明度'/, '段条 5 段之一：透明度');
    assert.match(html, /g\.key === 'window' \? '界面' : g\.label/, '段条 5 段之一：界面（窗口与界面缩写，demoD 口径）');
    assert.match(html, /key: 'pet', label: '桌宠'/, '段条 5 段之一：桌宠');
    assert.match(html, /key: 'system', label: '系统'/, '段条 5 段之一：系统');
    assert.match(html, /ICON_SEG\.|icon: 'menu'/, '菜单段图标必须来自 GROUP_ICONS 同集（list/menu）');
    assert.match(html, /grid-template-columns:\s*repeat\(auto-fit,\s*minmax\(30px,\s*1fr\)\)/, '段条自适应栅格（11-28 小M 截图实证：segments 产 6 段含退出段，固定 5 列会把退出段挤到换行）；minmax 30px 下限（2026-12-01 收窄：38→30）+ overflow-x 预留扩展');
    assert.match(html, /font-size:\s*10px/, '段条 icon+label 纵排 10px 口径');
  });

  test('GEO-08b：悬停预览/点击锁定/回弹——previewKey 与 pinnedKey 双态机', () => {
    const html = read('src/renderer/tray-menu.html');
    // 契约④
    assert.match(html, /var previewKey/, '必须有预览层状态 previewKey（300ms 悬停预览不锁定）');
    assert.match(html, /var pinnedKey|let pinnedKey/, '必须有锁定层状态 pinnedKey（点击锁定）');
    const meIdx = html.indexOf("b.addEventListener('mouseenter'");
    assert.ok(meIdx >= 0, 'mouseenter 预览入口必须存在');
    const meBlock = html.slice(meIdx, meIdx + 300);
    assert.match(meBlock, /,\s*300\)/, 'mouseenter 300ms 预览定时');
    const mlIdx = html.indexOf("b.addEventListener('mouseleave'");
    assert.ok(mlIdx >= 0, 'mouseleave 回弹入口必须存在');
    const mlBlock = html.slice(mlIdx, mlIdx + 400);
    assert.match(mlBlock, /,\s*250\)/, 'mouseleave 250ms 回弹定时');
    assert.match(html, /function syncSegStates\(\)/, 'syncSegStates() 统一同步 active/preview');
    assert.match(html, /classList\.toggle\('active',\s*p\.key === pinnedKey\)/, 'active（实底）只属锁定层');
    assert.match(html, /classList\.toggle\('preview',\s*p\.key === previewKey\)/, 'preview（描边）属预览层');
    // 进入内容区升格锁定（mouseenter view）
    assert.match(html, /view\.addEventListener\('mouseenter'/, '进入内容区必须升格 preview→pinned');
    assert.match(html, /pinnedKey = previewKey/, '升格语义：pinnedKey ← previewKey');
  });

  test('GEO-08c：键盘可达——←→ 循环切层锁定+焦点跟随、Escape 任何层直接关窗、焦点环', () => {
    const html = read('src/renderer/tray-menu.html');
    // 契约⑤
    assert.match(html, /e\.key === 'ArrowRight' \|\| e\.key === 'ArrowLeft'/, '段条 ←→ 键盘导航');
    assert.match(html, /n\.b\.focus\(\)/, '切层后焦点跟随目标段');
    assert.match(html, /focus-visible/, 'focus-visible 品牌色焦点环');
    // 2026-11-30：旧「非菜单层 Esc 先回菜单层」在界面层按 Esc 关不掉，改为任何层直接关窗。
    // 三处 Escape 分支（段条导航键、退出键、document）都必须直接 requestClose。
    const escCloseBlocks = html.match(/e\.key === 'Escape'[\s\S]{0,260}?requestClose\(\)/g) || [];
    assert.ok(escCloseBlocks.length >= 2, '段条键与 document 的 Escape 分支都应直接 requestClose');
    assert.match(html, /if \(e\.key !== 'Escape'\) return;[\s\S]{0,120}?requestClose\(\)/, '退出键 Escape 也直接关窗');
    assert.doesNotMatch(html, /Escape[\s\S]{0,200}?else\s*\{\s*pinnedKey = 'menu'/, '不得保留非菜单层仅回菜单层语义');
  });

  test('GEO-08d：visibilitychange 清预览定时器（页面隐藏不重填 DOM）', () => {
    const html = read('src/renderer/tray-menu.html');
    // 契约⑥
    assert.match(html, /document\.addEventListener\('visibilitychange'/, '必须监听 visibilitychange');
    const visIdx = html.indexOf("document.addEventListener('visibilitychange'");
    const visBlock = html.slice(visIdx, visIdx + 400);
    assert.match(visBlock, /document\.hidden/, '隐藏分支判定 document.hidden');
    assert.match(visBlock, /clearTimeout\(hoverTimer\)/, '隐藏时必须清掉挂起的预览定时器');
  });

  test('GEO-08e：段条 overflow-x:auto 预留横向扩展 + 滚动条 height:0 隐藏', () => {
    const html = read('src/renderer/tray-menu.html');
    // 契约③
    assert.match(html, /\.tm-seg\s*\{[^}]*overflow-x:\s*auto/, '段条 overflow-x:auto（横向扩展预留）');
    assert.match(html, /\.tm-seg::-webkit-scrollbar\s*\{\s*height:\s*0/, '段条滚动条 height:0 隐藏');
    // 段条在滚动范围外：滚动容器是 view，不是 card
    assert.match(html, /\.tm-view\s*\{[^}]*overflow-y:\s*auto/, '长列表在 view 内部滚动（段条钉底不随滚）');
  });

  test('GEO-08f：view 滚动条 6px 对齐 .tm-card 既有口径 + thumb hover 加深', () => {
    const html = read('src/renderer/tray-menu.html');
    // 契约②滚动细节
    assert.match(html, /\.tm-view::-webkit-scrollbar\s*\{\s*width:\s*6px/, 'view 滚动条 6px（对齐卡片既有口径）');
    assert.match(html, /\.tm-view::-webkit-scrollbar-thumb\s*\{[^}]*rgba\(0,\s*0,\s*0,\s*\.16\)/, 'thumb 底色对齐既有口径');
    assert.match(html, /\.tm-view::-webkit-scrollbar-thumb:hover\s*\{[^}]*rgba\(0,\s*0,\s*0,\s*\.28\)/, 'thumb hover 加深（.16→.28）');
    assert.match(html, /\.tm-view::-webkit-scrollbar-track\s*\{[^}]*background:\s*transparent/, 'track 透明');
  });

  test('GEO-09：窗口高度贴合契约（2026-11-28 小M 实机「与 demo 观感差距」修复）——view 不得 flex 拉伸 + select 切层必须 re-measure', () => {
    const html = read('src/renderer/tray-menu.html');
    // 契约 A（无拉伸）：tm-view 不得 flex-grow。BrowserWindow 高度由 measure/clamp 链路给定，
    // flex:1 会把矮层内容垂直拉伸摊开（行距异常 + 段条上方大片空白），demoD 的 view
    // 从不 grow（默认 flex 0 1 auto）——内容自然堆叠，窗口多高都留白在 body padding 外。
    const viewCss = html.slice(html.indexOf('.tm-view {'), html.indexOf('.tm-view::-webkit-scrollbar'));
    assert.ok(viewCss.length > 0, '未找到 .tm-view 样式块');
    assert.doesNotMatch(viewCss, /flex:\s*1/,
      'view 禁止 flex-grow（窗口高度>内容高度时 flex:1 拉伸内容 = 固定高度效应的观感来源）');
    assert.match(viewCss, /flex:\s*0\s+1\s+auto/,
      'view 必须 flex:0 1 auto（与 demoD 一致：不 grow；保留 shrink 供 640 封顶时内部滚动）');
    assert.match(viewCss, /min-height:\s*0/, 'view 保留 min-height:0（shrink 到内容以下触发内部滚动的必要条件）');
    assert.match(viewCss, /overflow-y:\s*auto/, 'view 保留内部滚动容器（GEO-03/08e 契约不回退）');
    // 契约 B（高度贴合）：select() 每次切层后必须 re-measure。段条 hover 预览/回弹/点击/
    // 键盘 ←→ 四条路径都只调 select —— 若 select 内不 measure，切层后窗口保持旧层高度：
    // 矮层→高层内容被窗口裁掉、段条出窗；高层→矮层触发契约 A 的拉伸空白。
    const selIdx = html.indexOf('function select(key, pin)');
    assert.ok(selIdx >= 0, '未找到 select()');
    const selBlock = html.slice(selIdx, html.indexOf('function syncMark', selIdx));
    assert.match(selBlock, /\bmeasure\(\)/,
      'select() 必须在重建 view 内容后调用 measure()（窗口高度跟随每层内容；同尺寸由 measure 去抖吸收，不产生 setBounds 抖动）');
  });

  test('GEO-02：弹窗动态点击穿透——主进程通道 + 渲染层命中切换 + 显示/关闭不卡死（v1 契约保留）', () => {
    const main = read('src/main/index.ts');
    assert.match(main, /ipcMain\.on\(['"]tray-menu:ignore-mouse['"]/,
      '主进程必须注册 tray-menu:ignore-mouse 通道（透明区域动态穿透）');
    const handler = main.slice(main.indexOf("ipcMain.on('tray-menu:ignore-mouse'"));
    assert.match(handler, /setIgnoreMouseEvents\([\s\S]{0,80}forward:\s*true/,
      'setIgnoreMouseEvents 必须 forward:true（穿透态保留 pointermove 驱动，否则进透明区后无法切回可交互）');

    const html = read('src/renderer/tray-menu.html');
    assert.match(html, /tray-menu:ignore-mouse/,
      '渲染层必须发送 tray-menu:ignore-mouse');
    assert.match(html, /pointermove/,
      '渲染层必须在 pointermove 上做元素命中检测（进入可点元素→不穿透，离开→穿透）');
    assert.match(html, /document\.elementFromPoint/,
      '命中检测必须用 elementFromPoint（透明区域无元素 → 判定穿透）');
  });

  test('GEO-03：层切换零窗口抖动——view 内部滚动 + measure 同尺寸去重（语义适配：滚动容器 card→view）', () => {
    const html = read('src/renderer/tray-menu.html');
    // v1 断言「子面板 JS 对齐卡片高度」；v2 语义 = 内容区自带滚动（层切换不动窗几何）
    assert.match(html, /\.tm-view\s*\{[^}]*overflow-y:\s*auto/,
      '内容区必须内部滚动：层切换/长列表期间窗口尺寸恒定，不逐次 setBounds');
    // 2026-11-30 闪烁根治：clamp 后入账（wClamped/hClamped 与主进程 _resizeTrayPopup
    // 同区间），去抖语义不变——内容没变不发 resize；「发多少 = 窗口多高」由
    // tray-flicker-single-resize.red.test.js 运行时锁承担。
    assert.match(html, /wClamped !== lastSent\.w \|\| hClamped !== lastSent\.h/,
      'measure 必须同尺寸去重：内容不变不发 resize（重复 setBounds = DWM 表面重分配卡顿源）');
  });

  test('GEO-06：主题色适配完备——选中行/段条 active/preview/未选控件不得硬编码紫色', () => {
    const html = read('src/renderer/tray-menu.html');
    // v1 断言 group-head.active-group；v2 断言对象 = 段条按钮态（tm-seg active/preview）
    assert.match(html, /\.item\.checked/,
      'checkbox/radio 选中行必须有 .item.checked 主题色浅底样式');
    assert.match(html, /background:\s*var\(--accent-soft\)/,
      '选中行底色必须消费 --accent-soft（themeVars 下发，换肤即变）');
    assert.doesNotMatch(html, /rgba\(108,\s*92,\s*231/,
      '禁止硬编码默认紫 rgb(108,92,231)：换肤后残留旧色');
    assert.match(html, /\.tm-seg button\.active\s*\{[^}]*var\(--accent-soft\)/,
      '段条锁定态（active）必须消费 --accent-soft 而非硬编码色值（取代旧 active-group）');
    assert.match(html, /\.tm-seg button\.preview\s*\{[^}]*var\(--brand\)/,
      '段条预览态（preview）描边必须消费 var(--brand)');
  });

  test('GEO-07：主面板 pinBtn 固定态适配主题色（pinned 底/边/光晕/图标全部消费变量）', () => {
    const css = read('src/renderer/main.css');
    const html = read('src/renderer/index.html');
    // 2026-11-27 小M 实指：主面板 header-actions 的 pinBtn 固定态写死默认紫，
    // 主题注入（themeInjectScript）每次都下发新值但该块未消费变量。
    const pinned = css.slice(css.indexOf('.pin-btn.pinned {'), css.indexOf('.pin-btn.pinned .pin-icon--unpinned'));
    assert.ok(pinned.length > 0, '未找到 .pin-btn.pinned 样式块');
    assert.match(pinned, /background:\s*var\(--accent-soft\)/,
      'pinned 底色必须消费 --accent-soft');
    assert.match(pinned, /border-color:\s*var\(--brand-soft\)/,
      'pinned 边框必须消费 --brand-soft');
    assert.doesNotMatch(pinned, /rgba\(108,\s*92,\s*231|#a29bfe/,
      'pinned 块内禁止硬编码默认紫（底/边/字/光晕全部变量化）');
    assert.doesNotMatch(html, /fill="#a29bfe"/,
      'pinned 图标 fill 不得写死 #a29bfe，须用 currentColor/var 消费主题');
  });

  test('GEO-05：measure 去抖不得拦住隐藏态首发（第二次弹出握手）——render 重置哨兵 + -1 强制直发', () => {
    const html = read('src/renderer/tray-menu.html');
    // 2026-11-27 小M 实测回归：去抖把隐藏态第二次 init 的 resize 吞掉 →
    // 主进程隐藏态分支（setBounds→measured→应答→show）不执行 → 第二次永不弹出。
    assert.match(html, /let lastSent = \{ w: -1, h: -1 \}/,
      'lastSent 哨兵必须初始化为 -1（强制首发），不能是 0/其他合法尺寸');
    assert.match(html, /resetMeasureCache\(\)[\s\S]{0,120}去抖不得拦隐藏态首发|resetMeasureCache\(\);/,
      'render() 必须调用 resetMeasureCache() 重置去抖缓存');
    const renderBlock = html.slice(html.indexOf('function render(cfg)'), html.indexOf('function render(cfg)') + 900);
    assert.match(renderBlock, /resetMeasureCache\(\)/,
      'resetMeasureCache 必须在 render() 内调用（每次 tray-menu:init 都触发）');
    // 扫描窗口 2400：measure() 头部有口径注释 + 底对齐配套的 padding 计算 + clamp 对齐注释，
    // 哨兵分支位置随注释长度浮动（2026-11-30 实证 744 > 1600；clamp 注释加长后再次后移）。
    const sendBlock = html.slice(html.indexOf('function measure()'), html.indexOf('function measure()') + 2400);
    assert.match(sendBlock, /lastSent\.w === -1/,
      'measure 必须有哨兵 -1 强制直发分支（隐藏态首发不经去抖）');
  });

  test('GEO-04：主题色渐变描边——卡片边框消费 var(--brand) 渐变（视觉区隔，换肤即变）', () => {
    const html = read('src/renderer/tray-menu.html');
    // v2：subpanel 退役，渐变描边样式收敛到单 .card 块
    const m = html.match(/\.card\s*\{([\s\S]*?)\n  \}/);
    assert.ok(m, '未找到 .card 卡片样式块');
    const block = m[1];

    assert.match(block, /border:\s*1px\s+solid\s+transparent/,
      '边框本体必须 transparent：由 background border-box 层透出渐变描边');
    assert.match(block, /linear-gradient\([^;]*?padding-box/,
      '背景第一层必须垫回卡片底色（padding-box 内容层）');
    assert.match(block, /linear-gradient\([^;]*?border-box/,
      '背景必须有 border-box 渐变层，透出为 1px 渐变描边');
    assert.match(block, /var\(--brand\)/,
      '渐变必须消费 var(--brand)：applyThemeVars 动态换肤后描边颜色即变');
    assert.match(block, /var\(--brand-soft\)/,
      '渐变必须消费 var(--brand-soft)：渐变末端随换肤联动');
    assert.match(block, /var\(--brand-soft\)\s*60%/,
      '渐变必须克制：brand 100% → brand-soft 60%（低饱和半透明），不与段条 active 等内容高亮抢视觉');
    assert.match(block, /rgba\(250,250,252/,
      '卡片底色必须保留 rgba(250,250,252,.97)：padding-box 层维持原观感');
    assert.match(block, /border-radius:\s*var\(--radius\)/,
      '必须保留圆角：双层背景随圆角自然裁剪');
    assert.doesNotMatch(block, /box-shadow\s*:/,
      '禁止投影方案：透明无边框浮窗下 box-shadow 被窗口边界裁切（文件内既有注释教训）');

    assert.match(html, /'--brand':\s*hex/,
      'themeVars 必须继续下发 --brand：描边消费该变量才有换肤联动');
    assert.match(html, /'--brand-soft':/,
      'themeVars 必须继续下发 --brand-soft：渐变末端换肤联动');
  });

  test('GEO-10：窗口级滚动条根除（2026-11-28 小M 第三次实机反馈「只有透明度层出现横纵滚动条」）——CDP 动态取证定案', () => {
    const html = read('src/renderer/tray-menu.html');
    // CDP 实测（temp/cdp-forensics.mjs，chrome-headless-shell 151，254×420 + 主进程
    // setBounds 模拟）：修复前六层全部 html.scrollWidth 270 > clientWidth 254 ——
    // body(width:max-content=card254 + padding 8×2) 恒大于视口 → 恒定 16px 隐性横向
    // 溢出；透明度层独有纵向滚动条（view 内部滚）把 html 可视宽挤到 239 → 16px 溢出
    // 显性化为横滚条（窗口级），其他层恰好处于溢出但不出现滚动条的脆弱平衡。
    // 契约 A：html,body overflow:hidden —— 透明浮窗自身永不滚，唯一滚动容器 = .tm-view
    //（GEO-09 滚动容器铁律不回退）；窗口级溢出内容直接裁切，不再产生滚动条。
    const rootRule = html.match(/html,\s*body\s*\{[^}]*\}/);
    assert.ok(rootRule, '未找到 html,body 规则块');
    assert.match(rootRule[0], /overflow:\s*hidden/,
      'html,body 必须 overflow:hidden（透明浮窗自身永不滚，窗口级滚动条根除）');
    // 契约 B：body 不得 width:max-content —— max-content+padding 使 body 270>视口 254，
    // 是 16px 恒定溢出的源头；改块级 width:auto 填满视口，溢出源头消除。
    const bodyBlock = html.slice(html.indexOf('  body {'), html.indexOf('  .card {'));
    assert.ok(bodyBlock.length > 0, '未找到 body 样式块');
    assert.doesNotMatch(bodyBlock, /width:\s*max-content/,
      'body 禁止 width:max-content（card254+padding16=270 > 视口254 = 恒定隐性溢出源）');
    assert.match(bodyBlock, /width:\s*auto/,
      'body 必须 width:auto（块级填满视口，body.scrollWidth 收敛到窗口宽）');
    // 契约 C：card 不得固定 254px —— body 已填满视口，card width:100% 随窗口自适应，
    // 消除 max-content 与视口的 16px 恒差（measure 口径 body.scrollWidth=窗口宽）。
    const cardBlock = html.slice(html.indexOf('  .card {'), html.indexOf('  .tm-view {'));
    assert.ok(cardBlock.length > 0, '未找到 .card 样式块');
    assert.match(cardBlock, /width:\s*100%/,
      '.card 必须 width:100%（撑满 body 内容盒，随窗口宽自适应）');
    assert.doesNotMatch(cardBlock, /width:\s*254px/,
      '.card 禁止固定 254px（固定宽 + body padding = 恒定 16px 偏差）');
    // 契约 D：.stop 不得无收缩约束的 flex:1 —— 隐性 min-width=内容宽（11px "100%"
    // ≈38px/钮 × 7 + gap ≈ 290px），窄窗口下把 .stops 撩到大于容器 → 横向滚动源；
    // flex:1 1 0 + min-width:0 允许均分收缩（CDP 实测钮宽 26px 全部可见不裁切）。
    const stopBlock = html.match(/\.stop\s*\{[^}]*\}/);
    assert.ok(stopBlock, '未找到 .stop 样式块');
    assert.match(stopBlock[0], /flex:\s*1\s+1\s+0/,
      '.stop 必须 flex:1 1 0（basis 0 强制均分，不用内容宽做基线）');
    assert.match(stopBlock[0], /min-width:\s*0/,
      '.stop 必须 min-width:0（解除隐性 min-width=内容宽，消除 .stops 290px 溢出源）');
    // 契约 E：view 保留内部滚动（GEO-09 契约不回退——窗口级不滚 ≠ 内容区不滚）
    assert.match(html, /\.tm-view\s*\{[^}]*overflow-y:\s*auto/,
      '.tm-view 保留 overflow-y:auto（唯一滚动容器，长列表在 view 内部滚动）');
  });

  test('GEO-11：demo D 段条底边恒定——stage-d 固定高度，任何层不撚 stage（2026-11-28 小M 悬停切层底部漂移）', () => {
    const demo = read('archive/托盘菜单D形态-2026-11-30/原始demo/tray-menu-ux-demos.html');
    // CDP 实证（/tmp/seg-bottom-probe.mjs）：demoD 六层逐层点击量 cardBottom，
    // 菜单/透明度/桌宠/系统四层恒 3514，但「界面」层跳到 3724（下移 210px）——
    // 该层内容触顶 max-height:640 把 .stage（min-height:520）撚到 630，flex
    // align-items:flex-end 的底边锚点随 stage 变高而整体下移 → 段条离开托盘侧。
    // 契约：#stage-d 必须固定高度（height，非 min-height），使最高层也不撚 stage，
    // 卡片在任何层都 align-items:flex-end 向上生长，底边（=段条侧）恒定。
    const stageDRule = demo.match(/#stage-d\s*\{[^}]*\}/);
    assert.ok(stageDRule, '未找到 #stage-d 样式块');
    assert.match(stageDRule[0], /height:\s*\d+px/,
      '#stage-d 必须固定 height（非 min-height）：最高层也不撚 stage，底边锚点恒定');
    assert.doesNotMatch(stageDRule[0], /min-height/,
      '#stage-d 禁止 min-height（可撚高 = 底边锚点随内容漂移，本 bug 根因）');
    // 台面基础规则仍用 min-height：A/B/C/E 四台面不受影响（GEO-11 不误伤其他台面）
    const stageRule = demo.match(/\.stage\s*\{[^}]*\}/);
    assert.ok(stageRule, '未找到 .stage 基础规则块');
    assert.match(stageRule[0], /min-height:/,
      '.stage 基础规则保留 min-height（A/B/C/E 四台面口径不变）');
  });

  test('GEO-12：过渡帧底边稳定——卡片底对齐 + body 固定高 + measure 终高口径（2026-11-30 两轮 CDP 逐帧实证）', () => {
    const html = read('src/renderer/tray-menu.html');
    // CDP 逐帧实证两轮：第一轮（/tmp/cdp-frame-probe.mjs）顶对齐时段条上跳 68px 悬空
    // 4+ 帧 → 底对齐修复；第二轮（temp/probe-bf.mjs 确定性逐帧）底对齐后段条仍在
    // 过渡期漂移（高→矮 +187px 长达 10 帧）——根因 body min-height:100vh 会随 card
    // 超高生长，把 seg 推到窗口底之下 → height:100vh 固定高 + measure 终高口径。
    // 契约一：body 底对齐 + 固定高（justify-content:flex-end + height:100vh）——
    // 超高向上溢出被窗口裁切，seg 恒钉视口底边（双向 40 帧 + rapid 60 帧 segScreenY 恒 Δ0）。
    // 禁止 min-height：会跟 card 生长（段条漂移根因）。
    const bodyRule = html.match(/\n  body \{[\s\S]*?\n  \}/);
    assert.ok(bodyRule, '未找到 body 样式块');
    const bodyCss = bodyRule[0].replace(/\/\*[\s\S]*?\*\//g, ''); // 剥注释（注释可提历史根因）
    assert.match(bodyCss, /justify-content:\s*flex-end/,
      'body 必须 justify-content:flex-end（卡片底对齐托盘侧，过渡帧不跳）');
    assert.match(bodyCss, /height:\s*100vh/,
      'body 必须 height:100vh 固定高（min-height 跟 card 生长 = 段条被推出窗口底）');
    assert.doesNotMatch(bodyCss, /min-height/,
      'body 禁止 min-height:100vh（跟 card 生长，过渡期段条漂移 +187px 根因）');
    // 契约二：measure 口径必须量 chrome 实时高（card.getBoundingClientRect）且过渡期
    // 用「实时 chrome − 实时 view + 终点 target」发终高（窗口一步到位，补测幂等）；
    // 禁止 body.scrollHeight（100vh 后恒 ≥ 窗口高，自锁缩不回）。
    const mStart = html.indexOf('function measure()');
    const sendBlock = html.slice(mStart, mStart + 2200);
    assert.match(sendBlock, /card\.getBoundingClientRect\(\)\.height/,
      'measure 必须量 card.getBoundingClientRect().height（chrome 实时高；body 固定高后 offsetHeight 语义漂移）');
    assert.match(sendBlock, /view\.getBoundingClientRect\(\)\.height \+ pendingTargetViewH/,
      'measure 过渡口径必须是「实时 chrome − 实时 view + 终点 target」（冻结差值口径会发过渡中的旧高）');
    assert.match(sendBlock, /card\.offsetWidth/,
      'measure 必须量 card.offsetWidth（宽度口径不变）');
    assert.doesNotMatch(sendBlock, /document\.body\.scrollHeight|document\.body\.scrollWidth/,
      'measure 禁止用 body.scrollWidth/Height（body 固定高后恒 ≥ 窗口高，自锁）');
    // 契约三：100vh 固定高与终高口径必须成对存在（缺一即回归：单独固定高窗口失配 /
    // 单独终高口径段条被推出窗口底）
    assert.ok(/height:\s*100vh/.test(bodyCss) && /view\.getBoundingClientRect\(\)\.height \+ pendingTargetViewH/.test(sendBlock),
      'body 固定高与 measure 终高口径必须成对');
  });

  test('GEO-13：段条 tooltip 无冗余 + 内容区入场过渡真实触发（2026-11-30 小M 两问题）', () => {
    const html = read('src/renderer/tray-menu.html');
    // 问题①：文本与 ToolTip 重复。此前「透明度」段 label='透明度' title='透明度'，
    // 悬停弹出与按钮文字相同的气泡 = 纯噪音（unslop 文案纪律：无冗余）。
    // 契约：title 仅对缩写段设置（label !== g.label），buildSegBar 对 undefined 不赋。
    const segFn = html.slice(html.indexOf('function segments(m)'), html.indexOf('function segments(m)') + 900);
    assert.match(segFn, /if \(label !== g\.label\) seg\.title = g\.label/,
      'title 仅在 label 与组名不同（缩写段）时设置');
    assert.doesNotMatch(segFn, /title: g\.label\s*\}/,
      '禁止无条件给每段设 title=g.label（与 label 同文的冗余 tooltip）');
    assert.doesNotMatch(segFn, /title: '一级菜单'/, '菜单段 title 与 label 语义重复，不得设置');
    assert.match(html, /if \(t\.title\) b\.title = t\.title/,
      'buildSegBar 必须对 title 做存在性判断（否则 undefined 落成字符串 "undefined"）');
    // 收紧：只禁「行首无守卫」的赋值（首版正则 /b\.title = t\.title;\s*\n/ 把带 if 守卫的
    // 合规写法也误伤——doesNotMatch 必须排除掉正确形态）
    assert.doesNotMatch(html, /^\s*b\.title = t\.title;/m,
      '禁止无守卫的 b.title = t.title（须 if (t.title) 守卫）');
    // 问题②：切换生硬无过渡。根因：CSS 类方案「同名类反复 add 不重播 animation」，
    // 实际从未触发；且 innerHTML='' 只有入场没有出场。
    // 契约：入场用 Web Animations API（element.animate），只动 opacity，
    // 尊重 prefers-reduced-motion，不残留废弃的 .tm-view.fade 类。
    // 2026-11-30 调优轮改契约（逐帧实证，temp/tuning-baseline.json + tuning-f1.json）：
    // 旧「淡入 + translateY(4px)」与高度过渡在同一 view 上叠加（opacity<1 与 viewH
    // 变化重叠 5+ 帧，3 个自由度同动 = 小M「还是不够流畅」观感之一）；高度过渡已承担
    // 「动」（内容升起/收起），入场只留淡入；且时长/曲线与高度过渡统一（200ms
    // cubic-bezier(.4,0,.2,1)），淡入生命周期包住高度动程，无「淡完还在动」尾巴。
    const playRaw = html.slice(html.indexOf('function playViewEnter()'), html.indexOf('function playViewEnter()') + 1100);
    // 剥注释再断言：注释保留历史根因说明（可提「translateY」字样），契约只看代码
    const play = playRaw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/[^\n]*/gm, '');
    assert.match(play, /view\.animate\(/, '入场过渡必须走 element.animate（类名重播方案不可靠）');
    assert.match(play, /prefers-reduced-motion/,
      '入场过渡必须尊重 prefers-reduced-motion');
    assert.match(play, /opacity/);
    assert.doesNotMatch(play, /translateY\(/,
      '入场禁止位移（translateY 与高度过渡同 view 叠加 = 多自由度同动，2026-11-30 逐帧实证去除）');
    assert.match(play, /duration:\s*200/,
      '入场时长与高度过渡统一 200ms（淡入包住高度动程，不同时长尾巴已被实证去除）');
    assert.match(play, /cubic-bezier\(\.4,0,\.2,1\)/,
      '入场曲线与高度过渡统一（强 ease-out 首帧位移 37.4% 已被实证去除）');
    assert.doesNotMatch(play, /width|height|top:|left:/,
      '过渡只动 opacity/transform，禁止动画布局属性');
    // 只匹配规则定义形态（选择器后紧跟声明块），不扫注释：源码注释保留了一句历史说明
    // 「原 .tm-view.fade 类方案已移除」，首版 doesNotMatch(/tm-view\.fade/) 把注释也误伤。
    assert.doesNotMatch(html, /\.tm-view\.fade\s*\{[^}]*animation/,
      '废弃的 CSS 类淡入规则必须移除（死代码 + 误导；注释中的历史说明不算）');
    assert.doesNotMatch(html, /@keyframes viewFade/, '@keyframes viewFade 必须移除');
    assert.match(html, /playViewEnter\(\);[\s\S]{0,600}measure\(\)/,
      '入场动画须在 select 尾部、measure 之前触发（窗口放宽：中间有高度过渡调用与注释）');
  });

  test('GEO-14：切层高度过渡——内容区 CSS height 缓动 + 段条钉底配套（2026-11-30 小M「窗口高度变化生硬」）', () => {
    const html = read('src/renderer/tray-menu.html');
    // 根因：窗口高度由主进程 setBounds 一步跳变，Electron 透明窗无法给 setBounds 加过渡；
    // 且仓库有记载「可见态 setBounds 触发 DWM 表面重分配」= 闪烁根因，逐帧 setBounds 不可取。
    // 解法（CDP 原型实证 /tmp/cdp-flip2.mjs）：内容区用 CSS height 过渡承载平滑，
    // 窗口仍一次 setBounds。对照（无过渡）第 0 帧即跳到位；实验 9 帧连续缓动 128→184，
    // 段条底边全程 Δ0。关键前提：新内容高度须先「离屏量出」才能作为过渡终点。
    // 2026-11-30 调优轮参数定案（逐帧实证 temp/tuning-*.json）：曲线
    // cubic-bezier(.4,0,.2,1) + 200ms（首帧位移占比 ≤0.3%，旧 .2,.8,.3,1/160ms 为 37.4%）。
    // 锁意图不锁数值：锁「曲线不得为强 ease-out（首帧位移 >25% 总差）」由探针归档数据承担，
    // 此处锁参数与入场统一（同曲线同时长），参数再调时两处必须同步改。
    // 窗口 3600：探针宽度口径/viewMax 注释加长后 transition 赋值后移（2026-11-30 实测 fn+3032）
    const tween = html.slice(html.indexOf('function tweenViewHeight'), html.indexOf('function tweenViewHeight') + 3600);
    assert.match(tween, /height 200ms cubic-bezier\(\.4,0,\.2,1\)/,
      '高度过渡曲线/时长须与入场动画统一（200ms cubic-bezier(.4,0,.2,1)，2026-11-30 调优定案）');
    // 契约①：离屏量高（克隆 view 子节点到不可见容器量 targetH）——过渡终点不能猜
    assert.match(html, /visibility:hidden/,
      '须有离屏量高容器（visibility:hidden 克隆量新内容高度）');
    assert.match(html, /cloneNode\(true\)/, '离屏量高须克隆真实子节点（保证宽度/字体一致）');
    // 契约②：view 显式 height + CSS transition（GPU 合成，零 setBounds）
    const tween2 = html.slice(html.indexOf('function tweenViewHeight'), html.indexOf('function tweenViewHeight') + 4200);
    assert.ok(html.indexOf('function tweenViewHeight') >= 0, '须有 tweenViewHeight 函数');
    assert.match(tween2, /view\.style\.height\s*=/, '须显式设置 view.style.height（CSS 过渡需显式起止值）');
    assert.match(tween2, /transition/, '须用 CSS transition 承载过渡');
    // 契约③：过渡期间 overflow:hidden（否则新旧高度差之间内容溢出被裁/露馅）。
    // overflow 控制在 freezeViewHeight（配套函数），断言覆盖整个过渡块而非单个函数。
    const tweenBlock = html.slice(html.indexOf('let heightTweenActive'), html.indexOf('let heightTweenActive') + 5200);
    assert.match(tweenBlock, /overflow/, '过渡期间须控制 view.overflow（freeze/tween 配套块内）');
    // 契约④：过渡结束必须回归自适应（解除显式 height），否则下次切层量高失真
    assert.match(tweenBlock, /transitionend/,
      '须监听 transitionend 解除显式 height（回归内容自适应，否则 measure 口径被污染）');
    // 契约⑤：尊重 reduced-motion（与入场动画、全局降级同口径）
    assert.match(tweenBlock, /prefers-reduced-motion/, '高度过渡必须尊重 prefers-reduced-motion');
    // 契约⑥：禁止在主进程做逐帧 setBounds（DWM 重分配 = 闪烁根因，仓库 edge-detector 有记载）
    const main = read('src/main/index.ts');
    const resizeFn = main.slice(main.indexOf('_resizeTrayPopup('), main.indexOf('_positionSkillsWindow('));
    assert.doesNotMatch(resizeFn, /requestAnimationFrame|setInterval|setImmediate/,
      '主进程 _resizeTrayPopup 禁止逐帧动画（透明窗可见态 setBounds 触发 DWM 重分配）');
    assert.ok((resizeFn.match(/setBounds\(/g) || []).length <= 2,
      '可见态/隐藏态各至多一次 setBounds（一步到位，平滑由渲染层 CSS 承载）');
    // 契约⑦（2026-11-30 段条钉底配套，CDP 逐帧实证）：body height:100vh 固定高——
    // min-height 在 card 超高时跟着长高，把 seg 推到窗口底之下（基线实测高→矮
    // 过渡期漂 +187px 长达 10 帧）；height 固定后超高向上溢出被窗口裁切，seg 恒钉视口底。
    const bodyRule = html.match(/\n  body \{[^}]*\}/);
    assert.ok(bodyRule, '未找到 body 样式规则');
    const bodyCss = bodyRule[0].replace(/\/\*[\s\S]*?\*\//g, ''); // 剥注释：注释文字可提「非 min-height」历史根因，不属契约
    assert.match(bodyCss, /height:\s*100vh/,
      'body 必须 height:100vh 固定高（min-height 会跟 card 超高生长，段条被推出窗口底——钉死漂移根因）');
    assert.doesNotMatch(bodyCss, /min-height/,
      'body 禁止 min-height:100vh（同上，段条漂移根因）');
    // 契约⑧（同源）：measure 窗口高口径 = 实时 chrome − 实时 view + 过渡终点，
    // 任何时刻调用都算出终高（select 即发终高 → 窗口一步到位；补测重发幂等）。
    // 冻结差值口径（card.offsetHeight − frozenViewH + target）在窗口先到位时算出旧高。
    const measureBlock = html.slice(html.indexOf('function measure()'), html.indexOf('function measure()') + 2200);
    assert.match(measureBlock, /view\.getBoundingClientRect\(\)\.height \+ pendingTargetViewH/,
      'measure 过渡口径必须是「实时 chrome − 实时 view + 终点 target」（冻结差值口径会算出过渡中的旧高）');
    // 契约⑨（同源）：过渡终点必须 clamp 到 max-height（裸自然高超封顶时，窗口按裸高
    // setBounds 必然在释放后二次跳动）。
    const tweenFn = html.slice(html.indexOf('function tweenViewHeight'), html.indexOf('function tweenViewHeight') + 2400);
    assert.match(tweenFn, /Math\.min\(probeH,\s*maxH\)|Math\.min\(\s*probeH/,
      'tween 终点必须 clamp 到 max-height（否则超高层的窗口高在过渡释放后二次跳动）');
  });
});
