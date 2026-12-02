/**
 * tray-batch3-visual.contract.test.js - 托盘批次三·视觉与文案打磨守卫（2026-12-02）
 *
 * 守卫 src/renderer/tray-menu.html style 区块的数值体系与 V7 文案，防止回退到打磨前：
 *   V1 间距 4px 网格（padding / margin / gap / 固定高无奇数 px，hairline 与禁区除外；同类控件同高）
 *   V2 字号收敛（非禁区规则 ≤3 档：10 / 11 / 12）、小字号无负字距、数字用 tabular-nums
 *   V3 圆角三档（面板 12 / 卡片与浮层 8 / 控件 4），嵌套相减成立
 *   V4 危险红统一（--danger 已定义，#c0392b / rgba(192,57,43) 零残留，对比度 ≥4.5:1）
 *   V5 指示符统一（has-submenu 行尾不再是文字「›」，三处箭头共用 --chev/--chev-line，勾标框 16px）
 *   V6 card 渐变描边不是色相渐变；range 填充单色相；无彩色发光
 *   V7 文案 a/b/c 到位
 *
 * 禁区说明：.foot / .done-* / .item.checked* / .item.disabled / .item.danger / .tm-exit* /
 * .submenu-back* / .confirm-* / .item.confirming 属其他子代理职责，字号与间距统计一律剔除
 * （例：.confirm-msg 仍是 10.5px），只在 V4 里检查「红色字面量已换成 var(--danger)」。
 */
'use strict';
const { test, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const HTML = path.join(__dirname, '..', 'src', 'renderer', 'tray-menu.html');
const src = fs.readFileSync(HTML, 'utf8');
const styleMatch = /<style>([\s\S]*?)<\/style>/.exec(src);
assert.ok(styleMatch, 'tray-menu.html 应有 style 区块');
const styleRaw = styleMatch[1];
const css = styleRaw.replace(/\/\*[\s\S]*?\*\//g, '');
const js = src.slice(styleMatch.index + styleMatch[0].length);

const FORBIDDEN_SEL = /\.(?:foot|done-[\w-]*|item\.checked[\w-]*|item\.disabled[\w-]*|item\.danger[\w-]*|tm-exit[\w-]*|submenu-back[\w-]*|confirming[\w-]*|confirm-[\w-]*)/;
const isForbidden = (sel) => sel.split(',').some((s) => FORBIDDEN_SEL.test(s.trim()));

/** 极简 CSS 规则解析：按 `{...}` 切分，向前回溯到上一个 { / } 取选择器（天然跳过 @media/@keyframes 外层） */
function parseRules(text) {
  const out = [];
  const re = /\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(text))) {
    let i = m.index - 1;
    while (i >= 0 && text[i] !== '{' && text[i] !== '}') i--;
    out.push({ sel: text.slice(i + 1, m.index).trim(), body: m[1] });
  }
  return out;
}
function decls(body) {
  const o = {};
  body.split(';').forEach((d) => {
    const i = d.indexOf(':');
    if (i > 0) o[d.slice(0, i).trim()] = d.slice(i + 1).trim();
  });
  return o;
}
const allRules = parseRules(css);
const findRule = (exactSel) => allRules.find((x) => x.sel.split(',').map((s) => s.trim()).includes(exactSel));
const rule = (exactSel) => {
  const r = findRule(exactSel);
  assert.ok(r, '应有规则 ' + exactSel);
  return decls(r.body);
};
const scopedRules = allRules.filter((r) => !isForbidden(r.sel));
const scopedText = scopedRules.map((r) => r.sel + '{' + r.body + '}').join('\n');

/** WCAG 相对亮度对比度 */
function luminance(hex) {
  const lin = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}
