'use strict';
/**
 * @file todo-reminder.contract.test.js
 * @brief 待办到期提醒纯逻辑契约（REQ-20261207 M2）
 * @author Montarius
 * @date 2026-12-07
 *
 * 方式：src/main/todo-reminder.ts 经 typescript.transpileModule 转译后真执行
 * （与 tests/todo-edit.contract.test.js 同构，不依赖 dist）。装载时注入「任何 require 都抛错」
 * 的 require，锁死「零 electron / 零模块依赖」——monitor（保存归一化）与 index.ts（扫描器）共用本模块。
 *
 * 覆盖 plan §4 M2：生效时间取值（snooze 优先 / 仅 dueAt / 无）；应提醒判定五条件；
 * 24h 补发窗口；同一时间点只提醒一次；稍后触发后到期点不再触发；敏感标签；标题截断。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const ROOT = path.join(__dirname, '..');
const MODULE_TS = process.env.TODO_REMINDER_TS || 'src/main/todo-reminder.ts';
const read = (p) => fs.readFileSync(path.isAbsolute(p) ? p : path.join(ROOT, p), 'utf8');

let mod = {};
let loadError = null;
try {
  const out = ts.transpileModule(read(MODULE_TS), {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const m = { exports: {} };
  new Function('exports', 'require', 'module', out)(
    m.exports,
    () => { throw new Error('todo-reminder.ts 不得 require 任何模块（零 electron 依赖）'); },
    m,
  );
  mod = m.exports;
} catch (err) {
  loadError = err;
}

// ---------------- 用例工具 ----------------

/** 固定基准时刻（epoch ms） */
const T = 1_700_000_000_000;
const H = 3_600_000;
const MIN = 60_000;

/** 构造一条待办视图（字段齐全，覆盖项可改） */
const view = (overrides = {}) => ({ id: 'v1', title: '待办标题', completed: false, ...overrides });

/** 扫描并只取 id（notify / silent 两组） */
function scan(todos, now, catchupMs) {
  const r = mod.scanDueReminders(todos, now, catchupMs);
  return { notify: r.notify.map((x) => x.id), silent: r.silent.map((x) => x.id) };
}
const NONE = { notify: [], silent: [] };

// ==================== 模块边界与常量 ====================

describe('todo-reminder 模块边界与常量', () => {
  test('模块可从 src 转译装载，且不 require 任何模块（零 electron 依赖）', () => {
    assert.strictEqual(loadError, null, loadError && loadError.message);
    for (const name of ['effectiveReminderAt', 'scanDueReminders', 'isSensitiveTodo', 'truncateNotifyTitle']) {
      assert.strictEqual(typeof mod[name], 'function', '应导出 ' + name);
    }
  });

  test('REMINDER_CATCHUP_MS = 24h / SNOOZE_MS = 10min / NOTIFY_TITLE_MAX = 40', () => {
    assert.strictEqual(mod.REMINDER_CATCHUP_MS, 24 * H);
    assert.strictEqual(mod.SNOOZE_MS, 10 * MIN);
    assert.strictEqual(mod.NOTIFY_TITLE_MAX, 40);
  });

  test('SENSITIVE_TODO_TAGS 七项，且与渲染层 todo-utils SENSITIVE_TAGS 同源（改一处必须同步改两处）', () => {
    assert.deepStrictEqual([...mod.SENSITIVE_TODO_TAGS], ['sensitive', 'otp', 'urlcred', 'bankcard', 'idcard', 'tracking', 'phone']);
    const m = /const SENSITIVE_TAGS = \[([^\]]*)\]/.exec(read('src/renderer/todo-utils.ts'));
    assert.ok(m, '渲染层 SENSITIVE_TAGS 数组字面量应可定位');
    const rendererTags = m[1].split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
    assert.deepStrictEqual([...mod.SENSITIVE_TODO_TAGS], rendererTags, '两处敏感标签集必须一致');
  });
});

// ==================== effectiveReminderAt ====================

