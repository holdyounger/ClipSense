/**
 * renderer.ts - 剪贴板历史列表渲染模块（与 main.js 解耦）
 *
 * 职责：
 * - 根据条目类型（text / image / file / rich-text ...）分发渲染
 * - 处理长文本截断 / 换行 / 溢出
 * - 构建 DOM 并绑定交互（复制、删除、双击模拟输入）
 *
 * 设计目标：后续新增内容类型时，只需在 ItemBuilders 里加一个 builder，
 * 无需改 main.js。每个 builder 负责自己的预览展示与长文本/长内容处理。
 *
 * TS 迁移（2026-10-09，第三批 #5）：脚本风格 TS（无 export，顶层 function 挂
 * 全局——main.js 经典 script 引用 renderHistory/formatPreview/buildTagChips）；
 * ClipboardItem/RenderContext/BuildResult 接口编译期擦除零成本。
 */
'use strict';

// 全局声明：tagI18nKey 来自 i18n.ts（脚本全局，经典 script 加载非模块）；
// clipboardAPI 来自 preload contextBridge（运行时由主进程注入）
declare function tagI18nKey(id: string): string;

/** clipboardAPI 契约已收口至 main.ts（Window 同名属性接口合并要求两处类型一致） */

/** 剪贴板历史条目（四类型联合的公共字段 + 各自可选字段） */
interface ClipboardItem {
  id: string;
  type?: 'text' | 'image' | 'file' | 'rich-text';
  timestamp: number;
  length?: number;
  count?: number;
  text?: string;
  html?: string;
  plainText?: string;
  dataUrl?: string;
  path?: string;
  name?: string;
  files?: Array<{ path?: string }>;
  links?: string[];
  width?: number;
  height?: number;
  tags?: string[];
  /** 置顶标记（2026-11-11 FR3）：渲染层消费（分区/常显按钮） */
  pinned?: boolean;
  pinnedAt?: number;
  /** 用户备注（2026-12-16 手边面板）：挂条目、全视图可见 */
  note?: string;
  /** 软删除时间（2026-12-16 回收站）：回收站条目带此字段 */
  trashedAt?: number;
  /** 手动新建待办的宿主条目（2026-12-07）：仅待办视图可见，剪贴板列表与统计一律排除 */
  origin?: 'manual';
  /** 展开状态持久化到 item 对象：列表重渲染传入同一引用，状态不丢 */
  _expanded?: boolean;
  /** 文件预览卡展开态（2026-11-30，会话内存同 _expanded 模式） */
  _previewOpen?: boolean;
  /** 待办数据（2026-12-01 剪贴板转 Todo）：有此字段即为待办条目 */
  todo?: {
    title: string;
    dueText: string;
    dueLabel: string;
    priority: 'low' | 'medium' | 'high';
    tags: string[];
    completed: boolean;
    createdAt: number;
    sourceLine?: number;
    /** 到时间通知（2026-12-07）：true=提醒 / false=不提醒 / 缺省=有数值 dueAt 即提醒 */
    notify?: boolean;
    /** 已提醒的生效时间点（去重键；仅主进程写） */
    remindedFor?: number;
    /** 稍后提醒时间 epoch ms（仅主进程写） */
    snoozeUntil?: number;
  };
}

/** 渲染上下文（main.js 组装传入） */
interface RenderContext {
  t: (key: string, ...args: unknown[]) => string;
  timeStr: (ts: number) => string;
  enabledTags?: Set<string> | null;
  /** 当前搜索词（2026-11-02 T4 空态区分：非空且有过滤结果为空 = 无匹配空态） */
  searchQuery?: string;
  /** 已忽略自动提示的条目 id 集合（2026-12-01 D1-B，逐条生效） */
  ignoredTodoIds?: Set<string>;
  /**
   * chip 类筛选（类型或标签）生效且搜索词为空（2026-12-07 spec R9）：
   * 空态分支据此显示「没有符合筛选的条目」+ 清除筛选按钮；搜索词非空时仍走 noMatch。
   */
  activeFilter?: boolean;
  /** 面板元素显隐（2026-12-07 小M 拍板）：main.ts 经 getter 注入实时值；缺省 undefined 视为显示（归一口径 !== false） */
  showDateGroups?: boolean;
  /** 面板元素显隐（2026-12-07）：false 时条目卡片不渲染标签片（纯装饰）；筛选浮层标签筛选不受影响 */
  showTagChips?: boolean;
  /** 回收站视图（2026-12-16）：true 时删除按钮改「永久删除」语义 + 显示恢复按钮；备注只读 */
  isTrash?: boolean;
  /**
   * 条目标签 chip 点击筛选（2026-12-17）：当前所有生效的标签 id（筛选条单选 ∪ 条目 chip 多选）。
   * chip 命中该集合时加 active 态；未传/空集时不加。
   */
  activeTagFilterIds?: ReadonlySet<string>;
  /**
   * 条目标签 chip 是否可点击（2026-12-17）：仅剪贴板视图为 true。
   * 其它视图（待办/手边/回收站）不提供筛选能力，chip 保持纯展示，避免点击后无反应的困惑。
   */
  tagChipFilterable?: boolean;
}

/** 交互回调（事件委托入口由 main.js 或 container 委托注册） */
interface RenderHandlers {
  onCopy?: (item: ClipboardItem, el: HTMLElement) => Promise<void>;
  onSimulateInput?: (item: ClipboardItem, el: HTMLElement) => void;
  onRemove?: (item: ClipboardItem) => Promise<void>;
  /** 置顶 toggle（2026-11-11 FR1）：容器委托派发（data-pin-btn） */
  onTogglePin?: (item: ClipboardItem) => Promise<void> | void;
  /** 无匹配空态的「清除搜索」快捷操作（2026-11-02 R3） */
  onClearSearch?: () => void;
  /** 清除 chip 类筛选（类型 + 标签，不动搜索词）（2026-12-07 spec R9：供筛选空态按钮回调） */
  onClearFilters?: () => void;
  /** 自动识别询问条「添加」→ 打开确认卡片（2026-12-01） */
  onAutoTodo?: (item: ClipboardItem) => void;
  /** 忽略某条自动提示（2026-12-01，逐条生效） */
  onIgnoreTodo?: (item: ClipboardItem) => void;
  /** 待办勾选框 toggle（2026-12-01） */
  onToggleTodo?: (item: ClipboardItem) => void;
  /** 编辑条目备注（2026-12-16 手边面板）：容器委托 data-note-btn */
  onEditNote?: (item: ClipboardItem) => void;
  /** 回收站恢复条目（2026-12-16）：容器委托 data-restore-btn */
  onRestore?: (item: ClipboardItem) => void;
  /** 条目标签 chip 点击筛选（2026-12-17）：容器委托 data-tag-filter；多级交集切换 */
  onFilterByTag?: (tagId: string) => void;
}

/** builder 返回（preview 元素 + meta 文案 + 额外元素如展开按钮） */
interface BuildResult {
  previewEl: HTMLElement;
  metaText?: string;
  extraEls?: HTMLElement[];
}

/**
 * 工具：把长文本按可见宽度截断（中文按 2 字符宽、英文按 1）
 */
function formatPreview(text: ClipboardItem['text'], maxUnits = 80, maxLines = 3): string {
  if (!text) return '';
  // 统一换行符，去除首尾空行
  const normalized = String(text).replace(/\r\n/g, '\n').trim();
  if (!normalized) return '';

  const lines = normalized.split('\n');

  // 计算固定"字符宽"辅助函数
  function displayWidth(s: string): number {
    let w = 0;
    for (const ch of s) {
      w += (ch.charCodeAt(0) > 255 ? 2 : 1); // 中文/全角算 2，半角算 1
    }
    return w;
  }

  // 单行 + 短文本：直接返回
  if (lines.length === 1 && displayWidth(normalized) <= maxUnits) {
    return normalized;
  }

  // 截断单行到 maxUnits
  function truncateLine(line: string): string {
    let w = 0;
    let out = '';
    for (const ch of line) {
      const cw = ch.charCodeAt(0) > 255 ? 2 : 1;
      if (w + cw > maxUnits) break;
      w += cw;
      out += ch;
    }
    return out;
  }

  // 多行：取前 maxLines 行
  const shownLines = lines.slice(0, maxLines);
  const result = shownLines.map(truncateLine).join('\n');

  // 标记是否还有更多内容
  const totalLines = lines.length;
  const hasMoreLines = totalLines > maxLines;
  const lastLineTruncated = shownLines.length > 0 &&
    displayWidth(shownLines[shownLines.length - 1]) > displayWidth(truncateLine(shownLines[shownLines.length - 1]));

  if (hasMoreLines || lastLineTruncated) {
    return result + ' …';
  }
  return result;
}

