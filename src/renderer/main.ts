/**
 * main.ts - 渲染进程逻辑
 *
 * 只负责：数据获取、交互接入、窗口/倒计时/拖拽/固定等 UI 状态。
 * 列表的 DOM 构建委托给 renderer.ts（类型化渲染，支持扩展多内容类型）。
 *
 * TS 迁移（2026-10-10，第六批 #1）：脚本风格（无 export/import，经典 script
 * 加载顶层声明挂全局——DOM 测试 new Function 装载契约不变，运行时暂仍加载
 * main.js）；类型要点：
 *   - Window.clipboardAPI 全量契约收口于本文件（原 renderer.ts 的 3 方法子集
 *     声明移并至此——同名属性接口合并要求两处类型一致）
 *   - MainHistoryItem = ClipboardItem + preview（renderer.ts 条目类型的渲染层视图）
 *   - RendererCountdownState 命名避开 preload.ts 全局 CountdownState
 *   - 跨动画模块容器传参按各模块注入接口做 unknown 双重断言（结构化窄化，
 *     运行时同一元素）；检测/交互/渲染编排逻辑零改动
 */

// ==================== TS 类型（第六批 #1，2026-10-10） ====================
/** 历史条目（渲染层消费视图 = renderer.ts ClipboardItem + preview 字段） */
type MainHistoryItem = ClipboardItem & { preview?: string };

/** 待办数据（2026-12-01 剪贴板转 Todo，与 StorageItem.todo 同形） */
interface MainTodoData {
  title: string;
  dueText: string;
  dueLabel: string;
  /** 绝对到期时间 epoch ms（2026-12-03）：展示层据此随当前日期动态推导，修复「明天」永不过期 */
  dueAt?: number;
  priority: 'low' | 'medium' | 'high';
  tags: string[];
  completed: boolean;
  createdAt: number;
  sourceLine?: number;
  /** 到时间通知（2026-12-07）：true=提醒 / false=不提醒 / 缺省=有数值 dueAt 即提醒（存量兼容） */
  notify?: boolean;
  /** 已提醒的生效时间点（去重键；仅主进程写，2026-12-07） */
  remindedFor?: number;
  /** 稍后提醒时间 epoch ms（仅主进程写，2026-12-07） */
  snoozeUntil?: number;
}

/** todo-utils 暴露的解析 API（脚本全局 window.__clipSenseTodoUtils） */
interface TodoUtilsApi {
  /** referenceNow（2026-12-03）：可注入「现在」，供遗留数据现场重算与测试用；默认 Date.now() */
  parseTodo: (text: string, referenceNow?: number) => MainTodoData;
  nonEmptyLines: (text: string) => string[];
  isAutoCandidate: (item: { tags?: string[]; todo?: unknown; type?: string; text?: string; semanticScore?: number }) => boolean;
  plainTitle: (text: string) => string;
  /** 到期展示标签随当前时间动态推导（2026-12-03）；取不到绝对时间时回退 dueLabel 原文 */
  formatTodoDueLabel: (
    todo: { dueAt?: number; dueText?: string; dueLabel?: string; createdAt?: number },
    now?: number,
  ) => string;
}

/** 当前确认卡片上下文（2026-12-01） */
interface TodoConfirmCtx {
  item: MainHistoryItem;
  todo: MainTodoData;
  lineIndex: number;
}

/** getTagSettings / onTagSettingsUpdated 载荷 */
interface RendererTagSettings {
  enabled: boolean;
  tags: Record<string, boolean>;
}

/** getCountdown / onCountdownUpdate 载荷（命名避开 preload.ts 全局 CountdownState） */
interface RendererCountdownState {
  isCountingDown: boolean;
  remainingMs: number | null;
}

/** getWelcomeState 载荷 */
interface MainWelcomeState {
  shouldShow?: boolean;
  version?: string;
  /** Alt 穿透功能提示一次性标记（2026-10-13）：独立于版本号，覆盖存量用户补提示 */
  showAltPassTip?: boolean;
}

/** parseDateQuery 返回（key = 自然日过滤，year = 按年过滤，二选一） */
interface DateQuery {
  key?: string;
  year?: number;
}

/** parseTagQuery 返回 */
interface TagQueryResult {
  tagIds: string[];
  textQ: string;
  invalid: boolean;
}

/** 平台判定与按键文案（macOS 用 ⌘） */
const APP_IS_MAC = window.clipboardAPI.platform === 'darwin';
const APP_COPY_KEY = APP_IS_MAC ? '⌘C' : 'Ctrl+C';
const APP_ALT_KEY = APP_IS_MAC ? 'Option' : 'Alt';

/** preload contextBridge 暴露的 clipboardAPI 全量契约 */
interface Window {
  clipboardAPI: {
    /** 运行平台（darwin / win32 / linux） */
    platform: string;
    getHistory: () => Promise<MainHistoryItem[]>;
    searchHistory?: (query: string, ids: string[]) => Promise<{ids: string[]; covered: number; total: number}>;
    /** 习惯常用面板（2026-12-16） */
    getFrequent: () => Promise<{
      items: MainHistoryItem[];
      groups: Array<{ repId: string; memberIds: string[]; size: number }>;
      coldStart: boolean;
      semantic: boolean;
    }>;
    copyItem: (id: string) => Promise<{ ok?: boolean; error?: string }>;
    copyItemPath: (id: string) => Promise<{ ok?: boolean; error?: string }>;
    openPath: (path: string) => Promise<{ ok?: boolean; error?: string }>;
    simulateInput: (id: string) => Promise<{ ok?: boolean; error?: string }>;
    removeItem: (id: string) => Promise<unknown>;
    /** 回收站 + 备注（2026-12-16 手边面板） */
    getTrash: () => Promise<MainHistoryItem[]>;
    restoreTrash: (id: string) => Promise<boolean>;
    purgeTrash: (id: string) => Promise<boolean>;
    clearTrash: () => Promise<number>;
    setItemNote: (id: string, note: string | null) => Promise<boolean>;
    /** 手动新建待办（2026-12-07）：主进程建 origin:'manual' 宿主条目并置顶，成功后 pushHistory；返回新条目 id 供高亮 */
    createTodo: (todo: MainTodoData) => Promise<{ ok?: boolean; id?: string; error?: string }>;
    /** 提醒窗「查看」（2026-12-07）：主进程 todo:focus 推送 → 渲染层切待办视图并高亮该行 */
    onTodoFocus: (cb: (id: string) => void) => void;
    /** 剪贴板转 Todo（2026-12-01 D2） */
    setItemTodo: (id: string, todo: MainTodoData) => Promise<{ ok?: boolean; error?: string }>;
    removeItemTodo: (id: string) => Promise<{ ok?: boolean; error?: string }>;
    toggleTodoComplete: (id: string) => Promise<{ ok?: boolean; completed?: boolean; error?: string }>;
    toggleItemPin: (id: string) => Promise<{ ok?: boolean; pinned?: boolean; count?: number; error?: string }>;
    /** 图片全尺寸（lightbox 专用；红线 2：只收 id） */
    getImageFull: (id: string) => Promise<{ ok?: boolean; dataUrl?: string; width?: number; height?: number; mimeType?: string; size?: number; downsampled?: boolean; error?: string }>;
    /** 文件预览（内联预览卡专用；红线 2：只收 id） */
    getFilePreview: (id: string) => Promise<{ ok?: boolean; kind?: 'text' | 'meta'; name?: string; ext?: string; size?: number; mtime?: number; text?: string; truncated?: boolean; totalLinesEst?: number; error?: string; fileCount?: number }>;
    openFileLocation: (path: string) => Promise<{ ok?: boolean; error?: string } | null>;
    openExternal: (url: string) => Promise<{ ok?: boolean; error?: string } | null>;
    getFileIcon: (path: string) => Promise<string | null>;
    setPinned: (pinned: boolean) => Promise<boolean>;
    setSearchActive: (active: boolean) => void;
    focusSearch: () => Promise<boolean>;
    blurSearch: () => Promise<boolean>;
    getCountdown: () => Promise<RendererCountdownState>;
    mouseEnter: () => void;
    setOverlayActive: (active: boolean) => void;
    mouseLeave: () => void;
    getLang: () => Promise<string>;
    setLang: (lang: string) => Promise<string>;
    getTagSettings: () => Promise<RendererTagSettings>;
    getWelcomeState: () => Promise<MainWelcomeState | null>;
    setWelcomeShown: () => Promise<void>;
    setAltPassTipShown: () => Promise<void>;
    requestEntryPulse: (id: string) => void;
    diagHit: (data: Record<string, unknown>) => void;
    getBackgroundPattern?: () => Promise<unknown>;
    setBackgroundPattern?: (pattern: unknown) => void;
    onBackgroundPatternChanged?: (cb: (pattern: unknown) => void) => void;
    onHistoryUpdated: (cb: (history: MainHistoryItem[]) => void) => void;
    onCountdownUpdate: (cb: (data: RendererCountdownState) => void) => void;
    onHeaderHover: (cb: (expanded: boolean) => void) => void;
    onWindowOpacity: (cb: (alpha: number) => void) => void;
    onWindowVisibility: (cb: (visible: boolean) => void) => void;
    /** 固定态 Alt+V 唤回动效（2026-12-11）：主进程置顶完成后的一次性定位提示 */
    onPanelDing: (cb: () => void) => void;
    /** 视图切换快捷键（2026-12-16 修复）：主进程全局 Ctrl+1/2/3/4 命中推送 */
    onViewShortcut: (cb: (payload: { index: number }) => void) => void;
    onModifierPassthrough: (cb: (active: boolean) => void) => void;
    onStatsSummary: (cb: (summary: Record<string, unknown>) => void) => void;
    onLangChanged: (cb: (lang: string) => void) => void;
    onAboutShow: (cb: (version: string) => void) => void;
    onTagSettingsUpdated: (cb: (settings: RendererTagSettings) => void) => void;
    /** 筛选直达项配置（2026-12-07 调研落地）：托盘可配，启动拉取 + 变更广播 */
    getQuickAccessConfig: () => Promise<{ image: boolean; link: boolean; file: boolean; pinned: boolean }>;
    onQuickAccessChanged: (cb: (cfg: { image: boolean; link: boolean; file: boolean; pinned: boolean }) => void) => void;
    /** 主面板 UI 元素显隐配置（2026-12-07 小M 拍板）：托盘可配，启动拉取 + 变更广播 */
    getPanelUiConfig: () => Promise<{ showStatsBadge: boolean; showDateGroups: boolean; showTagChips: boolean }>;
    onPanelUiChanged: (cb: (cfg: { showStatsBadge: boolean; showDateGroups: boolean; showTagChips: boolean }) => void) => void;
    getTagRules: () => Promise<unknown>;
    setTagRules: (rules: unknown) => Promise<{ ok?: boolean; error?: string }>;
    validateTagRule: (pattern: string) => Promise<{ ok?: boolean; error?: string }>;
    onTagRulesUpdated: (cb: (rules: unknown) => void) => void;
    onTagRulesManagerOpen: (cb: () => void) => void;
  };
  /** 主进程滑出前调用的滑出 snap（约束 4「面板即将收起」规则） */
  __clipSenseHeaderSnap?: () => void;
}
const appRoot = document.getElementById('app')!;
const applyPattern = (value: unknown): void => {
  const v = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const allowed = (x: unknown, values: string[], fallback: string): string => typeof x === 'string' && values.includes(x) ? x : fallback;
  const patternId = allowed(v.patternId, ['none', 'dots', 'grid', 'stripes', 'rings', 'waves'], 'none');
  const density = allowed(v.density, ['sparse', 'normal', 'dense'], 'sparse');
  const strength = allowed(v.strength, ['low', 'medium', 'noticeable'], 'low');
  const colorMode = allowed(v.colorMode, ['follow-accent', 'neutral'], 'follow-accent');
  appRoot.dataset.backgroundPattern = patternId;
  appRoot.dataset.patternDensity = density;
  appRoot.dataset.patternStrength = strength;
  appRoot.dataset.patternColorMode = colorMode;
  const size = density === 'dense' ? 24 : density === 'normal' ? 36 : 52;
  appRoot.style.setProperty('--pattern-size', `${size}px`);
};
if (typeof window.addEventListener === 'function') window.addEventListener('background-pattern:apply', (event) => applyPattern((event as CustomEvent).detail));
if (window.clipboardAPI.getBackgroundPattern) void window.clipboardAPI.getBackgroundPattern().then(applyPattern).catch(() => {});
window.clipboardAPI.onBackgroundPatternChanged?.(applyPattern);

const listEl = document.getElementById('list')!;
const pinBtn = document.getElementById('pinBtn')!;
const searchInput = document.getElementById('searchInput') as HTMLInputElement;
let searchDebounceTimer: ReturnType<typeof setTimeout> | null = null; // T1 搜索防抖（2026-11-02）
const hintEl = document.getElementById('hint')!;
const hintTextEl = document.getElementById('hintText')!; // Bug 修复（2026-11-05）：hint 区含内嵌徽章，innerHTML 整写 #hint 会销毁徽章 DOM——文字改写独立 span
// 返回顶部（2026-10-13 UI 重设计 v2）：单钮 + 环形进度
const backTopBtn = document.getElementById('backTopBtn') as HTMLButtonElement;
const bttRingFill = document.getElementById('bttRingFill') as HTMLElement;

let isPinned = false;
let countdownInterval: ReturnType<typeof setInterval> | null = null;
let searchQuery = '';
let fullHistory: MainHistoryItem[] = []; // 完整历史（未过滤）
let semanticRequest: { history: MainHistoryItem[]; key: string; ids: string[] } | null = null;

// ========== 自动打标签（2026-09-09） ==========
const tagFilterEl = document.getElementById('tagFilter');
// 标签展示顺序（与 src/common/tag-utils.js 的 TAG_PRIORITY 保持一致，v2 12 类）
const TAG_ORDER = [
  'sensitive', 'vuln', 'otp', 'urlcred', 'bankcard', 'idcard', 'tracking', 'phone',
  'cmd', 'stack', 'config', 'meeting', 'todo', 'ip', 'ippub', 'hash', 'uuid',
  'color', 'address', 'link', 'email', 'snippet', 'path',
];
let activeTagFilter: string | null = null; // null | tagId（筛选条单选）；窗口隐藏不销毁页面，visibilitychange 时显式重置
/**
 * 条目标签点击筛选（2026-12-17）：可多级叠加的标签集合，语义 = 交集（AND）。
 * 与 activeTagFilter（筛选条单选）并存，两者同为 AND 关系；再点同一 chip 从集合移除。
 * 生命周期与筛选条一致：窗口重显 / 清除筛选时清空。
 */
const activeTagChips = new Set<string>();

// ========== 类型快捷筛选（2026-12-07，spec-类型快捷筛选） ==========
/** 条目内容类型（与 storage.ts StorageItem.type 同口径；'all' = 不过滤） */
type HistoryTypeFilter = 'all' | 'text' | 'image' | 'file' | 'rich-text';
/** 类型分区 chip 的固定顺序与 i18n key（恒显示，不依赖历史里是否存在该类型） */
const TYPE_FILTER_ORDER: ReadonlyArray<{ type: HistoryTypeFilter; i18nKey: string }> = [
  { type: 'all', i18nKey: 'typeAll' },
  { type: 'text', i18nKey: 'typeText' },
  { type: 'image', i18nKey: 'typeImage' },
  { type: 'file', i18nKey: 'typeFile' },
  { type: 'rich-text', i18nKey: 'typeRich' },
];
/**
 * 当前类型筛选态。'all' 表示不过滤（而非 null）：类型分区恒有「全部」chip，
 * 用哨兵值可避免「未初始化 / 已取消」两态歧义。
 * 生命周期与标签筛选同口径：窗口重显时重置、Esc 不清除（历史拍板 #1）。
 */
let activeTypeFilter: HistoryTypeFilter = 'all';

// ========== 筛选维度扩展（2026-12-07）：时间段 + 置顶（与类型筛选同 UI 同语义，交集叠加） ==========
/** 时间段筛选值（'all' = 不过滤；today 以本地零点为界，week = 今天 + 前 6 天共 7 个自然日） */
type HistoryTimeFilter = 'all' | 'today' | 'week';
/** 时间段 chip 的固定顺序与 i18n key（恒显示，不依赖历史里是否存在该时段的条目） */
const TIME_FILTER_ORDER: ReadonlyArray<{ range: HistoryTimeFilter; i18nKey: string }> = [
  { range: 'all', i18nKey: 'timeAll' },
  { range: 'today', i18nKey: 'timeToday' },
  { range: 'week', i18nKey: 'timeWeek' },
];
/** 置顶筛选值（'all' = 不过滤；'pinned-only' = 只看置顶，对应 storage.ts 的 pinned 字段） */
type HistoryPinnedFilter = 'all' | 'pinned-only';
/** 置顶 chip 的固定顺序与 i18n key（恒显示） */
const PIN_FILTER_ORDER: ReadonlyArray<{ mode: HistoryPinnedFilter; i18nKey: string }> = [
  { mode: 'all', i18nKey: 'pinAll' },
  { mode: 'pinned-only', i18nKey: 'pinOnly' },
];
/** 近 7 天窗口跨度（自然日数）：第 7 天 23:59:59 在内，第 8 天 00:00:00 起在外 */
const TIME_FILTER_WEEK_DAYS = 7;
/**
 * 当前时间段/置顶筛选态。'all' 哨兵语义与 activeTypeFilter 完全同口径（恒有「全部」chip）。
 * 生命周期同类型筛选：窗口重显时重置、Esc 不清除（历史拍板 #1 同源）。
 */
let activeTimeFilter: HistoryTimeFilter = 'all';
let activePinnedFilter: HistoryPinnedFilter = 'all';
let tagSettings: RendererTagSettings | null = null;     // 最近一次 { enabled, tags }；null = 尚未拉取（全部视为可用，降级开放）

// 自定义标签规则缓存（二期 P2，2026-10-11）：启动拉取 + tag-rules-updated 订阅维护
let tagRulesCache: Array<{ id: string; name: string; pattern: string; enabled: boolean; createdAt: number }> = [];

function getTagRuleName(id: string): string | null {
  const r = tagRulesCache.find(x => x.id === id);
  return r ? r.name : null;
}

// ========== 剪贴板转 Todo（2026-12-01） ==========
// 2026-12-01 单容器改造：待办与剪贴板共用 #list，不再有独立 #todoList <main>；
// 视图切换为单按钮胶囊 #viewSwitch：点胶囊切下一个视图，点状态点直达，左右滑动转场。
// 扩展新视图（后续出口动作）：在 ViewId 加成员 + VIEWS 加一项 + renderActiveList 加分支即可。
type ViewId = 'clipboard' | 'todo' | 'frequent' | 'trash';
const VIEWS: ReadonlyArray<{ id: ViewId; label: string }> = [
  { id: 'clipboard', label: '剪贴板' },
  { id: 'todo', label: '待办' },
  // 手边（原「常用」，2026-12-16 改名：场景化命名替代直译）放末位：保持「剪贴板→待办」点胶囊语义不变，
  // 避免打断既有测试与用户肌肉记忆；手边通过状态点直达或点两次到达。
  { id: 'frequent', label: '手边' },
  // 回收站（2026-12-16）：软删除 + LRU 裁剪的条目在此可恢复/永久删除，放末位不影响前三个视图的切换语义
  { id: 'trash', label: '回收站' },
];
// 习惯常用面板数据（2026-12-16）：独立于 fullHistory，切到该视图时单独拉取
let frequentHistory: MainHistoryItem[] = [];
let frequentGroups: Array<{ repId: string; memberIds: string[]; size: number }> = [];
let frequentColdStart = false;
/** 回收站数据（2026-12-16）：独立于主历史，切到回收站视图时拉取 */
let trashHistory: MainHistoryItem[] = [];
const viewSwitchEl = document.getElementById('viewSwitch') as HTMLElement;
const viewDotsEl = document.getElementById('viewDots') as HTMLElement;
const viewSwitchLabelEl = document.getElementById('viewSwitchLabel') as HTMLElement;
const todoTabCountEl = document.getElementById('todoTabCount') as HTMLElement;
// 状态点与指示块由 JS 生成（数量 = VIEWS.length，可扩展）
const viewDotEls: HTMLElement[] = [];
const viewDotInkEl = document.createElement('span');
viewDotInkEl.className = 'view-dot-ink';
VIEWS.forEach((view, i) => {
  const dot = document.createElement('i');
  dot.className = 'view-dot' + (i === 0 ? ' on' : '');
  dot.setAttribute('data-view-index', String(i));
  // 快捷键提示（2026-12-16）：hover 状态点即知对应视图的数字快捷键
  dot.title = `${APP_IS_MAC ? '⌘' : 'Ctrl'}+${i + 1} ${view.label}`;
  dot.addEventListener('click', (e) => {
    e.stopPropagation(); // 点状态点直达，不触发胶囊「切下一个」
    switchPanel(view.id, i > VIEWS.findIndex(v => v.id === activePanel) ? 1 : -1);
  });
  viewDotsEl.appendChild(dot);
  viewDotEls.push(dot);
});
viewDotsEl.appendChild(viewDotInkEl);
const confirmOverlay = document.getElementById('todoConfirmOverlay') as HTMLElement;
const confirmCloseBtn = document.getElementById('todoConfirmClose') as HTMLElement;
const confirmCancelBtn = document.getElementById('todoConfirmCancel') as HTMLElement;
const confirmOkBtn = document.getElementById('todoConfirmOk') as HTMLElement;
const confirmTitleInput = document.getElementById('todoTitleInput') as HTMLInputElement;
const confirmDueRow = document.getElementById('todoDueRow') as HTMLElement;
const confirmDueChip = document.getElementById('todoDueChip') as HTMLElement;
const confirmDueClear = document.getElementById('todoDueClear') as HTMLElement;
// 到时间通知（2026-12-07 spec B3）：确认卡片勾选框（#todoDueRow 内，随行显隐）
const confirmNotifyPick = document.getElementById('todoNotifyPick') as HTMLElement;
const confirmNotifyCheck = document.getElementById('todoNotifyCheck') as HTMLInputElement;
const confirmMultiRow = document.getElementById('todoMultiRow') as HTMLElement;
const confirmMultiText = document.getElementById('todoMultiText') as HTMLElement;
const confirmLinePicks = document.getElementById('todoLinePicks') as HTMLElement;
const confirmPriorityPicks = document.getElementById('todoPriorityPicks') as HTMLElement;
const toastHost = document.getElementById('appToastHost') as HTMLElement;

// 备注编辑 / 通用确认浮层（2026-12-17）：不夺焦面板里原生 prompt/confirm 弹不出，改同窗口 overlay
const noteDialogOverlay = document.getElementById('noteDialogOverlay') as HTMLElement;
const noteDialogInput = document.getElementById('noteDialogInput') as HTMLTextAreaElement;
const noteDialogOk = document.getElementById('noteDialogOk') as HTMLElement;
const noteDialogCancel = document.getElementById('noteDialogCancel') as HTMLElement;
const noteDialogClose = document.getElementById('noteDialogClose') as HTMLElement;
const confirmDialogOverlay = document.getElementById('confirmDialogOverlay') as HTMLElement;
const confirmDialogTitle = document.getElementById('confirmDialogTitle') as HTMLElement;
const confirmDialogMessage = document.getElementById('confirmDialogMessage') as HTMLElement;
const confirmDialogOk = document.getElementById('confirmDialogOk') as HTMLElement;
const confirmDialogCancel = document.getElementById('confirmDialogCancel') as HTMLElement;
const confirmDialogClose = document.getElementById('confirmDialogClose') as HTMLElement;

let activePanel: ViewId = 'clipboard';
const ignoredTodoIds = new Set<string>(); // D1-B：逐条忽略（会话内存，重启重置）
let confirmCtx: TodoConfirmCtx | null = null;
let confirmOpen = false; // 显式开合状态（不依赖 DOM stub 的 hidden 属性）
let noteDialogItemId: string | null = null; // 备注浮层正在编辑的条目 id
let confirmDialogAction: (() => void) | null = null; // 通用确认浮层的确认回调
let highlightTodoId: string | null = null; // 确认后从 toast 跳转 tab 时高亮
let editingTodoId: string | null = null; // 行内编辑中的待办 id（2026-12-02 待办支持编辑）
let creatingTodo = false; // 新建表单展开态（2026-12-07 手动新建）：入口行下方渲染 .todo-row.creating
let createTodoSaving = false; // 手动新建请求在途（2026-12-07）：防 Enter 连击重复落库

