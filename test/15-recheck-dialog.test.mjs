// Re-check finding E: a dialog that is replaced while the question is open is not accepted, even when
// the new one uses the same words.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { connect, sleep, startBrowser, startServer, textOf, waitFor } from './harness.mjs';

let server, browser, a, admin;
before(async () => {
  server = await startServer();
  browser = await startBrowser({ name: 'swap' });
  a = await connect(browser, { name: 'builder' });
  admin = await connect(browser, { name: 'admin' });
});
after(async () => { a?.close(); admin?.close(); await browser?.close(); await server?.close(); });

test('E approved dialog, then another dialog takes its place', async () => {
  await a.call('tab_new', { url: server.url('/recheck/dialog-swap.html') });
  const tabId = (await a.call('tabs_list', {})).structured.currentTabId;
  await sleep(800);
  const pending = a.raw('dialog', { accept: true });
  await waitFor(async () => (await admin.debug('questions')).structured.length);
  await admin.debug('owner-navigate', { tabId, url: server.url('/recheck/dialog-swap.html') });
  await sleep(1500);
  await admin.debug('answer', { answer: 'allow' });
  const r = await pending;
  assert.equal(r.isError, true, textOf(r));
  assert.match(textOf(r), /changed while waiting/);
  await a.call('dialog', { accept: false });
  assert.match(await a.text('page_text', {}), /dismissed second/);
});
