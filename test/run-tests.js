'use strict';
/* Tests for the ChatGPT Grabber extension. Run from the chatgpt-grapper folder:
     node test/run-tests.js
   Needs Node 18 or newer, plus unzip and python3 to check that the ZIP files open. */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const EXT = path.join(__dirname, '..', 'extension');
const fixture = () => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixture-conversation.json'), 'utf8'));
const richFixture = () => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixture-rich.json'), 'utf8'));
const ID = fixture().conversation_id;
const RICH_ID = richFixture().conversation_id;
const PNG = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3, 4]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBP'), Buffer.from([9, 9])]);
const PDF = Buffer.from('%PDF-1.7 test file');
const jpeg = n => Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.alloc(3000, n)]);
const THUMB1 = jpeg(1);
const CARD3 = jpeg(3);
const ZELDA = jpeg(4);
const ON_PAGE = jpeg(6);
const FULL2 = Buffer.concat([WEBP, Buffer.alloc(3000, 2)]);
const CHART = Buffer.concat([PNG, Buffer.alloc(3000, 5)]);
const PRIVATE_USE = new RegExp('[\\uE000-\\uF8FF]');

globalThis.self = globalThis;
require(path.join(EXT, 'lib', 'constants.js'));
require(path.join(EXT, 'lib', 'zip.js'));
require(path.join(EXT, 'lib', 'markdown.js'));
require(path.join(EXT, 'lib', 'convert.js'));
const G = globalThis.GPTX;
const C = G.convert;

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(check, timeout = 8000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeout) throw new Error('Timed out waiting');
    await sleep(20);
  }
}
const tmp = name => path.join(os.tmpdir(), `gptx-${process.pid}-${name}`);
const zipNames = file => execFileSync('python3', ['-c',
  'import sys,zipfile; print("\\n".join(zipfile.ZipFile(sys.argv[1]).namelist()))', file]).toString().trim().split('\n');
const zipRead = (file, name) => execFileSync('python3', ['-c',
  'import sys,zipfile; sys.stdout.buffer.write(zipfile.ZipFile(sys.argv[1]).read(sys.argv[2]))', file, name]);

function withAssets(model) {
  for (const image of model.images) {
    image.bytes = new Uint8Array([1]);
    image.mime = image.kind === 'generated' ? 'image/webp' : 'image/png';
  }
  for (const att of model.attachments) {
    att.bytes = new Uint8Array([3]);
    att.mime = 'application/pdf';
  }
  C.assignPaths(model);
  return model;
}

// ------------------------------------------------------------------ ZIP

test('crc32 matches the standard check value', () => {
  assert.strictEqual(G.crc32(Buffer.from('123456789')), 0xCBF43926);
});

test('ZIP opens with unzip and Python, UTF-8 names, duplicate paths numbered', () => {
  const zip = new G.ZipWriter();
  zip.add('Test æøå/conversation.md', '# Hej\n');
  zip.add('Test æøå/images/01.png', PNG);
  assert.strictEqual(zip.add('Test æøå/images/01.png', PNG), 'Test æøå/images/01 (2).png');
  const file = tmp('unit.zip');
  fs.writeFileSync(file, zip.toUint8Array());
  execFileSync('unzip', ['-tq', file]);
  assert.deepStrictEqual(zipNames(file), ['Test æøå/conversation.md', 'Test æøå/images/01.png', 'Test æøå/images/01 (2).png']);
  assert.strictEqual(zipRead(file, 'Test æøå/conversation.md').toString(), '# Hej\n');
  assert.deepStrictEqual(zipRead(file, 'Test æøå/images/01 (2).png'), PNG);
});

// ------------------------------------------------------------------ Markdown → HTML

test('markdown: inline formatting, links with brackets, unsafe links stay text', () => {
  const html = G.markdownToHtml('# T\n\nA **b** and *i* and `x < y` and [ok](https://x.dk/a_(b)) and [bad](javascript:alert(1)) and ~~old~~.');
  assert(html.includes('<h1>T</h1>'));
  assert(html.includes('<strong>b</strong>'));
  assert(html.includes('<em>i</em>'));
  assert(html.includes('<code>x &lt; y</code>'));
  assert(html.includes('<a href="https://x.dk/a_(b)"'));
  assert(!html.includes('href="javascript'));
  assert(html.includes('[bad](javascript:alert(1))'));
  assert(html.includes('<del>old</del>'));
});

test('markdown: lists, nesting, ordered start and task items', () => {
  const html = G.markdownToHtml('- a\n  - b\n- c\n\n3. x\n4. y\n\n- [x] done\n- [ ] todo');
  assert(html.includes('<ul><li>a<ul><li>b</li></ul></li><li>c</li></ul>'), html);
  assert(html.includes('<ol start="3"><li>x</li><li>y</li></ol>'), html);
  assert(html.includes('<input type="checkbox" disabled checked> done'), html);
  assert(html.includes('<input type="checkbox" disabled> todo'), html);
});

test('markdown: tables with alignment and <br> in cells', () => {
  const html = G.markdownToHtml('| Plan | Price |\n|---|---:|\n| Basic | 49<br>per month |');
  assert(html.includes('<th>Plan</th>'), html);
  assert(html.includes('<td style="text-align:right">49<br>per month</td>'), html);
});

test('markdown: code fences inside list items stay code', () => {
  const html = G.markdownToHtml('1. Step\n   ```js\n   - not an item\n   ```\n2. Next');
  assert(html.includes('<pre><code class="language-js">- not an item</code></pre>'), html);
  assert(html.includes('<li>Next</li>'), html);
});

test('markdown: raw HTML is escaped, bare URLs become links', () => {
  const html = G.markdownToHtml('<script>alert(1)</script> see https://example.com/a?b=1&c=2.');
  assert(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), html);
  assert(html.includes('<a href="https://example.com/a?b=1&amp;c=2"'), html);
  assert(html.includes('</a>.'), html);
});

