/* Popup: choose whose messages and which format, then export the open conversation or
   several. The work runs in the ChatGPT tab (content.js), so closing the popup is fine. */
'use strict';

const DEFAULTS = self.GPTX_DEFAULTS;
const CHATGPT_URL = /^https:\/\/(chatgpt\.com|chat\.openai\.com)\//;
const PAGE_SIZE = 50;
const FORMATS = {
  md: { name: 'Markdown', hint: 'A folder with conversation.md, images and canvas files, as a ZIP. Drop it into a repo or a Claude project.' },
  html: { name: 'HTML', hint: 'One HTML file with the images inside. Several conversations come as a ZIP of HTML files.' },
  pdf: { name: 'PDF', hint: 'Opens a print view in a new tab. Choose "Save as PDF" in the print dialog.' }
};
const GROUPS = [
  ['project', 'This project'],
  ['recent', 'Recent'],
  ['page', 'Also on this page']
];
const PRIORITY = { project: 0, recent: 1, page: 2 };

const $ = selector => document.querySelector(selector);
const state = {
  tabId: null,
  currentId: null,
  choices: { format: DEFAULTS.format, includeUser: DEFAULTS.includeUser, includeAssistant: DEFAULTS.includeAssistant },
  entries: new Map(),
  seq: 0,
  selected: new Set(),
  offset: 0,
  total: null,
  loaded: false,
  busy: false
};

const errorText = err => (err && err.message) || String(err);

init().catch(err => showProgress(errorText(err), 'error'));

async function init() {
  bindButtons();
  await loadChoices();
  showShortcut();

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !CHATGPT_URL.test(tab.url || '')) {
    setStatus('Open chatgpt.com in this tab, then click the extension again.');
    $('#btn-open').hidden = false;
    return;
  }
  state.tabId = tab.id;

  const ctx = await send({ type: 'gptx:context' });
  state.currentId = ctx.conversationId;
  if (ctx.conversationId) {
    $('#current').hidden = false;
    $('#current-title').textContent = ctx.title || 'Untitled conversation';
    setStatus('');
  } else {
    setStatus('No conversation is open in this tab. Pick some below.');
  }
  if (ctx.running) {
    showProgress(ctx.running, 'info', ctx.ratio);
    setBusy(true);
  }

  $('#many').hidden = false;
  addEntries(ctx.links || [], 'page');
  renderList();
  if (ctx.projectId) loadProject(ctx.projectId);
  await loadRecent();
}

// ---------------------------------------------------------------- choices

async function loadChoices() {
  let stored = {};
  try { stored = await chrome.storage.sync.get(DEFAULTS); } catch (e) { /* use the defaults */ }
  const opts = Object.assign({}, DEFAULTS, stored);
  state.choices = {
    format: FORMATS[opts.format] ? opts.format : 'md',
    includeUser: opts.includeUser !== false,
    includeAssistant: opts.includeAssistant !== false
  };
  if (!state.choices.includeUser && !state.choices.includeAssistant) state.choices.includeUser = state.choices.includeAssistant = true;

  $('#opt-includeUser').checked = state.choices.includeUser;
  $('#opt-includeAssistant').checked = state.choices.includeAssistant;
  for (const radio of document.querySelectorAll('input[name="format"]')) radio.checked = radio.value === state.choices.format;
  renderChoices();
}

function renderChoices(note) {
  const format = FORMATS[state.choices.format];
  $('#format-hint').textContent = note || format.hint;
  $('#btn-export-current').textContent = `Export as ${format.name}`;
  updateCount();
}

function saveChoices() {
  chrome.storage.sync.set(state.choices).catch(() => {});
}

function bindChoices() {
  for (const key of ['includeUser', 'includeAssistant']) {
    const box = $(`#opt-${key}`);
    box.addEventListener('change', () => {
      const other = key === 'includeUser' ? 'includeAssistant' : 'includeUser';
      if (!box.checked && !state.choices[other]) {
        box.checked = true; // one of the two must stay on; both on = the whole chat
        renderChoices('Keep at least one. With both, you get the whole chat.');
        return;
      }
      state.choices[key] = box.checked;
      saveChoices();
      renderChoices();
    });
  }
  for (const radio of document.querySelectorAll('input[name="format"]')) {
    radio.addEventListener('change', () => {
      if (!radio.checked) return;
      state.choices.format = radio.value;
      saveChoices();
      renderChoices();
    });
  }
}