function getTodoUtils(): TodoUtilsApi | null {
  const api = (window as unknown as { __clipSenseTodoUtils?: Partial<TodoUtilsApi> }).__clipSenseTodoUtils;
  if (!api || typeof api.parseTodo !== 'function') return null;
  return api as TodoUtilsApi;
}

/** 带操作按钮的 toast（2026-12-01）：返回移除函数，供撤销/跳转后关闭 */
function showActionToast(msg: string, actionLabel: string, onAction: () => void, ms = 5000): () => void {
  const el = document.createElement('div');
  el.className = 'app-toast app-toast--action';
  const text = document.createElement('span');
  text.textContent = msg;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = actionLabel;
  btn.addEventListener('click', () => { onAction(); remove(); });
  el.appendChild(text);
  el.appendChild(btn);
  toastHost.appendChild(el);
  const timer = setTimeout(remove, ms);
  function remove(): void {
    clearTimeout(timer);
    el.remove();
  }
  return remove;
}

/** 统一渲染入口（2026-12-01 单容器）：按当前视图把内容画进同一块 #list。
 *  所有数据刷新路径（轮询/搜索/筛选/置顶）都走这里，避免待办视图被剪贴板渲染冲掉。 */
function renderActiveList(shown: ReturnType<typeof filterHistory>): void {
  if (activePanel === 'todo') {
    renderTodoList();
    return;
  }
  const paint = renderHistory; // 内部调用取别名，避免下方批量替换误伤成递归
  if (activePanel === 'frequent') {
    // 手边视图（2026-12-16）：固定 Top-N，不分页、不套筛选，数据来自 IPC 单独拉取
    paint(listEl, frequentHistory, renderHandlers, renderCtx);
    renderFrequentMeta();
    return;
  }
  if (activePanel === 'trash') {
    // 回收站视图（2026-12-16）：来自 IPC 的软删除条目，不分页、不套筛选
    paint(listEl, trashHistory, renderHandlers, renderCtx);
    return;
  }
  paint(listEl, shown, renderHandlers, renderCtx);
}

/** 拉取序号（2026-12-17 方案 B）：并发多次拉取只应用最后一次回包，防旧结果覆盖新复制项 */
let frequentLoadSeq = 0;
/** 拉取习惯常用面板数据（2026-12-16）：异步，结果写入 frequentHistory 并在仍处该视图时重绘 */
async function loadFrequent(): Promise<void> {
  const seq = ++frequentLoadSeq;
  try {
    const r = await window.clipboardAPI.getFrequent();
    if (seq !== frequentLoadSeq) return; // 过期回包丢弃（新复制已发起更新的拉取）
    frequentHistory = Array.isArray(r.items) ? r.items : [];
    frequentGroups = Array.isArray(r.groups) ? r.groups : [];
    frequentColdStart = !!r.coldStart;
    if (activePanel === 'frequent') {
      renderActiveList(filterHistory(fullHistory));
    }
  } catch (_) {
    if (seq !== frequentLoadSeq) return;
    frequentHistory = [];
    if (activePanel === 'frequent') renderActiveList(filterHistory(fullHistory));
  }
}

/**
 * 手边视图数据保鲜（2026-12-17 方案 B）：刚复制的条目要能立刻在手边看到。
 * - 仅在停留在手边视图时预取（其他视图切入时 switchPanel 已拉，不重复消耗 embed）
 * - 250ms 防抖合并连续 pushHistory（语义打标 / 粘贴埋点会连推多次），避免抖动
 */
let frequentRefreshTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleFrequentRefresh(delayMs = 250): void {
  if (activePanel !== 'frequent') return;
  if (frequentRefreshTimer) clearTimeout(frequentRefreshTimer);
  frequentRefreshTimer = setTimeout(() => {
    frequentRefreshTimer = null;
    void loadFrequent();
  }, delayMs);
}

/** 拉取回收站数据（2026-12-16）：异步，结果写入 trashHistory 并在仍处该视图时重绘 */
async function loadTrash(): Promise<void> {
  try {
    trashHistory = await window.clipboardAPI.getTrash();
  } catch (_) {
    trashHistory = [];
  }
  if (activePanel === 'trash') renderActiveList(filterHistory(fullHistory));
}

/** 常用视图：空态/冷启动提示行（追加到列表顶部，不干扰 renderHistory 的输出） */
function renderFrequentMeta(): void {
  if (activePanel !== 'frequent') return;
  // 防御：DOM 桩/降级环境可能缺 insertBefore 或 createElement，提示是纯视觉增强，失败即跳过
  if (typeof listEl.insertBefore !== 'function' || typeof document.createElement !== 'function') return;
  if (!frequentColdStart && frequentHistory.length > 0) return;
  try {
    const hint = listEl.querySelector('.frequent-hint');
    if (hint) hint.remove();
    const el = document.createElement('div');
    el.className = 'frequent-hint';
    el.textContent = frequentColdStart
      ? (t('frequentEmpty') || '继续复制粘贴，常用内容会自动排上来')
      : (t('frequentNoData') || '还没有可展示的常用内容');
    listEl.insertBefore(el, listEl.firstChild);
  } catch (_) { /* 视觉增强，失败不影响主流程 */ }
}

/** 切换视图（2026-12-01 胶囊 + 左右滑动）：dir=1 下一视图（新内容从右滑入），dir=-1 上一视图（从左滑入）。
 *  共用同一 #list 原地重绘；切视图清搜索避免语义串味。 */
function switchPanel(panel: ViewId, dir: 1 | -1 = 1): void {
  if (panel === activePanel) return; // 幂等：点当前视图的状态点不重播动画
  const oldPanel = activePanel;
  activePanel = panel;
  const idx = VIEWS.findIndex(v => v.id === panel);
  const view = VIEWS[idx];

  // 常用视图（2026-12-16）：隐藏筛选条（它有自己的语义 Top-N，不吃类型/时间/置顶筛选）
  const cmdRow = document.getElementById('cmdRow');
  if (cmdRow) cmdRow.setAttribute('data-view', panel);

  // 胶囊外观：当前视图名 + 下一个视图提示 + 状态点点亮 + 指示块 transform 滑动
  viewSwitchLabelEl.textContent = view.label;
  const next = VIEWS[(idx + 1) % VIEWS.length];
  viewSwitchEl.title = `当前：${view.label} · 点击切到${next.label}`;
  viewSwitchEl.setAttribute('aria-label', `切换到${next.label}视图`);
  viewDotEls.forEach((dot, i) => dot.classList.toggle('on', i === idx));
  viewDotInkEl.style.transform = `translateX(${idx * 12}px)`;
  viewSwitchEl.classList.remove('tapped');
  void viewSwitchEl.offsetWidth;
  viewSwitchEl.classList.add('tapped');

  if (searchQuery) {
    searchQuery = '';
    searchInput.value = '';
    if (searchDebounceTimer) { clearTimeout(searchDebounceTimer); searchDebounceTimer = null; }
  }
  collapseSearch();
  closeFilterPopover();

  // 左右滑动转场：先渲染新内容到 #list，再把旧内容快照叠成 ghost 从反方向滑出。
  // dir=1（下一视图）：ghost 向左滑出，新内容从右滑入；dir=-1 反之。
  // 用快照而非移动节点：renderHistory / renderTodoList 都只写 innerHTML，不依赖节点身份。
  const oldHtml = listEl.innerHTML;
  renderActiveList(filterHistory(fullHistory));
  const ghost = document.createElement('div');
  ghost.className = 'view-ghost ' + (dir > 0 ? 'out-left' : 'out-right');
  ghost.innerHTML = oldHtml;
  // （2026-12-02）首切必现修复·载体端净化：旧剪贴板快照内的分页哨兵 [data-load-more]
  // 不得随 ghost 存活——切视图清空 innerHTML 会使 scrollTop 钳制回 0（或触控板惯性），
  // 异步派发的 scroll 落在 ghost 400ms 存活窗内时，listEl.scroll 自动加载会代点快照哨兵，
  // 绕过 renderActiveList，待办视图被整页覆盖（ghost 仅视觉快照，剥离哨兵无观感影响）。
  ghost.querySelectorAll('[data-load-more]').forEach((n) => n.remove());
  listEl.appendChild(ghost);
  // 新内容从反方向滑入（ghost 绝对定位盖在上层滑走，露出下面滑入的新内容）
  listEl.classList.remove('view-enter-right', 'view-enter-left');
  void listEl.offsetWidth;
  listEl.classList.add(dir > 0 ? 'view-enter-right' : 'view-enter-left');
  // 动画结束摘除 ghost 与临时类（桩环境 remove 是空操作，但内存无副作用）
  setTimeout(() => {
    ghost.remove();
    listEl.classList.remove('view-enter-right', 'view-enter-left');
  }, 400);
  // 手边面板（2026-12-16）：切到 frequent 时异步拉取数据，回包后重绘 + 提示行
  if (panel === 'frequent') {
    void loadFrequent();
  }
  // 回收站（2026-12-16）：切到 trash 时异步拉取数据，回包后重绘
  if (panel === 'trash') {
    void loadTrash();
  }
  void oldPanel; // 保留旧视图索引语义，便于后续扩展动画方向
}

/** 渲染待办视图到同一 #list：入口行 +（新建行）+ 分未完成 / 已完成两组，复用条目数据 */
function renderTodoList(): void {
  const todos = fullHistory.filter(i => i.todo);
  const pending = todos.filter(i => !i.todo!.completed);
  const done = todos.filter(i => i.todo!.completed);
  todoTabCountEl.textContent = String(pending.length);
  todoTabCountEl.classList.toggle('zero', pending.length === 0);
  // 到期标签动态推导依赖 todo-utils（2026-12-03）；不可用时回退 dueLabel 现状
  const todoUtils = getTodoUtils();

  // 编辑态输入保留（2026-12-02）：重绘前读当前编辑表单实时输入作预填，推送重绘不丢输入；条目已删除则退出编辑态
  const editDraft = readTodoEditDraft(todos);
  // 新建态草稿保留（2026-12-07 spec A7）：与编辑态同构，推送重绘不丢输入
  const createDraft = readTodoCreateDraft();

  listEl.innerHTML = '';
  // 「＋ 新建待办」入口行（2026-12-07 spec A1）：列表首行常驻（空列表也在），点击开合新建表单
  listEl.appendChild(buildTodoAddBar());
  if (creatingTodo) listEl.appendChild(buildTodoCreateRow(createDraft));

  if (!todos.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = '还没有待办 · 点「＋ 新建待办」，或在剪贴板条目上点「✦ 转待办」';
    listEl.appendChild(empty);
    return; // 空列表分支不重置高亮（与改造前行为一致）
  }
  const build = (item: MainHistoryItem): HTMLElement => {
    const el = document.createElement('div');
    el.className = 'todo-row' + (item.todo!.completed ? ' done' : '') + (highlightTodoId === item.id ? ' highlight' : '');
    // 行内编辑态（2026-12-02 待办支持编辑）：该行整体替换为编辑表单，不弹层
    if (editingTodoId === item.id) return buildTodoEditRow(item, el, editDraft);
    const check = document.createElement('button');
    check.className = 'todo-check' + (item.todo!.completed ? ' done' : '');
    check.type = 'button';
    check.textContent = item.todo!.completed ? '☑' : '☐';
    check.setAttribute('aria-label', item.todo!.completed ? '标记为未完成' : '标记为已完成');
    check.addEventListener('click', (e) => { e.stopPropagation(); void onToggleTodoComplete(item); });
    const body = document.createElement('div');
    body.className = 'todo-row-body';
    const title = document.createElement('div');
    title.className = 'todo-row-title';
    title.textContent = item.todo!.title;
    const meta = document.createElement('div');
    meta.className = 'todo-row-meta';
    const bits: string[] = [];
    // 到期标签随当前日期动态推导（2026-12-03 修复「日期不随时间更新」）：
    // 有 dueAt 直接用；无 dueAt 遗留条目用 createdAt 现场重算（不写盘）；都取不到回退 dueLabel 原文；
    // 早于今日零点追加「· 已过期」（纯文本，不引入新颜色）
    const dueLabelText = todoUtils && typeof todoUtils.formatTodoDueLabel === 'function'
      ? todoUtils.formatTodoDueLabel(item.todo!)
      : (item.todo!.dueLabel || '');
    // 到时间通知（2026-12-07 spec B4）：通知开启（notify !== false 且有数值 dueAt）的未完成待办在 ⏰ 前加 🔔
    const notifyOn = !item.todo!.completed && item.todo!.notify !== false
      && typeof (item.todo! as MainTodoData).dueAt === 'number';
    if (dueLabelText) bits.push((notifyOn ? '🔔 ' : '') + '⏰ ' + dueLabelText);
    if (item.todo!.priority !== 'medium') bits.push('! ' + item.todo!.priority);
    meta.textContent = bits.join(' · ');
    body.appendChild(title);
    if (bits.length) body.appendChild(meta);
    const edit = document.createElement('button');
    edit.className = 'todo-row-undo todo-row-edit';
    edit.type = 'button';
    edit.textContent = '编辑';
    edit.title = '编辑待办内容';
    edit.addEventListener('click', (e) => { e.stopPropagation(); editingTodoId = item.id; renderTodoList(); });
    // 手动待办（2026-12-07 spec A6）：本就不是剪贴板条目转来的，无「撤销转换」语义，改为「删除」
    // 尾部按钮统一在 check / body / edit 之后挂载（行内顺序 = 勾选、正文、编辑、尾部按钮）
    let tail: HTMLButtonElement;
    if (item.origin === 'manual') {
      const del = document.createElement('button') as HTMLButtonElement;
      del.className = 'todo-row-undo todo-row-delete';
      del.type = 'button';
      del.textContent = '删除';
      del.title = '删除这条待办';
      del.addEventListener('click', (e) => { e.stopPropagation(); void onDeleteManualTodo(item); });
      tail = del;
    } else {
      const undo = document.createElement('button') as HTMLButtonElement;
      undo.className = 'todo-row-undo';
      undo.type = 'button';
      undo.textContent = '撤销转换';
      undo.title = '移除待办，恢复为普通剪贴板条目';
      undo.addEventListener('click', (e) => { e.stopPropagation(); void onUndoConvert(item); });
      tail = undo;
    }
    el.appendChild(check);
    el.appendChild(body);
    el.appendChild(edit);
    el.appendChild(tail);
    return el;
  };
  if (pending.length) {
    const h = document.createElement('div');
    h.className = 'todo-group-head';
    h.textContent = `待完成 (${pending.length})`;
    listEl.appendChild(h);
    pending.forEach(i => listEl.appendChild(build(i)));
  }
  if (done.length) {
    const h = document.createElement('div');
    h.className = 'todo-group-head done';
    h.textContent = `已完成 (${done.length})`;
    listEl.appendChild(h);
    done.forEach(i => listEl.appendChild(build(i)));
  }
  highlightTodoId = null;
}

/** 待办表单重绘草稿（2026-12-02 编辑态 / 2026-12-07 新建态共用）：实时输入 > 保存值/默认值 */
interface TodoFormDraft {
  title: string;
  dueText: string;
  priority: MainTodoData['priority'];
  /** 到时间通知（2026-12-07）：布尔 = 用户已手动改过（以它为准）；undefined = 未改过（重建后按默认规则联动） */
  notify?: boolean;
}

/** 读取某个表单行（.editing / .creating）内的实时输入（2026-12-07 自 readTodoEditDraft 抽出，编辑行与新建行共用）。
 *  通知勾选仅在用户手动改过（input.dataset.touched）时进入草稿——未改过保持 undefined，
 *  重建后仍按「截止时间可解析即默认勾选」的默认规则联动。 */
function readTodoFormInputs(
  row: HTMLElement,
  fallback: { title: string; dueText: string; priority: MainTodoData['priority'] },
): TodoFormDraft {
  const titleInput = row.querySelector('.todo-edit-title') as HTMLInputElement | null;
  const dueInput = row.querySelector('.todo-edit-due') as HTMLInputElement | null;
  const prBtns = Array.from(row.querySelectorAll('.todo-edit-pr-btn')) as HTMLButtonElement[];
  const pr = prBtns.find((b) => b.classList.contains('active'))?.dataset.priority;
  const notifyCheck = row.querySelector('.todo-edit-notify-check') as HTMLInputElement | null;
  const notifyTouched = !!(notifyCheck && notifyCheck.dataset.touched === '1');
  return {
    title: titleInput ? titleInput.value : fallback.title,
    dueText: dueInput ? dueInput.value : fallback.dueText,
    priority: pr === 'low' || pr === 'medium' || pr === 'high' ? pr : fallback.priority,
    notify: notifyTouched ? notifyCheck!.checked === true : undefined,
  };
}

/** 读取当前 DOM 编辑表单的实时输入作为重绘预填草稿（2026-12-02）：
 *  编辑中条目仍在待办列表时返回草稿（实时输入 > 条目保存值），推送重绘不丢输入；
 *  条目已删除/转回普通条目时退出编辑态并返回 null（同 id 条目重现也不再回编辑态）；
 *  表单不在 DOM（如切视图后）返回 null，按条目保存值预填。 */
function readTodoEditDraft(todos: MainHistoryItem[]): TodoFormDraft | null {
  if (!editingTodoId) return null;
  const editingItem = todos.find((i) => i.id === editingTodoId);
  if (!editingItem) {
    editingTodoId = null; // 条目已删除/已撤销转换：退出编辑态（同 id 条目重现也不再回编辑态）
    return null;
  }
  const row = listEl.querySelector('.editing') as HTMLElement | null;
  if (!row) return null;
  return readTodoFormInputs(row, {
    title: editingItem.todo!.title,
    dueText: editingItem.todo!.dueText || '',
    priority: editingItem.todo!.priority,
  });
}

/** 读取当前 DOM 新建表单的实时输入作为重绘预填草稿（2026-12-07 spec A7）：
 *  与编辑态草稿保留同构：新建中推送重绘不丢输入；表单不在 DOM 返回 null（按默认值预填）。 */
function readTodoCreateDraft(): TodoFormDraft | null {
  if (!creatingTodo) return null;
  const row = listEl.querySelector('.creating') as HTMLElement | null;
  if (!row) return null;
  return readTodoFormInputs(row, { title: '', dueText: '', priority: 'medium' });
}

/** 截止时间输入 → 解析结果（2026-12-07 自 saveTodoEdit 抽出，表单联动与保存共用同一口径）：
 *  dueText 走 parseTodo 归一化；dueLabel 沿用转待办推导口径；dueAt 仅在可解析（数值）时给出 */
function resolveTodoDue(dueRaw: string): { dueText: string; dueLabel: string; dueAt?: number } {
  const dueText = dueRaw.trim();
  const utils = getTodoUtils();
  if (!utils) return { dueText, dueLabel: dueText }; // utils 不可用时兜底：原样作展示标签
  const parsed = utils.parseTodo(dueText);
  const out: { dueText: string; dueLabel: string; dueAt?: number } = {
    dueText: parsed.dueText || dueText,
    dueLabel: parsed.dueLabel,
  };
  if (typeof parsed.dueAt === 'number') out.dueAt = parsed.dueAt;
  return out;
}

/** 表单实时状态（2026-12-07）：保存回调统一读取，编辑行与新建行共用 */
interface TodoFormState {
  titleInput: HTMLInputElement;
  dueInput: HTMLInputElement;
  /** 当前选中优先级（随点击实时变化） */
  priority: MainTodoData['priority'];
  /** 截止时间解析结果（resolveTodoDue 同口径） */
  due: { dueText: string; dueLabel: string; dueAt?: number };
  /** 到时间通知（2026-12-07 F2）：仅截止时间可解析时为布尔（= 当前勾选态）；否则 undefined（载荷不带该字段） */
  notify: boolean | undefined;
}

/**
 * 构建待办表单字段（2026-12-07 自 buildTodoEditRow 抽出，编辑行与新建行共用）：
 * 标题 / 优先级 picks / 截止时间输入 / 保存取消；空标题禁用保存、Enter 保存、Esc 取消；
 * 展开后聚焦标题（与既有编辑态行为一致）。
 * @param {object} cfg 预填值（title/dueText/priority）与保存/取消回调
 * @return {HTMLElement} .todo-edit-form 表单元素
 */
function buildTodoEditForm(cfg: {
  title: string;
  dueText: string;
  priority: MainTodoData['priority'];
  /** 到时间通知初值（2026-12-07）：touched=true 时以 checked 为准（用户已选择）；否则按默认规则联动 */
  notifyTouched?: boolean;
  notifyChecked?: boolean;
  onSave: (state: TodoFormState) => void;
  onCancel: () => void;
}): HTMLElement {
  const form = document.createElement('div');
  form.className = 'todo-edit-form';
  const titleInput = document.createElement('input') as HTMLInputElement;
  titleInput.className = 'todo-edit-title';
  titleInput.value = cfg.title;
  titleInput.placeholder = '待办标题';
  const dueInput = document.createElement('input') as HTMLInputElement;
  dueInput.className = 'todo-edit-due';
  dueInput.value = cfg.dueText;
  dueInput.placeholder = '截止时间，如「明天 下午3点」，可留空';
  const picks = document.createElement('div');
  picks.className = 'todo-edit-priority';
  let priority = cfg.priority;
  const prBtns: HTMLButtonElement[] = [];
  for (const p of ['low', 'medium', 'high'] as const) {
    const b = document.createElement('button') as HTMLButtonElement;
    b.type = 'button';
    b.className = 'todo-edit-pr-btn' + (p === priority ? ' active' : '');
    b.dataset.priority = p;
    b.textContent = p === 'low' ? '低' : p === 'medium' ? '中' : '高';
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      priority = p;
      prBtns.forEach(x => x.classList.toggle('active', x === b));
    });
    prBtns.push(b);
    picks.appendChild(b);
  }
  const actions = document.createElement('div');
  actions.className = 'todo-edit-actions';
  // 「到时间通知」勾选框（2026-12-07 spec B1）：随截止时间可解析性实时联动；
  // 可解析 → 可用且未手动改过时默认勾选；不可解析/为空 → 置灰不勾选 + title 提示。
  const notifyLabel = document.createElement('label');
  notifyLabel.className = 'todo-edit-notify';
  const notifyCheck = document.createElement('input') as HTMLInputElement;
  notifyCheck.type = 'checkbox';
  notifyCheck.className = 'todo-edit-notify-check';
  const notifyText = document.createElement('span');
  notifyText.className = 'todo-edit-notify-text';
  notifyText.textContent = '到时间通知';
  notifyLabel.appendChild(notifyCheck);
  notifyLabel.appendChild(notifyText);
  let notifyTouched = cfg.notifyTouched === true;
  let notifyChecked = cfg.notifyChecked === true;
  if (notifyTouched) notifyCheck.dataset.touched = '1'; // touched 状态随 DOM 走，重绘草稿读取依赖
  const syncNotify = () => {
    const parseable = typeof resolveTodoDue(dueInput.value).dueAt === 'number';
    if (!parseable) {
      notifyCheck.checked = false;
      notifyCheck.disabled = true;
      notifyCheck.title = '填写截止时间后可提醒';
      notifyLabel.title = '填写截止时间后可提醒';
      notifyLabel.classList.add('disabled');
      notifyLabel.classList.remove('checked');
      return;
    }
    notifyCheck.disabled = false;
    notifyCheck.title = '';
    notifyLabel.title = '';
    notifyLabel.classList.remove('disabled');
    notifyCheck.checked = notifyTouched ? notifyChecked : true;
    notifyLabel.classList.toggle('checked', notifyCheck.checked === true);
  };
  dueInput.addEventListener('input', syncNotify); // 截止时间输入实时联动
  notifyCheck.addEventListener('change', () => {
    notifyTouched = true; // 用户手动改过后不再被默认值覆盖
    notifyChecked = notifyCheck.checked === true;
    notifyCheck.dataset.touched = '1';
    notifyLabel.classList.toggle('checked', notifyChecked);
  });
  syncNotify();
  const save = document.createElement('button') as HTMLButtonElement;
  save.type = 'button';
  save.className = 'todo-edit-save';
  save.textContent = '保存';
  const cancel = document.createElement('button') as HTMLButtonElement;
  cancel.type = 'button';
  cancel.className = 'todo-edit-cancel';
  cancel.textContent = '取消';
  // 空 title 禁用保存（2026-12-02）：不弹 toast，输入非空即恢复
  const syncSaveDisabled = () => { save.disabled = titleInput.value.trim().length === 0; };
  titleInput.addEventListener('input', syncSaveDisabled);
  syncSaveDisabled();
  const onSave = () => cfg.onSave({
    titleInput,
    dueInput,
    priority,
    due: resolveTodoDue(dueInput.value),
    // 到时间通知（2026-12-07 spec B2）：可解析 → 当前勾选态；不可解析 → undefined（载荷不带该字段）
    notify: typeof resolveTodoDue(dueInput.value).dueAt === 'number' ? notifyCheck.checked === true : undefined,
  });
  const onCancel = () => cfg.onCancel();
  save.addEventListener('click', (e) => { e.stopPropagation(); onSave(); });
  cancel.addEventListener('click', (e) => { e.stopPropagation(); onCancel(); });
  // Enter 保存 / Esc 取消（编辑态输入框内，2026-12-02）
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Enter') { e.preventDefault(); if (titleInput.value.trim()) onSave(); }
    else if (e.key === 'Escape') { e.stopPropagation(); onCancel(); }
  };
  titleInput.addEventListener('keydown', onKey);
  dueInput.addEventListener('keydown', onKey);
  actions.appendChild(save);
  actions.appendChild(cancel);
  form.appendChild(titleInput);
  form.appendChild(picks);
  form.appendChild(dueInput);
  form.appendChild(notifyLabel);
  form.appendChild(actions);
  setTimeout(() => titleInput.focus(), 0);
  return form;
}

