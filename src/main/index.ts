/**
 * index.ts - 剪贴板 spike demo 主进程入口
 *
 * 目的：验证核心链路
 *   1. ClipboardMonitor 轮询监听剪贴板变化
 *   2. 面板展示历史
 *   3. 点击条目回写剪贴板；双击条目回写选中内容并发送 Ctrl+V
 *
 * 附加（同步自 KeySense）：
 *   - 窗口贴边 / 定时隐藏 / 鼠标靠边缘唤出（EdgeDetector）
 *   - 全局快捷键 Alt+V 切换显示
 *
 * TS 迁移（2026-10-10，第六批 #2，渐进迁移收尾）：主进程入口——
 *   - electron 解构以结构化最小接口收窄（ipcMain 注册面给 handler 回调
 *     上下文类型，其余 any 与 .js 一致）；本地模块 require 以 typeof import
 *     断言取真实类型；ClipboardMonitor 例外保持 any（其 MonitorStorageLike
 *     与 HistoryStorage 的 StorageItem 结构互斥，断言会误报 storage 注入）
 *   - _readConfig/_writeConfig/_targetHwnd 私有成员被本文件外部直用是既有
 *     债务，以纯结构接口 + as unknown as 显式收口（交叉类型遇 private 同名
 *     成员会整体坍缩为 never——编译实证；运行时零改动）
 *   - createWindow/init 的「创建即用」路径以 ! 断言表达赋值先于访问的
 *     既有顺序不变量（any 赋值不产生窄化）
 *   - 10 处 catch 错误消息按项目惯例收窄为 (err as Error).message
 *   - 启动/托盘/IPC/快捷键/升级链路逻辑零改动
 */

// ==================== TS 类型（第六批 #2，2026-10-10） ====================
/** 通用矩形（Electron Rectangle 结构化视图） */
interface IndexBounds { x: number; y: number; width: number; height: number; }

/** NativeImage 最小面（临时验证截图用，2026-10-14） */
interface IndexNativeImage {
  toPNG: () => Buffer;
  getSize: () => { width: number; height: number };
}

/** WebContents 消费面（index.js 用到的子集） */
interface IndexWebContents {
  send: (channel: string, ...args: unknown[]) => void;
  executeJavaScript: (code: string) => Promise<unknown>;
  /** EdgeDetector 注入合成 mousemove 用（其 EdgeWebContents 契约要求此成员） */
  sendInputEvent: (input: { type: string; x: number; y: number }) => void;
  focus: () => void;
  openDevTools: (options?: { mode?: string }) => void;
  closeDevTools: () => void;
  on: (channel: string, listener: (...args: unknown[]) => void) => void;
  isDestroyed: () => boolean;
  /** 临时验证（2026-10-14 UI 验收）：菜单打开态渲染内容截图 */
  capturePage: (opts?: { x?: number; y?: number }) => Promise<IndexNativeImage>;
}

/**
 * 主窗口消费面（与 edge-detector 的 EdgeMainWindow 结构同构兼容；
 * require('electron') 保持 .js 的 any 语义——new BrowserWindow() 产物可直接赋值）
 */
interface IndexMainWindow {
  isDestroyed: () => boolean;
  getBounds: () => IndexBounds;
  isVisible: () => boolean;
  isMinimized: () => boolean;
  restore: () => void;
  hide: () => void;
  show: () => void;
  showInactive: () => void;
  focus: () => void;
  moveTop: () => void;
  setPosition: (x: number, y: number) => void;
  setBounds: (bounds: IndexBounds) => void;
  setMinimumSize: (minWidth: number, minHeight: number) => void;
  setIgnoreMouseEvents: (ignore: boolean, opts?: { forward?: boolean }) => void;
  isFocused: () => boolean;
  blur: () => void;
  setVisibleOnAllWorkspaces: (visible: boolean, options?: { visibleOnFullScreen?: boolean }) => void;
  setAlwaysOnTop: (flag: boolean, level?: string) => void;
  setSkipTaskbar: (skip: boolean) => void;
  removeMenu: () => void;
  loadFile: (filePath: string) => unknown;
  loadURL: (url: string) => unknown;
  destroy: () => void;
  webContents: IndexWebContents;
  /** 原生 HWND（Z 序回退抓粘贴目标用，win x64 为 8 字节指针 Buffer） */
  getNativeWindowHandle: () => Buffer;
  /** 事件订阅（show 重申 NOACTIVATE / close 拦截，2026-12-01 / 12-11） */
  on: (event: string, listener: (...args: any[]) => void) => void;}

/** 触发条舞台窗口（主窗口面 + 贴边标记动态写入） */
interface IndexTriggerWindow extends IndexMainWindow {
  _edge?: 'left' | 'right';
}

/** 桌宠舞台窗口（P0 spike）：主窗口面 + forward 语义的穿透开关 + getPosition（拖拽/持久化） */
interface MenuWindowWindow {
  isDestroyed: () => boolean;
  hide: () => void;
  close: () => void;
  showInactive: () => void;
  show: () => void;
  focus: () => void;
  isVisible: () => boolean;
  /** 2026-11-16：drag-and-drop 带内重顶，确保盖过桌宠窗 */
  moveTop: () => void;
  setAlwaysOnTop: (flag: boolean, level?: 'screen-saver' | 'drag-and-drop') => void;
  isAlwaysOnTop: () => boolean;
  getBounds: () => { x: number; y: number; width: number; height: number };
  setBounds: (b: { x: number; y: number; width: number; height: number }) => void;
  setPosition: (x: number, y: number) => void;
  setIgnoreMouseEvents: (ignore: boolean, opts?: { forward?: boolean }) => void;
  center: () => void;
  loadFile: (filePath: string) => unknown;
  /** 窗口级事件（blur 失焦隐藏用） */
  on: (event: string, listener: (...args: any[]) => void) => void;
  webContents: {
    send: (channel: string, payload?: unknown) => void;
    /** 主题色换肤（2026-11-19）：注入 CSS 变量到窗口 document 根元素 */
    executeJavaScript: (code: string) => Promise<unknown>;
    /** 首开防竞态：loadFile 异步，isLoading 时挂 did-finish-load 再下发载荷（2026-11-15） */
    isLoading: () => boolean;
    once: (event: string, listener: (...args: any[]) => void) => void;
    /** 2026-11-16 诊断强化：load 生命周期取证 */
    getURL: () => string;
    on: (event: string, listener: (...args: any[]) => void) => void;
    /** 托盘菜单调试模式（2026-11-30）：DevTools 开关 + 存活判定（devtools-closed 事件经 on 订阅） */
    openDevTools: (options?: { mode?: string }) => void;
    closeDevTools: () => void;
    devToolsWebContents?: { isDestroyed(): boolean };
  };
}

interface PetStageWindow {
  isDestroyed: () => boolean;
  hide: () => void;
  showInactive: () => void;
  isVisible: () => boolean;
  moveTop: () => void;
  setAlwaysOnTop: (flag: boolean, level?: 'screen-saver') => void;
  isAlwaysOnTop: () => boolean;
  getNativeWindowHandle: () => Buffer;
  getBounds: () => { x: number; y: number; width: number; height: number };
  setBounds: (bounds: { x: number; y: number; width: number; height: number }) => void;
  getPosition: () => number[];
  setPosition: (x: number, y: number) => void;
  setIgnoreMouseEvents: (ignore: boolean, opts?: { forward?: boolean }) => void;
  loadFile: (filePath: string) => unknown;
  destroy: () => void;
  webContents: IndexWebContents;
}

/** 托盘消费面 */
interface IndexTray {
  setToolTip: (tip: string) => void;
  setContextMenu: (menu: unknown) => void;
  on: (channel: string, listener: (...args: unknown[]) => void) => void;
  isDestroyed: () => boolean;
  destroy: () => void;
  displayBalloon: (options: { title: string; content: string; icon: string; iconType: string }) => void;
  /** 托盘图标屏幕矩形：浮层定位锚点（2026-11-16 透明度浮层） */
  getBounds: () => { x: number; y: number; width: number; height: number };
  /** 主题色热更新时替换图标（2026-11-30） */
  setImage: (image: unknown) => void;
}

/** 标签设置（storage.getTagSettings 返回的结构化视图；TagSettings 本体在 storage.ts 模块作用域） */
interface IndexTagSettings {
  enabled: boolean;
  tags: Record<string, boolean>;
}

/** captureForegroundVerbose 结构化视图（本体在 paste-bridge.ts 模块作用域） */
interface IndexCaptureVerbose {
  hwnd: number;
  pid?: number;
  cls?: string;
  reason?: string;
}

type EdgeDetectorInstance = InstanceType<typeof import('./edge-detector')>;
type ClipboardMonitorInstance = InstanceType<typeof import('./clipboard-monitor')>;
type PasteBridgeInstance = InstanceType<(typeof import('./paste-bridge'))['PasteBridge']>;

/**
 * storage 消费面（公共 API + 本文件直用的私有配置读写）。
 * 注：私有成员不能用交叉类型收口——同名成员在多成分中且其一为 private 时，
 * 整个交集被 TS 降为 never（编译实证）；纯结构接口 + as unknown as 断言。
 * 外部直写 storage 私有方法是既有债务，运行时零改动。
 */
interface IndexStorageApi {
  getMaxHistory: () => number;
  setMaxHistory: (max: number) => void;
  getTagSettings: () => IndexTagSettings;
  setTagSettings: (settings: IndexTagSettings) => void;
  getQuickAccess: () => { image: boolean; link: boolean; file: boolean; pinned: boolean };
  setQuickAccess: (key: 'image' | 'link' | 'file' | 'pinned', value: boolean) => void;
  getPanelUiConfig: () => { showStatsBadge: boolean; showDateGroups: boolean; showTagChips: boolean };
  setPanelUiConfig: (key: 'showStatsBadge' | 'showDateGroups' | 'showTagChips', value: boolean) => void;
  getLastShownVersion: () => string;
  setLastShownVersion: (v: string) => void;
  getAltPassTipShown: () => boolean;
  setAltPassTipShown: () => void;
  getSemanticEnabled: () => boolean;
  setSemanticEnabled: (enabled: boolean) => void;
  getSemanticTagsEnabled: () => boolean;
  setSemanticTagsEnabled: (enabled: boolean) => void;
  getPetPosition: () => { x: number; y: number } | null;
  setPetPosition: (pos: { x: number; y: number }) => void;
  getPetScale: () => number;
  setPetScale: (scale: number) => void;
  isEncryptionAvailable: () => boolean;
  getCustomRules: () => Array<{ id: string; name: string; pattern: string; enabled: boolean; createdAt: number }>;
  setCustomRules: (rules: Array<{ id: string; name: string; pattern: string; enabled: boolean; createdAt: number }>) => void;
  _readConfig: () => Record<string, unknown>;
  _writeConfig: (patch: Record<string, unknown>) => void;
}

/** FocusTracker 消费面（公共 API + _diagCapture 直写的私有字段；收口方式同上） */
interface IndexFocusTrackerApi {
  getHwnd: () => number;
  refresh: () => boolean;
  clear: () => void;
  _targetHwnd: number;
  _trackedAt: number;
}

const { app, BrowserWindow, globalShortcut, ipcMain, Tray, nativeImage, screen, shell, powerMonitor, dialog } = require('electron') as {
  app: any;
  BrowserWindow: any;
  globalShortcut: any;
  /** IPC 注册面：handler 回调经此获得上下文类型（event/负载 any——与 .js 一致） */
  ipcMain: {
    handle: (channel: string, listener: (event: any, ...args: any[]) => unknown) => void;
    on: (channel: string, listener: (event: any, ...args: any[]) => void) => void;
  };
  Tray: any;
  nativeImage: any;
  screen: any;
  shell: any;
  powerMonitor: any;
  dialog: any;
};
// 置顶保活配套（2026-10-14，对照网易云桌宠取证）：禁用 Windows 遮挡计算，防止置顶
// 透明小窗被 Chromium 判「被完全遮挡」后停渲染/降帧（桌宠动画莫名停帧第一嫌疑）。
// 必须先于 app ready 注册；未知 feature 名被 Chromium 静默忽略，无副作用。
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
// macOS（2026-11-22 启动不弹面板回归配套）：本应用是无 Dock 图标的后台工具，
// macOS 会对其施加 App Nap（定时器合流/渲染帧限频）——主面板弹出链依赖隐藏态
// 双 rAF 绘制确认，纳管冻结下 rAF 间歇停摆（实测 9s~146s，正常 0.8s）。
// 显式豁免；Windows/无此 API 的平台静默跳过。
if (process.platform === 'darwin' && typeof (app as any).setAppNapEnabled === 'function') {
  try { (app as any).setAppNapEnabled(false); } catch (_) { /* 老版本 Electron 无此 API */ }
}
// macOS（2026-11-18 实机修复「桌宠白色背景板」根因）：桌面 GPU 路径下 VP9 视频走
// VideoToolbox 硬件解码，macOS 27 + Chromium 120（Electron 28）组合丢失 WebM alpha
// 副通道 → 整帧不透明 → 露出素材白色 RGB 底（狗站在白卡片上）。CPU 软解路径 alpha
// 完好（沙箱无 GPU 取证：76% 全透 + 四角 alpha=0）。桌宠视频全在 petStage 渲染，
// 软解 1-2 路 220px 小视频 CPU 开销可忽略。Windows 无此问题，保持不变。
if (process.platform === 'darwin') {
  app.commandLine.appendSwitch('disable-accelerated-video-decode');
}
// macOS（2026-11-18 白底修复第二轮）：视频软解后桌面仍白卡 → 嫌疑上移到 GPU 合成器：
// Chromium 120 的 GPU 合成路径在 macOS 27 上传视频纹理时丢失 alpha（YUVA→RGBA 纹理
// 转换），软解开关只换解码器不换合成路径。整体 GPU 合成软件化（SwiftShader/Skia 软光
// 栅），本应用为小面板+小视频，性能影响可忽略。Windows 不变。
// 2026-11-20 白底根治第三轮：素材已重编码为真 alpha（绿幕+黑边洪泛抠像，yuva420p
// BlockAdditional），不再依赖 GPU 路径保留 alpha。且 Chromium 软件合成路径同样会丢
// 视频 alpha（disable-gpu 反而引入新白底风险），故回退本开关，保留软解开关。
// if (process.platform === 'darwin') {
//   app.commandLine.appendSwitch('disable-gpu');
// }
// ==================== Windows 控制台编码：强制 UTF-8 ====================
// 根因：Node.js 在 Windows 上对管道（非 TTY）输出默认使用系统 ANSI 代码页
//       （中文 Windows = GBK/CP936），但 Git Bash MINGW64 / Windows Terminal
//       期待 UTF-8 → GBK 字节被 UTF-8 终端解读 = 中文乱码。
//       真实控制台句柄用 WriteConsoleW 无此问题，只有被管道化时才触发。
// 修复：SetConsoleOutputCP(65001) + 管道输出兜底重编码，全部 try/catch 降级。
if (process.platform === 'win32') {
  try {
    const koffi = require('koffi');
    const kernel32 = koffi.load('kernel32.dll');
    const SetConsoleOutputCP = kernel32.func('bool __stdcall SetConsoleOutputCP(uint codePage)');
    SetConsoleOutputCP(65001); // 65001 = UTF-8（仅当本进程持有真实控制台句柄时生效）
  } catch (_) {
    try { require('child_process').spawnSync('chcp', ['65001'], { stdio: 'ignore', windowsHide: true, shell: true }); } catch (__) {}
  }
  // 兜底：Git Bash / 管道场景下 stdout 不是真实控制台（isTTY=false），
  // SetConsoleOutputCP 不影响它。此时 Node.js 仍用 GBK 编码写字符串
  // （Node 内部按 GetConsoleOutputCP 选编码）→ 拦截 write 强制 UTF-8 Buffer。
  // 真实控制台 TTY 场景（cmd.exe / PowerShell + Windows Terminal）不加 wrapper——
  // Node 用 WriteConsoleW 处理 UTF-16 字符串，wrapper 会把它搞成 Buffer。
  if (!process.stdout.isTTY) {
    const _origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: any, ...rest: any[]): any => {
      if (typeof chunk === 'string') chunk = Buffer.from(chunk, 'utf8');
      return _origWrite(chunk, ...rest);
    }) as typeof process.stdout.write;
  }
  if (!process.stderr.isTTY) {
    const _origWriteErr = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: any, ...rest: any[]): any => {
      if (typeof chunk === 'string') chunk = Buffer.from(chunk, 'utf8');
      return _origWriteErr(chunk, ...rest);
    }) as typeof process.stderr.write;
  }
}

const fs = require('fs');
const path = require('path');
const { fileURLToPath } = require('url');
// ClipboardMonitor 保持 .js require 的 any 语义：其 MonitorStorageLike 与 HistoryStorage 的
// StorageItem 在 links/tags 可空性与 files 形状上结构互斥（运行时 JSON 序列化天然兼容），
// typeof import 断言会误报下方 storage 注入——条目模型统一属后续专项，本批不扩散。
const ClipboardMonitor = require('./clipboard-monitor');
const EdgeDetector = require('./edge-detector') as typeof import('./edge-detector');
const HistoryStorage = require('./storage') as typeof import('./storage');
const { PasteBridge } = require('./paste-bridge') as typeof import('./paste-bridge');
const { buildTriggerScript, DRAWER } = require('./trigger-anim') as typeof import('./trigger-anim');
const { FocusTracker } = require('./focus-tracker') as typeof import('./focus-tracker');
const updater = require('./updater') as typeof import('./updater');
const skillsService = require('./skills-service') as typeof import('./skills-service');
const { semanticEngine } = require('./semantic-engine') as typeof import('./semantic-engine');
// 习惯常用面板纯函数（2026-12-16）：语义聚类（IIFE 模块 require 直取）
const Cluster = require('../common/cluster-utils') as {
  clusterByVector: <T extends { id: string; vector?: number[] | null }>(items: T[], threshold?: number) => Array<{ repId: string; memberIds: string[]; size: number }>;
  DEFAULT_SIM_THRESHOLD: number;
};
const { WINDOW_WIDTH, WINDOW_HEIGHT } = require('./window-dims') as typeof import('./window-dims');
const crashDump = require('./crash-dump') as typeof import('./crash-dump');
const { normalizeScale, normalizeHideMode, buildPetStageBounds, clampPetPosition, computePetIgnore, computePetHit, isInPetShowGrace, computeCtxPullBack, shouldShowPetTrayItems, isDebugMenuAllowed } = require('./pet-manager') as typeof import('./pet-manager');
const { normalizeHex, deriveTheme, themeInjectScript, THEME_PRESETS } = require('./theme') as typeof import('./theme');
// 主题色定时自动切换（2026-11-30）：配置净化 + 取色 + 调度器均为纯逻辑，无 Electron 依赖
const { normalizeAutoConfig, pickNextColor, AUTO_SCHEMES, INTERVAL_PRESETS, ThemeAutoScheduler } = require('./theme-auto') as typeof import('./theme-auto');
const { DEFAULT_BACKGROUND_PATTERN, normalizeBackgroundPattern, updateBackgroundPattern } = require('./background-pattern') as typeof import('./background-pattern');
const { DEFAULT_ACCENT: TRAY_ICON_DEFAULT_ACCENT, renderTrayIconPng } = require('./tray-icon') as typeof import('./tray-icon');
const StatsModule = require('./stats') as typeof import('./stats');
// 文件预览纯函数（2026-11-30 图片放大与文件预览）：分类/读取/格式化直测缝
const fp = require('./file-preview') as typeof import('./file-preview');
// 待办手动添加与到期提醒（2026-12-07 REQ-待办手动添加与到期提醒）：纯逻辑（零 electron 依赖）与提醒窗
// 生命周期（electron 经参数注入）分属两个模块，均可被 node:test 直测；接线方法集中在 pushHistory 之后
const { scanDueReminders, effectiveReminderAt, isSensitiveTodo, truncateNotifyTitle, normalizeManualTodo } = require('./todo-reminder') as typeof import('./todo-reminder');
const { createTodoNotifyWindow } = require('./todo-notify-window') as typeof import('./todo-notify-window');
type TodoNotifyHandle = ReturnType<typeof import('./todo-notify-window')['createTodoNotifyWindow']>;
type ReminderTodoView = import('./todo-reminder').ReminderTodoView;
/** 待办到期扫描间隔（spec C1：主进程每 5s 扫描） */
const TODO_REMINDER_SCAN_MS = 5000;
/**
 * 提醒窗空闲预热延时（编排裁定 2026-12-07：懒建 + 启动后预热）：须早于首次扫描（init 后 5s），
 * 让页面与主题在首条提醒前就绪（首条提醒即时出现），又不拖慢开机首秒。
 */
const TODO_NOTIFY_WARMUP_MS = 3000;
/** todo:create 返回形态（spec §5.2） */
type TodoCreateResult = { ok: boolean; id?: string; error?: string };

// ==================== 修饰键键态探针（2026-10-13，Alt 按住穿透） ====================
// 面板 WS_EX_NOACTIVATE 不夺焦：用户按 Alt 时系统焦点在目标应用，渲染层收不到
// keydown/keyup（GetKeyState 也只反映本线程队列）——必须 GetAsyncKeyState 全局态。
// koffi 惰性绑定：首次探针调用才 require；绑定失败/非 win32 恒 false = 功能自动禁用。
// VK_MENU(0x12) = Alt：左右 Alt 共享同一虚键码，一次查询覆盖两键。
const VK_MENU = 0x12;
/** 托盘调试项 label（2026-12-02 批次三 M5）：DevTools 被直接关窗复位后，按 label 向浮窗
 *  推送 tray-menu:state-patch 纠正勾选态，须与 _trayTemplate 里对应调试项一字不差。
 *  监听处不把调试项名写成带引号的 label 字面量：既有守卫（debug-modes-split / tray-design-fixes）
 *  按「label: + 带引号调试项名」定位托盘模板项，createWindow 位于模板之前，补丁行会抢走
 *  首个命中。本注释同样不得出现该字面量形态（matchAll 会连注释一起数）。 */
const TRAY_DEBUG_LABEL_MAIN_PANEL = '调试模式（主面板 DevTools）';
const TRAY_DEBUG_LABEL_PET = '调试模式（桌宠 DevTools）';
let _modUser32: { GetAsyncKeyState: (vk: number) => number } | null = null;
let _modBindLogged = false; // 一次性诊断：绑定失败静默 = 整条链路死掉且无提示
let _lastRawMod: boolean | null = null; // 原始键态变化检测（仅在变化拍落盘，不刷屏）

/** 取证日志（§5-③）：console 在打包版/窗口隐藏期不可见，落盘 userData 逐站编号 */
function _modDiag(line: string): void {
  try {
    const fs = require('fs');
    const path = require('path');
    const { app } = require('electron') as { app?: { getPath: (p: string) => string } };
    if (!app) return;
    const file = path.join(app.getPath('userData'), 'modifier-passthrough-diag.log');
    fs.appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
  } catch (err) { /* 诊断失败不影响功能 */ }
}

function _isAltPhysicallyDown(): boolean {
  if (process.platform === 'darwin') return _isMacOptionDown();
  if (process.platform !== 'win32') return false;
  try {
    if (!_modUser32) {
      const koffi = require('koffi');
      const user32 = koffi.load('user32.dll');
      _modUser32 = {
        GetAsyncKeyState: user32.func('int16 __stdcall GetAsyncKeyState(int nVirtKey)'),
      };
      console.log('[AltPass] user32 探针绑定成功（GetAsyncKeyState/VK_MENU）');
      _modDiag('[S1] koffi user32 绑定成功（VK_MENU/Alt）');
    }
    // int16 → 无符号 → 最高位 = 物理按下（paste-bridge 同款判定位）
    const raw = _modUser32.GetAsyncKeyState(VK_MENU) & 0xffff;
    const down = (raw & 0x8000) !== 0;
    if (down !== _lastRawMod) {
      _lastRawMod = down;
      _modDiag(`[S2] GetAsyncKeyState 原始值变化 → down=${down} (raw=0x${raw.toString(16)})`);
    }
    return down;
  } catch (err) {
    if (!_modBindLogged) {
      _modBindLogged = true;
      console.log('[AltPass] 探针绑定失败，穿透禁用:', err);
      _modDiag(`[S1] 绑定失败: ${(err as Error).message}`);
    }
    return false;
  }
}
// macOS：CGEventSourceFlagsState 读取 Option 物理键态（读取不需要辅助功能授权）
let _modMacFlags: (() => number) | null = null;
let _modMacBindLogged = false;
function _isMacOptionDown(): boolean {
  try {
    if (!_modMacFlags) {
      const koffi = require('koffi');
      const cg = koffi.load('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics');
      const fn = cg.func('uint64 CGEventSourceFlagsState(int32 stateID)') as (state: number) => number;
      _modMacFlags = () => fn(0);
      console.log('[AltPass] macOS CGEventSourceFlagsState 绑定成功（Option 键态）');
      _modDiag('[S1] macOS CGEventSourceFlagsState 绑定成功');
    }
    // kCGEventFlagMaskAlternate = 0x00080000（左/右 Option 同位）
    const down = (_modMacFlags() & 0x00080000) !== 0;
    if (down !== _lastRawMod) {
      _lastRawMod = down;
      _modDiag(`[S2] CGEventSourceFlagsState 变化 → down=${down}`);
    }
    return down;
  } catch (err) {
    if (!_modMacBindLogged) {
      _modMacBindLogged = true;
      console.log('[AltPass] macOS 键态探针绑定失败，穿透禁用:', (err as Error).message);
      _modDiag(`[S1] macOS 绑定失败: ${(err as Error).message}`);
    }
    return false;
  }
}

/**
 * FFI 绑定自检（2026-12-01 双击粘贴三轮失效根因）：
 * koffi 原生模块 @koromix/koffi-win32-x64/win32_x64/koffi.node 是 optionalDependency，
 * npm ci --omit=optional / 半途中断的 npm install / 误跑架构清理脚本都会让它缺失。
 * 缺失时所有 FFI 能力（NOACTIVATE 点击不夺焦 / 前台目标捕获 / pasteTo 注入）
 * 全部静默降级：面板点击照常抢焦、双击永远 not-bound，而 console.warn 在打包版
 * 不可见——三轮修复都把时间花在"焦点切换"上，真凶是这行 require 失败。
 * 这里在启动阶段主动探测并把结论写到 _modDiag（用户可取证的持久化通道），
 * 同时在 dev 模式弹一次对话框，避免再次静默数日。
 * @returns true=可用；false=缺失或加载失败
 */
function _diagnoseFfiBinding(): boolean {
  if (process.platform !== 'win32') return true; // mac 走 CGEvent，单独有 AX 探测
  try {
    const koffi = require('koffi');
    const user32 = koffi.load('user32.dll');
    // 真正触发函数绑定（load 本身不加载 .node 之外的内容；func 才解析符号）
    user32.func('intptr_t __stdcall GetForegroundWindow()');
    _modDiag('[FFI] koffi/user32 绑定正常（NOACTIVATE + 目标捕获 + Ctrl+V 注入全部可用）');
    return true;
  } catch (err) {
    const msg = (err as Error).message;
    _modDiag('[FFI] ❌ koffi/user32 绑定失败：' + msg);
    _modDiag('[FFI] 影响：NOACTIVATE 不生效（点击夺焦）、前台目标捕获=0、pasteTo=not-bound');
    _modDiag('[FFI] 修复：npm rebuild koffi 或 npm install 后重启（检查 node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node）');
    console.error('[FFI] koffi 原生绑定缺失，双击粘贴/点击不夺焦全部失效：', msg);
    return false;
  }
}

// 尽早启动 Crashpad：覆盖主/渲染/GPU/native 崩溃，本地 .dmp 不上传（先于 app ready）
crashDump.startCrashReporter();

// 启动取证（2026-11-22）：进程一进入 main 就落盘一行。出现「拿锁后零日志」的
// 僵尸实例（11:18 实锤：NSApplication 注册后 JS 未推进 whenReady）时，有此行
// = JS 顶层跑过、卡点在 whenReady/init 内（看后续阶段标记）；无此行 = 原生
// 初始化即挂（对照 .ips 崩溃报告）。
_modDiag('[Boot] main 进程进入（pid=' + process.pid + ' ppid=' + process.ppid
  + ' platform=' + process.platform + '）');

class ClipboardSpikeApp {
  mainWindow: IndexMainWindow | null;
  triggerWindow: IndexTriggerWindow | null = null; // .js 构造器不初始化（undefined）；null 同 falsy 语义
  tray: IndexTray | null;
  storage: IndexStorageApi;
  monitor: ClipboardMonitorInstance;
  pasteBridge: PasteBridgeInstance | null = null;   // init() 创建（.js 为 undefined，null 同 falsy 语义）
  focusTracker: IndexFocusTrackerApi | null = null; // 同上
  edgeDetector: EdgeDetectorInstance | null;
  /** macOS 辅助功能引导只弹一次（避免连点重复弹窗） */
  _accessibilityPrompted = false;
  // 桌宠（P0 spike，2026-10-13）：舞台窗口与模式状态（_applyHideMode 驱动，PRD-桌宠系统 V0.2）
  petStage: PetStageWindow | null = null;
  _petModeOn: boolean = false;
  _petPaintReady: boolean = false; // 渲染层双 rAF 首帧确认（paint-verified show，09-17 模式继承）
  _petShowFallback: ReturnType<typeof setTimeout> | null = null; // 确认链异常兑底直显定时器
  _petDragOffset: { dx: number; dy: number } | null = null;
  _petAltActive: boolean = false;
  _petLastIgnoreApplied: boolean | null = null;
  /** 宠物本体矩形（渲染层上报，窗口相对 DIP；2026-10-23 命中穿透 v2） */
  _petBodyRect: { x: number; y: number; w: number; h: number } | null = null;
  _petHitPollId: ReturnType<typeof setInterval> | null = null;   // Alt 穿透态（edge-detector 边沿回调写入）
  _petCursorOnModel: boolean = false; // 最近一次轮廓命中上报（未命中前默认 false = 忽略鼠标）
  /** 桌宠显示时刻（Date.now，2026-11-19 二次修复）：show 后 ~900ms 宽限期强制整窗交互，
   *  防「显示后鼠标从别处移入时首次 mousedown 落在穿透窗被吞」。0 = 无宽限期。 */
  _petShownAt: number = 0;
  _petShowGraceMs: number = 900;
  _petGraceWasActive: boolean = false; // 上一 tick 是否处于显示宽限期（检测结束边沿用）
  _petScale: number = 1;            // 桌宠缩放系数（2026-10-14 大小可调：滚轮/托盘，持久化）
  _petCtxSaved: { x: number; y: number; width: number; height: number } | null = null; // 右键菜单扩窗前的舞台 bounds
  _trayScaleNearest: number = -1; // 托盘单选态最近档位缓存（滚轮步进防托盘闪烁，2026-11-04）
  _orphanNudgeAt: number = 0; // orphan-up nudge 冷却锚（2026-11-05：菜单会话连环触发限频）
  _petStageCreatedOnce: boolean = false; // 舞台是否曾创建（区分启动首次 vs 运行期切 pet，2026-11-04 Bug1）
  statsStore: InstanceType<typeof StatsModule.StatsStore> | null = null; // 统计与等级模块（2026-11-05 spec）
  /** 主面板 DevTools 调试开关（2026-12-01 拆分）：独立 config 键 mainPanelDebugMode，
   *  不再与桌宠共用（旧实现共用一个 _petDebugMode，勾一个另一个跟着变）。
   *  start:dev 下勾选即启动时自动弹，取消即关；勾选后托盘菜单保持打开。 */
  _mainPanelDebugMode: boolean = false;
  /** 桌宠 DevTools 调试开关（2026-12-01 起只管桌宠，config 键 petDebugMode）。 */
  _petDebugMode: boolean = false;
  /** 托盘菜单调试模式（2026-11-30 小M）：独立 config 键 trayMenuDebugMode。
   *  2026-12-01 起恢复跨重启：窗口懒创建，加载完成后按勾选态自动弹 DevTools。 */
  _trayMenuDebugMode: boolean = false;
  /** 检查更新窗口调试模式（2026-12-02）：独立 config 键 updateWindowDebugMode。
   *  懒创建窗口，加载完成后按勾选态自动弹 DevTools；与其余三处调试开关互不串用。 */
  _updateWindowDebugMode: boolean = false;
  /** 主面板是否保持「点击不夺焦」常态（2026-12-01 双击粘贴二次修复）。
   *  NOACTIVATE 样式可能被 show()/showInactive() 重置（桌宠早有同款 topmost 丢失），
   *  故在窗口 'show' 事件里按本标志重申；搜索输入时临时置 false 允许聚焦。 */
  _mainPanelKeepNoActivate: boolean = true;
  /** 应用正在退出（2026-12-11 关窗恢复修复）：before-quit 置位。
   *  close 拦截器据此区分「用户/系统关窗」与「退出应用」——前者改隐藏保活，
   *  后者放行销毁，避免托盘应用退出时被 close 拦截挂住。 */
  _isQuitting: boolean = false;
  disposeQuickActions?: () => void;
  /** 前台窗口跟踪轮询（2026-12-01 四修·切窗场景）：面板常显时 tracked 原先只在
   *  唤出瞬间抓一次，用户切到别的程序后再双击仍粘旧目标。每 200ms 抓一次真实
   *  前台（非自身/非瞬态/可见），命中即刷新 tracked；面板自身被过滤不覆盖。 */
  _fgTrackPollId: ReturnType<typeof setInterval> | null = null;
  /** 点击桌宠是否同时唤出主面板（2026-11-13 动作/窗口解耦开关）。
   *  缺省 false：单击桌宠只播反应动作，不弹主面板窗口。显式入口（Alt+V / 托盘 /
   *  贴边热区 / 右键「显示面板」）不受此开关影响；托盘可重新勾选恢复旧行为。 */
  _petClickSummon: boolean = false;
  _petCtxOpen: boolean = false;            // 右键菜单打开中（全窗可交互，渲染层 mouseleave 关闭）
  _petCtxPollId: ReturnType<typeof setInterval> | null = null;
  menuWindow: MenuWindowWindow | null = null; // 互动二级菜单独立窗（2026-11-15 L3 pet-menu-window，懒创建）
  trayMenuWindow: MenuWindowWindow | null = null; // 统一托盘菜单浮窗（2026-11-16，懒创建单例，含透明度滑块）
  /** 托盘浮窗 z-order 保活定时器（2026-11-30）：仅 show→hide 会话期持有 */
  _trayMenuTopKeepId: ReturnType<typeof setInterval> | null = null;
  /** 贴边条 z-order 保活定时器（2026-12-01）：触发条可见期持有，防被其他程序盖住 */
  _triggerTopKeepId: ReturnType<typeof setInterval> | null = null;
  /** 隐藏期拒绝陈旧显示请求（2026-11-30「Esc 关窗后又弹出」）：
   *  hide 置位、下一次显式 _showTrayMenu() 清零；在途 measured 无法把窗复活。 */
  _trayMenuShowSuppressed: boolean = false;
  /** 取色器期间 blur 让位（2026-12-02 批次三 M6 / P-3）：渲染层打开系统取色器前发
   *  tray-menu:hold-blur=true——取色器夺焦触发的 blur 不收起菜单（否则 <input type=color>
   *  的宿主窗口消失，取色结果无处落脚）；取色器关闭后发 false 恢复「失焦即收」。
   *  显式重开 / 浮窗隐藏 / 关窗一律复位，另有 120s 兜底定时器防释放消息丢失。 */
  _trayMenuHoldBlur: boolean = false;
  _trayMenuHoldBlurTimer: ReturnType<typeof setTimeout> | null = null; // 120s 兜底：到点自动清位
  skillsWindow: MenuWindowWindow | null = null; // 形象工坊：Skills 预览 + 多平台导入浮窗（2026-11-18，懒创建单例）
  updateWindow: MenuWindowWindow | null = null; // 检查更新独立窗（2026-12-01，懒创建单例；下载进度实时展示）
  /** 待办到期提醒窗句柄（2026-12-07 待办手动添加与到期提醒）：_initTodoReminder 创建；提醒模块任何异常只落诊断，不影响启动 */
  _todoNotify: TodoNotifyHandle | null = null;
  /** 待办到期扫描定时器（5s；2026-12-07）：init 启动，before-quit 经 _disposeTodoReminder 释放 */
  _todoReminderTimer: ReturnType<typeof setInterval> | null = null;
  /** 提醒窗空闲预热定时器（3s；2026-12-07）：init 启动并 unref，before-quit 经 _disposeTodoReminder 释放 */
  _todoNotifyWarmupTimer: ReturnType<typeof setTimeout> | null = null;
  _menuShownAt: number = 0;
  _menuWinPollId: ReturnType<typeof setInterval> | null = null; // 菜单窗出界关闭轮询（2026-11-16 主进程接管）
  _menuWinReveal: (() => void) | null = null; // 菜单窗显示回调（loadFile promise / did-finish-load 双路触发）
  /** v14.3：猫心相对桌宠窗左上角的局部偏移，拖拽时据此换算新猫心 → 菜单跟随重排。 */
  _menuCatOffsetInPet: { x: number; y: number } | null = null;
  /** v14.3：拖拽期间的菜单跟随节流时间戳（30Hz，与桌宠 drag-move 同频）。 */
  _menuReflowAt: number = 0;
  _petCtxHold: boolean = false; // 临时验证用：true 时失焦轮询暂停
  _altRescueId: ReturnType<typeof setInterval> | null = null; // Alt 残留自愈轮询（2026-10-15）
  /** 主题色定时自动切换调度器（2026-11-30）：init() 创建，before-quit 释放 */
  themeAutoScheduler: InstanceType<typeof ThemeAutoScheduler> | null = null;
  _petCtxDir: { dirH: 'l' | 'r'; dirV: 'u' | 'd' } = { dirH: 'l', dirV: 'u' }; // 菜单打开期间的固定边方向（2026-10-15）

  constructor() {
    this.mainWindow = null;
    this.tray = null;
    // 配置读写私有方法被本文件直用为既有债务，结构接口 + 断言收口（运行时零改动）
    this.storage = new HistoryStorage() as unknown as IndexStorageApi;
    this.monitor = new ClipboardMonitor({
      intervalMs: 600,
      maxHistory: this.storage.getMaxHistory(),
      storage: this.storage,
      // 自动打标签设置注入（2026-09-09）：识别时 disabled 类直接跳过
      tagOptions: this.storage.getTagSettings(),
    });
    // 自定义标签规则注入（标签体系二期，2026-10-11）
    this.monitor.setCustomRules(this.storage.getCustomRules());
    // 语义底座三层开关（2026-12-02 托盘优化）：
    //   setEnabled  = AI 智能识别总开关（引擎启停 + Todo 打分）
    //   semanticTagsEnabled = AI 语义标签开关（只控语义标签，引擎照跑）
    //   tagSettings = 自动打标签总开关/单项（规则 + 语义标签共用）
    semanticEngine.setEnabled(this.storage.getSemanticEnabled());
    semanticEngine.setTagOptions(this._semanticTagOptions());
    this.edgeDetector = null;
  }