describe('effectiveReminderAt：生效时间口径（spec C2 / §5.5）', () => {
  test('snoozeUntil 为有限数且 ≥ dueAt → 取 snoozeUntil', () => {
    assert.strictEqual(mod.effectiveReminderAt(view({ dueAt: T, snoozeUntil: T + 10 * MIN })), T + 10 * MIN);
    assert.strictEqual(mod.effectiveReminderAt(view({ dueAt: T, snoozeUntil: T })), T, '恰好等于 dueAt 也取 snoozeUntil');
  });

  test('snoozeUntil 已成为过去（但仍 ≥ dueAt）→ 生效时间仍是 snoozeUntil（稍后触发后不得回到 dueAt 再弹）', () => {
    const todo = view({ dueAt: T - 2 * H, snoozeUntil: T - 10 * MIN });
    assert.strictEqual(mod.effectiveReminderAt(todo), T - 10 * MIN);
    assert.strictEqual(mod.effectiveReminderAt(todo), T - 10 * MIN, '与「现在」无关：口径是纯函数，不读时钟');
  });

  test('只有数值 dueAt → 取 dueAt；两者皆无 → null', () => {
    assert.strictEqual(mod.effectiveReminderAt(view({ dueAt: T })), T);
    assert.strictEqual(mod.effectiveReminderAt(view({})), null);
    assert.strictEqual(mod.effectiveReminderAt(view({ dueAt: undefined })), null);
    assert.strictEqual(mod.effectiveReminderAt(view({ snoozeUntil: undefined })), null);
  });

  test('snoozeUntil < dueAt（截止时间被改到 snooze 之后）→ 取 dueAt', () => {
    assert.strictEqual(mod.effectiveReminderAt(view({ dueAt: T + H, snoozeUntil: T + 10 * MIN })), T + H);
  });

  test('无数值 dueAt 时：snoozeUntil ≥ 0 → 取 snoozeUntil；负数 → null', () => {
    assert.strictEqual(mod.effectiveReminderAt(view({ snoozeUntil: T + 10 * MIN })), T + 10 * MIN);
    assert.strictEqual(mod.effectiveReminderAt(view({ snoozeUntil: 0 })), 0);
    assert.strictEqual(mod.effectiveReminderAt(view({ snoozeUntil: -1 })), null);
  });

  test('非数值 / 非有限数一律视为不存在', () => {
    assert.strictEqual(mod.effectiveReminderAt(view({ dueAt: '1700000000000', snoozeUntil: 'x' })), null);
    assert.strictEqual(mod.effectiveReminderAt(view({ dueAt: NaN })), null);
    assert.strictEqual(mod.effectiveReminderAt(view({ dueAt: Infinity })), null);
    assert.strictEqual(mod.effectiveReminderAt(view({ dueAt: T, snoozeUntil: NaN })), T, '非法 snooze 被忽略，回落 dueAt');
    assert.strictEqual(mod.effectiveReminderAt(view({ dueAt: T, snoozeUntil: Infinity })), T);
    assert.strictEqual(mod.effectiveReminderAt(view({ dueAt: null, snoozeUntil: null })), null);
  });
});

// ==================== scanDueReminders ====================

