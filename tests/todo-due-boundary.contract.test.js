'use strict';
/**
 * @file todo-due-boundary.contract.test.js
 * @brief 待办到期日（dueAt）边界补强：昨日零点两侧 / 跨年与月末闰日 / 系统时间跳变 / 非法片段
 * @author Montarius
 * @date 2026-12-04
 *
 * 定位：tests/todo-due-date.contract.test.js（12 例）已覆盖 dueAt 词汇表与 diff 0/1/2、过期、
 * 遗留重算；本文件只补它没碰的边界（Docs/测试用例矩阵-2026-12-04.md §1 现状取证）：
 *   A 纯函数层（todo-utils.ts 转译直载）：零点两侧毫秒级、跨年/月末/闰日/周跨年、时钟前拨回拨、
 *     损坏 dueAt 字段、月日越界、钟点换算边界；
 *   B 展示层（main.ts 转译 + 最小 DOM 桩，与 todo-due-date 同构）：注入假 Date，验证真实渲染的
 *     meta 文本在零点两侧与跨年处正确，且不重启仅重绘即随时间变化。
 *
 * 【特征钉死·疑似缺陷】用例沿 tests/live2d-audit.dom.test.js 先例：断言当前实现行为
 * （含已知偏差），非验收期望；修复后须同步修订并在矩阵文档登记。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.isAbsolute(p) ? p : path.join(ROOT, p), 'utf8');
const transpile = (p) => ts.transpileModule(read(p), {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None },
}).outputText;

/**
 * @brief 构造本地时区时间戳
 * @param {number} y 年
 * @param {number} mo 月（1-12）
 * @param {number} d 日
 * @param {number} [h] 时
 * @param {number} [mi] 分
 * @param {number} [s] 秒
 * @param {number} [ms] 毫秒
 * @return {number} epoch ms
 */
const T = (y, mo, d, h = 0, mi = 0, s = 0, ms = 0) => new Date(y, mo - 1, d, h, mi, s, ms).getTime();
const DAY = 86400000;

/** todo-utils.ts 路径：默认仓库源码；红检（变异验证）时用 TODO_UTILS_TS 指向变异副本（与 todo-due-date 同名钩子） */
const UTILS_TS = process.env.TODO_UTILS_TS || 'src/renderer/todo-utils.ts';

/** @brief 转译并直载 todo-utils.ts @return {object} 模块导出 */
function loadUtils() {
  const m = { exports: {} };
  new Function('module', 'window', transpile(UTILS_TS))(m, undefined);
  return m.exports;
}
const utils = loadUtils();

// ==================== A. 纯函数层 ====================

describe('到期判定零点两侧（日粒度边界）', () => {
  const NOW = T(2026, 12, 4, 10);
  const lab = (dueAt, dueText = '明天下午3点', now = NOW) => utils.formatTodoDueLabel({ dueAt, dueText }, now);

  test('dueAt 侧：今日零点前 1ms → 已过期；恰为今日零点 → 今天（不过期）', () => {
    assert.strictEqual(lab(T(2026, 12, 4) - 1), '12月3日 15:00 · 已过期');
    assert.strictEqual(lab(T(2026, 12, 4)), '今天 15:00');
    assert.strictEqual(lab(T(2026, 12, 3)), '12月3日 15:00 · 已过期', '昨日零点整');
    assert.strictEqual(lab(T(2026, 12, 4, 15), '今天下午3点', T(2026, 12, 4, 16)), '今天 15:00',
      '到期判定是日粒度：当天钟点已过不标「已过期」');
  });

  test('now 侧：23:59:59.999 → 明天；再过 1ms → 今天；午夜翻页标签随 now 翻转', () => {
    const due = T(2026, 12, 5);
    assert.strictEqual(lab(due, '明天', T(2026, 12, 4, 23, 59, 59, 999)), '明天');
    assert.strictEqual(lab(due, '明天', T(2026, 12, 5)), '今天');
    assert.strictEqual(lab(due, '明天', T(2026, 12, 5) - 1), '明天');
    assert.strictEqual(lab(T(2026, 12, 4), '明天', T(2026, 12, 5)), '12月4日 · 已过期', '同一条目跨过午夜即转为过期');
  });

  test('diff 2/3 两侧：后天 → 日期形式；无钟点保留时段词；跨月不丢日', () => {
    assert.strictEqual(lab(T(2026, 12, 6), '明天'), '后天');
    assert.strictEqual(lab(T(2026, 12, 7), '明天'), '12月7日');
    assert.strictEqual(lab(T(2026, 12, 6), '明天中午'), '后天 中午');
    assert.strictEqual(lab(T(2027, 1, 2), '明天', T(2026, 12, 31, 10)), '后天', '12-31 看次年 1-2 恰为后天');
  });
});

