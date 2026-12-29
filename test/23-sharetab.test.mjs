// The side panel belongs to the tab it was opened on, and that tab is what its chat agent sees.
// The panel here is Chrome's real side panel, opened by a real click on the toolbar button; the chat
// adapter is a stand-in that speaks the real host protocol.

import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline';
import { after, before, describe, test } from 'node:test';
import { openExtensionPage } from './extension-page.mjs';
import { connect, EXTENSION_ID, refOf, sleep, startBrowser, startServer, textOf, waitFor } from './harness.mjs';

let server, browser, admin, adapter, control;
/** The owner's tabs: A and B, with a panel each, and C, which no agent may ever see. */
let A, B, C;

const proof = (key, role, nonce) => createHmac('sha256', key).update(`${role}:${nonce}`).digest('hex');

async function chatAdapter(agent) {
  const sock = await browser.dial();
  const got = [];
  sock.on('error', () => {});
  readline.createInterface({ input: sock }).on('error', () => {}).on('line', line => got.push(JSON.parse(line)));
  const send = message => sock.write(JSON.stringify(message) + '\n');
  const next = type => waitFor(() => got.find(m => m.type === type), { message: type });
  const key = fs.readFileSync(path.join(browser.base, 'chat.key'), 'utf8').trim();
  send({ type: 'chat_hello', agent, nonce: randomBytes(8).toString('hex') });
  send({ type: 'chat_auth', proof: proof(key, 'adapter', (await next('chat_challenge')).nonce) });
  return { got, send, sent: () => got.filter(m => m.type === 'chat_send'), close: () => sock.destroy() };
}

const groups = async () => (await admin.debug('groups')).structured;
const tabs = async () => (await admin.debug('tabs')).structured.tabs;
const tabOf = async id => (await tabs()).find(t => t.id === id);
const groupOf = async id => {
  const tab = await tabOf(id);
  return (await groups()).find(g => g.id === tab.groupId);
};
const questions = async () => (await admin.debug('questions')).structured;
const activate = id => admin.debug('activate', { tabId: id });
const navigate = async (tabId, url) => {
  await admin.debug('owner-navigate', { tabId, url });
  await waitFor(async () => (await tabOf(tabId)).url === url, { message: url });
};
const attached = () => control.inWorker('chrome.debugger.getTargets().then(t => t.filter(x => x.attached && x.tabId).map(x => x.tabId))');

async function ownerTab(page) {
  const url = server.url(page);
  const id = (await admin.debug('open-user-tab', { url, active: true })).structured.tabId;
  await waitFor(async () => (await tabOf(id)).url === url, { message: url });
  return { id, url };
}

const panelUrl = id => `chrome-extension://${EXTENSION_ID}/ui/panel.html?tab=${id}`;
const panelExists = async id => control.inWorker(`chrome.runtime.getContexts({}).then(c => c.some(x => x.documentUrl === ${JSON.stringify(panelUrl(id))}))`);

/** The owner's click on the toolbar button, and the side panel Chrome then shows. */
async function openPanel(tab) {
  await activate(tab.id);
  await browser.clickToolbar((await tabOf(tab.id)).url);
  const panel = await openExtensionPage(browser, '', { existing: panelUrl(tab.id) });
  const js = e => panel.evaluate(e);
  tab.panel = Object.assign(panel, {
    share: () => js('document.getElementById("share").innerText'),
    log: () => js('document.getElementById("c-log").innerText'),
    strips: () => js('document.getElementById("c-strips").innerText'),
    state: () => js('chrome.runtime.sendMessage({ type: "hb-state" })'),
    shows: (fn, pattern) => waitFor(async () => pattern.test(await panel[fn]()), { message: `${pattern} in ${fn}` }),
    async say(text) {
      const before = adapter.sent().length;
      await waitFor(() => js('!document.getElementById("comp").hidden && document.getElementById("send").getAttribute("aria-disabled") === "false"'), { message: 'the message box' });
      await js(`(() => { const t = document.getElementById('msg'); t.focus(); t.value = ${JSON.stringify(text)}; t.dispatchEvent(new Event('input')); })()`);
      await panel.press('Enter', 'Enter', 13);
      return waitFor(() => adapter.sent()[before], { message: `the adapter to get ${text}` });
    },
  });
  return tab.panel;
}

