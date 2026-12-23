/** Pure offline transforms. Detection only ranks actions, never changes the input. */
import { posix, win32 } from 'node:path';

const { computeTags } = require('../common/tag-utils') as {
  computeTags: (text: string) => string[] | null;
};
const { extractLinks } = require('../common/link-utils') as {
  extractLinks: (text: string) => string[] | null;
};

type Action = { id: string; label: string; recommended: boolean; param?: 'separator' };
type Operation = (text: string, separator?: string) => string;
const newline = /\r\n?|\n/g;
const eol = (text: string) => text.match(/\r\n?|\n/)?.[0] ?? '\n';
const words = /[A-Za-z]+(?:['’][A-Za-z]+)*/g;

function lines(text: string) {
  const rows = text.split(newline);
  const ends = text.match(newline) ?? [];
  if (rows.at(-1) === '') rows.pop();
  return { rows, ends };
}

// Reordered lines keep the original separators by position. A final newline
// terminates a record and must not become a synthetic extra blank row.
function editLines(text: string, transform: (rows: string[]) => string[]) {
  const { rows, ends } = lines(text);
  const out = transform(rows);
  return out.map((row, i) => row + (i < out.length - 1 ? ends[i] : ends[rows.length - 1] ?? '')).join('');
}

function filterLines(text: string, unique: boolean) {
  const { rows, ends } = lines(text);
  const seen = new Set<string>();
  const out: string[] = [];
  let separator = '';
  rows.forEach((row, i) => {
    if (unique ? seen.has(row) : !/\S/.test(row)) return;
    if (unique) seen.add(row);
    out.push(separator, row);
    separator = ends[i] ?? '';
  });
  if (out.length && ends.length === rows.length) out.push(separator);
  return out.join('');
}

function join(text: string, separator?: string) {
  if (typeof separator !== 'string' || separator.length > 128) throw new Error('请输入不超过 128 字符的分隔符');
  const { rows } = lines(text);
  if (text.length + separator.length * rows.length > 16 * 1024 * 1024) throw new Error('合并结果过长');
  return rows.join(separator);
}

function table(text: string) {
  if (!text.includes('\t')) throw new Error('需要以 Tab 分列的表格');
  // Excel quotes tabs and embedded newlines, and escapes quotes by doubling.
  const cells: string[][] = [];
  const columns = /(?:"((?:[^"]|"")*)"|([^\t\r\n]*))(\t|\r\n?|\n|$)/gy;
  let row: string[] = [], last = '';
  while (columns.lastIndex < text.length) {
    const match = columns.exec(text);
    if (!match) throw new Error('无法读取表格');
    const [, quoted, plain, separator] = match;
    row.push(quoted === undefined ? plain : quoted.replace(/""/g, '"').replace(newline, '<br>'));
    last = separator;
    if (separator !== '\t') {
      cells.push(row);
      row = [];
    }
  }
  if (last === '\t') {
    row.push('');
    cells.push(row);
    last = '';
  }
  const width = cells.reduce((max, row) => Math.max(max, row.length), 0);
  if (width * cells.length > 500000) throw new Error('表格过大，请缩小选区');
  const out = cells.map(row => {
    while (row.length < width) row.push('');
    return '| ' + row.map(value => value.replace(/[\\|]/g, '\\$&')).join(' | ') + ' |';
  });
  out.splice(1, 0, '| ' + Array(width).fill('---').join(' | ') + ' |');
  return out.join(eol(text)) + last;
}

function extract(text: string, tokens?: string[] | null) {
  if (!tokens?.length) throw new Error('未找到匹配内容');
  return [...new Set(tokens)].join(eol(text));
}

function otp(text: string) {
  const value = text.trim();
  if (/^\d{4,8}$/.test(value)) return value;
  const hits: string[] = [];
  // Restrict candidates to the same local context as the tag recognizer.
  const keyword = /验证码|校验码|动态码|验证代码|动态密码|短信口令|verification code|security code|one[- ]time (?:code|password)|\bpasscode\b|\botp\b|your code|\bcode\s*(?:is|:|：)/gi;
  for (const match of value.matchAll(keyword)) {
    const index = match.index!;
    const after = value.slice(index + match[0].length, index + match[0].length + 48);
    const before = value.slice(Math.max(0, index - 24), index);
    const token = /(?<![$¥￥€£])\b(?:\d{4,8}|[A-Za-z0-9]{5,8})\b(?!\s{0,2}年)/g;
    const candidates = [...(after.match(token) ?? []), ...(before.match(token) ?? []).reverse()];
    const found = candidates.find(x => /\d/.test(x));
    if (found) hits.push(found);
  }
  return extract(text, hits);
}

