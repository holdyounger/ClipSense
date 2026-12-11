'use strict';
/**
 * @file todo-manual-monitor.contract.test.js
 * @brief 待办手动添加与到期提醒 · 主进程数据层契约（REQ-20261207 M1）
 * @author Montarius
 * @date 2026-12-07
 *
 * 方式：electron 桩 + Module._load 钩子，真执行 dist/main/clipboard-monitor.js 与
 * dist/main/pin-utils.js（与 tests/max-history-confirm.test.js 同构；先 npm run build:ts）。
 *
 * 覆盖 plan §4 M1：
 *   ① createTodoItem 条目形状（origin:'manual' / type:'text' / tags:[] / 置顶 / 不识别链接）；
 *   ② setItemTodo 保存即过期置 remindedFor；③ 过期 snoozeUntil 清除；④ notify 非布尔剔除；
 *   ⑤ toggleTodoComplete 回未完成抑制补发；⑥ trimWithPinned 跳过待办条目（LRU 不删待办）；
 *   ⑦ clear() 保留手动待办且撤销清空合并正确；⑧ 复制与待办标题相同的文本正常入库；
 *   ⑨ 启动迁移跳过手动待办；⑩ markTodoReminded / snoozeTodo / completeTodo；
 *   ⑪ 类型同步（storage.ts / clipboard-monitor.ts / pin-utils.ts 源码契约）。
 * M6（2026-12-07 独立评审）：setItemTodo 对 remindedFor / snoozeUntil 以库内值为准（R-02）；
 * 撤销删除还原保留完成态（R-03）。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const Module = require('node:module');

const ROOT = path.join(__dirname, '..');
/** dist/main 目录：默认仓库产物；红检（变异验证）时用 CS_TEST_DIST_MAIN 指向变异副本 */
const DIST_MAIN = process.env.CS_TEST_DIST_MAIN
  ? path.resolve(process.env.CS_TEST_DIST_MAIN)
  : path.join(ROOT, 'dist', 'main');
const read = (p) => fs.readFileSync(path.isAbsolute(p) ? p : path.join(ROOT, p), 'utf8');

const MONITOR_JS = path.join(DIST_MAIN, 'clipboard-monitor.js');
const PIN_UTILS_JS = path.join(DIST_MAIN, 'pin-utils.js');
if (!fs.existsSync(MONITOR_JS)) throw new Error('dist/main/clipboard-monitor.js 不存在——先跑 npm run build:ts');

// monitor 顶部 require('electron')：node:test 无 electron，用最小桩注入
const electronStub = {
  clipboard: {
    availableFormats: () => [], readText: () => '', writeText: () => {},
    readImage: () => ({ isEmpty: () => true }), writeImage: () => {},
    writeBuffer: () => {}, readBuffer: () => Buffer.alloc(0), readHTML: () => '',
  },
  nativeImage: {
    createFromDataURL: () => ({
      isEmpty: () => true, getSize: () => ({ width: 0, height: 0 }),
      toDataURL: () => '', toPNG: () => Buffer.alloc(0),
    }),
  },
};
const stubModule = new Module('test-electron-stub', null);
stubModule.filename = path.join(ROOT, 'test-electron-stub.js');
stubModule.paths = Module._nodeModulePaths(ROOT);
stubModule.exports = electronStub;
let ClipboardMonitor;
let pu;
{
  const origLoad = Module._load;
  Module._load = function (request, ...rest) {
    if (request === 'electron') return electronStub;
    return origLoad.call(this, request, ...rest);
  };
  try {
    ClipboardMonitor = require(MONITOR_JS);
    pu = require(PIN_UTILS_JS);
  } finally {
    Module._load = origLoad;
  }
}

// ---------------- 用例工具 ----------------

/** 固定基准时刻（epoch ms）：只用于 createTodoItem 这类可注入 now 的路径 */
const T0 = 1_700_000_000_000;

/** 构造一份字段齐全的最小待办数据（覆盖项可改） */
function todoData(overrides = {}) {
  return {
    title: '买牛奶', dueText: '', dueLabel: '', priority: 'medium',
    tags: [], completed: false, createdAt: T0, ...overrides,
  };
}

/** 构造 monitor（storage 直记 save；用例结束清理防抖/撤销定时器） */
function makeMonitor(t, opts = {}) {
  const saved = [];
  const storage = {
    load: () => (opts.load ? opts.load() : []),
    save: (history) => saved.push(history.slice()),
    getTagSchemaVersion: () => (opts.tagSchemaVersion === undefined ? 2 : opts.tagSchemaVersion),
    setTagSchemaVersion: () => {},
  };
  const monitor = new ClipboardMonitor({
    intervalMs: 100, maxHistory: opts.maxHistory || 100, storage, tagOptions: null,
  });
  if (t) t.after(() => { monitor.finalizeClear(); monitor.stop(); });
  return { monitor, saved };
}

/** 模拟「用户复制了一段纯文本」：绕开 Win32 序号快速路径，强制走内容 hash 分支 */
function pushText(monitor, text) {
  monitor._lastClipSeq = -1;
  monitor._lastHash = null;
  electronStub.clipboard.readText = () => text;
  electronStub.clipboard.availableFormats = () => ['text/plain'];
  return monitor.tick();
}

/** 写入一条普通文本并对其 setItemTodo，返回条目上的 todo 对象 */
function seedTodo(monitor, text, overrides) {
  pushText(monitor, text);
  const id = monitor.getHistory()[0].id;
  assert.deepStrictEqual(monitor.setItemTodo(id, todoData(overrides)), { ok: true }, '既有返回形态 { ok: true } 不变');
  return monitor.getHistory()[0].todo;
}

const texts = (monitor) => monitor.getHistory().map((i) => i.text);
const ids = (monitor) => monitor.getHistory().map((i) => i.id);

// ==================== ① createTodoItem ====================

