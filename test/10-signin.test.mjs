// "Sign in yourself": while the owner types a password or card, nothing on that tab can be read,
// captured or driven by an agent, until the owner presses Continue or Skip in an extension page.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { openExtensionPage } from './extension-page.mjs';
import { connect, refOf, root, sleep, startBrowser, startServer, textOf, waitFor } from './harness.mjs';

let server, browser, a, admin, panel;

before(async () => {
  server = await startServer();
  browser = await startBrowser({ name: 'signin', extraArgs: ['--remote-debugging-port=0'] });
  a = await connect(browser, { name: 'builder' });
  admin = await connect(browser, { name: 'admin' });
  panel = await openExtensionPage(browser, 'ui/panel.html');
});

after(async () => {
  panel?.close();
  a?.close();
  admin?.close();
  await browser?.close();
  await server?.close();
});

const WAITING = /waiting for the owner to sign in/;
const holds = async () => (await admin.debug('holds')).structured;
const currentTab = async () => (await a.call('tabs_list', {})).structured.currentTabId;
const release = answer => admin.debug('release-holds', { answer });
/** As a person would: the panel ignores clicks in the first half second after a request appears. */
async function answerInPanel(answer) {
  // The button of the request that is open now, not one the panel has not redrawn away yet.
  const [hold] = await holds();
  const button = `[data-key="${hold.id}:${answer}"]`;
  await waitFor(() => panel.evaluate(`!!document.querySelector('${button}')`), { message: button });
  await sleep(600);
  await panel.click(button);
}
const attached = tabId => panel.evaluate(`chrome.debugger.getTargets().then(ts => ts.some(t => t.tabId === ${tabId} && t.attached))`);

/** Every agent tool that reads or touches a tab. */
const refusedCalls = ref => [
  ['outline_page', {}], ['find', { query: 'Password' }], ['page_text', {}], ['wait_for', { text: 'Sign in', seconds: 1 }],
  ...['screenshot', 'left_click', 'right_click', 'double_click', 'triple_click', 'hover', 'scroll'].map(action => ['pointer', { action, coordinate: [10, 10] }]),
  ['pointer', { action: 'zoom', region: [0, 0, 100, 100] }], ['pointer', { action: 'type', text: 'x' }], ['pointer', { action: 'key', text: 'Tab' }],
  ['pointer', { action: 'left_click_drag', start_coordinate: [1, 1], coordinate: [9, 9] }], ['pointer', { action: 'scroll_to', ref }],
  ['form_input', { ref, value: 'x' }], ['upload_files', { ref, files: [{ name: 'a.txt', data: '', mimeType: 'text/plain' }] }],
  ['run_js', { text: 'document.getElementById("pw").value' }], ['console_log', {}], ['network_log', {}],
  ['dialog', { accept: false }], ['resize', { width: 800, height: 600 }],
  ['navigate', { url: 'back' }], ['navigate', { url: server.url('/index.html') }], ['tab_close', {}],
];

