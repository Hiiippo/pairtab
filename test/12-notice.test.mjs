// The first-run notice: enforced by the service worker, shown in the panel, re-readable and
// withdrawable from the settings page.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { openExtensionPage } from './extension-page.mjs';
import { connect, sleep, startBrowser, startServer, textOf, waitFor } from './harness.mjs';

let server, browser, a, admin, panel;

before(async () => {
  server = await startServer();
  browser = await startBrowser({ name: 'notice', fresh: true, extraArgs: ['--remote-debugging-port=0'] });
  a = await connect(browser, { name: 'builder' });
  admin = await connect(browser, { name: 'admin' });
  panel = await openExtensionPage(browser, 'ui/panel.html');
  await admin.debug('settings', { settings: { sitePolicy: 'allow' } });
});

after(async () => {
  panel?.close();
  a?.close();
  admin?.close();
  await browser?.close();
  await server?.close();
});

const text = () => panel.evaluate('document.body.innerText');
const shows = pattern => waitFor(async () => pattern.test(await text()), { message: String(pattern) });
const focused = () => panel.evaluate('document.activeElement.id');
const tabCount = () => panel.evaluate('chrome.tabs.query({}).then(t => t.length)');
const attachedCount = () => panel.evaluate('chrome.debugger.getTargets().then(t => t.filter(x => x.attached && x.tabId && !x.url.startsWith("chrome-extension")).length)');
const gate = name => panel.click(`[data-gate="${name}"]`);

const CALLS = [['tabs_list', { createIfEmpty: true }], ['tab_new', {}], ['navigate', { url: 'https://example.invalid/' }], ['outline_page', {}], ['page_text', {}], ['find', { query: 'x' }],
  ['pointer', { action: 'screenshot' }], ['form_input', { ref: 'ref_1', value: 'x' }], ['run_js', { text: '1' }], ['console_log', {}], ['network_log', {}], ['resize', { width: 800, height: 600 }], ['dialog', {}], ['sign_in', {}]];

async function refusesEverything(when) {
  const tabs = await tabCount();
  for (const [tool, args] of CALLS) {
    const r = await a.raw(tool, args);
    assert.equal(r.isError, true, `${when}: ${tool}`);
    assert.match(textOf(r), /accept the notice first/, `${when}: ${tool}`);
  }
  assert.equal(await tabCount(), tabs, `${when}: a tab was opened`);
  assert.equal(await attachedCount(), 0, `${when}: a debugger is attached`);
}

describe('first-run notice', () => {
  test('before acceptance every agent command is refused', async () => {
    await refusesEverything('at first run');
  });

  test('the panel shows the notice with focus on the heading, never on Accept', async () => {
    await shows(/Before agents can work in this browser/);
    assert.match(await text(), /Agents off/);
    assert.equal(await focused(), 'gate-h');
    assert.equal(await panel.evaluate('document.getElementById("panel").hidden'), true);
  });

  test('Not now keeps agents off; Read the notice brings it back; Escape means Not now', async () => {
    await gate('later');
    await shows(/Not accepted yet/);
    await refusesEverything('after Not now');
    await gate('review');
    await shows(/Before agents can work/);
    await panel.press('Escape', 'Escape', 27);
    await shows(/Not accepted yet/);
  });

  test('only the panel can accept', async () => {
    const settings = await openExtensionPage(browser, 'ui/settings.html', { width: 700 });
    try {
      const r = await settings.evaluate('chrome.runtime.sendMessage({ type: "hb-notice", action: "accept" })');
      assert.equal(r.ok, false);
    } finally {
      settings.close();
    }
    await refusesEverything('after an accept from the settings page');
  });

  test('Accept lets agents work, and the record holds version and time', async () => {
    await gate('review');
    await gate('accept');
    await waitFor(async () => (await panel.evaluate('document.getElementById("panel").hidden')) === false, { message: 'the normal panel' });
    const { notice } = await panel.evaluate('chrome.storage.local.get("notice")');
    assert.equal(notice.accepted, 4);
    assert.ok(notice.at > 0);
    assert.match(textOf(await a.call('tab_new', { url: server.url('/index.html') })), /Fixture home/);
  });

  test('a changed version or an unreadable record is asked again', async () => {
    for (const notice of [{ accepted: 0, at: 1 }, { accepted: 1, at: 1 }, { accepted: 2, at: 1 }, { accepted: 3, at: 1 }, 'garbage']) {
      await panel.evaluate(`chrome.storage.local.set({ notice: ${JSON.stringify(notice)} })`);
      await sleep(300);
      assert.match(textOf(await a.raw('page_text', {})), /accept the notice first/);
      await shows(/Before agents can work/);
      await gate('accept');
      await sleep(300);
      await a.call('page_text', {});
    }
  });

  test('it can be read again in settings and withdrawn there, which lets every tab go', async () => {
    const settings = await openExtensionPage(browser, 'ui/settings.html', { width: 700 });
    try {
      await waitFor(async () => settings.evaluate('!document.getElementById("withdraw").hidden'), { message: 'the withdraw button' });
      assert.match(await settings.evaluate('document.getElementById("notice").textContent'), /They act as you.*Opening the panel shares the tab.*Commands follow your Hermes settings.*you’re responsible/s);
      await settings.click('#withdraw');
      await waitFor(async () => (await attachedCount()) === 0, { message: 'every debugger detached' });
    } finally {
      settings.close();
    }
    await refusesEverything('after withdrawal');
    assert.equal((await admin.debug('tabs')).structured.tabs.filter(t => t.owner).length, 0);
    await shows(/Not accepted yet/);
  });
});