  createWindow() {
    // （TS 迁移注）原此处解构 workAreaSize 的 width/height 已是死代码（仅注释引用），
    // noUnusedLocals 下移除；窗口尺寸恒用 WINDOW_WIDTH/WINDOW_HEIGHT 常量
    const windowWidth = WINDOW_WIDTH; // 黄金比例常量（window-dims，340×550 ≈ φ）

    this.mainWindow = new BrowserWindow({
      width: windowWidth,
      height: WINDOW_HEIGHT,
      // x: width - windowWidth,
      // y: 0,
      frame: false,          // 无边框（配合边缘吸附）
      alwaysOnTop: true,
      resizable: true,
      skipTaskbar: true,
      // 透明窗口：渲染层 #app 自带圆角背景（--bg），原生层不绘制任何背景。
      // 否则滑出动画时 CSS transform 把 #app 移走，原生白底残留在原地直到 hide()。
      // 注意：backgroundColor 只接受 hex（Electron 会忽略 'transparent' 字符串），
      // 全透必须配合 transparent: true。
      transparent: true,
      backgroundColor: '#00000000',
      // 先不抢占启动时的前台窗口；由 EdgeDetector.showInactive() 显示。
      show: false,
      // 2026-09-10 焦点模型回切：改回标准可聚焦窗口——实机三轮验证不夺焦模型
      //（NOACTIVATE + setFocusable 按需切换）与搜索键盘交互根本冲突：Ctrl+F/
      // 打字/输入法全部不可达。粘贴不受影响：PasteBridge 在面板显示前记录原
      // 前台窗口，双击时原子恢复+注入（2026-09-02 恢复路径保留并回归验证）；
      // 边缘自动显示仍走 showInactive 不抢焦点。
      // focusable: false,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        // 弹出时序依赖隐藏态 rAF：EdgeDetector._showWindow 先让渲染层
        // prepare（双 rAF 绘制确认）再 showInactive。默认节流会冻结隐藏
        // 窗口的 rAF，确认链只能走兜底定时器，首帧就绪无法保证。
        backgroundThrottling: false,
        preload: path.join(__dirname, '../renderer/preload.js'),
      },
    });

    this.mainWindow!.loadFile(path.join(__dirname, '../renderer/index.html'));
    // 主面板 DevTools 启动自动弹（2026-12-01 三状态拆分）：仅 start:dev + config.mainPanelDebugMode=true。
    // 与桌宠 did-finish-load 同口径（_debugAllowed 双门槛）；独立于 petDebugMode，勾哪个弹哪个。
    this.mainWindow!.webContents.on('did-finish-load', () => {
      if (!this._debugAllowed() || !this._mainPanelDebugMode) return;
      const mw = this.mainWindow;
      if (!mw || mw.isDestroyed()) return;
      try { mw.webContents.openDevTools({ mode: 'detach' }); _modDiag('[MainPanel] DevTools opened (config)'); } catch (_) { }
    });
    // DevTools 被直接关窗（2026-12-02 批次三 M5，写法对齐托盘菜单窗/更新窗口的 devtools-closed）：
    // 此前只有托盘菜单窗与更新窗口监听，主面板 DevTools 被用户直接关掉（或 F12 关）后
    // _mainPanelDebugMode 不复位——托盘里仍显示勾选，再点一次只是把标志落回 false，要点两次
    // 才重开。复位标志 + 落盘 false + 诊断日志；不隐藏任何窗口。经托盘取消勾选触发的关闭
    // 走到这里时标志已是 false，不重复落盘/不重复推送。托盘浮窗若开着，同步纠正勾选态（P-2）。
    this.mainWindow!.webContents.on('devtools-closed', () => {
      if (this._mainPanelDebugMode) {
        this._mainPanelDebugMode = false;
        try { this.storage._writeConfig({ mainPanelDebugMode: false }); } catch (_) { }
        _modDiag('[MainPanel] DevTools closed directly; debug toggle reset');
        this._patchTrayMenuState([{ label: TRAY_DEBUG_LABEL_MAIN_PANEL, checked: false }]);
      }
    });
    // macOS：跨 Space 常驻 + 浮动层级置顶（全屏应用之上仍可唤出；不占 Dock/Cmd+Tab）
    if (process.platform === 'darwin') {
      this.mainWindow!.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      this.mainWindow!.setAlwaysOnTop(true, 'floating');
    } else if (process.platform === 'win32') {
      // Windows：升到 screen-saver 级别（HWND_TOPMOST + WS_EX_TOOLWINDOW）——
      // 默认 alwaysOnTop: true 只有 normal 级别，会被全屏应用/系统弹窗/其他
      // screen-saver 级窗口挤到后面。主窗口已有 skipTaskbar:true，WS_EX_TOOLWINDOW
      // 的"不占 Alt+Tab"副作用与既定语义一致，零额外代价。
      // 桌宠窗口（pet-manager）早已用此级别，主面板和桌宠保持一致的置顶强度。
      try { this.mainWindow!.setAlwaysOnTop(true, 'screen-saver'); } catch (_) { /* 降级：保留构造器 alwaysOnTop: true */ }
    }
    // 2026-12-01 双击粘贴根因修复：主面板常态 WS_EX_NOACTIVATE，鼠标点击列表
    // 不再把 Windows 前台从目标窗口（如 WorkBuddy 输入框）抢到面板自身。
    // 早前的「焦点模型回切」是为保 Ctrl+F/输入法可达，但代价是第一次点击就
    // 夺焦 → 双击时目标已失焦、注入的 Ctrl+V 落空。现在改为按需切换：
    // 常态 NOACTIVATE（点击不夺焦），只有 focus-search（搜索输入）才临时
    // 移除样式允许聚焦，blur-search / 面板隐藏后恢复。
    this._applyNoActivate(this.mainWindow!);
    // 每次 show 后重申 NOACTIVATE（2026-12-01 二次修复）：Electron/Windows 的
    // hide→show 周期可能重置 EXSTYLE（桌宠 topmost 丢失同款），不重申则第一次
    // 点击列表又会激活面板、抢走 WorkBuddy 输入框焦点。搜索态由标志豁免。
    this.mainWindow!.on('show', () => {
      if (this._mainPanelKeepNoActivate && this.mainWindow && !this.mainWindow.isDestroyed()) {
        this._applyNoActivate(this.mainWindow!);
      }
      // 2026-12-11 关窗恢复修复：skipTaskbar 同样会在 hide→show / 样式写入
      // 周期丢失（与 NOACTIVATE 同类）。偶发丢失时 Windows 会给主面板生成
      // 任务栏按钮，用户从任务栏关窗即销毁 mainWindow，之后再无唤出路径。
      // 与 NOACTIVATE 一致在 show 后重申，幂等且不改焦点。
      if (process.platform === 'win32' && this.mainWindow && !this.mainWindow.isDestroyed()) {
        try { this.mainWindow.setSkipTaskbar(true); } catch (_) { /* 平台不支持则忽略 */ }
      }
    });

    // 2026-12-11 关窗恢复修复：托盘应用的「关闭窗口」入口不能销毁主窗口。
    // 旧实现无 close 拦截：任务栏按钮偶发出现后用户关窗 → mainWindow.isDestroyed()
    // 恒 true，edge-detector 所有唤出路径早退，进程靠托盘驻留但面板永不再现。
    // 非退出态改为「复位状态 + 隐藏」，退出态（before-quit 置位）原样放行。
    this.mainWindow!.on('close', (e: { preventDefault: () => void }) => {
      if (this._isQuitting) return;
      e.preventDefault();
      if (this.edgeDetector) {
        this.edgeDetector.notifyExternalHide(); // 作废在途 show/hide 链 + 复位 isWindowVisible
      }
      const mw = this.mainWindow;
      if (mw && !mw.isDestroyed()) {
        if (mw.isVisible()) mw.hide();
      }
    });