/**
 * 判断文本是否值得折叠：折叠必须有足够收益（省下至少一整行），
 * 否则直接全文显示——只截几个字符的「假折叠」比不折叠更糟糕
 * （多一个按钮、多一次点击，只换来几个字母的省略，17:39 用户反馈）
 */
function isTruncated(text: ClipboardItem['text'], maxUnits = 80, maxLines = 3): boolean {
  if (!text) return false;
  const normalized = String(text).replace(/\r\n/g, '\n').trim();
  if (!normalized) return false;
  const lines = normalized.split('\n');
  const displayW = (s: string): number => {
    let w = 0;
    for (const ch of s) w += (ch.charCodeAt(0) > 255 ? 2 : 1);
    return w;
  };

  // 行数超限：只有「超出部分足够多」（至少再省一整行）才值得折叠。
  // 例：4 行内容折叠成 3 行只省 1 行，但若第 4 行只有几个字符则不值得。
  if (lines.length > maxLines) {
    const dropped = lines.slice(maxLines);
    const droppedWidth = dropped.reduce((sum, l) => sum + displayW(l), 0) + (dropped.length - 1); // + 换行宽
    // 超出行总宽度 ≥ 预览区一行宽（≈maxUnits）才折叠
    if (droppedWidth >= maxUnits) return true;
    // 超出行虽短，但总行数明显多（≥2 行）也折叠
    return dropped.length >= 2;
  }

  // 单行/行数未超：只有宽度超限明显（超过 maxUnits 的 1.15 倍，即至少能省
  // 出一个可感知的省略号+尾部内容）才折叠；81~92 这种擦边内容直接全文显示。
  for (const line of lines) {
    if (displayW(line) > Math.floor(maxUnits * 1.15)) return true;
  }
  return false;
}

/**
 * 根据文件名/路径得到对应的分类图标（emoji）
 * 按扩展名映射，覆盖常见类型；未知类型回退到通用文件图标。
 */
