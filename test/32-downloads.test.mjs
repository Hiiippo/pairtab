// A held download is not there under its name before the owner allows it, however small it is and
// however long the owner takes. The download folder is the browser profile's own setting (harness):
// nothing here sets a download behaviour over DevTools, as nothing does in the owner's Chrome.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { connect, sleep, startBrowser, startServer, textOf, waitFor } from './harness.mjs';

let server, browser, a, admin;

before(async () => {
  server = await startServer();
  // One page may download many times here; Chrome's own question about that is not what is tested.
  browser = await startBrowser({ name: 'downloads', toolbar: true, prefs: { profile: { default_content_setting_values: { automatic_downloads: 1 } } } });
  a = await connect(browser, { name: 'downloads' });
  admin = await connect(browser, { name: 'admin' });
  await a.call('tabs_list', { createIfEmpty: true });
});

after(async () => {
  a?.close();
  admin?.close();
  await browser?.close();
  await server?.close();
});

const content = { http: ['tiny.bin', fs.readFileSync(new URL('./fixtures/file.bin', import.meta.url), 'utf8')], data: ['data.txt', 'hello'], blob: ['blob.txt', 'made here'] };
/** Everything in the download folder, hidden and temporary files included. */
const folder = () => fs.readdirSync(browser.downloads);
// Where Chrome keeps the bytes of a download that has no name yet: a hidden or .crdownload file, and
// on Windows also "<random id>.tmp". Nothing else counts as temporary.
const temporary = f => f.startsWith('.') || f.endsWith('.crdownload') ||
  (process.platform === 'win32' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/i.test(f));
const named = () => folder().filter(f => !temporary(f));
const questions = async () => (await admin.debug('questions')).structured;
const asked = () => waitFor(async () => (await questions())[0], { message: 'a download question', timeout: 8000 });
const answer = value => admin.debug('answer', { answer: value });
const audit = () => fs.readFileSync(path.join(browser.base, 'logs', 'audit.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(l => l.action === 'download');
const empty = () => waitFor(() => !folder().length, { message: `an empty folder, not ${folder()}`, timeout: 8000 });
const clear = () => folder().forEach(f => fs.rmSync(path.join(browser.downloads, f)));

async function download(kind) {
  clear();
  await a.call('navigate', { url: server.url('/downloads.html') });
  await a.call('run_js', { text: `document.getElementById("${kind}").click()` });
  return await asked();
}

async function saved(kind) {
  const [name, text] = content[kind];
  await waitFor(() => named().includes(name), { message: `${name}, not ${folder()}`, timeout: 8000 });
  await waitFor(() => fs.readFileSync(path.join(browser.downloads, name), 'utf8') === text, { message: 'its content' });
  await waitFor(() => folder().length === 1, { message: `${name} alone, not ${folder()}` });
  assert.deepEqual(folder(), [name]);
}

test('a tiny file is not in the folder before the owner answers, and nothing remains after "deny"', async () => {
  for (const kind of ['http', 'data', 'blob']) {
    await download(kind);
    // Long enough for three bytes many times over.
    await sleep(1500);
    assert.deepEqual(named(), [], `${kind}: in the folder before the answer`);
    await answer('deny');
    await empty();
  }
});

test('allowed at once, the file is saved under its name', async () => {
  for (const kind of ['http', 'data', 'blob']) {
    await download(kind);
    assert.deepEqual(named(), []);
    await answer('allow');
    await saved(kind);
  }
});

test('an owner who takes longer than Chrome waits: still not there, and saved after "allow"', { timeout: 120_000 }, async () => {
  for (const kind of ['http', 'data', 'blob']) {
    await download(kind);
    // Chrome itself gives up after 15 seconds.
    await sleep(17_000);
    assert.deepEqual(folder(), [], `${kind}: something in the folder`);
    await answer('allow');
    await saved(kind);
    await waitFor(() => audit().at(-1)?.approval === 'allowed' && audit().at(-1).result === 'ok', { message: 'the audit line' });
  }
});

test('well past the time an idle service worker lives: nothing is saved, and "deny" is heard', async () => {
  await download('data');
  await sleep(45_000);
  assert.deepEqual(folder(), []);
  assert.equal((await questions()).length, 1);
  await answer('deny');
  await waitFor(() => audit().at(-1)?.approval === 'denied', { message: 'the audit line' });
  assert.deepEqual(folder(), []);
});

test('Stop leaves nothing', async () => {
  await download('http');
  await a.debug('stop');
  await empty();
  await a.debug('resume');
});

test('unattended, a download of the agent’s is not saved', async () => {
  clear();
  await a.call('navigate', { url: server.url('/downloads.html') });
  a.ctx = { attended: false };
  await a.call('run_js', { text: 'document.getElementById("http").click()' });
  await waitFor(() => audit().at(-1)?.approval === 'needs_owner', { message: 'the audit line' });
  await empty();
  a.ctx = {};
});

test('the owner’s own download is not asked about or changed while an agent has tabs', async () => {
  clear();
  await admin.debug('open-user-tab', { url: server.url('/downloads.html').replace('127.0.0.1', 'localhost') });
  await sleep(500);
  const started = Date.now();
  await browser.inWorker(`chrome.tabs.query({ url: 'http://localhost/*' }).then(([t]) => chrome.scripting.executeScript({ target: { tabId: t.id }, func: () => document.getElementById('http').click() })).then(() => true)`);
  await saved('http');
  assert.ok(Date.now() - started < 3000);
  assert.deepEqual(await questions(), []);
});

test('if Chrome stops waiting before the hold ends, the owner and the agent are told it was not held', async () => {
  await download('data');
  // The worker is stuck for longer than Chrome waits, so the download finishes under its name.
  await browser.inWorker('setTimeout(() => { const end = Date.now() + 17_000; while (Date.now() < end); }, 0); true');
  await sleep(18_000);
  await empty();
  assert.match(textOf(await a.raw('page_text', {})), /had already finished before the owner answered, so it was not held/);
  await answer('deny');
  await waitFor(() => audit().at(-1)?.approval === 'denied, not held: already finished', { message: 'the audit line' });
});

test('an extension restart while a download is held: it is removed', async () => {
  // Only an extension installed as the owner installs it comes back after a reload.
  const other = await startBrowser({ name: 'downloads-restart', loadUnpacked: true });
  try {
    const agent = await connect(other, { name: 'downloads' });
    const boss = await connect(other, { name: 'admin' });
    await agent.call('tabs_list', { createIfEmpty: true });
    await agent.call('navigate', { url: server.url('/downloads.html') });
    await agent.call('run_js', { text: 'document.getElementById("http").click()' });
    await waitFor(async () => (await boss.debug('questions')).structured.length, { message: 'a download question' });
    await other.inWorker('setTimeout(() => chrome.runtime.reload(), 100); true');
    await sleep(2000);
    await waitFor(() => !fs.readdirSync(other.downloads).length, { message: `an empty folder, not ${fs.readdirSync(other.downloads)}` });
    agent.close();
    boss.close();
  } finally {
    await other.close();
  }
});
