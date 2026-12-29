// A real restart of the test Chrome: same profile, tabs and groups restored by Chrome itself, new
// processes and whatever ids Chrome gives them. Then agents work again with no step by anyone.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { openExtensionPage } from './extension-page.mjs';
import { connect, sleep, startBrowser, startServer, textOf, waitFor } from './harness.mjs';

let server, browser, admin, panel;

before(async () => {
  server = await startServer();
  browser = await startBrowser({ name: 'restart', extraArgs: ['--remote-debugging-port=0'] });
  await attach();
});

after(async () => {
  panel?.close();
  admin?.close();
  await browser?.close();
  await server?.close();
});

async function attach() {
  admin = await connect(browser, { name: 'admin' });
  panel = await openExtensionPage(browser, 'ui/panel.html');
}
async function restart(options) {
  // Chrome writes its session a few seconds after a change.
  await sleep(3500);
  const ids = (await allTabs()).map(t => t.id);
  // Only the agents' and the owner's tabs are restored, not this test's own page.
  await panel.evaluate(`chrome.tabs.getCurrent().then(t => chrome.tabs.remove(t.id)), 1`);
  await sleep(1500);
  panel.close();
  admin.close();
  await browser.restart(options);
  await attach();
  await sleep(1000);
  return ids;
}

/** A conversation as the plugin opens it. */
const conversation = (name, options = {}) => connect(browser, { name, persistent: true, resume: true, ...options });
async function finish(c) {
  await c.call('_turn_end');
  c.close();
  await sleep(250);
}
async function drop(c) {
  c.close();
  await sleep(250);
}
const groups = async () => (await admin.debug('groups')).structured;
const titles = async () => (await groups()).map(g => g.title).sort();
async function titled(...expected) {
  let last;
  await waitFor(async () => (last = await titles()).join('|') === [...expected].sort().join('|'), { timeout: 8000 })
    .catch(() => assert.deepEqual(last, [...expected].sort()));
}
const allTabs = async () => (await admin.debug('tabs')).structured.tabs;
const paths = tabs => tabs.filter(t => t.url.startsWith('http')).map(t => new URL(t.url).pathname).sort();
const tabsIn = async title => {
  const group = (await groups()).find(g => g.title === title);
  return paths((await allTabs()).filter(t => t.groupId === group.id));
};
const mine = async c => paths((await c.call('tabs_list', {})).structured.tabs);
const open = (c, path) => c.call('tab_new', { url: server.url(path) });
const settings = values => admin.debug('settings', { settings: values });

const BUILDER = 'PairTab · builder', FOUNDER = 'PairTab · founder', ANALYST = 'PairTab · analyst';

