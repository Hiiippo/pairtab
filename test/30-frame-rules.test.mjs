// Path rules apply to every frame, a dialog is judged by all it says, and scripts are refused where
// a frame of the site holds a password field.

import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { connect, refOf, sleep, startBrowser, textOf } from './harness.mjs';

let server, port, browser, a, admin;
const hits = [];
const at = (host, p) => `http://${host}:${port}${p}`;
const doc = body => `<title>Page</title><p id="s">none</p>${body}`;
const yes = `<button onclick="s.textContent='DONE'">Yes</button>`;
const frame = src => `<iframe width="400" height="200" src="${src}"></iframe>`;

const PAGES = {
  '/plain': doc('<h1>Plain page</h1>'),
  '/admin': `<title>Admin</title><style>body{margin:0}</style><h1>ADMIN AREA</h1><button onclick="fetch('/pressed')">Next step</button><input aria-label="Inside" onkeydown="fetch('/pressed?key')"><script>console.log('ADMIN LOG')</script>`,
  '/holds': `<title>Holds</title><style>body{margin:0}</style>${frame('http://site.test:PORT/%61dmin')}<p>Holder</p>`,
  '/focused': `<title>Focused</title>${frame('http://site.test:PORT/%61dmin')}<script>onload=()=>setTimeout(()=>{const f=document.querySelector('iframe');f.focus()},100)</script>`,
  '/nested': `<title>Nested</title>${frame('http://other.test:PORT/holds')}`,
  '/login': '<title>Login</title><h1>LOGIN-PAGE</h1><input type="password" value="PW-4711">',
  '/many': '<title>Many</title>' + '<iframe src="/plain" width="20" height="20"></iframe>'.repeat(31) + '<iframe src="/login"></iframe>',
  '/frames': '<title>Local</title><h1>Local page</h1>' + '<iframe src="/plain" width="20" height="20"></iframe>'.repeat(28),
  '/d-close': doc(`<div role="dialog" aria-label="Close your account?"><p>All your files are deleted.</p><button onclick="s.textContent='DONE'">Close</button></div>`),
  '/d-cancel': doc(`<div role="dialog"><h2>Cancel your subscription?</h2><button onclick="s.textContent='DONE'">Cancel</button></div>`),
  '/d-long': doc(`<div role="dialog"><div style="height:80px;overflow:auto">${'These are the terms that apply here. '.repeat(80)}</div><p>Delete project Alpha?</p>${yes}</div>`),
  '/d-desc': doc(`<div role="dialog" aria-label="Please confirm" aria-describedby="t">${yes}</div><p id="t">Delete project Alpha?</p>`),
  '/d-div': doc(`<div role="dialog"><h2>Delete project Alpha?</h2><div onclick="s.textContent='DONE'" style="cursor:pointer;width:500px">Yes, I have read this and understand what it means for me and for everybody else</div></div>`),
};

const settings = s => admin.debug('settings', { settings: s });
const open = (host, p) => a.call('navigate', { url: at(host, p), force: true });
const outline = async () => textOf(await a.raw('outline_page', {}));
const pressed = () => hits.some(h => h.includes('/pressed'));
const blockAdmin = () => settings({ sitePolicy: 'allow', siteRules: [{ pattern: at('site.test', '/admin'), action: 'block' }, { pattern: at('localhost', '/admin'), action: 'block' }] });

/** Runs a call, refusing whatever it asks. */
async function refusing(tool, args) {
  let asked = 0;
  let done = false;
  const pending = a.raw(tool, args).finally(() => { done = true; });
  while (!done) {
    if ((await admin.debug('questions')).structured.length) {
      asked++;
      await admin.debug('answer', { answer: 'deny' });
    }
    await sleep(40);
  }
  const result = await pending;
  return { asked, result, text: textOf(result) };
}