describe('① createTodoItem：手动待办宿主条目', () => {
  test('①-1 条目形状：origin:manual / type:text / tags:[] / count:1 / 置顶，并走 _persist 落盘', (t) => {
    const { monitor, saved } = makeMonitor(t);
    const item = monitor.createTodoItem(todoData({ title: '买牛奶' }), T0);
    assert.ok(item, '应返回新建条目');
    assert.strictEqual(item.type, 'text');
    assert.strictEqual(item.origin, 'manual');
    assert.strictEqual(item.text, '买牛奶');
    assert.strictEqual(item.preview, '买牛奶');
    assert.strictEqual(item.length, '买牛奶'.length);
    assert.deepStrictEqual(item.tags, []);
    assert.strictEqual(item.count, 1);
    assert.strictEqual(item.timestamp, T0);
    assert.match(item.id, /^\d{13}-[0-9a-z]{1,8}$/, 'id 规则同 _buildItem：<毫秒时间戳>-<随机串>');
    const stored = item.todo;
    assert.strictEqual(stored.title, '买牛奶');
    assert.strictEqual(stored.priority, 'medium');
    assert.strictEqual(stored.completed, false);
    assert.strictEqual(stored.createdAt, T0);
    assert.strictEqual('remindedFor' in stored, false, '无到期时间不置提醒标记');
    assert.strictEqual(monitor.getHistory()[0], item, '新待办在 history 头部（置顶）');
    monitor.flushSync();
    assert.strictEqual(saved.length, 1, 'createTodoItem 触发一次落盘');
    assert.strictEqual(saved[0][0].id, item.id);
  });

  test('①-2 不做链接识别、不 computeTags：标题含 URL 也不产生 links / 标签', (t) => {
    const { monitor } = makeMonitor(t);
    const title = '打开 https://example.com/path?token=abc 查看';
    const item = monitor.createTodoItem(todoData({ title }), T0);
    assert.strictEqual(item.links, undefined, '手动待办不识别链接');
    assert.deepStrictEqual(item.tags, [], '手动待办不打标签（对照：同文本走剪贴板路径会得到 sensitive/link）');
    assert.strictEqual('tagMeta' in item, false);
  });

  test('①-3 标题超过 80 字：preview 截断加 …，text/length 保留全文', (t) => {
    const { monitor } = makeMonitor(t);
    const title = '标'.repeat(81);
    const item = monitor.createTodoItem(todoData({ title }), T0);
    assert.strictEqual(item.preview, '标'.repeat(80) + '…');
    assert.strictEqual(item.text, title);
    assert.strictEqual(item.length, 81);
    assert.strictEqual(item.todo.title, title);
  });

  test('①-4 调用方对象不被持有：入库后改原对象不影响条目；同标题可建多条', (t) => {
    const { monitor } = makeMonitor(t);
    const input = todoData({ title: '原始标题' });
    const a = monitor.createTodoItem(input, T0);
    input.title = '被改动的标题';
    assert.strictEqual(monitor.getHistory()[0].todo.title, '原始标题', '入库的是副本');
    const b = monitor.createTodoItem(todoData({ title: '原始标题' }), T0);
    assert.strictEqual(monitor.getHistory().length, 2, '手动待办之间不去重');
    assert.notStrictEqual(a.id, b.id);
  });

  test('①-5 非法数据返回 null 且不落库：null / 非对象 / 空白标题 / 非字符串标题', (t) => {
    const { monitor } = makeMonitor(t);
    for (const bad of [null, undefined, 'x', 42, {}, { title: '' }, { title: '   ' }, { title: 123 }]) {
      assert.strictEqual(monitor.createTodoItem(bad, T0), null, '应拒绝：' + String(JSON.stringify(bad)));
    }
    assert.deepStrictEqual(monitor.getHistory(), []);
    assert.strictEqual(monitor._persistDirty, false, '拒绝路径不触发落盘');
  });

  test('①-6 保存即过期（spec §5.5）：新建时截止时间已过 → 直接置 remindedFor，不弹窗', (t) => {
    const { monitor } = makeMonitor(t);
    const dueAt = T0 - 60_000;
    const item = monitor.createTodoItem(todoData({ title: '昨天的待办', dueAt }), T0);
    assert.strictEqual(item.todo.remindedFor, dueAt);
    const future = monitor.createTodoItem(todoData({ title: '明天的待办', dueAt: T0 + 3_600_000 }), T0);
    assert.strictEqual('remindedFor' in future.todo, false, '未到期不置标记');
  });

  test('①-7 超上限时手动待办不会被自己触发的 LRU 裁剪删掉', (t) => {
    const { monitor } = makeMonitor(t, { maxHistory: 3 });
    for (let i = 0; i < 3; i++) pushText(monitor, 'c' + i);
    for (let i = 0; i < 5; i++) monitor.createTodoItem(todoData({ title: '手动' + i }), T0 + i);
    const manualCount = monitor.getHistory().filter((i) => i.origin === 'manual').length;
    assert.strictEqual(manualCount, 5, '5 条手动待办全部保留');
    assert.strictEqual(monitor.getHistory().length, 5, '普通条目逐条被裁完（每进一条手动待办裁一条最旧普通条目）');
    assert.ok(!texts(monitor).includes('c2'), '最旧端普通条目先被裁');
  });
});

// ==================== ②③④ setItemTodo 保存归一化 ====================

