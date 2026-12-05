#!/usr/bin/env node
// 静态 DOM ID 对账：抓「JS 引用了但 HTML 里不存在的 ID」这类孤儿引用。
//
// 设计口径（重要，别改成双向）：
//   - 只做单向检查：JS 引用 → HTML 必须存在。
//   - 反向（HTML 有但 JS 没引用）合法且常见，`#bootCover`、`#appShell` 这类纯样式锚点会被误判，
//     所以永远不检查反向。
//
// 三类 ID 会被认定为「合法存在」，不报错：
//   1. index.html 里静态写死的 id
//   2. JS 里通过 innerHTML 模板串或 el.id = 'x' 动态生成的 id
//   3. iframe 内部文档的 id（小组件 srcdoc、demo 引擎），它们不在主文档作用域
//
// 用法：
//   node scripts/check-dom-ids.mjs            正常检查，有孤儿退出码 1
//   node scripts/check-dom-ids.mjs --verbose  额外打印每个 ID 的引用位置

import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const VERBOSE = process.argv.includes('--verbose');

// 这些文件产出的 DOM 不属于主文档：
//   presets.js        → 预设小组件的 iframe HTML 片段
//   widget-context.js → buildWidgetSrcdoc() 拼的 iframe 文档
//   llm.js            → 离线 demo 引擎里的小组件 DOM
// 它们内部的 getElementById 只作用于 iframe 自己的 document。
const IFRAME_SCOPE_FILES = new Set(['presets.js', 'widget-context.js', 'llm.js']);

const html = readFileSync(join(ROOT, 'index.html'), 'utf8');

// ---------- 1. 静态 ID ----------
const staticIds = new Set();
for (const m of html.matchAll(/\sid="([^"]+)"/g)) staticIds.add(m[1]);

// ---------- 2. JS 引用与动态生成 ----------
const refs = new Map();          // id -> ['file:line', ...]
const dynamicIds = new Set();    // 运行时才出现的 id
const skippedRefs = new Map();   // iframe 作用域文件里的引用，只做提示
const dynamicPatternRefs = [];   // 拼接出来的 id，无法静态判定

const jsDir = join(ROOT, 'js');
const jsFiles = readdirSync(jsDir).filter(f => f.endsWith('.js')).sort();
// v2 全屏主页不能遗漏；文件缺失本身就是失败，不用 allowlist 掩盖孤立引用。
if (!jsFiles.includes('ui-profile.js') || IFRAME_SCOPE_FILES.has('ui-profile.js')) {
  throw new Error('v2 DOM 扫描必须覆盖主文档模块 ui-profile.js');
}

// getElementById('x') / querySelector('#x') / $('x')
// 只认纯字面量；含 ${ 或 + 的一律跳过并单独统计。
const LITERAL_REF_PATTERNS = [
  /getElementById\(\s*'([^'$\\]+)'\s*\)/g,
  /getElementById\(\s*"([^"$\\]+)"\s*\)/g,
  /querySelector(?:All)?\(\s*'#([\w-]+)'\s*\)/g,
  /querySelector(?:All)?\(\s*"#([\w-]+)"\s*\)/g,
  /(?:^|[^.\w$])\$\(\s*'([\w-]+)'\s*\)/g,
  /(?:^|[^.\w$])\$\(\s*"([\w-]+)"\s*\)/g,
];
// 动态拼接形式的引用：getElementById(`x_${id}`) / $('tab-' + n)
const DYNAMIC_REF_PATTERN = /(?:getElementById|querySelector(?:All)?)\(\s*[`'"][^`'"]*\$\{/;

for (const file of jsFiles) {
  const src = readFileSync(join(jsDir, file), 'utf8');
  const isIframeScope = IFRAME_SCOPE_FILES.has(file);
  src.split('\n').forEach((line, idx) => {
    const lineNo = idx + 1;
    const push = (id) => {
      if (isIframeScope) {
        if (!skippedRefs.has(id)) skippedRefs.set(id, []);
        skippedRefs.get(id).push(`${file}:${lineNo}`);
        return;
      }
      if (!refs.has(id)) refs.set(id, []);
      refs.get(id).push(`${file}:${lineNo}`);
    };

    for (const re of LITERAL_REF_PATTERNS) {
      re.lastIndex = 0;
      for (const m of line.matchAll(re)) push(m[1]);
    }
    if (DYNAMIC_REF_PATTERN.test(line)) {
      dynamicPatternRefs.push(`${file}:${lineNo}`);
    }
    // 动态产出的 id：innerHTML 模板串里的 id="x"，或 el.id = 'x'
    for (const m of line.matchAll(/\sid="([\w-]+)"/g)) dynamicIds.add(m[1]);
    for (const m of line.matchAll(/\.id\s*=\s*'([\w-]+)'/g)) dynamicIds.add(m[1]);
    for (const m of line.matchAll(/\.id\s*=\s*"([\w-]+)"/g)) dynamicIds.add(m[1]);
    for (const m of line.matchAll(/setAttribute\(\s*'id'\s*,\s*'([\w-]+)'\s*\)/g)) dynamicIds.add(m[1]);
  });
}

// ---------- 3. 对账 ----------
const missing = [];
for (const [id, where] of refs) {
  if (staticIds.has(id)) continue;
  if (dynamicIds.has(id)) continue;
  missing.push({ id, where });
}
missing.sort((a, b) => a.id.localeCompare(b.id));

// ---------- 4. 输出 ----------
console.log('DOM ID 对账（单向：JS 引用 → HTML 必须存在）');
console.log(`  index.html 静态 id : ${staticIds.size}`);
console.log(`  JS 动态产出 id     : ${dynamicIds.size}`);
console.log(`  主文档引用 id      : ${refs.size}`);
console.log(`  iframe 作用域引用  : ${skippedRefs.size}（已跳过：${[...IFRAME_SCOPE_FILES].join(' / ')}）`);
if (dynamicPatternRefs.length) {
  console.log(`  拼接式引用         : ${dynamicPatternRefs.length} 处（静态无法判定，已跳过）`);
  if (VERBOSE) dynamicPatternRefs.forEach(w => console.log(`      · ${w}`));
}
console.log('');

if (missing.length === 0) {
  console.log('✓ 0 孤儿 DOM ID');
  process.exit(0);
}

console.log(`✗ 发现 ${missing.length} 个孤儿 DOM ID（JS 引用了，但 HTML 与动态模板里都不存在）：`);
for (const { id, where } of missing) {
  console.log(`  · #${id}`);
  where.slice(0, 4).forEach(w => console.log(`      ${w}`));
  if (where.length > 4) console.log(`      …还有 ${where.length - 4} 处`);
}
console.log('');
console.log('修法二选一：把该 id 补回 index.html，或删掉这段已经失效的 JS 引用。');
process.exit(1);
