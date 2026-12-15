/* Print view for the PDF export. Shows the conversation and opens Chrome's print
   dialog, where "Save as PDF" makes the file (named after this page's title). */
'use strict';

(async () => {
  const status = document.getElementById('print-status');
  const id = location.hash.slice(1);
  let job = null;
  try {
    job = id ? await chrome.runtime.sendMessage({ type: 'gptx:print-job', id }) : null;
  } catch (e) {
    job = null;
  }
  if (!job || !job.ok) {
    status.textContent = (job && job.error) || 'Nothing to print. Export again from the extension.';
    return;
  }

  // Parse the export and move it into this page. DOMParser runs no scripts.
  const doc = new DOMParser().parseFromString(job.html, 'text/html');
  document.title = job.title || doc.title || 'ChatGPT export';
  for (const node of doc.head.querySelectorAll('style, meta[name="viewport"]')) {
    document.head.appendChild(document.importNode(node, true));
  }
  const body = document.importNode(doc.body, true);
  for (const img of body.querySelectorAll('img')) img.loading = 'eager';
  for (const details of body.querySelectorAll('details')) details.open = true;

  const bar = document.createElement('div');
  bar.className = 'print-bar';
  const text = document.createElement('span');
  text.textContent = 'In the print dialog, choose "Save as PDF" as the destination.';
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = 'Print or save as PDF';
  button.addEventListener('click', () => window.print());
  bar.append(text, button);
  body.prepend(bar);
  document.body.replaceWith(body);

  // Wait for every image, so none is missing from the PDF.
  await Promise.all([...document.images].map(img => (img.complete ? null : new Promise(resolve => {
    img.addEventListener('load', resolve, { once: true });
    img.addEventListener('error', resolve, { once: true });
  }))));
  await new Promise(resolve => setTimeout(resolve, 200));
  window.print();
})();
