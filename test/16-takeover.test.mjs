// One tab group per agent: a new session takes over what an idle one left, and nothing else.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, before, describe, test } from 'node:test';
import { openExtensionPage } from './extension-page.mjs';
import { connect, sleep, startBrowser, startServer, textOf, waitFor } from './harness.mjs';

let server, browser, admin, panel, open = [];

before(async () => {
  server = await startServer();
  browser = await startBrowser({ name: 'takeover', extraArgs: ['--remote-debugging-port=0'] });
  admin = await connect(browser, { name: 'admin' });
  panel = await openExtensionPage(browser, 'ui/panel.html');
});

after(async () => {
  panel?.close();
  admin?.close();
  await browser?.close();
  await server?.close();
});

/** A conversation as the plugin opens it. */
async function conversation(name, options = {}) {
  const c = await connect(browser, { name, persistent: true, resume: true, ...options });
  open.push(c);
  return c;
}
/** The end of its turn: the plugin disconnects. */
async function endTurn(c) {
  c.close();
  await sleep(250);
}
const groups = async () => (await admin.debug('groups')).structured;
const groupsOf = async name => (await groups()).filter(g => new RegExp(`^(PairTab · |✓ )${name}( \\d+)?(:|$)`).test(g.title));
const titles = async name => (await groupsOf(name)).map(g => g.title.replace(/:.*/, '')).sort();
const allTabs = async () => (await admin.debug('tabs')).structured.tabs;
const mine = async c => (await c.call('tabs_list', {})).structured.tabs.map(t => t.tabId).sort();
const openPage = async (c, path) => (await c.call('tab_new', { url: server.url(path) })).structured.tabId;
/** Ends every session of the earlier test and removes its tabs, so names start at 1 again. */
async function clean() {
  open.splice(0).forEach(c => c.close());
  await sleep(250);
  for (const g of await groups())
    await panel.evaluate(`chrome.tabs.remove(${JSON.stringify(g.tabs)}).then(() => 1)`);
  await admin.debug('release-holds', { answer: 'skip' });
  await admin.debug('resume-all');
  await panel.evaluate(`chrome.storage.local.remove('leftover-groups').then(() => 1)`);
  await sleep(250);
}

