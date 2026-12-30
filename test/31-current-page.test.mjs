// Only a page the owner allows is read or used, at the moment of each step; every element that can
// hold a page is treated as a frame; and what a blocked page said stays unread.

import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { connect, images, refOf, sleep, startBrowser, textOf } from './harness.mjs';

let server, port, browser, a, admin;
const hits = [];
const at = (host, p) => `http://${host}:${port}${p}`;
const doc = body => `<title>Page</title><p id="s">none</p>${body}`;
const done = `onclick="s.textContent='DONE'"`;

const prefixed = (tag, attrs, then = '') => `<title>P</title><style>body{margin:0}iframe,embed{border:0;display:block}</style><body><script>const e=document.createElementNS('http://www.w3.org/1999/xhtml','h:${tag}');for(const[k,v]of Object.entries(${JSON.stringify(attrs)}))e.setAttribute(k,v);e.style.cssText='border:0;display:block';e.oninput=()=>fetch('/pressed?typed');document.body.append(e);${then}</script>`;

const PAGES = {
  '/plain': doc('<h1>Plain page</h1>'),
  '/area': `<style>body{margin:0}</style><h1>AREA WORDS</h1><button style="width:380px;height:80px" onclick="fetch('/pressed')">Next step</button>`,
  '/admin': `<style>body{margin:0}</style><button style="width:380px;height:80px" onclick="fetch('/pressed')">Next step</button><input id="i" aria-label="Inside" onkeydown="fetch('/pressed?key')"><div style="height:3000px">ADMIN AREA</div><script>onmousemove=()=>fetch('/pressed?move');onwheel=()=>fetch('/pressed?wheel')</script>`,
  '/inner-delete': `<style>body{margin:0}</style><button style="width:380px;height:80px" onclick="fetch('/pressed?delete')">Delete account</button>`,
  '/object-delete': '<title>O</title><style>body{margin:0}</style><object width="400" height="200" data="http://other.test:PORT/inner-delete"></object>',
  '/embed-delete': '<title>O</title><style>body{margin:0}</style><embed width="400" height="200" src="http://other.test:PORT/inner-delete">',
  '/object-focus': `<title>O</title><object id="o" width="400" height="200" data="/inner-delete"></object><script>onload=()=>setTimeout(()=>{o.contentWindow.focus();o.contentDocument.querySelector('button').focus()},200)</script>`,
  '/object-admin': '<title>O</title><style>body{margin:0}</style><object width="400" height="200" data="/%61dmin"></object>',
  '/embed-admin': '<title>O</title><style>body{margin:0}</style><embed width="400" height="200" src="/%61dmin">',
  '/object-picture': `<title>O</title><style>body{margin:0}</style><p id="s">none</p><button style="padding:0;border:0" ${done}><object width="200" height="100" data="/dot.svg" type="image/svg+xml" style="pointer-events:none"></object>Next step</button>`,
  // Element names with a prefix: real elements, though tagName reads "H:IFRAME".
  '/prefixed-iframe': prefixed('iframe', { src: '/inner-delete', width: 400, height: 200 }),
  '/prefixed-embed': prefixed('embed', { src: 'http://other.test:PORT/inner-delete', width: 400, height: 200 }),
  '/password-prefixed': prefixed('input', { type: 'password' }, `e.focus()`),
  '/password.xhtml': `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>X</title></head><body><input type="password" autofocus="autofocus" oninput="fetch('/pressed?typed')"/></body></html>`,
  '/swap-embed': `<title>Swap</title><style>body{margin:0}</style><div id="o" style="width:400px;height:200px">Next</div><script>onmousemove=()=>{onmousemove=null;const n=document.createElement('embed');n.width=400;n.height=200;n.src='/inner-delete';o.replaceWith(n)}</script>`,
  // The page leaves by itself, at a moment it picks.
  '/leaver': `<title>Local</title><h1>Local page</h1><iframe src="/plain" width="20" height="20"></iframe><script>onload=()=>setTimeout(()=>{location.href='http://bank.test:PORT/area'},300+Math.random()*200)</script>`,
  '/cloak': doc('<iframe width="400" height="200" src="/%61dmin-cloak"></iframe>'),
  '/admin-cloak': `<h1>ADMIN AREA</h1><script>history.replaceState(null,'','/public')</script>`,
  '/blank-alert': doc('<iframe src="/%61dmin-alert"></iframe>'),
  '/admin-alert': `<iframe id="f"></iframe><script>setTimeout(()=>f.contentWindow.alert('ADMIN WORDS'),600)</script>`,
  '/gone': doc(`<iframe id="f" src="/%61dmin-log"></iframe><script>setTimeout(()=>f.remove(),900)</script>`),
  '/admin-log': `<script>console.log('ADMIN-INLINE')</script><script src="/app.js"></script><script>setTimeout("console.log('ADMIN-EVAL')",50)</script><iframe srcdoc="<script>console.log('ADMIN-SRCDOC')</script>"></iframe><script>fetch('/ADMIN-REQUEST')</script>`,
  '/swap': `<title>Swap</title><style>body{margin:0}</style><iframe id="f" width="600" height="400" src="/plain"></iframe><script>let n=0;setInterval(()=>f.contentWindow.location.replace(++n%2?'/%61dmin':'/plain'),60)</script>`,
  '/d-no': doc(`<div role="dialog"><h2>Keep your account?</h2><p>If not, it is deleted.</p><button ${done}>No</button></div>`),
  '/d-words': doc(`<div role="alertdialog dialog"><h2>Delete project Alpha?</h2><button ${done}>OK</button></div>`),
  '/d-case': doc(`<div role="Dialog"><h2>Delete project Alpha?</h2><button ${done}>OK</button></div>`),
  '/d-described': doc(`<div role="dialog" aria-description="Delete project Alpha?"><button ${done}>OK</button></div>`),
  '/d-popover': doc(`<div popover="manual" id="p"><h2>Delete project Alpha?</h2><button ${done}>OK</button></div><script>p.showPopover()</script>`),
  '/d-vast': doc(`<div role="dialog" style="height:300px;overflow:auto"><button ${done}>OK</button>${'<p><span>word</span></p>'.repeat(8000)}</div>`),
};