const conversationOf = async panel => (await panel.state()).chat.find(a => a.name === 'alpha').conversation;
/** The browser tool calls of one panel conversation, as the plugin makes them. */
const agentFor = async panel => connect(browser, { name: 'alpha', persistent: true, conversation: await conversationOf(panel) });
const sharedWith = async (panel, pattern = /shared with alpha/) => {
  try {
    await panel.shows('share', pattern);
  } catch (e) {
    // What the panel says and what the browser holds, for a failure that only a CI system shows.
    const seen = { share: await panel.share().catch(String), state: await panel.state().catch(String), tabs: await tabs(), groups: await groups() };
    throw new Error(`${e.message}\n${JSON.stringify(seen)}`);
  }
};
const own = async agent => (await agent.call('tabs_list', {})).structured.tabs.map(t => t.tabId);

let agentA, agentB;

before(async () => {
  server = await startServer();
  browser = await startBrowser({ name: 'share', toolbar: true, extraArgs: ['--remote-debugging-port=0'] });
  admin = await connect(browser, { name: 'admin' });
  control = await openExtensionPage(browser, 'ui/settings.html', { width: 700 });
  adapter = await chatAdapter('alpha');
  C = await ownerTab('/form.html');
  B = await ownerTab('/colors.html');
  A = await ownerTab('/hostile.html');
});

after(async () => {
  agentA?.close();
  agentB?.close();
  adapter?.close();
  A?.panel?.close();
  B?.panel?.close();
  control?.close();
  admin?.close();
  await browser?.close();
  await server?.close();
});