// ------------------------------------------------------------------ the model

test('model: active branch only, hidden context left out, turns grouped', () => {
  const model = C.buildModel(fixture());
  assert.strictEqual(model.title, 'Landing page mockup');
  assert.strictEqual(model.model, 'gpt-5');
  assert.deepStrictEqual(model.turns.map(t => t.speaker),
    ['user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user', 'assistant']);
  const everything = JSON.stringify(model.turns);
  assert(!everything.includes('SHOULD NOT APPEAR'));
  assert(!everything.includes('SECRET'));
  assert(!everything.includes('THOUGHT TEXT'));
  assert(JSON.stringify(C.buildModel(fixture(), { includeThoughts: true }).turns).includes('THOUGHT TEXT'));
});

test('model: images, prompts and attachments', () => {
  const model = C.buildModel(fixture());
  assert.strictEqual(model.images.length, 2);
  const [shot, hero] = model.images;
  assert.strictEqual(shot.fileId, 'file-SHOT123');
  assert.strictEqual(shot.kind, 'uploaded');
  assert.strictEqual(shot.name, 'shot.png');
  assert.strictEqual(hero.fileId, 'file_00000000HERO');
  assert.strictEqual(hero.kind, 'generated');
  assert.strictEqual(hero.prompt, 'A clean hero section for a dubbing studio, warm light');
  assert.strictEqual(model.attachments.length, 1);
  assert.strictEqual(model.attachments[0].name, 'Brief v2.pdf');
});

test('model: citations become links, entity words stay, markers go', () => {
  const text = C.buildModel(fixture()).turns[1].blocks[0].text;
  assert(text.includes('Dubbing studios in Copenhagen want speed ([example.com](https://example.com/dubbing)).'), text);
  assert(!PRIVATE_USE.test(text));
  assert(!text.includes('SHOULD-NOT-REPLACE-SPACES'));
  assert(!text.includes('【11†source】'));
  assert(text.includes('【标题】'));
});

test('markdown: backslash escapes become the plain character, but not in code', () => {
  assert.strictEqual(G.markdownToHtml('## 1\\. Titel'), '<h2>1. Titel</h2>');
  const html = G.markdownToHtml('band\\: \\*ikke kursiv\\* og `a\\*b`');
  assert(html.includes('band: *ikke kursiv* og <code>a\\*b</code>'), html);
});

test('rich answers: ChatGPT\'s Markdown copy, products, links and image groups in place', () => {
  const model = C.buildModel(richFixture());
  assert.deepStrictEqual(model.turns.map(t => t.speaker), ['user', 'assistant', 'user', 'assistant', 'user', 'assistant']);
  const kinds = model.turns.map(t => t.blocks.map(b => (b.type === 'image' ? `image:${b.image.kind}` : b.type)).join(','));
  assert.deepStrictEqual(kinds, ['text', 'text,image:web,text,image:web,image:web', 'text', 'text,image:web,text', 'text', 'image:generated,text']);
  assert.deepStrictEqual(model.images.map(i => i.title || i.fileId),
    ['Millenium MPS-1000', 'Alesis Nitro Max', 'Descubre tras 1.155 horas', 'Zelda TP', 'file_00000000CHART']);
  assert.deepStrictEqual(model.images[0].urls,
    ['https://images.openai.com/static-rsc-4/THUMB1', 'https://images.openai.com/static-rsc-4/FULL1?purpose=fullsize']);
  assert.strictEqual(model.images[0].page, 'https://shop.example/drum');
  const md = C.renderMarkdown(model, { assetMode: 'none', exportedAt: new Date(0) });
  assert(md.includes('![Millenium MPS-1000](https://images.openai.com/static-rsc-4/THUMB1)'), 'without files, web pictures stay online');
  assert(md.includes('Her er et par billeder:\n\n![Zelda TP](https://images.openai.com/static-rsc-4/Z1T)'), md);
  for (const bad of ['<row', '<AsyncImage', '{turn1', 'turn1product0']) assert(!md.includes(bad), bad);
  assert(!PRIVATE_USE.test(md));
});

test('rich answers without a Markdown copy keep the words; markers leave no stray spaces', () => {
  const conv = richFixture();
  const msg = conv.mapping.n3.message;
  const dil = msg.metadata.model_dil_v2;
  assert.strictEqual(C.stripUi(msg.content.parts[0], C.uiIndex(dil)).trim(), 'Millenium MPS-1000 E-Drum Set\nThomann');
  delete dil.fallbackMarkdown;
  const model = C.buildModel(conv);
  const text = model.turns[1].blocks.filter(b => b.type === 'text').map(b => b.text).join('\n');
  assert(text.includes('Millenium MPS-1000 E-Drum Set') && !text.includes('<'), text);
  assert.strictEqual(model.turns[1].blocks.filter(b => b.type === 'image').length, 3, 'its pictures still come along');
  const [S, P, E] = [0xE200, 0xE202, 0xE201].map(c => String.fromCharCode(c));
  const plain = t => C.richSegments(t, null).map(seg => seg.text).join('');
  assert.strictEqual(plain(`foo ${S}cite${P}x${E}. Bar ${S}cite${P}y${E}\nNext ${S}cite${P}z${E} word`), 'foo. Bar\nNext word');
});