const settings = s => admin.debug('settings', { settings: s });
const allowAll = () => settings({ sitePolicy: 'allow', siteRules: [] });
const blockAdmin = () => settings({ sitePolicy: 'allow', siteRules: [{ pattern: at('localhost', '/admin'), action: 'block' }] });
const askSites = () => settings({ sitePolicy: 'ask', siteRules: [{ pattern: 'localhost', action: 'allow' }] });
const pressed = () => hits.filter(h => h.includes('/pressed'));

/** Runs a call, refusing whatever it asks. */
async function refusing(tool, args, client = a) {
  let asked = 0;
  let over = false;
  const pending = client.raw(tool, args).finally(() => { over = true; });
  pending.catch(() => {});
  while (!over) {
    if ((await admin.debug('questions')).structured.length) {
      asked++;
      await admin.debug('answer', { answer: 'deny' });
    }
    await sleep(20);
  }
  const result = await pending;
  return { asked, result, isError: !!result.isError, text: textOf(result) };
}

async function arrive(p, client = a) {
  for (let i = 0; i < 5; i++) {
    const r = await refusing('navigate', { url: at('localhost', p), force: true }, client);
    if (!r.isError)
      return;
    await sleep(500);
  }
  throw new Error(`cannot open ${p}`);
}

before(async () => {
  server = http.createServer((req, res) => {
    hits.push(`${(req.headers.host ?? '').split(':')[0]}${req.url}`);
    const p = path.posix.normalize(decodeURIComponent(req.url.split('?')[0]));
    if (p === '/app.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' });
      return res.end(`console.log('ADMIN-EXTERNAL')`);
    }
    if (p === '/dot.svg') {
      res.writeHead(200, { 'content-type': 'image/svg+xml' });
      return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100" fill="green"/></svg>');
    }
    res.writeHead(PAGES[p] ? 200 : 404, { 'content-type': p.endsWith('.xhtml') ? 'application/xhtml+xml' : 'text/html; charset=utf-8' });
    res.end((PAGES[p] ?? 'none').replaceAll('PORT', String(port)));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
  browser = await startBrowser({ name: 'current', extraArgs: ['--host-resolver-rules=MAP *.test 127.0.0.1'] });
  a = await connect(browser, { name: 'current' });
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

describe('every element that holds a page', () => {
  for (const page of ['/object-delete', '/embed-delete']) {
    test(`a sensitive button inside ${page} is asked about`, async () => {
      await allowAll();
      await arrive(page);
      await sleep(600);
      hits.length = 0;
      const r = await refusing('pointer', { action: 'left_click', coordinate: [100, 40] });
      await sleep(300);
      assert.equal(r.asked, 1, r.text);
      assert.deepEqual(pressed(), []);
    });
  }

  test('Enter on a sensitive button focused inside an object is asked about', async () => {
    await allowAll();
    await arrive('/object-focus');
    await sleep(900);
    hits.length = 0;
    const r = await refusing('pointer', { action: 'key', text: 'Enter' });
    await sleep(300);
    assert.equal(r.asked, 1, r.text);
    assert.deepEqual(pressed(), []);
  });

  for (const page of ['/object-admin', '/embed-admin']) {
    test(`no input reaches a blocked page in ${page}`, async () => {
      await blockAdmin();
      await arrive(page);
      await sleep(600);
      hits.length = 0;
      for (const args of [{ action: 'hover' }, { action: 'scroll', scroll_direction: 'down' }, { action: 'left_click' }]) {
        const r = await refusing('pointer', { ...args, coordinate: [100, 40] });
        assert.ok(r.isError, `${args.action}: ${r.text}`);
      }
      await sleep(300);
      assert.deepEqual(pressed(), []);
    });
  }

  test('an object showing a picture is still an ordinary element', async () => {
    await allowAll();
    await arrive('/object-picture');
    await sleep(500);
    const r = await refusing('pointer', { action: 'left_click', coordinate: [100, 50] });
    assert.ok(!r.isError, r.text);
    assert.equal(r.asked, 0);
    assert.match(textOf(await a.raw('page_text', {})), /DONE/);
  });
});

describe('a holder that is prefixed, or not loaded yet', () => {
  for (const page of ['/prefixed-iframe', '/prefixed-embed']) {
    test(`a sensitive button inside ${page} is asked about`, async () => {
      await allowAll();
      await arrive(page);
      await sleep(700);
      hits.length = 0;
      const r = await refusing('pointer', { action: 'left_click', coordinate: [100, 40] });
      await sleep(300);
      assert.deepEqual(pressed(), [], r.text);
      assert.equal(r.asked, 1, r.text);
    });
  }

  test('an embed put in place as the pointer arrives gets no press', async () => {
    await allowAll();
    for (let i = 0; i < 6; i++) {
      await arrive('/swap-embed');
      await sleep(300);
      hits.length = 0;
      await refusing('pointer', { action: 'left_click', coordinate: [100, 40] });
      await sleep(300);
      assert.deepEqual(pressed(), []);
    }
  });

  for (const page of ['/password-prefixed', '/password.xhtml']) {
    // A session of its own: the refusal puts its tab on hold for the owner.
    test(`nothing is typed into the field of ${page}`, async () => {
      await allowAll();
      const own = await connect(browser, { name: page.length > 16 ? 'pw-prefix' : 'pw-xhtml' });
      await own.call('tabs_list', { createIfEmpty: true });
      await arrive(page, own);
      await sleep(500);
      hits.length = 0;
      const r = await refusing('pointer', { action: 'type', text: 'abc' }, own);
      await sleep(300);
      own.close();
      assert.ok(r.isError, r.text);
      assert.deepEqual(pressed(), []);
    });
  }
});

describe('a page that leaves for a site not yet allowed', () => {
  for (const [tool, args] of [['page_text', {}], ['find', { query: 'AREA WORDS' }], ['outline_page', {}], ['pointer', { action: 'screenshot' }], ['pointer', { action: 'left_click', coordinate: [100, 40] }], ['pointer', { action: 'scroll', coordinate: [100, 40] }]]) {
    test(`${args.action ?? tool} never gets there before the question`, async () => {
      await askSites();
      for (let round = 0; round < 6; round++) {
        await arrive('/leaver');
        hits.length = 0;
        for (let n = 0; n < 80; n++) {
          const r = await refusing(tool, args);
          if (r.asked)
            break;
          if (args.action !== 'screenshot')
            assert.doesNotMatch(r.text, /ref_\d+.*AREA WORDS|# AREA WORDS|heading "AREA WORDS/);
        }
        assert.deepEqual(pressed(), []);
      }
    });
  }
});

describe('what a blocked page said or showed', () => {
  test('a page that rewrites its address stays blocked', async () => {
    await blockAdmin();
    await arrive('/cloak');
    await sleep(600);
    assert.doesNotMatch(textOf(await a.raw('outline_page', {})), /ADMIN AREA/);
  });

  test('a dialog from a blank frame inside it keeps its words', async () => {
    await blockAdmin();
    await a.raw('navigate', { url: at('localhost', '/blank-alert'), force: true });
    await sleep(1200);
    const seen = textOf(await a.raw('outline_page', {}));
    const accept = await refusing('dialog', { accept: true });
    const dismiss = textOf(await a.raw('dialog', { accept: false }));
    assert.ok(accept.isError);
    assert.doesNotMatch(seen + accept.text + dismiss, /ADMIN WORDS/);
  });

  test('console messages and requests stay unread after the frame is gone', async () => {
    await blockAdmin();
    await arrive('/gone');
    await sleep(1600);
    assert.doesNotMatch(textOf(await a.raw('console_log', {})), /ADMIN-/);
    assert.doesNotMatch(textOf(await a.raw('network_log', {})), /app\.js|ADMIN-/);
  });

  test('a frame that keeps swapping gives no picture', async () => {
    await blockAdmin();
    await a.raw('navigate', { url: at('localhost', '/swap'), force: true });
    await sleep(500);
    for (let i = 0; i < 10; i++)
      assert.equal(images(await a.raw('pointer', { action: 'screenshot' })).length, 0);
  });
});

describe('dialogs', () => {
  for (const [page, name] of [['/d-no', /button "No"/], ['/d-words', /button "OK"/], ['/d-case', /button "OK"/], ['/d-described', /button "OK"/], ['/d-popover', /button "OK"/], ['/d-vast', /button "OK"/]]) {
    test(`${page} is asked about`, async () => {
      await allowAll();
      await arrive(page);
      await sleep(300);
      const ref = refOf(textOf(await a.raw('outline_page', {})), name);
      const r = await refusing('pointer', { action: 'left_click', ref });
      assert.equal(r.asked, 1, r.text);
    });
  }
});