describe('②③④ setItemTodo 保存归一化（spec §5.5）', () => {
  test('②-1 保存时已过期 → 置 remindedFor = dueAt（新建/编辑过期待办不弹窗）', (t) => {
    const { monitor } = makeMonitor(t);
    const dueAt = Date.now() - 60_000;
    const todo = seedTodo(monitor, 'a', { dueAt });
    assert.strictEqual(todo.remindedFor, dueAt);
  });

  test('②-2 截止时间在未来 → 不置 remindedFor', (t) => {
    const { monitor } = makeMonitor(t);
    const todo = seedTodo(monitor, 'a', { dueAt: Date.now() + 3_600_000 });
    assert.strictEqual('remindedFor' in todo, false);
  });

  test('②-3 无数值 dueAt（存量待办）→ 不置 remindedFor', (t) => {
    const { monitor } = makeMonitor(t);
    assert.strictEqual('remindedFor' in seedTodo(monitor, 'a', {}), false);
    assert.strictEqual('remindedFor' in seedTodo(monitor, 'b', { dueAt: '明天下午3点' }), false);
    assert.strictEqual('remindedFor' in seedTodo(monitor, 'c', { dueAt: NaN }), false);
  });

  test('②-4 remindedFor 已等于生效时间点 → 不改写；陈旧值 → 覆盖为当前生效时间点', (t) => {
    const { monitor } = makeMonitor(t);
    const dueAt = Date.now() - 5_000;
    const same = seedTodo(monitor, 'a', { dueAt, remindedFor: dueAt });
    assert.strictEqual(same.remindedFor, dueAt);
    const stale = seedTodo(monitor, 'b', { dueAt, remindedFor: dueAt - 600_000 });
    assert.strictEqual(stale.remindedFor, dueAt);
  });

  test('②-5 归一化不破坏既有返回形态与最小载荷（仅 title 也能保存）', (t) => {
    const { monitor } = makeMonitor(t);
    pushText(monitor, '明天下午3点交报告');
    const id = monitor.getHistory()[0].id;
    assert.deepStrictEqual(monitor.setItemTodo(id, { title: '交报告' }), { ok: true });
    assert.deepStrictEqual(monitor.getHistory()[0].todo, { title: '交报告' }, '不凭空补字段');
  });

  test('③-1 库内过期的 snoozeUntil 在下次保存时清除（含非数值 / 非有限数脏值），remindedFor 回到 dueAt', (t) => {
    const { monitor } = makeMonitor(t);
    const dueAt = Date.now() - 120_000;
    // 已过去的 snooze 只能由主进程 snoozeTodo 写入库（载荷带来的会被忽略，见 M6-1）
    const a = seedTodo(monitor, 'a', { dueAt });
    const itemA = monitor.getHistory()[0];
    monitor.snoozeTodo(itemA.id, Date.now() - 2000, 1000); // snoozeUntil ≈ now − 1000
    assert.ok(typeof a.snoozeUntil === 'number' && a.snoozeUntil <= Date.now(), '前置：库内 snooze 已过去');
    monitor.setItemTodo(itemA.id, { ...a, title: '改标题' });
    assert.strictEqual('snoozeUntil' in itemA.todo, false, '过期的 snoozeUntil 被清除');
    assert.strictEqual(itemA.todo.remindedFor, dueAt, '清除后按 dueAt 判定保存即过期');
    // 脏值（磁盘数据损坏等）：直接写进库内 todo，下次保存被归一化清除
    const cases = [['abc', '非数值'], [NaN, 'NaN'], [Infinity, 'Infinity（JSON 落盘会变 null）']];
    for (const [bad, why] of cases) {
      const todo = seedTodo(monitor, 's' + why, { dueAt });
      const item = monitor.getHistory()[0];
      item.todo.snoozeUntil = bad;
      monitor.setItemTodo(item.id, { ...todo, title: '改标题' });
      assert.strictEqual('snoozeUntil' in item.todo, false, '应清除 snoozeUntil：' + why);
      assert.strictEqual(item.todo.remindedFor, dueAt, '清除后按 dueAt 判定保存即过期：' + why);
    }
  });

  test('③-2 库内未到期的 snoozeUntil 保留：陈旧副本（无 snoozeUntil）在 snooze 后保存且未改期 → snoozeUntil 保留', (t) => {
    // 评审 R-02 场景：提醒窗点「稍后」后主进程不推送面板，面板手里的副本没有 snoozeUntil
    const { monitor } = makeMonitor(t);
    const dueAt = Date.now() - 120_000;
    const stored = seedTodo(monitor, 'a', { title: '交周报', dueAt });
    const item = monitor.getHistory()[0];
    const panelCopy = JSON.parse(JSON.stringify(stored)); // 面板副本（快照，不含之后的 snooze）
    const snoozedAt = Date.now();
    assert.strictEqual(monitor.snoozeTodo(item.id, snoozedAt).ok, true);
    const snoozeUntil = item.todo.snoozeUntil;
    assert.strictEqual(snoozeUntil, snoozedAt + 600_000);
    // 用户在面板改标题（不改期）后保存：发回的是陈旧副本
    assert.strictEqual(monitor.setItemTodo(item.id, { ...panelCopy, title: '交周报（改）' }).ok, true);
    assert.strictEqual(item.todo.snoozeUntil, snoozeUntil, 'snoozeUntil 以库内值为准，不被陈旧副本抹掉');
    assert.strictEqual(item.todo.remindedFor, dueAt, 'remindedFor 同样以库内值为准');
    const { effectiveReminderAt } = require(path.join(DIST_MAIN, 'todo-reminder.js'));
    assert.strictEqual(effectiveReminderAt(item.todo), snoozeUntil, '生效时间仍是 snoozeUntil → 到点再提醒');
  });

  test('④-1 notify 存在但非布尔 → 剔除（字符串/数字/null/对象/数组）；布尔原样保留', (t) => {
    const { monitor } = makeMonitor(t);
    let n = 0;
    for (const bad of ['yes', 'true', 1, 0, null, {}, []]) {
      const todo = seedTodo(monitor, 'n' + (n++), { notify: bad });
      assert.strictEqual('notify' in todo, false, '应剔除 notify=' + JSON.stringify(bad));
    }
    assert.strictEqual(seedTodo(monitor, 'n-true', { notify: true }).notify, true);
    assert.strictEqual(seedTodo(monitor, 'n-false', { notify: false }).notify, false);
  });

  test('④-2 手动待办条目同样可经 setItemTodo 编辑（行内编辑走同一通道）', (t) => {
    const { monitor } = makeMonitor(t);
    const item = monitor.createTodoItem(todoData({ title: '手动待办' }), T0);
    assert.deepStrictEqual(monitor.setItemTodo(item.id, todoData({ title: '改过的待办', notify: 'x' })), { ok: true });
    assert.strictEqual(monitor.getHistory()[0].todo.title, '改过的待办');
    assert.strictEqual('notify' in monitor.getHistory()[0].todo, false);
  });
});