/** 行内编辑态行（2026-12-02 待办支持编辑）：title / priority / dueText 可改，其余字段原值保留。
 *  draft（2026-12-02）：重绘保留编辑输入时传入的实时草稿（实时输入 > 条目保存值），不传则按保存值预填。
 *  表单字段构建共用 buildTodoEditForm（2026-12-07，新建行同款）。 */
function buildTodoEditRow(
  item: MainHistoryItem,
  el: HTMLElement,
  draft?: TodoFormDraft | null,
): HTMLElement {
  const t = item.todo!;
  el.classList.add('editing');
  el.appendChild(buildTodoEditForm({
    title: draft ? draft.title : t.title,
    dueText: draft ? draft.dueText : (t.dueText || ''),
    priority: draft ? draft.priority : t.priority,
    // 编辑态初值（2026-12-07 spec B1）：条目已存 notify 为布尔 → 以它为准且视为已改过；草稿 notify 为布尔同理
    notifyTouched: draft ? typeof draft.notify === 'boolean' : typeof t.notify === 'boolean',
    notifyChecked: draft ? draft.notify === true : t.notify === true,
    onSave: (state) => void saveTodoEdit(item, state),
    onCancel: () => { editingTodoId = null; renderTodoList(); },
  }));
  return el;
}

/** 保存行内编辑（2026-12-02）：合成完整 todo（completed / createdAt / tags / sourceLine 原值保留）全量覆写。
 *  state（2026-12-07）：表单实时状态由 buildTodoEditForm 统一产出（due 解析口径共用）。 */
async function saveTodoEdit(item: MainHistoryItem, state: TodoFormState): Promise<void> {
  const title = state.titleInput.value.trim();
  if (!title) return; // 空标题：保存按钮已禁用，此处兜底
  const todo: MainTodoData = { ...item.todo!, title, priority: state.priority, dueText: state.due.dueText, dueLabel: state.due.dueLabel };
  // （2026-12-03）dueAt 按新 dueText 重算写入；清空/不可解析时移除旧值，避免展示层用陈旧时间
  // （2026-12-07 spec B2）可解析 → 写入当前勾选态；不可解析 → 不带 notify 字段
  if (typeof state.due.dueAt === 'number') {
    todo.dueAt = state.due.dueAt;
    todo.notify = state.notify === true;
  } else {
    delete todo.dueAt;
    delete todo.notify;
  }
  // （2026-12-07 spec B2）改期清除稍后：新 dueAt 与条目旧 dueAt 不同 → 旧 snoozeUntil 不再有意义
  if (state.due.dueAt !== (item.todo! as MainTodoData).dueAt) delete todo.snoozeUntil;
  const r = await window.clipboardAPI.setItemTodo(item.id, todo);
  if (!r || r.ok === false) {
    showToast(r && r.error ? r.error : '保存失败');
    return;
  }
  editingTodoId = null;
  await refresh();
  if (activePanel === 'todo') renderTodoList();
}

/** 「＋ 新建待办」入口行（2026-12-07 spec A1/A2）：待办列表首行常驻（空列表也在）；
 *  点击开合新建表单（再点收起，不产生数据）。 */
function buildTodoAddBar(): HTMLElement {
  const bar = document.createElement('div');
  bar.className = 'todo-add-bar';
  const btn = document.createElement('button') as HTMLButtonElement;
  btn.type = 'button';
  btn.className = 'todo-add-btn';
  btn.textContent = '＋ 新建待办';
  btn.title = creatingTodo ? '收起新建表单' : '手动新建一条待办';
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    creatingTodo = !creatingTodo;
    renderTodoList();
  });
  bar.appendChild(btn);
  return bar;
}

/** 新建态行（2026-12-07 spec A2）：复用编辑表单字段构建；初始空标题 / medium / 空截止时间，草稿优先。 */
function buildTodoCreateRow(draft?: TodoFormDraft | null): HTMLElement {
  const el = document.createElement('div');
  el.className = 'todo-row creating';
  el.appendChild(buildTodoEditForm({
    title: draft ? draft.title : '',
    dueText: draft ? draft.dueText : '',
    priority: draft ? draft.priority : 'medium',
    notifyTouched: draft ? typeof draft.notify === 'boolean' : false,
    notifyChecked: draft ? draft.notify === true : false,
    onSave: (state) => void saveTodoCreate(state),
    onCancel: () => { creatingTodo = false; renderTodoList(); },
  }));
  return el;
}

/** 保存手动新建（2026-12-07 spec A3/A4）：标题非空才落库；成功收起表单并高亮新条目，失败保留表单与输入。
 *  载荷：完整 MainTodoData（tags 空 / completed false / createdAt 当前时刻）；dueAt 可解析才带。 */
async function saveTodoCreate(state: TodoFormState): Promise<void> {
  const title = state.titleInput.value.trim();
  if (!title) return; // 空标题：保存按钮已禁用，此处兜底
  if (createTodoSaving) return; // 请求在途：防 Enter 连击重复落库
  if (typeof window.clipboardAPI.createTodo !== 'function') {
    showToast('当前版本不支持手动新建待办'); // 旧主进程未提供 IPC：明示而非静默
    return;
  }
  const todo: MainTodoData = {
    title,
    priority: state.priority,
    dueText: state.due.dueText,
    dueLabel: state.due.dueLabel,
    tags: [],
    completed: false,
    createdAt: Date.now(),
  };
  if (typeof state.due.dueAt === 'number') {
    todo.dueAt = state.due.dueAt;
    todo.notify = state.notify === true; // （2026-12-07 spec B2）可解析 → 写入勾选态；不可解析不带
  }
  createTodoSaving = true;
  try {
    const r = await window.clipboardAPI.createTodo(todo);
    if (!r || r.ok === false) {
      showToast(r && r.error ? r.error : '新建待办失败'); // 失败：表单与输入保留（spec A4）
      return;
    }
    creatingTodo = false;
    await refresh(); // 内部按当前视图重绘（表单随之收起）
    if (activePanel === 'todo' && r.id) {
      highlightTodoId = r.id; // 高亮新条目（spec A3：出现在「待完成」组顶部；渲染后自清）
      renderTodoList();
    }
  } catch (err) {
    showToast('新建待办失败');
    console.warn('[Todo] 手动新建失败:', err && (err as Error).message);
  } finally {
    createTodoSaving = false;
  }
}

/** 删除手动待办（2026-12-07 spec A6）：removeItem 后 toast「已删除待办 · 撤销」；
 *  撤销 = 以原 todo 数据重建（createdAt 保留）+ 刷新。普通待办的「撤销转换」不受影响。 */
async function onDeleteManualTodo(item: MainHistoryItem): Promise<void> {
  const savedTodo = item.todo!;
  const r = await window.clipboardAPI.removeItem(item.id);
  if (r && typeof r === 'object' && !Array.isArray(r) && (r as { ok?: boolean }).ok === false) {
    showToast('删除失败');
    return;
  }
  await refresh();
  if (activePanel === 'todo') renderTodoList();
  showActionToast('已删除待办', '撤销', async () => {
    if (typeof window.clipboardAPI.createTodo !== 'function') return;
    try {
      const res = await window.clipboardAPI.createTodo(savedTodo);
      if (!res || res.ok === false) {
        showToast(res && res.error ? res.error : '恢复失败');
        return;
      }
      await refresh();
      if (activePanel === 'todo') renderTodoList();
    } catch (err) {
      showToast('恢复失败');
      console.warn('[Todo] 撤销删除待办失败:', err && (err as Error).message);
    }
  });
}

// ========== 标签搜索（2026-09-11，[ClipSense] 标签搜索支持） ==========
// 12 类标签 id → i18n 显示名 key（tagI18nKey 驼峰命名），搜索按显示名与 id 双轨匹配
const TAG_DISPLAY_KEYS = {
  sensitive: 'tagSensitive', vuln: 'tagVuln', otp: 'tagOtp', cmd: 'tagCmd',
  stack: 'tagStack', config: 'tagConfig', ip: 'tagIp', hash: 'tagHash',
  link: 'tagLink', email: 'tagEmail', snippet: 'tagSnippet', path: 'tagPath',
};

/** 标签 id → 当前语言显示名（未收录 id 返回 null） */
function getTagDisplayName(id: string): string | null {
  const key = (TAG_DISPLAY_KEYS as Record<string, string>)[id];
  if (key) return t(key);
  return getTagRuleName(id); // 自定义规则标签：显示名 = 规则名（用户自命名，无 i18n）
}

/**
 * 标签别名索引（懒构建）：显示名/小写显示名/tag id（含小写）→ tagId。
 * 同一 id 命中优先级：精确显示名 > 小写显示名 > id。
 */
let _tagAliasIndex: Map<string, string> | null = null;
function buildTagIndex(): Map<string, string> {
  const index = new Map<string, string>();
  for (const id of TAG_ORDER) {
    const display = getTagDisplayName(id);
    if (display) {
      index.set(display, id);
      index.set(display.toLowerCase(), id);
    }
    index.set(id, id);
    index.set(id.toLowerCase(), id);
  }
  // 自定义规则标签：显示名/id 双轨入库（二期 P2）
  for (const rule of tagRulesCache) {
    index.set(rule.name, rule.id);
    index.set(rule.name.toLowerCase(), rule.id);
    index.set(rule.id, rule.id);
  }
  return index;
}
function getTagIndex(): Map<string, string> {
  if (!_tagAliasIndex) _tagAliasIndex = buildTagIndex();
  return _tagAliasIndex;
}

/**
 * 解析搜索词中的 #tag 前缀（2026-09-11 标签搜索）：
 * - `#tagname` / `#tagname query`；tagname 匹配 12 类标签显示名或 tag id（忽略大小写）
 * - 多个 #tag 允许，语义 = 交集（与筛选条一致）
 * - 未知 #词 → invalid（上层无匹配；对齐 date: 非日期语义，不做静默 fallback）
 * - `date:` 段不参与 # 解析（两种前缀互不吞噬）
 * @returns {{ tagIds: string[], textQ: string, invalid: boolean }}
 */
function parseTagQuery(q: string): TagQueryResult {
  const tagIds: string[] = [];
  const keep: string[] = [];
  let invalid = false;
  const tokens = q.split(/\s+/).filter(Boolean);
  for (const token of tokens) {
    if (token.startsWith('date:')) { keep.push(token); continue; }
    if (token.startsWith('#')) {
      const name = token.slice(1);
      if (!name) { invalid = true; continue; } // 裸 # 视为无效词
      const id = getTagIndex().get(name) || getTagIndex().get(name.toLowerCase());
      if (!id) { invalid = true; continue; } // 未知标签 → 无匹配
      if (!tagIds.includes(id)) tagIds.push(id);
      continue;
    }
    keep.push(token);
  }
  return { tagIds, textQ: keep.join(' ').trim(), invalid };
}

/**
 * 入场动画统一入口：prefers-reduced-motion 命中 → 跳过动画直接落位（设计稿通用说明，
 * 不做 A 方案降级）；否则 V0.3「文档入柜」物理叙事（spring-anim.js）：
 *   onStart（与下落同步起跑）→ 旧条目推入波（位移 = 新条目实高，让位先于落位）
 *   onLand（落位帧）→ 落位光晕 + 标签插纸（tag chips 依次插进纸张右缘）。
 * @param {HTMLElement} el 顶部条目卡片元素
 * @param {Object} _item  条目数据（预留：后续按类型差异化入场）
 * @returns {boolean} 是否实际播放
 */
function playEntryAnimIfAllowed(el: HTMLElement | null, _item: unknown): boolean {
  if (!el) return false;
  if (typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    return false; // 系统减弱动效：跳过，直接落位（DOM 已在最终位置）
  }
  return playEntryAnim(el, {
    onStart: () => {
      // 推入波与下落同步起跑：让位先于落位（推入弹簧 420/30 硬于入场 180/14）
      playSettleWave(listEl as unknown as SettleWaveContainer); // 真实容器按注入接口结构化窄化
    },
    onLand: () => {
      playLandingGlow(el); // 落位光晕：纸落入槽位的着地反馈
      playTagInsert(el);   // 标签插纸：chips 依次插进纸张右缘
    },
  });
}

// ========== 新条目入场动画（V0.3 文档入柜物理叙事，2026-09-12 小M 定稿） ==========
// 触发判定/贴边补播逻辑见 entry-anim.js（设计稿 Docs/UI方案-新条目动画-2026-09-11.md）。
// 仅 refresh() 与 onHistoryUpdated 两处数据重建后调 handleRendered；搜索/筛选重渲染
// 不接（顶部条目 id 不变或 timestamp 陈旧，天然不播）。reduced-motion 在 animate 桥内判定。
let winVisibleFromMain = true; // 主进程权威窗口可见性（backgroundThrottling:false 下 visibilityState 恒 'visible'，不可用）
const entryAnim = createEntryAnim({
  // TopEntry.el 为 unknown（entry-anim 注入契约），按本函数消费面收窄
  play: ({ el, item }) => playEntryAnimIfAllowed(el as HTMLElement | null, item),
  // 字符串语义（'visible'/'hidden'）与 visibilityState 同构——entry-anim 消费端
  // 是 visibility()==='hidden' 字符串比较（零改动区），布尔直传会类型失配永假
  visibility: () => (winVisibleFromMain ? 'visible' : 'hidden'),
  onPulse: (id) => {
    // 贴边收起态新内容到达：主进程对 triggerWindow #bar 下发一次性脉冲。
    // IPC 不可达（旧主进程）时静默降级，不影响状态标记与补播链路。
    try {
      if (window.clipboardAPI && window.clipboardAPI.requestEntryPulse) {
        window.clipboardAPI.requestEntryPulse(id);
      }
    } catch (_) { /* 降级：仅状态标记，无脉冲 */ }
  },
});

// ========== 列表条目 dock 放大（2026-09-17，参考 GSAP dock 效果） ==========
// 光标邻近条目按余弦窗衰减放大（纵向列表适配）；容器委托——innerHTML 全量重建
// 不丢监听；只写 transform；reduced-motion 全程 no-op。调参见 dock-anim.js 头部。
const dockEffect = createDockEffect({ container: listEl as unknown as DockContainerElement });
dockEffect.attach();

// 初始化国际化
initLang();
applyStaticText();

/**
 * 应用静态文案（标题、提示、空状态、下拉菜单等）
 */
function applyStaticText(): void {
  const titleEl = document.getElementById('title')!;

  titleEl.textContent = t('title');
  hintEl.classList.remove('hint--compact');
  hintTextEl.innerHTML = t('hintHtml');

  // 设置为不可选中，避免误触发选中状态
  hintEl.style.userSelect = 'none';
  // MozUserSelect 是 Gecko 私有属性，lib.dom 无声明——按真实 DOM 语义补类型面
  (hintEl.style as CSSStyleDeclaration & { MozUserSelect?: string }).MozUserSelect = 'none';

  searchInput.placeholder = t('searchPlaceholder');
  // 搜索入口 tooltip（经 getElementById 取用：applyStaticText 在脚本顶部即被调用，
  // 此时下方搜索区的 const searchBtn 尚在 TDZ，不能直接引用）
  const searchBtnEl = document.getElementById('searchBtn');
  if (searchBtnEl) searchBtnEl.title = t('searchBtn');
  // 搜索区按钮文案走 i18n（TDZ 同 searchBtnEl：applyStaticText 在脚本顶部调用）
  const searchToggleNode = document.getElementById('searchToggle');
  if (searchToggleNode) searchToggleNode.title = t('searchToggleTitle');
  const searchCollapseNode = document.getElementById('searchCollapse');
  if (searchCollapseNode) {
    searchCollapseNode.title = t('searchCollapseTitle');
    searchCollapseNode.setAttribute('aria-label', t('searchCollapseTitle'));
  }
  backTopBtn.title = t('backTop');
  backTopBtn.setAttribute('aria-label', t('backTop'));

  // 类型快捷筛选文案（2026-12-07 spec R12）：筛选入口/浮层/分区标题/直达按钮经 i18n 接管
  // 注意：applyStaticText 在脚本顶部即被调用，下方 filterTriggerEl 等 const 尚在 TDZ，
  // 故此处一律经 getElementById 取用（同上方 searchBtnEl 的处理）。
  const filterTriggerNode = document.getElementById('filterTrigger');
  if (filterTriggerNode) filterTriggerNode.title = t('filterTitle');
  const filterPopoverNode = document.getElementById('filterPopover');
  if (filterPopoverNode) filterPopoverNode.setAttribute('aria-label', t('filterHead'));
  const filterHeadEl = document.getElementById('filterPopoverHead');
  if (filterHeadEl) filterHeadEl.textContent = t('filterHead');
  const typeHeadEl = document.getElementById('typeFilterHead');
  if (typeHeadEl) typeHeadEl.textContent = t('filterTypeHead');
  // 时间段/置顶分区标题（2026-12-07 维度扩展，spec R12 同口径）
  const timeHeadEl = document.getElementById('timeFilterHead');
  if (timeHeadEl) timeHeadEl.textContent = t('filterTimeHead');
  const pinHeadEl = document.getElementById('pinFilterHead');
  if (pinHeadEl) pinHeadEl.textContent = t('filterPinHead');
  const tagHeadEl = document.getElementById('tagFilterHead');
  if (tagHeadEl) tagHeadEl.textContent = t('filterTagHead');
  // 直达按钮组 title（2026-12-07 交互层级修正）：随语言切换经 i18n 接管
  //（TDZ：applyStaticText 在脚本顶部即被调用，const 引用不可用，走 getElementById 同上方各节点口径）
  const quickTitlePairs: ReadonlyArray<readonly [string, string]> = [
    ['typeQuickImage', 'quickImage'],
    ['typeQuickLink', 'quickLink'], // 链接直达（2026-12-07 调研落地）
    ['typeQuickFile', 'quickFile'],
    ['typeQuickPinned', 'quickPinned'],
  ];
  for (const [id, key] of quickTitlePairs) {
    const el = document.getElementById(id);
    if (el) el.title = t(key);
  }

  // 空状态（如果当前是空列表）
  if (listEl.querySelector('.empty')) {
    refresh();
  }
  updateStats();
}

// 提示条默认收起；鼠标移入时展开，移出后恢复为可触碰的细条。
// 快速划过不展开：mouseenter 后延迟判定，只有鼠标真正停留才展开；
// 停留不够就划走则取消展开，不会闪。
const HINT_EXPAND_DELAY_MS = 150;  // 鼠标停留超过此时长才展开
const HINT_COLLAPSE_DELAY_MS = 200; // 移出后延迟收起，避免边缘抖动
let hintExpandTimer: ReturnType<typeof setTimeout> | null = null;
let hintCollapseTimer: ReturnType<typeof setTimeout> | null = null;

function expandHint(): void {
  hintEl.classList.remove('hint--compact');
  hintTextEl.innerHTML = t('hintHtml');
}

function collapseHint(): void {
  hintEl.classList.add('hint--compact');
  hintTextEl.innerHTML = t('hintSmallHtml');
}

hintEl.addEventListener('mouseenter', () => {
  if (hintCollapseTimer) {
    clearTimeout(hintCollapseTimer);
    hintCollapseTimer = null;
  }
  // 已展开则无需动作；正在等待展开则保持。
  if (!hintEl.classList.contains('hint--compact')) return;
  if (hintExpandTimer) return;
  hintExpandTimer = setTimeout(() => {
    hintExpandTimer = null;
    expandHint();
  }, HINT_EXPAND_DELAY_MS);
});

hintEl.addEventListener('mouseleave', () => {
  // 划走时取消待展开：停留不够则根本不展开。
  if (hintExpandTimer) {
    clearTimeout(hintExpandTimer);
    hintExpandTimer = null;
  }
  if (hintCollapseTimer) clearTimeout(hintCollapseTimer);
  // 只有当前是展开状态才需要延迟收起；未展开（被取消了）则什么都不做。
  if (hintEl.classList.contains('hint--compact')) return;
  hintCollapseTimer = setTimeout(collapseHint, HINT_COLLAPSE_DELAY_MS);
});

// ========== 渲染上下文与事件手柄（交给 renderer.js） ==========
const renderCtx = {
  t,
  timeStr,
  flashItem,
  enabledTags: null as Set<string> | null, // Set<tagId> | null（null = 全部可用）；由 applyTagSettings 维护
  // T4 空态区分（2026-11-02）：getter 动态回读 searchQuery——renderHistory 空态分支
  // 需要区分「真空历史」与「无匹配」两种空态（spec S6）
  get searchQuery() { return searchQuery; },
  /**
   * 筛选态空态区分（2026-12-07，spec R9）：类型或标签筛选生效且搜索词为空时，
   * renderHistory 空态分支显示「没有符合筛选的条目」+ 清除筛选按钮（而非「暂无剪贴板历史」）。
   * 搜索词非空时仍走既有 noMatch 分支（perf-opt.dom T4 锁定，不改动）。
   */
  get activeFilter() { return (activeTypeFilter !== 'all' || activeTimeFilter !== 'all' || activePinnedFilter !== 'all' || activeTagFilter !== null || activeTagChips.size > 0) && searchQuery.trim() === ''; },
  // 条目标签点击筛选（2026-12-17）：生效标签全集（筛选条 ∪ chip 多级）供 chip active 态；仅剪贴板视图可点
  get activeTagFilterIds() { return new Set(getActiveTagIds()); },
  get tagChipFilterable() { return activePanel === 'clipboard'; },
  // 面板元素显隐（2026-12-07 小M 拍板）：getter 动态回读 panelUiCfg，renderHistory 分组头分支与
  // buildTagChips 调用点据此生效（renderHistory 原生 ctx 注入口，同 searchQuery/activeFilter 先例）
  get showDateGroups() { return panelUiCfg.showDateGroups; },
  get showTagChips() { return panelUiCfg.showTagChips; },
  // 回收站视图（2026-12-16）：删除按钮改「永久删除」语义 + 显示恢复按钮；备注只读
  get isTrash() { return activePanel === 'trash'; },
  ignoredTodoIds,
};

/** 轻量 toast（2026-11-11 FR5）：置顶位满等即时反馈，2s 自动消失 */
function showToast(msg: string): void {
  const el = document.createElement('div');
  el.className = 'app-toast';
  el.textContent = msg;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 2000);
}