describe('跨年 / 月末 / 闰日（parseTodo 绝对到期时间）', () => {
  test('相对词跨年：12-31 的「明天/后天/周X」落到次年', () => {
    const ref = T(2026, 12, 31, 10);
    assert.strictEqual(utils.parseTodo('明天下午3点交报告', ref).dueAt, T(2027, 1, 1, 15));
    assert.strictEqual(utils.parseTodo('后天上午9点', ref).dueAt, T(2027, 1, 2, 9));
    assert.strictEqual(utils.parseTodo('周五下午3点', T(2026, 12, 28, 10)).dueAt, T(2027, 1, 1, 15), '12-28（周一）的周五');
    assert.strictEqual(utils.parseTodo('后天', T(2026, 12, 30, 10)).dueAt, T(2027, 1, 1));
  });

  test('月末与闰日：1-30 后天 → 2-1；平年 2-27 后天 → 3-1；闰年 2-27 后天 → 2-29', () => {
    assert.strictEqual(utils.parseTodo('后天交报告', T(2027, 1, 30, 10)).dueAt, T(2027, 2, 1));
    assert.strictEqual(utils.parseTodo('后天交报告', T(2027, 2, 27, 10)).dueAt, T(2027, 3, 1));
    assert.strictEqual(utils.parseTodo('后天交报告', T(2028, 2, 27, 10)).dueAt, T(2028, 2, 29));
    assert.strictEqual(utils.parseTodo('明天交报告', T(2027, 2, 28, 10)).dueAt, T(2027, 3, 1));
    assert.strictEqual(utils.parseTodo('明天交报告', T(2028, 2, 28, 10)).dueAt, T(2028, 2, 29));
  });

  test('M月D日 跨年：12-31 写 1月1日 → 次年；1-1 写 12月31日 → 当年；2027 写 2月29日 → 2028', () => {
    assert.strictEqual(utils.parseTodo('1月1日放假', T(2026, 12, 31, 10)).dueAt, T(2027, 1, 1));
    assert.strictEqual(utils.parseTodo('12月31日交报告', T(2027, 1, 1, 10)).dueAt, T(2027, 12, 31));
    assert.strictEqual(utils.parseTodo('2月29日交报告', T(2027, 12, 4, 10)).dueAt, T(2028, 2, 29));
    assert.strictEqual(utils.parseTodo('1月1日上午9点', T(2026, 12, 31, 10)).dueAt, T(2027, 1, 1, 9));
  });

  test('周X 跨年同日且钟点已过 → 顺延一周（12-31 周四 16:00 写「周四下午3点」）', () => {
    assert.strictEqual(utils.parseTodo('周四下午3点', T(2026, 12, 31, 16)).dueAt, T(2027, 1, 7, 15));
    assert.strictEqual(utils.parseTodo('周四下午3点', T(2026, 12, 31, 14)).dueAt, T(2026, 12, 31, 15));
    assert.strictEqual(utils.parseTodo('周天下午3点', T(2026, 12, 27, 14)).dueAt, T(2026, 12, 27, 15), '「周天」= 周日');
    assert.strictEqual(utils.parseTodo('周日', T(2026, 12, 27, 14)).dueAt, T(2026, 12, 27), '无钟点不触发顺延');
  });

  test('遗留重算跨年：无 dueAt，createdAt=2025-12-31 23:59 的「明天下午3点」→ 2026-01-01 15:00', () => {
    const legacy = { dueText: '明天下午3点', dueLabel: '明天 15:00', createdAt: T(2025, 12, 31, 23, 59) };
    assert.strictEqual(utils.formatTodoDueLabel(legacy, T(2026, 1, 1, 10)), '今天 15:00');
    assert.strictEqual(utils.formatTodoDueLabel(legacy, T(2026, 1, 3, 10)), '1月1日 15:00 · 已过期');
  });
});

describe('展示层跨年格式（年份前缀）', () => {
  test('跨年的远期/过期日期带年份；同年一律不带', () => {
    const lab = (dueAt, now, dueText = '明天') => utils.formatTodoDueLabel({ dueAt, dueText }, now);
    assert.strictEqual(lab(T(2027, 1, 1, 15), T(2026, 12, 31, 10), '明天下午3点'), '明天 15:00');
    assert.strictEqual(lab(T(2027, 1, 1), T(2026, 12, 30, 10)), '后天');
    assert.strictEqual(lab(T(2027, 1, 1), T(2026, 12, 29, 10)), '2027年1月1日');
    assert.strictEqual(lab(T(2026, 12, 31, 15), T(2027, 1, 1, 10), '明天下午3点'), '2026年12月31日 15:00 · 已过期');
    assert.strictEqual(lab(T(2027, 1, 1), T(2027, 1, 2, 10)), '1月1日 · 已过期', '去年份之外不带年份');
    assert.strictEqual(lab(T(2026, 12, 31), T(2027, 1, 2, 10)), '2026年12月31日 · 已过期');
  });
});

