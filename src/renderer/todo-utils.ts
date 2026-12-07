/**
 * todo-utils.ts - 剪贴板转 Todo 的本地结构化解析（纯函数，主进程/渲染进程共用）
 *
 * 规格：Docs/技术Spec-剪贴板转Todo-2026-12-01.md §3/§5；
 *       Docs/产品方案-剪贴板转Todo-2026-12-01.md（D1-B / D2 / D3）
 *
 * 硬规则：
 *   - 纯本地规则：零网络、零 LLM、零 IPC（可在主/渲染双端 require/挂载）
 *   - 所有正则线性（无嵌套量词）；输入 64KB 截断（沿 tag-utils 惯例）
 *   - 双端挂载沿 link-utils / tag-utils 惯例：module.exports / window.__clipSenseTodoUtils
 *   - 脚本风格 TS：全部类型声明收在 IIFE 内（避免跨文件全局同名合并冲突）
 *
 * 日期边界（一期）：今天/明天/后天/周X/中文数字点/阿拉伯数字点/HH:MM；
 *   不支持「下周三/月底/季度末」，靠确认卡片可清除兜底。
 * 到期绝对时间（2026-12-03）：parseTodo 额外产 dueAt（epoch ms），展示层按当前日期动态
 *   推导「今天/明天/后天/M月D日（+已过期）」，修复相对日期被固化为文本快照的缺陷。
 */