describe('scanDueReminders：应提醒判定（spec C1–C4）', () => {
  test('五条件全部满足 → 归 notify；缺任一条件即不提醒', () => {
    const now = T;
    const due = now - 1000;
    assert.deepStrictEqual(scan([view({ dueAt: due })], now), { notify: ['v1'], silent: [] }, '未完成 ∧ notify 缺省 ∧ 生效时间 ≤ now ∧ 未提醒过');
    assert.deepStrictEqual(scan([view({ dueAt: due, completed: true })], now), NONE, '① 已完成不提醒');
    assert.deepStrictEqual(scan([view({ dueAt: due, notify: false })], now), NONE, '② notify=false 不提醒');
    assert.deepStrictEqual(scan([view({})], now), NONE, '③ 无生效时间不提醒');
    assert.deepStrictEqual(scan([view({ dueAt: now + 1 })], now), NONE, '④ 生效时间在未来不提醒');
    assert.deepStrictEqual(scan([view({ dueAt: due, remindedFor: due })], now), NONE, '⑤ 该时间点已提醒过不提醒');
  });

  test('边界：生效时间恰好等于 now 即提醒（≤）；notify=true 显式提醒；存量待办（无 notify 字段）默认提醒', () => {
    assert.deepStrictEqual(scan([view({ dueAt: T })], T).notify, ['v1']);
    assert.deepStrictEqual(scan([view({ dueAt: T - 1, notify: true })], T).notify, ['v1']);
    assert.deepStrictEqual(scan([view({ dueAt: T - 1 })], T).notify, ['v1'], '缺省 = 有数值 dueAt 即提醒（D2）');
  });

  test('生效时间取 snoozeUntil：snooze 未到不提醒，到点提醒', () => {
    const todo = view({ dueAt: T - 2 * H, snoozeUntil: T + 10 * MIN });
    assert.deepStrictEqual(scan([todo], T), NONE, '到期点已被 snooze 顶替');
    assert.deepStrictEqual(scan([todo], T + 10 * MIN), { notify: ['v1'], silent: [] });
  });

  test('24h 补发窗口：错过 ≤24h 归 notify（补发），>24h 归 silent（只标记不弹）；恰好 24h 仍补发', () => {
    assert.deepStrictEqual(scan([view({ dueAt: T - 24 * H })], T), { notify: ['v1'], silent: [] }, '恰好 24h');
    assert.deepStrictEqual(scan([view({ dueAt: T - 24 * H - 1 })], T), { notify: [], silent: ['v1'] }, '超过 24h');
    assert.deepStrictEqual(scan([view({ dueAt: T - 5 * MIN })], T), { notify: ['v1'], silent: [] });
  });

  test('catchupMs 可注入：窗口按入参计算', () => {
    const todo = view({ dueAt: T - 2 * H });
    assert.deepStrictEqual(scan([todo], T, H), { notify: [], silent: ['v1'] }, '窗口 1h → 2h 前的静默');
    assert.deepStrictEqual(scan([todo], T, 3 * H), { notify: ['v1'], silent: [] }, '窗口 3h → 补发');
  });

  test('保持输入顺序（notify / silent 各自按输入序，对应多条到期排队逐条展示）', () => {
    const todos = [
      view({ id: 'a', dueAt: T - 30 * H }),
      view({ id: 'b', dueAt: T - 3 * MIN }),
      view({ id: 'c', dueAt: T - 1 * MIN }),
      view({ id: 'd', dueAt: T - 25 * H }),
      view({ id: 'e', dueAt: T - 2 * MIN }),
    ];
    assert.deepStrictEqual(scan(todos, T), { notify: ['b', 'c', 'e'], silent: ['a', 'd'] });
  });

  test('去重：同一时间点只提醒一次——标记后再次扫描不再命中，重启（时间推移）也不重弹（spec C3）', () => {
    const todo = view({ dueAt: T - 5 * MIN });
    assert.deepStrictEqual(scan([todo], T).notify, ['v1']);
    todo.remindedFor = T - 5 * MIN; // 主进程 markTodoReminded(id, effectiveAt)
    assert.deepStrictEqual(scan([todo], T + 5 * MIN), NONE);
    assert.deepStrictEqual(scan([todo], T + 20 * H), NONE, '重启后不重弹已提醒过的待办');
    assert.deepStrictEqual(scan([todo], T + 30 * H), NONE, '也不会在 24h 后变成 silent（标记与判定同键）');
  });

  test('改期后自然重新提醒：旧 remindedFor ≠ 新生效时间点', () => {
    const todo = view({ dueAt: T - 5 * MIN });
    todo.remindedFor = T - 5 * MIN; // 旧时间点已提醒
    todo.dueAt = T + H;             // 用户把截止时间改到 1h 后
    assert.deepStrictEqual(scan([todo], T), NONE);
    assert.deepStrictEqual(scan([todo], T + H).notify, ['v1']);
  });

  test('稍后触发后到期时间点不再弹（spec §3-3）：snooze 生效时间在触发前后保持不变', () => {
    const dueAt = T - H;
    const snoozeUntil = T + 10 * MIN;
    const todo = view({ dueAt, snoozeUntil });
    assert.deepStrictEqual(scan([todo], T), NONE, '原到期点被 snooze 顶替，不弹');
    assert.deepStrictEqual(scan([todo], snoozeUntil).notify, ['v1'], 'snooze 到点弹一次');
    todo.remindedFor = snoozeUntil; // 主进程写标记
    // 之后任意时刻：生效时间仍是 snoozeUntil（已是过去），与 remindedFor 相等 → 永不再弹
    assert.deepStrictEqual(scan([todo], snoozeUntil + 1), NONE);
    assert.deepStrictEqual(scan([todo], snoozeUntil + H), NONE);
    assert.deepStrictEqual(scan([todo], snoozeUntil + 30 * H), NONE, '长时间后也不得降级为 silent 之外的重弹');
  });

  test('扫描是纯函数：不修改入参；空数组 / 脏条目不抛错', () => {
    const todos = [view({ dueAt: T - MIN }), null, undefined, view({ id: 'x', dueAt: T + MIN })];
    const snapshot = JSON.stringify(todos.map((x) => (x ? { ...x } : x)));
    assert.deepStrictEqual(scan(todos, T).notify, ['v1']);
    assert.strictEqual(JSON.stringify(todos.map((x) => (x ? { ...x } : x))), snapshot, '入参未被改写');
    assert.deepStrictEqual(scan([], T), NONE);
  });
});