// ==================== ⑤ toggleTodoComplete 回未完成抑制 ====================

describe('⑤ toggleTodoComplete：取消完成不补发', () => {
  test('⑤-1 变回未完成且生效时间点已过 → 置 remindedFor = 生效时间点', (t) => {
    const { monitor } = makeMonitor(t);
    const todo = seedTodo(monitor, 'a', { title: '交周报', dueAt: Date.now() + 3_600_000 });
    assert.strictEqual('remindedFor' in todo, false);
    todo.dueAt = Date.now() - 1000; // 时间流逝：到期点已过（未经 setItemTodo）
    assert.strictEqual(monitor.toggleTodoComplete(monitor.getHistory()[0].id).completed, true);
    assert.strictEqual(monitor.toggleTodoComplete(monitor.getHistory()[0].id).completed, false);
    assert.strictEqual(todo.completed, false);
    assert.strictEqual(todo.remindedFor, todo.dueAt, '取消完成不得补发弹窗');
  });

  test('⑤-2 生效时间点未到 / 无数值 dueAt → 取消完成不改写 remindedFor', (t) => {
    const { monitor } = makeMonitor(t);
    const future = seedTodo(monitor, 'a', { dueAt: Date.now() + 3_600_000 });
    const noDue = seedTodo(monitor, 'b', {});
    for (const todo of [future, noDue]) {
      const id = monitor.getHistory().find((i) => i.todo === todo).id;
      monitor.toggleTodoComplete(id);
      monitor.toggleTodoComplete(id);
      assert.strictEqual(todo.completed, false);
      assert.strictEqual('remindedFor' in todo, false, '生效时间在未来不置标记');
    }
    // 已过期但主进程写了未来 snooze：生效时间 = snoozeUntil（未来）→ 取消完成不改写原标记
    const snoozed = seedTodo(monitor, 'c', { dueAt: Date.now() - 1000 });
    const snoozedItem = monitor.getHistory().find((i) => i.todo === snoozed);
    const markAtSave = snoozed.remindedFor; // 保存即过期：转待办时已置 dueAt
    assert.strictEqual(markAtSave, snoozed.dueAt);
    monitor.snoozeTodo(snoozedItem.id, Date.now());
    monitor.toggleTodoComplete(snoozedItem.id);
    monitor.toggleTodoComplete(snoozedItem.id);
    assert.strictEqual(snoozed.completed, false);
    assert.strictEqual(snoozed.remindedFor, markAtSave, '生效时间在未来（snooze）→ 取消完成不改写 remindedFor');
  });

  test('⑤-3 置为完成时不置 remindedFor（已完成待办本就不提醒）', (t) => {
    const { monitor } = makeMonitor(t);
    const todo = seedTodo(monitor, 'a', { dueAt: Date.now() + 3_600_000 });
    todo.dueAt = Date.now() - 1000;
    monitor.toggleTodoComplete(monitor.getHistory()[0].id);
    assert.strictEqual(todo.completed, true);
    assert.strictEqual('remindedFor' in todo, false);
  });
});

// ==================== M6-1 「仅主进程写」字段以库内值为准 ====================