describe('take-over', () => {
  test('run after run keeps one group, its tabs, and no number', async () => {
    let tabId;
    for (let run = 0; run < 4; run++) {
      const c = await conversation('builder');
      assert.equal(c.hello.session.name, 'builder', `run ${run}`);
      if (!run)
        tabId = await openPage(c, '/index.html');
      assert.deepEqual(await mine(c), [tabId], `run ${run}`);
      assert.match(await c.text('page_text', {}), /Fixture/);
      assert.deepEqual(await titles('builder'), ['PairTab · builder']);
      await endTurn(c);
    }
    await clean();
  });

  test('sessions at work together are isolated, take the lowest number, and merge afterwards', async () => {
    const a = await conversation('builder');
    const ta = await openPage(a, '/index.html');
    const b = await conversation('builder');
    assert.equal(b.hello.session.name, 'builder 2');
    assert.deepEqual(await mine(b), [], 'nothing of a working session is taken');
    assert.match(textOf(await b.raw('page_text', { tabId: ta })), /not in this session/);
    const tb = await openPage(b, '/form.html');

    // One ends while the other works: the next one reuses its group and number, several times over.
    await endTurn(b);
    for (let i = 0; i < 2; i++) {
      const c = await conversation('builder');
      assert.equal(c.hello.session.name, 'builder 2');
      assert.deepEqual(await mine(c), [tb]);
      await endTurn(c);
    }
    assert.deepEqual(await titles('builder'), ['PairTab · builder', 'PairTab · builder 2']);

    await endTurn(a);
    const d = await conversation('builder');
    assert.equal(d.hello.session.name, 'builder');
    assert.deepEqual(await mine(d), [ta, tb].sort());
    assert.deepEqual(await titles('builder'), ['PairTab · builder']);
    await clean();
  });

  test('a session that comes back drops its number', async () => {
    const a = await conversation('builder');
    await openPage(a, '/index.html');
    const b = await conversation('builder');
    await openPage(b, '/form.html');
    await endTurn(a);
    await endTurn(b);
    const again = await conversation('builder', { id: b.spec.id });
    assert.equal(again.hello.session.name, 'builder');
    assert.equal((await mine(again)).length, 2);
    await clean();
  });

  test('a session waiting for the owner is at work even without a connection', async () => {
    const a = await conversation('builder');
    await openPage(a, '/index.html');
    await admin.debug('settings', { settings: { sitePolicy: 'ask' } });
    const asked = a.raw('tab_new', { url: server.otherOrigin('/form.html') }).catch(() => {});
    await waitFor(async () => (await admin.debug('questions')).structured.length, { message: 'the question' });
    a.close();
    await sleep(250);
    const b = await conversation('builder');
    assert.deepEqual(await mine(b), []);
    await admin.debug('answer', { answer: 'deny' });
    await admin.debug('settings', { settings: { sitePolicy: 'allow' } });
    void asked;
    await clean();
  });

  test('"allow for this session" does not carry over', async () => {
    await admin.debug('settings', { settings: { sitePolicy: 'ask' } });
    const questions = async () => (await admin.debug('questions')).structured;
    const allow = async call => {
      await waitFor(async () => (await questions()).length, { message: 'the question' });
      await admin.debug('answer', { answer: 'once' });
      return await call;
    };
    const a = await conversation('builder');
    await allow(a.call('tab_new', { url: server.url('/index.html') }));
    await a.call('page_text', {});
    // The same conversation, next turn: still allowed.
    await endTurn(a);
    const same = await conversation('builder', { id: a.spec.id });
    await same.call('page_text', {});
    assert.equal((await questions()).length, 0);
    await endTurn(same);
    // Another conversation gets the tab, not the permission.
    const b = await conversation('builder');
    assert.equal((await mine(b)).length, 1);
    const reading = b.raw('page_text', {});
    await waitFor(async () => (await questions()).length, { message: 'to be asked again' });
    await admin.debug('answer', { answer: 'deny' });
    assert.match(textOf(await reading), /did not allow/);
    await admin.debug('settings', { settings: { sitePolicy: 'allow' } });
    await clean();
  });

  test('Stop goes along', async () => {
    const a = await conversation('builder');
    await openPage(a, '/index.html');
    await a.debug('stop');
    await endTurn(a);
    const b = await conversation('builder');
    assert.equal((await mine(b)).length, 1);
    assert.match(textOf(await b.raw('page_text', {})), /stopped/);
    // Also with the name latch alone gone, the taken-over session stays stopped until Resume.
    await endTurn(b);
    const c = await conversation('builder');
    assert.match(textOf(await c.raw('tab_new', { url: server.url('/form.html') })), /stopped/);
    await c.debug('resume');
    await c.call('page_text', {});
    await clean();
  });

  test('a sign-in hold goes along', async () => {
    const a = await conversation('builder');
    const tabId = await openPage(a, '/signin.html');
    assert.match(await a.text('sign_in', { seconds: 0 }), /Still waiting/);
    await endTurn(a);
    const b = await conversation('builder');
    assert.deepEqual(await mine(b), [tabId]);
    for (const tool of ['page_text', 'outline_page', 'console_log'])
      assert.match(textOf(await b.raw(tool, { tabId })), /waiting for the owner to sign in/, tool);
    assert.equal(await panel.evaluate(`chrome.debugger.getTargets().then(ts => ts.some(t => t.tabId === ${tabId} && t.attached))`), false);
    const [hold] = (await admin.debug('holds')).structured;
    assert.equal(hold.sessionId, b.spec.id);
    await admin.debug('release-holds', { answer: 'continue' });
    await b.call('page_text', { tabId });
    await clean();
  });

  test('never across agent names', async () => {
    const a = await conversation('builder');
    const tabId = await openPage(a, '/index.html');
    await endTurn(a);
    for (const name of ['founder', 'build', 'builder 2']) {
      const other = await conversation(name);
      assert.deepEqual(await mine(other), [], name);
      assert.match(textOf(await other.raw('page_text', { tabId })), /not in this session/);
      await endTurn(other);
    }
    await clean();
  });

  test('never a tab the owner moved out or opened', async () => {
    const a = await conversation('builder');
    const keep = await openPage(a, '/index.html');
    const moved = await openPage(a, '/form.html');
    await endTurn(a);
    await admin.debug('ungroup-tab', { tabId: moved });
    const own = (await admin.debug('open-user-tab', { url: server.url('/index.html'), openerTabId: keep })).structured.tabId;
    await sleep(700);
    const b = await conversation('builder');
    assert.deepEqual(await mine(b), [keep]);
    const tabs = await allTabs();
    for (const id of [moved, own])
      assert.equal(tabs.find(t => t.id === id).owner, undefined);
    await panel.evaluate(`chrome.tabs.remove([${moved}, ${own}]).then(() => 1)`);
    await clean();
  });

  test('an ended group is taken back without the tab the owner put in it', async () => {
    const a = await conversation('builder');
    const tabId = await openPage(a, '/index.html');
    const { groupId } = (await allTabs()).find(t => t.id === tabId);
    await a.call('_session_end');
    a.close();
    const own = (await admin.debug('open-user-tab', { url: server.url('/form.html') })).structured.tabId;
    await admin.debug('group-tab', { tabId: own, groupId });
    await sleep(400);
    const b = await conversation('builder');
    assert.deepEqual(await mine(b), [tabId]);
    const tabs = await allTabs();
    assert.equal(tabs.find(t => t.id === own).owner, undefined);
    assert.equal(tabs.find(t => t.id === own).groupId, groupId, 'left where the owner put it');
    assert.notEqual(tabs.find(t => t.id === tabId).groupId, groupId);
    await panel.evaluate(`chrome.tabs.remove(${own}).then(() => 1)`);
    await clean();
  });

  test('after an extension reload the numbered groups it left become one', async () => {
    const a = await conversation('builder');
    const b = await conversation('builder');
    const ids = [await openPage(a, '/index.html'), await openPage(b, '/form.html')].sort();
    // Their turns are over; one cut off mid-turn keeps its tabs for a while (17-takeover-review).
    await endTurn(a);
    await endTurn(b);
    await admin.debug('simulate-reload');
    admin.close();
    await sleep(300);
    admin = await connect(browser, { name: 'admin' });
    const c = await conversation('builder');
    assert.equal(c.hello.session.name, 'builder');
    assert.deepEqual(await mine(c), ids);
    assert.deepEqual(await titles('builder'), ['PairTab · builder']);
    await clean();
  });

  test('after a browser restart the group is found again, but not a sign-in tab or an owner tab', async () => {
    const a = await conversation('builder');
    await openPage(a, '/index.html');
    await openPage(a, '/signin.html');
    assert.match(await a.text('sign_in', { seconds: 0 }), /Still waiting/);
    const extra = (await admin.debug('open-user-tab', { url: server.url('/scroll.html') })).structured.tabId;
    await endTurn(a);
    await admin.debug('simulate-restart');
    admin.close();
    await sleep(300);
    admin = await connect(browser, { name: 'admin' });
    // The owner adds a tab of their own to the left-over group before the agent comes back.
    const [left] = await groupsOf('builder');
    const own = (await admin.debug('open-user-tab', { url: server.url('/form.html') })).structured.tabId;
    await admin.debug('group-tab', { tabId: own, groupId: left.id });
    await sleep(400);
    const b = await conversation('builder');
    assert.equal(b.hello.session.name, 'builder');
    const urls = (await b.call('tabs_list', {})).structured.tabs.map(t => new URL(t.url).pathname);
    assert.deepEqual(urls, ['/index.html']);
    const tabs = await allTabs();
    for (const id of [own, extra])
      assert.equal(tabs.find(t => t.id === id).owner, undefined);
    assert.equal(tabs.find(t => t.url.includes('/signin.html')).owner, undefined);
    await panel.evaluate(`chrome.tabs.remove([${own}, ${extra}]).then(() => 1)`);
    await clean();
  });

  test('a restart with only the agent\'s tabs reuses the group itself', async () => {
    const a = await conversation('builder');
    await openPage(a, '/index.html');
    await endTurn(a);
    await admin.debug('simulate-restart');
    admin.close();
    await sleep(300);
    admin = await connect(browser, { name: 'admin' });
    const [left] = await groupsOf('builder');
    const b = await conversation('builder');
    assert.equal((await mine(b)).length, 1);
    const now = await groupsOf('builder');
    assert.deepEqual(now.map(g => g.id), [left.id]);
    assert.equal(now[0].title, 'PairTab · builder');
    await clean();
  });
});

