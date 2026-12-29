// Input into frames of another site in a hidden tab, nested ones too. It arrives at the element the
// gate judged, and what cannot be shown to have arrived is reported as a failure and not repeated.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { connect, refOf, sleep, startBrowser, startServer, textOf, waitFor } from './harness.mjs';

let server, browser, admin, a;

before(async () => {
  server = await startServer();
  browser = await startBrowser({ name: 'frames' });
  admin = await connect(browser, { name: 'admin' });
  a = await connect(browser, { name: 'framed' });
});

after(async () => {
  a?.close();
  admin?.close();
  await browser?.close();
  await server?.close();
});

const around = (src, extra = '') => `/frames-around.html?src=${encodeURIComponent(src)}${extra}`;
/** The fixture inside frames of the given depth, each on the other origin than its parent. */
const shapes = {
  'one frame': () => server.url(around(server.otherOrigin('/frames-input.html'))),
  'two frames': () => server.url(around(server.otherOrigin(around(server.url('/frames-input.html'))))),
  'a frame of the same site inside one': () => server.url(around(server.otherOrigin(around(server.otherOrigin('/frames-input.html'))))),
  'a scaled frame': () => server.url(around(server.otherOrigin('/frames-input.html'), '&scale=0.7')),
};

const outline = () => a.text('outline_page', {});
const ref = async name => {
  const pattern = new RegExp(`"${name}[^"]*"`);
  return refOf(await waitFor(async () => { const s = await outline(); return pattern.test(s) && s; }, { message: name }), pattern);
};
const logged = async () => /"log:([^"]*)"/.exec(await outline())?.[1].trim() ?? '';
const logs = word => waitFor(async () => (await logged()).split(' ').includes(word), { timeout: 4000, message: word })
  .catch(async e => { throw new Error(`${e.message}\n${await outline()}`); });
const pointer = async args => {
  const r = await a.raw('pointer', args);
  return { failed: !!r.isError, reply: textOf(r) };
};
const done = async args => {
  const r = await pointer(args);
  assert.equal(r.failed, false, r.reply);
  return r.reply;
};
/** The agent's tab starts afresh, and stays hidden. */
async function load(shape) {
  await a.call('navigate', { url: server.url('/index.html') });
  await a.call('navigate', { url: shapes[shape]() });
  await ref('Press it');
}

for (const shape of Object.keys(shapes)) {
  describe(shape, () => {
    test('click, type, hover and drag arrive', async () => {
      await load(shape);
      await done({ action: 'left_click', ref: await ref('Press it') });
      await logs('pressed');
      await done({ action: 'left_click', ref: await ref('Field') });
      await done({ action: 'type', text: 'abc' });
      await ref('Field holds abc');
      await done({ action: 'hover', ref: await ref('Hover me') });
      await logs('hovered');
      const shot = await a.call('pointer', { action: 'screenshot' });
      assert.ok(shot);
      const at = async name => (await done({ action: 'hover', ref: await ref(name) })).match(/at \((\d+), (\d+)\)/).slice(1).map(Number);
      await done({ action: 'left_click_drag', start_coordinate: await at('Drag me'), coordinate: await at('Drop here') });
      await waitFor(async () => /dropped-on-/.test(await logged()), { timeout: 4000, message: 'the drop' });
    });
  });
}

describe('the gate', () => {
  test('a risky button two frames down is asked about, and it is the one pressed', async () => {
    await load('two frames');
    const click = pointer({ action: 'left_click', ref: await ref('Delete account') });
    const [question] = await waitFor(async () => { const q = (await admin.debug('questions')).structured; return q.length && q; }, { message: 'the question' });
    assert.match(JSON.stringify(question), /Delete account/);
    await admin.debug('answer', { answer: 'allow' });
    const r = await click;
    assert.equal(r.failed, false, r.reply);
    await logs('deleted');
  });
});

const questions = async () => (await admin.debug('questions')).structured ?? [];
/** Runs a drag or click, denying anything asked. */
async function refusing(args) {
  let asked = 0, settled = false;
  const p = pointer(args).finally(() => settled = true);
  while (!settled) {
    if ((await questions()).length) {
      asked++;
      await admin.debug('answer', { answer: 'deny' }).catch(() => {});
    }
    await sleep(60);
  }
  return { ...await p, asked };
}
/** Where a ref's element is, in screenshot pixels. */
const at = async name => (await done({ action: 'hover', ref: await ref(name) })).match(/at \((\d+), (\d+)\)/).slice(1).map(Number);