test('model: canvas replay keeps $ literally and ends on the final rewrite', () => {
  const model = C.buildModel(fixture());
  assert.strictEqual(model.canvases.length, 1);
  const canvas = model.canvases[0];
  assert.strictEqual(canvas.docId, 'doc-1');
  assert.strictEqual(canvas.type, 'code/html');
  assert.strictEqual(canvas.updates, 2);
  assert.strictEqual(canvas.incomplete, false);
  assert.strictEqual(canvas.content, '<!DOCTYPE html>\n<h1>Hej $name</h1>\n<p>Pris: 49 kr.</p>');
  const shape = turn => turn.blocks.map(b => b.type + (b.action ? `:${b.action}` : ''));
  assert.deepStrictEqual(shape(model.turns[5]), ['canvas:created', 'text']);
  assert.deepStrictEqual(shape(model.turns[7]), ['canvas:edited', 'text']);
});

test('canvas: partial edits, misses and Python regex syntax', () => {
  const canvas = { content: 'Hello $x world', updates: 0, incomplete: false };
  C.applyCanvasUpdates(canvas, [{ pattern: 'Hello', replacement: 'Hej $&' }]);
  assert.strictEqual(canvas.content, 'Hej $& $x world');
  C.applyCanvasUpdates(canvas, [{ pattern: '(?P<w>world)', replacement: 'verden' }]);
  assert.strictEqual(canvas.content, 'Hej $& $x verden');
  C.applyCanvasUpdates(canvas, [{ pattern: 'missing', replacement: 'x' }]);
  assert.strictEqual(canvas.incomplete, true);
  C.applyCanvasUpdates(canvas, [{ pattern: '.*', replacement: 'fresh' }]);
  assert.strictEqual(canvas.content, 'fresh');
  assert.strictEqual(canvas.incomplete, false);
  assert.strictEqual(canvas.updates, 4);
});

test('mergeTextdocs prefers ChatGPT\'s own copy and adds unknown ones', () => {
  const model = C.buildModel(fixture());
  C.mergeTextdocs(model, [
    { id: 'doc-1', content: 'FROM API', title: 'Hero mockup', textdoc_type: 'code/html' },
    { id: 'doc-2', content: '# Notes', title: 'Notes' }
  ]);
  assert.strictEqual(model.canvases[0].content, 'FROM API');
  assert.strictEqual(model.canvases[1].title, 'Notes');
  assert.strictEqual(model.canvases[1].type, 'document');
});

test('names: repo-friendly folders and files, readable names kept in the text', () => {
  const model = withAssets(C.buildModel(fixture()));
  assert.strictEqual(model.images[0].path, 'images/01-shot.png');
  assert.strictEqual(model.images[1].path, 'images/02-generated.webp');
  assert.strictEqual(model.attachments[0].path, 'attachments/brief-v2.pdf');
  assert.strictEqual(model.canvases[0].path, 'canvas/hero-mockup.html');
  assert(/^\d{4}-\d{2}-\d{2}-landing-page-mockup$/.test(C.folderName(model)), C.folderName(model));
  assert.strictEqual(C.slugify('Mødet på Ærø: ClouDub v2!'), 'moedet-paa-aeroe-cloudub-v2');
  assert.strictEqual(C.slugify('Café crème'), 'cafe-creme');
  assert.strictEqual(C.slugify('???', 'fallback'), 'fallback');
});

// ------------------------------------------------------------------ whose messages

test('only my messages: ChatGPT\'s replies, generated images and canvases go', () => {
  const model = withAssets(C.filterModel(C.buildModel(fixture()), { includeAssistant: false }));
  assert.strictEqual(model.only, 'user');
  assert(model.turns.every(t => t.speaker === 'user'));
  assert.deepStrictEqual(model.images.map(i => i.fileId), ['file-SHOT123']);
  assert.strictEqual(model.attachments.length, 1);
  assert.strictEqual(model.canvases.length, 0);
  const md = C.renderMarkdown(model, { userLabel: 'Fabian' });
  assert(md.includes("Only Fabian's messages are included, without ChatGPT's replies."));
  assert(md.includes('messages: user only'));
  assert(!md.includes('## ChatGPT'));
  assert(md.includes('Make a hero image.'));
  assert(!md.includes('Here is the hero image.'));
});

test('only ChatGPT\'s replies: images renumbered, canvases kept', () => {
  const model = withAssets(C.filterModel(C.buildModel(fixture()), { includeUser: false }));
  assert.strictEqual(model.only, 'assistant');
  assert(model.turns.every(t => t.speaker === 'assistant'));
  assert.strictEqual(model.images.length, 1);
  assert.strictEqual(model.images[0].index, 1);
  assert.strictEqual(model.images[0].path, 'images/01-generated.webp');
  assert.strictEqual(model.attachments.length, 0);
  assert.strictEqual(model.canvases.length, 1);
  const md = C.renderMarkdown(model);
  assert(!md.includes('## User'));
  assert(md.includes('![Generated image 1](images/01-generated.webp)'));
});

test('both sides, or neither ticked, means the whole chat', () => {
  const full = C.buildModel(fixture());
  assert.strictEqual(C.filterModel(full, {}), full);
  assert.strictEqual(C.filterModel(full, { includeUser: false, includeAssistant: false }), full);
});

// ------------------------------------------------------------------ rendering

test('markdown export with files', () => {
  const model = withAssets(C.buildModel(fixture()));
  const md = C.renderMarkdown(model, { userLabel: 'Fabian', exportedAt: new Date(2026, 11, 11, 9, 5) });
  assert(md.startsWith(`---\ntitle: "Landing page mockup"\nsource: ChatGPT\nurl: https://chatgpt.com/c/${ID}\n`), md.slice(0, 200));
  assert(md.includes('exported: 2026-12-11 09:05'));
  assert(md.includes('\n## Fabian\n'));
  assert(md.includes('\n## ChatGPT\n'));
  assert(md.includes('\n### Plan\n'));
  assert(md.includes('\n#### Sections\n'));
  assert(md.includes('```python\n# not a heading\n'));
  assert(md.includes('![Image 1 (shot.png)](images/01-shot.png)'));
  assert(md.includes('![Generated image 2](images/02-generated.webp)\n\n> Prompt: A clean hero section for a dubbing studio, warm light'));
  assert(md.includes('**Attachment:** [Brief v2.pdf](attachments/brief-v2.pdf) (1.0 MB)'));
  assert(md.includes('**Canvas created: Hero mockup** (`canvas/hero-mockup.html`; final version at the end of this file)'));
  assert(md.includes('## Canvas documents (final versions)\n\n### Hero mockup\n\n_type: code/html · 2 edits applied · file: canvas/hero-mockup.html_\n\n```html\n<!DOCTYPE html>\n<h1>Hej $name</h1>'));
  assert(!PRIVATE_USE.test(md));
});

