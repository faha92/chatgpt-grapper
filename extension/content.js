/* Content script on chatgpt.com. Answers the popup and the keyboard shortcut, reads
   conversations with the page's own session, and saves the export as a download. */
(function () {
  'use strict';
  if (globalThis.__gptxContentLoaded) return;
  globalThis.__gptxContentLoaded = true;

  const G = globalThis.GPTX;
  const DEFAULTS = self.GPTX_DEFAULTS;
  const FORMATS = ['md', 'html', 'pdf'];
  const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
  const PAUSE_BETWEEN_CONVERSATIONS_MS = 350;
  const DOWNLOAD_LANES = 4;
  const MAX_PAGE_IMAGES = 80;
  const MIN_IMAGE_SIDE = 64;    // smaller pictures on the page are icons and avatars
  const MIN_IMAGE_BYTES = 2048; // for page images that have not loaded yet, so have no size

  let running = null; // { text, ratio } while an export runs

  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const errorText = err => (err && err.message) || String(err);
  const plural = (n, word, many) => `${n} ${n === 1 ? word : many || `${word}s`}`;

  // Stored settings, overridden by what the popup currently shows.
  async function loadOptions(overrides) {
    let stored = {};
    try { stored = await chrome.storage.sync.get(DEFAULTS); } catch (e) { /* use the defaults */ }
    const opts = Object.assign({}, DEFAULTS, stored, overrides || {});
    if (!FORMATS.includes(opts.format)) opts.format = 'md';
    if (!opts.includeUser && !opts.includeAssistant) opts.includeUser = opts.includeAssistant = true;
    return opts;
  }

  function currentConversationId() {
    const m = /\/c\/([0-9a-z-]{10,})/i.exec(location.pathname);
    return m ? m[1] : null;
  }

  function currentProjectId() {
    const m = /\/g\/(g-p-[0-9a-f]+)/i.exec(location.pathname);
    return m ? m[1] : null;
  }

  function pageTitle() {
    return String(document.title || '')
      .replace(/^ChatGPT\s*[-–—|]\s*/i, '')
      .replace(/\s*[-–—|]\s*ChatGPT$/i, '')
      .trim();
  }

  // Conversation links shown on the page: the sidebar, or a project's list of chats.
  function pageConversationLinks() {
    const found = new Map();
    for (const a of document.querySelectorAll('a[href*="/c/"]')) {
      const m = /\/c\/([0-9a-z-]{10,})/i.exec(a.getAttribute('href') || '');
      if (!m || found.has(m[1])) continue;
      const title = String(a.innerText || a.textContent || '').split('\n').map(s => s.trim()).filter(Boolean)[0];
      found.set(m[1], { id: m[1], title: title || 'Untitled' });
    }
    return [...found.values()];
  }

  // ---------------------------------------------------------------- messages

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || typeof message.type !== 'string' || !message.type.startsWith('gptx:')) return false;
    if (!['gptx:context', 'gptx:list', 'gptx:project', 'gptx:markdown', 'gptx:export'].includes(message.type)) return false;
    handle(message).then(sendResponse, err => sendResponse({ ok: false, error: errorText(err) }));
    return true;
  });

  async function handle(message) {
    switch (message.type) {
      case 'gptx:context':
        return {
          ok: true,
          conversationId: currentConversationId(),
          projectId: currentProjectId(),
          title: pageTitle(),
          links: pageConversationLinks(),
          running: running ? running.text : null,
          ratio: running ? running.ratio : null
        };

      case 'gptx:list': {
        const result = await G.api.listConversations(message.offset || 0, message.limit || 50);
        return Object.assign({ ok: true }, result);
      }

      case 'gptx:project': {
        const items = await G.api.listProjectConversations(message.projectId);
        return { ok: true, items: items || [] };
      }

      case 'gptx:markdown': {
        const id = message.id === 'current' ? currentConversationId() : message.id;
        if (!id) throw new Error('Open a conversation first.');
        const opts = await loadOptions(message.options);
        const model = G.convert.filterModel(await loadModel(id, opts), opts);
        const markdown = G.convert.renderMarkdown(model, Object.assign({}, opts, { assetMode: 'none' }));
        return { ok: true, markdown, title: model.title };
      }

      case 'gptx:export': {
        if (running) throw new Error('An export is already running in this tab.');
        const ids = (message.ids === 'current' ? [currentConversationId()] : message.ids || []).filter(Boolean);
        if (!ids.length) {
          showToast('Open a conversation first.', 'error');
          throw new Error('Open a conversation first.');
        }
        running = { text: 'Starting…', ratio: 0 };
        runExport(ids, message.options); // progress is reported separately
        return { ok: true, started: true };
      }

      default:
        return { ok: false, error: 'Unknown request.' };
    }
  }

  // ---------------------------------------------------------------- reading

  function hasCanvasHints(conv) {
    for (const node of Object.values((conv && conv.mapping) || {})) {
      const msg = node && node.message;
      if (!msg) continue;
      if (/canmore/.test(msg.recipient || '') || /canmore/.test((msg.author && msg.author.name) || '')) return true;
      if (msg.metadata && msg.metadata.canvas) return true;
    }
    return false;
  }

  async function loadModel(id, opts) {
    const conv = await G.api.getConversation(id);
    const model = G.convert.buildModel(conv, opts);
    if (!model.id) model.id = id;
    if (model.canvases.length || hasCanvasHints(conv)) G.convert.mergeTextdocs(model, await G.api.getTextdocs(id));
    return model;
  }

  async function pool(items, size, worker) {
    let next = 0;
    const lanes = Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const item = items[next++];
        try { await worker(item); } catch (e) { /* one bad file must not stop the rest */ }
      }
    });
    await Promise.all(lanes);
  }

  const isImage = got => Boolean(got && got.bytes && got.bytes.length && /^image\//.test(got.mime || ''));
  const toDataUrl = got => `data:${got.mime || 'image/png'};base64,${G.api.bytesToBase64(got.bytes)}`;

  // Compares image addresses without their query (?purpose=fullsize and the like).
  function urlKey(url) {
    try {
      const u = new URL(url, location.href);
      return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin + u.pathname : u.href;
    } catch (e) {
      return String(url);
    }
  }

  // A copy of a picture the page has drawn, for when its address cannot be fetched.
  function canvasCopy(el) {
    return new Promise(resolve => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = el.naturalWidth;
        canvas.height = el.naturalHeight;
        canvas.getContext('2d').drawImage(el, 0, 0);
        canvas.toBlob(async blob => {
          if (!blob) return resolve(null);
          resolve({ bytes: new Uint8Array(await blob.arrayBuffer()), mime: 'image/png' });
        }, 'image/png');
      } catch (e) {
        resolve(null); // a picture from another site, which the browser will not hand over
      }
    });
  }

  // Last resort for an uploaded or generated image of the open conversation: the copy the
  // page already shows.
  async function imageFromPage(model, image) {
    const candidates = [];
    for (const el of document.querySelectorAll('img')) {
      const src = el.currentSrc || el.src || '';
      if (src && image.fileId && src.includes(image.fileId)) candidates.push(src);
    }
    if (!candidates.length && image.messageId) {
      const scope = document.querySelector(`[data-message-id="${CSS.escape(image.messageId)}"]`);
      if (scope) {
        const shown = [...scope.querySelectorAll('img')].filter(el => el.naturalWidth > MIN_IMAGE_SIDE).map(el => el.currentSrc || el.src);
        const siblings = model.images.filter(i => i.messageId === image.messageId);
        const src = shown[siblings.indexOf(image)];
        if (src) candidates.push(src);
      }
    }
    for (const src of candidates) {
      const got = await G.api.fetchBinary(src);
      if (isImage(got)) return Object.assign(got, { name: null });
    }
    return null;
  }

  // Pictures from cards and image groups live on images.openai.com: the small copy ChatGPT
  // shows first, the full size if that fails. Uploaded and generated images go through
  // ChatGPT's file API, then the page.
  async function fetchImage(model, image, conversationId, isOpen) {
    if (image.kind === 'web') {
      for (const url of image.urls || []) {
        const got = await G.api.fetchBinary(url);
        if (isImage(got)) return Object.assign(got, { name: null });
      }
      return null;
    }
    let got = image.fileId ? await G.api.downloadFile(image.fileId, conversationId) : null;
    if (!got && isOpen) got = await imageFromPage(model, image);
    return got;
  }

  // The console script's way in: every picture the open page shows. Only those the
  // conversation data did not already bring in are kept, compared by address and by bytes.
  async function pageImages(model) {
    const knownUrls = new Set();
    const knownBytes = new Set();
    for (const image of model.images) {
      for (const url of image.urls || []) knownUrls.add(urlKey(url));
      if (image.bytes) knownBytes.add(G.crc32(image.bytes));
    }
    const root = document.querySelector('main') || document.body || document.documentElement;
    const found = [];
    const seen = new Set();
    for (const el of root.querySelectorAll('img')) {
      if (found.length >= MAX_PAGE_IMAGES) break;
      const src = el.currentSrc || el.src || '';
      if (!src || seen.has(src) || knownUrls.has(urlKey(src))) continue;
      seen.add(src);
      const loaded = el.complete && el.naturalWidth > 0;
      const width = loaded ? el.naturalWidth : Number(el.getAttribute('width')) || 0;
      const height = loaded ? el.naturalHeight : Number(el.getAttribute('height')) || 0;
      if ((width && width <= MIN_IMAGE_SIDE) || (height && height <= MIN_IMAGE_SIDE)) continue;
      let got = null;
      try { got = await G.api.fetchBinary(src); } catch (e) { got = null; }
      if (!isImage(got) && loaded) got = await canvasCopy(el);
      if (!isImage(got)) continue;
      if (!width && got.bytes.length < MIN_IMAGE_BYTES) continue;
      const crc = G.crc32(got.bytes);
      if (knownBytes.has(crc)) continue;
      knownBytes.add(crc);
      found.push({ bytes: got.bytes, mime: got.mime, title: String(el.alt || '').trim() || null });
    }
    return found;
  }

  function store(item, got, assetMode, image) {
    item.bytes = got.bytes;
    item.mime = got.mime || item.mime || null;
    if (!item.name && got.name) item.name = got.name;
    if (assetMode === 'inline' && image) item.dataUrl = toDataUrl(item);
  }

  // assetMode "files": images and attached files become separate files (Markdown ZIP).
  // assetMode "inline": images are embedded in the page; attached files are only named.
  async function downloadAssets(model, opts, conversationId, assetMode, report) {
    const jobs = model.images.map(item => ({ kind: 'image', item }));
    if (opts.includeAttachments && assetMode === 'files') {
      for (const item of model.attachments) jobs.push({ kind: 'file', item });
    } else {
      for (const item of model.attachments) item.skipped = true;
    }
    const isOpen = conversationId === currentConversationId();
    // Pictures on the page belong to neither side, so they come only with the whole chat.
    const scanPage = isOpen && !model.only;
    const steps = jobs.length + (scanPage ? 1 : 0);
    if (!steps) return;
    let done = 0;
    const tick = () => report(`Downloading images and files ${done}/${jobs.length}…`, 0.05 + 0.9 * (done / steps));
    if (jobs.length) tick();
    await pool(jobs, DOWNLOAD_LANES, async job => {
      const item = job.item;
      try {
        let got = job.kind === 'image'
          ? await fetchImage(model, item, conversationId, isOpen)
          : await G.api.downloadFile(item.fileId, conversationId);
        if (got && job.kind === 'file' && got.bytes.length > MAX_ATTACHMENT_BYTES) {
          item.skipped = true;
          got = null;
        }
        if (got) store(item, got, assetMode, job.kind === 'image');
        else if (!item.skipped) item.failed = true;
      } finally {
        done += 1;
        tick();
      }
    });
    if (scanPage) {
      report('Looking for more images on the page…', 0.05 + 0.9 * (done / steps));
      let found = [];
      try { found = await pageImages(model); } catch (e) { /* an extra; the export goes on without it */ }
      if (found.length) {
        G.convert.addPageImages(model, found.map(got => Object.assign(got, { dataUrl: assetMode === 'inline' ? toDataUrl(got) : null })));
      }
    }
  }

  // Progress for conversation n of total, as a share of the whole export.
  function reporter(n, total) {
    const prefix = total > 1 ? `${n}/${total} · ` : '';
    return (text, share) => progress(prefix + text, ((n - 1) + Math.max(0, Math.min(1, share))) / total);
  }

  async function prepare(id, opts, assetMode, n, total) {
    const report = reporter(n, total);
    report('Reading the conversation…', 0.02);
    const model = G.convert.filterModel(await loadModel(id, opts), opts);
    await downloadAssets(model, opts, id, assetMode, report);
    G.convert.assignPaths(model);
    report('Writing…', 1);
    return model;
  }

  // Reads every conversation; in a batch one failure is noted and the rest go on.
  async function prepareAll(ids, opts, assetMode) {
    const entries = [];
    for (let i = 0; i < ids.length; i++) {
      try {
        entries.push({ id: ids[i], model: await prepare(ids[i], opts, assetMode, i + 1, ids.length) });
      } catch (err) {
        if (ids.length === 1) throw err;
        entries.push({ id: ids[i], error: errorText(err) });
      }
      if (i < ids.length - 1) await sleep(PAUSE_BETWEEN_CONVERSATIONS_MS);
    }
    if (!entries.some(e => e.model)) throw new Error(entries[0] ? entries[0].error : 'Nothing was exported.');
    return entries;
  }

  // ---------------------------------------------------------------- writing

  function uniqueName(name, taken) {
    let candidate = name;
    for (let n = 2; taken.has(candidate); n++) candidate = `${name}-${n}`;
    taken.add(candidate);
    return candidate;
  }

  function addMarkdownFolder(zip, base, model, opts, exportedAt) {
    const when = model.updated || model.created || exportedAt;
    const render = Object.assign({}, opts, { assetMode: 'files', exportedAt });
    zip.add(`${base}/conversation.md`, G.convert.renderMarkdown(model, render), when);
    if (opts.includeHtml) zip.add(`${base}/conversation.html`, G.convert.renderHtml(model, render), when);
    for (const image of model.images) if (image.bytes && image.path) zip.add(`${base}/${image.path}`, image.bytes, when);
    for (const att of model.attachments) if (att.bytes && att.path) zip.add(`${base}/${att.path}`, att.bytes, when);
    for (const canvas of model.canvases) if (canvas.path) zip.add(`${base}/${canvas.path}`, canvas.content || '', when);
  }

  function missingNote(models) {
    const images = models.reduce((n, m) => n + m.images.filter(i => i.failed).length, 0);
    const files = models.reduce((n, m) => n + m.attachments.filter(a => a.failed).length, 0);
    const parts = [];
    if (images) parts.push(plural(images, 'image'));
    if (files) parts.push(plural(files, 'attached file'));
    return parts.length ? `\n${parts.join(' and ')} could not be downloaded.` : '';
  }

  function summary(entries) {
    const models = entries.filter(e => e.model).map(e => e.model);
    const failed = entries.length - models.length;
    if (entries.length > 1) return `${plural(models.length, 'conversation')}${failed ? ` (${failed} failed)` : ''}${missingNote(models)}`;
    const m = models[0];
    return `${plural(m.turns.length, 'turn')}, ${plural(m.images.filter(i => i.path || i.dataUrl).length, 'image')}, ${plural(m.canvases.length, 'canvas', 'canvases')}${missingNote(models)}`;
  }

  async function runExport(ids, overrides) {
    try {
      const opts = await loadOptions(overrides);
      const exportedAt = new Date();
      const render = Object.assign({}, opts, { exportedAt });
      const batch = ids.length > 1;
      const batchName = `chatgpt-export-${G.convert.formatDate(exportedAt).replace(' ', '-').replace(':', '')}`;

      if (opts.format === 'pdf') {
        const entries = await prepareAll(ids, opts, 'inline');
        const models = entries.filter(e => e.model).map(e => e.model);
        progress('Opening the print view…', 1);
        const html = G.convert.renderPrintHtml(models, render);
        const reply = await chrome.runtime.sendMessage({ type: 'gptx:print', html, title: batch ? batchName : G.convert.folderName(models[0]) });
        if (!reply || !reply.ok) throw new Error((reply && reply.error) || 'Could not open the print view.');
        finish(`Opened the print view in a new tab.\nChoose "Save as PDF" in the print dialog.\n${summary(entries)}`);
        return;
      }

      if (opts.format === 'html' && !batch) {
        const [entry] = await prepareAll(ids, opts, 'inline');
        const name = `${G.convert.folderName(entry.model)}.html`;
        saveBlob(new Blob([G.convert.renderHtml(entry.model, Object.assign({}, render, { assetMode: 'inline' }))], { type: 'text/html;charset=utf-8' }), name);
        finish(`Saved ${name}\n${summary([entry])}`);
        return;
      }

      // A ZIP: Markdown folders, or (several conversations as) HTML files.
      const html = opts.format === 'html';
      const entries = await prepareAll(ids, opts, html ? 'inline' : 'files');
      const zip = new G.ZipWriter();
      const root = batch ? batchName : null;
      const taken = new Set();
      for (const entry of entries) {
        if (!entry.model) continue;
        const name = uniqueName(G.convert.folderName(entry.model), taken);
        if (html) {
          entry.file = `${name}.html`;
          zip.add(`${root}/${entry.file}`, G.convert.renderHtml(entry.model, Object.assign({}, render, { assetMode: 'inline' })), entry.model.updated || exportedAt);
        } else {
          entry.folder = name;
          entry.file = `${name}/conversation.md`;
          addMarkdownFolder(zip, root ? `${root}/${name}` : name, entry.model, opts, exportedAt);
        }
      }
      if (batch) zip.add(`${root}/README.md`, G.convert.renderIndex(entries, render), exportedAt);

      progress('Packing the ZIP…', 1);
      const name = `${batch ? root : entries[0].folder}.zip`;
      saveBlob(zip.toBlob(), name);
      finish(`Saved ${name}\n${summary(entries)}`);
    } catch (err) {
      fail(err);
    } finally {
      running = null;
    }
  }

  function saveBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.documentElement.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  // ---------------------------------------------------------------- progress

  function notify(payload) {
    try {
      const sent = chrome.runtime.sendMessage(Object.assign({ type: 'gptx:progress' }, payload));
      if (sent && typeof sent.catch === 'function') sent.catch(() => {});
    } catch (e) { /* the popup is closed */ }
  }

  // ratio: 0 to 1 for the whole export, or null while the length is unknown.
  function progress(text, ratio) {
    const share = typeof ratio === 'number' ? Math.max(0, Math.min(1, ratio)) : null;
    if (running) { running.text = text; running.ratio = share; }
    showToast(text, 'busy', share);
    notify({ text, ratio: share });
  }

  function finish(text) {
    showToast(text, 'done');
    notify({ text, done: true });
  }

  function fail(err) {
    const text = errorText(err);
    showToast(text, 'error');
    notify({ text, done: true, error: true });
  }

  let toastHost = null;
  let toastTimer = null;

  function showToast(text, kind, ratio) {
    if (!toastHost) {
      toastHost = document.createElement('div');
      toastHost.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;';
      const shadow = toastHost.attachShadow({ mode: 'open' });
      shadow.innerHTML = `<style>
        .box{font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#111827;color:#f9fafb;
             padding:10px 14px;border-radius:10px;box-shadow:0 8px 24px rgba(0,0,0,.25);width:320px;max-width:calc(100vw - 32px);box-sizing:border-box}
        .box.done{background:#065f46}.box.error{background:#7f1d1d}
        .head{display:flex;gap:10px;align-items:flex-start}
        .dot{width:8px;height:8px;border-radius:50%;background:#f59e0b;margin-top:6px;flex:none;animation:pulse 1s infinite alternate}
        .done .dot{background:#6ee7b7;animation:none}.error .dot{background:#fca5a5;animation:none}
        .text{white-space:pre-wrap;word-break:break-word;flex:1}
        .pct{font-variant-numeric:tabular-nums;color:#d1d5db;flex:none}
        .bar{height:5px;margin-top:9px;border-radius:3px;background:rgba(255,255,255,.16);overflow:hidden}
        .fill{height:100%;width:0;background:#f59e0b;border-radius:3px;transition:width .25s ease}
        .bar.indeterminate .fill{width:35%;animation:slide 1.1s ease-in-out infinite}
        .box:not(.busy) .bar,.box:not(.busy) .pct{display:none}
        @keyframes pulse{from{opacity:.35}to{opacity:1}}
        @keyframes slide{from{transform:translateX(-100%)}to{transform:translateX(300%)}}
      </style><div class="box"><div class="head"><span class="dot"></span><span class="text"></span><span class="pct"></span></div>` +
        '<div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="100"><div class="fill"></div></div></div>';
      document.documentElement.appendChild(toastHost);
    }
    const box = toastHost.shadowRoot.querySelector('.box');
    box.className = `box ${kind}`;
    box.querySelector('.text').textContent = `ChatGPT Grabber\n${text}`;
    const known = typeof ratio === 'number';
    const percent = known ? Math.round(ratio * 100) : null;
    const bar = box.querySelector('.bar');
    bar.classList.toggle('indeterminate', !known);
    if (known) bar.setAttribute('aria-valuenow', String(percent));
    else bar.removeAttribute('aria-valuenow');
    box.querySelector('.fill').style.width = known ? `${percent}%` : '';
    box.querySelector('.pct').textContent = known ? `${percent}%` : '';
    toastHost.style.display = 'block';
    clearTimeout(toastTimer);
    if (kind !== 'busy') toastTimer = setTimeout(() => { toastHost.style.display = 'none'; }, kind === 'error' ? 10000 : 7000);
  }
})();