const renderHandlers: RenderHandlers = {
  // R3（2026-11-02）：无匹配空态「清除搜索」快捷操作 → collapseSearch 清词
  // 置顶 toggle（2026-11-11 FR1/FR5）：成功后 refresh 拉新序；满额 toast（FR5）
  onTogglePin: async (item) => {
    const r = await window.clipboardAPI.toggleItemPin(item.id);
    if (!r || r.ok === false) {
      showToast(r && r.error === 'pin-limit' ? '置顶位已满，请先取消部分置顶' : '置顶操作失败');
      return;
    }
    await refresh();
  },
  onClearSearch: () => clearSearchQuery(),
  // 筛选空态「清除筛选」（2026-12-07 spec R9）：清类型 + 标签，不动搜索词
  onClearFilters: () => clearChipFilters(),
  // 条目标签 chip 点击筛选（2026-12-17）：renderer.ts 容器委托派发，多级交集切换
  onFilterByTag: (tagId) => toggleItemTag(tagId),
  // 剪贴板转 Todo（2026-12-01）：自动提示由 renderer.ts 委托派发至此
  onAutoTodo: (item) => openTodoConfirm(item),
  onIgnoreTodo: (item) => {
    ignoredTodoIds.add(item.id);
    renderActiveList(filterHistory(fullHistory));
    showToast('已忽略此条的自动提示，仍可手动转换');
  },
  onToggleTodo: (item) => void onToggleTodoComplete(item),
  onCopy: async (item, el) => {
    const res = await window.clipboardAPI.copyItem(item.id);
    if (res.ok) {
      flashItem(el);
    }
  },
  onSimulateInput: async (item, el) => {
    const res = await window.clipboardAPI.simulateInput(item.id);
    if (res.ok) {
      flashItem(el);
      return;
    }
    console.warn(`[Spike] 模拟输入未执行: ${res.error}`);
  },
  onRemove: async (item) => {
    if (activePanel === 'trash') {
      // 回收站视图：删除 = 永久删除（不可恢复），同窗口浮层二次确认（原生 confirm 在不夺焦面板弹不出）
      void openConfirmDialog({
        title: '永久删除',
        message: '永久删除这条记录？此操作不可恢复。',
        okLabel: '永久删除',
        danger: true,
        onConfirm: () => {
          void window.clipboardAPI.purgeTrash(item.id).then((ok) => {
            showToast(ok ? '已永久删除' : '删除失败');
            if (ok) void loadTrash();
          });
        },
      });
      return;
    }
    await window.clipboardAPI.removeItem(item.id);
    await refresh();
  },
  // 备注编辑（2026-12-16 手边面板，2026-12-17 修）：原生 prompt 在 NOACTIVATE 面板弹不出
  //（点击「不生效」根因），改为同窗口浮层 + focusSearch 临时夺焦
  onEditNote: (item) => { void openNoteDialog(item); },
  // 回收站恢复（2026-12-16）：恢复到剪贴板主历史
  onRestore: async (item) => {
    const ok = await window.clipboardAPI.restoreTrash(item.id);
    showToast(ok ? '已恢复到剪贴板' : '恢复失败');
    if (ok) {
      await refresh();
      void loadTrash();
    }
  },
};

const pad2 = (n: number): string => String(n).padStart(2, '0');

function timeStr(ts: number): string {
  const d = new Date(ts);
  const hms = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  // 非今天的条目带日期：昨天 10 点和今天 10 点不能看着一样（2026-09-03 用户反馈）
  const now = new Date();
  const isToday = d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  return isToday ? hms : `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hms}`;
}

function flashItem(el: HTMLElement): void {
  el.classList.add('flash');
  setTimeout(() => el.classList.remove('flash'), 300);
}

/**
 * 解析日期查询片段（搜索用）。
 * 支持：今天/昨天（含英文 today/yesterday）、YYYY-MM-DD、MM-DD、YYYY。
 * 返回 { key: 'y-mm-dd' } 按自然日过滤，或 { year } 按年过滤，null = 不可识别。
 */
function parseDateQuery(raw: string): DateQuery | null {
  const q = String(raw || '').trim();
  if (!q) return null;
  const now = new Date();
  const dayKey = (y: number, m: number, d: number): string => `${y}-${pad2(m)}-${pad2(d)}`;

  const lower = q.toLowerCase();
  if (q === '今天' || lower === 'today') {
    return { key: dayKey(now.getFullYear(), now.getMonth() + 1, now.getDate()) };
  }
  if (q === '昨天' || lower === 'yesterday') {
    const yd = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    return { key: dayKey(yd.getFullYear(), yd.getMonth() + 1, yd.getDate()) };
  }
  let m = q.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return { key: dayKey(+m[1], +m[2], +m[3]) };
  m = q.match(/^(\d{1,2})-(\d{1,2})$/);
  if (m) return { key: dayKey(now.getFullYear(), +m[1], +m[2]) };
  m = q.match(/^(\d{4})$/);
  if (m) return { year: +m[1] };
  return null;
}

/** 条目入库时间的自然日 key（与 parseDateQuery 返回的 key 同构） */
function itemDayKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/**
 * 类型筛选谓词（2026-12-07）：item.type 缺失时按 'text' 处理，
 * 与 renderer.ts 的 `item.type || 'text'` 同口径。
 * @param {MainHistoryItem} item 待判定条目
 * @returns {boolean} 是否通过当前类型筛选
 */
function matchesTypeFilter(item: MainHistoryItem): boolean {
  if (activeTypeFilter === 'all') return true;
  return (item.type || 'text') === activeTypeFilter;
}

/** 本地零点（本地时区当天 00:00:00.000 的毫秒时间戳；2026-12-07 时间段筛选边界基线） */
function localMidnight(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * 时间段筛选谓词（2026-12-07）：today = 本地零点起；week = 今天零点 - (7-1) 天，
 * 即第 7 天 23:59:59 在内、第 8 天 00:00:00 起在外。timestamp 缺失/非法按 0 处理
 * （任何窗口外，仅 'all' 下显示——防御旧数据，不臆造时间）。
 * @param {MainHistoryItem} item 待判定条目
 * @returns {boolean} 是否通过当前时间段筛选
 */
function matchesTimeFilter(item: MainHistoryItem): boolean {
  if (activeTimeFilter === 'all') return true;
  const ts = typeof item.timestamp === 'number' && Number.isFinite(item.timestamp) ? item.timestamp : 0;
  if (ts <= 0) return false;
  if (activeTimeFilter === 'today') return ts >= localMidnight(Date.now());
  return ts >= localMidnight(Date.now()) - (TIME_FILTER_WEEK_DAYS - 1) * 86400000;
}

/**
 * 置顶筛选谓词（2026-12-07）：'pinned-only' 时只放行 pinned 条目（storage.ts pinned 字段）。
 * @param {MainHistoryItem} item 待判定条目
 * @returns {boolean} 是否通过当前置顶筛选
 */
function matchesPinnedFilter(item: MainHistoryItem): boolean {
  if (activePinnedFilter === 'all') return true;
  return item.pinned === true;
}

/**
 * 标签筛选谓词（2026-12-17 扩展为多级）：筛选条单选 + 条目 chip 多选同时生效，交集语义。
 * 两者皆空恒通过；否则要求条目 tags 包含所有生效标签 id。
 * @param {MainHistoryItem} item 待判定条目
 * @returns {boolean} 是否通过当前标签筛选
 */
function matchesTagFilter(item: MainHistoryItem): boolean {
  if (!activeTagFilter && activeTagChips.size === 0) return true; // 无标签筛选 → 全通过（含无标签条目）
  const tags = Array.isArray(item.tags) ? item.tags : [];
  if (activeTagFilter && !tags.includes(activeTagFilter)) return false;
  for (const id of activeTagChips) {
    if (!tags.includes(id)) return false;
  }
  return true;
}

/** 当前所有生效的标签 id（筛选条单选 ∪ 条目 chip 多选），用于 chip 高亮与徽标 */
function getActiveTagIds(): string[] {
  const ids: string[] = [];
  if (activeTagFilter) ids.push(activeTagFilter);
  for (const id of activeTagChips) if (!ids.includes(id)) ids.push(id);
  return ids;
}

/**
 * 切换条目 chip 的标签筛选（2026-12-17）：同标签再点取消，可叠加多级交集。
 * 语义标签（tagMeta.source='semantic'）的 id 与其它标签同在 item.tags，天然支持。
 */
function toggleItemTag(id: string): void {
  if (!id) return;
  if (activeTagChips.has(id)) activeTagChips.delete(id);
  else activeTagChips.add(id);
  renderTagFilter();
  syncFilterBadge();
  renderActiveList(filterHistory(fullHistory));
  if (headerHoverUi) headerHoverUi.markListRebuilt();
  dockEffect.handleRendered();
  updateStats();
}

/**
 * 按搜索词过滤历史（2026-12-07 自 filterHistory 抽出：置顶区与普通区共用同一套
 * 搜索语义，保证两者口径一致；搜索逻辑逐字保留，仅作用对象参数化）：
 * 1) `date:` 前缀 → 第一个词必须是日期（今天/昨天/YY-MM-DD/YYYY-MM-DD/YYYY），
 *    不是日期 → 无匹配；是日期 → 剩余词继续内容过滤（可组合：date:昨天 评审、
 *    date:今天 10:30 —— 内容不含时附带匹配入库时间串，实现按时间定位）
 * 2) `#tag` 前缀（2026-09-11 标签搜索）→ 按 12 类标签显示名/id 交集过滤，
 *    可与 date: 组合（如 `#验证码 date:昨天`）；未知 #tag → 无匹配
 * 3) 输入整体是日期串（YYYY-MM-DD / MM-DD）→ 自动按日期过滤
 * 4) 其余按内容文本匹配，OR 标签显示名子串（搜「验证码」能出 otp 标签条目），
 *    再 OR 入库时间串
 * 入口处先套用标签筛选（activeTagFilter），再叠加搜索词条件。
 * @param {MainHistoryItem[]} input 待筛选条目（调用方已按置顶/普通分区）
 * @returns {MainHistoryItem[]} 通过筛选的条目（保持输入顺序）
 */
function applyTagAndSearchFilter(input: MainHistoryItem[]): MainHistoryItem[] {
  let list = input.filter(item => matchesTagFilter(item));
  const q = searchQuery.toLowerCase().trim();
  if (!q) return list;

  // #tag 前缀解析（2026-09-11）：与 date: 交集组合（如 `#验证码 date:昨天`）
  const { tagIds, textQ: tagRest, invalid } = parseTagQuery(q);
  if (invalid) return []; // 未知 #tag = 无匹配（2026-12-07：置顶不再豁免，返回空由调用方统一处理）

  let dateCond: DateQuery | null = null;
  let textQ = tagRest;

  if (tagRest.startsWith('date:')) {
    const rest = tagRest.slice(5).trim();
    const firstToken = rest.split(/\s+/)[0] || '';
    const dateParsed = parseDateQuery(firstToken);
    // date: 模式必须日期开头，非日期 = 无匹配（2026-09-03 用户定）
    if (!dateParsed) return [];
    dateCond = dateParsed;
    // 剩余词作为内容过滤（可为空 = 只按日期）
    textQ = rest.slice(firstToken.length).trim();
  } else if (/^(\d{1,2}-\d{1,2}|\d{4}-\d{1,2}-\d{1,2})$/.test(tagRest)) {
    dateCond = parseDateQuery(tagRest);
    textQ = '';
  }

  // 上一个完整自然周，按本地日历运算，跨月及夏令时仍以周一零点为界。
  const previousWeek = /^上周(?:的|\s+)(.+)$/.exec(textQ);
  if (previousWeek) {
    textQ = previousWeek[1].trim();
    const monday = new Date();
    monday.setHours(0, 0, 0, 0);
    const end = monday.setDate(monday.getDate() - (monday.getDay() + 6) % 7);
    const start = monday.setDate(monday.getDate() - 7);
    list = list.filter(item => item.timestamp >= start && item.timestamp < end);
  }

  const scoped = list.filter(item => {
    if (dateCond) {
      if (dateCond.key) {
        if (itemDayKey(item.timestamp) !== dateCond.key) return false;
      } else if (new Date(item.timestamp).getFullYear() !== dateCond.year) {
        return false;
      }
    }
    // #tag 前缀交集（多 tag = 交集，与筛选条语义一致）
    if (tagIds.length > 0) {
      if (!Array.isArray(item.tags)) return false;
      for (const tid of tagIds) {
        if (!item.tags.includes(tid)) return false;
      }
    }
    return true;
  });
  if (!textQ) return scoped;
  const literal = scoped.filter(item => {
    const text = (item.text || item.preview || item.name || '').toLowerCase();
    if (text.includes(textQ)) return true; // 内容命中（OR 第一支）
    // 标签名命中（2026-09-11 标签搜索）：搜「验证码」能出 otp 标签条目，即使正文不含
    if (Array.isArray(item.tags)) {
      for (const tid of item.tags) {
        const display = getTagDisplayName(tid);
        if (display && display.toLowerCase().includes(textQ)) return true;
      }
    }
    // 内容未命中 → 尝试入库时间文本（YYYY-MM-DD HH:MM:SS），支持按时间定位条目
    const d = new Date(item.timestamp);
    const fullTime = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ` +
      `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
    return fullTime.includes(textQ);
  });
  if (!window.clipboardAPI.searchHistory || activePanel !== 'clipboard' ||
      textQ.length < 2 || textQ.length > 512 || scoped.length === literal.length) return literal;

  const exact = new Set(literal);
  const candidates = scoped.filter(item => !exact.has(item));
  const ids = candidates.map(item => item.id);
  const key = JSON.stringify([q, ids]);
  if (semanticRequest?.history !== fullHistory || semanticRequest.key !== key) {
    const request = { history: fullHistory, key, ids: [] as string[] };
    semanticRequest = request;
    const originalQuery = searchQuery;
    void window.clipboardAPI.searchHistory(textQ, ids).then(result => {
      if (request !== semanticRequest || request.history !== fullHistory ||
          originalQuery !== searchQuery || activePanel !== 'clipboard' || !result.ids.length) return;
      request.ids = result.ids;
      renderActiveList(filterHistory(fullHistory));
      updateStats();
    }).catch(() => { /* IPC 不可用时保留关键词结果 */ });
  }
  const byId = new Map(candidates.map(item => [item.id, item]));
  for (const id of semanticRequest.ids) {
    const extra = byId.get(id);
    if (extra) literal.push(extra);
  }
  return literal;
}

/**
 * 历史列表筛选总入口（2026-12-07 重构）：
 * 置顶区与普通区走**同一套筛选谓词**（类型 ∧ 标签 ∧ 搜索词），
 * 通过筛选的置顶条目仍留在置顶区（返回值前段），不降级到普通区。
 *
 * 口径变更说明（小M 2026-12-07 拍板「置顶的条目如果符合筛选就参与」）：
 * 此前置顶条目无条件豁免筛选（2026-11-11 FR7）；现改为符合筛选才显示。
 * 返回顺序保持 [置顶通过者…, 普通通过者…]，renderer.ts 的置顶分区渲染据此不变。
 *
 * @param {MainHistoryItem[]} history 完整历史（未过滤）
 * @returns {MainHistoryItem[]} 通过筛选的条目，置顶在前
 */
function filterHistory(history: MainHistoryItem[]): MainHistoryItem[] {
  // 手动待办（2026-12-07 spec A5）仅待办视图可见：剪贴板列表/筛选/搜索/粘贴一律排除
  const visible = history.filter((item) => item.origin !== 'manual');
  // 五维度交集（2026-12-07 扩展）：类型 ∧ 时间段 ∧ 置顶 ∧ 标签 ∧ 搜索词
  const passing = visible.filter(item =>
    matchesTypeFilter(item) && matchesTimeFilter(item) && matchesPinnedFilter(item));
  if (semanticRequest && (semanticRequest.history !== history || !searchQuery)) semanticRequest = null;
  const matches = applyTagAndSearchFilter(passing);
  const pinned = matches.filter(i => i.pinned);
  const normal = matches.filter(i => !i.pinned);
  return pinned.concat(normal);
}

// TODO（标签自动补全，可选加分项，2026-09-11 暂不实现）：输入框 value 以 # 结尾或
// 正在输入 # 后片段时，浮层列出 12 类标签中文名（TAG_ORDER × t(tagI18nKey(id))），
// Tab/点击填充为 `#<显示名> `。实现位置：searchInput keydown（Tab 拦截）+ 绝对定位
// 浮层元素（须挂 header 内 no-drag 区，点击 mousedown preventDefault 防输入框 blur
// 误收起）。约束：零依赖、innerHTML 全量重建、不改伪 blur/Escape/焦点链路。

/**
 * 更新 header 辅助行统计（2026-09-30：底部 .stats 统计行已移除，
 * 计数唯一展示位收敛为 header #headerMeta）
 */
function updateStats(): void {
  // 手动待办（2026-12-07 spec A5）不计入「共 N 条」：total 与 latest 都只看剪贴板条目
  const clipItems = fullHistory.filter((item) => item.origin !== 'manual');
  const total = clipItems.length;
  // Header 辅助行（方案 A，2026-09-28）：「共 N 条 · 上次复制时间」。
  // 数据源：total = fullHistory.length；rel = history[0].timestamp
  // 相对时间（3 分钟前/2 小时前/昨天）。防御式取用：旧 DOM 桩 harness（new Function
  // 不含 header-hover-ui.js）下 formatRelativeTime 未定义 → 辅助行置空降级。
  // 2026-11-05 统计徽章嵌入后：headerMeta 含内嵌徽章 DOM——textContent 整写会销毁它。
  // meta 文字改写独立内层 span（index.html 同步补 <span id="headerMetaText">）。
  const metaEl = document.getElementById('headerMetaText');
  if (metaEl) {
    const latest = clipItems[0];
    // 筛选态计数（2026-12-07 spec R11 / D-04）：类型或标签筛选生效时显示「已筛出 x / N」。
    // 词条复用既有 statFiltered（此前定义了但零调用）；不新引入计数字段名
    //（tests/header-hover.wiring.dom.test.js I3 守卫：本文件不得出现历史遗留的计数变量名）。无筛选时保持 headerMeta 原格式逐字不变。
    if (hasActiveChipFilter()) {
      const shown = filterHistory(fullHistory).length;
      metaEl.textContent = t('statFiltered', shown, total);
    } else if (latest && typeof formatRelativeTime === 'function') {
      const rel = formatRelativeTime(latest.timestamp, Date.now(), getLang());
      metaEl.textContent = rel ? t('headerMeta', total, rel) : `${total}`;
    } else {
      metaEl.textContent = '';
    }
  }
}

// ========== 统计等级徽章（2026-11-05 spec-统计与等级模块 §3.1） ==========
// 主进程 stats:summary 推送（复制/粘贴埋点驱动）→ HUD 弹窗纯展示。
// footer 常驻徽章 + tab 切换（等级/今日）+ 趋势图。
// DOM 桩 harness 不含 statsFooter 元素 → 全程可选链防御静默降级。
let _lastStatsLevel = 0; // 升级检测锚（首帧 0，首次推送不触发脉冲）
let _ringTarget = 0;     // 环目标 offset（等级 tab 打开动画重触发用）
let _fillPct = 0;        // 进度条目标宽度 %（同上）
let _activeStatsTab = 'level'; // 当前激活 tab（悬停切换护栏：流光只在真实切换时播放）

function applyStatsSummary(s: { level: number; title: string; nextNeed: number; progress: number;
  todayCopy: number; todayPaste: number; streakCurrent: number; streakBest: number; totalCopy?: number; exp?: number;
  last7?: Array<{ key: string; copy: number; paste: number }> }): void {
  // footer 徽章常驻显示（2026-12-07 面板元素配置：showStatsBadge=false 时徽章不显示，
  // 仅徽章自身显隐状态机（stats-show 类）回退，stats 推送/轮询与 headerMeta 计数不受影响）
  const badge = document.getElementById('statsBadge');
  if (badge) {
    if (panelUiCfg.showStatsBadge === false) {
      badge.classList.remove('stats-show');
    } else {
      badge.classList.add('stats-show');
    }
  }

  // 数据绑定（新 DOM 元素 ID）
  // 今日瓦片数值 id（变更时触发瓦片打卡跳动；首推 dataset.previousText=null 不跳）
  const SCS_TICK_IDS = new Set(['shcCopy', 'shcPaste', 'shcStreak', 'shcTotalExp']);
  const setText = (id: string, v: string): void => {
    const el = document.getElementById(id);
    if (!el) return;
    const prev = el.dataset.previousText;
    el.dataset.previousText = v;
    if (el.textContent === v) return; // 同值幂等
    el.textContent = v;
    if (SCS_TICK_IDS.has(id) && prev !== undefined) {
      const tile = el.closest('.scs-tile') as HTMLElement | null;
      if (tile) { tile.classList.remove('scs-tile-tick'); void tile.offsetWidth; tile.classList.add('scs-tile-tick'); }
    }
  };
  setText('statsLv', String(s.level));         // 环心数字
  setText('statsLvNum', String(s.level));      // 等级 tab 环心大数字（此前未绑定，静态 2）
  setText('statsTitle', s.title);               // 称号（footer 徽章）
  setText('statsTitleFull', s.title);           // 称号（等级 tab，此前未绑定）
  // 稀有度体系（2026-11-11 小M：称号趣味化）：徽章 emoji + data-rarity（CSS 按 rarity 着色/闪光）
  const rarity = (s as { rarity?: string }).rarity || 'common';
  const badgeMap: Record<string, string> = { common: '🏅', fine: '🥈', rare: '💠', epic: '🛡️', legend: '💎' };
  const rankEl = document.getElementById('statsRankBadge');
  if (rankEl) {
    rankEl.textContent = badgeMap[rarity] || '🏅';
    rankEl.dataset.rarity = rarity;
  }
  const titleFull = document.getElementById('statsTitleFull');
  if (titleFull) titleFull.dataset.rarity = rarity;
  const titleMini = document.getElementById('statsTitle');
  if (titleMini) titleMini.dataset.rarity = rarity;
  setText('shcCopy', String(s.todayCopy));     // 今日复制
  setText('shcPaste', String(s.todayPaste));   // 今日粘贴
  setText('shcStreak', String(s.streakCurrent)); // 连续天数
  // 断签视觉（2026-11-20）：streak=0 → 瓦片熄灭（is-cold），恢复 → 点灯
  const _streakEl = document.getElementById('shcStreak');
  const _streakTile = _streakEl ? (_streakEl.closest('.scs-tile--streak') as HTMLElement | null) : null;
  if (_streakTile) _streakTile.classList.toggle('is-cold', s.streakCurrent === 0);
  setText('shcTotalExp', String(s.exp ?? s.totalCopy ?? 0)); // 累计经验（summary 键为 exp，此前读 totalCopy 恒 0——顺手修复）
  setText('shcExpLv', (s.exp ?? s.totalCopy ?? 0) + ' exp'); // 等级 tab 经验 chip（新增）
  setText('statsStreakLine', `🔥 连续 ${s.streakCurrent} 天`); // 等级 tab streak chip（此前未绑定，静态文案——顺手修复）
  setText('shcPct', Math.round(s.progress * 100) + '%'); // 进度百分比（新增）

  // 环/进度条目标值存模块变量（开臵动画由 switchStatsTab 重触发）
  _ringTarget = Math.round(75.4 * (1 - s.progress) * 10) / 10;
  _fillPct = Math.round(s.progress * 100);
  const ring = document.getElementById('shcRingFg');
  if (ring) {
    (ring as unknown as SVGCircleElement).style.strokeDashoffset = String(_ringTarget);
  }
  // 进度条（width 0→100%）
  const fill = document.getElementById('shcFill');
  if (fill) fill.style.width = _fillPct + '%';
  // 升级进度文案
  setText('shcNext', s.nextNeed > 0
    ? `距 Lv${s.level + 1} 还差 ${s.nextNeed} 条`
    : '已达最高等级 · 剪贴板传奇');

  // 趋势 tab（2026-11-11）：近 7 日复制/粘贴双色柱（今天在前，HUD 风格）
  const trChart = document.getElementById('trChart');
  if (trChart && Array.isArray(s.last7)) {
    const max = Math.max(1, ...s.last7.map((d) => Math.max(d.copy, d.paste)));
    trChart.innerHTML = '';
    for (const d of s.last7) {
      const col = document.createElement('div');
      col.className = 'tr-col';
      const bars = document.createElement('div');
      bars.className = 'tr-bars';
      const mkBar = (cls: string, v: number, label: string) => {
        const b = document.createElement('div');
        b.className = cls;
        b.style.height = Math.max(2, Math.round((v / max) * 64)) + 'px';
        b.title = `${d.key.slice(5)} · ${label} ${v}`;
        return b;
      };
      bars.appendChild(mkBar('tr-b-copy', d.copy, '复制'));
      bars.appendChild(mkBar('tr-b-paste', d.paste, '粘贴'));
      const day = document.createElement('div');
      day.className = 'tr-day';
      day.textContent = d.key.slice(5);
      col.dataset.day = d.key;
      col.dataset.copy = String(d.copy);
      col.dataset.paste = String(d.paste);
      col.appendChild(bars);
      col.appendChild(day);
      trChart.appendChild(col);
    }
    // 趋势 hover 明细（2026-11-11 FR：hover 显示当日具体数量）
    const tip = document.getElementById('trTip');
    if (tip) {
      tip.textContent = '悬停柱体查看当日明细';
      trChart.addEventListener('mouseover', (e: Event) => {
        const col = (e.target as HTMLElement).closest('.tr-col') as (HTMLElement & { dataset: Record<string, string> }) | null;
        if (col && col.dataset.day) {
          tip.textContent = `${col.dataset.day.slice(5)} · 复制 ${col.dataset.copy} · 粘贴 ${col.dataset.paste}`;
        }
      });
      trChart.addEventListener('mouseleave', () => {
        tip.textContent = '悬停柱体查看当日明细';
      });
    }
  }

  // 升级脉冲 + 小惊喜 toast（2026-11-11 小M：升级来点趣味反馈）
  if (_lastStatsLevel > 0 && s.level > _lastStatsLevel) {
    const lvNum = document.getElementById('statsLv');
    if (lvNum) {
      lvNum.classList.remove('shc-pulse');
      void (lvNum as HTMLElement).offsetWidth;
      lvNum.classList.add('shc-pulse');
    }
    const pool = [
      '🎉 升级！新称号已解锁，快去看看',
      '✨ 剪贴板在你手里发光了',
      '📦 又一批碎片归档完毕，收容基金会向你致敬',
      '🚀 经验条都追不上你的复制速度',
      '🔮 据说每复制 100 次，就有一个 Ctrl 键默默感谢你',
    ];
    showToast(pool[Math.floor(Math.random() * pool.length)] + `（Lv${s.level} · ${s.title}）`);
  }
  _lastStatsLevel = s.level;
}

// tab 切换（事件委托）
function switchStatsTab(name: string): void {
  if (name === _activeStatsTab) return; // 悬停重复触发护栏：流光只在真实切换时播放
  _activeStatsTab = name;
  let activeBtn: HTMLElement | null = null;
  document.querySelectorAll('.scs-tab').forEach(b => {
    const on = (b as HTMLElement).dataset.tab === name;
    b.classList.toggle('scs-active', on);
    if (on) activeBtn = b as HTMLElement;
  });
  document.querySelectorAll('.scs-panel').forEach(p => {
    (p as HTMLElement).style.display =
      (p as HTMLElement).classList.contains('scs-' + name) ? '' : 'none';
  });
  // 流光滑轨滑移到激活 tab（2026-11-11：底部光轨 + 每次切换单次高光扫过）
  // DOM 桩 harness 无 querySelector → getElementById（滑轨 id=scsTabGlider）
  const glider = document.getElementById('scsTabGlider');
  if (glider && activeBtn) {
    glider.style.left = (activeBtn as HTMLElement).offsetLeft + 'px';
    glider.style.width = (activeBtn as HTMLElement).offsetWidth + 'px';
    // 单次流光：随滑移扫一道（替代常驻无限扫）
    glider.classList.remove('scs-shine');
    void glider.offsetWidth;
    glider.classList.add('scs-shine');
  }
  // 等级 tab 打开动画重触发（2026-11-11 个性化）：环充能 + 进度条生长
  if (name === 'level') {
    const ring = document.getElementById('shcRingFg') as SVGCircleElement | null;
    if (ring) {
      ring.style.transition = 'none';
      ring.style.strokeDashoffset = '75.4';
      void ring.getBoundingClientRect();
      requestAnimationFrame(() => {
        ring.style.transition = 'stroke-dashoffset 0.6s cubic-bezier(0.16, 1, 0.3, 1)';
        ring.style.strokeDashoffset = String(_ringTarget);
      });
    }
    const fill = document.getElementById('shcFill');
    if (fill) {
      fill.style.transition = 'none';
      fill.style.width = '0%';
      void fill.getBoundingClientRect();
      requestAnimationFrame(() => {
        fill.style.transition = 'width 0.5s cubic-bezier(0.16, 1, 0.3, 1)';
        fill.style.width = _fillPct + '%';
      });
    }
  }
}

// 绑定 tab 点击事件（statsFooter 内事件委托）
const statsFooterEl = document.getElementById('statsFooter');
if (statsFooterEl) {
  statsFooterEl.addEventListener('click', (e: Event) => {
    const tab = (e.target as HTMLElement).closest('.scs-tab');
    if (tab) switchStatsTab((tab as HTMLElement).dataset.tab || 'level');
  });
  // 打卡跳动自清（2026-11-20）：animationend 移除 scs-tile-tick，重复推送可重放
  statsFooterEl.addEventListener('animationend', (e: Event) => {
    const t = e.target as HTMLElement;
    if (t && t.classList && t.closest) {
      const tile = t.closest('.scs-tile') as HTMLElement | null;
      if (tile && tile.classList.contains('scs-tile-tick')) tile.classList.remove('scs-tile-tick');
    }
  });

  // tab 悬停切换（2026-11-11 小M：免点选，鼠标位置直接切换）+ 初始流光定位
  // DOM 桩 harness 无 querySelector → getElementById + children 索引（id=scsTabs 子元素：[滑轨, 等级, 今日, 趋势]）
  const tabsEl = document.getElementById('scsTabs') as HTMLElement | null;
  if (tabsEl) {
    tabsEl.addEventListener('mouseover', (e: Event) => {
      const tab = (e.target as HTMLElement).closest('.scs-tab') as HTMLElement | null;
      if (tab && tab.dataset.tab && tab.dataset.tab !== _activeStatsTab) {
        switchStatsTab(tab.dataset.tab);
      }
    });
    const gliderInit = document.getElementById('scsTabGlider');
    const firstTab = tabsEl.children[1] as HTMLElement | undefined;
    if (gliderInit && firstTab) {
      gliderInit.style.left = firstTab.offsetLeft + 'px';
      gliderInit.style.width = firstTab.offsetWidth + 'px';
    }
  }
  // 点击徽章 toggle 弹窗（2026-11-05 小M：hover 经过间隙时弹窗消失无法点击）
  const badgeEl = document.getElementById('statsBadge');
  if (badgeEl) {
    badgeEl.addEventListener('click', (e: Event) => {
      // v4.1 修复（2026-11-10 小M：弹窗 tab 无法切换根因）：tab 点击放行到
      // statsFooter 委托——此前 stopPropagation 在 badge 层吞掉事件，
      // switchStatsTab 永不执行，且误 toggle 弹窗开关
      if ((e.target as HTMLElement).closest('.scs-tab')) return;
      e.stopPropagation();
      badgeEl.classList.toggle('stats-click-open');
    });
    // 点击弹窗外关闭
    document.addEventListener('click', (e: Event) => {
      if (!badgeEl.contains(e.target as Node)) {
        badgeEl.classList.remove('stats-click-open');
      }
    });
    // 鼠标离开徽章/弹窗 → 自动关闭（2026-11-11：hover 即开即走）
    badgeEl.addEventListener('mouseleave', () => {
      badgeEl.classList.remove('stats-click-open');
    });
  }
}

// 启动静默推送消费：主进程 did-finish-load 后推一次（面板徽章数据就绪）
if (window.clipboardAPI && typeof (window.clipboardAPI as unknown as { onStatsSummary?: unknown }).onStatsSummary === 'function') {
  (window.clipboardAPI as unknown as { onStatsSummary: (cb: (s: { level: number; title: string; nextNeed: number; progress: number; todayCopy: number; todayPaste: number; streakCurrent: number; streakBest: number; totalCopy?: number }) => void) => void }).onStatsSummary(applyStatsSummary);
}

// ========== 自动打标签：筛选条与设置（2026-09-09） ==========

/**
 * 计算当前启用的标签集合
 * @returns {Set<string>|null} null = 设置未拉取，降级视为全部可用
 */
function computeEnabledTagIds(): Set<string> | null {
  if (!tagSettings) return null;
  if (tagSettings.enabled === false) return new Set();
  const tags: Record<string, boolean> = tagSettings.tags || {};
  const enabled = new Set<string>();
  for (const id of TAG_ORDER) {
    if (tags[id] !== false) enabled.add(id);
  }
  // 自定义规则标签：规则自带开关（不受 tags 表约束）
  for (const rule of tagRulesCache) {
    if (rule.enabled) enabled.add(rule.id);
  }
  return enabled;
}

/**
 * 渲染底部标签筛选条（全量重建 + 容器委托，PROJECT.md 硬性结论）。
 * chip 集 = fullHistory 实际存在标签 ∩ enabled 设置；「全部」恒在；无 chip 时整体 hidden。
 */
function renderTagFilter(): void {
  // 类型分区与标签分区是独立维度（2026-12-07 spec R1）：先渲染类型分区，
  // 保证下方「无可用标签 → 提前 return」的路径不会跳过它（否则浮层重新变空，D-05 回归）。
  // 2026-12-07 维度扩展：时间段/置顶分区同为恒显示的独立分区，一并前置渲染。
  renderTypeFilter();
  renderTimeFilter();
  renderPinnedFilter();
  if (!tagFilterEl) return;
  const present = new Set<string>();
  for (const item of fullHistory) {
    if (Array.isArray(item.tags)) {
      for (const id of item.tags) {
        if (TAG_ORDER.includes(id) || tagRulesCache.some(r => r.id === id)) present.add(id);
      }
    }
  }
  const enabled = computeEnabledTagIds();
  const ids = [
    ...TAG_ORDER.filter(id => present.has(id) && (!enabled || enabled.has(id))),
    ...tagRulesCache.filter(r => present.has(r.id) && r.enabled && (!enabled || enabled.has(r.id))).map(r => r.id),
  ];
  if (ids.length === 0) {
    // R2 过渡（2026-11-02）：hidden 直切改 class 过渡（120ms max-height 收起）
    tagFilterEl.hidden = true;
    tagFilterEl.classList.add('collapsed');
    tagFilterEl.innerHTML = '';
    syncTagSectionHeadHidden(true); // 标签分区标题随之隐藏（类型分区仍在，浮层不为空）
    return;
  }
  tagFilterEl.hidden = false;
  tagFilterEl.classList.remove('collapsed');
  syncTagSectionHeadHidden(false);
  tagFilterEl.innerHTML = ''; // 全量重建
  const mkChip = (id: string | null, label: string): HTMLButtonElement => {
    const chip = document.createElement('button');
    chip.type = 'button';
    const isActive = id ? getActiveTagIds().includes(id) : (activeTagFilter === null && activeTagChips.size === 0);
    chip.className = 'tag-filter-chip' + (isActive ? ' active' : '');
    chip.dataset.tag = id || '';
    chip.textContent = label;
    return chip;
  };
  tagFilterEl.appendChild(mkChip(null, t('filterAll')));
  for (const id of ids) {
    tagFilterEl.appendChild(mkChip(id, getTagDisplayName(id) || t(tagI18nKey(id))));
  }
  // 头部紧凑 B 方案：筛选徽标同步当前筛选态（2026-12-07 抽为 syncFilterBadge：类型 + 标签 + 直达按钮统一同步）
  syncFilterBadge();
}

/**
 * 同步浮层内「标签」分区标题的显隐：标签分区无 chip 时标题一并隐藏，
 * 避免浮层里出现一个下面空着的标题（2026-12-07 类型分区加入后的联动）。
 * @param {boolean} hidden 是否隐藏标签分区标题
 */
function syncTagSectionHeadHidden(hidden: boolean): void {
  const head = document.getElementById('tagFilterHead');
  if (head) head.hidden = hidden;
}

/**
 * 是否有 chip 类筛选生效（类型 ≠ 全部 或 标签非空）。搜索词不计入。
 * @returns {boolean} 类型或标签筛选是否生效
 */
function hasActiveChipFilter(): boolean {
  return activeTypeFilter !== 'all' || activeTimeFilter !== 'all'
    || activePinnedFilter !== 'all' || activeTagFilter !== null || activeTagChips.size > 0;
}

/**
 * 类型筛选显示名（经 i18n）。
 * @param {HistoryTypeFilter} type 类型筛选值
 * @returns {string} 本地化显示名
 */
function typeFilterLabel(type: HistoryTypeFilter): string {
  const entry = TYPE_FILTER_ORDER.find(e => e.type === type);
  return t(entry ? entry.i18nKey : 'typeAll');
}

/** 时间段筛选显示名（经 i18n，2026-12-07）。 */
function timeFilterLabel(range: HistoryTimeFilter): string {
  const entry = TIME_FILTER_ORDER.find(e => e.range === range);
  return t(entry ? entry.i18nKey : 'timeAll');
}

/** 置顶筛选显示名（经 i18n，2026-12-07）。 */
function pinnedFilterLabel(mode: HistoryPinnedFilter): string {
  const entry = PIN_FILTER_ORDER.find(e => e.mode === mode);
  return t(entry ? entry.i18nKey : 'pinAll');
}

/**
 * 统一同步筛选态的外部表现（2026-12-07 spec R3 / R5 / R12；2026-12-07 交互层级修正）：
 * - 筛选徽标：有筛选 → 分段「类型 · 时间 · 置顶 · 标签」；无筛选 → 「筛选」（入口语义，
 *   不再用「全部」——「全部」无法代表时间/置顶维度，语义含糊）
 * - 直达按钮组（图片/文件/置顶）：各自 aria-pressed + active 类，与浮层对应 chip 同态双视图
 * - 徽标与直达按钮任一处都不会单独持有状态，状态源始终是 activeType/Time/Pinned/TagFilter
 */
function syncFilterBadge(): void {
  // 徽标分段（2026-12-07 扩展）：类型 · 时间 · 置顶 · 标签，各段非空才拼入
  const typePart = activeTypeFilter !== 'all' ? typeFilterLabel(activeTypeFilter) : '';
  const timePart = activeTimeFilter !== 'all' ? timeFilterLabel(activeTimeFilter) : '';
  const pinPart = activePinnedFilter !== 'all' ? pinnedFilterLabel(activePinnedFilter) : '';
  // 标签段（2026-12-17 多级）：单选 ∪ 条目 chip 多选，按显示名拼接；全部为空才省略
  const tagPart = getActiveTagIds()
    .map(id => getTagDisplayName(id) || t(tagI18nKey(id)))
    .join(' · ');
  if (filterBadgeEl) {
    filterBadgeEl.textContent = [typePart, timePart, pinPart, tagPart].filter(Boolean).join(' · ') || t('filterEntry');
    if (filterTriggerEl) filterTriggerEl.classList.toggle('has-filter', hasActiveChipFilter());
  }
  // 直达按钮组同步（2026-12-07 交互层级修正）：四个按钮各自与浮层 chip 同态
  // 2026-12-07 调研落地：链接直达的「on」态 = activeTagFilter === 'link'（与浮层「链接」chip 同态）
  const quickSyncs: ReadonlyArray<{ el: HTMLButtonElement | null; on: boolean; titleKey: string }> = [
    { el: typeQuickBtnEl, on: activeTypeFilter === 'image', titleKey: 'quickImage' },
    { el: typeQuickLinkBtnEl, on: activeTagFilter === 'link', titleKey: 'quickLink' },
    { el: typeQuickFileBtnEl, on: activeTypeFilter === 'file', titleKey: 'quickFile' },
    { el: typeQuickPinnedBtnEl, on: activePinnedFilter === 'pinned-only', titleKey: 'quickPinned' },
  ];
  for (const q of quickSyncs) {
    if (!q.el) continue;
    q.el.classList.toggle('active', q.on);
    q.el.setAttribute('aria-pressed', String(q.on));
    q.el.title = t(q.titleKey);
  }
}

/**
 * 渲染类型分区（2026-12-07 spec R1）：全量重建 + 容器委托。
 * chip 恒显示（不依赖历史里是否存在该类型）；容器 #typeFilter 是 #tagFilter 的兄弟，
 * 故既有 tagFilter.children 结构不受影响。
 */
function renderTypeFilter(): void {
  if (!typeFilterEl) return;
  typeFilterEl.innerHTML = ''; // 全量重建
  for (const entry of TYPE_FILTER_ORDER) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'tag-filter-chip' + (activeTypeFilter === entry.type ? ' active' : '');
    chip.dataset.type = entry.type;
    chip.textContent = t(entry.i18nKey);
    chip.setAttribute('aria-pressed', String(activeTypeFilter === entry.type));
    typeFilterEl.appendChild(chip);
  }
}