function fileIcon(name: string): string {
  const n = String(name || '').toLowerCase();
  // 文件夹（路径以分隔符结尾或无扩展名的目录）
  if (n.endsWith('/') || n.endsWith('\\')) return '📁';

  // 按扩展名匹配
  const ext = n.includes('.') ? n.split('.').pop() ?? '' : '';

  // 图片
  if (['png', 'jpg', 'jpeg', 'gif', 'bmp', 'svg', 'webp', 'ico', 'tiff', 'psd', 'raw'].includes(ext)) return '🖼️';
  // 视频
  if (['mp4', 'mkv', 'avi', 'mov', 'wmv', 'flv', 'webm', 'm4v', 'mpg', 'mpeg'].includes(ext)) return '🎬';
  // 音频
  if (['mp3', 'wav', 'flac', 'aac', 'ogg', 'm4a', 'wma', 'mid', 'midi'].includes(ext)) return '🎵';
  // 压缩包
  if (['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'lzma', 'tgz'].includes(ext)) return '📦';
  // 代码
  if (['js', 'ts', 'jsx', 'tsx', 'py', 'java', 'c', 'cpp', 'h', 'hpp', 'cs', 'go', 'rs', 'rb', 'php', 'swift', 'kt', 'sh', 'bat', 'ps1', 'html', 'css', 'scss', 'less', 'json', 'xml', 'yml', 'yaml', 'sql', 'vue', 'dart', 'lua', 'r'].includes(ext)) return '💻';
  // 文档
  if (['pdf', 'doc', 'docx', 'txt', 'md', 'rtf', 'odt', 'pages'].includes(ext)) return '📄';
  // 表格
  if (['xls', 'xlsx', 'csv', 'ods', 'numbers'].includes(ext)) return '📊';
  // 演示
  if (['ppt', 'pptx', 'odp', 'key'].includes(ext)) return '📽️';
  // 可执行文件
  if (['exe', 'msi', 'apk', 'app', 'dmg', 'deb', 'rpm', 'bin', 'sh', 'bat', 'cmd', 'com'].includes(ext)) return '⚙️';
  // 字体
  if (['ttf', 'otf', 'woff', 'woff2', 'eot', 'fon'].includes(ext)) return '🔤';
  // 数据库
  if (['db', 'sqlite', 'sqlite3', 'mdb', 'accdb'].includes(ext)) return '🗄️';
  // 可执行脚本已在上方，这里处理无扩展名
  if (!ext) return '📁';

  // 默认
  return '📄';
}

/**
 * 标签 chips 展示常量（2026-09-09 自动打标签；v2 2026-09-10 扩 12 类）。
 * 顺序与 src/common/tag-utils.js 的 TAG_PRIORITY 保持一致（识别在主进程完成，
 * 渲染层只消费 item.tags；此处仅为防御性重排与白名单过滤，不重复识别）。
 */
const TAG_DISPLAY_PRIORITY = [
  'sensitive', 'vuln', 'otp', 'urlcred', 'bankcard', 'idcard', 'tracking', 'phone',
  'cmd', 'stack', 'config', 'meeting', 'todo', 'ip', 'ippub', 'hash', 'uuid',
  'color', 'address', 'link', 'email', 'snippet', 'path',
];
/** 条目上最多展示的 chip 数，超出以 "+N" 溢出计数 */
const TAG_CHIPS_MAX = 2;

/**
 * 构建条目标签 chips（2026-12-17：条目 chip 可直接点击筛选，多级交集）。
 * 仅 ctx.tagChipFilterable 时 chip 带 data-tag-filter 供容器委托；非筛选视图仍是纯展示 span。
 * 过滤 disabled 类型（ctx.enabledTags）→ 按 TAG_PRIORITY 取前 TAG_CHIPS_MAX 个 + "+N"。
 * "+N" 溢出 chip 自身不可点（语义是计数，非单个标签）。
 */
function buildTagChips(item: ClipboardItem, ctx: RenderContext): HTMLElement | null {
  const tags = Array.isArray(item.tags) ? item.tags : [];
  if (tags.length === 0) return null;
  const allowed = ctx.enabledTags ?? null;
  const visible = tags
    .filter(id => TAG_DISPLAY_PRIORITY.includes(id) || tagRulesCache.some(r => r.id === id))
    .filter(id => !allowed || allowed.has(id));
  if (visible.length === 0) return null;
  visible.sort((a, b) =>
    TAG_DISPLAY_PRIORITY.indexOf(a) - TAG_DISPLAY_PRIORITY.indexOf(b));
  const shown = visible.slice(0, TAG_CHIPS_MAX);
  const overflow = visible.length - shown.length;

  const wrap = document.createElement('span');
  wrap.className = 'tag-chips';
  const activeIds = ctx.activeTagFilterIds;
  for (const id of shown) {
    const chip = document.createElement('span');
    // 2026-12-01 item 视觉对齐 demo：每类标签单独 class，CSS 按语义上色
    // （sensitive 仍保留 tag-chip--sensitive 供既有测试/主题规则识别）
    const isActive = !!(activeIds && activeIds.has(id));
    const clickable = ctx.tagChipFilterable !== false;
    chip.className = 'tag-chip tag-chip--' + id
      + (clickable ? ' tag-chip--filterable' : '')
      + (isActive ? ' tag-chip--active' : '');
    const rule = tagRulesCache.find(r => r.id === id);
    chip.textContent = rule ? rule.name : ctx.t(tagI18nKey(id));
    // 2026-12-17 条目标签点击筛选：data-tag-filter 供容器委托读取；
    // 同标签再点取消由渲染层 toggle 回调处理，不在这里绑定逐元素监听（PROJECT.md 委托纪律）
    if (clickable) {
      chip.dataset.tagFilter = id;
      chip.setAttribute('role', 'button');
      chip.setAttribute('aria-pressed', String(isActive));
      chip.title = ctx.t('tagChipFilterHint', chip.textContent);
    }
    wrap.appendChild(chip);
  }
  if (overflow > 0) {
    const more = document.createElement('span');
    more.className = 'tag-chip tag-chip--more';
    more.textContent = '+' + overflow;
    more.title = visible.slice(TAG_CHIPS_MAX).map(id => {
      const rule = tagRulesCache.find(r => r.id === id);
      return rule ? rule.name : ctx.t(tagI18nKey(id));
    }).join('、');
    wrap.appendChild(more);
  }
  return wrap;
}

/** 条目类型 → DOM 构建器映射（新增类型只需在此注册） */
interface ItemBuildersMap {
  [type: string]: (item: ClipboardItem, ctx: RenderContext) => BuildResult;
}

/**
 * 各条目类型的 DOM 构建器。
 * 每个 builder 返回 { previewEl, metaText, extraEls }。
 * 后续新增类型只需在此注册。
 */
const ItemBuilders: ItemBuildersMap = {
  /**
   * 文本类型
   */
  text(item: ClipboardItem, ctx: RenderContext): BuildResult {
    const previewEl = document.createElement('pre');
    previewEl.className = 'preview preview--text';

    const needsExpand = isTruncated(item.text, 80, 3);
    // 展开状态从 item 对象恢复（列表重渲染传入同一引用，状态不丢）
    let expanded = !!item._expanded;

    function renderText(): void {
      const rawText = String(item.text || '');
      const isWhitespaceOnly = rawText.length > 0 && /^\s+$/.test(rawText);
      if (isWhitespaceOnly) {
        // 用可见转义符展示，避免连续空格/换行在界面上“消失”。
        // 使用编辑器常见的“显示空白”符号：空格␠、Tab⇥、换行↵。
        // CRLF 作为一个换行标记展示，避免出现“␍↵”两个符号。
        const visible = rawText.replace(/\r\n|\n|\r|\t| /g, (token) => {
          if (token === ' ') return '␠';
          if (token === '\t') return '⇥';
          return '↵\n';
        });
        previewEl.textContent = `[空白字符 × ${rawText.length}]\n${visible}`;
        previewEl.classList.add('preview--whitespace');
        previewEl.title = '这是有效的空白字符内容，双击仍会粘贴原始空白字符';
        return;
      }
      previewEl.classList.remove('preview--whitespace', 'preview--text--expanded');
      previewEl.title = '';
      // 判定不折叠 → 直接全文（否则 81 字符内容被截到 80 且无展开按钮可救，
      // 与 isTruncated 的「折叠必须有收益」判定联动）
      previewEl.textContent = (expanded || !needsExpand) ? rawText : formatPreview(rawText, 80, 3);
      if (expanded) previewEl.classList.add('preview--text--expanded');
      // 链接条目：预览区 hover 显示完整 URL（截断显示时）
      if (item.links && item.links.length === 1 && !isWhitespaceOnly) {
        previewEl.title = item.links[0];
      }
    }
    renderText();

    // Ctrl+单击 / 🌐 按钮：在默认浏览器打开链接（A+B 方案）
    // 仅对链接条目生效；多 URL 条目按钮变为「提取链接」弹清单。
    if (item.links && item.links.length > 0 && window.clipboardAPI && window.clipboardAPI.openExternal) {
      const openLink = async (e: Event): Promise<void> => {
        e.stopPropagation();
        if (item.links && item.links.length === 1) {
          await window.clipboardAPI.openExternal(item.links[0]);
        } else if (item.links) {
          showLinkPicker(item.links);
        }
      };
      previewEl.addEventListener('click', (e: Event) => {
        if ((e as MouseEvent).ctrlKey) openLink(e);
      });
      previewEl.classList.add('text-link');
      previewEl.title = item.links.length === 1
        ? `Ctrl+单击 或点 🌐 在浏览器打开\n${item.links[0]}`
        : 'Ctrl+单击 提取链接（含多个 URL）';
    }

    // 超长文本：加「展开/收起」切换按钮（作为 preview 的兄弟节点）
    let toggleBtn: HTMLButtonElement | null = null;
    if (needsExpand) {
      toggleBtn = document.createElement('button');
      toggleBtn.className = 'expand-btn';
      toggleBtn.innerHTML = `<span class="expand-icon">▼</span><span>${ctx.t('expand')}</span>`;
      toggleBtn.addEventListener('click', (e: Event) => {
        e.stopPropagation();
        expanded = !expanded;
        toggleBtn!.innerHTML = expanded
          ? `<span class="expand-icon">▲</span><span>${ctx.t('collapse')}</span>`
          : `<span class="expand-icon">▼</span><span>${ctx.t('expand')}</span>`;
        renderText();
        // 展开状态持久化到 item 对象：列表重渲染（pushHistory 触发）传入的是
        // 同一个 item 引用，新渲染的条目自动恢复展开状态（否则一粘贴就收回折叠）
        item._expanded = expanded;
      });
    }

    return {
      previewEl,
      extraEls: toggleBtn ? [toggleBtn] : [],
      metaText: `${ctx.timeStr(item.timestamp)} · ${ctx.t('chars', item.length)}`,
    };
  },

  /**
   * 图片类型
   */
  image(item: ClipboardItem, ctx: RenderContext): BuildResult {
    const previewEl = document.createElement('div');
    previewEl.className = 'preview preview--image';
    const img = document.createElement('img');
    img.src = item.dataUrl || item.path || '';
    img.alt = item.name || 'image';
    img.loading = 'lazy';
    previewEl.appendChild(img);

    // 单击缩略图 → lightbox（2026-11-30 图片放大，方案 §4.1 D2A 双入口之一）。
    // 250ms 延迟定时器同 file 行 L411-421 模式：双击粘贴到来即取消，互不误触。
    previewEl.classList.add('image-lightbox-link');
    previewEl.title = '单击查看大图（双击粘贴）';
    previewEl.style.cursor = 'zoom-in';
    previewEl.addEventListener('click', (e: Event) => {
      e.stopPropagation();
      const link = previewEl as HTMLElement & { _lightboxTimer?: number | null; _lightboxOpenedAt?: number };
      // 双击 = click×2 + dblclick（2026-12-10 双击粘贴弹出大图修复）：
      // 第二次 click 若直接覆盖 _lightboxTimer，第一次的 timer 成孤儿——dblclick 只清得到
      // 最后一个引用，250ms 后孤儿照样 openLightbox。设新 timer 前必须先清旧的。
      if (link._lightboxTimer) { clearTimeout(link._lightboxTimer); link._lightboxTimer = null; }
      // 第二击（detail>=2）不再排新 timer，交给 dblclick 清第一击的；
      // 慢速双击（两击间隔 >250ms）时第一击 timer 已触发，这里补关刚打开的 lightbox。
      const detail = (e as MouseEvent).detail;
      if (detail >= 2) {
        if (link._lightboxOpenedAt && Date.now() - link._lightboxOpenedAt < 800) {
          const w0 = window as unknown as { closeLightbox?: () => void };
          if (typeof w0.closeLightbox === 'function') w0.closeLightbox();
        }
        return;
      }
      link._lightboxTimer = window.setTimeout(() => {
        link._lightboxTimer = null;
        link._lightboxOpenedAt = Date.now();
        const w = window as unknown as { openLightbox?: (item: ClipboardItem) => void };
        if (typeof w.openLightbox === 'function') w.openLightbox(item);
      }, 250);
    });

    return {
      previewEl,
      metaText: `${ctx.timeStr(item.timestamp)} · ${ctx.t('image')} ${item.width ? item.width + '×' + item.height : ''}`,
    };
  },

  /**
   * 文件类型
   */
  file(item: ClipboardItem, ctx: RenderContext): BuildResult {
    const previewEl = document.createElement('div');
    previewEl.className = 'preview preview--file';

    const files = item.files || [];
    if (files.length > 1) {
      // 多文件：显示文件夹图标 + 数量
      const icon = document.createElement('span');
      icon.className = 'file-icon';
      icon.textContent = '📁';
      const name = document.createElement('span');
      name.className = 'file-name';
      name.textContent = `${files.length} 个文件`;
      previewEl.appendChild(icon);
      previewEl.appendChild(name);

      // 多文件条目点击时定位到第一个文件。
      const firstFilePath = files[0] && files[0].path;
      if (firstFilePath) {
        previewEl.classList.add('file-link');
        previewEl.title = '在 Explorer 中打开文件位置（第一个文件）';
        previewEl.addEventListener('click', (e: Event) => {
          e.stopPropagation();
          const link = previewEl as HTMLElement & { _openFileTimer?: number | null };
          // 双击=click×2+dblclick：先清旧 timer，避免第二次 click 覆盖引用后
          // 第一次的孤儿 timer 在 250ms 后弹 Explorer（与双击粘贴冲突，2026-12-10）。
          if (link._openFileTimer) { clearTimeout(link._openFileTimer); link._openFileTimer = null; }
          if ((e as MouseEvent).detail >= 2) return; // 第二击不排新 timer
          link._openFileTimer = window.setTimeout(() => {
            link._openFileTimer = null;
            window.clipboardAPI.openFileLocation(firstFilePath).catch(() => {});
          }, 250);
        });
      }
    } else {
      // 单文件：先显示扩展名分类 emoji，再异步加载真实系统图标替换
      const filePath = item.path || (item.files && item.files[0] ? item.files[0].path : '') || '';
      const icon = document.createElement('span');
      icon.className = 'file-icon';
      icon.textContent = fileIcon(item.name || filePath);

      const name = document.createElement('span');
      name.className = 'file-name';
      name.textContent = item.name || filePath || 'file';

      previewEl.appendChild(icon);
      previewEl.appendChild(name);

      // 单击文件预览：在 Explorer 中打开并定位到对应文件。
      if (filePath) {
        previewEl.classList.add('file-link');
        previewEl.title = '在 Explorer 中打开文件位置';
        previewEl.addEventListener('click', (e: Event) => {
          e.stopPropagation();
          // 延迟单击动作，给条目的双击粘贴留出识别时间。
          const link = previewEl as HTMLElement & { _openFileTimer?: number | null };
          // 双击=click×2+dblclick（2026-12-10）：设新 timer 前先清旧的，
          // 否则第二次 click 覆盖引用→第一次的孤儿 timer 250ms 后弹 Explorer。
          if (link._openFileTimer) { clearTimeout(link._openFileTimer); link._openFileTimer = null; }
          if ((e as MouseEvent).detail >= 2) return; // 第二击不排新 timer
          link._openFileTimer = window.setTimeout(async () => {
            link._openFileTimer = null;
            const result = await window.clipboardAPI.openFileLocation(filePath);
            if (!result || !result.ok) console.warn(result && result.error ? result.error : '打开文件失败');
          }, 250);
        });
      }

      // 异步加载真实系统图标（Windows 上能拿到 .exe 等文件的内置图标）
      if (filePath && window.clipboardAPI && window.clipboardAPI.getFileIcon) {
        window.clipboardAPI.getFileIcon(filePath).then((dataUrl: string | null) => {
          // 竞态保护：列表可能已被重新渲染，icon 已脱离 DOM，此时放弃（新一轮会重新请求）
          if (!dataUrl || !icon.isConnected) return;
          const img = document.createElement('img');
          img.className = 'file-icon-img';
          img.src = dataUrl;
          img.alt = item.name || 'file';
          icon.replaceWith(img);
        }).catch(() => { /* 加载失败保留 emoji */ });
      }
    }

    return {
      previewEl,
      metaText: `${ctx.timeStr(item.timestamp)} · ${ctx.t('file')}`,
    };
  },

  /**
   * 富文本类型（预留）
   */
  'rich-text'(item: ClipboardItem, ctx: RenderContext): BuildResult {
    const previewEl = document.createElement('div');
    previewEl.className = 'preview preview--rich';
    previewEl.textContent = formatPreview(item.plainText || item.text, 80, 3);
    return {
      previewEl,
      metaText: `${ctx.timeStr(item.timestamp)} · ${ctx.t('richText')}`,
    };
  },
};

/**
 * 日期分组线：自然日变化处插入（列表新→旧排列，相邻条目日期不同即新组开始）。
 * 标签规则：今天 / 昨天 / 本年内 MM-DD / 跨年 YYYY-MM-DD。
 */
function buildDateDivider(date: Date, ctx: RenderContext): HTMLElement {
  const now = new Date();
  const pad = (n: number): string => String(n).padStart(2, '0');
  const sameDay = (a: Date, b: Date): boolean => a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);

  let label: string;
  if (sameDay(date, now)) {
    label = ctx.t('today');
  } else if (sameDay(date, yesterday)) {
    label = ctx.t('yesterday');
  } else if (date.getFullYear() === now.getFullYear()) {
    label = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  } else {
    label = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }

  const div = document.createElement('div');
  div.className = 'date-divider';
  // label 只有翻译词/数字日期，无用户输入，innerHTML 安全
  div.innerHTML = `<span class="date-divider-line"></span>` +
    `<span class="date-divider-label"></span>` +
    `<span class="date-divider-line"></span>`;
  const labelEl = div.querySelector('.date-divider-label');
  if (labelEl) labelEl.textContent = label;
  return div;
}

/**
 * 渲染历史列表
 */
// ==================== 分页渲染（2026-11-02 R1 打回项：初始 50 条 + 滚动加载） ====================
// 验证轮 R1（高）：500 条全量 innerHTML = 3000 DOM 节点。降级路径（plan 已批准）：
// 初始渲染最近 PAGE_SIZE 条，滚动接近底部时追加下一批——不碰分组线/展开状态/dock。
const PAGE_SIZE = 50;
let pageRendered = PAGE_SIZE; // 已渲染条数（含分组线不计）
let pageListRef: HTMLElement | null = null; // 当前列表容器（滚动监听挂这里）
let pageCtxRef: RenderContext | null = null;
let pageHandlersRef: RenderHandlers | null = null;
let pageHistoryRef: ClipboardItem[] | null = null;

function renderHistory(
  container: HTMLElement & { _dblclickDelegated?: boolean },
  history: ClipboardItem[] | null,
  handlers: RenderHandlers,
  ctx: RenderContext
): void {
  // 双击粘贴改用事件委托（挂在 container 上）：粘贴成功后 pushHistory 会全量重建
  // innerHTML，逐元素绑定的 dblclick 会随旧 DOM 一起销毁，连续双击的第二击事件丢失
  // （16:50「只有第一条成功」根因之一）。委托到 container 则重建不影响事件。
  if (!container._dblclickDelegated) {
    container._dblclickDelegated = true;
    // 「加载更多」委托（R1）：每次点击追加 PAGE_SIZE 条（全量重渲染，复用既有路径）
    container.addEventListener('click', (e: Event) => {
      const target = e.target as HTMLElement | null;
      // 条目标签 chip 点击筛选（2026-12-17）：data-tag-filter 命中即派发。
      // 必须 stopPropagation：chip 在 .item 内，避免同一次点击被上层当作条目操作/双击粘贴前奏
      const tagChipHit = target ? target.closest<HTMLElement>('[data-tag-filter]') : null;
      if (tagChipHit && handlers.onFilterByTag) {
        e.stopPropagation();
        const tagId = tagChipHit.dataset.tagFilter;
        if (tagId) handlers.onFilterByTag(tagId);
        return;
      }
      // 置顶 toggle 委托（2026-11-11 FR1）：data-pin-btn 命中即派发，不逐条绑
      const pinHit = target ? target.closest('[data-pin-btn]') : null;
      if (pinHit) {
        const itemEl = pinHit.closest('.item') as (HTMLElement & { _itemData?: ClipboardItem }) | null;
        if (itemEl && itemEl._itemData && handlers.onTogglePin) handlers.onTogglePin(itemEl._itemData);
        return;
      }
      // 剪贴板转 Todo（2026-12-01）三个委托入口：添加 / 忽略 / 勾选；均 stopPropagation 语义
      //（委托在 container 上，事件已冒泡至此，直接派发即可，不触发 dblclick 粘贴）
      const todoAddHit = target ? target.closest('[data-todo-add]') : null;
      if (todoAddHit) {
        const itemEl = todoAddHit.closest('.item') as (HTMLElement & { _itemData?: ClipboardItem }) | null;
        if (itemEl && itemEl._itemData && handlers.onAutoTodo) handlers.onAutoTodo(itemEl._itemData);
        return;
      }
      const todoIgnoreHit = target ? target.closest('[data-todo-ignore]') : null;
      if (todoIgnoreHit) {
        const itemEl = todoIgnoreHit.closest('.item') as (HTMLElement & { _itemData?: ClipboardItem }) | null;
        if (itemEl && itemEl._itemData && handlers.onIgnoreTodo) handlers.onIgnoreTodo(itemEl._itemData);
        return;
      }
      const todoCheckHit = target ? target.closest('[data-todo-check]') : null;
      if (todoCheckHit) {
        const itemEl = todoCheckHit.closest('.item') as (HTMLElement & { _itemData?: ClipboardItem }) | null;
        if (itemEl && itemEl._itemData && handlers.onToggleTodo) handlers.onToggleTodo(itemEl._itemData);
        return;
      }
      // 备注编辑（2026-12-16 手边面板）：data-note-btn 命中即派发
      const noteHit = target ? target.closest('[data-note-btn]') : null;
      if (noteHit) {
        const itemEl = noteHit.closest('.item') as (HTMLElement & { _itemData?: ClipboardItem }) | null;
        if (itemEl && itemEl._itemData && handlers.onEditNote) handlers.onEditNote(itemEl._itemData);
        return;
      }
      // 回收站恢复（2026-12-16）：data-restore-btn 命中即派发
      const restoreHit = target ? target.closest('[data-restore-btn]') : null;
      if (restoreHit) {
        const itemEl = restoreHit.closest('.item') as (HTMLElement & { _itemData?: ClipboardItem }) | null;
        if (itemEl && itemEl._itemData && handlers.onRestore) handlers.onRestore(itemEl._itemData);
        return;
      }
      if (!target || !target.closest('[data-load-more]')) return;
      pageRendered = Math.min(pageRendered + PAGE_SIZE, (pageHistoryRef || []).length);
      if (pageListRef && pageHistoryRef && pageCtxRef && pageHandlersRef) {
        renderHistory(pageListRef, pageHistoryRef, pageHandlersRef, pageCtxRef);
      }
    });
    container.addEventListener('dblclick', (e: Event) => {
      const target = e.target as HTMLElement | null;
      if (target && target.closest('.actions')) return;
      if (target && target.closest('.expand-btn')) return;
      // 条目标签 chip（2026-12-17）：点标签是筛选手势，双击也不得落到「双击粘贴」
      if (target && target.closest('[data-tag-filter]')) return;
      // 剪贴板转 Todo（2026-12-01）：todo 控件的双击不得落到「双击粘贴」主手势
      if (target && target.closest('[data-todo-add], [data-todo-ignore], [data-todo-check], .auto-todo-hint, .manual-todo-btn, .todo-sensitive-confirm, [data-note-btn], [data-restore-btn]')) return;
      // 图片缩略图 250ms lightbox 定时器取消（2026-11-30）：双击=粘贴，
      // 单击放大不触发（与 file-link 同款防双击冲突模式）
      const imgLink = target ? target.closest<HTMLElement & { _lightboxTimer?: number | null }>('.image-lightbox-link') : null;
      if (imgLink && imgLink._lightboxTimer) {
        clearTimeout(imgLink._lightboxTimer);
        imgLink._lightboxTimer = null;
      }
      const itemEl = target ? target.closest<HTMLElement & { _itemData?: ClipboardItem }>('.item') : null;
      if (!itemEl || !itemEl._itemData) return;
      if (handlers.onSimulateInput) {
        handlers.onSimulateInput(itemEl._itemData, itemEl);
      }
    });
  }

  if (!history || history.length === 0) {
    // 空态区分（2026-11-02 T4）：搜索/筛选导致的无匹配 ≠ 真空历史
    const q = (ctx.searchQuery || '').trim();
    if (q) {
      container.innerHTML = `<div class="empty empty--no-match">${ctx.t('noMatch', q)}</div>`;
      // R3（2026-11-02）：无匹配空态附「清除搜索」快捷操作（经 handlers 回调清词）
      if (handlers.onClearSearch) {
        const clearBtn = document.createElement('button');
        clearBtn.className = 'clear-search-btn';
        clearBtn.type = 'button';
        clearBtn.textContent = ctx.t('clearSearch');
        clearBtn.addEventListener('click', (e: Event) => {
          e.stopPropagation();
          handlers.onClearSearch!();
        });
        container.appendChild(clearBtn);
      }
    } else if (ctx.activeFilter) {
      // 筛选空态（2026-12-07 spec R9 / D-03）：类型或标签筛选生效但无匹配。
      // 此前误落到 t('empty')「暂无剪贴板历史」，让用户误以为历史被清空。
      // 优先级：搜索词非空 → 上方 noMatch（不动）；仅 chip 筛选 → 本分支。
      container.innerHTML = `<div class="empty empty--no-match empty--filter">${ctx.t('noMatchFilter')}</div>`;
      if (handlers.onClearFilters) {
        const clearBtn = document.createElement('button');
        clearBtn.className = 'clear-filters-btn';
        clearBtn.type = 'button';
        clearBtn.textContent = ctx.t('clearFilters');
        clearBtn.addEventListener('click', (e: Event) => {
          e.stopPropagation();
          handlers.onClearFilters!();
        });
        container.appendChild(clearBtn);
      }
    } else {
      container.innerHTML = `<div class="empty">${ctx.t('empty')}</div>`;
    }
    return;
  }

  container.innerHTML = '';

  // 分页渲染（R1）：只画前 pageRendered 条，剩余留待滚动加载
  pageListRef = container;
  pageCtxRef = ctx;
  pageHandlersRef = handlers;
  pageHistoryRef = history;
  // 置顶分区（2026-11-11 FR2/D2）：置顶区恒全量渲染（≤10 条），分页只作用于普通区
  const pinnedItems = history.filter((i) => i.pinned);
  const normalItems = history.filter((i) => !i.pinned);
  pageHistoryRef = normalItems;

  // 条目元素构建（原 for 循环体提取：置顶区与普通区共用同一构建路径）
  const buildItemEl = (item: ClipboardItem): HTMLElement => {
    const type = item.type || 'text';
    const builder = ItemBuilders[type] || ItemBuilders.text;

    // 构建条目（item._expanded 展开状态在 builder 内读取）
    const { previewEl, metaText, extraEls } = builder(item, ctx);

    const div = document.createElement('div');
    div.className = 'item';
    // 类型高亮条（2026-10-30 UI v3）：按首个内置标签着色，两侧常驻（CSS --bar-color/--bar-i）
    const tagUtilsApi = (window as unknown as { __clipSenseTagUtils?: { pickBarTag?: (tags: string[]) => string | null } }).__clipSenseTagUtils;
    const barTag = (tagUtilsApi && typeof tagUtilsApi.pickBarTag === 'function')
      ? tagUtilsApi.pickBarTag(item.tags || [])
      : ((item.tags || []).find((t) => t === 'link' || t === 'email' || t === 'otp' || t === 'snippet') || null);
    if (barTag) div.classList.add('item--' + barTag);
    if (item.pinned) div.classList.add('item--pinned'); // FR1 置顶标识（2026-11-11）
    (div as HTMLElement & { _itemData?: ClipboardItem })._itemData = item;   // 事件委托用：重建后新元素仍带数据引用

    const meta = document.createElement('div');
    meta.className = 'meta';
    // meta 行 = meta-text（原 metaText 文案）+ 标签 chips（2026-09-09 自动打标签）
    const metaTextEl = document.createElement('span');
    metaTextEl.className = 'meta-text';
    metaTextEl.textContent = metaText || '';
    meta.appendChild(metaTextEl);
    const chipsEl = ctx.showTagChips === false ? null : buildTagChips(item, ctx);
    if (chipsEl) meta.appendChild(chipsEl);
    // 重复内容计数（2026-09-17）：同一内容第 N 次进入剪贴板，≥2 次才显示
    const copyCount = item.count || 1;
    if (copyCount > 1) {
      const countEl = document.createElement('span');
      countEl.className = 'copy-count';
      countEl.textContent = '×' + copyCount;
      countEl.title = (ctx.t('timesCopied') || '已复制 {n} 次').replace('{n}', String(copyCount));
      meta.appendChild(countEl);
    }
    // 用户备注（2026-12-16 手边面板）：挂条目、全视图可见。
    // 有备注时显示 📝 chip（回收站视图只读）；无备注时在非回收站视图显示一个轻量「+备注」入口。
    if (item.note) {
      const noteEl = document.createElement('span');
      noteEl.className = 'item-note-chip' + (ctx.isTrash ? '' : ' editable');
      if (!ctx.isTrash) noteEl.setAttribute('data-note-btn', '');
      noteEl.textContent = '📝 ' + (item.note.length > 24 ? item.note.slice(0, 24) + '…' : item.note);
      noteEl.title = item.note + (ctx.isTrash ? '' : '\n点击编辑备注');
      meta.appendChild(noteEl);
    } else if (!ctx.isTrash) {
      const addNoteEl = document.createElement('button');
      addNoteEl.className = 'item-note-add';
      addNoteEl.setAttribute('data-note-btn', '');
      addNoteEl.type = 'button';
      addNoteEl.textContent = '+备注';
      addNoteEl.title = '为这条添加备注';
      meta.appendChild(addNoteEl);
    }
    // 悬停查看完整入库时间（列表内只显日期+时分秒，跨天条目日期已可见）
    meta.title = new Date(item.timestamp).toLocaleString(undefined, { hour12: false });

    // ===== 剪贴板转 Todo（2026-12-01）=====
    let autoTodoHint: HTMLElement | null = null; // 询问条延后到 meta 之后插入
    // 1) 待办条目：meta 行首插勾选框 + 状态徽标（勾选走 data-todo-check 委托）
    if (item.todo) {
      const check = document.createElement('button');
      check.className = 'todo-check' + (item.todo.completed ? ' done' : '');
      check.setAttribute('data-todo-check', '');
      check.type = 'button';
      check.textContent = item.todo.completed ? '☑' : '☐';
      check.title = item.todo.completed ? '标记为未完成' : '标记为已完成';
      check.setAttribute('aria-label', check.title);
      meta.insertBefore(check, meta.firstChild);
      const stateChip = document.createElement('span');
      stateChip.className = 'todo-state-chip' + (item.todo.completed ? ' done' : '');
      // 显式拼完整，避免 completed 时吞掉日期
      stateChip.textContent = item.todo.completed
        ? '已完成' + (item.todo.dueLabel ? ' · ' + item.todo.dueLabel : '')
        : '待办' + (item.todo.dueLabel ? ' · ' + item.todo.dueLabel : '');
      meta.insertBefore(stateChip, check.nextSibling);
      div.classList.add('item--todo');
      if (item.todo.completed) div.classList.add('item--todo-done');
    } else {
      // 2) 自动识别候选：meta 行尾插「✦ 转待办」徽标 + 条目内询问条
      const todoApi = (window as unknown as {
        __clipSenseTodoUtils?: {
          isAutoCandidate?: (item: { tags?: string[]; todo?: unknown; type?: string; text?: string; semanticScore?: number }) => boolean;
        };
      }).__clipSenseTodoUtils;
      const ignored = ctx.ignoredTodoIds && ctx.ignoredTodoIds.has(item.id);
      const candidate = typeof todoApi?.isAutoCandidate === 'function' && todoApi.isAutoCandidate(item);
      if (candidate) {
        const badge = document.createElement('button');
        badge.className = 'auto-todo-badge' + (ignored ? ' ignored' : '');
        badge.setAttribute('data-todo-add', '');
        badge.type = 'button';
        badge.textContent = ignored ? '转 Todo' : '✦ 转待办';
        badge.title = ignored ? '已忽略自动提示，仍可手动转换' : '检测到待办线索，点击转换为待办';
        badge.setAttribute('aria-label', badge.title);
        meta.appendChild(badge);

        if (!ignored) {
          const hint = document.createElement('div');
          hint.className = 'auto-todo-hint';
          const label = document.createElement('span');
          label.textContent = '检测到时间信息，可能想添加任务…';
          const addBtn = document.createElement('button');
          addBtn.className = 'auto-hint-add';
          addBtn.setAttribute('data-todo-add', '');
          addBtn.type = 'button';
          addBtn.textContent = '添加';
          const ignoreBtn = document.createElement('button');
          ignoreBtn.className = 'auto-hint-ignore';
          ignoreBtn.setAttribute('data-todo-ignore', '');
          ignoreBtn.type = 'button';
          ignoreBtn.textContent = '✕';
          ignoreBtn.title = '忽略此条自动提示';
          ignoreBtn.setAttribute('aria-label', ignoreBtn.title);
          hint.appendChild(label);
          hint.appendChild(addBtn);
          hint.appendChild(ignoreBtn);
          autoTodoHint = hint;
        }
      }
    }

    // 操作按钮
    const copyBtn = document.createElement('button');
    copyBtn.className = 'copy-btn';
    copyBtn.textContent = '\uE8C8'; // MDL2 Copy
    copyBtn.title = ctx.t('copy');
    copyBtn.addEventListener('click', async (e: Event) => {
      e.stopPropagation();
      if (handlers.onCopy) await handlers.onCopy(item, div);
    });

    const delBtn = document.createElement('button');
    delBtn.className = 'del-btn' + (ctx.isTrash ? ' purge-btn' : '');
    delBtn.textContent = '\uE74D'; // MDL2 Delete
    delBtn.title = ctx.isTrash ? '永久删除（不可恢复）' : '删除该条目';
    delBtn.addEventListener('click', async (e: Event) => {
      e.stopPropagation();
      if (handlers.onRemove) await handlers.onRemove(item);
    });

    const actions = document.createElement('div');
    actions.className = 'actions';
    if (!ctx.isTrash && typeof openQuickPanel === 'function') {
      const trigger = document.createElement('button');
      trigger.type = 'button';
      trigger.className = 'quick-trigger';
      trigger.title = '快捷操作';
      trigger.setAttribute('aria-label', trigger.title);
      trigger.setAttribute('aria-haspopup', 'dialog');
      trigger.addEventListener('click', e => {
        e.stopPropagation();
        void openQuickPanel(item.id, trigger);
      });
      actions.appendChild(trigger);
    }
    // 回收站视图（2026-12-16）：恢复按钮置前（主操作），删除按钮为永久删除
    if (ctx.isTrash) {
      const restoreBtn = document.createElement('button');
      restoreBtn.className = 'restore-btn';
      restoreBtn.setAttribute('data-restore-btn', '');
      restoreBtn.type = 'button';
      restoreBtn.textContent = '\uE7C3'; // MDL2 Undo
      restoreBtn.title = '恢复到剪贴板';
      restoreBtn.addEventListener('click', (e: Event) => {
        e.stopPropagation();
        if (handlers.onRestore) handlers.onRestore(item);
      });
      actions.appendChild(restoreBtn);
    }
    actions.appendChild(copyBtn);

    // 链接条目：操作区增加「🌐 打开」/「提取链接」按钮（方案 A）
    // links 常量提取：回调是独立作用域，item.links 窄化不穿透（TS18048）
    const links = item.links;
    if (links && links.length > 0 && window.clipboardAPI && window.clipboardAPI.openExternal) {
      const openBtn = document.createElement('button');
      openBtn.className = 'open-btn';
      openBtn.textContent = '\uE8A7'; // MDL2 OpenInNewWindow
      openBtn.title = links.length === 1
        ? `在默认浏览器打开\n${links[0]}`
        : `提取链接（${links.length} 个 URL）`;
      openBtn.addEventListener('click', async (e: Event) => {
        e.stopPropagation();
        if (links.length === 1) {
          const r = await window.clipboardAPI.openExternal(links[0]);
          if (!r || !r.ok) console.warn(r && r.error ? r.error : '打开链接失败');
        } else {
          showLinkPicker(links);
        }
      });
      actions.appendChild(openBtn);
    }

    // file 条目：「复制路径」按钮——写路径文本（多文件换行分隔）而非文件本体；
    // 回写抑制在主进程（自写路径不当作用户复制归档）。防御式条件与 openBtn 同款。
    if (item.type === 'file' && window.clipboardAPI && window.clipboardAPI.copyItemPath) {
      const pathBtn = document.createElement('button');
      pathBtn.className = 'copy-path-btn';
      pathBtn.textContent = '\uE8A5'; // MDL2 Document
      pathBtn.title = '复制文件路径文本';
      pathBtn.addEventListener('click', async (e: Event) => {
        e.stopPropagation();
        const r = await window.clipboardAPI.copyItemPath(item.id);
        if (r && r.ok) {
          div.classList.add('flash');
          setTimeout(() => div.classList.remove('flash'), 300);
        } else {
          console.warn(r && r.error ? r.error : '复制路径失败');
        }
      });
      actions.appendChild(pathBtn);
    }

    // 图片条目：「⤢ 放大」按钮（2026-11-30 图片放大 D2A 双入口之二）。
    // 走 openLightbox 全局（lightbox.js）；与单击缩略图同一条 IPC 链（id-only）。
    if (item.type === 'image' && typeof (window as unknown as { openLightbox?: unknown }).openLightbox === 'function') {
      const zoomBtn = document.createElement('button');
      zoomBtn.className = 'lightbox-zoom-btn';
      zoomBtn.textContent = '⤢';
      zoomBtn.title = '放大查看（lightbox）';
      zoomBtn.addEventListener('click', (e: Event) => {
        e.stopPropagation();
        (window as unknown as { openLightbox: (i: ClipboardItem) => void }).openLightbox(item);
      });
      actions.appendChild(zoomBtn);
    }

    // file 条目：「👁 预览」按钮（2026-11-30 文件预览，方案 §4.2）。
    // 单击行已被「打开位置」占用（防双击冲突），预览入口放 actions 区；
    // 展开态存 item._previewOpen（会话内存，同 _expanded 模式）随条目引用存活。
    if (item.type === 'file' && typeof (window as unknown as { renderFilePreviewCard?: unknown }).renderFilePreviewCard === 'function'
        && window.clipboardAPI && typeof window.clipboardAPI.getFilePreview === 'function') {
      const previewBtn = document.createElement('button');
      previewBtn.className = 'file-preview-btn';
      previewBtn.textContent = '👁';
      previewBtn.title = item._previewOpen ? '收起预览' : '预览文件内容（前 50 行 / 元信息）';
      previewBtn.addEventListener('click', (e: Event) => {
        e.stopPropagation();
        toggleFilePreview(item, div, previewBtn);
      });
      actions.appendChild(previewBtn);
    }

    // 文本条目整体为可打开的本地路径（盘符/UNC/file:///受限 POSIX 顶层）→「打开路径」；
    // 形态判定经 window.__clipSenseLinkUtils（link-utils 是 IIFE 挂 api 对象的旧式模块，
    // 函数非全局——与 springFrames 等顶层挂载不同款，typeof 裸标识会 TS2304）；
    // 存在性校验在主进程点击时做（fs + shell.openPath）。可选链防御：DOM 测试
    // 装载不含 link-utils.js 时静默不渲染。
    const linkApi = (window as unknown as { __clipSenseLinkUtils?: { isPathLikeText?: (t: string) => boolean } }).__clipSenseLinkUtils;
    if (item.type === 'text' && item.text && typeof linkApi?.isPathLikeText === 'function' && linkApi.isPathLikeText(item.text)
        && window.clipboardAPI && window.clipboardAPI.openPath) {
      const openPathBtn = document.createElement('button');
      openPathBtn.className = 'open-path-btn';
      openPathBtn.textContent = '\uE8A7'; // MDL2 OpenInNewWindow
      openPathBtn.title = '打开该路径（系统关联程序/资源管理器）';
      openPathBtn.addEventListener('click', async (e: Event) => {
        e.stopPropagation();
        const r = await window.clipboardAPI.openPath(item.text!.trim());
        if (!r || !r.ok) console.warn(r && r.error ? r.error : '打开路径失败');
      });
      actions.appendChild(openPathBtn);
    }

    // 手动转 Todo 按钮（2026-12-01 用户拍板：自动识别 + 手动按钮双入口并存）
    // 所有非 todo 条目常驻 actions 区；敏感条目点击后走行内二次确认，不自动识别。
    // 非敏感走 data-todo-add 容器委托（与自动入口同一 handler），不逐条绑。
    if (!item.todo) {
      const manualTodoBtn = document.createElement('button');
      manualTodoBtn.className = 'manual-todo-btn';
      manualTodoBtn.type = 'button';
      manualTodoBtn.textContent = '\uE73E'; // MDL2 CheckMark
      manualTodoBtn.setAttribute('aria-label', '转换为待办');
      const todoApi2 = (window as unknown as {
        __clipSenseTodoUtils?: { isSensitiveTags?: (tags: string[]) => boolean };
      }).__clipSenseTodoUtils;
      const sensitive = typeof todoApi2?.isSensitiveTags === 'function'
        && todoApi2.isSensitiveTags(item.tags || []);
      manualTodoBtn.title = sensitive ? '含敏感信息，转换为待办（需二次确认）' : '转换为待办';
      if (sensitive) {
        manualTodoBtn.addEventListener('click', (e: Event) => {
          e.stopPropagation();
          const existing = div.querySelector('.todo-sensitive-confirm') as HTMLElement | null;
          if (existing) { existing.remove(); return; }
          const cf = document.createElement('div');
          cf.className = 'todo-sensitive-confirm';
          cf.appendChild(document.createTextNode('含敏感信息 · 仅本地解析，确认转换？'));
          const ok = document.createElement('button');
          ok.type = 'button';
          ok.textContent = '确认';
          ok.addEventListener('click', (ev: Event) => {
            ev.stopPropagation();
            cf.remove();
            if (handlers.onAutoTodo) handlers.onAutoTodo(item);
          });
          const cancel = document.createElement('button');
          cancel.type = 'button';
          cancel.textContent = '取消';
          cancel.addEventListener('click', (ev: Event) => {
            ev.stopPropagation();
            cf.remove();
          });
          cf.appendChild(ok);
          cf.appendChild(cancel);
          div.appendChild(cf);
        });
      } else {
        manualTodoBtn.setAttribute('data-todo-add', '');
      }
      actions.appendChild(manualTodoBtn);
    }

    // 置顶按钮（2026-11-11 FR1）：hover 随操作区浮现；置顶态经 .item--pinned 常显。
    // 点击走 listEl 容器委托（data-pin-btn），不逐条绑（plan D1 硬约定）
    const pinBtn = document.createElement('button');
    pinBtn.className = 'item-pin';
    pinBtn.setAttribute('data-pin-btn', '');
    pinBtn.textContent = '\uE718'; // MDL2 Pin
    pinBtn.title = item.pinned ? '取消置顶' : '置顶';
    actions.appendChild(pinBtn);

    actions.appendChild(delBtn);

    div.appendChild(previewEl);
    // 额外元素（如展开按钮）插在预览和 meta 之间
    if (extraEls && extraEls.length > 0) {
      for (const el of extraEls) {
        div.appendChild(el);
      }
    }
    div.appendChild(meta);
    if (autoTodoHint) div.appendChild(autoTodoHint);
    // 操作区归入 meta 行（2026-12-02）：跟时间/标签同一行靠右，正文零遮挡、零预留。
    // 敏感条目二次确认条仍挂 item 根节点（见上方 div.appendChild(cf)），不受影响。
    meta.appendChild(actions);

    // 文件预览卡锚点（2026-11-30）：预览卡挂载位（展开时插在 actions 之后）；
    // 无条件创建空锚点，保证预览态恢复与 toggle 寻址稳定
    const previewAnchor = document.createElement('div');
    previewAnchor.className = 'file-preview-anchor';
    div.appendChild(previewAnchor);

    // 文件预览卡恢复（2026-11-30）：条目重建后 _previewOpen 态仍在（同 _expanded 模式），
    // 重挂预览卡（不发 IPC，等下次展开时刷新内容——恢复的是容器占位）
    if (item.type === 'file' && item._previewOpen) {
      const anchor = div.querySelector('.file-preview-anchor');
      const w = window as unknown as { renderFilePreviewCard?: (h: HTMLElement, r: unknown) => HTMLElement };
      if (anchor && typeof w.renderFilePreviewCard === 'function') {
        w.renderFilePreviewCard(anchor as HTMLElement, {
          ok: false, name: item.name || '', error: '预览已过期，点 👁 重新预览',
        });
      }
    }
    // 双击条目：改为 container 事件委托（见 renderHistory 头部说明），
    // 此处仅保留 file-link 定时器清理逻辑（双击时取消未触发的单击定位）+ 图片 lightbox 定时器取消。
    div.addEventListener('dblclick', (e: Event) => {
      const target = e.target as HTMLElement | null;
      const link = target ? target.closest<HTMLElement & { _openFileTimer?: number | null }>('.file-link') : null;
      if (link && link._openFileTimer) {
        clearTimeout(link._openFileTimer);
        link._openFileTimer = null;
      }
      // 图片缩略图 250ms lightbox 定时器取消（2026-11-30，双击=粘贴不放大）
      const imgLink = target ? target.closest<HTMLElement & { _lightboxTimer?: number | null }>('.image-lightbox-link') : null;
      if (imgLink && imgLink._lightboxTimer) {
        clearTimeout(imgLink._lightboxTimer);
        imgLink._lightboxTimer = null;
      }
    });

    return div;
  };

  // 置顶分组（FR2）：恒全量渲染；置顶条目 _itemData 同引用，展开态天然保留
  if (pinnedItems.length > 0) {
    const pinDivider = document.createElement('div');
    pinDivider.className = 'pin-group';
    pinDivider.textContent = `📌 已置顶 (${pinnedItems.length})`;
    container.appendChild(pinDivider);
    for (const item of pinnedItems) container.appendChild(buildItemEl(item));
    // 筛选无匹配提示（2026-12-07 spec R10 / D-12）：置顶区有通过筛选的条目、但普通区
    // 一条都没有时，history.length > 0 使空态分支不触发，用户得不到「筛选生效但没命中」
    // 的反馈 → 在置顶分区下方补一行轻量提示。
    if (normalItems.length === 0 && ctx.activeFilter) {
      const hint = document.createElement('div');
      hint.className = 'filter-no-match';
      hint.textContent = ctx.t('filterNoMatchNormal');
      container.appendChild(hint);
    }
  }

  const visible = normalItems.slice(0, pageRendered);
  let lastDayKey: string | null = null;
  for (const item of visible) {
    // 每天之间的分界线：自然日变化时插入组头（搜索过滤后空组自然消失，
    // 因为组头基于实际显示的条目计算）。
    // 防御：timestamp 缺失/无效的脏数据不参与分组（避免 NaN-NaN-NaN 标签），
    // 条目本身仍正常渲染。
    const d = new Date(item.timestamp);
    // 面板元素显隐（2026-12-07）：showDateGroups=false 时分组头不插入，条目平铺
    //（按时间倒序本身不变；筛选/搜索逻辑不受影响；ctx 缺省 undefined 视为显示）
    if (!isNaN(d.getTime()) && ctx.showDateGroups !== false) {
      const dayKey = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
      if (dayKey !== lastDayKey) {
        lastDayKey = dayKey;
        container.appendChild(buildDateDivider(d, ctx));
      }
    }
    container.appendChild(buildItemEl(item));
  }

  // 哨兵条（2026-11-02 视觉修正：移到循环后=列表末尾；此前误置循环前跑到顶部）。
  // 滚到附近由 main.ts listEl.scroll 近底自动触发；点击同样走委托。仅按需创建，
  // innerHTML 每次重置故无残留，旧「清理块」一并移除。
  if (normalItems.length > pageRendered) {
    const more = document.createElement('button');
    more.className = 'load-more-btn';
    more.type = 'button';
    more.dataset.loadMore = '1';
    more.textContent = `加载更多 · 剩余 ${normalItems.length - pageRendered} 条`;
    container.appendChild(more);
  }
}

/**
 * 文件预览卡开合（2026-11-30，方案 §4.2）：👁 按钮点击 → 拉 get-file-preview（id-only）
 * → 卡片内联展开/收起。展开态存 item._previewOpen（会话内存，同 _expanded 模式）。
 * 内容渲染全在 renderFilePreviewCard（lightbox.js，textContent 强制，红线 3）。
 */
function toggleFilePreview(item: ClipboardItem, itemEl: HTMLElement, btn: HTMLButtonElement): void {
  const w = window as unknown as {
    renderFilePreviewCard?: (h: HTMLElement, r: unknown) => HTMLElement;
    clipboardAPI?: { getFilePreview?: (id: string) => Promise<FilePreviewResultLike> };
  };
  const anchor = itemEl.querySelector('.file-preview-anchor') as HTMLElement | null;
  if (!anchor || !w.renderFilePreviewCard || !w.clipboardAPI || !w.clipboardAPI.getFilePreview) return;

  // 已展开 → 收起（再点 👁 收起；状态随条目引用存活）
  const existing = anchor.querySelector('.file-preview-card');
  if (existing) {
    existing.remove();
    item._previewOpen = false;
    btn.title = '预览文件内容（前 50 行 / 元信息）';
    return;
  }

  // 展开：先占位（加载中），拉到载荷后重渲染
  item._previewOpen = true;
  btn.title = '收起预览';
  const loading = w.renderFilePreviewCard(anchor, { ok: true, kind: 'meta', name: item.name || '', error: undefined });
  const loadingMeta = loading.querySelector('.file-preview-meta');
  if (loadingMeta) loadingMeta.textContent = '加载中…';

  w.clipboardAPI.getFilePreview(item.id).then((res) => {
    // 竞态：卡片已收起/条目已重建 → 丢弃
    if (!item._previewOpen) return;
    const cur = anchor.querySelector('.file-preview-card');
    if (cur) cur.remove();
    const meta = res && typeof res === 'object' ? res : { ok: false, error: '预览载荷异常' };
    if (meta && meta.fileCount === undefined && item.files && item.files.length > 1) {
      meta.fileCount = item.files.length; // 多文件条目标注（方案 §4.2）
    }
    w.renderFilePreviewCard!(anchor, meta);
  }).catch((err: unknown) => {
    if (!item._previewOpen) return;
    const cur = anchor.querySelector('.file-preview-card');
    if (cur) cur.remove();
    w.renderFilePreviewCard!(anchor, {
      ok: false, name: item.name || '',
      error: err && typeof (err as Error).message === 'string' ? (err as Error).message : '预览失败',
    });
  });
}

/** get-file-preview 返回（渲染层视图，结构与 lightbox.js FilePreviewResult 一致） */
interface FilePreviewResultLike {
  ok?: boolean;
  kind?: 'text' | 'meta';
  name?: string;
  ext?: string;
  size?: number;
  mtime?: number;
  text?: string;
  truncated?: boolean;
  totalLinesEst?: number;
  error?: string;
  fileCount?: number;
}

/**
 * 链接条目说明：识别逻辑在主进程（src/common/link-utils.js，入库时算 item.links），
 * 渲染层只消费 item.links 字段做 🌐 按钮 / Ctrl+单击交互。
 */

/**
 * 多 URL 清单：点选打开某一个，不静默全开
 * 简单实现：动态创建浮层，点击遮罩关闭。
 */
function showLinkPicker(links: string[]): void {
  // 幂等：已存在则先移除
  const existing = document.getElementById('link-picker');
  if (existing) existing.remove();

  const picker = document.createElement('div');
  picker.id = 'link-picker';
  picker.innerHTML = '<div class="link-picker-mask"></div>' +
    '<div class="link-picker-panel"><div class="link-picker-title">提取到 ' +
    links.length + ' 个链接，点击打开：</div><ul class="link-picker-list">' +
    links.map(u => `<li class="link-picker-item" title="${u.replace(/"/g, '&quot;')}">${u}</li>`).join('') +
    '</ul></div>';

  const mask = picker.querySelector('.link-picker-mask');
  if (mask) mask.addEventListener('click', () => picker.remove());
  picker.querySelectorAll('.link-picker-item').forEach((el, i) => {
    el.addEventListener('click', async () => {
      const r = await window.clipboardAPI.openExternal(links[i]);
      if (!r || !r.ok) console.warn(r && r.error ? r.error : '打开链接失败');
      picker.remove();
    });
  });
  document.body.appendChild(picker);
}

if (typeof module !== 'undefined') {
  module.exports = { renderHistory, formatPreview, ItemBuilders };
}
