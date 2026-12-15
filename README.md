# ChatGPT Grabber

A Chrome extension that exports a whole ChatGPT conversation — every message, the images, the canvas documents and the attached files — as **Markdown, HTML or PDF**.

Built for one job above all: taking an idea you shaped in ChatGPT over to **Claude** with the complete conversation as context, not a summary. Drop the export into a new Claude chat, a Claude project or a repo for Claude Code, and Claude starts where the conversation left off: what was decided, which mockups were drawn, which questions are still open.

It grew out of [`script.js`](script.js), a console script that saves the open conversation as one HTML file.

## From a ChatGPT idea to Claude

**1. Export the conversation.** Open it on chatgpt.com, click the extension's icon and keep the default format, **Markdown**. You get a ZIP:

```
2026-12-10-landing-page-mockup/
  conversation.md     the whole conversation, start here
  images/             every image in it: uploads, generated images, charts
  canvas/             the final version of each canvas document
  attachments/        the PDFs and documents you attached
```

`conversation.md` is the full chat, turn by turn, with the images linked where they appeared and the final canvas documents at the end. That one file plus `images/` is the complete context.

**2. Give it to Claude** — wherever the work continues:

| Where | How |
|---|---|
| **A new Claude chat** | Attach `conversation.md` and the images from `images/`. For text only, *Copy as Markdown* in the popup and paste. |
| **A Claude project** | Add `conversation.md`, the images and the `canvas/` files to the project's knowledge. Every chat in the project then starts with the idea's history. Several conversations about the same idea? Export them together with *Several conversations*: one ZIP, with a `README.md` that indexes them. |
| **A repo, for Claude Code** | Unzip into, say, `docs/ideas/<idea>/` and commit it. Claude Code reads `conversation.md` and the images straight from the repo, and so does everyone else on the team. |

**3. Start the conversation.** For example:

> This is my ChatGPT conversation about *<idea>*: `conversation.md`, with the images and canvas files it refers to. Read all of it. Then tell me what we decided, what is still open, and what you would build first.

### Which format for what

| Format | Best for |
|---|---|
| **Markdown** (default) | Claude and repos. Text, images, canvases and attachments as separate files, small and searchable. |
| **HTML** | Reading and sharing. One self-contained file with the images inside; HTML canvases get a live preview. |
| **PDF** | Archiving, printing, or attaching as a single document anywhere. Made through Chrome's print dialog (*Save as PDF*). |

## Install

The extension isn't in the Chrome Web Store, so you load it from this folder:

1. Open `chrome://extensions` and turn on **Developer mode** (top right).
2. Click **Load unpacked** and choose the [`extension/`](extension) folder.
3. Pin the icon: the puzzle piece in the toolbar, then the pin.

If ChatGPT was already open, there's no need to reload the tab: the popup injects the exporter itself.

**Updating:** after a `git pull`, click the reload arrow on the extension's card in `chrome://extensions`, then reload the ChatGPT tab. Until you do, the tab keeps running the old version.

## Using it

Open a conversation on chatgpt.com and click the icon.

- **Include**: *My messages*, *ChatGPT's replies*, or both. Both gives the whole chat; one gives only that side. Images, files and canvases go with the messages they belong to.
- **Format**: Markdown, HTML or PDF (see above).
- **Copy as Markdown** puts the text on the clipboard, ready to paste into Claude. Uploaded and generated images aren't included (use the Markdown export for those); images from the web stay as links.
- **Several conversations**: pick your latest chats, the chats of a ChatGPT project, or the conversations linked on the page. You get one ZIP, with a `README.md` as its index.
- **Shortcut:** <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>E</kbd> (<kbd>⌥</kbd><kbd>⇧</kbd><kbd>E</kbd> on a Mac) exports the open conversation with your saved settings. Change it at `chrome://extensions/shortcuts`.
- **Progress:** while an export fetches images and files, a bar shows how far it has come, at the bottom right of the ChatGPT page and in the popup.

**More options** opens the settings page:

| Setting | What it does |
|---|---|
| Your name | Shown above your messages instead of "User" |
| Download attached files | PDFs and documents attached to messages go in `attachments/`. Files over 50 MB are skipped |
| Write canvas documents into conversation.md | The final version of each canvas at the end of the Markdown, so one file holds all the text. They're always in `canvas/` too |
| Add conversation.html | A copy for reading in a browser, next to the Markdown |
| Reasoning summaries | The "thinking" summaries some models show |
| Tool calls and their output | Code ChatGPT ran, searches and similar steps |

## Inside the Markdown export

`conversation.md` starts with front matter (title, link to the conversation, model, dates), has one section per turn (`## Your name` / `## ChatGPT`), and ends with the final canvas documents. Images are linked relatively, and the prompt behind a generated image is written under it. Citations become plain links, and ChatGPT's hidden markers are removed.

Folder and file names are repo-friendly: lower case, hyphens, no spaces (æ, ø and å become ae, oe and aa).

### Where the images come from

ChatGPT keeps images in several places, so the extension looks in each:

- **Uploaded and generated images, and charts from code,** come through ChatGPT's file API. Like `script.js`, the extension searches the whole message for image pointers, including those in code output.
- **Product cards, image groups and link cards** live on `images.openai.com`. It fetches the small version ChatGPT itself shows, and the full size when the small one doesn't exist. Each image goes where ChatGPT shows it in the text; cards without a fixed place come after the reply, with a link to their source.
- **Images the page shows but the conversation's data doesn't mention** (the `blob:` images `script.js` picked up) come last, under *Images shown in ChatGPT*. That happens only for the open conversation, and only when the whole chat is exported. Images already included are filtered out by address and by content.

ChatGPT stores newer replies as a UI description (`<row>`, `<AsyncImage>` …) with a Markdown copy beside it. The extension uses the Markdown copy, so no markup ends up in the text, and ChatGPT's markers become names, links and images.

## Privacy

Everything happens in your browser, with your own ChatGPT session. Nothing is sent anywhere but chatgpt.com and OpenAI's own servers (its file storage and `images.openai.com`). There is no server, no analytics and no account.

| Permission | Why |
|---|---|
| `storage` | Your settings, synced with your Chrome profile |
| `scripting` | Runs the exporter in a ChatGPT tab that was already open |
| `clipboardWrite` | Copy as Markdown |
| `chatgpt.com`, `chat.openai.com` | Reads your conversations, through ChatGPT's web API |
| `*.oaiusercontent.com`, `*.blob.core.windows.net`, `images.openai.com` | Fetches the images and files from the servers OpenAI keeps them on |

## Limits

- The extension uses ChatGPT's internal web API, as `script.js` does. OpenAI can change it without notice. When an image can't be fetched through the API, the copy on the page is used, as long as the conversation is open.
- An image from `images.openai.com` that can't be fetched is left as a link.
- The final version of a canvas is rebuilt from ChatGPT's own edits. When an edit can't be replayed, the document says so.
- PDF goes through Chrome's print dialog, so you click *Save* yourself.
- The list of a project's chats uses an internal endpoint and may not work. Then the links on the page are used.

## Development

No build step and no dependencies: the folder Chrome loads is the source.

```
node test/run-tests.js      # 30 tests; needs Node 18+, unzip and python3
```

| File | What |
|---|---|
| `extension/manifest.json` | Manifest V3 |
| `extension/content.js` | Runs on chatgpt.com: fetches conversations, images and files, and saves the export |
| `extension/lib/chatgpt-api.js` | Calls to ChatGPT's web API, with your own session |
| `extension/lib/convert.js` | Conversation JSON to a model, Markdown, HTML and the print page |
| `extension/lib/markdown.js` | A small Markdown-to-HTML renderer |
| `extension/lib/zip.js` | A ZIP writer without dependencies |
| `extension/background.js` | The shortcut, the print view, and fetching from OpenAI's file servers |
| `extension/popup.*`, `options.*`, `print.*` | The popup, the settings page and the print view |
| `test/` | Tests with two made-up conversations: a classic one, and one with newer replies (cards, image groups, a chart) |
| `script.js` | The original console script |

### The console script

`script.js` needs no install: open a conversation on chatgpt.com, paste the script into the DevTools console, and it downloads the conversation as one HTML file with the images inside.

## License

[GPL-3.0](LICENSE).

ChatGPT Grabber is not affiliated with or endorsed by OpenAI. ChatGPT is a trademark of OpenAI.