/**
 * 渲染时间段分区（2026-12-07 维度扩展）：与类型分区同构——全量重建 + 容器委托 +
 * chip 恒显示；容器 #timeFilter 是 #typeFilter 的兄弟，同一套 .tag-filter-chip 视觉。
 */
function renderTimeFilter(): void {
  if (!timeFilterEl) return;
  timeFilterEl.innerHTML = ''; // 全量重建
  for (const entry of TIME_FILTER_ORDER) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'tag-filter-chip' + (activeTimeFilter === entry.range ? ' active' : '');
    chip.dataset.range = entry.range;
    chip.textContent = t(entry.i18nKey);
    chip.setAttribute('aria-pressed', String(activeTimeFilter === entry.range));
    timeFilterEl.appendChild(chip);
  }
}

/**
 * 渲染置顶分区（2026-12-07 维度扩展）：同 renderTimeFilter 同构，data-mode 区分。
 */
function renderPinnedFilter(): void {
  if (!pinFilterEl) return;
  pinFilterEl.innerHTML = ''; // 全量重建
  for (const entry of PIN_FILTER_ORDER) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'tag-filter-chip' + (activePinnedFilter === entry.mode ? ' active' : '');
    chip.dataset.mode = entry.mode;
    chip.textContent = t(entry.i18nKey);
    chip.setAttribute('aria-pressed', String(activePinnedFilter === entry.mode));
    pinFilterEl.appendChild(chip);
  }
}

// ========== 筛选浮层（2026-12-01 头部紧凑 B 方案） ==========
/** 打开/关闭标签筛选浮层；absolute 定位零 layout shift，不抢焦点（不夺焦） */
function setFilterPopover(open: boolean): void {
  filterPopoverOpen = open;
  if (filterPopoverEl) filterPopoverEl.hidden = !open;
  if (filterTriggerEl) filterTriggerEl.setAttribute('aria-expanded', String(open));
}
function closeFilterPopover(): void { setFilterPopover(false); }

/**
 * 应用标签设置（启动拉取 / 托盘变更广播共用入口）：
 * 更新渲染上下文可见集 → 筛选条与列表重渲染；
 * 当前筛选的标签被禁用时自动回到「全部」。
 */
function applyTagSettings(settings: RendererTagSettings | null): void {
  tagSettings = (settings && typeof settings === 'object') ? settings : null;
  const enabled = computeEnabledTagIds();
  renderCtx.enabledTags = enabled;
  if (activeTagFilter && (!enabled || !enabled.has(activeTagFilter))) {
    activeTagFilter = null;
  }
  // 条目 chip 多级筛选（2026-12-17）：被禁用的标签同步撤下，避免不可见筛选残留
  for (const id of Array.from(activeTagChips)) {
    if (!enabled || !enabled.has(id)) activeTagChips.delete(id);
  }
  renderTagFilter();
  rebuildQuickAccessButtons(); // 2026-12-07 调研落地：link 标签停用/恢复后直达按钮组随之重建
  renderActiveList(filterHistory(fullHistory));
  updateStats();
}

/** 启动时拉取一次标签设置（失败降级为全部可用，不阻塞列表） */
async function initTagSettings(): Promise<void> {
  try {
    if (!window.clipboardAPI || typeof window.clipboardAPI.getTagSettings !== 'function') return;
    const s = await window.clipboardAPI.getTagSettings();
    applyTagSettings(s);
  } catch (err) {
    console.warn('[Tags] 读取标签设置失败（按全部可用降级）:', err && (err as Error).message);
  }
}

// ===== 确认卡片（2026-12-01） =====
/** 打开确认卡片：解析原文 → 填充字段 → 展示多行提示 */
function openTodoConfirm(item: MainHistoryItem): void {
  const utils = getTodoUtils();
  if (!utils) return;
  const text = typeof item.text === 'string' ? item.text
    : (typeof item.plainText === 'string' ? item.plainText : '');
  const parsed = utils.parseTodo(text);
  confirmCtx = { item, todo: parsed, lineIndex: 0 };
  confirmTitleInput.value = parsed.title;
  confirmDueClear.dataset.removed = 'false';
  renderConfirmDue();
  renderConfirmMulti(text, utils);
  setConfirmPriority('medium');
  confirmOverlay.hidden = false;
  confirmOpen = true;
  // overlay 打开期间挂起自动隐藏倒计时（沿 welcome/rules overlay 基线机制）
  const w = window as unknown as { __overlayWasActive?: { value: boolean } };
  if (!w.__overlayWasActive) w.__overlayWasActive = { value: false };
  w.__overlayWasActive.value = true;
  if (typeof window.clipboardAPI.setOverlayActive === 'function') window.clipboardAPI.setOverlayActive(true);
  setTimeout(() => confirmTitleInput.focus(), 0);
}

function renderConfirmDue(): void {
  if (!confirmCtx) return;
  const label = confirmCtx.todo.dueLabel;
  if (!label || confirmDueClear.dataset.removed === 'true') {
    confirmDueRow.hidden = true;
    confirmCtx.todo.dueText = '';
    confirmCtx.todo.dueLabel = '';
    delete confirmCtx.todo.dueAt; // （2026-12-03）清除到期时同步移除绝对时间，避免提交陈旧 dueAt
    return; // 勾选框在行内，随行一起隐藏
  }
  confirmDueRow.hidden = false;
  confirmDueChip.textContent = label;
  confirmDueChip.title = confirmCtx.todo.dueText;
  syncConfirmNotify();
}

/** 确认卡片「到时间通知」联动（2026-12-07 spec B3）：每次重新识别时间/切换行选择重置为默认勾选；
 *  时间不可解析（无数值 dueAt，如「13月40日」）→ 置灰不勾选（与表单规则 B1 同口径，不给虚假承诺）。 */
function syncConfirmNotify(): void {
  if (!confirmNotifyCheck || !confirmNotifyPick) return;
  const parseable = typeof confirmCtx?.todo.dueAt === 'number';
  confirmNotifyCheck.disabled = !parseable;
  confirmNotifyCheck.checked = parseable;
  confirmNotifyCheck.title = parseable ? '' : '填写截止时间后可提醒';
  confirmNotifyPick.title = parseable ? '' : '填写截止时间后可提醒';
  confirmNotifyPick.classList.toggle('disabled', !parseable);
  confirmNotifyPick.classList.toggle('checked', parseable);
}

function renderConfirmMulti(text: string, utils: TodoUtilsApi): void {
  const lines = utils.nonEmptyLines(text);
  if (lines.length <= 1) { confirmMultiRow.hidden = true; return; }
  confirmMultiRow.hidden = false;
  confirmMultiText.textContent = `检测到 ${lines.length} 行，本期仅转换第 1 行`;
  confirmLinePicks.innerHTML = '';
  lines.forEach((line, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'todo-line-pick' + (i === 0 ? ' active' : '');
    b.textContent = `第 ${i + 1} 行`;
    b.title = line.slice(0, 60);
    b.addEventListener('click', () => {
      if (!confirmCtx) return;
      confirmCtx.lineIndex = i;
      const utils2 = getTodoUtils();
      const reParsed = utils2 ? utils2.parseTodo(line) : confirmCtx.todo;
      confirmCtx.todo = { ...reParsed, priority: confirmCtx.todo.priority };
      confirmTitleInput.value = reParsed.title;
      confirmDueClear.dataset.removed = 'false';
      renderConfirmDue();
      confirmLinePicks.querySelectorAll('button').forEach((x, j) => x.classList.toggle('active', j === i));
    });
    confirmLinePicks.appendChild(b);
  });
}

function setConfirmPriority(p: 'low' | 'medium' | 'high'): void {
  confirmPriorityPicks.querySelectorAll('button').forEach(b => b.classList.toggle('active', (b as HTMLElement).dataset.priority === p));
  if (confirmCtx) confirmCtx.todo.priority = p;
}

function closeTodoConfirm(): void {
  confirmOverlay.hidden = true;
  confirmOpen = false;
  confirmCtx = null;
  const w = window as unknown as { __overlayWasActive?: { value: boolean } };
  if (w.__overlayWasActive) w.__overlayWasActive.value = false;
  if (typeof window.clipboardAPI.setOverlayActive === 'function') window.clipboardAPI.setOverlayActive(false);
  // 收起后把焦点还给搜索框（与现有交互一致）；DOM 测试 mock 无此方法时静默跳过
  if (typeof window.clipboardAPI.focusSearch === 'function') window.clipboardAPI.focusSearch().catch(() => {});
}

