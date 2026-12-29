// The owner's rule: nothing an agent does switches a tab, focuses or raises a window. Every step is
// checked against a record of all tab activations and focus changes, so a switch that is put back
// at once fails too.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { connect, refOf, sleep, startBrowser, startServer, textOf, waitFor } from './harness.mjs';

let server, browser, admin, a, owner, other;
/** The windows Chrome calls focused before any agent acts. Headless can report more than one. */
let focused;

before(async () => {
  server = await startServer();
  browser = await startBrowser({ name: 'nofocus' });
  admin = await connect(browser, { name: 'admin' });
  // Two windows of the owner's, the second one in use.
  other = (await focusState()).windows[0];
  owner = (await admin.debug('owner-window', { url: server.url('/colors.html') })).structured;
  a = await connect(browser, { name: 'quiet' });
  await sleep(500);
  focused = focusedOf(await focusState(true));
  assert.ok(focused.includes(owner.windowId));
});

const focusedOf = state => state.windows.filter(w => w.focused && (w.id === owner.windowId || w.id === other.id)).map(w => w.id).sort();

after(async () => {
  a?.close();
  admin?.close();
  await browser?.close();
  await server?.close();
});

const focusState = async (reset = false) => (await admin.debug('focus', { reset })).structured;
const tabs = async () => (await admin.debug('tabs')).structured.tabs;
const questions = async () => (await admin.debug('questions')).structured;
const js = async (expr, tabId) => textOf(await a.call('run_js', { action: 'javascript_exec', text: expr, tabId }));
const snapshot = tabId => a.text('outline_page', { tabId, filter: 'interactive' });
const current = async () => (await a.call('tabs_list', {})).structured.currentTabId;

/** The owner's windows show what they showed, and nothing switched on the way. */
async function undisturbed(step) {
  // Chrome's events, and anything a page does late.
  await sleep(150);
  const state = await focusState(true);
  const windows = Object.fromEntries(state.windows.map(w => [w.id, w]));
  assert.equal(windows[owner.windowId].active, owner.tabId, `${step}: the owner's tab`);
  assert.equal(windows[other.id].active, other.active, `${step}: the tab of the owner's other window`);
  assert.deepEqual(focusedOf(state), focused, `${step}: the focused window`);
  assert.ok(state.windows.every(w => !w.focused || focused.includes(w.id)), `${step}: no other window took the focus`);
  // Any tab switch in the owner's windows, or focus moving anywhere. An agent's own new window
  // showing its own first tab switches nothing of theirs.
  const moved = state.switches.filter(s => s.tabId === undefined ? s.windowId !== -1 && !focused.includes(s.windowId)
    : s.windowId === owner.windowId || s.windowId === other.id);
  assert.deepEqual(moved, [], `${step}: switches on the way`);
}

/** Runs one action and checks the owner was left alone. */
async function quietly(step, run) {
  const out = await run();
  await undisturbed(step);
  return out;
}

async function openNofocus() {
  log('navigate');
  await a.call('navigate', { url: server.url('/nofocus.html') });
  log('navigated');
  return current();
}

async function press(label, tabId) {
  log('snapshot', label, tabId);
  const ref = refOf(await snapshot(tabId), new RegExp(label));
  log('click', label);
  const out = await a.call('pointer', { action: 'left_click', ref, tabId });
  log('clicked', label, textOf(out));
  return out;
}

/** The tabs opened for one case (the fixture's link says which). */
const opened = async key => (await tabs()).filter(t => t.url.endsWith(`a=${key}`));
const arrived = key => waitFor(async () => (await opened(key))[0], { message: `the ${key} tab` });
const log = (...words) => process.env.HB_SHOTS && console.log('STEP', Date.now(), ...words);

