/**
 * @file todo-reminder.ts
 * @brief 待办手动添加与到期提醒的纯逻辑（零 electron、零模块依赖）
 * @author Montarius
 * @date 2026-12-07
 *
 * REQ-20261207-待办手动添加与到期提醒 · spec §5.5「纯逻辑口径」的唯一实现：
 *   - clipboard-monitor.ts：保存归一化（保存即过期标记 / 过期 snooze 清除）取 effectiveReminderAt / SNOOZE_MS；
 *   - index.ts：5s 扫描器取 scanDueReminders / isSensitiveTodo / truncateNotifyTitle，
 *     todo:create 载荷校验取 normalizeManualTodo。
 * 口径改动只改本文件；直测见 tests/todo-reminder.contract.test.js（src 转译后真执行）。
 */

// ==================== 常量 ====================

/** 启动 / 唤醒后的补发窗口：错过的到期点在此时长内补发，超过则静默（只标记不弹），spec C4 */
export const REMINDER_CATCHUP_MS = 24 * 60 * 60 * 1000;

/** 「稍后 10 分钟」默认时长，spec C8 */
export const SNOOZE_MS = 10 * 60 * 1000;

/** 提醒窗标题截断长度（按 Unicode 码点计），spec C11 */
export const NOTIFY_TITLE_MAX = 40;

/**
 * 敏感标签集：命中的待办在提醒窗不显示标题（隐私红线），spec C11。
 * ⚠️ 与 src/renderer/todo-utils.ts 的 SENSITIVE_TAGS 同源——改一处必须同步改两处
 *（tests/todo-reminder.contract.test.js 以源码字面量比对锁死两处一致）。
 */
export const SENSITIVE_TODO_TAGS: readonly string[] = [
  'sensitive', 'otp', 'urlcred', 'bankcard', 'idcard', 'tracking', 'phone',
];

/** 手动新建待办的标题长度上限（trim 后字数，按 Unicode 码点计） */
export const MANUAL_TODO_TITLE_MAX = 500;

/** dueText / dueLabel 长度上限：渲染层 parseTodo 产物很短，此处只做 IPC 载荷卫生 */
const MANUAL_TODO_TEXT_MAX = 200;

/** 手动待办标签的条数上限与单条长度上限（同上，载荷卫生） */
const MANUAL_TODO_TAG_COUNT_MAX = 20;
const MANUAL_TODO_TAG_LEN_MAX = 40;

// ==================== 类型 ====================

/** 生效时间判定所需的最小字段面（monitor 的 todo 与 ReminderTodoView 均满足） */
export interface EffectiveAtSource {
  dueAt?: number;
  snoozeUntil?: number;
}

/** 扫描输入：待办视图（主进程由 history 条目的 todo 映射而来；不直接传条目） */
export interface ReminderTodoView extends EffectiveAtSource {
  id: string;
  title: string;
  completed: boolean;
  /** 缺省 = 有数值 dueAt 即提醒（存量兼容，决策 D2） */
  notify?: boolean;
  /** 已提醒的生效时间点（去重键） */
  remindedFor?: number;
  tags?: string[];
}

/** 扫描结果：notify = 需弹提醒窗；silent = 只标记不弹（错过超过补发窗口） */
export interface ReminderScanResult {
  notify: ReminderTodoView[];
  silent: ReminderTodoView[];
}

/** todo:create 白名单字段归一化后的待办数据（可直接喂给 monitor.createTodoItem） */
export interface ManualTodoData {
  title: string;
  dueText: string;
  dueLabel: string;
  priority: 'low' | 'medium' | 'high';
  tags: string[];
  /** 载荷为 true 才为 true：新建表单恒传 false；撤销删除以原数据重建时保留完成态（评审 R-03） */
  completed: boolean;
  createdAt: number;
  dueAt?: number;
  notify?: boolean;
}

/** todo:create 载荷校验结果 */
export type ManualTodoResult =
  | { ok: true; todo: ManualTodoData }
  | { ok: false; error: string };

// ==================== 生效时间 ====================

/**
 * 待办的生效提醒时间（spec C2 / §5.5）：
 *   snoozeUntil 为有限数且 ≥ (数值 dueAt，否则 0) → snoozeUntil；
 *   否则数值 dueAt；否则 null（不提醒）。
 * 注意：snooze 不是「仅未来才生效」——稍后触发后生效时间必须仍是 snoozeUntil，
 * 否则到期时间点会再弹一次（spec §3-3）。纯函数，不读时钟。
 * @param todo 带 dueAt / snoozeUntil 的对象
 * @return 生效时间 epoch ms；无可提醒时间点返回 null
 */
export function effectiveReminderAt(todo: EffectiveAtSource | null | undefined): number | null {
  if (!todo || typeof todo !== 'object') return null;
  const dueAt = typeof todo.dueAt === 'number' && Number.isFinite(todo.dueAt) ? todo.dueAt : null;
  const snoozeUntil = typeof todo.snoozeUntil === 'number' && Number.isFinite(todo.snoozeUntil)
    ? todo.snoozeUntil : null;
  if (snoozeUntil !== null && snoozeUntil >= (dueAt === null ? 0 : dueAt)) return snoozeUntil;
  return dueAt;
}

// ==================== 到期扫描 ====================

/**
 * 扫描到期待办（spec C1 / C3 / C4）。应提醒条件：
 *   !completed ∧ notify !== false ∧ effectiveAt !== null ∧ effectiveAt <= now ∧ remindedFor !== effectiveAt
 * 其中 now - effectiveAt > catchupMs 的归 silent（只标记不弹），其余归 notify；两组均保持输入顺序
 *（多条同时到期 → 排队逐条展示，spec C10）。纯函数：不改写入参。
 * @param todos 待办视图列表
 * @param now 当前时刻 epoch ms
 * @param catchupMs 补发窗口，缺省 REMINDER_CATCHUP_MS
 * @return { notify, silent }
 */