describe('系统时间跳变（dueAt 展示必须随时钟动态推导）', () => {
  const DUE = T(2026, 12, 5, 15); // 12-4 创建的「明天下午3点」
  const todo = { dueAt: DUE, dueText: '明天下午3点', dueLabel: '明天 15:00' };
  const at = (now) => utils.formatTodoDueLabel(todo, now);

  test('时钟前拨：明天 → 今天 → 过期日期（陈旧 dueLabel 快照「明天 15:00」不再被采信）', () => {
    assert.strictEqual(at(T(2026, 12, 4, 10)), '明天 15:00');
    assert.strictEqual(at(T(2026, 12, 5, 0, 0, 0, 1)), '今天 15:00', '跨过午夜即翻页');
    assert.strictEqual(at(T(2026, 12, 6, 10)), '12月5日 15:00 · 已过期');
    assert.strictEqual(at(T(2027, 12, 4, 10)), '2026年12月5日 15:00 · 已过期', '大幅前拨：年份前缀');
  });

  test('时钟回拨：过期标记消失、恢复「后天/明天」；纯函数无状态，重复调用结果一致', () => {
    assert.ok(at(T(2026, 12, 6, 10)).endsWith('已过期'));
    assert.strictEqual(at(T(2026, 12, 3, 10)), '后天 15:00');
    assert.strictEqual(at(T(2026, 12, 4, 10)), '明天 15:00');
    assert.strictEqual(at(T(2026, 12, 4, 10)), at(T(2026, 12, 4, 10)), '同一 now 两次调用一致');
    assert.strictEqual(at(T(2025, 12, 4, 10)), '2026年12月5日 15:00', '大幅回拨一年');
  });

  test('now 非法（NaN/undefined）→ 退回 Date.now()，不抛不产 NaN 标签', () => {
    const realNow = Date.now;
    let v = T(2026, 12, 5, 10);
    Date.now = () => v;
    try {
      assert.strictEqual(utils.formatTodoDueLabel(todo, NaN), '今天 15:00');
      assert.strictEqual(utils.formatTodoDueLabel(todo), '今天 15:00');
    } finally { Date.now = realNow; }
  });
});

describe('损坏的 dueAt 字段与非对象入参（故障注入）', () => {
  const NOW = T(2026, 12, 4, 10);
  const base = { dueText: '明天下午3点', dueLabel: '明天 15:00', createdAt: T(2026, 12, 2, 23, 59) };

  test('dueAt 为 NaN / Infinity / 字符串 → 不采信，按 dueText + createdAt 现场重算', () => {
    for (const bad of [NaN, Infinity, -Infinity, '1762300800000', null, undefined]) {
      const r = utils.formatTodoDueLabel({ ...base, dueAt: bad }, NOW);
      assert.strictEqual(r, '12月3日 15:00 · 已过期', `dueAt=${String(bad)}`);
    }
  });

  test('dueAt=0 被当作合法 epoch（1970）→ 带年份的过期日期；缺 createdAt 则用 now 重算', () => {
    assert.strictEqual(utils.formatTodoDueLabel({ ...base, dueAt: 0, dueText: '明天下午3点' }, NOW), '1970年1月1日 15:00 · 已过期');
    assert.strictEqual(utils.formatTodoDueLabel({ dueAt: NaN, dueText: '明天下午3点' }, NOW), '明天 15:00', '无 createdAt：以 now 为参考');
  });

  test('非对象 / 空字段 → 空串，不抛', () => {
    assert.strictEqual(utils.formatTodoDueLabel(null, NOW), '');
    assert.strictEqual(utils.formatTodoDueLabel('x', NOW), '');
    assert.strictEqual(utils.formatTodoDueLabel(42, NOW), '');
    assert.strictEqual(utils.formatTodoDueLabel({}, NOW), '');
    assert.strictEqual(utils.formatTodoDueLabel({ dueAt: NaN }, NOW), '');
  });
});

