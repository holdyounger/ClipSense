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
    priority: Priority;
    tags: string[];
    completed: boolean;
    createdAt: number;
    sourceLine?: number;
  }

  interface TodoUtilsApi {
    MAX_INPUT_LENGTH: number;
    parseTodo: (text: string) => TodoData;
    nonEmptyLines: (text: string) => string[];
    isAutoCandidate: (item: { tags?: string[]; todo?: unknown; type?: string; text?: string; semanticScore?: number }) => boolean;
    isSensitiveTags: (tags: string[] | null | undefined) => boolean;
    plainTitle: (text: string) => string;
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

  /**
   * 结构化解析一段文本 → TodoData
   *
   * 日期时间点与时段词分开匹配（关键修复）：「下午3点」若用单一交替正则，
   * 「下午」在位置 0 先命中会丢掉小时；必须分别取 clock 与 period。
   */
  function parseTodo(text: string): TodoData {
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

      let clockLabel = '';
      if (clockMatch) {
        const c = clockTok;
        let h: number | null = null;
        let m = '00';
        const hm24 = c.match(/(\d{1,2}):(\d{2})/);
        if (hm24) {
          h = +hm24[1];
          m = hm24[2];
        } else {
          const hm = c.match(/^([零〇一二三四五六七八九十两]+|\d{1,2})\s*点/);
          if (hm) {
            h = cnHour(hm[1]);
            if (/半/.test(c)) m = '30';
            else {
              const mm = c.match(/(\d{1,2})分/);
              if (mm) m = mm[1];
            }
          }
        }
        if (h !== null) {
          if (/下午|晚上|中午/.test(raw) && h < 12) h += 12;
          clockLabel = String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
        }
      }
      // 无钟点时保留时段词（对齐原型：「明天中午」不能只剩「明天」）
      dueLabel = (dayMatch ? dayMatch[0] : '')
        + (clockLabel ? ' ' + clockLabel : (periodMatch ? ' ' + periodMatch[0] : ''));
    }

    return {
      title: plainTitle(raw),
      dueText,
      dueLabel,
      priority: 'medium',
      tags: [],
      completed: false,
      createdAt: Date.now(),
      sourceLine: 0,
    };
  }

  const api: TodoUtilsApi = {
    MAX_INPUT_LENGTH,
    parseTodo,
    nonEmptyLines,
    isAutoCandidate,
    isSensitiveTags,
    plainTitle,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (typeof window !== 'undefined') {
    (window as unknown as Record<string, unknown>).__clipSenseTodoUtils = api;
  }
})();