// ---------------------------------------------------------------- messaging

async function send(message) {
  let reply;
  try {
    reply = await chrome.tabs.sendMessage(state.tabId, message);
  } catch (e) {
    // The tab was opened before the extension was installed or reloaded.
    await chrome.scripting.executeScript({ target: { tabId: state.tabId }, files: self.GPTX_CONTENT_FILES });
    reply = await chrome.tabs.sendMessage(state.tabId, message);
  }
  if (!reply) throw new Error('The ChatGPT tab did not answer. Reload it and try again.');
  if (!reply.ok) throw new Error(reply.error || 'Something went wrong.');
  return reply;
}

chrome.runtime.onMessage.addListener((message, sender) => {
  if (!message || message.type !== 'gptx:progress') return;
  if (!sender.tab || sender.tab.id !== state.tabId) return;
  showProgress(message.text, message.error ? 'error' : message.done ? 'done' : 'info', message.ratio);
  if (message.done) setBusy(false);
});

// ---------------------------------------------------------------- the list

function addEntries(items, group) {
  for (const item of items) {
    if (!item || !item.id) continue;
    const existing = state.entries.get(item.id);
    if (existing) {
      if (PRIORITY[group] < PRIORITY[existing.group]) existing.group = group;
      if (!existing.updated && item.updated) existing.updated = item.updated;
      if (existing.title === 'Untitled' && item.title) existing.title = item.title;
      continue;
    }
    state.entries.set(item.id, { id: item.id, title: item.title || 'Untitled', updated: item.updated || null, group, seq: state.seq++ });
  }
}

async function loadRecent() {
  const more = $('#btn-more');
  more.disabled = true;
  try {
    const reply = await send({ type: 'gptx:list', offset: state.offset, limit: PAGE_SIZE });
    state.offset += reply.items.length;
    state.total = reply.total;
    addEntries(reply.items, 'recent');
    more.hidden = !(reply.items.length === PAGE_SIZE && (state.total === null || state.offset < state.total));
  } catch (err) {
    showProgress(`Could not list your conversations: ${errorText(err)}`, 'error');
  } finally {
    state.loaded = true;
    more.disabled = false;
    renderList();
  }
}

async function loadProject(projectId) {
  try {
    const reply = await send({ type: 'gptx:project', projectId });
    if (reply.items.length) {
      addEntries(reply.items, 'project');
      renderList();
    }
  } catch (e) {
    // The project list is a bonus; the links on the page still work.
  }
}

function visibleEntries(group) {
  const filter = $('#filter').value.trim().toLowerCase();
  return [...state.entries.values()]
    .filter(entry => (!group || entry.group === group) && (!filter || entry.title.toLowerCase().includes(filter)))
    .sort((a, b) => PRIORITY[a.group] - PRIORITY[b.group] || a.seq - b.seq);
}

function renderList() {
  const list = $('#list');
  list.textContent = '';
  let shown = 0;
  for (const [group, title] of GROUPS) {
    const entries = visibleEntries(group);
    if (!entries.length) continue;
    const heading = document.createElement('li');
    heading.className = 'group';
    heading.textContent = title;
    list.appendChild(heading);
    for (const entry of entries) list.appendChild(listRow(entry));
    shown += entries.length;
  }
  if (!shown) {
    const empty = document.createElement('li');
    empty.className = 'empty';
    empty.textContent = $('#filter').value.trim() ? 'No titles match.' : state.loaded ? 'No conversations found.' : 'Loading conversations…';
    list.appendChild(empty);
  }
  updateCount();
}

function listRow(entry) {
  const li = document.createElement('li');
  li.className = entry.id === state.currentId ? 'item current' : 'item';
  const label = document.createElement('label');
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.checked = state.selected.has(entry.id);
  box.addEventListener('change', () => {
    if (box.checked) state.selected.add(entry.id);
    else state.selected.delete(entry.id);
    updateCount();
  });
  const name = document.createElement('span');
  name.className = 'name';
  name.textContent = entry.title;
  name.title = entry.title;
  label.append(box, name);
  if (entry.updated) {
    const date = document.createElement('span');
    date.className = 'date';
    date.textContent = shortDate(entry.updated);
    label.append(date);
  }
  li.appendChild(label);
  return li;
}

