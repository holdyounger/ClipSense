/**
 * edge-detector.ts - 边缘悬停 + 自动隐藏模块（移植自 KeySense）
 *
 * 功能：
 * - 鼠标靠近屏幕右边缘（5px）唤出窗口
 * - 鼠标离开窗口后定时自动隐藏
 * - 隐藏时贴边（滑动 + 淡出动画）
 * - 重新显示时恢复位置
 *
 * 为剪贴板 spike 做的精简移植，去掉欢迎页、固定、复杂状态机，
 * 保留核心：贴边 + 定时隐藏 + 鼠标唤出。
 *
 * TS 迁移（2026-10-10，第五批 #3）：CommonJS 模块（export = 与 .js
 * module.exports 同形，require 方零改动）；BrowserWindow/screen 以最小
 * 接口建模；_showWindow(display?) 保留 .js 无参兜底路径语义（display!
 * 断言，缺省时与 .js 同点抛 TypeError）；_showAnimationId 兼容 'pending'
 * 占位字符串（过渡锁先行立起）；死代码 rightEdge/width/displayX 移除
 * （noUnusedLocals 强制，grep 证实零引用）；检测/动画/倒计时逻辑零改动。
 */

// ==================== TS 类型（第五批 #3，2026-10-10） ====================
/** 平面坐标/矩形（与 header-hover.ts CursorPoint/WindowBounds 同形） */
interface EdgePoint { x: number; y: number; }
interface EdgeRect { x: number; y: number; width: number; height: number; }

/** electron screen 子集 */
interface EdgeScreenApi {
  getCursorScreenPoint: () => EdgePoint;
  getDisplayNearestPoint: (point: EdgePoint) => EdgeDisplay;
}

// 弹出链路计时起点（2026-10-29 切换卡顿取证）：_showWindow 置位，_beginShowTransition 消费
let __showT0 = 0;

/** electron Display 子集（本模块消费 workArea/workAreaSize） */
interface EdgeDisplay {
  workArea: EdgeRect;
  workAreaSize: { width: number; height: number };
}

/** electron WebContents 子集 */
interface EdgeWebContents {
  send: (channel: string, ...args: unknown[]) => void;
  executeJavaScript: (code: string) => Promise<unknown>;
  sendInputEvent: (event: { type: string; x: number; y: number }) => void;
}

/** electron BrowserWindow 子集（主窗口消费面） */
interface EdgeMainWindow {
  isDestroyed: () => boolean;
  getBounds: () => EdgeRect;
  isVisible: () => boolean;
  isMinimized: () => boolean;
  restore: () => void;
  hide: () => void;
  show: () => void;
  showInactive: () => void;
  focus: () => void;
  isFocused: () => boolean;
  setAlwaysOnTop: (flag: boolean, level?: string) => void;
  /** Z 序置顶（固定态 ding 唤回用；测试桩可缺省） */
  moveTop?: () => void;
  /** 只改位置不改尺寸（固定态 ding 唤回用；测试桩可缺省降级到 setBounds） */
  setPosition?: (x: number, y: number) => void;
  setBounds: (bounds: EdgeRect) => void;
  setMinimumSize: (minWidth: number, minHeight: number) => void;
  setIgnoreMouseEvents: (ignore: boolean, opts?: { forward?: boolean }) => void;
  webContents: EdgeWebContents;
}

/** 触发条窗口（主窗口面 + index.js/本模块写入的动态贴边标记） */
interface EdgeTriggerWindow extends EdgeMainWindow {
  _edge?: 'left' | 'right';
}

/** header hover 状态机最小面（createHeaderHoverState 返回值同构） */
interface EdgeHeaderHoverMachine {
  update: (inHeader: boolean) => { changed: boolean; state: boolean };
  markShown: () => void;
  reset: () => void;
}

/** 倒计时状态（getCountdown / countdown-update 频道） */
interface EdgeCountdownState {
  isCountingDown: boolean;
  remainingMs: number | null;
}

const { screen } = require('electron') as { screen: EdgeScreenApi };
const { DRAWER } = require('./trigger-anim') as { DRAWER: { travel: number; restWidth: number } };
/** 贴边条高度规范（2026-12-01 定稿，替代前两轮无依据试错的 48/72）：
 *  贴边条 = 面板收起后 header 留下的把手，高度必须 ≤ header hover 态 60px，
 *  否则把手比展开后的 header 还大、视觉层级倒挂（72px 即栽在这里）。
 *  取 56px：既落入 [静止 header 32, hover header 60] 区间，又与 macOS 既有
 *  TRIGGER_BAR_HEIGHT_MAC=56 对齐，跨平台观感统一。热区高度 = 窗口高度。 */
const TRIGGER_BAR_HEIGHT_WIN = 56;
const TRIGGER_BAR_HEIGHT_MAC = 56;
// Header 可变高度（方案 A，2026-09-28）：hover 判定纯逻辑 + 高度常量（header-hover）
const {
  isCursorInHeaderRegion, clampHeaderHeight, createHeaderHoverState,
  HEADER_REST_HEIGHT,
  HEADER_DRAG_RESUME_MS,
} = require('./header-hover') as {
  isCursorInHeaderRegion: (point: EdgePoint, wb: EdgeRect) => boolean;
  clampHeaderHeight: (h: number) => number;
  createHeaderHoverState: () => EdgeHeaderHoverMachine;
  HEADER_REST_HEIGHT: number;
  HEADER_DRAG_RESUME_MS: number;
};
const { computeOpacity } = require('./window-opacity') as {
  computeOpacity: (state?: { pinned: boolean; isCountingDown: boolean; remainingMs: number; totalMs: number; passthroughActive?: boolean; passthroughOpacity?: number; pinnedOpacity?: number }) => number;
};
const { WINDOW_WIDTH, WINDOW_HEIGHT, WINDOW_HALF_WIDTH } = require('./window-dims') as {
  WINDOW_WIDTH: number;
  WINDOW_HEIGHT: number;
  WINDOW_HALF_WIDTH: number;
};
// 修饰键按住穿透状态机（2026-10-13，触发键=Alt）：纯逻辑防抖 + 边沿生成；键态探针由 index.ts 注入
const { createModifierPassthrough } = require('./modifier-passthrough') as typeof import('./modifier-passthrough');

class EdgeDetector {
  mainWindow: EdgeMainWindow;
  triggerWindow: EdgeTriggerWindow | null;
  intervalId: NodeJS.Timeout | null;
  _searchActive: boolean;
  _overlayActive: boolean;
  hideTimerId: NodeJS.Timeout | null;
  isActive: boolean;
  isWindowVisible: boolean;
  edgeWidth: number;
  triggerWidth: number;
  triggerHeight: number;
  hideDelay: number;
  checkInterval: number;
  /** 桌宠唤出后面板未首次进入前挂起自动隐藏（2026-10-29 双击粘贴修复） */
  _petAwaitPanelEnter: boolean;
  _lastIsOverPanel: boolean;
  _lastDraggedPos: { x: number; y: number } | null;
  _hiddenAtPos: { x: number; y: number } | null;
  _hiddenEdge: 'left' | 'right';
  _headerHeight: number;
  _dragResumeAt: number;
  _headerHover: EdgeHeaderHoverMachine;
  _headerHoverLast: boolean;
  _onWindowVisibilityChanged: ((visible: boolean) => void) | null;
  _appliedOpacity: number | null;
  _isDragging: boolean;
  _hideDeadline: number | null;
  isCountingDown: boolean;
  _hiddenCompletedAt: number;
  _wasOverTrigger: boolean;
  /** 触发条 hover 反馈去重态(2026-11-11 mac 原生化:把手点亮) */
  _barHoverLast: boolean;
  _suppressTriggerUntilLeave: boolean;
  _mouseLeaveDebounceId: NodeJS.Timeout | null;
  isPinned: boolean;
  _hideAnimationId: NodeJS.Timeout | null;
  /** 过渡锁兼动画定时器：'pending' 占位（prepare 前先行立起，clearTimeout 对字符串无害） */
  _showAnimationId: NodeJS.Timeout | string | null;
  /** prepare 确认硬超时（ms）：渲染层双 rAF 永不 resolve 时的兜底显示时限。
   *  2026-11-22 实机：macOS 27.2 隐藏透明窗口 compositor 间歇不出帧，prepare
   *  Promise 冻结 9s~146s（正常 ~0.8s）→ 窗口永不 show + 轮询冻结 →「启动后
   *  主面板不主动弹出」。900ms ≈ 正常链路（0.8s）+ 余量；测试可覆盖加速。 */
  prepareFallbackMs: number;
  /** 已启动过渡的代际：_beginShowTransition 消费后记录，迟到的 prepare 确认
   *  不得二次走显示链（超时兜底与正常确认竞态）。0=尚无过渡启动。 */
  _showTransitionGen: number;
  _showGeneration: number;
  _isHiding: boolean;
  /** 隐藏完成回调（setOnHidden 注入；null = 未注入） */
  _onHidden: (() => void) | null = null;
  /** 弹出回调（setOnShown 注入） */
  _onShown: (() => void) | null = null;
  /** Alt 穿透确认边沿回调（index.ts 注入，桌宠舞台联动；null = 无接线） */
  _onModifierEdge: ((active: boolean) => void) | null = null;
  /** 非贴边模式下抑制贴边条回归（setTriggerSuppressed 写入；默认 false = 现行为） */
  _triggerSuppressed: boolean = false;
  /** 隐藏模式（2026-10-13 桌宠 P0）：pet/hidden 停用贴边热区唤出；轮询恒运行
   * （Alt 穿透探针 tick、面板可见期自动隐藏、透明度同步都依赖这条 100ms 心跳） */
  _mode: 'edge' | 'pet' | 'hidden' = 'edge';
  /** 显式唤出（Alt+V）意图：在途弹出链在 show 完成后消费一次。
   *  旧版在 toggle() 返回后立即 focus()——此时窗口仍是隐藏态，focus 为空操作，
   *  面板出现后不持焦点，首次点击被系统激活吞掉（双击退化为单击）、Ctrl+F 不可用。 */
  _focusAfterShow: boolean = false;
  /** 本轮弹出链的滑入方向（toggle 在 prepare 冻结期兜底显示时复用） */
  _showEdge: 'left' | 'right' = 'right';
  /** 修饰键（Alt）全局键态探针（index.ts 注入 koffi GetAsyncKeyState；null=未注入，功能禁用） */
  _modProbe: (() => boolean) | null;
  /** 穿透链路取证日志句柄（index.ts 注入，落盘 userData；null=不落盘） */
  _modDiag: ((msg: string) => void) | null;
  /** 穿透状态机（纯逻辑：防抖 + 边沿生成，modifier-passthrough；键位无关，探针决定键位） */
  _modPass: ReturnType<typeof createModifierPassthrough>;
  /** 自定义穿透档位（2026-11-02 托盘菜单）：null=未设置走 OPACITY_PASSTHROUGH 默认 */
  _passthroughOpacity: number | null = null;
  /** 自定义固定档位（2026-11-16 滑块窗）：null=未设置走 OPACITY_PINNED 默认 60% */
  _pinnedOpacity: number | null = null;

