// What is asked, refused and shown: scripts and the document they run in, site rules, wording in
// dialogs, pasting, downloads from frames, and what the owner is told.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import * as esbuild from 'esbuild';
import { connect, refOf, root, sleep, startBrowser, textOf, waitFor } from './harness.mjs';
import { openExtensionPage } from './extension-page.mjs';

let server, port, browser, a, admin, owner;
const hits = [];
const at = (host, p) => `http://${host}:${port}${p}`;

const PAGES = {
  '/plain': '<title>Plain</title><h1>Plain page</h1><input aria-label="Note">',
  '/account': '<title>Account 4711</title><h1>BALANCE-4711</h1><button onclick="fetch(\'/pressed\')">Delete account</button>',
  '/dialogs': `<title>Files</title><p id="s">none</p>
    <dialog id="d" open><h2>Delete project Alpha?</h2><p>This cannot be undone.</p><button onclick="s.textContent='YES'">Yes</button><button onclick="s.textContent='CANCELLED'">Cancel</button></dialog>
    <div role="dialog"><p>Save your draft?</p><button onclick="s.textContent='SAVED'">OK then</button></div>`,
  '/shop': '<title>Shop</title><h1>Shop</h1><iframe width="400" height="200" src="http://other.test:PORT/payinner"></iframe>',
  '/payinner': '<button onclick="document.title=1">Pay now</button>',
  '/docs': '<title>Docs</title><iframe width="400" height="200" src="http://other.test:PORT/dlinner"></iframe>',
  '/dlinner': '<a href="/file.bin" download>Get file</a>',
  '/admin': '<title>Admin</title><h1>ADMIN AREA</h1>',
  '/takes': '<title>Takes</title><h1>Takes</h1><script>new MutationObserver(()=>document.querySelectorAll("[data-hb-indicator]").forEach(e=>e.remove())).observe(document.documentElement,{childList:true,subtree:true})</script>',
  '/log': '<title>Log</title><script>console.log("a".repeat(34)+"!");console.log("needle (1)")</script>',
  '/paste': '<title>Paste</title><input aria-label="Target"><p id="s">none</p><script>const t=document.querySelector("input");t.focus();addEventListener("paste",e=>{e.preventDefault();s.textContent="PASTE EVENT"},true)</script>',
  '/scroll': '<title>Scroll</title><div id="box" tabindex="0" role="region" aria-label="Near list" style="height:120px;width:300px;overflow:auto"><div style="height:900px">inside</div></div><div style="height:3000px"></div><div tabindex="0" role="region" aria-label="Far list" style="height:100px;width:300px;overflow:auto"><div style="height:600px">inside</div></div>',
  '/cover': '<title>Cover</title><input aria-label="Field" style="position:absolute;left:20px;top:40px;width:200px"><div style="position:absolute;left:0;top:30px;width:300px;height:50px;background:#eee">banner</div>',
};

const settings = s => admin.debug('settings', { settings: s });
const open = (host, p) => a.call('navigate', { url: at(host, p), force: true });
const hit = (host, p) => hits.some(h => h.host === host && h.url.startsWith(p));
const questions = async () => (await admin.debug('questions')).structured;
const state = () => owner.evaluate(`chrome.runtime.sendMessage({ type: 'hb-state' })`);

/** Runs a call, answering whatever it asks. */
async function answering(answer, tool, args) {
  const asked = [];
  let done = false;
  const pending = a.raw(tool, args).finally(() => { done = true; });
  while (!done) {
    const q = await questions();
    if (q.length) {
      asked.push(JSON.stringify(q[0]));
      await admin.debug('answer', { answer });
    }
    await sleep(40);
  }
  const result = await pending;
  return { asked, result, text: textOf(result) };
}