// ===== 备注编辑 / 通用确认浮层（2026-12-17）=====
// 根因：面板常态 WS_EX_NOACTIVATE 不夺焦，原生 window.prompt/confirm 在此弹不出或被吞
//（备注点击「不生效」真机问题）。改为同窗口 overlay + 临时 focusSearch 拿键盘焦点，
// 生命周期对齐 confirmOverlay（overlay-active 挂起自动隐藏 + blurSearch 恢复可聚焦）。
/** overlay-active 统一置位（与 confirmOverlay 同款基线，避免多浮层互相踩值） */
function setDialogOverlayActive(active: boolean): void {
  const w = window as unknown as { __overlayWasActive?: { value: boolean } };
  if (!w.__overlayWasActive) w.__overlayWasActive = { value: false };
  w.__overlayWasActive.value = active;
  if (typeof window.clipboardAPI.setOverlayActive === 'function') window.clipboardAPI.setOverlayActive(active);
}

/** 打开备注浮层：先 focusSearch 拿真实键盘焦点，再聚焦输入框（await 满足不夺焦架构时序） */
async function openNoteDialog(item: MainHistoryItem): Promise<void> {
  noteDialogItemId = item.id;
  noteDialogInput.value = item.note || '';
  noteDialogOverlay.hidden = false;
  setDialogOverlayActive(true);
  try { await window.clipboardAPI.focusSearch(); } catch (_) { /* IPC 异常不阻塞聚焦尝试 */ }
  setTimeout(() => { noteDialogInput.focus(); noteDialogInput.select(); }, 0);
}

function closeNoteDialog(): void {
  noteDialogOverlay.hidden = true;
  noteDialogItemId = null;
  setDialogOverlayActive(false);
  if (typeof window.clipboardAPI.blurSearch === 'function') window.clipboardAPI.blurSearch().catch(() => {});
}

/** 保存备注：空串=清除；就地更新三个数据源并重绘，避免整页 refresh 冲掉视图 */
async function saveNoteDialog(): Promise<void> {
  if (!noteDialogItemId) return;
  const id = noteDialogItemId;
  const next = noteDialogInput.value.trim();
  closeNoteDialog();
  let ok = false;
  try { ok = await window.clipboardAPI.setItemNote(id, next); } catch (_) { ok = false; }
  if (!ok) { showToast('备注保存失败'); return; }
  const apply = (arr: MainHistoryItem[]) => {
    const it = arr.find((h) => h.id === id);
    if (it) { if (next) it.note = next; else delete it.note; }
  };
  apply(fullHistory);
  apply(frequentHistory);
  apply(trashHistory);
  renderActiveList(filterHistory(fullHistory));
  showToast(next ? '备注已保存' : '备注已清除');
}

/** 打开通用确认浮层（回收站永久删除等）：title/message/按钮文案可配，确认走回调 */
async function openConfirmDialog(cfg: {
  title: string;
  message: string;
  okLabel?: string;
  danger?: boolean;
  onConfirm: () => void;
}): Promise<void> {
  confirmDialogAction = cfg.onConfirm;
  confirmDialogTitle.textContent = cfg.title;
  confirmDialogMessage.textContent = cfg.message;
  confirmDialogOk.textContent = cfg.okLabel || '确认';
  confirmDialogOk.classList.toggle('danger', !!cfg.danger);
  confirmDialogOverlay.hidden = false;
  setDialogOverlayActive(true);
  try { await window.clipboardAPI.focusSearch(); } catch (_) { /* 同上 */ }
  setTimeout(() => confirmDialogOk.focus(), 0);
}

function closeConfirmDialog(): void {
  confirmDialogOverlay.hidden = true;
  confirmDialogAction = null;
  setDialogOverlayActive(false);
  if (typeof window.clipboardAPI.blurSearch === 'function') window.clipboardAPI.blurSearch().catch(() => {});
}

// 备注浮层事件绑定（只绑一次）
noteDialogOk.addEventListener('click', () => void saveNoteDialog());
noteDialogCancel.addEventListener('click', closeNoteDialog);
noteDialogClose.addEventListener('click', closeNoteDialog);
noteDialogOverlay.addEventListener('click', (e) => { if (e.target === noteDialogOverlay) closeNoteDialog(); });
noteDialogInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); void saveNoteDialog(); }
  else if (e.key === 'Escape') { e.preventDefault(); closeNoteDialog(); }
});
// 通用确认浮层事件绑定
confirmDialogOk.addEventListener('click', () => {
  const action = confirmDialogAction;
  closeConfirmDialog();
  if (action) action();
});
confirmDialogCancel.addEventListener('click', closeConfirmDialog);
confirmDialogClose.addEventListener('click', closeConfirmDialog);
confirmDialogOverlay.addEventListener('click', (e) => { if (e.target === confirmDialogOverlay) closeConfirmDialog(); });

async function onConfirmTodo(): Promise<void> {
  if (!confirmCtx) return;
  const ctx = confirmCtx;
  ctx.todo.title = confirmTitleInput.value.trim() || ctx.todo.title;
  ctx.todo.sourceLine = ctx.lineIndex;
  // 到时间通知（2026-12-07 spec B3）：有时间且未移除 → 写入勾选态；否则不带 notify 字段
  if (confirmDueRow.hidden || typeof ctx.todo.dueAt !== 'number') delete ctx.todo.notify;
  else ctx.todo.notify = !!(confirmNotifyCheck && confirmNotifyCheck.checked);
  closeTodoConfirm();
  const r = await window.clipboardAPI.setItemTodo(ctx.item.id, ctx.todo);
  if (!r || r.ok === false) {
    showToast(r && r.error ? r.error : '添加待办失败');
    return;
  }
  await refresh();
  highlightTodoId = ctx.item.id;
  if (activePanel === 'todo') renderTodoList();
  showActionToast('已添加待办', '查看待办 →', () => {
    switchPanel('todo');
    renderTodoList();
  });
}

async function onToggleTodoComplete(item: MainHistoryItem): Promise<void> {
  const before = item.todo!.completed;
  const r = await window.clipboardAPI.toggleTodoComplete(item.id);
  if (!r || r.ok === false) { showToast('操作失败'); return; }
  await refresh();
  if (activePanel === 'todo') renderTodoList();
  showActionToast(before ? '已标记为未完成' : '已完成', '撤销', () => void onToggleTodoComplete(item));
}

async function onUndoConvert(item: MainHistoryItem): Promise<void> {
  const savedTodo = item.todo!;
  const r = await window.clipboardAPI.removeItemTodo(item.id);
  if (!r || r.ok === false) { showToast('撤销失败'); return; }
  await refresh();
  if (activePanel === 'todo') renderTodoList();
  showActionToast('已撤销转换', '恢复', async () => {
    await window.clipboardAPI.setItemTodo(item.id, savedTodo);
    await refresh();
    if (activePanel === 'todo') renderTodoList();
  });
}

// ===== 确认卡片事件绑定（只绑一次） =====
confirmCloseBtn.addEventListener('click', closeTodoConfirm);
confirmCancelBtn.addEventListener('click', closeTodoConfirm);
confirmOkBtn.addEventListener('click', () => void onConfirmTodo());
confirmDueClear.addEventListener('click', () => {
  confirmDueClear.dataset.removed = 'true';
  renderConfirmDue();
});
confirmPriorityPicks.addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-priority]');
  if (b) setConfirmPriority(b.dataset.priority as 'low' | 'medium' | 'high');
});
confirmOverlay.addEventListener('click', (e) => { if (e.target === confirmOverlay) closeTodoConfirm(); });
// 胶囊主体：点一下切到下一个视图（循环）；状态点的直达监听在生成时已绑定
viewSwitchEl.addEventListener('click', () => {
  const idx = VIEWS.findIndex(v => v.id === activePanel);
  const next = VIEWS[(idx + 1) % VIEWS.length];
  switchPanel(next.id, 1);
});
confirmTitleInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); void onConfirmTodo(); }
  else if (e.key === 'Escape') { e.preventDefault(); closeTodoConfirm(); }
});
document.addEventListener('keydown', (e) => {
  if (!confirmOpen) return;
  if (e.key === 'Escape') { e.preventDefault(); closeTodoConfirm(); }
  else if (e.key === 'Enter' && document.activeElement !== confirmDueClear && document.activeElement !== confirmCancelBtn) {
    e.preventDefault();
    void onConfirmTodo();
  }
});
// 新浮层 Escape 兜底（2026-12-17）：备注输入框/确认按钮有各自 handler，这里覆盖焦点落在其它子元素时
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!noteDialogOverlay.hidden && noteDialogItemId) { e.preventDefault(); closeNoteDialog(); }
  else if (!confirmDialogOverlay.hidden && confirmDialogAction) { e.preventDefault(); closeConfirmDialog(); }
});

async function refresh(): Promise<void> {
  fullHistory = await window.clipboardAPI.getHistory();
  const shown = filterHistory(fullHistory);
  renderActiveList(shown);
  if (headerHoverUi) headerHoverUi.markListRebuilt(); // 列表重建后的帧内不做 FLIP（只瞬切）
  entryAnim.handleRendered(listEl as unknown as EntryListContainer); // 新条目入场判定（方案 B）
  dockEffect.handleRendered(); // dock 放大状态对齐（新节点无内联 transform）
  renderTagFilter();
  updateStats();
  syncHeaderExpanded(); // 数据刷新后同步辅助行可见态（约束 4 状态联动）
  // 剪贴板转 Todo（2026-12-01）：待办角标实时同步（renderActiveList 已按视图原地重绘，无需再调 renderTodoList）
  const pendingCount = fullHistory.filter(i => i.todo && !i.todo.completed).length;
  todoTabCountEl.textContent = String(pendingCount);
  todoTabCountEl.classList.toggle('zero', pendingCount === 0);
}

// ========== 下拉菜单 ==========

// ========== 搜索（2026-09-10 体验优化：入口上移 header，图标点击展开） ==========

// ========== 搜索（2026-09-10 体验优化：入口上移 header，图标点击展开） ==========
// 主窗口默认 focusable:false（src/main/index.js 零改动）；键盘输入只在 focus-search
// IPC 之后到达渲染层，自动隐藏联动复用 focusSearch / blurSearch / setSearchActive 链路。
//
// 状态机：收起态（输入框 0 宽不可达）⇄ 展开态（输入框 flex 占满 header 中部，
// title/倒计时徽标让位，main.css .header.search-open）。
//
// 收起/清词语义（2026-12-16 收敛）：blur 不收起也不清词（点击条目防夺焦链路依赖）；
// 真正的「退出搜索」只有三条路径——Esc / ✕ 关闭按钮 / 切视图，均 collapseSearch + 清词，
// 收起态必无词，避免「列表被过滤但看不到词」的隐形过滤。不隐藏窗口。
const headerEl = document.getElementById('header')!;
const searchBtn = document.getElementById('searchBtn')!;
// 头部紧凑命令带（2026-12-01 B 方案）：折叠搜索 + 筛选浮层
const cmdRowEl = document.getElementById('cmdRow');
const searchToggleEl = document.getElementById('searchToggle');
const searchCollapseEl = document.getElementById('searchCollapse');
const filterTriggerEl = document.getElementById('filterTrigger');
const filterBadgeEl = document.getElementById('filterBadge');
const filterPopoverEl = document.getElementById('filterPopover');
// 类型快捷筛选（2026-12-07）：类型分区容器 + 命令带图片直达按钮
const typeFilterEl = document.getElementById('typeFilter');
// 时间段/置顶分区容器（2026-12-07 维度扩展）：与 #typeFilter 同为 #tagFilter 的兄弟（filter-popover 内）
const timeFilterEl = document.getElementById('timeFilter');
const pinFilterEl = document.getElementById('pinFilter');
// 直达按钮组（2026-12-07 交互层级修正）：图片/链接/文件/置顶四个语义直达按钮，
// 各自与浮层对应 chip 同态双视图；文本是默认态不设直达，时间是范围筛选留在浮层
// 2026-12-07 调研落地：链接递补直达（复用 link 标签规则筛选），文件/置顶默认不展示（托盘可配）
const typeQuickBtnEl = document.getElementById('typeQuickImage') as HTMLButtonElement | null;
const typeQuickLinkBtnEl = document.getElementById('typeQuickLink') as HTMLButtonElement | null;
const typeQuickFileBtnEl = document.getElementById('typeQuickFile') as HTMLButtonElement | null;
const typeQuickPinnedBtnEl = document.getElementById('typeQuickPinned') as HTMLButtonElement | null;
// 筛选直达项配置（2026-12-07 调研落地）：托盘「界面·筛选直达项」可配；
// 初值即默认值（图片/链接开、文件/置顶关），启动拉取后按配置修正（2026-12-07）
const QUICK_ACCESS_DEFAULT = { image: true, link: true, file: false, pinned: false } as const;
let quickAccessCfg: { image: boolean; link: boolean; file: boolean; pinned: boolean } = { ...QUICK_ACCESS_DEFAULT };
let searchExpanded = false; // 命令带搜索展开态（折叠态隐藏输入框，仅显 ⌕）
// 兼容别名：search-ux.dom.test.js 的 harness 通过 eval 读取 searchOpen 观测展开态。
// 2026-12-01 B 方案后展开态由 searchExpanded 承载，此处保持同步以维持既有回归测试可读。
let searchOpen = false;
let filterPopoverOpen = false;

/** 光标移到输入框末尾（Ctrl+F 语义：已有词仅重新聚焦，不清词） */
function setCursorToEnd(): void {
  const len = searchInput.value.length;
  if (typeof searchInput.setSelectionRange === 'function') {
    try { searchInput.setSelectionRange(len, len); } catch (_) { /* 非可编辑元素等场景忽略 */ }
  }
}

/**
 * 进入展开态。
 * @param {object} [opts]
 * @param {boolean} [opts.focus=true] 是否走 focusSearch IPC + 输入框聚焦；
 *   false = 仅视觉展开（重显自洽规则），绝不抢焦点、不触发 setSearchActive。
 */
/**
 * 展开命令带内搜索（2026-12-01 B 方案）。同一组 DOM 切 class，不新建覆盖层——
 * 因此 header 右侧固定按钮完全不受遮挡（C 方案覆盖式在此失败）。
 * @param focus=false 仅视觉展开（重显自洽），不抢焦点、不触发 setSearchActive。
 */
async function openSearch({ focus = true }: { focus?: boolean } = {}): Promise<void> {
  searchExpanded = true;
  searchOpen = true; // 兼容旧回归测试的可观测别名
  if (cmdRowEl) cmdRowEl.classList.add('search-expanded');
  if (searchToggleEl) searchToggleEl.setAttribute('aria-expanded', 'true');
  if (!focus) return;
  // 先等主进程 setFocusable(true)+focus() 完成，再做 DOM 聚焦（不夺焦架构的时序要求）
  try {
    await window.clipboardAPI.focusSearch();
  } catch (_) { /* IPC 异常不阻塞聚焦尝试 */ }
  searchInput.focus();
  setCursorToEnd();
}

/**
 * 收起搜索（2026-12-01 B 方案）：仅视觉收起 + 恢复自动隐藏倒计时，不清词。
 * 清词由调用方决定（Esc / ✕ 会紧接 clearSearchQuery）。幂等可重入。
 */
function collapseSearch(): void {
  if (!searchExpanded) return;
  searchExpanded = false;
  searchOpen = false; // 兼容旧回归测试的可观测别名
  if (cmdRowEl) cmdRowEl.classList.remove('search-expanded');
  if (searchToggleEl) searchToggleEl.setAttribute('aria-expanded', 'false');
  window.clipboardAPI.blurSearch();
  window.clipboardAPI.setSearchActive(false);
}

/** 清词（Esc 退出 / 点击 ✕ 关闭按钮 / 无匹配空态清除按钮）：恢复未过滤列表 */
function clearSearchQuery(): void {
  if (searchQuery === '' && searchInput.value === '') return;
  searchQuery = '';
  searchInput.value = '';
  // 撤销在途防抖：否则 150ms 后回调用已清空的词再渲染一次（结果正确但冗余）
  if (searchDebounceTimer) { clearTimeout(searchDebounceTimer); searchDebounceTimer = null; }
  refresh(); // 列表回到未过滤态（async，fire-and-forget）
}

/**
 * Esc 优先级（2026-12-01，17:00 调整为「退出即清词」）：
 * ① 筛选浮层 → ② 收起搜索并清空词 → ③ 已收起时清词 → ④ 无动作。
 * IME 组合中（e.isComposing）忽略。输入框与 document 双监听用 defaultPrevented 短路，
 * 保证单次 Esc 只走一步（否则 document 兜底会重复触发清词）。
 */
function handleSearchEscape(e: KeyboardEvent): void {
  if (e.key !== 'Escape' && e.keyCode !== 27) return;
  if (e.isComposing) return;
  if (e.defaultPrevented) return; // 双监听去重：只执行一次
  if (typeof e.preventDefault === 'function') e.preventDefault();

  if (filterPopoverOpen) { closeFilterPopover(); return; }
  if (searchExpanded) {
    collapseSearch();
    clearSearchQuery(); // 退出搜索框即清空输入并恢复未过滤列表
    return;
  }
  clearSearchQuery();
}

// 主窗口默认 focusable:false；点击输入框时按需开启焦点（原链路保留：
// 覆盖重显自洽态下直接点输入框的场景）
searchInput.addEventListener('pointerdown', () => {
  window.clipboardAPI.focusSearch();
});

// 聚焦/输入期间挂起自动隐藏：用户正在打字，鼠标移出不应隐藏面板（18:42）
searchInput.addEventListener('focus', () => {
  window.clipboardAPI.setSearchActive(true);
});

// 失焦：仅解除「输入中」挂起，不清词也不收起（点击条目防夺焦链路依赖 blur 不重建列表）。
// 清词只走三条退出路径：Esc / ✕ 关闭按钮 / 切视图。
searchInput.addEventListener('blur', () => {
  window.clipboardAPI.blurSearch();
  window.clipboardAPI.setSearchActive(false);
});


searchInput.addEventListener('input', () => {
  // 输入回显同步保留在防抖之外（perf-opt.dom.test.js S1 守卫：searchQuery
  // 赋值必须即时，否则输入框与过滤态脱钩）
  searchQuery = searchInput.value;
  semanticRequest = null;
  // 搜索防抖（2026-11-02 性能优化 T1）：每键敲击不触发全量过滤+DOM 重建，
  // 停顿 150ms 后统一执行（setTimeout 系，perf-opt harness 假计时器可测）
  if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
  searchDebounceTimer = setTimeout(() => {
    searchDebounceTimer = null;
    const shown = filterHistory(fullHistory);
    renderActiveList(shown);
    updateStats();
  }, 150);
});

// Esc：输入框持焦时直接接住；document 级兜底覆盖「展开但未持焦」（重显自洽态）。
// 两处都触发时，先到者已把 searchExpanded 置 false，后者幂等短路，单次执行。
searchInput.addEventListener('keydown', handleSearchEscape);

// document 级键盘：
// 1) Esc 兕底（见上，未展开时 handleSearchEscape 内部直接返回，无动作）；
//    lightbox 活跃时（2026-11-30 图片放大）：lightbox.js 的 keydown 拦截器先于本
//    监听注册（脚本加载序 index.html：lightbox.js → main.js），Esc 到达此处前已被
//    stopImmediatePropagation 阻断（红线 6：不联动搜索收起/面板隐藏）；
//    isLightboxActive 判定为冗余兕底（拦截器异常摘除时 Esc 不进搜索链）。
// 2) Ctrl+F 直达搜索——面板持键盘焦点期间生效（不夺焦架构属性：无焦点时按键物理
//    不可达属预期，落到前台应用；不做 globalShortcut，不做唤出自动聚焦）。
//    已有词时仅重新聚焦（光标到末尾），不清词。
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' || e.keyCode === 27) {
    // lightbox 活跃：本监听已先被 lightbox 拦截器 stopImmediatePropagation，
    // 此处 isLightboxActive 判定为幂等兕底（双保险，防拦截器被移除后残留触发）
    const lightboxGate = (window as unknown as { isLightboxActive?: () => boolean });
    if (typeof lightboxGate.isLightboxActive === 'function' && lightboxGate.isLightboxActive()) return;
    handleSearchEscape(e);
  }
  if ((APP_IS_MAC ? e.metaKey : e.ctrlKey) && !e.altKey && !e.shiftKey
    && e.code === 'KeyF' && !e.isComposing) {
    if (typeof e.preventDefault === 'function') e.preventDefault();
    openSearch();
  }
});

// 视图快捷键·主进程通道（2026-12-16 修复）：全局 Ctrl+1/2/3/4 命中后由主进程推送，
// 绕开 WS_EX_NOACTIVATE 面板收不到 keydown 的问题（这是实际生效路径）。
// 渲染层的 keydown 监听（下方）保留为面板持焦时的 Tab 循环兜底；switchPanel 幂等，双触发安全。
if (window.clipboardAPI && typeof window.clipboardAPI.onViewShortcut === 'function') {
  window.clipboardAPI.onViewShortcut(({ index }) => {
    const target = VIEWS[index];
    if (!target) return;
    const cur = VIEWS.findIndex(v => v.id === activePanel);
    switchPanel(target.id, index > cur ? 1 : -1);
  });
}

// 视图快捷键·渲染层兜底（2026-12-16）：Ctrl/⌘+1/2/3/4 直达四视图；Ctrl/⌘+Tab 下一个、+Shift+Tab 上一个。
// 与 Ctrl+F 同口径——面板持键盘焦点期间生效（不夺焦架构：无焦点时按键物理不可达属预期，
// 落到前台应用；不做 globalShortcut，避免与 Alt+V/系统全局热键冲突，且不抢前台按键）。
// 排除：输入框/可编辑区持焦（不打断搜索框 Tab 补全、待办标题输入等）、确认弹窗打开、
// lightbox 活跃、IME 组合态；命中时 preventDefault 阻止浏览器切标签页默认行为。
document.addEventListener('keydown', (e) => {
  if (confirmOpen) return;
  const active = document.activeElement as HTMLElement | null;
  if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA'
      || active.isContentEditable)) return;
  const lg = window as unknown as { isLightboxActive?: () => boolean };
  if (typeof lg.isLightboxActive === 'function' && lg.isLightboxActive()) return;
  if (e.isComposing) return;
  const mod = APP_IS_MAC ? e.metaKey : e.ctrlKey;
  if (!mod || e.altKey) return;

  const key = e.code || e.key; // 桩环境可能只给 key（'1'），真实环境给 code（'Digit1'）
  const digit = /^(?:Digit|Numpad)?([1-9])$/.exec(key);
  if (digit) {
    const idx = Number(digit[1]) - 1;
    if (idx < VIEWS.length && e.shiftKey) return; // Shift+数字留给系统，不在快捷键语义内
    if (idx < VIEWS.length) {
      if (typeof e.preventDefault === 'function') e.preventDefault();
      const target = VIEWS[idx];
      const cur = VIEWS.findIndex(v => v.id === activePanel);
      switchPanel(target.id, idx > cur ? 1 : -1);
      return;
    }
  }
  if (key === 'Tab') {
    if (typeof e.preventDefault === 'function') e.preventDefault();
    const cur = VIEWS.findIndex(v => v.id === activePanel);
    const step = e.shiftKey ? -1 : 1;
    const next = VIEWS[(cur + step + VIEWS.length) % VIEWS.length];
    switchPanel(next.id, step as 1 | -1);
  }
});

// 搜索图标：pointerdown 阻止默认聚焦转移（避免输入框 blur 先行收起、click 再展开
// 的竞态）；click 仍是聚焦入口（展开态内的小图标，等价于搜索框点击）。
searchBtn.addEventListener('pointerdown', (e) => {
  e.preventDefault();
});
searchBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  openSearch();
});

// 折叠态 ⌕ 按钮（2026-12-01 B 方案）：点击原地展开搜索并聚焦
if (searchToggleEl) {
  searchToggleEl.addEventListener('pointerdown', (e) => e.preventDefault());
  searchToggleEl.addEventListener('click', (e) => {
    e.stopPropagation();
    openSearch();
  });
}
// 展开态 ✕ 关闭按钮：收起并清空词，恢复未过滤列表（同 Esc 退出语义）
if (searchCollapseEl) {
  searchCollapseEl.addEventListener('pointerdown', (e) => e.preventDefault());
  searchCollapseEl.addEventListener('click', (e) => {
    e.stopPropagation();
    collapseSearch();
    clearSearchQuery(); // 点击关闭即清空输入并恢复未过滤列表
  });
}