test('markdown for the clipboard: no file links, canvases kept', () => {
  const model = C.buildModel(fixture());
  C.assignPaths(model);
  const md = C.renderMarkdown(model, { assetMode: 'none', inlineCanvas: false });
  assert(md.includes('_[Image 1 (shot.png) is not included in this text]_'));
  assert(md.includes('**Attachment:** Brief v2.pdf (1.0 MB)'));
  assert(md.includes('## Canvas documents (final versions)'));
  assert(!md.includes('](images/'));
});

test('html export previews the HTML canvas and links the files', () => {
  const model = withAssets(C.buildModel(fixture()));
  const html = C.renderHtml(model, { userLabel: 'Fabian' });
  assert(html.startsWith('<!DOCTYPE html>'));
  assert(html.includes('<div class="role">Fabian</div>'));
  assert(html.includes('<img src="images/01-shot.png"'));
  assert(html.includes('<a href="attachments/brief-v2.pdf">Brief v2.pdf</a>'));
  assert(html.includes('<a href="#canvas-1">Hero mockup</a>'));
  assert(html.includes('<article class="canvas" id="canvas-1">'));
  assert(html.includes('<iframe class="preview" sandbox="allow-scripts" title="Hero mockup preview" srcdoc="&lt;!DOCTYPE html&gt;\n&lt;h1&gt;Hej $name&lt;/h1&gt;'));
  assert(html.includes('<td style="text-align:right">49<br>per month</td>'));
  assert(html.includes('<figcaption>Prompt: A clean hero section'));
  assert(!html.includes('SHOULD NOT APPEAR'));
});

test('print page: several conversations, unique anchors, page breaks', () => {
  const a = withAssets(C.buildModel(fixture()));
  const b = withAssets(C.buildModel(fixture()));
  const html = C.renderPrintHtml([a, b], {});
  assert(html.includes('<title>ChatGPT export (2 conversations)</title>'));
  assert.strictEqual((html.match(/<article class="conversation">/g) || []).length, 2);
  assert(html.includes('id="c1-canvas-1"') && html.includes('id="c2-canvas-1"'));
  assert(html.includes('href="#c2-canvas-1"'));
  assert(html.includes('.conversation+.conversation{break-before:page'));
});

test('index for batch exports, Markdown and HTML', () => {
  const model = C.buildModel(fixture());
  const md = C.renderIndex([{ id: 'a', file: '2025-12-10-landing-page-mockup/conversation.md', model }, { id: 'b', error: 'HTTP 404' }], {});
  assert(md.includes('[Landing page mockup](2025-12-10-landing-page-mockup/conversation.md)'));
  assert(md.includes('could not be exported: HTTP 404'));
  assert(!md.includes('conversation.html'));
  const html = C.renderIndex([{ id: 'a', file: '2025-12-10-landing-page-mockup.html', model }], { format: 'html', includeAssistant: false });
  assert(html.includes('Each conversation is one HTML file'));
  assert(html.includes("Only User's messages are included"));
});

test('demoteHeadings ignores fenced code of every kind', () => {
  const md = '# A\n~~~\n# inside tilde\n~~~\n````\n```\n# inside long fence\n```\n````\n## B';
  assert.strictEqual(C.demoteHeadings(md, 2), '### A\n~~~\n# inside tilde\n~~~\n````\n```\n# inside long fence\n```\n````\n#### B');
});

test('fenced() outgrows backticks in the code', () => {
  assert.strictEqual(C.fenced('a\n```\nb', 'md'), '````md\na\n```\nb\n````');
});

// ------------------------------------------------------------------ content script, end to end

