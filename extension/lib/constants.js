// Shared by the content script, the popup, the options page and the service worker.

// The files that make up the content script, in the order the manifest loads them.
// Used to inject it into tabs that were open before the extension was installed.
self.GPTX_CONTENT_FILES = [
  'lib/constants.js',
  'lib/zip.js',
  'lib/markdown.js',
  'lib/convert.js',
  'lib/chatgpt-api.js',
  'content.js'
];

// Settings, stored in chrome.storage.sync. The popup and the options page edit them.
self.GPTX_DEFAULTS = {
  includeUser: true,          // the user's own messages
  includeAssistant: true,     // ChatGPT's replies; both on = the whole chat
  format: 'md',               // 'md' (folder as ZIP), 'html' or 'pdf'
  userLabel: 'User',          // the user's name in the export
  includeAttachments: true,   // download attached PDFs and documents
  includeHtml: false,         // also put conversation.html in Markdown exports
  inlineCanvas: true,         // write final canvas documents into the Markdown too
  includeThoughts: false,     // reasoning summaries
  includeToolCalls: false     // tool calls (code, searches) and their output
};
