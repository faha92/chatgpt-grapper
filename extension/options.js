/* Options page: the same settings the popup uses, plus the rarer ones. Saved at once. */
'use strict';

const DEFAULTS = self.GPTX_DEFAULTS;
const $ = selector => document.querySelector(selector);
let savedTimer = null;

function flashSaved() {
  const label = $('#saved');
  label.hidden = false;
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => { label.hidden = true; }, 1500);
}

function save(values) {
  chrome.storage.sync.set(values).then(flashSaved, () => {});
}

function show(opts) {
  for (const key of Object.keys(DEFAULTS)) {
    const input = document.getElementById(`opt-${key}`);
    if (!input) continue;
    if (input.type === 'checkbox') input.checked = Boolean(opts[key]);
    else if (document.activeElement !== input) input.value = opts[key];
  }
  for (const radio of document.querySelectorAll('input[name="format"]')) radio.checked = radio.value === opts.format;
}

async function init() {
  const opts = Object.assign({}, DEFAULTS, await chrome.storage.sync.get(DEFAULTS));
  show(opts);

  for (const key of Object.keys(DEFAULTS)) {
    const input = document.getElementById(`opt-${key}`);
    if (!input) continue;
    input.addEventListener('change', () => {
      if (input.type !== 'checkbox') {
        save({ [key]: input.value.trim() || DEFAULTS[key] });
        return;
      }
      if (key === 'includeUser' || key === 'includeAssistant') {
        const other = $(key === 'includeUser' ? '#opt-includeAssistant' : '#opt-includeUser');
        const note = $('#speaker-note');
        if (!input.checked && !other.checked) {
          input.checked = true; // one side must stay on; both on = the whole chat
          note.textContent = 'Keep at least one. With both, you get the whole chat.';
          note.classList.add('warn');
          return;
        }
        note.textContent = 'With both, you get the whole chat. With one, only that side.';
        note.classList.remove('warn');
      }
      save({ [key]: input.checked });
    });
  }
  for (const radio of document.querySelectorAll('input[name="format"]')) {
    radio.addEventListener('change', () => { if (radio.checked) save({ format: radio.value }); });
  }

  // Keep in step with the popup if both are open.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    chrome.storage.sync.get(DEFAULTS).then(stored => show(Object.assign({}, DEFAULTS, stored)));
  });

  $('#btn-shortcut').addEventListener('click', () => chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }));
  try {
    const commands = await chrome.commands.getAll();
    const command = commands.find(c => c.name === 'export-current');
    $('#shortcut').textContent = command && command.shortcut ? command.shortcut : 'not set';
  } catch (e) {
    // Leave the default text.
  }
}

init();