describe('M6-1 setItemTodo：remindedFor / snoozeUntil 以库内值为准（评审 R-02）', () => {
  /** 转一条已过期的待办并对其 snooze：返回库内 todo 对象与「面板手里的陈旧副本」 */
  function snoozedSetup(t, overrides = {}) {
    const ctx = makeMonitor(t);
    const dueAt = overrides.dueAt === undefined ? Date.now() - 120_000 : overrides.dueAt;
    const base = overrides.noDue ? { title: '交周报' } : { title: '交周报', dueAt };
    const stored = seedTodo(ctx.monitor, '交周报', base);
    const item = ctx.monitor.getHistory()[0];
    const panelCopy = JSON.parse(JSON.stringify(stored)); // 面板副本：不含之后主进程写的字段
    assert.strictEqual(ctx.monitor.snoozeTodo(item.id, Date.now()).ok, true);
    return { ...ctx, item, stored, panelCopy };
  }
  const { effectiveReminderAt } = require(path.join(DIST_MAIN, 'todo-reminder.js'));

  test('载荷伪造 remindedFor / snoozeUntil → 一律忽略，库内值原样保留；载荷不带这两个字段也同样保留', (t) => {
    const h = snoozedSetup(t);
    const { remindedFor, snoozeUntil } = h.stored;
    assert.ok(Number.isFinite(remindedFor) && snoozeUntil > Date.now(), '前置：库内已有主进程写的两个字段');
    h.monitor.setItemTodo(h.item.id, { ...h.panelCopy, remindedFor: 1, snoozeUntil: 2 }); // 伪造
    assert.strictEqual(h.item.todo.remindedFor, remindedFor, '伪造的 remindedFor 被忽略');
    assert.strictEqual(h.item.todo.snoozeUntil, snoozeUntil, '伪造的 snoozeUntil 被忽略');
    h.monitor.setItemTodo(h.item.id, { ...h.panelCopy, title: '再改一次' }); // 不带这两个字段
    assert.strictEqual(h.item.todo.remindedFor, remindedFor);
    assert.strictEqual(h.item.todo.snoozeUntil, snoozeUntil);
  });

  test('改期（载荷 dueAt 与库内 dueAt 不同）→ snoozeUntil 清除；remindedFor 仍继承库内值（≠ 新生效时间 → 到期会重新提醒）', (t) => {
    const h = snoozedSetup(t);
    const oldRemindedFor = h.stored.remindedFor;
    const newDue = Date.now() + 3_600_000;
    h.monitor.setItemTodo(h.item.id, { ...h.panelCopy, dueAt: newDue });
    assert.strictEqual(h.item.todo.dueAt, newDue);
    assert.strictEqual('snoozeUntil' in h.item.todo, false, '改期 → snoozeUntil 清除');
    assert.strictEqual(h.item.todo.remindedFor, oldRemindedFor, 'remindedFor 继承库内值');
    assert.strictEqual(effectiveReminderAt(h.item.todo), newDue, '生效时间回到新 dueAt');
    assert.notStrictEqual(h.item.todo.remindedFor, newDue, '≠ 已提醒键 → 到期会重新提醒');
  });

  test('「一边缺失」也算改期：载荷去掉 dueAt，或库内本无 dueAt 而载荷新增 → snoozeUntil 清除', (t) => {
    const drop = snoozedSetup(t);
    const { dueAt: _omitted, ...noDue } = drop.panelCopy;
    drop.monitor.setItemTodo(drop.item.id, noDue);
    assert.strictEqual('dueAt' in drop.item.todo, false);
    assert.strictEqual('snoozeUntil' in drop.item.todo, false, '去掉截止时间 → snoozeUntil 清除');

    const add = snoozedSetup(t, { noDue: true });
    assert.ok(add.stored.snoozeUntil > Date.now(), '前置：库内无 dueAt 也可有 snooze');
    add.monitor.setItemTodo(add.item.id, { ...add.panelCopy, dueAt: Date.now() + 3_600_000 });
    assert.strictEqual('snoozeUntil' in add.item.todo, false, '新增截止时间 → snoozeUntil 清除');
  });

  test('dueAt 数值相同（即使载荷来自旧副本）→ 不算改期：snoozeUntil 保留', (t) => {
    const h = snoozedSetup(t);
    h.monitor.setItemTodo(h.item.id, { ...h.panelCopy, title: '只改标题' });
    assert.strictEqual(h.item.todo.snoozeUntil, h.stored.snoozeUntil);
    assert.strictEqual(effectiveReminderAt(h.item.todo), h.stored.snoozeUntil);
  });

  test('首次转待办（条目原本没有 todo）→ 载荷带来的 remindedFor / snoozeUntil 被剥掉', (t) => {
    const { monitor } = makeMonitor(t);
    pushText(monitor, '明天下午3点交报告');
    const id = monitor.getHistory()[0].id;
    const future = Date.now() + 3_600_000;
    monitor.setItemTodo(id, todoData({ title: '交报告', dueAt: future, remindedFor: 123, snoozeUntil: future + 60_000, notify: true }));
    const todo = monitor.getHistory()[0].todo;
    assert.strictEqual('remindedFor' in todo, false, '首次转待办不带 remindedFor');
    assert.strictEqual('snoozeUntil' in todo, false, '首次转待办不带 snoozeUntil');
    assert.strictEqual(todo.dueAt, future, '其余字段照常保存');
    assert.strictEqual(todo.notify, true);
  });

  test('撤销转换后再转 → 按首次转待办处理（库内已无 todo）：载荷带来的两个字段同样被剥掉', (t) => {
    const h = snoozedSetup(t);
    assert.strictEqual(h.monitor.removeItemTodo(h.item.id).ok, true);
    h.monitor.setItemTodo(h.item.id, { ...h.stored, title: '再次转待办', remindedFor: 1, snoozeUntil: 2 });
    assert.strictEqual('snoozeUntil' in h.item.todo, false, '载荷带来的 snoozeUntil 被剥掉');
    // 载荷伪造的 remindedFor 被忽略；已过期的待办按「保存即过期」规则重新标记（值 = dueAt，而非伪造的 1）
    assert.strictEqual(h.item.todo.remindedFor, h.item.todo.dueAt);
    assert.notStrictEqual(h.item.todo.remindedFor, 1);
  });

  test('手动待办条目的行内编辑走同一口径（库内值为准）', (t) => {
    const { monitor } = makeMonitor(t);
    const item = monitor.createTodoItem(todoData({ title: '手动待办', dueAt: Date.now() - 60_000 }), Date.now());
    monitor.snoozeTodo(item.id, Date.now());
    const stale = JSON.parse(JSON.stringify(todoData({ title: '手动待办', dueAt: item.todo.dueAt })));
    monitor.setItemTodo(item.id, { ...stale, title: '手动待办（改）' });
    assert.strictEqual(item.todo.snoozeUntil > Date.now(), true, 'snoozeUntil 保留');
  });

  test('createTodoItem（全新条目，库内无旧值）同样剥掉载荷带来的这两个字段', (t) => {
    const { monitor } = makeMonitor(t);
    const item = monitor.createTodoItem(todoData({ title: '新待办', dueAt: Date.now() + 3_600_000, remindedFor: 42, snoozeUntil: Date.now() + 60_000 }), Date.now());
    assert.ok(item);
    assert.strictEqual('remindedFor' in item.todo, false);
    assert.strictEqual('snoozeUntil' in item.todo, false);
  });
});

// ==================== ⑥ LRU 保护待办条目 ====================

describe('⑥ LRU 裁剪不得删掉待办条目（trimWithPinned）', () => {
  test('⑥-1 纯函数：带 todo 字段的条目与 pinned 同样受保护，从最旧端裁普通条目', () => {
    const todo = todoData({ title: '待办' });
    const items = [
      { id: 'n0', timestamp: 6 },
      { id: 't1', timestamp: 5, todo },
      { id: 'n1', timestamp: 4 },
      { id: 'm1', timestamp: 3, origin: 'manual', todo },
      { id: 'p1', timestamp: 2, pinned: true },
      { id: 'n2', timestamp: 1 },
    ];
    const out = pu.trimWithPinned(items, 4);
    assert.deepStrictEqual(out.map((x) => x.id), ['n0', 't1', 'm1', 'p1'], '裁掉普通 n1 / n2，保留 pinned + 两条待办');
    // 受保护条目本身超上限：保受保护、舍普通（与 pinned 超限语义一致）
    const over = pu.trimWithPinned(items, 2);
    assert.deepStrictEqual(over.map((x) => x.id), ['t1', 'm1', 'p1'], '普通条目全部让位');
    // 原数组未被改动
    assert.strictEqual(items.length, 6);
  });

  test('⑥-2 monitor 写入路径：tick 入库与 setMaxHistory 的裁剪都不删待办条目', (t) => {
    const { monitor } = makeMonitor(t, { maxHistory: 3 });
    for (const s of ['t1', 't2', 't3']) pushText(monitor, s);
    const t1 = monitor.getHistory().find((i) => i.text === 't1');
    monitor.setItemTodo(t1.id, todoData({ title: 't1 转待办' })); // [t3, t2, t1*]
    pushText(monitor, 't4'); // 超上限 → 裁最旧的普通条目 t2
    assert.deepStrictEqual(texts(monitor), ['t4', 't3', 't1'], '带 todo 的 t1 受保护');
    monitor.createTodoItem(todoData({ title: '手动' }), T0); // 再超上限 → 裁 t3
    assert.deepStrictEqual(texts(monitor), ['手动', 't4', 't1'], '手动待办与转待办条目都保留');
    monitor.setMaxHistory(2); // 调小上限 → 裁 t4
    assert.deepStrictEqual(texts(monitor), ['手动', 't1']);
  });
});