describe('the owner is never disturbed', () => {
  test('opening the first tab, more tabs, navigating, reading', async () => {
    await quietly('first tab', () => a.call('tabs_list', { createIfEmpty: true }));
    await quietly('navigate', () => a.call('navigate', { url: server.url('/index.html') }));
    await quietly('back', async () => {
      await a.call('navigate', { url: server.url('/form.html') });
      await a.call('navigate', { url: 'back' });
    });
    await quietly('tab_new', () => a.call('tab_new', { url: server.url('/form.html') }));
    await quietly('read', async () => {
      await a.call('page_text', {});
      await a.call('outline_page', {});
      await a.call('find', { query: 'name' });
    });
    assert.ok((await tabs()).filter(t => t.owner === 'quiet').every(t => !t.active), 'no agent tab is on screen');
  });

  test('screenshot, zoom, hover, click, drag, scroll and typing work on a hidden tab', async () => {
    await a.call('navigate', { url: server.url('/mouse.html') });
    const tabId = await current();
    await focusState(true);
    const shot = await quietly('screenshot', () => a.call('pointer', { action: 'screenshot' }));
    const k = Number(/(\d+)x\d+/.exec(textOf(shot))[1]) / Number(await js('innerWidth'));
    const at = (x, y) => [Math.round(x * k), Math.round(y * k)];
    await quietly('zoom', () => a.call('pointer', { action: 'zoom', region: [...at(0, 0), ...at(200, 200)] }));
    await quietly('hover', () => a.call('pointer', { action: 'hover', coordinate: at(150, 150) }));
    for (const action of ['left_click', 'double_click', 'triple_click', 'right_click'])
      await quietly(action, () => a.call('pointer', { action, coordinate: at(150, 150) }));
    await quietly('drag', () => a.call('pointer', { action: 'left_click_drag', start_coordinate: at(630, 130), coordinate: at(700, 200) }));
    const log = await js('document.getElementById("log").textContent');
    for (const seen of [/click@/, /dblclick@/, /dropped@/])
      assert.match(log, seen);
    await quietly('scroll', () => a.call('pointer', { action: 'scroll', scroll_direction: 'down', coordinate: at(400, 300) }));
    assert.equal((await tabs()).find(t => t.id === tabId).active, false);

    await a.call('navigate', { url: server.url('/keys.html') });
    const ref = refOf(await snapshot(), /textbox "Type here"/);
    await quietly('click a field', () => a.call('pointer', { action: 'left_click', ref }));
    await quietly('type', () => a.call('pointer', { action: 'type', text: 'hidden tab' }));
    await quietly('key', () => a.call('pointer', { action: 'key', text: 'Backspace' }));
    assert.equal(await js('document.getElementById("t").value'), 'hidden ta');
    await quietly('fill', () => a.call('form_input', { ref, value: 'filled' }));
    assert.equal(await js('document.getElementById("t").value'), 'filled');
    await quietly('screenshot again', () => a.call('pointer', { action: 'screenshot' }));
  });

  test('links and popups of an agent tab open hidden, in the group', async () => {
    const source = await openNofocus();
    await focusState(true);
    const cases = [['Blank link', 'link'], ['Opener link', 'opener'], ['Window open', 'open'], ['Sized popup', 'sized'],
      ['Late popup', 'late'], ['Open then set address', 'later'], ['Form in new tab', 'form'], ['Named target link', 'named'],
      ['Detached link', 'detached'], ['Frame link', 'frame']];
    for (const [label, key] of cases) {
      await quietly(label, async () => {
        const reply = textOf(await press(label, source));
        const tab = await arrived(key).catch(async e => {
          // What the page saw of the click, for a failure that only a CI system shows.
          throw new Error(`${label}: ${e.message}\n${reply}\n${await snapshot(source)}\n${await a.text('page_text', { tabId: source })}\n${await a.text('outline_page', { tabId: source })}\n${JSON.stringify(await tabs())}`);
        });
        assert.equal(tab.owner, 'quiet', `${label}: owned`);
        const groups = (await admin.debug('groups')).structured;
        assert.ok(groups.find(g => g.title === 'PairTab · quiet').tabs.includes(tab.id), `${label}: grouped`);
      });
    }
    // Once each, not once natively and once by us.
    for (const [, key] of cases)
      assert.equal((await opened(key)).length, 1, key);
  });

  test('a form posted to a new tab stays in its own tab, body and all', async () => {
    const source = await openNofocus();
    const count = (await tabs()).length;
    await focusState(true);
    await quietly('post', async () => {
      await press('Look up in new tab', source);
      await waitFor(async () => (await tabs()).find(t => t.id === source).url.endsWith('/upload'), { message: 'the post' });
    });
    assert.equal((await tabs()).length, count);
  });

  // A hidden tab may not have drawn a frame that has just appeared, and a press into it was lost.
  test('a click into a frame of another site that has just appeared arrives, every time', async () => {
    await focusState(true);
    for (let i = 0; i < 20; i++) {
      await a.call('navigate', { url: server.url('/index.html') });
      await a.call('navigate', { url: server.url('/publish/items.html') });
      await js(`document.body.innerHTML = '<iframe style="width:320px;height:90px" src="${server.otherOrigin('/publish/decoy-inner.html?label=Press%20it')}"></iframe>'; 1`);
      const snap = await waitFor(async () => { const s = await a.text('outline_page', {}); return /Press it/.test(s) && s; });
      await quietly(`click ${i + 1}`, async () => {
        const reply = await a.text('pointer', { action: 'left_click', ref: refOf(snap, /button "Press it"/) });
        await waitFor(async () => /button "PRESSED"/.test(await a.text('outline_page', {})), { timeout: 3000, message: `click ${i + 1} to arrive (${reply})` });
      });
    }
  });

  test('run_js opening tabs, dialogs, printing and plain links', async () => {
    const source = await openNofocus();
    await focusState(true);
    await quietly('run_js', async () => {
      await js('window.open("popup-target.html?a=js"); 1');
      assert.equal((await arrived('js')).owner, 'quiet');
    });
    await quietly('alert', async () => {
      await press('Alert', source);
      await a.call('dialog', { accept: true });
    });
    await quietly('focus and print', () => press('Focus and print', source));
    await quietly('plain link', async () => {
      await press('Plain link', source);
      await waitFor(async () => (await tabs()).find(t => t.id === source).url.includes('a=plain'), { message: 'the same tab to move' });
    });
  });

  test('a link the guard cannot catch is switched back', async () => {
    const source = await openNofocus();
    await press('Link that stops its click', source);
    assert.equal((await arrived('stopped')).owner, 'quiet');
    await waitFor(async () => (await focusState()).windows.find(w => w.id === owner.windowId).active === owner.tabId, { message: 'the switch back' });
    await focusState(true);
  });

  test('closing a hidden tab that asks "Leave site?", and a page asking for full screen', async () => {
    const t = await a.call('tab_new', { url: server.url('/nofocus.html') });
    const tabId = t.structured.tabId;
    await js('onbeforeunload = e => { e.preventDefault(); return "unsaved"; }; document.body.insertAdjacentHTML("afterbegin", "<button onclick=\'document.documentElement.requestFullscreen()\'>Bigger</button>"); 1', tabId);
    // Chrome asks only after the page was used.
    await press('Bigger', tabId);
    await undisturbed('full screen');
    assert.equal(await js('String(!!document.fullscreenElement)', tabId), 'false');
    await quietly('navigate away', async () => {
      assert.match(textOf(await a.raw('navigate', { url: server.url('/index.html'), tabId })), /Leave site/);
      assert.match((await tabs()).find(x => x.id === tabId).url, /nofocus/);
    });
    await quietly('a click that leaves', async () => {
      await press('Plain link', tabId);
      await waitFor(async () => (await tabs()).find(x => x.id === tabId).url.includes('a=plain'), { message: 'the page to leave' });
    });
    const dirty = 'onbeforeunload = () => "unsaved"; 1';
    await a.call('navigate', { url: server.url('/nofocus.html'), tabId });
    await a.call('pointer', { action: 'left_click', coordinate: [5, 5], tabId });
    await js(dirty, tabId);
    await quietly('navigate with force', () => a.call('navigate', { url: server.url('/nofocus.html'), tabId, force: true }));
    await a.call('pointer', { action: 'left_click', coordinate: [5, 5], tabId });
    await js(dirty, tabId);
    await quietly('close', () => a.call('tab_close', { tabId }));
    await waitFor(async () => !(await tabs()).some(x => x.id === tabId), { message: 'the tab to close' });
    await undisturbed('closed');
  });

  test('resizing, closing a hidden tab', async () => {
    const t = await quietly('tab_new', () => a.call('tab_new', { url: server.url('/index.html') }));
    await quietly('resize', () => a.call('resize', { width: 1000, height: 800 }));
    await quietly('tab_close', () => a.call('tab_close', { tabId: t.structured.tabId }));
  });

  test('an approval is asked in a window that does not take the focus, with badge and group title', async () => {
    await a.call('navigate', { url: server.url('/risky.html') });
    const ref = refOf(await snapshot(), /button "Buy now"/);
    await focusState(true);
    const click = a.raw('pointer', { action: 'left_click', ref });
    await waitFor(async () => (await questions()).length, { message: 'the question' });
    const popup = await waitFor(async () => (await focusState()).windows.find(w => w.type === 'popup'), { message: 'the request window' });
    assert.equal(popup.focused, false);
    await waitFor(async () => (await admin.debug('groups')).structured.some(g => g.title === 'PairTab · quiet: needs you' && g.color === 'yellow'), { message: 'the group to say it' });
    await admin.debug('answer', { answer: 'deny' });
    await click;
    await undisturbed('approval');
  });

  test('a sign-in request, the finished mark, a reload and a restart', async () => {
    await a.call('navigate', { url: server.url('/signin.html') });
    await focusState(true);
    await quietly('sign_in', async () => {
      await a.call('sign_in', { seconds: 1 });
      await waitFor(async () => (await focusState()).windows.some(w => w.type === 'popup'), { message: 'the sign-in window' });
      await waitFor(async () => (await admin.debug('groups')).structured.some(g => g.title === 'PairTab · quiet: needs you'), { message: 'the group to say it' });
    });
    await quietly('answered', () => admin.debug('release-holds', { answer: 'skip' }));
    await quietly('finished mark', async () => {
      await a.call('_turn_end', {});
      await waitFor(async () => (await admin.debug('groups')).structured.some(g => g.title === '✅ PairTab · quiet'), { message: 'the mark' });
    });
    // Either one drops every session, the helper's too.
    const reconnect = async () => {
      admin.close();
      admin = await connect(browser, { name: 'admin' });
    };
    await quietly('extension reload', async () => {
      await admin.debug('simulate-reload');
      await reconnect();
    });
    await quietly('browser restart', async () => {
      await admin.debug('simulate-restart');
      await reconnect();
    });
  });

  test('a new conversation takes the tabs over', async () => {
    await quietly('take-over', async () => {
      a.close();
      await sleep(300);
      a = await connect(browser, { name: 'quiet', resume: true });
      await a.call('page_text', {}).catch(() => {});
      await a.call('tabs_list', { createIfEmpty: true });
    });
  });

  test('an agent window of its own opens unfocused', async () => {
    const w = await connect(browser, { name: 'windowed', placement: 'window' });
    await quietly('new window', () => w.call('navigate', { url: server.url('/index.html') }));
    await quietly('second tab', () => w.call('tab_new', { url: server.url('/form.html') }));
    await quietly('screenshot there', () => w.call('pointer', { action: 'screenshot' }));
    await quietly('end and close', () => w.call('_session_end', { closeTabs: true }));
    w.close();
  });

  test('a minimized window is not brought up by a resize', async () => {
    const w = await connect(browser, { name: 'small', placement: 'window' });
    await w.call('navigate', { url: server.url('/index.html') });
    const windowId = (await tabs()).find(t => t.owner === 'small').windowId;
    await admin.debug('minimize', { windowId });
    await sleep(300);
    await focusState(true);
    const r = await w.raw('resize', { width: 900, height: 700 });
    assert.match(textOf(r), /minimized/);
    await w.call('pointer', { action: 'screenshot' });
    await undisturbed('minimized');
    await w.call('_session_end', { closeTabs: true });
    w.close();
  });
});

describe('the tab the owner is looking at', () => {
  test('is not closed under them', async () => {
    await a.call('tab_new', { url: server.url('/index.html') });
    const tabId = await current();
    await admin.debug('activate', { tabId });
    const r = await a.raw('tab_close', { tabId });
    assert.match(textOf(r), /owner is looking/);
    assert.equal((await tabs()).find(t => t.id === tabId).active, true);
    await a.call('_session_end', { closeTabs: true });
    assert.equal((await tabs()).find(t => t.id === tabId)?.active, true);
  });
});