export function scanDueReminders(
  todos: ReminderTodoView[],
  now: number,
  catchupMs: number = REMINDER_CATCHUP_MS,
): ReminderScanResult {
  const notify: ReminderTodoView[] = [];
  const silent: ReminderTodoView[] = [];
  if (!Number.isFinite(now)) return { notify, silent };
  const window = Number.isFinite(catchupMs) && catchupMs >= 0 ? catchupMs : REMINDER_CATCHUP_MS;
  if (!Array.isArray(todos)) return { notify, silent };
  for (const todo of todos) {
    if (!todo || todo.completed || todo.notify === false) continue;
    const effectiveAt = effectiveReminderAt(todo);
    if (effectiveAt === null || effectiveAt > now || todo.remindedFor === effectiveAt) continue;
    if (now - effectiveAt > window) silent.push(todo);
    else notify.push(todo);
  }
  return { notify, silent };
}

// ==================== 隐私与展示 ====================

/**
 * 是否敏感标签待办（提醒窗不显示标题，spec C11）。标签 id 区分大小写，与渲染层同口径。
 * @param todo 带 tags 的对象（非数组 / 空一律视为不敏感）
 * @return 命中任一敏感标签返回 true
 */
export function isSensitiveTodo(todo: { tags?: unknown } | null | undefined): boolean {
  if (!todo || !Array.isArray(todo.tags)) return false;
  for (const tag of todo.tags) {
    if (typeof tag === 'string' && SENSITIVE_TODO_TAGS.indexOf(tag) !== -1) return true;
  }
  return false;
}

/**
 * 提醒窗标题截断（spec C11）：去首尾空白后超过 max 字（Unicode 码点）截到 max 字加「…」。
 * 按码点截断，不会在代理对中间切断（emoji 不出现残缺字形）。max 非法时回落默认 40。
 * @param title 待办标题
 * @param max 截断长度，缺省 NOTIFY_TITLE_MAX
 * @return 截断后的标题；非字符串入参返回空串
 */
export function truncateNotifyTitle(title: unknown, max: number = NOTIFY_TITLE_MAX): string {
  if (typeof title !== 'string') return '';
  const limit = Number.isInteger(max) && max >= 1 ? max : NOTIFY_TITLE_MAX;
  const chars = Array.from(title.trim());
  if (chars.length <= limit) return chars.join('');
  return chars.slice(0, limit).join('') + '…';
}

// ==================== todo:create 载荷校验 ====================

/** 字符串字段卫生：非字符串 → 空串；去首尾空白并截到 max 个码点 */
function clipString(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return Array.from(value.trim()).slice(0, max).join('');
}

/** 标签数组卫生：非数组 → []；只留非空字符串，单条截长，限条数 */
function normalizeTags(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const tag of value) {
    if (typeof tag !== 'string') continue;
    const clipped = Array.from(tag.trim()).slice(0, MANUAL_TODO_TAG_LEN_MAX).join('');
    if (clipped) out.push(clipped);
    if (out.length >= MANUAL_TODO_TAG_COUNT_MAX) break;
  }
  return out;
}

/**
 * todo:create 载荷归一化（spec §5.2；IPC 信任边界上的唯一入口）：
 *   - 载荷必须是纯对象；title 必须是非空字符串（trim 后 1–500 字）；
 *   - 只保留白名单字段：title / dueText / dueLabel / dueAt（有限数）/ priority（∈ low|medium|high，
 *     否则 medium）/ tags（数组否则 []）/ completed（载荷为 true 才为 true，否则 false）/ createdAt（有限数否则 now）/
 *     notify（布尔否则省略），其余字段一律丢弃（含 remindedFor / snoozeUntil——仅主进程写）。
 *     completed 不再强制 false（2026-12-07 评审 R-03）：新建表单恒传 false、行为不变；删除后的「撤销」以原数据
 *     重建，已完成的手动待办得以原样还原。
 * 零路径、零出网。
 * @param raw 渲染层经 IPC 传来的待办载荷
 * @param now createdAt 缺省值的时间基准（缺省 Date.now()）
 * @return 成功给出归一化后的 todo；失败给出中文错误文案（渲染层 toast 用）
 */
export function normalizeManualTodo(raw: unknown, now: number = Date.now()): ManualTodoResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: '待办数据非法' };
  }
  const input = raw as Record<string, unknown>;
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  if (!title) return { ok: false, error: '标题不能为空' };
  if (Array.from(title).length > MANUAL_TODO_TITLE_MAX) {
    return { ok: false, error: `标题最多 ${MANUAL_TODO_TITLE_MAX} 字` };
  }

  const todo: ManualTodoData = {
    title,
    dueText: clipString(input.dueText, MANUAL_TODO_TEXT_MAX),
    dueLabel: clipString(input.dueLabel, MANUAL_TODO_TEXT_MAX),
    priority: input.priority === 'low' || input.priority === 'high' ? input.priority : 'medium',
    tags: normalizeTags(input.tags),
    completed: input.completed === true,
    createdAt: typeof input.createdAt === 'number' && Number.isFinite(input.createdAt)
      ? input.createdAt
      : (Number.isFinite(now) ? now : Date.now()),
  };
  if (typeof input.dueAt === 'number' && Number.isFinite(input.dueAt)) todo.dueAt = input.dueAt;
  if (typeof input.notify === 'boolean') todo.notify = input.notify;
  return { ok: true, todo };
}
