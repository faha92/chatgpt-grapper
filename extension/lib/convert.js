/* Turns a ChatGPT conversation (the JSON from /backend-api/conversation/<id>) into a
   neutral model, and the model into Markdown or HTML. Uses no browser APIs, so the
   same code runs in the extension and in the Node tests. */
(function (root) {
  'use strict';
  const GPTX = root.GPTX = root.GPTX || {};

  const DEFAULT_OPTIONS = {
    userLabel: 'User',
    assistantLabel: 'ChatGPT',
    includeUser: true,
    includeAssistant: true,
    includeThoughts: false,
    includeToolCalls: false,
    inlineCanvas: true,
    includeHtml: false
  };

  const PAGE_LABEL = 'Images shown in ChatGPT';

  function withDefaults(extra) {
    const opts = Object.assign({}, DEFAULT_OPTIONS, extra || {});
    if (!String(opts.userLabel || '').trim()) opts.userLabel = DEFAULT_OPTIONS.userLabel;
    opts.userLabel = String(opts.userLabel).trim();
    if (opts.includeUser === false && opts.includeAssistant === false) opts.includeUser = opts.includeAssistant = true;
    return opts;
  }

  // ---------------------------------------------------------------- helpers

  function toDate(value) {
    if (value === null || value === undefined || value === '') return null;
    const d = typeof value === 'number' ? new Date(value < 1e12 ? value * 1000 : value) : new Date(value);
    return isNaN(d.getTime()) ? null : d;
  }

  const pad = n => String(n).padStart(2, '0');

  function formatDate(d, withTime) {
    if (!d) return '';
    const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    return withTime === false ? day : `${day} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function formatBytes(n) {
    if (typeof n !== 'number' || !isFinite(n)) return '';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
    return `${(n / 1024 / 1024).toFixed(1)} MB`;
  }

  function tryJson(text) {
    if (typeof text !== 'string') return null;
    const t = text.trim();
    if (!(t.startsWith('{') || t.startsWith('['))) return null;
    try { return JSON.parse(t); } catch (e) { return null; }
  }

  function hostOf(url) {
    try { return new URL(url).hostname.replace(/^www\./, ''); } catch (e) { return ''; }
  }

  // A readable file name that works on macOS, Windows and in a ZIP. Keeps letters like æ, ø, å.
  function safeName(text, fallback, max) {
    const limit = max || 80;
    let s = String(text || '').normalize('NFC')
      .replace(/[\u0000-\u001F\u007F]/g, ' ')
      .replace(/[/\\:*?"<>|]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^\.+/, '');
    if (s.length > limit) s = s.slice(0, limit);
    s = s.replace(/[. ]+$/, '');
    return s || (fallback === undefined ? 'untitled' : fallback);
  }

  // A repo-friendly name: lowercase ASCII and hyphens (Danish ae/oe/aa for the three letters).
  const TRANSLITERATION = { 'æ': 'ae', 'ø': 'oe', 'å': 'aa', 'ä': 'ae', 'ö': 'oe', 'ü': 'ue', 'ß': 'ss' };
  function slugify(text, fallback, max) {
    const limit = max || 60;
    let s = String(text || '').toLowerCase()
      .replace(/[æøåäöüß]/g, ch => TRANSLITERATION[ch])
      .normalize('NFKD').replace(/[\u0300-\u036F]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (s.length > limit) s = s.slice(0, limit).replace(/-+$/, '');
    return s || fallback || 'untitled';
  }

  // "2026-12-10-landing-page-mockup": sorts by date and needs no quoting in a shell.
  function folderName(model) {
    const date = formatDate(model.created || model.updated || new Date(), false);
    return `${date}-${slugify(model.title, 'conversation')}`;
  }

  function uniqueIn(taken, path) {
    let candidate = path;
    if (taken.has(candidate)) {
      const slash = path.lastIndexOf('/');
      const dir = path.slice(0, slash + 1);
      const file = path.slice(slash + 1);
      const dot = file.lastIndexOf('.');
      const base = dot > 0 ? file.slice(0, dot) : file;
      const ext = dot > 0 ? file.slice(dot) : '';
      for (let n = 2; taken.has(candidate); n++) candidate = `${dir}${base}-${n}${ext}`;
    }
    taken.add(candidate);
    return candidate;
  }

  const quote = text => String(text).split('\n').map(line => (line ? `> ${line}` : '>')).join('\n');

  // Wraps code in a fence longer than any run of backticks inside it.
  function fenced(code, lang) {
    const text = String(code || '').replace(/\n+$/, '');
    const longest = (text.match(/`+/g) || []).reduce((max, run) => Math.max(max, run.length), 0);
    const fence = '`'.repeat(Math.max(3, longest + 1));
    return `${fence}${lang || ''}\n${text}\n${fence}`;
  }

  // Link targets survive spaces and brackets when wrapped in <...>.
  const linkTarget = path => (/[\s()<>]/.test(path) ? `<${String(path).replace(/>/g, '%3E')}>` : path);
  const linkLabel = text => String(text).replace(/([[\]\\])/g, '\\$1');
  const encodePath = path => path.split('/').map(encodeURIComponent).join('/');
  const possessive = name => (/s$/i.test(name) ? `${name}'` : `${name}'s`);

  // Runs fn on the parts of a Markdown text that are not fenced code.
  function outsideCode(markdown, fn) {
    const out = [];
    let chunk = [];
    let fence = null;
    const flush = () => { if (chunk.length) out.push(fn(chunk.join('\n'))); chunk = []; };
    for (const line of String(markdown).split('\n')) {
      const f = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (fence) {
        out.push(line);
        if (f && f[1][0] === fence[0] && f[1].length >= fence.length && !f[2].trim()) fence = null;
        continue;
      }
      if (f) { flush(); fence = f[1]; out.push(line); continue; }
      chunk.push(line);
    }
    flush();
    return out.join('\n');
  }

  // Moves Markdown headings down so they sit under the "## User" / "## ChatGPT" headings.
  // Lines inside fenced code are left alone: "# comment" in Python is not a heading.
  function demoteHeadings(markdown, by) {
    if (!by) return markdown;
    return outsideCode(markdown, text => text.replace(/^( {0,3})(#{1,6})(?=[ \t]|$)/gm,
      (_, space, hashes) => space + '#'.repeat(Math.min(6, hashes.length + by))));
  }

  // ------------------------------------------------------- reading messages

  function latestLeaf(mapping) {
    let best = null;
    let bestTime = -Infinity;
    for (const id of Object.keys(mapping)) {
      const node = mapping[id];
      if (!node || (node.children && node.children.length)) continue;
      const time = (node.message && Number(node.message.create_time)) || 0;
      if (time >= bestTime) { best = id; bestTime = time; }
    }
    return best;
  }

  // The branch the user last looked at: from current_node up to the root.
  function activeBranch(conv) {
    const mapping = (conv && conv.mapping) || {};
    let id = conv && conv.current_node;
    if (!id || !mapping[id]) id = latestLeaf(mapping);
    const nodes = [];
    const seen = new Set();
    while (id && mapping[id] && !seen.has(id)) {
      seen.add(id);
      nodes.unshift(mapping[id]);
      id = mapping[id].parent;
    }
    return nodes;
  }

  function partsText(content) {
    if (!content) return '';
    if (Array.isArray(content.parts)) {
      return content.parts
        .map(part => {
          if (typeof part === 'string') return part;
          if (part && part.content_type === 'audio_transcription' && typeof part.text === 'string') return part.text;
          return '';
        })
        .filter(text => text.trim())
        .join('\n\n');
    }
    return typeof content.text === 'string' ? content.text : '';
  }

  const codeLanguage = lang => (lang && lang !== 'unknown' ? String(lang) : '');

  // Every uploaded, generated or plotted image a message points at, wherever ChatGPT keeps
  // the pointer: content parts, code-interpreter output, tool metadata. Audio and video are
  // left out. (The console script searched the whole message the same way.)
  const POINTER = /^(?:sediment|file-service):\/\/(file[-_][\w-]+)$/;

  function findImagePointers(msg) {
    const found = new Map();
    const visit = (value, key, parent, depth) => {
      if (depth > 14 || value === null || value === undefined) return;
      if (typeof value === 'string') {
        const m = POINTER.exec(value);
        if (!m || found.has(m[1])) return;
        if (/audio|video/i.test(key || '') || (parent && /audio|video/i.test(String(parent.content_type || '')))) return;
        found.set(m[1], { pointer: value, fileId: m[1], part: parent && parent.asset_pointer === value ? parent : null });
        return;
      }
      if (Array.isArray(value)) { for (const item of value) visit(item, key, parent, depth + 1); return; }
      if (typeof value === 'object') for (const k of Object.keys(value)) visit(value[k], k, value, depth + 1);
    };
    visit(msg.content, 'content', null, 0);
    visit(msg.metadata, 'metadata', null, 0);
    return [...found.values()];
  }

  // ------------------------------------------------------------ citations and markers

  // ChatGPT writes markers in private-use characters: START name SEP field SEP field END.
  const START = '\uE200';
  const SEP = '\uE202';
  const END = '\uE201';
  const MARKER_SOURCE = `${START}([^${END}${SEP}]*)${SEP}([^${END}]*)${END}`;
  const PRIVATE_USE = /[\uE000-\uF8FF]/g;
  const HAS_PRIVATE_USE = /[\uE000-\uF8FF]/;
  const OLD_CITATION = /【\d+(?::\d+)?†[^】]{0,80}】/g;

  // ChatGPT keeps a plain-text form (usually a Markdown link) for the citation markers it
  // lists in content_references. Entity markers are left for later, where the name is kept.
  function applyReferences(text, references) {
    let s = String(text || '');
    if (!Array.isArray(references)) return s;
    const markers = references
      .filter(ref => ref && typeof ref.matched_text === 'string' && ref.matched_text &&
        !ref.matched_text.startsWith(`${START}entity${SEP}`) &&
        !ref.matched_text.startsWith(`${START}image_group${SEP}`) &&
        !(Array.isArray(ref.images) && ref.images.length) &&
        (HAS_PRIVATE_USE.test(ref.matched_text) || /^【[^】]*†[^】]*】$/.test(ref.matched_text)))
      .sort((a, b) => b.matched_text.length - a.matched_text.length);
    for (const ref of markers) s = s.split(ref.matched_text).join(typeof ref.alt === 'string' ? ref.alt : '');
    return s;
  }

  function finalClean(text) {
    return String(text).replace(new RegExp(MARKER_SOURCE, 'g'), '').replace(PRIVATE_USE, '').replace(OLD_CITATION, '');
  }

  function entityName(payload, ui) {
    let value = null;
    try { value = JSON.parse(payload); } catch (e) { /* fall back to a plain match */ }
    if (Array.isArray(value)) {
      if (typeof value[1] === 'string') return value[1];
      const bound = ui && typeof value[0] === 'string' && ui.bindings[value[0]];
      if (bound && typeof bound.title === 'string') return bound.title;
      const first = value.find(v => typeof v === 'string');
      if (first) return first;
    }
    const match = /"(?:[^"\\]|\\.)*"\s*,\s*"((?:[^"\\]|\\.)*)"/.exec(payload);
    return match ? match[1] : '';
  }

  // ------------------------------------------------ rich answers (cards, image groups)

  // Newer answers are written as a UI description (<row>, <AsyncImage>, <Entity> ...). Beside
  // it ChatGPT keeps the same answer as Markdown (model_dil_v2.fallbackMarkdown). Its markers
  // point at the sources, products and images indexed here. Images are on images.openai.com.
  const productRef = action => (action && action.payload && action.payload.extraParams && action.payload.extraParams.productRef) || null;

  function uiIndex(dil) {
    const ui = { citations: new Map(), imagesByRef: new Map(), imagesByQuery: new Map(), bindings: {}, all: [] };
    const byKey = new Map();
    const web = (thumbnail, full, title, page) => {
      const key = thumbnail || full;
      if (typeof key !== 'string' || !/^https?:/.test(key)) return null;
      if (!byKey.has(key)) {
        const item = { thumbnail: thumbnail || null, full: full || null, title: title || '', page: page || null };
        byKey.set(key, item);
        ui.all.push(item);
      }
      return byKey.get(key);
    };
    const add = (map, key, item) => {
      if (!map.has(key)) map.set(key, []);
      if (!map.get(key).includes(item)) map.get(key).push(item);
    };
    ui.web = web;
    ui.add = add;
    const genui = dil && dil.appData && dil.appData.opGenui;
    if (!genui) return ui;
    ui.bindings = genui.modelDataBindings || {};
    for (const result of Object.values(genui.componentResults || {})) {
      const state = (result && result.state) || {};
      if (typeof state.refid === 'string' && typeof state.url === 'string') {
        ui.citations.set(state.refid, { url: state.url, label: state.source_label || state.domain || hostOf(state.url) || 'source' });
      }
      if (typeof state.image_url === 'string') web(state.image_url, null, state.title, state.url);
      if (!Array.isArray(state.images)) continue;
      const groupRef = productRef(state.default_on_click_action);
      for (const image of state.images) {
        if (!image) continue;
        const item = web(image.thumbnail_url, image.content_url, image.title, image.url);
        if (!item) continue;
        const ref = productRef(image.default_on_click_action) || groupRef;
        if (ref) add(ui.imagesByRef, ref, item);
        if (image.image_search_query) add(ui.imagesByQuery, image.image_search_query, item);
      }
    }
    return ui;
  }

  function citationLinks(ids, ui) {
    if (!ui) return '';
    const links = [];
    for (const id of ids) {
      const found = ui.citations.get(String(id).trim());
      if (found && !links.some(link => link.url === found.url)) links.push(found);
    }
    return links.length ? ` (${links.map(link => `[${linkLabel(link.label)}](${linkTarget(link.url)})`).join(', ')})` : '';
  }

  function groupImages(spec, ui) {
    if (!spec || !ui) return [];
    const per = Math.max(1, Math.min(12, Number(spec.num_per_query) || 1));
    const out = [];
    const take = list => { for (const item of (list || []).slice(0, per)) if (!out.includes(item)) out.push(item); };
    for (const ref of [].concat(spec.entity_refs || [])) take(ui.imagesByRef.get(ref));
    for (const query of [].concat(spec.query || [])) take(ui.imagesByQuery.get(query));
    return out;
  }

  // Older answers keep image groups in content_references (images with content_url and
  // thumbnail_url). Their markers become image_group markers that point at those images;
  // images without a marker in the text are still listed in ui.all.
  function referenceImages(text, references, ui) {
    let s = String(text || '');
    if (!ui || !Array.isArray(references)) return s;
    references.forEach((ref, k) => {
      if (!ref || !Array.isArray(ref.images) || !ref.images.length) return;
      const key = `content-reference-${k}`;
      for (const image of ref.images) {
        const item = image && ui.web(image.thumbnail_url, image.content_url, image.title, image.url);
        if (item) ui.add(ui.imagesByRef, key, item);
      }
      const items = ui.imagesByRef.get(key);
      if (!items || typeof ref.matched_text !== 'string' || !ref.matched_text) return;
      const marker = `${START}image_group${SEP}${JSON.stringify({ entity_refs: [key], num_per_query: items.length })}${END}`;
      s = s.split(ref.matched_text).join(marker);
    });
    return s;
  }

  // Splits ChatGPT text into text and image segments and turns its markers into Markdown:
  // entity becomes the name, url a link, cite links to the sources, image_group images.
  function richSegments(source, ui) {
    const segments = [];
    const marker = new RegExp(MARKER_SOURCE, 'g');
    let text = '';
    let last = 0;
    let m;
    while ((m = marker.exec(source))) {
      text += source.slice(last, m.index);
      last = marker.lastIndex;
      const name = m[1];
      const fields = m[2].split(SEP);
      let replacement = '';
      if (name === 'entity') {
        replacement = entityName(m[2], ui);
      } else if (name === 'url' && fields.length >= 2) {
        replacement = `[${linkLabel(fields[0])}](${linkTarget(fields[fields.length - 1])})`;
      } else if (name === 'cite' || name === 'filecite') {
        replacement = citationLinks(fields, ui);
      } else if (name === 'image_group') {
        const images = groupImages(tryJson(m[2]), ui);
        if (images.length) {
          segments.push({ type: 'text', text });
          segments.push({ type: 'images', images });
          text = '';
        }
      }
      // Other markers (widgets this exporter does not know) are left out. A marker that
      // leaves nothing, or adds its own leading space, takes the space before it along.
      if (replacement.startsWith(' ') || (!replacement && /^[\s.,;:!?)]?$/.test(source.charAt(last)))) {
        text = text.replace(/[ \t]+$/, '');
      }
      text += replacement;
    }
    text += source.slice(last);
    segments.push({ type: 'text', text });
    return segments.map(seg => (seg.type === 'text' ? { type: 'text', text: finalClean(seg.text) } : seg));
  }

  // Plain text with the markers cleaned; for reasoning and other places without images.
  function cleanText(text, references) {
    return richSegments(applyReferences(text, references), null).map(seg => seg.text || '').join('');
  }

  // If an answer has no Markdown copy, strip its UI description down to the text.
  const UI_TAG = /<\/?(?:row|col|column|box|stack|grid|AsyncImage|AsyncImageGroup|Entity|Link|Cite|title|text|badge|divider|spacer|button|icon|image)\b[^<>]*\/?>/g;
  function stripUi(text, ui) {
    if (!/<(?:row|box|AsyncImage|Entity)\b/.test(text)) return text;
    const bindings = (ui && ui.bindings) || {};
    const field = (ref, name) => {
      const value = bindings[ref] && bindings[ref][name];
      return typeof value === 'string' ? value : (value && typeof value.uri === 'string' ? value.uri : '');
    };
    return outsideCode(text, chunk => chunk
      .replace(/<Entity\b[^<>]*?\bref="([^"]+)"[^<>]*\/>/g, (_, ref) => field(ref, 'title'))
      .replace(/\{(turn\w+)\.(\w+)\}/g, (_, ref, name) => field(ref, name))
      .replace(/<\/(?:row|col|column|box|stack|grid|title|text)>|<(?:divider|spacer)\b[^<>]*\/?>/g, '\n')
      .replace(UI_TAG, '')
      .replace(/^[ \t]+$/gm, '')
      .replace(/\n{3,}/g, '\n\n'));
  }

  // ------------------------------------------------------------- canvases

  const CANVAS_EXTENSIONS = {
    document: 'md', 'code/html': 'html', 'code/react': 'jsx', 'code/javascript': 'js',
    'code/typescript': 'ts', 'code/python': 'py', 'code/css': 'css', 'code/json': 'json',
    'code/markdown': 'md', 'code/bash': 'sh', 'code/shell': 'sh', 'code/sql': 'sql',
    'code/java': 'java', 'code/kotlin': 'kt', 'code/swift': 'swift', 'code/go': 'go',
    'code/rust': 'rs', 'code/ruby': 'rb', 'code/php': 'php', 'code/c': 'c', 'code/cpp': 'cpp',
    'code/csharp': 'cs', 'code/yaml': 'yml', 'code/xml': 'xml', 'code/vue': 'vue', 'code/svelte': 'svelte'
  };

  const canvasExtension = type => CANVAS_EXTENSIONS[type] || (/^code\//.test(type || '') ? 'txt' : 'md');

  function canvasLanguage(type) {
    if (!type || type === 'document') return 'markdown';
    const m = /^code\/(.+)$/.exec(type);
    if (!m) return '';
    return m[1] === 'react' ? 'jsx' : m[1];
  }

  // ChatGPT edits canvases with Python regular expressions; translate the common bits.
  function pythonRegex(pattern, multiple) {
    let source = String(pattern);
    let flags = 's' + (multiple ? 'g' : '');
    const inline = /^\(\?([aiLmsux]+)\)/.exec(source);
    if (inline) {
      source = source.slice(inline[0].length);
      if (inline[1].includes('i')) flags += 'i';
      if (inline[1].includes('m')) flags += 'm';
    }
    source = source
      .replace(/\(\?P<(\w+)>/g, '(?<$1>')
      .replace(/\(\?P=(\w+)\)/g, '\\k<$1>')
      .replace(/\\A/g, '^')
      .replace(/\\Z/g, '$');
    return new RegExp(source, flags);
  }

  const FULL_REWRITE = /^(\(\?s\))?\^?\.\*\$?$/;

  function applyCanvasUpdates(canvas, updates) {
    if (!Array.isArray(updates) || !updates.length) { canvas.incomplete = true; return; }
    for (const update of updates) {
      if (!update || typeof update.replacement !== 'string') { canvas.incomplete = true; continue; }
      const pattern = typeof update.pattern === 'string' ? update.pattern : '.*';
      if (FULL_REWRITE.test(pattern)) {
        canvas.content = update.replacement;
        canvas.incomplete = false; // a full rewrite makes any earlier gap irrelevant
        continue;
      }
      let re;
      try { re = pythonRegex(pattern, Boolean(update.multiple)); } catch (e) { canvas.incomplete = true; continue; }
      if (!re.test(canvas.content)) { canvas.incomplete = true; continue; }
      re.lastIndex = 0;
      canvas.content = canvas.content.replace(re, () => update.replacement); // "$" in the text stays literal
    }
    canvas.updates += 1;
  }

  function newCanvas(model, fields) {
    const canvas = Object.assign({
      index: model.canvases.length + 1, docId: null, title: '', type: 'document', content: '',
      updates: 0, version: null, incomplete: false, source: 'replay', path: null
    }, fields || {});
    if (!canvas.title) canvas.title = `Canvas ${canvas.index}`;
    model.canvases.push(canvas);
    return canvas;
  }

  // ------------------------------------------------------------- the model

  function newImage(model, fields) {
    const image = Object.assign({
      index: model.images.length + 1, kind: 'uploaded', pointer: null, fileId: null, url: null, urls: [],
      title: null, page: null, prompt: null, name: null, messageId: null, width: null, height: null,
      path: null, mime: null, bytes: null, dataUrl: null, failed: false
    }, fields);
    model.images.push(image);
    return image;
  }

  function buildModel(conv, extra) {
    const opts = withDefaults(extra);
    const model = {
      id: (conv && (conv.conversation_id || conv.id)) || null,
      title: String((conv && conv.title) || '').trim() || 'Untitled conversation',
      created: toDate(conv && conv.create_time),
      updated: toDate(conv && conv.update_time),
      model: (conv && conv.default_model_slug) || null,
      only: null,
      turns: [],
      images: [],
      attachments: [],
      canvases: []
    };

    const imagesByKey = new Map();
    const canvasesByDoc = new Map();
    let turn = null;
    let lastCanvas = null;
    let createdCanvas = null;   // made by the last create call; its tool reply carries the document id
    let pendingUpdate = null;   // waits for the tool reply that names the document it changed
    let pendingPrompt = null;   // an image prompt, waiting for the image it produced

    function push(speaker, block) {
      if (!turn || turn.speaker !== speaker) {
        turn = { speaker, blocks: [] };
        model.turns.push(turn);
      }
      turn.blocks.push(block);
    }

    function addPointerImages(msg, speaker, kind) {
      const found = findImagePointers(msg);
      for (const item of found) {
        if (imagesByKey.has(item.fileId)) continue;
        const part = item.part || {};
        const meta = part.metadata || {};
        const prompt = (meta.dalle && typeof meta.dalle.prompt === 'string' && meta.dalle.prompt) ||
          (kind === 'generated' ? pendingPrompt : null) || null;
        const image = newImage(model, {
          kind, pointer: item.pointer, fileId: item.fileId, prompt, messageId: msg.id || null,
          width: part.width || null, height: part.height || null
        });
        imagesByKey.set(item.fileId, image);
        push(speaker, { type: 'image', image });
      }
      return found.length;
    }

    function addWebImage(item, msg, speaker) {
      const key = item.thumbnail || item.full;
      let image = imagesByKey.get(key);
      if (!image) {
        image = newImage(model, {
          kind: 'web', url: key, urls: [item.thumbnail, item.full].filter(Boolean),
          title: item.title || null, page: item.page || null, messageId: msg.id || null
        });
        imagesByKey.set(key, image);
      }
      push(speaker, { type: 'image', image });
    }

    function addAttachment(att, msg, speaker) {
      if (!att || !att.id) return;
      const known = imagesByKey.get(att.id);
      if (known) {
        if (!known.name && att.name) known.name = att.name;
        return;
      }
      if (/^image\//i.test(att.mime_type || '')) {
        const image = newImage(model, {
          kind: 'uploaded', pointer: `file-service://${att.id}`, fileId: att.id, name: att.name || null,
          messageId: msg.id || null, width: att.width || null, height: att.height || null
        });
        imagesByKey.set(att.id, image);
        push(speaker, { type: 'image', image });
        return;
      }
      if (model.attachments.some(a => a.fileId === att.id)) return;
      const attachment = {
        index: model.attachments.length + 1, fileId: att.id, name: att.name || att.id,
        mime: att.mime_type || null, size: typeof att.size === 'number' ? att.size : null,
        messageId: msg.id || null, path: null, bytes: null, failed: false, skipped: false
      };
      model.attachments.push(attachment);
      push(speaker, { type: 'attachment', attachment });
    }

    function noteCanvas(canvas, action) {
      const last = turn && turn.speaker === 'assistant' ? turn.blocks[turn.blocks.length - 1] : null;
      if (last && last.type === 'canvas' && last.canvas === canvas) return;
      push('assistant', { type: 'canvas', canvas, action });
    }

    function flushUpdate(target) {
      if (!pendingUpdate) return;
      let canvas = target || (pendingUpdate.docId && canvasesByDoc.get(pendingUpdate.docId)) || lastCanvas;
      if (!canvas) canvas = newCanvas(model, { incomplete: true });
      applyCanvasUpdates(canvas, pendingUpdate.updates);
      noteCanvas(canvas, 'edited');
      lastCanvas = canvas;
      pendingUpdate = null;
    }

    for (const node of activeBranch(conv)) {
      const msg = node && node.message;
      if (!msg || !msg.author) continue;
      const role = msg.author.role;
      const authorName = msg.author.name || '';
      const meta = msg.metadata || {};
      const content = msg.content || {};
      const type = content.content_type;
      const recipient = msg.recipient || 'all';
      if (!model.model && meta.model_slug) model.model = meta.model_slug;

      const canvasReply = role === 'tool' && /canmore/.test(authorName);
      if (pendingUpdate && !canvasReply) flushUpdate(null);
      if (role === 'system') continue;
      if (type === 'user_editable_context' || type === 'model_editable_context') continue;
      const hidden = Boolean(meta.is_visually_hidden_from_conversation);
      const speaker = role === 'user' ? 'user' : 'assistant';

      // The assistant calling a tool: canvas edits, image prompts, code and so on.
      if (role === 'assistant' && recipient !== 'all') {
        const payload = partsText(content);
        if (/canmore\.create_textdoc/.test(recipient)) {
          const json = tryJson(payload);
          const canvas = newCanvas(model, {
            title: (json && (json.name || json.title)) || '',
            type: (json && json.type) || 'document',
            content: json && typeof json.content === 'string' ? json.content : '',
            incomplete: !(json && typeof json.content === 'string')
          });
          lastCanvas = canvas;
          createdCanvas = canvas;
          noteCanvas(canvas, 'created');
        } else if (/canmore\.update_textdoc/.test(recipient)) {
          const json = tryJson(payload);
          pendingUpdate = { updates: json && json.updates, docId: (json && json.textdoc_id) || null };
        } else if (!/canmore/.test(recipient)) {
          const json = tryJson(payload);
          if (json && typeof json.prompt === 'string') {
            pendingPrompt = json.prompt;
          } else if (opts.includeToolCalls && payload.trim()) {
            push('assistant', {
              type: 'code', label: `Tool call: ${recipient}`,
              lang: codeLanguage(content.language) || (recipient === 'python' ? 'python' : ''), text: payload
            });
          }
        }
        continue;
      }

      // Tool replies: canvas document ids, generated images and charts, tool output.
      if (role === 'tool') {
        if (canvasReply) {
          const info = meta.canvas || {};
          const target = (info.textdoc_id && canvasesByDoc.get(info.textdoc_id)) || createdCanvas || null;
          if (target) {
            if (info.textdoc_id && !target.docId) {
              target.docId = info.textdoc_id;
              canvasesByDoc.set(info.textdoc_id, target);
            }
            if (info.textdoc_type) target.type = info.textdoc_type;
            if (info.title && /^Canvas \d+$/.test(target.title)) target.title = info.title;
            if (info.version) target.version = info.version;
          }
          createdCanvas = null;
          flushUpdate(target);
          continue;
        }
        if (addPointerImages(msg, 'assistant', 'generated')) pendingPrompt = null;
        if (opts.includeToolCalls && !hidden) {
          const output = partsText(content);
          if (output.trim()) push('assistant', { type: 'code', label: `Tool output: ${authorName || 'tool'}`, lang: 'text', text: output });
        }
        continue;
      }

      // Hidden messages show no text, but the console script kept their images, and so do we.
      if (hidden) {
        addPointerImages(msg, speaker, role === 'user' ? 'uploaded' : 'generated');
        continue;
      }
      if (type === 'reasoning_recap') continue;
      if (msg.channel === 'analysis' && !opts.includeThoughts) continue;

      if (type === 'thoughts') {
        if (opts.includeThoughts && Array.isArray(content.thoughts)) {
          const text = content.thoughts
            .map(t => [t && t.summary ? `**${String(t.summary).trim()}**` : '', t && t.content ? String(t.content).trim() : '']
              .filter(Boolean).join('\n\n'))
            .filter(Boolean)
            .join('\n\n');
          if (text) push('assistant', { type: 'thoughts', text: cleanText(text) });
        }
        continue;
      }

      if (type === 'code') {
        if (typeof content.text === 'string' && content.text.trim()) {
          push(speaker, { type: 'code', label: null, lang: codeLanguage(content.language), text: content.text });
        }
        continue;
      }

      if (type !== 'text' && type !== 'multimodal_text') continue; // browsing widgets, quotes, errors

      // Rich answers: use ChatGPT's own Markdown copy instead of the UI description.
      const dil = meta.model_dil_v2;
      const refs = meta.content_references;
      const refImages = Array.isArray(refs) && refs.some(ref => ref && Array.isArray(ref.images) && ref.images.length);
      const ui = dil || refImages ? uiIndex(dil) : null;
      const rich = dil && typeof dil.fallbackMarkdown === 'string' && dil.fallbackMarkdown.trim();
      const source = rich ? dil.fallbackMarkdown : stripUi(partsText(content), ui);
      const placed = new Set();
      // A rich answer's markers all have components behind them; its content_references
      // describe the UI text, not the Markdown copy, so they are not applied to it.
      const textRefs = rich ? null : refs;
      for (const seg of richSegments(applyReferences(referenceImages(source, textRefs, ui), textRefs), ui)) {
        if (seg.type === 'images') {
          for (const item of seg.images) { placed.add(item); addWebImage(item, msg, speaker); }
        } else {
          const text = seg.text.replace(/^\s*\n/, '').replace(/\s+$/, '');
          if (text.trim()) push(speaker, { type: 'text', text });
        }
      }
      // Pictures from cards and widgets the Markdown has no place for go after the answer.
      if (ui) for (const item of ui.all) if (!placed.has(item)) addWebImage(item, msg, speaker);
      addPointerImages(msg, speaker, role === 'user' ? 'uploaded' : 'generated');
      if (Array.isArray(meta.attachments)) for (const att of meta.attachments) addAttachment(att, msg, speaker);
    }

    flushUpdate(null);
    return model;
  }

  // Canvas documents fetched from ChatGPT win over the ones replayed from the edits.
  function mergeTextdocs(model, docs) {
    for (const doc of docs || []) {
      if (!doc || typeof doc.id !== 'string' || typeof doc.content !== 'string') continue;
      let canvas = model.canvases.find(c => c.docId === doc.id);
      if (!canvas) canvas = newCanvas(model, { docId: doc.id, title: doc.title || '', type: doc.textdoc_type || 'document' });
      canvas.content = doc.content;
      canvas.incomplete = false;
      canvas.source = 'chatgpt';
      if (doc.title) canvas.title = doc.title;
      if (doc.textdoc_type) canvas.type = doc.textdoc_type;
      if (doc.version) canvas.version = doc.version;
    }
  }

  // Images the ChatGPT page showed that the conversation data did not lead to (the console
  // script's "blob" images). They go last, in their own section.
  function addPageImages(model, items) {
    if (!items || !items.length) return;
    const turn = { speaker: 'page', blocks: [] };
    for (const item of items) {
      const image = newImage(model, {
        kind: 'page', title: item.title || null, bytes: item.bytes || null, mime: item.mime || null,
        dataUrl: item.dataUrl || null
      });
      turn.blocks.push({ type: 'image', image });
    }
    model.turns.push(turn);
  }

  // Keeps only the user's messages or only ChatGPT's replies. With both, the whole chat.
  // Images, files and canvases follow the messages they belong to.
  function filterModel(model, extra) {
    const opts = withDefaults(extra);
    if (opts.includeUser && opts.includeAssistant) return model;
    const speaker = opts.includeUser ? 'user' : 'assistant';
    const turns = model.turns.filter(turn => turn.speaker === speaker);
    const used = type => new Set(turns.flatMap(turn => turn.blocks.filter(b => b.type === type).map(b => b[type])));
    const images = used('image');
    const attachments = used('attachment');
    const canvases = used('canvas');
    const filtered = Object.assign({}, model, {
      only: speaker,
      turns,
      images: model.images.filter(item => images.has(item)),
      attachments: model.attachments.filter(item => attachments.has(item)),
      canvases: speaker === 'assistant' ? model.canvases.slice() : model.canvases.filter(item => canvases.has(item))
    });
    filtered.images.forEach((item, k) => { item.index = k + 1; });
    filtered.attachments.forEach((item, k) => { item.index = k + 1; });
    filtered.canvases.forEach((item, k) => { item.index = k + 1; });
    return filtered;
  }

  // ------------------------------------------------------------- file paths

  const MIME_EXTENSIONS = {
    'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif',
    'image/svg+xml': 'svg', 'image/heic': 'heic', 'image/avif': 'avif', 'application/pdf': 'pdf',
    'text/plain': 'txt', 'text/markdown': 'md', 'text/csv': 'csv', 'application/json': 'json', 'application/zip': 'zip'
  };

  function extensionFor(mime, name) {
    const fromMime = mime && MIME_EXTENSIONS[String(mime).toLowerCase()];
    if (fromMime) return fromMime;
    const fromName = name && /\.([a-z0-9]{1,8})$/i.exec(name);
    return fromName ? fromName[1].toLowerCase() : 'bin';
  }

  const withoutExtension = name => String(name || '').replace(/\.[a-z0-9]{1,8}$/i, '');

  function imageBaseName(image) {
    if (image.name) return slugify(withoutExtension(image.name), '', 40);
    if (image.title) return slugify(image.title, '', 40);
    return image.kind === 'generated' ? 'generated' : image.kind === 'web' ? 'web' : 'image';
  }

  function assignPaths(model) {
    const taken = new Set();
    const digits = Math.max(2, String(model.images.length).length);
    for (const image of model.images) {
      image.path = null;
      if (!image.bytes && !image.dataUrl) continue;
      const number = String(image.index).padStart(digits, '0');
      const base = imageBaseName(image);
      image.path = uniqueIn(taken, `images/${number}${base ? `-${base}` : ''}.${extensionFor(image.mime, image.name)}`);
    }
    for (const att of model.attachments) {
      att.path = null;
      if (!att.bytes) continue;
      const fromName = /\.([a-z0-9]{1,8})$/i.exec(att.name || '');
      const ext = fromName ? fromName[1].toLowerCase() : extensionFor(att.mime, null);
      att.path = uniqueIn(taken, `attachments/${slugify(withoutExtension(att.name), `attachment-${att.index}`, 60)}.${ext}`);
    }
    for (const canvas of model.canvases) {
      canvas.path = uniqueIn(taken, `canvas/${slugify(canvas.title, `canvas-${canvas.index}`, 60)}.${canvasExtension(canvas.type)}`);
    }
  }

  // ------------------------------------------------------------- Markdown

  function imageLabel(image) {
    if (image.kind === 'web' || image.kind === 'page') return image.title || `Image ${image.index}`;
    return `${image.kind === 'generated' ? 'Generated image' : 'Image'} ${image.index}${image.name ? ` (${image.name})` : ''}`;
  }

  function canvasFacts(canvas, mode) {
    const facts = [`type: ${canvas.type || 'document'}`];
    if (canvas.updates) facts.push(`${canvas.updates} edit${canvas.updates === 1 ? '' : 's'} applied`);
    if (mode === 'files' && canvas.path) facts.push(`file: ${canvas.path}`);
    return facts;
  }

  function onlyLine(model, opts) {
    if (model.only === 'user') return `Only ${possessive(opts.userLabel)} messages are included, without ${possessive(opts.assistantLabel)} replies.`;
    if (model.only === 'assistant') return `Only ${possessive(opts.assistantLabel)} replies are included, without ${possessive(opts.userLabel)} messages.`;
    return '';
  }

  function introLine(model, opts, mode) {
    let line = model.only
      ? `Exported from ChatGPT. ${onlyLine(model, opts)}`
      : `Exported from ChatGPT. ${opts.userLabel} wrote the prompts; ${opts.assistantLabel} is the assistant.`;
    if (mode === 'files') {
      const where = [];
      if (model.images.some(i => i.path)) where.push('images in `images/`');
      if (model.canvases.length) where.push('canvas documents in `canvas/`');
      if (model.attachments.some(a => a.path)) where.push('attached files in `attachments/`');
      if (where.length) line += ` Next to this file: ${where.join(', ')}.`;
    } else if (model.images.some(i => i.kind !== 'web') || model.attachments.length) {
      line += ' Uploaded and generated images and attached files are not part of this text.';
    }
    return line;
  }

  function imageMarkdown(image, mode) {
    const lines = [];
    const label = linkLabel(imageLabel(image));
    if (mode === 'files' && image.path) lines.push(`![${label}](${linkTarget(image.path)})`);
    else if (image.kind === 'web' && image.url) lines.push(`![${label}](${linkTarget(image.url)})`);
    else if (mode === 'files') lines.push(`_[${imageLabel(image)} could not be downloaded]_`);
    else lines.push(`_[${imageLabel(image)} is not included in this text]_`);
    if (image.page) lines.push(`_Source: [${linkLabel(hostOf(image.page) || image.page)}](${linkTarget(image.page)})_`);
    if (image.prompt) lines.push(quote(`Prompt: ${image.prompt}`));
    return lines.join('\n\n');
  }

  function attachmentMarkdown(att, mode) {
    const size = att.size ? ` (${formatBytes(att.size)})` : '';
    if (mode === 'files' && att.path) return `**Attachment:** [${linkLabel(att.name)}](${linkTarget(att.path)})${size}`;
    const note = mode === 'files' ? (att.skipped ? ' (not downloaded)' : att.failed ? ' (could not be downloaded)' : '') : '';
    return `**Attachment:** ${att.name}${size}${note}`;
  }

  function canvasMarkdown(canvas, action, opts, mode) {
    const where = [];
    if (mode === 'files' && canvas.path) where.push(`\`${canvas.path}\``);
    if (opts.inlineCanvas || mode !== 'files') where.push('final version at the end of this file');
    return `**Canvas ${action}: ${canvas.title}**${where.length ? ` (${where.join('; ')})` : ''}`;
  }

  function blockMarkdown(block, opts, mode) {
    switch (block.type) {
      case 'text': return demoteHeadings(block.text, 2);
      case 'thoughts': return quote(`**Reasoning summary**\n\n${block.text}`);
      case 'code': return (block.label ? `**${block.label}**\n\n` : '') + fenced(block.text, block.lang);
      case 'image': return imageMarkdown(block.image, mode);
      case 'attachment': return attachmentMarkdown(block.attachment, mode);
      case 'canvas': return canvasMarkdown(block.canvas, block.action, opts, mode);
      default: return '';
    }
  }

  const speakerLabel = (speaker, opts) => (speaker === 'user' ? opts.userLabel : speaker === 'page' ? PAGE_LABEL : opts.assistantLabel);

  // mode "files": images and canvases are files next to the Markdown (the ZIP).
  // mode "none": text only, for the clipboard; canvases are always written out in full.
  function renderMarkdown(model, extra) {
    const opts = withDefaults(extra);
    const mode = opts.assetMode === 'none' ? 'none' : 'files';
    const out = ['---', `title: ${JSON.stringify(model.title)}`, 'source: ChatGPT'];
    if (model.id) out.push(`url: https://chatgpt.com/c/${model.id}`);
    if (model.created) out.push(`created: ${formatDate(model.created)}`);
    if (model.updated) out.push(`updated: ${formatDate(model.updated)}`);
    if (model.model) out.push(`model: ${JSON.stringify(model.model)}`);
    if (model.only) out.push(`messages: ${model.only === 'user' ? 'user only' : 'assistant only'}`);
    out.push(`exported: ${formatDate(opts.exportedAt || new Date())}`, '---', '');
    out.push(`# ${model.title}`, '', quote(introLine(model, opts, mode)), '');

    for (const turn of model.turns) {
      out.push(`## ${speakerLabel(turn.speaker, opts)}`, '');
      if (turn.speaker === 'page') out.push('_Shown on the ChatGPT page, but not linked from the conversation above._', '');
      for (const block of turn.blocks) {
        const md = blockMarkdown(block, opts, mode);
        if (md) out.push(md, '');
      }
    }

    if ((opts.inlineCanvas || mode !== 'files') && model.canvases.length) {
      out.push('## Canvas documents (final versions)', '');
      for (const canvas of model.canvases) {
        out.push(`### ${canvas.title}`, '', `_${canvasFacts(canvas, mode).join(' · ')}_`, '');
        if (canvas.incomplete) out.push(quote('Some edits to this canvas could not be replayed, so it may differ from what ChatGPT shows.'), '');
        out.push(fenced(canvas.content, canvasLanguage(canvas.type)), '');
      }
    }
    return `${out.join('\n').replace(/\s+$/, '')}\n`;
  }

  // ------------------------------------------------------------- HTML

  const HTML_STYLE = [
    'body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;max-width:860px;margin:40px auto;line-height:1.65;padding:0 20px;color:#1f2937;background:#fafafa}',
    'header h1{font-size:1.8rem;margin:0 0 6px;color:#111827}',
    '.meta{color:#6b7280;font-size:.85rem;margin:0 0 24px}',
    '.msg{margin-bottom:24px;padding:20px;border-radius:14px;box-shadow:0 1px 3px rgba(0,0,0,.06)}',
    '.user{background:#e8f0fe;border:1px solid #d2e3fc}',
    '.assistant,.page{background:#fff;border:1px solid #e5e7eb}',
    '.role{font-weight:700;font-size:.8rem;text-transform:uppercase;letter-spacing:.05em;margin-bottom:10px;color:#4b5563}',
    '.content>:first-child{margin-top:0}.content>:last-child{margin-bottom:0}',
    'h2{font-size:1.35rem}h3{font-size:1.15rem}h4,h5,h6{font-size:1rem}',
    'pre{background:#1e293b;color:#f8fafc;padding:14px;border-radius:8px;overflow-x:auto;font-size:.88rem;margin:12px 0}',
    'code{font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;background:rgba(0,0,0,.06);padding:2px 5px;border-radius:4px}',
    'pre code{background:none;padding:0;color:inherit}',
    'img{display:block;max-width:100%;border-radius:10px;margin:16px 0 6px;box-shadow:0 4px 12px rgba(0,0,0,.08)}',
    'figure{margin:16px 0}figcaption{font-size:.85rem;color:#6b7280}figure.img-web img{max-height:420px;object-fit:contain;background:#fff}',
    'blockquote{margin:12px 0;padding:4px 14px;border-left:3px solid #d1d5db;color:#4b5563}',
    'table{border-collapse:collapse;margin:12px 0;font-size:.92rem;display:block;overflow-x:auto}',
    'th,td{border:1px solid #e5e7eb;padding:6px 10px;text-align:left;vertical-align:top}th{background:#f3f4f6}',
    '.tool{font-size:.8rem;font-weight:600;color:#6b7280;margin-top:12px}',
    '.missing{color:#b45309;font-size:.9rem}',
    '.attachment,.canvas-ref{font-size:.92rem}',
    'details{margin:12px 0}summary{cursor:pointer;color:#4b5563}',
    '.thoughts{color:#4b5563;font-size:.92rem}',
    '.canvases{margin-top:40px}',
    '.canvas{background:#fff;border:1px solid #e5e7eb;border-radius:14px;padding:20px;margin-bottom:24px}.canvas h3{margin-top:0}',
    '.preview{width:100%;height:520px;border:1px solid #e5e7eb;border-radius:10px;background:#fff}',
    '.conversation+.conversation{margin-top:64px;padding-top:32px;border-top:2px solid #e5e7eb}',
    'a{color:#2563eb}',
    '@page{margin:14mm}',
    '@media print{body{background:#fff;margin:0;padding:0;max-width:none;font-size:11pt}' +
      '.msg,.canvas{box-shadow:none}pre{white-space:pre-wrap;word-break:break-word}' +
      'figure,img,tr,blockquote{break-inside:avoid}.preview{display:none}a{color:inherit;text-decoration:none}' +
      '.conversation+.conversation{break-before:page;border:0;margin:0;padding:0}}'
  ].join('\n');

  function imageHtml(image, mode) {
    const esc = GPTX.escapeHtml;
    const label = imageLabel(image);
    let src = null;
    if (mode === 'inline') src = image.dataUrl || null;
    else if (image.path) src = encodePath(image.path);
    if (!src && image.kind === 'web') src = image.url; // still viewable online
    const caption = [];
    if (image.kind === 'web' && image.title) caption.push(esc(image.title));
    if (image.page) caption.push(`<a href="${esc(image.page)}" target="_blank" rel="noopener noreferrer">${esc(hostOf(image.page) || image.page)}</a>`);
    if (image.prompt) caption.push(`Prompt: ${esc(image.prompt)}`);
    const joined = caption.join(' · ');
    if (!src) return `<p class="missing">${esc(label)} could not be downloaded.${joined ? `<br>${joined}` : ''}</p>`;
    return `<figure class="img-${image.kind}"><img src="${esc(src)}" alt="${esc(label)}" loading="lazy">${joined ? `<figcaption>${joined}</figcaption>` : ''}</figure>`;
  }

  function blockHtml(block, opts, mode) {
    const esc = GPTX.escapeHtml;
    const md = GPTX.markdownToHtml;
    switch (block.type) {
      case 'text':
        return `<div class="content">${md(demoteHeadings(block.text, 1))}</div>`;
      case 'thoughts':
        return `<details class="thoughts"><summary>Reasoning summary</summary>${md(block.text)}</details>`;
      case 'code':
        return `${block.label ? `<div class="tool">${esc(block.label)}</div>` : ''}${md(fenced(block.text, block.lang))}`;
      case 'image':
        return imageHtml(block.image, mode);
      case 'attachment': {
        const att = block.attachment;
        const size = att.size ? ` (${formatBytes(att.size)})` : '';
        if (mode === 'files' && att.path) return `<p class="attachment">Attachment: <a href="${esc(encodePath(att.path))}">${esc(att.name)}</a>${esc(size)}</p>`;
        return `<p class="attachment">Attachment: ${esc(att.name)}${esc(size)}</p>`;
      }
      case 'canvas':
        return `<p class="canvas-ref">Canvas ${esc(block.action)}: <a href="#${block.canvas.anchor}">${esc(block.canvas.title)}</a></p>`;
      default:
        return '';
    }
  }

  function canvasHtml(canvas, mode) {
    const esc = GPTX.escapeHtml;
    const md = GPTX.markdownToHtml;
    let html = `<article class="canvas" id="${canvas.anchor}"><h3>${esc(canvas.title)}</h3><p class="meta">${esc(canvasFacts(canvas, mode).join(' · '))}</p>`;
    if (canvas.incomplete) html += '<p class="missing">Some edits to this canvas could not be replayed, so it may differ from what ChatGPT shows.</p>';
    if (canvas.type === 'code/html') {
      // A live preview of the mockup. sandbox keeps its scripts away from this page.
      html += `<iframe class="preview" sandbox="allow-scripts" title="${esc(canvas.title)} preview" srcdoc="${esc(canvas.content)}"></iframe>`;
      html += `<details><summary>HTML source</summary>${md(fenced(canvas.content, 'html'))}</details>`;
    } else if (!canvas.type || canvas.type === 'document') {
      html += `<div class="content">${md(canvas.content)}</div>`;
    } else {
      html += md(fenced(canvas.content, canvasLanguage(canvas.type)));
    }
    return `${html}</article>`;
  }

  // One conversation as an <article>. "prefix" keeps anchors unique when several
  // conversations share a page (the PDF export).
  function conversationHtml(model, opts, mode, prefix) {
    const esc = GPTX.escapeHtml;
    model.canvases.forEach(canvas => { canvas.anchor = `${prefix || ''}canvas-${canvas.index}`; });
    const facts = [
      model.model ? `Model: ${model.model}` : '',
      model.created ? `Started ${formatDate(model.created)}` : '',
      `Exported ${formatDate(opts.exportedAt || new Date())}`
    ].filter(Boolean);
    const link = model.id ? ` · <a href="https://chatgpt.com/c/${esc(encodeURIComponent(model.id))}">Open in ChatGPT</a>` : '';
    const only = model.only ? `<br>${esc(onlyLine(model, opts))}` : '';
    let body = `<header><h1>${esc(model.title)}</h1><p class="meta">${esc(facts.join(' · '))}${link}${only}</p></header>`;
    for (const turn of model.turns) {
      const cls = turn.speaker === 'user' ? 'user' : turn.speaker === 'page' ? 'page' : 'assistant';
      body += `<section class="msg ${cls}"><div class="role">${esc(speakerLabel(turn.speaker, opts))}</div>`;
      for (const block of turn.blocks) body += blockHtml(block, opts, mode);
      body += '</section>';
    }
    if (model.canvases.length) {
      body += '<section class="canvases"><h2>Canvas documents (final versions)</h2>';
      for (const canvas of model.canvases) body += canvasHtml(canvas, mode);
      body += '</section>';
    }
    return `<article class="conversation">${body}</article>`;
  }

  function htmlDocument(title, inner) {
    const esc = GPTX.escapeHtml;
    return `<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title><style>\n${HTML_STYLE}\n</style></head><body>${inner}</body></html>\n`;
  }

  // mode "files": images point at files next to the HTML (the Markdown ZIP).
  // mode "inline": images are embedded, so the HTML is one self-contained file.
  function renderHtml(model, extra) {
    const opts = withDefaults(extra);
    const mode = opts.assetMode === 'inline' ? 'inline' : 'files';
    return htmlDocument(model.title, conversationHtml(model, opts, mode, ''));
  }

  // One page with every conversation, images embedded, for printing to PDF.
  function renderPrintHtml(models, extra) {
    const opts = withDefaults(extra);
    const title = models.length === 1 ? models[0].title : `ChatGPT export (${models.length} conversations)`;
    return htmlDocument(title, models.map((model, k) => conversationHtml(model, opts, 'inline', `c${k + 1}-`)).join('\n'));
  }

  // ------------------------------------------------------------- batch index

  function renderIndex(entries, extra) {
    const opts = withDefaults(extra);
    const html = opts.format === 'html';
    const lines = ['# ChatGPT export', '', `Exported ${formatDate(opts.exportedAt || new Date())}.`];
    const only = onlyLine({ only: opts.includeUser && opts.includeAssistant ? null : (opts.includeUser ? 'user' : 'assistant') }, opts);
    if (only) lines.push('', only);
    if (html) {
      lines.push('', 'Each conversation is one HTML file with its images inside.');
    } else {
      lines.push('', 'Each folder holds one conversation:', '', '- `conversation.md`: the conversation as Markdown. Start here.');
      if (opts.includeHtml) lines.push('- `conversation.html`: the same conversation, for reading in a browser.');
      lines.push(
        '- `images/`: uploaded, generated and shown images, linked from the Markdown.',
        '- `canvas/`: the final version of each ChatGPT canvas document.',
        '- `attachments/`: files that were attached to messages.'
      );
    }
    lines.push('', '## Conversations', '');
    for (const entry of entries) {
      if (entry.model) {
        const m = entry.model;
        const facts = [formatDate(m.created, false), `${m.turns.length} turn${m.turns.length === 1 ? '' : 's'}`];
        if (m.images.length) facts.push(`${m.images.length} image${m.images.length === 1 ? '' : 's'}`);
        if (m.canvases.length) facts.push(`${m.canvases.length} canvas${m.canvases.length === 1 ? '' : 'es'}`);
        lines.push(`- [${linkLabel(m.title)}](${linkTarget(entry.file)}) · ${facts.filter(Boolean).join(' · ')}`);
      } else {
        lines.push(`- Conversation \`${entry.id}\` could not be exported: ${entry.error}`);
      }
    }
    return `${lines.join('\n')}\n`;
  }

  GPTX.convert = {
    DEFAULT_OPTIONS,
    buildModel,
    mergeTextdocs,
    addPageImages,
    filterModel,
    assignPaths,
    renderMarkdown,
    renderHtml,
    renderPrintHtml,
    renderIndex,
    folderName,
    activeBranch,
    findImagePointers,
    richSegments,
    referenceImages,
    uiIndex,
    stripUi,
    applyCanvasUpdates,
    cleanText,
    demoteHeadings,
    fenced,
    slugify,
    safeName,
    formatDate,
    toDate,
    extensionFor
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = GPTX;
})(typeof globalThis !== 'undefined' ? globalThis : this);
