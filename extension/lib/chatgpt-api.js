/* Calls ChatGPT's own web API from the chatgpt.com page, with the user's own session.
   These endpoints are internal to ChatGPT and can change without notice; where there
   are several ways to get a file, they are tried in turn (as in the original script). */
(function (root) {
  'use strict';
  const GPTX = root.GPTX = root.GPTX || {};
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  let token = null;

  const absolute = path => new URL(path, root.location.origin).href;

  async function getToken(refresh) {
    if (token && !refresh) return token;
    const res = await fetch(absolute('/api/auth/session'), { credentials: 'include' });
    if (!res.ok) throw new Error(`Could not read your ChatGPT session (HTTP ${res.status}).`);
    const json = await res.json().catch(() => null);
    if (!json || !json.accessToken) throw new Error('You are not logged in to ChatGPT in this tab.');
    token = json.accessToken;
    return token;
  }

  // GET with the bearer token. Retries rate limits and server errors with back-off.
  async function request(path) {
    let refresh = false;
    for (let attempt = 0; attempt < 5; attempt++) {
      const res = await fetch(absolute(path), {
        credentials: 'include',
        headers: { Authorization: `Bearer ${await getToken(refresh)}` }
      });
      if (res.status === 401 && !refresh) { refresh = true; continue; }
      if (res.status === 429 || res.status >= 500) { await sleep(1000 * 2 ** attempt); continue; }
      return res;
    }
    throw new Error('ChatGPT is rate limiting the export. Wait a minute and try again.');
  }

  async function getJson(path) {
    const res = await request(path);
    if (!res.ok) throw new Error(`ChatGPT answered HTTP ${res.status} for ${path.split('?')[0]}.`);
    return res.json();
  }

  // ------------------------------------------------------------- binary data

  function sniffMime(b) {
    if (b.length > 3 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) return 'image/png';
    if (b.length > 2 && b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return 'image/jpeg';
    if (b.length > 3 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif';
    if (b.length > 11 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
        b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
    if (b.length > 3 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46) return 'application/pdf';
    return '';
  }

  function bytesToBase64(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(binary);
  }

  function base64ToBytes(base64) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  async function readBinary(res) {
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (!bytes.length) return null;
    const header = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const generic = !header || header === 'application/octet-stream' || header === 'binary/octet-stream';
    return { bytes, mime: generic ? sniffMime(bytes) : header };
  }

  // Same-origin and blob: URLs are read directly. Other hosts (OpenAI's file storage)
  // usually send no CORS headers, so the service worker fetches those.
  async function fetchBinary(url) {
    let target;
    try { target = new URL(url, root.location.origin); } catch (e) { return null; }
    if (target.protocol === 'blob:' || target.protocol === 'data:' || target.origin === root.location.origin) {
      try {
        const res = await fetch(target.href, { credentials: 'include' });
        return res.ok ? await readBinary(res) : null;
      } catch (e) {
        return null;
      }
    }
    try {
      const reply = await chrome.runtime.sendMessage({ type: 'gptx:fetch-binary', url: target.href });
      if (reply && reply.ok && reply.base64) {
        const bytes = base64ToBytes(reply.base64);
        return { bytes, mime: reply.mime && reply.mime !== 'application/octet-stream' ? reply.mime : sniffMime(bytes) };
      }
    } catch (e) { /* try directly below */ }
    try {
      const res = await fetch(target.href, { credentials: 'omit' });
      return res.ok ? await readBinary(res) : null;
    } catch (e) {
      return null;
    }
  }

  // Downloads an uploaded or generated file by its id ("file-…" or "file_…").
  async function downloadFile(fileId, conversationId) {
    const id = encodeURIComponent(fileId);
    const conv = conversationId ? `&conversation_id=${encodeURIComponent(conversationId)}` : '';
    const routes = [
      `/backend-api/files/download/${id}?inline=false${conv}`,
      `/backend-api/files/${id}/download`,
      `/backend-api/estuary/content?id=${id}`,
      `/backend-api/images/${id}/download`
    ];
    for (const route of routes) {
      let res;
      try { res = await request(route); } catch (e) { continue; }
      if (!res.ok) continue;
      const type = (res.headers.get('content-type') || '').toLowerCase();
      if (type.includes('json')) {
        const json = await res.json().catch(() => null);
        const url = json && (json.download_url || json.url);
        if (!url) continue;
        const got = await fetchBinary(url);
        if (got) return Object.assign(got, { name: json.file_name || json.name || null });
      } else {
        const got = await readBinary(res).catch(() => null);
        if (got) return Object.assign(got, { name: null });
      }
    }
    return null;
  }

  // ------------------------------------------------------------- lists

  async function listConversations(offset, limit) {
    const json = await getJson(`/backend-api/conversations?offset=${offset || 0}&limit=${limit || 50}&order=updated`);
    const items = Array.isArray(json && json.items) ? json.items : [];
    return {
      items: items.filter(it => it && it.id).map(it => ({ id: it.id, title: it.title || 'Untitled', updated: it.update_time || null })),
      total: typeof json.total === 'number' ? json.total : null
    };
  }

  // Conversations inside a ChatGPT project. Best effort: returns null if ChatGPT
  // does not answer in the expected shape, and the popup falls back to page links.
  async function listProjectConversations(projectId, maxPages) {
    const items = [];
    let cursor = 0;
    for (let page = 0; page < (maxPages || 10); page++) {
      let json;
      try {
        json = await getJson(`/backend-api/gizmos/${encodeURIComponent(projectId)}/conversations?cursor=${encodeURIComponent(cursor)}`);
      } catch (e) {
        return items.length ? items : null;
      }
      const batch = Array.isArray(json && json.items) ? json.items : [];
      for (const it of batch) if (it && it.id) items.push({ id: it.id, title: it.title || 'Untitled', updated: it.update_time || null });
      if (!batch.length || json.cursor === null || json.cursor === undefined || json.cursor === cursor) break;
      cursor = json.cursor;
    }
    return items;
  }

  // Final canvas documents, if ChatGPT serves them for the conversation. Best effort.
  async function getTextdocs(conversationId) {
    try {
      const res = await request(`/backend-api/conversation/${encodeURIComponent(conversationId)}/textdocs`);
      if (!res.ok) return [];
      const json = await res.json();
      const list = Array.isArray(json) ? json : (json && (json.textdocs || json.items)) || [];
      return list.filter(doc => doc && typeof doc.id === 'string' && typeof doc.content === 'string');
    } catch (e) {
      return [];
    }
  }

  GPTX.api = {
    getConversation: id => getJson(`/backend-api/conversation/${encodeURIComponent(id)}`),
    listConversations,
    listProjectConversations,
    getTextdocs,
    downloadFile,
    fetchBinary,
    sniffMime,
    bytesToBase64,
    base64ToBytes
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = GPTX;
})(typeof globalThis !== 'undefined' ? globalThis : this);
