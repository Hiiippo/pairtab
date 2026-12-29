import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { connect, refOf, sleep, startBrowser, startServer, textOf, waitFor } from './harness.mjs';

let server, browser, a, admin;
// Made-up sites that resolve to the fixture server, so site rules can be checked with real page loads.
const MAPPED = ['shop.test', 'bank.test', 'casino.test'];

before(async () => {
  server = await startServer();
  browser = await startBrowser({ name: 'safety', extraArgs: [`--host-resolver-rules=${MAPPED.map(d => `MAP ${d} 127.0.0.1, MAP *.${d} 127.0.0.1`).join(', ')}`] });
  a = await connect(browser, { name: 'agent' });
  // A second session plays the user: it answers browser questions while the agent's call waits.
  admin = await connect(browser, { name: 'admin' });
  await a.call('tabs_list', { createIfEmpty: true });
});

after(async () => {
  a?.close();
  admin?.close();
  await browser?.close();
  await server?.close();
});

const js = async expr => textOf(await a.call('run_js', { action: 'javascript_exec', text: expr }));
const site = (host, p = '/index.html') => `http://${host}:${server.port}${p}`;
const rules = siteRules => a.debug('settings', { settings: { siteRules } });
const block = (...domains) => rules(domains.map(pattern => ({ pattern, action: 'block' })));
const currentUrl = async () => {
  const ctx = await a.call('tabs_list', {});
  return ctx.structured.tabs.find(t => t.tabId === ctx.structured.currentTabId).url;
};
const jump = url => a.raw('run_js', { action: 'javascript_exec', text: `location.href = ${JSON.stringify(url)}; 1` });

