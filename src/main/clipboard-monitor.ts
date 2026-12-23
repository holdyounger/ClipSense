/**
 * clipboard-monitor.ts - 剪贴板轮询监听模块（spike 核心验证点）
 *
 * 验证结论：Electron clipboard 模块无跨平台 change 事件，
 * 需通过「轮询 + hash 比对」检测剪贴板变化。
 *
 * 本模块：
 * - 定时读取剪贴板文本
 * - 与上次内容做 hash 比对，变化则归档一条历史
 * - 已存在的内容再次被复制：不重复归档，改为刷新时间戳并置顶（Ditto/CopyQ 同款）
 * - 图片暂记 size 标记（本 spike 只验证文本链路）
 *
 * TS 迁移（2026-10-10，第五批 #2）：类模块（export = 与 .js module.exports
 * 同形，require 方零改动）；clipboard/nativeImage 以最小接口建模；
 * _readClipboard 判别联合 ClipboardReadResult——tick 内三处 hash 源三元链
 * 依赖 kind 窄化；类型声明收在模块作用域（storage.ts 同惯例）；
 * 检测/归档/迁移逻辑零改动。
 */

import { applyPinToggle, trimWithPinned, PIN_LIMIT } from './pin-utils';
// 待办生效时间口径（2026-12-07 待办到期提醒）：纯函数、零 electron 依赖，保存归一化与提醒扫描共用同一口径
import { effectiveReminderAt, SNOOZE_MS } from './todo-reminder';

const { clipboard, nativeImage } = require('electron') as {
  clipboard: ElectronClipboardApi;
  nativeImage: ElectronNativeImageModule;
};
const crypto = require('crypto');
// 习惯常用面板纯函数（2026-12-16）：零依赖 IIFE 模块，require 直取 api 对象
const Frecency = require('../common/frecency') as {
  scoreFrecency: (item: unknown, now: number, halfLifeDays?: number, recency?: { bonus?: number; halfLifeMs?: number; windowMs?: number } | null) => number;
  rankFrequent: <T>(items: T[], now: number, limit?: number, halfLifeDays?: number, recency?: { bonus?: number; halfLifeMs?: number; windowMs?: number } | null) => T[];
  migrateUsage: <T extends { usage?: unknown; count?: number; timestamp?: number }>(items: T[]) => { items: T[]; migrated: number };
  DEFAULT_LIMIT: number;
  RECENCY_BONUS: number;
  RECENCY_HALF_LIFE_MS: number;
  RECENCY_WINDOW_MS: number;
};

// ==================== TS 类型（第五批 #2，2026-10-10） ====================
/** electron clipboard 子集（本模块用到的面） */
interface ElectronClipboardApi {
  availableFormats: () => string[];
  readText: () => string;
  readHTML: () => string;
  readImage: () => ElectronNativeImageLike;
  readBuffer: (format: string) => Buffer;
  writeText: (text: string) => void;
  writeHTML: (html: string) => void;
  writeImage: (image: ElectronNativeImageLike) => void;
  writeBuffer: (format: string, buffer: Buffer) => void;
}

/** electron nativeImage 实例子集 */
interface ElectronNativeImageLike {
  isEmpty: () => boolean;
  getSize: () => { width: number; height: number };
  toDataURL: () => string;
  toBitmap?: () => Buffer;
  /** .js 原版即按可选用法书写（img.toPNG ? ... : 0） */
  toPNG?: () => Buffer;
}

/** electron nativeImage 模块子集 */
interface ElectronNativeImageModule {
  createFromDataURL: (dataUrl: string) => ElectronNativeImageLike;
}

/** 文件条目（uri-list / FileNameW 解析产物） */
interface ClipboardFileEntry {
  uri: string;
  path: string;
  name: string;
}

/** _readClipboard 判别联合（kind 为判别键，探测优先级见方法注释） */
type ClipboardReadResult =
  | { kind: 'empty' }
  | { kind: 'image'; dataUrl: string; size: number; width: number; height: number }
  | { kind: 'file'; files: ClipboardFileEntry[]; uriList: string }
  | { kind: 'text'; text: string }
  | { kind: 'rich-text'; html: string; plainText: string };

/** 历史条目（monitor 视角的完整字段集；与 storage.ts StorageItem 同源形态） */
interface MonitorHistoryItem {
  id: string;
  type?: 'text' | 'image' | 'file' | 'rich-text';
  timestamp: number;
  /** 置顶标记（2026-11-11 FR3）：pinnedAt 为置顶时间戳（D4 排序用） */
  pinned?: boolean;
  pinnedAt?: number;
  /** 待办数据（2026-12-01 剪贴板转 Todo）：复用条目字段，_persist 随主 JSON 落盘 */
  todo?: {
    title: string;
    dueText: string;
    dueLabel: string;
    /** 绝对到期时间 epoch ms（2026-12-03）：仅类型透传，展示层据此随当前时间动态推导 */
    dueAt?: number;
    priority: 'low' | 'medium' | 'high';
    tags: string[];
    completed: boolean;
    createdAt: number;
    sourceLine?: number;
    /** 到时间通知（2026-12-07 待办到期提醒）：true 提醒 / false 不提醒 / 缺省 = 有数值 dueAt 即提醒（存量兼容） */
    notify?: boolean;
    /** 已提醒的生效时间点（2026-12-07）：去重键，每个生效时间点只提醒一次；仅主进程写 */
    remindedFor?: number;
    /** 稍后提醒时间 epoch ms（2026-12-07）：≥ dueAt 时取代 dueAt 成为生效时间；仅主进程写 */
    snoozeUntil?: number;
  };
  /**
   * 条目来源（2026-12-07 待办手动添加）：'manual' = 手动新建待办的宿主条目，仅待办视图可见。
   * 随加密主 JSON 落盘；不进内容去重集合、不参与启动迁移，清空历史与 LRU 裁剪均保留（spec §3-1 / §3-2）。
   */
  origin?: 'manual';
  count?: number;
  text?: string;
  preview?: string;
  length?: number;
  links?: string[] | null;
  tags?: string[] | null;
  /**
   * 标签来源与置信度（2026-12-02 标签适配 P0；key 为标签 id，与 tags 数组对应）。
   * source=rule 为规则确定标签，source=semantic 为语义概率标签；无此字段的旧数据
   * 一律按 rule 处理，避免误删规则标签。
   */
  tagMeta?: Record<string, TagMetaEntry>;
  /** 语义底座给出的 Todo 候选强度（0~100；2026-12-02），随条目持久化 */
  semanticScore?: number;
  dataUrl?: string;
  /** 缩略图 dataUrl（2026-10-22 IPC 载荷瘦身：渲染层列表只收缩略图，全图留主进程） */
  thumbnail?: string;
  mimeType?: string;
  size?: number;
  width?: number;
  height?: number;
  files?: ClipboardFileEntry[];
  uriList?: string;
  name?: string;
  path?: string;
  html?: string;
  plainText?: string;
  /** 习惯统计（2026-12-16 习惯常用面板）：copy=复制次数 / paste=从面板主动粘贴次数 +
   *  两个最近使用时间。随加密主 JSON 落盘；老数据由 _migrateUsage 从 count/timestamp 迁移。 */
  usage?: UsageStat;
  /** 用户备注（2026-12-16 手边面板）：挂条目、全视图可见，随加密主 JSON 落盘 */
  note?: string;
  /** 软删除时间（2026-12-16 回收站）：仅回收站条目带此字段，主历史不含 */
  trashedAt?: number;
}

/** 条目级习惯统计（2026-12-16，与 src/common/frecency.ts 的 FrecencyUsage 同形） */
interface UsageStat { copy: number; paste: number; lastCopyAt: number; lastPasteAt: number }

/** 标签来源项（2026-12-02 标签适配 P0） */
type TagMetaEntry = { source: 'rule' | 'semantic'; score?: number };

/**
 * 是否手动待办宿主条目（2026-12-07 待办手动添加，origin:'manual'）。
 * 这类条目的 text 是待办标题而非剪贴板内容：不参与内容去重与启动迁移，清空历史时保留。
 * @param item 历史条目（容忍 null / undefined 脏数据）
 * @return 是手动待办宿主条目返回 true
 */
function isManualItem(item: MonitorHistoryItem | null | undefined): boolean {
  return !!item && item.origin === 'manual';
}

/** 规则识别产出的 tags → 来源元数据（全部 rule）；无命中/异常返回 undefined */
function makeRuleTagMeta(tags: unknown): Record<string, TagMetaEntry> | undefined {
  if (!Array.isArray(tags) || tags.length === 0) return undefined;
  const meta: Record<string, TagMetaEntry> = {};
  for (const t of tags) if (typeof t === 'string') meta[t] = { source: 'rule' };
  return Object.keys(meta).length > 0 ? meta : undefined;
}

/**
 * 不可见字符候选（2026-12-04 空条目修复）：Unicode Cf 格式字符（零宽空格/连接符、双向控制、BOM…）
 * + 组合连接符 + 谚文填充 + 变体选择符。其中空白类（BOM）与软连字符（行尾显示成「-」）
 * 在 isBlankText 里放行，只有「不占可见字形」的才被剔除。
 */
const INVISIBLE_FORMAT_RE = /[\p{Cf}\u034F\u115F\u1160\u3164\uFFA0\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/gu;

/**
 * 文本是否「无可见内容」（2026-12-04 空条目修复）：
 *   - 空串，或纯不可见字符（'\u200B'、'\u2063'…）→ true；
 *   - 空白 + 不可见字符的混合（' \u200B '）→ true：渲染层空白可见设计只认 /^\s+$/，
 *     这种混合会绕过它画成空白行；
 *   - 纯空白（' \n\t '）→ false：那是既定有效内容（preview--whitespace 以
 *     [空白字符 × N] + 转义符可见展示），这里不误伤。
 * BOM（\s）与软连字符（行尾显示成「-」）按可见处理，不计入不可见字符。
 */
function isBlankText(text: unknown): boolean {
  if (typeof text !== 'string' || text.length === 0) return true;
  let stripped = false;
  const rest = text.replace(INVISIBLE_FORMAT_RE, (ch) => {
    if (/\s/.test(ch) || ch === '\u00AD') return ch;
    stripped = true;
    return '';
  });
  if (rest.length === 0) return true;
  return stripped && /^\s+$/.test(rest);
}

/**
 * 解 HTML 实体（2026-12-04 空条目修复）：常用命名实体 + 十进制/十六进制数字实体；
 * 单遍替换，&amp;lt; 不会二次解码成 <。未知实体原样保留。
 */
function decodeHtmlEntities(s: string): string {
  return s.replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]*);/g, (whole, body: string) => {
    if (body.charCodeAt(0) !== 35 /* # */) {
      switch (body.toLowerCase()) {
        case 'nbsp': return ' ';
        case 'lt': return '<';
        case 'gt': return '>';
        case 'quot': return '"';
        case 'apos': return "'";
        case 'amp': return '&';
        default: return whole;
      }
    }
    const hex = body[1] === 'x' || body[1] === 'X';
    const code = parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
    // 越界 / 代理区 / 0 一律原样保留（String.fromCodePoint 会抛 RangeError）
    if (!Number.isFinite(code) || code <= 0 || code > 0x10FFFF || (code >= 0xD800 && code <= 0xDFFF)) return whole;
    return String.fromCodePoint(code);
  });
}

