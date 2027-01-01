// v3.22.0 回归探针:样式表规则丢失检测。
// 背景:v3.13 在 folia-host.css 的注释里写了"星号紧跟斜杠",注释提前终止,把紧随其后的
// #folia-interface{position:fixed;inset:0} 整条吞掉,Folia 界面从那时起一直退化成底部 150px 的一条。
// 这类问题控制台零报错,只能用"源码规则块数 vs 浏览器实际解析数"来发现。
// 用法:MPRO_CDP=http://127.0.0.1:9223 node scripts/cdp-eval.mjs --file scripts/q14.js
(async () => {
  const out = { sheets: [] };
  const nows = (s) => String(s).replace(/\s+/g, '');
  const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, ' ');
  for (const ss of document.styleSheets) {
    if (!ss.href || !ss.href.startsWith(location.origin)) continue;
    let rules; try { rules = ss.cssRules; } catch { continue; }
    const css = await (await fetch(ss.href, { cache: 'no-store' })).text();
    // 切出顶层块(prelude + body):注释在第一个"星号斜杠"处结束,与浏览器切词一致
    const blocks = [];
    let depth = 0, line = 1, start = 0, startLine = 1;
    for (let i = 0; i < css.length; i++) {
      const c = css[i], d = css[i + 1];
      if (c === '\n') { line++; continue; }
      if (c === '/' && d === '*') {
        const end = css.indexOf('*/', i + 2);
        if (end < 0) { (out.unterminated ||= []).push({ sheet: ss.href.split('/').pop(), line }); break; }
        for (let k = i; k < end + 2; k++) if (css[k] === '\n') line++;
        i = end + 1; continue;
      }
      if (c === '"' || c === "'") {
        let j = i + 1;
        while (j < css.length && css[j] !== c) { if (css[j] === '\\') j++; j++; }
        for (let k = i; k < j; k++) if (css[k] === '\n') line++;
        i = j; continue;
      }
      if (c === '{') {
        if (depth === 0) {
          let dd = 1, j = i + 1;
          while (j < css.length && dd > 0) {
            const cj = css[j], dj = css[j + 1];
            if (cj === '/' && dj === '*') { const e = css.indexOf('*/', j + 2); j = e < 0 ? css.length : e + 1; }
            else if (cj === '"' || cj === "'") { let k2 = j + 1; while (k2 < css.length && css[k2] !== cj) { if (css[k2] === '\\') k2++; k2++; } j = k2; }
            else if (cj === '{') dd++;
            else if (cj === '}') dd--;
            j++;
          }
          blocks.push({ prelude: stripComments(css.slice(start, i)).trim(), body: css.slice(i + 1, j - 1), line: startLine });
        }
        depth++;
      } else if (c === '}') { depth--; if (depth === 0) { start = i + 1; startLine = line; } }
      else if (c === ';' && depth === 0) { start = i + 1; startLine = line; }
    }
    const keyOf = (r) => {
      if (r.selectorText) return 'sel:' + nows(r.selectorText);
      if (r instanceof CSSKeyframesRule) return 'kf:' + r.name;
      if (r instanceof CSSMediaRule) return 'media:' + nows(r.conditionText);
      if (r instanceof CSSFontFaceRule) return 'ff:' + nows(r.style.cssText);
      return 'other:' + nows(r.cssText).slice(0, 80);
    };
    const parsedKeys = [...rules].map(keyOf);
    const srcKeys = blocks.map((b) => {
      const p = nows(b.prelude);
      if (/^@keyframes/i.test(p)) return 'kf:' + p.replace(/^@keyframes/i, '');
      if (/^@media/i.test(p)) return 'media:' + p.replace(/^@media/i, '');
      if (/^@font-face/i.test(p)) return 'ff:' + nows(b.body).replace(/;$/, '');
      return 'sel:' + p;
    });
    const missing = [];
    const pool = [...parsedKeys];
    srcKeys.forEach((k, bi) => {
      const idx = pool.indexOf(k);
      if (idx < 0) missing.push(blocks[bi]);
      else pool.splice(idx, 1);
    });
    // Chromium 会丢弃它不支持的 Firefox 专用伪元素规则:预期行为,不算问题
    const benign = (b) => /::-moz-/.test(b.prelude);
    const real = missing.filter((b) => !benign(b)).map((b) => ({ line: b.line, rule: (b.prelude + ' { ' + b.body.trim() + ' }').slice(0, 200) }));
    out.sheets.push({
      sheet: ss.href.split('/').pop(),
      sourceRules: srcKeys.length,
      parsedRules: parsedKeys.length,
      droppedFirefoxOnly: missing.length - real.length,
      dropped: real,
      ok: real.length === 0,
    });
  }
  // 行为断言:Folia 容器必须铺满标题栏以下的窗口(基础规则生效的直接证据)
  const wrap = document.getElementById('folia-interface');
  const cs = getComputedStyle(wrap);
  out.foliaContainer = { position: cs.position, zIndex: cs.zIndex, ok: cs.position === 'fixed' && cs.zIndex === '450' };
  out.ok = out.sheets.every((s) => s.ok) && out.foliaContainer.ok && !out.unterminated;
  return JSON.stringify(out, null, 1);
})();
