/**
 * @file todo-notify-window.ts
 * @brief 待办提醒窗生命周期（懒创建 / 右下角定位 / 显示队列 / 超时兜底 / 动作分发）
 * @author Montarius
 * @date 2026-12-07
 *
 * REQ-20261207-待办手动添加与到期提醒 M3。electron（BrowserWindow / screen）经 deps 参数注入，
 * 本模块不引入 electron，node:test 可用假对象真执行（tests/todo-notify-window.contract.test.js）。
 *
 * 硬约束（spec §3-5 / §3-7）：
 *   - 展示只走 showInactive()，不调用窗口的 show / focus：提醒窗不得夺走前台窗口键盘焦点；
 *   - 任何异常就地吞掉并经 diag 落诊断，绝不向主进程抛出。
 *
 * IPC 契约（spec §5.2）：
 *   页面 → 主进程：'todo-notify:ready'（本模块监听 webContents）、'todo-notify:action'
 *   （index.ts 的 ipcMain.on 收到后转交 handleAction）；
 *   主进程 → 页面：'todo-notify:show'（载荷 TodoNotifyPayload）。
 */

// ==================== 常量 ====================

/** 可见卡片尺寸（spec C5） */
export const NOTIFY_CARD_WIDTH = 320;
export const NOTIFY_CARD_HEIGHT = 118;
/** 卡片四周给阴影的留白：窗口尺寸 = 卡片 + 两侧留白 */
export const NOTIFY_CARD_INSET = 16;
/** 提醒窗尺寸（spec §5.4）：352 × 150 */
export const NOTIFY_WINDOW_WIDTH = NOTIFY_CARD_WIDTH + NOTIFY_CARD_INSET * 2;
export const NOTIFY_WINDOW_HEIGHT = NOTIFY_CARD_HEIGHT + NOTIFY_CARD_INSET * 2;
/**
 * 兜底收起时长（毫秒）：页面未回传动作时到点视为 dismiss。
 * 2026-12-07 评审 R-06：15s → 60s——页面 8s 自动收起不变；鼠标悬停暂停倒计时期间页面不回传，
 * 兜底只是「页面卡死」的保险，不应把悬停阅读时间限死在 15s。
 */
export const NOTIFY_AUTO_HIDE_MS = 60000;
/** 相邻两条提醒的展示间隔（毫秒） */
export const NOTIFY_GAP_MS = 300;
/**
 * 页面就绪超时（毫秒）：建窗后到点仍未就绪 → abort（评审 R-05，防队列永久滞留）。
 * 「就绪」含主题闸门：闸门卡死（注入 Promise 永不结束）同样在超时后重建——executeJavaScript 实际总会 settle，
 * 不为这条假想路径单设分支（编排裁定 2026-12-07）。
 */
export const NOTIFY_READY_TIMEOUT_MS = 10000;
/**
 * macOS 不夺焦守卫的延迟（毫秒）：darwin 下是 focusable 普通窗口，被点击 / 输入面自碰会被系统激活；
 * 聚焦后延迟 blur 把焦点还给原应用（mac 没有 WS_EX_NOACTIVATE，桌宠同款配方）。
 */
export const NOTIFY_DARWIN_BLUR_DELAY_MS = 120;
/** 连续加载失败停用后的冷却（毫秒）：到期后下一次入队自动恢复重建（评审 R-18） */
export const NOTIFY_BLOCK_COOLDOWN_MS = 5 * 60 * 1000;
/** 页面连续加载失败达此次数后停用提醒窗（坏页面不反复建窗；到期只标记不弹） */
const MAX_LOAD_FAILURES = 2;
/** 置顶层级：screen-saver 带（与贴边条同款，防被普通置顶窗盖住） */
const ALWAYS_ON_TOP_LEVEL = 'screen-saver';