before(async () => {
  server = http.createServer((req, res) => {
    const host = (req.headers.host ?? '').split(':')[0];
    hits.push(`${host}${req.url}`);
    const p = path.posix.normalize(decodeURIComponent(req.url.split('?')[0]));
    res.writeHead(PAGES[p] ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' });
    res.end((PAGES[p] ?? 'none').replaceAll('PORT', String(port)));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
  browser = await startBrowser({ name: 'framerules', extraArgs: ['--host-resolver-rules=MAP *.test 127.0.0.1'] });
  a = await connect(browser, { name: 'rules' });
  admin = await connect(browser, { name: 'admin' });
  await a.call('tabs_list', { createIfEmpty: true });
});

after(async () => {
  a?.close();
  admin?.close();
  await browser?.close();
  server?.closeAllConnections();
  server?.close();
});

describe('path rules in frames', () => {
  for (const page of ['/holds', '/nested']) {
    test(`a blocked frame of ${page} is not read`, async () => {
      await blockAdmin();
      await open('localhost', page);
      await sleep(500);
      assert.doesNotMatch(await outline(), /ADMIN AREA|Next step/);
      assert.doesNotMatch(textOf(await a.raw('find', { query: 'Next step' })), /ref_/);
      for (const [tool, args] of [['pointer', { action: 'screenshot' }], ['pointer', { action: 'zoom', region: [0, 0, 300, 200] }], ['console_log', {}]]) {
        const r = await a.raw(tool, args);
        assert.ok(r.isError, `${tool} ${args.action ?? ''}`);
        assert.doesNotMatch(textOf(r), /ADMIN/);
      }
    });
  }

  test('no click or wheel goes into a blocked frame', async () => {
    await blockAdmin();
    await open('localhost', '/holds');
    await sleep(500);
    hits.length = 0;
    // The button of the page inside the frame.
    for (const args of [{ action: 'left_click', coordinate: [50, 90] }, { action: 'hover', coordinate: [50, 90] }, { action: 'scroll', coordinate: [50, 90], scroll_direction: 'down' }]) {
      const r = await refusing('pointer', args);
      assert.ok(r.result.isError, `${args.action}: ${r.text}`);
    }
    await sleep(300);
    assert.ok(!pressed());
  });

  test('no key or text goes into a blocked frame that has the focus', async () => {
    await blockAdmin();
    await open('localhost', '/focused');
    await sleep(600);
    hits.length = 0;
    for (const args of [{ action: 'key', text: 'Tab' }, { action: 'key', text: 'Escape' }, { action: 'key', text: 'a' }, { action: 'type', text: 'x' }]) {
      const r = await refusing('pointer', args);
      assert.ok(r.result.isError, `${args.action} ${args.text}: ${r.text}`);
    }
    await sleep(300);
    assert.ok(!pressed());
  });

  test('no script runs while a blocked frame is there', async () => {
    await blockAdmin();
    await open('localhost', '/holds');
    await sleep(500);
    assert.ok((await a.raw('run_js', { text: '1' })).isError);
  });

  test('a frame the network rules refused does not stop screenshots or keys', async () => {
    await settings({ sitePolicy: 'allow', siteRules: [{ pattern: 'other.test', action: 'block' }] });
    await open('localhost', '/nested');
    await sleep(800);
    assert.ok(!(await a.raw('pointer', { action: 'screenshot' })).isError);
    assert.ok(!(await a.raw('pointer', { action: 'key', text: 'Escape' })).isError);
  });

  test('the rest of a page with a blocked frame still works, and without rules nothing changes', async () => {
    await blockAdmin();
    await open('localhost', '/holds');
    assert.match(await outline(), /Holder/);
    await settings({ siteRules: [] });
    await open('localhost', '/holds');
    await sleep(500);
    assert.match(await outline(), /ADMIN AREA/);
    assert.ok(!(await a.raw('pointer', { action: 'screenshot' })).isError);
  });
});

describe('dialogs are judged by all they say', () => {
  for (const [page, name] of [['/d-close', /button "Close"/], ['/d-cancel', /button "Cancel"/], ['/d-long', /button "Yes"/], ['/d-desc', /button "Yes"/], ['/d-div']]) {
    test(page, async () => {
      await settings({ sitePolicy: 'allow', siteRules: [] });
      await open('localhost', page);
      // The long clickable text has no role, so it is clicked by point.
      const where = name ? { ref: refOf(await outline(), name) }
        : { coordinate: JSON.parse(await a.text('run_js', { text: `JSON.stringify((r=>[r.x+40,r.y+8])(document.querySelector('[onclick]').getBoundingClientRect()))` })) };
      const r = await refusing('pointer', { action: 'left_click', ...where });
      assert.equal(r.asked, 1, r.text);
      assert.doesNotMatch(await outline(), /DONE/);
    });
  }
});

describe('scripts and password pages', () => {
  const read = `document.querySelector('h1')?.textContent + ' ' + document.querySelector('input')?.value`;

  test('refused when any frame of the site holds a password field', async () => {
    await settings({ sitePolicy: 'allow', siteRules: [] });
    await open('localhost', '/many');
    await sleep(800);
    const r = await a.raw('run_js', { text: '1' });
    assert.ok(r.isError, textOf(r));
  });

  test('the document that runs the script is the one checked', { timeout: 150_000 }, async t => {
    await settings({ sitePolicy: 'allow', siteRules: [] });
    let ran = 0;
    for (let leave = 0; leave <= 400; leave += 20) {
      const started = Date.now();
      await open('localhost', '/frames');
      const left = hits.filter(h => h === 'localhost/login').length;
      await a.raw('run_js', { text: `setTimeout(()=>{location.href='/login'},${leave});1` });
      const got = textOf(await a.raw('run_js', { text: read }));
      t.diagnostic(`${leave}: ${Date.now() - started} ms ${got.slice(0, 60)}`);
      ran += /PW-4711/.test(got) ? 1 : 0;
      // Let the page finish leaving, so that the next round's navigation does not collide with it.
      for (const until = Date.now() + 3000; hits.filter(h => h === 'localhost/login').length === left && Date.now() < until;)
        await sleep(20);
      await sleep(200);
    }
    assert.equal(ran, 0);
  });

  test('a navigation Chrome never confirms ends with an error, not a hang', { timeout: 30_000 }, async () => {
    await settings({ sitePolicy: 'allow', siteRules: [] });
    await open('localhost', '/plain');
    await admin.debug('lose-navigate-reply');
    const r = await a.raw('navigate', { url: at('localhost', '/frames') }, 20_000);
    assert.equal(r.isError, true, textOf(r));
    assert.match(textOf(r), /did not confirm/);
    await open('localhost', '/frames');
  });

  test('a browser command that is never answered ends with an error', { timeout: 60_000 }, async () => {
    await settings({ sitePolicy: 'allow', siteRules: [] });
    await open('localhost', '/plain');
    await admin.debug('stall-command', { method: 'Page.getFrameTree' });
    const r = await a.raw('run_js', { text: 'document.title' }, 55_000);
    assert.equal(r.isError, true, textOf(r));
    assert.match(textOf(r), /did not answer within 45 seconds \(Page\.getFrameTree\)/);
    assert.match(await a.text('run_js', { text: 'document.title' }), /Page/);
  });
});