// 筛选触发器（2026-12-01 B 方案）：toggle 浮层；pointerdown 防默认聚焦转移（不夺焦）
if (filterTriggerEl) {
  filterTriggerEl.addEventListener('pointerdown', (e) => e.preventDefault());
  filterTriggerEl.addEventListener('click', (e) => {
    e.stopPropagation();
    setFilterPopover(!filterPopoverOpen);
  });
}

// 类型快捷筛选（2026-12-07 spec R2；2026-12-07 交互层级修正扩为三按钮组）：
// 命令带直达按钮——点一次筛中、再点取消回「全部」（与浮层 chip 行为一致）。
// pointerdown preventDefault 同筛选触发器（避免焦点转移触发搜索框 blur 收起链路）。
function bindTypeQuickBtn(btn: HTMLButtonElement | null, toggle: () => void): void {
  if (!btn) return;
  btn.addEventListener('pointerdown', (e) => e.preventDefault());
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggle();
  });
}
bindTypeQuickBtn(typeQuickBtnEl, () => setTypeFilter(activeTypeFilter === 'image' ? 'all' : 'image'));
// 链接直达（2026-12-07 调研落地）：复用 link 标签规则筛选（与浮层「链接」chip 同态双视图），
// 再点取消回「全部」；与图片/文件直达同态：点一次筛中、再点取消
bindTypeQuickBtn(typeQuickLinkBtnEl, () => {
  activeTagFilter = (activeTagFilter === 'link') ? null : 'link';
  renderTagFilter();
  syncFilterBadge();
  renderActiveList(filterHistory(fullHistory));
  if (headerHoverUi) headerHoverUi.markListRebuilt(); // 列表重建后的帧内不做 FLIP（只瞬切）
  dockEffect.handleRendered();
  updateStats();
});
bindTypeQuickBtn(typeQuickFileBtnEl, () => setTypeFilter(activeTypeFilter === 'file' ? 'all' : 'file'));
bindTypeQuickBtn(typeQuickPinnedBtnEl, () => setPinnedFilter(activePinnedFilter === 'pinned-only' ? 'all' : 'pinned-only'));

/**
 * 按配置重建直达按钮组（2026-12-07 调研落地）：配置关的按钮不渲染（display:none）。
 * 链接按钮额外受标签可用性门控：link 标签被停用或总开关关闭时不渲染（与浮层 chip 口径一致）。
 * 正在激活的筛选若对应按钮被撤下，同步清空该筛选并刷新列表（配置广播路径）。
 */
function rebuildQuickAccessButtons(): void {
  const enabled = computeEnabledTagIds(); // null = 标签设置未拉取，降级视为可用
  const linkAvailable = enabled === null ? true : enabled.has('link');
  const buttons: ReadonlyArray<{ el: HTMLButtonElement | null; show: boolean }> = [
    { el: typeQuickBtnEl, show: quickAccessCfg.image === true },
    { el: typeQuickLinkBtnEl, show: quickAccessCfg.link === true && linkAvailable },
    { el: typeQuickFileBtnEl, show: quickAccessCfg.file === true },
    { el: typeQuickPinnedBtnEl, show: quickAccessCfg.pinned === true },
  ];
  for (const b of buttons) {
    if (!b.el) continue;
    b.el.style.display = b.show ? '' : 'none';
  }
  // 被撤按钮的激活筛选清理（2026-12-07）：配置广播实时重建时不留「看不见的筛选」
  if (activeTypeFilter === 'image' && quickAccessCfg.image !== true) setTypeFilter('all');
  if (activeTypeFilter === 'file' && quickAccessCfg.file !== true) setTypeFilter('all');
  if (activePinnedFilter === 'pinned-only' && quickAccessCfg.pinned !== true) setPinnedFilter('all');
  if (activeTagFilter === 'link' && (quickAccessCfg.link !== true || !linkAvailable)) {
    activeTagFilter = null;
    activeTagChips.delete('link'); // 多级 chip 筛选同口径撤下
    renderTagFilter();
    syncFilterBadge();
    renderActiveList(filterHistory(fullHistory));
    if (headerHoverUi) headerHoverUi.markListRebuilt();
    dockEffect.handleRendered();
    updateStats();
  }
}

/**
 * 应用筛选直达项配置（2026-12-07 调研落地）：启动拉取 / 托盘广播共用入口；
 * 防御性归一（非法/缺省回落默认：图片/链接开、文件/置顶关）后重建按钮组。
 */
function applyQuickAccessConfig(cfg: { image?: boolean; link?: boolean; file?: boolean; pinned?: boolean } | null): void {
  const src = (cfg && typeof cfg === 'object') ? cfg : null;
  quickAccessCfg = {
    image: (src ? src.image : undefined) !== false,
    link: (src ? src.link : undefined) !== false,
    file: (src ? src.file : undefined) === true,
    pinned: (src ? src.pinned : undefined) === true,
  };
  rebuildQuickAccessButtons();
}

// 启动即按默认值收敛按钮组（防 HTML 预置四按钮闪现），配置拉取后再修正（2026-12-07）
rebuildQuickAccessButtons();

/**
 * 清除全部 chip 类筛选（2026-12-07 spec R9）：清类型与标签，**不动搜索词**。
 * 供筛选空态的「清除筛选」按钮回调（renderCtx → handlers.onClearFilters）。
 */
function clearChipFilters(): void {
  activeTypeFilter = 'all';
  activeTimeFilter = 'all'; // 2026-12-07 维度扩展：清除筛选覆盖时间段/置顶
  activePinnedFilter = 'all';
  activeTagFilter = null;
  activeTagChips.clear(); // 2026-12-17 多级 chip 筛选一并清除
  renderTagFilter();
  renderTimeFilter();
  renderPinnedFilter();
  renderActiveList(filterHistory(fullHistory));
  if (headerHoverUi) headerHoverUi.markListRebuilt();
  dockEffect.handleRendered();
  updateStats();
}

/**
 * 设置类型筛选并刷新列表（2026-12-07 spec R4）：
 * 与标签、搜索为独立维度（交集），不清除标签筛选。
 * @param {HistoryTypeFilter} type 目标类型；'all' = 取消类型筛选
 */
function setTypeFilter(type: HistoryTypeFilter): void {
  activeTypeFilter = type;
  renderTypeFilter();
  syncFilterBadge();
  renderActiveList(filterHistory(fullHistory));
  if (headerHoverUi) headerHoverUi.markListRebuilt(); // 列表重建后的帧内不做 FLIP（只瞬切）
  dockEffect.handleRendered(); // 状态对齐
  updateStats();
}

/**
 * 设置时间段筛选并刷新列表（2026-12-07 维度扩展）：与类型/标签/搜索为独立维度
 * （交集），不清除其它筛选。
 * @param {HistoryTimeFilter} range 目标时段；'all' = 取消时间段筛选
 */
function setTimeFilter(range: HistoryTimeFilter): void {
  activeTimeFilter = range;
  renderTimeFilter();
  syncFilterBadge();
  renderActiveList(filterHistory(fullHistory));
  if (headerHoverUi) headerHoverUi.markListRebuilt();
  dockEffect.handleRendered();
  updateStats();
}

/**
 * 设置置顶筛选并刷新列表（2026-12-07 维度扩展）：独立维度语义同 setTimeFilter。
 * @param {HistoryPinnedFilter} mode 目标模式；'all' = 取消置顶筛选
 */
function setPinnedFilter(mode: HistoryPinnedFilter): void {
  activePinnedFilter = mode;
  renderPinnedFilter();
  syncFilterBadge();
  renderActiveList(filterHistory(fullHistory));
  if (headerHoverUi) headerHoverUi.markListRebuilt();
  dockEffect.handleRendered();
  updateStats();
}
// 点击浮层外关闭（capture 阶段，先于列表条目的点击处理器；浮层内点击不关）
document.addEventListener('pointerdown', (e) => {
  if (!filterPopoverOpen) return;
  const target = e.target as Node | null;
  if (filterPopoverEl && target && filterPopoverEl.contains(target)) return;
  if (filterTriggerEl && target && filterTriggerEl.contains(target)) return;
  closeFilterPopover();
}, true);

// 面板按下 → 按需启用键盘焦点（2026-12-01 双击夺焦修复）：
// 列表区域是双击粘贴的手势区，第一次点击就把 Windows 前台抢成面板 → 目标窗口
// （WorkBuddy 输入框）失焦，第二次点击的 Ctrl+V 注入落空。主面板常态
// WS_EX_NOACTIVATE，这里对列表点击直接跳过 focusSearch，前台始终留在目标窗口。
// 其它区域（header/按钮/非列表空白）点击仍走 focusSearch：临时移除 NOACTIVATE
// 并聚焦渲染层，保留 Ctrl+F / 输入法可达（历史 BUG1 的修复意图不丢）。
document.addEventListener('pointerdown', (e) => {
  const target = e.target as Node | null;
  if (target && listEl.contains(target)) return;
  window.clipboardAPI.focusSearch();
});

// 常驻搜索（2026-10-30 UI v3）：点击外部不再收起（旧 click-outside 收起监听移除）


// 实机 BUG（2026-09-17）：搜索结果条目无法点击展开/复制，点击后搜索框关闭。
// 根因：点击条目 mousedown → 输入框 blur → collapseSearch 同步 refresh() 全量
// 重建列表 → mouseup 时原按钮已销毁 → click 不再派发到条目处理器
//（复制/展开/双击全部失效）。修复：列表内 mousedown 阻止默认聚焦转移
// （与 searchBtn pointerdown preventDefault 同款模式，blur 根本不发生），
// 收起由上方 click-outside 处理器在条目处理器之后执行（冒泡时序天然正确）。
listEl.addEventListener('mousedown', (e) => {
  // 行内编辑表单放行（2026-12-02 待办支持编辑）：输入框需要原生光标/文本选择，
  // 不能被夺焦遮蔽 preventDefault 拦截；其余区域维持防 blur 原行为
  const mdTarget = e.target as HTMLElement | null;
  if (mdTarget && mdTarget.closest && mdTarget.closest('.todo-edit-form')) return;
  e.preventDefault();
});

// ========== 标签筛选条：容器委托点击（全量重建不丢监听） ==========
// 同 chip 再点取消回全部；条目上的 tag-chip 点击见 renderer.ts 的 data-tag-filter 委托。
// 点「全部」清空所有标签维度（含条目 chip 多级），保持标签筛选态自洽。
// 类型分区：容器委托点击（2026-12-07 spec R2）。与标签分区同一套 chip 视觉，
// 以 data-type 区分；再点同一 chip 取消回「全部」。
if (typeFilterEl) {
  typeFilterEl.addEventListener('click', (e) => {
    const target = e.target as HTMLElement | null;
    const chip = target && target.closest ? target.closest<HTMLElement>('.tag-filter-chip') : null;
    if (!chip || !typeFilterEl.contains(chip)) return;
    const picked = chip.dataset.type as HistoryTypeFilter | undefined;
    if (!picked) return;
    setTypeFilter((picked !== 'all' && activeTypeFilter === picked) ? 'all' : picked);
  });
}

// 时间段分区：容器委托点击（2026-12-07 维度扩展）。data-range 区分；再点同 chip 取消回「全部」。
if (timeFilterEl) {
  timeFilterEl.addEventListener('click', (e) => {
    const target = e.target as HTMLElement | null;
    const chip = target && target.closest ? target.closest<HTMLElement>('.tag-filter-chip') : null;
    if (!chip || !timeFilterEl.contains(chip)) return;
    const picked = chip.dataset.range as HistoryTimeFilter | undefined;
    if (!picked) return;
    setTimeFilter((picked !== 'all' && activeTimeFilter === picked) ? 'all' : picked);
  });
}

// 置顶分区：容器委托点击（2026-12-07 维度扩展）。data-mode 区分；语义同时间段分区。
if (pinFilterEl) {
  pinFilterEl.addEventListener('click', (e) => {
    const target = e.target as HTMLElement | null;
    const chip = target && target.closest ? target.closest<HTMLElement>('.tag-filter-chip') : null;
    if (!chip || !pinFilterEl.contains(chip)) return;
    const picked = chip.dataset.mode as HistoryPinnedFilter | undefined;
    if (!picked) return;
    setPinnedFilter((picked !== 'all' && activePinnedFilter === picked) ? 'all' : picked);
  });
}

tagFilterEl!.addEventListener('click', (e) => {
  const target = e.target as HTMLElement | null;
  const chip = target && target.closest ? target.closest<HTMLElement>('.tag-filter-chip') : null;
  if (!chip || !tagFilterEl!.contains(chip)) return;
  const id = chip.dataset.tag || null;
  activeTagFilter = (id && activeTagFilter !== id) ? id : null;
  if (!id) activeTagChips.clear(); // 点「全部」= 清空所有标签筛选
  renderTagFilter();
  renderActiveList(filterHistory(fullHistory));
  if (headerHoverUi) headerHoverUi.markListRebuilt(); // 列表重建后的帧内不做 FLIP（只瞬切）
  dockEffect.handleRendered(); // chip 重建后 dock 状态对齐
  updateStats();
});

// ========== 筛选态重置（visibilitychange，零新 IPC） ==========
// 窗口 hide()/show() 触发 Chromium 页面可见性事件：重新可见时清空标签筛选态
// 并重渲染（边缘唤出短交互不保留筛选，PRD）。
// ⚠ Windows 实机验证点；若不触发，fallback = 主进程 show 路径推 window-shown IPC。
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  // 重显自洽（2026-09-10 拍板 #2 配套规则）：搜索词非空 → 搜索框自动视觉展开
  // 但不抢焦点（不调 focusSearch、不触发 setSearchActive），保证
  // 「列表过滤态与搜索框可见性」强一致；窗口隐藏不是收起路径，词保留。
  if (searchQuery.trim() !== '') {
    openSearch({ focus: false });
  }
  const had = activeTagFilter !== null || activeTagChips.size > 0 || activeTypeFilter !== 'all'
    || activeTimeFilter !== 'all' || activePinnedFilter !== 'all';
  activeTagFilter = null;
  activeTagChips.clear(); // 2026-12-17 多级 chip 筛选同生命周期重置
  activeTypeFilter = 'all'; // 类型筛选与标签同生命周期：窗口重显时重置（spec Q3 现状）
  activeTimeFilter = 'all'; // 时间段/置顶筛选同生命周期：窗口重显时重置（2026-12-07 维度扩展）
  activePinnedFilter = 'all';
  renderTagFilter();
  if (had) {
    renderActiveList(filterHistory(fullHistory));
    dockEffect.handleRendered(); // 筛选重置重建后 dock 状态对齐
    updateStats();
  }
});

// 贴边态补播监听（方案 B，独立监听器，注册在上方筛选重置之后）：
// 收起期间到达的新条目在展开后补播一次入场。排在筛选重置之后，保证标签筛选
// 重渲染后的顶部卡片可被命中；无待办时幂等零动作；未命中则留给后续渲染 tick 兑底。
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  entryAnim.playPending(listEl as unknown as EntryListContainer);
});

// ========== 返回顶部（2026-10-13 UI 重设计 v2）：单钮 + 环形进度 ==========
// 复用 pinBtn 倒计时环隐喻（方案 B）：滚动越深环越满（stroke-dashoffset 递减），
// 点击回顶。监听挂在 listEl 上（renderHistory 只重建 innerHTML，容器本身不重建，
// 监听不丢）。阈值 120px：列表 barely 滚动时不出现，避免和条目操作区视觉拥挤。
const BACK_TOP_THRESHOLD = 120;
const BTT_RING_CIRCUMFERENCE = 100.53; // 2π×16，与 index.html 进度圆 dasharray 一致

function bttUpdate(): void {
  const max = listEl.scrollHeight - listEl.clientHeight;
  const ratio = max > 0 ? Math.min(1, Math.max(0, listEl.scrollTop / max)) : 0;
  backTopBtn.classList.toggle('visible', listEl.scrollTop > BACK_TOP_THRESHOLD);
  bttRingFill.style.strokeDashoffset = String(BTT_RING_CIRCUMFERENCE * (1 - ratio));
}

listEl.addEventListener('scroll', () => {
  bttUpdate();
  // 分页自动加载（R1）：滚到距底 120px 且存在哨兵时追加下一批（renderer.ts 导出钩子）
  const nearBottom = listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight < 120;
  const sentinel = listEl.querySelector<HTMLElement>('[data-load-more]');
  // （2026-12-02）首切必现修复·触发端守卫：自动加载是剪贴板视图专属行为，须同时满足
  // ① activePanel==='clipboard'（待办等非剪贴板视图不消费剪贴板分页游标）；
  // ② 哨兵不在转场 ghost 快照内（.view-ghost 是旧视图快照，代点=按旧剪贴板数据整页重绘）。
  // 首切时序：剪贴板列表被下滑过（scrollTop>0）→ 切待办清空 innerHTML → scrollTop 钳制
  // 异步派发 scroll 事件，恰落在 ghost 存活窗内且 nearBottom 恒真（待办列表矮）→ 守卫缺
  // 任何一条都会复现「切到待办被剪贴板覆盖」。
  if (nearBottom && sentinel && activePanel === 'clipboard' && !sentinel.closest('.view-ghost')) {
    sentinel.click(); // 复用「加载更多」委托路径（renderer.ts 内 pageRendered 累加）
  }
}, { passive: true });

// 列表内容重建（历史更新/搜索/标签筛选）改变 scrollHeight → 重算环进度；
// MutationObserver 在测试桩不存在 → typeof 防御静默跳过（scroll 链路兑底）
if (typeof MutationObserver === 'function') {
  let bttRoTimer: ReturnType<typeof setTimeout> | null = null;
  new MutationObserver(() => {
    if (bttRoTimer) clearTimeout(bttRoTimer);
    bttRoTimer = setTimeout(bttUpdate, 100);
  }).observe(listEl, { childList: true, subtree: false });
}

// 回顶：smooth 滚动期间 scroll 事件链自动刷新进度环
backTopBtn.addEventListener('click', () => {
  listEl.scrollTo({ top: 0, behavior: 'smooth' });
});

bttUpdate(); // 初始态：空列表/未滚动 → 钮隐藏、环 0%

// ========== 窗口固定 ==========
async function togglePin(): Promise<void> {
  isPinned = !isPinned;
  updatePinUI();
  await window.clipboardAPI.setPinned(isPinned);
  if (!isPinned) {
    // BUG1（2026-09-11 实机）兑底：解锁 = 恢复自动隐藏语义，主动清一次「搜索中」
    // 挂起标志（防主进程侧 _searchActive 因历史交互误闩后无人解除，
    // 解锁后倒计时永不启动）。若搜索框仍真实持焦，下一个 focus 事件会重新挂起。
    window.clipboardAPI.setSearchActive(false);
  }
}

function updatePinUI(): void {
  if (isPinned) {
    pinBtn.classList.add('pinned');
    pinBtn.setAttribute('aria-pressed', 'true');
    pinBtn.title = getLang() === 'zh-CN' ? '已固定 · 点击取消（恢复自动隐藏）' : 'Pinned · click to unpin (resume auto-hide)';
    hideCountdown();
    if (countdownInterval) {
      clearInterval(countdownInterval);
      countdownInterval = null;
    }
  } else {
    pinBtn.classList.remove('pinned');
    pinBtn.setAttribute('aria-pressed', 'false');
    pinBtn.title = getLang() === 'zh-CN' ? '未固定 · 点击固定（保持显示）' : 'Not pinned · click to pin (keep visible)';
  }
}

pinBtn.addEventListener('click', togglePin);

window.clipboardAPI.onHistoryUpdated((history) => {
  fullHistory = history;
  const shown = filterHistory(fullHistory);
  renderActiveList(shown);
  if (headerHoverUi) headerHoverUi.markListRebuilt(); // 列表重建后的帧内不做 FLIP（只瞬切）
  entryAnim.handleRendered(listEl as unknown as EntryListContainer); // 轮询 tick 新条目入场判定（600ms 轮询链路）
  dockEffect.handleRendered(); // dock 放大状态对齐（innerHTML 重建后）
  renderTagFilter();
  updateStats();
  // 手边视图（2026-12-17 方案 B）：新复制条目即时反映到习惯榜（近因加权把刚复制的托上来）
  scheduleFrequentRefresh();
});

// 提醒窗「查看」（2026-12-07 spec C6）：主进程 todo:focus → 切待办视图 + 高亮该行；
// 顺带退出编辑/新建态（避免高亮行被表单顶替）。旧主进程无此推送时静默降级（运行时守卫兼容旧桩）。
if (window.clipboardAPI && typeof window.clipboardAPI.onTodoFocus === 'function') {
  window.clipboardAPI.onTodoFocus((id) => {
    highlightTodoId = id;
    editingTodoId = null;
    creatingTodo = false;
    if (activePanel !== 'todo') switchPanel('todo'); // 内部触发 renderTodoList
    else renderTodoList();
    // 高亮行可能不在视口（列表较长）：滚到可见，「查看」语义才完整；桩无此方法时跳过
    const target = listEl.querySelector('.todo-row.highlight') as HTMLElement | null;
    if (target && typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'nearest' });
  });
}

// ========== 倒计时显示（方案 B：环形入固定按钮，2026-09-10） ==========
// 倒计时徽标已从 header-actions 移除（空洞根治）；倒计时改由 pinBtn 三态表达：
// .cd-running（环形进度 + 环心秒数）/ 静止（空心 icon，现状）/.pinned（实心紫+光晕，现状）。
// 主进程协议零改动：仍消费 countdown-update（isCountingDown/remainingMs）。
const pinRingProgress = document.getElementById('pinRingProgress');
const pinCdNum = document.getElementById('pinCdNum')!;
const PIN_RING_CIRCUMFERENCE = 75.4; // 2π×12，与 index.html 进度圆 dasharray 保持一致
let countdownTotalMs = 0; // 本次倒计时总时长（首拍记录，续期取 max；静止/固定时清零）

function handleCountdownUpdate(data: RendererCountdownState): void {
  const isCountingDown = data.isCountingDown;
  const remaining = data.remainingMs;

  if (isCountingDown && remaining !== null && remaining > 0) {
    // 环形比例基准：倒计时启动（或续期延长）时记录总时长，max 兜底保持比例不越界
    countdownTotalMs = Math.max(countdownTotalMs, remaining);
    updateCountdownDisplay(remaining);

    if (!countdownInterval) {
      countdownInterval = setInterval(async () => {
        const info = await window.clipboardAPI.getCountdown();
        if (!info.isCountingDown || info.remainingMs === null) {
          hideCountdown();
          // 回调内不保留外层 !countdownInterval 窄化；运行时本回调仅在已赋值后触发
          clearInterval(countdownInterval!);
          countdownInterval = null;
          return;
        }
        updateCountdownDisplay(info.remainingMs);
      }, 200);
    }
  } else {
    hideCountdown();
    if (countdownInterval) {
      clearInterval(countdownInterval);
      countdownInterval = null;
    }
  }
}

function updateCountdownDisplay(remainingMs: number): void {
  const secs = Math.max(0, Math.ceil(remainingMs / 1000));
  pinCdNum.textContent = String(secs); // 环心秒数
  // 环形进度：dashoffset = 周长 × (1 − 剩余比例)，从 12 点顺时针消退（rotate(-90) 固化在 SVG 属性）
  if (pinRingProgress && countdownTotalMs > 0) {
    const ratio = Math.min(1, Math.max(0, remainingMs / countdownTotalMs));
    pinRingProgress.style.strokeDashoffset = (PIN_RING_CIRCUMFERENCE * (1 - ratio)).toFixed(2);
  }
  // 三态 + 紧迫感分级：≤10s .cd-warn；≤5s .cd-urgent（隐含 warn，CSS 里只改脉冲时长）
  pinBtn.classList.add('cd-running');
  pinBtn.classList.toggle('cd-warn', secs <= 10);
  pinBtn.classList.toggle('cd-urgent', secs <= 5);
}

function hideCountdown(): void {
  // 回到静止/已固定图标态：清理环形三态类并复位进度环
  pinBtn.classList.remove('cd-running', 'cd-warn', 'cd-urgent');
  countdownTotalMs = 0;
  if (pinRingProgress) pinRingProgress.style.strokeDashoffset = '0';
}

window.clipboardAPI.onCountdownUpdate(handleCountdownUpdate);

// ========== 鼠标进入/离开上报（用于自动隐藏） ==========
// 快速划过 hintEl 时倒计时徽章闪现的修复在主进程：
// EdgeDetector.onMouseLeaveDebounced() 对 mouse-leave 加 120ms 防抖，
// 轮询纠偏（isOverPanel=true）或 mouse-enter 都会取消待执行的倒计时。
// 注：mouseenter/mouseleave 本身不冒泡，无需 stopPropagation。
const appEl = document.getElementById('app')!;
appEl.addEventListener('mouseenter', () => {
  window.clipboardAPI.mouseEnter();
});
appEl.addEventListener('mouseleave', () => {
  window.clipboardAPI.mouseLeave();
});