// ==================== isSensitiveTodo ====================

describe('isSensitiveTodo：敏感标签待办（spec C11）', () => {
  test('tags 含任一敏感标签 → true；否则 false', () => {
    for (const tag of ['sensitive', 'otp', 'urlcred', 'bankcard', 'idcard', 'tracking', 'phone']) {
      assert.strictEqual(mod.isSensitiveTodo(view({ tags: ['snippet', tag] })), true, tag + ' 应判敏感');
    }
    assert.strictEqual(mod.isSensitiveTodo(view({ tags: ['link', 'email', 'snippet', 'meeting', 'todo'] })), false);
  });

  test('无 tags / 非数组 / 空数组 / 大小写不同 → false（标签 id 区分大小写，与渲染层同口径）', () => {
    assert.strictEqual(mod.isSensitiveTodo(view({})), false);
    assert.strictEqual(mod.isSensitiveTodo(view({ tags: undefined })), false);
    assert.strictEqual(mod.isSensitiveTodo(view({ tags: null })), false);
    assert.strictEqual(mod.isSensitiveTodo(view({ tags: 'otp' })), false);
    assert.strictEqual(mod.isSensitiveTodo(view({ tags: [] })), false);
    assert.strictEqual(mod.isSensitiveTodo(view({ tags: ['OTP', 'Sensitive'] })), false);
    assert.doesNotThrow(() => mod.isSensitiveTodo(view({ tags: [1, null, 'x'] })));
    assert.strictEqual(mod.isSensitiveTodo(view({ tags: [null, 'phone'] })), true, '脏元素不影响判定');
  });
});

// ==================== truncateNotifyTitle ====================

describe('truncateNotifyTitle：提醒窗标题截断（spec C11）', () => {
  test('不超过 40 字原样返回；超过 40 字截到 40 字加 …', () => {
    assert.strictEqual(mod.truncateNotifyTitle('交周报'), '交周报');
    const exact = '字'.repeat(40);
    assert.strictEqual(mod.truncateNotifyTitle(exact), exact, '恰好 40 字不截断');
    assert.strictEqual(mod.truncateNotifyTitle(exact + '多'), exact + '…');
    assert.strictEqual(mod.truncateNotifyTitle('字'.repeat(500)), exact + '…');
  });

  test('max 可注入；max 非法时回落默认 40', () => {
    assert.strictEqual(mod.truncateNotifyTitle('abcdef', 3), 'abc…');
    assert.strictEqual(mod.truncateNotifyTitle('abc', 3), 'abc');
    assert.strictEqual(mod.truncateNotifyTitle('字'.repeat(41), 0), '字'.repeat(40) + '…');
    assert.strictEqual(mod.truncateNotifyTitle('字'.repeat(41), NaN), '字'.repeat(40) + '…');
  });

  test('按 Unicode 码点截断：不在代理对中间切断（emoji 不出现残缺字形）', () => {
    const emoji = '😀';
    assert.strictEqual(mod.truncateNotifyTitle(emoji.repeat(40)), emoji.repeat(40));
    assert.strictEqual(mod.truncateNotifyTitle(emoji.repeat(41)), emoji.repeat(40) + '…');
    assert.strictEqual(mod.truncateNotifyTitle(emoji.repeat(40) + '字'), emoji.repeat(40) + '…');
  });

  test('去首尾空白；非字符串 / 空白 → 空串', () => {
    assert.strictEqual(mod.truncateNotifyTitle('  交周报 \n'), '交周报');
    assert.strictEqual(mod.truncateNotifyTitle('   '), '');
    assert.strictEqual(mod.truncateNotifyTitle(undefined), '');
    assert.strictEqual(mod.truncateNotifyTitle(null), '');
    assert.strictEqual(mod.truncateNotifyTitle(123), '');
  });
});
