// The take-over review's findings: Stop, dragged-out tabs, disconnects and lost connections.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import { after, before, describe, test } from 'node:test';
import { openExtensionPage } from './extension-page.mjs';
import { connect, sleep, startBrowser, startServer, textOf, waitFor } from './harness.mjs';

let server, browser, admin, panel, open = [];

before(async () => {
  server = await startServer();
  browser = await startBrowser({ name: 'review', extraArgs: ['--remote-debugging-port=0'] });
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
async function endTurn(c) {
  c.close();
  await sleep(250);
}
const allTabs = async () => (await admin.debug('tabs')).structured.tabs;
const tabOf = async id => (await allTabs()).find(t => t.id === id);
const mine = async c => (await c.call('tabs_list', {})).structured.tabs.map(t => t.tabId).sort();
const openPage = async (c, path) => (await c.call('tab_new', { url: server.url(path) })).structured.tabId;
const send = m => panel.evaluate(`chrome.runtime.sendMessage(${JSON.stringify(m)})`);
const stopped = async c => /stopped/.test(textOf(await c.raw('page_text', {})));
async function newAdmin() {
  admin.close();
  await sleep(300);
  admin = await connect(browser, { name: 'admin' });
}
async function clean() {
  open.splice(0).forEach(c => c.close());
  await sleep(300);
  const ids = (await allTabs()).filter(t => /127\.0\.0\.1|localhost/.test(t.url)).map(t => t.id);
  await panel.evaluate(`chrome.tabs.remove(${JSON.stringify(ids)}).then(() => 1, () => 0)`);
  await admin.debug('release-holds', { answer: 'skip' });
  await admin.debug('resume-all');
  await panel.evaluate(`chrome.storage.local.remove('leftover-groups').then(() => 1)`);
  await sleep(300);
}
/** An agent's earlier conversation, with a page, whose turn has ended. */
async function earlier() {
  const a = await conversation();
  const tabId = await openPage(a, '/index.html');
  await endTurn(a);
  return { a, tabId };
}

describe('1: a Stop click is never lost', () => {
  test('the id of a taken-over session stops and resumes the agent', async () => {
    const { a } = await earlier();
    const b = await conversation();
    assert.deepEqual(await send({ type: 'hb-stop', sessionId: a.spec.id }), { ok: true });
    assert.ok(await stopped(b));
    assert.deepEqual(await send({ type: 'hb-resume', sessionId: a.spec.id }), { ok: true });
    await b.call('page_text', {});
    await clean();
  });

  test('the panel\'s button, clicked right after a take-over', async () => {
    for (let i = 0; i < 8; i++) {
      await earlier();
      await waitFor(() => panel.evaluate(`/Stop builder/.test(document.querySelector('#stop')?.textContent)`), { message: 'the Stop button' });
      await sleep(600);
      const b = await conversation();
      await panel.evaluate(`document.querySelector('#stop').click()`);
      await waitFor(() => stopped(b), { timeout: 3000, message: `the click of run ${i} to stop the agent` });
      await clean();
    }
  });

  test('the id of a session that is gone still stops the agent', async () => {
    const a = await conversation();
    await endTurn(a);
    assert.deepEqual(await send({ type: 'hb-stop', sessionId: a.spec.id }), { ok: true });
    const b = await conversation();
    assert.match(textOf(await b.raw('tab_new', { url: server.url('/index.html') })), /stopped/);
    await clean();
  });

  test('an unknown id is not reported as done', async () => {
    const a = await conversation();
    await openPage(a, '/index.html');
    assert.equal((await send({ type: 'hb-stop', sessionId: 'never-seen' })).ok, false);
    assert.equal((await send({ type: 'hb-resume', sessionId: 'never-seen' })).ok, false);
    await a.call('page_text', {});
    await clean();
  });
});

describe('2: a tab the owner has just dragged out stays theirs', () => {
  for (const delay of [0, 20, 40]) {
    test(`take-over ${delay} ms after the drag, repeated`, async () => {
      for (let run = 0; run < 6; run++) {
        // Every other run it is the group's only tab, so the group goes with it.
        const a = await conversation();
        const keep = run % 2 ? undefined : await openPage(a, '/index.html');
        const moved = await openPage(a, '/form.html');
        await endTurn(a);
        await admin.debug('ungroup-tab', { tabId: moved });
        await sleep(delay);
        const b = await conversation();
        await sleep(500);
        const tab = await tabOf(moved);
        assert.deepEqual([tab.owner, tab.groupId], [undefined, -1], `run ${run}`);
        assert.deepEqual(await mine(b), keep ? [keep] : [], `run ${run}`);
        await clean();
      }
    });
  }
});

describe('3: the new conversation disconnects during the take-over', () => {
  async function disconnecting(ended) {
    for (let i = 0; i < 20; i++) {
      const a = await conversation();
      const tabId = await openPage(a, '/index.html');
      if (ended)
        await a.call('_session_end');
      await endTurn(a);
      const s = await browser.dial();
      s.write(JSON.stringify({ type: 'hello', id: 1, client: { name: 't', kind: 't', version: '0', pid: 1, agent: 't' }, session: { id: `gone:${ended}:${i}`, name: 'builder', persistent: true, resume: true } }) + '\n');
      await sleep(i % 8);
      s.destroy();
      await sleep(350);
      const state = await send({ type: 'hb-state' });
      const listed = state.sessions.some(x => x.tabs.some(t => t.id === tabId));
      assert.equal(!!(await tabOf(tabId)).owner, listed, `run ${i}: an owner nobody can see`);
      // Whatever happened, the next conversation gets the tab.
      const b = await conversation();
      assert.deepEqual(await mine(b), [tabId], `run ${i}`);
      await clean();
    }
  }
  test('taking from an idle session', () => disconnecting(false));
  test('taking back an ended group', () => disconnecting(true));
});

test('4: Resume lifts a Stop that went along, also for the old chat and the next one', async () => {
  const a = await conversation();
  await openPage(a, '/index.html');
  await send({ type: 'hb-stop', sessionId: a.spec.id });
  await endTurn(a);
  const b = await conversation();
  assert.ok(await stopped(b));
  await send({ type: 'hb-resume', sessionId: b.spec.id });
  await b.call('page_text', {});
  await endTurn(b);
  const again = await conversation('builder', { id: a.spec.id });
  await again.call('page_text', {});
  await endTurn(again);
  const c = await conversation();
  await c.call('page_text', {});
  await clean();
});

describe('5: a lost connection is not idle', () => {
  async function twoAtWork() {
    const a = await conversation();
    const b = await conversation();
    return { a, b, ta: await openPage(a, '/index.html'), tb: await openPage(b, '/form.html') };
  }
  async function ownTabsOnly({ a, b, ta, tb }) {
    const other = await conversation();
    assert.deepEqual(await mine(other), []);
    await endTurn(other);
    const a2 = await conversation('builder', { id: a.spec.id });
    assert.deepEqual(await mine(a2), [ta]);
    const b2 = await conversation('builder', { id: b.spec.id });
    assert.deepEqual(await mine(b2), [tb]);
  }

  test('after the native host dies', async () => {
    const work = await twoAtWork();
    const pid = () => fs.readdirSync(browser.sockDir).filter(f => f.endsWith('.json')).map(f => Number(f.slice(0, -5)))
      .find(p => { try { return process.kill(p, 0); } catch { return false; } });
    const before = pid();
    process.kill(before, 'SIGKILL');
    await waitFor(() => pid() && pid() !== before, { message: 'a new host' });
    open.splice(0).forEach(c => c.close());
    await newAdmin();
    await ownTabsOnly(work);
    await clean();
  });

  test('after an extension reload, until the minute is over', async () => {
    const work = await twoAtWork();
    await admin.debug('simulate-reload');
    open.splice(0).forEach(c => c.close());
    await newAdmin();
    const other = await conversation();
    assert.deepEqual(await mine(other), []);
    await endTurn(other);
    await admin.debug('grace-over');
    const later = await conversation();
    assert.deepEqual(await mine(later), [work.ta, work.tb].sort());
    await clean();
  });
});

test('6: a hold on an ended session\'s tab keeps its card', async () => {
  const a = await conversation();
  const tabId = await openPage(a, '/signin.html');
  await a.text('sign_in', { seconds: 0 });
  await a.call('_session_end');
  await endTurn(a);
  const b = await conversation();
  assert.deepEqual(await mine(b), [tabId]);
  const [hold] = (await admin.debug('holds')).structured;
  assert.equal(hold.sessionId, b.spec.id);
  await waitFor(() => panel.evaluate(`!!document.querySelector('[data-answer="continue"]')`), { timeout: 3000, message: 'the card in the panel' });
  assert.match(textOf(await b.raw('page_text', { tabId })), /waiting for the owner/);
  await clean();
});