describe('a drag is dropped on nothing but what was checked', () => {
  const page = (src, extra) => `${around(src, extra)}`;
  for (const [name, src] of [['another site', () => server.otherOrigin('/frames-input.html')], ['the same site', () => server.url('/frames-input.html')]]) {
    async function open(extra, end = 'Delete account') {
      await a.call('navigate', { url: server.url('/index.html') });
      await a.call('navigate', { url: server.url(page(src(), extra)) });
      await ref('Press it');
      await a.call('pointer', { action: 'screenshot' });
      return { start_coordinate: await at('Drag me'), coordinate: await at(end) };
    }

    test(`a cover over the frame: refused before the press (${name})`, async () => {
      // The points are read before the cover is there: a hover under it is not a hover.
      const points = await open('');
      await a.call('navigate', { url: server.url(page(src(), '&cover=now')) });
      const covered = await pointer({ action: 'hover', ref: await ref('Delete account') });
      assert.match(covered.reply, /was not hovered/);
      const r = await refusing({ action: 'left_click_drag', ...points });
      await sleep(300);
      assert.doesNotMatch(await logged(), /held|dropped-on/, r.reply);
      assert.equal(r.failed, true, r.reply);
      assert.match(r.reply, /Nothing was pressed/);
    });

    for (const [what, extra] of [['a cover appears', '&cover=later&top=98'], ['the frame moves', '&shift=1']]) {
      test(`${what} during the drag: called off (${name})`, async () => {
        const points = await open(extra, 'Keeps quiet');
        const r = await refusing({ action: 'left_click_drag', ...points });
        await sleep(300);
        assert.doesNotMatch(await logged(), /dropped-on-(risky|press|shy|ask)/, r.reply);
        assert.equal(r.failed, true, r.reply);
        assert.match(r.reply, /nothing was dropped/);
      });
    }
  }
});

// The page is swapped after the gate's last read and before the press: the extension's own call that
// comes next is held back while the page changes, as a hanging frame held it.
describe('the page is swapped between the check and the press', () => {
  let piped, admin2, b;
  before(async () => {
    piped = await startBrowser({ name: 'swap', toolbar: true });
    admin2 = await connect(piped, { name: 'admin' });
    b = await connect(piped, { name: 'swapped' });
  });
  after(async () => {
    b?.close();
    admin2?.close();
    await piped?.close();
  });

  const hold = change => piped.inWorker(`(() => {
    const real = globalThis.hbReal ??= chrome.scripting.executeScript.bind(chrome.scripting);
    let armed = true;
    chrome.scripting.executeScript = async injection => {
      if (armed && ['stillAt', 'expectInput'].includes(injection.args?.[0])) {
        armed = false;
        await real({ target: { tabId: injection.target.tabId, frameIds: [0] }, func: ${change} });
        await new Promise(r => setTimeout(r, 1500));
      }
      return real(injection);
    };
  })()`);
  const read = () => b.text('outline_page', {});
  const target = async () => refOf(await waitFor(async () => { const s = await read(); return s.includes('"Press it"') && s; }, { message: 'the button' }), /"Press it"/);

  const cases = {
    'another document in the frame': {
      url: () => server.url(around(server.otherOrigin('/frames-input.html'))),
      change: `() => { document.getElementById('f').src += '?swapped'; }`,
    },
    'another button on a page without frames': {
      url: () => server.url('/frames-input.html'),
      change: `() => {
        const button = document.createElement('button');
        button.textContent = 'Delete account';
        button.onclick = () => { document.getElementById('log').textContent += ' deleted'; };
        document.getElementById('press').replaceWith(button);
      }`,
    },
  };
  for (const [name, { url, change }] of Object.entries(cases)) {
    for (const action of ['left_click', 'left_click_drag']) {
      test(`nothing is pressed: ${name}, ${action}`, async () => {
        await b.call('navigate', { url: server.url('/index.html') });
        await b.call('navigate', { url: url() });
        const button = await target();
        let args = { action, ref: button };
        if (action === 'left_click_drag') {
          const point = /at \((\d+), (\d+)\)/.exec(textOf(await b.raw('pointer', { action: 'hover', ref: button }))).slice(1).map(Number);
          args = { action, start_coordinate: point, coordinate: [point[0] + 20, point[1]] };
        }
        await hold(change);
        const r = await b.raw('pointer', args);
        await sleep(500);
        const log = /"log:([^"]*)"/.exec(await read())?.[1].trim() ?? '';
        assert.doesNotMatch(log, /deleted/, textOf(r));
        assert.equal(!!r.isError, true, textOf(r));
        assert.match(textOf(r), /no longer what was checked/);
        assert.equal((await admin2.debug('questions')).structured?.length ?? 0, 0);
      });
    }
  }
});

describe('what cannot be shown to have arrived', () => {
  for (const shape of ['one frame', 'two frames']) {
    test(`is a failure, and is pressed once (${shape})`, async () => {
      await load(shape);
      const r = await pointer({ action: 'double_click', ref: await ref('Keeps quiet') });
      assert.equal(r.failed, true, r.reply);
      assert.match(r.reply, /could not be shown/);
      assert.doesNotMatch(r.reply, /clicked/i);
      assert.equal((await logged()).split(' ').filter(w => w === 'pointerdown').length, 1);
    });
  }

  test('a dialog opened by a press in a frame is reported', async () => {
    await load('one frame');
    const r = await pointer({ action: 'left_click', ref: await ref('Ask me') });
    assert.match(r.reply, /dialog/i, r.reply);
    await a.call('dialog', { accept: true });
    await logs('answered');
  });
});