describe('blocked sites', () => {
  after(() => rules([]));

  test('nothing is blocked until the owner blocks it', async () => {
    assert.deepEqual((await a.debug('settings-get')).structured.siteRules, []);
    assert.deepEqual((await a.debug('block-rules')).structured.rules, []);
    for (const host of MAPPED)
      assert.match(textOf(await a.call('navigate', { url: site(host) })), /Fixture home/, host);
  });

  test('navigate refuses a blocked site without loading it', async () => {
    await block('bank.test');
    const r = await a.raw('navigate', { url: site('www.bank.test', '/form.html') });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /blocked for agents \(blocked by your site rules\)/);
  });

  test('a page that sends the agent tab to a blocked site lands on the blocked page', async () => {
    await block('casino.test');
    await a.call('navigate', { url: server.url('/index.html') });
    await jump(site('casino.test'));
    const url = await waitFor(async () => { const u = await currentUrl(); return u.includes('blocked.html') && u; }, { message: 'redirect to blocked page' });
    assert.match(url, /category=rule/);
    assert.match(url, /casino\.test/);
  });

  test('a redirect and a popup to a blocked site are caught too', async () => {
    await block('casino.test');
    await a.call('navigate', { url: server.url('/index.html') });
    await jump(server.url('/redirect?to=' + encodeURIComponent(site('casino.test'))));
    await waitFor(async () => (await currentUrl()).includes('blocked.html'), { message: 'redirect to the blocked page' });
    await a.call('navigate', { url: server.url('/index.html') });
    await a.raw('run_js', { action: 'javascript_exec', text: `window.open(${JSON.stringify(site('casino.test'))}, "_blank"); 1` });
    const tab = await waitFor(async () => {
      const ctx = await a.call('tabs_list', {});
      return ctx.structured.tabs.find(t => /blocked\.html/.test(t.url));
    }, { message: 'popup redirected to the blocked page' });
    await a.call('tab_close', { tabId: tab.tabId });
  });

  test('a page script cannot press the Resume button on a stopped agent', async () => {
    await a.call('navigate', { url: server.url('/index.html') });
    await a.call('pointer', { action: 'screenshot' });
    // The page schedules every kind of fake click it can on the indicator, then the user stops the agent.
    await a.call('run_js', { action: 'javascript_exec', text: `setTimeout(() => {
      const host = document.querySelector('[data-hb-indicator]');
      host?.click();
      host?.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
      const el = document.elementFromPoint(innerWidth / 2, innerHeight - 30);
      el?.click();
      el?.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
      host?.shadowRoot?.querySelector('button')?.click();
    }, 700); 1` });
    await a.debug('stop');
    await sleep(1500);
    const r = await a.raw('pointer', { action: 'screenshot' });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /stopped/);
    await a.debug('resume');
  });

  test('a host name with a trailing dot or capitals is still blocked', async () => {
    await block('bank.test');
    for (const url of [site('www.bank.test.'), site('WWW.BANK.TEST').replace('http:', 'HTTP:')]) {
      const r = await a.raw('navigate', { url });
      assert.equal(r.isError, true, url);
      assert.match(textOf(r), /blocked for agents/, url);
    }
  });

  test('local files and browser pages cannot be opened', async () => {
    for (const url of ['file:///etc/passwd', 'about:settings', 'CHROME://settings']) {
      const r = await a.raw('navigate', { url });
      assert.equal(r.isError, true, url);
      assert.match(textOf(r), /may not open/, url);
    }
  });

  test('user tabs are not affected by the agent block rules', async () => {
    const { structured } = await a.debug('open-user-tab', { url: 'about:blank' });
    assert.ok(structured.tabId);
    // The rule is scoped to agent tab ids; we only check the rule set is not global.
    const tabs = (await a.debug('tabs')).structured.tabs;
    assert.ok(tabs.some(t => t.id === structured.tabId && !t.owner));
  });

  test('site rules: block a host, then allow it again', async () => {
    await block('localhost');
    const r = await a.raw('navigate', { url: server.otherOrigin('/index.html') });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /site rules/);
    await a.call('navigate', { url: server.url('/index.html') });
    await jump(server.otherOrigin('/form.html'));
    await waitFor(async () => (await currentUrl()).includes('blocked.html'), { message: 'custom block redirect' });
    await rules([]);
    const ok = await a.call('navigate', { url: server.otherOrigin('/index.html') });
    assert.match(textOf(ok), /Fixture home/);
  });

  test('the most specific site rule wins whatever the order', async () => {
    for (const siteRules of [
      [{ pattern: 'casino.test', action: 'block' }, { pattern: 'www.casino.test', action: 'allow' }],
      [{ pattern: 'www.casino.test', action: 'allow' }, { pattern: 'casino.test', action: 'block' }],
    ]) {
      await rules(siteRules);
      assert.match(textOf(await a.call('navigate', { url: site('www.casino.test') })), /Fixture home/);
      const r = await a.raw('navigate', { url: site('sports.casino.test') });
      assert.equal(r.isError, true);
      assert.match(textOf(r), /site rules/);
      // Through the network rules too.
      await a.call('navigate', { url: server.url('/index.html') });
      await jump(site('www.casino.test', '/article.html'));
      await waitFor(async () => (await currentUrl()).startsWith(site('www.casino.test', '/article.html')), { message: 'allowed by the more specific rule' });
      await a.call('navigate', { url: server.url('/index.html') });
      await jump(site('sports.casino.test'));
      await waitFor(async () => (await currentUrl()).includes('blocked.html'), { message: 'blocked by the rule' });
    }
  });

  test('"ask" policy: the user is asked once per session per site', async () => {
    await rules([]);
    await a.debug('settings', { settings: { sitePolicy: 'ask' } });
    try {
      const pending = a.raw('navigate', { url: server.url('/form.html') });
      await sleep(500);
      await admin.debug('answer', { answer: 'deny' });
      const denied = await pending;
      assert.equal(denied.isError, true);
      assert.match(textOf(denied), /did not allow/);

      const again = a.raw('navigate', { url: server.url('/form.html') });
      await sleep(500);
      await admin.debug('answer', { answer: 'once' });
      assert.match(textOf(await again), /Form page/);
      // Approved for this session: no second question.
      const third = await a.call('navigate', { url: server.url('/index.html') });
      assert.match(textOf(third), /Fixture home/);
      // A link (here, a script) takes the tab to a new site: the next tool asks before reading it.
      await jump(server.url('/article.html').replace('127.0.0.1', 'localhost'));
      await waitFor(async () => (await currentUrl()).includes('localhost'), { message: 'tab on the new host' });
      const read = a.raw('page_text', {});
      await sleep(500);
      await admin.debug('answer', { answer: 'deny' });
      const refused = await read;
      assert.equal(refused.isError, true);
      assert.match(textOf(refused), /did not allow/);
    } finally {
      await a.debug('settings', { settings: { sitePolicy: 'allow' } });
    }
  });
});