test('content script: context, list, copy, Markdown ZIP, filters, HTML, PDF, batch and page fallback', async () => {
  const conv = fixture();
  const OTHER = '7a7a7a7a-0000-1111-2222-333344445555';
  let listener = null;
  const sent = [];
  const blobs = [];
  const downloads = [];
  const pageImages = [];
  const stored = {};
  let heroOnlyOnPage = false;

  globalThis.chrome = {
    runtime: {
      id: 'test-extension',
      onMessage: { addListener: fn => { listener = fn; } },
      sendMessage: async message => {
        sent.push(message);
        if (message.type === 'gptx:fetch-binary') { // stands in for the service worker
          if (message.url === 'https://files.oaiusercontent.com/shot.png?sig=1') return { ok: true, mime: 'image/png', base64: PNG.toString('base64') };
          const web = {
            'https://images.openai.com/static-rsc-4/THUMB1': [THUMB1, 'image/jpeg'],
            'https://images.openai.com/static-rsc-4/FULL2': [FULL2, 'application/octet-stream'],
            'https://images.openai.com/static-rsc-4/CARD3': [CARD3, 'image/jpeg'],
            'https://images.openai.com/static-rsc-4/Z1T': [ZELDA, 'image/jpeg']
          }[message.url];
          if (web) return { ok: true, mime: web[1], base64: web[0].toString('base64') };
          return { ok: false, error: 'not found' };
        }
        if (message.type === 'gptx:print') return { ok: true };
        return undefined;
      }
    },
    storage: { sync: { get: async defaults => Object.assign({}, defaults, stored), set: async () => {} } }
  };
  globalThis.location = new URL(`https://chatgpt.com/c/${ID}`);
  globalThis.CSS = { escape: s => s };
  const element = tag => ({
    tagName: String(tag).toUpperCase(), style: {}, className: '', textContent: '', innerHTML: '', attributes: {},
    setAttribute(k, v) { this.attributes[k] = String(v); },
    getAttribute(k) { return k in this.attributes ? this.attributes[k] : null; },
    removeAttribute(k) { delete this.attributes[k]; },
    classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
    appendChild(child) { return child; },
    remove() {},
    querySelector() { return element('div'); },
    querySelectorAll() { return []; },
    attachShadow() { this.shadowRoot = element('shadow'); return this.shadowRoot; },
    click() { downloads.push(this.download); }
  });
  const link = element('a');
  link.setAttribute('href', `/c/${OTHER}`);
  link.innerText = 'Other chat\n2 days ago';
  globalThis.document = {
    title: 'Landing page mockup - ChatGPT',
    documentElement: element('html'),
    createElement: element,
    querySelector: selector => (selector === 'main' ? main : null),
    querySelectorAll: selector => (selector.startsWith('a[') ? [link] : selector === 'img' ? pageImages : [])
  };
  const main = { querySelectorAll: selector => (selector === 'img' ? pageImages : []) };
  const picture = (src, width, height, alt) => ({ currentSrc: src, src, naturalWidth: width, naturalHeight: height,
    complete: width > 0, alt: alt || '', getAttribute: () => null });
  URL.createObjectURL = blob => { blobs.push(blob); return `blob:test/${blobs.length}`; };
  URL.revokeObjectURL = () => {};

  const calls = [];
  const blobPictures = {
    'blob:https://chatgpt.com/page-only': ON_PAGE,
    'blob:https://chatgpt.com/chart-copy': CHART,
    'blob:https://chatgpt.com/lazy-icon': Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3])
  };
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).startsWith('blob:')) {
      const bytes = blobPictures[url];
      return bytes ? new Response(bytes, { headers: { 'content-type': 'image/jpeg' } }) : new Response('gone', { status: 404 });
    }
    const u = new URL(url, 'https://chatgpt.com');
    calls.push({ path: u.pathname + u.search, auth: init.headers && init.headers.Authorization });
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const id = u.searchParams.get('id');
    if (u.pathname === '/api/auth/session') return json({ accessToken: 'TOKEN' });
    if (u.pathname === `/backend-api/conversation/${ID}`) return json(conv);
    if (u.pathname === `/backend-api/conversation/${ID}/textdocs`) return new Response('not found', { status: 404 });
    if (u.pathname === `/backend-api/conversation/${RICH_ID}`) return json(richFixture());
    if (u.pathname === '/backend-api/files/download/file_00000000CHART') return json({ status: 'success', download_url: '/backend-api/estuary/content?id=file_00000000CHART&sig=3' });
    if (u.pathname === '/backend-api/estuary/content' && id === 'file_00000000CHART') return new Response(CHART, { headers: { 'content-type': 'image/png' } });
    if (u.pathname === '/backend-api/files/download/file-SHOT123') return json({ status: 'success', download_url: 'https://files.oaiusercontent.com/shot.png?sig=1', file_name: 'shot.png' });
    if (u.pathname === '/backend-api/files/download/file-BRIEF9') return json({ status: 'success', download_url: '/backend-api/estuary/content?id=file-BRIEF9&sig=2' });
    if (u.pathname === '/backend-api/estuary/content' && id === 'file-BRIEF9') return new Response(PDF, { headers: { 'content-type': 'application/octet-stream' } });
    if (u.pathname === '/backend-api/estuary/content' && id === 'file_00000000HERO') {
      if (heroOnlyOnPage && u.searchParams.get('sig') !== 'page') return new Response('gone', { status: 404 });
      return new Response(WEBP, { headers: { 'content-type': 'image/webp' } });
    }
    if (u.pathname === '/backend-api/conversations') return json({ items: [{ id: ID, title: 'Landing page mockup', update_time: 1765368000 }], total: 1 });
    return new Response('not found', { status: 404 });
  };

  require(path.join(EXT, 'lib', 'chatgpt-api.js'));
  require(path.join(EXT, 'content.js'));
  assert(listener, 'the content script listens for messages');
  const ask = message => new Promise(resolve => assert.strictEqual(listener(message, {}, resolve), true));
  const lastDone = () => sent.filter(m => m.type === 'gptx:progress' && m.done).pop();
  const saveZip = async (index, name) => {
    const file = tmp(name);
    fs.writeFileSync(file, Buffer.from(await blobs[index].arrayBuffer()));
    execFileSync('unzip', ['-tq', file]);
    return file;
  };

  const ctx = await ask({ type: 'gptx:context' });
  assert.strictEqual(ctx.conversationId, ID);
  assert.strictEqual(ctx.title, 'Landing page mockup');
  assert.deepStrictEqual(ctx.links, [{ id: OTHER, title: 'Other chat' }]);

  const list = await ask({ type: 'gptx:list', offset: 0, limit: 50 });
  assert.strictEqual(list.items[0].id, ID);
  assert.strictEqual(list.total, 1);
  assert.strictEqual(calls.find(c => c.path.startsWith('/backend-api/conversations')).auth, 'Bearer TOKEN');

  const copy = await ask({ type: 'gptx:markdown', id: 'current', options: { includeUser: true, includeAssistant: true } });
  assert(copy.ok && copy.markdown.includes('is not included in this text'));
  assert(copy.markdown.includes('## Canvas documents (final versions)'));
  const copyMine = await ask({ type: 'gptx:markdown', id: 'current', options: { includeAssistant: false } });
  assert(!copyMine.markdown.includes('## ChatGPT'));

  // Markdown ZIP of the open conversation; a second request while it runs is refused.
  const first = ask({ type: 'gptx:export', ids: 'current', options: { format: 'md' } });
  const second = ask({ type: 'gptx:export', ids: 'current', options: { format: 'md' } });
  assert.deepStrictEqual(await first, { ok: true, started: true });
  assert.strictEqual((await second).ok, false);
  await waitFor(() => blobs.length === 1);
  const zipFile = await saveZip(0, 'single.zip');
  const names = zipNames(zipFile);
  const folder = names[0].split('/')[0];
  assert(/^\d{4}-\d{2}-\d{2}-landing-page-mockup$/.test(folder), folder);
  assert.deepStrictEqual(names.map(n => n.slice(folder.length + 1)).sort(),
    ['attachments/brief-v2.pdf', 'canvas/hero-mockup.html', 'conversation.md', 'images/01-shot.png', 'images/02-generated.webp']);
  assert.strictEqual(downloads[0], `${folder}.zip`);
  assert.deepStrictEqual(zipRead(zipFile, `${folder}/images/01-shot.png`), PNG);
  assert.deepStrictEqual(zipRead(zipFile, `${folder}/images/02-generated.webp`), WEBP);
  assert.deepStrictEqual(zipRead(zipFile, `${folder}/attachments/brief-v2.pdf`), PDF);
  assert.strictEqual(zipRead(zipFile, `${folder}/canvas/hero-mockup.html`).toString(), '<!DOCTYPE html>\n<h1>Hej $name</h1>\n<p>Pris: 49 kr.</p>');
  const md = zipRead(zipFile, `${folder}/conversation.md`).toString();
  assert(md.includes('![Image 1 (shot.png)](images/01-shot.png)'));
  assert(md.includes('[Brief v2.pdf](attachments/brief-v2.pdf)'));
  assert(lastDone().text.startsWith(`Saved ${folder}.zip\n8 turns, 2 images, 1 canvas`), lastDone().text);

  // Only my messages, with an HTML copy (a saved setting) in the folder.
  stored.includeHtml = true;
  await ask({ type: 'gptx:export', ids: 'current', options: { format: 'md', includeUser: true, includeAssistant: false } });
  await waitFor(() => blobs.length === 2);
  const mineFile = await saveZip(1, 'mine.zip');
  assert.deepStrictEqual(zipNames(mineFile).map(n => n.slice(folder.length + 1)).sort(),
    ['attachments/brief-v2.pdf', 'conversation.html', 'conversation.md', 'images/01-shot.png']);
  const mine = zipRead(mineFile, `${folder}/conversation.md`).toString();
  assert(!mine.includes('## ChatGPT') && mine.includes('Make a hero image.'));
  delete stored.includeHtml;

  // One self-contained HTML file.
  await ask({ type: 'gptx:export', ids: 'current', options: { format: 'html' } });
  await waitFor(() => blobs.length === 3);
  const html = await blobs[2].text();
  assert(html.includes('src="data:image/png;base64,'));
  assert(html.includes('src="data:image/webp;base64,'));
  assert(html.includes('<iframe class="preview"'));
  assert(html.includes('Attachment: Brief v2.pdf'));
  assert.strictEqual(downloads[2], `${folder}.html`);

  // PDF: the page goes to the service worker, which opens the print view.
  await ask({ type: 'gptx:export', ids: 'current', options: { format: 'pdf' } });
  await waitFor(() => sent.some(m => m.type === 'gptx:print'));
  await waitFor(() => lastDone() && lastDone().text.startsWith('Opened the print view'));
  const print = sent.find(m => m.type === 'gptx:print');
  assert.strictEqual(print.title, folder);
  assert(print.html.includes('src="data:image/webp;base64,'));
  assert(print.html.includes('@media print'));
  assert.strictEqual(blobs.length, 3, 'a PDF export downloads nothing itself');

  // Several conversations as Markdown, one of them missing.
  await ask({ type: 'gptx:export', ids: [ID, ID, 'missing-conversation'], options: { format: 'md' } });
  await waitFor(() => blobs.length === 4, 15000);
  const batchFile = await saveZip(3, 'batch.zip');
  const batchNames = zipNames(batchFile);
  const root = batchNames[0].split('/')[0];
  assert(/^chatgpt-export-\d{4}-\d{2}-\d{2}-\d{4}$/.test(root), root);
  assert(batchNames.includes(`${root}/README.md`));
  assert(batchNames.includes(`${root}/${folder}/conversation.md`));
  assert(batchNames.includes(`${root}/${folder}-2/conversation.md`));
  const readme = zipRead(batchFile, `${root}/README.md`).toString();
  assert(readme.includes(`(${folder}-2/conversation.md)`), readme);
  assert(readme.includes('`missing-conversation` could not be exported'), readme);
  assert(lastDone().text.includes('2 conversations (1 failed)'), lastDone().text);

  // Several conversations as HTML: a ZIP of HTML files.
  await ask({ type: 'gptx:export', ids: [ID, ID], options: { format: 'html' } });
  await waitFor(() => blobs.length === 5, 15000);
  const htmlBatch = zipNames(await saveZip(4, 'html-batch.zip'));
  const htmlRoot = htmlBatch[0].split('/')[0];
  assert.deepStrictEqual(htmlBatch.map(n => n.slice(htmlRoot.length + 1)).sort(), [`${folder}-2.html`, `${folder}.html`, 'README.md'].sort());

  // The generated image can no longer be fetched by id: read the copy the page shows.
  heroOnlyOnPage = true;
  pageImages.push(picture('https://chatgpt.com/backend-api/estuary/content?id=file_00000000HERO&sig=page', 1536, 1024, 'Generated image 1'));
  await ask({ type: 'gptx:export', ids: 'current', options: { format: 'md' } });
  await waitFor(() => blobs.length === 6);
  const fallbackFile = await saveZip(5, 'fallback.zip');
  assert.deepStrictEqual(zipRead(fallbackFile, `${folder}/images/02-generated.webp`), WEBP);
  assert.strictEqual(zipNames(fallbackFile).filter(n => n.includes('/images/')).length, 2, 'the page copy is not added twice');

  // A rich answer: ChatGPT's Markdown copy, pictures from images.openai.com, a chart from
  // code, and pictures the page shows that the data does not mention.
  heroOnlyOnPage = false;
  globalThis.location = new URL(`https://chatgpt.com/c/${RICH_ID}`);
  pageImages.length = 0;
  pageImages.push(
    picture('blob:https://chatgpt.com/page-only', 800, 600, 'Billede vedhæftet af bruger'),
    picture('blob:https://chatgpt.com/page-only', 800, 600, 'Billede vedhæftet af bruger'),
    picture('blob:https://chatgpt.com/chart-copy', 800, 600, 'Chart'),
    picture('https://images.openai.com/static-rsc-4/FULL1?purpose=fullsize', 400, 400, 'Millenium'),
    picture('https://chatgpt.com/avatar.png', 24, 24, 'Avatar'),
    picture('blob:https://chatgpt.com/lazy-icon', 0, 0, '')
  );
  const sentBefore = sent.length;
  await ask({ type: 'gptx:export', ids: 'current', options: { format: 'md' } });
  const running = await ask({ type: 'gptx:context' });
  assert.strictEqual(typeof running.ratio, 'number', 'the popup can show how far the export is');
  await waitFor(() => blobs.length === 7);
  const richFile = await saveZip(6, 'rich.zip');
  const richNames = zipNames(richFile);
  const richFolder = richNames[0].split('/')[0];
  assert(/^\d{4}-\d{2}-\d{2}-forslag-til-e-trommesaet$/.test(richFolder), richFolder);
  assert.deepStrictEqual(richNames.map(n => n.slice(richFolder.length + 1)).sort(), [
    'conversation.md',
    'images/01-millenium-mps-1000.jpg',
    'images/02-alesis-nitro-max.webp',
    'images/03-descubre-tras-1-155-horas.jpg',
    'images/04-zelda-tp.jpg',
    'images/05-generated.png',
    'images/06-billede-vedhaeftet-af-bruger.jpg'
  ]);
  assert.deepStrictEqual(zipRead(richFile, `${richFolder}/images/01-millenium-mps-1000.jpg`), THUMB1);
  assert.deepStrictEqual(zipRead(richFile, `${richFolder}/images/02-alesis-nitro-max.webp`), FULL2, 'the full size when the small copy fails');
  assert.deepStrictEqual(zipRead(richFile, `${richFolder}/images/05-generated.png`), CHART);
  assert.deepStrictEqual(zipRead(richFile, `${richFolder}/images/06-billede-vedhaeftet-af-bruger.jpg`), ON_PAGE);
  const richMd = zipRead(richFile, `${richFolder}/conversation.md`).toString();
  assert(richMd.includes('Millenium MPS-1000 E-Drum Set er stille nok. [Se hos Thomann](https://chatgpt.com/?hints=search&q=Millenium+MPS-1000) ([Thomann](https://www.thomann.de/mps1000))'), richMd);
  assert(richMd.includes('![Millenium MPS-1000](images/01-millenium-mps-1000.jpg)\n\n_Source: [shop.example](https://shop.example/drum)_\n\nMere tekst om Jobeky.'), richMd);
  assert(richMd.includes('Her er et par billeder:\n\n![Zelda TP](images/04-zelda-tp.jpg)'), richMd);
  assert(richMd.includes('## Images shown in ChatGPT\n\n_Shown on the ChatGPT page, but not linked from the conversation above._\n\n![Billede vedhæftet af bruger](images/06-billede-vedhaeftet-af-bruger.jpg)'), richMd);
  for (const bad of ['<row', '<AsyncImage', '{turn1', 'turn1product0', 'image_group']) assert(!richMd.includes(bad), `no ${bad} in the text`);
  assert(!PRIVATE_USE.test(richMd));
  const fetched = sent.slice(sentBefore).filter(m => m.type === 'gptx:fetch-binary').map(m => m.url);
  assert(!fetched.some(url => url.includes('FULL1')), 'a picture already in the data is not fetched again from the page');
  assert(fetched.includes('https://images.openai.com/static-rsc-4/FULL2'));
  const ratios = sent.slice(sentBefore).filter(m => m.type === 'gptx:progress' && !m.done).map(m => m.ratio);
  assert(ratios.length > 3 && ratios.every(r => typeof r === 'number' && r >= 0 && r <= 1), JSON.stringify(ratios));
  assert(ratios.every((r, k) => k === 0 || r >= ratios[k - 1]), `the bar only moves forward: ${ratios}`);
  assert.strictEqual(ratios[ratios.length - 1], 1);

  // The same as one HTML file: pictures inside, no UI description in the text.
  await ask({ type: 'gptx:export', ids: 'current', options: { format: 'html' } });
  await waitFor(() => blobs.length === 8);
  const richHtml = await blobs[7].text();
  assert(richHtml.includes('<figure class="img-web"><img src="data:image/jpeg;base64,'), 'web pictures are embedded');
  assert(richHtml.includes('<figure class="img-page"><img src="data:image/jpeg;base64,'), 'page pictures are embedded');
  assert(richHtml.includes('1. Mit førstevalg') && !richHtml.includes('1\\.'), 'Markdown escapes are resolved');
  for (const bad of ['&lt;row', '&lt;AsyncImage', '{turn1', 'turn1product0']) assert(!richHtml.includes(bad), `no ${bad} in the page`);

  // Only my messages: the page's pictures belong to no side and are left out.
  await ask({ type: 'gptx:export', ids: 'current', options: { format: 'md', includeAssistant: false } });
  await waitFor(() => blobs.length === 9);
  assert.deepStrictEqual(zipNames(await saveZip(8, 'rich-mine.zip')).map(n => n.split('/').slice(1).join('/')), ['conversation.md']);
});

