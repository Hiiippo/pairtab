// Phase 1 requirements: class 3 refusals, Stop, unattended runs, audit log, focus rule, panel.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { connect, refOf, sleep, startBrowser, startServer, textOf, waitFor } from './harness.mjs';

let server, browser, a, admin;

before(async () => {
  server = await startServer();
  browser = await startBrowser({ name: 'phase1', extraArgs: ['--remote-debugging-port=0', '--host-resolver-rules=MAP *.example.test 127.0.0.1'] });
  a = await connect(browser, { name: 'builder' });
  admin = await connect(browser, { name: 'admin' });
  await a.call('tabs_list', { createIfEmpty: true });
});

after(async () => {
  a?.close();
  admin?.close();
  await browser?.close();
  await server?.close();
});

const audit = () => fs.readFileSync(path.join(browser.base, 'logs', 'audit.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
const questions = async () => (await admin.debug('questions')).structured;
const answer = async value => {
  await waitFor(async () => (await questions()).length, { message: 'an approval question' });
  await admin.debug('answer', { answer: value });
};

const skipSignIn = () => admin.debug('release-holds', { answer: 'skip' });

describe('passwords, cards and codes are never typed (class 3)', () => {
  let snap;
  const ref = pattern => refOf(snap, pattern);
  const REFUSED = /password, card or security-code field.*Ask the owner to sign in/;
  const value = async id => textOf(await a.call('find', { query: id }));

  before(async () => {
    await a.call('navigate', { url: server.url('/signin.html') });
    snap = await a.text('outline_page', { filter: 'interactive' });
  });

  for (const [name, pattern] of [['password', /textbox "Password"/], ['card number', /"Card number"/], ['security code by autocomplete', /"Three digits"/], ['one-time code by label', /"Verification code"/], ['a field inside an iframe', /"CVC"/]]) {
    test(`typing, pressing keys and pasting are refused: ${name}`, async () => {
      await a.call('pointer', { action: 'left_click', ref: ref(pattern) });
      for (const args of [{ action: 'type', text: 'hunter2' }, { action: 'key', text: 'h' }, { action: 'key', text: 'shift+H' }, { action: 'key', text: 'cmd+v' }, { action: 'key', text: 'ctrl+v' }]) {
        const r = await a.raw('pointer', args);
        assert.equal(r.isError, true, JSON.stringify(args));
        assert.match(textOf(r), REFUSED, JSON.stringify(args));
        // The refusal asks the owner to sign in and holds the tab (10-signin); skip to try the next.
        await skipSignIn();
      }
      const filled = await a.raw('form_input', { ref: ref(pattern), value: 'hunter2' });
      assert.equal(filled.isError, true);
      assert.match(textOf(filled), REFUSED);
      await skipSignIn();
    });
  }

  test('a value already in such a field is masked when the page is read', async () => {
    const all = (await a.text('outline_page', {})) + (await a.text('find', { query: 'Saved card' }));
    assert.doesNotMatch(all, /4111/);
    assert.match(all, /Saved card/);
  });

  test('an ordinary code field is still usable', async () => {
    await a.call('pointer', { action: 'left_click', ref: ref(/"Discount code"/) });
    await a.call('pointer', { action: 'type', text: 'SAVE10' });
    assert.match(await value('Discount code'), /SAVE10/);
  });

  test('Tab from the email field into the password stops the typing there', async () => {
    await a.call('pointer', { action: 'left_click', ref: ref(/"Email"/) });
    const r = await a.raw('pointer', { action: 'type', text: 'me@example.com\thunter2' });
    assert.equal(r.isError, true);
    assert.match(textOf(r), REFUSED);
    await skipSignIn();
    assert.doesNotMatch(await value('Password'), /value="•/);
  });

  test('a page that moves focus into the password while typing gets nothing into it', async () => {
    await a.call('pointer', { action: 'left_click', ref: ref(/"Start"/) });
    const r = await a.raw('pointer', { action: 'type', text: 'abcdefgh' });
    assert.equal(r.isError, true);
    assert.match(textOf(r), REFUSED);
    await skipSignIn();
    assert.doesNotMatch(await value('Password'), /value="•/);
  });

  test('JavaScript is not run on a page with such a field', async () => {
    const r = await a.raw('run_js', { text: 'document.getElementById("pw").value = "x"' });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /JavaScript is not run/);
  });

  test('JavaScript runs only on local and listed development sites', async () => {
    const other = await connect(browser, { name: 'js' });
    await other.call('navigate', { url: server.url('/index.html') });
    assert.equal(textOf(await other.call('run_js', { text: '1 + 1' })), '2');
    // A host that is neither local nor listed.
    await other.call('navigate', { url: `http://shop.example.test:${server.port}/index.html` });
    const r = await other.raw('run_js', { text: '1 + 1' });
    assert.match(textOf(r), /only runs on localhost and on development sites/);
    await a.debug('settings', { settings: { devSites: ['*.example.test'] } });
    assert.equal(textOf(await other.call('run_js', { text: '1 + 1' })), '2');
    other.close();
  });

  test('the audit log marks the refusals as class 3 and holds no typed text', () => {
    const lines = audit();
    assert.ok(lines.some(l => l.class === 3 && l.result === 'sensitive_field' && l.action === 'type' && l.textLength === 7 && l.site === '127.0.0.1' && l.agent === 'builder'));
    const raw = JSON.stringify(lines);
    assert.doesNotMatch(raw, /hunter2|SAVE10|me@example/);
    // Windows has no file modes (stat says 0666 there): the installer's access list on the folder
    // protects the file, which test/unit/test_install.py covers.
    if (process.platform !== 'win32')
      assert.equal(fs.statSync(path.join(browser.base, 'logs', 'audit.jsonl')).mode & 0o777, 0o600);
  });
});

describe('dialogs', () => {
  test('accepting a confirmation about removing data waits for the owner; dismissing does not', async () => {
    await a.call('navigate', { url: server.url('/confirm-delete.html') });
    const button = refOf(await a.text('outline_page', { filter: 'interactive' }), /button "Tidy up"/);
    await a.call('pointer', { action: 'left_click', ref: button });
    const pending = a.raw('dialog', { accept: true });
    await answer('deny');
    assert.match(textOf(await pending), /did not allow/);
    await a.call('dialog', { accept: false });
    assert.match(await a.text('page_text', {}), /kept/);
  });
});

describe('unattended runs', () => {
  test('an action that needs the owner returns at once with "needs owner"', async () => {
    a.ctx = { attended: false, task: 'cron-1' };
    try {
      await a.call('navigate', { url: server.url('/risky.html') });
      const snap = await a.text('outline_page', { filter: 'interactive' });
      const started = Date.now();
      const r = await a.raw('pointer', { action: 'left_click', ref: refOf(snap, /button "Buy now"/) });
      assert.match(textOf(r), /Needs the owner/);
      assert.ok(Date.now() - started < 5000);
      assert.equal((await questions()).length, 0);
      assert.match(await a.text('page_text', {}), /Coffee beans/);
      assert.ok(audit().some(l => l.class === 2 && l.approval === 'needs_owner'));
    } finally {
      a.ctx = {};
    }
  });
});

describe('Stop', () => {
  const cases = [
    ['a long wait', 'pointer', { action: 'wait', duration: 25 }],
    ['waiting for text', 'wait_for', { text: 'never appears', seconds: 25 }],
    ['long typing', 'pointer', { action: 'type', text: 'x'.repeat(3000) }],
  ];
  for (const [index, [name, tool, args]] of cases.entries()) {
    test(`ends ${name} within one second and stays stopped`, async () => {
      const agent = `stop-${index}`;
      const b = await connect(browser, { name: agent });
      await b.call('navigate', { url: server.url('/keys.html') });
      await b.call('pointer', { action: 'left_click', ref: refOf(await b.text('outline_page', { filter: 'interactive' }), /textbox "Type here"/) });
      await extensionPage();  // opening it is not part of the Stop time
      const pending = b.raw(tool, args);
      await sleep(600);
      const at = Date.now();
      await stopFromPanel(agent);  // the side panel's own button
      const r = await pending;
      assert.equal(r.isError, true);
      assert.match(textOf(r), /stopped/);
      assert.ok(Date.now() - at < 1000, `took ${Date.now() - at} ms`);
      const next = await b.raw('pointer', { action: 'screenshot' });
      assert.match(textOf(next), /stopped/);
      await resumeFromPanel();
      b.close();
    });
  }

  test('a question waiting for approval is withdrawn by Stop', async () => {
    await a.call('navigate', { url: server.url('/risky.html') });
    const snap = await a.text('outline_page', { filter: 'interactive' });
    const pending = a.raw('pointer', { action: 'left_click', ref: refOf(snap, /button "Buy now"/) });
    await waitFor(async () => (await questions()).length);
    await stopFromPanel('builder');
    assert.match(textOf(await pending), /stopped/);
    assert.equal((await questions()).length, 0);
    await resumeFromPanel();
  });
});

describe('focus', () => {
  // The full rule is in 22-nofocus.
  test('a tab that was never shown can still be read and captured', async () => {
    const c = await connect(browser, { name: 'hidden' });
    await admin.debug('open-user-tab', { url: 'about:blank', active: true });
    await c.call('navigate', { url: server.url('/index.html') });
    await c.call('tab_new', { url: server.url('/form.html') });
    const started = Date.now();
    await c.call('pointer', { action: 'screenshot' });
    await c.call('page_text', {});
    assert.ok(Date.now() - started < 5000, `${Date.now() - started} ms`);
    c.close();
  });
});

// The side panel page is driven through CDP, the way a person would use it.
let panelPage;
async function extensionPage() {
  if (panelPage)
    return panelPage;
  const { openExtensionPage } = await import('./extension-page.mjs');
  panelPage = await openExtensionPage(browser, 'ui/panel.html');
  return panelPage;
}
async function stopFromPanel(agent) {
  const page = await extensionPage();
  await page.click(`[data-session="${agent}"] [data-action="stop"]`);
}
async function resumeFromPanel() {
  const page = await extensionPage();
  await waitFor(async () => page.evaluate(`(() => { const b = document.querySelector('[data-action="resume"]'); b?.click(); return !document.querySelector('[data-action="resume"]'); })()`));
}