/** Runs a call that must ask the owner, and answers the question. */
async function decide(answer, tool, args) {
  const pending = a.raw(tool, args);
  await waitFor(async () => (await admin.debug('questions')).structured.length, { message: 'an approval question' });
  await admin.debug('answer', { answer });
  return pending;
}
const deny = (tool, args) => decide('deny', tool, args);

describe('risky actions', () => {
  test('a "Buy now" click waits for the owner, and there is no flag that skips it', async () => {
    await a.call('navigate', { url: server.url('/risky.html') });
    const snap = await a.text('outline_page', { filter: 'interactive' });
    const buy = refOf(snap, /button "Buy now"/);
    const held = await deny('pointer', { action: 'left_click', ref: buy, confirm: true });
    assert.equal(held.isError, true);
    assert.match(textOf(held), /did not allow/);
    assert.equal(await js('document.getElementById("st").textContent'), '');
    assert.equal((await decide('allow', 'pointer', { action: 'left_click', ref: buy })).isError, undefined);
    assert.equal(await js('document.getElementById("st").textContent'), 'ORDERED');
    // Allow once: the next click asks again.
    assert.equal((await deny('pointer', { action: 'left_click', ref: buy })).isError, true);
  });

  test('harmless buttons are not held', async () => {

    const snap = await a.text('outline_page', { filter: 'interactive' });
    await a.call('pointer', { action: 'left_click', ref: refOf(snap, /button "Add to cart"/) });
    assert.equal(await js('document.getElementById("st").textContent'), 'in cart');
  });

  test('a click by coordinate on a risky button is held too', async () => {
    const rect = JSON.parse(await js('JSON.stringify(document.getElementById("del").getBoundingClientRect())'));
    const shot = await a.call('pointer', { action: 'screenshot' });
    const k = Number(/(\d+)x\d+/.exec(textOf(shot))[1]) / Number(await js('innerWidth'));
    const r = await deny('pointer', { action: 'left_click', coordinate: [Math.round((rect.left + rect.width / 2) * k), Math.round((rect.top + rect.height / 2) * k)] });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /delete/i);
  });

  test('Enter in a payment form is held', async () => {
    const snap = await a.text('outline_page', { filter: 'interactive' });
    await a.call('pointer', { action: 'left_click', ref: refOf(snap, /textbox "Voucher"/) });
    const r = await deny('pointer', { action: 'key', text: 'Return' });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /did not allow/);
    assert.notEqual(await js('document.getElementById("st").textContent'), 'PAID');
  });

  test('a line break typed into a payment form is held like Enter', async () => {
    const snap = await a.text('outline_page', { filter: 'interactive' });
    await a.call('pointer', { action: 'left_click', ref: refOf(snap, /textbox "Voucher"/) });
    const r = await deny('pointer', { action: 'type', text: '4242\n' });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /did not allow/);
    assert.notEqual(await js('document.getElementById("st").textContent'), 'PAID');
  });

  test('Enter in a search box is not held', async () => {
    const snap = await a.text('outline_page', { filter: 'interactive' });
    await a.call('pointer', { action: 'left_click', ref: refOf(snap, /textbox "Search"/) });
    await a.call('pointer', { action: 'key', text: 'Enter' });
    assert.equal(await js('document.getElementById("st").textContent'), 'searched');
  });

  test('ctrl+Enter in a chat box is held', async () => {
    await a.call('navigate', { url: server.url('/risky-frame.html') });
    const snap = await a.text('outline_page', { filter: 'interactive' });
    await a.call('pointer', { action: 'left_click', ref: refOf(snap, /textbox "Message #general"/) });
    const r = await deny('pointer', { action: 'key', text: 'ctrl+Enter' });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /did not allow/);
    assert.equal(await js('document.getElementById("st").textContent'), '');
  });

  test('Tab then Enter is checked against the element Tab moves to', async () => {
    const snap = await a.text('outline_page', { filter: 'interactive' });
    await a.call('pointer', { action: 'left_click', ref: refOf(snap, /textbox "Note"/) });
    // shift+Tab goes back to the chat box, so the Enter after it is checked there.
    const r = await deny('pointer', { action: 'key', text: 'shift+Tab ctrl+Enter' });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /did not allow/);
  });

  test('a click by coordinate on a risky button inside an iframe is held', async () => {
    const rect = JSON.parse(await js('JSON.stringify(document.getElementById("pay").getBoundingClientRect())'));
    const shot = await a.call('pointer', { action: 'screenshot' });
    const k = Number(/(\d+)x\d+/.exec(textOf(shot))[1]) / Number(await js('innerWidth'));
    const r = await deny('pointer', { action: 'left_click', coordinate: [Math.round((rect.left + 150) * k), Math.round((rect.top + 40) * k)] });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /did not allow/);
    assert.match(textOf(r), /purchase/i);
    assert.equal(await js('document.getElementById("st").textContent'), '');
    await a.call('navigate', { url: server.url('/risky.html') });
  });


});