function shortDate(value) {
  const d = typeof value === 'number' ? new Date(value < 1e12 ? value * 1000 : value) : new Date(value);
  if (isNaN(d.getTime())) return '';
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString(undefined, sameYear ? { day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: 'numeric' });
}

function updateCount() {
  const n = state.selected.size;
  $('#count').textContent = n ? `${n} selected` : '';
  const button = $('#btn-export');
  button.disabled = !n || state.busy;
  button.textContent = n ? `Export ${n} as ${FORMATS[state.choices.format].name}` : 'Export selected';
}

// ---------------------------------------------------------------- actions

function bindButtons() {
  bindChoices();
  $('#btn-open').addEventListener('click', () => chrome.tabs.create({ url: 'https://chatgpt.com/' }));
  $('#btn-shortcut').addEventListener('click', () => chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }));
  $('#btn-options').addEventListener('click', () => chrome.runtime.openOptionsPage());
  $('#btn-export-current').addEventListener('click', () => startExport('current'));
  $('#btn-export').addEventListener('click', () => startExport([...state.selected]));
  $('#btn-copy').addEventListener('click', copyMarkdown);
  $('#btn-more').addEventListener('click', loadRecent);
  $('#filter').addEventListener('input', renderList);
  $('#btn-all').addEventListener('click', () => {
    for (const entry of visibleEntries(null)) state.selected.add(entry.id);
    renderList();
  });
  $('#btn-none').addEventListener('click', () => {
    state.selected.clear();
    renderList();
  });
}

async function startExport(ids) {
  setBusy(true);
  showProgress('Starting…', 'info');
  try {
    await send({ type: 'gptx:export', ids, options: Object.assign({}, state.choices) });
  } catch (err) {
    showProgress(errorText(err), 'error');
    setBusy(false);
  }
}

async function copyMarkdown() {
  setBusy(true);
  showProgress('Building the Markdown…', 'info');
  try {
    const { markdown } = await send({ type: 'gptx:markdown', id: 'current', options: Object.assign({}, state.choices) });
    await copyText(markdown);
    const kb = Math.max(1, Math.round(new Blob([markdown]).size / 1024));
    showProgress(`Copied ${kb} KB of Markdown. Paste it into Claude.\nUploaded and generated images are not in the text; export as Markdown for those.`, 'done');
  } catch (err) {
    showProgress(errorText(err), 'error');
  } finally {
    setBusy(false);
  }
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch (e) {
    // Fall back to the older API below.
  }
  const area = document.createElement('textarea');
  area.value = text;
  document.body.appendChild(area);
  area.select();
  const ok = document.execCommand('copy');
  area.remove();
  if (!ok) throw new Error('Could not write to the clipboard.');
}

async function showShortcut() {
  try {
    const commands = await chrome.commands.getAll();
    const command = commands.find(c => c.name === 'export-current');
    $('#shortcut').textContent = command && command.shortcut
      ? `${command.shortcut} exports the open conversation.`
      : 'Set a keyboard shortcut to export the open conversation.';
  } catch (e) {
    // Leave the default text.
  }
}

// ---------------------------------------------------------------- display

function setStatus(text) {
  $('#status').textContent = text;
}

// ratio: 0 to 1 while an export runs; without it the bar just shows that work goes on.
function showProgress(text, kind, ratio) {
  const box = $('#progress');
  box.hidden = !text;
  box.className = `progress ${kind || 'info'}`;
  box.querySelector('.progress-text').textContent = text || '';
  const bar = box.querySelector('.bar');
  const known = typeof ratio === 'number';
  const percent = known ? Math.round(Math.max(0, Math.min(1, ratio)) * 100) : null;
  bar.hidden = kind !== 'info';
  bar.classList.toggle('indeterminate', !known);
  bar.firstElementChild.style.width = known ? `${percent}%` : '';
  if (known) bar.setAttribute('aria-valuenow', String(percent));
  else bar.removeAttribute('aria-valuenow');
}

function setBusy(busy) {
  state.busy = busy;
  for (const id of ['#btn-export-current', '#btn-copy']) $(id).disabled = busy;
  updateCount();
}
