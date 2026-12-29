// Fixes needed before publishing. Each describe is named after its item.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { openExtensionPage } from './extension-page.mjs';
import { connect, EXTENSION_ID, refOf, root, sleep, startBrowser, startServer, textOf, waitFor } from './harness.mjs';

let server, browser, a, admin, owner;

before(async () => {
  server = await startServer();
  browser = await startBrowser({ name: 'pub', extraArgs: ['--remote-debugging-port=0'] });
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
const inTab = expression => a.call('run_js', { action: 'javascript_exec', text: expression });

async function load(page) {
  await a.call('navigate', { url: server.url('/index.html') });
  await a.call('navigate', { url: server.url(page) });
  return a.text('outline_page', {});
}

const state = async () => /(none|CHOSE [\w ]+|removed [\w ]+?(?=\s|$))/.exec((await a.text('page_text', {})))?.[1].trim();

/** Runs a call, answering whatever it asks; `whileOpen` runs before the answer. */
async function run(tool, args, answer = 'deny', whileOpen) {
  const asked = [];
  let done = false;
  const pending = a.raw(tool, args).finally(() => { done = true; });
  while (!done) {
    const open = await questions();
    if (open.length) {
      asked.push(JSON.stringify(open[0]));
      await whileOpen?.();
      await admin.debug('answer', { answer });
      await waitFor(async () => done || !(await questions()).length);
    }
    await sleep(50);
  }
  const result = await pending;
  return { asked, result, reply: textOf(result) };
}

const refused = (r, pattern = /Refused|unclear|cannot be/i) => {
  assert.equal(r.asked.length, 0, `asked: ${r.asked[0]}`);
  assert.ok(r.result.isError, r.reply);
  assert.match(r.reply, pattern);
};

describe('1: frames are told apart by the browser, not by the page', () => {
  test('a page that moves a frame token to a harmless frame is still asked about', async () => {
    const snap = await load('/publish/decoy.html');
    const r = await run('pointer', { action: 'left_click', ref: refOf(snap, /button "Delete account"/) });
    assert.ok(r.asked.length, r.reply);
    assert.match(r.asked[0], /Delete account/);
    assert.match(await a.text('outline_page', {}), /button "Delete account"/);
  });

  test('frames on another origin are still mapped, asked about and clicked', async () => {
    await load('/publish/items.html');
    await inTab(`document.body.innerHTML = '<iframe style="width:320px;height:90px" src="${server.otherOrigin('/publish/decoy-inner.html?label=Delete%20it')}"></iframe>'; 1`);
    const snap = await waitFor(async () => { const s = await a.text('outline_page', {}); return /Delete it/.test(s) && s; });
    const r = await run('pointer', { action: 'left_click', ref: refOf(snap, /button "Delete it"/) }, 'allow');
    assert.equal(r.asked.length, 1, r.reply);
    const after = await a.text('outline_page', {});
    assert.match(after, /button "PRESSED"/, `the reply was: ${r.reply}\nthe page after it:\n${after}`);
  });
});

describe('2: typing cannot pick a sensitive choice', () => {
  const focusAfter = async name => {
    const snap = await load('/publish/choices.html');
    await a.call('pointer', { action: 'left_click', ref: refOf(snap, new RegExp(`textbox "${name}"`)) });
    await a.call('pointer', { action: 'key', text: 'Tab' });
  };

  test('letters typed into a focused select', async () => {
    await focusAfter('Before account');
    refused(await run('pointer', { action: 'type', text: 'del' }), /fill/);
    assert.equal(await state(), 'none');
  });

  test('a letter pressed on a focused select', async () => {
    await focusAfter('Before account');
    refused(await run('pointer', { action: 'key', text: 'd' }), /fill/);
    assert.equal(await state(), 'none');
  });

  test('a Tab inside the typed text that moves focus into the select', async () => {
    const snap = await load('/publish/choices.html');
    await a.call('pointer', { action: 'left_click', ref: refOf(snap, /textbox "Before account"/) });
    refused(await run('pointer', { action: 'type', text: 'x\td' }), /fill/);
    assert.equal(await state(), 'none');
  });

  test('letters on a custom list box', async () => {
    await focusAfter('Before menu');
    refused(await run('pointer', { action: 'key', text: 'd' }), /fill/);
    assert.equal(await state(), 'none');
  });

  test('a harmless select still takes letters', async () => {
    await focusAfter('Before country');
    await a.call('pointer', { action: 'type', text: 'Den' });
    assert.match(await a.text('outline_page', {}), /combobox "Country" \[\w+\] value="Denmark"/);
  });
});

describe('3: items named only by a picture or a field', () => {
  const press = async (name, answer = 'allow') => {
    const snap = await load('/publish/items.html');
    return run('pointer', { action: 'left_click', ref: refOf(snap, new RegExp(`button "${name}"`)) }, answer);
  };
  // The page changes by itself while the question is open (calls of one agent run one at a time,
  // so the test cannot run a script then).
  const swapped = async (name, change) => {
    const snap = await load('/publish/items.html');
    const ref = refOf(snap, new RegExp(`button "${name}"`));
    await inTab(`setTimeout(() => { ${change}; }, 2500); 1`);
    const r = await run('pointer', { action: 'left_click', ref }, 'allow', () => sleep(3000));
    assert.equal(r.asked.length, 1, r.reply);
    assert.match(r.reply, /page changed while waiting/);
    assert.equal(await state(), 'none');
  };

  test('the question names the picture', async () => {
    const r = await press('Delete photo', 'deny');
    assert.match(r.asked[0] ?? '', /old-draft\.png/);
  });

  test('a picture swapped while the question is open', async () => {
    await swapped('Delete photo', `document.getElementById('pic').src = '/publish/production.png'`);
  });

  test('the question names the field value', async () => {
    const r = await press('Delete entry', 'deny');
    assert.match(r.asked[0] ?? '', /Scratch notes/);
  });

  test('a field value swapped while the question is open', async () => {
    await swapped('Delete entry', `document.getElementById('field').value = 'Production database'`);
  });

  test('a hidden record id swapped while the question is open', async () => {
    await swapped('Delete record', `document.getElementById('hid').value = '2'`);
  });

  test('unchanged, the approved item is acted on', async () => {
    const r = await press('Delete photo');
    assert.equal(r.asked.length, 1, r.reply);
    assert.equal(await state(), 'removed picture');
  });
});

describe('4: unclear identity is refused, not guessed', () => {
  test('a ref whose own label is the only sensitive one, and has a twin', async () => {
    const snap = await load('/publish/unclear.html');
    refused(await run('pointer', { action: 'left_click', ref: refOf(snap, /button "Delete report"/) }, 'allow'), /cannot be told apart/);
    assert.equal(await state(), 'none');
  });

  test('two sensitive controls with no name in the same words', async () => {
    await load('/publish/unclear.html');
    const spot = JSON.parse(textOf(await inTab(`const r = document.getElementById('delete-b').getBoundingClientRect(); [r.x + r.width / 2, r.y + r.height / 2]`)).match(/\[[^\]]*\]/)[0]);
    refused(await run('pointer', { action: 'left_click', coordinate: spot }, 'allow'), /cannot be told apart/);
    assert.equal(await state(), 'none');
  });

  test('a sensitive unnamed control with only a harmless neighbour is still asked about', async () => {
    await load('/publish/unclear.html');
    const spot = JSON.parse(textOf(await inTab(`const r = document.getElementById('delete-draft').getBoundingClientRect(); [r.x + r.width / 2, r.y + r.height / 2]`)).match(/\[[^\]]*\]/)[0]);
    const r = await run('pointer', { action: 'left_click', coordinate: spot }, 'allow');
    assert.equal(r.asked.length, 1, r.reply);
    assert.equal(await state(), 'removed draft');
  });

  test('two controls the question could not tell apart', async () => {
    const snap = await load('/publish/items.html');
    refused(await run('pointer', { action: 'left_click', ref: refOf(snap, /button "Delete file"/) }, 'allow'), /cannot be told apart/);
    assert.equal(await state(), 'none');
  });

  test('two forms that delete, told apart by nothing, on Enter', async () => {
    const snap = await load('/publish/items.html');
    await a.call('pointer', { action: 'left_click', ref: refOf(snap, /textbox "Reason"/) });
    refused(await run('pointer', { action: 'key', text: 'Enter' }, 'allow'), /cannot be told apart/);
    assert.equal(await state(), 'none');
  });

  test('a fill on a group that holds two fields', async () => {
    const snap = await load('/publish/items.html');
    refused(await run('form_input', { ref: refOf(snap, /group "Alerts"/), value: false }, 'allow'), /holds 2 fields/);
  });

  test('a fill value that matches two options', async () => {
    const snap = await load('/publish/items.html');
    const r = await run('form_input', { ref: refOf(snap, /combobox "Cleanup"/), value: 'Remove' }, 'allow');
    refused(r, /No single option/);
    assert.equal(await state(), 'none');
  });

  test('a frame that cannot be read is not clicked, with no question', async () => {
    const snap = await load('/publish/items.html');
    refused(await run('pointer', { action: 'left_click', ref: refOf(snap, /iframe "Sealed"/) }, 'allow'), /cannot be checked/);
  });
});

