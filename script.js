(async () => {
  const match = window.location.pathname.match(/\/c\/([a-zA-Z0-9-]+)/);
  if (!match) return alert("Åbn en specifik samtale først!");
  const convId = match[1];

  const formatText = (raw) => {
    let txt = String(raw)
      .replace(/cite[^]+/g, '')
      .replace(/[^]+/g, '')
      .replace(/[\uE000-\uF8FF]/g, '')
      .replace(/\\n/g, '\n')
      .replace(/\\t/g, '  ')
      .replace(/\\"/g, '"');

    const codeBlocks = [];
    txt = txt.replace(/```([\w-]*)\n([\s\(\S\)]*?)```/g, (_, lang, code) => {
      const escaped = code.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      codeBlocks.push(`<pre><code>${escaped}</code></pre>`);
      return `__CODEBLOCK_${codeBlocks.length - 1}__`;
    });

    txt = txt.replace(/`([^`\n]+)`/g, (_, code) => {
      const escaped = code.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      return `<code>${escaped}</code>`;
    });

    txt = txt.replace(/^### (.*$)/gm, '<h3>$1</h3>');
    txt = txt.replace(/^## (.*$)/gm, '<h2>$1</h2>');
    txt = txt.replace(/^# (.*$)/gm, '<h1>$1</h1>');
    txt = txt.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
    txt = txt.replace(/\*(.+?)\*/g, '<em>$1</em>');
    txt = txt.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank">$1</a>');

    txt = txt.replace(/\n{2,}/g, '</p><p>').replace(/\n/g, '<br>');
    txt = `<p>${txt}</p>`;

    codeBlocks.forEach((block, i) => {
      txt = txt.replace(`__CODEBLOCK_${i}__`, block);
    });

    return txt;
  };

  const urlToBase64 = async (url, headers = {}) => {
    try {
      const res = await fetch(url, url.startsWith('blob:') ? {} : { headers });
      if (!res.ok) return null;
      const blob = await res.blob();
      if (!blob || blob.size === 0) return null;
      return await new Promise(resolve => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(reader.result);
        reader.readAsDataURL(blob);
      });
    } catch (e) { return null; }
  };

  console.log("1/3 Opsamler synlige blob-billeder på siden...");
  const domBlobImages = new Map();
  const imgElements = Array.from(document.querySelectorAll('article img, main img'));
  for (const imgEl of imgElements) {
    if (imgEl.src && imgEl.src.startsWith('blob:') && imgEl.naturalWidth > 64) {
      const turnEl = imgEl.closest('[data-message-id]');
      const msgId = turnEl ? turnEl.getAttribute('data-message-id') : null;
      const b64 = await urlToBase64(imgEl.src);
      if (b64) {
        const key = msgId || `unmatched_${domBlobImages.size}`;
        if (!domBlobImages.has(key)) domBlobImages.set(key, []);
        domBlobImages.get(key).push(b64);
      }
    }
  }

  console.log("2/3 Henter hele samtalen fra API...");
  const session = await fetch('/api/auth/session').then(r => r.json());
  const headers = { 'Authorization': `Bearer ${session.accessToken}` };
  const data = await fetch(`/backend-api/conversation/${convId}`, { headers }).then(r => r.json());

  const fetchImageById = async (rawId) => {
    const cleanId = rawId.replace(/^(file-service:\/\/|sediment:\/\/)/, '');
    const endpoints = [
      `/backend-api/files/${cleanId}/download`,
      `/backend-api/files/download/${cleanId}?conversation_id=${convId}&inline=false`,
      `/backend-api/estuary/content?id=${cleanId}`,
      `/backend-api/images/${cleanId}/download`
    ];

    for (const ep of endpoints) {
      try {
        const res = await fetch(ep, { headers });
        if (!res.ok) continue;
        const contentType = res.headers.get('content-type') || '';

        if (contentType.includes('application/json')) {
          const json = await res.json();
          if (json.download_url) {
            const b64 = await urlToBase64(json.download_url);
            if (b64) return b64;
          }
        } else if (contentType.includes('image/')) {
          const blob = await res.blob();
          if (blob && blob.size > 0) {
            return await new Promise(resolve => {
              const reader = new FileReader();
              reader.onloadend = () => resolve(reader.result);
              reader.readAsDataURL(blob);
            });
          }
        }
      } catch (e) {}
    }
    return null;
  };

  const extractImageIds = (obj, found = new Set()) => {
    if (!obj || typeof obj !== 'object') return found;
    if (typeof obj.asset_pointer === 'string') found.add(obj.asset_pointer);
    if (obj.image_asset_pointer?.asset_pointer) found.add(obj.image_asset_pointer.asset_pointer);

    if (Array.isArray(obj)) {
      for (const item of obj) extractImageIds(item, found);
    } else {
      for (const [key, val] of Object.entries(obj)) {
        if ((key === 'id' || key === 'file_id') && typeof val === 'string' && /^(file-|file_|sediment)/.test(val)) {
          found.add(val);
        } else if (typeof val === 'object') {
          extractImageIds(val, found);
        }
      }
    }
    return found;
  };

  const orderedNodes = [];
  let curr = data.current_node;
  while (curr && data.mapping[curr]) {
    orderedNodes.unshift(data.mapping[curr]);
    curr = data.mapping[curr].parent;
  }

  let htmlBody = `<h1>${data.title || 'ChatGPT Samtale'}</h1>`;
  let imgCount = 0;
  const downloadedIds = new Set();

  console.log("3/3 Bygger HTML og indlejrer alle billeder...");
  for (const node of orderedNodes) {
    const msg = node.message;
    if (!msg || !msg.content || msg.author.role === 'system') continue;

    const isTool = msg.author.role === 'tool';
    const role = msg.author.role === 'user' ? 'Dig' : 'ChatGPT';
    let msgHtml = '';

    if (!isTool && Array.isArray(msg.content.parts)) {
      for (const part of msg.content.parts) {
        if (typeof part === 'string' && part.trim()) {
          if (part.trim().startsWith('{') && part.includes('"prompt"')) continue;
          msgHtml += `<div class="content">${formatText(part)}</div>`;
        }
      }
    }

    const foundIds = extractImageIds(msg);
    for (const id of foundIds) {
      if (downloadedIds.has(id)) continue;
      const base64 = await fetchImageById(id);
      if (base64) {
        downloadedIds.add(id);
        imgCount++;
        msgHtml += `<img src="${base64}" alt="ChatGPT billede">`;
      }
    }

    if (msg.id && domBlobImages.has(msg.id)) {
      for (const b64 of domBlobImages.get(msg.id)) {
        imgCount++;
        msgHtml += `<img src="${b64}" alt="ChatGPT genereret billede">`;
      }
      domBlobImages.delete(msg.id);
    }

    if (msgHtml.trim()) {
      const cssClass = msg.author.role === 'user' ? 'user' : 'assistant';
      htmlBody += `<div class="msg ${cssClass}"><div class="role">${role}</div>${msgHtml}</div>`;
    }
  }

  for (const [, b64List] of domBlobImages.entries()) {
    for (const b64 of b64List) {
      imgCount++;
      htmlBody += `<div class="msg assistant"><div class="role">ChatGPT (Billede)</div><img src="${b64}" alt="ChatGPT billede"></div>`;
    }
  }

  const fullHtml = `<!DOCTYPE html><html lang="da"><head><meta charset="utf-8"><title>${data.title || 'ChatGPT'}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; max-width: 840px; margin: 40px auto; line-height: 1.65; padding: 0 20px; color: #1f2937; background: #fafafa; }
    h1 { font-size: 1.8rem; margin-bottom: 24px; color: #111827; }
    h2 { font-size: 1.35rem; margin-top: 20px; }
    h3 { font-size: 1.15rem; margin-top: 16px; }
    .msg { margin-bottom: 24px; padding: 20px; border-radius: 14px; box-shadow: 0 1px 3px rgba(0,0,0,0.06); }
    .user { background: #e8f0fe; border: 1px solid #d2e3fc; }
    .assistant { background: #ffffff; border: 1px solid #e5e7eb; }
    .role { font-weight: 700; font-size: 0.85rem; text-transform: uppercase; letter-spacing: 0.05em; margin-bottom: 10px; color: #4b5563; }
    .content p:first-child { margin-top: 0; }
    .content p:last-child { margin-bottom: 0; }
    pre { background: #1e293b; color: #f8fafc; padding: 14px; border-radius: 8px; overflow-x: auto; font-size: 0.9rem; margin: 12px 0; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; background: rgba(0,0,0,0.06); padding: 2px 5px; border-radius: 4px; }
    pre code { background: none; padding: 0; color: inherit; }
    img { display: block; max-width: 100%; border-radius: 10px; margin: 16px 0; box-shadow: 0 4px 12px rgba(0,0,0,0.08); }
  </style>
  </head><body>${htmlBody}</body></html>`;

  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([fullHtml], { type: 'text/html' }));
  a.download = `${(data.title || 'chatgpt-samtale').replace(/[^a-z0-9æøå -]/gi, '_')}.html`;
  a.click();
  console.log(`Færdig! Hentede ${imgCount} billeder.`);
})();