/**
 * HTML → 可见纯文本（2026-12-04 空条目修复；主进程无 DOM，走轻量正则提取）：
 * 去注释/脚本/样式 → 块级标签与 <br> 折行 → 去标签 → 解实体 → 行内空白折叠、去空行。
 * 只用于入库兜底文案（plainText/preview/检索）；条目 HTML 从不参与渲染。
 */
function htmlToPlainText(html: string): string {
  const noMarkup = html
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .replace(/<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '')
    .replace(/<\s*\/?\s*(?:br|p|div|li|ul|ol|tr|td|th|table|dd|dt|h[1-6]|blockquote|pre|section|article|header|footer|title)\b[^>]*>/gi, '\n')
    .replace(/<[^>]*>/g, '');
  const decoded = noMarkup.includes('&') ? decodeHtmlEntities(noMarkup) : noMarkup;
  const lines = decoded.replace(/\r\n?/g, '\n').split('\n')
    .map((line) => line.replace(/[\t \f\v\u00a0]+/g, ' ').trim());
  return lines.filter((line) => line.length > 0).join('\n');
}

/** 取标签字符串上的属性值（双引号/单引号/无引号均可，实体解码）；无该属性返回空串（2026-12-04） */
function htmlTagAttr(tag: string, name: string): string {
  const m = new RegExp('\\s' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s"\'>]+))', 'i').exec(tag);
  return m ? decodeHtmlEntities(m[1] || m[2] || m[3] || '').trim() : '';
}

/**
 * 富文本条目的可见文案（2026-12-04 空条目修复）：纯文本 → HTML 可见文本 → 首个链接 URL →
 * 图片 alt / 图片地址（data: 内嵌图只给占位）。返回空串 = 这段 HTML 没有任何可见内容，
 * 调用方据此不入库。
 *
 * 根因（小M 2026-12-04 报告「浏览器下载相关操作后列表出现一条空条目」）：剪贴板「只有 HTML、
 * 没有纯文本」时，旧实现把 plainText 置为空串照样入库，渲染层 rich-text builder 的
 * formatPreview('') 画出零高度正文——卡片只剩 meta 行（时间 · 富文本），即「空条目」。
 */
function resolveRichText(plainText: unknown, html: unknown): string {
  if (typeof plainText === 'string' && plainText.trim().length > 0 && !isBlankText(plainText)) return plainText;
  const markup = typeof html === 'string' ? html : '';
  if (!markup) return '';
  const text = htmlToPlainText(markup);
  if (text) return text;
  const linkTag = /<a\b[^>]*>/i.exec(markup);
  if (linkTag) {
    const href = htmlTagAttr(linkTag[0], 'href');
    if (href) return href;
  }
  const imgTag = /<img\b[^>]*>/i.exec(markup);
  if (imgTag) {
    const alt = htmlTagAttr(imgTag[0], 'alt');
    if (alt) return alt;
    const src = htmlTagAttr(imgTag[0], 'src');
    return src && !/^data:/i.test(src) ? src : '[图片]';
  }
  return '';
}

/** 标签识别选项（托盘「自动打标签」下发形态） */
interface TagOptionsLike {
  enabled: boolean;
  tags: Record<string, boolean>;
}

/** 用户自定义标签规则运行时形态（标签体系二期 P2；与 tag-utils 引擎入参同构） */
interface MonitorCustomRule {
  id: string;
  pattern: string;
  enabled: boolean;
}

/** storage 注入的最小面（结构化 duck 类型，兼容 HistoryStorage 实例） */
interface MonitorStorageLike {
  save?: (history: MonitorHistoryItem[]) => void;
  load?: () => MonitorHistoryItem[];
  /** 回收站独立存取（2026-12-16）：与主历史分离，图片 dataUrl 内嵌 */
  saveTrash?: (trash: MonitorHistoryItem[]) => void;
  loadTrash?: () => MonitorHistoryItem[];
  getTagSchemaVersion?: () => number;
  setTagSchemaVersion?: (version: number) => void;
}

/** 构造参数（.js 原版 options 形态） */
interface ClipboardMonitorOptions {
  intervalMs?: number;
  maxHistory?: number;
  storage?: MonitorStorageLike | null;
  tagOptions?: TagOptionsLike | null;
}

/** tick/syncNow 返回形态 */
interface TickResult {
  changed: boolean;
  item: MonitorHistoryItem | null;
}

class ClipboardMonitor {
  /** 变化回调（setOnChange 注入；null = 未注入，与 .js undefined 同 falsy） */
  onChange: ((item: MonitorHistoryItem | null, history: MonitorHistoryItem[]) => void) | null = null;

  intervalMs: number;
  maxHistory: number;
  history: MonitorHistoryItem[];
  _lastHash: string | null;
  _seenHashes: Set<string>;
  _suppressUntil: number;
  /** 持久化防抖（2026-11-02 T2）：多次归档合并为一次落盘；before-quit 用 flushSync 同步兜底 */
  _persistDebounceMs: number = 500;
  _persistTimer: ReturnType<typeof setTimeout> | null = null;
  _persistDirty: boolean = false;
  /** 可撤销清空（2026-11-30）：清空后保留快照 N ms，期间磁盘仍写旧数据，
   *  托盘「撤销清空」可恢复；超时 finalize 才真正落空并清图片文件。 */
  _clearedSnapshot: MonitorHistoryItem[] | null = null;
  _clearUndoMs: number = 60_000;
  _clearFinalizeTimer: ReturnType<typeof setTimeout> | null = null;
  /** 图片快速指纹缓存（2026-10-22：避免每 tick 全量 toDataURL+toPNG 双编码阻塞主进程） */
  _lastImageDigest: { hash: string; cached: ClipboardReadResult } | null = null;
  /** Win32 剪贴板序号（2026-10-22）：koffi 惰性绑定；null/失败 = 退回全读路径 */
  _clipSeqFn: (() => number) | null = null;
  _clipSeqInit = false;
  _lastClipSeq = -1;
  intervalId: NodeJS.Timeout | null;
  storage: MonitorStorageLike | null;
  /** 回收站（2026-12-16）：软删除条目独立存放，主 history 保持纯净；独立文件落盘 */
  trash: MonitorHistoryItem[];
  /** 回收站容量上限（2026-12-16）：超出淘汰最旧；30 天过期在加载时清理 */
  static readonly TRASH_LIMIT = 100;
  static readonly TRASH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
  _tagOptions: TagOptionsLike | null;
  _customRules: MonitorCustomRule[] | null = null;
  _onPersist: (() => void) | null;

  constructor(options: ClipboardMonitorOptions = {}) {
    /** 轮询间隔 ms */
    // 轮询间隔 600→120ms（2026-10-22 小M：复制响应延迟 ~1s 的主因是轮询间隔）
    this.intervalMs = options.intervalMs || 120;
    /** 最大历史条数 */
    this.maxHistory = options.maxHistory || 100;
    /** 历史记录数组（新→旧） */
    this.history = [];
    /** 回收站（新→旧，2026-12-16）：软删除条目，独立文件落盘 */
    this.trash = [];
    /** 上次剪贴板内容 hash（用于去重比对） */
    this._lastHash = null;
    /** 内容去重 Set（hash），防止同一内容重复归档 */
    this._seenHashes = new Set();
    /** 回写抑制：copyToClipboard 写入期间暂停归档，写完重建基线（Ditto/CopyQ 同款保护） */
    this._suppressUntil = 0;
    /** 定时器 ID */
    this.intervalId = null;
    /** 持久化存储实例（可选，注入后启用持久化） */
    this.storage = options.storage || null;
    /** 标签识别选项（{ enabled, tags }，托盘设置下发；null = 全部默认开启，2026-09-09 自动打标签） */
    this._tagOptions = options.tagOptions || null;
    /** 变化后的持久化回调（由外部注入 storage 后自动设置） */
    this._onPersist = null;
  }

  /**
   * 读取当前剪贴板内容，自动探测格式并分类返回
   *
   * 返回值：
   *   { kind: 'empty' }                                     —— 剪贴板为空
   *   { kind: 'image', dataUrl, size, width, height }       —— 图片
   *   { kind: 'file', files[], uriList }                    —— 文件（text/uri-list）
   *   { kind: 'text', text }                                —— 纯文本
   *   { kind: 'rich-text', html, plainText }                —— 富文本（仅无纯文本时）
   *
   * 探测优先级：图片 > 文件 > 纯文本 > 富文本
   *
   * 空内容口径（2026-12-04 空条目修复）：纯不可见字符的文本、无可见内容的 HTML 壳
   * （<br> / &nbsp; / 空 div）一律按 empty 返回，不进归档；纯空白文本仍是有效内容。
   */
  /** Windows 和 macOS 的系统剪贴板版本，绑定失败时退回内容比对。 */
  _getClipboardSeq(): number | null {
    if (!this._clipSeqInit) {
      this._clipSeqInit = true;
      try {
        if (process.platform === 'win32') {
          const koffi = require('koffi');
          const user32 = koffi.load('user32.dll');
          const fn = user32.func('int __stdcall GetClipboardSequenceNumber()');
          this._clipSeqFn = () => fn();
        } else if (process.platform === 'darwin') {
          const objc = require('koffi').load('/usr/lib/libobjc.A.dylib');
          const getClass = objc.func('void *objc_getClass(const char *name)');
          const selector = objc.func('void *sel_registerName(const char *name)');
          const send = objc.func('void *objc_msgSend(void *receiver, void *selector)');
          const count = objc.func('intptr_t objc_msgSend(void *receiver, void *selector)');
          const cls = getClass('NSPasteboard');
          const general = selector('generalPasteboard');
          const change = selector('changeCount');
          if (cls && general && change) this._clipSeqFn = () => {
            const board = send(cls, general);
            return board ? Number(count(board, change)) : NaN;
          };
        }
      } catch (_) { this._clipSeqFn = null; }
    }
    try {
      const seq = this._clipSeqFn?.();
      return seq !== undefined && Number.isSafeInteger(seq) && seq !== 0 ? seq : null;
    } catch { return null; }
  }

  _readClipboard(): ClipboardReadResult {
    try {
      const formats = clipboard.availableFormats();

      // console.log(`[Monitor] availableFormats: ${formats.join(', ')}`);

      // availableFormats 可能返回空数组，用 readText 兜底
      const has = (needle: string) => formats.some(f => f.toLowerCase().includes(needle));

      // 1. 图片（image/png、image/jpeg 等）
      if (has('image')) {
        const img = clipboard.readImage();
        if (img && !img.isEmpty()) {
          const size = img.getSize();
    // 快速指纹（2026-10-22 小M 性能修复）：尺寸+PNG 长度做轻量指纹，
    // 命中则零编码复用上次结果（旧逻辑每 tick 两次全量 PNG 编码阻塞主进程 =
    // 面板弹出卡顿的共因）。指纹仅由 PNG 长度+尺寸构成，重复复制同一图
    // 仍走 _lastHash 正常 bump 置顶（语义不变）。
    const pngBuf = img.toPNG ? img.toPNG() : Buffer.alloc(0);
    const digest = crypto.createHash('md5').update(pngBuf).digest('hex');
    if (this._lastImageDigest && this._lastImageDigest.hash === digest) {
      return this._lastImageDigest.cached; // 精确命中：零编码复用（bump 语义不变）
    }

          const dataUrl = img.toDataURL();
          const cachedResult: ClipboardReadResult = {
            kind: 'image',
            dataUrl,
            size: pngBuf.length,
            width: size.width,
            height: size.height,
          };
          this._lastImageDigest = { hash: digest, cached: cachedResult };
          return cachedResult;
        }
      }

      // 2. 文件（text/uri-list / FileNameW / CF_HDROP）
      if (has('uri-list') || has('filename') || has('hdrop')) {
        const files = this._readFileUris();
        if (files.length > 0) {
          return {
            kind: 'file',
            files,
            uriList: files.map(f => f.uri).join('\n'),
          };
        }
      }

      // 3. 纯文本（优先级高于富文本：绝大多数复制都带 text/plain，最干净）
      const text = clipboard.readText();
      // （2026-12-04 空条目修复）纯不可见字符（零宽/双向控制/变体选择符…）不是有效内容：
      // 入库后渲染成空白行且搜不到 → 不算文本，继续探测后面的 HTML（可从 HTML 提取可见文案）
      if (text && !isBlankText(text)) {
        // 特殊情况：文本内容是 file:// 路径（首次启动时格式已冲刷，只剩纯文本）
        // 此时把它识别为「文件」而非普通文本
        const fileEntries = this._parseFileUriText(text);
        if (fileEntries.length > 0) {
          return {
            kind: 'file',
            files: fileEntries,
            uriList: fileEntries.map(f => f.uri).join('\n'),
          };
        }
        return { kind: 'text', text };
      }

      // 4. 富文本（仅当没有纯文本、但有 html 时才用）
      if (has('html')) {
        const html = clipboard.readHTML();
        // （2026-12-04 空条目修复）HTML 必须含可见文本/链接/图片才归档——纯标签壳以前照样入库，
        // 渲染成只有 meta 行的空卡片。可见文案在 _buildItem 里从 HTML 提取（标题 → URL → 图片）。
        if (html && html.trim() && resolveRichText('', html)) {
          return { kind: 'rich-text', html, plainText: '' };
        }
      }

      return { kind: 'empty' };
    } catch (err) {
      // 读取失败时降级为纯文本兜底（空内容口径与第 3 步一致，2026-12-04）
      try {
        const text = clipboard.readText();
        return text && !isBlankText(text) ? { kind: 'text', text } : { kind: 'empty' };
      } catch (e) {
        return { kind: 'empty' };
      }
    }
  }

  /**
   * 从剪贴板读取文件列表，解析成 { uri, path, name }[]
   *
   * 跨平台处理：
   * - macOS / Linux：text/uri-list，readText() 返回 file:///... 换行分隔
   * - Windows：FileNameW（UTF-16 路径，\0 分隔）或 CF_HDROP
   */
  _readFileUris(): ClipboardFileEntry[] {
    // 方式 1：Windows FileNameW（UTF-16LE 编码，\0 分隔多文件）
    // 必须用 readBuffer 读原始字节 + utf16le 解码，不能直接 read()
    // （read() 返回的字符串里残留 UTF-16 的空字节，会被误当成分隔符）
    try {
      const fnwBuf = clipboard.readBuffer('FileNameW');
      if (fnwBuf && fnwBuf.length > 0) {
        const paths = fnwBuf.toString('utf16le')
          .split('\0')
          .map(s => s.trim())
          .filter(Boolean);
        if (paths.length > 0) {
          return paths.map(p => this._fileEntryFromPath(p));
        }
      }
    } catch (e) { /* 忽略，尝试下一方式 */ }

    // 方式 1b：macOS public.file-url（Finder 复制的 file:// URL，单/多行）
    try {
      const urlBuf = clipboard.readBuffer('public.file-url');
      if (urlBuf && urlBuf.length > 0) {
        const entries = this._parseFileUriText(urlBuf.toString('utf8').trim());
        if (entries.length > 0) return entries;
      }
    } catch (e) { /* 忽略，尝试下一方式 */ }

    // 方式 2：text/uri-list（macOS/Linux）
    const raw = clipboard.readText();
    if (raw) {
      const lines = raw.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      const files = [];
      for (const line of lines) {
        if (!line.startsWith('file://')) continue;
        let pathPart = line.slice('file://'.length);
        let filePath;
        try {
          filePath = decodeURIComponent(pathPart);
        } catch (e) {
          filePath = pathPart;
        }
        // Windows 路径规范化：/C:/xxx -> C:/xxx
        if (/^\/[A-Za-z]:\//.test(filePath)) {
          filePath = filePath.slice(1);
        }
        // （2026-12-04 空条目修复）裸 file:// / file:///（无路径）不成文件条目——name 为空的条目
        // 在界面上只剩通用图标 + 「file」
        if (!filePath) continue;
        const name = filePath.split(/[\\/]/).pop() || filePath;
        files.push({ uri: line, path: filePath, name });
      }
      if (files.length > 0) return files;
    }

    return [];
  }

  /**
   * 从纯路径（Windows FileNameW 解析出的）构造文件条目
   */
  _fileEntryFromPath(p: string): ClipboardFileEntry {
    // 统一反斜杠为正斜杠用于展示，但保留原路径供回写
    const name = p.split(/[\\/]/).pop() || p;
    const uri = 'file:///' + p.replace(/\\/g, '/');
    return { uri, path: p, name };
  }

  /**
   * 判断一段纯文本是否「整体是 file:// 路径」（首次启动残留的文件 URI 文本）
   * 是则解析成文件条目数组，否则返回空数组。
   *
   * 触发场景：首次启动时剪贴板里残留的是 file:///C:/... 纯文本，
   * 但格式已被冲刷，只剩 text/plain（读不到 FileNameW / uri-list）。
   */
  _parseFileUriText(text: string): ClipboardFileEntry[] {
    const lines = String(text).split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (lines.length === 0) return [];

    // 所有非空行都必须是 file:// 开头，才认定为文件（避免误判普通文本）
    const allAreFileUri = lines.every(line => line.startsWith('file://'));
    if (!allAreFileUri) return [];

    const files = [];
    for (const line of lines) {
      let pathPart = line.slice('file://'.length);
      let filePath;
      try {
        filePath = decodeURIComponent(pathPart);
      } catch (e) {
        filePath = pathPart;
      }
      // Windows 路径规范化：/C:/xxx -> C:/xxx；以及 file://C:/xxx 的变体
      if (/^\/[A-Za-z]:\//.test(filePath)) {
        filePath = filePath.slice(1);
      } else if (/^\/[A-Za-z]\//.test(filePath)) {
        filePath = filePath.slice(1);
      }
      // （2026-12-04 空条目修复）裸 file:// / file:///（无路径）跳过，不产生无名文件条目
      if (!filePath) continue;
      const name = filePath.split(/[\\/]/).pop() || filePath;
      files.push({ uri: line, path: filePath, name });
    }
    return files;
  }

  /**
   * 计算 hash（支持字符串或 Buffer）
   */  _hash(data: string | Buffer): string {
    const input = Buffer.isBuffer(data) ? data : String(data);
    return crypto.createHash('md5').update(input).digest('hex');
  }

  /**
   * 单次检测：读剪贴板，变化则归档
   * @param {boolean} allowBump 已存在内容是否允许置顶（启动同步传 false，保持恢复顺序）
   * @returns {{changed: boolean, item: Object|null}}
   */
  tick(allowBump = true): TickResult {
    // Win32 序号快速路径（2026-10-22 小M 性能修复）：序号未变 = 内容必未变，
    // 120ms 轮询成本从「每拍全量读+双编码」降为「每拍一次整数调用」。
    // 抑制窗口挂起期间不启用（否则基线重建被跳过，回写去重失效）。
    const seq = this._getClipboardSeq();
    if (seq !== null && this._suppressUntil === 0 && seq === this._lastClipSeq) {
      return { changed: false, item: null };
    }
    if (seq !== null && Date.now() >= this._suppressUntil) this._lastClipSeq = seq;
    // 回写抑制窗口内：跳过归档（我们自己写的剪贴板内容不算用户复制）
    if (Date.now() < this._suppressUntil) return { changed: false, item: null };
    // 抑制刚结束的第一帧：重建基线 hash 为当前剪贴板内容（抑制期间的内容已被 consume），
    // 避免 600ms 轮询把回写残留当作新复制归档。
    if (this._suppressUntil > 0) {
      this._suppressUntil = 0;
      const baseline = this._readClipboard();
      if (baseline.kind !== 'empty') {
        const src = baseline.kind === 'image' ? baseline.dataUrl
          : baseline.kind === 'file' ? baseline.uriList
          : baseline.kind === 'rich-text' ? (baseline.html || baseline.plainText)
          : baseline.text;
        this._lastHash = this._hash(src);
      }
      return { changed: false, item: null };
    }
    const result = this._readClipboard();
    if (result.kind === 'empty') return { changed: false, item: null };

    // 生成用于去重的 hash（各类型用各自的内容源）
    const hashSource = result.kind === 'image'
      ? result.dataUrl
      : result.kind === 'file'
        ? result.uriList
        : result.kind === 'rich-text'
          ? (result.html || result.plainText)
          : result.text;
    const hash = this._hash(hashSource);

    if (hash === this._lastHash) {
      return { changed: false, item: null };
    }
    this._lastHash = hash;

    // 去重：整个会话内已出现过的内容不再重复归档，
    // 改为「刷新时间戳 + 置顶」——用户重新复制旧内容 = 最近使用（2026-09-08 需求，
    // 2026-09-12 BUG-3 收口：bump 定位失败时落回正常归档路径重新入库）
    if (this._seenHashes.has(hash)) {
      if (!allowBump) return { changed: false, item: null };
      const bump = this._bumpExisting(hash);
      if (bump.changed) return bump;
      // LRU 兜底：hash 在 seen 集合但 history 中已不存在（maxHistory 裁剪 /
      // 脏数据）。既不能置顶也无条目可刷新——移出 seen 集合，落到底部
      // 正常归档路径按「新内容」重新入库，否则该内容在本次会话内永远无法再现。
      this._seenHashes.delete(hash);
      console.warn('[Monitor] bump 定位失败（seen 有 history 无），重新归档:', hash);
    }

    // 按类型构造 item
    // （2026-12-04 空条目修复）构造失败（无可见内容）不入库、也不进去重集合：
    // _lastHash 已更新，同一内容不会每拍重算；它下次出现仍按新内容重新评估
    const item = this._buildItem(result);
    if (!item) return { changed: false, item: null };
    this._seenHashes.add(hash);

    this.history.unshift(item);
    if (this.history.length > this.maxHistory) {
      // FR5（2026-11-11）：LRU 裁剪跳过置顶条目（纯函数收敛于 pin-utils）
      this.history = this._trimHistoryWithTrash();
    }

    this._persist();

    return { changed: true, item };
  }

  /**
   * 粘贴后同步调用：把当前剪贴板内容设为基线，避免轮询把「我们自己写入并粘贴的
   * 内容」当作用户新复制归档（触发列表重渲染 → 连续双击的 DOM 元素被重建销毁，
   * 第二击事件丢失——16:50「只有第一条粘贴成功」的根因）。
   */
  rebaseAfterPaste(): void {
    if (Date.now() < this._suppressUntil) return;  // 已在抑制窗口内，无需重复
    this._suppressUntil = Date.now() + 1500;
  }

  /**
   * 已存在条目再次被复制：刷新时间戳并移到列表顶部（已在顶部时仅刷新时间）。
   * 定位失败（hash 在 _seenHashes 但 history 中无此条目）返回 changed:false，
   * 由调用方 tick() 落回正常归档路径重新入库（LRU 兜底）。
   * @param {string} hash 内容 hash（用于在历史中定位原条目）
   * @returns {{changed: boolean, item: Object|null}}
   */
  _bumpExisting(hash: string): TickResult {
    const idx = this.history.findIndex(item => {
      const src = this._hashSourceOfItem(item);
      return src !== undefined && src !== null && src !== '' && this._hash(src) === hash;
    });
    if (idx === -1) return { changed: false, item: null };
    const item = this.history[idx];
    const now = Date.now();
    item.timestamp = now;
    // 重复内容计数（2026-09-17）：同一内容再次被复制 → 次数 +1（旧数据无字段从 1 起算）
    item.count = (item.count || 1) + 1;
    // 习惯统计同步（2026-12-16）：复制 +1、刷新 lastCopyAt；迁移前的老条目就地补 usage
    if (!item.usage) {
      item.usage = { copy: item.count, paste: 0, lastCopyAt: now, lastPasteAt: 0 };
    } else {
      item.usage.copy = (item.usage.copy || 0) + 1;
      item.usage.lastCopyAt = now;
    }
    if (idx > 0) {
      this.history.splice(idx, 1);
      this.history.unshift(item);
    }
    this._persist();
    return { changed: true, item };
  }

  /**
   * 单条历史条目的内容 hash 源（与 tick 的去重源保持一致）
   * @param {Object} item 历史条目
   * @returns {string|undefined} 可哈希的内容源；无法哈希返回 undefined
   */
  _hashSourceOfItem(item: MonitorHistoryItem): string | undefined {
    // 手动待办宿主条目不参与内容去重（2026-12-07）：其 text 是待办标题，进去重集合会让
    // 「与待办标题相同的文本」复制后不入库 / 误 bump 待办条目（spec §3-2）
    if (isManualItem(item)) return undefined;
    switch (item.type) {
      case 'image': return item.dataUrl;
      case 'file': return item.uriList;
      case 'rich-text': return item.html || item.plainText;
      default: return item.text;
    }
  }

  /**
   * 根据读取结果构造历史条目
   * @param {Object} result _readClipboard 的返回值
   * @returns {Object|null}
   */
  _buildItem(result: ClipboardReadResult): MonitorHistoryItem | null {
    const now = Date.now();
    const base = {
      id: `${now}-${Math.random().toString(36).slice(2, 8)}`,
      timestamp: now,
      count: 1, // 重复复制计数（_bumpExisting 递增；渲染层 ≥2 才显示）
      // 习惯统计初始化（2026-12-16）：新条目 copy=1 / paste=0，两个时间戳记录本次复制
      usage: { copy: 1, paste: 0, lastCopyAt: now, lastPasteAt: 0 } as UsageStat,
    };

    switch (result.kind) {
      case 'text': {
        const text = result.text;
        // （2026-12-04 空条目修复）入口第二道闸：空/纯不可见字符不构造条目
        //（_readClipboard 已先判；纯空白文本不在此列，仍是有效内容）
        if (isBlankText(text)) return null;
        // 链接识别：入库时算一次存 item.links，渲染时直接用（避免每次跑正则）
        let links: string[] | null = null;
        try {
          const { extractLinks } = require('../common/link-utils');
          links = extractLinks(text);
        } catch (err) { /* 识别失败不影响入库，静默降级 */ }
        // 自动打标签（2026-09-09）：入库时计算 item.tags。
        // 失败留白 undefined → 下次启动迁移自愈；无命中显式 null（幂等标记，§5.1）
        let tags;
        try {
          const { computeTags } = require('../common/tag-utils');
          tags = computeTags(text, { links, enabled: this._tagOptions, customRules: this._customRules ?? undefined });
        } catch (err) {
          console.warn('[Monitor] computeTags failed:', (err as Error).message);
        }
        const tagMeta = makeRuleTagMeta(tags);
        return {
          ...base,
          type: 'text',
          text,
          // 空格/换行本身是有效剪贴板内容，预览不能显示成空白。
          preview: /^\s+$/.test(text)
            ? `[空白字符 × ${text.length}]`
            : (text.length > 80 ? text.slice(0, 80) + '…' : text),
          length: text.length,
          ...(links ? { links } : {}),
          ...(tags !== undefined ? { tags } : {}),
          ...(tagMeta ? { tagMeta } : {}),
        };
      }
      case 'image': {
        // 缩略图（2026-10-22 IPC 载荷瘦身）：nativeImage resize 到高 96px（@2x 列表显示），
        // IPC 只传缩略图 dataUrl——全尺寸 dataUrl 留在主进程（storage/copy-item 专用）
        let thumbnail: string | undefined;
        try {
          const img = require('electron').nativeImage.createFromDataURL(result.dataUrl);
          const th = img.resize({ height: 96 });
          thumbnail = th.toDataURL();
        } catch (_) { thumbnail = result.dataUrl; }
        return {
          ...base,
          type: 'image',
          dataUrl: result.dataUrl,
          thumbnail,
          mimeType: this._mimeFromDataUrl(result.dataUrl),
          size: result.size,
          width: result.width,
          height: result.height,
          preview: `[图片 ${result.width}×${result.height}]`,
        };
      }
      case 'file': {
        const names = result.files.map(f => f.name);
        return {
          ...base,
          type: 'file',
          files: result.files,
          uriList: result.uriList,
          name: names.join(', '),
          path: result.files[0] ? result.files[0].path : '',
          preview: names.length === 1
            ? `📄 ${names[0]}`
            : `📄 ${names[0]} 等 ${names.length} 个文件`,
        };
      }
      case 'rich-text': {
        // （2026-12-04 空条目修复）可见文案：纯文本 → HTML 可见文本 → 链接 URL → 图片 alt/地址；
        // 什么都提不出 = 无可见内容，返回 null 不入库（根因与证据链见 resolveRichText）
        const plainText = resolveRichText(result.plainText, result.html);
        if (!plainText) return null;
        return {
          ...base,
          type: 'rich-text',
          html: result.html,
          plainText,
          text: plainText,
          length: plainText.length,
          preview: plainText.length > 80 ? plainText.slice(0, 80) + '…' : plainText,
        };
      }
      default:
        return null;
    }
  }

  /**
   * 快捷结果只回写，不更新条目、使用次数或历史。仅跳过本次写入的版本，
   * 不开启定时抑制，允许下一次外部复制（即使内容相同）立即进入轮询。
   */
  writeActionResult(result: { text?: string; image?: string }): boolean {
    let image: ElectronNativeImageLike | undefined;
    let pending = false;
    try {
      if (typeof result.text === 'string' && result.image === undefined) {
        if (result.text.includes('\0')) return false;
        clipboard.writeText(result.text);
      } else if (typeof result.image === 'string' && result.text === undefined
          && result.image.startsWith('data:image/png;base64,')) {
        image = nativeImage.createFromDataURL(result.image);
        if (image.isEmpty()) return false;
        clipboard.writeImage(image);
      } else return false;

      pending = true;
      this._suppressUntil = 0;
      const seq = this._getClipboardSeq();
      let baseline: string;
      if (image) {
        const current = clipboard.readImage();
        if (!current || current.isEmpty()) return false;
        const pixels = (img: ElectronNativeImageLike) => img.toBitmap?.() ?? img.toPNG?.();
        const expected = pixels(image), actual = pixels(current);
        if (!expected || !actual || !expected.equals(actual)
            || image.getSize().width !== current.getSize().width
            || image.getSize().height !== current.getSize().height) return false;
        baseline = seq === null ? current.toDataURL() : '';
      } else {
        const text = clipboard.readText();
        if (text !== result.text) return false;
        const files = seq === null ? this._parseFileUriText(text) : [];
        baseline = files.length ? files.map(f => f.uri).join('\n') : text;
      }
      // 读取期间被外部覆盖，拒绝注入，不把他人的内容标为自己的写入。
      if (seq !== this._getClipboardSeq()) return false;
      this._lastClipSeq = seq ?? -1;
      this._lastHash = seq === null ? this._hash(baseline) : null;
      pending = false;
      return true;
    } catch { return false; }
    finally {
      // 回写后读回失败：下次轮询仅忽略本次预期内容，不能直接忽略未知版本。
      if (pending) {
        const files = result.text ? this._parseFileUriText(result.text) : [];
        const expected = files.length ? files.map(f => f.uri).join('\n') : result.text ?? result.image!;
        this._lastHash = this._hash(expected);
        if (image) {
          try { this._lastHash = this._hash(image.toDataURL()); } catch { /* 保留输入指纹 */ }
        }
      }
    }
  }

  /**
   * 将某个历史条目写回系统剪贴板（按类型分类处理）
   * @param {Object} item
   * @returns {boolean} 是否成功
   */
  copyToClipboard(item: MonitorHistoryItem): boolean {
    // 回写抑制（Ditto/CopyQ 同款）：我们自己写入的内容不是「新复制」事件，
    // 写入后重建 _lastHash 基线，防止轮询把回写内容/应用回写/格式转换中间态归档。
    this._suppressUntil = Date.now() + 1500;
    try {
      switch (item.type) {
        case 'image': {
          if (item.dataUrl) {
            const img = nativeImage.createFromDataURL(item.dataUrl);
            if (!img.isEmpty()) {
              clipboard.writeImage(img);
              return true;
            }
          }
          return false;
        }
        case 'rich-text': {
          // 富文本：写 HTML（Electron 会把 text 也一起写入）
          if (item.html) {
            clipboard.writeHTML(item.html);
            return true;
          }
          // 降级为纯文本
          clipboard.writeText(item.plainText || item.text || '');
          return true;
        }
        case 'file': {
          const paths = (item.files || [])
            .map(file => file.path)
            .filter((path): path is string => typeof path === 'string' && path.length > 0);
          if (paths.length === 0 && item.path) paths.push(item.path);
          if (paths.length === 0) return false;

          // macOS：Finder 与多数应用读 public.file-url（单文件）或 NSFilenamesPboardType
          // （多文件 plist 数组）。写纯文本只会粘贴成路径字符串。
          if (process.platform === 'darwin') {
            if (paths.length === 1) {
              clipboard.writeBuffer(
                'public.file-url',
                Buffer.from(`file://${encodeURI(paths[0])}`, 'utf8')
              );
            } else {
              const escapeXml = (v: string): string =>
                v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
              const plist = '<?xml version="1.0" encoding="UTF-8"?>'
                + '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" '
                + '"http://www.apple.com/DTDs/PropertyList-1.0.dtd">'
                + '<plist version="1.0"><array>'
                + paths.map((p) => `<string>${escapeXml(p)}</string>`).join('')
                + '</array></plist>';
              clipboard.writeBuffer('NSFilenamesPboardType', Buffer.from(plist, 'utf8'));
            }
            // 注意：Electron 每次 write* 都会清空其他格式，不能再追加 writeText，
            // 否则会把刚写入的文件格式冲掉（粘贴退化成路径字符串）。
            return true;
          }

          // Windows：Explorer 需要 CF_HDROP / FileNameW，单纯写入 URI 文本只会粘贴成路径字符串。
          // FileNameW 是 Windows 文件拖放/复制使用的 UTF-16LE 路径列表格式。
          const fileNameW = Buffer.from(`${paths.join('\0')}\0\0`, 'utf16le');
          clipboard.writeBuffer('FileNameW', fileNameW);
          return true;
        }
        case 'text':
        default: {
          clipboard.writeText(item.text || '');
          return true;
        }
      }
    } catch (err) {
      console.error(`[Monitor] 回写剪贴板失败: ${(err as Error).message}`);
      return false;
    }
  }

  /**
   * 复制文件路径文本（file 条目「复制路径」按钮，2026-10-10）：
   * 写纯文本路径（多文件换行分隔）而非文件本体——与 copyToClipboard 的
   * FileNameW 回写区分。回写抑制同款：自写内容不当作用户复制归档，
   * 下一拍重建基线为当前剪贴板（路径文本不入历史）。
   * @param {string} id 条目 id
   * @returns {{ok: boolean, error?: string}}
   */
  /**
   * 置顶 toggle（2026-11-11 FR1/FR5）：上限与豁免逻辑收敛于 pin-utils 纯函数；
   * 操作后走 _persist 落盘（渲染层 invoke 后 refresh() 拉取新序）。
   * @param {string} id 条目 id
   * @returns {{ok: boolean, pinned?: boolean, count?: number, error?: string}}
   */
  togglePin(id: string, now: number = Date.now()): { ok: boolean; pinned?: boolean; count?: number; error?: string } {
    const r = applyPinToggle(this.history, id, PIN_LIMIT, now);
    if (!r.ok) return { ok: false, error: r.error || 'pin-limit', count: r.count };
    this.history = r.items;
    this._persist();
    return { ok: true, pinned: r.pinned, count: r.count };
  }

  /**
   * 合并语义底座结果（2026-12-02；P0 标签适配升级）：
   *   - 幂等：先剔除 tagMeta 中旧的 semantic 来源标签，再写入本次结果；
   *   - 规则优先：rule 来源标签与无 meta 的旧数据标签一律保留，语义不得覆盖；
   *   - tagMeta 记录每个标签的来源与分数，支持开关关闭时精确回退；
   *   - 异步到达时条目可能已被删除，静默忽略。
   * @param tagScores 语义标签各自的置信度（0~100），可选；缺省时只记来源不记分数
   */
  applySemanticResult(id: string, tags: unknown, score: unknown, tagScores?: unknown): boolean {
    const item = this.history.find(h => h.id === id);
    if (!item) return false;
    const semanticTags = Array.isArray(tags) ? tags.filter((t): t is string => typeof t === 'string') : [];
    const previous = item.tagMeta && typeof item.tagMeta === 'object' ? item.tagMeta : null;
    const meta: Record<string, TagMetaEntry> = {};
    // 保留规则来源，以及无 meta 的旧数据标签（保守：一律视作 rule）
    const kept: string[] = [];
    for (const t of Array.isArray(item.tags) ? item.tags : []) {
      if (previous && previous[t] && previous[t].source === 'semantic') continue;
      kept.push(t);
      if (previous && previous[t]) meta[t] = previous[t];
      else if (typeof t === 'string') meta[t] = { source: 'rule' };
    }
    const scoreMap = tagScores && typeof tagScores === 'object' ? tagScores as Record<string, unknown> : null;
    for (const t of semanticTags) {
      const s = scoreMap && scoreMap[t];
      meta[t] = typeof s === 'number' && Number.isFinite(s)
        ? { source: 'semantic', score: s }
        : { source: 'semantic' };
    }
    const merged = Array.from(new Set([...kept, ...semanticTags]));
    if (merged.length > 0) item.tags = merged;
    if (Object.keys(meta).length > 0) item.tagMeta = meta;
    if (typeof score === 'number' && Number.isFinite(score)) item.semanticScore = score;
    this._persist();
    return true;
  }

  /**
   * 回退语义标签（2026-12-02 P0；同日托盘解耦）：标签开关关闭时只清 semantic 来源的
   * 标签，rule 来源保留；单项关闭时按 ids 精确清。
   * ⚠️ 不碰 semanticScore —— Todo 打分与标签是两个消费者，归「AI 语义识别」独立开关管。
   * @param ids 待清除的标签 id；undefined = 清除全部 semantic 来源
   * @returns 发生改动的条目数
   */
  clearSemanticTags(ids?: string[]): number {
    const only = Array.isArray(ids) ? ids : null;
    let changed = 0;
    for (const item of this.history) {
      if (!item || !item.tagMeta || typeof item.tagMeta !== 'object') continue;
      const nextMeta: Record<string, TagMetaEntry> = {};
      const nextTags: string[] = [];
      let touched = false;
      for (const t of Array.isArray(item.tags) ? item.tags : []) {
        const m = item.tagMeta[t];
        const isSemantic = m && m.source === 'semantic';
        const inScope = isSemantic && (!only || only.indexOf(t) !== -1);
        if (inScope) {
          touched = true;
          continue;
        }
        nextTags.push(t);
        if (m) nextMeta[t] = m;
      }
      if (!touched) continue;
      item.tags = nextTags.length > 0 ? nextTags : null;
      item.tagMeta = Object.keys(nextMeta).length > 0 ? nextMeta : undefined;
      changed++;
    }
    if (changed > 0) this._persist();
    return changed;
  }

  /**
   * 清除全部语义结果（2026-12-02 托盘独立开关）：AI 语义识别关闭时调用，
   * 同时清 semantic 来源标签与 Todo 打分；rule 标签保留。关闭后既有打标不残留，
   * 重开时新入库条目重新分析。
   * @returns 发生改动的条目数
   */
  clearSemanticResults(): number {
    let changed = 0;
    for (const item of this.history) {
      if (!item) continue;
      let touched = false;
      if (typeof item.semanticScore === 'number') {
        delete item.semanticScore;
        touched = true;
      }
      if (item.tagMeta && typeof item.tagMeta === 'object') {
        const nextMeta: Record<string, TagMetaEntry> = {};
        const nextTags: string[] = [];
        for (const t of Array.isArray(item.tags) ? item.tags : []) {
          const m = item.tagMeta[t];
          if (m && m.source === 'semantic') { touched = true; continue; }
          nextTags.push(t);
          if (m) nextMeta[t] = m;
        }
        item.tags = nextTags.length > 0 ? nextTags : null;
        item.tagMeta = Object.keys(nextMeta).length > 0 ? nextMeta : undefined;
      }
      if (touched) changed++;
    }
    if (changed > 0) this._persist();
    return changed;
  }

  /**
   * 写入待办（2026-12-01 剪贴板转 Todo D2）：仅收 id + 纯数据对象，不收路径。
   * 沿用 togglePin 的 find + mutate + _persist 模式；重复调用覆盖既有 todo。
   * remindedFor / snoozeUntil 两个「仅主进程写」字段不信任载荷：以库内值为准（见 _inheritMainOnlyTodoFields）。
   */
  setItemTodo(id: string, todo: MonitorHistoryItem['todo']): { ok: boolean; error?: string } {
    const item = this.history.find(h => h.id === id);
    if (!item) return { ok: false, error: '未找到该条目' };
    if (!todo || typeof todo !== 'object' || typeof todo.title !== 'string') {
      return { ok: false, error: '待办数据非法' };
    }
    // 「仅主进程写」字段以库内值为准（2026-12-07 评审 R-02）：面板副本可能陈旧
    this._inheritMainOnlyTodoFields(item, todo);
    item.todo = todo;
    // 保存归一化（2026-12-07 待办到期提醒）：非法字段剔除 + 保存即过期标记（spec §5.5）
    this._normalizeTodoOnSave(todo, Date.now());
    this._persist();
    return { ok: true };
  }

  /** 撤销转换：清除条目的 todo 字段（5 秒内可恢复，UX P1-9） */
  removeItemTodo(id: string): { ok: boolean; error?: string } {
    const item = this.history.find(h => h.id === id);
    if (!item) return { ok: false, error: '未找到该条目' };
    delete item.todo;
    this._persist();
    return { ok: true };
  }

  /** 待办完成态 toggle（2026-12-01） */
  toggleTodoComplete(id: string): { ok: boolean; completed?: boolean; error?: string } {
    const item = this.history.find(h => h.id === id);
    if (!item) return { ok: false, error: '未找到该条目' };
    if (!item.todo) return { ok: false, error: '该条目不是待办' };
    item.todo.completed = !item.todo.completed;
    // 取消完成（2026-12-07 待办到期提醒）：生效时间点已过 → 直接置已提醒，不补发提醒窗
    if (!item.todo.completed) {
      const effectiveAt = effectiveReminderAt(item.todo);
      if (effectiveAt !== null && effectiveAt <= Date.now()) item.todo.remindedFor = effectiveAt;
    }
    this._persist();
    return { ok: true, completed: item.todo.completed };
  }

  /**
   * 手动新建待办（2026-12-07 待办手动添加，决策 D3）：构造一条 origin:'manual' 的宿主条目并置顶入库。
   * 复用加密主 JSON 持久化（零新存储设施）；不做链接识别、不算标签（tags 恒为空数组），
   * 不进内容去重集合（_hashSourceOfItem 对 manual 返回 undefined）。
   * 保存归一化与 setItemTodo 同口径（已过期待办直接置 remindedFor，不弹窗）。
   * @param todo 待办纯数据（title 须为非空白字符串）；入库的是副本，调用方后续改动不影响条目
   * @param now 入库时间戳 epoch ms（缺省 Date.now()；测试可注入）
   * @return 新建的历史条目；待办数据非法返回 null
   */
  createTodoItem(todo: MonitorHistoryItem['todo'], now: number = Date.now()): MonitorHistoryItem | null {
    if (!todo || typeof todo !== 'object' || typeof todo.title !== 'string' || !todo.title.trim()) return null;
    const data: NonNullable<MonitorHistoryItem['todo']> = { ...todo };
    // 全新条目库内无旧值：「仅主进程写」的两个字段一律不带（评审 R-02 同口径）
    delete data.remindedFor;
    delete data.snoozeUntil;
    this._normalizeTodoOnSave(data, now);
    const item: MonitorHistoryItem = {
      // id 规则同 _buildItem：<毫秒时间戳>-<随机串>
      id: `${now}-${Math.random().toString(36).slice(2, 8)}`,
      timestamp: now,
      count: 1,
      type: 'text',
      text: data.title,
      preview: data.title.length > 80 ? data.title.slice(0, 80) + '…' : data.title,
      length: data.title.length,
      tags: [],
      origin: 'manual',
      todo: data,
    };
    this.history.unshift(item);
    if (this.history.length > this.maxHistory) {
      // 与 tick 写入路径同口径：置顶条目与待办条目受 trimWithPinned 保护
      this.history = this._trimHistoryWithTrash();
    }
    this._persist();
    return item;
  }

  /**
   * 待办保存归一化（2026-12-07 待办到期提醒，spec §5.5；setItemTodo 与 createTodoItem 共用）：
   *   - notify 存在但非布尔 → 剔除；remindedFor 存在但非有限数 → 剔除；
   *   - snoozeUntil 存在但不是「> now 的有限数」→ 清除（过期 snooze 不残留）；
   *   - 保存即过期：生效时间 ≤ now 且 remindedFor ≠ 生效时间 → 置 remindedFor = 生效时间
   *     （新建 / 编辑已过期待办不弹窗，spec §3-4）。
   * 就地修改传入的 todo 对象；生效时间口径见 todo-reminder.effectiveReminderAt。
   * @param todo 即将挂到条目上的待办数据
   * @param now 保存时刻 epoch ms
   * @return {void}
   */
  _normalizeTodoOnSave(todo: NonNullable<MonitorHistoryItem['todo']>, now: number): void {
    if ('notify' in todo && typeof todo.notify !== 'boolean') delete todo.notify;
    if ('snoozeUntil' in todo
      && !(typeof todo.snoozeUntil === 'number' && Number.isFinite(todo.snoozeUntil) && todo.snoozeUntil > now)) {
      delete todo.snoozeUntil;
    }
    if ('remindedFor' in todo
      && !(typeof todo.remindedFor === 'number' && Number.isFinite(todo.remindedFor))) {
      delete todo.remindedFor;
    }
    const effectiveAt = effectiveReminderAt(todo);
    if (effectiveAt !== null && effectiveAt <= now && todo.remindedFor !== effectiveAt) {
      todo.remindedFor = effectiveAt;
    }
  }

  /**
   * 待办「仅主进程写」字段的继承规则（2026-12-07 评审 R-02）：
   *   - 条目已有 todo：remindedFor / snoozeUntil 一律沿用库内值，载荷带来的同名值忽略——
   *     面板副本可能陈旧（提醒窗「稍后」后不推送面板），照单全收会把 snoozeUntil 抹掉、稍后提醒静默取消；
   *     载荷 dueAt 与库内 dueAt 不同（含一边缺失）= 改期 → snoozeUntil 清除（spec B2）；
   *   - 条目原本没有 todo（首次转待办 / 撤销转换后再转）：两个字段都不带（载荷里的也剥掉）。
   * 就地修改载荷对象；随后仍由 _normalizeTodoOnSave 做保存归一化。
   * @param item 目标条目
   * @param todo 即将写入的待办载荷
   * @return {void}
   */
  _inheritMainOnlyTodoFields(item: MonitorHistoryItem, todo: NonNullable<MonitorHistoryItem['todo']>): void {
    const prev = item.todo;
    delete todo.remindedFor;
    delete todo.snoozeUntil;
    if (!prev) return;
    if (typeof prev.remindedFor === 'number') todo.remindedFor = prev.remindedFor;
    const dueKey = (value: number | undefined): number | null =>
      (typeof value === 'number' && Number.isFinite(value) ? value : null);
    // 未改期才继承 snooze；库内脏值原样交给归一化清除
    if (dueKey(todo.dueAt) === dueKey(prev.dueAt) && typeof prev.snoozeUntil === 'number') {
      todo.snoozeUntil = prev.snoozeUntil;
    }
  }

  /**
   * 标记待办已提醒（2026-12-07 待办到期提醒）：remindedFor 记生效时间点（去重键）。
   * 提醒链路「先写标记、后展示」，杜绝同一时间点重复弹窗与重启重弹（spec C3）。
   * @param id 条目 id
   * @param at 已提醒的生效时间点 epoch ms
   * @return {{ok: boolean, error?: string}}
   */
  markTodoReminded(id: string, at: number): { ok: boolean; error?: string } {
    const item = this.history.find(h => h.id === id);
    if (!item) return { ok: false, error: '未找到该条目' };
    if (!item.todo) return { ok: false, error: '该条目不是待办' };
    if (typeof at !== 'number' || !Number.isFinite(at)) return { ok: false, error: '提醒时间点非法' };
    item.todo.remindedFor = at;
    this._persist();
    return { ok: true };
  }

  /**
   * 待办「稍后提醒」（2026-12-07，spec C8）：写 snoozeUntil = now + ms。
   * 之后生效时间取 snoozeUntil（≥ dueAt），与旧 remindedFor 不等 → 到点再提醒一次；
   * 触发后生效时间仍是 snoozeUntil，原到期时间点不会再弹（spec §3-3）。
   * @param id 条目 id
   * @param now 当前时刻 epoch ms
   * @param ms 稍后时长（缺省 10 分钟，SNOOZE_MS）
   * @return {{ok: boolean, error?: string}}
   */
  snoozeTodo(id: string, now: number, ms: number = SNOOZE_MS): { ok: boolean; error?: string } {
    const item = this.history.find(h => h.id === id);
    if (!item) return { ok: false, error: '未找到该条目' };
    if (!item.todo) return { ok: false, error: '该条目不是待办' };
    const until = now + ms;
    // 时长必须是正的有限数，且折算出的时间点严格晚于 now（否则不构成「稍后」）
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0 || !Number.isFinite(until) || until <= now) {
      return { ok: false, error: '稍后时长非法' };
    }
    item.todo.snoozeUntil = until;
    this._persist();
    return { ok: true };
  }

  /**
   * 待办置已完成（2026-12-07，spec C7 提醒窗「完成」）：已完成时幂等（不重复落盘）。
   * 与 toggleTodoComplete 的区别：只朝「完成」单向写，重复调用不会翻转回未完成。
   * @param id 条目 id
   * @return {{ok: boolean, error?: string}}
   */
  completeTodo(id: string): { ok: boolean; error?: string } {
    const item = this.history.find(h => h.id === id);
    if (!item) return { ok: false, error: '未找到该条目' };
    if (!item.todo) return { ok: false, error: '该条目不是待办' };
    if (item.todo.completed) return { ok: true };
    item.todo.completed = true;
    this._persist();
    return { ok: true };
  }

  copyItemPath(id: string): { ok: boolean; error?: string } {
    const item = this.history.find(h => h.id === id);
    if (!item) return { ok: false, error: '未找到该条目' };
    const paths = (item.files || [])
      .map(f => f.path)
      .filter((p): p is string => typeof p === 'string' && p.length > 0);
    if (paths.length === 0 && item.path) paths.push(item.path);
    if (paths.length === 0) return { ok: false, error: '条目无路径' };
    this._suppressUntil = Date.now() + 1500; // 回写抑制（copyToClipboard 同款）
    try {
      clipboard.writeText(paths.join('\n'));
      return { ok: true };
    } catch (err) {
      console.error(`[Monitor] 复制路径失败: ${(err as Error).message}`);
      return { ok: false, error: (err as Error).message };
    }
  }

  /**
   * 根据 dataUrl 提取 mime 类型
   * @param {string} dataUrl
   * @returns {string}
   */
  _mimeFromDataUrl(dataUrl: string): string {
    if (!dataUrl) return 'image/png';
    const m = /^data:([^;,]+)/.exec(dataUrl);
    return m ? m[1] : 'image/png';
  }

  /**
   * 启动轮询
   */
  start(): void {
    if (this.intervalId) return;
    this.intervalId = setInterval(() => {
      const result = this.tick();
      if (result.changed && this.onChange) {
        this.onChange(result.item, this.history);
      }
    }, this.intervalMs);
  }

  /**
   * 停止轮询
   */
  stop(): void {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    if (this._persistTimer) {
      clearTimeout(this._persistTimer);
      this._persistTimer = null;
    }
    // stop 即 flush（2026-11-02 T2）：before-quit 调 stop，防抖窗口未到期的
    // dirty 数据同步落盘，进程退出不丢已捕获条目（spec 红线 1：不丢剪贴板数据）
    this.flushSync();
  }

  /**
   * 变化回调（由主进程注入）
   * @param {Function} cb - (item, history) => void
   */
  setOnChange(cb: (item: MonitorHistoryItem | null, history: MonitorHistoryItem[]) => void): void {
    this.onChange = cb;
  }

  /**
   * 设置标签识别选项（托盘「自动打标签」下发；识别时 disabled 类直接跳过）
   * @param {{enabled: boolean, tags: Object<string, boolean>}|null} opts
   */
  setTagOptions(opts: TagOptionsLike | null): void {
    this._tagOptions = opts;
  }

  /** 设置自定义标签规则（标签体系二期 P2，2026-10-11；computeTags 运行时入参） */
  setCustomRules(rules: MonitorCustomRule[]): void {
    this._customRules = Array.isArray(rules) && rules.length > 0 ? rules : null;
  }

  /**
   * 获取当前全部历史
   */
  getHistory(): MonitorHistoryItem[] {
    return this.history;
  }

  // ========== 习惯常用面板（2026-12-16） ==========

  /**
   * 启动迁移：旧条目 count/timestamp → usage（幂等，字段本身即标记）。
   * 在 loadFromStorage 的迁移链末尾调用；有变更时由调用方或此处统一落盘一次。
   * @returns 迁移的条目数
   */
  _migrateUsage(): number {
    const r = Frecency.migrateUsage(this.history);
    if (r.migrated > 0) {
      this.history = r.items as MonitorHistoryItem[];
      this._persist();
      console.log(`[Monitor] 习惯统计迁移 ${r.migrated} 条（count/timestamp → usage）`);
    }
    return r.migrated;
  }

  /**
   * 粘贴成功埋点（2026-12-16）：对指定条目 usage.paste+1、刷新 lastPasteAt。
   * 由 index.ts 的 simulate-input 成功分支调用（失败不调——沿用 stats 成功回调语义）。
   * 写盘 300ms 合并，避免连续粘贴反复加密全量 JSON。
   */
  recordPaste(id: string): boolean {
    const item = this.history.find((h) => h.id === id);
    if (!item) return false;
    const now = Date.now();
    if (!item.usage) {
      item.usage = { copy: item.count || 1, paste: 0, lastCopyAt: item.timestamp || now, lastPasteAt: 0 };
    }
    item.usage.paste = (item.usage.paste || 0) + 1;
    item.usage.lastPasteAt = now;
    this._scheduleUsagePersist();
    return true;
  }

  /** usage 埋点写盘合并（300ms 防抖；失败静默，不阻断粘贴主流程） */
  private _usagePersistTimer: ReturnType<typeof setTimeout> | null = null;
  private _scheduleUsagePersist(): void {
    if (this._usagePersistTimer) clearTimeout(this._usagePersistTimer);
    this._usagePersistTimer = setTimeout(() => {
      this._usagePersistTimer = null;
      try { this._persist(); } catch (_) { /* 统计写盘失败静默 */ }
    }, 300);
  }

  /** 敏感标签集合（2026-12-16 D4-a）：这些条目默认不进常用面板，对齐 EcoPaste secrets 跳过先例 */
  private static readonly SENSITIVE_TAGS = ['sensitive', 'otp', 'urlcred', 'bankcard', 'idcard', 'tracking', 'phone'];

  /**
   * 常用面板候选择优（2026-12-16）：过滤敏感/manual 条目 → frecency 打分 → Top limit 候选。
   * 纯数据层，不含语义向量；语义聚类由主进程 IPC 层补做（semanticEngine 在 index.ts 已接入）。
   * @param limit 候选上限（默认 50，供后续 embed + 聚类并取 Top N）
   */
  rankFrequentCandidates(
    limit = 50,
    halfLifeDays?: number,
    recency?: { bonus?: number; halfLifeMs?: number; windowMs?: number } | null
  ): MonitorHistoryItem[] {
    const safe = this.history.filter((item) => {
      if (isManualItem(item)) return false;
      const tags = Array.isArray(item.tags) ? item.tags : [];
      return !tags.some((t) => ClipboardMonitor.SENSITIVE_TAGS.indexOf(t) !== -1);
    });
    return Frecency.rankFrequent(safe, Date.now(), limit, halfLifeDays, recency);
  }

  /** 全库粘贴总数（冷启动判定：=0 表示新用户尚未从面板粘贴过） */
  totalPasteCount(): number {
    return this.history.reduce((sum, h) => sum + (h.usage && h.usage.paste ? h.usage.paste : 0), 0);
  }

  /**
   * 删除单条（2026-12-16 回收站）：软删除——从主历史移出，打 trashedAt 后送入回收站。
   * 手动待办宿主条目（origin:'manual'）也走此路径进回收站（与 clear 的保护口径不同：
   * clear 是批量清空需保护待办，单条删除是用户明确意图，允许删除但可恢复）。
   */
  remove(id: string): void {
    const target = this.history.find((h) => h.id === id);
    if (!target) return;
    this.history = this.history.filter((h) => h.id !== id);
    this._rebuildSeenHashes(); // 删除后重建去重集合：该内容下次复制应能重新归档
    this._trashItems([{ ...target, trashedAt: Date.now() }]);
    this._persist();
  }

  /**
   * 批量送入回收站（2026-12-16）：去重 + 打时间 + 容量裁剪。供 remove 与 LRU 裁剪共用。
   */
  private _trashItems(items: MonitorHistoryItem[]): void {
    if (!items.length) return;
    const now = Date.now();
    const stamped: MonitorHistoryItem[] = items.map((it) => ({ ...it, trashedAt: now }));
    const existing = new Set(this.trash.map((t) => t.id));
    const fresh = stamped.filter((it) => !existing.has(it.id));
    this.trash = fresh.concat(this.trash).slice(0, ClipboardMonitor.TRASH_LIMIT);
  }

  /**
   * 容量裁剪 + 回收站（2026-12-16）：受保护条目（置顶/待办）豁免，被裁的普通条目
   * 送入回收站（用户选「手动删除 + 自动裁剪」进回收站）。返回裁剪后的历史。
   */
  private _trimHistoryWithTrash(): MonitorHistoryItem[] {
    if (this.history.length <= this.maxHistory) return this.history;
    const kept = trimWithPinned(this.history, this.maxHistory);
    if (kept.length < this.history.length) {
      const keptIds = new Set(kept.map((it) => it.id));
      const removed = this.history.filter((it) => !keptIds.has(it.id));
      this._trashItems(removed);
    }
    return kept;
  }

  /**
   * 回收站列表（2026-12-16）：新→旧，调用方（IPC）负责图片缩略图瘦身。
   */
  getTrash(): MonitorHistoryItem[] {
    return this.trash;
  }

  /**
   * 恢复回收站条目（2026-12-16）：从回收站移出，清 trashedAt，插回主历史头部，
   * 重建去重集合（恢复的内容下次复制不应重复归档）。主历史超限时用受保护裁剪。
   */
  restoreTrash(id: string): boolean {
    const idx = this.trash.findIndex((t) => t.id === id);
    if (idx < 0) return false;
    const item = this.trash[idx];
    this.trash = this.trash.filter((t) => t.id !== id);
    const { trashedAt: _dropped, ...rest } = item;
    this.history.unshift(rest as MonitorHistoryItem);
    const src = this._hashSourceOfItem(rest as MonitorHistoryItem);
    if (src !== undefined && src !== null && src !== '') this._seenHashes.add(this._hash(src));
    if (this.history.length > this.maxHistory) {
      this.history = this._trimHistoryWithTrash();
    }
    this._persist();
    return true;
  }

  /**
   * 永久删除回收站单条（2026-12-16）：不可恢复。
   */
  purgeTrash(id: string): boolean {
    const before = this.trash.length;
    this.trash = this.trash.filter((t) => t.id !== id);
    if (this.trash.length === before) return false;
    this._persist();
    return true;
  }

  /**
   * 清空回收站（2026-12-16）：不可恢复。
   */
  clearTrash(): number {
    const n = this.trash.length;
    this.trash = [];
    if (n > 0) this._persist();
    return n;
  }

  /**
   * 设置条目备注（2026-12-16 手边面板）：空串/null 视为清除。主历史与回收站都查。
   */
  setNote(id: string, note: string | null): boolean {
    const apply = (items: MonitorHistoryItem[]): boolean => {
      const it = items.find((h) => h.id === id);
      if (!it) return false;
      if (note === null || note === '') delete it.note;
      else it.note = String(note).slice(0, 500);
      return true;
    };
    const inHistory = apply(this.history);
    const inTrash = apply(this.trash);
    if (inHistory || inTrash) this._persist();
    return inHistory || inTrash;
  }

  /**
   * 清空剪贴板历史
   * 手动待办宿主条目（origin:'manual'）不受清空影响（2026-12-07 待办手动添加，spec §3-1 / §4）：
   * 留在 history、不进撤销快照；剪贴板转待办条目维持既有语义（随历史清空、60s 可撤销）。
   * canUndoClear 语义不变——只看快照是否非空。
   */
  clear(): void {
    const kept = this.history.filter((item) => isManualItem(item));
    const cleared = this.history.filter((item) => !isManualItem(item));
    this.history = kept;
    if (!cleared.length) {
      this._seenHashes.clear();
      this._persist();
      return;
    }
    // 延迟删除：旧数据留在快照里，磁盘在 finalize 前仍写「当前 + 快照」，
    // 因此误点清空后有 60s 窗口可从托盘撤销，重启前退出会 finalize 落实清空。
    this._clearedSnapshot = cleared;
    this._seenHashes.clear();
    if (this._clearFinalizeTimer) clearTimeout(this._clearFinalizeTimer);
    this._clearFinalizeTimer = setTimeout(() => this.finalizeClear(), this._clearUndoMs);
    this._persist();
  }

  /** 清空是否仍在可撤销窗口内（托盘菜单据此显示「撤销清空」） */
  canUndoClear(): boolean {
    return !!(this._clearedSnapshot && this._clearedSnapshot.length);
  }

  /** 最终落实清空：丢弃快照后再落盘，storage.save 才会清掉孤儿图片文件 */
  finalizeClear(): void {
    if (!this._clearedSnapshot) return;
    if (this._clearFinalizeTimer) {
      clearTimeout(this._clearFinalizeTimer);
      this._clearFinalizeTimer = null;
    }
    this._clearedSnapshot = null;
    this._persist();
  }

  /** 撤销清空：快照 + 清空后新复制的条目合并回历史（按 id 去重，新→旧） */
  undoClear(): boolean {
    const snapshot = this._clearedSnapshot;
    if (!snapshot || !snapshot.length) return false;
    if (this._clearFinalizeTimer) {
      clearTimeout(this._clearFinalizeTimer);
      this._clearFinalizeTimer = null;
    }
    this._clearedSnapshot = null;
    const ids = new Set<string>();
    const merged = this.history.concat(snapshot).filter((item) => {
      if (ids.has(item.id)) return false;
      ids.add(item.id);
      return true;
    });
    this.history = merged.length > this.maxHistory ? trimWithPinned(merged, this.maxHistory) : merged;
    this._rebuildSeenHashes();
    this._persist();
    return true;
  }

  /** 从当前 history 重建内容去重集合（恢复/撤销共用） */
  _rebuildSeenHashes(): void {
    this._seenHashes = new Set();
    for (const item of this.history) {
      const src = this._hashSourceOfItem(item);
      if (src !== undefined && src !== null && src !== '') {
        this._seenHashes.add(this._hash(src));
      }
    }
  }

  /** 落盘内容：撤销窗口内把快照并进去，保证磁盘不会提前丢数据 */
  _persistItems(): MonitorHistoryItem[] {
    if (!this._clearedSnapshot || !this._clearedSnapshot.length) return this.history;
    const ids = new Set<string>();
    return this.history.concat(this._clearedSnapshot).filter((item) => {
      if (ids.has(item.id)) return false;
      ids.add(item.id);
      return true;
    });
  }

  /**
   * 触发持久化（若已注入 storage）
   */
  _persist(): void {
    // 防抖合并（2026-11-02 T2）：标记 dirty + 500ms 窗口，连续复制只落盘一次
    // （旧实现每条同步 writeFileSync 2.6MB 加密文件 = 复制瞬间主进程卡 50-200ms）
    if (!this.storage || typeof this.storage.save !== 'function') return;
    this._persistDirty = true;
    if (this._persistTimer) return;
    this._persistTimer = setTimeout(() => {
      this._persistTimer = null;
      this.flushAsync(); // D1：防抖到期异步落盘（同步阻塞仅在退出兜底保留）
    }, this._persistDebounceMs);
  }

  /**
   * 异步落盘（2026-11-02 D1 裁定落实）：防抖窗口到期走本方法，
   * setImmediate 让出当前事件循环 tick 后再写盘，主进程输入/轮询不被单次
   * writeFileSync（2.6MB 加密）阻塞。退出兜底仍是 flushSync（before-quit）。
   */
  flushAsync(): void {
    setImmediate(() => this.flushSync());
  }

  /** 同步兜底落盘：before-quit 退出前调用（进程退出不丢数据） */
  flushSync(): void {
    if (this._persistTimer) {
      clearTimeout(this._persistTimer);
      this._persistTimer = null;
    }
    if (!this._persistDirty) return;
    this._persistDirty = false;
    if (this.storage && typeof this.storage.save === 'function') {
      try {
        // 撤销窗口内写「当前 + 快照」，磁盘不会提前丢数据
        this.storage.save(this._persistItems());
      } catch (err) {
        console.error(`[Monitor] 持久化失败: ${(err as Error).message}`);
      }
    }
    // 回收站（2026-12-16）：与主历史同批次落盘，独立文件；失败静默不阻断主历史
    if (this.storage && typeof this.storage.saveTrash === 'function') {
      try {
        this.storage.saveTrash(this.trash);
      } catch (err) {
        console.error(`[Monitor] 回收站持久化失败: ${(err as Error).message}`);
      }
    }
  }

  /**
   * 从 storage 加载历史（启动时调用），恢复 history + 去重集合
   * @returns {number} 恢复的条目数
   */
  loadFromStorage(): number {
    if (!this.storage || typeof this.storage.load !== 'function') return 0;
    try {
      const items = this.storage.load();
      this.history = Array.isArray(items) ? items : [];
      // 迁移：旧数据无 item.links（链接识别 2026-09-01 新增），补算一次并回写
      this._migrateLinks();
      // 迁移：旧数据无 item.tags（自动打标签 2026-09-09 新增），补算一次并回写。
      // 迁移始终按「全部标签开启」计算（不传 enabled），保证重开开关后历史数据完整。
      this._migrateTags();
      // 迁移：v2 标签集扩展（2026-09-10，5→12 类）——tagSchemaVersion<2 时全量重算。
      // 与 _migrateTags 幂等叠加：本方法先做 schema 门控全量重算，完成后 _migrateTags
      // 对残留 undefined（单条识别失败的留白）自愈，二次启动两者均为零工作。
      this._migrateTagsV2();
      // 回填（2026-12-04 空条目修复）：存量 rich-text 条目缺可见文案（修复前「仅 HTML」入库的空条目）
      // → 从 html 补齐；只补不删，提不出内容的条目原样保留（由用户手动删除）
      this._backfillRichText();
      // 迁移（2026-12-16 习惯常用面板）：旧条目 count/timestamp → usage（幂等，字段即标记）
      this._migrateUsage();
      // 回收站（2026-12-16）：独立文件加载 + 30 天过期清理 + 容量裁剪。
      // 首次升级无文件 → 空数组；清理后若条目减少则回写一次落盘。
      try {
        if (this.storage && typeof this.storage.loadTrash === 'function') {
          const raw = this.storage.loadTrash();
          const now = Date.now();
          const fresh = (Array.isArray(raw) ? raw : []).filter(
            (it) => typeof it.trashedAt === 'number' && now - it.trashedAt <= ClipboardMonitor.TRASH_TTL_MS
          ).slice(0, ClipboardMonitor.TRASH_LIMIT);
          const changed = fresh.length !== raw.length;
          this.trash = fresh as MonitorHistoryItem[];
          if (changed && this.storage && typeof this.storage.saveTrash === 'function') {
            this.storage.saveTrash(this.trash);
          }
        }
      } catch (err) {
        console.warn(`[Monitor] 回收站加载失败，置空: ${(err as Error).message}`);
        this.trash = [];
      }
      // 重建去重集合：恢复的条目不应在下次复制时被重复归档
      this._seenHashes = new Set();
      for (const item of this.history) {
        const hashSource = this._hashSourceOfItem(item);
        if (hashSource !== undefined && hashSource !== null && hashSource !== '') {
          this._seenHashes.add(this._hash(hashSource));
        }
      }
      // （2026-09-09 清理：此处原有重复的第二处 _migrateLinks() 调用，
      //  幂等无害但首次启动多一次全量扫描，已删除；新迁移严禁复制该模式）
      // 首次轮询比对基准：保持 null，让启动时的立即 tick() 能把系统剪贴板
      // 里「未同步过的新内容」归档进来（已同步的由 _seenHashes 去重，保持原位）
      this._lastHash = null;
      console.log(`[Monitor] 从存储恢复了 ${this.history.length} 条历史`);
      return this.history.length;
    } catch (err) {
      console.error(`[Monitor] 加载历史失败: ${(err as Error).message}`);
      return 0;
    }
  }

  /**
   * 历史数据回填（2026-12-04 空条目修复，幂等）：rich-text 条目的 plainText 为空或纯空白
   * （修复前「仅 HTML、无纯文本」入库时 plainText 恒为空串）→ 从 html 提取可见文案，
   * 补齐 plainText/text/length/preview。只补不删：提不出文案的条目原样保留，不自动清洗；
   * 有补算才一次性回写（与 _migrateLinks 同款，严禁逐条 save）。
   * @returns {number} 补齐的条目数
   */
  _backfillRichText(): number {
    let filled = 0;
    for (const item of this.history) {
      if (!item || item.type !== 'rich-text') continue;
      const current = typeof item.plainText === 'string'
        ? item.plainText
        : (typeof item.text === 'string' ? item.text : '');
      if (current.trim().length > 0) continue; // 已有可见文案
      const derived = resolveRichText(current, item.html);
      if (!derived) continue;
      item.plainText = derived;
      item.text = derived;
      item.length = derived.length;
      item.preview = derived.length > 80 ? derived.slice(0, 80) + '…' : derived;
      filled++;
    }
    if (filled > 0 && this.storage && typeof this.storage.save === 'function') {
      this.storage.save(this.history);
      console.log(`[Monitor] 富文本空条目回填完成: ${filled} 条已补可见文案`);
    }
    return filled;
  }

  /**
   * 历史数据迁移：为无 links 字段的 text 条目补算链接标记（幂等）
   * 迁移后持久化，下次启动不再重复计算。
   * @returns {number} 补算的条目数
   */
  _migrateLinks(): number {
    let migrated = 0;
    try {
      const { extractLinks } = require('../common/link-utils');
      for (const item of this.history) {
        if (!item || item.type !== 'text' || !item.text) continue;
        if (isManualItem(item)) continue; // 手动待办不做链接识别（2026-12-07）
        if (item.links !== undefined) continue; // 已有（含显式 null）不重复算
        const links = extractLinks(item.text);
        if (links) {
          item.links = links;
        } else {
          item.links = null; // 显式 null 标记「已识别、无链接」，避免每次启动重算
        }
        migrated++;
      }
      if (migrated > 0 && this.storage && typeof this.storage.save === 'function') {
        this.storage.save(this.history);
        console.log(`[Monitor] 链接标记迁移完成: ${migrated} 条已回写存储`);
      }
    } catch (err) {
      console.warn(`[Monitor] 链接标记迁移失败（不影响使用）: ${(err as Error).message}`);
    }
    return migrated;
  }

  /**
   * 历史数据迁移：为无 tags 字段的 text 条目补算标签（幂等）。
   * 语义（架构 §5.1）：undefined = 未迁移；null = 已识别、无命中；string[] = 已打标。
   * 迁移结束后一次性 save()；失败静默降级，绝不阻塞入库。
   * @returns {number} 补算的条目数
   */
  _migrateTags(): number {
    let migrated = 0;
    try {
      const { computeTags } = require('../common/tag-utils');
      for (const item of this.history) {
        if (!item || item.type !== 'text' || typeof item.text !== 'string') continue;
        if (isManualItem(item)) continue; // 手动待办不打标签（2026-12-07）
        if (item.tags !== undefined) continue; // 幂等：null/数组均视为已处理
        try {
          item.tags = computeTags(item.text, { links: item.links });
          migrated++;
        } catch (err) {
          // 单条失败留白 undefined，下次启动迁移重试（自愈）
        }
      }
      if (migrated > 0 && this.storage && typeof this.storage.save === 'function') {
        this.storage.save(this.history);
        console.log(`[Monitor] 标签迁移完成: ${migrated} 条已回写存储`);
      }
    } catch (err) {
      console.warn(`[Monitor] 标签迁移失败（不影响使用）: ${(err as Error).message}`);
    }
    return migrated;
  }

  /**
   * 历史数据迁移 v2（2026-09-10 标签集扩展 5→12 类，方案 §5）：
   * 读 config 中 tagSchemaVersion（缺省 1），<2 时对全部 text 条目按 v2 引擎
   * 全量重算 tags 并回写，完成后写 2。
   *
   * 设计（方案 §5 + 架构 §5.2 先例）：
   *   - 幂等：版本门控，version≥2 直接返回零工作（验收 5：二次启动不重算）
   *   - 全量重算（拍板 #6）：按 v2 优先级重排旧标签顺序属预期行为，语义最干净
   *   - 迁移始终按「全部标签开启」计算（不传 enabled），保证重开开关后历史完整
   *   - 失败静默降级：整体 try/catch + 逐条防御；任何失败不写版本号，
   *     下次启动自动重试（自愈）；绝不阻塞入库
   *   - 末尾一次性 save()（架构 §12 注意事项 3：严禁逐条 save）
   *   - 隐私红线（验收 8）：只改 item.tags 字段，不触碰加密链路
   * @returns {number} 重算的条目数
   */
  _migrateTagsV2(): number {
    const storage = this.storage;
    let version = 1;
    try {
      version = (storage && typeof storage.getTagSchemaVersion === 'function')
        ? storage.getTagSchemaVersion() : 1;
    } catch (err) { /* 读失败按未迁移处理，走全量重算 */ }
    if (version >= 2) return 0;

    let migrated = 0;
    try {
      const { computeTags } = require('../common/tag-utils');
      for (const item of this.history) {
        if (!item || item.type !== 'text' || typeof item.text !== 'string') continue;
        if (isManualItem(item)) continue; // 手动待办不参与 v2 重算（2026-12-07）
        try {
          item.tags = computeTags(item.text, { links: item.links });
          migrated++;
        } catch (err) {
          // 单条失败留白 undefined：渲染无 chip（正确降级），_migrateTags 下次启动自愈
        }
      }
      if (migrated > 0 && storage && typeof storage.save === 'function') {
        storage.save(this.history); // 末尾一次性回写
      }
      // 全部成功后才写版本号；写失败仅告警（下次启动重复迁移一次，重算幂等无害）
      if (storage && typeof storage.setTagSchemaVersion === 'function') {
        storage.setTagSchemaVersion(2);
      }
      if (migrated > 0) {
        console.log(`[Monitor] 标签 v2 迁移完成: ${migrated} 条已按 12 类引擎重算回写`);
      }
    } catch (err) {
      console.warn(`[Monitor] 标签 v2 迁移失败（不影响使用，下次启动重试）: ${(err as Error).message}`);
    }
    return migrated;
  }

  /**
   * 立即执行一次剪贴板同步（启动时调用）
   *
   * 目的：每次启动都检查系统剪贴板，把「历史里没有的新数据」同步进来。
   * 依赖 tick() 的去重逻辑：
   *   - _lastHash 为 null（尚未读过），读到剪贴板内容会走到 _seenHashes 判断
   *   - 内容已同步过 → _seenHashes 命中，跳过（allowBump=false，保持恢复顺序）
   *   - 内容是新的 → 归档到顶部
   *
   * @returns {{changed: boolean, item: Object|null}}
   */
  syncNow(): TickResult {
    const result = this.tick(false);
    if (result.changed && this.onChange) {
      this.onChange(result.item, this.history);
    }
    return result;
  }

  /**
   * 设置历史上限（可配置），超限时自动裁剪
   * @param {number} max
   */
  setMaxHistory(max: number): void {
    this.maxHistory = max;
    if (this.history.length > this.maxHistory) {
      // 与写入路径（tick 486）同口径：固定条目受 PIN_LIMIT 保护，裸 slice 会误删置顶项。
      const trimmed = this._trimHistoryWithTrash();
      if (trimmed.length !== this.history.length || trimmed.some((it, i) => it !== this.history[i])) {
        this.history = trimmed;
        this._persist();
      }
    }
  }
}

export = ClipboardMonitor;