describe('settings page', () => {
  let page;
  const status = () => page.evaluate(`(() => { const s = document.getElementById('save-status'); return [s.textContent, s.dataset.state]; })()`);
  const said = pattern => waitFor(async () => { const s = await status(); return pattern.test(s[0]) ? s : undefined; }, { message: String(pattern) });
  const change = (id, value) => page.evaluate(`(() => { const f = document.getElementById('${id}'); f.value = ${JSON.stringify(value)}; f.dispatchEvent(new Event('change')); })()`);
  const addRule = site => page.evaluate(`(() => { document.getElementById('rule-site').value = ${JSON.stringify(site)}; document.getElementById('rule-form').requestSubmit(); })()`);

  before(async () => {
    page = await openExtensionPage(browser, 'ui/settings.html', { width: 700 });
    await waitFor(() => page.evaluate(`!!document.getElementById('notice-state').textContent`), { message: 'the settings' });
  });
  after(() => page?.close());

  test('says Saved after each kind of save, then clears', async () => {
    assert.deepEqual(await status(), ['', 'idle']);
    await change('site-policy', 'ask');
    assert.deepEqual(await said(/Saved/), ['Saved', 'idle']);
    if (process.env.HB_SHOTS)
      fs.writeFileSync(`${process.env.HB_SHOTS}/settings-saved.png`, await page.screenshot());
    await waitFor(async () => !(await status())[0], { timeout: 6000, message: 'the note to clear' });
    await change('dev-sites', 'Staging.Example.com *.test');
    await said(/^Saved$/);
    await addRule('example.com');
    await said(/^Saved$/);
    await page.click('#rules button');
    await said(/^Saved$/);
    await change('site-policy', 'allow');
    await said(/^Saved$/);
  });

  test('says what was not saved', async () => {
    await addRule('not a site!');
    assert.deepEqual(await said(/Not saved/), ['Not saved: not a site: not a site!', 'error']);
    await change('dev-sites', 'good.test bad/site');
    assert.equal((await said(/bad\/site/))[1], 'error');
  });

  test('shows the error when storing fails', async () => {
    await page.inWorker(`(() => { const set = chrome.storage.local.set; chrome.storage.local.set = function (v) { if (v.settings) { chrome.storage.local.set = set; return Promise.reject(new Error('disk is full')); } return set.apply(this, arguments); }; return 1; })()`);
    await change('site-policy', 'ask');
    assert.deepEqual(await said(/Not saved/), ['Not saved: disk is full', 'error']);
  });
});