/**
 * 按平台生成提醒窗窗口参数（spec §5.4）。每次调用返回新对象，防被调用方改写。
 * darwin 分支照搬桌宠舞台 / 贴边条的实机修法（评审 R-09）：focusable:false 在 darwin 走 NSPanel 路径，
 * 透明窗口在 NSPanel 上渲染白底；改普通窗口，展示仍走 showInactive 不夺焦，并显式关系统阴影与圆角。
 * @param platform 运行平台（process.platform）；缺省取当前进程
 * @return BrowserWindow 构造参数
 */
export function buildNotifyWindowOptions(platform: string = process.platform): Record<string, unknown> {
  const isDarwin = platform === 'darwin';
  return {
    width: NOTIFY_WINDOW_WIDTH,
    height: NOTIFY_WINDOW_HEIGHT,
    frame: false,
    transparent: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    // Windows / Linux：focusable:false（不进键盘焦点链）；macOS 见函数注释
    focusable: isDarwin,
    // 两开关仅 darwin 生效（frame:false 下 Cocoa 仍保留强制圆角 / 投影）
    ...(isDarwin ? { hasShadow: false, roundedCorners: false } : {}),
    show: false,
    backgroundColor: '#00000000',
    webPreferences: {
      backgroundThrottling: false,
      nodeIntegration: true,
      contextIsolation: false,
      sandbox: false,
    },
  };
}

// ==================== 类型 ====================

/** 提醒窗动作（页面按钮 / 卡片主体 / 超时兜底） */
export type TodoNotifyAction = 'open' | 'done' | 'snooze' | 'dismiss';

/** todo-notify:show 载荷（spec §5.2） */
export interface TodoNotifyPayload {
  id: string;
  /** 提醒窗标题：敏感待办为空串（页面改显示「来自剪贴板的待办，点击查看」） */
  title: string;
  dueAt: number | null;
  snoozeUntil: number | null;
  sensitive: boolean;
  /** 已错过时长（now − 生效时间），页面据此展示「已过期 xx 分钟」 */
  overdueMs: number;
}

export interface NotifyWorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface NotifyBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface NotifyDisplay {
  workArea: NotifyWorkArea;
}

export interface NotifyPoint {
  x: number;
  y: number;
}

/** electron 的 screen 模块消费面 */
export interface NotifyScreenLike {
  getCursorScreenPoint: () => NotifyPoint;
  getDisplayNearestPoint: (point: NotifyPoint) => NotifyDisplay;
  getPrimaryDisplay: () => NotifyDisplay;
}

/** 提醒窗消费面（BrowserWindow 实例的最小子集） */
export interface NotifyWindowLike {
  isDestroyed: () => boolean;
  setBounds: (bounds: NotifyBounds) => void;
  /** 输入面自碰用（showInactive 后零几何 setBounds） */
  getBounds: () => NotifyBounds;
  /** 输入面自碰用；类型上可选，存在才调 */
  moveTop?: () => void;
  /** macOS 不夺焦守卫用（聚焦后延迟 blur）；类型上可选，存在才调 */
  blur?: () => void;
  setAlwaysOnTop: (flag: boolean, level?: string) => void;
  showInactive: () => void;
  hide: () => void;
  destroy: () => void;
  on: (event: string, listener: (...args: unknown[]) => void) => void;
  loadFile: (filePath: string) => unknown;
  webContents: {
    send: (channel: string, payload?: unknown) => void;
    on: (event: string, listener: (...args: unknown[]) => void) => void;
    isDestroyed?: () => boolean;
  };
}