// ==================== ⑦ clear() 保留手动待办 ====================

describe('⑦ 清空历史不删手动待办（clear / undoClear / finalizeClear）', () => {
  test('⑦-1 手动待办留在 history、不进撤销快照；撤销窗口内磁盘 = 当前 + 快照；撤销合并无重复', (t) => {
    const { monitor, saved } = makeMonitor(t);
    pushText(monitor, 'c1');
    pushText(monitor, 'c2');
    const [c2Id, c1Id] = ids(monitor); // history 新→旧：[c2, c1]
    // 剪贴板转待办条目：既有语义不变（随历史清空、可撤销）
    monitor.setItemTodo(c1Id, todoData({ title: 'c1 转待办' }));
    const manual = monitor.createTodoItem(todoData({ title: '手动待办' }), T0);

    monitor.clear();
    assert.deepStrictEqual(ids(monitor), [manual.id], '界面上只剩手动待办');
    assert.strictEqual(monitor.canUndoClear(), true, 'canUndoClear 语义不变：快照非空即可撤销');
    assert.deepStrictEqual(monitor._clearedSnapshot.map((i) => i.id).sort(), [c1Id, c2Id].sort(), '手动待办不进 _clearedSnapshot');
    monitor.flushSync();
    assert.deepStrictEqual(saved.at(-1).map((i) => i.id).sort(), [manual.id, c1Id, c2Id].sort(), '撤销窗口内磁盘写「当前 + 快照」');

    pushText(monitor, 'c3'); // 清空后新复制
    const c3Id = monitor.getHistory()[0].id;
    assert.strictEqual(monitor.undoClear(), true);
    const merged = monitor.getHistory();
    assert.strictEqual(merged.length, 4, 'c3 + 手动待办 + c1 + c2');
    assert.strictEqual(merged.filter((i) => i.id === manual.id).length, 1, '手动待办不重复');
    for (const id of [c1Id, c2Id, c3Id]) assert.ok(merged.some((i) => i.id === id), id + ' 应恢复');
    assert.strictEqual(merged.find((i) => i.id === c1Id).todo.title, 'c1 转待办', '剪贴板转待办数据随撤销恢复');
    assert.strictEqual(merged.find((i) => i.id === manual.id).origin, 'manual');
    assert.strictEqual(monitor.canUndoClear(), false);
  });

  test('⑦-2 撤销窗口到期 finalize：剪贴板条目真正落空，手动待办仍在', (t) => {
    const { monitor, saved } = makeMonitor(t);
    pushText(monitor, 'c1');
    const manual = monitor.createTodoItem(todoData({ title: '手动待办' }), T0);
    monitor.clear();
    monitor.finalizeClear();
    assert.deepStrictEqual(ids(monitor), [manual.id]);
    assert.strictEqual(monitor.canUndoClear(), false);
    assert.strictEqual(monitor.undoClear(), false);
    monitor.flushSync();
    assert.deepStrictEqual(saved.at(-1).map((i) => i.id), [manual.id], '落盘只含手动待办');
  });

  test('⑦-3 只有手动待办时 clear()：历史不变、无撤销入口', (t) => {
    const { monitor } = makeMonitor(t);
    const manual = monitor.createTodoItem(todoData({ title: '只有我' }), T0);
    monitor.clear();
    assert.deepStrictEqual(ids(monitor), [manual.id]);
    assert.strictEqual(monitor.canUndoClear(), false, '没有可撤销的剪贴板条目');
  });

  test('⑦-4 撤销清空合并超上限：手动待办受保护，裁普通条目', (t) => {
    const { monitor } = makeMonitor(t, { maxHistory: 3 });
    pushText(monitor, 'a');
    pushText(monitor, 'b');
    const manual = monitor.createTodoItem(todoData({ title: '手动' }), T0);
    monitor.clear();
    pushText(monitor, 'c');
    assert.strictEqual(monitor.undoClear(), true);
    assert.deepStrictEqual(texts(monitor), ['c', '手动', 'b'], '合并 [c, 手动, b, a] 超上限 3 → 裁普通 a');
  });
});

// ==================== ⑧ 内容去重不误伤 ====================