describe('日期片段合法性边界（月/日越界）', () => {
  const NOW = T(2026, 12, 4, 10);

  test('月 0/13、日 0/32 → 不带 dueAt（展示回退静态 dueLabel），dueText/dueLabel 原样保留', () => {
    for (const s of ['13月5日交报告', '0月1日交报告', '12月0日交报告', '12月32日交报告']) {
      const p = utils.parseTodo(s, NOW);
      assert.strictEqual(Object.prototype.hasOwnProperty.call(p, 'dueAt'), false, s);
      assert.ok(p.dueText.length > 0 && p.dueLabel.length > 0, '片段仍进 dueText 供确认卡片展示/清除');
    }
  });

  test('合法上下界：1月1日 / 12月31日 / 当月当日 → 有 dueAt', () => {
    assert.strictEqual(utils.parseTodo('1月1日交报告', T(2027, 7, 4, 10)).dueAt, T(2028, 1, 1), '7 月写 1月1日（早于今日超过约半年）→ 明年');
    assert.strictEqual(utils.parseTodo('1月1日交报告', T(2027, 2, 1, 10)).dueAt, T(2027, 1, 1), '2 月写 1月1日（早于今日仅 31 天）→ 仍按今年');
    assert.strictEqual(utils.parseTodo('12月31日', T(2027, 1, 1, 10)).dueAt, T(2027, 12, 31));
    assert.strictEqual(utils.parseTodo('12月4日', NOW).dueAt, T(2026, 12, 4));
    assert.strictEqual(utils.parseTodo('12月4日下午3点', NOW).dueAt, T(2026, 12, 4, 15));
  });

  test('【特征钉死·设计待确认 X-13】M月D日 早于今日但未超过约半年 → 落在今年（确认后即显示已过期）', () => {
    // resolveDueAt 的年份补全：cand < 今日零点且差距 > 183 天才补明年（todo-utils.ts:288-290）。
    // 12-04 写「6月5日」→ 2026-06-05（过去）；写「6月3日」→ 2027-06-03。产品是否应把 183 天内的过去日期也补明年，待确认。
    assert.strictEqual(utils.parseTodo('6月5日交报告', NOW).dueAt, T(2026, 6, 5));
    assert.strictEqual(utils.parseTodo('6月3日交报告', NOW).dueAt, T(2027, 6, 3));
    assert.strictEqual(utils.formatTodoDueLabel({ dueAt: T(2026, 6, 5), dueText: '6月5日' }, NOW), '6月5日 · 已过期');
  });

  test('【特征钉死·疑似缺陷 X-09】非法日历日期静默进位：2月30日 → 3月2日，4月31日 → 5月1日', () => {
    // resolveDueAt 只校验 day ∈ [1,31]（todo-utils.ts:283），new Date(year, m-1, day) 对 2月30日 自动进位。
    // 修复后（按真实月历校验 → 不带 dueAt）本用例须改为断言「不带 dueAt」。
    assert.strictEqual(utils.parseTodo('2月30日交报告', NOW).dueAt, T(2027, 3, 2));
    assert.strictEqual(utils.parseTodo('4月31日交报告', NOW).dueAt, T(2027, 5, 1));
    assert.strictEqual(utils.formatTodoDueLabel({ dueAt: utils.parseTodo('2月30日交报告', T(2027, 2, 1, 10)).dueAt, dueText: '2月30日' }, T(2027, 2, 1, 10)),
      '3月2日', '展示日期与用户写的 2月30日 不一致且无提示');
  });
});