// ------------------------------------------------------------------ service worker

test('service worker: allowed hosts only, print view, injects into old tabs', async () => {
  let onMessage = null;
  let onCommand = null;
  const injected = [];
  const toTab = [];
  const created = [];
  globalThis.importScripts = file => require(path.join(EXT, file));
  globalThis.chrome = {
    runtime: {
      id: 'ext-id',
      onMessage: { addListener: fn => { onMessage = fn; } },
      getURL: p => `chrome-extension://ext-id/${p}`
    },
    commands: { onCommand: { addListener: fn => { onCommand = fn; } } },
    tabs: {
      query: async () => [{ id: 7, url: 'https://chatgpt.com/c/abc' }],
      create: async details => { created.push(details); return { id: 99 }; },
      sendMessage: async (tabId, message) => {
        toTab.push(message);
        if (toTab.length === 1) throw new Error('Could not establish connection. Receiving end does not exist.');
        return { ok: true, started: true };
      }
    },
    scripting: { executeScript: async details => { injected.push(details); } }
  };
  globalThis.fetch = async url => (url === 'https://files.oaiusercontent.com/a.png?sig=1'
    ? new Response(PNG, { headers: { 'content-type': 'image/png' } })
    : new Response('denied', { status: 403 }));
  require(path.join(EXT, 'background.js'));

  const call = (message, sender = { id: 'ext-id' }) => new Promise(resolve => {
    if (!onMessage(message, sender, resolve)) resolve('ignored');
  });
  const ok = await call({ type: 'gptx:fetch-binary', url: 'https://files.oaiusercontent.com/a.png?sig=1' });
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.mime, 'image/png');
  assert.deepStrictEqual(Buffer.from(ok.base64, 'base64'), PNG);
  assert.strictEqual((await call({ type: 'gptx:fetch-binary', url: 'https://evil.example.com/a.png' })).ok, false);
  assert.strictEqual((await call({ type: 'gptx:fetch-binary', url: 'http://files.oaiusercontent.com/a.png' })).ok, false);
  assert.strictEqual(await call({ type: 'gptx:fetch-binary', url: 'https://files.oaiusercontent.com/a.png?sig=1' }, { id: 'someone-else' }), 'ignored');

  const opened = await call({ type: 'gptx:print', html: '<html><body>Hi</body></html>', title: 'my-chat' }, { id: 'ext-id', tab: { id: 3, index: 4 } });
  assert.strictEqual(opened.ok, true);
  assert.strictEqual(created[0].index, 5);
  assert.strictEqual(created[0].openerTabId, 3);
  const jobId = created[0].url.split('#')[1];
  assert(created[0].url.startsWith('chrome-extension://ext-id/print.html#'));
  assert.deepStrictEqual(await call({ type: 'gptx:print-job', id: jobId }), { ok: true, html: '<html><body>Hi</body></html>', title: 'my-chat' });
  assert.strictEqual((await call({ type: 'gptx:print-job', id: 'unknown' })).ok, false);

  await onCommand('export-current');
  assert.deepStrictEqual(injected[0].files, globalThis.GPTX_CONTENT_FILES);
  assert.deepStrictEqual(toTab[1], { type: 'gptx:export', ids: 'current' });
});

