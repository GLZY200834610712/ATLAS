#!/usr/bin/env node
/**
 * ATLAS 技术文档 HTML 生成器
 * 读取 09-技术文档/*.md，生成单文件、可离线打开的技术文档 HTML。
 * 用法：node scripts/build-tech-docs.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 默认使用作者工作区的 09-技术文档；单独 clone 时可用 ATLAS_DOC_DIR 指定。
const DOC_DIR = process.env.ATLAS_DOC_DIR
  ? path.resolve(process.env.ATLAS_DOC_DIR)
  : path.resolve(ROOT, '..', '..', '09-技术文档');
const OUT_FILE = path.join(DOC_DIR, '技术文档.html');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const LOGO = path.join(ROOT, 'src', 'assets', 'brand', 'app-icon.png');
const LOGO_B64 = fs.existsSync(LOGO) ? fs.readFileSync(LOGO).toString('base64') : '';

const escapeHtml = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const logoTag = LOGO_B64
  ? `<img class="brand-logo" src="data:image/png;base64,${LOGO_B64}" alt="ATLAS"/>`
  : '<span class="brand-fallback">A</span>';

function inline(text) {
  const codes = [];
  let source = String(text ?? '');
  source = source.replace(/`([^`]+)`/g, (_m, code) => {
    codes.push(`<code>${escapeHtml(code)}</code>`);
    return `\u0000CODE${codes.length - 1}\u0000`;
  });
  source = escapeHtml(source);
  source = source.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  source = source.replace(/__([^_]+)__/g, '<strong>$1</strong>');
  source = source.replace(/(^|[\s（(])\*([^*\n]+)\*(?=[\s，。；、）)]|$)/g, '$1<em>$2</em>');
  source = source.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_m, alt, src) => {
    const href = /^https?:/i.test(src) ? src : src;
    return `<img class="doc-image" src="${escapeHtml(href)}" alt="${escapeHtml(alt)}"/>`;
  });
  source = source.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label, href) => {
    if (/^\d{2}-.*\.md$/i.test(href)) return `<a href="#doc-${href.slice(0, 2)}">${label}</a>`;
    return `<a href="${escapeHtml(href)}" target="_blank" rel="noreferrer">${label}</a>`;
  });
  source = source.replace(/\u0000CODE(\d+)\u0000/g, (_m, index) => codes[Number(index)]);
  return source;
}

function renderTable(rows) {
  const header = rows[0].map((cell) => `<th>${inline(cell)}</th>`).join('');
  const body = rows
    .slice(1)
    .map((row) => `<tr>${row.map((cell) => `<td>${inline(cell)}</td>`).join('')}</tr>`)
    .join('');
  return `<table><thead><tr>${header}</tr></thead><tbody>${body}</tbody></table>`;
}

function splitTableRow(line) {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());
}

function renderMarkdown(markdown) {
  const lines = String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) {
      index += 1;
      continue;
    }
    const fence = line.match(/^\s*```([\w+-]*)\s*$/);
    if (fence) {
      const language = fence[1] || '';
      const code = [];
      index += 1;
      while (index < lines.length && !/^\s*```/.test(lines[index])) {
        code.push(lines[index]);
        index += 1;
      }
      index += 1;
      out.push(
        `<pre><code${language ? ` class="language-${escapeHtml(language)}"` : ''}>${escapeHtml(code.join('\n'))}</code></pre>`,
      );
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (heading) {
      const level = heading[1].length;
      out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
      index += 1;
      continue;
    }
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      out.push('<hr/>');
      index += 1;
      continue;
    }
    if (/^\s*\|/.test(line) && index + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[index + 1])) {
      const rows = [splitTableRow(line)];
      index += 2;
      while (index < lines.length && /^\s*\|/.test(lines[index])) {
        rows.push(splitTableRow(lines[index]));
        index += 1;
      }
      out.push(renderTable(rows));
      continue;
    }
    if (/^\s*>/.test(line)) {
      const quote = [];
      while (index < lines.length && /^\s*>/.test(lines[index])) {
        quote.push(lines[index].replace(/^\s*>\s?/, ''));
        index += 1;
      }
      out.push(`<blockquote>${quote.map((row) => `<p>${inline(row)}</p>`).join('')}</blockquote>`);
      continue;
    }
    if (/^\s*([-*+]|\d+\.)\s+/.test(line)) {
      const ordered = /^\s*\d+\./.test(line);
      const items = [];
      while (index < lines.length && /^\s*([-*+]|\d+\.)\s+/.test(lines[index])) {
        const match = lines[index].match(/^\s*([-*+]|\d+\.)\s+(.*)$/);
        items.push(`<li>${inline(match[2])}</li>`);
        index += 1;
      }
      out.push(`<${ordered ? 'ol' : 'ul'}>${items.join('')}</${ordered ? 'ol' : 'ul'}>`);
      continue;
    }
    const paragraph = [];
    while (index < lines.length) {
      const current = lines[index];
      if (
        !current.trim() ||
        /^\s*(#{1,6})\s+/.test(current) ||
        /^\s*```/.test(current) ||
        /^\s*>/.test(current) ||
        /^\s*([-*+]|\d+\.)\s+/.test(current) ||
        /^\s*\|/.test(current) ||
        /^\s*([-*_])\1{2,}\s*$/.test(current)
      ) {
        break;
      }
      paragraph.push(current.trim());
      index += 1;
    }
    if (paragraph.length > 0) out.push(`<p>${inline(paragraph.join(' '))}</p>`);
    else index += 1;
  }
  return out.join('\n');
}

const files = fs
  .readdirSync(DOC_DIR)
  .filter((name) => name.endsWith('.md') && name !== '技术文档.html')
  .sort((left, right) => {
    if (left === 'README.md') return -1;
    if (right === 'README.md') return 1;
    return left.localeCompare(right, 'zh-CN', { numeric: true });
  });

const docs = files.map((file) => {
  const markdown = fs.readFileSync(path.join(DOC_DIR, file), 'utf8').replace(/^\uFEFF/, '');
  const titleMatch = markdown.match(/^\s*#\s+(.+)$/m);
  const number = (file.match(/^(\d{2})/) ?? [])[1] ?? '00';
  const rawTitle = titleMatch ? titleMatch[1].trim() : file.replace(/\.md$/, '');
  const title = rawTitle.replace(/^\d{2}\s*[·.\-—]\s*/, '').trim() || rawTitle;
  const body = markdown.replace(/^\s*#\s+.+(?:\n|$)/, '');
  return {
    id: `doc-${number}`,
    file,
    number,
    title,
    html: renderMarkdown(body),
  };
});