  constructor(mainWindow: EdgeMainWindow, triggerWindow: EdgeTriggerWindow | null = null) {
    this.mainWindow = mainWindow;
    this.triggerWindow = triggerWindow;
    this.intervalId = null;
    this._searchActive = false;   // 搜索输入中（挂起自动隐藏）
    this._overlayActive = false;  // 模态 overlay（关于/欢迎页）打开中（挂起自动隐藏，2026-10-11 BUG1）
    this.hideTimerId = null;
    this.isActive = false;
    this.isWindowVisible = false;
    this.edgeWidth = 5;
    /** 触发条真实命中宽度（2026-12-01 规范定稿 12px：原 6 → 试错 16 之间取克制值）；
     *  不能把透明外壳扩展成整段屏幕区域 */
    this.triggerWidth = 12;
    /** 贴边触发条高度兜底：静止态 header 常量（方案 A 硬前提，32 替代旧实测兜底 56） */
    this.triggerHeight = HEADER_REST_HEIGHT;
    this.hideDelay = 3000;       // 鼠标离开后 3s 隐藏
    this.checkInterval = 100;
    /** 与 KeySense 一致：记录最近一次鼠标是否在面板内，避免边界事件抖动误隐藏 */
    this._petAwaitPanelEnter = false;
    this._lastIsOverPanel = false;
    this._lastDraggedPos = null;
    this._hiddenAtPos = null;
    /** 最近一次隐藏时所在的屏幕边缘（只在该边缘触发恢复） */
    this._hiddenEdge = 'right';
    /** header 高度（px），贴边触发条按此对齐 header。方案 A：常量 32 起步，
     *  滑出时实测仅做 Math.min(h, 36) 钳制采信（DPI 兜底），杜绝展开态污染 */
    this._headerHeight = HEADER_REST_HEIGHT;
    /** header hover 状态机（方案 A）：进入即时/离开防抖 180ms/弹出抑制 400ms */
    this._dragResumeAt = 0; // D-2：拖拽结束恢复缓冲时点（0=无待命缓冲）
    this._headerHover = createHeaderHoverState();
    /** 上一次推送给渲染层的 hover 态（去重：changed 才 send） */
    this._headerHoverLast = false;
    /** 窗口可见性变化回调（2026-09-30）：渲染层贴边 gate 的权威来源 */
    this._onWindowVisibilityChanged = null;
    /** 两段式窗口透明度（2026-09-30）：上次应用值（null=未知，强制重设） */
    this._appliedOpacity = null;
    /** 拖拽期间冻结边缘检测（防止窗口变大/漂移） */
    this._isDragging = false;
    /** 隐藏倒计时截止时间戳（ms） */
    this._hideDeadline = null;
    /** 是否正在倒计时中 */
    this.isCountingDown = false;
    /** 隐藏完成时间戳：防止隐藏后光标仍停在触发条上立刻重新唤出（bounce） */
    this._hiddenCompletedAt = 0;
    /** 防抖状态：隐藏后光标仍停在触发条上时，需先离开再进入才唤出 */
    this._wasOverTrigger = false;
    this._barHoverLast = false;
    this._suppressTriggerUntilLeave = false;
    /** mouse-leave 防抖定时器：面板内快速划过子元素时不误启动倒计时 */
    this._mouseLeaveDebounceId = null;
    /** 是否固定（固定后不自动隐藏） */
    this.isPinned = false;
    /** 当前推出/弹入动画定时器，避免窗口动画重复触发 */
    this._hideAnimationId = null;
    this._showAnimationId = null;
    this.prepareFallbackMs = 900;
    this._showTransitionGen = 0;
    /**
     * 弹出代际令牌：每次 _showWindow 递增。prepare 确认/rAF 链的异步回调
     * 靠比对 gen 判断自己是否仍属当前轮弹出，防止旧回调操纵新一轮动画。
     */
    this._showGeneration = 0;
    this._isHiding = false;
    this._modProbe = null;
    this._modDiag = null;
    this._modPass = createModifierPassthrough();
    this._focusAfterShow = false;
    this._showEdge = 'right';
  }