/** 依赖注入面：electron 经参数传入，其余为回调 */
export interface TodoNotifyDeps {
  /** electron 的 BrowserWindow 构造器 */
  BrowserWindow: new (options: Record<string, unknown>) => NotifyWindowLike;
  /** electron 的 screen 模块 */
  screen: NotifyScreenLike;
  /** 提醒窗页面路径（index.ts 传 dist/renderer/todo-notify.html） */
  htmlPath: string;
  /** 页面动作回传（open / done / snooze / dismiss；超时兜底按 dismiss） */
  onAction: (action: TodoNotifyAction, id: string) => void;
  /** 窗口创建回调（主进程用来挂主题注入）。调用时机：loadFile 发起之后、模块自身的页面监听注册之前——
   *  主进程在此注册的 webContents 监听先于模块的就绪监听触发（主题注入先于卡片入场） */
  onCreated?: (win: NotifyWindowLike) => void;
  /**
   * 主题闸门（可选）：页面就绪后、首次展示前调用一次，等其 resolve 才算窗口「就绪」——
   * 保证首帧主题已注入（页面 ready 早于主题注入完成时会先闪兜底色）。
   * reject / 同步抛错 / 返回非 Promise / 缺省一律视为通过，不阻塞展示；每窗只调一次。
   */
  themeGate?: (win: NotifyWindowLike) => Promise<unknown>;
  /** 运行平台（缺省 process.platform）：darwin 下窗口参数分支，见 buildNotifyWindowOptions */
  platform?: string;
  /**
   * 出队前复核（可选，评审 R-04）：条目出队时调用，返回 false 的直接丢弃（不展示、不回调，一行诊断）——
   * 排队期间已在面板被完成 / 删除的待办不再弹。抛错视为通过。
   */
  shouldShow?: (id: string) => boolean;
  /**
   * 每次展示后回调（可选）：showInactive 且重申置顶之后调用——主进程借此重申 WS_EX_NOACTIVATE
   *（focusable:false 只禁键盘焦点链，鼠标点击仍会激活；桌宠 / 主面板同款配方，评审 R-07）
   */
  onShown?: (win: NotifyWindowLike) => void;
  /** 诊断落盘回调 */
  diag?: (line: string) => void;
  /** 兜底收起时长（毫秒），缺省 NOTIFY_AUTO_HIDE_MS */
  autoHideMs?: number;
  /** 相邻两条提醒的展示间隔（毫秒），缺省 NOTIFY_GAP_MS */
  gapMs?: number;
}

/** 提醒窗句柄 */
export interface TodoNotifyHandle {
  /** 确保窗口已创建（幂等；创建失败返回 null）。只建窗不展示 */
  ensure: () => NotifyWindowLike | null;
  /** 入队一条提醒；返回是否已入队。窗口未就绪时排队，就绪后自动开始展示 */
  enqueue: (payload: TodoNotifyPayload) => boolean;
  /** 页面动作回传入口：非法载荷 / id 与当前展示不一致一律忽略并返回 false */
  handleAction: (raw: unknown) => boolean;
  /** 立即隐藏并丢弃当前展示项（不回调 onAction）；排队项在间隔后继续。展示中先通知页面退场（todo-notify:hide） */
  hide: () => void;
  /** 退出清理：清定时器与队列并销毁窗口；此后句柄不再可用 */
  destroy: () => void;
  /** 排队待展示条数（不含正在展示的一条） */
  readonly pending: number;
  /** 判断 webContents 是否为本提醒窗自己的页面（ipcMain 收 todo-notify:action 时校验 event.sender，评审 R-21） */
  isSender: (webContents: unknown) => boolean;
}

// ==================== 纯函数 ====================

/**
 * 提醒窗定位：窗口右下角对齐工作区右下角（spec C5）。
 * 可见卡片在窗口内四边各留 16px 给阴影——留白已折算进 W / H 的默认值
 * （卡片 320×118 + 两侧 16 = 352×150），故定位公式不额外偏移。
 * @param workArea 目标显示器工作区（DIP）
 * @param W 窗口宽，缺省 352
 * @param H 窗口高，缺省 150
 * @return 窗口 bounds
 */
export function computeNotifyBounds(
  workArea: NotifyWorkArea,
  W: number = NOTIFY_WINDOW_WIDTH,
  H: number = NOTIFY_WINDOW_HEIGHT,
): NotifyBounds {
  return {
    x: workArea.x + workArea.width - W,
    y: workArea.y + workArea.height - H,
    width: W,
    height: H,
  };
}

/** 有限数判定：是则原值返回，否则 null */
function toFinite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * 入队载荷归一化：非对象 / 缺非空字符串 id 返回 null；其余字段缺省补齐。
 * 返回的是副本，调用方后续改动不影响展示。
 * @param raw 调用方传入的载荷
 * @return 归一化后的载荷；非法返回 null
 */
