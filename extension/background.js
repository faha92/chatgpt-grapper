/* Service worker: runs the keyboard shortcut, opens the print view for PDF exports,
   and fetches files from OpenAI's file hosts, which do not let the chatgpt.com page
   read them directly (they send no CORS headers). */
importScripts('lib/constants.js');

const CHATGPT_URL = /^https:\/\/(chatgpt\.com|chat\.openai\.com)\//;
const ALLOWED_HOST = /(^|\.)(oaiusercontent\.com|blob\.core\.windows\.net|chatgpt\.com|openai\.com)$/i;
const MAX_BYTES = 60 * 1024 * 1024;
const PRINT_JOB_LIFETIME_MS = 10 * 60 * 1000;
const printJobs = new Map();

chrome.commands.onCommand.addListener(async command => {
  if (command !== 'export-current') return;
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab || !tab.id || !CHATGPT_URL.test(tab.url || '')) return;
  try {
    // No options: the content script uses the saved settings (format, whose messages).
    await sendToTab(tab.id, { type: 'gptx:export', ids: 'current' });
  } catch (e) {
    console.warn('ChatGPT Grabber:', e);
  }
});

// Tabs opened before the extension was installed or reloaded have no content script yet.
async function sendToTab(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (e) {
    await chrome.scripting.executeScript({ target: { tabId }, files: self.GPTX_CONTENT_FILES });
    return chrome.tabs.sendMessage(tabId, message);
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || sender.id !== chrome.runtime.id) return false;
  const reply = promise => {
    promise.then(sendResponse, err => sendResponse({ ok: false, error: String((err && err.message) || err) }));
    return true;
  };
  switch (message.type) {
    case 'gptx:fetch-binary': return reply(fetchBinary(message.url));
    case 'gptx:print': return reply(openPrintView(message, sender));
    case 'gptx:print-job': return reply(Promise.resolve(printJob(message.id)));
    default: return false;
  }
});

async function fetchBinary(url) {
  let target;
  try { target = new URL(url); } catch (e) { return { ok: false, error: 'Not a URL' }; }
  if (target.protocol !== 'https:' || !ALLOWED_HOST.test(target.hostname)) return { ok: false, error: 'Host not allowed' };
  const res = await fetch(target.href, { credentials: 'omit' });
  if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
  const buffer = await res.arrayBuffer();
  if (!buffer.byteLength) return { ok: false, error: 'Empty file' };
  if (buffer.byteLength > MAX_BYTES) return { ok: false, error: 'File too large' };
  return {
    ok: true,
    mime: (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase(),
    base64: toBase64(new Uint8Array(buffer))
  };
}

// The page to print is kept here until the print view (print.html) asks for it.
async function openPrintView(message, sender) {
  if (typeof message.html !== 'string' || !message.html) return { ok: false, error: 'Nothing to print.' };
  const id = crypto.randomUUID();
  printJobs.set(id, { html: message.html, title: message.title || 'ChatGPT export' });
  setTimeout(() => printJobs.delete(id), PRINT_JOB_LIFETIME_MS);
  const tab = sender.tab || {};
  await chrome.tabs.create({
    url: chrome.runtime.getURL(`print.html#${id}`),
    index: typeof tab.index === 'number' ? tab.index + 1 : undefined,
    openerTabId: tab.id
  });
  return { ok: true };
}

function printJob(id) {
  const job = printJobs.get(id);
  return job ? { ok: true, html: job.html, title: job.title } : { ok: false, error: 'This print view has expired. Export again from the extension.' };
}

function toBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