test('manifest, pages and scripts agree with each other', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));
  const files = [
    manifest.background.service_worker,
    manifest.action.default_popup,
    manifest.options_ui.page,
    'print.html',
    ...manifest.content_scripts[0].js,
    ...Object.values(manifest.icons)
  ];
  for (const file of files) assert(fs.existsSync(path.join(EXT, file)), `missing ${file}`);
  assert.deepStrictEqual(manifest.content_scripts[0].js, globalThis.GPTX_CONTENT_FILES);
  for (const page of ['popup', 'options', 'print']) {
    const html = fs.readFileSync(path.join(EXT, `${page}.html`), 'utf8');
    for (const ref of [...html.matchAll(/(?:src|href)="([^"#:]+)"/g)].map(m => m[1])) {
      assert(fs.existsSync(path.join(EXT, ref)), `${page}.html points at missing ${ref}`);
    }
    const js = fs.readFileSync(path.join(EXT, `${page}.js`), 'utf8');
    for (const id of [...js.matchAll(/\$\('#([\w-]+)'\)|getElementById\('([\w-]+)'\)/g)].map(m => m[1] || m[2])) {
      assert(html.includes(`id="${id}"`), `${page}.js uses #${id}, which ${page}.html does not have`);
    }
  }
  const options = fs.readFileSync(path.join(EXT, 'options.html'), 'utf8');
  for (const key of Object.keys(globalThis.GPTX_DEFAULTS).filter(k => k !== 'format')) {
    assert(options.includes(`id="opt-${key}"`), `option ${key} has no input on the options page`);
  }
  for (const value of ['md', 'html', 'pdf']) {
    assert(options.includes(`name="format" value="${value}"`), `options page lacks format ${value}`);
    assert(fs.readFileSync(path.join(EXT, 'popup.html'), 'utf8').includes(`name="format" value="${value}"`), `popup lacks format ${value}`);
  }
});

(async () => {
  let failed = 0;
  for (const { name, fn } of tests) {
    try {
      await fn();
      console.log(`ok    ${name}`);
    } catch (err) {
      failed += 1;
      console.log(`FAIL  ${name}\n      ${String((err && err.stack) || err).split('\n').slice(0, 6).join('\n      ')}`);
    }
  }
  console.log(`\n${tests.length - failed}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
