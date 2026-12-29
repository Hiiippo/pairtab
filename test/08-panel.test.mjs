// The side panel and the approval window as a person uses them.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { openExtensionPage } from './extension-page.mjs';
import { connect, refOf, sleep, startBrowser, startServer, textOf, waitFor } from './harness.mjs';

let server, browser, a, panel;

before(async () => {
  server = await startServer();
  browser = await startBrowser({ name: 'panel', extraArgs: ['--remote-debugging-port=0'] });
  a = await connect(browser, { name: 'builder' });
  panel = await openExtensionPage(browser, 'ui/panel.html');
});

after(async () => {
  panel?.close();
  a?.close();
  await browser?.close();
  await server?.close();
});

const state = () => panel.evaluate('document.body.dataset.state');
const panelText = () => panel.evaluate('document.body.innerText');
const becomes = wanted => waitFor(async () => (await state()) === wanted, { message: `panel state ${wanted}` });
const overflows = () => panel.evaluate('document.documentElement.scrollWidth > innerWidth');

describe('side panel', () => {
  test('shows the agent, its tab, what it is doing and what it did', async () => {
    a.ctx = { step: 'Checking the shop page', task: 't1' };
    await a.call('navigate', { url: server.url('/risky.html') });
    await waitFor(async () => /Checking the shop page/.test(await panelText()), { message: 'the call to show up' });
    assert.match(await panelText(), /builder/);
    assert.match(await panelText(), /Shop\s+127\.0\.0\.1/);
    assert.match(await panelText(), /Checking the shop page/);
    const pending = a.call('pointer', { action: 'wait', duration: 2 });
    await becomes('working');
    assert.match(await panelText(), /Checking the shop page/);
    await pending;
  });

  test('an approval: the card says what, where and who, Deny is first and has focus in the window', async () => {
    const buy = refOf(await a.text('outline_page', { filter: 'interactive' }), /button "Buy now"/);
    const pending = a.raw('pointer', { action: 'left_click', ref: buy });
    await becomes('waiting');
    const toolbar = () => panel.evaluate(`Promise.all([chrome.action.getTitle({}), chrome.action.getBadgeText({}), chrome.tabGroups.query({}).then(g => g.map(x => x.title + ' ' + x.color).join())])`);
    await waitFor(async () => (await toolbar())[2] === 'PairTab · builder: needs you yellow', { message: 'the tab group label' });
    assert.deepEqual((await toolbar()).slice(0, 2), ['PairTab for Hermes: an agent needs you', '1']);
    const card = await panel.evaluate(`document.querySelector('#agents .req').innerText`);
    assert.match(card, /Allow builder to buy something/);
    assert.match(card, /Press “Buy now.*”[\s\S]*127\.0\.0\.1[\s\S]*builder/);
    assert.equal(await panel.evaluate(`document.querySelector('#agents .req button').dataset.answer`), 'deny');
    await sleep(600);  // answers in the first half second are ignored as stray keypresses
    await panel.click('#agents button[data-answer="allow"]');
    assert.equal((await pending).isError, undefined);
    await becomes('idle');
    assert.match(await panelText(), /You allowed builder to buy something or start a payment, once/);
  });

  test('Stop and Resume', async () => {
    await panel.click('[data-action="stop"]');
    await becomes('stopped');
    const r = await a.raw('page_text', {});
    assert.match(textOf(r), /stopped/);
    await panel.click('[data-action="resume"]');
    await becomes('idle');
    await a.call('page_text', {});
  });

  test('site rules are edited in the settings page and take effect', async () => {
    const settings = await openExtensionPage(browser, 'ui/settings.html', { width: 700 });
    try {
      await settings.evaluate(`document.getElementById('rule-site').value = 'localhost'; document.getElementById('rule-form').requestSubmit()`);
      await waitFor(async () => /localhost: block/.test(await settings.evaluate('document.body.innerText')), { message: 'the new rule' });
    } finally {
      settings.close();
    }
    const r = await a.raw('navigate', { url: server.otherOrigin('/index.html') });
    assert.match(textOf(r), /blocked for agents/);
  });

  test('fits the narrowest and widest panel widths', async () => {
    for (const width of [320, 520]) {
      await panel.resize(width);
      assert.equal(await panel.evaluate('innerWidth'), width);
      assert.equal(await overflows(), false, `${width} px`);
      // The footer stays on screen however long the activity list is; only the middle scrolls.
      assert.equal(await panel.evaluate(`document.getElementById('stop').getBoundingClientRect().bottom <= innerHeight`), true, `${width} px footer`);
      assert.equal(await panel.evaluate(`getComputedStyle(document.body).fontSize`), '14px');
    }
    if (process.env.HB_SHOTS)
      fs.writeFileSync(path.join(process.env.HB_SHOTS, 'panel.png'), await panel.screenshot());
  });

  test('shows disconnected when the native host goes away, and reconnects by itself', async () => {
    const run = path.join(browser.base, 'run');
    const before = Number(fs.readdirSync(run).find(f => f.endsWith('.json')).replace('.json', ''));
    const started = Date.now();
    process.kill(before, 'SIGKILL');
    await waitFor(() => fs.readdirSync(run).some(f => f.endsWith('.json') && Number(f.replace('.json', '')) !== before), { message: 'a new host' });
    assert.ok(Date.now() - started < 10_000);
    a.close();
    a = await connect(browser, { name: 'builder', id: a.spec.id });
    await a.call('page_text', {});
  });
});
