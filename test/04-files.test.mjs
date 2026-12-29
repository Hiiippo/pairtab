import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { connect, refOf, startBrowser, startServer, textOf, waitFor } from './harness.mjs';

let server, browser, a, admin, dir;

before(async () => {
  server = await startServer();
  browser = await startBrowser({ name: 'files' });
  dir = path.join(browser.base, 'out');
  fs.mkdirSync(dir, { recursive: true });
  a = await connect(browser, { name: 'files' });
  admin = await connect(browser, { name: 'admin' });
  await a.call('tabs_list', { createIfEmpty: true });
});

after(async () => {
  a?.close();
  admin?.close();
  await browser?.close();
  await server?.close();
});

const js = async expr => textOf(await a.call('run_js', { text: expr }));
const file = (name, text) => ({ name, mimeType: 'text/plain', data: Buffer.from(text).toString('base64') });

async function decide(answer, tool, args) {
  const pending = a.raw(tool, args);
  const questions = await waitFor(async () => { const q = (await admin.debug('questions')).structured; return q.length && q; }, { message: 'an approval question' });
  await admin.debug('answer', { answer });
  return { question: questions[0], result: await pending };
}

describe('upload', () => {
  let ref;
  before(async () => {
    await a.call('navigate', { url: server.url('/upload.html') });
    ref = refOf(await a.text('outline_page', { filter: 'interactive' }), /Attachment/);
  });

  test('nothing is attached unless the owner allows it', async () => {
    const { question, result } = await decide('deny', 'upload_files', { ref, files: [file('a.txt', 'hello world')] });
    assert.equal(question.kind, 'upload');
    assert.match(JSON.stringify(question.card.rows), /a\.txt.*127\.0\.0\.1/);
    assert.equal(result.isError, true);
    assert.equal(await js('document.getElementById("files").textContent'), '');
  });

  test('allow once attaches the files', async () => {
    const { result } = await decide('allow', 'upload_files', { ref, files: [file('a.txt', 'hello world')] });
    assert.equal(result.isError, undefined, textOf(result));
    assert.equal(await js('document.getElementById("files").textContent'), 'a.txt:11:text/plain');
  });
});

describe('download', () => {
  test('a download from an agent tab is held for the owner', async () => {
    await a.call('navigate', { url: server.url('/download.html') });
    const link = refOf(await a.text('outline_page', { filter: 'interactive' }), /link "Get the report"/);
    await a.call('pointer', { action: 'left_click', ref: link });
    const questions = await waitFor(async () => { const q = (await admin.debug('questions')).structured; return q.length && q; }, { message: 'a download question' });
    assert.equal(questions[0].kind, 'download');
    await admin.debug('answer', { answer: 'deny' });
  });
});