function contrast(a, b) {
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
function mix(base, tint, t) {
  const p = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const A = p(base), B = p(tint);
  return '#' + A.map((v, i) => Math.round(v * (1 - t) + B[i] * t).toString(16).padStart(2, '0')).join('');
}

describe('V1 间距 4px 网格（非禁区规则）', () => {
  it('padding / margin / gap 无奇数 px', () => {
    const odd = [];
    const re = /(?:^|[;{\n])\s*((?:padding|margin|gap|row-gap|column-gap)(?:-top|-right|-bottom|-left)?):([^;]*);/g;
    let m;
    while ((m = re.exec(scopedText))) (m[2].match(/\d+px/g) || []).forEach((v) => { if (Number(v.slice(0, -2)) % 2 === 1) odd.push(m[1] + ':' + m[2].trim()); });
    assert.deepEqual(odd, [], '奇数间距：' + odd.join(' | '));
  });
  it('固定高度无奇数 px（hairline 分隔线与隐藏原生 select 除外）', () => {
    const text = scopedRules.filter((r) => !/^(\.sep|\.select-fallback > select)$/.test(r.sel)).map((r) => r.sel + '{' + r.body + '}').join('\n');
    const odd = [];
    const re = /(?:^|[;{\n])\s*((?:height|min-height|max-height)):([^;]*);/g;
    let m;
    while ((m = re.exec(text))) (m[2].match(/\d+px/g) || []).forEach((v) => { if (Number(v.slice(0, -2)) % 2 === 1) odd.push(m[1] + ':' + m[2].trim()); });
    assert.deepEqual(odd, []);
  });
  it('同类控件同高：按钮 / 输入 / 下拉触发器 / 选项统一 24px', () => {
    ['.auto-body button', '.auto-body select', '.select-fallback-trigger', '.select-fallback-option',
      '.rgb-apply', '.theme-random', '.theme-overrides button', '.theme-overrides input[type=color]',
      '.auto-custom-add input[type=color]', '.rgb-row input[type=number]', '.pattern-footer button', '.pattern-controls select'].forEach((sel) => {
      const d = rule(sel);
      const h = d.height || d['min-height'];
      assert.equal(h, '24px', sel + ' 高度应为 24px，实际 ' + h);
    });
  });
  it('同类行同高：菜单行与折叠摘要行同为 32px，卡内行无独立行高特例', () => {
    assert.equal(rule('.item')['min-height'], '32px');
    assert.equal(rule('.panel-fold > summary')['min-height'], '32px');
    assert.ok(!findRule('.menu-group-card .item'), '卡内行不应再有独立行高特例');
  });
});

describe('V2 字号收敛（非禁区规则）', () => {
  it('font-size 只有 10 / 11 / 12 三档', () => {
    const sizes = new Set();
    const re = /font-size:\s*([\d.]+)px/g;
    let m;
    while ((m = re.exec(scopedText))) sizes.add(m[1] + 'px');
    assert.deepEqual([...sizes].sort(), ['10px', '11px', '12px'], '档数不超过 3，且为 10/11/12');
  });
  it('小字号无负字距', () => {
    assert.doesNotMatch(css, /letter-spacing:\s*-/, 'letter-spacing 不得为负');
  });
  it('数字元素统一 tabular-nums', () => {
    ['.s-val', '.stop', '.panel-fold .fold-state', '.auto-summary-state', '.auto-status', '.theme-hex',
      '.rgb-row input[type=number]', '.auto-body select'].forEach((sel) => {
      const d = rule(sel);
      assert.match(d['font-variant-numeric'] || '', /tabular-nums/, sel + ' 应使用 tabular-nums');
    });
  });
  it('层级不靠重字重：非禁区规则 ≤500，600/700 只留在禁区的确认态与勾标字形', () => {
    scopedRules.forEach((r) => {
      const w = decls(r.body)['font-weight'];
      if (!w) return;
      if (r.sel === '.item .mark') { assert.equal(w, '700', '勾标 ✓ 字形保持'); return; }
      assert.ok(Number(w) <= 500, r.sel + ' font-weight ' + w + ' 超过 500');
    });
  });
});

describe('V3 圆角三档：面板 12 / 卡片与浮层 8 / 控件 4', () => {
  it('各元素落在三档上', () => {
    assert.equal(rule(':root')['--radius'], '12px');
    assert.equal(rule('.card')['border-radius'], 'var(--radius)');
    ['.menu-group-card', '.select-fallback-menu', '.pattern-preset'].forEach((sel) => assert.equal(rule(sel)['border-radius'], '8px', sel));
    ['.item', '.tm-seg button', '.stop', '.swatch', '.rgb-apply', '.auto-body button', '.select-fallback-trigger',
      '.theme-random', '.theme-swatch', '.theme-native', '.theme-overrides input[type=color]',
      '.auto-custom-add input[type=color]', '.rgb-row input[type=number]', '.pattern-footer button'].forEach((sel) => {
      assert.equal(rule(sel)['border-radius'], '4px', sel);
    });
  });
  it('嵌套相减：卡片 8 = 面板 12 − 卡片 padding 4；行 4 不超过 8 − (4 padding + 1 border) 的下限', () => {
    assert.equal(rule('.card').padding, '4px');
    assert.equal(rule('.menu-group-card').padding, '4px');
    assert.equal(rule('.item')['border-radius'], '4px');
  });
});

describe('V4 危险红统一', () => {
  const root = rule(':root');
  it('--danger / --danger-hover 已在 :root 定义', () => {
    assert.match(root['--danger'] || '', /^#[0-9a-f]{6}$/, '--danger 应为 6 位 hex');
    assert.match(root['--danger-hover'] || '', /^#[0-9a-f]{6}$/);
  });
  it('#c0392b / rgba(192,57,43) / #a53024 零残留', () => {
    assert.doesNotMatch(src, /#c0392b/i);
    assert.doesNotMatch(src, /rgba\(\s*192\s*,\s*57\s*,\s*43/i);
    assert.doesNotMatch(src, /#a53024/i);
  });
  it('禁区里的红色字面量全部改为 var(--danger)（悬停用 --danger-hover）', () => {
    const sels = ['.tm-seg button.tm-exit:hover', '.tm-seg button.tm-exit.confirm-armed', '.item.confirming', '.item.confirming:hover',
      '.confirm-title', '.confirm-actions .confirm-ok', '.confirm-actions .confirm-ok:hover'].filter((s) => findRule(s));
    assert.ok(sels.length >= 4, '禁区规则应仍存在（被删除的允许跳过）：' + sels.length);
    sels.forEach((sel) => {
      const d = rule(sel);
      const vals = ['color', 'background', 'border', 'border-color'].map((p) => d[p] || '').join(' ');
      assert.match(vals, /var\(--danger/, sel + ' 应引用 var(--danger…)');
      const hex = vals.match(/#[0-9a-f]{3,6}\b/gi) || [];
      assert.deepEqual(hex.filter((h) => !/^#f{3}$/i.test(h)), [], sel + ' 残留 hex：' + hex.join(','));
    });
  });
  it('--danger 作文字与实底对比度均 ≥4.5:1（卡片底 #fafafc、5% 红底确认条、8% 红底悬停、白字实底）', () => {
    const danger = root['--danger'];
    const card = '#fafafc';
    assert.ok(contrast(danger, card) >= 4.5, '文字/卡片底 ' + contrast(danger, card).toFixed(2));
    assert.ok(contrast(danger, mix(card, danger, 0.05)) >= 4.5, '文字/5% 红底 ' + contrast(danger, mix(card, danger, 0.05)).toFixed(2));
    assert.ok(contrast(danger, mix(card, danger, 0.08)) >= 4.5, '文字/8% 红底 ' + contrast(danger, mix(card, danger, 0.08)).toFixed(2));
    assert.ok(contrast('#ffffff', danger) >= 4.5, '白字/实底 ' + contrast('#ffffff', danger).toFixed(2));
    assert.ok(contrast(root['--danger-hover'], card) > contrast(danger, card), 'hover 档应比静态档更深');
  });
});

describe('V5 指示符统一', () => {
  it('has-submenu 行尾不再是文字「›」', () => {
    assert.doesNotMatch(css, /content:\s*'[^']*›/, '不得再用文字字形 ›');
    assert.ok(!findRule('.item.has-submenu .label::after'));
  });
  it('折叠 / 子菜单 / 页内下拉三处箭头共用 --chev / --chev-line', () => {
    const root = rule(':root');
    assert.equal(root['--chev'], '5px');
    assert.equal(root['--chev-line'], '1px');
    const fold = rule('.fold-chev');
    assert.match(fold.width, /var\(--chev\)/);
    assert.match(fold['border-right'], /var\(--chev-line\) solid var\(--sub\)/);
    const sub = rule('.item.has-submenu::after');
    assert.equal(sub.content, "''", '子菜单箭头应为 CSS 绘制，不是文字');
    assert.match(sub.width, /var\(--chev\)/);
    assert.match(sub['border-right'], /var\(--chev-line\) solid var\(--sub\)/);
    assert.match(sub.transform, /rotate\(-45deg\)/, '指向右');
    const trigger = rule('.select-fallback-trigger::after');
    assert.equal(trigger.content, "''");
    assert.match(trigger.width, /var\(--chev\)/);
    assert.match(trigger['border-right'], /var\(--chev-line\) solid var\(--sub\)/);
  });
  it('勾标框与 14px 图标网格对齐：16px 方框 + 1.5px 线宽', () => {
    const d = rule('.item .mark.checkbox');
    assert.equal(d.width, '16px');
    assert.equal(d.height, '16px');
    assert.match(d.border, /^1\.5px solid/);
  });
});

describe('V6 渐变与阴影', () => {
  it('card 渐变描边不是色相渐变（仅主题色同色系令牌或中性）', () => {
    const d = rule('.card');
    const bg = d.background || '';
    const borderLayer = bg.split(/,(?![^()]*\))/).find((layer) => /border-box/.test(layer)) || '';
    assert.ok(borderLayer, '.card 描边层应存在（border-box）');
    const hexes = borderLayer.match(/#[0-9a-f]{3,6}\b/gi) || [];
    assert.deepEqual(hexes, [], '描边层不得含字面色：' + borderLayer.trim());
    const vars = borderLayer.match(/var\(--[\w-]+\)/g) || [];
    assert.ok(vars.length > 0, '描边层应引用令牌');
    vars.forEach((v) => assert.match(v, /^var\(--(brand|brand-soft|ink)\)$/, '描边层只允许同色系/中性令牌：' + v));
  });
  it('range 填充单色相：只有 --brand + 中性灰轨道', () => {
    const d = rule('input[type=range]');
    const grad = d.background || '';
    assert.match(grad, /var\(--brand\)/);
    (grad.match(/#[0-9a-f]{3,6}\b/gi) || []).forEach((h) => {
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
      assert.ok(Math.max(r, g, b) - Math.min(r, g, b) <= 6, '轨道应中性灰：' + h);
    });
  });
  it('无彩色发光：阴影要么中性色，要么零模糊的令牌描边环', () => {
    const re = /box-shadow:\s*([^;]+);/g;
    let m;
    while ((m = re.exec(css))) {
      const v = m[1];
      if (/var\(--(brand|accent|danger)/.test(v)) {
        // inset/outer ring：前两个偏移 + 模糊半径必须为 0（只允许 spread 描边）
        const nums = (v.match(/-?[\d.]+(px)?/g) || []).slice(0, 3).map(Number);
        assert.equal(nums[2], 0, '令牌色阴影不得带模糊（发光）：' + v.trim());
        continue;
      }
      (v.match(/rgba?\([^)]*\)/g) || []).forEach((c) => {
        const n = c.match(/[\d.]+/g).map(Number);
        assert.ok(n[0] === n[1] && n[1] === n[2], '阴影应中性：' + c);
      });
    }
  });
});

describe('V7 文案', () => {
  it('a) 定时换色统一叫法', () => {
    assert.match(js, /开启定时换色/);
    assert.doesNotMatch(js, /开启自动切换/);
    assert.match(js, /停止定时换色/);
    assert.doesNotMatch(js, /停止定时切换/);
    assert.match(js, /<span>定时换色<\/span>/, '摘要「定时换色」保留');
    assert.match(js, /' · 定时中'/, '状态标记「定时中」保留');
  });
  it('b) 穿透透明度标题下有弱化说明，且写清生效条件', () => {
    const d = rule('.s-title[data-kind="passthrough"]::after');
    const text = (d.content || '').replace(/^['"]|['"]$/g, '');
    assert.ok(text.length >= 12, '说明文案存在');
    assert.match(text, /Alt/, '提到触发键 Alt');
    assert.match(text, /Option/, '提到 macOS 的 Option');
    assert.match(text, /面板/, '提到生效前提（光标在面板上）');
    assert.match(text, /恢复/, '提到松开恢复');
    assert.doesNotMatch(text, /[!！]/, '无感叹号');
    assert.doesNotMatch(text, /[.。；;]$/, '结尾不带句号');
    assert.equal(d['font-size'], '10px', '弱化：10px 档');
    assert.equal(d.color, 'var(--sub)', '弱化：次要文字色');
    assert.equal(rule('.s-title')['font-size'], '12px', '标题本身保持 12px 档');
    // JS 侧只加 data-kind 钩子（字符串字面量），不走 JS 建 DOM
    assert.match(js, /<span class="s-title" data-kind="' \+ kind \+ '">'/, 'makeSlider 模板应带 data-kind 钩子');
    assert.doesNotMatch(js, /s-hint/, '说明不走 JS 建 DOM');
  });
  it('c) 「数据」卡片标题改为「历史与标签」', () => {
    assert.match(js, /title: '历史与标签', labels: \['历史上限', '自动打标签'\]/);
    assert.doesNotMatch(js, /title: '数据'/);
    assert.match(styleRaw, /「显示与语言 \/ 外观 \/ 历史与标签」/, 'style 注释同步');
  });
});
