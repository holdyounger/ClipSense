// 固定候选集评估。日期预筛及字面合并由调用端负责，这里只测主进程的真实模型增益。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { semanticEngine } = require('../dist/main/semantic-engine.js');

const monday = new Date(2026, 11, 21).getTime();
const history = [
  ['current', '项目会议邀请，周三讨论交付计划', monday],
  ['money', '报销金额 128 元'],
  ['notes', '周会纪要：讨论下月部署时间'],
  ['similar', '服务启动失败 ERR_501'],
  ['meeting', '项目评审会议邀请，周三下午两点讨论交付计划'],
  ['finance', '差旅费报销步骤：提交发票后由财务审批'],
  ['script', '部署步骤：执行 docker compose up -d'],
  ['exact', '服务启动失败 ERR_502'],
].map(([id, text, timestamp = new Date(2026, 11, 16).getTime()]) => ({
  id, text, timestamp, type: 'text',
}));

const cases = [
  { query: '项目会议', expected: 'meeting', reject: 'current',
    items: history.filter(item => item.timestamp < monday) },
  { query: '报销流程', expected: 'finance', reject: 'money', items: history },
  { query: '部署命令', expected: 'script', reject: 'notes', items: history },
  { query: 'ERR_502', expected: 'exact', items: history },
];

async function measure(hybrid) {
  const rss = process.memoryUsage().rss;
  const start = performance.now();
  let top1 = 0, top5 = 0;
  const results = [];
  for (const { query, expected, items } of cases) {
    const keyword = items.filter(item => item.text.includes(query)).map(item => item.id);
    const extra = hybrid ? await semanticEngine.search(query, items) : null;
    const ids = [...new Set([...keyword, ...(extra?.ids ?? [])])];
    if (ids[0] === expected) top1++;
    if (ids.slice(0, 5).includes(expected)) top5++;
    results.push({ ids, extra });
  }
  return {
    results,
    metrics: {
      top1: top1 / cases.length, top5: top5 / cases.length,
      meanMs: (performance.now() - start) / cases.length,
      rssDeltaBytes: process.memoryUsage().rss - rss,
    },
  };
}

test('本地 BGE 固定集：候选范围内找回会议、报销步骤和部署脚本，错误码字面命中优先', async t => {
  for (const item of history) await semanticEngine.embed(item.text);
  const keyword = await measure(false);
  const hybrid = await measure(true);
  const { covered, total } = hybrid.results[1].extra;
  t.diagnostic(JSON.stringify({ keyword: keyword.metrics, hybrid: hybrid.metrics, covered, total }));
  assert.equal(total, history.length);
  assert.equal(covered, history.length);
  for (const [i, { query, expected, reject }] of cases.entries()) {
    const { ids } = hybrid.results[i];
    assert.equal(ids[0], expected, query + ' → ' + ids);
    if (reject) assert.ok(!ids.includes(reject), query + ' 误召回 ' + reject);
  }
  assert.ok(hybrid.metrics.top1 > keyword.metrics.top1);
  assert.ok(hybrid.metrics.top5 > keyword.metrics.top5);
});