describe('⑧ 手动待办不参与内容去重（spec §3-2）', () => {
  test('⑧-1 复制与待办标题相同的文本必须正常入库；再复制时 bump 的是文本条目', (t) => {
    const { monitor } = makeMonitor(t);
    monitor.createTodoItem(todoData({ title: 'hello world' }), T0);
    assert.strictEqual(monitor._seenHashes.size, 0, '手动待办不进 _seenHashes');
    const first = pushText(monitor, 'hello world');
    assert.strictEqual(first.changed, true, '与待办标题相同的文本必须入库');
    assert.strictEqual(first.item.origin, undefined);
    assert.strictEqual(monitor.getHistory().filter((i) => i.text === 'hello world').length, 2, '文本条目 + 手动待办宿主条目各一条');
    const again = pushText(monitor, 'hello world');
    assert.strictEqual(again.changed, true);
    assert.strictEqual(monitor.getHistory().length, 2, '同文本再复制 → bump 而非新增');
    assert.strictEqual(monitor.getHistory()[0].count, 2);
    assert.strictEqual(monitor.getHistory()[0].origin, undefined, '被 bump 的是文本条目');
    assert.strictEqual(monitor.getHistory()[1].count, 1);
    assert.strictEqual(monitor.getHistory()[1].origin, 'manual');
  });

  test('⑧-2 反向：文本先入库、后建同标题手动待办 → 手动待办不被 bump、不被误判为已存在', (t) => {
    const { monitor } = makeMonitor(t);
    pushText(monitor, 'hello world');
    const manual = monitor.createTodoItem(todoData({ title: 'hello world' }), T0);
    assert.strictEqual(monitor.getHistory()[0], manual, '新建即置顶');
    const again = pushText(monitor, 'hello world');
    assert.strictEqual(again.changed, true);
    assert.strictEqual(again.item.origin, undefined, 'bump 命中文本条目');
    assert.strictEqual(monitor.getHistory().length, 2);
    assert.strictEqual(manual.count, 1);
    assert.strictEqual(manual.timestamp, T0, '手动待办未被刷新');
  });

  test('⑧-3 重启后（loadFromStorage 重建去重集合）仍不误伤', (t) => {
    const { monitor, saved } = makeMonitor(t);
    monitor.createTodoItem(todoData({ title: '重启后复制我' }), T0);
    pushText(monitor, 'other');
    monitor.flushSync();
    const persisted = JSON.parse(JSON.stringify(saved.at(-1)));
    const reboot = makeMonitor(t, { load: () => persisted });
    assert.strictEqual(reboot.monitor.loadFromStorage(), 2);
    assert.strictEqual(reboot.monitor._seenHashes.size, 1, '去重集合只含普通文本');
    const r = pushText(reboot.monitor, '重启后复制我');
    assert.strictEqual(r.changed, true, '重启后复制同标题文本仍正常入库');
    assert.strictEqual(reboot.monitor.getHistory().filter((i) => i.text === '重启后复制我').length, 2);
  });
});

// ==================== ⑨ 启动迁移跳过手动待办 ====================

describe('⑨ 启动迁移跳过手动待办', () => {
  test('⑨-1 _migrateLinks / _migrateTags / _migrateTagsV2 不触碰手动待办；普通文本条目照常迁移', (t) => {
    const urlTitle = '打开 https://example.com/path?token=abc 查看';
    const items = [
      { id: 'm1', type: 'text', text: urlTitle, timestamp: 9, count: 1, tags: [], origin: 'manual', todo: todoData({ title: urlTitle }) },
      { id: 'n1', type: 'text', text: urlTitle, timestamp: 8 },
    ];
    const { monitor } = makeMonitor(t, { load: () => items, tagSchemaVersion: 1 });
    assert.strictEqual(monitor.loadFromStorage(), 2);
    const manual = monitor.getHistory().find((i) => i.id === 'm1');
    assert.strictEqual(manual.links, undefined, '_migrateLinks 不得给手动待办补 links');
    assert.deepStrictEqual(manual.tags, [], '标签迁移不得改写手动待办的 tags');
    const normal = monitor.getHistory().find((i) => i.id === 'n1');
    assert.deepStrictEqual(normal.links, ['https://example.com/path?token=abc'], '对照：普通文本条目 links 被补算');
    assert.ok(Array.isArray(normal.tags) && normal.tags.includes('link') && normal.tags.includes('sensitive'),
      '对照：同一段文本走迁移会得到 link/sensitive——若无「跳过」逻辑，手动待办必然被改写');
  });

  test('⑨-2 手动待办缺 tags（脏数据）时也不被补算', (t) => {
    const items = [{ id: 'm1', type: 'text', text: '打开 https://example.com', timestamp: 9, origin: 'manual', todo: todoData() }];
    delete items[0].tags;
    const { monitor } = makeMonitor(t, { load: () => items, tagSchemaVersion: 1 });
    monitor.loadFromStorage();
    assert.strictEqual(monitor.getHistory()[0].tags, undefined, '_migrateTags 对手动待办自愈留白（不补算）');
  });
});

// ==================== ⑩ markTodoReminded / snoozeTodo / completeTodo ====================