describe('钟点换算边界', () => {
  const NOW = T(2026, 12, 4, 10);
  const clockOf = (s) => { const p = utils.parseTodo(s, NOW); return [p.dueLabel.trim(), p.dueAt === undefined ? null : new Date(p.dueAt).getHours() * 100 + new Date(p.dueAt).getMinutes()]; };

  test('中午/下午 12 点 → 12:00；晚上 11 点半 → 23:30；凌晨（非时段词）2 点 → 02:00；中文数字 18 点', () => {
    assert.deepStrictEqual(clockOf('中午12点吃饭'), ['12:00', 1200]);
    assert.deepStrictEqual(clockOf('下午12点开会'), ['12:00', 1200]);
    assert.deepStrictEqual(clockOf('晚上11点半睡觉'), ['23:30', 2330]);
    assert.deepStrictEqual(clockOf('凌晨2点起床'), ['02:00', 200]);
    assert.deepStrictEqual(clockOf('十八点下班'), ['18:00', 1800]);
    assert.deepStrictEqual(clockOf('9点05分出发'), ['09:05', 905]);
    assert.deepStrictEqual(clockOf('09:05 出发'), ['09:05', 905]);
  });

  test('仅钟点且当日已过 → 顺延一天（避免新建即过期）；未过 → 当日', () => {
    const evening = utils.parseTodo('晚上8点跑步', NOW);
    assert.strictEqual(evening.dueAt, T(2026, 12, 4, 20));
    const morning = utils.parseTodo('上午9点站会', NOW);
    assert.strictEqual(morning.dueAt, T(2026, 12, 5, 9), '10:00 写上午 9 点 → 明天');
    assert.strictEqual(utils.parseTodo('10点开会', NOW).dueAt, T(2026, 12, 4, 10), '恰好等于 now 不算已过（t < now 才顺延）');
    assert.strictEqual(utils.parseTodo('9点59分开会', NOW).dueAt, T(2026, 12, 5, 9, 59), 'now 前 1 分钟 → 顺延');
  });

  test('中文小时解析不到（二十三点）→ 有 dueText 无 dueAt，展示回退 dueLabel', () => {
    const p = utils.parseTodo('二十三点睡觉', NOW);
    assert.strictEqual(p.dueText, '二十三点');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(p, 'dueAt'), false);
  });

  test('「前/之前」后缀进 dueText 不影响 dueAt；词序打乱仍按 日+时段+钟点 归一', () => {
    const a = utils.parseTodo('明天下午3点前交', NOW);
    assert.deepStrictEqual([a.dueText, a.dueLabel, a.dueAt], ['明天下午3点前', '明天 15:00', T(2026, 12, 5, 15)]);
    const b = utils.parseTodo('明天去交下午3点的报告', NOW);
    assert.deepStrictEqual([b.dueText, b.dueLabel, b.dueAt], ['明天下午3点', '明天 15:00', T(2026, 12, 5, 15)]);
    const c = utils.parseTodo('后天 上午9点', NOW);
    assert.deepStrictEqual([c.dueText, c.dueLabel, c.dueAt], ['后天上午9点', '后天 09:00', T(2026, 12, 6, 9)]);
  });

  test('【特征钉死·疑似缺陷 X-10】「晚上12点」被解析为当日正午 12:00（时段词 +12 仅对 h<12 生效）', () => {
    // clockPartsOf：/下午|晚上|中午/.test(s) && h < 12 → h += 12（todo-utils.ts:224）；12 不加 → 正午。
    // 用户语义是 24:00（次日零点）。修复后本用例须改为断言次日 00:00。
    assert.deepStrictEqual(clockOf('晚上12点睡觉'), ['12:00', 1200]);
    assert.deepStrictEqual(clockOf('晚上12点半睡觉'), ['12:30', 1230]);
  });

  test('【特征钉死·疑似缺陷 X-11】小时无上界校验：「25点」→ 次日 01:00，标签显示 25:00', () => {
    // 修复后本用例须改为断言「不带 dueAt」或规范化。
    const p = utils.parseTodo('25点开会', NOW);
    assert.deepStrictEqual([p.dueLabel.trim(), p.dueAt], ['25:00', T(2026, 12, 5, 1)]);
    assert.strictEqual(utils.parseTodo('明天25点开会', NOW).dueAt, T(2026, 12, 6, 1));
  });

  test('【特征钉死·设计待确认 X-12】词汇外相对词被部分匹配：大后天 → 后天；下周五 → 本周五', () => {
    // 文件头自述不支持「下周三/月底」（todo-utils.ts:16-17，靠确认卡片可清除兜底）；「大后天」未列。
    const friday = T(2026, 12, 4, 10); // 2026-12-04 是周五
    assert.strictEqual(utils.parseTodo('大后天交报告', NOW).dueAt, T(2026, 12, 6));
    assert.strictEqual(utils.parseTodo('下周五交周报', friday).dueAt, T(2026, 12, 4), '周五当天写「下周五」→ 当日零点 → 确认后即显示已过期');
  });
});

// ==================== B. 展示层：真执行 main.ts，注入假 Date ====================

const SOURCES = ['src/renderer/i18n.ts', UTILS_TS, 'src/renderer/renderer.ts',
  'src/renderer/spring-anim.ts', 'src/renderer/entry-anim.ts', 'src/renderer/dock-anim.ts',
  'src/renderer/header-hover-ui.ts', 'src/renderer/main.ts'].map(transpile).join('\n;\n');

/**
 * @brief 构造元素 classList 桩
 * @param {object} el 元素桩
 * @return {object} classList
 */
function makeClassList(el) {
  const readSet = () => new Set(String(el.className || '').split(/\s+/).filter(Boolean));
  const write = (set) => { el.className = [...set].join(' '); };
  return {
    add(...cs) { const s = readSet(); cs.forEach((c) => s.add(c)); write(s); },
    remove(...cs) { const s = readSet(); cs.forEach((c) => s.delete(c)); write(s); },
    toggle(c, force) {
      const s = readSet(); const has = s.has(c);
      const target = force === undefined ? !has : !!force;
      if (target) s.add(c); else s.delete(c); write(s); return target;
    },
    contains(c) { return readSet().has(c); },
  };
}

/**
 * @brief 构造最小 DOM 元素桩（与 todo-due-date.contract.test.js 同构）
 * @param {string} tagName 标签名
 * @return {object} 元素桩
 */
