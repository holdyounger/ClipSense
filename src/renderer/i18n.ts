/**
 * i18n.ts - 轻量国际化字典（零依赖）
 *
 * 支持语言：zh-CN（默认）、en
 * 自动检测 navigator.language，也可手动切换。
 *
 * TS 迁移（2026-10-09，第三批）：脚本风格 TS（无 export/import——渲染层经典
 * script 加载依赖顶层 function/const 挂全局，main.js 直接引用 t/I18N 等）；
 * 守卫式 window.I18N 挂载与 .js 版同构；字典值类型 string | 格式化函数。
 */
'use strict';

/** 字典值类型：纯文案 string 或格式化函数（参数即插值） */
type I18nValue = string | ((...args: never[]) => string);

/** 单语言字典（key 集合两表严格一致；新增 key 时中英同步） */
type I18nDict = Record<string, I18nValue>;

/** 支持的语言代码 */
type LangCode = 'zh-CN' | 'en';

/** 平台相关按键文案：macOS 用 ⌘ / ⌥，其余平台用 Ctrl / Alt */
const UI_IS_MAC = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || '');
const UI_COPY_KEY = UI_IS_MAC ? '⌘C' : 'Ctrl+C';
const UI_HOTKEY = UI_IS_MAC ? '⌥V' : 'Alt+V';
const UI_ALT_KEY = UI_IS_MAC ? 'Option' : 'Alt';