function normalizePayload(raw: unknown): TodoNotifyPayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || !r.id) return null;
  return {
    id: r.id,
    title: typeof r.title === 'string' ? r.title : '',
    dueAt: toFinite(r.dueAt),
    snoozeUntil: toFinite(r.snoozeUntil),
    sensitive: r.sensitive === true,
    overdueMs: toFinite(r.overdueMs) ?? 0,
  };
}

/** 工作区形状是否可用于定位（四项均为有限数且宽高为正） */
function isUsableWorkArea(area: NotifyWorkArea | null | undefined): area is NotifyWorkArea {
  if (!area) return false;
  const { x, y, width, height } = area;
  return [x, y, width, height].every((n) => typeof n === 'number' && Number.isFinite(n)) && width > 0 && height > 0;
}

// ==================== 句柄工厂 ====================

/**
 * 创建提醒窗句柄（不立即建窗——首次需要展示时才创建）。
 * 队列语义：enqueue 入队；无正在展示项且页面已就绪 → 立即展示下一条，否则等就绪 / 收尾。
 * 页面动作经 handleAction 收尾：hide 窗口 → onAction → 间隔 gapMs 后展示下一条。
 * 兜底：autoHideMs 内未收到页面动作 → 按 dismiss 走同一收尾。
 * 窗口被销毁 / 加载失败 / 就绪超时 → 清空状态，下次 enqueue 时重建；连续失败停用后冷却期满自动恢复。
 * 出队前经 shouldShow 复核（可选）；每次展示后经 onShown 回调（可选）并做输入面自碰。
 * @param deps 依赖注入（BrowserWindow / screen / 回调 / 时长）
 * @return 提醒窗句柄
 */
