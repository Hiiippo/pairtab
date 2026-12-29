// The request card: it names the thing being pressed in plain words, and its buttons fit.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { openExtensionPage } from './extension-page.mjs';
import { connect, refOf, sleep, startBrowser, startServer, waitFor } from './harness.mjs';

let server, browser, a, admin;

before(async () => {
  server = await startServer();
  browser = await startBrowser({ name: 'card', extraArgs: ['--remote-debugging-port=0'] });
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

const question = () => waitFor(async () => (await admin.debug('questions')).structured[0], { message: 'the question' });
const rows = q => Object.fromEntries(q.card.rows.map(([k, v]) => [k, v.map(s => typeof s === 'string' ? s : s.b).join('')]));

/** The card shown for a call, which is then denied. */
async function asked(tool, args) {
  const pending = a.raw(tool, args);
  const q = await question();
  await admin.debug('answer', { answer: 'deny' });
  await pending;
  return q;
}

async function open() {
  await a.call('navigate', { url: server.url('/order.html') });
  return a.text('outline_page', { filter: 'interactive' });
}

describe('what the card says', () => {
  test('the button is named by what it says, and the form is listed apart', async () => {
    const q = await asked('pointer', { action: 'left_click', ref: refOf(await open(), /button "Place order"/) });
    assert.equal(rows(q).What, 'Press “Place order”');
    assert.equal(rows(q)['Filled in'], 'Your name: Office team · Vegetable wraps: 6');
    assert.equal(q.title, 'Allow builder to buy something or start a payment?');
  });

  test('Enter in a field names the button it presses', async () => {
    const field = refOf(await open(), /textbox "Vegetable wraps"/);
    await a.call('pointer', { action: 'left_click', ref: field });
    const q = await asked('pointer', { action: 'key', text: 'Enter' });
    assert.match(rows(q).What, /“Place order”$/);
    assert.doesNotMatch(rows(q).What, /btn-7|submit_order|field/);
  });

  test('a risk that only the page’s own marking shows is still held, and said', async () => {
    const q = await asked('pointer', { action: 'left_click', ref: refOf(await open(), /button "OK"/) });
    assert.equal(rows(q).What, 'Press “OK” (the page marks it “delete”) in “Friday team lunch”');
    assert.equal(q.title, 'Allow builder to delete something?');
  });
});

describe('the buttons fit', () => {
  const misfits = page => page.evaluate(`[...document.querySelectorAll('button:not(.bar-btn)')].filter(b => b.getClientRects().length && getComputedStyle(b).clipPath === 'none').filter(b => {
    const r = b.getBoundingClientRect(), range = document.createRange();
    range.selectNodeContents(b);
    const t = range.getBoundingClientRect();
    return r.right > innerWidth + 0.5 || r.left < -0.5 || t.width && (t.left < r.left - 0.5 || t.right > r.right + 0.5 || t.top < r.top - 0.5 || t.bottom > r.bottom + 0.5);
  }).map(b => b.innerText)`);

  test('the site request, in the panel and the window, from 280 px up, long labels too', async () => {
    await admin.debug('settings', { settings: { sitePolicy: 'ask' } });
    const pending = a.raw('navigate', { url: server.url('/index.html') });
    const q = await question();
    const panel = await openExtensionPage(browser, 'ui/panel.html');
    const own = await openExtensionPage(browser, `ui/approval.html?id=${q.id}`);
    try {
      for (const [name, page, card] of [['panel', panel, '#agents .req'], ['window', own, '#card .req']]) {
        await waitFor(() => page.evaluate(`!!document.querySelector('${card} button')`), { message: `the ${name} card` });
        for (const width of [280, 300, 320, 360, 440, 520]) {
          await page.resize(width);
          await sleep(100);
          assert.deepEqual(await misfits(page), [], `${name} at ${width} px`);
          assert.equal(await page.evaluate('document.documentElement.scrollWidth > innerWidth'), false, `${name} scrolls at ${width} px`);
          if (process.env.HB_SHOTS && (width === 280 || width === 360))
            fs.writeFileSync(path.join(process.env.HB_SHOTS, `${name}-${width}.png`), await page.screenshot());
        }
        await page.evaluate(`document.querySelector('${card} button[data-answer="once"]').textContent = 'Allow for this session and every later one, on this site and its subdomains';
          document.querySelector('${card} button[data-answer="always"]').textContent = 'x'.repeat(80)`);
        for (const width of [280, 360]) {
          await page.resize(width);
          await sleep(100);
          assert.deepEqual(await misfits(page), [], `${name}, long labels at ${width} px`);
        }
        // Fonts differ by system (Linux's run wider than a Mac's): everything again, much wider.
        await page.evaluate(`document.head.insertAdjacentHTML('beforeend', '<style>* { font-family: Verdana, "DejaVu Sans", sans-serif !important; letter-spacing: 0.2em !important }</style>')`);
        for (const width of [280, 300, 360, 520]) {
          await page.resize(width);
          await sleep(100);
          assert.deepEqual(await misfits(page), [], `${name}, wide font at ${width} px`);
          if (process.env.HB_SHOTS && width === 280)
            fs.writeFileSync(path.join(process.env.HB_SHOTS, `${name}-wide-280.png`), await page.screenshot());
          assert.equal(await page.evaluate('document.documentElement.scrollWidth > innerWidth'), false, `${name} scrolls with a wide font at ${width} px`);
        }
      }
    } finally {
      await admin.debug('answer', { answer: 'deny' });
      await pending;
      panel.close();
      own.close();
      await admin.debug('settings', { settings: { sitePolicy: 'allow' } });
    }
  });
});