const generatedAt = new Date().toLocaleString('zh-CN', { hour12: false });
const nav = docs
  .map(
    (doc) =>
      `<a href="#${doc.id}" data-title="${escapeHtml(doc.title)}"><span>${escapeHtml(doc.number)}</span>${escapeHtml(doc.title)}</a>`,
  )
  .join('');

const sections = docs
  .map(
    (doc) => `<section class="doc" id="${doc.id}">
<header class="doc-head"><span>${escapeHtml(doc.number)}</span><div><h1>${escapeHtml(doc.title)}</h1><small>${escapeHtml(doc.file)}</small></div></header>
${doc.html}
</section>`,
  )
  .join('\n');

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>ATLAS 技术文档 · v${VERSION}</title>
<style>
:root{--ink:#0b1f3a;--soft:#435166;--muted:#7b879a;--line:#e4e9f1;--bg:#f4f7fb;--panel:#fff;--accent:#0a84ff;--navy:#0b2a5a;--ok:#0f8a5f}
*{box-sizing:border-box}html{scroll-behavior:smooth}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.78 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
.layout{display:grid;grid-template-columns:286px minmax(0,1fr);min-height:100vh}
aside{position:sticky;top:0;height:100vh;overflow:auto;padding:24px 18px;background:rgba(255,255,255,.86);backdrop-filter:blur(20px);border-right:1px solid var(--line)}
.brand{display:flex;gap:11px;align-items:center;margin-bottom:18px;padding:0 6px}.brand-logo{width:40px;height:40px;border-radius:11px;box-shadow:0 7px 18px rgba(11,42,90,.16)}.brand-fallback{width:40px;height:40px;border-radius:11px;background:var(--navy);color:#fff;display:grid;place-items:center;font-weight:800}.brand strong{display:block;font-size:15px;letter-spacing:.04em}.brand span{display:block;font-size:10.5px;color:var(--muted);letter-spacing:.1em;margin-top:2px}
.search{width:100%;height:36px;border:1px solid var(--line);border-radius:10px;background:#f8fafc;padding:0 11px;color:var(--ink);outline:0;font:inherit;font-size:12.5px;margin-bottom:14px}.search:focus{border-color:color-mix(in srgb,var(--accent) 55%,var(--line));box-shadow:0 0 0 3px rgba(10,132,255,.09)}
aside nav{display:grid;gap:2px}aside a{display:flex;gap:9px;padding:7px 9px;border-radius:8px;color:var(--soft);text-decoration:none;font-size:12.5px;line-height:1.45}aside a span{color:var(--muted);font-variant-numeric:tabular-nums;flex:0 0 20px;font-size:10.5px;padding-top:2px}aside a:hover,aside a.active{background:rgba(10,132,255,.08);color:var(--accent)}
main{max-width:1040px;margin:0 auto;padding:44px 50px 100px;min-width:0}
.cover{background:linear-gradient(145deg,#0b2a5a 0%,#0b1f3a 55%,#071427 100%);color:#fff;border-radius:22px;padding:34px 36px;margin-bottom:28px;box-shadow:0 28px 70px -30px rgba(11,31,58,.55);position:relative;overflow:hidden}.cover::after{content:"ATLAS";position:absolute;right:-12px;bottom:-34px;font-size:150px;font-weight:800;letter-spacing:-.05em;color:rgba(255,255,255,.045);line-height:1;pointer-events:none}.cover-top{display:flex;align-items:center;gap:16px;margin-bottom:34px}.cover-logo{width:58px;height:58px;border-radius:15px;background:#fff;padding:5px;object-fit:contain}.cover h1{font-size:38px;line-height:1.18;letter-spacing:-.03em;margin:0}.cover .sub{color:rgba(255,255,255,.62);font-size:13.5px;margin:8px 0 0;letter-spacing:.05em}.cover-meta{display:flex;gap:22px;flex-wrap:wrap;color:rgba(255,255,255,.58);font-size:11.5px;position:relative;z-index:1}.cover-meta b{display:block;color:#fff;font-size:17px;font-weight:600;margin-top:2px}
.doc{background:var(--panel);border:1px solid var(--line);border-radius:18px;padding:36px 40px;margin-bottom:22px;box-shadow:0 18px 45px -36px rgba(11,31,58,.35);scroll-margin-top:18px}
.doc-head{display:flex;gap:14px;align-items:flex-start;border-bottom:1px solid var(--line);padding-bottom:14px;margin-bottom:20px}.doc-head>span{flex:0 0 34px;font:700 15px var(--font-mono);color:var(--accent);padding-top:5px}.doc-head h1{font-size:25px;line-height:1.3;letter-spacing:-.02em;margin:0}.doc-head small{color:var(--muted);font-size:10.5px;letter-spacing:.04em}
h2{font-size:19px;margin:30px 0 10px;padding-top:16px;border-top:1px solid var(--line)}h3{font-size:15.5px;margin:22px 0 8px}h4{font-size:14px;margin:18px 0 6px}p{margin:9px 0}a{color:var(--accent)}ul,ol{margin:9px 0;padding-left:24px}li{margin:4px 0}
code{font-family:"SFMono-Regular",Consolas,"Liberation Mono",monospace;font-size:.87em;background:#f2f5f9;border:1px solid #e6ebf3;border-radius:5px;padding:1px 5px;word-break:break-word}
pre{background:#0b1220;color:#e7edf7;border-radius:12px;padding:16px 18px;overflow:auto;font-size:12px;line-height:1.65}pre code{background:none;border:0;padding:0;color:inherit;font-size:inherit}
table{width:100%;border-collapse:collapse;margin:14px 0;font-size:12.8px;display:block;overflow-x:auto}th,td{border:1px solid var(--line);padding:8px 10px;text-align:left;vertical-align:top;min-width:90px}th{background:#f8fafc;color:var(--ink);font-weight:600}tr:nth-child(even) td{background:#fcfdff}
blockquote{margin:12px 0;padding:10px 14px;border-left:3px solid var(--accent);background:rgba(10,132,255,.045);color:var(--soft);border-radius:0 8px 8px 0}blockquote p{margin:4px 0}hr{border:0;border-top:1px solid var(--line);margin:24px 0}.doc-image{max-width:100%;border-radius:10px;border:1px solid var(--line);margin:10px 0}
footer{color:var(--muted);font-size:11px;text-align:center;padding:20px 0 60px;line-height:1.8}.to-top{position:fixed;right:22px;bottom:22px;width:36px;height:36px;border-radius:50%;border:1px solid var(--line);background:var(--panel);color:var(--soft);display:grid;place-items:center;text-decoration:none;box-shadow:0 8px 22px rgba(11,31,58,.12);font-size:15px}
@media(max-width:980px){.layout{display:block}aside{position:relative;height:auto;border-right:0;border-bottom:1px solid var(--line);max-height:45vh}main{padding:24px 16px 60px}.doc{padding:24px 20px}.cover{padding:26px 22px}.cover h1{font-size:30px}.cover::after{font-size:110px}}
@media print{body{background:#fff}.layout{display:block}aside,.search,.to-top{display:none}main{max-width:none;padding:0}.cover{border-radius:0;box-shadow:none;page-break-after:always}.doc{border:0;border-radius:0;box-shadow:none;padding:0 0 26px;margin:0;page-break-before:always}.doc:first-of-type{page-break-before:auto}.doc-head{page-break-after:avoid}pre,table,blockquote{page-break-inside:avoid}}
</style>
</head>
<body>
<div class="layout">
<aside>
  <div class="brand">${logoTag}<div><strong>ATLAS</strong><span>TECHNICAL DOCS · v${VERSION}</span></div></div>
  <input class="search" id="search" type="search" placeholder="搜索文档标题…" aria-label="搜索文档标题"/>
  <nav id="nav">${nav}</nav>
</aside>
<main>
  <section class="cover">
    <div class="cover-top">${LOGO_B64 ? `<img class="cover-logo" src="data:image/png;base64,${LOGO_B64}" alt="ATLAS"/>` : ''}<div><h1>ATLAS 技术文档</h1><p class="sub">记录所见，构建所知。</p></div></div>
    <div class="cover-meta">
      <div>版本<b>v${VERSION}</b></div>
      <div>文档数量<b>${docs.length} 篇</b></div>
      <div>生成时间<b>${escapeHtml(generatedAt)}</b></div>
      <div>产品定位<b>本地优先 AI 学习笔记</b></div>
    </div>
  </section>
  ${sections}
  <footer>ATLAS · 技术文档 v${VERSION}<br/>本页由 <code>scripts/build-tech-docs.mjs</code> 从 Markdown 自动生成；内容以 <code>09-技术文档/*.md</code> 为准。<br/>© 2026 ATLAS contributors · MIT License</footer>
</main>
</div>
<a class="to-top" href="#" aria-label="回到顶部">↑</a>
<script>
const search = document.getElementById('search');
const links = [...document.querySelectorAll('#nav a')];
search?.addEventListener('input', () => {
  const query = search.value.trim().toLowerCase();
  for (const link of links) {
    const matched = !query || link.dataset.title.toLowerCase().includes(query) || link.textContent.toLowerCase().includes(query);
    link.style.display = matched ? '' : 'none';
  }
});
const observer = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    for (const link of links) link.classList.toggle('active', link.getAttribute('href') === '#' + entry.target.id);
  }
}, { rootMargin: '-20% 0px -70% 0px' });
for (const section of document.querySelectorAll('section.doc')) observer.observe(section);
</script>
</body>
</html>
`;

fs.writeFileSync(OUT_FILE, html, 'utf8');
console.log(`[docs] 生成 ${OUT_FILE}`);
console.log(`[docs] ${docs.length} 篇，${(Buffer.byteLength(html) / 1024).toFixed(1)} KB`);