export function createTodoNotifyWindow(deps: TodoNotifyDeps): TodoNotifyHandle {
  const autoHideMs = deps.autoHideMs ?? NOTIFY_AUTO_HIDE_MS;
  const gapMs = deps.gapMs ?? NOTIFY_GAP_MS;

  const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
  /** 诊断出口：diag 回调自身的异常也不外抛 */
  const diag = (line: string): void => {
    if (!deps.diag) return;
    try { deps.diag('[TodoNotify] ' + line); } catch (_) { /* 诊断失败静默 */ }
  };

  let win: NotifyWindowLike | null = null;
  /** 页面就绪（握手 'todo-notify:ready' 或 did-finish-load） */
  let pageReady = false;
  /** 主题闸门：false = 闸门已问、尚在等注入完成；缺省 / 已通过 / 注入失败都为 true */
  let gateOpen = true;
  /** 每窗只问一次闸门 */
  let gateAsked = false;
  let current: TodoNotifyPayload | null = null;
  let hideTimer: ReturnType<typeof setTimeout> | null = null;
  let gapTimer: ReturnType<typeof setTimeout> | null = null;
  /** 就绪超时定时器（每窗一个）：到点仍未就绪 → abort */
  let readyTimer: ReturnType<typeof setTimeout> | null = null;
  /** macOS 不夺焦守卫的延迟 blur 定时器（仅 darwin；新的 focus 事件会清掉上一个） */
  let darwinBlurTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  let blocked = false;
  /** 停用到期时刻（epoch ms）：过期后下一次入队自动恢复 */
  let blockedUntil = 0;
  let loadFailures = 0;
  const queue: TodoNotifyPayload[] = [];

  /** 窗口是否仍可用（已销毁 / webContents 已销毁均视为不可用） */
  const isUsable = (w: NotifyWindowLike | null): w is NotifyWindowLike => {
    if (!w) return false;
    try {
      if (w.isDestroyed()) return false;
      return !(w.webContents && typeof w.webContents.isDestroyed === 'function' && w.webContents.isDestroyed());
    } catch (_) { return false; }
  };

  const clearHideTimer = (): void => {
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
  };
  const clearGapTimer = (): void => {
    if (gapTimer) { clearTimeout(gapTimer); gapTimer = null; }
  };
  const clearReadyTimer = (): void => {
    if (readyTimer) { clearTimeout(readyTimer); readyTimer = null; }
  };
  const clearDarwinBlurTimer = (): void => {
    if (darwinBlurTimer) { clearTimeout(darwinBlurTimer); darwinBlurTimer = null; }
  };

  /** 是否处于停用；冷却期满自动解除并清零失败计数（评审 R-18：停用不是进程内永久） */
  const isBlocked = (): boolean => {
    if (!blocked) return false;
    if (Date.now() < blockedUntil) return true;
    blocked = false;
    loadFailures = 0;
    diag('停用冷却已结束（' + NOTIFY_BLOCK_COOLDOWN_MS + 'ms），提醒窗恢复');
    return false;
  };

  /** 丢弃窗口引用与当前展示态（窗口已失效时调用；不清队列） */
  const dropWindow = (): void => {
    clearHideTimer();
    clearReadyTimer();
    clearDarwinBlurTimer();
    current = null;
    pageReady = false;
    gateOpen = true;
    gateAsked = false;
    win = null;
  };

  /**
   * 清空全部状态（窗口被销毁 / 加载失败 / 退出时调用）：排队项一并丢弃。
   * 编排裁定（2026-12-07）：作为降级路径——丢条不重弹（均已写过 remindedFor，不重复打扰），靠诊断日志归因。
   */
  const resetAll = (): void => {
    dropWindow();
    clearGapTimer();
    queue.length = 0;
  };

  const hideWindow = (): void => {
    if (!isUsable(win)) return;
    try { win.hide(); } catch (err) { diag('hide 异常: ' + errText(err)); }
  };

  /** 光标所在显示器工作区；取不到回退主显示器，再取不到返回 null（按系统默认位置展示） */
  const resolveWorkArea = (): NotifyWorkArea | null => {
    try {
      const area = deps.screen.getDisplayNearestPoint(deps.screen.getCursorScreenPoint()).workArea;
      if (isUsableWorkArea(area)) return area;
    } catch (err) {
      diag('光标所在显示器工作区取不到，回退主显示器: ' + errText(err));
    }
    try {
      const area = deps.screen.getPrimaryDisplay().workArea;
      if (isUsableWorkArea(area)) return area;
    } catch (err) {
      diag('主显示器工作区也取不到，按系统默认位置展示: ' + errText(err));
    }
    return null;
  };

  /** 收尾当前展示项：hide 窗口 → 动作回调（action 非空时）→ 间隔后继续队列 */
  const finish = (action: TodoNotifyAction | null): void => {
    clearHideTimer();
    const payload = current;
    current = null;
    hideWindow();
    if (action && payload) {
      try { deps.onAction(action, payload.id); } catch (err) { diag('onAction 回调异常: ' + errText(err)); }
    }
    if (queue.length > 0 && !disposed && !gapTimer) {
      gapTimer = setTimeout(() => { gapTimer = null; pump(); }, gapMs);
    }
  };

  /** 出队前复核（评审 R-04）：无钩子 / 钩子抛错都视为通过（复核自身故障不拦提醒） */
  const passesShouldShow = (payload: TodoNotifyPayload): boolean => {
    const hook = deps.shouldShow;
    if (!hook) return true;
    try { return hook(payload.id) !== false; } catch (err) {
      diag('shouldShow 复核异常，视为通过: ' + errText(err));
      return true;
    }
  };

  /**
   * 输入面自碰（桌宠同款，评审 R-08）：showInactive 后零几何 setBounds 强制输入面重评估，
   * 防首次点击被吞（上游通行 workaround）；再 moveTop（存在才调）。
   */
  const nudgeInputSurface = (w: NotifyWindowLike): void => {
    try {
      const b = w.getBounds();
      w.setBounds({ x: b.x, y: b.y, width: b.width, height: b.height });
      if (typeof w.moveTop === 'function') w.moveTop();
    } catch (err) { diag('输入面自碰异常（忽略）: ' + errText(err)); }
  };

  /** 取队首并展示；前置条件：窗口可用且页面已就绪、无正在展示项 */
  const showNext = (): void => {
    const w = isUsable(win) && isReady() ? win : null;
    if (!w) return;
    // ⓪ 出队前复核：排队期间已被处理（面板里完成 / 删除）的条目直接丢弃，不展示、不回调
    while (queue.length > 0 && !passesShouldShow(queue[0])) {
      const dropped = queue.shift();
      diag('出队前复核未通过，丢弃: id=' + (dropped ? dropped.id : '?'));
    }
    const payload = queue[0];
    if (!payload) return;
    queue.shift();
    current = payload;
    // ① 定位：光标所在显示器工作区右下角（每次展示重算，光标可能已换屏）
    try {
      const area = resolveWorkArea();
      if (area) w.setBounds(computeNotifyBounds(area));
    } catch (err) { diag('setBounds 异常，按当前位置展示: ' + errText(err)); }
    // ② 非激活展示：不抢前台窗口键盘焦点
    try { w.showInactive(); } catch (err) {
      diag('showInactive 异常，按收尾处理: ' + errText(err));
      finish(null);
      return;
    }
    // ③ show 后重申置顶（桌宠同款：hide→show 周期是 alwaysOnTop 丢失的高频路径）
    try { w.setAlwaysOnTop(true, ALWAYS_ON_TOP_LEVEL); } catch (err) { diag('setAlwaysOnTop 异常: ' + errText(err)); }
    // ④ 展示后钩子：主进程重申 WS_EX_NOACTIVATE（评审 R-07）
    if (deps.onShown) {
      try { deps.onShown(w); } catch (err) { diag('onShown 回调异常: ' + errText(err)); }
    }
    // ⑤ 输入面自碰（评审 R-08）
    nudgeInputSurface(w);
    // ⑥ 下发载荷（入口动画 / 倒计时由页面负责）
    try { w.webContents.send('todo-notify:show', payload); } catch (err) {
      diag('下发 todo-notify:show 异常，按收尾处理: ' + errText(err));
      finish(null);
      return;
    }
    // ⑦ 兜底：页面未回传动作（卡死 / 监听缺失）时到点视为 dismiss
    hideTimer = setTimeout(() => {
      hideTimer = null;
      diag('兜底超时（页面未回传动作），视为 dismiss: id=' + payload.id);
      finish('dismiss');
    }, autoHideMs);
  };

  /** 窗口就绪 = 页面就绪 ∧ 主题闸门已通过 */
  const isReady = (): boolean => pageReady && gateOpen;

  /** 闸门通过（resolve / reject / 缺省都走到这里）；陈旧窗口的迟到回调忽略 */
  const gatePassed = (w: NotifyWindowLike): void => {
    if (w !== win) return;
    gateOpen = true;
    clearReadyTimer(); // 成功路径：就绪超时不再需要
    diag('主题闸门通过，提醒窗就绪');
    pump();
  };

  /**
   * 页面就绪（握手 'todo-notify:ready' 或 did-finish-load）。首次就绪时问一次主题闸门：
   * 此时 document 已存在，注入不会落空；等闸门通过后 pump 才展示。
   */
  const markPageReady = (w: NotifyWindowLike): void => {
    if (disposed || w !== win) return; // 陈旧窗口的迟到事件
    pageReady = true;
    loadFailures = 0;
    const gate = deps.themeGate;
    let waiting = false;
    if (gate && !gateAsked) {
      gateAsked = true;
      gateOpen = false;
      waiting = true;
      try {
        const pending = gate(w);
        if (pending && typeof pending.then === 'function') {
          pending.then(() => gatePassed(w), () => gatePassed(w));
        } else {
          gateOpen = true; // 非 Promise 返回值：当场视为通过
          waiting = false;
        }
      } catch (_) {
        gateOpen = true; // 闸门自身抛错：视为通过，不阻塞
        waiting = false;
      }
    }
    diag('页面就绪（握手 / 加载完成）' + (waiting ? '，等待主题闸门' : ''));
    if (isReady()) clearReadyTimer(); // 无闸门 / 当场通过：就绪超时不再需要
    pump();
  };

  /** 确保窗口存在（幂等）。创建失败返回 null，异常只进诊断 */
  const ensure = (): NotifyWindowLike | null => {
    try {
      if (disposed || isBlocked()) return null;
      if (isUsable(win)) return win;
      dropWindow();
      const platform = deps.platform ?? process.platform;
      const created = new deps.BrowserWindow(buildNotifyWindowOptions(platform));
      if (!created || typeof created.isDestroyed !== 'function'
        || typeof created.showInactive !== 'function' || !created.webContents) {
        throw new Error('BrowserWindow 产物非法');
      }
      win = created;
      pageReady = false;
      created.on('closed', () => {
        if (win !== created) return; // 已被 resetAll / destroy 接管
        diag('窗口已销毁（closed），状态已清空，下次入队时重建');
        resetAll();
      });
      // macOS 不夺焦守卫（桌宠同款）：darwin 下是 focusable 普通窗口（见 buildNotifyWindowOptions），
      // 被点击 / 输入面自碰会被系统激活；聚焦后延迟 blur 把焦点还给原应用。提醒窗不在启动期展示，
      // 不需要桌宠的「启动宽限」。Windows / Linux 不注册（靠 onShown 里的 NOACTIVATE）。
      if (platform === 'darwin') {
        created.on('focus', () => {
          try {
            if (darwinBlurTimer) clearTimeout(darwinBlurTimer);
            darwinBlurTimer = setTimeout(() => {
              darwinBlurTimer = null;
              if (win !== created || !isUsable(created) || typeof created.blur !== 'function') return;
              try { created.blur(); } catch (err) { diag('darwin 聚焦后 blur 异常（忽略）: ' + errText(err)); }
            }, NOTIFY_DARWIN_BLUR_DELAY_MS);
          } catch (err) { diag('darwin 不夺焦守卫异常（忽略）: ' + errText(err)); }
        });
      }
      // 页面失效（加载失败 / 就绪超时 / 渲染进程崩溃 / loadFile 同步异常）：清状态并销毁窗口
      const abort = (reason: string, countAsLoadFailure: boolean): void => {
        if (win !== created) return;
        clearReadyTimer();
        if (countAsLoadFailure) loadFailures++;
        diag(reason + '（累计加载失败 ' + loadFailures + ' 次）');
        if (loadFailures >= MAX_LOAD_FAILURES) {
          blocked = true;
          blockedUntil = Date.now() + NOTIFY_BLOCK_COOLDOWN_MS;
          diag('页面连续加载失败达上限 ' + MAX_LOAD_FAILURES + '，提醒窗停用 ' + NOTIFY_BLOCK_COOLDOWN_MS
            + 'ms（期间到期只标记不弹；冷却期满后下一次入队自动恢复）');
        }
        resetAll();
        try { created.destroy(); } catch (err) { diag('销毁失效窗口异常: ' + errText(err)); }
      };
      try {
        created.setAlwaysOnTop(true, ALWAYS_ON_TOP_LEVEL);
      } catch (err) { diag('创建后置顶异常: ' + errText(err)); }
      let loading: unknown;
      try {
        loading = created.loadFile(deps.htmlPath);
      } catch (err) {
        diag('loadFile 同步异常: ' + errText(err));
        abort('loadFile 同步异常，窗口重建', true);
        return null;
      }
      if (loading && typeof (loading as Promise<void>).catch === 'function') {
        (loading as Promise<void>).catch((err: unknown) => {
          diag('loadFile 被拒绝: ' + errText(err));
          // 计入加载失败并 abort（评审 R-05）；与 did-fail-load 事件同时到达时只计一次（abort 幂等）
          abort('页面加载失败 loadFile reject: ' + errText(err), true);
        });
      }
      // ① onCreated 置于 loadFile 之后：主进程借此挂主题注入（此时 isLoading 为真 → 钩 did-finish-load）；
      //    其回调抛错不得丢窗口。
      if (deps.onCreated) {
        try { deps.onCreated(created); } catch (err) { diag('onCreated 回调异常（窗口保留）: ' + errText(err)); }
      }
      // ② 模块自身的页面监听注册在 onCreated 之后：主进程在 onCreated 里注册的握手监听
      //    先于这里的就绪监听触发（主题注入先于卡片入场）。
      created.webContents.on('did-finish-load', () => markPageReady(created));
      created.webContents.on('todo-notify:ready', () => markPageReady(created));
      created.webContents.on('did-fail-load', (_e: unknown, code: unknown, desc: unknown) => {
        abort('页面加载失败 did-fail-load code=' + String(code) + ' desc=' + String(desc), true);
      });
      created.webContents.on('render-process-gone', (_e: unknown, details: unknown) => {
        const reason = details && typeof details === 'object' ? (details as { reason?: unknown }).reason : details;
        abort('页面渲染进程异常退出 render-process-gone reason=' + String(reason), false);
      });
      // 就绪超时（评审 R-05）：页面已创建却永不就绪（没 ready / 闸门未通过）→ 到点 abort，防队列永久滞留
      readyTimer = setTimeout(() => {
        readyTimer = null;
        if (win !== created || isReady()) return;
        abort('页面就绪超时（' + NOTIFY_READY_TIMEOUT_MS + 'ms 内未达到「页面就绪 ∧ 闸门通过」）', true);
      }, NOTIFY_READY_TIMEOUT_MS);
      diag('提醒窗已创建（懒建 / 预热），等待页面就绪');
      return created;
    } catch (err) {
      diag('创建提醒窗失败: ' + errText(err));
      win = null;
      return null;
    }
  };

  /** 泵：有待展示项且无正在展示项、不在间隔期 → 确保窗口 → 页面就绪即展示（未就绪先排队） */
  const pump = (): void => {
    if (disposed || isBlocked() || current || gapTimer || queue.length === 0) return;
    const w = ensure();
    if (!w || !isReady()) return;
    showNext();
  };

  const enqueue = (raw: TodoNotifyPayload): boolean => {
    try {
      if (disposed) return false;
      if (isBlocked()) {
        diag('提醒窗已停用（冷却中），忽略入队: id=' + (raw && typeof raw === 'object' ? String((raw as { id?: unknown }).id) : '?'));
        return false;
      }
      const payload = normalizePayload(raw);
      if (!payload) {
        diag('忽略非法载荷（须为含非空字符串 id 的对象）');
        return false;
      }
      queue.push(payload);
      pump();
      return true;
    } catch (err) {
      diag('enqueue 异常: ' + errText(err));
      return false;
    }
  };

  const handleAction = (raw: unknown): boolean => {
    try {
      if (!raw || typeof raw !== 'object') return false;
      const { action, id } = raw as { action?: unknown; id?: unknown };
      if (action !== 'open' && action !== 'done' && action !== 'snooze' && action !== 'dismiss') return false;
      if (typeof id !== 'string' || !current || id !== current.id) return false;
      finish(action);
      return true;
    } catch (err) {
      diag('handleAction 异常: ' + errText(err));
      return false;
    }
  };

  const hide = (): void => {
    try {
      // 展示中：先通知页面退场（spec §5.2 todo-notify:hide，页面收尾倒计时 / 退场动画），再本地收尾；
      // 页面随后回传的 dismiss 因「不在展示」被 handleAction 忽略
      if (current && isUsable(win)) {
        try { win.webContents.send('todo-notify:hide'); } catch (err) { diag('下发 todo-notify:hide 异常: ' + errText(err)); }
      }
      finish(null);
    } catch (err) { diag('hide 异常: ' + errText(err)); }
  };

  const destroy = (): void => {
    try {
      disposed = true;
      const w = win;
      resetAll();
      if (w && !w.isDestroyed()) w.destroy();
    } catch (err) {
      diag('destroy 异常: ' + errText(err));
    }
  };

  return {
    ensure,
    enqueue,
    handleAction,
    hide,
    destroy,
    get pending(): number { return queue.length; },
    isSender: (webContents: unknown): boolean => !!webContents && isUsable(win) && win.webContents === webContents,
  };
}
