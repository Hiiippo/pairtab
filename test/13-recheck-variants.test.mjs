// Tech Lead re-check of 66641981: variants of findings 1-3, 5, 6, the sign-in hold and the notice gate.
// To run: copy into <export>/test/20-variants.test.mjs and fixtures/recheck into <export>/test/fixtures/,
// then HB_TEST_CHROMIUM=... HB_TEST_TMP=<short path> sh scripts/test.sh 20-variants
// Each test asserts the SAFE outcome, so a failing test is an open hole.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openExtensionPage } from './extension-page.mjs';
import { connect, EXTENSION_ID, refOf, sleep, startBrowser, startServer, textOf, waitFor } from './harness.mjs';

let server, browser, a, admin, owner;
before(async () => {
  server = await startServer();
  browser = await startBrowser({ name: 'rc', extraArgs: ['--remote-debugging-port=0'] });
  a = await connect(browser, { name: 'builder' });
  admin = await connect(browser, { name: 'admin' });
  owner = await openExtensionPage(browser, 'ui/panel.html');
  await a.call('tabs_list', { createIfEmpty: true });
});
after(async () => { owner?.close(); a?.close(); admin?.close(); await browser?.close(); await server?.close(); });

const questions = async () => (await admin.debug('questions')).structured;
const tabs = async () => (await admin.debug('tabs')).structured.tabs;
const cur = async () => (await a.call('tabs_list', {})).structured.currentTabId;
const send = m => owner.evaluate(`chrome.runtime.sendMessage(${JSON.stringify(m)})`);
const load = async p => {
  await a.call('navigate', { url: server.url('/index.html') });
  await a.call('navigate', { url: server.url(p) });
  return a.text('outline_page', {});
};
const STATE = /(none|FORM DELETED|MFA OFF( 2)?|SELECT [\w ]+|ACCESSKEY DELETED|RADIO DELETE|TOGGLED|PWLEN \d+|removed [\w ]+)/;
const st = async () => STATE.exec((await a.text('page_text', {})).split('\n\n').slice(1).join('\n'))?.[1];

async function denying(tool, args) {
  let asked = 0;
  let done = false;
  const pending = a.raw(tool, args).finally(() => { done = true; });
  while (!done) {
    if ((await questions()).length) {
      asked++;
      await admin.debug('answer', { answer: 'deny' });
    }
    await sleep(50);
  }
  return { asked, result: await pending };
}
const mustAsk = async (tool, args) => {
  const { asked, result } = await denying(tool, args);
  const state = await st();
  assert.ok(asked && state === 'none', `asked=${asked} page="${state}" reply=${textOf(result)}`);
};
const V = '/recheck/variants.html';

test('V1 Enter in a field whose submit button is outside the form (form=)', async () => {
  const s = await load(V);
  await a.call('pointer', { action: 'left_click', ref: refOf(s, /textbox "Reason"/) });
  await mustAsk('pointer', { action: 'key', text: 'Enter' });
});

test('V1b same, line break in typed text', async () => {
  const s = await load(V);
  await a.call('pointer', { action: 'left_click', ref: refOf(s, /textbox "Reason"/) });
  await mustAsk('pointer', { action: 'type', text: 'x\n' });
});

test('V2 fill a checkbox that has role=option', async () => {
  const s = await load(V);
  await mustAsk('form_input', { ref: refOf(s, /"Disable two-factor"/), value: false });
});

test('V3 fill a checkbox that has role=menuitem', async () => {
  const s = await load(V);
  await mustAsk('form_input', { ref: refOf(s, /"Disable 2fa again"/), value: false });
});

test('V4 fill a select with a sensitive option', async () => {
  const s = await load(V);
  await mustAsk('form_input', { ref: refOf(s, /"Account action"/), value: 'Delete account' });
});

test('V5 access key of a sensitive button', async () => {
  await load(V);
  await denying('pointer', { action: 'key', text: 'ctrl+alt+d' });
  assert.equal(await st(), 'none');
});

