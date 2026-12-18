'use strict';
/**
 * frequent-recency.wiring.test.js - 近因加权刷新链路契约（2026-12-17 方案 B）
 *
 * 静态守卫（TS 源码，避免 DOM 桩全量装载的脆弱性）：
 *   - frecency.ts 暴露近因常量与带 recency 参数的打分/排行
 *   - clipboard-monitor.rankFrequentCandidates 透传 recency
 *   - get-frequent 显式开启近因（传第 3 个空对象参）
 *   - 渲染层 onHistoryUpdated / 窗口重显 两条路径都触发手边刷新
 *   - 刷新用序号防旧回包覆盖 + 防抖 + 仅停留手边视图时预取
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const frecency = read('src/common/frecency.ts');
const monitor = read('src/main/clipboard-monitor.ts');
const main = read('src/main/index.ts');
const renderer = read('src/renderer/main.ts');

describe('算法层近因接口', () => {
  test('frecency 暴露常量与 recency 参数', () => {
    assert.match(frecency, /RECENCY_BONUS\s*=\s*12/);
    assert.match(frecency, /RECENCY_HALF_LIFE_MS\s*=\s*3\s*\*\s*60\s*\*\s*1000/);
    assert.match(frecency, /RECENCY_WINDOW_MS\s*=\s*15\s*\*\s*60\s*\*\s*1000/);
    assert.match(frecency, /recency\??\s*:\s*RecencyOptions\s*\|\s*null/, '打分/排行函数应有 recency 参数');
    assert.ok((frecency.match(/recency\??\s*:\s*RecencyOptions/g) || []).length >= 2, 'score 与 rank 都应带 recency 参数');
  });
});

describe('主进程接线', () => {
  test('候选函数签名含 recency 并透传给 rankFrequent', () => {
    assert.match(monitor, /rankFrequentCandidates\([\s\S]*?recency\??\s*:/, 'rankFrequentCandidates 应接收 recency');
    assert.match(monitor, /Frecency\.rankFrequent\(safe, Date\.now\(\), limit, halfLifeDays, recency\)/, 'recency 应透传');
  });
  test('get-frequent 显式开启近因（第三参传空对象）', () => {
    assert.match(main, /rankFrequentCandidates\(CANDIDATES,\s*undefined,\s*\{\}\)/, 'get-frequent 应传 {} 开启近因');
  });
});

describe('渲染层刷新接线', () => {
  test('onHistoryUpdated 与窗口重显两条路径都调用 scheduleFrequentRefresh', () => {
    const calls = renderer.match(/scheduleFrequentRefresh\(/g) || [];
    // 1 处定义 + 至少 3 处调用（onHistoryUpdated / 窗口重显 + 定义体内部）
    assert.ok(calls.length >= 3, `scheduleFrequentRefresh 调用点应≥3，实测 ${calls.length}`);
    // 确认两个上下文都出现
    assert.match(renderer, /updateStats\(\);\s*\/\/ 手边视图[\s\S]{0,120}scheduleFrequentRefresh\(\);/, 'onHistoryUpdated 路径应刷新');
    assert.match(renderer, /playPending[\s\S]{0,220}scheduleFrequentRefresh\(\);/, '窗口重显路径应刷新');
  });
  test('刷新防抖 + 序号防撞 + 仅手边视图预取', () => {
    assert.match(renderer, /frequentLoadSeq/, '应有拉取序号');
    assert.match(renderer, /if \(seq !== frequentLoadSeq\) return/, '过期回包应丢弃');
    assert.match(renderer, /frequentRefreshTimer/, '应有防抖定时器');
    assert.match(renderer, /clearTimeout\(frequentRefreshTimer\)/, '连续触发应合并');
    assert.match(renderer, /if \(activePanel !== 'frequent'\) return;/, '非手边视图不应预取');
  });
});
