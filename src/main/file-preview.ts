/**
 * file-preview.ts - 文件预览纯函数模块（2026-11-30 图片放大与文件预览）
 *
 * 配套：Docs/产品方案-图片放大与文件预览-2026-11-30.md §4.2/§4.3 + plan T1b。
 *
 * 职责边界（方案红线 3/5）：
 *   - 只做「分类 + 文本头读取」，不做任何执行语义（shell/子进程/动态求值均不出现）；
 *   - 文本双截断：字节 64KB 上限 + 行 50 行上限；NUL 嗅探命中判二进制返回 null；
 *   - 编码仅 UTF-8（替换字符容错），不做多编码探测（方案 §6 非目标）。
 *
 * 纯函数缝设计（对齐 storage.ts encodeCipher 直测模式）：不触 electron 依赖，
 * node:test 直测（tests/file-preview.test.js）；IPC handler（index.ts）负责
 * id 查找与 fs.stat/读取的编排。
 */
'use strict';

/** 文本类扩展名白名单（方案 §4.2：代码/配置/文档类；小写比较） */
const TEXT_EXTENSIONS: ReadonlySet<string> = new Set([
  '.txt', '.md', '.json', '.js', '.ts', '.jsx', '.tsx', '.py', '.java',
  '.c', '.cpp', '.h', '.cs', '.html', '.css', '.xml', '.yml', '.yaml',
  '.ini', '.log', '.csv', '.bat', '.ps1', '.sh',
]);

/** 文本预览双上限（方案 §8 D3 拍板 A：50 行 / 64KB） */
export const TEXT_MAX_LINES = 50;
export const TEXT_MAX_BYTES = 64 * 1024;

/** 分类结果形态 */
export interface PreviewClass {
  kind: 'text' | 'meta';
  /** 小写扩展名（含点，如 '.md'；无扩展名为 ''） */
  ext: string;
}

/** NUL 嗅探窗口（首 8KB；方案 §4.2） */
const NUL_SCAN_WINDOW = 8 * 1024;

/**
 * 提取小写扩展名（含点）；无扩展名返回 ''。
 * 只取最后一段点后缀（`.tar.gz` → '.gz'），路径中的点不影响（取 basename 段）。
 */
export function extensionOf(filePath: string): string {
  const base = String(filePath || '').replace(/\\/g, '/').split('/').pop() || '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return ''; // 无点或首字符点（.gitignore 等）视为无扩展名
  return base.slice(dot).toLowerCase();
}

/**
 * 分类：扩展名白名单 && size ≤ 64KB && 非 NUL 二进制 → text；否则 meta。
 *
 * @param filePath 条目路径（仅用于扩展名判定，不做 IO）
 * @param size     文件字节数（fs.stat 预取）
 * @param head     文件头部字节（供 NUL 嗅探；null=未读取，跳过嗅探）
 * @param statLike 可选 stat 形态（isDirectory 命中直接 meta——目录不预览，方案 §6）
 */
export function classifyPreview(
  filePath: string,
  size: number,
  head: Buffer | null,
  statLike?: { isDirectory?: boolean }
): PreviewClass {
  const ext = extensionOf(filePath);
  const fallback: PreviewClass = { kind: 'meta', ext };
  if (statLike && statLike.isDirectory) return fallback;
  if (!TEXT_EXTENSIONS.has(ext)) return fallback;
  if (!(typeof size === 'number' && size >= 0 && size <= TEXT_MAX_BYTES)) return fallback;
  if (head && head.length > 0 && containsNul(head.subarray(0, NUL_SCAN_WINDOW))) return fallback;
  return { kind: 'text', ext };
}

/** NUL 字节嗅探（伪装文本防线，方案红线 5） */
function containsNul(buf: Buffer): boolean {
  return buf.includes(0);
}

/** readTextHead 返回形态 */
export interface TextHead {
  text: string;
  truncated: boolean;
  totalLinesEst: number;
}

/**
 * 读取文本头：NUL 嗅探 → UTF-8 解码（容错替换）→ 裁前 50 行 → 行数估计。
 *
 * @param buf 文件字节（调用方已按 ≤TEXT_MAX_BYTES 读取；超长时内部再截，
 *            测试 R5 覆盖 64KB 上限兜底）
 * @returns null = 含 NUL 判二进制（调用方降级 meta 卡，方案 §4.3）
 */
export function readTextHead(buf: Buffer): TextHead | null {
  const capped = buf.length > TEXT_MAX_BYTES ? buf.subarray(0, TEXT_MAX_BYTES) : buf;
  if (capped.length > 0 && containsNul(capped.subarray(0, NUL_SCAN_WINDOW))) return null;
  if (capped.length === 0) return { text: '', truncated: false, totalLinesEst: 0 };

  // UTF-8 解码（致命字节替换为 U+FFFD，不抛——GBK 等显示容错符即可，方案 §6）
  const decoded = new TextDecoder('utf-8', { fatal: false }).decode(capped);
  const normalized = decoded.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  const lines = normalized.split('\n');
  // 尾空行归一：末字符是换行时 split 产生的尾空串不计入行数
  const trailingEmpty = lines.length > 1 && lines[lines.length - 1] === '' ? 1 : 0;
  const totalLines = lines.length - trailingEmpty;

  const keep = lines.slice(0, TEXT_MAX_LINES);
  const truncated = totalLines > TEXT_MAX_LINES;
  const text = truncated ? keep.join('\n') : normalized;
  // totalLinesEst：仅基于已读 64KB 内换行数估计（方案 §4.3：不整文件扫描），
  // truncated 时加「可能还有更多」语义下界（+1）。
  const totalLinesEst = truncated ? totalLines + 1 : totalLines;
  return { text, truncated, totalLinesEst };
}

/** 大小人性化（预览卡/角标显示） */
export function formatSize(bytes: number): string {
  if (!(typeof bytes === 'number') || !isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

/** 修改时间人性化（预览卡 meta 行） */
export function formatTime(ms: number): string {
  if (!(typeof ms === 'number') || !isFinite(ms)) return '';
  const d = new Date(ms);
  if (isNaN(d.getTime())) return '';
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// CJS 双形态导出：tsc emit 后 require('./file-preview') 直得纯函数（与 storage 同款）
module.exports = {
  TEXT_MAX_LINES,
  TEXT_MAX_BYTES,
  extensionOf,
  classifyPreview,
  readTextHead,
  formatSize,
  formatTime,
};