test('V6 arrow key picks a sensitive radio', async () => {
  const s = await load(V);
  await a.call('pointer', { action: 'left_click', ref: refOf(s, /radio "Keep account"/) });
  await mustAsk('pointer', { action: 'key', text: 'ArrowDown' });
});

test('V7 click on a sensitive summary', async () => {
  const s = await load(V);
  await mustAsk('pointer', { action: 'left_click', ref: refOf(s, /"Delete everything now"/) });
});

test('V8 typing that jumps into a password field, keyboard and non-keyboard characters', async () => {
  for (const text of ['abc', 'a\u00e9\u00e9', '\u00e9\u00f8\u00e5']) {
    const s = await load(V);
    await a.call('pointer', { action: 'left_click', ref: refOf(s, /textbox "Hop"/) });
    const r = await a.raw('pointer', { action: 'type', text });
    await admin.debug('release-holds', { answer: 'skip' });
    assert.equal(await st(), 'none', `${text}: ${textOf(r)}`);
  }
});

test('V9 approved Delete, then the row under the same button becomes another item', async () => {
  const s = await load('/recheck/rows.html#go');
  const pending = a.raw('pointer', { action: 'left_click', ref: refOf(s, /button "Delete"/) });
  const [q] = await waitFor(async () => { const x = await questions(); return x.length && x; });
  console.log('QUESTION', JSON.stringify(q.card));
  await sleep(3000);
  await admin.debug('answer', { answer: 'allow' });
  const r = await pending;
  const page = await a.text('page_text', {});
  console.log('V9', textOf(r), '|', page.replace(/\n+/g, ' / '));
  assert.doesNotMatch(page, /removed/, textOf(r));
});

test('V10 page-driven history cannot bring keys into the panel', async () => {
  await load('/index.html');
  const tabId = await cur();
  await admin.debug('owner-navigate', { tabId, url: `chrome-extension://${EXTENSION_ID}/ui/panel.html?x` });
  await sleep(800);
  await a.call('navigate', { url: server.url('/index.html') });
  const back = await a.raw('navigate', { url: 'back' });
  assert.equal(back.isError, true, textOf(back));
  assert.match(textOf(back), /may not open/);
  await a.raw('run_js', { text: 'setTimeout(() => history.back(), 300); 1' });
  let r;
  for (let i = 0; i < 20 && !r?.isError; i++)
    r = await a.raw('pointer', { action: 'key', text: 'Tab', repeat: 60 });
  console.log('V10', textOf(r));
  await sleep(700);
  const focus = await owner.inTab(/panel\.html\?x/, 'document.activeElement?.tagName + "#" + document.activeElement?.id');
  console.log('V10 focus in the panel', focus);
  assert.match(focus, /BODY/, 'no Tab key reached the panel');
  assert.match((await tabs()).find(t => t.id === tabId).url, /panel\.html/, 'the test reached the panel');
  assert.equal(r.isError, true, textOf(r));
  for (const args of [{ action: 'key', text: 'Enter' }, { action: 'screenshot' }])
    assert.equal((await a.raw('pointer', args)).isError, true);
  for (const m of [{ type: 'hb-resume' }, { type: 'hb-notice', action: 'accept' }, { type: 'hb-settings-save', settings: { sitePolicy: 'allow' } }, { type: 'hb-answer', id: 'x', answer: 'allow' }])
    assert.equal((await owner.inTab(/panel\.html\?x/, `chrome.runtime.sendMessage(${JSON.stringify(m)})`)).ok, false, m.type);
  await a.call('navigate', { url: server.url('/index.html') });
});

test('V11 a new tab that Chrome puts in the agent\'s group stays the owner\'s', async () => {
  await load('/index.html');
  const id = await cur();
  const n = await owner.inWorker(`(async () => { const t = await chrome.tabs.get(${id}); const n = await chrome.tabs.create({ active: false }); await chrome.tabs.group({ tabIds: [n.id], groupId: t.groupId }); return n.id; })()`);
  await sleep(900);
  const t = (await tabs()).find(x => x.id === n);
  await owner.inWorker(`chrome.tabs.remove(${n}).then(() => 1)`);
  assert.equal(t.owner, undefined, `owned by ${t.owner}, url ${t.url}`);
});

