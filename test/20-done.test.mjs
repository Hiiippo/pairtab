// "✅ PairTab · builder": the agent's turn is finished and the owner may close the tabs.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { openExtensionPage } from './extension-page.mjs';
import { connect, sleep, startBrowser, startServer, waitFor } from './harness.mjs';

let server, browser, admin, panel, open = [];

before(async () => {
  server = await startServer();
  browser = await startBrowser({ name: 'done', extraArgs: ['--remote-debugging-port=0'] });
  admin = await connect(browser, { name: 'admin' });
  panel = await openExtensionPage(browser, 'ui/panel.html');
});

after(async () => {
  panel?.close();
  admin?.close();
  await browser?.close();
  await server?.close();
});

async function conversation(name = 'builder', options = {}) {
  const c = await connect(browser, { name, persistent: true, resume: true, ...options });
  open.push(c);
  return c;
}
/** The plugin after a turn that ended well. */
async function finish(c) {
  await c.call('_turn_end');
  c.close();
  await sleep(250);
}
/** The plugin after a turn that failed or was interrupted. */
async function drop(c) {
  c.close();
  await sleep(250);
}
const groups = async () => (await admin.debug('groups')).structured;
const titles = async () => (await groups()).map(g => g.title).sort();
/** Titles follow the state shortly after it changes. */
async function titled(...expected) {
  let last;
  await waitFor(async () => (last = await titles()).join('|') === [...expected].sort().join('|'), { timeout: 5000 })
    .catch(() => assert.deepEqual(last, [...expected].sort()));
}
/** For a mark that must not appear: it has had time to. */
async function stays(...expected) {
  await sleep(500);
  assert.deepEqual(await titles(), [...expected].sort());
}
const allTabs = async () => (await admin.debug('tabs')).structured.tabs;
const mine = async c => (await c.call('tabs_list', {})).structured.tabs.map(t => t.tabId).sort();
const openPage = async (c, path) => (await c.call('tab_new', { url: server.url(path) })).structured.tabId;
const settings = values => admin.debug('settings', { settings: values });
const listed = async () => (await panel.evaluate(`chrome.runtime.sendMessage({ type: 'hb-state' })`)).sessions.map(s => s.title).filter(t => t.startsWith('builder'));
async function idleRelease() {
  await settings({ idleDetachSeconds: 0, idleReleaseSeconds: 0 });
  await admin.debug('sweep-idle');
  await settings({ idleDetachSeconds: 180, idleReleaseSeconds: 1800 });
}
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

const PLAIN = 'PairTab · builder', DONE = '✅ PairTab · builder';