function stats(text: string) {
  return [
    '字符数：' + [...text].length,
    '行数：' + lines(text).rows.length,
    '中文字符：' + (text.match(/\p{Script=Han}/gu)?.length ?? 0),
    '英文单词：' + (text.match(words)?.length ?? 0)
  ].join(eol(text));
}

function paths(text: string, key: 'base' | 'dir' | 'ext') {
  return editLines(text, rows => rows.map(row => {
    if (!row) return '';
    if (/^file:\/\//i.test(row)) {
      try {
        const uri = new URL(row);
        const pathname = decodeURIComponent(uri.pathname);
        row = uri.hostname ? '\\\\' + uri.hostname + pathname.replace(/\//g, '\\')
          : pathname.replace(/^\/(?=[a-z]:\/)/i, '');
      } catch { throw new Error('无效文件路径'); }
    }
    return (row.includes('\\') || /^[A-Za-z]:/.test(row) ? win32 : posix).parse(row)[key];
  }));
}

function jsonOffset(text: string, error: Error) {
  const position = /at position (\d+)(?: \(line \d+ column \d+\))?$/.exec(error.message);
  if (position) return Number(position[1]);
  if (!error.message.startsWith('Unexpected token ')) return text.length;
  // Some V8 versions report a token plus a raw excerpt, without an offset.
  // Find the first prefix exhibiting that error (earlier prefixes end at EOF).
  let lo = 0, hi = text.length;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    try { JSON.parse(text.slice(0, mid)); }
    catch (err) {
      if ((err as Error).message.startsWith('Unexpected token ')) {
        hi = mid;
        continue;
      }
    }
    lo = mid;
  }
  return lo;
}

// Use the native grammar for validation only. Serializing its result would
// round long numbers and change key order, duplicate keys and escape sequences.
function json(text: string, mode: 'pretty' | 'minify' | 'check') {
  try { JSON.parse(text); }
  catch (err) {
    // V8 includes input fragments in SyntaxError. Never forward that message.
    const before = text.slice(0, jsonOffset(text, err as Error)).split(newline);
    throw new Error('JSON 格式错误，第 ' + before.length + ' 行，第 ' + (before.at(-1)!.length + 1) + ' 列');
  }
  if (mode === 'check') return 'JSON 格式正确';
  const pretty = mode === 'pretty';
  const br = eol(text);
  let out = '', depth = 0, previous = '';
  // All strings are known to be terminated. Match literals as whole tokens.
  for (const m of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\],:]|[^\s"{}\[\],:]+/g)) {
    const token = m[0];
    const close = token === ']' || token === '}';
    if (close) depth--;
    if (pretty) {
      const open = previous === '[' || previous === '{';
      if (depth > 256 || out.length > 16 * 1024 * 1024) throw new Error('JSON 过大或嵌套过深');
      if (previous === ',' || open !== close) out += br + '  '.repeat(depth);
      if (previous === ':') out += ' ';
    }
    out += token;
    if (token === '[' || token === '{') depth++;
    previous = token;
  }
  return out;
}

function domain(text: string) {
  const value = text.trim();
  if (!/^(?:(?:https?|ftp):\/\/|www\.|localhost\b|\d+\.)\S+$/i.test(value)) throw new Error('请输入完整链接');
  try {
    return new URL(value.includes('://') ? value : 'https://' + value).hostname;
  } catch { throw new Error('无效链接'); }
}