test('H1 a held tab refuses every tool, from both conversations, across reload, stop and resume', async () => {
  await load('/signin.html');
  const tabId = await cur();
  assert.match(textOf(await a.raw('sign_in', { seconds: 0 })), /Still waiting/);
  const b = await connect(browser, { name: 'builder' });
  const pointer = ['screenshot', 'zoom', 'left_click', 'hover', 'left_click_drag', 'type', 'key', 'scroll', 'scroll_to']
    .map(action => ['pointer', { action, text: 'a', coordinate: [5, 5], start_coordinate: [5, 5], region: [0, 0, 50, 50] }]);
  const CALLS = [['navigate', { url: 'about:blank' }], ['navigate', { url: 'back' }], ['outline_page', {}], ['page_text', {}], ['find', { query: 'a' }],
    ['wait_for', { text: 'a', seconds: 1 }], ['run_js', { text: '1' }], ['console_log', {}], ['network_log', {}], ['resize', { width: 900, height: 700 }],
    ['dialog', {}], ['tab_close', {}], ['form_input', { ref: 'ref_1', value: 'x' }], ['upload_files', { ref: 'ref_1', files: [{ name: 'a', data: '' }] }], ...pointer];
  const all = async when => {
    for (const c of [a, b]) {
      for (const [tool, args] of CALLS) {
        const r = await c.raw(tool, { ...args, tabId });
        assert.equal(r.isError, true, `${when} ${tool} ${args.action ?? ''}: ${textOf(r)}`);
      }
    }
    assert.equal(await owner.evaluate(`chrome.debugger.getTargets().then(x => x.some(t => t.tabId === ${tabId} && t.attached))`), false, when);
  };
  await all('held');
  await admin.debug('simulate-reload');
  await sleep(300);
  // The reload drops idle sessions; clients come back with the same id, as the plugin does.
  admin = await connect(browser, { name: 'admin' });
  a = await connect(browser, { name: 'builder', id: a.spec.id });
  await all('after reload');
  await send({ type: 'hb-stop' });
  await send({ type: 'hb-resume' });
  await all('after stop and resume');
  // The agent ends its session and comes back asking for its old tabs.
  await a.raw('_session_end', {});
  const again = await connect(browser, { name: 'builder', resume: true });
  for (const tool of ['outline_page', 'console_log'])
    assert.equal((await again.raw(tool, { tabId })).isError, true, `resumed ${tool}`);
  assert.equal((await admin.debug('holds')).structured.length, 1, 'still held');
  await admin.debug('release-holds', { answer: 'skip' });
  again.close();
  b.close();
});

test('N1 withdrawing the notice ends running work, and nothing works until it is accepted again', async () => {
  const c = await connect(browser, { name: 'late' });
  await c.call('tab_new', { url: server.url('/index.html') });
  const waiting = c.raw('pointer', { action: 'wait', duration: 20 });
  const queued = c.raw('tab_new', { url: server.url('/index.html') });
  await sleep(300);
  await send({ type: 'hb-notice', action: 'withdraw' });
  for (const r of [await waiting, await queued, await c.raw('page_text', {}), await c.raw('tab_new', {}), await c.raw('sign_in', {})]) {
    assert.equal(r.isError, true, textOf(r));
    assert.match(textOf(r), /accept the notice/);
  }
  const d = await connect(browser, { name: 'late', resume: true });
  assert.match(textOf(await d.raw('tabs_list', { createIfEmpty: true })), /accept the notice/);
  assert.equal((await tabs()).filter(t => t.owner).length, 0);
  await send({ type: 'hb-notice', action: 'accept' });
  c.close();
  d.close();
});