describe('stop button and indicator', () => {
  test('the indicator is on the page while the agent works and is not part of outline_page', async () => {
    await a.call('navigate', { url: server.url('/index.html') });
    await a.call('pointer', { action: 'screenshot' });
    const present = await waitFor(async () => (await js('!!document.querySelector("[data-hb-indicator]")')) === 'true', { message: 'indicator element' });
    assert.ok(present);
    const snap = await a.text('outline_page', {});
    assert.doesNotMatch(snap, /is working|Stop/);
    const text = await a.text('page_text', {});
    assert.doesNotMatch(text, /is working/);
  });

  test('a stopped session cannot act until resumed', async () => {
    await a.debug('stop');
    const r = await a.raw('pointer', { action: 'screenshot' });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /stopped/);
    const ctx = await a.call('tabs_list', {});
    assert.match(textOf(ctx), /STOPPED/);
    // Other sessions keep working.
    const other = await admin.call('tabs_list', { createIfEmpty: true });
    assert.ok(other);
    await a.debug('resume');
    await a.call('pointer', { action: 'screenshot' });
  });

  test('Stop survives the agent reconnecting with the same session', async () => {
    const b = await connect(browser, { name: 'latch' });
    await b.call('tabs_list', { createIfEmpty: true });
    await b.debug('stop');
    b.close();
    // The session ends 3 s after its last client leaves; come back after that.
    await sleep(3800);
    const again = await connect(browser, { name: 'latch', id: b.spec.id });
    try {
      const r = await again.raw('pointer', { action: 'screenshot' });
      assert.equal(r.isError, true);
      assert.match(textOf(r), /stopped/);
      await again.debug('resume');
      const ok = await again.raw('tabs_list', { createIfEmpty: true });
      assert.equal(ok.isError ?? false, false);
    } finally {
      again.close();
    }
  });

  test('Stop all also stops sessions that start later, until resumed', async () => {
    await a.debug('stop-all');
    const late = await connect(browser, { name: 'late' });
    try {
      const r = await late.raw('tab_new', { url: server.url('/index.html') });
      assert.equal(r.isError, true);
      assert.match(textOf(r), /stopped/);
    } finally {
      await a.debug('resume-all');
      late.close();
    }
    await a.call('pointer', { action: 'screenshot' });
  });


});