test('the refusal list below covers every tool the extension has', () => {
  const source = fs.readFileSync(path.join(root, 'extension/src/background/tools/index.ts'), 'utf8');
  const table = /const TOOLS[^{]*\{([\s\S]*?)\n\};/.exec(source)[1];
  const names = table.split('\n').map(l => l.trim().split(/[:,]/)[0]).filter(Boolean);
  // These read nothing from a held tab: tabs_list is checked for redaction, sign_in only waits.
  const exempt = ['tabs_list', 'tab_new', 'sign_in', '_session_end', '_turn_end', '_debug'];
  const covered = new Set(refusedCalls('ref_1').map(c => c[0]));
  assert.deepEqual(names.filter(n => !exempt.includes(n) && !covered.has(n)), []);
});

describe('waiting for sign-in', () => {
  let tabId, ref;

  before(async () => {
    await a.call('navigate', { url: server.url('/signin.html') });
    tabId = await currentTab();
    ref = refOf(await a.text('outline_page', { filter: 'interactive' }), /textbox "Password"/);
  });

  async function hold() {
    await a.call('pointer', { action: 'left_click', ref });
    const r = await a.raw('pointer', { action: 'type', text: 'hunter2' });
    assert.match(textOf(r), /password, card or security-code field.*asked to do it/);
    assert.equal((await holds()).length, 1);
  }

  async function assertAllRefused() {
    for (const [tool, args] of refusedCalls(ref)) {
      for (const explicit of [{}, { tabId }]) {
        if (tool === 'tab_close' && !explicit.tabId)
          continue;  // it always needs a tab id
        const r = await a.raw(tool, { ...args, ...explicit });
        assert.equal(r.isError, true, `${tool} ${JSON.stringify(args)}`);
        assert.match(textOf(r), WAITING, `${tool} ${JSON.stringify(args)}: ${textOf(r)}`);
        assert.equal(r.content.some(c => c.type === 'image'), false, tool);
      }
    }
  }

  test('typing into a password field starts it, and every read, capture and action is refused', async () => {
    await hold();
    assert.equal(await attached(tabId), false, 'no debugger, so no screenshots, console or network capture');
    await assertAllRefused();
    assert.equal(await attached(tabId), false);
    assert.match(await a.text('page_text', {}).catch(e => e.message), WAITING);
  });

  test('the tab list gives away no title or path, and other tabs still work', async () => {
    const list = await a.text('tabs_list', {});
    assert.match(list, /waiting for the owner to sign in/);
    assert.doesNotMatch(list, /signin\.html|"Sign in"/);
    await a.call('tab_new', { url: server.url('/index.html') });
    assert.match(await a.text('page_text', {}), /Fixture/);
    const js = await a.raw('run_js', { text: '1' });
    assert.match(textOf(js), WAITING, 'no script in the session while a tab is held');
    await a.call('tab_close', { tabId: await currentTab() });
    await a.call('tabs_list', {});
  });

  test('it survives an extension reload, Stop and Resume', async () => {
    await a.debug('simulate-reload');
    // A real reload drops the connection; the clients come back with the same session ids.
    const ids = [a.spec.id, admin.spec.id];
    a.close();
    admin.close();
    a = await connect(browser, { name: 'builder', id: ids[0] });
    admin = await connect(browser, { name: 'admin', id: ids[1] });
    await assertAllRefused();
    await a.debug('stop');
    await a.debug('resume');
    assert.match(textOf(await a.raw('page_text', { tabId })), WAITING);
    assert.equal(await attached(tabId), false);
  });

  test('the page has no button to end it, and a content script cannot', async () => {
    const id = (await holds())[0].id;
    // The overlay's closed shadow root, seen through the debugging protocol: Stop, but no answers.
    const html = await panel.pageHtml(/signin\.html/);
    assert.match(html, /Sign in yourself/);
    assert.match(html, /"data-action","stop"/);
    assert.doesNotMatch(html, /data-answer/);
    const fromPage = await panel.evaluate(`chrome.scripting.executeScript({ target: { tabId: ${tabId} }, args: ['${id}'],
      func: id => chrome.runtime.sendMessage({ type: 'hb-answer', id, answer: 'continue' }) }).then(r => r[0].result)`);
    assert.deepEqual(fromPage, { ok: false, error: 'not allowed' });
    assert.equal((await holds()).length, 1);
  });

  test('Continue in the panel ends it; what the page logged meanwhile is not replayed', async () => {
    await panel.evaluate(`chrome.scripting.executeScript({ target: { tabId: ${tabId} }, world: 'MAIN', func: () => { console.log('typed-while-signing-in'); } })`);
    await sleep(100);
    await waitFor(async () => /isn’t reading this page while you do/.test(await panel.evaluate('document.body.innerText')), { message: 'the request in the panel' });
    await answerInPanel('continue');
    await waitFor(async () => !(await holds()).length, { message: 'the hold to end' });
    assert.match(await a.text('page_text', {}), /Sign in/);
    await sleep(300);
    assert.doesNotMatch(await a.text('console_log', {}), /typed-while-signing-in/);
    await waitFor(async () => /You signed in yourself/.test(await panel.evaluate('document.body.innerText')), { message: 'the activity line' });
  });

  test('Skip ends it too', async () => {
    await hold();
    await answerInPanel('skip');
    await waitFor(async () => !(await holds()).length, { message: 'the hold to end' });
    await a.call('outline_page', {});
  });

  test('a popup the held tab opens is held with it and released with it', async () => {
    await hold();
    await panel.evaluate(`chrome.scripting.executeScript({ target: { tabId: ${tabId} }, world: 'MAIN', func: u => { const l = document.createElement('a'); l.href = u; l.target = '_blank'; l.rel = 'opener'; document.body.append(l); l.click(); }, args: ['${server.url('/form.html')}'] })`);
    await waitFor(async () => (await holds()).length === 2, { message: 'the popup to be held' });
    const popup = (await holds()).find(h => h.tabId !== tabId).tabId;
    assert.match(textOf(await a.raw('page_text', { tabId: popup })), WAITING);
    assert.equal(await attached(popup), false);
    await release('continue');
    assert.equal((await holds()).length, 0);
    await a.call('page_text', { tabId: popup });
    // It was opened as the owner would, so it is on screen; a tab on screen is not closed.
    await a.debug('activate', { tabId });
    await a.call('tab_close', { tabId: popup });
  });

  test('sign_in waits for the owner and reports what they chose', async () => {
    await a.call('navigate', { url: server.url('/signin.html'), tabId });
    const pending = a.text('sign_in', { seconds: 30, tabId });
    await waitFor(async () => (await holds()).length, { message: 'the hold' });
    await answerInPanel('continue');
    assert.match(await pending, /finished signing in/);
    await a.call('page_text', { tabId });
  });

  test('sign_in that runs out of time leaves the tab held', async () => {
    assert.match(await a.text('sign_in', { seconds: 0, tabId }), /Still waiting/);
    assert.match(textOf(await a.raw('page_text', { tabId })), WAITING);
    await release('skip');
    assert.match(await a.text('sign_in', { seconds: 0, tabId }), /skipped/);
    assert.equal((await holds()).length, 0);
  });

  test('closing the request window does not end it', async () => {
    await a.text('sign_in', { seconds: 0, tabId });
    const closed = await waitFor(() => panel.evaluate(`chrome.windows.getAll({ populate: true }).then(async ws => {
      const w = ws.find(w => w.tabs.some(t => t.url.includes('approval.html?id=signin_')));
      if (w) await chrome.windows.remove(w.id);
      return !!w;
    })`), { message: 'the request window' });
    assert.ok(closed);
    await sleep(200);
    assert.equal((await holds()).length, 1);
    await release('skip');
  });

  test('an unattended run is told it needs the owner, and nothing waits', async () => {
    a.ctx = { attended: false, task: 'cron' };
    try {
      assert.match(textOf(await a.raw('sign_in', { tabId })), /Needs the owner/);
      assert.equal((await holds()).length, 0);
    } finally {
      a.ctx = {};
    }
  });
});
