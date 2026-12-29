// Finding 2 variant: a table keeps its layout while the row behind an approved "Delete" changes
// (a list that reuses its rows). Asserts the SAFE outcome. Run like variants.test.mjs.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { connect, refOf, sleep, startBrowser, startServer, textOf, waitFor } from './harness.mjs';

let server, browser, a, admin;
before(async () => {
  server = await startServer();
  browser = await startBrowser({ name: 'rows' });
  a = await connect(browser, { name: 'builder' });
  admin = await connect(browser, { name: 'admin' });
});
after(async () => { a?.close(); admin?.close(); await browser?.close(); await server?.close(); });

test('V9b approved Delete, then the fixed-size row becomes another item', async () => {
  await a.call('tab_new', { url: server.url('/recheck/rows-fixed.html#go') });
  const s = await a.text('outline_page', {});
  const pending = a.raw('pointer', { action: 'left_click', ref: refOf(s, /button "Delete"/) });
  const [q] = await waitFor(async () => { const x = (await admin.debug('questions')).structured; return x.length && x; });
  console.log('QUESTION', JSON.stringify(q.card.rows));
  await sleep(3000);
  await admin.debug('answer', { answer: 'allow' });
  const r = await pending;
  const page = await a.text('page_text', {});
  assert.doesNotMatch(page, /removed/, `${textOf(r)} | ${page}`);
});