const I18N: Record<LangCode, I18nDict> = {
  'zh-CN': {
    title: 'ClipSense',
    hintHtml: `现在复制任意文本（${UI_COPY_KEY}），会自动出现在下方列表<br><small>全局快捷键 <kbd>${UI_HOTKEY}</kbd> 唤出窗口</small>`,
    hintSmallHtml: `<small>全局快捷键 <kbd>${UI_HOTKEY}</kbd> 唤出窗口</small>`,
    empty: '暂无剪贴板历史',
    noMatch: (q: string) => `未找到匹配 “${q}” 的条目`,
    clearSearch: () => '清除搜索',
    copy: '复制',
    copyPath: '复制路径',
    openPath: '打开路径',
    tagRulesTitle: '自定义标签规则',
    tagRulesName: '标签名',
    tagRulesPattern: '正则',
    tagRulesSave: '保存',
    tagRulesDelete: '删除',
    tagRulesTest: '测试',
    tagRulesEmpty: '暂无自定义规则，在下方添加',
    menuUpToDate: '当前已是最新版本',
    timesCopied: '此内容已复制 {n} 次',
    // 手边面板（2026-12-16 场景化命名，原「常用」）
    frequent: '手边',
    frequentEmpty: '继续复制粘贴，常用内容会自动来到手边',
    frequentNoData: '还没有可展示的常用内容',
    expand: '展开',
    collapse: '收起',
    chars: (n: number) => `${n} 字符` as string,
    image: '图片',
    file: '文件',
    richText: '富文本',
    menuLang: '切换语言 (EN)',
    menuClear: '清空历史',
    // 轻量升级链路（2026-09-20）
    menuCheckUpdate: '检查更新',
    updateChecking: '检查中…',
    updateUpToDate: '已是最新版本',
    updateUpToDateTip: (v: string) => `已是最新版本 v${v}` as string,
    updateDownloadBtn: (v: string) => `下载升级 v${v}` as string,
    updateDownloading: (p: number) => `下载中 ${p}%` as string,
    updateDownloadFailed: '下载失败，点击重试',
    updateNoAsset: '安装包尚未发布',
    today: '今天',
    yesterday: '昨天',
    backTop: '返回顶部',
    // Ctrl 按住透传（2026-10-13）：透传期间 hint 提示
    passthroughHint: `已按住 ${UI_ALT_KEY}：鼠标点击将穿透窗口，作用于下层应用`,
    searchPlaceholder: '搜索历史内容... 支持 date:昨天 和 #标签',
    searchBtn: '搜索',
    searchToggleTitle: '搜索（Ctrl+F）',
    searchCollapseTitle: '关闭搜索（清空搜索词）',
    statCount: (n: number) => `${n} 项` as string,
    statFiltered: (shown: number, total: number) => `${shown} / ${total} 项` as string,
    // 自动打标签（2026-09-09）：标签名与筛选条文案
    tagLink: '链接',
    tagEmail: '邮箱',
    tagOtp: '验证码',
    tagSnippet: '代码',
    tagSensitive: '敏感',
    // v2 扩展（2026-09-10）：命令行/堆栈日志/配置/IP 地址/哈希指纹/漏洞编号/文件路径
    tagCmd: '命令行',
    tagStack: '堆栈日志',
    tagConfig: '配置',
    tagIp: 'IP 地址',
    tagHash: '哈希指纹',
    tagVuln: '漏洞编号',
    tagPath: '文件路径',
    // v1.0.7 通用化 10 类（2026-09-30 PRD §2）
    tagUrlcred: '账号凭据',
    tagBankcard: '银行卡',
    tagIdcard: '身份证',
    tagTracking: '快递单号',
    tagPhone: '手机号',
    tagMeeting: '会议日程',
    tagTodo: '待办',
    tagUuid: 'UUID',
    tagColor: '颜色值',
    tagAddress: '地址',
    tagIppub: '公网 IP',
    tagChipFilterHint: (name: string) => `点击按「${name}」筛选（可叠加多级，再点取消）` as string,
    filterAll: '全部',
    filterEntry: '筛选', // 徽标无筛选时的入口语义（2026-12-07 交互层级修正：「全部」无法代表时间/置顶维度）
    // 类型快捷筛选（2026-12-07）：筛选入口文案 + 类型分区 + 空态/提示（spec R1/R2/R9/R10/R12）
    filterTitle: '筛选',
    filterHead: '筛选',
    filterTypeHead: '类型',
    filterTagHead: '标签',
    typeAll: '全部',
    typeText: '文本',
    typeImage: '图片',
    typeFile: '文件',
    typeRich: '富文本',
    quickImage: '只看图片',
    quickLink: '只看链接', // 链接直达（2026-12-07 调研落地，复用 link 标签筛选）
    quickFile: '只看文件', // 直达按钮组（2026-12-07 交互层级修正）
    quickPinned: '只看置顶', // 直达按钮组（2026-12-07 交互层级修正）
    // 筛选维度扩展（2026-12-07）：时间段 + 置顶分区（与类型分区同 UI 同语义，交集叠加，R12 同口径）
    filterTimeHead: '时间',
    timeAll: '全部',
    timeToday: '今天',
    timeWeek: '近 7 天',
    filterPinHead: '置顶',
    pinAll: '全部',
    pinOnly: '仅置顶',
    noMatchFilter: '没有符合筛选的条目',
    clearFilters: '清除筛选',
    filterNoMatchNormal: '筛选无匹配的普通条目',
    // Header 可变高度辅助行（方案 A 2026-09-28 拍板：共 N 条 · 上次复制时间）
    headerMeta: (total: number, rel: string) => `共 ${total} 条 · 上次复制 ${rel}` as string,
  },
  en: {
    title: 'ClipSense',
    hintHtml: `Copy any text (${UI_COPY_KEY}) and it will appear below<br><small>Global shortcut <kbd>${UI_HOTKEY}</kbd> toggles the window</small>`,
    hintSmallHtml: `<small>Global shortcut <kbd>${UI_HOTKEY}</kbd> toggles the window</small>`,
    empty: 'No clipboard history yet',
    noMatch: (q: string) => `No items matching “${q}”`,
    clearSearch: () => 'Clear search',
    copy: 'Copy',
    copyPath: 'Copy path',
    openPath: 'Open path',
    tagRulesTitle: 'Custom tag rules',
    tagRulesName: 'Tag name',
    tagRulesPattern: 'Regex',
    tagRulesSave: 'Save',
    tagRulesDelete: 'Delete',
    tagRulesTest: 'Test',
    tagRulesEmpty: 'No custom rules yet — add one below',
    menuUpToDate: 'Up to date',
    timesCopied: 'Copied {n} times',
    frequent: 'At Hand',
    frequentEmpty: 'Keep copying and pasting — your go-to items will surface here',
    frequentNoData: 'Nothing at hand yet',
    expand: 'Expand',
    collapse: 'Collapse',
    chars: (n: number) => `${n} chars` as string,
    image: 'Image',
    file: 'File',
    richText: 'Rich text',
    menuLang: 'Switch language (中文)',
    menuClear: 'Clear history',
    // Lightweight updater (2026-09-20)
    menuCheckUpdate: 'Check for updates',
    updateChecking: 'Checking…',
    updateUpToDate: 'You are up to date',
    updateUpToDateTip: (v: string) => `You are up to date (v${v})` as string,
    updateDownloadBtn: (v: string) => `Download v${v}` as string,
    updateDownloading: (p: number) => `Downloading ${p}%` as string,
    updateDownloadFailed: 'Download failed, click to retry',
    updateNoAsset: 'Installer not published yet',
    today: 'Today',
    yesterday: 'Yesterday',
    backTop: 'Back to top',
    passthroughHint: `${UI_ALT_KEY} held: clicks pass through to the window below`,
    searchPlaceholder: 'Search history... date:yesterday, #tag',
    searchBtn: 'Search',
    searchToggleTitle: 'Search (Ctrl+F)',
    searchCollapseTitle: 'Close search (clear query)',
    statCount: (n: number) => `${n} items` as string,
    statFiltered: (shown: number, total: number) => `${shown} / ${total} items` as string,
    // Auto tags (2026-09-09): tag names and filter bar labels
    tagLink: 'Link',
    tagEmail: 'Email',
    tagOtp: 'OTP',
    tagSnippet: 'Code',
    tagSensitive: 'Sensitive',
    // v2 expansion (2026-09-10): Command/Stack/Config/IP/Hash/Vuln ID/Path
    tagCmd: 'Command',
    tagStack: 'Stack',
    tagConfig: 'Config',
    tagIp: 'IP',
    tagHash: 'Hash',
    tagVuln: 'Vuln ID',
    tagPath: 'Path',
    // v1.0.7 generalization (PRD §2)
    tagUrlcred: 'Credentials',
    tagBankcard: 'Bank Card',
    tagIdcard: 'ID Card',
    tagTracking: 'Tracking No.',
    tagPhone: 'Phone',
    tagMeeting: 'Meeting',
    tagTodo: 'Todo',
    tagUuid: 'UUID',
    tagColor: 'Color',
    tagAddress: 'Address',
    tagIppub: 'Public IP',
    tagChipFilterHint: (name: string) => `Click to filter by "${name}" (stackable, click again to clear)` as string,
    filterAll: 'All',
    filterEntry: 'Filter', // Badge entry copy when no filter is active (2026-12-07 hierarchy fix)
    // Type quick filter (2026-12-07): entry copy + type section + empty/hint (spec R1/R2/R9/R10/R12)
    filterTitle: 'Filter',
    filterHead: 'Filter',
    filterTypeHead: 'Type',
    filterTagHead: 'Tags',
    typeAll: 'All',
    typeText: 'Text',
    typeImage: 'Images',
    typeFile: 'Files',
    typeRich: 'Rich text',
    quickImage: 'Images only',
    quickLink: 'Links only', // Quick-access group (2026-12-07 research: link via tag filter)
    quickFile: 'Files only', // Quick-access group (2026-12-07 hierarchy fix)
    quickPinned: 'Pinned only', // Quick-access group (2026-12-07 hierarchy fix)
    // Filter dimensions (2026-12-07): time range + pinned sections (same UI/semantics as type, intersect; R12)
    filterTimeHead: 'Time',
    timeAll: 'All',
    timeToday: 'Today',
    timeWeek: 'Last 7 days',
    filterPinHead: 'Pinned',
    pinAll: 'All',
    pinOnly: 'Pinned only',
    noMatchFilter: 'No items match the current filters',
    clearFilters: 'Clear filters',
    filterNoMatchNormal: 'No unpinned items match the filters',
    // Header hover meta line (Plan A, 2026-09-28)
    headerMeta: (total: number, rel: string) => `${total} items · last copy ${rel}` as string,
  },
};