function makeElement(tagName) {
  const el = {
    tagName: String(tagName || 'div').toUpperCase(),
    children: [], parentNode: null, className: '', id: '', textContent: '', title: '',
    type: '', value: '', placeholder: '', hidden: false, disabled: false,
    scrollTop: 0, scrollHeight: 0, clientHeight: 100, style: {}, dataset: {},
    isConnected: true, listeners: {}, _innerHTML: '', offsetWidth: 100,
  };
  el.classList = makeClassList(el);
  el.addEventListener = (t, fn) => { (el.listeners[t] = el.listeners[t] || []).push(fn); };
  el.removeEventListener = () => {};
  el.dispatch = (t, evt) => {
    let prevented = false;
    const base = { target: el, currentTarget: el, stopPropagation() {}, preventDefault() { prevented = true; } };
    for (const fn of (el.listeners[t] || []).slice()) fn(Object.assign(base, evt || {}));
    return { prevented };
  };
  el.appendChild = (child) => { child.parentNode = el; el.children.push(child); return child; };
  el.insertBefore = (child, ref) => {
    child.parentNode = el;
    const i = ref ? el.children.indexOf(ref) : -1;
    if (i >= 0) el.children.splice(i, 0, child); else el.children.push(child);
    return child;
  };
  el.closest = (sel) => {
    if (typeof sel !== 'string' || !/^[.#]/.test(sel) || sel.includes('[')) {
      if (typeof sel !== 'string' || /^[a-z]+$/i.test(sel)) {
        let node = el;
        while (node) { if (node.tagName === String(sel).toUpperCase()) return node; node = node.parentNode; }
      }
      return null;
    }
    const match = (n) => {
      if (!n) return false;
      if (sel.startsWith('.')) return String(n.className || '').split(/\s+/).includes(sel.slice(1));
      return n.id === sel.slice(1);
    };
    let node = el;
    while (node) { if (match(node)) return node; node = node.parentNode; }
    return null;
  };
  el.querySelector = (sel) => { const out = el.querySelectorAll(sel); return out.length ? out[0] : null; };
  el.querySelectorAll = (sel) => {
    if (typeof sel !== 'string' || !sel.startsWith('.')) return [];
    const cls = sel.slice(1); const out = [];
    const walk = (node) => { for (const c of node.children) { if (String(c.className || '').split(/\s+/).includes(cls)) out.push(c); walk(c); } };
    walk(el); return out;
  };
  el.setAttribute = (k, v) => { if (k === 'title') el.title = v; else el['_attr_' + k] = v; };
  el.getAttribute = (k) => (k === 'title' ? el.title : el['_attr_' + k]);
  el.getBoundingClientRect = () => ({ top: 0, bottom: 10, height: 10, width: 100, left: 0, right: 100 });
  el.focus = () => {}; el.blur = () => {}; el.scrollTo = () => {};
  el.remove = () => {
    if (!el.parentNode) return;
    const i = el.parentNode.children.indexOf(el);
    if (i >= 0) el.parentNode.children.splice(i, 1);
    el.parentNode = null; el.isConnected = false;
  };
  Object.defineProperty(el, 'innerHTML', {
    get() { return el._innerHTML; },
    set(v) { el._innerHTML = String(v); el.children.length = 0; },
  });
  return el;
}

/**
 * @brief 构造 document 桩
 * @return {object} document 桩
 */
function makeDocument() {
  const registry = new Map();
  const doc = {
    visibilityState: 'visible', listeners: {}, body: makeElement('body'),
    createElement: (t) => makeElement(t),
    getElementById(id) {
      if (!registry.has(id)) { const el = makeElement('div'); el.id = id; registry.set(id, el); }
      return registry.get(id);
    },
    addEventListener(t, fn) { (doc.listeners[t] = doc.listeners[t] || []).push(fn); },
    removeEventListener() {},
    querySelectorAll: () => [],
    activeElement: null,
  };
  return doc;
}

/**
 * @brief 构造 window.clipboardAPI 桩（main.ts 初始化所需的全部桥方法）
 * @param {Array} history 历史条目
 * @return {object} window 桩
 */
function makeWindow(history) {
  const noop = async () => ({ ok: true });
  return {
    clipboardAPI: {
      platform: 'win32', getHistory: async () => history, copyItem: noop, copyItemPath: noop,
      simulateInput: noop, removeItem: noop, clearHistory: noop, openExternal: noop, openFileLocation: noop,
      openPath: noop, getFileIcon: async () => null, getFilePreview: async () => null,
      focusSearch: async () => true, blurSearch: async () => true,
      setSearchActive: () => {}, setPinned: async () => true, verifyPinned: async () => false,
      getCountdown: async () => ({ isCountingDown: false, remainingMs: null }),
      mouseEnter: () => {}, mouseLeave: () => {}, diagHit: () => {},
      getWindowBounds: async () => null, updateDraggedPosition: async () => true,
      dragStart: async () => true, dragEnd: async () => true,
      getBackgroundPattern: async () => null, getTagRules: async () => [],
      getTagSettings: async () => null, getWelcomeState: async () => ({}),
      getLang: async () => 'zh-CN', setWelcomeShown: noop, setAltPassTipShown: noop,
      setOverlayActive: () => {}, toggleItemPin: noop, toggleTodoComplete: noop, removeItemTodo: noop,
      setItemTodo: noop, requestEntryPulse: () => {}, validateTagRule: noop, setTagRules: noop,
      onHistoryUpdated: () => {}, onCountdownUpdate: () => {}, onTagSettingsUpdated: () => {},
      onTagRulesUpdated: () => {}, onLangChanged: () => {}, onWindowOpacity: () => {},
      onWindowVisibility: () => {}, onHeaderHover: () => {}, onAboutShow: () => {},
      onBackgroundPatternChanged: () => {}, onModifierPassthrough: () => {}, onTagRulesManagerOpen: () => {},
    },
  };
}

/**
 * @brief 构造受控假 Date（harness 内的 new Date() 与 Date.now() 都取受控值）
 * @param {object} clock { now } 受控时钟对象
 * @return {Function} Date 子类
 */
function makeFakeDate(clock) {
  return class FakeDate extends Date {
    constructor(...args) { if (args.length === 0) super(clock.now); else super(...args); }
    static now() { return clock.now; }
  };
}

const flushAsync = async () => { for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r)); };
const hasClass = (el, cls) => String(el.className || '').split(/\s+/).includes(cls);
/**
 * @brief 深度收集带指定 class 的元素
 * @param {object} el 根元素
 * @param {string} cls class 名
 * @param {object[]} [out] 累加器
 * @return {object[]}
 */
