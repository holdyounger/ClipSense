/**
 * todo-utils.test.js - 剪贴板转 Todo 本地解析纯函数测试（2026-12-01）
 *
 * 覆盖 D3 决策：纯本地规则解析（日期/时间/中文数字/多行/敏感门控）。
 * 直接 require 编译产物 dist/renderer/todo-utils.js（IIFE 双端挂载）。
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.join(__dirname, '..');
const JS = path.join(ROOT, 'dist/renderer/todo-utils.js');

let utils;
try {
  utils = require(JS);
} catch (err) {
  // 未构建时给出清晰提示，避免误报「函数不存在」
  console.error('[todo-utils.test] 请先运行 npm run build:ts：' + err.message);
  utils = null;
}

describe('todo-utils 解析（D3 纯本地规则）', () => {
  test('模块可加载且暴露全部 API', () => {
    assert.ok(utils, 'dist/renderer/todo-utils.js 应可 require');
    for (const k of ['MAX_INPUT_LENGTH', 'parseTodo', 'nonEmptyLines', 'isAutoCandidate', 'isSensitiveTags', 'plainTitle']) {
      assert.ok(k in utils, '应暴露 ' + k);
    }
  });

  test('日期解析：明天/后天/今天/周X 单行命中', () => {
    const cases = [
      ['明天交报告', '明天'],
      ['后天下午开会', '后天'],
      ['今天完成', '今天'],
      ['周五前交报销单', '周五'],
      ['周一下午4点开会', '周一'],
    ];
    for (const [text, day] of cases) {
      const p = utils.parseTodo(text);
      assert.ok(p.dueLabel.includes(day), `${text} 应含日期 ${day}，实际 ${p.dueLabel}`);
    }
  });

  test('时间解析：下午/上午/中文数字点/24h（原「下午3点」缺陷回归）', () => {
    const cases = [
      ['明天下午3点前把 Q4 复盘文档发给老板', '15:00'],
      ['周一下午4点开会', '16:00'],
      ['明天上午9点30分评审', '09:30'],
      ['后天晚上8点发布', '20:00'],
      ['明天 14:45 同步', '14:45'],
      ['周五中午12点吃饭', '12:00'],
    ];
    for (const [text, clock] of cases) {
      const p = utils.parseTodo(text);
      assert.strictEqual(p.dueLabel.includes(clock), true,
        `${text} 应解析出 ${clock}，实际 dueLabel=${JSON.stringify(p.dueLabel)}`);
    }
  });

  test('无日期文本：dueLabel 为空，标题为原文', () => {
    const p = utils.parseTodo('修复登录页报错');
    assert.strictEqual(p.dueLabel, '');
    assert.strictEqual(p.title, '修复登录页报错');
  });

  test('TODO: 前缀剥离', () => {
    const p = utils.parseTodo('TODO: 修复登录页报错后再发版');
    assert.strictEqual(p.title, '修复登录页报错后再发版');
    assert.strictEqual(p.dueLabel, '');
  });

  test('多行清单检测（非空行计数）', () => {
    const text = '活动事项清单：\n1. 确认场地\n2. 发邀请函\n3. 准备物料';
    assert.strictEqual(utils.nonEmptyLines(text).length, 4);
    assert.strictEqual(utils.nonEmptyLines('单行').length, 1);
    assert.strictEqual(utils.nonEmptyLines('\n\n  \n').length, 0);
  });

  test('自动识别门控：meeting/todo 命中，敏感标签排除，已转换排除', () => {
    assert.strictEqual(utils.isAutoCandidate({ tags: ['meeting'], type: 'text' }), true);
    assert.strictEqual(utils.isAutoCandidate({ tags: ['todo'], type: 'text' }), true);
    assert.strictEqual(utils.isAutoCandidate({ tags: ['link'], type: 'text' }), false);
    assert.strictEqual(utils.isAutoCandidate({ tags: ['meeting', 'otp'], type: 'text' }), false);
    assert.strictEqual(utils.isAutoCandidate({ tags: ['meeting'], todo: {} }), false);
    assert.strictEqual(utils.isAutoCandidate({ tags: ['meeting'], type: 'image' }), false);
  });

  test('自动识别：确定性时间词即使未打标签也提示（明天中午提醒我）', () => {
    const cases = [
      '明天中午提醒我去洗牙',
      '明天记得带伞',
      '周五下午3点开会',
      '3点前交报告',
    ];
    for (const text of cases) {
      assert.strictEqual(utils.isAutoCandidate({ text, type: 'text' }), true,
        `${text} 应命中确定性时间词提示`);
    }
  });

  test('自动识别：裸日期叙事句不提示（避免误报）', () => {
    assert.strictEqual(utils.isAutoCandidate({ text: '明天会下雨', type: 'text' }), false);
    assert.strictEqual(utils.isAutoCandidate({ text: '今天天气不错', type: 'text' }), false);
    assert.strictEqual(utils.isAutoCandidate({ text: '修复登录页报错', type: 'text' }), false);
  });

  test('自动识别：结构化日志/TSV 的时间戳不提示（10:43:27 不是待办钟点）', () => {
    const cases = [
      '1\t2026-12-02 10:43:27\tserver\thi.action:audit||hi.cwd:C:\\xampp||hi.method:mysqli_query||hi.syn:0\t10.19.1.63\t0\t40',
      '2026-12-02 10:43:27 INFO [httpd] SELECT id, name FROM vuln WHERE id = 1',
      'ts=2026-12-02T10:43:27Z level=INFO method=mysqli_query path=/phptest2/005.php',
    ];
    for (const text of cases) {
      assert.strictEqual(utils.isAutoCandidate({ text, type: 'text' }), false,
        `结构化日志不应提示待办：${text.slice(0, 60)}`);
    }
  });

  test('自动识别：URL/IP 端口里的数字串不是待办钟点（127.0.0.1:15722 ≠ 1:15）', () => {
    const cases = [
      'http://127.0.0.1:15722',
      'https://192.168.1.10:8080/admin',
      '服务地址 https://10.19.1.63:443 已开通',
    ];
    for (const text of cases) {
      assert.strictEqual(utils.isAutoCandidate({ text, type: 'text' }), false,
        `URL 端口数字不应触发时间提示：${text}`);
      assert.strictEqual(utils.parseTodo(text).dueText, '',
        `URL 端口数字不应产出 dueText：${text}`);
    }
  });

  test('自动识别：正常 HH:MM 钟点不受端口护栏影响', () => {
    const ok = '明天 10:30 开会';
    assert.strictEqual(utils.isAutoCandidate({ text: ok, type: 'text' }), true,
      '空格分隔的 HH:MM 仍应提示');
    const p = utils.parseTodo('提醒我 21:00 吃药');
    assert.ok(p.dueLabel.indexOf('21:00') !== -1,
      '空格分隔的 HH:MM 解析不受影响，实际：' + p.dueLabel);
  });

  test('自动识别：文本兜底仍受敏感/已转换/非文本门控', () => {
    const text = '明天中午提醒我去洗牙';
    assert.strictEqual(utils.isAutoCandidate({ text, tags: ['otp'], type: 'text' }), false);
    assert.strictEqual(utils.isAutoCandidate({ text, todo: {}, type: 'text' }), false);
    assert.strictEqual(utils.isAutoCandidate({ text, type: 'image' }), false);
  });

  test('截止标签：无钟点但有时段词时保留时段（明天中午）', () => {
    const p = utils.parseTodo('明天中午提醒我去洗牙');
    assert.strictEqual(p.dueText, '明天中午');
    assert.strictEqual(p.dueLabel, '明天 中午');
  });

  test('语义底座打分达标时无需时间词也命中候选', () => {
    assert.strictEqual(utils.isAutoCandidate({ semanticScore: 48, type: 'text' }), true);
    assert.strictEqual(utils.isAutoCandidate({ semanticScore: 5, type: 'text' }), false);
    assert.strictEqual(utils.isAutoCandidate({ semanticScore: 48, tags: ['otp'], type: 'text' }), false);
  });

  test('敏感标签识别（自动入口关闭）', () => {
    assert.strictEqual(utils.isSensitiveTags(['sensitive']), true);
    assert.strictEqual(utils.isSensitiveTags(['otp']), true);
    assert.strictEqual(utils.isSensitiveTags(['meeting']), false);
    assert.strictEqual(utils.isSensitiveTags(null), false);
  });

  test('输入 64KB 截断（防病态输入）', () => {
    const huge = '明天' + 'x'.repeat(100 * 1024);
    const p = utils.parseTodo(huge);
    assert.strictEqual(p.title.length, utils.MAX_INPUT_LENGTH);
  });
});