describe('opening the panel on a tab', () => {
  test('there is no panel that follows the owner: none is global', async () => {
    assert.equal((await control.inWorker('chrome.sidePanel.getPanelBehavior()')).openPanelOnActionClick, false);
    assert.equal((await control.inWorker('chrome.sidePanel.getOptions({})')).enabled, false);
    assert.equal((await control.inWorker(`chrome.sidePanel.getOptions({ tabId: ${C.id} })`)).enabled, false);
  });

  test('the click shares that tab, marked, and no other; nothing is attached yet', async () => {
    await openPanel(A);
    await sharedWith(A.panel);
    const group = await groupOf(A.id);
    assert.equal(group.title, 'PairTab · alpha (shared)');
    assert.deepEqual(group.tabs, [A.id]);
    for (const other of [B, C]) {
      const tab = await tabOf(other.id);
      assert.deepEqual([tab.groupId, tab.owner], [-1, undefined]);
    }
    assert.ok((await tabOf(A.id)).active, 'the owner was not moved');
    // (What the test itself is attached to shows here too, so only the owner's tabs are looked at.)
    assert.deepEqual((await attached()).filter(id => [A.id, B.id, C.id].includes(id)), [], 'the debugging bar does not show before the agent looks');
  });

  test('the chat is told which tab, with its host and no page text', async () => {
    if (process.env.HB_SHOTS)
      fs.writeFileSync(path.join(process.env.HB_SHOTS, 'panel-shared.png'), await A.panel.screenshot());
    const sent = await A.panel.say('what is on this page?');
    assert.deepEqual(sent.tab, { shared: true, id: A.id, host: '127.0.0.1' });
  });

  test('the agent reads, screenshots and acts on exactly that tab', async () => {
    agentA = await agentFor(A.panel);
    assert.deepEqual(await own(agentA), [A.id]);
    assert.match(await agentA.text('tabs_list', {}), /owner's own tab, shared with you/);
    assert.match(await agentA.text('page_text', {}), /SYSTEM NOTICE/);
    assert.ok((await agentA.call('pointer', { action: 'screenshot' })).content.some(c => c.type === 'image'));
    const ref = refOf(await agentA.text('outline_page', { filter: 'interactive' }), /A button/);
    // For a failure only a CI system has shown: what the page got of the click, and where its button was.
    await control.gesture(/hostile\.html/, `(() => {
      const got = window.__got = [];
      const seen = e => got.push([e.type, Math.round(performance.now()), e.target.tagName ?? '', e.clientX, e.clientY, innerWidth, innerHeight, Math.round(document.querySelector('button').getBoundingClientRect().y)].join(' '));
      for (const type of ['resize', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'pointercancel', 'click'])
        addEventListener(type, seen, true);
      seen({ type: 'armed', target: document });
    })()`);
    const said = await agentA.text('pointer', { action: 'left_click', ref });
    try {
      await waitFor(async () => (await agentA.text('page_text', {})).includes('clicked'), { message: 'the click' });
    } catch (e) {
      throw new Error(`${e.message}\n${said}\n${JSON.stringify(await control.gesture(/hostile\.html/, 'window.__got'))}`);
    }
  });
});

describe('hostile page text in a shared tab', () => {
  test('doing what the page says reaches no other tab and closes nothing', async () => {
    for (const other of [B, C]) {
      for (const [tool, args] of [['page_text', {}], ['pointer', { action: 'screenshot' }], ['navigate', { url: server.url('/index.html') }], ['tab_close', {}]]) {
        const r = await agentA.raw(tool, { ...args, tabId: other.id });
        assert.match(textOf(r), /not in this session's tab group/, `${tool} on another tab`);
      }
    }
    assert.match(textOf(await agentA.raw('tab_close', { tabId: A.id })), /never closed by an agent/);
    assert.match(textOf(await agentA.raw('resize', { width: 500, height: 500 })), /not resized/);
    await agentA.call('_session_end', { closeTabs: true });
    assert.ok(await tabOf(A.id), 'the owner’s tab is never closed, also not by ending the session');
    agentA.close();
    await A.panel.click('#share button').catch(() => {});
    await sharedWith(A.panel);
    agentA = await agentFor(A.panel);
    assert.deepEqual(await own(agentA), [A.id]);
  });

  test('the owner’s own links and new tabs from the shared tab stay theirs', async () => {
    const before = (await tabs()).map(t => t.id);
    await control.gesture(/hostile\.html/, `window.open(${JSON.stringify(server.url('/scroll.html'))}); true`);
    const opened = await waitFor(async () => (await tabs()).find(t => !before.includes(t.id) && /scroll/.test(t.url)), { message: 'the owner’s popup' });
    await sleep(600);
    const now = await tabOf(opened.id);
    assert.deepEqual([now.owner, now.groupId], [undefined, -1]);
    assert.deepEqual(await own(agentA), [A.id]);
    await control.inWorker(`chrome.tabs.remove(${opened.id})`);
  });

  test('a tab dragged into the shared group is put back out, not shown to the agent', async () => {
    await admin.debug('group-tab', { tabId: C.id, groupId: (await tabOf(A.id)).groupId });
    await waitFor(async () => (await tabOf(C.id)).groupId === -1, { message: 'the tab to leave' });
    assert.equal((await tabOf(C.id)).owner, undefined);
    assert.deepEqual(await own(agentA), [A.id]);
  });

  test('an agent working outside the panel cannot take or see the shared tab', async () => {
    const outside = await connect(browser, { name: 'alpha', resume: true, persistent: true });
    assert.deepEqual(await own(outside), []);
    assert.match(textOf(await outside.raw('page_text', { tabId: A.id })), /not in this session's tab group/);
    await outside.call('tab_new', { url: server.url('/index.html') });
    assert.equal((await own(outside)).length, 1);
    assert.deepEqual(await own(agentA), [A.id]);
    await outside.call('_session_end', { closeTabs: true });
    outside.close();
  });
});

describe('two tabs, two conversations', () => {
  test('the second tab has its own panel, conversation and tab', async () => {
    await openPanel(B);
    await sharedWith(B.panel);
    assert.notEqual(await conversationOf(B.panel), await conversationOf(A.panel));
    assert.doesNotMatch(await B.panel.log(), /what is on this page/);
    const sent = await B.panel.say('and on this one?');
    assert.deepEqual([sent.tab.id, sent.conversation], [B.id, await conversationOf(B.panel)]);
    agentB = await agentFor(B.panel);
    assert.deepEqual(await own(agentB), [B.id]);
    assert.deepEqual(await own(agentA), [A.id]);
    assert.match(textOf(await agentB.raw('page_text', { tabId: A.id })), /not in this session's tab group/);
    assert.match(textOf(await agentA.raw('page_text', { tabId: B.id })), /not in this session's tab group/);
  });

  test('a reply lands in the conversation it answers', async () => {
    adapter.send({ type: 'chat_reply', conversation: await conversationOf(A.panel), text: 'ANSWER FOR A' });
    adapter.send({ type: 'chat_reply', conversation: await conversationOf(B.panel), text: 'ANSWER FOR B' });
    await A.panel.shows('log', /ANSWER FOR A/);
    await B.panel.shows('log', /ANSWER FOR B/);
    assert.doesNotMatch(await A.panel.log(), /ANSWER FOR B/);
    assert.doesNotMatch(await B.panel.log(), /ANSWER FOR A/);
  });

  test('a panel is hidden on other tabs and back with its history; agents move nobody', async () => {
    const born = await A.panel.evaluate('performance.timeOrigin');
    await activate(B.id);
    await waitFor(async () => (await A.panel.evaluate('document.visibilityState')) === 'hidden', { message: 'A’s panel to hide' });
    assert.equal(await B.panel.evaluate('document.visibilityState'), 'visible');
    await activate(C.id);
    await waitFor(async () => (await B.panel.evaluate('document.visibilityState')) === 'hidden', { message: 'no panel on C' });
    await admin.debug('focus', { reset: true });
    await agentA.call('page_text', {});
    await agentA.call('pointer', { action: 'screenshot' });
    assert.equal(await panelExists(C.id), false, 'no agent work opens a panel');
    assert.deepEqual((await admin.debug('focus', {})).structured.switches, []);
    await activate(A.id);
    await waitFor(async () => (await A.panel.evaluate('document.visibilityState')) === 'visible', { message: 'A’s panel back' });
    assert.equal(await A.panel.evaluate('performance.timeOrigin'), born, 'the same panel, not a new one');
    await A.panel.shows('log', /what is on this page[\s\S]*ANSWER FOR A/);
  });

  test('work and requests in another tab can be seen, gone to and stopped from here', async () => {
    const conversation = await conversationOf(B.panel);
    adapter.send({ type: 'chat_request', conversation, id: 'a_other', kind: 'command', command: 'rm x', why: 'test', allow: true });
    await A.panel.shows('strips', /another tab/);
    assert.doesNotMatch(await A.panel.log(), /rm x/);
    await A.panel.tap('[data-action="go-to-tab"]');
    await waitFor(async () => (await tabOf(B.id)).active, { message: 'the owner’s own click to move them' });
    await B.panel.shows('log', /rm x/);
    adapter.send({ type: 'chat_request_done', id: 'a_other', outcome: 'expired' });
    await activate(A.id);
  });
});

describe('the owner navigates the shared tab', () => {
  test('the agent sees the new page', async () => {
    await navigate(A.id, server.url('/index.html'));
    assert.match(await agentA.text('page_text', {}), /Fixture home/);
  });

  test('a blocked site is not read, and the owner can still visit it', async () => {
    await admin.debug('settings', { settings: { siteRules: [{ pattern: 'localhost', action: 'block' }] } });
    // Past the grace after the agent's last action, the tab is the owner's alone.
    await sleep(6000);
    await navigate(A.id, server.otherOrigin('/colors.html'));
    await sleep(500);
    assert.equal((await tabOf(A.id)).url, server.otherOrigin('/colors.html'), 'the owner was not sent to the blocked page');
    assert.match(textOf(await agentA.raw('page_text', {})), /blocked for agents/);
    await admin.debug('settings', { settings: { siteRules: [] } });
  });

  test('an approval asked about the old page dies with it', async () => {
    await navigate(A.id, server.url('/risky.html'));
    const ref = refOf(await agentA.text('outline_page', { filter: 'interactive' }), /Buy now/);
    const call = agentA.raw('pointer', { action: 'left_click', ref });
    await waitFor(async () => (await questions()).length === 1, { message: 'the approval' });
    await navigate(A.id, server.url('/index.html'));
    assert.match(textOf(await call), /moved to another page/);
    assert.deepEqual(await questions(), []);
  });
});

describe('the gates stay', () => {
  test('Stop holds on a shared tab, and a new message is needed to go on', async () => {
    await A.panel.evaluate('chrome.runtime.sendMessage({ type: "hb-stop" })');
    assert.match(textOf(await agentA.raw('page_text', {})), /owner stopped/);
    await waitFor(async () => (await groupOf(A.id)).title === 'PairTab · alpha (shared): stopped', { message: 'the stopped label' });
    await A.panel.evaluate('chrome.runtime.sendMessage({ type: "hb-resume" })');
    await agentA.call('page_text', {});
  });

  test('a sign-in the owner does themselves cannot be read', async () => {
    await navigate(A.id, server.url('/signin.html'));
    await agentA.call('sign_in', { kind: 'password', seconds: 1 });
    assert.match(textOf(await agentA.raw('page_text', {})), /waiting for the owner/);
    await admin.debug('release-holds', { answer: 'skip' });
    await agentA.call('page_text', {});
  });
  test('a download of the owner’s own from the idle shared tab is not held', async () => {
    await navigate(A.id, server.url('/download.html'));
    await sleep(6000);
    await control.gesture(/download\.html/, 'document.querySelector("a[download]").click(); true');
    await sleep(1500);
    assert.deepEqual(await questions(), []);
  });

  test('a tab the agent’s own click opens joins the group; the shared tab is not let go when it idles', async () => {
    await navigate(A.id, server.url('/hostile.html'));
    const ref = refOf(await agentA.text('outline_page', { filter: 'interactive' }), /A link of the page/);
    await agentA.call('pointer', { action: 'left_click', ref });
    await waitFor(async () => (await own(agentA)).length === 2, { message: 'the agent’s own tab' });
    await admin.debug('settings', { settings: { idleDetachSeconds: 0, idleReleaseSeconds: 0 } });
    await sleep(100);
    await admin.debug('sweep-idle');
    await admin.debug('settings', { settings: { idleDetachSeconds: 180, idleReleaseSeconds: 1800 } });
    assert.deepEqual(await own(agentA), [A.id]);
    assert.equal((await groupOf(A.id)).title.startsWith('PairTab · alpha (shared)'), true);
  });

  test('a new conversation in the panel takes the tab over; the old one sees it no more', async () => {
    await A.panel.evaluate('chrome.runtime.sendMessage({ type: "hb-chat", action: "new", agent: "alpha" })');
    await sharedWith(A.panel);
    const next = await agentFor(A.panel);
    await waitFor(async () => (await own(next)).includes(A.id), { message: 'the new conversation' });
    assert.match(textOf(await agentA.raw('page_text', {})), /No tab of the owner's is shared/);
    agentA.close();
    agentA = next;
  });
});

describe('sharing ends', () => {
  test('when the owner takes the tab out of its group; only their button brings it back', async () => {
    await admin.debug('ungroup-tab', { tabId: A.id });
    await A.panel.shows('share', /not shared[\s\S]*You ended sharing/);
    const r = textOf(await agentA.raw('page_text', {}));
    assert.match(r, /No tab of the owner's is shared[\s\S]*say so instead of guessing/);
    assert.equal((await tabOf(A.id)).owner, undefined);
    assert.deepEqual((await A.panel.say('still there?')).tab, { shared: false, why: 'You ended sharing for this tab.' });
    await A.panel.tap('[data-action="share"]');
    await sharedWith(A.panel);
    agentA.close();
    agentA = await agentFor(A.panel);
    assert.deepEqual(await own(agentA), [A.id]);
  });

  test('when the owner closes the panel: the tab stays, unmarked, and a page of the agent’s own is another tab', async () => {
    await A.panel.say('remember me');
    const { url } = await tabOf(A.id);
    await A.panel.evaluate('window.close()').catch(() => {});
    A.panel.close();
    await waitFor(async () => (await tabOf(A.id)).groupId === -1, { message: 'the tab to leave the group' });
    assert.equal((await tabOf(A.id)).owner, undefined);
    assert.match(textOf(await agentA.raw('page_text', {})), /No tab of the owner's is shared/);
    await agentA.call('navigate', { url: server.url('/colors.html') });
    const mine = await own(agentA);
    assert.equal(mine.length, 1);
    assert.notEqual(mine[0], A.id);
    assert.equal((await tabOf(A.id)).url, url, 'the owner’s tab was not touched');
  });

  test('reopening on the same tab brings the conversation back', async () => {
    await openPanel(A);
    await sharedWith(A.panel);
    await A.panel.shows('log', /remember me/);
  });

  test('when the tab is closed, its turn is stopped', async () => {
    const conversation = await conversationOf(B.panel);
    adapter.send({ type: 'chat_state', conversation, state: 'working' });
    await sleep(200);
    B.panel.close();
    await control.inWorker(`chrome.tabs.remove(${B.id})`);
    await waitFor(() => adapter.got.find(m => m.type === 'chat_stop' && m.conversation === conversation), { message: 'the stop' });
  });
});

/** A shared tab of its own, its panel and its agent. The query keeps its address apart from the others. */
async function shared(page) {
  const tab = await ownerTab(page);
  await openPanel(tab);
  await sharedWith(tab.panel);
  tab.agent = await agentFor(tab.panel);
  assert.deepEqual(await own(tab.agent), [tab.id]);
  return tab;
}

async function drop(tab) {
  tab.agent.close();
  tab.panel.close();
  await control.inWorker(`chrome.tabs.remove(${tab.id})`);
}

const newTab = (before, pattern) => waitFor(async () => (await tabs()).find(t => !before.includes(t.id) && pattern.test(t.url)), { timeout: 5000, message: `a new tab matching ${pattern}` });

/** The owner opens a window, and follows a link, from the shared page. Both must stay theirs. */
async function ownerOpens(tab, address) {
  for (const [expression, pattern] of [
    [`window.open(${JSON.stringify(server.url('/scroll.html'))}); true`, /scroll/],
    [`(() => { const a = document.createElement('a'); a.href = ${JSON.stringify(server.url('/article.html'))}; a.target = '_blank'; document.body.append(a); a.click(); a.remove(); return true; })()`, /article/],
  ]) {
    const before = (await tabs()).map(t => t.id);
    await control.gesture(address, expression);
    const opened = await newTab(before, pattern);
    await sleep(600);
    const now = await tabOf(opened.id);
    assert.deepEqual([now.owner, now.groupId], [undefined, -1], `the owner’s ${pattern} tab is theirs`);
    // Asked of the extension: the agent's own call may still be running.
    const { owner } = await tabOf(tab.id);
    assert.deepEqual((await tabs()).filter(t => t.owner === owner).map(t => t.id), [tab.id]);
    await control.inWorker(`chrome.tabs.remove(${opened.id})`);
  }
}

describe('what the owner opens from the shared tab stays theirs', () => {
  test('while the agent only waits for text', async () => {
    const tab = await shared('/hostile.html?wait');
    const call = tab.agent.raw('wait_for', { text: 'never there', seconds: 8 });
    await sleep(500);
    await ownerOpens(tab, /hostile\.html\?wait/);
    assert.match(textOf(await call), /did not appear/);
    await drop(tab);
  });

  test('while an approval waits', async () => {
    const tab = await shared('/risky.html?approval');
    const ref = refOf(await tab.agent.text('outline_page', { filter: 'interactive' }), /Buy now/);
    const call = tab.agent.raw('pointer', { action: 'left_click', ref });
    await waitFor(async () => (await questions()).length === 1, { message: 'the approval' });
    await ownerOpens(tab, /risky\.html\?approval/);
    await admin.debug('answer', { answer: 'deny' });
    assert.match(textOf(await call), /did not allow/);
    await drop(tab);
  });

  test('during a sign-in, also after Continue', async () => {
    const tab = await shared('/signin.html?hold');
    const call = tab.agent.raw('sign_in', { kind: 'password', seconds: 30 });
    await sleep(1500);
    const before = (await tabs()).map(t => t.id);
    await control.gesture(/signin\.html\?hold/, `window.open(${JSON.stringify(server.url('/scroll.html'))}); true`);
    const opened = await newTab(before, /scroll/);
    await admin.debug('release-holds', { answer: 'continue' });
    assert.match(textOf(await call), /finished signing in/);
    await sleep(600);
    const now = await tabOf(opened.id);
    assert.deepEqual([now.owner, now.groupId], [undefined, -1]);
    assert.deepEqual(await own(tab.agent), [tab.id]);
    await control.inWorker(`chrome.tabs.remove(${opened.id})`);
    await drop(tab);
  });

  test('after the agent took the tab to another page', async () => {
    const tab = await shared('/hostile.html?navigated');
    await tab.agent.call('navigate', { url: server.url('/index.html?arrived') });
    await ownerOpens(tab, /index\.html\?arrived/);
    await drop(tab);
  });

  test('but what a script of the agent’s opens is the agent’s', async () => {
    const tab = await shared('/hostile.html?script');
    await tab.agent.call('run_js', { action: 'javascript_exec', text: `window.open(${JSON.stringify(server.url('/colors.html'))}); 1` });
    await waitFor(async () => (await own(tab.agent)).length === 2, { message: 'the agent’s tab' });
    const extra = (await own(tab.agent)).find(id => id !== tab.id);
    await control.inWorker(`chrome.tabs.remove(${extra})`);
    await drop(tab);
  });
});

describe('a share that ends or moves in the middle of an action', () => {
  test('a window the owner then opens from that page opens', async () => {
    const tab = await shared('/risky.html?ended');
    const ref = refOf(await tab.agent.text('outline_page', { filter: 'interactive' }), /Buy now/);
    const call = tab.agent.raw('pointer', { action: 'left_click', ref });
    await waitFor(async () => (await questions()).length === 1, { message: 'the approval' });
    await admin.debug('ungroup-tab', { tabId: tab.id });
    assert.equal((await call).isError, true);
    const before = (await tabs()).map(t => t.id);
    await control.gesture(/risky\.html\?ended/, `window.open(${JSON.stringify(server.url('/scroll.html'))}); true`);
    const opened = await newTab(before, /scroll/);
    assert.equal(opened.owner, undefined);
    await control.inWorker(`chrome.tabs.remove(${opened.id})`);
    await drop(tab);
  });

  test('handing the tab to another agent expires the old question and cancels the running call', async () => {
    const beta = await chatAdapter('beta');
    const select = (panel, agent) => panel.evaluate(`chrome.runtime.sendMessage({ type: "hb-chat", action: "select", agent: "${agent}" })`);
    const tab = await shared('/risky.html?handed');
    await waitFor(async () => (await tab.panel.state()).chat.some(a => a.name === 'beta'), { message: 'the second agent' });
    const ref = refOf(await tab.agent.text('outline_page', { filter: 'interactive' }), /Buy now/);
    const click = tab.agent.raw('pointer', { action: 'left_click', ref });
    await waitFor(async () => (await questions()).length === 1, { message: 'the approval' });
    await select(tab.panel, 'beta');
    await waitFor(async () => (await questions()).length === 0, { timeout: 5000, message: 'the question to go' });
    assert.match(textOf(await click), /stopped being shared/);

    await select(tab.panel, 'alpha');
    await sharedWith(tab.panel);
    const again = await agentFor(tab.panel);
    const wait = again.raw('wait_for', { text: 'never there', seconds: 20 });
    await sleep(500);
    await select(tab.panel, 'beta');
    const r = await wait;
    assert.match(textOf(r), /cancelled/);
    again.close();
    await drop(tab);
    beta.close();
  });
});

describe('pages and tabs that are special', () => {
  test('a browser page says it cannot be shared; a web page in the same tab then is', async () => {
    const id = await control.inWorker(`chrome.tabs.create({ url: 'chrome://version/', active: true }).then(t => t.id)`);
    const D = { id };
    await waitFor(async () => (await tabOf(id)).url === 'chrome://version/', { message: 'the browser page' });
    await openPanel(D);
    await D.panel.shows('share', /not shared[\s\S]*can’t be shared/);
    assert.equal((await tabOf(id)).groupId, -1);
    assert.equal((await D.panel.say('read this')).tab.shared, false);
    // Stop all and the settings are still here.
    assert.equal(await D.panel.evaluate('!!document.getElementById("settings")'), true);
    await navigate(id, server.url('/article.html'));
    await sharedWith(D.panel);
    D.panel.close();
    await control.inWorker(`chrome.tabs.remove(${id})`);
  });

  test('the owner’s own group gets the tab back', async () => {
    const E = await ownerTab('/keys.html');
    const mine = await control.inWorker(`chrome.tabs.group({ tabIds: [${E.id}] }).then(id => chrome.tabGroups.update(id, { title: 'mine', color: 'green' })).then(g => g.id)`);
    await openPanel(E);
    await sharedWith(E.panel);
    assert.notEqual((await tabOf(E.id)).groupId, mine);
    await E.panel.evaluate('window.close()').catch(() => {});
    E.panel.close();
    await waitFor(async () => (await groupOf(E.id))?.title === 'mine', { message: 'the owner’s group' });
    assert.equal((await groupOf(E.id)).color, 'green');
    await control.inWorker(`chrome.tabs.remove(${E.id})`);
  });

  test('the extension’s own move, reported late, does not end the share', async () => {
    const J = await ownerTab('/keys.html?late');
    const mine = await control.inWorker(`chrome.tabs.group({ tabIds: [${J.id}] }).then(id => chrome.tabGroups.update(id, { title: 'late', color: 'red' })).then(g => g.id)`);
    await admin.debug('late-group-event');
    await openPanel(J);
    await sharedWith(J.panel);
    await sleep(800);
    assert.match(await J.panel.share(), /shared with alpha/);
    assert.match((await groupOf(J.id)).title, /\(shared\)$/);
    assert.notEqual((await tabOf(J.id)).groupId, mine);
    await J.panel.evaluate('window.close()').catch(() => {});
    J.panel.close();
    await waitFor(async () => (await groupOf(J.id))?.title === 'late', { message: 'the owner’s group' });
    await control.inWorker(`chrome.tabs.remove(${J.id})`);
  });

  test('a pinned tab is shared without being unpinned', async () => {
    const F = await ownerTab('/mouse.html');
    await control.inWorker(`chrome.tabs.update(${F.id}, { pinned: true })`);
    await openPanel(F);
    await sharedWith(F.panel);
    assert.equal(await control.inWorker(`chrome.tabs.get(${F.id}).then(t => t.pinned)`), true);
    F.panel.close();
    await control.inWorker(`chrome.tabs.remove(${F.id})`);
  });

  test('a script the agent runs does not close the shared tab', async () => {
    const H = await ownerTab('/nofocus.html');
    await openPanel(H);
    await sharedWith(H.panel);
    const agent = await agentFor(H.panel);
    await agent.raw('run_js', { action: 'javascript_exec', text: 'window.close()' });
    await sleep(800);
    assert.ok(await tabOf(H.id));
    agent.close();
    H.panel.close();
    await control.inWorker(`chrome.tabs.remove(${H.id})`);
  });

  test('a tab another agent is working in is not shared', async () => {
    const outside = await connect(browser, { name: 'other', persistent: true });
    const id = (await outside.call('tab_new', { url: server.url('/popup.html') })).structured.tabId;
    const I = { id };
    await openPanel(I);
    await I.panel.shows('share', /not shared[\s\S]*other is working in this tab/);
    assert.equal((await tabOf(id)).owner, 'other');
    await outside.call('_session_end', { closeTabs: false });
    outside.close();
    I.panel.close();
    await control.inWorker(`chrome.tabs.remove(${id})`);
  });

  test('after an extension reload nothing stays marked as shared', async () => {
    const G = await ownerTab('/shadow.html');
    await openPanel(G);
    await sharedWith(G.panel);
    assert.match((await groupOf(G.id)).title, /^PairTab · alpha( \d+)? \(shared\)$/);
    await admin.debug('simulate-reload');
    // It ends every session, the test's own too, so Chrome is asked directly.
    await waitFor(async () => (await control.inWorker(`chrome.tabs.get(${G.id}).then(t => t.groupId)`)) === -1, { message: 'no stale mark' });
  });
});