describe('⑩ markTodoReminded / snoozeTodo / completeTodo', () => {
  function setup(t) {
    const ctx = makeMonitor(t);
    pushText(ctx.monitor, 'plain');
    const plainId = ctx.monitor.getHistory()[0].id;
    ctx.monitor.setItemTodo(plainId, todoData({ title: '交周报', dueAt: Date.now() + 3_600_000 }));
    pushText(ctx.monitor, 'no-todo');
    const noTodoId = ctx.monitor.getHistory()[0].id;
    return { ...ctx, plainId, noTodoId, todo: ctx.monitor.getHistory().find((i) => i.id === plainId).todo };
  }

  test('⑩-1 markTodoReminded：写 remindedFor 并落盘；未知 id / 非待办 / 非法时间点给结构化错误', (t) => {
    const { monitor, saved, plainId, noTodoId, todo } = setup(t);
    const at = Date.now() + 3_600_000;
    assert.deepStrictEqual(monitor.markTodoReminded(plainId, at), { ok: true });
    assert.strictEqual(todo.remindedFor, at);
    assert.deepStrictEqual(monitor.markTodoReminded('ghost', at), { ok: false, error: '未找到该条目' });
    assert.deepStrictEqual(monitor.markTodoReminded(noTodoId, at), { ok: false, error: '该条目不是待办' });
    assert.deepStrictEqual(monitor.markTodoReminded(plainId, NaN), { ok: false, error: '提醒时间点非法' });
    monitor.flushSync();
    assert.strictEqual(saved.at(-1).find((i) => i.id === plainId).todo.remindedFor, at, '标记随主 JSON 落盘');
  });

  test('⑩-2 snoozeTodo：默认 10 分钟、可指定时长；之后生效时间 = snoozeUntil', (t) => {
    const { monitor, saved, plainId, noTodoId, todo } = setup(t);
    assert.deepStrictEqual(monitor.snoozeTodo(plainId, T0), { ok: true });
    assert.strictEqual(todo.snoozeUntil, T0 + 600_000, '默认 10 分钟');
    monitor.snoozeTodo(plainId, T0, 60_000);
    assert.strictEqual(todo.snoozeUntil, T0 + 60_000);
    assert.deepStrictEqual(monitor.snoozeTodo('ghost', T0), { ok: false, error: '未找到该条目' });
    assert.deepStrictEqual(monitor.snoozeTodo(noTodoId, T0), { ok: false, error: '该条目不是待办' });
    assert.deepStrictEqual(monitor.snoozeTodo(plainId, T0, -1), { ok: false, error: '稍后时长非法' });
    assert.deepStrictEqual(monitor.snoozeTodo(plainId, T0, NaN), { ok: false, error: '稍后时长非法' });
    assert.strictEqual(todo.snoozeUntil, T0 + 60_000, '非法时长不改动数据');
    monitor.flushSync();
    assert.strictEqual(saved.at(-1).find((i) => i.id === plainId).todo.snoozeUntil, T0 + 60_000, '随主 JSON 落盘');
  });

  test('⑩-3 completeTodo：置已完成并落盘；已完成时幂等不重复落盘；未知 id / 非待办给结构化错误', (t) => {
    const { monitor, saved, plainId, noTodoId, todo } = setup(t);
    assert.deepStrictEqual(monitor.completeTodo(plainId), { ok: true });
    assert.strictEqual(todo.completed, true);
    monitor.flushSync();
    assert.strictEqual(saved.at(-1).find((i) => i.id === plainId).todo.completed, true);
    const savesAfterFirst = saved.length;
    assert.deepStrictEqual(monitor.completeTodo(plainId), { ok: true }, '重复完成仍成功');
    monitor.flushSync();
    assert.strictEqual(saved.length, savesAfterFirst, '已完成待办重复完成不触发落盘');
    assert.deepStrictEqual(monitor.completeTodo('ghost'), { ok: false, error: '未找到该条目' });
    assert.deepStrictEqual(monitor.completeTodo(noTodoId), { ok: false, error: '该条目不是待办' });
  });

  test('⑩-4 手动待办条目同样支持三个操作（提醒链路不区分来源）', (t) => {
    const { monitor } = makeMonitor(t);
    const item = monitor.createTodoItem(todoData({ title: '手动待办', dueAt: Date.now() + 3_600_000 }), T0);
    const at = Date.now() + 3_600_000;
    assert.deepStrictEqual(monitor.markTodoReminded(item.id, at), { ok: true });
    assert.strictEqual(item.todo.remindedFor, at);
    assert.deepStrictEqual(monitor.snoozeTodo(item.id, T0), { ok: true });
    assert.strictEqual(item.todo.snoozeUntil, T0 + 600_000);
    assert.deepStrictEqual(monitor.completeTodo(item.id), { ok: true });
    assert.strictEqual(item.todo.completed, true);
  });
});

// ==================== M6-2 撤销删除还原（评审 R-03） ====================

describe('M6-2 撤销删除还原：原数据 completed 为 true → 入库仍为 true', () => {
  test('normalizeManualTodo + createTodoItem 端到端：已完成的手动待办删后撤销，完成态与 createdAt 原样还原，且不补弹', (t) => {
    const { monitor } = makeMonitor(t);
    const { normalizeManualTodo } = require(path.join(DIST_MAIN, 'todo-reminder.js'));
    const original = {
      title: '已完成的待办', dueText: '', dueLabel: '', priority: 'low', tags: [], completed: true,
      createdAt: T0 - 5000, dueAt: T0 - 4000, notify: true,
    };
    const r = normalizeManualTodo(original);
    assert.strictEqual(r.ok, true);
    const item = monitor.createTodoItem(r.todo, T0);
    assert.strictEqual(item.todo.completed, true, '完成态还原（不再被强制为 false）');
    assert.strictEqual(item.todo.createdAt, original.createdAt, 'createdAt 保留');
    assert.strictEqual(item.todo.priority, 'low');
    assert.strictEqual(item.todo.notify, true);
    assert.strictEqual(item.todo.remindedFor, original.dueAt, '已过期：入库即标记已提醒（之后勾回未完成也不补弹）');
  });
});

// ==================== ⑪ 类型同步（源码契约） ====================

describe('⑪ 类型同步（四处同构类型中的主进程两处 + PinItem）', () => {
  test('⑪-1 storage.ts 与 clipboard-monitor.ts 的 todo 类型含 notify / remindedFor / snoozeUntil，条目含 origin', () => {
    for (const file of ['src/main/storage.ts', 'src/main/clipboard-monitor.ts']) {
      const src = read(file);
      const start = src.indexOf('todo?: {');
      assert.ok(start !== -1, file + ' 应有 todo 类型块');
      const todoBlock = src.slice(start, src.indexOf('};', src.indexOf('sourceLine?: number;', start)));
      assert.match(todoBlock, /notify\?: boolean;/, file + '：todo 应含 notify?: boolean');
      assert.match(todoBlock, /remindedFor\?: number;/, file + '：todo 应含 remindedFor');
      assert.match(todoBlock, /snoozeUntil\?: number;/, file + '：todo 应含 snoozeUntil');
      assert.match(src, /origin\?: 'manual';/, file + '：条目应含 origin');
    }
  });

  test('⑪-2 pin-utils 的 PinItem 类型含可选 todo', () => {
    const src = read('src/main/pin-utils.ts');
    const block = src.slice(src.indexOf('interface PinItem {'), src.indexOf('}', src.indexOf('interface PinItem {')));
    assert.match(block, /todo\?: unknown;/, 'PinItem 应含 todo?: unknown');
  });
});