function findAll(el, cls, out = []) {
  for (const c of el.children) { if (hasClass(c, cls)) out.push(c); findAll(c, cls, out); }
  return out;
}
const findByClass = (el, cls) => findAll(el, cls)[0] || null;

/**
 * @brief 装配 main.ts harness（假时钟 + 最小 DOM/IPC 桩）
 * @param {number} now 初始「当前时间」
 * @param {object[]} history 历史条目
 * @return {{ document: object, clock: object }} harness 句柄
 */
function loadHarness(now, history) {
  const clock = { now };
  const document = makeDocument();
  const window = makeWindow(history);
  const navigator = { language: 'zh-CN' };
  const localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  new Function('Date', 'document', 'window', 'navigator', 'localStorage', 'module',
    'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
    'requestAnimationFrame', 'MutationObserver', 'getComputedStyle', SOURCES)(
    makeFakeDate(clock), document, window, navigator, localStorage, undefined,
    setTimeout, clearTimeout, setInterval, clearInterval,
    (fn) => setTimeout(fn, 0),
    function MutationObserverStub() { this.observe = () => {}; this.disconnect = () => {}; },
    () => ({}),
  );
  return { document, clock };
}

/**
 * @brief 构造一条待办条目
 * @param {string} id 条目 id
 * @param {string} title 标题
 * @param {object} todoPatch todo 字段覆盖
 * @param {number} [ts] 创建时间基准
 * @return {object} 条目
 */
function mkTodoItem(id, title, todoPatch, ts = T(2026, 12, 1, 10)) {
  return {
    id, type: 'text', timestamp: ts, text: title, length: title.length, tags: [],
    todo: Object.assign({ title, dueText: '', dueLabel: '', priority: 'medium', tags: [], completed: false, createdAt: ts }, todoPatch),
  };
}

/**
 * @brief 打开待办视图（等待异步初始化后点击视图切换）
 * @param {object} document document 桩
 * @return {Promise<object>} #list 元素
 */
async function openTodo(document) {
  await flushAsync();
  document.getElementById('viewSwitch').dispatch('click');
  return document.getElementById('list');
}

/**
 * @brief 取指定标题待办行的 meta 文本
 * @param {object} listEl #list 元素
 * @param {string} title 标题
 * @return {string} meta 文本（无 meta 行返回空串）
 */
function metaOf(listEl, title) {
  const row = findAll(listEl, 'todo-row').find((r) => { const t = findByClass(r, 'todo-row-title'); return t && t.textContent === title; });
  assert.ok(row, '应找到待办行：' + title);
  const meta = findByClass(row, 'todo-row-meta');
  return meta ? meta.textContent : '';
}