describe('the check mark', () => {
  test('appears when the turn ends well, and goes as soon as the group is used again', async () => {
    const a = await conversation();
    await openPage(a, '/index.html');
    await titled(PLAIN);
    await finish(a);
    await titled(DONE);
    // The same conversation again, and then another one.
    for (const options of [{ id: a.spec.id }, {}]) {
      const b = await conversation('builder', options);
      await titled(PLAIN);
      await b.call('page_text', {});
      await finish(b);
      await titled(DONE);
    }
    // A call without a new connection counts too.
    const c = await conversation();
    await c.call('page_text', {});
    await c.call('_turn_end');
    await titled(DONE);
    await c.call('page_text', {});
    await titled(PLAIN);
    await clean();
  });

  test('not after a turn that failed or was interrupted, or with a failure or Stop', async () => {
    const a = await conversation();
    await openPage(a, '/index.html');
    await drop(a);
    await stays(PLAIN);

    const b = await conversation();
    await b.call('page_text', {});
    await b.debug('fail');
    await finish(b);
    await stays(`${PLAIN}: error`);

    const c = await conversation();
    await c.call('page_text', {});
    await c.debug('stop');
    await finish(c);
    await stays(`${PLAIN}: stopped`);
    await admin.debug('resume-all');
    await stays(PLAIN);
    await clean();
  });

  test('Stop takes it off again', async () => {
    const a = await conversation();
    await openPage(a, '/index.html');
    await finish(a);
    await titled(DONE);
    await admin.debug('stop-all');
    await titled(`${PLAIN}: stopped`);
    await admin.debug('resume-all');
    await stays(PLAIN);
    await clean();
  });

  test('not while waiting for a sign-in, also after the owner answers', async () => {
    const a = await conversation();
    await openPage(a, '/signin.html');
    await a.call('sign_in', { seconds: 0 });
    await finish(a);
    await stays(`${PLAIN}: needs you`);
    await admin.debug('release-holds', { answer: 'continue' });
    await stays(PLAIN);
    await clean();
  });

  test('not while an approval is open', async () => {
    const a = await conversation();
    await openPage(a, '/index.html');
    await settings({ sitePolicy: 'ask' });
    const asked = a.raw('tab_new', { url: server.otherOrigin('/form.html') }).catch(() => {});
    await waitFor(async () => (await admin.debug('questions')).structured.length, { message: 'the question' });
    await drop(a);
    await stays(`${PLAIN}: needs you`);
    await admin.debug('answer', { answer: 'deny' });
    await settings({ sitePolicy: 'allow' });
    void asked;
    await stays(PLAIN);
    await clean();
  });

  test('waits while another conversation of the agent is at work', async () => {
    const a = await conversation();
    await openPage(a, '/index.html');
    const b = await conversation();
    await openPage(b, '/form.html');
    await finish(a);
    await stays(PLAIN, `${PLAIN} 2`);
    await finish(b);
    await titled(DONE, `${DONE} 2`);
    // One that starts working takes the marks off, its own group's by use.
    const c = await conversation();
    await c.call('page_text', {});
    await titled(PLAIN);
    await clean();
  });

  test('another agent at work does not delay it', async () => {
    const other = await conversation('founder');
    await openPage(other, '/form.html');
    const a = await conversation();
    await openPage(a, '/index.html');
    await finish(a);
    await titled(DONE, 'PairTab · founder');
    await clean();
  });

  test('a turn without the browser changes nothing', async () => {
    const a = await conversation();
    await openPage(a, '/index.html');
    await finish(a);
    await titled(DONE);
    // Nothing connects, so nothing happens: also not by time or the housekeeping pass.
    await admin.debug('sweep-idle');
    await stays(DONE);
    await clean();
  });

  test('stays through the idle release, and the next turn takes the same group', async () => {
    const a = await conversation();
    const tabId = await openPage(a, '/index.html');
    await finish(a);
    await titled(DONE);
    const [before] = await groups();
    await idleRelease();
    await stays(DONE);
    const tab = (await allTabs()).find(t => t.id === tabId);
    assert.deepEqual([tab.owner, tab.groupId], [undefined, before.id], 'let go, but still in the group');
    assert.deepEqual(await listed(), []);
    // A tab the owner opens in a released group stays theirs.
    const own = (await admin.debug('open-user-tab', { url: server.url('/form.html') })).structured.tabId;
    await admin.debug('group-tab', { tabId: own, groupId: before.id });
    await sleep(400);
    assert.equal((await allTabs()).find(t => t.id === own).owner, undefined);
    await panel.evaluate(`chrome.tabs.remove(${own}).then(() => 1)`);

    const b = await conversation();
    assert.deepEqual(await mine(b), [tabId]);
    await titled(PLAIN);
    assert.deepEqual((await groups()).map(g => g.id), [before.id]);
    await b.call('page_text', {});
    await finish(b);
    await titled(DONE);
    await clean();
  });

  test('a released group with a tab of the owner loses the mark when the agent takes its own back', async () => {
    const a = await conversation();
    const tabId = await openPage(a, '/index.html');
    await finish(a);
    await titled(DONE);
    const [before] = await groups();
    await idleRelease();
    const own = (await admin.debug('open-user-tab', { url: server.url('/form.html') })).structured.tabId;
    await admin.debug('group-tab', { tabId: own, groupId: before.id });
    const b = await conversation();
    assert.deepEqual(await mine(b), [tabId]);
    await titled(PLAIN, PLAIN);
    assert.equal((await allTabs()).find(t => t.id === own).groupId, before.id);
    await panel.evaluate(`chrome.tabs.remove(${own}).then(() => 1)`);
    await clean();
  });

  test('a released tab the owner has since navigated is never taken back', async () => {
    const goTo = async (tabId, path) => {
      await panel.evaluate(`chrome.tabs.update(${tabId}, { url: ${JSON.stringify(server.url(path))} }).then(() => 1)`);
      await waitFor(async () => (await allTabs()).find(t => t.id === tabId).url === server.url(path), { message: path });
      await sleep(300);
    };
    const a = await conversation();
    const gone = await openPage(a, '/index.html');
    const back = await openPage(a, '/article.html');
    const kept = await openPage(a, '/form.html');
    await finish(a);
    await titled(DONE);
    const [before] = await groups();
    await idleRelease();
    await goTo(gone, '/colors.html');
    // Elsewhere and back again: it has been in the owner's hands.
    await goTo(back, '/colors.html');
    await goTo(back, '/article.html');
    const b = await conversation();
    assert.deepEqual(await mine(b), [kept]);
    for (const id of [gone, back]) {
      const tab = (await allTabs()).find(t => t.id === id);
      assert.deepEqual([tab.owner, tab.groupId], [undefined, before.id]);
    }
    // The group left behind is the owner's and does not say it can be closed.
    await titled(PLAIN, PLAIN);
    await panel.evaluate(`chrome.tabs.remove(${JSON.stringify([gone, back])}).then(() => 1)`);
    await clean();
  });

  test('a released group in which the owner has navigated every tab is left alone', async () => {
    const a = await conversation();
    const tabId = await openPage(a, '/index.html');
    await finish(a);
    await titled(DONE);
    const [before] = await groups();
    await idleRelease();
    await panel.evaluate(`chrome.tabs.update(${tabId}, { url: ${JSON.stringify(server.url('/colors.html'))} }).then(() => 1)`);
    await sleep(500);
    const b = await conversation();
    assert.deepEqual(await mine(b), []);
    const tab = (await allTabs()).find(t => t.id === tabId);
    assert.deepEqual([tab.owner, tab.groupId], [undefined, before.id]);
    await panel.evaluate(`chrome.tabs.remove(${tabId}).then(() => 1)`);
    await clean();
  });

  test('an unfinished agent is released as before: its tabs leave the group', async () => {
    const a = await conversation();
    const tabId = await openPage(a, '/index.html');
    await drop(a);
    await idleRelease();
    await titled();
    assert.equal((await allTabs()).find(t => t.id === tabId).owner, undefined);
    await panel.evaluate(`chrome.tabs.remove(${tabId}).then(() => 1)`);
    await clean();
  });

  test('a tab the owner drags into a marked group takes the mark off', async () => {
    const a = await conversation();
    await openPage(a, '/index.html');
    await finish(a);
    await titled(DONE);
    const [group] = await groups();
    const own = (await admin.debug('open-user-tab', { url: server.url('/form.html') })).structured.tabId;
    await admin.debug('group-tab', { tabId: own, groupId: group.id });
    await titled(PLAIN);
    await clean();
  });

  test('closing the marked tabs is all it takes', async () => {
    const a = await conversation();
    const ids = [await openPage(a, '/index.html'), await openPage(a, '/form.html')];
    await finish(a);
    await titled(DONE);
    await panel.evaluate(`chrome.tabs.remove(${JSON.stringify(ids)}).then(() => 1)`);
    await titled();
    await waitFor(async () => !(await listed()).length, { message: 'the agent to leave the panel' });
    const b = await conversation();
    assert.deepEqual(await mine(b), []);
    await openPage(b, '/index.html');
    await titled(PLAIN);
    await clean();
  });

  test('survives an extension reload', async () => {
    const a = await conversation();
    const tabId = await openPage(a, '/index.html');
    await finish(a);
    await titled(DONE);
    await admin.debug('simulate-reload');
    admin.close();
    await sleep(300);
    admin = await connect(browser, { name: 'admin' });
    await stays(DONE);
    const b = await conversation();
    assert.deepEqual(await mine(b), [tabId]);
    await titled(PLAIN);
    await clean();
  });
});
