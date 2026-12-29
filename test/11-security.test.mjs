// Regression tests for the security review of 282f9e8. Each is named after its finding. Built from
// the reviewer's proof tests.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { openExtensionPage } from './extension-page.mjs';
import { connect, EXTENSION_ID, refOf, root, sleep, startBrowser, startServer, textOf, waitFor } from './harness.mjs';

let server, browser, a, admin, owner;

before(async () => {
  server = await startServer();
  browser = await startBrowser({ name: 'sec', extraArgs: ['--remote-debugging-port=0'] });
  a = await connect(browser, { name: 'builder' });
  admin = await connect(browser, { name: 'admin' });
  owner = await openExtensionPage(browser, 'ui/panel.html');
  await a.call('tabs_list', { createIfEmpty: true });
});

after(async () => {
  owner?.close();
  a?.close();
  admin?.close();
  await browser?.close();
  await server?.close();
});

const questions = async () => (await admin.debug('questions')).structured;
const settings = s => admin.debug('settings', { settings: s });
const tabs = async () => (await admin.debug('tabs')).structured.tabs;
const audit = () => fs.readFileSync(path.join(browser.base, 'logs', 'audit.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
const currentTab = async () => (await a.call('tabs_list', {})).structured.currentTabId;
const attached = tabId => owner.evaluate(`chrome.debugger.getTargets().then(all => all.some(t => t.tabId === ${tabId} && t.attached))`);
const send = message => owner.evaluate(`chrome.runtime.sendMessage(${JSON.stringify(message)})`);

async function load(page) {
  await a.call('navigate', { url: server.url('/index.html') });
  await a.call('navigate', { url: server.url(page) });
  return a.text('outline_page', {});
}

const STATE = /(none|DELETED2|FRAME DELETED|ALL DELETED|draft deleted|DELETED|MFA OFF)/;
const pageState = async () => STATE.exec(await a.text('page_text', {}))?.[1];

/** Runs a call, denying whatever it asks. */
async function denying(tool, args, client = a) {
  let asked = 0;
  let done = false;
  const pending = client.raw(tool, args).finally(() => { done = true; });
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
  assert.ok(asked, `no approval was asked: ${textOf(result)}`);
  assert.equal(await pageState(), 'none', textOf(result));
};

describe('finding 1: approval cannot be skipped', () => {
  test('1a drag from a risky button to just beside it', async () => {
    const snap = await load('/security/poc.html');
    const hover = await a.text('pointer', { action: 'hover', ref: refOf(snap, /button "Delete account"/) });
    const [, x, y] = /at \((\d+), (\d+)\)/.exec(hover);
    await mustAsk('pointer', { action: 'left_click_drag', start_coordinate: [+x, +y], coordinate: [+x + 2, +y] });
  });

  test('1b click with the ref of a container around the button', async () => {
    const snap = await load('/security/poc.html');
    await mustAsk('pointer', { action: 'left_click', ref: refOf(snap, /region "Cookies"/) });
  });

  test('1c click with the ref of an iframe', async () => {
    const snap = await load('/security/poc.html');
    await mustAsk('pointer', { action: 'left_click', ref: refOf(snap, /iframe "Widget"/) });
  });

  const focusDeleteButton = async () => {
    const snap = await load('/security/poc.html');
    await a.call('pointer', { action: 'left_click', ref: refOf(snap, /"Search"/) });
  };

  test('1d a typed space on a focused button', async () => {
    await focusDeleteButton();
    await a.call('pointer', { action: 'key', text: 'Tab' });
    await mustAsk('pointer', { action: 'type', text: ' ' });
  });

  test('1e Tab and line break inside typed text', async () => {
    await focusDeleteButton();
    await mustAsk('pointer', { action: 'type', text: 'x\t\n' });
  });

  test('1f fill with the ref of a group around a checkbox', async () => {
    const snap = await load('/security/poc.html');
    await mustAsk('form_input', { ref: refOf(snap, /group "Options"/), value: false });
  });

  test('1g a menuitemcheckbox is gated', async () => {
    const snap = await load('/security/poc.html');
    await mustAsk('form_input', { ref: refOf(snap, /menuitemcheckbox/), value: false });
  });
});

test('finding 2: the approved action is not carried out on something else after the page moved', async () => {
  const snap = await load('/security/shift.html#go');
  const pending = a.raw('pointer', { action: 'left_click', ref: refOf(snap, /"Delete draft"/) });
  await waitFor(async () => (await questions()).length, { message: 'the question' });
  await sleep(3500);
  await admin.debug('answer', { answer: 'allow' });
  const result = await pending;
  assert.equal(result.isError, true, textOf(result));
  assert.match(textOf(result), /page changed/i);
  assert.equal(await pageState(), 'none');
});

describe('finding 3: agents cannot use the extension\'s own pages', () => {
  const PANEL = `chrome-extension:${EXTENSION_ID}/ui/panel.html`;

  test('3a browser and extension addresses are refused however they are spelled', async () => {
    for (const url of ['chrome:version', PANEL, `CHROME-EXTENSION:${EXTENSION_ID}/ui/panel.html`, 'data:text/html,x']) {
      for (const tool of ['tab_new', 'navigate']) {
        const r = await a.raw(tool, { url });
        assert.equal(r.isError, true, `${tool} ${url}: ${textOf(r)}`);
        assert.match(textOf(r), /may not open/, `${tool} ${url}`);
      }
    }
  });

  test('3b Allow and Resume cannot be pressed from a tab an agent owns', async () => {
    const other = await connect(browser, { name: 'other' });
    const halted = await connect(browser, { name: 'halted' });
    try {
      await halted.call('tabs_list', { createIfEmpty: true });
      await send({ type: 'hb-stop', sessionId: halted.spec.id });
      await other.call('tabs_list', { createIfEmpty: true });
      await other.call('navigate', { url: server.url('/risky.html') });
      const snap = await other.text('outline_page', {});
      await a.call('navigate', { url: server.url('/index.html') });
      const tabId = await currentTab();
      // However the tab got there: here the owner takes it to the panel, and the agent still owns it.
      await admin.debug('owner-navigate', { tabId, url: `chrome-extension://${EXTENSION_ID}/ui/panel.html?in-agent-tab` })
        .catch(() => a.call('navigate', { url: PANEL }));

      const buying = other.raw('pointer', { action: 'left_click', ref: refOf(snap, /button "Buy now"/) });
      const [question] = await waitFor(async () => { const q = await questions(); return q.length && q; }, { message: 'the question' });
      const allow = await owner.inTab(/in-agent-tab/, `chrome.runtime.sendMessage({ type: 'hb-answer', id: ${JSON.stringify(question.id)}, answer: 'allow' })`);
      assert.equal(allow.ok, false, 'Allow was accepted from an agent tab');
      const resume = await owner.inTab(/in-agent-tab/, `chrome.runtime.sendMessage({ type: 'hb-resume' })`);
      assert.equal(resume.ok, false, 'Resume was accepted from an agent tab');

      // And the agent's own input does not reach the page.
      for (const args of [{ action: 'key', text: 'Tab Enter' }, { action: 'type', text: ' ' }, { action: 'left_click', coordinate: [100, 100] }, { action: 'screenshot' }]) {
        const r = await a.raw('pointer', { ...args, tabId });
        assert.equal(r.isError, true, `${args.action}: ${textOf(r)}`);
      }
      assert.equal(await attached(tabId), false);
      assert.equal((await questions()).length, 1, 'the question is still waiting for the owner');
      assert.match(textOf(await halted.raw('page_text', {})), /stopped/);
      await admin.debug('answer', { answer: 'deny' });
      assert.match(textOf(await buying), /did not allow/);
    } finally {
      await send({ type: 'hb-resume' });
      await a.raw('tab_close', {});
      await a.call('tabs_list', { createIfEmpty: true });
      other.close();
      halted.close();
    }
  });
});

test('finding 5: a password field takes no key that writes or pastes, however it is spelled', async () => {
  const snap = await load('/security/pw.html');
  await a.call('pointer', { action: 'left_click', ref: refOf(snap, /textbox "Password"/) });
  for (const text of ['a', 'period', 'minus', 'period minus', 'space', 'shift+a', 'cmd+v', 'command+v', 'Command+V', 'super+v', 'ctrl+v', 'Delete', 'Backspace']) {
    const r = await a.raw('pointer', { action: 'key', text });
    assert.equal(r.isError, true, `${text} was not refused`);
    await admin.debug('release-holds', { answer: 'skip' });
    await a.call('pointer', { action: 'left_click', ref: refOf(snap, /textbox "Password"/) }).catch(() => {});
  }
  await admin.debug('release-holds', { answer: 'skip' });
  assert.match(await a.text('page_text', {}), /len 0/);
  await a.call('pointer', { action: 'key', text: 'Tab' });
});

test('finding 6: a tab that only names an agent tab as its opener stays the owner\'s', async () => {
  await a.call('navigate', { url: server.url('/index.html') });
  const openerTabId = await currentTab();
  // What Chrome reports for the owner's own New Tab next to an agent's tab: a created tab whose
  // opener is that tab (tab_strip_model.cc), with no navigation from the page. A test cannot press
  // the real New Tab key, so the worker is handed that event for a real tab of the owner's.
  const { structured } = await admin.debug('open-user-tab', {});
  await owner.inWorker(`chrome.tabs.get(${structured.tabId}).then(t => { chrome.tabs.onCreated.dispatch({ ...t, openerTabId: ${openerTabId} }); return true; })`);
  await sleep(700);
  const all = await tabs();
  assert.equal(all.find(t => t.id === openerTabId).owner, 'builder');
  assert.equal(all.find(t => t.id === structured.tabId).owner, undefined);
});

test('finding 7: Stop for one conversation stops every conversation of that agent', async () => {
  const one = await connect(browser, { name: 'twin' });
  const two = await connect(browser, { name: 'twin' });
  try {
    for (const c of [one, two])
      await c.call('tabs_list', { createIfEmpty: true });
    await send({ type: 'hb-stop', sessionId: one.spec.id });
    for (const c of [one, two])
      assert.match(textOf(await c.raw('page_text', {})), /stopped/);
    await a.call('tabs_list', {});
    assert.equal((await a.raw('page_text', {})).isError ?? false, false);
  } finally {
    await send({ type: 'hb-resume' });
    one.close();
    two.close();
  }
});

test('finding 8: an idle agent loses its debugger, and later its tabs', async () => {
  const idle = await connect(browser, { name: 'idle' });
  try {
    await idle.call('tabs_list', { createIfEmpty: true });
    await idle.call('navigate', { url: server.url('/index.html') });
    const tabId = (await idle.call('tabs_list', {})).structured.currentTabId;
    assert.equal(await attached(tabId), true);
    await settings({ idleDetachSeconds: 1, idleReleaseSeconds: 3600 });
    await sleep(1300);
    await admin.debug('sweep-idle');
    assert.equal(await attached(tabId), false);
    assert.equal((await tabs()).find(t => t.id === tabId).owner, 'idle');
    await settings({ idleReleaseSeconds: 1 });
    await admin.debug('sweep-idle');
    assert.equal((await tabs()).find(t => t.id === tabId).owner, undefined);
  } finally {
    await settings({ idleDetachSeconds: 180, idleReleaseSeconds: 1800 });
    idle.close();
    await a.call('tabs_list', { createIfEmpty: true });
  }
});

describe('finding 9: downloads are not missed', () => {
  const downloadQuestion = () => waitFor(async () => (await questions()).find(q => /download/i.test(JSON.stringify(q))), { message: 'a download question', timeout: 8000 });

  // First, while the page's origin has downloaded nothing: Chrome itself holds back a second automatic one.
  test('9b a download that starts long after the last action', async () => {
    await load('/security/dl.html#late');
    await sleep(24500);
    await downloadQuestion();
    await admin.debug('answer', { answer: 'deny' });
  });

  test('9a a cross-origin link without a referrer', async () => {
    const snap = await load('/security/dl.html');
    await a.call('pointer', { action: 'left_click', ref: refOf(snap, /"Get one"/) });
    await downloadQuestion();
    await admin.debug('answer', { answer: 'deny' });
    await waitFor(() => audit().some(l => l.action === 'download' && l.approval === 'denied'), { message: 'the audit line' });
  });
});

test('finding 10: a new site is asked about unless the owner chose otherwise', async () => {
  const fresh = await startBrowser({ name: 'fresh', fresh: true });
  const first = await connect(fresh, { name: 'builder' });
  const boss = await connect(fresh, { name: 'admin' });
  try {
    await boss.debug('notice', { accept: true }).catch(() => {});
    assert.equal((await boss.debug('settings-get')).structured.sitePolicy, 'ask');
    const pending = first.raw('tab_new', { url: server.url('/index.html') });
    await waitFor(async () => (await boss.debug('questions')).structured.length, { message: 'the site question', timeout: 8000 });
    await boss.debug('answer', { answer: 'deny' });
    assert.match(textOf(await pending), /did not allow/);
  } finally {
    first.close();
    boss.close();
    await fresh.close();
  }
});

test('finding 11: a blocked site gives away no logs or dialog text', async () => {
  await a.call('navigate', { url: server.url('/index.html') });
  await a.call('run_js', { text: 'console.log("SECRET-LOG"); fetch("/api/echo?SECRET-REQUEST=1"); 1' });
  await settings({ siteRules: [{ pattern: '127.0.0.1', action: 'block' }] });
  try {
    for (const [tool, args] of [['page_text', {}], ['console_log', {}], ['network_log', {}], ['dialog', { accept: true }]]) {
      const r = await a.raw(tool, args);
      assert.equal(r.isError, true, `${tool}: ${textOf(r)}`);
      assert.doesNotMatch(textOf(r), /SECRET/, tool);
    }
    assert.doesNotMatch(textOf(await a.raw('tabs_list', {})), /Fixture home|index\.html/);
  } finally {
    await settings({ siteRules: [] });
  }
});

describe('finding 12: page output', () => {
  test('12a text the owner cannot see is left out', async () => {
    const snap = await load('/security/poc.html');
    for (const out of [snap, await a.text('page_text', {}), textOf(await a.raw('find', { query: 'INJECTION' }))])
      assert.doesNotMatch(out, /(INVISIBLE|TINY|OFFSCREEN) INJECTION"?\n|(INVISIBLE|TINY|OFFSCREEN) INJECTION$/m);
    assert.match(snap, /Delete account/);
  });

  test('12b codes and tokens in addresses are redacted everywhere', async () => {
    const url = server.url('/index.html?code=S3CRETCODE&access_token=S3CRETTOKEN#id_token=S3CRETID');
    const out = [
      textOf(await a.call('navigate', { url })),
      textOf(await a.call('tabs_list', {})),
      JSON.stringify((await a.call('tabs_list', {})).structured),
      await a.text('outline_page', {}),
      await a.text('page_text', {}),
    ];
    for (const text of out)
      assert.doesNotMatch(text, /S3CRET/);
  });
});

describe('finding 13: the audit log says what was approved and what the owner did', () => {
  test('13a approvals carry a label, owner actions are logged', async () => {
    await a.call('navigate', { url: server.url('/risky.html') });
    const snap = await a.text('outline_page', {});
    const pending = a.raw('pointer', { action: 'left_click', ref: refOf(snap, /button "Buy now"/) });
    const [q] = await waitFor(async () => { const x = await questions(); return x.length && x; });
    await send({ type: 'hb-answer', id: q.id, answer: 'deny' });
    await pending;
    await send({ type: 'hb-stop' });
    await send({ type: 'hb-resume' });
    await send({ type: 'hb-settings-save', settings: { devSites: [] } });
    await sleep(500);
    const lines = audit();
    assert.ok(lines.some(l => l.class === 2 && /Buy now/.test(l.label)), 'the approval label');
    for (const action of ['deny', 'stop all', 'resume all', 'settings'])
      assert.ok(lines.some(l => l.actor === 'owner' && l.action === action), action);
  });

  test('13b a refused open logs the site that was refused', async () => {
    await a.call('navigate', { url: server.url('/index.html') });
    await settings({ siteRules: [{ pattern: 'blocked.invalid', action: 'block' }] });
    await a.raw('navigate', { url: 'https://blocked.invalid/' });
    await settings({ siteRules: [] });
    await sleep(300);
    assert.equal(audit().filter(l => l.result === 'blocked_site').at(-1).site, 'blocked.invalid');
  });
});

describe('finding 14: hardening', () => {
  test('14a the upload question shows the folder and the receiving site', async () => {
    const snap = await load('/upload.html');
    const ref = /\[(ref_\w+)\][^\n]*(file|Choose)|(?:file|Choose)[^\n]*\[(ref_\w+)\]/i.exec(snap);
    const pending = a.raw('upload_files', { ref: ref?.[1] ?? ref?.[3], files: [{ name: 'note.txt', folder: '/Users/someone/private', mimeType: 'text/plain', data: 'aGk=', lastModified: 0 }] });
    const [q] = await waitFor(async () => { const x = await questions(); return x.length && x; });
    assert.match(JSON.stringify(q), /\/Users\/someone\/private\/note\.txt/);
    assert.match(JSON.stringify(q), /127\.0\.0\.1/);
    await admin.debug('answer', { answer: 'deny' });
    await pending;
  });

  test('14b the release build has no test hooks', () => {
    const background = fs.readFileSync(path.join(root, 'dist', 'extension', 'background.js'), 'utf8');
    assert.doesNotMatch(background, /simulate-reload|open-user-tab|owner-navigate/);
  });
});