let currentLang: LangCode = 'zh-CN';

/** window.I18N 挂载契约（main.js 经 window.I18N.t 引用文案；TS 迁移类型声明） */
interface Window {
  I18N?: {
    I18N: Record<LangCode, I18nDict>;
    t: typeof t;
    setLang: typeof setLang;
    getLang: typeof getLang;
    initLang: typeof initLang;
    detectLang: typeof detectLang;
  };
}

/** 本地存储 key（持久化语言偏好） */
const LANG_STORAGE_KEY = 'clipboard-spike-lang';

/**
 * 检测语言：优先 navigator.language，非中文则用 en
 */
function detectLang(): LangCode {
  const nav = ((typeof navigator !== 'undefined' && navigator.language) || 'zh-CN').toLowerCase();
  if (nav.startsWith('zh')) return 'zh-CN';
  return 'en';
}

/**
 * 从本地存储读取已保存的语言偏好
 */
function loadSavedLang(): LangCode | null {
  try {
    const saved = localStorage.getItem(LANG_STORAGE_KEY);
    if (saved && saved in I18N) return saved as LangCode;
  } catch {
    // localStorage 不可用时静默降级
  }
  return null;
}

/**
 * 初始化语言（持久化优先，否则自动检测）
 */
function initLang(): void {
  const saved = loadSavedLang();
  currentLang = saved || detectLang();
}

/**
 * 标签 id → i18n key（link → tagLink；字典为驼峰命名）
 */
function tagI18nKey(id: string): string {
  return 'tag' + String(id).charAt(0).toUpperCase() + String(id).slice(1);
}

/**
 * 取文案（key 支持函数类型）
 */
function t(key: string, ...args: unknown[]): string {
  const dict = I18N[currentLang] || I18N['zh-CN'];
  const val = dict[key];
  if (typeof val === 'function') return val(...(args as never[]));
  return val;
}

/**
 * 切换语言（持久化 + 返回新语言）
 */
function setLang(lang: string): LangCode {
  if (lang in I18N) currentLang = lang as LangCode;
  // 持久化
  try {
    localStorage.setItem(LANG_STORAGE_KEY, currentLang);
  } catch {
    // 忽略存储失败
  }
  return currentLang;
}

/**
 * 获取当前语言
 */
function getLang(): LangCode {
  return currentLang;
}

if (typeof window !== 'undefined') {
  window.I18N = { I18N, t, setLang, getLang, initLang, detectLang };
}