function cleanUrl(text: string) {
  domain(text);
  const hash = text.indexOf('#');
  const base = hash < 0 ? text : text.slice(0, hash);
  const query = base.indexOf('?');
  if (query < 0 || text !== text.trim()) return text;
  const pairs = base.slice(query + 1).split('&');
  const keep: string[] = [];
  for (const part of pairs) {
    let name: string;
    try { name = decodeURIComponent(part.split('=', 1)[0]); }
    catch { return text; }
    // Do not reserialize URLSearchParams. Even harmless changes to the byte
    // encoding of retained parameters can invalidate signatures.
    if (!/^[\w.-]+$/.test(name) || /sign|(?:^|[_.-])sig(?:$|[_.-])|token|hmac|auth|expires?|policy|key[-_]?pair|^x-(?:amz|goog|oss|cos)-|^ossaccesskeyid$|^hdnts$|^skey$/i.test(name)) return text;
    if (!/^(?:utm_(?:source|medium|campaign|term|content|id|source_platform|creative_format|marketing_tactic)|gclid|fbclid|msclkid|dclid|mc_cid|mc_eid)$/i.test(name)) keep.push(part);
  }
  return base.slice(0, query) + (keep.length ? '?' + keep.join('&') : '') + (hash < 0 ? '' : text.slice(hash));
}

function timestamp(text: string) {
  const value = text.trim();
  if (!/^-?(?:\d{1,10}|\d{13})$/.test(value)) throw new Error('请输入秒或 13 位毫秒时间戳');
  const date = new Date(Number(value) * (/\d{13}$/.test(value) ? 1 : 1000));
  return '本地：' + date.toLocaleString('zh-CN', { hour12: false, fractionalSecondDigits: 3,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'
  }) + '\nUTC：' + date.toISOString();
}

function code(text: string) {
  let width = 3;
  for (const run of text.matchAll(/\x60+/g)) width = Math.max(width, run[0].length + 1);
  const fence = '\x60'.repeat(width);
  const br = eol(text);
  return fence + br + text + (/[\r\n]$/.test(text) ? '' : br) + fence;
}