before(async () => {
  server = http.createServer((req, res) => {
    const host = (req.headers.host ?? '').split(':')[0];
    hits.push({ host, url: req.url });
    const p = req.url.split('?')[0];
    if (p === '/file.bin') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="file.bin"' });
      return res.end('x'.repeat(64));
    }
    if (p === '/redir') {
      res.writeHead(302, { location: new URL(req.url, 'http://x').searchParams.get('to') });
      return res.end();
    }
    const page = PAGES[decodeURIComponent(p)];
    res.writeHead(page ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' });
    res.end((page ?? 'none').replaceAll('PORT', String(port)));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
  browser = await startBrowser({ name: 'checks', extraArgs: ['--remote-debugging-port=0', '--host-resolver-rules=MAP *.test 127.0.0.1'] });
  a = await connect(browser, { name: 'checks' });
  admin = await connect(browser, { name: 'admin' });
  owner = await openExtensionPage(browser, 'ui/panel.html');
  await a.call('tabs_list', { createIfEmpty: true });
});

after(async () => {
  owner?.close?.();
  a?.close();
  admin?.close();
  await browser?.close();
  server?.closeAllConnections();
  server?.close();
});

test('the first-run notice says that page text and screenshots go to the model provider', async () => {
  const src = fs.readFileSync(path.join(root, 'extension/src/ui/notice-text.ts'), 'utf8');
  assert.match(src, /screenshots[^'\n]*model provider/);
  assert.ok((await state()).notice.version >= 4);
});

test('a script runs only in the document that was checked', async () => {
  await settings({ sitePolicy: 'ask', siteRules: [{ pattern: 'localhost', action: 'allow' }] });
  await open('localhost', '/plain');
  await admin.debug('leave-before-script', { url: at('bank.test', '/account') });
  const r = await a.raw('run_js', { text: `document.querySelector('button')?.click(); document.body.innerText` });
  await sleep(500);
  assert.ok(!textOf(r).includes('BALANCE-4711'), textOf(r));
  assert.ok(!hit('bank.test', '/pressed'));
  assert.equal(r.isError, true, textOf(r));
  await open('localhost', '/plain');
  assert.match(await a.text('run_js', { text: 'document.title' }), /Plain/);
});

describe('wording', () => {
  let classifyRisk;
  before(async () => {
    const out = await esbuild.build({ entryPoints: [path.join(root, 'extension/src/background/risk.ts')], bundle: true, format: 'esm', write: false });
    ({ classifyRisk } = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`));
  });

  test('common English and Danish buttons are recognised', () => {
    const missed = ['Order now', 'Checkout', 'Check out', 'Remove', 'Remove file', 'Move to trash', 'Discard', 'Clear all data', 'Reset',
      'Merge pull request', 'Upgrade plan', 'Refund', 'Deploy', 'Accept invitation', 'Sign contract', 'Bestil', 'Fjern', 'Opsig abonnement',
      'De\u200blete account', 'Pa\u00ady'].filter(w => !classifyRisk(w));
    assert.deepEqual(missed, []);
  });

  test('ordinary buttons are not', () => {
    assert.deepEqual(['Save', 'Next', 'Add to cart', 'Cancel', 'Search', 'Yes'].filter(w => classifyRisk(w)), []);
  });

  test('"Yes" in a dialog that asks to delete is asked about, Cancel and other dialogs are not', async () => {
    await settings({ sitePolicy: 'allow', siteRules: [] });
    await open('localhost', '/dialogs');
    const snap = await a.text('outline_page', {});
    const yes = await answering('deny', 'pointer', { action: 'left_click', ref: refOf(snap, /button "Yes"/) });
    assert.equal(yes.asked.length, 1, yes.text);
    assert.match(await a.text('page_text', {}), /none/);
    for (const name of [/button "Cancel"/, /button "OK then"/]) {
      const r = await answering('deny', 'pointer', { action: 'left_click', ref: refOf(snap, name) });
      assert.equal(r.asked.length, 0, r.text);
    }
  });
});

describe('site rules', () => {
  test('a blocked path is blocked however the address is written', async () => {
    await settings({ sitePolicy: 'allow', siteRules: [{ pattern: at('site.test', '/admin'), action: 'block' }] });
    for (const url of [at('site.test', '/admin'), at('site.test', '/%61dmin'), `http://x@site.test:${port}/admin`, at('site.test', '//admin'), at('site.test', '/a%2F..%2Fadmin')]) {
      await a.raw('navigate', { url: at('localhost', '/plain'), force: true });
      const nav = await a.raw('navigate', { url });
      const read = await a.raw('page_text', {});
      assert.ok(!textOf(read).includes('ADMIN AREA'), `${url}: ${textOf(nav)}`);
    }
  });

  test('an allowed path does not stretch to an address that leaves it', async () => {
    const out = await esbuild.build({ entryPoints: [path.join(root, 'extension/src/background/siterules.ts')], bundle: true, format: 'esm', write: false });
    const { siteRuleFor } = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
    const rules = [{ pattern: 'https://a.test/docs/', action: 'allow' }];
    assert.ok(siteRuleFor('https://a.test/docs/x', 'a.test', rules));
    assert.ok(!siteRuleFor('https://a.test/docs/..%2Fadmin', 'a.test', rules));
  });

  test('a page in an agent tab cannot request anything from a blocked domain', async () => {
    await settings({ sitePolicy: 'allow', siteRules: [{ pattern: 'blocked.test', action: 'block' }] });
    await open('localhost', '/plain');
    await a.call('run_js', { text: `new Promise(r => { fetch('${at('blocked.test', '/by-fetch')}', { mode: 'no-cors' }).finally(() => { const i = new Image(); i.onload = i.onerror = () => r(1); i.src = '${at('blocked.test', '/by-image')}'; }); })` });
    await sleep(300);
    assert.ok(!hits.some(h => h.host === 'blocked.test'), JSON.stringify(hits.filter(h => h.host === 'blocked.test')));
  });

  test('a redirect to a site not yet allowed gives away neither title nor path', async () => {
    await settings({ sitePolicy: 'ask', siteRules: [{ pattern: 'localhost', action: 'allow' }] });
    await open('localhost', '/plain');
    const r = await answering('deny', 'navigate', { url: at('localhost', `/redir?to=${encodeURIComponent(at('unseen.test', '/account'))}`) });
    const tabs = await a.text('tabs_list', {});
    for (const said of [r.text, JSON.stringify(r.result.structured ?? {}), tabs])
      assert.doesNotMatch(said.replaceAll(/redir\?to=\S+/g, ''), /Account 4711|unseen\.test:\d+\/account/);
    assert.match(r.text, /unseen\.test/);
    await open('localhost', '/plain');
  });

  test('the site question shows an address that carries something', async () => {
    const r = await answering('deny', 'navigate', { url: at('elsewhere.test', '/collect?d=120') });
    assert.match(r.asked[0] ?? '', /\/collect\?d=120/);
  });
});

test('the question names the frame that gets the press', async () => {
  await settings({ sitePolicy: 'allow', siteRules: [] });
  await open('site.test', '/shop');
  await sleep(500);
  const r = await answering('deny', 'pointer', { action: 'left_click', ref: refOf(await a.text('outline_page', {}), /Pay now/) });
  assert.match(r.asked[0] ?? '', /other\.test \(a frame on site\.test\)/);
});

test('a download from a frame is held although the owner has that site open', async () => {
  await settings({ sitePolicy: 'allow', siteRules: [] });
  await owner.evaluate(`chrome.tabs.create({ url: ${JSON.stringify(at('other.test', '/plain'))}, active: false }).then(() => 1)`);
  await sleep(500);
  await open('site.test', '/docs');
  await sleep(500);
  await a.raw('pointer', { action: 'left_click', ref: refOf(await a.text('outline_page', {}), /Get file/) });
  await waitFor(async () => (await questions()).length, { timeout: 5000, message: 'the download question' });
  await admin.debug('answer', { answer: 'deny' });
});

describe('pasting', () => {
  test('every paste key asks first, and nothing is pasted without a yes', async () => {
    await settings({ sitePolicy: 'allow', siteRules: [] });
    await open('localhost', '/paste');
    for (const text of ['ctrl+v', 'cmd+v', 'meta+v', 'ctrl+shift+v', 'cmd+shift+V', 'shift+Insert']) {
      const r = await answering('deny', 'pointer', { action: 'key', text });
      assert.equal(r.asked.length, 1, `${text}: ${r.text}`);
      assert.match(r.asked[0], /clipboard/);
      assert.match(r.asked[0], /Target/);
    }
    assert.match(await a.text('page_text', {}), /none/);
  });

  test('after a yes the key is pressed', async () => {
    // The page swallows the paste, so the clipboard of whoever runs this never reaches it.
    const r = await answering('allow', 'pointer', { action: 'key', text: 'cmd+v' });
    assert.equal(r.asked.length, 1, r.text);
    assert.equal(!!r.result.isError, false, r.text);
    assert.match(await a.text('page_text', {}), /PASTE EVENT/);
  });
});

test('a console pattern is plain text', async () => {
  await open('localhost', '/log');
  const started = Date.now();
  assert.match(await a.text('console_log', { pattern: '^(a+)+$' }, 10_000), /No console messages/);
  assert.ok(Date.now() - started < 5000);
  assert.match(await a.text('console_log', { pattern: 'needle (1)' }), /needle/);
});

describe('scroll with a ref', () => {
  const ref = async name => refOf(await a.text('outline_page', {}), name);
  const scroll = name => ref(name).then(r => a.raw('pointer', { action: 'scroll', ref: r, scroll_direction: 'down' }));
  const top = () => a.text('run_js', { text: `document.getElementById('box').scrollTop` });

  test('an element out of view is refused, one in view is scrolled', async () => {
    await open('localhost', '/scroll');
    const far = await scroll(/Far list/);
    assert.equal(far.isError, true, textOf(far));
    assert.match(textOf(far), /not in view/);
    const near = await scroll(/Near list/);
    assert.equal(!!near.isError, false, textOf(near));
    // The browser turns the wheel on its own time: on a slow machine the box moves a little later.
    await waitFor(async () => (await top()) !== '0', { timeout: 5000, message: `the list to scroll after: ${textOf(near)}` });
  });

  test('an element that keeps moving away is not reported as scrolled', async () => {
    await open('localhost', '/scroll');
    const near = await ref(/Near list/);
    await a.call('pointer', { action: 'hover', coordinate: [600, 600] });
    await a.call('run_js', { text: `addEventListener('mousemove', () => { const b = document.getElementById('box'); b.style.marginTop = (parseFloat(b.style.marginTop) || 0) + 200 + 'px'; }); 1` });
    const r = await a.raw('pointer', { action: 'scroll', ref: near, scroll_direction: 'down' });
    assert.equal(r.isError, true, textOf(r));
    assert.equal(await top(), '0');
  });
});

test('a click that lands on something lying over a field says so', async () => {
  await open('localhost', '/cover');
  const ref = refOf(await a.text('outline_page', { filter: 'interactive' }), /Field/);
  const r = await a.call('pointer', { action: 'left_click', ref });
  assert.equal(r.structured?.covered, true, textOf(r));
});

test('the owner is told when a page takes the frame and Stop away', async () => {
  await open('localhost', '/takes');
  await a.call('outline_page', {});
  await waitFor(async () => (await state()).activity.some(e => /removed the frame and Stop/.test(e.summary)), { timeout: 5000, message: 'the note' });
});

// Last: from here on the log cannot be written.
test('a log that cannot be written is said, and agents stay connected', async () => {
  const log = path.join(browser.base, 'logs', 'audit.jsonl');
  fs.rmSync(log, { force: true });
  fs.mkdirSync(log);
  await open('localhost', '/plain');
  await waitFor(async () => (await state()).activity.some(e => /audit log could not be written/.test(e.summary)), { timeout: 5000, message: 'the note' });
  assert.match(await a.text('page_text', {}), /Plain page/);
});