  /**
   * 面板位置夹紧（2026-12-10 高 DPI 唤出修复）：
   * 旧逻辑只检查「左上角是否在工作区内」，被拖到屏幕下缘后面板底边可越界数百像素，
   * 唤出后只剩一条可见，体感等同「面板没出来」。改为按整窗尺寸夹紧到工作区。
   */
  static clampToWorkArea(
    x: number,
    y: number,
    wa: { x: number; y: number; width: number; height: number },
    w: number,
    h: number,
  ): { x: number; y: number } {
    const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);
    return {
      x: clamp(x, wa.x, Math.max(wa.x, wa.x + wa.width - w)),
      y: clamp(y, wa.y, Math.max(wa.y, wa.y + wa.height - h)),
    };
  }

  /**
   * 设置拖拽状态（拖拽期间暂停边缘检测）
   * @param {boolean} dragging
   */
  setDragging(dragging: boolean): void {
    this._isDragging = dragging;
    if (!dragging) {
      // D-2（设计稿 §约束 4）：拖拽结束 200ms 后恢复 hover 判定——结束瞬间光标
      // 通常仍压在 header 上，立即恢复会与「弹出即抖动」同构（测试报告 D-2）。
      this._dragResumeAt = Date.now() + HEADER_DRAG_RESUME_MS;
      // 拖拽结束，记录最终位置
      if (this.mainWindow && !this.mainWindow.isDestroyed()) {
        const b = this.mainWindow.getBounds();
        if (b) this._lastDraggedPos = { x: b.x, y: b.y };
      }
    }
  }

  setOnHidden(callback: () => void): void {
    this._onHidden = callback;
  }

  setOnShown(callback: () => void): void {
    this._onShown = callback;
  }

  /** 窗口可见性变化回调注册（渲染层贴边 gate 的权威来源，2026-09-30） */
  setOnVisibilityChanged(callback: ((visible: boolean) => void) | null): void {
    this._onWindowVisibilityChanged = typeof callback === 'function' ? callback : null;
  }

  /** 修饰键（Alt）全局键态探针注入（koffi GetAsyncKeyState；null=禁用穿透）；diag=取证日志句柄 */
  setModifierProbe(probe: (() => boolean) | null, diag?: (msg: string) => void): void {
    this._modProbe = typeof probe === 'function' ? probe : null;
    this._modDiag = typeof diag === 'function' ? diag : null;
  }

  /** Alt 穿透确认边沿回调注入（桌宠舞台联动，P0 spike） */
  setOnModifierEdge(callback: ((active: boolean) => void) | null): void {
    this._onModifierEdge = typeof callback === 'function' ? callback : null;
  }

  /** 非贴边模式（桌宠/纯隐藏）抑制贴边条回归：面板隐藏动画不再弹出触发条 */
  setTriggerSuppressed(suppressed: boolean): void {
    this._triggerSuppressed = suppressed;
  }

  /** 切换隐藏模式：仅影响贴边热区唤出与贴边条回归；轮询/穿透/自动隐藏不受影响 */
  setMode(mode: 'edge' | 'pet' | 'hidden'): void {
    this._mode = mode;
  }

  start(): void {
    if (this.isActive) return;

    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      const b = this.mainWindow.getBounds();
      if (b) this._lastDraggedPos = { x: b.x, y: b.y };
    }

    this.isActive = true;
    this.intervalId = setInterval(() => this._checkMousePosition(), this.checkInterval);
    console.log('[EdgeDetector] 启动边缘检测');
  }

  stop(): void {
    if (!this.isActive) return;
    // isActive 已保证 intervalId 在手；断言仅类型收窄
    clearInterval(this.intervalId!);
    this.isActive = false;
    if (this._mouseLeaveDebounceId) {
      clearTimeout(this._mouseLeaveDebounceId);
      this._mouseLeaveDebounceId = null;
    }
    this._cancelHideTimer();
    this._cancelHideAnimation();
    this._cancelShowAnimation();
    this._appliedOpacity = null;
    this._modPass.reset(); // 停用即清穿透确认态：下次 start 后按当前键态重新确认
    this._syncWindowOpacity(); // 模块停用：复位不透明，不留残效
    console.log('[EdgeDetector] 停止边缘检测');
  }

  onMouseEnter(): void {
    if (this._isHiding) return;
    // 鼠标回到面板：取消待执行的 leave 防抖，避免误启动倒计时。
    if (this._mouseLeaveDebounceId) {
      clearTimeout(this._mouseLeaveDebounceId);
      this._mouseLeaveDebounceId = null;
    }
    this._lastIsOverPanel = true;
    if (this.isPinned) {
      this._cancelHideTimer();
      return;
    }
    if (!this.isWindowVisible) {
      try {
        const point = screen.getCursorScreenPoint();
        const display = screen.getDisplayNearestPoint(point);
        this._showWindow(display);
      } catch (err) {
        this._showWindow();
      }
    }
    this._cancelHideTimer();
  }

  /**
   * 鼠标在面板内快速划过时（如划过 hintEl），渲染进程会瞬时上报 mouse-leave
   * 又即将 mouse-enter。这里加短延迟确认：真正离开才启动倒计时，
   * 避免 hintEl 划过时倒计时徽章闪烁。
   *
   * 注意：只防抖渲染进程的瞬时 mouse-leave 上报；轮询路径直接调
   * _startHideTimer（见 _checkMousePosition），否则轮询每 100ms 重置
   * 防抖定时器会导致倒计时永远无法启动。
   */
  onMouseLeaveDebounced(): void {
    if (this._isHiding) return;
    this._lastIsOverPanel = false;
    if (this.isPinned || !this.isWindowVisible) return;
    if (this._mouseLeaveDebounceId) return; // 已有待执行防抖，不重置（关键！）
    this._mouseLeaveDebounceId = setTimeout(() => {
      this._mouseLeaveDebounceId = null;
      if (!this._lastIsOverPanel && !this.isPinned && this.isWindowVisible) {
        this._startHideTimer();
      }
    }, 120);
  }

  _checkMousePosition(): void {
    if (this._isDragging || this._isHiding || this._showAnimationId) return; // 拖拽/动画期间跳过
    // 窗口已销毁（关窗驻托盘 / before-quit 销毁窗口与 stop() 的时间差）：
    // 轮询还在跑但不能触碰已销毁的 BrowserWindow——否则每拍在下方
    // getBounds() 抛 "Object has been destroyed"，控制台被
    // [EdgeDetector] 检测错误 刷屏（2026-10-10 实机）。早退空转即可。
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    try {
      const point = screen.getCursorScreenPoint();
      const display = screen.getDisplayNearestPoint(point);
      // （TS 迁移注）原此处有 rightEdge = displayX + width 及其两个独占来源
      // width/displayX——grep 证实全文件零引用的死代码，noUnusedLocals 下移除
      const wb = this.mainWindow.getBounds();
      const isOverPanel = (
        point.x >= wb.x && point.x <= wb.x + wb.width &&
        point.y >= wb.y && point.y <= wb.y + wb.height
      );

      // 只有隐藏后的独立 triggerWindow 才是唤出热区。
      // 面板显示时不再把主窗口贴边区域当作触发条，避免 hover 整个窗口边框触发逻辑。
      // V1.0.4：舞台窗口固定 30px 后，唤出热区不再等于物理窗口——仍按屏缘
      // triggerWidth(12px，2026-12-01 规范定稿) 锚定（条体静止可见区），避免 18px
      // 预留抽屉区误触发热区。
      let triggerBounds: EdgeRect | null = null;
      if (this._mode === 'edge' // pet/hidden 模式：贴边热区失效（桌宠命中/显式唤出接管）
        && !this.isWindowVisible && this.triggerWindow && !this.triggerWindow.isDestroyed()) {
        const tb = this.triggerWindow.getBounds();
        const anchoredLeft = this.triggerWindow._edge === 'left';
        triggerBounds = {
          x: anchoredLeft ? tb.x : tb.x + tb.width - this.triggerWidth,
          y: tb.y,
          width: this.triggerWidth,
          height: tb.height,
        };
      }
      const isOverTrigger = triggerBounds && (
        point.x >= triggerBounds.x && point.x < triggerBounds.x + triggerBounds.width &&
        point.y >= triggerBounds.y && point.y < triggerBounds.y + triggerBounds.height
      );

      // 贴边条 hover 反馈（2026-11-11 mac 原生化）：光标进入/离开热区时通知
      // 触发条点亮/回暗。macOS 把手脚本消费 __clipSenseBarHover；Windows 注入
      // 脚本未定义该方法时表达式短路静默跳过，零副作用。
      const barHover = isOverTrigger === true;
      if (barHover !== this._barHoverLast && this.triggerWindow && !this.triggerWindow.isDestroyed()) {
        this._barHoverLast = barHover;
        this.triggerWindow.webContents.executeJavaScript(
          `window.__clipSenseBarHover && window.__clipSenseBarHover(${barHover ? 'true' : 'false'})`
        ).catch(() => {});
      }

      if (isOverTrigger) {
        // 隐藏刚完成时鼠标往往仍停在边缘（触发条位置）。要求「离开触发条后再进入」
        // 才允许唤出，避免隐藏后立刻弹回（bounce）。
        const justHidden = Date.now() - this._hiddenCompletedAt < 400;
        if (justHidden && !this._wasOverTrigger) {
          this._suppressTriggerUntilLeave = true;
        }
        this._wasOverTrigger = true;
        if (!this._suppressTriggerUntilLeave) {
          this._suppressTriggerUntilLeave = false;
          this._lastIsOverPanel = false;
          this._cancelHideTimer();
          if (!this.isWindowVisible) this._showWindow(display);
        }
      } else {
        if (this._wasOverTrigger) {
          this._wasOverTrigger = false;
          this._suppressTriggerUntilLeave = false; // 已离开，解除抑制
        }
        if (this.isWindowVisible) {
          this._lastIsOverPanel = isOverPanel;
          if (!isOverPanel) {
            // 桌宠唤出后面板未进入过：不启动隐藏计时（进入面板后恢复正常语义）
            if (!this._petAwaitPanelEnter) this.onMouseLeaveDebounced();
          } else {
            this._petAwaitPanelEnter = false;
            this._cancelHideTimer();
          }


        }
      }

      // ===== Header 可变高度（方案 A，2026-09-28）=====
      // 复用本轮询（100ms）判定光标是否落在 header 区（窗口顶部 60px 带，
      // 外扩 2px 容差）。进入即时、离开防抖 180ms、弹出后 400ms 抑制
      //（以上均在 header-hover.js 状态机内）；状态翻转才走 IPC。
      // drag 区吞 DOM 鼠标事件（约束 1），渲染层 :hover 不可靠 → 判定必须在主进程。
      if (this.isWindowVisible && !this._isHiding
          && !this._modPass.isActive() // 穿透期间面板 inert：冻结 header hover 判定（读 OS 光标坐标，与命中无关）
          && Date.now() >= (this._dragResumeAt || 0)) { // D-2：拖拽结束 200ms 缓冲内冻结判定
        const inHeader = isCursorInHeaderRegion(point, wb);
        const { changed, state } = this._headerHover.update(inHeader);
        if (changed && state !== this._headerHoverLast) {
          this._headerHoverLast = state;
          if (this.mainWindow && !this.mainWindow.isDestroyed()) {
            this.mainWindow.webContents.send('header:hover', state);
          }
        }
      }

      // ===== 两段式窗口透明度（2026-09-30）：固定 80% / 倒计时线性降至可透视档 =====
      if (this.isWindowVisible && !this._isHiding) {
        this._syncWindowOpacity();
      }

      // ===== 修饰键（Alt）按住穿透（2026-10-13，原 Ctrl 方案键位迁移）：按住 Alt 时窗口对鼠标完全不存在 =====
      // 键态必须主进程轮询 GetAsyncKeyState：面板 WS_EX_NOACTIVATE 不夺焦，用户按
      // Alt 时焦点在他处，渲染层 keydown/keyup 不可达（paste-bridge 同坑已证）。
      // 100ms 轮询 + 状态机 2 拍防抖；确认边沿才动 setIgnoreMouseEvents。
      // 桌宠模式下面板隐藏（isWindowVisible=false）时探针仍需 tick：驱动舞台穿透
      // 2026-11-26（小M）：探针只在「光标确实在面板内」时推进——鼠标在别的应用上
      // 按 Alt（Alt+Tab/应用快捷键）不应让面板降透明或点击穿透；光标移出面板即
      // 强制解除，避免按住 Alt 移到面板外后残留半透明/穿透态。桌宠模式保持原语义。
      const modAllowed = this.isWindowVisible ? isOverPanel : this._mode === 'pet';
      if (this._modProbe && modAllowed && !this._isHiding) {
        const { active, changed } = this._modPass.tick({ isDown: this._modProbe });
        if (changed) {
          if (this._modDiag) this._modDiag(`[S3] 状态机确认边沿 → active=${active}`);
          try {
            // 不带 forward（=false）：穿透期间渲染层完全收不到鼠标事件 = 彻底惰性
            //（v1 forward:true 会把 mousemove 镜像回渲染层，面板仍响应 ≈ 没穿透，实机返工点）；
            // 键释放解除 ignore 时 Windows 重新投递 WM_MOUSEMOVE，悬停语义自然恢复。
            // 自动隐藏由主进程轮询 isOverPanel 兑底（几何判定，不依赖渲染层事件）。
            this.mainWindow.setIgnoreMouseEvents(active);
            if (this._modDiag) this._modDiag(`[S4] setIgnoreMouseEvents(${active}) 调用成功`);
          } catch (err) {
            if (this._modDiag) this._modDiag(`[S4] setIgnoreMouseEvents 异常: ${(err as Error).message}`);
          }
          // 渲染层视觉反馈推送（body 态 + hint 文案）：此前缺失——渲染层订阅了频道但
          // 主进程从未 send，K1 桩直驱回调掩盖了断链（2026-10-13 键位迁移时补上）
          if (this.mainWindow && !this.mainWindow.isDestroyed()) {
            try { this.mainWindow.webContents.send('modifier-passthrough', active); } catch (_) { /* 销毁竞态 */ }
          }
          // Alt 穿透视觉反馈（2026-11-02 快速通道，小M 提出）：穿透激活 → 面板降 0.5，
          // 释放恢复原值。边沿翻转立即重算推送（不等下一拍倒计时/180ms 过渡由渲染层 CSS 承担）
          this._syncWindowOpacity();
          if (active) {
            // 穿透瞬间面板必须 inert：清 header hover 状态机并回推 false，
            // 防止「按住 Alt 前光标已悬停 header → 穿透后 header 卡在展开态」。
            this._headerHover.reset();
            this._headerHoverLast = false;
            if (this.mainWindow && !this.mainWindow.isDestroyed()) {
              this.mainWindow.webContents.send('header:hover', false);
            }
          }
          console.log(`[EdgeDetector] Alt 穿透 ${active ? '开启（鼠标事件完全穿透）' : '关闭'}`);
          // 桌宠联动（P0 spike）：确认边沿广播 index.ts，由其驱动 petStage 穿透
          if (this._onModifierEdge) {
            try { this._onModifierEdge(active); } catch (_) { /* 回调异常不阻断 */ }
          }
        }
      } else if (this._modPass.isActive()) {
        // 光标不在面板内（或面板正在收起）：立即撤销已生效的穿透/降透明，
        // 不等用户松开 Alt——面板外的 Alt 操作与面板无关。
        this._modPass.reset();
        try {
          this.mainWindow.setIgnoreMouseEvents(false);
          if (this._modDiag) this._modDiag('[S4] 光标离开面板 → 强制 setIgnoreMouseEvents(false)');
        } catch (_) { /* 销毁竞态静默 */ }
        if (this.mainWindow && !this.mainWindow.isDestroyed()) {
          try { this.mainWindow.webContents.send('modifier-passthrough', false); } catch (_) { /* 销毁竞态 */ }
        }
        this._appliedOpacity = null; // 强制重推：穿透档位可能恰与目标档位相同（去重会吞掉恢复）
        this._syncWindowOpacity();
        if (this._onModifierEdge) {
          try { this._onModifierEdge(false); } catch (_) { /* 回调异常不阻断 */ }
        }
        console.log('[EdgeDetector] Alt 穿透 关闭（光标已离开面板）');
      }
    } catch (err) {
      console.error(`[EdgeDetector] 检测错误: ${(err as Error).message}`);
    }
  }

  _showWindow(display?: EdgeDisplay): void {
    __showT0 = performance.now(); // 切换卡顿取证
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    if (this.isWindowVisible && !this._showAnimationId) {
      // 自愈对账（2026-10-29 单击失效修复）：标记可见但窗口实际隐藏 =
      // 有外部 hide()（如切桌宠模式）绕过了本模块——复位标记继续弹出
      if (!this.mainWindow.isVisible()) this.isWindowVisible = false;
      else {
        // 已可见时消费挂起的显式唤出意图（不重播动画，仅重抓粘贴目标）
        if (this._focusAfterShow) {
          this._focusAfterShow = false;
          // 双击粘贴目标修复（2026-12-01）：面板已可见时再按 Alt+V 会走这条早退分支。
          // 2026-12-01 二次修复：不再 focus()——WS_EX_NOACTIVATE 不挡程序化激活，
          // focus() 仍会把 Windows 前台从目标窗口（WorkBuddy 输入框）抢到面板，
          // 输入框内部焦点随之丢失，双击注入落空。这里只刷新目标，前台保持不动。
          if (this._onShown) {
            try { this._onShown(); } catch (_) { /* 回调异常不阻断 */ }
          }
        }
        return;
      }
    }

    // 同步置可见标记：原先在异步 prepare 回调里才置 true，
    // 轮询的 100ms 空窗期内鼠标若静止在触发条热区上，会用 getBounds()（隐藏窗口也能取到）
    // 误判 isOverTrigger → 重复重入 _showWindow，prepare/'in' 动画链互踩。
    this.isWindowVisible = true;
    if (this._onWindowVisibilityChanged) { try { this._onWindowVisibilityChanged(true); } catch (_) { /* 回调异常不阻断 */ } }
    // 触发条状态与实际对齐（原 resetMouseStateAfterShortcutShow 下沉至此，
    // 覆盖所有弹出路径：启动/边缘触发/快捷键/托盘）。若弹出前鼠标恰在热区上，
    // _wasOverTrigger/_suppressTriggerUntilLeave 卡住会让轮询持续干扰交互
    // → 固定按钮/菜单点不动（18:21 实验证实的机制）。
    this._suppressTriggerUntilLeave = false;
    this._wasOverTrigger = false;
    this._barHoverLast = false; // 触发条隐藏即清 hover 态，防残留点亮

    // 弹出即进入 header hover 抑制窗口（400ms）：唤出瞬间光标常停在 header 区，
    // 立即展开会造成「弹出即抖动」（约束 4）。
    this._headerHover.markShown();
    this._headerHoverLast = false;

    // 在 show() 抢走焦点之前记录原目标窗口，供双击粘贴恢复。
    if (this._onShown) this._onShown();

    const { width, height } = display!.workAreaSize;
    const windowWidth = WINDOW_WIDTH; // 黄金比例常量（window-dims.js）
    const windowHeight = Math.min(WINDOW_HEIGHT, height);

    let targetX: number | undefined;
    let targetY: number | undefined;
    // 固定态切桌宠等外部路径会在面板仍在场时 forceShow（2026-12-01 位置跳变修复）：
    // 面板拖拽走 CSS -webkit-app-region 原生通道，从不回写 _lastDraggedPos，
    // 该字段恒为 BrowserWindow 创建时的居中坐标。对可见窗口重跑弹出链时若按
    // 拖拽位/默认位 setBounds，主面板会跳到屏幕中央。原位可见 = 用户最终位置，
    // 以当前 bounds 为准重显，几何零变化（也避开透明窗无谓 setBounds 的 DWM 闪烁）。
    if (this.mainWindow.isVisible()) {
      const current = this.mainWindow.getBounds();
      targetX = current.x;
      targetY = current.y;
    }
    // 隐藏位置/拖拽位置保留用户意图（靠近哪条边），但必须整窗落在当前工作区内。
    // 旧逻辑只校验左上角，拖到屏幕下缘后每拍唤出都把大半个窗口放到屏外。
    if (this._hiddenAtPos) {
      targetX = this._hiddenAtPos.x;
      targetY = this._hiddenAtPos.y;
    }
    if (targetX === undefined && this._lastDraggedPos) {
      targetX = this._lastDraggedPos.x;
      targetY = this._lastDraggedPos.y;
    }
    if (targetX === undefined) {
      targetX = display!.workArea.x + width - windowWidth;
      targetY = display!.workArea.y;
    }
    const clampedTarget = EdgeDetector.clampToWorkArea(
      targetX, targetY!, display!.workArea, windowWidth, windowHeight,
    );
    if (clampedTarget.x !== targetX || clampedTarget.y !== targetY) {
      console.log('[EdgeDetector] 唤出位置越界 → 夹紧到工作区:', { x: targetX, y: targetY }, '→', clampedTarget);
    }
    targetX = clampedTarget.x;
    targetY = clampedTarget.y;

    if (this._showAnimationId) {
      clearTimeout(this._showAnimationId);
    }
    // 过渡锁同步置位：prepare 确认（executeJavaScript 往返 + 双 rAF）与
    // show 后 rAF 链期间，toggle/_checkMousePosition 必须视为动画中。
    // 旧时序锁在 showInactive 后才立起，存在可重入空窗；新时序锁提前到
    // prepare 之前（占位字符串，clearTimeout 对其无害）。
    const gen = ++this._showGeneration;
    this._showAnimationId = 'pending';
    if (this.triggerWindow && !this.triggerWindow.isDestroyed()) {
      this.triggerWindow.hide();
    }
    if (this.mainWindow.isMinimized()) this.mainWindow.restore();

    // 恢复正常面板前解除触发条阶段的最小尺寸限制。
    this.mainWindow.setMinimumSize(0, 0);
    this.mainWindow.setIgnoreMouseEvents(false);
    this._modPass.reset(); // 残留确认态不跨显示周期：弹回后按当前键态重新确认
    const nextBounds = {
      x: Math.round(targetX),
      // targetX/Y 由三条路径成对赋值（隐藏位/拖拽位/工作区回退），逻辑上恒同时有值
      y: Math.round(targetY!),
      width: windowWidth,
      height: windowHeight,
    };
    // 可见透明窗 setBounds = DWM 表面重分配 = 整窗闪一下（项目多处既有结论）。
    // 几何完全相同时彻底跳过——例如对仍在场的面板重复 forceShow 时零窗口操作。
    const wb = this.mainWindow.getBounds();
    if (wb.x !== nextBounds.x || wb.y !== nextBounds.y
      || wb.width !== nextBounds.width || wb.height !== nextBounds.height) {
      this.mainWindow.setBounds(nextBounds);
    }

    const edge = this._hiddenAtPos ? this._hiddenEdge : this._getNearestEdgeForPoint(targetX, display!);
    this._showEdge = edge;

    // 方案 B：窗口一次定位到目标位置，滑入/淡入全部由渲染进程 CSS transform 完成。
    // 不再逐帧 setPosition/setOpacity（原生窗口动画在 Windows 上每帧重绘会闪烁）。
    // 1. 先在隐藏状态下准备好起始姿态（内容平移+透明，无过渡），并等渲染层
    //    真正把该姿态绘制并提交一帧后才显示窗口。
    //    关键：executeJavaScript 的 Promise resolve ≠ 渲染层已 paint。
    //    旧版 resolve 即 showInactive()，窗口首帧可能是空白/未变换表面 →
    //    实机「弹出瞬间闪烁一次」+ 首帧合成后才开始 transition → 不流畅。
    //    渲染层 prepare 现在返回双 rAF 绘制确认；showInactive() 以它为准，
    //    50ms 兕底防止确认链异常时窗口永远弹不出来（降级为旧行为）。
    //    前提：index.js 已对该窗口设 backgroundThrottling:false，隐藏态
    //    rAF 正常走帧；否则渲染层会被系统冻结，只能走兕底定时器。
    this.mainWindow.webContents.executeJavaScript(
      `(window.__clipSenseSlide
          ? window.__clipSenseSlide('prepare','${edge}')
          : Promise.resolve())
        .then(() => 'paint-ready')
        .catch(() => 'paint-fallback')`
    ).then((ack) => {
      if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
      this._showAfterPrepare(gen, ack === 'paint-ready', edge);
    }).catch(() => {
      // executeJavaScript 失败（页面未就绪等）：直接无动画显示，保证功能可用。
      if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
      this._showAfterPrepare(gen, false, edge);
    });
    // prepare 硬超时（2026-11-22 启动不弹出回归）：上面只覆盖 reject，不覆盖
    // 「永不 resolve」——macOS 27.2 隐藏透明窗口 compositor 间歇不出帧时双 rAF
    // 确认卡死（实测 9s~146s），窗口永不显示且轮询被 'pending' 锁冻结。
    // 超时无动画直接显示（同 paint-fallback 路径）：最坏回退旧行为闪一下，
    // 但弹出链必须有界。gen 比对保证 forceHide/新一轮弹出后在途超时作废。
    setTimeout(() => {
      if (gen !== this._showGeneration) return; // 已被 stop()/新一轮弹出/隐藏作废
      if (this._showTransitionGen === gen) return; // 已显示（正常确认先到）
      console.log('[Perf] summon prepare TIMEOUT → fallback show '
        + (performance.now() - __showT0).toFixed(1) + 'ms');
      if (this._modDiag) this._modDiag('[Edge] prepare 确认超时 → 兜底显示（'
        + (performance.now() - __showT0).toFixed(0) + 'ms，正常 ~800ms 内）');
      this._showAfterPrepare(gen, false, edge);
    }, this.prepareFallbackMs);

    console.log(`[EdgeDetector] 弹出窗口 (x=${targetX}, y=${targetY}, edge=${edge})`);
  }

  /**
   * prepare 绘制确认后的显示后半段：showInactive → hover 刷新 → rAF 对齐滑入。
   * @param {number} gen 调用方 _showWindow 的代际令牌（局部 const，跨异步边界传参）
   * @param {boolean} paintConfirmed 渲染层 prepare 姿态是否已确认绘制
   * @param {string} edge 滑入方向边缘
   */
  _showAfterPrepare(gen: number, paintConfirmed: boolean, edge: string): void {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    if (gen !== this._showGeneration) return; // 已被 stop()/新一轮弹出取代
    if (this._showTransitionGen === gen) return; // 超时兜底/正常确认竞态：过渡已启动
    if (paintConfirmed) {
      this._beginShowTransition(gen, edge);
      return;
    }
    // 兕底路径：渲染层未确认（未就绪/rAF 冻结）。多等一帧窗口期后直接显示，
    // 大概率 prepare 已落盘；最坏情况回退旧行为（可能闪一次），但功能可用。
    setTimeout(() => {
      if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
      if (gen !== this._showGeneration) return; // 已被取代
      this._beginShowTransition(gen, edge);
    }, 50);
  }

  /**
   * 显示后半段公共路径：showInactive + hover 刷新 + 双 rAF 对齐滑入。
   * 旧版用 16ms setTimeout 触发 'in'：与渲染层实际帧不对齐——若落在两帧
   * 之间，'in' 样式变更要等下一帧才开始 transition，首帧推进量随机，
   * 动画观感不流畅。改为双 rAF：第一次回调进入下一帧绘制前，第二次回调
   * 确认当前姿态已提交，此刻应用 'in' 样式，transition 从已知首帧起步。
   */
  _beginShowTransition(gen: number, edge: string): void {
    if (gen !== this._showGeneration) return; // 已被 stop()/新一轮弹出取代
    this._showTransitionGen = gen; // 过渡已启动：迟到确认/超时兜底不得重入
    console.log('[Perf] summon prepare→show ' + (performance.now() - __showT0).toFixed(1) + 'ms');
    // 2026-12-01 二次修复：显式唤出（Alt+V）也不再 show()+focus()。
    // NOACTIVATE 只挡「用户点击激活」，挡不住程序化 SetForegroundWindow；
    // focus() 会把目标窗口（WorkBuddy 输入框）的前台焦点抢走，双击粘贴必失效。
    // 统一走 showInactive()：面板可见但不持焦，目标输入框焦点全程保留。
    // 搜索输入仍需键盘时由 focus-search IPC 临时移除 NOACTIVATE 并聚焦。
    if (this._focusAfterShow) this._focusAfterShow = false;
    this.mainWindow.showInactive();
    this._appliedOpacity = null; // 滑出期间透明度残值作废，按当前状态重设（首帧即正确）
    this._syncWindowOpacity();
    this._lastIsOverPanel = false;
// 桌宠唤出时鼠标在桌宠上：挂起自动隐藏直到首次进入面板，
// 否则面板出生即带 3s 自毁，双击粘贴变成与隐藏计时赛跑（2026-10-29）
    this._petAwaitPanelEnter = (this._mode === 'pet');
        // 弹出在静止光标下方时，Windows 不会给新可见窗口补发 WM_MOUSEMOVE，
    // 渲染层 mouseenter 不触发、OS hover 命中不刷新 → 顶部按钮点击无响应
    // （移出再移回才恢复）。合成 mousemove 已足够（1px 抖动已移除，勿恢复）。
    this._forceCursorHoverRefresh();

    // 'in' 滑入：_showAnimationId 兼作过渡锁（toggle 用它判断动画中）。
    // 隐藏态 rAF 未被节流（backgroundThrottling:false），双 rAF 等效 ~2 帧。
    let inStarted = false;
    const startIn = () => {
      if (gen !== this._showGeneration) return; // 锁已被 stop() 清除
      if (inStarted) return; // 双 rAF 与硬超时竞态：只应用一次
      inStarted = true;
      console.log('[Perf] summon →slide-in ' + (performance.now() - __showT0).toFixed(1) + 'ms');
      this.mainWindow.webContents.executeJavaScript(
        `window.__clipSenseSlide && window.__clipSenseSlide('in','${edge}')`
      ).catch(() => {});
      this._showAnimationId = setTimeout(() => {
        this._showAnimationId = null;
        // 这次隐藏位置已被消费，后续手动唤出使用拖拽后的位置。
        this._hiddenAtPos = null;
      }, 320);
    };
    this.mainWindow.webContents.executeJavaScript(
      `new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`
    ).then(startIn).catch(() => {
      // rAF 注入失败（页面异常）：退化为直接滑入，保证面板可见。
      startIn();
    });
    // 'in' 前双 rAF 硬超时（2026-11-22 配套）：窗口已 show 后若 compositor
    // 仍不出帧，startIn 永不执行 → 内容停在 prepare 透明态（窗口可见但全透明，
    // 用户感知=没弹出）。400ms 后无条件应用 'in'，恢复可见性优先于动画流畅度。
    setTimeout(() => {
      if (gen !== this._showGeneration) return;
      startIn();
    }, 400);
  }

  /**
   * 弹出后若光标恰好落在窗口范围内（弹出界面在鼠标 hover 区域），
   * Windows 对「新出现在静止光标下方的窗口」不会主动补发 WM_MOUSEMOVE，
   * 导致渲染层收不到 mouseenter、OS hover 命中也不刷新，固定按钮/菜单栏
   * 点击无响应（鼠标移出再移回才能恢复）。
   *
   * 修复（V1.0.4 修订）：仅注入合成 mousemove（sendInputEvent，零几何变更）。
 * 旧版附带的「窗口 1px 水平抖动再复位」已移除——transparent 窗口可见态
 * setBounds 触发 DWM 表面重分配，是实机「显示闪烁一次 + 动画不流畅」的根因；
 * 且它在滑入动画首帧注入 1px 位移，本身即一次可见抖动。
   */
  _forceCursorHoverRefresh(): void {
    // macOS 同款问题：窗口出现在静止光标下方时 CoreAnimation 不补发 mouseenter，
    // 顶部按钮 hover 命中不刷新（移出再移回才恢复）。合成 mousemove 两平台通用。
    if (process.platform !== 'win32' && process.platform !== 'darwin') return;
    try {
      const point = screen.getCursorScreenPoint();
      const b = this.mainWindow.getBounds();
      const inside = point.x >= b.x && point.x <= b.x + b.width
        && point.y >= b.y && point.y <= b.y + b.height;
      if (!inside) return; // 光标不在窗口上，无需刷新
      // ① Chromium 输入注入：绕过 OS stale hit-test，直接给渲染层合成 mousemove
      // → mouseenter/mouseover 正常触发，hover/交互状态立即对齐
      try {
        this.mainWindow.webContents.sendInputEvent({
          type: 'mouseMove',
          x: Math.round(point.x - b.x),
          y: Math.round(point.y - b.y),
        });
      } catch (e) { /* 注入失败不阻断 */ }
      // ② （V1.0.4 已移除）旧版此处 1px 水平抖动再复位：两次可见态 setBounds
      // 各触发一次 DWM 表面重分配（显示闪烁），32ms 间隔又在滑入首帧引入
      // 一次可见 1px 跳变。合成 mousemove 已足够对齐渲染层交互状态；
      // 若实机回归「按钮点不动」，回滚本提交恢复抖动并另行排查。
    } catch (err) {
      // 刷新失败不影响显示，静默降级
    }
  }

  _getNearestEdgeForPoint(x: number, display: EdgeDisplay): 'left' | 'right' {
    const { x: dx, width: dw } = display.workArea;
    return (x + WINDOW_HALF_WIDTH - dx) <= ((dx + dw) - (x + WINDOW_HALF_WIDTH)) ? 'left' : 'right';
  }

  _getNearestEdge(): 'left' | 'right' {
    const b = this.mainWindow.getBounds();
    const display = screen.getDisplayNearestPoint({ x: b.x, y: b.y });
    const { x: dx, width: dw } = display.workArea;
    const centerX = b.x + b.width / 2;
    return (centerX - dx) <= ((dx + dw) - centerX) ? 'left' : 'right';
  }

  _hideWindow(): void {
    if (this.isPinned) {
      console.log('[EdgeDetector] 已固定，拒绝隐藏');
      return;
    }
    if (!this.mainWindow || this.mainWindow.isDestroyed() || this._isHiding) return;

    const currentBounds = this.mainWindow.getBounds();
    this._hiddenAtPos = { x: currentBounds.x, y: currentBounds.y };

    const targetEdge = this._getNearestEdge();
    this._hiddenEdge = targetEdge;
    const display = screen.getDisplayNearestPoint({ x: currentBounds.x, y: currentBounds.y });
    const snapX = targetEdge === 'right'
      ? display.workArea.x + display.workAreaSize.width - currentBounds.width
      : display.workArea.x;

    // 方案 B：窗口位置不动，滑出/淡出全部由渲染进程 CSS transform 完成。
    const startY = currentBounds.y;
    const durationMs = 240;
    this._isHiding = true;

    // 触发条高度 = 静止态 header（方案 A 硬前提）：常量 32 起步，实测值仅做
    // Math.min(h, 36) 钳制采信——滑出由「鼠标离开窗体」触发，那一刻 header 很可能
    // 处于展开态（60px），旧版直接采信会污染触发条高度（约束 2 坑 1）。
    this.mainWindow.webContents.executeJavaScript(
      `(() => { const el = document.querySelector('.header'); return el ? el.getBoundingClientRect().height : 0; })()`
    ).then((h) => {
      // executeJavaScript 契约返回 header 高度（number）；断言仅为类型收窄
      this._headerHeight = clampHeaderHeight(h as number);
    }).catch(() => {
      this._headerHeight = HEADER_REST_HEIGHT; // 测量失败回退常量（结构化兜底，禁未处理 rejection）
    });

    // 通知渲染进程开始滑出动画，结束后主进程完成收尾（贴边、隐藏、显示触发条）。
    this.mainWindow.webContents.executeJavaScript(
      `window.__clipSenseSlide && window.__clipSenseSlide('out','${targetEdge}')`
    ).catch(() => {});

    this._hideAnimationId = setTimeout(() => {
      this._finishHideAnimation(targetEdge, snapX, startY, currentBounds.height);
    }, durationMs);

    console.log(`[EdgeDetector] 开始推出动画（方向: ${targetEdge}）`);
  }

  _finishHideAnimation(targetEdge: 'left' | 'right', snapX: number, y: number, height: number): void {
    if (this._hideAnimationId) {
      clearTimeout(this._hideAnimationId);
      this._hideAnimationId = null;
    }
    if (!this.mainWindow || this.mainWindow.isDestroyed()) {
      this._isHiding = false;
      return;
    }

    // 主面板完全隐藏，独立触发窗口负责边缘唤出。
    const triggerDisplay = screen.getDisplayNearestPoint({ x: snapX, y });
    // triggerWindow 只占据可见触发条本身，透明区域不会成为命中热区。
    // V1.0.4 抽屉舞台：物理窗口固定 restWidth + travel（30px），条体锚定屏缘；
    // 静止态可见条 12px（2026-12-01 规范定稿），多余 18px 为抽屉拉出预留空间且点击穿透。
    // macOS（2026-11-11 原生化二轮）：无真抽屉动画，舞台收窄为 14px
    // （把手 4 + 边距 2 + 脉冲扩宽余量 8）——透明失效场景白框面积最小化；
    // Windows 保持 30px 抽屉舞台（2026-12-01 规范定稿）。
    const stageWidth = process.platform === 'darwin' ? 26 : DRAWER.restWidth + DRAWER.travel;
    const triggerX = targetEdge === 'right'
      ? triggerDisplay.workArea.x + triggerDisplay.workAreaSize.width - stageWidth
      : triggerDisplay.workArea.x;
    // 高度（2026-12-01 放大）：Windows 由跟随 header 静止态 32px 提到固定 48px，
    //  macOS 维持 56px 胶囊。热区高度 = 窗口高度，显示区域与命中区域同步放大。
    //  旧口径「贴边热区只有 header 部分」（方案 A / clamp≤36）已被放大需求取代；
    //  constructor 的 triggerHeight / _headerHeight 仍保留 HEADER_REST_HEIGHT 初值
    //  供 header hover 状态机使用（测试锁定），此处仅覆盖触发窗口显示高度。
    const triggerHeight = process.platform === 'darwin' ? TRIGGER_BAR_HEIGHT_MAC : TRIGGER_BAR_HEIGHT_WIN;
    // 滑出即收起 header（约束 4「面板即将收起」规则：跳过收起补间直接 snap），
    // 并复位 hover 状态机，防止下次弹出前残留 true。
    this._headerHover.reset();
    this._headerHoverLast = false;
    this.mainWindow.webContents.executeJavaScript(
      `window.__clipSenseHeaderSnap && window.__clipSenseHeaderSnap()`
    ).catch(() => {});
    this.mainWindow.hide();
    if (!this._triggerSuppressed && this.triggerWindow && !this.triggerWindow.isDestroyed()) {
      this.triggerWindow.setBounds({
        x: Math.round(triggerX),
        y: Math.round(y),
        width: stageWidth,
        height: triggerHeight,
      });
      // 高 DPI 下 Electron 上报的 workArea 与窗口实际宽度可能存在小数/最小宽度偏差，
      // 读回真实 bounds 把越出工作区的部分推回，避免热区被挤到屏外（实测右缘越界约 11px）。
      const tb = this.triggerWindow.getBounds();
      const overRight = tb.x + tb.width - (triggerDisplay.workArea.x + triggerDisplay.workAreaSize.width);
      const overBottom = tb.y + tb.height - (triggerDisplay.workArea.y + triggerDisplay.workAreaSize.height);
      if (overRight > 0 || overBottom > 0) {
        const fixed = {
          x: Math.round(tb.x - Math.max(0, overRight)),
          y: Math.round(tb.y - Math.max(0, overBottom)),
          width: tb.width,
          height: tb.height,
        };
        console.log('[EdgeDetector] 触发条越界 → 夹紧:', tb, '→', fixed);
        this.triggerWindow.setBounds(fixed);
      }
      this.triggerWindow._edge = targetEdge;
      // 边样式（className/cavity 渐变方向/光珠锚点）统一走注入脚本的
      // __clipSenseBarApplyEdge（V0.5 真抽屉：单一来源，左右贴边同构）
      this.triggerWindow.webContents.executeJavaScript(
        `window.__clipSenseBarApplyEdge
           ? window.__clipSenseBarApplyEdge('${targetEdge === 'right' ? 'right' : 'left'}')
           : (document.getElementById('bar').className = '${targetEdge === 'right' ? 'right' : 'left'}')`
      ).catch(() => {});
      this.triggerWindow.setIgnoreMouseEvents(true); // 舞台 30px 点击穿透；唤出走主进程轮询
      this.triggerWindow.showInactive();
    }
    this.isWindowVisible = false;
    this._isHiding = false;
    this._lastIsOverPanel = false;
    if (this._onWindowVisibilityChanged) { try { this._onWindowVisibilityChanged(false); } catch (_) { /* 回调异常不阻断 */ } }
    // 记录隐藏完成时间，短窗口期内忽略触发条 hover，防止刚隐藏就弹回。
    this._hiddenCompletedAt = Date.now();
    console.log(`[EdgeDetector] 推出完成，隐藏窗口（贴边: ${targetEdge || 'unknown'}, 触发条: ${this.triggerWidth}x${triggerHeight}）`);
    if (this._onHidden) this._onHidden();
  }

  _cancelShowAnimation(): void {
    // 递增代际：作废所有还在飞行的 prepare 确认/rAF 链回调，
    // 防止 stop() 之后旧回调重新立锁或触发 'in'。
    this._showGeneration++;
    this._focusAfterShow = false; // 在途弹出被作废：显式唤出意图一并丢弃
    if (this._showAnimationId) {
      clearTimeout(this._showAnimationId);
      this._showAnimationId = null;
    }
  }

  _cancelHideAnimation(): void {
    if (this._hideAnimationId) {
      clearTimeout(this._hideAnimationId);
      this._hideAnimationId = null;
    }
    if (!this._isHiding) return;
    this._isHiding = false;
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      // 窗口从未移动/淡出（CSS 动画方案），只需通知渲染进程取消滑出动画。
      this.mainWindow.webContents.executeJavaScript(
        `window.__clipSenseSlide && window.__clipSenseSlide('in','${this._hiddenEdge || 'right'}')`
      ).catch(() => {});
    }
    if (this.triggerWindow && !this.triggerWindow.isDestroyed()) {
      this.triggerWindow.hide();
    }
  }

  /**
   * 搜索输入期间挂起/恢复自动隐藏（18:42：搜索时鼠标移出导致打字中面板被隐藏）。
   * 挂起时取消已在倒计时的定时器；恢复时若鼠标仍在外则走正常隐藏流程。
   */
  setSearchActive(active: boolean): void {
    this._searchActive = !!active;
    if (active) {
      this._cancelHideTimer();
    } else if (this.isWindowVisible && !this.isPinned && !this._lastIsOverPanel) {
      // 恢复时鼠标仍不在面板上：按正常流程启动倒计时
      this._startHideTimer();
    }
  }

  /**
   * 模态 overlay（关于/升级欢迎页）打开中挂起自动隐藏（2026-10-11 BUG1）：
   * 关于界面展示期间鼠标离开窗口不应触发隐藏倒计时，否则面板带着 overlay
   * 一起缩回去，用户什么都看不到。关闭时若鼠标仍在外按正常流程恢复倒计时。
   */
  setOverlayActive(active: boolean): void {
    this._overlayActive = !!active;
    if (active) {
      this._cancelHideTimer();
    } else if (this.isWindowVisible && !this.isPinned && !this._lastIsOverPanel) {
      this._startHideTimer();
    }
  }

  _startHideTimer(): void {
    if (this.isPinned || this._isHiding) return;
    if (this.hideTimerId) return;
    if (this._lastIsOverPanel) return;
    // 搜索输入期间挂起自动隐藏：用户正在打字，键盘活跃优先于鼠标离开
    if (this._searchActive) return;
    // 模态 overlay（关于/欢迎页）打开中挂起自动隐藏（2026-10-11 BUG1）
    if (this._overlayActive) return;

    const deadline = Date.now() + this.hideDelay;
    this._hideDeadline = deadline;
    this.isCountingDown = true;
    this._notifyRendererCountdown();
    this._syncWindowOpacity(); // 倒计时启动即回不透明起点（随后每拍线性下降）

    this.hideTimerId = setTimeout(() => {
      this.hideTimerId = null;
      this._hideDeadline = null;
      this.isCountingDown = false;
      this._notifyRendererCountdown();
      if (!this.isPinned && !this._lastIsOverPanel) this._hideWindow();
    }, this.hideDelay);
  }

  _cancelHideTimer(): void {
    if (this.hideTimerId) {
      clearTimeout(this.hideTimerId);
      this.hideTimerId = null;
      this._hideDeadline = null;
      this.isCountingDown = false;
      this._notifyRendererCountdown();
    }
    // 与 KeySense 一致：鼠标重新进入时立即取消未完成的推出动画。
    this._cancelHideAnimation();
    this._syncWindowOpacity(); // 透明度立即恢复（不透明/固定 80%），不等下一拍
  }

  /**
   * 向渲染进程推送倒计时状态
   */
  _notifyRendererCountdown(): void {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    this.mainWindow.webContents.send('countdown-update', {
      isCountingDown: this.isCountingDown,
      remainingMs: this.isCountingDown && this._hideDeadline
        ? Math.max(0, this._hideDeadline - Date.now())
        : null,
    });
  }

  /**
   * 两段式窗口透明度（2026-09-30）：按当前状态计算并应用。
   * 规则：固定 → 80%；非固定倒计时 → 随剩余时间线性降至可透视档；
   * 其余 → 不透明。去重：与上次推送值差 <0.01 不重复发 IPC（渲染层写 --win-alpha）。
   */
  _syncWindowOpacity(): void {
    const target = computeOpacity({
      pinned: this.isPinned,
      isCountingDown: this.isCountingDown && this._hideDeadline != null,
      remainingMs: this._hideDeadline ? this._hideDeadline - Date.now() : 0,
      totalMs: this.hideDelay,
      // Alt 穿透（2026-11-02）：穿透激活 → 降档（默认 0.5，托盘可调；取小值口径见 window-opacity.ts）
      passthroughActive: this._modPass.isActive(),
      passthroughOpacity: this._passthroughOpacity ?? undefined,
      pinnedOpacity: this._pinnedOpacity ?? undefined,
    });
    this._applyWindowOpacity(target);
  }

  _applyWindowOpacity(target: number): void {
    if (this._appliedOpacity !== null && Math.abs(target - this._appliedOpacity) < 0.01) return;
    this._appliedOpacity = target;
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      // 渲染层 CSS alpha（2026-09-30 改造）：原生 setOpacity 是 OS 合成层整体缩放，
      // 子元素无法超越窗口透明度——「悬停 item 恢复 100%」要求透视在渲染层实现。
      // 主进程只推送目标值，渲染层写 --win-alpha 变量（#app 底色 + .item 元素透明度消费）。
      try { this.mainWindow.webContents.send('window:opacity', target); } catch (err) { /* 销毁竞态：静默 */ }
    }
  }

  /**
   * 获取倒计时状态（供 IPC 查询）
   */
  getCountdown(): EdgeCountdownState {
    return {
      isCountingDown: this.isCountingDown,
      remainingMs: this.isCountingDown && this._hideDeadline
        ? Math.max(0, this._hideDeadline - Date.now())
        : null,
    };
  }

  /**
   * 设置隐藏倒计时时长（ms）
   */
  setHideDelay(delay: number): void {
    this.hideDelay = Math.max(1000, Math.min(30000, delay));
    console.log(`[EdgeDetector] 隐藏倒计时更新为: ${this.hideDelay / 1000}秒`);
  }

  /**
   * 设置窗口固定状态
   */
  /** 设置穿透档位（2026-11-02 托盘菜单）：立即重算推送；null 回落默认 */
  setPassthroughOpacity(v: number | null): void {
    this._passthroughOpacity = v;
    this._appliedOpacity = null;
    this._syncWindowOpacity();
  }

  /** 读取穿透档位（托盘单选态）；null=默认 */
  getPassthroughOpacity(): number | null {
    return this._passthroughOpacity;
  }

  /** 设置固定档位（2026-11-16 滑块窗）：立即重算推送；null 回落默认 60% */
  setPinnedOpacity(v: number | null): void {
    this._pinnedOpacity = v;
    this._appliedOpacity = null;
    this._syncWindowOpacity();
  }

  /** 读取固定档位（滑块窗）；null=默认 */
  getPinnedOpacity(): number | null {
    return this._pinnedOpacity;
  }

  setPinned(pinned: boolean, opts?: { restoreStateOnly?: boolean }): void {
    this.isPinned = Boolean(pinned);
    this._appliedOpacity = null;
    this._syncWindowOpacity(); // 规则 1：固定 → 80%；取消固定 → 按当前状态回归
    // 启动恢复（2026-12-02）：restoreStateOnly 只落内存态后即返回，不弹窗不拉顶——
    // 启动时面板应保持隐藏，首次唤出即按固定语义（不自动隐藏）工作；
    // 置顶等级窗口创建时已设（HWND_TOPMOST），无需在此重申。
    if (opts && opts.restoreStateOnly) {
      console.log('[EdgeDetector] 启动恢复固定态：' + this.isPinned);
      return;
    }
    if (this.isPinned) {
      // 固定时立即终止倒计时和推出动画，并确保面板恢复完整显示。
      this._cancelHideTimer();
      this._cancelHideAnimation();
      if (this.mainWindow && !this.mainWindow.isDestroyed()) {
        if (!this.mainWindow.isVisible()) this.mainWindow.showInactive();
        // 幂等确认 alwaysOnTop：固定语义 = 永久顶在最前。Windows 上启动时已升到
        // screen-saver 级别（HWND_TOPMOST + WS_EX_TOOLWINDOW），这里再调一次能
        // 触发 SetWindowPos(HWND_TOPMOST) 重新入带——即使面板之前被其他窗口挤走
        // 也立即拉到最顶（Experience 409102 同款根因：置顶请求带 SWP_NOZORDER
        // 或后续被 HWND_NOTOPMOST 撤销 → 固定不生效）。
        const pinnedLevel: string = process.platform === 'win32' ? 'screen-saver' : 'floating';
        try { this.mainWindow.setAlwaysOnTop(true, pinnedLevel as never); } catch (_) { /* 降级忽略 */ }
        // CSS 动画方案下恢复显示：通知渲染进程取消滑出动画。
        this.mainWindow.webContents.executeJavaScript(
          `window.__clipSenseSlide && window.__clipSenseSlide('in','${this._hiddenEdge || 'right'}')`
        ).catch(() => {});
      }
      console.log('[EdgeDetector] 已固定');
      return;
    }

    // 取消固定：不动 alwaysOnTop 级别——面板无论固定与否都是置顶设计，
    // 取消固定只影响"自动隐藏"语义，不应该让面板被其他窗口盖住。

    // 与 KeySense 一致：取消固定后，如果鼠标已离开面板，立即重新进入隐藏流程。
    if (this.isWindowVisible && !this._lastIsOverPanel) {
      this._startHideTimer();
    }
    console.log('[EdgeDetector] 已取消固定');
  }

  updateDraggedPosition(x: number, y: number | undefined): void {
    const currentY = this._lastDraggedPos ? this._lastDraggedPos.y : y;
    // 防御路径（实际调用方恒传 number）：currentY 理论 undefined 由调用契约排除
    this._lastDraggedPos = {
      x,
      y: y !== undefined ? y : (currentY as number),
    };
    console.log(`[EdgeDetector] 记录拖拽位置: (${x}, ${y})`);
  }

  toggle(focusOnShow = false): void {
    // 隐藏动画中再次触发 = 重新唤出（旧行为直接丢弃 → Alt+V 体感为「按了没反应」）。
    // forceShow 会走 _cancelHideAnimation 取消滑出并重走弹出链，状态自洽。
    if (this._isHiding) {
      this.forceShow(null, focusOnShow);
      return;
    }
    if (this._showAnimationId) {
      // 弹出链在途：窗口终将出现，重复触发不再重播动画（防互踩）。
      if (focusOnShow) this._focusAfterShow = true;
      // prepare/rAF 冻结期（过渡尚未启动）用户再按一次 = 认定「没弹出」：
      // 立即走无动画兜底显示，不让热键在 900ms 兜底前空转。
      if (this.isWindowVisible && this._showTransitionGen !== this._showGeneration) {
        this._showAfterPrepare(this._showGeneration, false, this._showEdge);
        console.log('[EdgeDetector] toggle：弹出链在途 → 立即兜底显示');
      } else {
        console.log('[EdgeDetector] toggle 忽略：上一次过渡动画尚未结束');
      }
      return;
    }
    if (this.isWindowVisible) this.forceHide();
    else this.forceShow(null, focusOnShow);
  }

  /**
   * 固定态 Alt+V「叮一下」唤回（2026-12-11 小M 需求）。
   * 固定态下面板常驻可见、Alt+V 原走 toggle → forceHide → _hideWindow 被
   * isPinned 守卫拒绝 → 体感「按了没反应」。改为显式 ding 响应：
   *   ① 把整窗夹紧回当前 workArea——面板可能拖到贴边/被高 DPI 挤出可视区；
   *   ② 重申 screen-saver 置顶 + moveTop——被其他程序遮挡时压回最前；
   *   ③ 通知渲染层播放一次性定位动效（光晕 + 顶栏扫光），帮用户快速找到面板。
   * 不改固定状态、不夺焦点、不动 isWindowVisible 语义（面板本就可见）。
   * 只动位置、绝不动宽高：see 下方越界回写的注释（防反复按 Alt+V 窗口膨胀）。
   */
  dingFixedPanel(): void {
    if (!this.isPinned) return;
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;

    const current = this.mainWindow.getBounds();
    const display = screen.getDisplayNearestPoint({ x: current.x, y: current.y });
    const clamped = EdgeDetector.clampToWorkArea(
      current.x, current.y, display.workArea, current.width, current.height,
    );
    // 越界才回写位置（贴边正常位零几何变更，避免透明窗 DWM 闪烁）。
    // 2026-12-11 窗口膨胀修复：本分支旧版用 getBounds 读回的 width/height 回写
    // setBounds——透明可 resize 窗在 Windows 上「读回→写回」会带 DWM 边框补偿，
    // 反复按 Alt+V（ding）每次膨胀几像素，越按越大。改为纯位置修正 setPosition，
    // 不传任何宽高，尺寸零变更（正常唤出 forceShow 也是常量尺寸钉死的同一口径）。
    if (clamped.x !== current.x || clamped.y !== current.y) {
      const move = this.mainWindow.setPosition;
      if (typeof move === 'function') {
        move.call(this.mainWindow, clamped.x, clamped.y);
      } else {
        // 测试桩/老版本降级：仍不带尺寸语义——用当前读回值原样回写，仅改 x/y。
        this.mainWindow.setBounds({
          x: clamped.x, y: clamped.y, width: current.width, height: current.height,
        });
      }
      this._lastDraggedPos = { x: clamped.x, y: clamped.y };
      console.log('[EdgeDetector] ding：面板越界 → 拉回工作区', { x: current.x, y: current.y }, '→', clamped);
    }

    // 置顶重申：同 setPinned 的 screen-saver 级别，moveTop 压回同带最前。
    const pinnedLevel: string = process.platform === 'win32' ? 'screen-saver' : 'floating';
    try { this.mainWindow.setAlwaysOnTop(true, pinnedLevel as never); } catch (_) { /* 降级忽略 */ }
    try { this.mainWindow.moveTop && this.mainWindow.moveTop(); } catch (_) { /* 降级忽略 */ }

    // 渲染层一次性定位动效（webContents 桩缺省时静默降级）。
    try {
      this.mainWindow.webContents.send('panel:ding');
    } catch (_) { /* 销毁竞态静默 */ }
    console.log('[EdgeDetector] ding：固定态唤回（夹紧 + 置顶 + 动效）');
  }

  /**
   * 快捷键弹出后重置鼠标位置状态（2026-09-08 已下沉到 _showWindow 统一执行，
   * 此处保留为幂等兜底，行为一致：只清触发条相关卡死状态）。
   * 注意：不置 _lastIsOverPanel=true、不清 hideTimer——
   * 若鼠标不在面板上（快捷键弹出但鼠标没动），置 true 会让轮询永远认为
   * 鼠标在面板上，自动隐藏永不触发 → Alt+V 隐藏体验回帰（18:26 回归）。
   * 只清触发条相关的卡死状态（17:52 实锤的按钮点不动根因），其余交给轮询
   * 的 isOverPanel 实时判定（它用 getBounds 算，不受快捷键路径影响）。
   */
  resetMouseStateAfterShortcutShow(): void {
    this._suppressTriggerUntilLeave = false;
    this._wasOverTrigger = false;
    // 注意：不置 _lastIsOverPanel=true、不清 hideTimer——
    // 若鼠标不在面板上（快捷键弹出但鼠标没动），置 true 会让轮询永远认为
    // 鼠标在面板上，自动隐藏永不触发 → Alt+V 隐藏体验回帰（18:26 回归）。
    // 只清触发条相关的卡死状态（17:52 实锤的按钮点不动根因），其余交给轮询
    // 的 isOverPanel 实时判定（它用 getBounds 算，不受快捷键路径影响）。
  }

  /**
   * 外部直接 hide 的状态对账（2026-10-29 切桌宠单击失效修复）：
   * _applyHideMode 走 mainWindow.hide() 绕过 _hideWindow 动画链，
   * isWindowVisible 残留 true → 下次 forceShow 被「已可见」守卫早退。
   * 仅复位内存状态，零窗口操作零动画。
   *
   * 2026-12-01 位置保持：_hideWindow 原本负责写 _hiddenAtPos（下次唤出的落点），
   * 外部 hide 绕过它后该字段可能为空 → forceShow 回退 _lastDraggedPos，
   * 而原生拖拽（CSS -webkit-app-region）从不回写该字段，面板跳回启动居中位。
   * 故外部隐藏前同样记下最后可见位置（仍为零窗口操作）。
   */
  notifyExternalHide(): void {
    this._cancelHideTimer();
    this._cancelHideAnimation();
    if (this._showAnimationId && this._showAnimationId !== 'pending') clearTimeout(this._showAnimationId);
    this._showAnimationId = null;
    this._showGeneration++; // 作废在途 prepare/show 链
    this._focusAfterShow = false;
    this._isHiding = false;
    this.isWindowVisible = false;
    if (this.mainWindow && !this.mainWindow.isDestroyed() && this.mainWindow.isVisible()) {
      const b = this.mainWindow.getBounds();
      this._hiddenAtPos = { x: b.x, y: b.y };
    }
  }

  /**
   * 面板已在场、但不需要重播弹出链时的状态对账（2026-12-01 切桌宠闪烁修复）。
   * 与 notifyExternalHide 同一套作废逻辑（在途 prepare/show 的迟到回调不得再把
   * 已显示内容变透明），区别只是可见标记保持 true，且零窗口几何/可见性操作。
   */
  markVisibleWithoutShow(): void {
    this._cancelHideTimer();
    this._cancelHideAnimation();
    if (this._showAnimationId && this._showAnimationId !== 'pending') clearTimeout(this._showAnimationId);
    this._showAnimationId = null;
    this._showGeneration++;
    this._focusAfterShow = false;
    this._isHiding = false;
    this.isWindowVisible = true;
  }
  forceShow(display: EdgeDisplay | null = null, focusOnShow = false): void {
    this._cancelHideAnimation();
    if (!display) {
      const point = screen.getCursorScreenPoint();
      display = screen.getDisplayNearestPoint(point);
    }
    this._cancelHideTimer();
    this._focusAfterShow = focusOnShow;
    this._showWindow(display);
  }

  forceHide(): void {
    this._cancelHideTimer();
    this._cancelHideAnimation();
    // 2026-11-22：显式隐藏必须作废在途 show 链（prepare 确认 + 硬超时兜底）。
    // 否则 prepare 冻结期间 forceHide 后，迟到的兜底仍会 showInactive 把面板弹回。
    this._cancelShowAnimation();
    this._hideWindow();
  }

  setMainWindow(mainWindow: EdgeMainWindow): void {
    this.mainWindow = mainWindow;
  }
}

export = EdgeDetector;
