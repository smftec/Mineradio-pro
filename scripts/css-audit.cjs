// 样式表静态审计:排查"注释被提前终止"这类静默丢规则的隐患。
// 背景(v3.22):folia-host.css 的注释里写了"星号紧跟斜杠",注释在那里提前结束,后面的说明文字
// 被当成选择器,把紧随其后的 #folia-interface{position:fixed;inset:0} 整条吞掉 —— 控制台零报错,
// Folia 界面自 v3.13 起一直退化成底部 150px 的一条。
// 用法:node scripts/css-audit.cjs        (非零退出 = 发现隐患)
// 运行期检测见 scripts/q14.js(源码规则块数 vs 浏览器实际解析数)
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', 'public');
const files = [];
(function walk(dir) {
  for (const name of fs.readdirSync(dir)) {
    if (name === 'vendor' || name === 'node_modules') continue; // 第三方产物不审
    const p = path.join(dir, name);
    if (fs.statSync(p).isDirectory()) walk(p);
    else if (/\.(css|html)$/.test(name)) files.push(p);
  }
})(root);

let suspects = 0;
for (const file of files) {
  let css = fs.readFileSync(file, 'utf-8');
  if (file.endsWith('.html')) css = [...css.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n');
  if (!css.trim()) continue;
  const bad = [];
  let i = 0, line = 1;
  while (i < css.length) {
    if (css[i] === '\n') line++;
    if (css[i] === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      if (end < 0) { bad.push({ line, why: '注释未闭合' }); break; }
      for (let k = i; k < end + 2; k++) if (css[k] === '\n') line++;
      // 注释结束 → 下一个 { ; } 之间(跳过后续注释)若出现中文,说明是说明文字漏进了选择器位置
      let j = end + 2, text = '';
      while (j < css.length && !'{;}'.includes(css[j])) {
        if (css[j] === '/' && css[j + 1] === '*') {
          const e2 = css.indexOf('*/', j + 2);
          if (e2 < 0) break;
          for (let k = j; k < e2 + 2; k++) if (css[k] === '\n') line++;
          j = e2 + 2;
          continue;
        }
        if (css[j] === '\n') line++;
        if (!/\s/.test(css[j])) text += css[j];
        j++;
      }
      if (/[\u4e00-\u9fff]/.test(text)) bad.push({ line, text: text.slice(0, 80) });
      i = end + 2;
      continue;
    }
    i++;
  }
  suspects += bad.length;
  console.log((bad.length ? '隐患  ' : '正常  ') + path.relative(root, file) + (bad.length ? '  → ' + JSON.stringify(bad) : ''));
}
console.log(suspects ? `发现 ${suspects} 处隐患` : '未发现注释提前终止的隐患');
process.exit(suspects ? 1 : 0);