function parseColor(value: string): number[] {
  if (/^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(value)) {
    const hex = value.length === 4 ? value.slice(1).replace(/./g, '$&$&') : value.slice(1);
    return hex.match(/../g)!.map(pair => parseInt(pair, 16));
  }
  const rgb = /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/i.exec(value);
  if (rgb && rgb.slice(1).every(n => Number(n) <= 255)) return rgb.slice(1).map(Number);
  const hsl = /^hsl\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)%\s*,\s*(\d+(?:\.\d+)?)%\s*\)$/i.exec(value);
  if (!hsl || !Number.isFinite(Number(hsl[1])) || Number(hsl[2]) > 100 || Number(hsl[3]) > 100) {
    throw new Error('请输入有效的 HEX、RGB 或 HSL 颜色');
  }
  const h = ((Number(hsl[1]) % 360) + 360) % 360;
  const l = Number(hsl[3]) / 100;
  const amplitude = Number(hsl[2]) / 100 * Math.min(l, 1 - l);
  return [0, 8, 4].map(offset => {
    const k = (offset + h / 30) % 12;
    return Math.round(255 * (l - amplitude * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  });
}

function color(text: string) {
  const rgb = parseColor(text.trim());
  const hex = rgb.map(n => n.toString(16).padStart(2, '0')).join('').toUpperCase();
  const [r, g, b] = rgb.map(v => v / 255);
  const hi = Math.max(r, g, b), lo = Math.min(r, g, b);
  const delta = hi - lo, light = (hi + lo) / 2;
  const saturation = delta ? delta / (1 - Math.abs(2 * light - 1)) : 0;
  const hue = !delta ? 0 : hi === r ? (g - b) / delta
    : hi === g ? 2 + (b - r) / delta : 4 + (r - g) / delta;
  const hsl = [Number(((360 + hue * 60) % 360).toFixed(2)),
    Number((saturation * 100).toFixed(2)) + '%', Number((light * 100).toFixed(2)) + '%'];
  return '#' + hex + '\nrgb(' + rgb.join(', ') + ')\nhsl(' + hsl.join(', ') + ')';
}

const left = /^ +/gm;
const right = /(?<! ) +$/gm;
const registry: Record<string, [string, Operation]> = {
  plain: ['纯文本粘贴', t => t],
  'space-left': ['去除行首空格', t => t.replace(left, '')],
  'space-right': ['去除行尾空格', t => t.replace(right, '')],
  'space-both': ['去除两端空格', t => t.replace(left, '').replace(right, '')],
  'space-collapse': ['合并连续空格', t => t.replace(/ {2,}/g, ' ')],
  'space-blank': ['删除空白行', t => filterLines(t, false)],
  'space-tab2': ['Tab 转 2 空格', t => t.replace(/\t/g, '  ')],
  'space-tab4': ['Tab 转 4 空格', t => t.replace(/\t/g, '    ')],
  unique: ['精确逐行去重', t => filterLines(t, true)],
  links: ['提取链接', t => extract(t, extractLinks(t))],
  emails: ['提取邮箱', t => extract(t, t.match(/[a-zA-Z0-9._%+-]{1,64}@[a-zA-Z0-9.-]{1,253}\.[a-zA-Z]{2,}/g))],
  otp: ['提取验证码', otp],
  'sort-asc': ['逐行升序', t => editLines(t, rows => rows.sort())],
  'sort-desc': ['逐行降序', t => editLines(t, rows => rows.sort().reverse())],
  'join-space': ['用空格合并', t => join(t, ' ')],
  'join-comma': ['用逗号合并', t => join(t, ',')],
  'join-custom': ['自定义分隔符合并', join],
  upper: ['转大写', t => t.toUpperCase()],
  lower: ['转小写', t => t.toLowerCase()],
  title: ['英文首字母大写', t => t.replace(words, w => w[0].toUpperCase() + w.slice(1).toLowerCase())],
  stats: ['文本统计', stats],
  table: ['Excel 转 Markdown', table],
  'json-pretty': ['格式化 JSON', t => json(t, 'pretty')],
  'json-minify': ['压缩 JSON', t => json(t, 'minify')],
  'json-check': ['校验 JSON', t => json(t, 'check')],
  'url-encode': ['URL 编码', encodeURIComponent],
  'url-decode': ['URL 解码', decodeURIComponent],
  domain: ['提取域名', domain],
  'url-clean': ['清理跟踪参数', cleanUrl],
  timestamp: ['时间戳转日期', timestamp],
  color: ['颜色转换', color],
  code: ['转 Markdown 代码块', code],
  filename: ['提取文件名', t => paths(t, 'base')],
  extension: ['提取扩展名', t => paths(t, 'ext')],
  parent: ['提取父目录', t => paths(t, 'dir')]
};

export function textActions(text: string, file: boolean): Action[] {
  const pathIds = ['filename', 'extension', 'parent'];
  const ids = file ? pathIds : Object.keys(registry);
  const sample = text.slice(0, 65536);
  const tags = new Set(file ? [] : computeTags(sample));
  const preferred = new Set(['plain']);
  const add = (...keys: string[]) => keys.forEach(id => preferred.add(id));
  if (file || tags.has('path')) add(...pathIds);
  if (tags.has('otp') || /^\s*\d{4,8}\s*$/.test(sample)) add('otp');
  if (tags.has('email')) add('emails');
  if (tags.has('link')) add('links', 'domain', 'url-clean');
  if (tags.has('color')) add('color');
  if (tags.has('snippet') || tags.has('cmd') || tags.has('config')) add('code');
  if (/^\s*[\[{]/.test(sample)) add('json-pretty', 'json-minify', 'json-check');
  if (/^\s*-?\d{10}(?:\d{3})?\s*$/.test(sample)) add('timestamp');
  if (/^ | $/m.test(sample)) add('space-both');
  if (/ {2}/.test(sample)) add('space-collapse');
  if (/^[ \t]*$/m.test(sample) && /[\n\r]/.test(sample)) add('space-blank');
  if (sample.includes('\t')) add('table', 'space-tab2', 'space-tab4');
  return ids.map((id): Action => ({
    id, label: registry[id][0], recommended: preferred.has(id),
    ...(id === 'join-custom' ? { param: 'separator' } : {})
  })).sort((a, b) => Number(b.recommended) - Number(a.recommended));
}

export function runText(id: string, text: string, separator?: string): string {
  if (typeof id !== 'string' || !Object.hasOwn(registry, id)) throw new Error('未知操作');
  if (typeof text !== 'string') throw new Error('需要文本条目');
  return registry[id][1](text, separator);
}