(function () {
  'use strict';

  // ==================== 类型（IIFE 内，脚本风格防全局合并） ====================
  type Priority = 'low' | 'medium' | 'high';

  /** 待办数据（StorageItem.todo 字段） */
  interface TodoData {
    title: string;
    dueText: string;
    dueLabel: string;
    /** 绝对到期时间（epoch ms）（2026-12-03）：由日期片段解析而来，展示层据此随当前时间动态推导 */
    dueAt?: number;
    priority: Priority;
    tags: string[];
    completed: boolean;
    createdAt: number;
    sourceLine?: number;
  }

  /** 动态到期展示所需的宽松视图字段（兼容无 dueAt 的遗留条目）（2026-12-03） */
  interface TodoDueView {
    dueAt?: number;
    dueText?: string;
    dueLabel?: string;
    createdAt?: number;
  }

  interface TodoUtilsApi {
    MAX_INPUT_LENGTH: number;
    /** referenceNow（2026-12-03）：可注入「现在」，供遗留数据现场重算与测试用；默认 Date.now() */
    parseTodo: (text: string, referenceNow?: number) => TodoData;
    nonEmptyLines: (text: string) => string[];
    isAutoCandidate: (item: { tags?: string[]; todo?: unknown; type?: string; text?: string; semanticScore?: number }) => boolean;
    isSensitiveTags: (tags: string[] | null | undefined) => boolean;
    plainTitle: (text: string) => string;
    /** 到期展示标签随当前时间动态推导（2026-12-03）；取不到绝对时间时回退 dueLabel 原文 */
    formatTodoDueLabel: (todo: TodoDueView, now?: number) => string;
  }

  // ==================== 常量 ====================
  /** 输入上限（与 tag-utils 同档，64KB） */
  const MAX_INPUT_LENGTH = 64 * 1024;

  /** 自动识别的高置信标签：命中即可提示（D1-B） */
  const AUTO_TAGS = ['meeting', 'todo'];

  /** 文本兜底（2026-12-02）：标签漏判时，确定性时间表达仍按规格 §6.1 提示。
   *  裸日期词（「明天会下雨」）在叙事文本里是高频误报，必须搭配时段词/任务动词，
   *  或出现显式钟点（X点 / HH:MM）才提示。 */
  const RE_AUTO_DAY = /(明天|后天|今天|周[一二三四五六日天]|\d{1,2}月\d{1,2}[日号]?)/;
  /** HH:MM 钟点 + 上下文护栏（2026-12-02 误报修复）：钟点前后不得紧邻 数字/./:。
   *  排除：URL/IP 端口（127.0.0.1:15722 的「1:15」）、长数字截段（100:30）、
   *  带秒时间戳尾段（10:43:27 的「43:27」）、小数尾段（3.10:30）。 */
  const RE_CLOCK_HM = /(?<![\d.:])\d{1,2}:\d{2}(?![\d.:])/;
  const RE_CN_CLOCK = /[零〇一二三四五六七八九十两]+\s*点(?:半|\d{1,2}分)?/;
  const RE_NUM_CLOCK = /\d{1,2}\s*点(?:半|\d{1,2}分)?/;
  /** 钟点令牌（解析/提示共用同一交替式，避免两处正则漂移） */
  const RE_CLOCK_TOKEN = new RegExp(RE_CLOCK_HM.source + '|' + RE_CN_CLOCK.source + '|' + RE_NUM_CLOCK.source);
  const RE_AUTO_CLOCK = RE_CLOCK_TOKEN;
  const RE_AUTO_PERIOD = /上午|下午|晚上|中午|早上/;
  const RE_AUTO_REMIND = /提醒(?:我|一下|下)?|记得|别忘(?:了)?|备忘/;

  /**
   * 结构化日志负向闸门（2026-12-02）：安全软件/服务器日志里的 `10:43:27`
   * 会被 RE_AUTO_CLOCK 截成 `10:43` 误判成待办钟点。命中以下任一形态即关闭
   * 文本时间兜底（语义底座与标签门控不受影响）：
   *   - 带秒时间戳：YYYY-MM-DD HH:MM:SS / ISO / hh:mm:ss
   *   - TSV 字段行：单行 ≥5 个 tab（日志导出的多列结构）
   *   - 键值日志：同一行 ≥4 处 `key:` / `key=` 结构（hi.method:... 类）
   */
  const RE_LOG_TIMESTAMP = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}|\b\d{1,2}:\d{2}:\d{2}\b/;

  /** 语义底座 Todo 打分阈值（0~100；原型实测正例 48、普通叙事 ≤10） */
  const SEMANTIC_TODO_THRESHOLD = 30;

  /** 敏感标签：命中则不给自动入口（隐私红线；P1-6 保留手动入口由 UI 层二次确认） */
  const SENSITIVE_TAGS = ['sensitive', 'otp', 'urlcred', 'bankcard', 'idcard', 'tracking', 'phone'];

  /** 中文数字 → 阿拉伯数字 */
  const CN_DIGITS: Record<string, number> = {
    '零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4,
    '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10,
  };

  // ==================== 纯函数 ====================

  /** 非空行（去首尾空白，过滤空行）——多行清单检测用 */
  function nonEmptyLines(text: string): string[] {
    if (typeof text !== 'string') return [];
    return text.split(/\r?\n/).map(s => s.trim()).filter(s => s.length > 0);
  }

  /** 剥离 TODO: / 待办: 前缀，保留原文其余部分 */
  function plainTitle(text: string): string {
    if (typeof text !== 'string') return '';
    return text.replace(/^\s*(?:TODO|待办)\s*[:：]\s*/i, '').trim();
  }

  /** 是否命中敏感标签（自动入口闭 gates） */
  function isSensitiveTags(tags: string[] | null | undefined): boolean {
    if (!Array.isArray(tags)) return false;
    for (const t of tags) {
      if (SENSITIVE_TAGS.indexOf(t) !== -1) return true;
    }
    return false;
  }

  /** 结构化日志/TSV 判定：这类文本里的时间戳不是待办钟点 */
  function looksLikeStructuredLog(text: string): boolean {
    if (RE_LOG_TIMESTAMP.test(text)) return true;
    for (const line of text.split(/\r?\n/)) {
      if ((line.match(/\t/g) || []).length >= 5) return true;
      if ((line.match(/[\w.$-]{1,32}\s*[:=]\s*\S/g) || []).length >= 4) return true;
    }
    return false;
  }

  /** 文本是否含确定性时间表达（标签漏判兜底，避免裸日期叙事误报） */
  function hasDeterministicTime(text?: string): boolean {
    if (typeof text !== 'string') return false;
    const s = text.slice(0, MAX_INPUT_LENGTH);
    if (looksLikeStructuredLog(s)) return false;
    if (RE_AUTO_CLOCK.test(s)) return true;
    if (!RE_AUTO_DAY.test(s)) return false;
    return RE_AUTO_PERIOD.test(s) || RE_AUTO_REMIND.test(s);
  }

  /**
   * 是否自动识别候选（D1-B）：
   *   - tags 含 meeting 或 todo（高置信）
   *   - 或语义底座 Todo 打分达标（2026-12-02，规则前置后异步写入 semanticScore）
   *   - 或文本含确定性时间表达（2026-12-02 兜底：「明天中午提醒我去洗牙」）
   *   - 不含敏感标签
   *   - 未转换过（无 todo 字段）
   *   - 文本类型（图片/文件不提示）
   */
  function isAutoCandidate(item: { tags?: string[]; todo?: unknown; type?: string; text?: string; semanticScore?: number }): boolean {
    if (!item || item.todo) return false;
    if (item.type && item.type !== 'text' && item.type !== 'rich-text') return false;
    const tags = Array.isArray(item.tags) ? item.tags : [];
    if (isSensitiveTags(tags)) return false;
    for (const t of tags) {
      if (AUTO_TAGS.indexOf(t) !== -1) return true;
    }
    if (typeof item.semanticScore === 'number' && item.semanticScore >= SEMANTIC_TODO_THRESHOLD) return true;
    return hasDeterministicTime(item.text);
  }

  /** 中文数字小时解析：「十」=10，「十一」=11，「三」=3 */
  function cnHour(s: string): number | null {
    if (!s) return null;
    if (/^\d+$/.test(s)) return +s;
    if (s === '十') return 10;
    if (s.indexOf('十') === 0 && s.length === 2) {
      const tail = CN_DIGITS[s[1]];
      return tail === undefined ? null : 10 + tail;
    }
    const v = CN_DIGITS[s];
    return v === undefined ? null : v;
  }

  // ==================== 绝对到期时间（2026-12-03 日期随时间更新缺陷修复） ====================

  /** 本地时区当天零点（2026-12-03） */
  function startOfDayTs(ts: number): number {
    const d = new Date(ts);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }

  /** 某天零点 + n 天（走 Date.setDate，避免夏令时下毫秒直加漂移）（2026-12-03） */
  function addDaysFromMidnight(midnight: number, n: number): number {
    const d = new Date(midnight);
    d.setDate(d.getDate() + n);
    return d.getTime();
  }

  /** 周中文名 → getDay 数字（周日为 0）（2026-12-03） */
  const WEEKDAY_CN: Record<string, number> = {
    '日': 0, '天': 0, '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6,
  };

  /** 从片段提取钟点数值（已按时段词换算 24h）（2026-12-03，与 dueLabel 口径同源防漂移） */
  function clockPartsOf(s: string): { h: number; m: number } | null {
    const m = s.match(RE_CLOCK_TOKEN);
    if (!m) return null;
    const c = m[0];
    let h: number | null = null;
    let min = 0;
    const hm24 = c.match(/(\d{1,2}):(\d{2})/);
    if (hm24) {
      h = +hm24[1];
      min = +hm24[2];
    } else {
      const hm = c.match(/^([零〇一二三四五六七八九十两]+|\d{1,2})\s*点/);
      if (hm) {
        h = cnHour(hm[1]);
        if (/半/.test(c)) min = 30;
        else {
          const mm = c.match(/(\d{1,2})分/);
          if (mm) min = +mm[1];
        }
      }
    }
    if (h === null) return null;
    if (/下午|晚上|中午/.test(s) && h < 12) h += 12;
    return { h, m: min };
  }

  /** 片段 →「HH:MM」展示钟点（parseTodo 与动态展示共用同一实现）（2026-12-03） */
  function clockLabelOf(s: string): string {
    const p = clockPartsOf(s);
    if (!p) return '';
    return String(p.h).padStart(2, '0') + ':' + String(p.m).padStart(2, '0');
  }

  /**
   * 日期片段 → 绝对到期时间（epoch ms），解析不了返回 null（2026-12-03）。
   * 词汇表与 parseTodo 抽取口径一致（不发明抽取器不支持的词汇）：
   *   - 今天/明天/后天 → 当日/次日/第三日
   *   - 周X → 下一个对应星期（同日且钟点已过则顺延一周）
   *   - M月D日 → 今年；早于今日超过约半年视为明年（覆盖 12 月写「1月5日」的跨年场景）
   *   - 仅钟点（可带时段词，如「晚上8点」）→ 当日；该时刻已过则顺延一天（避免新建即已过期）
   * 无钟点归到当日零点：展示层「早于今日零点才算过期」，当天不会误报已过期。
   */
  function resolveDueAt(fragment: string, now: number): number | null {
    if (typeof fragment !== 'string' || !fragment) return null;
    const s = fragment.slice(0, 64);
    const dayMatch = s.match(/(今天|明天|后天|周[一二三四五六日天]|\d{1,2}月\d{1,2}[日号]?)/);
    if (!dayMatch && !RE_CLOCK_TOKEN.test(s)) return null;
    const parts = clockPartsOf(s);
    const midnight = startOfDayTs(now);
    const clockMs = parts ? parts.h * 3600000 + parts.m * 60000 : null;

    if (!dayMatch) {
      // 仅钟点（如「下午3点」「晚上8点」）：当日，已过则顺延一天
      if (clockMs === null) return null;
      let t = midnight + clockMs;
      if (t < now) t = addDaysFromMidnight(midnight, 1) + clockMs;
      return t;
    }

    const tok = dayMatch[0];
    if (tok === '今天' || tok === '明天' || tok === '后天') {
      const n = tok === '今天' ? 0 : (tok === '明天' ? 1 : 2);
      const base = addDaysFromMidnight(midnight, n);
      return clockMs === null ? base : base + clockMs;
    }
    if (tok[0] === '周') {
      const target = WEEKDAY_CN[tok[1]];
      if (target === undefined) return null;
      const cur = new Date(now).getDay();
      let ahead = (target - cur + 7) % 7;
      if (ahead === 0 && clockMs !== null && midnight + clockMs <= now) {
        ahead = 7; // 同日但钟点已过 → 下周同日（「下一个对应星期」）
      }
      const base = addDaysFromMidnight(midnight, ahead);
      return clockMs === null ? base : base + clockMs;
    }
    // M月D日（绝对日期，无年份按最近语义补今年/明年）
    const md = tok.match(/(\d{1,2})月(\d{1,2})/);
    if (!md) return null;
    const month = +md[1];
    const day = +md[2];
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    const year = new Date(now).getFullYear();
    const hh = parts ? parts.h : 0;
    const mi = parts ? parts.m : 0;
    let cand = new Date(year, month - 1, day, hh, mi).getTime();
    if (cand < midnight && midnight - cand > 183 * 86400000) {
      cand = new Date(year + 1, month - 1, day, hh, mi).getTime();
    }
    return cand;
  }

  /**
   * 条目的有效绝对到期时间（2026-12-03）：
   *   有 dueAt 直接用；无 dueAt 的遗留条目用 createdAt 作参考时间现场解析 dueText 重算（不写盘）。
   * 都取不到返回 null（展示回退 dueLabel 现状）。
   */
  function effectiveDueAt(todo: TodoDueView, now?: number): number | null {
    if (!todo || typeof todo !== 'object') return null;
    if (typeof todo.dueAt === 'number' && isFinite(todo.dueAt)) return todo.dueAt;
    const frag = typeof todo.dueText === 'string' ? todo.dueText : '';
    if (!frag) return null;
    const ref = typeof todo.createdAt === 'number' && isFinite(todo.createdAt)
      ? todo.createdAt
      : (typeof now === 'number' && isFinite(now) ? now : Date.now());
    return resolveDueAt(frag, ref);
  }

  /**
   * 到期展示标签随当前时间推导（2026-12-03 修复「日期不随时间更新」缺陷）：
   *   今天 15:00 / 明天 15:00 / 后天 15:00；更远或更早 → M月D日（跨年加年份）；
   *   早于今日零点在末尾追加「· 已过期」（纯文本，不引入新颜色）。
   * 时刻从 dueText 片段保留原有时分（无钟点保留时段词）。
   * 取不到绝对时间时回退 dueLabel 原文（遗留兜底，现状）。
   */
  function formatTodoDueLabel(todo: TodoDueView, now?: number): string {
    if (!todo || typeof todo !== 'object') return '';
    const at = effectiveDueAt(todo, now);
    if (at === null) return typeof todo.dueLabel === 'string' ? todo.dueLabel : '';
    const ts = typeof now === 'number' && isFinite(now) ? now : Date.now();
    const diff = Math.round((startOfDayTs(at) - startOfDayTs(ts)) / 86400000);
    let base: string;
    if (diff === 0) base = '今天';
    else if (diff === 1) base = '明天';
    else if (diff === 2) base = '后天';
    else {
      const d = new Date(at);
      const y = d.getFullYear();
      base = (y !== new Date(ts).getFullYear() ? y + '年' : '')
        + (d.getMonth() + 1) + '月' + d.getDate() + '日';
    }
    const frag = typeof todo.dueText === 'string' ? todo.dueText : '';
    const clock = clockLabelOf(frag);
    let tail = '';
    if (clock) tail = ' ' + clock;
    else {
      const pm = frag.match(/上午|下午|晚上|中午|早上/);
      if (pm) tail = ' ' + pm[0];
    }
    let label = base + tail;
    if (at < startOfDayTs(ts)) label += ' · 已过期'; // 末尾追加（2026-12-03）
    return label;
  }

  /**
   * 结构化解析一段文本 → TodoData
   *
   * 日期时间点与时段词分开匹配（关键修复）：「下午3点」若用单一交替正则，
   * 「下午」在位置 0 先命中会丢掉小时；必须分别取 clock 与 period。
   */
  function parseTodo(text: string, referenceNow?: number): TodoData {
    const raw = typeof text === 'string' ? text.slice(0, MAX_INPUT_LENGTH) : '';
    const dayMatch = raw.match(/(明天|后天|今天|周[一二三四五六日天]|\d{1,2}月\d{1,2}[日号]?)/);
    // 时间点：与 hasDeterministicTime 共用 RE_CLOCK_TOKEN（护栏后，URL 端口不再被截成钟点）
    const clockMatch = raw.match(RE_CLOCK_TOKEN);
    // 时段词单独匹配
    const periodMatch = raw.match(/下午|上午|晚上|中午|早上/);

    let dueText = '';
    let dueLabel = '';
    if (dayMatch || clockMatch || periodMatch) {
      const clockTok = clockMatch ? clockMatch[0] : '';
      dueText = (dayMatch ? dayMatch[0] : '')
        + (periodMatch ? periodMatch[0] : '')
        + clockTok
        + (/前|之前/.test(raw) ? '前' : '');

      // 钟点展示与绝对时间解析共用同一实现（2026-12-03 抽出 clockLabelOf，防两处漂移）
      const clockLabel = clockLabelOf(raw);
      // 无钟点时保留时段词（对齐原型：「明天中午」不能只剩「明天」）
      dueLabel = (dayMatch ? dayMatch[0] : '')
        + (clockLabel ? ' ' + clockLabel : (periodMatch ? ' ' + periodMatch[0] : ''));
    }

    // （2026-12-03）「现在」可注入（遗留数据现场重算与测试用）；默认取当前时刻
    const now = typeof referenceNow === 'number' && isFinite(referenceNow) ? referenceNow : Date.now();
    const out: TodoData = {
      title: plainTitle(raw),
      dueText,
      dueLabel,
      priority: 'medium',
      tags: [],
      completed: false,
      createdAt: now,
      sourceLine: 0,
    };
    // （2026-12-03）片段可解析出绝对到期时间才带 dueAt；解析不了的片段不带（展示回退现状）
    const dueAt = dueText ? resolveDueAt(dueText, now) : null;
    if (dueAt !== null) out.dueAt = dueAt;
    return out;
  }

  const api: TodoUtilsApi = {
    MAX_INPUT_LENGTH,
    parseTodo,
    nonEmptyLines,
    isAutoCandidate,
    isSensitiveTags,
    plainTitle,
    formatTodoDueLabel,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (typeof window !== 'undefined') {
    (window as unknown as Record<string, unknown>).__clipSenseTodoUtils = api;
  }
})();