// 2026-12-07 语义有意变更（REQ-待办手动添加与到期提醒 F2）：通知开启（notify !== false 且有数值 dueAt）
// 的未完成待办在 meta ⏰ 前加「🔔 」；下方展示层用例的夹具均为带数值 dueAt 的未完成待办（存量无 notify
// 字段按默认口径 = 提醒，spec D2/C1），故期望值统一加「🔔 」前缀。
describe('展示层：真执行 main.ts（假 Date 注入）的到期边界', () => {
  test('午夜零点两侧：昨日 23:59:59.999 已过期；今日 00:00:00.000 显示「今天」不带过期；次日为「明天」', async () => {
    const midnight = T(2026, 12, 4);
    const created = T(2026, 12, 3, 20);
    const items = [
      mkTodoItem('tBefore', '零点前一毫秒', { dueText: '明天下午3点', dueLabel: '明天 15:00', dueAt: midnight - 1 }, created),
      mkTodoItem('tAt', '恰为零点', { dueText: '明天', dueLabel: '明天', dueAt: midnight }, created),
      mkTodoItem('tNext', '次日零点', { dueText: '后天', dueLabel: '后天', dueAt: midnight + DAY }, created),
    ];
    const { document } = loadHarness(midnight, items);
    const listEl = await openTodo(document);
    assert.strictEqual(findAll(listEl, 'todo-row').length, 3);
    assert.strictEqual(metaOf(listEl, '零点前一毫秒'), '🔔 ⏰ 12月3日 15:00 · 已过期');
    assert.strictEqual(metaOf(listEl, '恰为零点'), '🔔 ⏰ 今天');
    assert.strictEqual(metaOf(listEl, '次日零点'), '🔔 ⏰ 明天');
  });

  test('跨年：12-31 看次年 1-1 为「明天」、1-3 带年份；去年 12-31 的过期条目带年份', async () => {
    const now = T(2026, 12, 31, 10);
    const items = [
      mkTodoItem('n1', '元旦下午三点', { dueText: '明天下午3点', dueLabel: '明天 15:00', dueAt: T(2027, 1, 1, 15) }),
      mkTodoItem('n3', '一月三日', { dueText: '', dueLabel: '', dueAt: T(2027, 1, 3) }),
      mkTodoItem('old', '去年除夕', { dueText: '', dueLabel: '', dueAt: T(2025, 12, 31, 15) }),
    ];
    const { document } = loadHarness(now, items);
    const listEl = await openTodo(document);
    assert.strictEqual(metaOf(listEl, '元旦下午三点'), '🔔 ⏰ 明天 15:00');
    assert.strictEqual(metaOf(listEl, '一月三日'), '🔔 ⏰ 2027年1月3日');
    assert.strictEqual(metaOf(listEl, '去年除夕'), '🔔 ⏰ 2025年12月31日 · 已过期');
  });

  test('时钟前拨/回拨：不重启，仅重绘（切视图）标签即随时间变化；陈旧 dueLabel 快照不被采信', async () => {
    const due = T(2026, 12, 5, 15);
    const items = [mkTodoItem('j', '动态到期', { dueText: '明天下午3点', dueLabel: '明天 15:00', dueAt: due }, T(2026, 12, 4, 9))];
    const { document, clock } = loadHarness(T(2026, 12, 4, 10), items);
    const listEl = await openTodo(document);
    assert.strictEqual(metaOf(listEl, '动态到期'), '🔔 ⏰ 明天 15:00');
    // 2026-12-16 四视图（clipboard→todo→frequent→trash）：从待办切走一圈再切回需点 4 次
    const reswitchToTodo = () => {
      const sw = document.getElementById('viewSwitch');
      sw.dispatch('click'); // → 手边(frequent)
      sw.dispatch('click'); // → 回收站(trash)
      sw.dispatch('click'); // → 剪贴板
      sw.dispatch('click'); // → 待办（重绘）
    };
    clock.now = T(2026, 12, 5, 10);
    reswitchToTodo();
    assert.strictEqual(metaOf(listEl, '动态到期'), '🔔 ⏰ 今天 15:00', '时钟前拨一天：明天 → 今天');
    clock.now = T(2026, 12, 6, 10);
    reswitchToTodo();
    assert.strictEqual(metaOf(listEl, '动态到期'), '🔔 ⏰ 12月5日 15:00 · 已过期');
    clock.now = T(2026, 12, 3, 10); // 系统时间回拨
    reswitchToTodo();
    assert.strictEqual(metaOf(listEl, '动态到期'), '🔔 ⏰ 后天 15:00', '回拨后过期标记消失');
  });

  test('遗留条目跨年重算：无 dueAt、createdAt=2025-12-31 23:59 的「明天下午3点」在 2026-01-01 显示今天', async () => {
    const created = T(2025, 12, 31, 23, 59);
    const items = [mkTodoItem('legacy', '跨年遗留', { dueText: '明天下午3点', dueLabel: '明天 15:00' }, created)];
    const { document } = loadHarness(T(2026, 1, 1, 10), items);
    const listEl = await openTodo(document);
    // 该夹具无数值 dueAt（12-03 前存量）：主进程不提醒 → 不显示 🔔（🔔 规则要求 dueAt 为数值）
    assert.strictEqual(metaOf(listEl, '跨年遗留'), '⏰ 今天 15:00');
  });
});