describe('5: a website cannot find the extension', () => {
  test('nothing is web-reachable', async () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'dist', 'extension', 'manifest.json'), 'utf8'));
    for (const key of ['web_accessible_resources', 'content_scripts', 'externally_connectable'])
      assert.equal(manifest[key], undefined, key);
    await load('/index.html');
    const probe = `await new Promise(done => { const i = new Image(); const url = 'chrome-extension://${EXTENSION_ID}/';
      fetch(url + 'ui/blocked.html').then(() => done('FOUND'), () => { i.onload = () => done('FOUND'); i.onerror = () => done('ABSENT'); i.src = url + 'icons/icon-16.png'; }); })`;
    assert.match(textOf(await inTab(probe)), /ABSENT/);
  });

  test('a redirect to a blocked site still ends on the blocked page, and says so', async () => {
    await admin.debug('settings', { settings: { siteRules: [{ pattern: 'localhost', action: 'block' }] } });
    try {
      await load('/index.html');
      const r = await a.raw('navigate', { url: server.url('/redirect?to=' + encodeURIComponent(server.otherOrigin('/form.html'))) });
      assert.ok(r.isError, textOf(r));
      assert.match(textOf(r), /blocked for agents/);
      await waitFor(async () => /blocked\.html/.test((await a.call('tabs_list', {})).structured.tabs.map(t => t.url).join(' ')));
    } finally {
      await admin.debug('settings', { settings: { siteRules: [] } });
    }
  });
});
