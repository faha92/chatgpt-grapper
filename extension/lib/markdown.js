/* A small Markdown → HTML renderer for the HTML export. It covers what ChatGPT writes:
   headings, paragraphs, lists, block quotes, fenced code, tables, rules, links, images,
   bold, italics, strikethrough and inline code. Any raw HTML is escaped, never run. */
(function (root) {
  'use strict';
  const GPTX = root.GPTX = root.GPTX || {};

  function escapeHtml(text) {
    return String(text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function safeUrl(url) {
    const value = String(url || '').trim();
    if (/^(https?:|mailto:|#)/i.test(value)) return value;
    if (/^data:image\/(png|jpe?g|gif|webp|avif);base64,/i.test(value)) return value;
    if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return null; // javascript:, file: and the like
    return value; // a relative path inside the export
  }

  // ---------------------------------------------------------------- inline

  // (<url with spaces>) or (url, allowing one level of balanced brackets) and an optional "title"
  const TARGET = String.raw`\(\s*(?:<([^>\n]*)>|([^\s()]+(?:\([^\s()]*\)[^\s()]*)*))(?:\s+"([^"]*)")?\s*\)`;
  const IMAGE = new RegExp(String.raw`!\[([^\]\n]*)\]` + TARGET, 'g');
  const LINK = new RegExp(String.raw`\[((?:[^\[\]\n]|\[[^\]\n]*\])+)\]` + TARGET, 'g');
  const BARE_URL = /(^|[\s(])(https?:\/\/[^\s<>"]*[^\s<>".,;:!?)\]'])/g;

  function emphasis(s) {
    return s
      .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^\w])__(?=\S)([\s\S]*?\S)__(?!\w)/g, '$1<strong>$2</strong>')
      .replace(/(^|[^*\w])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?![*\w])/g, '$1<em>$2</em>')
      .replace(/(^|[^\w])_(?=[^\s_])([^_\n]*?[^\s_])_(?!\w)/g, '$1<em>$2</em>')
      .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '<del>$1</del>');
  }

  function restore(s, slots) {
    return s.replace(/\u0000(\d+)\u0000/g, (_, n) => restore(slots[Number(n)], slots));
  }

  function renderInline(text) {
    const slots = [];
    const keep = html => `\u0000${slots.push(html) - 1}\u0000`;
    let s = String(text || '').replace(/\u0000/g, '');

    // Code spans first, so nothing inside them is touched.
    s = s.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (_, ticks, code) =>
      keep(`<code>${escapeHtml(code.replace(/^ ([\s\S]*) $/, '$1'))}</code>`));

    // A backslash before punctuation stands for the plain character ("1\\." is "1.").
    s = s.replace(/\\([!-\/:-@[-`{-~])/g, (_, ch) => keep(escapeHtml(ch)));

    s = s.replace(IMAGE, (whole, alt, angled, plain, title) => {
      const url = safeUrl(angled !== undefined ? angled : plain);
      if (url === null) return whole;
      return keep(`<img src="${escapeHtml(url)}" alt="${escapeHtml(alt)}"${title ? ` title="${escapeHtml(title)}"` : ''} loading="lazy">`);
    });

    s = s.replace(LINK, (whole, label, angled, plain, title) => {
      const url = safeUrl(angled !== undefined ? angled : plain);
      if (url === null) return whole;
      return keep(`<a href="${escapeHtml(url)}"${title ? ` title="${escapeHtml(title)}"` : ''} target="_blank" rel="noopener noreferrer">${emphasis(escapeHtml(label))}</a>`);
    });

    s = s.replace(BARE_URL, (_, lead, url) =>
      `${lead}${keep(`<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(url)}</a>`)}`);

    s = emphasis(escapeHtml(s))
      .replace(/&lt;br\s*\/?&gt;/gi, '<br>') // ChatGPT puts <br> in table cells
      .replace(/\n/g, '<br>\n');
    return restore(s, slots);
  }

  // ---------------------------------------------------------------- blocks

  const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`~]*)[^`]*$/;
  const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
  const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
  const QUOTE = /^ {0,3}>/;
  const LIST_ITEM = /^([ \t]*)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/;

  const isBlank = line => /^\s*$/.test(line);
  const isListItem = line => LIST_ITEM.test(line) && !RULE.test(line);
  const startsBlock = line => FENCE_OPEN.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line);
  const dedent = (line, n) => line.replace(new RegExp(`^[ \\t]{0,${n}}`), '');

  function closesFence(line, fence) {
    const ch = fence[0] === '`' ? '`' : '~';
    return new RegExp(`^ {0,3}${ch}{${fence.length},}[ \\t]*$`).test(line);
  }

  function splitRow(line) {
    let s = line.trim();
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
    const cells = [];
    let cell = '';
    let inCode = false;
    for (let k = 0; k < s.length; k++) {
      const ch = s[k];
      if (ch === '\\' && s[k + 1] === '|') { cell += '|'; k += 1; continue; }
      if (ch === '`') inCode = !inCode;
      if (ch === '|' && !inCode) { cells.push(cell.trim()); cell = ''; continue; }
      cell += ch;
    }
    cells.push(cell.trim());
    return cells;
  }

  const isSeparatorRow = line => /\|/.test(line) && /-/.test(line) && splitRow(line).every(cell => /^:?-+:?$/.test(cell));

  function isTableStart(lines, i) {
    return i + 1 < lines.length && /\|/.test(lines[i]) && isSeparatorRow(lines[i + 1]) &&
      splitRow(lines[i]).length === splitRow(lines[i + 1]).length;
  }

  function renderTable(lines, start, out) {
    const header = splitRow(lines[start]);
    const align = splitRow(lines[start + 1]).map(cell =>
      cell.startsWith(':') && cell.endsWith(':') ? 'center' : cell.endsWith(':') ? 'right' : cell.startsWith(':') ? 'left' : '');
    const cellHtml = (tag, text, k) =>
      `<${tag}${align[k] ? ` style="text-align:${align[k]}"` : ''}>${renderInline(text || '')}</${tag}>`;
    let html = `<table><thead><tr>${header.map((cell, k) => cellHtml('th', cell, k)).join('')}</tr></thead><tbody>`;
    let i = start + 2;
    while (i < lines.length && /\|/.test(lines[i]) && !isBlank(lines[i])) {
      const row = splitRow(lines[i]);
      html += `<tr>${header.map((_, k) => cellHtml('td', row[k], k)).join('')}</tr>`;
      i += 1;
    }
    out.push(`${html}</tbody></table>`);
    return i;
  }

  function renderList(lines, start, out) {
    const items = [];
    let current = null;
    let fence = null;
    let i = start;
    while (i < lines.length) {
      const line = lines[i];
      if (fence) {
        const text = dedent(line, current.contentIndent);
        current.body.push(text);
        if (closesFence(text, fence)) fence = null;
        i += 1;
        continue;
      }
      const m = LIST_ITEM.exec(line);
      if (m && !RULE.test(line)) {
        const indent = m[1].replace(/\t/g, '    ').length;
        current = { indent, ordered: /\d/.test(m[2]), start: parseInt(m[2], 10) || 1, body: [m[3]], contentIndent: indent + m[2].length + 1, children: [] };
        items.push(current);
        const f = FENCE_OPEN.exec(m[3]);
        if (f) fence = f[1];
        i += 1;
        continue;
      }
      if (isBlank(line)) {
        const next = lines[i + 1];
        if (next !== undefined && (isListItem(next) || /^[ \t]{2,}\S/.test(next))) {
          current.body.push('');
          i += 1;
          continue;
        }
        break;
      }
      if (/^[ \t]+\S/.test(line) || (!startsBlock(line) && !isTableStart(lines, i))) {
        const text = dedent(line, current.contentIndent);
        current.body.push(text);
        const f = FENCE_OPEN.exec(text);
        if (f) fence = f[1];
        i += 1;
        continue;
      }
      break;
    }
    out.push(listHtml(nest(items)));
    return i;
  }

  function nest(items) {
    const top = { indent: -1, children: [] };
    const stack = [top];
    for (const item of items) {
      while (stack.length > 1 && stack[stack.length - 1].indent >= item.indent) stack.pop();
      stack[stack.length - 1].children.push(item);
      stack.push(item);
    }
    return top.children;
  }

  function listHtml(items) {
    let html = '';
    let k = 0;
    while (k < items.length) {
      const ordered = items[k].ordered;
      const group = [];
      while (k < items.length && items[k].ordered === ordered) group.push(items[k++]);
      const tag = ordered ? 'ol' : 'ul';
      const startAttr = ordered && group[0].start !== 1 ? ` start="${group[0].start}"` : '';
      html += `<${tag}${startAttr}>`;
      for (const item of group) {
        const body = item.body.slice();
        while (body.length && isBlank(body[body.length - 1])) body.pop();
        const loose = body.some(isBlank) || body.some(line => FENCE_OPEN.test(line));
        let inner = loose ? render(body.join('\n')) : renderInline(body.join('\n'));
        inner = inner.replace(/^(<p>)?\[([ xX])\][ \t]+/, (_, p, mark) =>
          `${p || ''}<input type="checkbox" disabled${mark === ' ' ? '' : ' checked'}> `);
        if (item.children.length) inner += listHtml(item.children);
        html += `<li>${inner}</li>`;
      }
      html += `</${tag}>`;
    }
    return html;
  }

  function render(markdown) {
    const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    let paragraph = [];
    const flush = () => {
      if (paragraph.length) out.push(`<p>${renderInline(paragraph.join('\n'))}</p>`);
      paragraph = [];
    };
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      let m = FENCE_OPEN.exec(line);
      if (m) {
        flush();
        const fence = m[1];
        const lang = m[2];
        const body = [];
        i += 1;
        while (i < lines.length && !closesFence(lines[i], fence)) { body.push(lines[i]); i += 1; }
        i += 1;
        out.push(`<pre><code${lang ? ` class="language-${escapeHtml(lang)}"` : ''}>${escapeHtml(body.join('\n'))}</code></pre>`);
        continue;
      }
      if (isBlank(line)) { flush(); i += 1; continue; }
      m = HEADING.exec(line);
      if (m) {
        flush();
        out.push(`<h${m[1].length}>${renderInline(m[2] || '')}</h${m[1].length}>`);
        i += 1;
        continue;
      }
      if (RULE.test(line)) { flush(); out.push('<hr>'); i += 1; continue; }
      if (QUOTE.test(line)) {
        flush();
        const inner = [];
        while (i < lines.length && QUOTE.test(lines[i])) { inner.push(lines[i].replace(/^ {0,3}> ?/, '')); i += 1; }
        out.push(`<blockquote>${render(inner.join('\n'))}</blockquote>`);
        continue;
      }
      if (isTableStart(lines, i)) { flush(); i = renderTable(lines, i, out); continue; }
      if (isListItem(line)) { flush(); i = renderList(lines, i, out); continue; }
      paragraph.push(line.trim());
      i += 1;
    }
    flush();
    return out.join('\n');
  }

  GPTX.escapeHtml = escapeHtml;
  GPTX.renderInline = renderInline;
  GPTX.markdownToHtml = render;
  if (typeof module !== 'undefined' && module.exports) module.exports = GPTX;
})(typeof globalThis !== 'undefined' ? globalThis : this);
