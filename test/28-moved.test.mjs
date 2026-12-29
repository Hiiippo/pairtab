// Hover and drag by ref: an element that moves after it was found is found again, or the call fails.
// It is never reported as done when the pointer missed it.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { connect, refOf, sleep, startBrowser, startServer, textOf, waitFor } from './harness.mjs';

let server, browser, a, admin;

before(async () => {
  server = await startServer();
  browser = await startBrowser({ name: 'moved' });
  a = await connect(browser, { name: 'moved' });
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
const button = `document.querySelector('button')`;
const move = `${button}.style.marginTop = '150px'`;
const toggle = `${button}.style.marginTop = ${button}.style.marginTop ? '' : '150px'`;

/** A page with one button, its ref, a resting mouse away from it, and then `script`. */
async function open(script, label = 'A button') {
  await a.call('navigate', { url: server.url('/hostile.html') });
  await js(`${button}.textContent = ${JSON.stringify(label)}; 1`);
  const ref = refOf(await a.text('outline_page', { filter: 'interactive' }), new RegExp(label));
  await a.call('pointer', { action: 'hover', coordinate: [5, 5] });
  await js(`window.presses = []; window.ups = [];
    addEventListener('mousedown', e => presses.push(e.target.tagName), true);
    addEventListener('mouseup', e => ups.push(e.target.tagName), true);
    ${script}; 1`);
  return ref;
}

/** A point on the page's heading, in screenshot pixels: something to drag from. */
async function heading() {
  const shot = textOf(await a.call('pointer', { action: 'screenshot' }));
  const k = Number(/(\d+)x\d+/.exec(shot)[1]) / Number(await js('innerWidth'));
  const [x, y] = JSON.parse(await js(`(() => { const r = document.querySelector('h1').getBoundingClientRect(); return JSON.stringify([r.left + 20, r.top + r.height / 2]); })()`));
  return [Math.round(x * k), Math.round(y * k)];
}

const fails = async (args, message) => {
  const r = await a.raw('pointer', args);
  assert.equal(r.isError, true, textOf(r));
  assert.match(textOf(r), message);
};

describe('hover by ref', () => {
  test('an element that moved is found again and hovered', async () => {
    const ref = await open(`addEventListener('mousemove', () => ${move}, { once: true })`);
    assert.match(await a.text('pointer', { action: 'hover', ref }), /Moved the mouse over button "A button"/);
    assert.equal(await js(`${button}.matches(':hover')`), 'true');
  });

  test('an element that keeps moving is reported as not hovered', async () => {
    // Further down whenever the pointer moves anywhere but onto its middle: it flees the approach.
    const ref = await open(`addEventListener('mousemove', e => { const r = ${button}.getBoundingClientRect();
      if (Math.abs(e.clientX - r.left - r.width / 2) > 3 || Math.abs(e.clientY - r.top - r.height / 2) > 3)
        ${button}.style.marginTop = (parseFloat(${button}.style.marginTop) || 0) + 40 + 'px'; })`);
    await fails({ action: 'hover', ref }, /was not hovered/);
    assert.equal(await js(`${button}.matches(':hover')`), 'false');
  });

  test('an element that moves because it is hovered still counts', async () => {
    const ref = await open(`${button}.addEventListener('mouseover', () => ${move}, { once: true })`);
    await a.call('pointer', { action: 'hover', coordinate: [5, 5] });
    const r = await a.raw('pointer', { action: 'hover', ref });
    assert.equal(!!r.isError, false, textOf(r));
  });

  test('refs inside frames are reached', async () => {
    await a.call('navigate', { url: server.url('/frames.html') });
    const snap = await waitFor(async () => {
      const s = await a.text('outline_page', {});
      return /Inner cross/.test(s) && /Inner same/.test(s) && s;
    }, { message: 'both frames in the snapshot' });
    for (const frame of [/Inner same/, /Inner cross/]) {
      const lines = snap.split('\n');
      const ref = refOf(lines.slice(lines.findIndex(l => frame.test(l))).join('\n'), /button "Press me"/);
      assert.match(await a.text('pointer', { action: 'hover', ref }), /Moved the mouse over button "Press me"/);
    }
  });

  test('says so when something lies over the element', async () => {
    const ref = await open(`const c = document.createElement('div'); c.style.cssText = 'position:fixed;inset:0'; document.body.append(c)`);
    assert.match(await a.text('pointer', { action: 'hover', ref }), /was on top of the element/);
  });
});

describe('drag onto a ref', () => {
  const drag = async ref => ({ action: 'left_click_drag', start_coordinate: await heading(), ref });

  test('a drop target that moved is found again', async () => {
    const ref = await open(`0`);
    const args = await drag(ref);
    await js(`addEventListener('mousemove', () => ${move}, { once: true }); 1`);
    assert.match(await a.text('pointer', args), /Dragged/);
    assert.equal(await js('ups.join()'), 'BUTTON');
  });

  test('a drop target that keeps moving: nothing is pressed', async () => {
    const ref = await open(`0`);
    const args = await drag(ref);
    await js(`addEventListener('mousemove', () => ${toggle}); 1`);
    await fails(args, /not dragged onto/);
    assert.equal(await js('presses.length'), '0');
  });

  test('a drop target that moves during the drag: called off', async () => {
    const ref = await open(`addEventListener('mousemove', e => { if (e.buttons) ${move}; })`);
    await fails(await drag(ref), /called off/);
    assert.equal(await js(`ups.includes('BUTTON')`), 'false');
  });

  test('a dragged element that follows the pointer does not count as in the way', async () => {
    const ref = await open(`const h = document.querySelector('h1'); h.style.cssText = 'position:fixed;top:0;left:0;margin:0';
      let held = false;
      h.addEventListener('mousedown', e => { held = true; e.preventDefault(); });
      addEventListener('mousemove', e => { if (held) { h.style.left = e.clientX - 20 + 'px'; h.style.top = e.clientY - 10 + 'px'; } })`);
    assert.match(await a.text('pointer', await drag(ref)), /Dragged/);
    assert.equal(await js('ups.join()'), 'H1');
  });

  test('a drop target outside the view is refused, not scrolled to under the start point', async () => {
    const ref = await open(`${button}.style.marginTop = '3000px'`);
    await fails(await drag(ref), /not in view/);
    assert.equal(await js('scrollY + " " + presses.length'), '0 0');
  });

  test('the target found again is judged by the gate again', async () => {
    const ref = await open(`0`, 'Delete account');
    const args = await drag(ref);
    await js(`addEventListener('mousemove', () => ${move}, { once: true }); 1`);
    let asked = 0;
    let done = false;
    const pending = a.raw('pointer', args).finally(() => { done = true; });
    while (!done) {
      if ((await admin.debug('questions')).structured.length) {
        asked++;
        await admin.debug('answer', { answer: 'deny' });
      }
      await sleep(50);
    }
    const r = await pending;
    assert.ok(asked, textOf(r));
    assert.equal(r.isError, true);
    assert.equal(await js('presses.length'), '0');
  });
});