describe('a restart of Chrome', () => {
  test('groups and marks come back, and every agent works again in its own group', async () => {
    // finished, idle for long (let go), cut off by the quit, and a tab of the owner's.
    const analyst = await conversation('analyst');
    await open(analyst, '/scroll.html');
    await finish(analyst);
    await settings({ idleDetachSeconds: 0, idleReleaseSeconds: 0 });
    await admin.debug('sweep-idle');
    await settings({ idleDetachSeconds: 180, idleReleaseSeconds: 1800 });
    const builder = await conversation('builder');
    await open(builder, '/index.html');
    await open(builder, '/form.html');
    await finish(builder);
    const founder = await conversation('founder');
    await open(founder, '/keys.html');
    await admin.debug('open-user-tab', { url: server.url('/article.html') });
    await titled(`✅ ${ANALYST}`, `✅ ${BUILDER}`, FOUNDER);

    for (const round of [1, 2]) {
      const before = await restart();
      founder.close();
      await titled(`✅ ${ANALYST}`, `✅ ${BUILDER}`, FOUNDER);
      const restored = await allTabs();
      // A real restart, not the same tabs.
      assert.equal(restored.filter(t => before.includes(t.id) && t.url.startsWith('http')).length, 0, `round ${round}: new tab ids`);
      assert.deepEqual(await tabsIn(`✅ ${BUILDER}`), ['/form.html', '/index.html'], `round ${round}`);

      const a = await conversation('builder');
      assert.equal(a.hello.session.name, 'builder', `round ${round}`);
      assert.deepEqual(await mine(a), ['/form.html', '/index.html'], `round ${round}`);
      await titled(`✅ ${ANALYST}`, BUILDER, FOUNDER);
      assert.match(await a.text('page_text', {}), /Fixture|Form/);
      await finish(a);
      await titled(`✅ ${ANALYST}`, `✅ ${BUILDER}`, FOUNDER);

      const b = await conversation('analyst');
      assert.deepEqual(await mine(b), ['/scroll.html'], `round ${round}`);
      await titled(ANALYST, `✅ ${BUILDER}`, FOUNDER);
      await finish(b);

      const c = await conversation('founder');
      assert.deepEqual(await mine(c), ['/keys.html'], `round ${round}`);
      await c.call('page_text', {});
      await drop(c);
      await titled(`✅ ${ANALYST}`, `✅ ${BUILDER}`, FOUNDER);
      const owner = (await allTabs()).filter(t => t.url.endsWith('/article.html'));
      assert.equal(owner.length, 1);
      assert.equal(owner[0].owner, undefined);
    }
  });

  test('an agent that works on after it has Chrome restarted under it keeps its group, also twice', async () => {
    for (const round of [1, 2]) {
      const a = await conversation('builder');
      assert.deepEqual(await mine(a), ['/form.html', '/index.html'], `round ${round}`);
      await restart();
      a.close();
      // The plugin reconnects with the same conversation on its next call.
      const again = await conversation('builder', { id: a.spec.id });
      assert.deepEqual(await mine(again), ['/form.html', '/index.html'], `round ${round}`);
      await titled(`✅ ${ANALYST}`, BUILDER, FOUNDER);
      await finish(again);
      await titled(`✅ ${ANALYST}`, `✅ ${BUILDER}`, FOUNDER);
    }
  });

  test('a Stop still holds, and Resume brings no mark back', async () => {
    const a = await conversation('builder');
    await a.call('page_text', {});
    await a.debug('stop');
    await restart();
    a.close();
    const b = await conversation('builder');
    assert.match(textOf(await b.raw('page_text', {})), /stopped/);
    await titled(`✅ ${ANALYST}`, `${BUILDER}: stopped`, FOUNDER);
    await finish(b);
    await titled(`✅ ${ANALYST}`, `${BUILDER}: stopped`, FOUNDER);
    await admin.debug('resume-all');
    await titled(`✅ ${ANALYST}`, BUILDER, FOUNDER);
  });

  test('a restored tab that Chrome has not loaded yet can be worked on at once', async () => {
    // Chrome may restore background tabs without loading them until they are looked at.
    const form = (await allTabs()).find(t => t.url.endsWith('/form.html'));
    await panel.evaluate(`chrome.tabs.update(${(await allTabs()).find(t => t.url.endsWith('/index.html')).id}, { active: true }).then(() => 1)`);
    const unloaded = await panel.evaluate(`chrome.tabs.discard(${form.id}).then(t => t.discarded && t.id)`);
    assert.ok(unloaded, 'the tab is unloaded');
    const a = await conversation('builder');
    await a.call('tabs_list', {});
    assert.match(await a.text('page_text', { tabId: unloaded }), /Form page/);
    await finish(a);
    await titled(`✅ ${ANALYST}`, `✅ ${BUILDER}`, FOUNDER);
  });

  test('after a crash of Chrome the agent gets its group again', async () => {
    const a = await conversation('builder');
    await a.call('page_text', {});
    await finish(a);
    await restart({ crash: true });
    const b = await conversation('builder');
    assert.deepEqual(await mine(b), ['/form.html', '/index.html']);
    await finish(b);
    await titled(`✅ ${ANALYST}`, `✅ ${BUILDER}`, FOUNDER);
  });
});