    // 独立的边缘触发条窗口。Windows: 30px 抽屉舞台（2026-12-01 规范定稿，原 24px，
    // = 可见条 12 + 抽屉行程 18）；macOS(2026-11-11 原生化):
    // 26px 舞台(胶囊 18 + 边距/光晕余量),样式/脚本/窗口参数按平台分支。
    const isMacBar = process.platform === 'darwin';
    const MAC_STAGE_WIDTH = 26; // 胶囊 18 + 边距 4 + 悬停退让 2 + 光晕余量 2
    this.triggerWindow = new BrowserWindow({
      // V1.0.4 抽屉舞台（2026-09-17 动画卡顿+闪烁优化）：物理窗口固定 30px
      // = DRAWER.restWidth(12) + DRAWER.travel(18)，动画全程零 resize——
      // transparent 窗口 setBounds 触发 DWM 表面重分配，是实机「弹出动画
      // 卡顿 + 闪烁一次」的根因。多余 18px 点击穿透（见下方 setIgnoreMouseEvents）。
      // 2026-12-01 规范定稿：restWidth 6→12（16 过大回退），travel 18 不变；高度由
      // _finishHideAnimation 每次 setBounds 覆盖（Windows/macOS 均 56），此处
      // 构造期 56 即最终值。
      width: isMacBar ? MAC_STAGE_WIDTH : DRAWER.restWidth + DRAWER.travel,
      height: 56,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      alwaysOnTop: true,
      resizable: false,
      skipTaskbar: true,
      show: false,
      // macOS（2026-11-11 实机修复「小白框」）：focusable:false 在 darwin 走
      // NSPanel 路径，透明舞台在 NSPanel 上渲染白底。改普通窗口：showInactive
      // 不夺焦 + setIgnoreMouseEvents(true) 点击穿透，行为等价；显式关阴影
      // 与系统圆角。Windows 保持 focusable:false 不变（抽屉舞台焦点模型）。
      focusable: !isMacBar,
      ...(isMacBar ? { hasShadow: false, roundedCorners: false } : {}),
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
      },
    });
    // 贴边条平台化样式与脚本（2026-11-11 mac 原生化）：mac 走低饱和半透明把手 +
    // 呼吸脉冲；Windows 保留原渐变辉光条与真抽屉动画（buildTriggerScript 原样消费）。
    // 注入字符串约束同 trigger-anim：不得含反引号 / ${（宿主为模板字面量）。
    const barCss = isMacBar
      ? `/* macOS 原生克制风（2026-11-11）：低饱和半透明把手，热区 hover 点亮加宽；
   新内容动画走呼吸脉冲（见脚本覆盖段），真抽屉视觉元素隐藏。 */
#cavity, #bead { display:none; }
#bar { position:fixed; top:6px; bottom:6px; right:4px; left:auto; width:18px; border-radius:9px; background:rgba(255,255,255,.55); box-shadow:0 1px 4px rgba(0,0,0,.12), inset 0 0 0 .5px rgba(255,255,255,.6); opacity:.18; display:flex; align-items:center; justify-content:center; transform-origin:right center; transition:opacity .25s ease, transform .25s ease, box-shadow .25s ease, background .25s ease; will-change:opacity, transform; }
#bar::after { content:'›'; font-size:15px; font-weight:600; color:rgba(60,60,67,.45); margin-right:1px; transition:color .22s ease, transform .22s ease; }
#bar.left::after { content:'‹'; margin-right:0; margin-left:1px; }
#bar.right { left:auto; right:4px; }
#bar.left { right:auto; left:4px; }
#bar.hover { opacity:1; background:rgba(255,255,255,.9); transform:translateX(-2px); box-shadow:0 2px 8px rgba(0,0,0,.16), inset 0 0 0 .5px rgba(255,255,255,.8); }
#bar.hover::after { color:color-mix(in srgb, var(--accent,#6c5ce7) 90%, transparent); transform:translateX(-1px); }
@keyframes clipSenseBarPulse { 0% { opacity:.18; } 16% { opacity:1; background:rgba(255,255,255,.9); box-shadow:0 0 0 2px color-mix(in srgb, var(--accent,#6c5ce7) 35%, transparent), 0 2px 10px color-mix(in srgb, var(--accent,#6c5ce7) 25%, transparent); } 50% { opacity:.9; box-shadow:0 0 0 1.5px color-mix(in srgb, var(--accent,#6c5ce7) 22%, transparent), 0 2px 8px color-mix(in srgb, var(--accent,#6c5ce7) 15%, transparent); } 100% { opacity:.18; } }
#bar.pulse { animation:clipSenseBarPulse 1.1s ease; }
@keyframes clipSenseChevPulse { 0%,100% { transform:translateX(0); color:rgba(60,60,67,.45); } 16% { transform:translateX(-4px); color:color-mix(in srgb, var(--accent,#6c5ce7) 95%, transparent); } 50% { transform:translateX(-1px); color:color-mix(in srgb, var(--accent,#6c5ce7) 70%, transparent); } }
#bar.pulse::after { animation:clipSenseChevPulse 1.1s ease; }`
      : `#bar { position:fixed; top:0; bottom:0; left:0; width:12px; background:linear-gradient(180deg,var(--accent-hover,#a29bfe),var(--accent,#6c5ce7)); border-radius:0 6px 6px 0; box-shadow:0 0 8px color-mix(in srgb, var(--accent,#6c5ce7) 80%, transparent); }
#bar.right { left:auto; right:0; border-radius:6px 0 0 6px; transform-origin:right center; }
#bar.left { left:0; border-radius:0 6px 6px 0; transform-origin:left center; }`;
    const barScriptOverride = isMacBar
      ? `/* macOS 原生化覆盖：新内容到达 = 呼吸亮起（替代真抽屉动画）+ 热区 hover 反馈。
   协议不变：__clipSenseBarPulse() 无参、__clipSenseBarStop 复位、连续触发重放。 */
window.__clipSenseBarPulse = function () {
  var bar = document.getElementById('bar');
  if (!bar) return;
  if (window.__clipSenseBarStop) window.__clipSenseBarStop();
  bar.classList.remove('pulse');
  void bar.offsetWidth;
  bar.classList.add('pulse');
  window.__clipSenseBarStop = function () {
    bar.classList.remove('pulse');
    window.__clipSenseBarStop = null;
  };
};
window.__clipSenseBarHover = function (on) {
  var bar = document.getElementById('bar');
  if (bar) bar.classList.toggle('hover', !!on);
};`
      : '';
    this.triggerWindow!.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(`
      <!doctype html><html><head><style>
        html,body { margin:0; width:100%; height:100%; overflow:hidden; background:transparent; }
        ${barCss}
        /* 新条目动画·贴边态 V0.5「真抽屉」（2026-09-12，小M 核定）：
           新内容到达 = 抽屉拉开 → 内容塞入 → 抽屉推回关上（三段状态迁移，
           「关好了」=「已收纳」的确认感）。窗口静止 12px（2026-12-01 规范定稿，命中区同步），
           动画期间由主进程临时扩宽 DRAWER.travel px 给横向拉出空间，播完缩回。
           #cavity = 柜内亮光层：抽屉拉开后露出的柜体内辉（#bar 下层，
           拉开段随开口渐亮，推回段指数收熄——能量被封闭在柜内）。
           #bead = 光珠（新内容具象）：坠入缝隙被吞。方向由回放器按 bar.className
           镜像（right 边向左拉出 = -dx，left 边向右拉出 = +dx）。 */
        #cavity {
          position:fixed; top:4px; bottom:4px; width:30px; pointer-events:none;
          border-radius:4px; opacity:0;
        }
        #bead {
          position:fixed; top:50%; margin-top:-2px;
          width:4px; height:4px; border-radius:50%; pointer-events:none;
          background:radial-gradient(circle, rgba(255,255,255,.95), color-mix(in srgb, var(--accent-hover,#a29bfe) 55%, transparent) 45%, transparent 72%);
          opacity:0;
        }
      </style></head><body><div id="cavity"></div><div id="bead"></div><div id="bar"></div>
      <script>
        // 关键帧与回放器由主进程 trigger-anim.js 预积分生成（buildTriggerScript）：
        // __clipSenseBarPulse() 协议不变（无参调用，连续重触发由 __clipSenseBarStop 复位）。
        ${buildTriggerScript()}
        ${barScriptOverride}
      </script></body></html>
    `)}`);
    // 舞台多余 18px 不拦截点击：唤出判定走主进程轮询（OS 光标 vs 屏缘 12px 热区），
    // 与窗口命中无关；纯点击穿透，下层窗口在贴边条区域正常可交互。
    if (process.platform === 'darwin') {
      this.triggerWindow!.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      this.triggerWindow!.setAlwaysOnTop(true, 'floating');
    } else if (process.platform === 'win32') {
      // 贴边条被其他程序遮挡修复（2026-12-01）：构造器 alwaysOnTop:true 只是
      // normal 置顶级别，会被其他 screen-saver 级窗口 / 全屏应用盖住。升到与主面板、
      // 桌宠、托盘菜单一致的 screen-saver 带（HWND_TOPMOST + WS_EX_TOOLWINDOW），
      // 副作用「不占 Alt+Tab」与 triggerWindow 既有 skipTaskbar 语义一致。
      try { this.triggerWindow!.setAlwaysOnTop(true, 'screen-saver'); } catch (_) { /* 降级：保留构造器 alwaysOnTop */ }
    }
    this.triggerWindow!.setIgnoreMouseEvents(true);
    // 贴边条 z-order 保活（2026-12-01）：同处 screen-saver 带内按「最后 moveTop 者
    // 在上」排序，其他置顶窗口（含本应用主面板/桌宠 self-heal）moveTop 会把贴边条
    // 盖住。可见期每 120ms 重申 z 序（对齐托盘浮窗/桌宠菜单保活口径）；moveTop 不
    // 改几何、不改焦点，零闪烁且与 NOACTIVATE / 点击穿透语义兼容。hide/closed 停表。
    this.triggerWindow!.on('show', () => {
      // hide→show 可能重置置顶带资格（同主面板 NOACTIVATE 重申）：show 时重申级别。
      if (process.platform === 'win32' && this.triggerWindow && !this.triggerWindow.isDestroyed()) {
        try { this.triggerWindow.setAlwaysOnTop(true, 'screen-saver'); } catch (_) {}
      }
      this._startTriggerTopKeep();
    });
    this.triggerWindow!.on('hide', () => this._stopTriggerTopKeep());
    this.triggerWindow!.on('closed', () => this._stopTriggerTopKeep());
    // did-finish-load 触发时舞台窗口已同步创建（赋值先于 loadURL 返回）；! 收窄闭包内访问
    this.triggerWindow!.webContents.on('did-finish-load', () => {
      // 边样式（className/cavity 渐变方向/光珠锚点）统一由注入脚本的
      // __clipSenseBarApplyEdge 设置（trigger-anim 单一来源，左右贴边同构）
      const tw = this.triggerWindow!;
      const edge = tw._edge || 'right';
      tw.webContents.executeJavaScript(
        `window.__clipSenseBarApplyEdge
           ? window.__clipSenseBarApplyEdge('${edge}')
           : (document.getElementById('bar').className = '${edge}')`
      ).catch(() => {});
    });

    // 开发模式判断：用 app.isPackaged（打包后为 true），不依赖环境变量
    const isDev = !app.isPackaged;
    console.log(`[Spike] 当前环境: ${isDev ? 'development（未打包）' : 'production（已打包）'}`);
    if (isDev) {
      // npm start 不自动开 DevTools（2026-11-05 小M：调试模式通过托盘/F12 手动切换）
      console.log('[Spike] dev mode: use F12 or tray toggle for DevTools');
    } else {
      console.log('[Spike] 生产模式，关闭菜单栏');
      this.mainWindow!.removeMenu();
    }
  }

  initTray() {
    // 幂等守卫（2026-10-13 桌宠模式引入重建）：模式切换刷新单选态需重建菜单，
    // 销毁旧托盘防图标泄漏（原实现一次性创建，重建语义随桌宠功能引入）
    if (this.tray && !this.tray.isDestroyed()) this.tray.destroy();
    // 托盘图标（B 版）：白色 C 字母徽标 + 圆角方块底，按当前主题色实时生成。
    // 1x/2x 双表示一次注入：高 DPI 不再把 16px 位图拉伸（静态 PNG 仅作兜底）。
    let icon: any;
    try {
      icon = this._buildTrayImage();
    } catch (_) {
      const iconPath = path.join(__dirname, '../renderer/tray-icon.png');
      icon = nativeImage.createFromPath(iconPath);
      if (process.platform === 'win32') icon = icon.resize({ width: 16, height: 16 });
      else if (process.platform === 'darwin') icon = icon.resize({ width: 18, height: 18 });
    }
    // 兜底：图标加载失败时用空图标（避免崩溃）
    if (icon.isEmpty()) {
      icon = nativeImage.createEmpty();
    }
    this.tray = new Tray(icon);
    this.tray!.setToolTip('ClipSense');
    // 统一 HTML 浮窗菜单（2026-11-16 小M）：原生 Menu.buildFromTemplate 不支持滑块与
    // 自定义外观，托盘菜单整体改由 tray-menu.html 浮窗承载（透明度滑块内嵌其中）。
    // 菜单项数据经 _trayTemplate() + _traySerialize() 下发，click 经 action id 分发回原函数。
    this.tray!.on('right-click', () => this._showTrayMenu());
    if (process.platform === 'darwin') {
      // macOS：原生行为是左键弹菜单，改为左键弹浮窗
      this.tray!.on('click', () => this._showTrayMenu());
    } else {
      // Windows/Linux：保留左键切换面板，右键弹浮窗菜单
      this.tray!.on('click', () => this.toggleWindow());
    }
  }

  /** 按当前主题色生成托盘图标 NativeImage（B 版徽标：圆角方块 + 白色 C）。
   *  16px/32px 两份 PNG 作为 scaleFactor=1/2 表示一次注入：高 DPI 直接用 2x 位图，
   *  不再走「静态 16px 拉伸」那条糊路径。hex 覆盖用于换色即时生效。 */
  _buildTrayImage(hexOverride?: string | null): any {
    const hex = normalizeHex(hexOverride ?? this._getThemeColor()) || TRAY_ICON_DEFAULT_ACCENT;
    const small = renderTrayIconPng(16, hex);
    const large = renderTrayIconPng(32, hex);
    try {
      const image = nativeImage.createFromBuffer(small);
      image.addRepresentation({ scaleFactor: 1, buffer: small, width: 16, height: 16 });
      image.addRepresentation({ scaleFactor: 2, buffer: large, width: 32, height: 32 });
      return image;
    } catch (_) {
      // 老版本 Electron 不支持 addRepresentation 时退化为单 1x 图，功能不受影响
      return nativeImage.createFromBuffer(small);
    }
  }

  /** 主题色变更热更新托盘图标；无效托盘/旧测试桩静默跳过。 */
  _applyTrayIconTheme(hex?: string | null): void {
    try {
      if (!this.tray) return;
      if (typeof this.tray.isDestroyed === 'function' && this.tray.isDestroyed()) return;
      this.tray.setImage(this._buildTrayImage(hex));
    } catch (_) { /* 托盘销毁竞态静默 */ }
  }

  /** 托盘菜单模板（原 Menu.buildFromTemplate 数组原地搬移，click 业务逻辑零改动）。
   *  由 _traySerialize() 转成可下发模型；透明度两入口在序列化时转为内嵌滑块节点。 */
  _trayTemplate(): any[] {
    // 筛选直达项初值快照（2026-12-07 调研落地）：默认 图片/链接 开、文件/置顶 关
    const qa = this.storage.getQuickAccess();
    // 面板元素显隐初值快照（2026-12-07 小M 拍板）：统计徽章/日期分组/标签 chips 默认全开。
    // 经 self 方法取值（同 _buildHideDelaySubmenu 等模板 self 调用惯例），不直调 storage——
    // 既有 quick-access-config 测试的 storage 桩无此方法，间接层让其 proxy 兜底不炸。
    const pui = this._panelUiPrefs();
    return [
      { label: '显示/隐藏', click: () => this.toggleWindow() },
      // 2026-12-01：检查更新改为独立窗口（原气泡通知无进度展示），开窗即自动检查
      { label: '检查更新', click: () => this._showUpdateWindow() },
      {
        label: '语言 / Language',
        submenu: [
          { label: '中文', type: 'radio', checked: this._getTrayLang() === 'zh-CN', click: () => this._switchLang('zh-CN') },
          { label: 'English', type: 'radio', checked: this._getTrayLang() === 'en', click: () => this._switchLang('en') },
        ],
      },
      {
        // closeOnClick（2026-12-02）：checkbox/radio 默认 keepOpen（点完不关窗），但本组例外——
        // 切模式会 _applyHideMode + initTray 重建托盘，桌宠段（点击唤出/大小/形象/桌宠 DevTools）
        // 的 visible 门控随之变化，而打开中的浮窗不重发 tray-menu:init，继续开着就会显示
        // 已失效的桌宠项（或看不到新出现的桌宠项）。故维持点完即关，重开即见正确结构。
        label: '隐藏模式',
        submenu: [
          { label: '桌宠（实验）', type: 'radio', checked: this._getHideMode() === 'pet', closeOnClick: true, click: () => this._setHideMode('pet') },
          { label: '贴边', type: 'radio', checked: this._getHideMode() === 'edge', closeOnClick: true, click: () => this._setHideMode('edge') },
          { label: '纯隐藏', type: 'radio', checked: this._getHideMode() === 'hidden', closeOnClick: true, click: () => this._setHideMode('hidden') },
        ],
      },
      {
        // 动作/窗口解耦（2026-11-13）：关掉后单击桌宠只播反应动作，不再弹出主面板窗口
        // 2026-11-16 小M：桌宠专属项，仅 pet 模式展示（edge/hidden 无桌宠可调）
        label: '点击桌宠时唤出面板',
        visible: this._petTrayItemsVisible(),
        type: 'checkbox',
        checked: this._petClickSummon,
        click: (menuItem: { checked: boolean }) => {
          this._petClickSummon = menuItem.checked;
          try { this.storage._writeConfig({ petClickSummon: menuItem.checked }); } catch (_) { }
          _modDiag('[Pet] petClickSummon=' + menuItem.checked);
        },
      },
      {
        label: '桌宠大小',
        visible: this._petTrayItemsVisible(),
        submenu: [
          { label: '小（0.7×）', type: 'radio', checked: Math.abs(this._getPetScale() - 0.7) < 0.05, click: () => this._setPetScalePreset(0.7) },
          { label: '标准（1×）', type: 'radio', checked: Math.abs(this._getPetScale() - 1) < 0.05, click: () => this._setPetScalePreset(1) },
          { label: '大（1.3×）', type: 'radio', checked: Math.abs(this._getPetScale() - 1.3) < 0.05, click: () => this._setPetScalePreset(1.3) },
          { label: '特大（1.6×）', type: 'radio', checked: Math.abs(this._getPetScale() - 1.6) < 0.05, click: () => this._setPetScalePreset(1.6) },
          { label: '巨大（2×）', type: 'radio', checked: Math.abs(this._getPetScale() - 2) < 0.05, click: () => this._setPetScalePreset(2) },
        ],
      },
      {
        // P-B 形象选择器（2026-11-04 市场调研裁决添加）：models/ 目录枚举，
        // 热切换（重建舞台走既有回退链，加载失败自动回 hiyori）
        label: '桌宠形象',
        visible: this._petTrayItemsVisible(),
        submenu: this._listPetModels().map((m) => ({
          label: m,
          type: 'radio' as const,
          checked: this._getPetModel() === m,
          click: () => this._setPetModel(m),
        })),
      },
      {
        // 调试模式（2026-12-01 三状态拆分）：主面板 DevTools 独立开关——
        // 此前与桌宠共用 _petDebugMode（勾一个另一个跟着变），现各自独立字段/配置键。
        // start:dev 下勾选即启动自动弹（见 createWindow），打包版/生产模式不展示。
        label: '调试模式（主面板 DevTools）',
        visible: this._debugAllowed(),
        type: 'checkbox',
        checked: this._mainPanelDebugMode,
        click: (menuItem: { checked: boolean }) => {
          this._mainPanelDebugMode = menuItem.checked;
          try { this.storage._writeConfig({ mainPanelDebugMode: menuItem.checked }); } catch (_) { }
          const mw = this.mainWindow;
          if (mw && !mw.isDestroyed()) {
            if (menuItem.checked) {
              mw.webContents.openDevTools({ mode: 'detach' });
              _modDiag('[MainPanel] DevTools opened (tray debug toggle)');
            }
            else {
              try { mw.webContents.closeDevTools(); } catch (_) { }
              _modDiag('[MainPanel] DevTools closed (tray debug toggle)');
            }
          }
        },
      },
      {
        // 桌宠 DevTools 双门槛（2026-12-01 拆分后只管桌宠）：start:dev 且 pet 模式
        // （无桌宠时该入口无意义）。config 键 petDebugMode 只影响桌宠舞台自动弹。
        label: '调试模式（桌宠 DevTools）',
        visible: this._debugAllowed() && this._petTrayItemsVisible(),
        type: 'checkbox',
        checked: this._petDebugMode,
        click: (menuItem: { checked: boolean }) => {
          this._petDebugMode = menuItem.checked;
          // 窗口弹出治理（2026-11-13）：旧实现漏写回 config，取消勾选后舞台重载
          // 仍会按 config.petDebugMode=true 自动 openDevTools → 又跳出一个窗口。
          try { this.storage._writeConfig({ petDebugMode: menuItem.checked }); } catch (_) { }
          const w = this.petStage;
          if (w && !w.isDestroyed()) {
            if (menuItem.checked) {
              w.webContents.openDevTools({ mode: 'detach' });
              _modDiag('[PetStage] DevTools opened (tray debug toggle)');
            } else {
              try { w.webContents.closeDevTools(); } catch (_) {}
              _modDiag('[PetStage] DevTools closed (tray debug toggle)');
            }
          }
        },
      },
      {
        // 2026-11-30 小M：托盘菜单 DevTools —— 此前托盘菜单窗是调试盲区（无任何入口）。
        // 独立状态 _trayMenuDebugMode（不复用 _petDebugMode）；仅 start:dev 可见。
        // 配套：DevTools 打开时托盘菜单窗 blur 不隐藏（见 _showTrayMenu 的 blur 处理器），
        // 否则点 DevTools 窗口菜单即消失，开关失去意义。
        label: '调试模式（托盘菜单 DevTools）',
        visible: this._debugAllowed(),
        type: 'checkbox',
        checked: this._trayMenuDebugMode,
        click: (menuItem: { checked: boolean }) => {
          this._trayMenuDebugMode = menuItem.checked;
          try { this.storage._writeConfig({ trayMenuDebugMode: menuItem.checked }); } catch (_) { }
          const tw = this.trayMenuWindow;
          if (!tw || tw.isDestroyed()) return;
          if (menuItem.checked) {
            tw.webContents.openDevTools({ mode: 'detach' });
            _modDiag('[TrayMenu] DevTools opened (tray debug toggle)');
          } else {
            try { tw.webContents.closeDevTools(); } catch (_) { }
            _modDiag('[TrayMenu] DevTools closed (tray debug toggle)');
          }
        },
      },
      {
        // 检查更新窗口 DevTools（2026-12-02）：此前更新窗口是唯一无调试入口的窗口。
        // 独立状态 _updateWindowDebugMode（不复用其他三处）；仅 start:dev 可见。
        // 窗口懒创建——勾选时若窗口尚未打开，配置落盘后下次开窗 did-finish-load 自动弹。
        label: '调试模式（更新窗口 DevTools）',
        visible: this._debugAllowed(),
        type: 'checkbox',
        checked: this._updateWindowDebugMode,
        click: (menuItem: { checked: boolean }) => {
          this._updateWindowDebugMode = menuItem.checked;
          try { this.storage._writeConfig({ updateWindowDebugMode: menuItem.checked }); } catch (_) { }
          const uw = this.updateWindow;
          if (!uw || uw.isDestroyed()) return; // 窗口未开：配置已落盘，下次开窗自动弹
          if (menuItem.checked) {
            uw.webContents.openDevTools({ mode: 'detach' });
            _modDiag('[UpdateWindow] DevTools opened (tray debug toggle)');
          } else {
            try { uw.webContents.closeDevTools(); } catch (_) { }
            _modDiag('[UpdateWindow] DevTools closed (tray debug toggle)');
          }
        },
      },
      {
        label: '关于 ClipSense',
        click: () => this._showAboutDialog(),
      },
      {
        label: '清空历史',
        click: () => {
          this.monitor.clear();
          this.pushHistory();
        },
      },
      {
        // 可撤销清空（2026-11-30）：仅清空后 60s 窗口内出现；恢复快照+清空后新条目。
        label: '撤销清空',
        visible: this.monitor.canUndoClear(),
        click: () => this._undoClear(),
      },
      {
        label: '固定窗口',
        type: 'checkbox',
        checked: this.edgeDetector ? this.edgeDetector.isPinned : false,
        click: (menuItem: { checked: boolean }) => {
          // 固定状态持久化（2026-12-02 小M）：勾选/取消统一经 _setWindowPinned 落盘
          //（config.windowPinned），重启后保持上次状态；此前只写内存，重启即丢。
          this._setWindowPinned(menuItem.checked);
        },
      },
      {
        // 2026-11-19 小M：主题色选择器（序列化为 theme 节点内嵌到统一浮窗）
        label: '主题色…',
      },
      {
        label: '背景图案…',
      },
      {
        // 2026-11-16 小M：固定档透明度滑块（序列化为 slider 节点内嵌到统一浮窗）
        label: '固定透明度…',
      },
      { type: 'separator' },
      {
        label: '自动隐藏倒计时',
        submenu: this._buildHideDelaySubmenu(),
      },
      {
        // 2026-11-16 小M：穿透档透明度滑块（序列化为 slider 节点内嵌到统一浮窗）
        label: '穿透透明度…',
      },
      {
        label: '历史上限',
        submenu: this._buildMaxHistorySubmenu(),
      },
      {
        label: '自动打标签',
        submenu: this._buildTagSettingsSubmenu(),
      },
      {
        // 筛选直达项（2026-12-07 调研落地）：头部直达按钮组按配置渲染，
        // 默认 图片/链接 两按钮；文件/置顶撤出直达组但浮层 chip 保留。
        // 本组四 checkbox 勾选即写配置并实时广播生效（对齐 petClickSummon 模式）。
        // checkbox 语义 keepOpen：序列化器对 checkbox 默认 keepOpen（点完不关窗，连续勾选）。
        label: '筛选直达项',
        submenu: [
          { label: '图片', type: 'checkbox', checked: qa.image, click: (menuItem: { checked: boolean }) => this._setQuickAccess('image', menuItem.checked) },
          { label: '链接', type: 'checkbox', checked: qa.link, click: (menuItem: { checked: boolean }) => this._setQuickAccess('link', menuItem.checked) },
          { label: '文件', type: 'checkbox', checked: qa.file, click: (menuItem: { checked: boolean }) => this._setQuickAccess('file', menuItem.checked) },
          { label: '置顶', type: 'checkbox', checked: qa.pinned, click: (menuItem: { checked: boolean }) => this._setQuickAccess('pinned', menuItem.checked) },
        ],
      },
      {
        // 面板元素显隐（2026-12-07 小M 拍板）：主面板统计徽章/日期分组/标签 chips 三项可配，
        // 默认全开（老用户无感）。同「筛选直达项」模式：checkbox 语义 keepOpen（序列化器对
        // checkbox 默认 keepOpen，点完不关窗），勾选即写配置并实时广播生效。
        label: '面板元素',
        submenu: [
          { label: '统计徽章', type: 'checkbox', checked: pui.showStatsBadge, click: (menuItem: { checked: boolean }) => this._setPanelUi('showStatsBadge', menuItem.checked) },
          { label: '日期分组', type: 'checkbox', checked: pui.showDateGroups, click: (menuItem: { checked: boolean }) => this._setPanelUi('showDateGroups', menuItem.checked) },
          { label: '标签 chips', type: 'checkbox', checked: pui.showTagChips, click: (menuItem: { checked: boolean }) => this._setPanelUi('showTagChips', menuItem.checked) },
        ],
      },
      { type: 'separator' },
      { type: 'separator' },
      { label: '退出', click: () => { this.monitor.finalizeClear(); this.monitor.flushSync(); app.exit(0); } },
    ];
  }

  /** 调试入口许可（2026-11-16 小M）：仅 start:dev（NODE_ENV=development 且未打包）。
   *  托盘调试项 visible / F12 快捷键 / DevTools 自动打开三处统一走此判定，
   *  杜绝 npm start（未设 NODE_ENV）也冒出调试入口。 */
  _debugAllowed(): boolean {
    return isDebugMenuAllowed(app.isPackaged, process.env.NODE_ENV);
  }

  /** 筛选直达项开关（2026-12-07 调研落地）：托盘勾选即落盘 + 广播主面板实时重建按钮组
   *  （对齐 petClickSummon 模式：_writeConfig + 立即应用；写失败不影响广播降级值）。 */
  _setQuickAccess(key: 'image' | 'link' | 'file' | 'pinned', value: boolean): void {
    try { this.storage.setQuickAccess(key, value); } catch (_) { /* 落盘失败静默，广播照发 */ }
    const mw = this.mainWindow;
    if (mw && !mw.isDestroyed()) {
      mw.webContents.send('quick-access-changed', this.storage.getQuickAccess());
    }
    _modDiag('[QuickAccess] ' + key + '=' + (value === true));
  }

  /** 面板元素显隐开关（2026-12-07 小M 拍板）：托盘勾选即落盘 + 广播主面板实时生效
   *  （同 _setQuickAccess 模式：_writeConfig + 立即应用；写失败不影响广播降级值）。 */
  _setPanelUi(key: 'showStatsBadge' | 'showDateGroups' | 'showTagChips', value: boolean): void {
    try { this.storage.setPanelUiConfig(key, value); } catch (_) { /* 落盘失败静默，广播照发 */ }
    const mw = this.mainWindow;
    if (mw && !mw.isDestroyed()) {
      mw.webContents.send('panel-ui-changed', this.storage.getPanelUiConfig());
    }
    _modDiag('[PanelUi] ' + key + '=' + (value === true));
  }

  /** 面板元素显隐配置读取（2026-12-07）：_trayTemplate 的 self 取值缝（存储归一在
   *  storage.getPanelUiConfig；本方法仅为模板与 storage 解耦，便于桩替）。 */
  _panelUiPrefs(): { showStatsBadge: boolean; showDateGroups: boolean; showTagChips: boolean } {
    return this.storage.getPanelUiConfig();
  }

  /** 托盘菜单 DevTools 是否实际打开（2026-11-30）：blur 让位的唯一依据。
   *  用 devToolsWebContents 存活判定而非布尔开关 —— 开关只反映勾选态，
   *  DevTools 可被用户直接关窗（devtools-closed 才复位，存在时序差）；
   *  capturePage 判定不可靠（主面板 F12 同法已踩过）。 */
  _trayMenuDevToolsOpen(): boolean {
    const win = this.trayMenuWindow;
    if (!win || win.isDestroyed()) return false;
    const dt = win.webContents.devToolsWebContents;
    return !!(dt && !dt.isDestroyed());
  }

  /** 四处调试 DevTools 任一存活（2026-12-01）：勾选后 Detach 的 DevTools 抢焦点，
   *  blur 若照常 hide 会把刚勾选的菜单收起，无法连续勾三个。任一个开着就保持菜单可见。
   *  覆盖主面板 / 桌宠 / 托盘菜单 / 更新窗口四个窗口（2026-12-02 收尾 F3：注释原写「三处」
   *  与实现不符，改为「四处」）。同样用 devToolsWebContents 存活判定，不复用不可靠的 capturePage。 */
  _anyDebugDevToolsOpen(): boolean {
    const wins = [this.mainWindow, this.petStage, this.trayMenuWindow, this.updateWindow];
    for (const w of wins) {
      if (!w || w.isDestroyed()) continue;
      const dt = (w.webContents as unknown as { devToolsWebContents?: { isDestroyed(): boolean } }).devToolsWebContents;
      if (dt && !dt.isDestroyed()) return true;
    }
    return false;
  }

  /** 托盘桌宠专属项可见性（2026-11-16 小M）：仅 pet 模式；edge/hidden 收敛掉。 */
  _petTrayItemsVisible(): boolean {
    return shouldShowPetTrayItems(this._getHideMode());
  }

  /**
   * 序列化托盘菜单模板为可下发模型（2026-11-16 小M）。
   * 原生 template 的 click 函数无法跨 IPC 传递：为每个可点项分配 action id，
   * 函数存入 _trayActions 表，渲染层点击时带 id 回传，由 _dispatchTrayAction 执行。
   * 透明度两入口（label 含「透明度…」）转成 slider 节点，内嵌到浮窗菜单里。
   */
  /** click 回调签名：原生 checkbox/radio 的 click 会收到 menuItem（含 checked），
   *  其余项无参。HTML 浮窗化后由渲染层回传 checked，_dispatchTrayAction 合成
   *  menuItem 传入，避免依赖 menuItem.checked 的开关全部 TypeError。 */
  _trayActions: Record<string, (menuItem?: { checked: boolean }) => void> = {};
  /** 破坏性动作白名单（2026-11-30）：这些 action 必须带 confirmed=true 才执行。
   *  渲染层首次点击只展开就地确认条，确认按钮再回传令牌；主进程兜底拦截，
   *  避免误点或渲染层绕过确认。含「清空历史」与「退出」（退出会 finalizeClear
   *  终结撤销窗口，刚清空后误点 = 永久丢失，必须与清空同级保护）。
   *  闸门语义（2026-12-02）：此闸防的是意外调用与 UI 漏步，不是安全边界——
   *  渲染层与主进程同进程可信，被控时本可伪造任意 action；checkbox 开启方向
   *  自带令牌直传（批次三确认方向契约）属有意设计，不要当漏洞堵。 */
  _trayConfirmActions: Set<string> = new Set();
  /** 动作元数据表（2026-12-02 批次三 M4）：action id → { label, type }，序列化时与
   *  _trayActions 同步重建。动作执行失败回滚浮窗勾选态时需要知道「是哪一项」，
   *  渲染层按 label 定位节点覆写选中态（tray-menu:state-patch / P-2）。 */
  _trayActionMeta: Record<string, { label: string; type: string }> = {};
  _serializeTrayTemplate(): Record<string, unknown>[] {
    this._trayActions = {};
    this._trayConfirmActions = new Set();
    this._trayActionMeta = {};
    let seq = 0;
    const serialize = (items: any[]): Record<string, unknown>[] => {
      const out: Record<string, unknown>[] = [];
      for (const it of items) {
        if (it && it.visible === false) continue; // 模式门控：不可见项直接剔除
        if (it && it.type === 'separator') { out.push({ type: 'separator' }); continue; }
        // 背景图案入口 → 主题设置浮层节点。
        if (it && it.label === '背景图案…') {
          out.push({ type: 'background-pattern', label: it.label });
          continue;
        }
        // 主题色入口 → 内嵌选择器节点（预定义色板 + RGB 输入）
        if (it && it.label === '主题色…') {
          out.push({ type: 'theme', label: it.label });
          continue;
        }
        // 透明度入口 → 内嵌滑块节点（focus 令牌用于打开时高亮）
        if (it && typeof it.label === 'string' && /透明度…$/.test(it.label)) {
          out.push({ type: 'slider', kind: it.label.indexOf('固定') === 0 ? 'pinned' : 'passthrough', label: it.label });
          continue;
        }
        const node: Record<string, unknown> = {
          label: it && it.label ? String(it.label) : '',
          type: it && it.type ? it.type : 'normal',
          checked: !!(it && it.checked),
          hasSubmenu: !!(it && Array.isArray(it.submenu) && it.submenu.length > 0),
        };
        // 调试开关（2026-12-01）：点击后保持托盘菜单打开，便于连续勾选多个 DevTools 项。
        // 渲染层据此跳过 requestClose；主进程 blur 让位由 _anyDebugDevToolsOpen() 兜底。
        if (it && typeof it.label === 'string' && it.label.indexOf('调试模式（') === 0) node.keepOpen = true;
        // checkbox/radio 点击不关窗（2026-12-02）：对齐原生菜单语义 —— 勾选/单选是状态
        // 切换而非命令，原生 Menu 由 OS 维护选中态且不收起菜单；此前仅调试项豁免，
        // 「自动打标签」子菜单 24 个勾选框点任何一个都整窗关闭，无法连续调整。
        if (it && (it.type === 'checkbox' || it.type === 'radio') && it.closeOnClick !== true) node.keepOpen = true;
        // 依赖置灰数据透传（2026-12-02 批次三 M2 / P-1）：模板项自带 dependsOn / disabled
        // （自动打标签子菜单：标签项依赖「总开关」、「AI 语义标签」依赖「AI 智能识别」）。
        // disabled 双感叹号归一成 boolean；未声明该字段的项不带，渲染层按缺省可点处理。
        if (it && typeof it.dependsOn === 'string' && it.dependsOn) node.dependsOn = it.dependsOn;
        if (it && it.disabled !== undefined) node.disabled = !!it.disabled;
        if (it && typeof it.click === 'function') {
          const id = 'act_' + (seq++);
          this._trayActions[id] = it.click;
          this._trayActionMeta[id] = { label: String(node.label), type: String(node.type) };
          node.action = id;
          // 破坏性动作下发确认配置给浮窗渲染就地二次确认条，
          // 同时登记 action id，主进程只认带 confirmed=true 的回传。
          if (it.label === '清空历史') {
            // 危险标记（2026-12-02 批次三 M3）：清空历史是菜单里唯一的批量删除入口，
            // 渲染层据 node.danger 标红；其余项（含带 confirm 的退出/开关）一律不标。
            node.danger = true;
            node.confirm = {
              title: '清空全部历史？',
              message: '当前所有剪贴板记录都会被删除，清空后 60 秒内可从托盘「撤销清空」恢复，超时不可恢复。',
              okText: '确认清空',
              cancelText: '取消',
            };
            this._trayConfirmActions.add(id);
          } else if (it.label === '退出') {
            // 退出会 finalizeClear() 永久落实清空快照；撤销窗口内文案明确告警。
            node.confirm = {
              title: '退出 ClipSense？',
              message: this.monitor && this.monitor.canUndoClear()
                ? '退出会立即生效，并永久删除 60 秒撤销窗口内待恢复的历史，无法再撤销。'
                : '剪贴板监听将停止，程序退出。',
              okText: '确认退出',
              cancelText: '取消',
            };
            this._trayConfirmActions.add(id);
          } else if (it.confirm && typeof it.confirm === 'object') {
            // 通用透传：菜单模板自带 confirm 的破坏性动作（如历史上限调小）走同一确认机制。
            node.confirm = it.confirm;
            this._trayConfirmActions.add(id);
          }
        }
        if (it && Array.isArray(it.submenu) && it.submenu.length > 0) {
          node.children = serialize(it.submenu);
        }
        out.push(node);
      }
      return out;
    };
    return serialize(this._trayTemplate());
  }

  /** 执行渲染层回传的菜单动作（经 action id 查表，复用原 template click 函数）。
   *  checkbox/radio 项由渲染层带 checked 回传，这里合成 menuItem 传入，
   *  让 click:(menuItem)=>menuItem.checked 的开关真正生效（原生菜单语义对齐）。 */
  _dispatchTrayAction(id: unknown, checked?: unknown, confirmed?: unknown): void {
    if (typeof id !== 'string') return;
    // 破坏性动作（清空历史）：没有渲染层二次确认令牌就当没点，绝不执行。
    if (this._trayConfirmActions.has(id) && confirmed !== true) return;
    const fn = this._trayActions[id];
    if (typeof fn === 'function') {
      try {
        if (typeof checked === 'boolean') fn({ checked: checked });
        else fn();
      } catch (err) {
        // 动作失败回滚（2026-12-02 批次三 M4）：此前异常被静默吞掉，而浮窗已把勾选态
        // 乐观翻转——开关实际没变、界面却显示已切换（再点一次才「看起来」生效）。现记录
        // label + 错误，并把该勾选框翻回点击前的状态（tray-menu:state-patch / P-2，
        // checked 取反 = 翻转前之值）；普通命令项无勾选态可回滚，只记日志。
        const meta = this._trayActionMeta ? this._trayActionMeta[id] : undefined;
        console.warn('[TrayMenu] 菜单动作执行失败「' + (meta ? meta.label : String(id)) + '」:', err);
        if (typeof checked === 'boolean') {
          this._patchTrayMenuState([{ label: meta ? meta.label : String(id), checked: !checked }]);
        }
      }
    }
  }

  /** 托盘浮窗勾选态纠正（2026-12-02 批次三 P-2）：推送 tray-menu:state-patch，负载
   *  Array<{ label, checked }>，渲染层按 label 定位节点覆写选中态（动作失败回滚 /
   *  DevTools 被直接关窗后复位勾选）。浮窗不在或已销毁时静默跳过。 */
  _patchTrayMenuState(patches: Array<{ label: string; checked: boolean }>): void {
    const win = this.trayMenuWindow;
    if (!win || win.isDestroyed() || !Array.isArray(patches) || patches.length === 0) return;
    try { win.webContents.send('tray-menu:state-patch', patches); } catch (_) { /* 销毁竞态静默 */ }
  }

  /** 撤销清空（2026-11-30）：恢复清空前快照，保留清空后新增条目。 */
  _undoClear(): void {
    if (!this.monitor.undoClear()) return;
    this.pushHistory();
  }

  /** 统一托盘菜单浮窗（2026-11-16 小M）：整份托盘菜单 HTML 化，沿用透明度弹窗观感。
   *  无边框 + 透明 + 不入任务栏，锚定托盘图标弹出，失焦隐藏、Esc 关闭。
   *  菜单模型由 _serializeTrayTemplate() 生成（含内嵌透明度滑块），action 经 IPC 分发。
   *  2026-11-16 定位修正：初始窗高按内容收缩（避免固定 520 造成底部空白），
   *  渲染层实测内容后经 tray-menu:resize 回传真实尺寸再重定位。 */
  _showTrayMenu(): void {
    if (!this.trayMenuWindow || this.trayMenuWindow.isDestroyed()) {
      const win = new BrowserWindow({
        // 2026-12-01 收窄：320→220（内容固有宽已收紧，段条 5 键 + 6 列色板适配 220）。
        // 实际宽度由渲染层 measure 回传（card width:100% 填满视口），故此初始值即稳态宽度。
        width: 220,
        height: 440,
        frame: false,
        transparent: true,
        resizable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: true,
        show: false,
        webPreferences: {
          nodeIntegration: true,
          contextIsolation: false,
          sandbox: false,
          // 隐藏态 rAF 必须活着：弹出链依赖渲染层隐藏时实测内容（tray-menu:resize）。
          // 曾 show→hide 过的窗页面会转 hidden，默认节流冻结 rAF → measure() 永不执行
          // → 第二次右击永不弹出（2026-11-27 实机复现）。与主面板同口径。
          backgroundThrottling: false,
        },
      });
      win.loadFile(path.join(__dirname, '../renderer/tray-menu.html'));
      // 托盘菜单 DevTools 自动弹（2026-12-01 三状态拆分恢复跨重启）：窗口懒创建，
      // 首次加载完成后若 config.trayMenuDebugMode=true 且 start:dev 则打开。
      // 首个 blur 让位判定 _trayMenuDevToolsOpen() 天然生效——DevTools 存活即不 hide。
      win.webContents.on('did-finish-load', () => {
        if (!this._debugAllowed() || !this._trayMenuDebugMode) return;
        if (win.isDestroyed()) return;
        try { win.webContents.openDevTools({ mode: 'detach' }); _modDiag('[TrayMenu] DevTools opened (config)'); } catch (_) { }
      });
      // blur 隐藏时重置穿透（渲染层可能停在 ignore=true；残留会让下次弹窗整体点不动）
      // 21:36 修复：合并重复注册的两个 blur 监听（一个带穿透重置一个裸 hide），
      // 重复注册虽不致错但属脏代码；保留带重置的这一个。
      // 11-30 调试模式让位：任一 DevTools 打开时，焦点会移到 Detach 窗口 →
      // 触发 blur；若照常 hide，用户一勾调试项菜单就消失，无法连续勾选。
      // 2026-12-01 三状态拆分：判定改为 _anyDebugDevToolsOpen()（主面板/桌宠/托盘
      // 任一 DevTools 存活），旧口径只看托盘自己的 DevTools，勾主面板/桌宠仍会被收起。
      // 一律走 DevTools 实际存活判定，非布尔勾选态。
      win.on('blur', () => {
        if (win.isDestroyed()) return;
        try { win.setIgnoreMouseEvents(false, { forward: true }); } catch (_) { }
        // 取色器让位（2026-12-02 批次三 M6）：系统取色器打开期间焦点让给取色器属预期，不收起。
        // 置于穿透复位之后（残留 ignore=true 会让下次弹窗整体点不动）、hide 之前。
        if (this._trayMenuHoldBlur) return;
        if (this._anyDebugDevToolsOpen()) return; // 任一调试 DevTools 存活：保持菜单可见
        win.hide();
      });
      // DevTools 被直接关窗（非经托盘开关）：开关复位 + 收起菜单。此时焦点多在已关闭的
      // DevTools 上，不会再触发 blur，不主动收起菜单会残留在屏幕上。
      win.webContents.on('devtools-closed', () => {
        if (this._trayMenuDebugMode) {
          this._trayMenuDebugMode = false;
          try { this.storage._writeConfig({ trayMenuDebugMode: false }); } catch (_) { }
          _modDiag('[TrayMenu] DevTools closed directly; debug toggle reset');
        }
        if (!win.isDestroyed()) win.hide();
      });
      // z-order 保活：show 起表、hide/closed 停表（所有隐藏路径都触发 'hide'，统一收口）
      win.on('show', () => this._startTrayMenuTopKeep());
      win.on('hide', () => {
        this._stopTrayMenuTopKeep();
        this._trayMenuShowSuppressed = true; // 关窗后封锁在途 measured → show-measured 复活链
        this._setTrayMenuHoldBlur(false); // 隐藏即复位取色器让位（M6）：陈旧置位不带进下一轮
      });
      win.on('closed', () => {
        this._stopTrayMenuTopKeep();
        this._trayMenuShowSuppressed = true;
        this._setTrayMenuHoldBlur(false);
        this.trayMenuWindow = null;
      });
      this.trayMenuWindow = win;
    }
    const win = this.trayMenuWindow!;
    // 用户显式请求弹出：解锁显示通道（hide 时置位，防止上一轮在途测量把窗复活）
    this._trayMenuShowSuppressed = false;
    this._setTrayMenuHoldBlur(false); // 显式重开复位取色器让位（M6）：新一轮会话从「失焦即收」起步
    const payload = {
      items: this._serializeTrayTemplate(),
      pinned: this._getPinnedOpacity() ?? 0.6,
      passthrough: this._getPassthroughOpacity() ?? 0.5,
      themeColor: this._getThemeColor(),
      themePresets: THEME_PRESETS,
      themeAuto: this._getThemeAutoConfig(),
      autoSchemes: AUTO_SCHEMES,
      autoIntervals: INTERVAL_PRESETS,
      backgroundPattern: this._getBackgroundPattern(),
    };
    const deliver = () => { if (!win.isDestroyed()) win.webContents.send('tray-menu:init', payload); };
    if (win.webContents.isLoading()) win.webContents.once('did-finish-load', deliver);
    else deliver();
    if (win.isVisible()) win.focus();
    // Hidden windows are shown only after tray-menu:resize measures content,
    // applies final bounds and renderer acknowledges tray-menu:measured.
  }

  /** 托盘浮窗 z-order 保活（2026-11-30 小M「弹窗被主界面挡住」）。
   *  根因：主面板与托盘浮窗同处 screen-saver 置顶带，带内按「最后 moveTop 者在上」
   *  排序。主面板在 focus-search(2881)、桌宠自愈等路径会 moveTop；浮窗原先只在
   *  show-measured 首帧 moveTop 一次，之后主面板再顶就把浮窗盖住，且无恢复机制。
   *  解法：对齐桌宠菜单窗的既有保活口径（1842 行 120ms moveTop）——浮窗可见期
   *  每 120ms 重申一次 z 序，hide/closed/before-quit 停表。moveTop 不改几何，
   *  不触发 DWM 表面重分配，零闪烁代价。 */
  _startTrayMenuTopKeep(): void {
    this._stopTrayMenuTopKeep();
    this._trayMenuTopKeepId = setInterval(() => {
      const w = this.trayMenuWindow;
      if (!w || w.isDestroyed() || !w.isVisible()) { this._stopTrayMenuTopKeep(); return; }
      try { w.moveTop(); } catch (_) { /* 销毁竞态静默 */ }
    }, 120);
  }
  _stopTrayMenuTopKeep(): void {
    if (this._trayMenuTopKeepId !== null) {
      clearInterval(this._trayMenuTopKeepId);
      this._trayMenuTopKeepId = null;
    }
  }

  /** 取色器 blur 让位的置位/清位唯一入口（2026-12-02 批次三 M6）：
   *  置 true 时起 120s 兜底定时器——渲染层的释放消息（hold-blur=false）若丢失
   *  （取色器崩溃 / 渲染层重载），到点自动清位，不让菜单停留在「失焦也不收起」；
   *  置 false 时清定时器。非布尔 true 一律按 false 处理。 */
  _setTrayMenuHoldBlur(on: boolean): void {
    if (this._trayMenuHoldBlurTimer) { clearTimeout(this._trayMenuHoldBlurTimer); this._trayMenuHoldBlurTimer = null; }
    this._trayMenuHoldBlur = on === true;
    if (!this._trayMenuHoldBlur) return;
    this._trayMenuHoldBlurTimer = setTimeout(() => {
      this._trayMenuHoldBlurTimer = null;
      this._trayMenuHoldBlur = false;
      _modDiag('[TrayMenu] hold-blur 120s 兜底超时，自动释放（下一次 blur 恢复收起）');
    }, 120000);
  }

  /** 贴边条 z-order 保活（2026-12-01）：触发条可见期每 120ms moveTop 一次，
   *  防同置顶带内被其他程序/本应用窗口抢到前面。moveTop 不改几何、不改焦点，
   *  零闪烁；hide/closed/before-quit 停表。 */
  _startTriggerTopKeep(): void {
    this._stopTriggerTopKeep();
    this._triggerTopKeepId = setInterval(() => {
      const w = this.triggerWindow;
      if (!w || w.isDestroyed() || !w.isVisible()) { this._stopTriggerTopKeep(); return; }
      try { w.moveTop(); } catch (_) { /* 销毁竞态静默 */ }
    }, 120);
  }
  _stopTriggerTopKeep(): void {
    if (this._triggerTopKeepId !== null) {
      clearInterval(this._triggerTopKeepId);
      this._triggerTopKeepId = null;
    }
  }

  /** 计算托盘浮窗目标坐标（纯计算，无窗口副作用）：以托盘图标矩形为锚点，贴图标上方弹出；
   *  菜单右缘对齐图标右缘（托盘在屏幕右下角，水平居中会整体左偏）；高度取传入内容高，
   *  底边紧贴图标上方；上下 clamp 防越出物理屏。
   *  2026-11-17 抖动修复：从定位方法里抽出，供 resize 复用——先用「新尺寸」算好目标坐标，
   *  再一次 setBounds({x,y,w,h}) 落地，消除旧实现「setBounds 旧坐标 → setPosition 新坐标」
   *  两次几何变更导致的透明窗 DWM 表面重分配「右扩→左移」抖动。 */
  _computeTrayPopupRect(w: number, h: number): { x: number; y: number } {
    let ax = 0, ay = 0, ar = 0; // 锚点（托盘图标中心 x/y + 右缘 x）
    try {
      const tb = this.tray && !this.tray.isDestroyed() ? this.tray.getBounds() : null;
      if (tb && tb.width > 0 && tb.height > 0) {
        ax = tb.x + tb.width / 2;
        ay = tb.y + tb.height / 2;
        ar = tb.x + tb.width;
      }
    } catch (_) { /* 托盘取矩形失败：回落屏幕右下角 */ }

    // 取锚点所在显示器工作区（无托盘锚点时用主显示器）
    let wa = { x: 0, y: 0, width: 0, height: 0 };
    try {
      const anchor = (ax || ay) ? { x: Math.round(ax), y: Math.round(ay), width: 1, height: 1 } : { x: 0, y: 0, width: 1, height: 1 };
      const d = screen.getDisplayMatching(anchor);
      wa = d && d.workArea ? d.workArea : wa;
    } catch (_) { /* 保留全屏兜底 */ }
    if (!wa.width || !wa.height) {
      try { wa = screen.getPrimaryDisplay().workArea; } catch (_) { /* 保留零值兜底 */ }
    }

    const GAP = 8; // 弹窗底边与托盘图标的间距
    // 水平：菜单右缘对齐托盘图标右缘（无锚点时回落居中），靠右下角托盘不会被裁切
    let x = ar ? ar - w : ax - w / 2;
    // 垂直：底边贴图标上方
    let y = ay - h - GAP;
    // 上方空间不足（任务栏在顶部）时翻到图标下方
    if (wa.height && y < wa.y) y = ay + GAP;
    // clamp 到工作区（物理屏可视范围）
    if (wa.width) x = Math.max(wa.x, Math.min(x, wa.x + wa.width - w));
    if (wa.height) y = Math.max(wa.y, Math.min(y, wa.y + wa.height - h));
    return { x: Math.round(x), y: Math.round(y) };
  }

  /** 托盘菜单浮窗定位（首次显示）：按当前窗口尺寸算目标坐标后 setPosition。 */
  _positionTrayPopup(win: MenuWindowWindow): void {
    const { width: w, height: h } = win.getBounds();
    const { x, y } = this._computeTrayPopupRect(w, h);
    win.setPosition(x, y);
  }

  /** 渲染层实测内容尺寸后回传（2026-11-16）。2026-11-30 切层闪烁根治：
   *  透明无边框窗在「可见态」调 setBounds 会触发 DWM 表面重分配 —— 整窗闪一下。
   *  这是同项目边缘触发条已验证的结论（见 initTrigger 固定 30px 注释）：物理窗口
   *  尺寸一次定死、动画全程零 resize。故本方法改为：
   *   - 隐藏态（首次弹出握手）：窗口物理尺寸一次定死为「最大层高度」——取 660
   *     （二级双选择器内容 ~640 + 内边距）或所在显示器工作区可用高，取较小值；
   *     底边锚定托盘，setBounds 一生只在此发生。
   *   - 可见态（切层）：完全忽略 resize，**不调 setBounds**。切层内容高度变化由
   *     渲染层 CSS height tween 在固定窗口内消化，卡片底对齐 → 段条钉底不漂移。
   *  为什么固定最大高而非首次层高：固定首次层高（菜单层 ~213）会让高内容层
   *  （界面层 ~656）被迫内部滚动，是明显退化；固定 660 后矮层顶部是大块透明区，
   *  但透明区用户不可见且已实现点击穿透（ignore-mouse），观感等价贴合内容。
   *  异常尺寸忽略保留。 */
  _resizeTrayPopup(w: unknown, h: unknown): void {
    const win = this.trayMenuWindow;
    if (!win || win.isDestroyed()) return;
    if (typeof w !== 'number' || !Number.isFinite(w) || typeof h !== 'number' || !Number.isFinite(h)) return;
    const width = Math.max(210, Math.min(560, Math.round(w)));
    const b = win.getBounds();
    if (!win.isVisible()) {
      // 首次弹出 / 重新弹出（隐藏态）：物理尺寸一次定死为最大层高，底边锚定托盘。
      const height = this._trayPopupFixedHeight();
      if (b.width !== width || b.height !== height) {
        const { x, y } = this._computeTrayPopupRect(width, height);
        win.setBounds({ x, y, width, height });
      } else {
        this._positionTrayPopup(win);
      }
      // 隐藏期不回 measured：陈旧应答只会让渲染层重播 pop-in + 回发 show-measured。
      // 下一次 _showTrayMenu() 解锁后，新的 init→resize 握手会正常送达。
      if (!this._trayMenuShowSuppressed) win.webContents.send('tray-menu:measured', { width, height });
      return;
    }
    // 可见态：切层 resize 一律忽略，零 setBounds = 零 DWM 重分配 = 零整窗闪烁。
    // 内容高度增/减由渲染层 tweenViewHeight（CSS height transition，GPU 合成）在
    // 固定窗口内完成；body flex-end 底对齐让卡片贴窗口底 → 段条屏幕位置恒定。
  }

  /** 托盘菜单浮窗固定物理高度（切层零 resize 的前提）：
   *  取内容上限 660 与所在显示器工作区可用高的较小值，避免小屏下窗口越屏。
   *  低于 160 时兜底 160（与 _resizeTrayPopup 原 clamp 口径一致）。 */
  _trayPopupFixedHeight(): number {
    const CAP = 660; // 二级双选择器内联内容 ~640 + 内边距
    let usable = CAP;
    try {
      const tb = this.tray && !this.tray.isDestroyed() ? this.tray.getBounds() : null;
      const anchor = (tb && tb.width > 0)
        ? { x: Math.round(tb.x + tb.width / 2), y: Math.round(tb.y + tb.height / 2), width: 1, height: 1 }
        : { x: 0, y: 0, width: 1, height: 1 };
      const d = screen.getDisplayMatching(anchor);
      const wa = d && d.workArea ? d.workArea : screen.getPrimaryDisplay().workArea;
      if (wa && wa.height > 0) usable = Math.floor(wa.height) - 24; // 任务栏/边距留白
    } catch (_) { /* 取显示器失败：保留 660 上限 */ }
    return Math.max(160, Math.min(CAP, usable));
  }

  /** 形象工坊窗口：居中显示于锚点所在显示器工作区，clamp 防越屏。
   *  内容型窗口（非贴托盘），按当前 bounds 居中。 */
  _positionSkillsWindow(win: MenuWindowWindow): void {
    const b = win.getBounds();
    let wa = { x: 0, y: 0, width: 0, height: 0 };
    try { wa = screen.getPrimaryDisplay().workArea; } catch (_) { /* 零值兜底 */ }
    if (!wa.width || !wa.height) { win.center(); return; }
    let x = wa.x + (wa.width - b.width) / 2;
    let y = wa.y + (wa.height - b.height) / 2;
    x = Math.max(wa.x, Math.min(x, wa.x + wa.width - b.width));
    y = Math.max(wa.y, Math.min(y, wa.y + wa.height - b.height));
    win.setPosition(Math.round(x), Math.round(y));
  }

  /** 形象工坊（2026-11-18）：打开应用内 Skills 预览 + 多平台导入浮窗。
   *  懒创建单例；无边框 + 透明 + 不入任务栏；失焦隐藏、Esc 关闭（渲染层）。
   *  数据经 skills:init 下发（本地 skill 列表 + 平台检测结果）。 */
  _showSkillsWindow(): void {
    if (!this.skillsWindow || this.skillsWindow.isDestroyed()) {
      const win = new BrowserWindow({
        width: 880,
        height: 620,
        minWidth: 560,
        minHeight: 400,
        frame: false,
        transparent: false,
        resizable: true,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: false,
        show: false,
        backgroundColor: '#f5f6fa',
        webPreferences: {
          nodeIntegration: true,
          contextIsolation: false,
          sandbox: false,
        },
      }) as unknown as MenuWindowWindow;
      win.loadFile(path.join(__dirname, '../renderer/skills-window.html'));
      win.on('closed', () => { this.skillsWindow = null; });
      win.on('blur', () => { if (!win.isDestroyed()) win.hide(); });
      this.skillsWindow = win;
    }
    const win = this.skillsWindow!;
    const deliver = () => {
      if (win.isDestroyed()) return;
      const skillsRoot = path.join(__dirname, '../../skills');
      win.webContents.send('skills:init', {
        skills: skillsService.listLocalSkills(skillsRoot),
        platforms: skillsService.detectPlatforms(),
        skillsRoot,
      });
    };
    if (win.webContents.isLoading()) win.webContents.once('did-finish-load', deliver);
    else deliver();
    this._positionSkillsWindow(win);
    win.show();
    win.focus();
  }

  /** 读托盘语言单选态（storage config.lang，缺省 zh-CN） */
  _getTrayLang() {
    // config.lang 在 _readConfig 返回的 Record<string, unknown> 上，运行时恒为语言串
    try { return (this.storage._readConfig().lang as string) || 'zh-CN'; } catch (_) { return 'zh-CN'; }
  }

  /** 托盘切换语言：持久化 + 推送渲染层应用 */
  _switchLang(lang: string): void {
    try { this.storage._writeConfig({ lang }); } catch (_) { /* 持久化失败不阻断 */ }
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send('lang-changed', lang);
    }
  }

  // ==================== 桌宠模式（P0 spike，2026-10-13，PRD-桌宠系统 V0.2） ====================

  /** 隐藏模式（决策 1：缺省 edge 不惊扰存量用户；旧配置无此键同样回落 edge） */
  _getHideMode(): 'pet' | 'edge' | 'hidden' {
    try { return normalizeHideMode(this.storage._readConfig().hideMode); } catch (_) { return 'edge'; }
  }

  /** 切换隐藏模式：持久化 → 应用 → 重建托盘单选态 */
  _setHideMode(mode: 'pet' | 'edge' | 'hidden'): void {
    try { this.storage._writeConfig({ hideMode: mode }); } catch (_) { /* 持久化失败不阻断切换 */ }
    this._applyHideMode();
    this.initTray(); // 重建单选态（幂等守卫已内置，先 destroy 旧托盘）
  }

  // ==================== 桌宠大小可调（2026-10-14）：滚轮 + 托盘档位 ====================

  /** 读缩放系数（storage 缺省 1，normalize 钳入档位边界） */
  _getPetScale(): number {
    try { return normalizeScale(this.storage.getPetScale()); } catch (_) { return 1; }
  }

  /** 设置缩放：持久化 → 重设舞台尺寸（底边锚定，防缩放时“脚下打滑”）→ 推送渲染层 */
  _setPetScale(scale: number): void {
    this._petScale = normalizeScale(scale);
    try { this.storage.setPetScale(this._petScale); } catch (_) { /* 持久化失败不影响当次生效 */ }
    // 窗口随缩放长大（2026-11-04 显示不全修复）：220 固定窗口在大档裁掉模型头顶
    //（小M 截图实证）。底边锚定：getBounds 底边 = y + h 保持不动，窗口向上生长。
    const win = this.petStage;
    if (!win || win.isDestroyed()) return;
    try {
      const b = win.getBounds();
      this._setPetBoundsAnchored(b.x, b.y + b.height);
    } catch (_) { /* 销毁竞态 */ }
    try { win.webContents.send('pet:scale', this._petScale); } catch (_) { /* 销毁竞态 */ }
    // 托盘闪烁修复（2026-11-04 小M）：滚轮连续步进（step 0.06）逐档 initTray 重建 =
    // 任务栏托盘图标持续闪烁。托盘 radio 视觉只在「最近档位」变化时才改变——
    // 仅跨档时重建；同带内静默（持久化照旧）。
    const presets = [0.7, 1, 1.3, 1.6, 2];
    const nearest = presets.reduce((a, b) => (Math.abs(b - this._petScale) < Math.abs(a - this._petScale) ? b : a));
    if (nearest !== this._trayScaleNearest) {
      this._trayScaleNearest = nearest;
      this.initTray(); // 重建单选态（仅跨档时）
    }
  }

  /** 托盘档位入口（离散档，直观可逆） */
  _setPetScalePreset(v: number): void {
    this._setPetScale(v);
  }

  /**
   * 应用隐藏模式（幂等，可重复调用）：桌宠 ⟷ 贴边/纯隐藏互斥切换。
   * 轮询恒运行（Alt 探针 tick/面板自动隐藏依赖）；模式只改变「热区唤出/贴边条回归」。
   */
  _applyHideMode(): void {
    const mode = this._getHideMode();
    this._petModeOn = mode === 'pet';
    const ed = this.edgeDetector;
    if (!ed) return; // init 早于 edgeDetector 创建时不会发生（调用点在 start() 后）
    ed.setMode(mode);
    ed.setTriggerSuppressed(mode !== 'edge');
    if (mode === 'pet') {
      // 启动首次（舞台从未创建）vs 运行期切换（舞台有过）——Bug1 根因修正
      // （2026-11-04）：原实现启动时 !wasPet 分支无条件 hide 主面板，把
      // 「启动优先展示主面板」压掉，且 defer 判定读到已 hide 面板恒不生效。
      if (!this._petStageCreatedOnce) {
        // 启动首次进入 pet 模式：优先展示主面板（小M 需求），桌宠延迟登场——
        // 面板收起（setOnHidden）时经补口首次创建舞台。
        // 2026-12-01 闪烁修复：若面板此刻已在场（尤其「固定窗口」态），绝不重跑
        // forceShow 弹出链——prepare 会把已显示的内容变透明再淡入，叠加可见透明窗
        // setBounds 的 DWM 表面重分配，肉眼就是「切桌宠闪一下」。原位保持即可，
        // 桌宠仍由 setOnHidden 延迟登场。
        const panelVisible = !!(this.mainWindow && !this.mainWindow.isDestroyed() && this.mainWindow.isVisible());
        if (panelVisible) {
          ed.markVisibleWithoutShow(); // 零窗口操作的状态对账（作废在途链，保持可见标记）
          console.log('[Pet] 面板已在场 → 原位保持，桌宠待面板收起后登场（不重播动画）');
        } else {
          ed.notifyExternalHide(); // 状态对账（面板将走 forceShow 正常显示周期）
          ed.forceShow();
          // 显示兜底由 EdgeDetector 的 prepare 硬超时承担（2026-11-22）：此处曾加同步
          // showInactive 兜底，实测无效——页面未就绪时显示的是 prepare 透明态/空白窗，
          // 且绕过 _beginShowTransition 会错置 _petAwaitPanelEnter，已移除。
          console.log('[Pet] 启动首次 → 优先主面板，桌宠延迟登场（收起后创建）');
        }
        return;
      }
      // 运行期切换到 pet：收面板 + 收贴边条，桌宠立即接管（原语义保留）
      ed.notifyExternalHide();
      if (this.mainWindow && !this.mainWindow.isDestroyed()) this.mainWindow.hide();
      if (this.triggerWindow && !this.triggerWindow.isDestroyed()) this.triggerWindow.hide();
      this._createPetStage();
    } else {
      this._destroyPetStage();
      if (mode === 'edge') {
        // 贴边回归：面板显式唤出一次 → 鼠标离开自动隐藏 → 隐藏动画恢复贴边条
        //（_finishHideAnimation 的 suppressed 门已解除，贴边条自然回归）
        ed.forceShow();
      } else {
        // 纯隐藏：全收，仅 Alt+V/托盘 toggle 显式唤出
        ed.notifyExternalHide(); // 同上状态对账
        if (this.mainWindow && !this.mainWindow.isDestroyed()) this.mainWindow.hide();
        if (this.triggerWindow && !this.triggerWindow.isDestroyed()) this.triggerWindow.hide();
      }
    }
    console.log(`[Pet] 隐藏模式 → ${mode}`);
  }

  /** 创建桌宠舞台（幂等）：loadFile pet-stage.html → did-finish-load 后定位+等待首帧 */
  _createPetStage(): void {
    this._petStageCreatedOnce = true; // Bug1：启动/运行期分界的里程碑
    if (this.petStage && !this.petStage.isDestroyed()) {
      this._positionAndShowPet();
      return;
    }
    // macOS Electron 对 220px 左右的小型透明窗口存在原生表面变白问题
    //（Electron #38630/#44884）。宿主放大但渲染层宠物仍保持 210px，绕开该路径。
    const petHostSize = process.platform === 'darwin' ? 360 : 220;
    const win = new BrowserWindow({
      width: petHostSize,
      height: petHostSize,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      alwaysOnTop: true,
      resizable: false,
      skipTaskbar: true,
      show: false,
      // macOS（2026-11-17 实机修复「桌宠白色背景」根因）：focusable:false 在 darwin
      // 走 NSPanel 路径，透明舞台在 NSPanel 上渲染白底（整块白色背景的真正来源）——
      // 与 triggerWindow 2026-11-11「小白框」同源（同注释）。triggerWindow 的成功修法：
      // mac 改普通窗口 + showInactive 不夺焦 + 点击穿透，行为等价。petStage 显示本就
      // 走 showInactive（_showPetWindow），命中穿透由 setIgnoreMouseEvents 自持轮询驱动，
      // 与 focusable 无关，故 macOS 置 focusable:true 即可消除 NSPanel 白底。
      // Windows 保持 focusable:false 不变（无 NSPanel 路径；focus-tracker 链路安全）。
      focusable: process.platform === 'darwin',
      // 系统圆角+阴影一并关（darwin 下 frame:false 仍保留 Cocoa 强制圆角/投影，
      // 透明舞台表现为圆角灰白描边）。两开关仅 darwin 生效，其余平台无行为变化。
      ...(process.platform === 'darwin' ? { hasShadow: false, roundedCorners: false } : {}),
      webPreferences: {
        // 卡顿修复（2026-10-29）：永不夺焦窗口在部分场景被判后台 → rAF/定时器节流；
        // 与离线渲染探针同款关闭（探针 main.js 早已验证 backgroundThrottling 必要性）
        backgroundThrottling: false,
        // petStage 需 require('three')（CJS 产物）+ ipcRenderer：直开 node 集成，
        // 舞台加载的是仓库内置页面，无远程内容（PRD §2.1 本地依赖策略）
        nodeIntegration: true,
        contextIsolation: false,
        // 必须显式关 sandbox：Electron 20+ 默认 sandbox=true，其下 require('three')
        // 直接抛错（仅白名单 electron 子集可 require）——实机「团子不可见」根因：
        // 顶层 require 死掉 → paint-ready 不发 → 兑底显示了一个全透明空窗
        sandbox: false,
        // Live2D 资产加载（2026-10-14）：file:// 页面下 XHR/fetch 拉取 moc3/纹理被
        // webSecurity 拦截——本窗口只加载仓库内置内容（无远程页面），关闭安全策略
        // 是 spike 期的务实解；正式化时换自定义 privileged protocol
        webSecurity: false,
      },
    });
    this.petStage = win;
    win.loadFile(path.join(__dirname, '../renderer/pet-stage.html'));
    // macOS 不夺焦守卫（2026-11-17，配套 focusable 普通窗口化）：普通窗口点击会被
    // 系统激活（夺走用户当前应用焦点），破坏「桌宠永不跟焦」架构（focus-tracker 的
    // 粘贴目标跟踪依赖前台窗口稳定）。聚焦后延迟释放——延迟窗口内渲染层仍可收
    // keydown（右键菜单 Esc 关闭在普通窗口下恢复可用）；fire 时拖拽已开始则豁免
    // （mousedown→dragstart 间隙立即 blur 会扰动手势输入面）。等价 Windows 侧
    // _applyNoActivate 的 NOACTIVATE 语义（mac 无该样式，用 blur 兜底）。
    if (process.platform === 'darwin') {
      let _petBlurTimer: ReturnType<typeof setTimeout> | null = null;
      const _petCreatedAt = Date.now();
      // 启动宽限（2026-11-22 回归修复）：启动后 ~1.5s 内 petStage 的 showInactive/
      // setBounds 自碰会激活窗口并触发 focus → 120ms 后 blur。若此期间主面板正在
      // 走「启动优先展示」焦点链（forceShow→prepare→show→focus），blur 会把焦点
      // 释放给前一个应用、打断面板弹出（实机：今天起启动后主面板不主动弹出）。
      // 宽限期内不抢也不释放——该窗口期的夺焦由主面板自身流程接管；宽限期后
      // blur 守卫恢复「永不跟焦」语义（点击穿透自持，与启动无关）。
      const _startupGraceUntil = _petCreatedAt + 1500;
      win.on('focus', () => {
        if (Date.now() < _startupGraceUntil) return;
        if (_petBlurTimer) clearTimeout(_petBlurTimer);
        _petBlurTimer = setTimeout(() => {
          _petBlurTimer = null;
          if (this._petDragOffset == null && !win.isDestroyed()) {
            try { win.blur(); } catch (_) { /* 竞态静默 */ }
          }
        }, 120);
      });
    }
    // v8 取证网（2026-10-14）：渲染层零输出的情况下，把 console（含未捕获错误）
    // 转发落盘 + 3s 后探询内部状态，断点必须能从日志读出
    win.webContents.on('console-message', (_e: unknown, level: unknown, message: string, line: number, sourceId: string) => {
      try {
        const short = String(sourceId || '').split(/[\\/]/).pop() || '?';
        _modDiag(`[PetStage:console:L${line}] ${message} (${short})`);
      } catch (_) {}
      void level;
    });
    win.webContents.on('did-fail-load', (_e: unknown, code: number, desc: string) => {
      _modDiag(`[PetStage] loadFile 失败 code=${code} ${desc}`);
    });
    win.webContents.on('did-finish-load', () => {
      // 调试模式判定（2026-11-16 小M 收紧）：仅 start:dev（NODE_ENV=development）且
      // config.petDebugMode=true 才自动打开 petStage DevTools。
      // 旧口径只看 _petDebugMode（config 持久化）——npm start 若历史勾选过调试，
      // 重启仍会自动弹 DevTools；现加 _debugAllowed() 双门槛，start/打包版一律不开。
      // 单一来源（2026-11-13 窗口弹出治理）：_petDebugMode 在 init() 由 config 初始化，
      // 托盘开关同时写回内存 + config。
      const dbg = this._debugAllowed() && this._petDebugMode;
      if (dbg) {
        try { win.webContents.openDevTools({ mode: 'detach' }); _modDiag('[PetStage] DevTools opened (config)'); } catch (_) {}
      }
      // 调试通道（2026-11-05 小M「调试模式不生效」修复）：petStage 是调试盲区——
      // isDev 只给 mainWindow 开 DevTools。dev 模式下 detached 打开 petStage DevTools
      // （Live2D 渲染/穿透/动作链路可断点排查）；打包版不开。
      _modDiag('[PetStage] did-finish-load（页面加载完成）');
      // 大小可调（2026-10-14）：重启后把持久化缩放系数推给渲染层（窗口尺寸主进程已按其定位）
      try { win.webContents.send('pet:scale', this._petScale); } catch (_) { /* 销毁竞态 */ }
      setTimeout(() => {
        try {
          win.webContents.executeJavaScript(
            'JSON.stringify({booted: !!window.__petBooted, pixi: !!window.PIXI,'
            + ' live2d: !!(window.PIXI && window.PIXI.live2d),'
            + ' core: !!window.Live2DCubismCore, mode: window.__petMode || "none"})'
          ).then((s: unknown) => {
            _modDiag(`[PetStage] 状态探询 ${String(s)}`);
          }).catch((err: Error) => {
            _modDiag(`[PetStage] 状态探询失败: ${err.message}`);
          });
        } catch (_) {}
      }, 3000);
      this._positionAndShowPet();
    });
    // DevTools 被直接关窗（2026-12-02 批次三 M5，写法对齐托盘菜单窗）：桌宠舞台补 devtools-closed
    // 复位——此前只有托盘菜单窗与更新窗口监听，桌宠 DevTools 被直接关掉后 _petDebugMode 不复位，
    // 托盘仍显示勾选，要点两次才重开。舞台随形象切换/隐藏模式切换重建，故监听挂在每次创建处。
    // 延后一拍判定：舞台销毁会连带关掉它的 DevTools，同步瞬间窗口可能尚未标记销毁——
    // 已销毁或已被新舞台替换的不算「用户直接关」，否则切形象时调试开关被误复位、新舞台不再自动弹。
    // 复位 + 落盘 + 日志，不隐藏任何窗口；托盘浮窗若开着，同步纠正勾选态（P-2）。
    win.webContents.on('devtools-closed', () => {
      setImmediate(() => {
        if (win.isDestroyed() || this.petStage !== win) return;
        if (this._petDebugMode) {
          this._petDebugMode = false;
          try { this.storage._writeConfig({ petDebugMode: false }); } catch (_) { }
          _modDiag('[PetStage] DevTools closed directly; debug toggle reset');
          this._patchTrayMenuState([{ label: TRAY_DEBUG_LABEL_PET, checked: false }]);
        }
      });
    });
  }

  /** 定位（持久化位 → clamp；首次用右下默认位）+ 等待 paint-ready（确认链异常 1200ms 兑底直显） */
  _positionAndShowPet(): void {
    const win = this.petStage;
    if (!win || win.isDestroyed()) return;
    const display = screen.getPrimaryDisplay();
    const saved = this.storage.getPetPosition();
    let bx: number, by: number;
    if (saved) {
      const c = clampPetPosition(saved.x, saved.y, display, this._petScale);
      bx = c.x; by = c.y;
    } else {
      const b = buildPetStageBounds(display, this._petScale);
      bx = b.x; by = b.y;
    }
    {
      const { w, h } = this._petStageSize();
      win.setBounds({ x: bx, y: by, width: w, height: h });
    }
    this._petCursorOnModel = false; // 重置命中缓存：新定位后旧命中态作废
    this._petPaintReady = false;
    if (this._petShowFallback) clearTimeout(this._petShowFallback);
    // paint-verified show（09-17 模式继承）：渲染层双 rAF 确认后才 showInactive；
    // 确认链异常（WebGL 失败兜底路径自带 50ms 兜底，此处是终极保底）不白屏
    this._petShowFallback = setTimeout(() => this._showPetWindow(), 1200);
  }

  /** paint-ready 兑底/正常两路汇聚：显示舞台 + 应用命中语义 */
  _showPetWindow(): void {
    if (this._petShowFallback) { clearTimeout(this._petShowFallback); this._petShowFallback = null; }
    const win = this.petStage;
    if (!win || win.isDestroyed()) return;
    // 2026-12-02 桌宠/主面板同屏修复（偶发竞态，统一汇聚点守卫）：
    // 桌宠显示有多条异步路径（pet-paint-ready / 1200ms 兑底 / 50ms 显隐自愈），
    // 而互斥原先只靠 setOnShown 单次 hide 桌宠——一旦面板在舞台创建后才唤起，
    // 迟到的 paint-ready 或自愈轮询会把已隐藏的桌宠重新 show 出来 → 两者同屏。
    // 所有路径都汇聚到此函数，故在此以「主面板真实可见性」为权威统一拦截：
    // 面板在场则确保桌宠隐藏并直接返回，不播显示动画/置顶自愈。
    // 注：setOnHidden 触发本函数时 mainWindow.hide() 已执行（edge-detector.ts:949），
    // 守卫不会误拦正常的「面板收起→桌宠登场」链路。
    if (this.mainWindow && !this.mainWindow.isDestroyed() && this.mainWindow.isVisible()) {
      if (win.isVisible()) win.hide();
      _modDiag('[Pet] _showPetWindow 守卫：面板可见，跳过桌宠显示（防同屏）');
      return;
    }
    // [ALPHA-PROBE-MAIN 2026-11-18] 白底修复取证（验收后移除）：窗口 show 后 8s 抓
    // petStage 合成画面落盘——capturePage 走窗口合成路径，与渲染层 canvas 探针（2D
    // 解码路径）对照，可区分「解码丢 alpha」vs「合成丢 alpha」。fire-once。
    if (!(this as any)._alphaProbeDone) {
      (this as any)._alphaProbeDone = true;
      const _probeLog = (m: string): void => { try { require('fs').appendFileSync('/tmp/pet-stage-capture.log', new Date().toISOString() + ' ' + m + '\n'); } catch (_) {} };
      _probeLog('probe scheduled (showPetWindow)');
      setTimeout(() => {
        try {
          _probeLog('fire: destroyed=' + win.isDestroyed() + ' visible=' + win.isVisible());
          if (!win.isDestroyed()) {
            win.webContents.capturePage().then((img) => {
              try { require('fs').writeFileSync('/tmp/pet-stage-capture.png', img.toPNG()); _probeLog('capturePage saved'); }
              catch (e) { _probeLog('save fail: ' + String(e)); }
            }).catch((e) => _probeLog('capturePage reject: ' + String(e)));
          }
        } catch (e) { _probeLog('outer fail: ' + String(e)); }
      }, 8000);
    }
    _modDiag('[Pet] _showPetWindow entered visibleBefore=' + (win.isVisible() ? 'Y' : 'N')); // B1b：路径证实
    win.showInactive();
    // show 后重申置顶（2026-10-14 置顶修复；2026-10-20 二次修复）：hide→show 周期不保证保留
    // topmost 带成员资格。'screen-saver' 等级强制 SetWindowPos(HWND_TOPMOST) 重新入带；
    // 随后 _applyNoActivate 单次原子写 NOACTIVATE|TOPMOST（避免两处读改写互相覆盖掉 TOPMOST 位——
    // 2026-10-20 小M 实测：模式切换后 TOPMOST=False 桌宠被压到文档窗口下）
    win.setAlwaysOnTop(true, 'screen-saver');
    this._applyNoActivate(win);
    this._diagExStyle(win, 'after _showPetWindow'); // B1 取证：hide→show 后 NOACTIVATE/TRANSPARENT 残留检查
    // 输入面失同步预防（2026-11-03 定性：EXSTYLE 正常仍吞 down = Chromium 层问题）：
    // showInactive 后立即 setBounds 自碰（零几何变化）强制输入面重评估。
    // 上游通行 workaround；这是「第二次点击无响应」的直接预防点。
    try {
      const wb = win.getBounds();
      win.setBounds({ x: wb.x, y: wb.y, width: wb.width, height: wb.height });
      win.moveTop();
      _modDiag('[Pet] _showPetWindow input-surface nudge applied');
    } catch (_) { /* 竞态静默 */ }
    // 显示后立即同步探测一次命中（2026-11-19 鼠标延迟根因修复）：
    // 旧实现显示后 cursorOnModel 恒 false → 整窗穿透，必须等 150ms 轮询且 body-rect
    // 已上报才翻回交互；视频首帧未就绪时轮询短路 → 鼠标"等半天"没响应。
    // 现在 show 当场按当前光标位置判一次（body-rect 未就绪回退整窗命中），即时可点；
    // 后续 body-rect 到位/轮询会再精判，收敛到真实轮廓。
    // 2026-11-19 二次修复：仅"显示瞬间鼠标恰在窗口内"仍不够——真实场景是显示后鼠标
    // 从别处移入，穿透态吞掉首次 mousedown。记录显示时刻开宽限期，窗口强制整窗交互
    // ~900ms，保证首次点击必达；宽限期过后交回轮廓命中（透明区恢复让行）。
    this._petShownAt = Date.now();
    this._probePetCursorHit();
    this._applyPetIgnore();
  }

  /** 统计汇总推送（2026-11-05 spec §3.1 终版 footer 方案）：footer 徽章常驻消费 */
  _pushStatsSummary(): void {
    if (!this.statsStore || !this.mainWindow || this.mainWindow.isDestroyed()) return;
    try {
      const summary = StatsModule.summarize(this.statsStore.data);
      try { summary.petStatsBadge = this.storage._readConfig().petStatsBadge !== false; } catch (_) {}
      this.mainWindow.webContents.send('stats:summary', summary);
    } catch (_) { /* 推送失败静默：统计不阻断主流程 */ }
  }

  /**
   * B1 诊断（2026-11-03，零行为变更）：读回窗口 EXSTYLE 落盘。目标：Bug1（二次唤出后
   * 桌宠吞 mousedown）的两大候选机制鉴别——(a) NOACTIVATE 位在 hide→show 后丢失（点击被
   * 激活逻辑吞噬）；(b) WS_EX_TRANSPARENT=0x20 残留（OS 级穿透吞 down 不吞 up）。
   * 读数落 modifier-passthrough-diag.log，与 [input] mousedown 序列对时轴即定根因。
   */
  _diagExStyle(win: { getNativeWindowHandle: () => Buffer; isDestroyed?: () => boolean }, tag: string): void {
    if (process.platform !== 'win32') return;
    if (win.isDestroyed && win.isDestroyed()) return;
    try {
      const koffi = require('koffi');
      const user32 = koffi.load('user32.dll');
      const GetWindowLongPtrW = user32.func('intptr_t __stdcall GetWindowLongPtrW(intptr_t hWnd, int nIndex)');
      const GWL_EXSTYLE = -20;
      const WS_EX_NOACTIVATE = 0x08000000;
      const WS_EX_TRANSPARENT = 0x00000020;
      const WS_EX_TOPMOST = 0x00000008;
      const hwnd = win.getNativeWindowHandle().readBigInt64LE(0);
      const stRaw = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
      // koffi intptr_t 本机实测返回 number（非 BigInt）—— number & BigInt 抛 TypeError
      // （2026-11-03 首轮探针静默翻车根因；顺带坐实 _applyNoActivate 同款写法恐同病）
      const st = typeof stRaw === 'bigint' ? stRaw : BigInt(stRaw);
      _modDiag('[Pet] EXSTYLE(' + tag + ') typeof=' + typeof stRaw + ' 0x' + st.toString(16)
        + ' NOACTIVATE=' + ((st & BigInt(WS_EX_NOACTIVATE)) !== 0n)
        + ' TRANSPARENT=' + ((st & BigInt(WS_EX_TRANSPARENT)) !== 0n)
        + ' TOPMOST=' + ((st & BigInt(WS_EX_TOPMOST)) !== 0n));
    } catch (err) { _modDiag('[Pet] EXSTYLE probe failed(' + tag + '): ' + (err as Error).message); }
  }

  /**
   * 舞台命中语义（唯一写入口）：
   * - Alt 按住 → 整窗穿透无 forward（与面板同语义：彻底惰性）；
   * - 常态 → 轮廓命中驱动（命中形象区才接收鼠标，透明区 forward 转发保 hover 链路）。
   * 注意与面板穿透相反：此处常态需要 forward:true（桌宠 hover 反馈/视线跟随依赖
   * mousemove 镜像），面板 v1 的「forward 镜像致视觉反应」教训不适用于此窗口。
   */
  /**
   * 可用 Live2D 模型枚举（2026-11-04 P-B 形象选择器）：扫描 models/<name>/<name>.model3.json
   * 目录约定；hiyori 恒在首位（内置兜底）。fs.readdirSync 同步安全（小目录，托盘构建期）。
   */
  /** 桌宠形象列表（2026-11-16 小M「形象不应为空，内置比熊」修复）：
   *  实际发行版不含 Live2D models/ 目录（该目录从未随包分发），旧实现读它恒空 →
   *  托盘「桌宠形象」子菜单永远空白。真实内置形象是 webm 比熊（pet-moves/ 22 动作，
   *  白色比熊 + 浅蓝围巾）。故无 Live2D 模型时回退列出内置比熊项；若用户后续放入
   *  Live2D 模型，则按名列出（内置比熊仍恒在首位作为可切回的默认形象）。 */
  _listPetModels(): string[] {
    const out: string[] = [];
    try {
      const dir = path.join(__dirname, '../renderer/models');
      for (const name of fs.readdirSync(dir)) {
        try {
          const p = path.join(dir, name, name + '.model3.json');
          if (fs.existsSync(p)) out.push(name);
        } catch (_) { /* 单项失败不影响其余 */ }
      }
    } catch (_) { /* 目录缺失：走内置比熊回退 */ }
    // 内置比熊（webm）恒首位；移除旧的 hiyori 占位（其模型文件并不存在）
    const builtin = '比熊（内置）';
    const filtered = out.filter((n) => n !== builtin && n !== 'hiyori');
    return [builtin, ...filtered];
  }

  /** 内置比熊标识（webm 形象，清除 Live2D 覆盖走默认回退链） */
  static readonly PET_MODEL_BUILTIN = '比熊（内置）';

  _getPetModel(): string {
    try {
      const m = this.storage._readConfig().petLive2dModel;
      if (typeof m === 'string' && m) return m;
    } catch (_) { /* 回落默认 */ }
    // 无覆盖 = 内置比熊（webm 回退链），与菜单单选态一致
    return '比熊（内置）';
  }

  /** 切换形象：持久化 → 重建舞台（loadFile 重新走 enterLive2dMode，from 失败自动回退 webm 比熊） */
  _setPetModel(name: string): void {
    if (typeof name !== 'string' || !name) return;
    // 内置比熊 = 清除 Live2D 覆盖（petLive2dModel=null → 渲染层回落默认 → webm 比熊）
    const writeValue = name === '比熊（内置）' ? null : name;
    try { this.storage._writeConfig({ petLive2dModel: writeValue }); } catch (_) { /* 持久化失败不阻断 */ }
    // 舞台重建 = 最简热切换（模型加载失败时渲染层既有回退链自动落 hiyori/webm）
    if (this.petStage && !this.petStage.isDestroyed()) {
      this._destroyPetStage();
    }
    if (this._petModeOn) this._createPetStage();
    this.initTray(); // 重建单选态
  }

  /** 舞台逻辑尺寸：macOS 使用 360px 透明宿主（绕开小窗口白底），其他平台 220px；
   *  live2d 大档（2.0/2.2）模型高度超 220 窗口 → 头顶被裁（小M 实机截图实证）。
   *  底边锚定不变：调用方 setBounds 的 y = 旧底边 - 新高度。 */
  _petStageSize(): { w: number; h: number } {
    const base = process.platform === 'darwin' ? 360 : 220;
    const s = Math.round(base * (this._petScale || 1));
    return { w: s, h: s };
  }

  /** 底边锚定的 setBounds（x 同参；y 按新高度上移，窗口底边保持在原位） */
  /** 互动菜单窗隐藏（2026-11-15 L3 pet-menu-window） */
  _hideMenuWindow(): void {
    if (this.menuWindow && !this.menuWindow.isDestroyed()) this.menuWindow.hide();
  }

  /** 互动菜单窗会话收尾（2026-11-15 接线补全）：隐菜单窗 + 桌宠侧菜单态同步收尾
   *  （pet:ctx-hide 清渲染层态；还原拖拽位 + 穿透语义，与 pet:close-ctx 同语义） */
  _closeMenuSession(): void {
    // 销毁式关闭（2026-11-16 小M「第二次展开点不动」根因修复）：原 hide 复用——
    // Windows 透明无边框窗 hide→showInactive 循环后鼠标命中区域失效（Electron 已知
    // 问题类别），第二次展开看得见点不动。改 close() 销毁，第二次必走已实测可点击的
    // 新建路径（loadFile 有 did-finish-load/promise/did-fail-load/1.5s 四路 reveal 保险）。
    if (this.menuWindow && !this.menuWindow.isDestroyed()) this.menuWindow.close();
    this.menuWindow = null;
    this._menuWinReveal = null;
    if (this._menuWinPollId) { clearInterval(this._menuWinPollId); this._menuWinPollId = null; }
    const win = this.petStage;
    if (!win || win.isDestroyed()) return;
    try { win.webContents.send('pet:ctx-hide'); } catch (_) { /* 销毁竞态 */ }
    const saved = this._petCtxSaved;
    this._petCtxSaved = null;
    this._petCtxOpen = false;
    if (this._petCtxPollId) { clearInterval(this._petCtxPollId); this._petCtxPollId = null; }
    if (saved) win.setBounds(saved);
    this._applyPetIgnore();
  }

  /** 互动菜单窗懒创建（透明环形窗，尺寸随环半径自适应，drag-and-drop 置顶带，不夺焦）
   *  2026-11-16 诊断强化：全量挂载 load 生命周期诊断（did-fail-load / render-process-gone /
   *  renderer console-message 转发落盘）——09:56 实测「互动点击后菜单窗渲染进程已创建
   *  （no-sandbox renderer client-id 7 与点击时刻吻合）但 did-finish-load 从未触发 →
   *  reveal 永不执行 → 窗口永 show:false」。此前 load 失败完全静默，无法取证。 */
  _ensureMenuWindow(): void {
    if (this.menuWindow && !this.menuWindow.isDestroyed()) return;
    const mw = new BrowserWindow({
      width: 240,
      height: 240,
      transparent: true,
      frame: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      focusable: false,
      resizable: false,
      show: false,
      backgroundColor: '#00000000',
      webPreferences: {
        backgroundThrottling: false,
        nodeIntegration: true,
        contextIsolation: false,
        sandbox: false,
      },
    });
    // 置顶等级 'drag-and-drop'（2026-11-16 小M「菜单不可见」第三根因）：桌宠窗同为
    // 'screen-saver' 带，同级带内 petStage 的显隐/置顶自愈会把它顶到菜单窗之上——
    // 菜单窗（130×130）与桌宠窗（112×115）中心重合，被盖即全盲。drag-and-drop 是
    // Electron 最高置顶等级，严格高于 screen-saver，免疫桌宠侧任何重申。
    mw.setAlwaysOnTop(true, 'drag-and-drop');
    // load 生命周期诊断（先挂监听再 loadFile，杜绝事件先于监听的竞态）
    mw.webContents.on('did-finish-load', () => {
      _modDiag('[MenuWin] did-finish-load isLoading=' + mw.webContents.isLoading());
      try { this._menuWinReveal?.(); } catch (_) { /* reveal 内部自有诊断 */ }
    });
    mw.webContents.on('did-fail-load', (_e: unknown, code: number, desc: string, url: string) => {
      _modDiag(`[MenuWin] did-fail-load code=${code} desc=${desc} url=${url}`);
    });
    mw.webContents.on('render-process-gone', (_e: unknown, details: { reason: string }) => {
      _modDiag(`[MenuWin] render-process-gone reason=${details && details.reason}`);
    });
    mw.webContents.on('console-message', (_e: unknown, level: number, message: string) => {
      _modDiag(`[MenuWin:console:L${level}] ${String(message).split('\n').join(' | ').slice(0, 300)}`);
    });
    // loadFile promise 直接触发 reveal（2026-11-16 第二保险）：不依赖 webContents 事件派发
    mw.loadFile(path.join(__dirname, '../renderer/menu-window.html'))
      .then(() => {
        _modDiag('[MenuWin] loadFile promise resolved');
        try { this._menuWinReveal?.(); } catch (_) { /* reveal 内部自有诊断 */ }
      })
      .catch((err: unknown) => _modDiag(`[MenuWin] loadFile promise REJECTED: ${err instanceof Error ? err.message : String(err)}`));
    this.menuWindow = mw; // v5.4 缺失实锤（小M：菜单全不可见）：未回填则本字段永 null，
    // 后续 mw.setBounds 即抛 TypeError，菜单窗从未显示
    _modDiag('[MenuWin] 窗口已创建，loadFile 已发起');
  }

  /** 菜单窗定位 + 显示（拉回后调用）：中心对齐猫屏幕坐标，clamp 工作区；
   *  首开时 loadFile 异步——isLoading 时挂 did-finish-load 再下发载荷/显示（防 send 丢失）。
   *  出界关闭轮询主进程接管（2026-11-16）：渲染层 menu-window.html 原自轮询两处硬伤——
   *  ① petArea 从未赋值（恒 null → 桌宠区判定恒 false）；② cursorIn 拿 screenX/screenY
   *  比视口客户区 rect（坐标系错位 → 菜单区判定恒 false）→ show 后 ~300ms 必自关
   *  （小M 实测「动作管理不可见」根因）。主进程 getCursorScreenPoint 直读屏幕坐标，
   *  菜单窗 bounds ∪ 桌宠窗 bounds 联合判定，出界 300ms 关（与 _petCtxPollId 同构）。 */
  /** v14.3 菜单布局纯计算：给定猫心屏幕坐标与半径，算菜单窗 bounds + 扇形中轴 + 四边余量。
   *  弹出与拖拽跟随共用同一份口径，避免两处公式漂移（D8 确定性规则）。 */
  _computeMenuLayout(catXInt: number, catYInt: number, radius: number): {
    mx: number; my: number; mW: number; mH: number;
    fanMid: number; catLocal: { x: number; y: number };
    gaps: { gapL: number; gapR: number; gapT: number; gapB: number };
  } {
    const { screen } = require('electron');
    const mW = Math.round(2 * (radius + 78)), mH = mW;
    const wa = screen.getDisplayMatching({ x: catXInt, y: catYInt, width: 10, height: 10 }).workArea;
    const mx = Math.round(Math.min(Math.max(catXInt - mW / 2, wa.x + 4), wa.x + wa.width - mW - 4));
    const my = Math.round(Math.min(Math.max(catYInt - mH / 2, wa.y + 4), wa.y + wa.height - mH - 4));
    const gapL = catXInt - wa.x, gapR = wa.x + wa.width - catXInt;
    const gapT = catYInt - wa.y, gapB = wa.y + wa.height - catYInt;
    const gaps = [gapR, gapB, gapL, gapT]; // 对应角度 0(右)/90(下)/180(左)/270(上)
    const maxGap = Math.max.apply(null, gaps);
    const secondGap = Math.max.apply(null, gaps.filter((g) => g < maxGap));
    let fanMid = 0; // 默认右半圆
    if (maxGap - secondGap >= 40) fanMid = gaps.indexOf(maxGap) * 90;
    return {
      mx, my, mW, mH, fanMid,
      catLocal: { x: catXInt - mx, y: catYInt - my },
      gaps: { gapL, gapR, gapT, gapB },
    };
  }

  /** v14.3 拖拽跟随：菜单窗跟随桌宠新位置重定位 + 重算扇形朝向，补一帧轻量 reflow。
   *  不重播展开动画、不重建叶子，只平移窗口 + 更新环心/中轴/半径并让渲染层重新 place()。 */
  _followMenuToPet(): void {
    const mw = this.menuWindow;
    const win = this.petStage;
    if (!mw || mw.isDestroyed() || !mw.isVisible()) return;
    if (!win || win.isDestroyed() || !this._menuCatOffsetInPet) return;
    const b = win.getBounds();
    const catXInt = Math.round(b.x + this._menuCatOffsetInPet.x);
    const catYInt = Math.round(b.y + this._menuCatOffsetInPet.y);
    const s = Math.min(Math.max(this._getPetScale() || 1, 0.5), 2.2);
    const radius = Math.round(105 * s + 32);
    const L = this._computeMenuLayout(catXInt, catYInt, radius);
    mw.setBounds({ x: L.mx, y: L.my, width: L.mW, height: L.mH });
    // 轻量 reflow：渲染层只更新环心/中轴/半径并 place()，不动叶子/动画/确认态。
    mw.webContents.send('pet-menu:reflow', {
      radius, fanMid: L.fanMid, catLocal: L.catLocal,
    });
    mw.moveTop(); // 拖到新位置保持盖过桌宠窗
  }

  _openMenuWindowAt(catScreenX: number, catScreenY: number, petBounds: { x: number; y: number; width: number; height: number }, level: 'main' | 'mode' | 'interact' = 'interact', mode: 'pet' | 'edge' | 'hidden' = 'pet'): void {
    this._ensureMenuWindow();
    const mw = this.menuWindow;
    if (!mw || mw.isDestroyed()) { _modDiag('[MenuWin] openMenuWindowAt 退出：菜单窗不在场'); return; }
    // Electron 28 gin 原生 Rect 转换要求整数成员（2026-11-16 实锤根因）：猫心锚改
    // getBoundingClientRect 中心后坐标含小数，getDisplayMatching({x,y,…}) 收到浮点直接抛
    // "Error processing argument at index 0, conversion failure"，且被全局异常快照
    // （setupExceptionCapture 保活不退出）静默吞掉 → reveal 从未调度 → 菜单窗永不显示。
    // 所有 crash-logs/uncaughtException_*.log 每次点互动一条，全部是本处。
    const catXInt = Math.round(catScreenX);
    const catYInt = Math.round(catScreenY);
    const { screen } = require('electron');
    // 布局 v3（2026-11-16 终版：极简环形 + 展开动画）：v1 环形 R=40 压猫身（0.5×
    // 猫视觉半宽 52px）被遮；v2 卡片面板可用但丢掉极简交互。v3 回归环形悬浮叶，
    // 关键修正 = 环半径随猫视觉尺寸放大到猫身外围：R = 视频半宽(105×s) + 叶半宽(18)
    // + 间隙(14)，0.5× 档 R≈85、1× 档 R≈137，叶完整环抱猫身互不遮挡。
    // 菜单窗透明、尺寸随环自适应（可大于桌宠窗，不影响视觉），中心对齐猫心；
    // catLocal 下发猫在窗内的实际坐标（窗口被工作区 clamp 后仍精确环抱）。
    const s = Math.min(Math.max(this._getPetScale() || 1, 0.5), 2.2);
    const radius = Math.round(105 * s + 32);
    // 留白 78：一级 4 叶正下方一叶 hover 后叶半宽+标签下探 ≈72px，任意档位完整在窗内。
    // v14.3：布局口径抽到 _computeMenuLayout（弹出/拖拽共用），并记录猫心相对桌宠窗的
    // 局部偏移——拖拽时据此换算新猫心，菜单窗才能跟着猫同步平移与重排扇形。
    const L = this._computeMenuLayout(catXInt, catYInt, radius);
    const { mx, my, mW, mH, fanMid, catLocal } = L;
    this._menuCatOffsetInPet = {
      x: catXInt - petBounds.x,
      y: catYInt - petBounds.y,
    };
    mw.setBounds({ x: mx, y: my, width: mW, height: mH });
    const { gapL, gapR, gapT, gapB } = L.gaps;
    _modDiag(`[MenuWin] 扇形朝向 mid=${fanMid}° 余量 L=${gapL} R=${gapR} T=${gapT} B=${gapB}`);
    const reveal = () => {
      _modDiag(`[MenuWin] reveal 进入 isDestroyed=${mw.isDestroyed()}`);
      if (mw.isDestroyed()) return;
      // 打开瞬间光标屏幕坐标（菜单窗初始化联合出界判定——{-1,-1} 哨兵会误判出界闪灭）
      const cursor = screen.getCursorScreenPoint();
      mw.webContents.send('pet-menu:show', { petBounds, cursor, radius, catLocal, level, mode, fanMid });
      mw.showInactive();
      mw.moveTop(); // drag-and-drop 带内再顶一次，确保盖过桌宠窗（2026-11-16）
      // show 后 250ms 验证（取证 isVisible/实际 bounds，杜绝「显示了但看不见」的盲区）
      setTimeout(() => {
        if (mw.isDestroyed()) { _modDiag('[MenuWin] show后250ms 窗口已销毁'); return; }
        const vb = mw.getBounds();
        _modDiag(`[MenuWin] show后250ms isVisible=${mw.isVisible()} bounds=(${vb.x},${vb.y} ${vb.width}x${vb.height}) alwaysOnTop=${mw.isAlwaysOnTop()}`);
      }, 250);
      this._menuShownAt = Date.now();
      _modDiag(`[Pet] 菜单窗显示 (${mx},${my} ${mW}x${mH} 环R=${radius} s=${s}) 猫心=(${Math.round(catScreenX)},${Math.round(catScreenY)}) 桌宠窗=(${petBounds.x},${petBounds.y} ${petBounds.width}x${petBounds.height})`);
      // 出界关闭轮询（主进程接管）：覆盖旧轮询
      if (this._menuWinPollId) clearInterval(this._menuWinPollId);
      let outSince = 0;
      this._menuWinPollId = setInterval(() => {
        const w3 = this.menuWindow;
        if (!w3 || w3.isDestroyed() || !w3.isVisible()) {
          if (this._menuWinPollId) { clearInterval(this._menuWinPollId); this._menuWinPollId = null; }
          return;
        }
        const cur = screen.getCursorScreenPoint();
        const mb = w3.getBounds();
        const inMenu = cur.x >= mb.x && cur.x <= mb.x + mb.width && cur.y >= mb.y && cur.y <= mb.y + mb.height;
        const pb = (this.petStage && !this.petStage.isDestroyed()) ? this.petStage.getBounds() : petBounds;
        // z-order 维持（2026-11-16 小M 截图实锤：7 叶只露出左侧 4 叶，右侧 3 叶被猫盖住）：
        // 仅靠窗口创建时的 drag-and-drop 等级不足——桌宠侧的置顶自愈会重排 topmost 带。
        // 会话存活期每 120ms moveTop 一次，保证菜单叶始终压在桌宠窗之上。
        w3.moveTop();
        const inPet = cur.x >= pb.x && cur.x <= pb.x + pb.width && cur.y >= pb.y && cur.y <= pb.y + pb.height;
        if (!inMenu && !inPet) {
          if (!outSince) outSince = Date.now();
          else if (Date.now() - outSince > 300) {
            _modDiag(`[Pet] 菜单窗出界自动关闭 cur=(${cur.x},${cur.y}) 菜单窗=(${mb.x},${mb.y} ${mb.width}x${mb.height})`);
            this._closeMenuSession();
          }
        } else {
          outSince = 0;
        }
      }, 120);
    };
    // reveal-once（2026-11-16）：did-finish-load / loadFile promise / did-fail-load /
    // 1.5s 兜底定时器四路触发，任一路先到即显示
    let revealed = false;
    const revealOnce = () => {
      _modDiag(`[MenuWin] revealOnce 进入 revealed=${revealed} isDestroyed=${mw.isDestroyed()}`);
      if (revealed) return;
      revealed = true;
      try {
        reveal();
      } catch (err) {
        _modDiag(`[MenuWin] reveal 抛异常: ${err instanceof Error ? (err.stack || err.message) : String(err)}`);
      }
    };
    this._menuWinReveal = revealOnce; // 供 _ensureMenuWindow 的 loadFile promise / did-finish-load 触发
    mw.webContents.once('did-finish-load', revealOnce);
    mw.webContents.once('did-fail-load', (_e: unknown, code: number, desc: string) => {
      _modDiag(`[MenuWin] reveal 等待期间 did-fail-load code=${code} desc=${desc}（降级仍显示）`);
      revealOnce();
    });
    setTimeout(() => {
      _modDiag(`[MenuWin] 1.5s 兜底检查 revealed=${revealed} isDestroyed=${mw.isDestroyed()} isLoading=${mw.webContents.isLoading()}`);
      if (!revealed && !mw.isDestroyed()) revealOnce();
    }, 1500);
    if (!mw.webContents.isLoading()) revealOnce(); // 已加载完成（窗口复用）立即显示
  }

  /** 底边锚定 setBounds（2026-11-15 v5.3：可选 forceSize——形象工坊扩窗 260 用） */
  _setPetBoundsAnchored(x: number, bottomY: number, forceSize?: number): void {
    if (!this.petStage || this.petStage.isDestroyed()) return;
    const size = forceSize ?? this._petStageSize().w;
    this.petStage.setBounds({ x: Math.round(x), y: Math.round(bottomY - size), width: size, height: size });
  }

  _applyPetIgnore(): void {
    // 命中穿透 v2（2026-10-23 小M 复测：forward 转发两次实测失活→看门狗回退整窗，
    // 220x220 透明区重新挡鼠标 ~250px）。v2 主进程自持轮询驱动（无 forward 依赖）：
    // 光标 vs 本体矩形 → 命中=整窗交互 / 未命中=整窗穿透（透明区让行下层）。
    // hover 链路：命中沿变化时 sendInputEvent 合成 mousemove（不经 OS 转发，
    // 免疫 GPU 崩溃场景的静默失效）。附带置顶自愈。
    const win = this.petStage;
    if (!win || win.isDestroyed()) return;
    // 恒交互终审（2026-11-02 拖拽失效根因闭环）：GetAsyncKeyState(VK_MENU) 探针在
    // 鼠标事件期间假阳性（raw=0x8000，今日 10+ 次）→ petStage 跟随切穿透 →
    // mousedown 被 OS 吞（全天 mousedown=1 合成/44 mouseup 真实）→ 拖拽失效。
    // petStage 恒交互（ignore 恒 false）；Alt 穿透保留于主面板（edge-detector 不变）。
    // 命中穿透 v3（2026-11-03 B2，小M 批准推翻 34b9fe4 恒交互——透明区 81% 占位修复）：
    // 决策收敛到 pet-manager.computePetIgnore 纯函数（可测）。三重守卫防丢 mousedown：
    // ① dragging 一票交互（新增，v2 缺失即 34b9fe4 消防的根因）；
    // ② ctxOpen 一票交互（菜单点击不被穿透吞）；
    // ③ Alt 恒不参与（34b9fe4 真正根因=探针假阳性，由「永不跟 Alt」结构性保留，
    //    与主面板 Alt 穿透完全解耦——edge-detector 不变）。
    // 显示后宽限期（2026-11-19 二次修复）：show 后 ~900ms 强制整窗交互，
    // 覆盖「显示后鼠标从别处移入、首次 mousedown 落在穿透窗被吞」的场景。
    // 宽限期只压 ignore（让鼠标进得来），不改 _petCursorOnModel 轮廓语义；
    // 到期后自然回落 computePetIgnore 轮廓判定，透明区继续让行。
    const inGrace = isInPetShowGrace(Date.now(), this._petShownAt, this._petShowGraceMs);
    const ignore = inGrace ? false : computePetIgnore({
      altActive: this._petAltActive,
      ctxOpen: this._petCtxOpen,
      cursorOnModel: this._petCursorOnModel,
      dragging: this._petDragOffset != null,
    });
    try {
      if (ignore !== this._petLastIgnoreApplied) {
        this._petLastIgnoreApplied = ignore;
        _modDiag('[Pet] 穿透模式 → ' + (ignore ? '穿透（透明区让行）' : '交互（宠物本体命中）')
          + ' [onModel=' + this._petCursorOnModel + ' ctx=' + this._petCtxOpen + ' drag=' + (this._petDragOffset != null) + ']');
        this._diagExStyle(win, 'flip→' + (ignore ? '透' : '互')); // B1b：翻转时刻的 Win32 风格实证
      }
      win.setIgnoreMouseEvents(ignore); // 无 forward：hover 由主进程合成 mousemove 驱动
    } catch (_) { /* 销毁竞态静默 */ }
    this._ensurePetHitPoll();
  }

  /**
   * 同步探测一次光标命中并（沿变化时）翻转穿透态（2026-11-19 桌宠显示后鼠标延迟修复）。
   * 三个调用点共用：显示瞬间同步探测 / body-rect 到位立即重判 / 150ms 兜底轮询——
   * 判定统一收敛到 computePetHit 纯函数，杜绝三处口径分叉。
   * 关键兜底：body-rect 尚未上报时 computePetHit 回退整窗命中——保证显示瞬间
   * 鼠标就在窗口内时立即判为交互（旧实现轮询 `if(!bodyRect) return` 短路 → 全窗穿透）。
   */
  _probePetCursorHit(): void {
    const win = this.petStage;
    if (!win || win.isDestroyed()) return;
    if (this._petCtxOpen || this._petAltActive) return; // 交互/Alt 态由既有逻辑管
    if (this._petDragOffset) return; // B2 守卫：拖拽手势中不翻转（150ms 翻转吞 mousedown）
    const cur = screen.getCursorScreenPoint();
    const b = win.getBounds();
    const hit = computePetHit(cur, b, this._petBodyRect, this._petCursorOnModel);
    if (hit !== this._petCursorOnModel) {
      this._petCursorOnModel = hit;
      _modDiag('[Pet] probe hit=' + hit + ' cur=(' + cur.x + ',' + cur.y + ') win=(' + b.x + ',' + b.y + ' ' + b.width + 'x' + b.height + ') body=' + JSON.stringify(this._petBodyRect));
      this._applyPetIgnore();
      // hover 链路：命中沿变化合成 mousemove（渲染层 reportHit 触发进入/离开语义）
      try {
        win.webContents.sendInputEvent({ type: 'mouseMove', x: Math.round(cur.x - b.x), y: Math.round(cur.y - b.y) });
      } catch (_) { /* 竞态静默 */ }
    }
  }

  /** 命中穿透轮询（150ms，惰性启动）：置顶/显隐自愈 + 命中兜底探测（2026-10-23 / 11-19） */
  _ensurePetHitPoll(): void {
    if (this._petHitPollId) return;
    this._petHitPollId = setInterval(() => {
      const win = this.petStage;
      if (!win || win.isDestroyed()) return;
      // 置顶自愈：模式切换/hide→show 周期可能掉出 topmost 带，50ms 内补回
      if (!win.isAlwaysOnTop()) {
        win.setAlwaysOnTop(true, 'screen-saver');
      }
      // 显隐自愈（2026-11-04 Bug：桌宠不稳定不显示/疑似未置顶）：取证 TOPMOST 恒 true，
      // 非置顶不成立；主嫌疑是 setOnShown 隐藏 ↔ setOnHidden 召回的时序缝隙。
      // 面板已收起但舞台不可见 → 幂等重 show（showInactive 不夺焦）。
      if (!win.isVisible()) {
        const panelVisibleNow = this.edgeDetector ? this.edgeDetector.isWindowVisible : false;
        if (!panelVisibleNow) {
          this._showPetWindow();
        }
      }
      // 命中判定（含迟滞 + body-rect 兜底），与显示瞬间探测同口径。
      // 轮询间隔 150→50ms（2026-11-19 二次修复）：鼠标从别处移入本体后更快翻回交互，
      // 降低「等半天」感知；置顶/显隐自愈同频受益。
      this._probePetCursorHit();
      // 显示宽限期结束边沿（2026-11-19 二次修复）：宽限期内 ignore 被强制 false，
      // 若光标一直在透明区，probe 因 hit 未变不会重判 → 透明区长期不穿透。
      // 检测 true→false 边沿，到期强制重算一次 ignore，恢复轮廓让行语义。
      const graceNow = isInPetShowGrace(Date.now(), this._petShownAt, this._petShowGraceMs);
      if (this._petGraceWasActive && !graceNow) {
        this._applyPetIgnore();
      }
      this._petGraceWasActive = graceNow;
    }, 50);
  }

  /** 销毁桌宠舞台（切回贴边/纯隐藏时；拖拽中间态一并清） */
  _destroyPetStage(): void {
    if (this._petHitPollId) { clearInterval(this._petHitPollId); this._petHitPollId = null; }
    this._petBodyRect = null;
    this._petDragOffset = null;
    this._petDragOffset = null;
    if (this._petShowFallback) { clearTimeout(this._petShowFallback); this._petShowFallback = null; }
    if (this.petStage && !this.petStage.isDestroyed()) this.petStage.destroy();
    this.petStage = null;
    this._petAltActive = false;
    this._petCursorOnModel = false;
  }

  /** 桌宠右键菜单（原生 Menu，popup 于舞台窗口） */
  /** 桌宠右键菜单已迁移到渲染层 HTML 实现（pet:open-ctx / pet:close-ctx + pet:ctx-show）——
   *  原生 Menu 无法「失去鼠标焦点自动关闭」（2026-10-14 小M 需求） */

  /** 关于页（2026-09-30）：复用欢迎 overlay（渲染层 about 模式）；窗口不可用回退原生对话框 */
  _showAboutDialog() {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      // BUG1（2026-10-11）：托盘触发时面板可能贴边收起——先唤出主界面再发 IPC，
      // 否则 about:show 发进隐藏窗口什么都看不到；forceShow 兼取消在跑的隐藏倒计时
      if (this.edgeDetector) {
        this.edgeDetector.forceShow();
      } else {
        this.mainWindow.show();
      }
      this.mainWindow.webContents.send('about:show', app.getVersion());
      return;
    }
    const { dialog } = require('electron');
    dialog.showMessageBox({
      type: 'info',
      title: '关于 ClipSense',
      message: `ClipSense v${app.getVersion()}`,
      detail: '剪贴板历史助手\n复制内容自动归档，搜索历史剪贴板，并将选中的内容快速粘贴到原目标窗口。\n\n© 小M & 爪爪 🐾',
      buttons: ['确定'],
    });
  }

  /**
   * 检查更新独立窗口（2026-12-01）：托盘「检查更新」改为开窗，视觉对齐「关于」卡片，
   * 下载时实时显示进度条（原气泡通知无进度、下载静默）。
   * 懒创建单例；无边框 + 居中 + 可关闭（失焦不隐藏：下载中切走仍需看到进度）；
   * 数据走现有 update-check/download/install IPC，进度由 event.sender 精确推到本窗。
   * 保留「绝不静默安装」语义：安装必须窗口内点「安装并重启」+ 二次确认。
   */
  _showUpdateWindow(): void {
    if (!this.updateWindow || this.updateWindow.isDestroyed()) {
      const win = new BrowserWindow({
        // 2026-12-02 二轮收紧（demo CDP 实测确认）：420×500 → 360×420 → 320×360。
        // 锚点：探针实测去掉 .foot 的 margin-top:auto 后，常态内容底 315.5px、
        // 下载态 330.6px，320×360 留 29~44px 余量；ready 含撤销警告内容底 375px，
        // 由渲染层发 update:resize 请主进程临时 setBounds 增高到 392px 容纳。
        width: 320,
        height: 360,
        frame: false,
        transparent: false,
        resizable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: false,
        center: true,
        show: false,
        backgroundColor: '#f5f6fa',
        webPreferences: {
          nodeIntegration: true,
          contextIsolation: false,
          sandbox: false,
        },
      }) as unknown as MenuWindowWindow;
      win.loadFile(path.join(__dirname, '../renderer/update-window.html'));
      // 更新窗口 DevTools 自动弹（2026-12-02）：懒创建，首次加载完成后若
      // config.updateWindowDebugMode=true 且 start:dev 则打开，与其他三处调试开关同口径。
      win.webContents.on('did-finish-load', () => {
        if (!this._debugAllowed() || !this._updateWindowDebugMode) return;
        if (win.isDestroyed()) return;
        try { win.webContents.openDevTools({ mode: 'detach' }); _modDiag('[UpdateWindow] DevTools opened (config)'); } catch (_) { }
      });
      // DevTools 被直接关窗（非经托盘开关）：复位开关，避免下次开窗又自动弹。
      win.webContents.on('devtools-closed', () => {
        if (this._updateWindowDebugMode) {
          this._updateWindowDebugMode = false;
          try { this.storage._writeConfig({ updateWindowDebugMode: false }); } catch (_) { }
          _modDiag('[UpdateWindow] DevTools closed directly; debug toggle reset');
        }
      });
      win.on('closed', () => { this.updateWindow = null; });
      this.updateWindow = win;
    }
    const win = this.updateWindow!;
    // 主题色：开窗时注入（_applyThemeToWindows 只覆盖创建时已存在的窗口，懒创建需补）
    this._hookThemeInjection(win);
    win.center();
    win.show();
    win.focus();
  }

  /**
   * 构建「历史上限」子菜单
   */
  _buildMaxHistorySubmenu() {
    const options = [100, 200, 500, 1000, 5000];
    const current = this.monitor ? this.monitor.maxHistory : 500;
    return options.map(opt => {
      const node: Record<string, unknown> = {
        label: `${opt} 条`,
        type: 'radio',
        checked: current === opt,
      };
      // 调小上限会不可逆裁剪历史（含超出 PIN_LIMIT 的置顶项），要求就地二次确认。
      // 调大与点当前值不触发裁剪，直接生效。
      if (opt < current) {
        node.confirm = {
          title: `历史上限改为 ${opt} 条？`,
          message: `超出 ${opt} 条的旧记录会被永久裁剪（置顶项最多保留 10 条），此操作不可撤销。`,
          okText: '确认调整',
          cancelText: '取消',
        };
      }
      node.click = () => {
        this.monitor.setMaxHistory(opt);
        this.storage.setMaxHistory(opt);
        this.pushHistory();
      };
      return node;
    });
  }

  /**
   * 构建「自动隐藏倒计时」子菜单
   */
  /**
   * 构建「穿透透明度」子菜单（2026-11-02，小M 提出）：Alt 穿透激活时面板降到的
   * 透明度档位。持久化 storage config.passthroughOpacity（null=默认 0.5，菜单显示「默认」单选）。
   * 档位设计：0.7（浅，仅轻微提示）/ 0.5（默认）/ 0.35（深，近似倒计时透视档）。
   * 文案沿托盘既有惯例硬编码中文。
   */
  _getPassthroughOpacity(): number | null {
    try {
      const v = this.storage._readConfig().passthroughOpacity;
      if (typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 1) return v;
    } catch (_) { /* 读取失败回落默认 */ }
    return null;
  }

  _setPassthroughOpacity(v: number | null): void {
    try { this.storage._writeConfig({ passthroughOpacity: v }); } catch (_) { /* 持久化失败不阻断 */ }
    if (this.edgeDetector) this.edgeDetector.setPassthroughOpacity(v);
    // 不再 initTray()（2026-12-02 批次三 M7）：托盘模板（_trayTemplate 及各 _build*Submenu）
    // 没有任何项依赖本值——滑块是渲染层节点，数值走 tray-menu:init 负载单独下发，无需重建
    // 托盘图标来「刷新单选态」。此前每次调用都销毁重建托盘，而滑块每个 input 事件都会调到
    // 这里，拖一次重建几十次（无意义的托盘图标闪烁/泄漏风险）。
  }

  /** 固定档透明度（2026-11-16 滑块窗）：读 config，null=默认 60% */
  _getPinnedOpacity(): number | null {
    try {
      const v = this.storage._readConfig().pinnedOpacity;
      if (typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 1) return v;
    } catch (_) { /* 读取失败回落默认 */ }
    return null;
  }

  _setPinnedOpacity(v: number | null): void {
    try { this.storage._writeConfig({ pinnedOpacity: v }); } catch (_) { /* 持久化失败不阻断 */ }
    if (this.edgeDetector) this.edgeDetector.setPinnedOpacity(v);
  }

  /** 固定窗口状态（2026-12-02 小M）：读 config.windowPinned，未设置/读失败=false（老用户体验不变） */
  _getWindowPinned(): boolean {
    try { return this.storage._readConfig().windowPinned === true; } catch (_) { return false; }
  }

  /** 固定窗口状态写入（2026-12-02 小M）：false 也落盘——取消固定同样要记忆，
   *  否则重启会回退为上次固定态；托盘 checkbox 与渲染层 IPC 同走此处。 */
  _setWindowPinned(pinned: boolean): void {
    try { this.storage._writeConfig({ windowPinned: !!pinned }); } catch (_) { /* 持久化失败不阻断 */ }
    if (this.edgeDetector) this.edgeDetector.setPinned(!!pinned);
  }

  // ========== 用户自定义主题色（2026-11-19） ==========
  /** 读取持久化色号：null / 非法配置一律回落默认紫（由 deriveTheme 兜底） */
  _getThemeColor(): string | null {
    try { return normalizeHex(this.storage._readConfig().themeColor); }
    catch (_) { return null; }
  }

  /**
   * 写入色号 + 全窗口生效。
   * null = 恢复默认（config 存 null，渲染回落 #6c5ce7）。
   * 广播 theme:changed 让选择器 UI 同步（多窗口可能同时开着托盘浮窗）。
   */
  _getBackgroundPattern(): unknown {
    try { return normalizeBackgroundPattern(this.storage._readConfig().backgroundPattern ?? DEFAULT_BACKGROUND_PATTERN); }
    catch (_) { return DEFAULT_BACKGROUND_PATTERN; }
  }

  _setBackgroundPattern(input: unknown): void {
    let current: Record<string, unknown> = {};
    try { current = this.storage._readConfig(); } catch (_) { /* use empty config */ }
    const next = updateBackgroundPattern(current, input);
    try { this.storage._writeConfig({ backgroundPattern: next.backgroundPattern }); } catch (_) { /* persistence failure does not block rendering */ }
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send('background-pattern:changed', next.backgroundPattern);
    }
  }

  _getThemeOverrides(): { themeColor: string | null; themeBorderColor: string | null; themeTitleColor: string | null } {
    try {
      const cfg = this.storage._readConfig();
      return {
        themeColor: normalizeHex(cfg.themeColor),
        themeBorderColor: normalizeHex(cfg.themeBorderColor),
        themeTitleColor: normalizeHex(cfg.themeTitleColor),
      };
    } catch (_) {
      return { themeColor: null, themeBorderColor: null, themeTitleColor: null };
    }
  }

  _setThemeColor(input: unknown): void {
    this._setThemeOverride('accent', input);
  }

  /** byAuto=true 表示来自定时器：保留自动开关并打标记，供浮窗重置倒计时；
   *  用户手动改主色（accent）时先停表，再持久化/广播。 */
  _setThemeOverride(kind: 'accent' | 'border' | 'title', input: unknown, byAuto = false): void {
    const key = kind === 'accent' ? 'themeColor' : kind === 'border' ? 'themeBorderColor' : 'themeTitleColor';
    const hex = input == null ? null : normalizeHex(input);
    if (kind === 'accent' && !byAuto) this._stopThemeAutoByManualChange();
    // 兼容既有 themeColor 持久化口径：_writeConfig({ themeColor: hex })
    try { this.storage._writeConfig({ [key]: hex }); } catch (_) { /* 持久化失败不阻断 */ }
    for (const w of BrowserWindow.getAllWindows()) this._hookThemeInjection(w);
    const state = { ...this._getThemeOverrides(), byAuto };
    for (const w of BrowserWindow.getAllWindows()) {
      // legacy broadcast shape: w.webContents.send('theme:changed', hex)
      if (!w.isDestroyed()) w.webContents.send('theme:changed', state);
    }
    // 托盘图标跟随主题色（2026-11-30）：手动改色与定时换色都走本入口，
    // 包括恢复默认（state.themeColor=null → 回落默认紫）。
    this._applyTrayIconTheme(state.themeColor);
  }

  // ========== 主题色定时自动切换（2026-11-30） ==========
  /** 读取配置：缺字段/脏数据一律由 normalizeAutoConfig 收敛到默认值 */
  _getThemeAutoConfig(): ReturnType<typeof normalizeAutoConfig> {
    try { return normalizeAutoConfig(this.storage._readConfig().themeAuto); }
    catch (_) { return normalizeAutoConfig(null); }
  }

  /** 合并写入配置 → 重启调度器 → 广播给所有托盘浮窗（含下次切换时刻） */
  _setThemeAutoConfig(patch: unknown): void {
    const current = this._getThemeAutoConfig();
    const extra = patch && typeof patch === 'object' && !Array.isArray(patch)
      ? patch as Record<string, unknown>
      : {};
    const next = normalizeAutoConfig({ ...current, ...extra });
    try { this.storage._writeConfig({ themeAuto: next }); } catch (_) { /* 持久化失败不阻断切换 */ }
    this.themeAutoScheduler?.configure(next);
    const broadcast = { config: next, nextAt: this.themeAutoScheduler?.nextAt() ?? null };
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send('theme:auto:changed', broadcast);
    }
  }

  /** 启动调度器：定时器回调里先记游标、再由 _setThemeOverride 广播换色（byAuto 不关表） */
  _initThemeAuto(): void {
    this.themeAutoScheduler = new ThemeAutoScheduler((color, cursor) => {
      this._setThemeAutoConfig({ cursor });
      this._setThemeOverride('accent', color, true);
    });
    this.themeAutoScheduler.configure(this._getThemeAutoConfig());
  }

  /** 用户手动改主题色 → 停掉自动切换，避免刚选的颜色马上被下一轮覆盖 */
  _stopThemeAutoByManualChange(): void {
    if (!this._getThemeAutoConfig().enabled) return;
    this._setThemeAutoConfig({ enabled: false });
  }

  /** 单窗口注入主题 CSS 变量（渲染层 :root 默认值被内联 style 覆盖） */
  _applyThemeToWindow(win: MenuWindowWindow): void {
    if (!win || win.isDestroyed() || !win.webContents) return;
    const state = this._getThemeOverrides();
    const script = themeInjectScript(deriveTheme(state.themeColor, {
      border: state.themeBorderColor,
      title: state.themeTitleColor,
    }));
    win.webContents.executeJavaScript(script).catch(() => { /* 加载竞态静默，下一钩子重试 */ });
  }

  /** 注入时机守卫：仍在加载的窗口挂首帧钩子，已加载的立即注入（避免启动竞态丢色） */
  _hookThemeInjection(win: MenuWindowWindow): void {
    if (!win || win.isDestroyed() || !win.webContents) return;
    if (win.webContents.isLoading()) {
      win.webContents.once('did-finish-load', () => this._applyThemeToWindow(win));
    } else {
      this._applyThemeToWindow(win);
    }
  }

  /** 所有现存窗口注入（启动时 + 改色时） */
  _applyThemeToWindows(): void {
    for (const w of BrowserWindow.getAllWindows()) this._hookThemeInjection(w);
  }

  _buildHideDelaySubmenu() {
    const options = [
      { label: '3 秒', value: 3000 },
      { label: '5 秒', value: 5000 },
      { label: '10 秒', value: 10000 },
      { label: '15 秒', value: 15000 },
      { label: '30 秒', value: 30000 },
    ];
    const current = this.edgeDetector ? this.edgeDetector.hideDelay : 3000;
    return options.map(opt => ({
      label: opt.label,
      type: 'radio',
      checked: current === opt.value,
      click: () => {
        if (this.edgeDetector) this.edgeDetector.setHideDelay(opt.value);
      },
    }));
  }

  /**
   * 组装传给语义引擎的标签开关（2026-12-02 托盘优化）：自动打标签总开关/单项 +
   * 独立「AI 语义标签」开关合并成同一份 options，引擎只用它过滤语义标签产出。
   */
  _semanticTagOptions() {
    return {
      ...this.storage.getTagSettings(),
      semanticTagsEnabled: this.storage.getSemanticTagsEnabled(),
    };
  }

  /**
   * AI 智能识别总开关（2026-12-02 托盘优化，已从平级移入「自动打标签」子菜单）：
   * 控制引擎启停 + Todo 打分 + 语义标签。关闭时 clearSemanticResults 清全部语义
   * 结果，重开后新入库条目重新分析（存量不回溯，避免全量重推理）。
   */
  _applySemanticEnabled(enabled: boolean): void {
    const next = !!enabled;
    this.storage.setSemanticEnabled(next);
    semanticEngine.setEnabled(next);
    if (!next) this.monitor.clearSemanticResults();
    this.pushHistory();
    console.log(`[Semantic] AI 智能识别已${next ? '开启' : '关闭'}`);
  }

  /**
   * AI 语义标签开关（2026-12-02 托盘优化）：只控语义标签产出，引擎照跑、
   * Todo 打分保留。关闭时仅清 semantic 来源标签（clearSemanticTags），
   * 不动 semanticScore；重开后新条目重新产出语义标签。
   */
  _applySemanticTagsEnabled(enabled: boolean): void {
    const next = !!enabled;
    this.storage.setSemanticTagsEnabled(next);
    semanticEngine.setTagOptions(this._semanticTagOptions());
    if (!next) this.monitor.clearSemanticTags();
    this.pushHistory();
    console.log(`[Semantic] AI 语义标签已${next ? '开启' : '关闭'}`);
  }

  /**
   * 构建「自动打标签」子菜单（2026-12-02 优化版）
   *
   * 结构：[AI 智能识别] [AI 语义标签] ── [总开关] ── 语义组(含 AI 推断标注) ── 五组规则标签。
   * 三层开关职责：
   *   - AI 智能识别 = 引擎总闸（Todo 打分 + 语义标签），关则清全部语义结果；
   *   - AI 语义标签 = 只控语义标签产出，引擎照跑、Todo 打分保留；
   *   - 总开关/单项 = 规则 + 语义标签共用的传统打标开关。
   * meeting/todo 按来源单独成组并标注「（含 AI 推断）」，让用户看懂哪些标签
   * 有语义成分。主进程不做动态置灰/菜单重建，只随项下发 dependsOn / disabled
   * 依赖数据（2026-12-02 批次三 M2），由渲染层置灰并按 dependsOn 联动恢复。
   * 三个开关关闭前附 confirm 配置（2026-12-02 批次三 M1）：关闭会立即清历史数据里的
   * 语义标签 / Todo 打分且不可恢复，文案范围严格对齐各自 apply 的实际清除范围。
   * 文案沿托盘既有惯例硬编码中文（托盘当前无 i18n，既有债务，不在本期扩散）。
   */
  _buildTagSettingsSubmenu() {
    const s = this.storage.getTagSettings();
    const apply = (next: IndexTagSettings): void => {
      this.storage.setTagSettings(next);
      this.monitor.setTagOptions(next);
      semanticEngine.setTagOptions(this._semanticTagOptions()); // 合并 AI 语义标签开关
      // 语义标签回退（2026-12-02 P0；同日解耦）：总开关关闭清全部 semantic 标签，
      // 单项关闭只清该标签；rule 来源与无 meta 旧数据保留。semanticScore 不动。
      const disabled = Object.keys(next.tags || {}).filter((id) => (next.tags as Record<string, boolean>)[id] === false);
      if (next.enabled === false) this.monitor.clearSemanticTags();
      else if (disabled.length > 0) this.monitor.clearSemanticTags(disabled);
      this.pushHistory();
      if (this.mainWindow && !this.mainWindow.isDestroyed()) {
        this.mainWindow.webContents.send('tag-settings-updated', next);
      }
    };
    // 开关状态快照一次（2026-12-02 批次三 M1/M2）：confirm 已无条件附带（2026-12-02 收尾 F1，
    // 开/关方向裁剪下沉渲染层按新选中态执行），快照供 dependsOn/disabled 与勾选态使用。
    const semanticOn = this.storage.getSemanticEnabled();
    const semanticTagsOn = this.storage.getSemanticTagsEnabled();
    const masterOn = s.enabled !== false;
    const items: Array<Record<string, unknown>> = [
      {
        label: 'AI 智能识别',
        type: 'checkbox',
        checked: semanticOn,
        // 关闭前确认（2026-12-02 批次三 M1）：关闭会立即清除全部历史的语义标签 + Todo 打分
        // （_applySemanticEnabled → clearSemanticResults），重开不恢复、只对新复制内容生效，
        // 此前无任何确认、误点即丢。无条件附 confirm（2026-12-02 收尾 F1）：菜单点完不关窗，
        // 同一次打开内关→开→关时第二次（关闭）点击会落在打开时快照的无 confirm 节点上，
        // 语义标签被无确认清除；方向裁剪改由渲染层按新选中态执行（开启方向不弹确认）。
        confirm: {
          title: '关闭 AI 智能识别？',
          message: '会立即清除全部历史记录的 AI 语义标签和 Todo 打分（规则标签保留），重新开启不会恢复，只对新复制的内容生效。',
          okText: '确认关闭',
          cancelText: '取消',
        },
        click: (menuItem: { checked: boolean }) => this._applySemanticEnabled(menuItem.checked),
      },
      {
        label: 'AI 语义标签',
        type: 'checkbox',
        checked: semanticTagsOn,
        // 关闭前确认（2026-12-02 批次三 M1）：只清全部历史的 AI 语义标签（clearSemanticTags
        // 不带 ids），Todo 打分保留，重开不恢复——范围比「AI 智能识别」窄，文案不得混用。
        // 无条件附带（2026-12-02 收尾 F1），同「AI 智能识别」。
        confirm: {
          title: '关闭 AI 语义标签？',
          message: '会立即清除全部历史记录的 AI 语义标签（Todo 打分保留），重新开启不会恢复，只对新复制的内容生效。',
          okText: '确认关闭',
          cancelText: '取消',
        },
        // 依赖置灰（M2）：引擎总闸（AI 智能识别）关着时本项点了也不产出。
        dependsOn: 'AI 智能识别',
        disabled: !semanticOn,
        click: (menuItem: { checked: boolean }) => this._applySemanticTagsEnabled(menuItem.checked),
      },
      { type: 'separator' },
      {
        label: '总开关',
        type: 'checkbox',
        checked: masterOn,
        // 关闭前确认（2026-12-02 批次三 M1）：apply(enabled:false) 清全部历史的 semantic 来源
        // 标签；各标签的勾选设置（tags）原样保留，重开不恢复。无条件附带（2026-12-02 收尾 F1），
        // 同「AI 智能识别」。
        confirm: {
          title: '关闭自动打标签总开关？',
          message: '会立即清除全部历史记录的 AI 语义标签，各标签的勾选设置保留，重新开启不会恢复。',
          okText: '确认关闭',
          cancelText: '取消',
        },
        click: (menuItem: { checked: boolean }) => {
          const cur = this.storage.getTagSettings();
          apply({ ...cur, enabled: menuItem.checked });
        },
      },
      { type: 'separator' },
    ];
    // 标签分组（拍板 #3：平铺 + 分隔线，非二级菜单）。
    // 2026-09-30 通用化扩展：v2 12 类 + v1.0.7 新增 10 类 = 22 类，五组分隔线。
    // ⚠️ 维护提示：新增标签类型时必须同步本清单 + tag-utils.js 的 TAG_PRIORITY
    //   + normalizeEnabled 开关 + i18n 的 tagXxx key（四处，缺一处即托盘/筛选/UI 失联）。
    const tagGroups = [
      [ // 语义可产出（2026-12-02 按来源分组：meeting/todo 单独成组 + 标注 AI 推断）
        { id: 'meeting', label: '会议日程（含 AI 推断）' },
        { id: 'todo', label: '待办（含 AI 推断）' },
      ],
      [ // 基础（v1 通用类；代码片段为 v1 粗桶，随 v1 标签留在本组）
        { id: 'link', label: '链接' },
        { id: 'email', label: '邮箱' },
        { id: 'otp', label: '验证码' },
        { id: 'snippet', label: '代码片段' },
      ],
      [ // 生活通用（v1.0.7 新增，PRD §2.1）
        { id: 'tracking', label: '快递单号' },
        { id: 'phone', label: '手机号' },
        { id: 'address', label: '地址' },
      ],
      [ // 开发（结构类，v2 新增除 path 外含 cmd/stack/config/ip/hash）
        { id: 'cmd', label: '命令行' },
        { id: 'stack', label: '堆栈日志' },
        { id: 'config', label: '配置' },
        { id: 'ip', label: 'IP 地址' },
        { id: 'hash', label: '哈希指纹' },
        { id: 'path', label: '文件路径' },
      ],
      [ // 设计与标识（v1.0.7 新增）
        { id: 'uuid', label: 'UUID' },
        { id: 'color', label: '颜色值' },
      ],
      [ // 安全与凭据
        { id: 'sensitive', label: '敏感信息' },
        { id: 'vuln', label: '漏洞编号' },
        { id: 'urlcred', label: '账号凭据' },
        { id: 'bankcard', label: '银行卡' },
        { id: 'idcard', label: '身份证' },
      ],
    ];
    tagGroups.forEach((group, gi) => {
      if (gi > 0) items.push({ type: 'separator' });
      for (const def of group) {
        items.push({
          label: def.label,
          type: 'checkbox',
          checked: !s.tags || s.tags[def.id] !== false,
          // 依赖置灰（2026-12-02 批次三 M2）：总开关关着时各标签项点了也不生效（规则 +
          // 语义标签共用的传统打标开关被总闸压住），此前无依赖信息、照常可点，用户以为
          // 设置坏了。下发 dependsOn/disabled 交渲染层置灰；总开关重新勾选后由渲染层按
          // dependsOn 联动恢复可点，主进程不重建菜单。
          dependsOn: '总开关',
          disabled: !masterOn,
          click: (menuItem: { checked: boolean }) => {
            const cur = this.storage.getTagSettings();
            apply({ ...cur, tags: { ...cur.tags, [def.id]: menuItem.checked } });
          },
        });
      }
    });

    // 自定义标签规则（二期 P2，2026-10-11）：动态区（托盘硬编码 zh 为既有惯例）
    const customRules = this.storage.getCustomRules();
    if (customRules.length > 0) {
      items.push({
        label: '自定义标签',
        submenu: [
          ...customRules.map(r => ({
            label: `${r.name}${r.enabled ? '' : '（已关）'}`,
            type: 'checkbox',
            checked: r.enabled,
            // 依赖置灰（2026-12-02 收尾 F2）：自定义规则打标同样受总开关门控 ——
            // tag-utils.ts computeTags 第⑨段 `if (masterOn && Array.isArray(options.customRules))`
            // （clipboard-monitor.ts 打标路径把总开关后的 settings 与 customRules 一并传入），
            // 总开关关着时规则项点了也不产出。与 22 个内置标签项同口径补 dependsOn / disabled，
            // 初始 disabled 按当前总开关状态；重开总开关后由渲染层按 dependsOn 联动恢复。
            dependsOn: '总开关',
            disabled: !masterOn,
            click: (menuItem: { checked: boolean }) => {
              const cur = this.storage.getCustomRules();
              const next = cur.map(x => x.id === r.id ? { ...x, enabled: menuItem.checked } : x);
              this.storage.setCustomRules(next);
              this.monitor.setCustomRules(next);
              this.pushHistory();
              this._broadcastTagRulesUpdated();
            },
          })),
          { label: '打开管理面板', click: () => {
            if (this.mainWindow && !this.mainWindow.isDestroyed()) {
              // 同 _showAboutDialog 的 BUG1（2026-10-11）：托盘触发时面板可能贴边收起/隐藏，
              // 只发 IPC 会把管理面板开进看不见的窗口（用户感知为「点了没反应」）——先唤出主界面。
              if (this.edgeDetector) this.edgeDetector.forceShow();
              this.mainWindow.webContents.send('tag-rules-manager:open');
            }
          } },
        ],
      });
    }
    return items;
  }

  /**
   * 统一唤出主面板（2026-12-11 关窗恢复修复）。
   * second-instance / activate / 托盘等外部入口此前直接 mainWindow.show()：
   * 窗口已销毁时会抛 "Object has been destroyed"，且绕过 EdgeDetector 的
   * 位置夹紧、透明度与状态同步。统一改走 forceShow，销毁态由内部早退兜底。
   */
  _summonMainPanel(focusOnShow = false): void {
    if (this.edgeDetector) {
      this.edgeDetector.forceShow(null, focusOnShow);
      return;
    }
    const mw = this.mainWindow;
    if (!mw || mw.isDestroyed()) return;
    mw.showInactive(); // 兜底路径同样不夺焦（对齐 _beginShowTransition）
  }

  toggleWindow() {
    if (this.edgeDetector) {
      this.edgeDetector.toggle();
      return;
    }
    const mw = this.mainWindow;
    if (!mw || mw.isDestroyed()) return;
    if (mw.isVisible()) {
      mw.hide();
    } else {
      mw.showInactive();
    }
  }

  registerShortcut() {
    // F12 调试切换（2026-11-05 小M「调试模式不生效」辅助）：切换主面板 DevTools，
    // 无需进托盘翻菜单。生产模式同样可用（排查需要）。
    globalShortcut.register('F12', () => {
      // 2026-11-16 小M：F12 调试快捷键仅限 start:dev（与托盘调试项同口径）
      // npm start（未设 NODE_ENV）与打包版均不注册生效——杜绝 start 模式冒出调试入口
      if (!this._debugAllowed()) return;
      const mw = this.mainWindow;
      if (!mw || mw.isDestroyed()) return;
      // isDevTC：DevTools 是否已开（webContents.capturePage 不可靠，用 devToolsWebContents 判定）
      const devOpen = (mw.webContents as unknown as { devToolsWebContents?: { isDestroyed(): boolean } }).devToolsWebContents
        && !(mw.webContents as unknown as { devToolsWebContents: { isDestroyed(): boolean } }).devToolsWebContents.isDestroyed();
      if (devOpen) { mw.webContents.closeDevTools(); }
      else { mw.webContents.openDevTools({ mode: 'detach' }); }
    });
    // Alt+V 唤出（V = clipboard 语义）
    const ok = globalShortcut.register('Alt+V', () => {
      if (this.edgeDetector && this.edgeDetector.isPinned) {
        // 固定态（2026-12-11 小M）：面板常驻可见，toggle→hide 会被 isPinned 守卫
        // 吞掉 → 体感「按了没反应」。改为 ding 唤回：夹紧回工作区 + 置顶 + 动效提示。
        this.edgeDetector.dingFixedPanel();
        return;
      }
      if (this.edgeDetector) {
        // focus=true：显式唤出语义——焦点由 EdgeDetector 在 show 之后消费。
        // 旧版此处 toggle() 后立即 mainWindow.focus()，此时窗口尚隐藏（弹出链异步），
        // focus 是空操作 → 面板出现后不持焦点：首次点击被系统激活吞掉
        //（双击退化成单击 → 「双击输入失灵」）、Ctrl+F 也不可直接用。
        this.edgeDetector.toggle(true);
        if (this.edgeDetector.isWindowVisible) {
          this.pushHistory();
          // 快捷键弹出可能覆盖鼠标当前位置：重置触发条抑制/悬停状态，
          // 否则弹出位置恰在鼠标覆盖区域时按钮点不动（18:21 实验证实的卡死机制）
          this.edgeDetector.resetMouseStateAfterShortcutShow();
        }
      } else {
        this.toggleWindow();
      }
    });
    console.log(`[Spike] 全局快捷键 Alt+V 注册${ok ? '成功' : '失败'}`);

    // 视图切换快捷键（2026-12-16 修复）：改为系统级注册 + IPC 推送。
    // 起因：面板 WS_EX_NOACTIVATE 不夺焦，Alt+V 唤出后渲染层实际收不到 keydown，
    // 上一版走渲染层监听的方案实机失效。全局快捷键不依赖焦点，可靠命中。
    // 组合键 Ctrl+1/2/3/4 由小M 拍板（沿用原承诺）；浏览器切标签冲突已知，用户接受。
    // 仅面板可见时生效（小M 拍板）：隐藏时按键被吞但不动作，不打扰前台。
    const VIEWS_COUNT = 4; // 与 renderer main.ts VIEWS 同步（clipboard/todo/frequent/trash）
    // 平台修饰键：Windows/Linux=Ctrl、macOS=Command，与渲染层状态点 title 提示（Ctrl/⌘）一致。
    const VIEW_MOD = process.platform === 'darwin' ? 'Command' : 'Ctrl';
    for (let i = 1; i <= VIEWS_COUNT; i++) {
      const idx = i - 1;
      const okView = globalShortcut.register(`${VIEW_MOD}+${i}`, () => {
        const ed = this.edgeDetector;
        if (!ed || !ed.isWindowVisible) return; // 隐藏时不动作
        const mw = this.mainWindow;
        if (!mw || mw.isDestroyed()) return;
        try {
          mw.webContents.send('view:shortcut', { index: idx });
        } catch (_) { /* 渲染层销毁竞态静默 */ }
      });
      console.log(`[Spike] 全局快捷键 ${VIEW_MOD}+${i}（切视图）注册${okView ? '成功' : '失败'}`);
    }
  }

  /**
   * 打包常用面板 IPC 返回（2026-12-16）：图片条目只送 thumbnail（载荷瘦身），
   * 附语义簇信息与冷启动标记。
   */
  private _packFrequent(
    items: unknown[],
    groups: Array<{ repId: string; memberIds: string[]; size: number }>,
    coldStart: boolean,
    semantic: boolean
  ): { items: unknown[]; groups: Array<{ repId: string; memberIds: string[]; size: number }>; coldStart: boolean; semantic: boolean } {
    const packed = (items as Array<Record<string, unknown>>).map((it) =>
      it.type === 'image' && it.thumbnail ? { ...it, dataUrl: it.thumbnail } : it
    );
    return { items: packed, groups, coldStart, semantic };
  }

  setupIPC() {
    const {registerActions}: typeof import('./quick-actions') = require('./quick-actions');
    const panel = () => this.mainWindow as unknown as import('electron').BrowserWindow | null;
    const bridge: typeof import('./quick-paste') = require('./quick-paste');
    let pendingTarget: ReturnType<typeof bridge.captureTarget> = null;
    const clearPending = () => {
      bridge.releaseTarget(pendingTarget);
      pendingTarget = null;
    };
    const rememberTarget = () => {
      if (panel()?.isFocused()) return;
      clearPending();
      pendingTarget = bridge.captureTarget();
    };
    panel()?.on('show', rememberTarget);
    panel()?.on('blur', clearPending);
    panel()?.on('hide', clearPending);
    const closeActions = registerActions({
      window: panel,
      history: () => this.monitor.getHistory(),
      write: result => this.monitor.writeActionResult(result),
      hold: active => this.edgeDetector?.setOverlayActive(active),
      capture: () => {
        rememberTarget();
        const target = pendingTarget;
        pendingTarget = null;
        return {
          release: () => bridge.releaseTarget(target),
          paste: async write => {
            if (!target) return false;
            if (process.platform === 'darwin' && panel()?.isFocused()) {
              panel()?.blur();
              await new Promise(resolve => setTimeout(resolve, 100));
            }
            return bridge.pasteTarget(target, write);
          },
        };
      },
    });
    this.disposeQuickActions = () => {
      clearPending();
      closeActions();
      const loaded = require.cache[require.resolve('./quick-media')];
      if (loaded) loaded.exports.disposeMedia();
    };
    // 渲染进程拉取历史
    ipcMain.handle('get-history', () => {
      // IPC 载荷瘦身（2026-10-22）：同 pushHistory——图片只送 thumbnail
      return this.monitor.getHistory().map((it) =>
        it.type === 'image' && it.thumbnail ? { ...it, dataUrl: it.thumbnail } : it
      );
    });

    const { searchHistory } = require('./history-search') as typeof import('./history-search');
    ipcMain.handle('search-history', (_event, query: unknown, ids: unknown) =>
      searchHistory(query, ids, () => this.monitor.getHistory()));

    // 习惯常用面板（2026-12-16）：按 copy/paste 习惯 + 语义聚类组装 Top-N 常贴条目。
    // 语义向量不可用时（模型未就绪/未加载/异常）回退纯 frecency 排序，面板照常可用。
    ipcMain.handle('get-frequent', async () => {
      const CANDIDATES = 50;   // 候选上限（embed + 聚类输入）
      const SIM_TH = 0.92;     // 语义聚类阈值（D7 拍板值）
      // 近因加权（2026-12-17 方案 B）：最近 15 分钟内复制/粘贴的条目额外加分，
      // 让「刚复制想马上用」的即时意图进入榜单前列；空对象=用 frecency 模块默认参数
      // （封顶 12 分 / 3 分钟半衰期 / 15 分钟窗口），不改其他 rankFrequent 调用方。
      const candidates = this.monitor.rankFrequentCandidates(CANDIDATES, undefined, {});
      const coldStart = this.monitor.totalPasteCount() === 0;
      const groups: Array<{ repId: string; memberIds: string[]; size: number }> = [];

      // 语义聚类：对每个候选取 512 维向量（缓存命中直接取），失败则整体回退（不聚类）
      let useSemantic = false;
      try {
        if (candidates.length > 1) {
          const withVec = await Promise.all(candidates.map(async (it) => {
            const text = it.text || it.plainText || it.name || '';
            let vector: number[] | null = null;
            if (text) {
              const v = await semanticEngine.embed(text);
              vector = Array.from(v);
            }
            return { id: it.id, vector, _item: it };
          }));
          const clustered = Cluster.clusterByVector(withVec, SIM_TH);
          for (const g of clustered) {
            groups.push({ repId: g.repId, memberIds: g.memberIds, size: g.size });
          }
          // 用簇代表替换候选列表（每簇只留代表，FC 分已在候选中；顺序保持）
          const repIds = new Set(clustered.map((g) => g.repId));
          const semanticItems = candidates.filter((c) => repIds.has(c.id));
          // 聚类后按簇大小微调：同簇多条说明该类内容高频，代表适当提权但不超过原榜单幅度
          const sizeBoost = new Map(clustered.map((g) => [g.repId, g.size]));
          semanticItems.sort((a, b) => {
            const sa = (sizeBoost.get(a.id) || 1) - 1;
            const sb = (sizeBoost.get(b.id) || 1) - 1;
            // 仅在原始分数接近（相邻排名）时用簇大小打破平局，避免簇大小压过习惯分
            return sb - sa;
          });
          // 保持主排序为习惯分（簇大小仅作同分微扰，这里用稳定性：先取交集再回填）
          const order = new Map(candidates.map((c, i) => [c.id, i]));
          semanticItems.sort((a, b) => (order.get(a.id) || 0) - (order.get(b.id) || 0));
          useSemantic = true;
          return this._packFrequent(semanticItems.slice(0, 12), groups, coldStart, true);
        }
      } catch (err) {
        console.warn('[Frequent] 语义聚类失败，回退纯 frecency:', (err as Error).message);
      }
      // 回退：纯习惯分 Top-N，无 groups
      return this._packFrequent(candidates.slice(0, 12), groups, coldStart, useSemantic);
    });

    // 用默认浏览器打开 URL（协议白名单：仅 http/https）
    // 安全：shell.openExternal 对未过滤协议可能拉起任意已注册 handler，
    // file:/javascript:/自定义协议一律拒绝。
    // 形象工坊（2026-11-18 升级）：桌宠菜单 🎨 入口 → 打开应用内 Skills 预览 + 多平台导入浮窗。
    // 旧版（2026-11-13）是用系统浏览器打开 SKILL.md，现由 skills-window 承载预览与导入。
    ipcMain.handle('pet:open-skill', async () => {
      try {
        this._showSkillsWindow();
        return { ok: true };
      } catch (err) {
        return { ok: false, error: (err as Error).message };
      }
    });

    // 形象工坊数据面：读取单个 Skill 全文（供预览窗切换选中项时拉取）
    ipcMain.handle('skills:detail', (_e: unknown, id: unknown) => {
      const skillsRoot = path.join(__dirname, '../../skills');
      return skillsService.readSkill(skillsRoot, id);
    });

    // 形象工坊：在预览窗内展开 skill 的相对路径引用文档（带路径穿越防护）
    ipcMain.handle('skills:reference', (_e: unknown, payload: unknown) => {
      const p = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
      const skillsRoot = path.join(__dirname, '../../skills');
      return skillsService.readReference(skillsRoot, p.skillId, p.ref);
    });

    // 形象工坊：重新检测平台（导入后刷新可用状态）
    ipcMain.handle('skills:platforms', () => skillsService.detectPlatforms());

    // 形象工坊：把一个 Skill 导入到指定 AI 平台（只写目标 skill 子目录，存在先备份）
    ipcMain.handle('skills:import', (_e: unknown, payload: unknown) => {
      const p = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
      const id = p.skillId;
      const platformId = p.platformId;
      if (typeof id !== 'string' || typeof platformId !== 'string') {
        return { ok: false, error: '参数缺失' };
      }
      const platform = skillsService.detectPlatforms().find((x) => x.id === platformId);
      if (!platform || !platform.available) return { ok: false, error: '目标平台未安装' };
      const skillsRoot = path.join(__dirname, '../../skills');
      const safeId = skillsService.sanitizeSkillName(id);
      if (!safeId) return { ok: false, error: '非法 Skill 标识' };
      const srcDir = path.join(skillsRoot, safeId);
      return skillsService.importSkill(srcDir, platform.dir, id);
    });

    // 形象工坊：关闭浮窗
    ipcMain.on('skills:close', () => {
      if (this.skillsWindow && !this.skillsWindow.isDestroyed()) this.skillsWindow.hide();
    });

    ipcMain.handle('open-external', async (event, rawUrl) => {
      if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
        return { ok: false, error: 'URL 为空' };
      }
      let url = rawUrl.trim();
      // 无协议补全：localhost / IP 补 http，其余补 https
      if (!/^https?:\/\//i.test(url)) {
        const prefix = /^(localhost|\d{1,3}(\.\d{1,3}){3})(:\d+)?(\/|$)/i.test(url) ? 'http://' : 'https://';
        url = prefix + url;
      }
      if (!/^https?:\/\//i.test(url)) {
        return { ok: false, error: '仅支持 http/https 链接' };
      }
      try {
        // 二次校验：URL 解析后协议必须是 http/https
        const parsed = new URL(url);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return { ok: false, error: '仅支持 http/https 协议' };
        }
        await shell.openExternal(parsed.href);
        console.log(`[Spike] 已在默认浏览器打开: ${parsed.href}`);
        return { ok: true, url: parsed.href };
      } catch (err) {
        console.warn(`[Spike] 打开链接失败: ${(err as Error).message} (url=${rawUrl})`);
        return { ok: false, error: (err as Error).message };
      }
    });

    // 获取文件的真实系统图标（异步，返回 dataURL）
    ipcMain.handle('open-file-location', async (event, filePath) => {
      if (typeof filePath !== 'string' || !filePath.trim()) {
        return { ok: false, error: '文件路径为空' };
      }
      const normalized = process.platform === 'win32'
        ? filePath.replace(/\//g, '\\')
        : filePath;
      try {
        if (!fs.existsSync(normalized)) {
          return { ok: false, error: '文件不存在或已被移动' };
        }
        shell.showItemInFolder(normalized);
        return { ok: true };
      } catch (err) {
        console.warn(`[Spike] 打开文件位置失败: ${(err as Error).message} (path=${normalized})`);
        return { ok: false, error: (err as Error).message };
      }
    });

    ipcMain.handle('get-file-icon', async (event, filePath) => {
      try {
        if (!filePath || typeof filePath !== 'string') return null;
        // Windows 上 getFileIcon 需要反斜杠正规路径；正斜杠可能失败
        let normalized = filePath;
        if (process.platform === 'win32') {
          normalized = filePath.replace(/\//g, '\\');
        }
        console.log(`[Spike] getFileIcon 入参: "${filePath}" -> 规范化为 "${normalized}"`);
        const icon = await app.getFileIcon(normalized, { size: 'normal' });
        if (icon && !icon.isEmpty()) {
          // console.log(`[Spike] getFileIcon 成功: ${filePath}`);
          return icon.toDataURL();
        }
        console.warn(`[Spike] getFileIcon 返回空图标: ${filePath}`);
        return null;
      } catch (err) {
        console.warn(`[Spike] 获取文件图标失败: ${(err as Error).message} (path=${filePath})`);
        return null;
      }
    });

    // 点击条目：回写剪贴板（按类型分类处理）
    ipcMain.handle('copy-item', (event, id) => {
      const item = this.monitor.getHistory().find(h => h.id === id);
      if (item) {
        const ok = this.monitor.copyToClipboard(item);
        console.log(`[Spike] 已回写剪贴板(${item.type}): ${item.preview}`);
        return ok ? { ok: true } : { ok: false, error: '回写失败' };
      }
      return { ok: false, error: '未找到该条目' };
    });

    // file 条目「复制路径」按钮：写路径文本而非文件本体（回写抑制在 monitor 内）
    ipcMain.handle('copy-item-path', (event, id) => this.monitor.copyItemPath(id));

    // 置顶 toggle（2026-11-11 FR1/FR5）：monitor.togglePin 收敛于 pin-utils 纯函数
    ipcMain.handle('toggle-pin', (event, id: string) => this.monitor.togglePin(id));

    // 剪贴板转 Todo（2026-12-01 D2）：三条 handler 只收 id + 纯数据，不收路径、零出网
    ipcMain.handle('set-item-todo', (event, id: string, todo: unknown) =>
      this.monitor.setItemTodo(id, todo as { title: string; dueText: string; dueLabel: string; priority: 'low' | 'medium' | 'high'; tags: string[]; completed: boolean; createdAt: number; sourceLine?: number }));
    ipcMain.handle('remove-item-todo', (event, id: string) => this.monitor.removeItemTodo(id));
    ipcMain.handle('toggle-todo-complete', (event, id: string) => this.monitor.toggleTodoComplete(id));

    // 待办手动新建 + 提醒窗动作回传（2026-12-07 REQ-待办手动添加与到期提醒）
    // todo:create 只收纯数据（白名单归一化见 _createTodo），零路径、零出网
    ipcMain.handle('todo:create', (_e, todo: unknown) => this._createTodo(todo));
    // todo-notify:action 只认提醒窗自己的页面（评审 R-21：句柄比对 event.sender 与窗口的 webContents）
    ipcMain.on('todo-notify:action', (event, payload: unknown) => {
      if (this._todoNotify?.isSender(event.sender)) this._todoNotify.handleAction(payload);
    });

    // ==================== 图片放大与文件预览（2026-11-30，方案 §4） ====================
    // 安全模型（红线 2）：两个 handler 均只收条目 id（对齐 copy-item id-only 模式），
    // 主进程自查 history 取数据——渲染层永不传路径。

    // 图片全尺寸下发（lightbox 专用）：内存 dataUrl 直返（storage.load 已全量挂回，
    // 见 storage.ts load()；不读盘不解密）。D1A（小M 2026-11-30 拍板）：长边 >2048px
    // 先降采样到 2048 再下发（8K 图 IPC 载荷 ~100MB → ~12MB），返回 downsampled 标记
    // 供渲染层角标「已降采样」。红线 1 不受影响：本 handler 是单次按需响应，
    // 全尺寸图不进 get-history / history-updated 列表载荷（S1 静态断言继续锁死）。
    ipcMain.handle('get-image-full', (event, id: unknown) => {
      if (typeof id !== 'string' || !id) {
        return { ok: false, error: '参数非法' };
      }
      const item = this.monitor.getHistory().find(h => h.id === id && h.type === 'image');
      if (!item) {
        return { ok: false, error: '未找到该图片条目' };
      }
      if (!item.dataUrl) {
        return { ok: false, error: '图片数据不可用（可能已被清理）' };
      }
      // D1A 降采样：长边 >2048 时 nativeImage resize 到 2048（等比）
      let dataUrl = item.dataUrl;
      let width = item.width || 0;
      let height = item.height || 0;
      let downsampled = false;
      try {
        const longEdge = Math.max(width, height);
        if (longEdge > 2048) {
          const img = nativeImage.createFromDataURL(item.dataUrl);
          if (!img.isEmpty()) {
            const resized = longEdge === width
              ? img.resize({ width: 2048 })
              : img.resize({ height: 2048 });
            if (!resized.isEmpty()) {
              dataUrl = resized.toDataURL();
              width = resized.getSize().width;
              height = resized.getSize().height;
              downsampled = true;
            }
          }
          // resize 失败兜底：原图直返（宁可大载荷不白屏）
        }
      } catch (err) {
        console.warn(`[Spike] get-image-full 降采样失败，原图直返: ${(err as Error).message}`);
      }
      return {
        ok: true,
        dataUrl,
        width,
        height,
        mimeType: item.mimeType,
        size: item.size,
        downsampled,
      };
    });

    // 文件预览（内联预览卡专用）：id 查 file 条目 → 取第一个文件 → stat →
    // 分类（白名单+64KB）/读取（50 行）纯函数在 file-preview.ts（可 node:test 直测）。
    // 红线 3/5：只读不执行（无 shell/child_process/eval）；64KB+50 行双截断；
    // NUL 嗅探命中降级 meta。读取 2s 超时兑底 meta（plan §5 风险表内建项）。
    ipcMain.handle('get-file-preview', async (event, id: unknown) => {
      if (typeof id !== 'string' || !id) {
        return { ok: false, error: '参数非法' };
      }
      const item = this.monitor.getHistory().find(h => h.id === id && h.type === 'file');
      if (!item) {
        return { ok: false, error: '未找到该文件条目' };
      }
      const previewPath = item.files && item.files[0] ? item.files[0].path : (item.path || '');
      if (!previewPath) {
        return { ok: false, error: '条目无文件路径' };
      }
      try {
        let stat: ReturnType<typeof fs.statSync>;
        try {
          stat = fs.statSync(previewPath);
        } catch (_) {
          return { ok: false, error: '文件不存在或已被移动' }; // 对齐 open-file-location 文案
        }
        const common = {
          name: (item.files && item.files[0] && item.files[0].name) || item.name || previewPath,
          ext: fp.extensionOf(previewPath),
          size: stat.size,
          mtime: stat.mtimeMs,
          fileCount: item.files ? item.files.length : 1,
        };
        if (stat.isDirectory()) {
          return { ok: true, kind: 'meta' as const, ...common }; // 目录不预览（方案 §6）
        }
        const cls = fp.classifyPreview(previewPath, stat.size, null);
        if (cls.kind !== 'text') {
          return { ok: true, kind: 'meta' as const, ...common };
        }
        // 文本类：只读前 64KB（整文件不读入——红线 5）+ 2s 超时兑底 meta
        const readHeadAsync = new Promise<Buffer>((resolve, reject) => {
          const fd = fs.openSync(previewPath, 'r');
          try {
            const buf = Buffer.alloc(fp.TEXT_MAX_BYTES);
            const bytesRead = fs.readSync(fd, buf, 0, fp.TEXT_MAX_BYTES, 0);
            resolve(buf.subarray(0, bytesRead));
          } catch (e) {
            reject(e);
          } finally {
            fs.closeSync(fd);
          }
        });
        const timeoutP = new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000));
        const head = await Promise.race([readHeadAsync, timeoutP]);
        if (!head) return { ok: true, kind: 'meta' as const, ...common }; // 超时兑底 meta
        const headText = fp.readTextHead(head);
        if (!headText) return { ok: true, kind: 'meta' as const, ...common }; // NUL 判二进制
        return { ok: true, kind: 'text' as const, ...common, ...headText };
      } catch (err) {
        return { ok: false, error: `读取失败：${(err as Error).message}` };
      }
    });

    // 自定义标签规则（标签体系二期，2026-10-11）：CRUD 存 storage，变更广播渲染层
    ipcMain.handle('get-tag-rules', () => this.storage.getCustomRules());
    ipcMain.handle('set-tag-rules', (event, rules) => {
      if (!Array.isArray(rules)) return { ok: false, error: '规则表格式错误' };
      const clean = rules
        .filter((r: any) => r && typeof r.id === 'string' && typeof r.name === 'string'
          && typeof r.pattern === 'string' && r.pattern.length > 0 && r.pattern.length <= 200)
        .map((r: any) => ({
          id: r.id, name: String(r.name).slice(0, 40), pattern: r.pattern,
          enabled: r.enabled !== false,
          createdAt: typeof r.createdAt === 'number' ? r.createdAt : Date.now(),
        }));
      this.storage.setCustomRules(clean);
      this.monitor.setCustomRules(clean);
      this._broadcastTagRulesUpdated();
      return { ok: true, count: clean.length };
    });
    ipcMain.handle('validate-tag-rule', (event, pattern) => {
      try {
        const { validateCustomRule } = require('../common/tag-utils');
        return validateCustomRule(typeof pattern === 'string' ? pattern : '');
      } catch (err) {
        return { ok: false, error: (err as Error).message };
      }
    });

    // 文本条目「打开路径」按钮：shell.openPath 用系统关联程序打开（目录则资源管理器）；
    // file:// URI 先 fileURLToPath；存在性校验在此（fs），路径失效返回结构化错误
    ipcMain.handle('open-path', async (event, rawPath) => {
      if (typeof rawPath !== 'string' || !rawPath.trim()) {
        return { ok: false, error: '路径为空' };
      }
      let p = rawPath.trim();
      if (/^file:\/\//i.test(p)) {
        try {
          p = fileURLToPath(p);
        } catch (_) { /* 非法 URI 保留原串，交给 existsSync 判定 */ }
      }
      const normalized = process.platform === 'win32' ? p.replace(/\//g, '\\') : p;
      if (!fs.existsSync(normalized)) {
        return { ok: false, error: '路径不存在或已失效' };
      }
      try {
        const errMsg = await shell.openPath(normalized);
        return errMsg ? { ok: false, error: errMsg } : { ok: true };
      } catch (err) {
        return { ok: false, error: (err as Error).message };
      }
    });

    // 双击条目（Ditto/CopyQ 模型，2026-09-02 对齐竞品实现）：
    //   写入系统剪贴板 → 恢复目标窗口焦点 → Ctrl+V → 隐藏面板（Ditto 实际顺序）
    // 15:59 实机教训：先收面板会在 hide 瞬间触发系统前台重分配——
    // 从 VSCode 终端启动的子进程，收起后前台特权关联窗口（VSCode）抢先拿走焦点，
    // 粘贴时前台已不是目标窗口。改为先粘贴后收面板：粘贴时前台未变，
    // restored=same 直接发键，无竞争窗口。
    ipcMain.handle('simulate-input', async (event, id) => {
      console.log(`[Spike] simulate-input ENTER id=${id} panelVisible=${this.edgeDetector?.isWindowVisible} panelFocused=${this.mainWindow?.isFocused?.() ?? '?'}`);
      const item = this.monitor.getHistory().find(h => h.id === id);
      if (!item) { console.warn(`[Spike] simulate-input: item not found id=${id}`); return { ok: false, error: '未找到该条目' }; }

      // Ctrl+V 没有“指定历史条目”的参数；选中 item 必须先成为系统剪贴板内容。
      const copied = this.monitor.copyToClipboard(item);
      if (!copied) { console.warn(`[Spike] simulate-input: copyToClipboard failed id=${id}`); return { ok: false, error: '写入系统剪贴板失败' }; }

      // macOS：面板持焦时先让出焦点——系统把前台归还给上一个应用，⌘V 才会落到目标。
      // blur 后仍持焦（极少数场景）则 hide 兜底，保证注入不回到面板自身。
      if (process.platform === 'darwin' && this.mainWindow && !this.mainWindow.isDestroyed()) {
        if (this.mainWindow.isFocused()) {
          this.mainWindow.blur();
          await new Promise((resolve) => setTimeout(resolve, 120));
          if (this.mainWindow.isFocused()) {
            this.mainWindow.hide();
            await new Promise((resolve) => setTimeout(resolve, 80));
          }
        }
      }

      // 取目标句柄（2026-12-01 四修：回滚「Z 序优先」回归）：
      // 正确优先级 fgNow（双击瞬间真实前台）> tracked（面板显示前抓的用户窗口）
      // > Z 序下探（最后兜底）。
      // 三修把 Z 序下探提到 tracked 之前是错的：面板置顶 + 调试态 DevTools 常驻时，
      // 「面板正下方第一个窗口」可能是 DevTools/终端宿主而非用户正在输入的目标。
      // 实机日志：tracked=657804(WorkBuddy) 正确，却因 fgNow=0 选了 zBelow=133562
      // → Ctrl+V 真发到 133562 → 用户看到「粘不到 WorkBuddy」。
      // Ditto/CopyQ 模型的核心是「唤出面板前的那个窗口」，即 tracked；Z 序下探只在
      // tracked 也为 0（唤出时前台是桌面/任务栏）时才作为兜底。
      const fgNow = this.pasteBridge ? this.pasteBridge.captureForegroundRetry() : 0;
      const trackedHwnd = this.focusTracker ? this.focusTracker.getHwnd() : 0;
      let restoreHwnd = fgNow > 0 ? fgNow : trackedHwnd;
      // 死句柄校验（2026-11-26 双击失灵修复）：目标应用关闭/重建后句柄失效，
      // 旧版直接送 pasteTo → target-window-closed 且不再回退。失效即清空。
      if (restoreHwnd && this.pasteBridge && !this.pasteBridge.isAlive(restoreHwnd)) {
        console.log(`[Spike] paste target dead(hwnd=${restoreHwnd}) → z-fallback retry`);
        _modDiag(`[Paste] target dead hwnd=${restoreHwnd} → z-fallback retry`);
        if (this.focusTracker) this.focusTracker.clear();
        restoreHwnd = 0;
      }
      // Z 序下探兜底（2026-12-01 四修）：仅当 fgNow / tracked 都失效（=0 或死句柄）
      // 才抓「面板正下方窗口」。三修错误地在 fgNow=0 时无条件下探并压过 tracked，
      // 导致粘到 DevTools/终端宿主。现在它是最后一道兜底，不再覆盖有效 tracked。
      if (!restoreHwnd && this.mainWindow && !this.mainWindow.isDestroyed() && this.pasteBridge) {
        try {
          const hb = this.mainWindow.getNativeWindowHandle();
          const below = this.pasteBridge.captureBelow(Number(hb.readBigUInt64LE(0)));
          if (below > 0) {
            restoreHwnd = below;
            if (this.focusTracker) {
              this.focusTracker._targetHwnd = below;
              this.focusTracker._trackedAt = Date.now();
            }
            _modDiag(`[Paste] target z-fallback below=${below}（fgNow/tracked 均失效）`);
          }
        } catch { /* 下探失败维持 0 */ }
      }
      // 无目标短路（不白跑注入）
      if (!restoreHwnd) {
        // 2026-12-01：此前静默返回，实机双击失效时日志里毫无痕迹，只能靠猜。
        _modDiag('[Paste] no-target fgNow=' + fgNow + ' tracked=' + trackedHwnd + ' zBelow=0');
        return { ok: false, error: 'no-target' };
      }
      console.log(`[Spike] paste target: fgNow=${fgNow} tracked=${trackedHwnd} -> use=${restoreHwnd}`);
      _modDiag(`[Paste] target fgNow=${fgNow} tracked=${trackedHwnd} use=${restoreHwnd}`);

      // ① 先粘贴（面板 NOACTIVATE 不抢焦点，目标窗口仍在前台）
      // 初始化顺序保证调用时已创建（早调用与 .js 同点 TypeError）；! 为类型收窄
      let result = await this.pasteBridge!.pasteTo(restoreHwnd);
      // CopyQ 同款降级：Ctrl+V 被吞（RDP/远程桌面等场景）时尝试 Shift+Insert。
      if (!result.ok && restoreHwnd && process.platform !== 'darwin'
        && result.error !== 'restore-denied' && result.error !== 'modifiers-held'
        && result.error !== 'busy') {
        console.warn(`[Spike] Ctrl+V 失败(${result.error || 'unknown'})，降级 Shift+Insert 重试`);
        result = await this.pasteBridge!.pasteTo(restoreHwnd, { key: 'shift-insert' });
      }

      // ② 双击不收面板（用户决策 2026-09-02）：保留面板支持连续操作；
      // 句柄生命周期跟面板走（setOnHidden 时 clear），不随单次粘贴清除。
      // 目标有效性由 pasteTo 的 IsWindow 校验兜底；切窗由上方 Z 序下探实时重抓。
      // 2026-09-10 焦点模型回切：窗口恒为可聚焦，粘贴后不再切回不可聚焦。
      if (!result.ok) {
        // 粘贴失败时面板保持显示：用户可直接重试或改用单击复制，不打断操作流
        console.warn(`[Spike] 选中条目粘贴失败: ${result.error}`);
        _modDiag(`[Paste] FAILED error=${result.error} restored=${result.restored || ''}`);
        // macOS：未授权「辅助功能」时 CGEvent 注入被系统静默丢弃，需显式引导
        if (result.error === 'accessibility-required') this._promptAccessibility();
      } else {
        console.log(`[Spike] 已粘贴选中条目: ${item.type} ${item.preview} (restored=${result.restored})`);
        _modDiag(`[Paste] OK restored=${result.restored}`);
        // S2 埋点（2026-11-05 spec §一）：双击粘贴成功 +1（失败不加——成功回调语义）
        try { if (this.statsStore) { this.statsStore.record('paste'); this._pushStatsSummary(); } } catch (_) {}
        // 习惯统计埋点（2026-12-16）：粘贴成功 → 该条目 usage.paste+1（失败不加，同源语义）
        try { this.monitor.recordPaste(id); } catch (_) {}
        // 粘贴成功后抑制轮询归档+重建基线：否则 600ms 轮询把刚粘贴的内容当新复制
        // 处理 → pushHistory → 渲染层全量重建 → 连续双击的 DOM 元素被销毁，
        // 第二击事件丢失（16:50「只有第一条成功」根因）
        this.monitor.rebaseAfterPaste();
      }
      return result;
    });

    // 删除单条（2026-12-16 起为软删除：条目进回收站，可恢复）
    ipcMain.handle('remove-item', (event, id) => {
      this.monitor.remove(id);
      return this.monitor.getHistory();
    });

    // ===== 回收站（2026-12-16）=====
    // 列表（图片只送缩略图，与主历史同口径瘦身）
    ipcMain.handle('get-trash', () =>
      this.monitor.getTrash().map((it) =>
        it.type === 'image' && it.thumbnail ? { ...it, dataUrl: it.thumbnail } : it
      )
    );
    ipcMain.handle('restore-trash', (event, id: string) => this.monitor.restoreTrash(id));
    ipcMain.handle('purge-trash', (event, id: string) => this.monitor.purgeTrash(id));
    ipcMain.handle('clear-trash', () => this.monitor.clearTrash());
    // 备注（2026-12-16 手边面板）：挂条目、全视图可见
    ipcMain.handle('set-item-note', (event, id: string, note: string | null) => this.monitor.setNote(id, note));

    // 清空
    ipcMain.handle('clear-history', () => {
      this.monitor.clear();
      return this.monitor.getHistory();
    });

    // 自动打标签设置（渲染层启动拉取；变更经 tag-settings-updated 广播）
    ipcMain.handle('get-tag-settings', () => this.storage.getTagSettings());

    // 筛选直达项配置（2026-12-07 调研落地）：渲染层启动拉取；托盘勾选变更经 quick-access-changed 广播
    ipcMain.handle('get-quick-access-config', () => this.storage.getQuickAccess());

    // 面板元素显隐配置（2026-12-07 小M 拍板）：渲染层启动拉取；托盘勾选变更经 panel-ui-changed 广播
    ipcMain.handle('get-panel-ui-config', () => this.storage.getPanelUiConfig());

    // ========== 倒计时 ==========

    // 查询当前倒计时状态
    ipcMain.handle('get-countdown', () => {
      return this.edgeDetector ? this.edgeDetector.getCountdown()
        : { isCountingDown: false, remainingMs: null };
    });

    // 搜索框需要键盘焦点。2026-09-10 焦点模型回切：窗口恒为可聚焦，show() 保证
    // 从后台唤起场景的前台激活，focus() 聚焦渲染层视图。
    ipcMain.handle('focus-search', () => {
      if (!this.mainWindow || this.mainWindow.isDestroyed()) return false;
      rememberTarget();
      // 双击粘贴回归修复（2026-09-11）：show/focus 抢焦前同步刷新粘贴目标。
      // 抢焦后前台变自身窗口，captureForeground 会被过滤，双击时只能回退 tracked；
      // 不在此刷新则搜索/点击交互后 tracked 陈旧或被清空 → 粘贴焦点留在面板。
      if (this.focusTracker) this.focusTracker.refresh();
      // 搜索需要真实键盘焦点：先临时移除 NOACTIVATE，再 show/focus。
      // 不移除则 Windows 拒绝激活面板，输入/Ctrl+F 不可达（历史回切的根因）。
      // 标志必须同步置 false，否则本次 show() 的 'show' 钩子会把 NOACTIVATE 重申回去。
      this._mainPanelKeepNoActivate = false;
      this._setNoActivate(this.mainWindow, false);
      this.mainWindow.show();
      this.mainWindow.moveTop();
      this.mainWindow.focus();
      this.mainWindow.webContents.focus();
      // BUG1（2026-09-11 实机）修复：此处不再兜底 setSearchActive(true)——
      // 自「面板任意 pointerdown 都走 focusSearch」（2026-09-10 焦点模型）后，
      // 无条件挂起会把「点击过面板」误标成「搜索输入中」，固定→解锁后
      // _startHideTimer 被 _searchActive 卡死，倒计时永不启动（实机复现 BUG1）。
      // 挂起改由渲染层 searchInput 的 focus 事件统一触发（真实输入框聚焦才挂起）。
      return true;
    });

    // 搜索框失焦：恢复自动隐藏（2026-09-10 焦点模型回切：不再切回不可聚焦——
    // setFocusable(false) 会让下一次 focusSearch 重新走不可靠的激活路径）。
    ipcMain.handle('blur-search', () => {
      if (!this.mainWindow || this.mainWindow.isDestroyed()) return false;
      // 搜索结束：恢复自动隐藏（与渲染层 blur 事件双保险，18:42）
      if (this.edgeDetector) this.edgeDetector.setSearchActive(false);
      // 搜索输入结束，恢复点击不夺焦；否则后续双击第一次点击仍会抢走目标焦点。
      this._mainPanelKeepNoActivate = true;
      this._setNoActivate(this.mainWindow, true);
      return true;
    });

    // ========== 升级欢迎页（2026-09-30）：版本变化 → 渲染层展示欢迎 overlay ==========
    // 判定：app.getVersion() !== config.lastShownVersion（首次安装/升级均触发）
    // 状态：欢迎展示关闭时渲染层回写 set-welcome-shown，config.lastShownVersion = 当前版本
    const currentVersion = app.getVersion();
    const lastShown = this.storage.getLastShownVersion();
    if (currentVersion !== lastShown) {
      console.log(`[Spike] 检测到版本变化（${lastShown || '首次安装'} → ${currentVersion}），将展示欢迎页`);
    }
    ipcMain.handle('get-welcome-state', () => ({
      shouldShow: app.getVersion() !== this.storage.getLastShownVersion(),
      version: app.getVersion(),
      // Alt 穿透功能提示一次性标记（2026-10-13）：独立于版本号，
      // 覆盖「同版本已看过欢迎页、但未见过 Alt 提示」的存量用户
      showAltPassTip: !this.storage.getAltPassTipShown(),
    }));
    ipcMain.handle('set-welcome-shown', () => {
      this.storage.setLastShownVersion(app.getVersion());
      return { ok: true };
    });
    ipcMain.handle('set-alt-pass-tip-shown', () => {
      this.storage.setAltPassTipShown();
      return { ok: true };
    });

    // ========== 语言切换（托盘驱动，2026-09-30 二级菜单取消后迁入托盘） ==========
    // 渲染层 localStorage 不可达（托盘无页面），持久化走 storage 配置（lang 字段）
    ipcMain.handle('get-lang', () => this.storage._readConfig().lang || 'zh-CN');
    ipcMain.handle('set-lang', (event, lang) => {
      if (lang !== 'zh-CN' && lang !== 'en') return { ok: false, error: 'unsupported lang' };
      this.storage._writeConfig({ lang });
      return { ok: true, lang };
    });

    // ========== 窗口固定 ==========

    ipcMain.handle('set-pinned', (event, pinned) => {
      // 固定状态持久化（2026-12-02）：渲染层入口（双击固定等）与托盘 checkbox 同口径落盘
      this._setWindowPinned(pinned);
      return true;
    });

    ipcMain.handle('verify-pinned', () => {
      return this.edgeDetector ? this.edgeDetector.isPinned : false;
    });

    // ========== 窗口定位 / 鼠标事件（edge-detector） ==========

    // 鼠标进入窗口
    ipcMain.on('mouse-enter', () => {
      if (this.edgeDetector) this.edgeDetector.onMouseEnter();
    });

    // 鼠标离开窗口
    ipcMain.on('mouse-leave', () => {
      if (this.edgeDetector) this.edgeDetector.onMouseLeaveDebounced();
    });

    // ========== 新条目动画：贴边态触发条脉冲（V1.0.4 零几何变更版，2026-09-17） ==========
    // 触发条物理窗口固定 30px「抽屉舞台」（创建处 width = DRAWER.restWidth + DRAWER.travel）：
    // 抽屉拉出 / 光珠坠入 / 推回全程在窗口表面内以 CSS transform 回放，动画期零 setBounds——
    // transparent 窗口 resize 的 DWM 表面重分配是实机「弹出卡顿 + 闪烁一次」的根因。
    // 命中区与舞台宽度解耦：唤出热区仍按屏缘 12px 锚定判定（edge-detector 轮询），
    // 舞台多余 18px 点击穿透。连续到达时上一轮回放由 __clipSenseBarStop 复位重开。
    // 面板可见时渲染层不会发送此事件；触发条隐藏时仅回放（不可见无视觉副作用）。
    ipcMain.on('window-entry-pulse', () => {
      // 桌宠模式路由（P0 spike）：新条目反应走舞台渲染层事件，不再脉冲贴边条
      if (this._petModeOn) {
        if (this.petStage && !this.petStage.isDestroyed()) {
          this.petStage.webContents.send('pet:react');
        }
        return;
      }
      const tw = this.triggerWindow;
      if (!tw || tw.isDestroyed()) return;
      tw.webContents.executeJavaScript(
        'window.__clipSenseBarPulse && window.__clipSenseBarPulse()'
      ).catch(() => {});
    });

    // ========== 统一托盘菜单浮窗 IPC（2026-11-16 小M） ==========
    // 渲染层点击菜单项：带 action id 回传，主进程查表执行原 template click 函数
    ipcMain.on('tray-menu:action', (_event: unknown, id: unknown, checked?: unknown, confirmed?: unknown) => {
      this._dispatchTrayAction(id, checked, confirmed);
    });
    // 取色器期间 blur 让位（2026-12-02 批次三 M6 / P-3）：负载 boolean——true 表示系统
    // 取色器打开期间请勿因 blur 收起菜单；false 表示取色器已关、恢复「失焦即收」。
    // 非布尔值一律按 false 处理（防半开：置位后永不释放）。
    ipcMain.on('tray-menu:hold-blur', (_event: unknown, hold: unknown) => {
      this._setTrayMenuHoldBlur(hold === true);
    });
    // Esc / 失焦关闭整个托盘菜单浮窗
    ipcMain.on('tray-menu:close', () => {
      if (this.trayMenuWindow && !this.trayMenuWindow.isDestroyed()) this.trayMenuWindow.hide();
    });
    // 渲染层实测内容尺寸后回传：贴合内容收缩窗口 + 重新锚定托盘（消除底部空白）
    ipcMain.on('tray-menu:resize', (_event: unknown, size: { width: number; height: number }) => {
      if (size) this._resizeTrayPopup(size.width, size.height);
    });
    ipcMain.on('tray-menu:show-measured', () => {
      // 隐藏期的最后一道闸：即使渲染层残留的 in-flight 消息侥幸到达，也不许复活。
      if (this._trayMenuShowSuppressed) return;
      const win = this.trayMenuWindow;
      if (win && !win.isDestroyed() && !win.isVisible()) {
        // 2026-11-27 小M：弹窗被主面板遮挡 —— 托盘浮窗未设置顶，普通 z 序排在
        // 主面板之后；show() 后钉 screen-saver 带 + moveTop，保证盖过一切普通窗口
        // （含刚交互过的主面板）。与桌宠舞台/菜单窗同带位体系。
        win.setAlwaysOnTop(true, 'screen-saver');
        win.show();
        win.focus();
        win.moveTop();
      }
    });
    // 透明区域动态穿透（2026-11-27）：透明窗 alpha-0 区域在 Windows 下不保证点击穿透，
    // 二级底对齐后窗体仍大于内容包络。渲染层 pointermove + elementFromPoint 判定
    // 命中：透明区发 ignore=true 整窗穿透（鼠标事件落回下层应用），进入卡片发
    // ignore=false 恢复交互。窗在即接受指令，不在「显示时强制重置为不穿透」——
    // hide 前渲染层可能停在 ignore=true，残留会让下次弹窗整体点不动。
    ipcMain.on('tray-menu:ignore-mouse', (_event: unknown, ignore: unknown) => {
      // Linux 穿透守卫（2026-12-02 批次三 M8）：{ forward: true } 在 Linux 不生效——一旦
      // 整窗穿透，渲染层收不到 pointermove，再也发不出 ignore=false；指针进入卡片上方
      // 透明区后整窗穿透无法恢复（菜单看得见点不动）。Linux 上一律不处理：透明边距保留
      // 点击拦截，是可接受的降级；blur 处理器里的 setIgnoreMouseEvents(false) 复位不受影响。
      if (process.platform === 'linux') return;
      const win = this.trayMenuWindow;
      if (!win || win.isDestroyed()) return;
      if (typeof ignore !== 'boolean') return;
      try { win.setIgnoreMouseEvents(ignore, { forward: true }); } catch (_) { /* 竞态静默 */ }
    });
    // 菜单内嵌滑块读取当前两档值（init 亦推送，invoke 供渲染层主动对账）
    ipcMain.handle('opacity:get', () => ({
      pinned: this._getPinnedOpacity() ?? 0.6,
      passthrough: this._getPassthroughOpacity() ?? 0.5,
    }));
    // 菜单内嵌滑块写值：kind=pinned|passthrough，value∈(0,1]，null 回落默认
    ipcMain.on('opacity:set', (_event: unknown, p: { kind: 'pinned' | 'passthrough'; value: number | null }) => {
      if (!p || (p.kind !== 'pinned' && p.kind !== 'passthrough')) return;
      const raw = p.value;
      const value = (typeof raw === 'number' && Number.isFinite(raw) && raw > 0 && raw <= 1) ? raw : null;
      if (p.kind === 'pinned') {
        this._setPinnedOpacity(value);
      } else {
        this._setPassthroughOpacity(value);
      }
    });
    // 背景图案配置：安全枚举规范化后持久化并广播。
    ipcMain.handle('background-pattern:get', () => this._getBackgroundPattern());
    ipcMain.on('background-pattern:set', (_event: unknown, input: unknown) => { this._setBackgroundPattern(input); });

    // 主题色：读取当前色号 + 预定义色板（init 亦下发，invoke 供渲染层主动对账）
    ipcMain.handle('theme:get', () => ({
      color: this._getThemeOverrides().themeColor,
      themeColor: this._getThemeOverrides().themeColor,
      themeBorderColor: this._getThemeOverrides().themeBorderColor,
      themeTitleColor: this._getThemeOverrides().themeTitleColor,
      presets: THEME_PRESETS,
    }));
    // 主题色写值：兼容旧 {color}，新 kind=accent|border|title 支持单项覆盖。
    ipcMain.on('theme:set', (_event: unknown, p: { kind?: 'accent' | 'border' | 'title'; color: string | null } | string | null) => {
      if (p && typeof p === 'object') this._setThemeOverride(p.kind || 'accent', p.color);
      else this._setThemeColor(p);
    });
    // 定时换色：读取配置 + 内置方案 + 档位表 + 下次切换时刻（invoke 供浮窗主动对账）
    ipcMain.handle('theme:auto:get', () => ({
      config: this._getThemeAutoConfig(),
      schemes: AUTO_SCHEMES,
      intervals: INTERVAL_PRESETS,
      nextAt: this.themeAutoScheduler?.nextAt() ?? null,
    }));
    // 局部配置写入（enabled/mode/intervalSec/source/schemeId/colors/cursor 均可partial）
    ipcMain.on('theme:auto:set', (_event: unknown, patch: unknown) => { this._setThemeAutoConfig(patch); });
    // 「立即换一个」：无论自动开关是否开启都走一次取色，不改变开关与周期
    ipcMain.on('theme:auto:next', () => {
      const { color, cursor } = pickNextColor(this._getThemeAutoConfig(), this._getThemeColor());
      this._setThemeAutoConfig({ cursor });
      this._setThemeOverride('accent', color, true);
    });
    // 新窗口创建后首帧注入主题变量（覆盖各 HTML :root 的硬编码默认值）
    app.on('browser-window-created', (_e: unknown, win: MenuWindowWindow) => {
      this._hookThemeInjection(win);
    });

    // ========== 桌宠舞台 IPC（P0 spike，2026-10-13） ==========
    // paint-ready：渲染层双 rAF 首帧确认（兑底定时器见 _positionAndShowPet）
    ipcMain.on('pet-paint-ready', () => {
      this._petPaintReady = true;
      this._showPetWindow();
    });
    // 轮廓命中上报：驱动 ignore 语义切换（forward 转发保 hover 链路）
    ipcMain.on('pet:cursor-hit', (_event: unknown, hit: boolean) => {
      // 渲染层命中回报（交互态）：与主进程轮询双驱动（一致收敛）
      this._petCursorOnModel = !!hit;
      this._applyPetIgnore();
    });
    ipcMain.on('pet:body-rect', (_event: unknown, rect: { x: number; y: number; w: number; h: number }) => {
      // 宠物本体矩形（渲染层按视频宽高比计算上报；2026-10-23 命中穿透 v2）
      if (!rect || typeof rect.x !== 'number' || !(rect.w > 0) || !(rect.h > 0)) return;
      this._petBodyRect = rect;
      // body-rect 到位/变化后立即重判一次（2026-11-19 鼠标延迟修复）：
      // 显示瞬间若 body-rect 未就绪，探测走"整窗命中"兜底；首帧矩形到达后必须
      // 立即收敛到真实轮廓（否则要等下一个 150ms tick，且期间轮廓透区挡鼠标）。
      this._probePetCursorHit();
    });
    // 渲染层诊断上报（2026-10-13 实机返工）：装配/WebGL 失败落盘取证
    ipcMain.on('pet:diag', (_event: unknown, msg: unknown) => {
      _modDiag(`[PetStage] ${String(msg).split('\n').join(' | ')}`);
    });
    // Live2D 后端配置通道（2026-11-03 T3，A2 约定）：模型热插拔 + 总开关。
    // petLive2dModel 缺省 null → 渲染层回落 hiyori；petLive2dEnabled 缺省 true。
    ipcMain.handle('pet:get-config', () => {
      try {
        const cfg = this.storage._readConfig();
        const model = cfg.petLive2dModel;
        return {
          petLive2dModel: typeof model === 'string' && model ? model : null,
          petLive2dEnabled: cfg.petLive2dEnabled !== false,
          models: this._listPetModels(), // P-B：形象选择 UI 的枚举源
        };
      } catch (_) {
        return { petLive2dModel: null, petLive2dEnabled: true };
      }
    });
    // B1b（2026-11-03）：孤儿 mouseup 采样——渲染层收到左 up 而无 down（Bug1 失败签名）时，
    // 当场 dump EXSTYLE + 穿透状态机快照。失败时刻的 Win32 风格实证，三选一定性：
    // TRANSPARENT 残留（样式失同步）/ NOACTIVATE 丢失（激活路径吞 down）/ 两者皆正常（Electron 输入面失活）。
    ipcMain.on('pet:orphan-up', (_event: unknown, p: { x?: number; y?: number; hit?: boolean; ctx?: boolean }) => {
      const w = this.petStage;
      if (!w || w.isDestroyed()) return;
      // 限频（2026-11-05 Bug1）：菜单会话（ctx）内 nudge 与 setBounds 链互相触发连环
      // （昨夜日志 20+ 连环）——菜单期完全禁用；非会话期 400ms 冷却。
      const now = Date.now();
      if (p.ctx || this._petCtxOpen || now - this._orphanNudgeAt < 400) return;
      const q = (p && typeof p === 'object') ? p : ({} as { x?: number; y?: number; hit?: boolean; ctx?: boolean });
      _modDiag('[Pet] orphan-up x=' + q.x + ' y=' + q.y + ' hit=' + q.hit + ' ctx=' + q.ctx
        + ' lastApplied=' + this._petLastIgnoreApplied + ' onModel=' + this._petCursorOnModel);
      this._diagExStyle(w, 'orphan-up');
      // 自愈 v2（2026-11-03 终版）：EXSTYLE 取证已排除 OS 样式失同步（失败期
      // NOACTIVATE/TOPMOST/TRANSPARENT 全正常），透→互往返亦未治愈且其 150ms 穿透窗
      // 反噬下一次真点击——撤。改上游通行 workaround：setBounds 自碰强制 Chromium
      // 重评估透明窗口输入面（hide→showInactive 后 down 被吞 = 输入面失同步，
      // electron upstream 已知问题类）+ moveTop 重申命中带。零几何变化，无副作用。
      try {
        const bb = w.getBounds();
        w.setBounds({ x: bb.x, y: bb.y, width: bb.width, height: bb.height });
        w.moveTop();
        this._orphanNudgeAt = Date.now();
        this._diagExStyle(w, 'after-nudge');
        _modDiag('[Pet] orphan-up healed: setBounds self-nudge applied');
      } catch (_) { /* 销毁竞态静默 */ }
    });
    // 左键点击：唤出面板（等价贴边热区；Alt+V 同链路）
    // 动作/窗口解耦（2026-11-13）：petClickSummon=false 时单击桌宠仍播 heart1 反应动作
    // （渲染层 mouseup 独立调用 triggerReact），只是不再唤出主面板窗口；面板改由
    // Alt+V / 托盘「显示/隐藏」/ 贴边热区唤出。托盘「点击桌宠时唤出面板」可实时切换。
    ipcMain.on('pet:summon', (_event: unknown, force?: boolean) => {
      // force=true 来自用户显式入口（右键「显示面板」），不受自动解耦开关限制。
      if (force !== true && !this._petClickSummon) {
        _modDiag('[Pet] summon suppressed by petClickSummon=false');
        return;
      }
      if (this.edgeDetector) this.edgeDetector.forceShow();
    });
    // 右键：原生上下文菜单
    // 右键菜单改为渲染层 HTML 实现（2026-10-14 小M 需求：失去鼠标焦点自动关闭，
    // 原生 Menu 做不到且样式不可控）——主进程只负责扩窗/还原与状态/动作 IPC
    ipcMain.on('pet:open-ctx', (_event: unknown, payload?: { mode?: string; catX?: number; catY?: number }) => {
      _modDiag('[Pet] open-ctx received (mode=' + this._getHideMode() + ', scale=' + this._petScale + ') payload=' + JSON.stringify(payload || {}));
      const win = this.petStage;
      if (!win || win.isDestroyed()) { _modDiag('[Pet] open-ctx abort: petStage missing'); return; }
      // v4 统一菜单窗（2026-11-16）：非 live2d 的一级菜单改走独立透明环形窗——
      // 桌宠窗仅 220×s（0.5× 档 110px）物理上放不下环形叶+中文标签，这正是旧窗内
      // 菜单「看不清/显示不全」的根源。独立窗环半径随猫视觉尺寸自适应，三套菜单
      // （main/mode/interact）共用同一框架。live2d 模式保留窗内旧链路（不动历史）。
      const renderMode = payload && payload.mode;
      if (renderMode && renderMode !== 'live2d') {
        const b = win.getBounds();
        const catX = (typeof payload?.catX === 'number' && isFinite(payload.catX)) ? b.x + payload.catX : b.x + b.width / 2;
        const catY = (typeof payload?.catY === 'number' && isFinite(payload.catY)) ? b.y + payload.catY : b.y + b.height / 2;
        this._openMenuWindowAt(catX, catY, { x: b.x, y: b.y, width: b.width, height: b.height }, 'main', this._getHideMode());
        return;
      }
      // 去 resize 化（2026-10-20 小M：右击闪烁+瞬移根因 = transparent 窗口 resize）：
      // 窗口恒定 220x220（菜单全尺寸），右键纯渲染层展开，主进程零窗口操作。
      // 宠物常驻居中锚定（渲染层 fromCenter），拖拽走 setBounds 纯 move（无 resize）。
      if (!this._petCtxOpen) {
        const b0 = win.getBounds();
        this._petCtxSaved = { x: b0.x, y: b0.y, width: b0.width, height: b0.height };
        this._petCtxOpen = true;
        this._applyPetIgnore(); // 菜单打开：全窗可交互（渲染层 cursorHit 反向控制穿透）
      }
      if (this._petCtxPollId) clearInterval(this._petCtxPollId);
      this._petCtxPollId = setInterval(() => {
        const w2 = this.petStage;
        if (!w2 || w2.isDestroyed() || !this._petCtxOpen || this._petCtxHold) {
          if (this._petCtxPollId) { clearInterval(this._petCtxPollId); this._petCtxPollId = null; }
          return;
        }
        const cur = screen.getCursorScreenPoint();
        const bb = w2.getBounds();
        const outside = cur.x < bb.x || cur.x > bb.x + bb.width || cur.y < bb.y || cur.y > bb.y + bb.height;
        // 2026-11-15 小M：自动关闭临时停用（调试期叶出窗导致误关，devtools 无法排查）；修复后再启用
        const autoCloseEnabled = false;
        if (outside && autoCloseEnabled) {
          this._petCtxOpen = false;
          if (this._petCtxPollId) { clearInterval(this._petCtxPollId); this._petCtxPollId = null; }
          const saved2 = this._petCtxSaved;
          this._petCtxSaved = null;
          if (saved2) w2.setBounds(saved2);
          this._applyPetIgnore();
          try { w2.webContents.send('pet:ctx-hide'); } catch (_) { /* 销毁竞态 */ }
          console.log('[Pet] 菜单随光标出界自动关闭');
        }
      }, 120);
      try { win.webContents.send('pet:ctx-show', { mode: this._getHideMode(), scale: this._getPetScale() }); } catch (_) {}
    });
    // 互动菜单拉回 v5.3（2026-11-15，修 v5.2 死代码 + 互动二级菜单出屏不可点）：
    // 根因：本处理器原以 `if (this._petCtxOpen) return;` 早退——真实链路「右键开主扇
    // （open-ctx 已置 _petCtxOpen=true）→ 点互动才发 expand-ctx」守卫恒真，拉回从未执行。
    // v5.3 纯移动拉回（v4 教训：扩窗改窗口几何 → left:50%/bottom:0 锚定的猫必移动+叶错位，
    // 窗口几何是渲染层锚定的根不可动）：尺寸不变，只把越出 workArea 的部分拉回屏内；
    // 不覆写 _petCtxSaved（open-ctx 已存用户拖拽位，close-ctx 原样还原）。
    // v5.4 独立菜单窗（2026-11-15 L3，小M 批准）：二级扇迁独立窗——桌宠窗零几何变化（猫不动），
    // 菜单窗 260×260 中心对齐猫屏幕中心并 clamp 到所在屏工作区；showInactive 不夺焦。
    // 叶动作回传：pet-menu:action → 转发 petStage 播放；关闭：pet-menu:close → 隐菜单窗。
    ipcMain.on('pet:expand-ctx', () => {
      const win = this.petStage;
      if (!win || win.isDestroyed()) return;
      const { screen } = require('electron');
      const b = win.getBounds();
      const display = screen.getDisplayMatching(b);
      const pulled = computeCtxPullBack(b, display);
      if (pulled.moved) {
        win.setBounds({ x: pulled.x, y: pulled.y, width: b.width, height: b.height });
        _modDiag(`[Pet] expand-ctx 拉回屏内: (${b.x},${b.y}) -> (${pulled.x},${pulled.y})`);
      }
      // 猫屏幕中心（2026-11-16 修硬编码 110/105——那是 scale=1 口径，窗口/视频都随档位
      // 缩放：窗=220×s，视频高=210×s 底边锚定 → 心=(W/2, H-105×s)。webm 主链路
      // pet-menu:show 载荷为准，此处仅为 expand-ctx 直通路径的等价兜底）
      const s = this._getPetScale() || 1;
      this._openMenuWindowAt(b.x + b.width / 2, b.y + b.height - 105 * s, { x: b.x, y: b.y, width: b.width, height: b.height });
    });
    // 互动菜单窗打开（2026-11-15 L3 pet-menu-window 最终通道）：react 叶点击（pet-stage）
    // 发 pet-menu:show，载荷 catX/catY = pet-stage 窗口内 CSS 坐标（catAnchor 真实猫几何，
    // webm/live2d 通吃——expand-ctx 硬编码 webm 居中锚的旧口径退役）。行为与 expand-ctx
    // 同构：纯移动拉回（v5.3）→ 菜单窗中心对齐猫 + clamp 工作区 → showInactive 不夺焦。
    // 此前主进程无此处理器：点互动发 show 无人听，菜单窗根本不出现（小M 实测断链）。
    ipcMain.on('pet-menu:show', (_event: unknown, payload?: { catX?: number; catY?: number }) => {
      const win = this.petStage;
      if (!win || win.isDestroyed()) { _modDiag('[Pet] pet-menu:show 丢弃：petStage 不在场'); return; }
      const { screen } = require('electron');
      const b0 = win.getBounds();
      _modDiag(`[Pet] pet-menu:show 收到 payload=${JSON.stringify(payload || {})} 桌宠窗=(${b0.x},${b0.y} ${b0.width}x${b0.height})`);
      const display = screen.getDisplayMatching(b0);
      const pulled = computeCtxPullBack(b0, display);
      const b = pulled.moved
        ? { x: pulled.x, y: pulled.y, width: b0.width, height: b0.height }
        : b0;
      if (pulled.moved) {
        win.setBounds(b);
        _modDiag(`[Pet] 菜单窗打开前拉回屏内: (${b0.x},${b0.y}) -> (${pulled.x},${pulled.y})`);
      }
      const catX = typeof payload?.catX === 'number' && isFinite(payload.catX) ? payload.catX : 110;
      const catY = typeof payload?.catY === 'number' && isFinite(payload.catY) ? payload.catY : b.height - 105;
      this._openMenuWindowAt(b.x + catX, b.y + catY, { x: b.x, y: b.y, width: b.width, height: b.height });
    });

    ipcMain.on('pet:close-ctx', () => {
      const win = this.petStage;
      const saved = this._petCtxSaved;
      this._petCtxSaved = null;
      this._petCtxOpen = false;
      if (this._petCtxPollId) { clearInterval(this._petCtxPollId); this._petCtxPollId = null; }
      if (win && !win.isDestroyed()) {
        if (saved) win.setBounds(saved);
        this._applyPetIgnore(); // 恢复轮廓命中语义
      }
    });
    // 互动菜单窗动作回传（2026-11-15 L3 迁移接线补全 + 一叶一动作）：act = 具体素材名
    // （p1…/light0song，menu-window.html 叶子 data-act），直传 petStage 播放——
    // 渲染层 playAction 已支持直接素材名（POOLS 无此键时按单素材播放）。
    // 此前 L3 只迁了 UI：pet-menu:action 在主进程无处理器，点叶子不会播放（小M 实测）。
    ipcMain.on('pet-menu:action', (_event: unknown, payload: { act?: string }) => {
      const act = payload && typeof payload.act === 'string' ? payload.act : '';
      if (!act) return;
      const win = this.petStage;
      if (win && !win.isDestroyed()) win.webContents.send('pet:play-action', { act });
      this._closeMenuSession(); // 动作即播即收（与原窗内叶 closeCtx 语义对齐）
    });
    ipcMain.on('pet-menu:close', () => this._closeMenuSession());
    ipcMain.handle('pet:get-menu-state', () => ({ mode: this._getHideMode(), scale: this._getPetScale() }));
    ipcMain.on('pet:set-hide-mode', (_event: unknown, mode: string) => {
      if (mode === 'pet' || mode === 'edge' || mode === 'hidden') this._setHideMode(mode);
    });
    ipcMain.on('pet:set-scale', (_event: unknown, v: unknown) => {
      const n = Number(v);
      if (isFinite(n) && n > 0) this._setPetScalePreset(n);
    });
    ipcMain.on('pet:quit', () => { spikeApp.monitor.finalizeClear(); spikeApp.monitor.flushSync(); app.exit(0); });
    // 拖拽三段：start 记录偏移（并临时全穿透防鼠标出窗断链）/ move 30Hz 节流跟随 /
    // end clamp 落位 + 持久化 + 恢复命中语义。拖拽是用户手势非动画，渐进 setPosition
    // 是舞台纪律的记录在案例外（PRD §pet-manager 注）。
    ipcMain.on('pet:drag-start', (_event: unknown, sx: number, sy: number) => {
      if (!this.petStage || this.petStage.isDestroyed()) return;
      const pos = this.petStage.getPosition();
      this._petDragOffset = { dx: sx - pos[0], dy: sy - pos[1] };
      // B2：拖拽起点整窗穿透（手势必需，鼠标可出窗）；drag-end 经 _applyPetIgnore 恢复。
      // 手势期间 _ensurePetHitPoll 的 dragging 守卫保证轮询不中途翻转。
      try { this.petStage.setIgnoreMouseEvents(true); this._petLastIgnoreApplied = true; } catch (_) { /* 竞态静默 */ }
    });
    ipcMain.on('pet:drag-move', (_event: unknown, sx: number, sy: number) => {
      if (!this.petStage || this.petStage.isDestroyed() || !this._petDragOffset) return;
      const c = clampPetPosition(sx - this._petDragOffset.dx, sy - this._petDragOffset.dy, screen.getPrimaryDisplay());
      // 拖拽变大 bug（2026-10-13 实机）：Electron Windows DPI 缩放下 setPosition 只传坐标，
      // 窗口尺寸经 DIP↔物理像素往返取整逐次漂移（30Hz 拖拽数秒 = 肉眼可见「一直变大」）。
      // 修法：setBounds 每拍显式钉死宽高，取整误差无从累积；漂移取证日志实锤根因。
      const b = this.petStage.getBounds();
      // 窗口尺寸 = 220 × petScale（2026-11-04：随缩放长大；DPI 防漂移钉死语义保留）
      const size = this._petStageSize();
      if (b.width !== size.w || b.height !== size.h) {
        _modDiag(`[Pet] 拖拽尺寸漂移 ${b.width}x${b.height} → 钉回 ${size.w}x${size.h}（DPI 取整实锤）`);
      }
      this.petStage.setBounds({ x: c.x, y: c.y, width: size.w, height: size.h });
      // v14.3 菜单会话中拖拽桌宠：菜单窗跟随新位置平移 + 重算扇形朝向/环心（30Hz 节流），
      // 让「弹出后拖动」时菜单始终环抱猫、且开口朝新的空旷侧，不会被屏幕边缘裁掉。
      // 用 33ms 节流与渲染层 drag-move 同频，避免每拍 setBounds+reflow 造成抖动。
      const now = Date.now();
      if (this.menuWindow && !this.menuWindow.isDestroyed() && this.menuWindow.isVisible()
          && this._menuCatOffsetInPet && now - this._menuReflowAt >= 33) {
        this._menuReflowAt = now;
        this._followMenuToPet();
      }
    });
    ipcMain.on('pet:drag-end', () => {
      if (!this.petStage || this.petStage.isDestroyed()) { this._petDragOffset = null; return; }
      const pos = this.petStage.getPosition();
      const b = this.petStage.getBounds();
      const c = clampPetPosition(pos[0], b.y + b.height - Math.round(220 * this._petScale), screen.getPrimaryDisplay(), this._petScale);
      const { w, h } = this._petStageSize();
      this.petStage.setBounds({ x: c.x, y: c.y, width: w, height: h });
      this.storage.setPetPosition({ x: c.x, y: c.y });
      this._petDragOffset = null;
      this._petLastIgnoreApplied = null; // B2：强制下次同步实际生效值（拖拽中已置 true）
      this._applyPetIgnore(); // 恢复命中语义
    });


    // 滚轮缩放（2026-10-14）：渲染层在轮廓命中时上报，主进程累加步进并落地
    ipcMain.on('pet:scale-wheel', (_event: unknown, deltaY: number) => {
      const cur = this._petScale;
      const step = 0.06;
      const next = normalizeScale(cur + (deltaY > 0 ? -step : step)); // 滚轮向下 = 缩小
      if (Math.abs(next - cur) < 0.001) return; // 到边界后静默
      this._setPetScale(next);
    });

    // ========== 命中偏移诊断（2026-09-08，定位后可移除） ==========
    // 对比三层坐标系：OS 物理光标 → screen API (DIP) → Chromium 输入事件
    // delta 非零 = 某层换算错位；正常时完全静默
    ipcMain.on('diag-hit', (event, d) => {
      try {
        const cursor = screen.getCursorScreenPoint();
        // 与 .js 同语义：null 时同点 TypeError，由本 handler try/catch 兜底
        const b = this.mainWindow!.getBounds();
        const expClientX = cursor.x - b.x;
        const expClientY = cursor.y - b.y;
        const dClientX = d.clientX - expClientX;
        const dClientY = d.clientY - expClientY;
        const dScreenX = d.screenX - cursor.x;
        const dScreenY = d.screenY - cursor.y;
        const dWinX = d.winScreenX - b.x;
        const dWinY = d.winScreenY - b.y;
        if (Math.abs(dClientX) > 1 || Math.abs(dClientY) > 1
          || Math.abs(dScreenX) > 1 || Math.abs(dScreenY) > 1 || Math.abs(dWinX) > 1) {
          const line = `[DiagHit] 偏移! clientΔ=(${dClientX},${dClientY}) screenΔ=(${dScreenX},${dScreenY}) winΔ=(${dWinX},${dWinY}) `
            + `client=(${d.clientX},${d.clientY}) cursorMain=(${cursor.x},${cursor.y}) winBounds=(${b.x},${b.y},${b.width}x${b.height}) `
            + `dpr=${d.dpr} el=${d.el}`;
          console.log(line);
          event.sender.executeJavaScript(`console.log(${JSON.stringify(line)})`).catch(() => {});
        }
      } catch (err) { /* 诊断失败不影响功能 */ }
    });

    // 搜索输入期间挂起自动隐藏（键盘活跃优先于鼠标离开，18:42）
    ipcMain.on('set-search-active', (event, active) => {
      if (this.edgeDetector) this.edgeDetector.setSearchActive(active);
    });

    // 模态 overlay（关于/欢迎页）开关上报：挂起/恢复自动隐藏（2026-10-11 BUG1）
    ipcMain.on('set-overlay-active', (event, active) => {
      if (this.edgeDetector) this.edgeDetector.setOverlayActive(active);
    });

    // 获取窗口 bounds（拖拽用）
    ipcMain.handle('get-window-bounds', () => {
      if (this.mainWindow && !this.mainWindow.isDestroyed()) {
        return this.mainWindow.getBounds();
      }
      return null;
    });

    // 更新拖拽后的窗口位置
    ipcMain.handle('update-dragged-position', (event, x, y) => {
      if (this.mainWindow && !this.mainWindow.isDestroyed()) {
        // 只 setPosition，不动 size（避免拖拽期间窗口尺寸漂移）
        this.mainWindow.setPosition(Math.round(x), Math.round(y));
      }
      if (this.edgeDetector) this.edgeDetector.updateDraggedPosition(Math.round(x), Math.round(y));
      return true;
    });

    // 拖拽开始：暂停边缘检测（防止 _showWindow/_hideWindow 干扰拖拽）
    ipcMain.handle('drag-start', () => {
      if (this.edgeDetector) this.edgeDetector.setDragging(true);
      return true;
    });

    // 拖拽结束：恢复边缘检测
    ipcMain.handle('drag-end', () => {
      if (this.edgeDetector) this.edgeDetector.setDragging(false);
      return true;
    });

    // ========== 轻量升级链路（2026-09-20，自研：不引 electron-updater） ==========

    // 检查更新独立窗（2026-12-01）：开窗初始化载荷 + 关闭按钮
    ipcMain.handle('update:init', () => ({
      currentVersion: app.getVersion(),
      undoWarning: (this.monitor && this.monitor.canUndoClear())
        ? '注意：当前有 60 秒撤销窗口内的历史，安装会永久删除这些待恢复记录。'
        : '',
    }));
    ipcMain.on('update:close', () => {
      if (this.updateWindow && !this.updateWindow.isDestroyed()) this.updateWindow.close();
    });
    // ready 态撤销警告占高：渲染层请求把窗口从 320×360 临时增高到 392px（2026-12-02 二轮收紧）。
    // demo 里直接改 DOM 高度，真实窗口须由主进程 setBounds；中心锚定 y 上移增量/2，避免视觉跳动。
    // 仅处理本窗 sender，防止其他窗口误发。复原由 doCheck / closeWindow 发 false。
    ipcMain.on('update:resize', (event, tall: unknown) => {
      const win = this.updateWindow;
      if (!win || win.isDestroyed() || event.sender !== win.webContents) return;
      try {
        const b = win.getBounds();
        const h = tall === true ? 392 : 360;
        if (b.height !== h) {
          win.setBounds({
            x: b.x,
            y: b.y - Math.round((h - b.height) / 2),
            width: b.width,
            height: h,
          });
        }
      } catch (_) { /* 窗口正在关闭 */ }
    });

    // 检测新版本（GitHub Releases latest）
    ipcMain.handle('update-check', async () => {
      try {
        // 总超时守卫（2026-09-30）：403 降级链为串行请求（API + Atom + 探测），
        // 极端网络下最坏可累积数分钟——60s 封顶返回结构化错误，避免菜单项「检查中…」久挂。
        const TIMEOUT_MS = 60000;
        return await Promise.race([
          updater.checkForUpdate(),
          new Promise((resolve) => setTimeout(
            () => resolve({ ok: false, error: '检查超时（60s），请检查网络后重试' }),
            TIMEOUT_MS
          )),
        ]);
      } catch (err) {
        return { ok: false, error: (err as Error).message };
      }
    });

    // 下载升级包（渲染层传 checkForUpdate 返回的 downloadUrl；进度经
    // update-download-progress 推给渲染层）
    ipcMain.handle('update-download', async (event, downloadUrl) => {
      const sender = event.sender;
      const sendProgress = (p: { receivedBytes: number; totalBytes: number; percent: number }): void => {
        if (sender && !sender.isDestroyed()) {
          try { sender.send('update-download-progress', p); } catch (err) { /* 渲染层已关 */ }
        }
      };
      try {
        return await updater.downloadUpdate(downloadUrl, (p) => sendProgress(p));
      } catch (err) {
        return { ok: false, error: (err as Error).message };
      }
    });

    // 拉起安装包并退出应用
    ipcMain.handle('update-install', async (event, filePath) => {
      try {
        return updater.installUpdate(filePath);
      } catch (err) {
        return { ok: false, error: (err as Error).message };
      }
    });
  }

  // 把当前历史推送给渲染进程
  pushHistory() {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      // IPC 载荷瘦身（2026-10-22 小M 面板卡顿）：图片条目只送 thumbnail（高 96px），
      // 全尺寸 dataUrl 不出主进程（渲染层列表只显示缩略图；复制走 copy-item 主进程链路）
      const slim = this.monitor.getHistory().map((it) =>
        it.type === 'image' && it.thumbnail ? { ...it, dataUrl: it.thumbnail } : it
      );
      this.mainWindow.webContents.send('history-updated', slim);
    }
  }

  // ========== 待办手动添加与到期提醒（2026-12-07 REQ-待办手动添加与到期提醒） ==========

  /**
   * 初始化待办到期提醒：升级首启一次性迁移 → 创建提醒窗句柄 → 3s 空闲预热 → 启动 5s 扫描器（spec C1）。
   * 在历史恢复（loadFromStorage）之后调用；调用方以 try/catch 包住——本模块异常不得中断启动（spec §3-7）。
   * 首次扫描在 5s 后：避开开机首秒的面板入场动画；≤24h 错过的提醒届时补发（spec C4）。
   */
  _initTodoReminder(): void {
    // ① 升级首启一次性迁移（先于扫描器启动；本方法自身不抛）
    this._bootstrapTodoReminderOnce();
    this._todoNotify = createTodoNotifyWindow({
      BrowserWindow,
      screen,
      htmlPath: path.join(__dirname, '../renderer/todo-notify.html'),
      onAction: (action, id) => this._onTodoNotifyAction(action, id),
      // 提醒窗懒创建：主题变量需在此补挂（_applyThemeToWindows 只覆盖启动时已存在的窗口）。
      // 句柄在页面握手（可能早于 did-finish-load）时即展示：除 _hookThemeInjection（钩 did-finish-load）外，
      // 在握手时刻再注入一次（幂等），作为二保险
      onCreated: (win) => {
        const w = win as unknown as MenuWindowWindow;
        this._hookThemeInjection(w);
        w.webContents.once('todo-notify:ready', () => this._applyThemeToWindow(w));
      },
      // 主题闸门（页面方向实测）：页面 ready 在 DOMContentLoaded 发出，而注入脚本异步执行——
      // 若收到 ready 就立即 show，首帧会先闪兜底紫。句柄在页面就绪后、首次展示前调用一次并等其完成
      themeGate: (win) => this._themeGateForWindow(win as unknown as MenuWindowWindow),
      // 平台经参数注入（darwin 下窗口参数分支，照搬桌宠舞台 / 贴边条的实机修法，评审 R-09）
      platform: process.platform,
      // 出队前复核（评审 R-04）：排队期间条目已在面板被完成 / 删除 → 不再弹
      shouldShow: (id) => {
        const item = this.monitor.getHistory().find((h) => h.id === id);
        return !!item && !!item.todo && !item.todo.completed;
      },
      // 每次展示后重申 WS_EX_NOACTIVATE（评审 R-07，桌宠 / 主面板同款）：focusable:false 只禁键盘焦点链，
      // 鼠标点击仍会触发激活；_applyNoActivate 自带平台守卫与 try/catch
      onShown: (win) => {
        if (typeof this._applyNoActivate !== 'function') return;
        try { this._applyNoActivate(win as unknown as { getNativeWindowHandle: () => Buffer }); } catch (_) { /* 重申失败不影响展示 */ }
      },
      diag: (line) => _modDiag('[TodoNotify] ' + line),
    });
    // ② 空闲预热（编排裁定）：3s 后预建提醒窗，页面与主题在首次扫描（5s）前就绪；
    //    预热失败或 3s 内就到期的提醒仍走句柄的懒建排队路径。unref：不拖住进程退出
    this._todoNotifyWarmupTimer = setTimeout(() => {
      this._todoNotifyWarmupTimer = null;
      try { this._todoNotify?.ensure(); } catch (_) { /* 预热失败不影响提醒链路 */ }
    }, TODO_NOTIFY_WARMUP_MS);
    if (this._todoNotifyWarmupTimer && typeof this._todoNotifyWarmupTimer.unref === 'function') {
      this._todoNotifyWarmupTimer.unref();
    }
    // ③ 到期扫描器
    this._todoReminderTimer = setInterval(() => this._scanTodoReminders(), TODO_REMINDER_SCAN_MS);
  }

  /**
   * 升级首启一次性迁移（2026-12-07 编排裁定：提醒功能从升级后首启此刻起算）：
   * 存量未完成且已过生效时间点的待办直接置「已提醒」，避免升级后 5s 内逐条补弹（「升级即响」最坏形态）。
   * 一次性语义靠配置键 todoReminderBootstrapped 保证——此后重启 / 唤醒仍按 spec C4 正常补发 ≤24h 错过的提醒。
   * 读 / 写配置各自 try/catch：读失败或返回非对象按「尚未迁移」处理（多标不多弹）；写失败下次启动重做；全程不抛。
   * （注：storage._writeConfig 当前内部吞掉写失败、从不抛——真实写失败表现为键未落盘，下次启动自然重做；
   * 这里的 try/catch 是防 storage 日后改为抛错的护栏。）
   * @return 本次标记的待办条数（已迁移过返回 0）
   */
  _bootstrapTodoReminderOnce(): number {
    let marked = 0;
    try {
      let bootstrapped = false;
      try {
        const cfg = this.storage._readConfig();
        bootstrapped = !!cfg && typeof cfg === 'object' && cfg.todoReminderBootstrapped === true;
      } catch (err) {
        _modDiag('[TodoReminder] 升级首启迁移：读配置失败，按「尚未迁移」处理: ' + (err instanceof Error ? err.message : String(err)));
      }
      if (bootstrapped) return 0;
      const now = Date.now();
      for (const item of this.monitor.getHistory()) {
        const todo = item && item.todo;
        if (!todo || todo.completed) continue;
        const effectiveAt = effectiveReminderAt(todo);
        if (effectiveAt === null || effectiveAt > now || todo.remindedFor === effectiveAt) continue;
        if (this.monitor.markTodoReminded(item.id, effectiveAt).ok) marked++;
      }
      try {
        this.storage._writeConfig({ todoReminderBootstrapped: true });
      } catch (err) {
        _modDiag('[TodoReminder] 升级首启迁移：写配置失败，下次启动重做: ' + (err instanceof Error ? err.message : String(err)));
      }
      _modDiag('[TodoReminder] 升级首启迁移完成：已标记 ' + marked + ' 条存量过期待办（不补弹）');
    } catch (err) {
      _modDiag('[TodoReminder] 升级首启迁移异常（忽略，不影响提醒初始化）: ' + (err instanceof Error ? err.message : String(err)));
    }
    return marked;
  }

  /**
   * 提醒窗主题闸门（2026-12-07 页面方向实测）：对窗口执行一次主题变量注入并返回其 Promise，
   * 供提醒窗句柄在页面就绪后、首次展示前等待——防止首帧先闪兜底紫。
   * 脚本与 _applyThemeToWindow 同源（themeInjectScript + deriveTheme + _getThemeOverrides）；
   * 注入失败（reject / 同步抛错 / 窗口已销毁）也 resolve：闸门不阻塞展示。
   * @param win 提醒窗
   * @return 注入完成的 Promise（永不 reject）
   */
  _themeGateForWindow(win: MenuWindowWindow): Promise<unknown> {
    try {
      if (!win || win.isDestroyed() || !win.webContents) return Promise.resolve(undefined);
      const state = this._getThemeOverrides();
      const script = themeInjectScript(deriveTheme(state.themeColor, {
        border: state.themeBorderColor,
        title: state.themeTitleColor,
      }));
      return Promise.resolve(win.webContents.executeJavaScript(script)).catch(() => undefined);
    } catch (_) {
      return Promise.resolve(undefined);
    }
  }

  /** 退出清理（before-quit）：停扫描器、清预热定时器并销毁提醒窗；重复调用无副作用 */
  _disposeTodoReminder(): void {
    if (this._todoReminderTimer) {
      clearInterval(this._todoReminderTimer);
      this._todoReminderTimer = null;
    }
    if (this._todoNotifyWarmupTimer) {
      clearTimeout(this._todoNotifyWarmupTimer);
      this._todoNotifyWarmupTimer = null;
    }
    if (this._todoNotify) {
      this._todoNotify.destroy();
      this._todoNotify = null;
    }
  }

  /**
   * 扫描到期待办（spec C1–C4 / C10 / C11）：取 history 中带 todo 的条目映射成 ReminderTodoView → scanDueReminders。
   * 「先写标记、后展示」：silent 与 notify 都先 markTodoReminded(id, 生效时间)，再对 notify 入队提醒窗——
   * 保证同一时间点只弹一次、进程重启不重弹（spec C3 / §3-3）。整体 try/catch：扫描异常只落诊断，下轮重试。
   */
  _scanTodoReminders(): void {
    try {
      const now = Date.now();
      const views: ReminderTodoView[] = [];
      for (const item of this.monitor.getHistory()) {
        if (!item || !item.todo) continue;
        views.push({
          id: item.id,
          title: item.todo.title,
          completed: !!item.todo.completed,
          notify: item.todo.notify,
          dueAt: item.todo.dueAt,
          snoozeUntil: item.todo.snoozeUntil,
          remindedFor: item.todo.remindedFor,
          tags: item.todo.tags,
        });
      }
      const { notify, silent } = scanDueReminders(views, now);
      // 先写标记（silent 与 notify 都写）
      let marked = false;
      const ready: Array<{ view: ReminderTodoView; effectiveAt: number }> = [];
      for (const view of silent) {
        const effectiveAt = effectiveReminderAt(view);
        if (effectiveAt !== null && this.monitor.markTodoReminded(view.id, effectiveAt).ok) marked = true;
      }
      for (const view of notify) {
        const effectiveAt = effectiveReminderAt(view);
        if (effectiveAt === null) continue;
        // 写标记先于展示；标记失败（条目已不存在）则不展示
        if (this.monitor.markTodoReminded(view.id, effectiveAt).ok) {
          marked = true;
          ready.push({ view, effectiveAt });
        }
      }
      // 标记落盘先于展示（评审 R-15）：标记走 500ms 防抖，窗口期内进程被强杀会重启重弹——
      // 有标记写入就同步落盘一次（一轮扫描至多一次）
      if (marked) {
        try { this.monitor.flushSync(); } catch (err) {
          _modDiag('[TodoReminder] 标记后同步落盘失败（不影响提醒）: ' + (err instanceof Error ? err.message : String(err)));
        }
      }
      // 提醒窗句柄缺席（初始化失败）：仍已写标记，只标记不弹
      const notifyHandle = this._todoNotify;
      if (!notifyHandle) return;
      for (const entry of ready) {
        const view = entry.view;
        const sensitive = isSensitiveTodo(view);
        notifyHandle.enqueue({
          id: view.id,
          // 敏感标签待办不外发标题（隐私红线，spec C11）
          title: sensitive ? '' : truncateNotifyTitle(view.title),
          dueAt: typeof view.dueAt === 'number' && Number.isFinite(view.dueAt) ? view.dueAt : null,
          snoozeUntil: typeof view.snoozeUntil === 'number' && Number.isFinite(view.snoozeUntil) ? view.snoozeUntil : null,
          sensitive,
          overdueMs: now - entry.effectiveAt,
        });
      }
    } catch (err) {
      _modDiag('[TodoReminder] 扫描异常（忽略，下轮重试）: ' + (err instanceof Error ? err.message : String(err)));
    }
  }

  /**
   * 提醒窗动作分发（spec C6–C9）：open 唤面板并定位该待办；done 置已完成并同步面板；
   * snooze 稍后 10 分钟（monitor 默认时长）；dismiss 仅收起。任何异常只落诊断。
   * @param action 页面回传的动作
   * @param id 待办所在条目 id
   */
  _onTodoNotifyAction(action: string, id: string): void {
    try {
      if (action === 'open') {
        this._focusTodo(id);
      } else if (action === 'done') {
        if (this.monitor.completeTodo(id).ok) this.pushHistory();
      } else if (action === 'snooze') {
        // 编排裁定（2026-12-07）：snooze 后不推送面板（面板不展示「已稍后」状态）
        this.monitor.snoozeTodo(id, Date.now());
      }
      // dismiss：仅收起，无后续动作
    } catch (err) {
      _modDiag('[TodoNotify] 动作处理异常 action=' + action + ' id=' + String(id) + ': '
        + (err instanceof Error ? err.message : String(err)));
    }
  }

  /**
   * 「查看待办」（spec C6）：唤出主面板（贴边检测器 forceShow；缺席时 showInactive——兜底分支同样不夺焦，
   * 评审 R-14），再推送 todo:focus 让渲染层切待办视图并高亮该行。主窗口不存在 / 已销毁时静默。
   * @param id 待办所在条目 id
   */
  _focusTodo(id: string): void {
    try {
      if (this.edgeDetector) this.edgeDetector.forceShow();
      else if (this.mainWindow && !this.mainWindow.isDestroyed()) this.mainWindow.showInactive();
      if (this.mainWindow && !this.mainWindow.isDestroyed()) {
        this.mainWindow.webContents.send('todo:focus', id);
      }
    } catch (err) {
      _modDiag('[TodoNotify] 定位待办异常 id=' + String(id) + ': ' + (err instanceof Error ? err.message : String(err)));
    }
  }

  /**
   * 手动新建待办（spec A3–A4 / §5.2 todo:create）：载荷白名单归一化 → 入库 → 推送面板。
   * 只收纯数据（零路径、零出网）；失败返回 { ok: false, error } 供渲染层 toast，表单与输入由渲染层保留。
   * @param todo 渲染层经 IPC 传来的待办载荷
   * @return 成功给出新条目 id；失败给出错误文案
   */
  _createTodo(todo: unknown): TodoCreateResult {
    try {
      const normalized = normalizeManualTodo(todo);
      if (!normalized.ok) return { ok: false, error: normalized.error };
      const item = this.monitor.createTodoItem(normalized.todo);
      if (!item) return { ok: false, error: '待办数据非法' };
      this.pushHistory();
      return { ok: true, id: item.id };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      _modDiag('[TodoCreate] 新建待办异常: ' + message);
      return { ok: false, error: message || '新建待办失败' };
    }
  }

  /** 自定义标签规则变更广播（托盘开关/管理面板保存共用，2026-10-11） */
  _broadcastTagRulesUpdated(): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send('tag-rules-updated', this.storage.getCustomRules());
    }
  }

  /**
   * 强制窗口不占任务栏（2026-12-11 实测修复）。
   * 现场枚举：skipTaskbar:true 创建的主面板/托盘菜单/提醒窗 EXSTYLE 均无
   * WS_EX_TOOLWINDOW（0x80）也无 owner → Windows 仍给它们生成任务栏按钮，
   * 用户从任务栏关窗即销毁 mainWindow。Electron 的 setSkipTaskbar 只保证
   * 当时删 Tab，hide→show / 置顶级别变化后按钮会复活。这里直接写
   * GWL_EXSTYLE：置 TOOLWINDOW、清 APPWINDOW，且保留其余位（TOPMOST/NOACTIVATE/LAYERED）。
   */
  _ensureNoTaskbar(win: { getNativeWindowHandle: () => Buffer }): void {
    if (process.platform !== 'win32') return;
    try {
      const koffi = require('koffi');
      const user32 = koffi.load('user32.dll');
      const GetWindowLongPtrW = user32.func('intptr_t __stdcall GetWindowLongPtrW(intptr_t hWnd, int nIndex)');
      const SetWindowLongPtrW = user32.func('intptr_t __stdcall SetWindowLongPtrW(intptr_t hWnd, int nIndex, intptr_t dwNewLong)');
      const GWL_EXSTYLE = -20;
      const WS_EX_TOOLWINDOW = 0x00000080;
      const WS_EX_APPWINDOW = 0x00040000;
      const hwnd = win.getNativeWindowHandle().readBigInt64LE(0);
      const curRaw = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as number | bigint;
      const cur = typeof curRaw === 'bigint' ? curRaw : BigInt(Math.round(curRaw));
      const next = (cur | BigInt(WS_EX_TOOLWINDOW)) & ~BigInt(WS_EX_APPWINDOW);
      SetWindowLongPtrW(hwnd, GWL_EXSTYLE, typeof curRaw === 'bigint' ? next : Number(next));
    } catch (_) { /* 平台不支持/koffi 缺失时静默降级 */ }
  }

  /**
   * 切换 WS_EX_NOACTIVATE 样式：鼠标点击不激活窗口、不抢前台。
   * 这是 Ditto/uTools 类工具「点击不夺焦」的标准实现（Electron 无直接参数）。
   * focusable:false 只禁键盘焦点链，鼠标点击默认仍会触发 WM_MOUSEACTIVATE 激活；
   * NOACTIVATE 从源头禁掉，目标窗口自始至终保持焦点。
   * 2026-12-01：主面板常态开启；focus-search 时临时关闭以恢复键盘输入，
   * blur-search / 面板隐藏后恢复。桌宠舞台仍常开（旧调用点不变）。
   */
  _setNoActivate(win: { getNativeWindowHandle: () => Buffer }, enabled: boolean) {
    if (process.platform !== 'win32') return;
    try {
      const koffi = require('koffi');
      const user32 = koffi.load('user32.dll');
      const GetWindowLongPtrW = user32.func('intptr_t __stdcall GetWindowLongPtrW(intptr_t hWnd, int nIndex)');
      const SetWindowLongPtrW = user32.func('intptr_t __stdcall SetWindowLongPtrW(intptr_t hWnd, int nIndex, intptr_t dwNewLong)');
      const GWL_EXSTYLE = -20;
      const WS_EX_NOACTIVATE = 0x08000000;
      const WS_EX_TOPMOST = 0x00000008;
      const hwnd = win.getNativeWindowHandle().readBigInt64LE(0);
      // 修复（2026-11-11）：koffi 3.1.6 intptr_t 本机实测返回 number（非 BigInt，
      // 见 842 诊断区注释与今日 run3 日志 TypeError）——number & BigInt 抛
      // "Cannot mix BigInt and other types"，致 NOACTIVATE 一直未生效。
      // 读写类型自适应归一（EXSTYLE 实际都在低 32 位，Number 化安全）。
      const curRaw = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as number | bigint;
      const cur = typeof curRaw === 'bigint' ? curRaw : BigInt(Math.round(curRaw));
      // 先清 NOACTIVATE 位再按开关置位；TOPMOST 始终补齐（alwaysOnTop 内部也设该位）
      const base = (cur & ~BigInt(WS_EX_NOACTIVATE)) | BigInt(WS_EX_TOPMOST);
      const newStyle = enabled ? (base | BigInt(WS_EX_NOACTIVATE)) : base;
      const newStyleOut = typeof curRaw === 'bigint' ? newStyle : Number(newStyle);
      SetWindowLongPtrW(hwnd, GWL_EXSTYLE, newStyleOut);
      const afterRaw = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as number | bigint;
      const after = typeof afterRaw === 'bigint' ? afterRaw : BigInt(Math.round(afterRaw));
      const applied = (after & BigInt(WS_EX_NOACTIVATE)) !== 0n;
      console.log(`[Spike] WS_EX_NOACTIVATE ${enabled ? '请求应用' : '请求移除'} applied=${applied}: hwnd=${hwnd} exstyle 0x${cur.toString(16)} -> 0x${after.toString(16)}`);
    } catch (err) {
      console.warn('[Spike] WS_EX_NOACTIVATE 切换失败:', (err as Error).message);
    }
  }

  /** 常开 NOACTIVATE（桌宠舞台与面板隐藏恢复的语义入口） */
  _applyNoActivate(win: { getNativeWindowHandle: () => Buffer }) {
    this._setNoActivate(win, true);
  }

  /**
   * _diagCapture 的 Z 序兜底：唤出时前台不可用（桌面/任务栏/无前台）时，
   * 抓面板正下方压着的顶层窗口写回 tracked（Ditto 同款 GW_HWNDNEXT 下探）。
   * 仅在 tracked 当前为 0 时调用——避免覆盖已有有效记录。
   */
  _diagCaptureZFallback(ft: IndexFocusTrackerApi): void {
    let fb = 0;
    try {
      if (this.mainWindow && !this.mainWindow.isDestroyed() && this.pasteBridge) {
        const hb = this.mainWindow.getNativeWindowHandle();
        const panelHwnd = Number(hb.readBigUInt64LE(0));
        fb = this.pasteBridge.captureBelow(panelHwnd);
      }
    } catch { /* 回退失败保持 0 */ }
    if (fb > 0) _modDiag(`[Paste] capture z-fallback hwnd=${fb}`);
    if (fb > 0) {
      ft._targetHwnd = fb;
      ft._trackedAt = Date.now();
    } else {
      ft._targetHwnd = 0;
      ft._trackedAt = 0;
    }
  }

  /**
   * 持续跟踪真实前台窗口（2026-12-01 四修·切窗场景）。
   * 面板常显（Ditto 模型双击不收面板）时，唤出瞬间的 capture 只跑一次；用户切到
   * 别的程序后再双击，tracked 仍是旧目标。每 200ms 抓一次前台（过滤自身进程 /
   * Shell 瞬态 / 不可见），命中即刷新 tracked，使双击回退 tracked 时粘到当前程序。
   * 面板自身被 captureForeground 的自身进程过滤挡住，不会污染 tracked。
   */
  _startForegroundTracking(): void {
    if (process.platform !== 'win32') return;
    if (this._fgTrackPollId) return;
    this._fgTrackPollId = setInterval(() => {
      if (!this.pasteBridge || !this.focusTracker) return;
      const hwnd = this.pasteBridge.captureForeground(); // 已过滤自身/瞬态，失败返回 0
      if (hwnd > 0) {
        this.focusTracker._targetHwnd = hwnd;
        this.focusTracker._trackedAt = Date.now();
      }
    }, 200);
  }

  _stopForegroundTracking(): void {
    if (this._fgTrackPollId) {
      clearInterval(this._fgTrackPollId);
      this._fgTrackPollId = null;
    }
  }

  /**
   * 诊断版 capture：抓前台现场（hwnd/pid/class）+ 过滤判定，结果推送到渲染层 console。
   * 目标窗口可用则记录，否则清空（宁可无目标不贴错）。
   */
  _diagCapture() {
    const r: IndexCaptureVerbose = this.pasteBridge ? this.pasteBridge.captureForegroundVerbose() : { hwnd: 0, reason: 'no-bridge' };
    // 诊断直写 focusTracker 私有字段（既有债务，类型面经 FocusTrackerDiagnostics 收口）
    const ft = this.focusTracker!;
    _modDiag(`[Paste] capture hwnd=${r.hwnd} reason=${r.reason || 'ok'} cls=${r.cls || ''}`);
    if (r.hwnd > 0) {
      ft._targetHwnd = r.hwnd;
      ft._trackedAt = Date.now();
    } else if (r.reason === 'self-process') {
      // 四修（2026-12-01）：抓到面板自身（self-process）时**绝不**用 Z 序下探覆盖
      // tracked。面板常显 + 调试态 DevTools 常驻时，面板正下方第一个窗口通常是
      // 终端宿主/DevTools（实机 133562），不是用户目标。此前下探把它写进 tracked，
      // 把唤出前抓对的 WorkBuddy(657804) 覆盖掉 → 双击粘错窗口。已有 tracked 直接
      // 保留（持续跟踪轮询会维持其新鲜度）；tracked 仍为 0 才走下方兜底。
      _modDiag('[Paste] capture self-process → keep tracked=' + ft._targetHwnd);
      if (ft._targetHwnd) {
        // 保留有效记录，不覆盖
      } else {
        this._diagCaptureZFallback(ft);
      }
    } else {
      // reason=no-foreground / shell-or-transient / error：唤出时前台是桌面/任务栏
      // 才走 Z 序兜底，抓面板正下方压着的顶层窗口（Ditto 同款）。
      this._diagCaptureZFallback(ft);
    }
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.executeJavaScript(
        `console.log('[FocusTracker] capture: hwnd=${r.hwnd} ${r.reason || ''} ${r.cls ? 'class=' + r.cls : ''} pid=${r.pid || 0}')`
      ).catch(() => {});
    }
  }

  /**
   * macOS：辅助功能未授权时的引导。
   * CGEventPost 在未授权时无异常也无返回码，只能靠 AXIsProcessTrusted 提前判定并提示。
   */
  _promptAccessibility(): void {
    if (this._accessibilityPrompted) return;
    this._accessibilityPrompted = true;
    dialog.showMessageBox({
      type: 'warning',
      title: '需要「辅助功能」权限',
      message: 'ClipSense 需要「辅助功能」权限才能自动粘贴',
      detail: '打开「系统设置 → 隐私与安全性 → 辅助功能」，勾选 ClipSense（开发模式为 Electron）后重试。授权后无需重启应用。',
      buttons: ['打开系统设置', '稍后'],
      defaultId: 0,
      cancelId: 1,
    }).then((result: { response: number }) => {
      if (result.response === 0) {
        shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility');
      }
    }).catch(() => {});
  }

  async init() {
    // FFI 健康自检：koffi .node 缺失是双击粘贴/不夺焦全体失效的静默根因，
    // 必须在日志里留下显式结论（2026-12-01 三轮定位教训）。
    _diagnoseFfiBinding();
    this.createWindow();
    this.initTray();
    this.registerShortcut();
    this.setupIPC();

    // 主题色启动应用（2026-11-19）：已创建窗口主动注入；后续窗口走 browser-window-created 钩子
    this._applyThemeToWindows();
    // 定时换色启动（2026-11-30）：从 config.themeAuto 恢复开关与周期
    this._initThemeAuto();

    // 初始化边缘检测器（贴边 / 自动隐藏 / 鼠标唤出）
    // createWindow() 已同步创建两窗口；! 为类型收窄（运行时恒非空）
    this.edgeDetector = new EdgeDetector(this.mainWindow!, this.triggerWindow!);
    // 穿透透明度持久化（2026-11-02 托盘菜单）：启动应用 config.passthroughOpacity（null=默认 0.5）
    this.edgeDetector.setPassthroughOpacity(this._getPassthroughOpacity());
    // 固定档透明度持久化（2026-11-16 滑块窗）：启动应用 config.pinnedOpacity（null=默认 0.6）
    this.edgeDetector.setPinnedOpacity(this._getPinnedOpacity());
    // 固定窗口状态恢复（2026-12-02 小M）：启动读 config.windowPinned 应用到 edgeDetector，
    // restoreStateOnly 只落内存态不弹窗——启动时面板保持隐藏，首次唤出即固定语义
    //（不自动隐藏）；置顶等级窗口创建时已设，无需重申。
    this.edgeDetector.setPinned(this._getWindowPinned(), { restoreStateOnly: true });
    // 修饰键（Alt）按住穿透（2026-10-13）：注入全局键态探针（koffi 惰性绑定，非 win32 恒 false）+
    // 取证日志句柄（§5-③：落盘 userData，逐站编号定位链路断点）
    this.edgeDetector.setModifierProbe(() => _isAltPhysicallyDown(), _modDiag);
    this.edgeDetector.setOnShown(() => {
      // capture 主进程日志用户看不到；把每次 capture 的判定结果推送到渲染层 console
      this._diagCapture();
      // 桌宠模式：面板可见期隐藏舞台（alwaysOnTop 会盖住面板），收起时再召回
      if (this._petModeOn && this.petStage && !this.petStage.isDestroyed()) {
        this.petStage.hide();
      }
    });
    this.edgeDetector.setOnHidden(() => {
      // 面板收起后句柄生命周期结束：下次唤出时重新 capture。
      // （双击不收面板，同一显示周期内句柄持续有效，支持连续粘贴多条目）
      this.focusTracker!.clear(); // 回调触发时 init 已完成创建（运行时恒非空）
      // 搜索态收起兜底：无论 blur-search 是否走到，隐藏后都回到不夺焦常态。
      this._mainPanelKeepNoActivate = true;
      if (this.mainWindow && !this.mainWindow.isDestroyed()) this._setNoActivate(this.mainWindow, true);
      // 桌宠模式：面板收起 → 舞台回归。改走 _showPetWindow（show 后重申置顶）：
      // hide→show 周期是掉 topmost 带的高频路径——置顶丢失的主要场景
      if (this._petModeOn && (!this.petStage || this.petStage.isDestroyed())) {
        // 启动延迟登场（2026-11-03 Bug1）补口：面板在场时舞台未创建（petStage=null），
        // 收起瞬间在这里首次创建——否则桌宠永不出现
        this._createPetStage();
      } else if (this._petModeOn && this.petStage && !this.petStage.isDestroyed()) {
        this._showPetWindow();
      }
    });
    // Ditto/CopyQ 模型：面板显示前记录原前台窗口，双击粘贴时由 PasteBridge 原子恢复+注入。
    // FFI 同步抓取（微秒级），无 PS 冷启动，消除「唤出后立即双击」的时序竞争。
    this.pasteBridge = new PasteBridge();
    // 诊断直写面经结构接口收口（FocusTracker 私有字段外部直写为既有债务，运行时零改动）
    this.focusTracker = new FocusTracker(this.pasteBridge) as unknown as IndexFocusTrackerApi;
    // 切窗场景（2026-12-01 四修）：面板常显时持续跟踪真实前台，用户切到别的程序后
    // tracked 自动更新，双击回退 tracked 即粘到当前程序，不靠 Z 序猜面板下方窗口。
    this._startForegroundTracking();
    // 窗口可见性权威推送（2026-09-30）：backgroundThrottling:false（弹出闪烁修复引入）
    // 的副作用是 document.visibilityState 恒 'visible'（窗口隐藏也不变），渲染层贴边
    // 动画 gate 依赖 visibilityState==='hidden' 判定 → 永不进入贴边态，动画播进隐藏
    // 窗口（不可见）且 onPulse 不触发。改以主进程 isWindowVisible 为唯一权威。
    this.edgeDetector.setOnVisibilityChanged((v) => {
      if (this.mainWindow && !this.mainWindow.isDestroyed()) {
        this.mainWindow.webContents.send('window:visibility', v);
      }
    });
    // setOnShown 单槽回调：桌宠面板可见期隐藏舞台的逻辑已在上方注册处合并
    //（两处注册会相互覆盖，2026-10-13 去重）
    this.edgeDetector.start();
    // 统计与等级模块（2026-11-05 spec §一）：独立 clipboard-stats.json，与历史文件解耦；
    // load 内含 90 天滚动清理与损坏容错（统计损坏不影响剪贴板数据）
    try {
      this.statsStore = new StatsModule.StatsStore(path.join(app.getPath('userData'), 'clipboard-stats.json'));
      this.statsStore.load();
      // 启动静默推送（2026-11-05 footer 终版）：面板徽章数据就绪即常驻显示。
      // 延迟 1.5s 等渲染层订阅就绪（did-finish-load 后 onStatsSummary 才挂上）。
      setTimeout(() => { try { this._pushStatsSummary(); } catch (_) {} }, 1500);
    } catch (_) { this.statsStore = null; }
    // 桌宠模式接线（P0 spike）：Alt 穿透边沿联动舞台 + 启动时应用持久化模式
    //（决策 1：缺省/旧配置 = edge，存量用户零感知）
    this.edgeDetector.setOnModifierEdge((active) => {
      this._petAltActive = active;
      this._applyPetIgnore();
    });
    // 置顶保活（2026-10-14 置顶修复）：睡眠/恢复后显示拓扑重建，topmost 带成员
    // 资格不保证保留——resume 重申全部置顶窗口（幂等尽力而为，失败静默）
    powerMonitor.on('resume', () => {
      if (this.petStage && !this.petStage.isDestroyed()) this.petStage.setAlwaysOnTop(true);
      // 贴边条睡眠恢复后重申 screen-saver 带（2026-12-01 遮挡修复）：
      // 不带 level 的 setAlwaysOnTop(true) 会落到 floating/normal，失去置顶强度。
      if (this.triggerWindow && !this.triggerWindow.isDestroyed()) {
        try {
          this.triggerWindow.setAlwaysOnTop(true, process.platform === 'win32' ? 'screen-saver' : 'floating');
        } catch (_) { /* 降级：保留构造器 alwaysOnTop */ }
      }
      // 待办到期提醒（2026-12-07）：睡眠唤醒后立即补扫一次（≤24h 错过的补发，spec C4）；
      // 与被睡眠推迟的 5s 定时器叠加时靠 remindedFor 去重，不会重复弹
      this._scanTodoReminders();
    });
    // Alt 残留自愈（2026-10-15 发现）：测试脚本/异常路径可能让物理 Alt 态残留
    // （S3 持续 active=true 但用户没按 Alt）→ 桌宠完全穿透不可交互。每 5s 复查
    // GetAsyncKeyState，若 Alt 已物理释放但状态机仍 active 则强制复位。
    this._altRescueId = setInterval(() => {
      try {
        if (this._petAltActive && !this.edgeDetector) return;
        const stillDown = _isAltPhysicallyDown();
        if (this._petAltActive && !stillDown) {
          _modDiag('[Pet] Alt 残留自愈触发：物理已释放但状态机仍 active，强制复位');
          this._petAltActive = false;
          this._applyPetIgnore();
        }
      } catch (_) { /* 取证失败不影响 */ }
    }, 5000);
    // 大小可调（2026-10-14）：启动时应用持久化缩放系数（默认 1）
    this._petScale = this._getPetScale();
    // 窗口行为开关（2026-11-13）：点击桌宠是否唤出主面板 + 调试 DevTools 是否自动弹出。
    // 统一由 config 初始化，保证托盘 checkbox 显示态与实际行为一致（旧实现
    // _petDebugMode 恒 false 起步、did-finish-load 却直读 config，二者失配）。
    try {
      const cfg = this.storage._readConfig();
      // 缺省「不弹」：只有配置里显式 true 才恢复点击唤出面板，避免历史配置缺键时
      // 又退回「点一下就弹主面板 + 桌宠被遮半截」的旧行为。
      this._petClickSummon = cfg.petClickSummon === true;
      // 三处调试开关各自独立恢复（2026-12-01 拆分）：start:dev 下谁勾选谁在窗口就绪后自动弹 DevTools，
      // 勾选态与实际弹出一一对应。非 start:dev 由 _debugAllowed() 二次拦截，不会弹。
      this._mainPanelDebugMode = cfg.mainPanelDebugMode === true;
      this._petDebugMode = cfg.petDebugMode === true;
      this._trayMenuDebugMode = cfg.trayMenuDebugMode === true;
      this._updateWindowDebugMode = cfg.updateWindowDebugMode === true;
    } catch (_) { /* 读配置失败保持缺省值 */ }
    // 启动审计：把窗口弹出相关开关的落地值写进诊断日志，避免「改了但没生效」
    // 只能靠肉眼猜（2026-11-13 复现：config 缺键 + 缺省 true 导致开关形同虚设）。
    _modDiag('[Pet] init flags: petClickSummon=' + this._petClickSummon
      + ' mainPanelDebugMode=' + this._mainPanelDebugMode
      + ' petDebugMode=' + this._petDebugMode
      + ' trayMenuDebugMode=' + this._trayMenuDebugMode
      + ' updateWindowDebugMode=' + this._updateWindowDebugMode
      + ' petScale=' + this._petScale);
    this._applyHideMode();

    // 异常快照接线（2026-10-11）：渲染进程/子进程异常落盘；原生崩溃的 .dmp 由 Crashpad 接管
    app.on('render-process-gone', (_event: unknown, webContents: any, details: any) => {
      crashDump.writeTextSnapshot(
        crashLogDir,
        'render-process-gone',
        crashDump.buildExceptionLines('render-process-gone', `${details.reason} (exitCode=${details.exitCode})`, {
          url: webContents.getURL(),
        })
      );
      crashDump.rotateCrashLogs(crashLogDir);
    });
    app.on('child-process-gone', (_event: unknown, details: any) => {
      crashDump.writeTextSnapshot(
        crashLogDir,
        `child-process-gone-${details.type}`,
        crashDump.buildExceptionLines('child-process-gone', `${details.reason} (exitCode=${details.exitCode})`)
      );
      crashDump.rotateCrashLogs(crashLogDir);
    });
    try {
      console.log(`[Spike] 崩溃转储目录(dmp): ${app.getPath('crashDumps')}`);
    } catch (_) { /* 尚未就绪时忽略 */ }
    console.log(`[Spike] 异常快照目录: ${crashLogDir}`);
    // 初次显示也使用非激活方式，并在抢焦点前记录原目标窗口。
    // 桌宠/纯隐藏模式不开机弹面板（桌宠模式_ applyHideMode 会接管隐藏态）
    if (this._getHideMode() === 'edge') this.edgeDetector.forceShow();
    // 2026-09-10 焦点模型回切：窗口恒为可聚焦（原 setFocusable(false) 移除）。

    // 启动时从磁盘恢复历史（重启不丢失）
    const restoredCount = this.monitor.loadFromStorage();
    if (restoredCount > 0) {
      console.log(`[Spike] 已从存储恢复 ${restoredCount} 条历史`);
    }

    // 待办到期提醒（2026-12-07）：历史恢复之后初始化（5s 扫描 + 睡眠唤醒补发）。
    // try/catch 包住：提醒模块任何异常只落诊断，不得中断启动（spec §3-7）
    try {
      this._initTodoReminder();
    } catch (err) {
      _modDiag('[TodoReminder] 初始化失败（提醒功能停用，不影响启动）: ' + (err instanceof Error ? err.message : String(err)));
    }

    // 加密状态提示
    if (!this.storage.isEncryptionAvailable()) {
      console.warn('[Spike] ⚠ safeStorage 加密不可用（可能为 WSL/无钥匙串环境），历史将以明文落盘');
    } else {
      console.log('[Spike] ✅ 历史加密已启用（safeStorage / OS 钥匙串）');
    }

    // 剪贴板变化 → 推送给渲染进程
    this.monitor.setOnChange((item, history) => {
      console.log(`[Spike] 剪贴板变化: ${item!.preview}`); // changed=true 分支 item 恒非空（tick 契约）
      // S1 埋点（2026-11-05 spec §一）：复制入库 +1（被动积累，零主动采集）
      try { if (this.statsStore) { this.statsStore.record('copy'); this._pushStatsSummary(); } } catch (_) {}
      // 本地语义底座（2026-12-02）：规则前置后异步补 Todo 打分与语义标签；
      // 模型未加载/失败时 analyze 返回 null，既有规则链路零影响。
      if (item && item.type === 'text' && typeof item.text === 'string'
        && semanticEngine.shouldAnalyze(item.text, item.tags)) {
        semanticEngine.analyze(item.text, item.tags).then((result) => {
          if (!result) return;
          if (this.monitor.applySemanticResult(item.id, result.tags, result.todoScore, result.tagScores)) this.pushHistory();
        }).catch((err: unknown) => {
          console.warn('[Semantic] 后台分析失败:', (err as Error).message);
        });
      }
      this.pushHistory();
    });

    // 启动同步：恢复历史后，立即检查系统剪贴板，把未同步的新数据同步进来
    const syncResult = this.monitor.syncNow();
    if (syncResult.changed) {
      console.log(`[Spike] 启动同步：已将系统剪贴板内容归档: ${syncResult.item!.preview}`); // changed 分支 item 恒非空
    } else {
      console.log('[Spike] 启动同步：系统剪贴板无新内容（已在历史中或为空）');
    }

    this.monitor.start();

    // 恢复 + 同步后，推一次给渲染进程（避免窗口先加载空列表）
    this.pushHistory();

    console.log('[Spike] 剪贴板监听已启动（轮询间隔 600ms）');
    console.log('[Spike] 边缘唤出已启动（鼠标靠右边缘 5px 唤出）');
    console.log('[Spike] 现在复制任何文本，会自动出现在面板里');
  }
}

const spikeApp = new ClipboardSpikeApp();

// 全局任务栏隔离（2026-12-11）：所有由本应用创建的窗口在 show 后统一强制
// WS_EX_TOOLWINDOW，避免任务栏出现 ClipSense 图标（托盘工具不该占任务栏）。
// 注册时机早于 createWindow()（在 app.whenReady 内调用），覆盖主面板/触发条/
// 托盘菜单/桌宠/提醒窗/更新窗/技能窗等所有后续窗口。
app.on('browser-window-created', (_e: unknown, win: any) => {
  try {
    // 创建当下先写一次（部分窗口全程不触发 show，如隐藏触发条宿主）
    if (!win.isDestroyed()) spikeApp._ensureNoTaskbar(win);
    win.on('show', () => {
      if (win && !win.isDestroyed()) spikeApp._ensureNoTaskbar(win);
    });
  } catch (_) { /* 异常窗口对象不阻断创建 */ }
});

// JS 层异常快照接线（2026-10-11）：uncaughtException/unhandledRejection 记录完整快照后
// 保持应用存活（托盘常驻工具单点 JS 异常不应整体退出）；原生崩溃由 Crashpad 接管
const crashLogDir = path.join(app.getPath('userData'), 'crash-logs');
crashDump.setupExceptionCapture({
  logDir: crashLogDir,
  keep: 50,
  getState: () => ({
    version: app.getVersion(),
    uptimeSec: Math.round(process.uptime()),
    heapUsed: process.memoryUsage().heapUsed,
    mainWindowAlive: !!spikeApp.mainWindow && !spikeApp.mainWindow.isDestroyed(),
    panelVisible: spikeApp.edgeDetector ? spikeApp.edgeDetector.isWindowVisible : null,
    historyCount: (() => { try { return spikeApp.monitor.getHistory().length; } catch (_) { return null; } })(),
  }),
});

// 单实例锁（2026-09-11 22:24）：双实例并行会争抢全局快捷键与剪贴板监听，
// 粘贴目标跟踪互相污染（实测 21:22 起双实例并行）。抢不到锁 = 已有实例在跑，直接退出。
if (!app.requestSingleInstanceLock()) {
  // 2026-11-22：抢锁失败=已有实例占锁。曾发生僵尸实例（init 卡死）持锁 40 分钟，
  // 期间用户所有启动都被此分支静默吞掉，表象=「启动后什么都不弹」。留痕便于归因。
  _modDiag('[Boot] 抢单实例锁失败 → 退出（已有实例持锁，若其无响应需手动结束旧进程）');
  app.quit();
} else {
  app.on('second-instance', () => {
    // 重复启动尝试：唤出已有实例的面板（未初始化完成时静默）
    _modDiag('[Boot] second-instance 事件（重复启动尝试）');
    spikeApp._summonMainPanel();
  });
  app.whenReady().then(async () => {
    // macOS：菜单栏常驻工具形态——隐藏 Dock 图标（等同 Windows skipTaskbar；
    // 打包配置里的 LSUIElement 也会兜底，开发模式靠 runtime API）
    if (process.platform === 'darwin' && app.dock) {
      try { app.dock.hide(); } catch (_) { /* 无 dock（headless/CI）时忽略 */ }
    }
    _modDiag('[Boot] app ready → init 开始（pid=' + process.pid + '）');
    await spikeApp.init();
    _modDiag('[Boot] init 完成 → 启动自检（pid=' + process.pid
      + ' panelVisible=' + (spikeApp.edgeDetector ? spikeApp.edgeDetector.isWindowVisible : 'n/a') + '）');
    // 启动自检（2026-11-22）：init 完成后面板应已在显示链中（edge 模式 forceShow /
    // pet 模式 _applyHideMode forceShow）。1.5s 后仍未可见 = 显示链异常，落盘现场。
    setTimeout(() => {
      try {
        const ed = spikeApp.edgeDetector;
        const mw = spikeApp.mainWindow;
        _modDiag('[Boot] 启动自检 1.5s：panelVisible=' + (mw && !mw.isDestroyed() ? mw.isVisible() : 'no-win')
          + ' isWindowVisible=' + (ed ? ed.isWindowVisible : 'n/a') + ' showLock=' + (ed ? String(ed._showAnimationId) : 'n/a'));
      } catch (e) { _modDiag('[Boot] 启动自检异常: ' + String(e)); }
    }, 1500);
    // 菜单窗全链路自检（CLIPSENSE_MENU_SELFTEST=1 时启用，2026-11-16 调试工具）：
    // 启动 8s 后用桌宠窗真实 bounds 自动触发一次 pet-menu:show → 定位 → reveal，
    // 日志可完整取证 reveal/isVisible/z-order，无需人工点击。
    if (process.env.CLIPSENSE_MENU_SELFTEST === '1') {
      let selfTestTries = 0;
      const selfTestTimer = setInterval(() => {
        const win = spikeApp.petStage;
        if (win && !win.isDestroyed() && win.isVisible()) {
          clearInterval(selfTestTimer);
          const b = win.getBounds();
          _modDiag(`[SelfTest] 触发菜单窗自检 桌宠窗=(${b.x},${b.y} ${b.width}x${b.height})`);
          spikeApp._openMenuWindowAt(b.x + b.width / 2, b.y + b.height / 2, b);
        } else if (++selfTestTries > 30) {
          clearInterval(selfTestTimer);
          _modDiag('[SelfTest] 30s 内桌宠窗未就绪，自检中止');
        }
      }, 1000);
    }
  });
}

app.on('window-all-closed', () => {
  // 有托盘，保持后台；spike 也允许通过托盘退出
});

app.on('activate', () => {
  // macOS：点击 Dock 图标（若可见）时唤出面板；统一走 forceShow，不直接 show() 已销毁窗口
  spikeApp._summonMainPanel();
});

app.on('before-quit', () => {
  // 2026-12-11：先置退出标志，close 拦截器据此放行销毁（否则托盘退出会被改隐藏挂住）
  spikeApp._isQuitting = true;
  spikeApp.disposeQuickActions?.();
  globalShortcut.unregisterAll();
  if (spikeApp.triggerWindow && !spikeApp.triggerWindow.isDestroyed()) {
    spikeApp.triggerWindow.destroy();
  }
  spikeApp.monitor.finalizeClear(); // 退出即落实清空：不让撤销窗口跨重启复活已清数据
  spikeApp.monitor.stop();
  spikeApp._disposeTodoReminder(); // 待办到期提醒：停扫描器 + 销毁提醒窗（2026-12-07）
  if (spikeApp.edgeDetector) spikeApp.edgeDetector.stop();
  spikeApp._stopTrayMenuTopKeep();
  spikeApp._stopTriggerTopKeep();
  spikeApp._stopForegroundTracking();
  if (spikeApp.themeAutoScheduler) spikeApp.themeAutoScheduler.dispose();
});

export = ClipboardSpikeApp;