// ========== 命中偏移诊断（2026-09-08，定位后可移除） ==========
// 目的：对比「渲染层认为的光标位置」与「OS 实际光标位置」，
// delta 非零 = 输入坐标换算错位（DPI/child hwnd/命中缓存类问题）。
let _diagLast = 0;
document.addEventListener('mousemove', (e) => {
  const now = Date.now();
  if (now - _diagLast < 400) return;
  _diagLast = now;
  const el = document.elementFromPoint(e.clientX, e.clientY);
  window.clipboardAPI.diagHit({
    clientX: e.clientX,
    clientY: e.clientY,
    screenX: e.screenX,
    screenY: e.screenY,
    winScreenX: window.screenX,
    winScreenY: window.screenY,
    dpr: window.devicePixelRatio,
    el: el ? `${el.tagName}${el.id ? '#' + el.id : ''}${el.className && typeof el.className === 'string' ? '.' + el.className.split(' ')[0] : ''}` : 'null',
  });
}, { passive: true });

// ========== 窗口拖拽 ==========
// 使用 CSS -webkit-app-region: drag 原生拖拽（同步 KeySense），
// 由 Electron 系统原生管理窗口位置/尺寸，不会出现 JS 手动 setPosition 的漂移变大问题。
// 无需 JS 手动 mousedown/mousemove 拖拽。

// ========== Header 可变高度接线（方案 A：主进程轮询 + 高度瞬变 FLIP，2026-09-28）==========
// 时序：主进程 100ms 轮询判定（header-hover.js 状态机：进入即时/离开防抖 180ms/
// 弹出后 400ms 抑制）→ 'header:hover' IPC → syncHeaderExpanded() →
// .header--hover class 切换（40↔68 瞬切）→ FLIP 补偿（header-hover-ui.js，
// 同帧测 #list 位移 Δ → translateY(-Δ) → rAF 后 spring 240/22 归零，只动 transform）。
// 强制展开（约束 4）：search-open / 菜单打开期间锁定展开态，hover 状态机让位。
// 基线保护：既有 4 个 DOM 测试用 new Function 加载 main.js 且不含
// header-hover-ui.js → createHeaderHoverUi/springFrames 均需 typeof 防御式引用；
// clipboardAPI.onHeaderHover 可选调用（旧桩无此方法 → 静默降级）。
let headerHoverFromMain = false; // 主进程 hover 判定最新态（IPC 驱动）
const headerHoverUi = (typeof createHeaderHoverUi === 'function' &&
                       typeof springFrames === 'function')
  ? createHeaderHoverUi({
      headerEl: document.getElementById('header')!,
      listEl: listEl as unknown as HoverListElement, // animate 帧类型与 lib.dom Keyframe 双向不兼容，按注入接口窄化
      springFrames,
    })
  : null;

/** 汇总三路展开诉求（hover/搜索/菜单）应用到 class + FLIP */
function syncHeaderExpanded(): void {
  if (!headerHoverUi) return;
  // 2026-09-30：二级菜单已取消（功能迁托盘），菜单强制展开分支随之移除
  const force = false; // 搜索迁出 header（2026-10-30 v3.1）：hover 状态机独立驱动
  headerHoverUi.applyHover(force || headerHoverFromMain);
}

// 主进程 hover 判定推送（进入即时/离开防抖已在主进程状态机处理）
if (window.clipboardAPI && typeof window.clipboardAPI.onHeaderHover === 'function') {
  window.clipboardAPI.onHeaderHover((expanded) => {
    headerHoverFromMain = !!expanded;
    syncHeaderExpanded();
  });
}

// 两段式窗口透明度（2026-09-30）：主进程推送目标值 → :root 写 --win-alpha。
// #app 底色与 .item 元素透明度消费该变量；.item:hover 恢复 100%（可读性）。
if (window.clipboardAPI && typeof window.clipboardAPI.onWindowOpacity === 'function') {
  window.clipboardAPI.onWindowOpacity((v) => {
    document.documentElement.style.setProperty('--win-alpha', String(v));
  });
}

// 修饰键（Alt）按住穿透（2026-10-13）：主进程 GetAsyncKeyState 状态机确认后推送。
// 渲染层只做视觉反馈：body.mod-pass 挂/摘 + hint 文案切换；逻辑权威在主进程
//（面板 WS_EX_NOACTIVATE 不夺焦，渲染层收不到真实 keydown/keyup，此推送是唯一信号源）。
if (window.clipboardAPI && typeof window.clipboardAPI.onModifierPassthrough === 'function') {
  window.clipboardAPI.onModifierPassthrough((active) => {
    if (active) document.body.classList.add('mod-pass');
    else document.body.classList.remove('mod-pass');
    // overlay-active 基线同步（2026-11-30 图片放大）：主进程 Alt 穿透状态是
    // overlay-active 的另一写入方；lightbox 开关恢复「打开前原值」须以最近值为基线
    // （单点写入，lightbox.js readOverlayActiveBaseline 消费）
    const w = window as unknown as { __overlayWasActive?: { value: boolean } };
    if (!w.__overlayWasActive) w.__overlayWasActive = { value: false };
    w.__overlayWasActive.value = active;
    // 穿透文案写 hintTextEl（徽章嵌入后与前三处同根因：整写 #hint 销毁内嵌徽章 DOM）
    if (hintTextEl) hintTextEl.innerHTML = active ? t('passthroughHint') : t('hintHtml');
  });
}

// 语言切换（2026-09-30 二级菜单取消后迁托盘）：承接原菜单 handler 的三连调语义
//（setLang + applyStaticText + refresh）；订阅须在 onWindowVisibility 语义块外独立注册
if (window.clipboardAPI && typeof window.clipboardAPI.onLangChanged === 'function') {
  window.clipboardAPI.onLangChanged((lang) => {
    setLang(lang);
    applyStaticText();
    refresh();
  });
} else if (window.clipboardAPI && typeof window.clipboardAPI.getLang === 'function') {
  // 旧主进程无推送时的启动拉取兜底（一次性对齐托盘选择）
  window.clipboardAPI.getLang().then((lang) => {
    if (lang && lang !== getLang()) {
      setLang(lang);
      applyStaticText();
      refresh();
    }
  }).catch(() => {});
}

// 窗口可见性权威信号（2026-09-30）：驱动贴边 gate + 承接原 visibilitychange 的重显动作
//（筛选重置/搜索态恢复/贴边补播——visibilitychange 在 backgroundThrottling:false 下失灵）
if (window.clipboardAPI && typeof window.clipboardAPI.onWindowVisibility === 'function') {
  window.clipboardAPI.onWindowVisibility((v) => {
    winVisibleFromMain = !!v;
    if (!v) return;
    // 重显动作（原 document visibilitychange 语义迁移）：
    // 搜索态重显自洽：词非空时输入框本就处于展开态（blur 不收起），此处仅幂等恢复视觉展开、
    // 保证「列表过滤态与搜索框可见性」强一致，避免有词却看不到词的隐形过滤。不抢焦点。
    if (searchQuery.trim() !== '') openSearch({ focus: false });
    const had = activeTagFilter !== null || activeTagChips.size > 0 || activeTypeFilter !== 'all'
      || activeTimeFilter !== 'all' || activePinnedFilter !== 'all';
    activeTagFilter = null;
    activeTagChips.clear(); // 2026-12-17 多级 chip 筛选同生命周期重置
    activeTypeFilter = 'all'; // 类型筛选与标签同生命周期：窗口重显时重置
    activeTimeFilter = 'all'; // 时间段/置顶筛选同生命周期：窗口重显时重置（2026-12-07）
    activePinnedFilter = 'all';
    renderTagFilter();
    if (had) {
      renderActiveList(filterHistory(fullHistory));
      dockEffect.handleRendered();
    }
    entryAnim.playPending(listEl as unknown as EntryListContainer); // 贴边补播（双保险之一，与渲染 tick 兑底并存）
    // 手边视图（2026-12-17 方案 B）：面板隐藏期间复制的条目在重显时刷新进来（近因加成会把它托上来）
    scheduleFrequentRefresh();
  });
}

// 固定态 Alt+V「叮」唤回动效（2026-12-11 小M，方案 01）：主进程已把面板夹紧回工作区并置顶，
// 这里播一次性「光晕呼吸 + 顶栏聚光扫过」，帮用户在多窗口/贴边场景快速定位面板。
// 重复触发先移除类重排再重加，保证连续按 Alt+V 每次都重新播放（同 entryAnim 重开惯例）。
let _panelDingTimer: ReturnType<typeof setTimeout> | null = null;
if (window.clipboardAPI && typeof window.clipboardAPI.onPanelDing === 'function') {
  window.clipboardAPI.onPanelDing(() => {
    const appEl = document.getElementById('app');
    if (!appEl) return;
    appEl.classList.remove('panel-ding');
    void appEl.offsetWidth; // 强制重排：撤销动画态后再挂类，重启动画
    appEl.classList.add('panel-ding');
    if (_panelDingTimer) clearTimeout(_panelDingTimer);
    _panelDingTimer = setTimeout(() => {
      appEl.classList.remove('panel-ding');
      _panelDingTimer = null;
    }, 1400);
  });
}

// 滑出 snap（约束 4「面板即将收起」规则）：主进程 _finishHideAnimation 前调用，
// 跳过收起补间直接回静止态（窗口在滑走，不做无谓动画），并复位 hover 态。
window.__clipSenseHeaderSnap = function () {
  headerHoverFromMain = false;
  if (headerHoverUi) headerHoverUi.snap();
};

// 自动打标签：启动拉取设置 + 订阅变更（托盘开关下发），随后首刷列表
initTagSettings();
if (window.clipboardAPI && window.clipboardAPI.onTagSettingsUpdated) {
  window.clipboardAPI.onTagSettingsUpdated((s) => applyTagSettings(s));
}

// 筛选直达项：启动拉取配置 + 订阅托盘变更广播（2026-12-07 调研落地，对齐 tag-settings 模式）
async function initQuickAccessConfig(): Promise<void> {
  try {
    if (!window.clipboardAPI || typeof window.clipboardAPI.getQuickAccessConfig !== 'function') return;
    const cfg = await window.clipboardAPI.getQuickAccessConfig();
    applyQuickAccessConfig(cfg);
  } catch (err) {
    console.warn('[QuickAccess] 读取直达项配置失败（按默认降级）:', err && (err as Error).message);
  }
}
initQuickAccessConfig();
if (window.clipboardAPI && window.clipboardAPI.onQuickAccessChanged) {
  window.clipboardAPI.onQuickAccessChanged((cfg) => applyQuickAccessConfig(cfg));
}

// ========== 面板元素显隐（2026-12-07 小M 拍板：主面板 UI 元素托盘可配） ==========
// 三个配置项：showStatsBadge（统计徽章）/ showDateGroups（日期分组头）/ showTagChips（条目标签片）。
// 托盘「界面·面板元素」勾选即写盘并广播 panel-ui-changed（同「筛选直达项」模式）；
// 默认全 true（归一回落，老用户无感）。日期分组/标签片经 renderCtx getter（上方）注入
// renderer.ts 对应渲染分支生效（分组头不插入、chips 不构建——非 CSS 硬藏，无布局残影）。
type PanelUiConfig = { showStatsBadge: boolean; showDateGroups: boolean; showTagChips: boolean };
const PANEL_UI_DEFAULT: PanelUiConfig = { showStatsBadge: true, showDateGroups: true, showTagChips: true };
let panelUiCfg: PanelUiConfig = { ...PANEL_UI_DEFAULT };

/** 徽章显隐应用（2026-12-07）：stats-show 类即徽章自身显隐状态机（CSS「由 JS 切显示」），
 *  配置关闭移除该类回 display:none 基态——非对已渲染结构的 CSS 硬藏。 */
function applyStatsBadgeVisibility(): void {
  const badge = document.getElementById('statsBadge');
  if (!badge) return;
  badge.classList.toggle('stats-show', panelUiCfg.showStatsBadge !== false);
}

/**
 * 应用面板元素配置（2026-12-07）：启动拉取 / 托盘广播共用入口；防御性归一
 *（缺省/非法回落默认 true）→ 徽章显隐 + 列表重渲染即时生效。
 */
function applyPanelUiConfig(cfg: Partial<PanelUiConfig> | null): void {
  const src = (cfg && typeof cfg === 'object') ? cfg : null;
  panelUiCfg = {
    showStatsBadge: (src ? src.showStatsBadge : undefined) !== false,
    showDateGroups: (src ? src.showDateGroups : undefined) !== false,
    showTagChips: (src ? src.showTagChips : undefined) !== false,
  };
  applyStatsBadgeVisibility();
  // 列表内容随配置重渲染（分组头/标签片即时增删；对齐 quick-access 广播重建模式）
  renderActiveList(filterHistory(fullHistory));
  if (headerHoverUi) headerHoverUi.markListRebuilt();
  dockEffect.handleRendered();
}

// 面板元素显隐：启动拉取配置 + 订阅托盘变更广播（2026-12-07，对齐 quick-access 模式）
async function initPanelUiConfig(): Promise<void> {
  try {
    if (!window.clipboardAPI || typeof window.clipboardAPI.getPanelUiConfig !== 'function') return;
    const cfg = await window.clipboardAPI.getPanelUiConfig();
    applyPanelUiConfig(cfg);
  } catch (err) {
    console.warn('[PanelUi] 读取面板元素配置失败（按默认降级）:', err && (err as Error).message);
  }
}
initPanelUiConfig();
if (window.clipboardAPI && window.clipboardAPI.onPanelUiChanged) {
  window.clipboardAPI.onPanelUiChanged((cfg) => applyPanelUiConfig(cfg));
}

// 自定义标签规则（二期 P2，2026-10-11）：启动拉取 + 变更订阅（托盘开关/管理面板共用）
async function initTagRules(): Promise<void> {
  try {
    if (!window.clipboardAPI || typeof window.clipboardAPI.getTagRules !== 'function') return;
    const rules = await window.clipboardAPI.getTagRules();
    if (Array.isArray(rules)) tagRulesCache = rules as typeof tagRulesCache;
    renderTagFilter();
  } catch (err) {
    console.warn('[TagRules] 读取自定义规则失败（不影响内置标签）:', (err as Error).message);
  }
}
initTagRules();
if (window.clipboardAPI && window.clipboardAPI.onTagRulesUpdated) {
  window.clipboardAPI.onTagRulesUpdated((rules) => {
    if (Array.isArray(rules)) tagRulesCache = rules as typeof tagRulesCache;
    renderTagFilter();
  });
}

// ========== 欢迎页 / 关于页 overlay（2026-09-30） ==========
// 同一 overlay 两种模式：upgrade（版本变化展示，关闭回写 lastShownVersion）/
// about（托盘「关于」触发，只读展示不回写）。
// 关闭失效教训：.welcome-overlay 显式 display:flex 的作者样式覆盖 hidden 属性的
// UA display:none——必须 [hidden] 锚定规则（main.css），JS 开合只切换 hidden 属性。
// 欢迎页默认文案快照（2026-10-13）：openWelcomeOverlay textHtml 缺省时恢复默认
//（关于流复用同一 overlay 不带文案参数，不能残留上一次的提示文案）
const welcomeDefaultTextHtml = document.getElementById('welcomeText')?.innerHTML ?? '';

function openWelcomeOverlay({ title, version, btnText, persistent, textHtml }: { title: string; version: string; btnText: string; persistent: boolean; textHtml?: string }): void {
  const overlay = document.getElementById('welcomeOverlay');
  if (!overlay) return;
  document.getElementById('welcomeTitle')!.textContent = title;
  document.getElementById('welcomeVersion')!.textContent = version;
  document.getElementById('welcomeCloseBtn')!.textContent = btnText;
  // 文案可注入（Ctrl 穿透提示条目/独立提示）；缺省恢复默认快照（关于流复用）
  const textEl = document.getElementById('welcomeText');
  if (textEl) textEl.innerHTML = textHtml ?? welcomeDefaultTextHtml;
  overlay.hidden = false; // CSS [hidden] 规则已锚定，属性切换即开合
  // BUG1（2026-10-11）：overlay（关于/欢迎页）打开期间挂起自动隐藏倒计时
  window.clipboardAPI.setOverlayActive(true);
  // overlay-active 基线同步（2026-11-30 图片放大）：welcome overlay 也是写入方
  const w = window as unknown as { __overlayWasActive?: { value: boolean } };
  if (!w.__overlayWasActive) w.__overlayWasActive = { value: false };
  w.__overlayWasActive.value = true;

  const onOverlayClick = (e: MouseEvent): void => { if (e.target === overlay) closeWelcomeOverlay(persistent); };
  const onCloseBtn = (): void => closeWelcomeOverlay(persistent);
  overlay.addEventListener('click', onOverlayClick);
  document.getElementById('welcomeCloseBtn')!.addEventListener('click', onCloseBtn);
}

function closeWelcomeOverlay(persistent: boolean): void {
  const overlay = document.getElementById('welcomeOverlay');
  if (overlay) overlay.hidden = true;
  // BUG1（2026-10-11）：overlay 关闭后恢复自动隐藏（鼠标在外则重启倒计时）
  window.clipboardAPI.setOverlayActive(false);
  // overlay-active 基线同步（2026-11-30 图片放大）：welcome 关闭回落 false
  // 注意：这里不读 Alt 穿透态——主进程在下一次 modifier-passthrough 推送时会刷新基线
  const w = window as unknown as { __overlayWasActive?: { value: boolean } };
  if (!w.__overlayWasActive) w.__overlayWasActive = { value: false };
  w.__overlayWasActive.value = false;
  if (persistent && window.clipboardAPI.setWelcomeShown) {
    window.clipboardAPI.setWelcomeShown().catch(() => { /* 回写失败不阻塞 */ });
  }
  // Alt 穿透提示一次性标记（2026-10-13）：两个 persistent 流程（欢迎附加/独立提示）
  // 关闭时一并回写；独立提示流程下 set-welcome-shown 为幂等空转（版本已一致）
  if (persistent && window.clipboardAPI.setAltPassTipShown) {
    window.clipboardAPI.setAltPassTipShown().catch(() => { /* 回写失败不阻塞 */ });
  }
}

// 展示流（2026-10-13 双路径）：① 首次安装/版本更新 → 欢迎页（未看过 Ctrl 提示则附加条目）；
// ② 存量用户（同版本已看过欢迎页、未见过 Ctrl 提示）→ 独立弹一次专属提示。
// 标记关闭时回写（persistent 流程统一走 closeWelcomeOverlay）；只提示一次不随每次更新重弹。
(async () => {
  try {
    const st = await window.clipboardAPI.getWelcomeState();
    if (!st) return;
    if (st.shouldShow) {
      openWelcomeOverlay({
        title: '欢迎使用 ClipSense',
        version: `v${st.version}`,
        btnText: '开始使用',
        persistent: true,
        textHtml: st.showAltPassTip
          ? `复制任意内容（${APP_COPY_KEY}），它会自动出现在下方列表。<br>双击列表条目可粘贴回原窗口；点 ⌕ 或按 Ctrl+F 搜索，点「筛选」按标签查找。<br><b>新功能：按住 <kbd>${APP_ALT_KEY}</kbd> 时鼠标将穿透本面板，可直接点击下方的窗口；松开恢复。</b>`
          : undefined,
      });
    } else if (st.showAltPassTip) {
      openWelcomeOverlay({
        title: 'ClipSense 新功能',
        version: `v${st.version}`,
        btnText: '知道了',
        persistent: true,
        textHtml: `按住 <kbd>${APP_ALT_KEY}</kbd> 时，鼠标点击/滚轮将穿透面板直达下层窗口，松开恢复正常。<br>适合不收起面板的前提下操作背后的应用。`,
      });
    }
  } catch (err) {
    console.warn('[Welcome] 初始化失败（不阻塞主流程）:', (err as Error).message);
  }
})();

// 关于流：托盘「关于 ClipSense」→ 同一 overlay 只读展示（不回写升级标记）
if (window.clipboardAPI && typeof window.clipboardAPI.onAboutShow === 'function') {
  window.clipboardAPI.onAboutShow((version) => {
    openWelcomeOverlay({
      title: '关于 ClipSense',
      version: `v${version}`,
      btnText: '关闭',
      persistent: false,
    });
  });
}

// 自定义标签规则管理面板（二期 P2，2026-10-11）：托盘「打开管理面板」触发；
// CRUD 走 set-tag-rules IPC（主进程净化 + 存储 + 广播），校验走 validate-tag-rule（引擎 ReDoS 审查）。
// 无 i18n 的辅助文案硬编码 zh（托盘先例，既有债务）。
function openTagRulesManager(): void {
  if (document.getElementById('rulesOverlay')) return;
  const overlay = document.createElement('div');
  overlay.id = 'rulesOverlay';
  overlay.innerHTML = `
    <div class="rules-box">
      <div class="rules-head"><span>${t('tagRulesTitle')}</span><button id="rulesClose">✕</button></div>
      <div class="rules-list" id="rulesList"></div>
      <div class="rules-form">
        <input id="ruleNameInput" placeholder="${t('tagRulesName')}">
        <input id="rulePatternInput" placeholder="${t('tagRulesPattern')}（忽略大小写）">
        <div class="rules-form-row">
          <button id="ruleValidateBtn">${t('tagRulesTest')}</button>
          <span id="ruleValidateResult"></span>
        </div>
        <div class="rules-form-row">
          <button id="ruleAddBtn">${t('tagRulesSave')}</button>
        </div>
      </div>
    </div>`;
  document.body.appendChild(overlay);

  const renderList = (): void => {
    const list = overlay.querySelector('#rulesList') as HTMLElement;
    list.innerHTML = '';
    if (tagRulesCache.length === 0) {
      list.textContent = t('tagRulesEmpty');
      return;
    }
    for (const rule of tagRulesCache) {
      const row = document.createElement('div');
      row.className = 'rules-row';
      const name = document.createElement('span');
      name.className = 'rules-name';
      name.textContent = rule.name;
      const patternEl = document.createElement('code');
      patternEl.className = 'rules-pattern';
      patternEl.textContent = rule.pattern;
      patternEl.title = rule.pattern;
      const del = document.createElement('button');
      del.textContent = '✕';
      del.className = 'rules-del';
      del.addEventListener('click', async () => {
        const next = tagRulesCache.filter(x => x.id !== rule.id);
        await window.clipboardAPI.setTagRules(next);
        renderList();
      });
      row.append(name, patternEl, del);
      list.appendChild(row);
    }
  };
  renderList();

  overlay.querySelector('#rulesClose')!.addEventListener('click', () => overlay.remove());
  overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.remove(); });

  const patternInput = overlay.querySelector('#rulePatternInput') as HTMLInputElement;
  const resultEl = overlay.querySelector('#ruleValidateResult') as HTMLElement;
  overlay.querySelector('#ruleValidateBtn')!.addEventListener('click', async () => {
    const r = await window.clipboardAPI.validateTagRule(patternInput.value);
    resultEl.textContent = r && r.ok ? '✓ 可用' : '✗ ' + ((r as { error?: string }).error || '不可用');
  });
  overlay.querySelector('#ruleAddBtn')!.addEventListener('click', async () => {
    const nameInput = overlay.querySelector('#ruleNameInput') as HTMLInputElement;
    const name = nameInput.value.trim();
    const pattern = patternInput.value.trim();
    if (!name || !pattern) { resultEl.textContent = '✗ 标签名与正则均必填'; return; }
    const v = await window.clipboardAPI.validateTagRule(pattern);
    if (!v || !v.ok) { resultEl.textContent = '✗ ' + ((v as { error?: string }).error || '校验失败'); return; }
    const rule = { id: 'c' + Date.now().toString(36), name, pattern, enabled: true, createdAt: Date.now() };
    await window.clipboardAPI.setTagRules([...tagRulesCache, rule]);
    nameInput.value = ''; patternInput.value = ''; resultEl.textContent = '✓ 已添加';
    renderList();
  });
}

// 托盘「打开管理面板」→ 打开管理器
if (window.clipboardAPI && typeof window.clipboardAPI.onTagRulesManagerOpen === 'function') {
  window.clipboardAPI.onTagRulesManagerOpen(() => openTagRulesManager());
}

refresh();
