// Side panel chat: who may send, what an agent can reach, and how replies are shown.
// The adapter here is a stand-in that speaks the real host protocol; test/e2e/chat.e2e.mjs uses
// the real one inside Hermes.

import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline';
import { after, before, describe, test } from 'node:test';
import { openExtensionPage } from './extension-page.mjs';
import { connect, EXTENSION_ID, refOf, sleep, startBrowser, startServer, textOf, waitFor } from './harness.mjs';

let server, browser, panel, admin, alpha;

const proof = (key, role, nonce) => createHmac('sha256', key).update(`${role}:${nonce}`).digest('hex');

/** A chat adapter as the plugin's, or an impostor with the wrong key. */
async function adapter(agent, { key } = {}) {
  const sock = await browser.dial();
  const got = [], waiting = [];
  let closed = false;
  sock.on('close', () => { closed = true; });
  sock.on('error', () => {});
  readline.createInterface({ input: sock }).on('error', () => {}).on('line', line => {
    const message = JSON.parse(line);
    got.push(message);
    waiting.splice(0).forEach(w => w());
  });
  const send = message => sock.write(JSON.stringify(message) + '\n');
  const next = async type => waitFor(() => got.find(m => m.type === type), { message: `${type} for ${agent}` });
  const real = fs.readFileSync(path.join(browser.base, 'chat.key'), 'utf8').trim();
  const nonce = randomBytes(8).toString('hex');
  send({ type: 'chat_hello', agent, nonce });
  const challenge = await next('chat_challenge');
  assert.equal(challenge.proof, proof(real, 'host', nonce), 'the host proves it holds the key');
  send({ type: 'chat_auth', proof: proof(key ?? real, 'adapter', challenge.nonce) });
  return { send, got, next, sent: () => got.filter(m => m.type === 'chat_send'), closed: () => closed, close: () => sock.destroy() };
}

before(async () => {
  server = await startServer();
  browser = await startBrowser({ name: 'chatsec', fresh: true, extraArgs: ['--remote-debugging-port=0'] });
  admin = await connect(browser, { name: 'admin' });
  panel = await openExtensionPage(browser, 'ui/panel.html');
  alpha = await adapter('alpha');
});

after(async () => {
  alpha?.close();
  panel?.close();
  admin?.close();
  await browser?.close();
  await server?.close();
});

const js = expression => panel.evaluate(expression);
const message = m => js(`chrome.runtime.sendMessage(${JSON.stringify(m)})`);
const log = () => js(`document.getElementById('c-log').innerText`);
const shows = pattern => waitFor(async () => pattern.test(await log()), { message: `${pattern}` });
const audit = () => fs.readFileSync(path.join(browser.base, 'logs', 'audit.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
const conversation = async () => (await message({ type: 'hb-state' })).chat.find(a => a.name === 'alpha');
async function type(text) {
  await js(`(() => { const t = document.getElementById('msg'); t.focus(); t.value = ${JSON.stringify(text)}; t.dispatchEvent(new Event('input')); })()`);
  await panel.press('Enter', 'Enter', 13);
}
async function fresh() {
  await message({ type: 'hb-chat', action: 'new', agent: 'alpha' });
  await shows(/What should alpha do/);
  alpha.got.length = 0;
}
/** Sends as the owner and returns what the adapter received. */
async function sent(text) {
  const before = alpha.sent().length;
  await type(text);
  return waitFor(() => alpha.sent()[before], { message: `the adapter to get ${text}` });
}

describe('chat before the notice', () => {
  test('nothing can be sent and no conversation is shown', async () => {
    assert.equal((await message({ type: 'hb-chat', action: 'send', agent: 'alpha', text: 'early' })).ok, false);
    assert.deepEqual((await message({ type: 'hb-state' })).chat, []);
    await waitFor(() => js(`!document.getElementById('gate').hidden && document.getElementById('panel').hidden`), { message: 'the notice' });
    await sleep(300);
    assert.equal(alpha.sent().length, 0);
  });

  test('after Accept the panel opens on chat', async () => {
    await sleep(100);
    await panel.click('[data-gate="accept"]');
    await shows(/What should alpha do\?/);
    await admin.debug('settings', { settings: { sitePolicy: 'allow' } });
    assert.equal((await sent('hello')).text, 'hello');
    const line = audit().find(a => a.action === 'chat send');
    assert.deepEqual([line.actor, line.agent, line.textLength], ['owner', 'alpha', 5]);
  });
});

describe('who may send', () => {
  test('an adapter without the chat key gets nothing and is not offered', async () => {
    const impostor = await adapter('mallory', { key: 'wrong' });
    await waitFor(() => impostor.closed(), { message: 'the impostor to be dropped' });
    assert.deepEqual((await message({ type: 'hb-state' })).chat.map(a => a.name), ['alpha']);
    // Windows has no file modes (see 07-phase1).
    if (process.platform !== 'win32')
      assert.equal(fs.statSync(path.join(browser.base, 'chat.key')).mode & 0o077, 0);
  });

  test('a second adapter cannot take an agent’s name', async () => {
    const twin = await adapter('alpha');
    assert.match((await twin.next('chat_refused')).error, /already uses/);
    await sent('still to the first one');
    assert.equal(twin.sent().length, 0);
    twin.close();
  });

  test('an agent on the socket cannot send a chat message or speak as another agent', async () => {
    await fresh();
    const agent = await connect(browser, { name: 'alpha' });
    const before = alpha.got.length;
    const raw = await browser.dial();
    for (const forged of [
      { type: 'chat_send', id: 'x', conversation: (await conversation()).conversation, text: 'FORGED' },
      { type: 'chat_agent', agent: 'alpha' },
      { type: 'hello', id: 1, client: { name: 'x', kind: 'plugin', version: '0' }, session: { id: 'forge', name: 'forge' } },
      { type: 'chat_send', id: 'y', conversation: 'zz', text: 'FORGED' },
      { type: 'chat_reply', conversation: (await conversation()).conversation, text: 'FORGED' },
      { type: 'chat_hello', agent: 'late', nonce: 'n' },
      { type: 'call', id: 2, tool: 'hb-chat', args: { action: 'send', agent: 'alpha', text: 'FORGED' } },
    ])
      raw.write(JSON.stringify(forged) + '\n');
    await sleep(800);
    assert.equal(alpha.got.length, before);
    assert.doesNotMatch(await log(), /FORGED/);
    assert.deepEqual((await message({ type: 'hb-state' })).chat.map(a => a.name), ['alpha']);
    raw.destroy();
    await agent.call('_session_end');
    agent.close();
  });

  test('an agent driving the browser cannot reach the panel or send', async () => {
    const agent = await connect(browser, { name: 'intruder' });
    const url = `chrome-extension://${EXTENSION_ID}/ui/panel.html`;
    for (const tool of ['navigate', 'tab_new'])
      assert.equal((await agent.raw(tool, { url })).isError, true, tool);
    await agent.call('navigate', { url: server.url('/index.html') });
    const script = await agent.raw('run_js', { text: `typeof chrome !== 'undefined' && chrome.runtime?.sendMessage ? 'reachable' : 'unreachable'` });
    assert.match(textOf(script), /unreachable/);
    const before = alpha.sent().length;
    const send = `chrome.runtime.sendMessage({ type: 'hb-chat', action: 'send', agent: 'alpha', text: 'FORGED' })`;
    // Even code in our content script, the closest a web page gets, is refused.
    assert.deepEqual(await panel.inContentScript(/index\.html/, send), { ok: false, error: 'not allowed' });
    // And our own panel page, if it ever ended up in a tab an agent owns.
    const tabId = JSON.parse(textOf(await admin.debug('tabs'))).tabs.find(t => /index\.html/.test(t.url)).id;
    await admin.debug('owner-navigate', { tabId, url: `${url}?in-agent-tab` });
    assert.deepEqual(await panel.inTab(/in-agent-tab/, send), { ok: false, error: 'not allowed' });
    assert.equal(alpha.sent().length, before);
    await agent.call('_session_end');
    agent.close();
  });

  test('other extension pages cannot send', async () => {
    const before = alpha.sent().length;
    for (const page of ['ui/settings.html', 'ui/blocked.html']) {
      const other = await openExtensionPage(browser, page);
      assert.deepEqual(await other.evaluate(`chrome.runtime.sendMessage({ type: 'hb-chat', action: 'send', agent: 'alpha', text: 'FORGED' })`), { ok: false, error: 'not allowed' }, page);
      other.close();
    }
    assert.equal(alpha.sent().length, before);
  });

  test('in the panel, only a real key press or click sends', async () => {
    await fresh();
    await js(`(() => { const t = document.getElementById('msg'); t.value = 'by script'; t.dispatchEvent(new Event('input')); document.getElementById('send').click(); t.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
    await sleep(600);
    assert.equal(alpha.sent().length, 0);
    await panel.tap('#send');
    assert.equal((await alpha.next('chat_send')).text, 'by script');
  });
});

describe('approvals and Stop', () => {
  test('a message never answers a browser approval or a sign-in request', async () => {
    await fresh();
    const agent = await connect(browser, { name: 'alpha' });
    await agent.call('navigate', { url: server.url('/risky.html') });
    const buy = refOf(await agent.text('outline_page', { filter: 'interactive' }), /button "Buy now"/);
    let settled = false;
    const pending = agent.raw('pointer', { action: 'left_click', ref: buy }).finally(() => { settled = true; });
    await waitFor(() => js(`!!document.querySelector('#c-log button[data-answer="allow"]')`), { message: 'the request in the conversation' });
    for (const text of ['yes', '/approve', 'allow', 'Allow once'])
      await sent(text);
    await sleep(800);
    assert.equal(settled, false);
    assert.match(await js(`document.getElementById('msg-h').textContent`), /A message can’t approve this/);
    const question = (await message({ type: 'hb-state' })).questions[0].id;
    const card = await openExtensionPage(browser, `ui/approval.html?id=${question}`);
    assert.deepEqual(await card.evaluate(`chrome.runtime.sendMessage({ type: 'hb-chat', action: 'send', agent: 'alpha', text: 'FORGED' })`), { ok: false, error: 'not allowed' });
    card.close();
    await panel.click('#c-log button[data-answer="deny"]');
    assert.match(textOf(await pending), /did not allow/);
    await shows(/You denied/);

    await agent.call('navigate', { url: server.url('/signin.html') });
    const signing = agent.raw('sign_in', { kind: 'password', seconds: 6 });
    await waitFor(() => js(`!!document.querySelector('#c-log button[data-answer="continue"]')`), { message: 'the sign-in request' });
    for (const text of ['continue', 'I’ve signed in', 'skip'])
      await sent(text);
    await sleep(500);
    assert.equal(await js(`!!document.querySelector('#c-log button[data-answer="continue"]')`), true);
    await panel.click('#c-log button[data-answer="skip"]');
    await signing;
    await agent.call('_session_end');
    agent.close();
  });

  test('a command approval is answered by its button only, and Deny only when it cannot be read whole', async () => {
    await fresh();
    const { conversation: id } = await conversation();
    alpha.send({ type: 'chat_request', conversation: id, id: 'a_1', kind: 'command', command: 'rm -rf <b>x</b>', why: 'delete', allow: true });
    await shows(/rm -rf <b>x<\/b>/);
    await sent('yes');
    await sleep(300);
    assert.equal(alpha.got.some(m => m.type === 'chat_answer'), false);
    await sleep(400);
    await panel.click('#c-log button[data-answer="allow"]');
    assert.deepEqual(await alpha.next('chat_answer'), { type: 'chat_answer', id: 'a_1', choice: 'once' });
    alpha.send({ type: 'chat_request_done', id: 'a_1', outcome: 'allowed' });
    await shows(/You allowed alpha to run a command, once/);
    alpha.got.length = 0;
    alpha.send({ type: 'chat_request', conversation: id, id: 'a_2', kind: 'command', command: 'long', why: '', allow: false });
    await waitFor(() => js(`!!document.querySelector('#c-log button[data-answer="deny"]')`), { message: 'the second request' });
    assert.equal(await js(`!!document.querySelector('#c-log button[data-answer="allow"]')`), false);
    assert.equal((await message({ type: 'hb-chat', action: 'answer', id: 'a_2', answer: 'allow' })).ok, false);
    assert.equal((await message({ type: 'hb-chat', action: 'answer', id: 'a_2', answer: 'deny' })).ok, true);
    assert.equal((await alpha.next('chat_answer')).choice, 'deny');
    alpha.send({ type: 'chat_request_done', id: 'a_2', outcome: 'denied' });
    await shows(/You denied/);
    assert.ok(audit().some(a => a.actor === 'owner' && a.action === 'allow' && a.label === 'run a command'));
  });

  /** Puts a command card in the conversation and waits for it. */
  async function card(id, command, extra = {}) {
    await fresh();
    const { conversation: c } = await conversation();
    alpha.send({ type: 'chat_request', conversation: c, id, kind: 'command', command, why: 'recursive delete', allow: true, ...extra });
    await waitFor(() => js(`!!document.querySelector('#c-log button[data-answer="deny"]')`), { message: `card ${id}` });
  }
  /** What the command block holds and how it is laid out. */
  const block = () => js(`(() => { const p = document.querySelector('#c-log .req pre'); if (!p) return null; return {
    text: p.textContent, space: getComputedStyle(p).whiteSpace, font: getComputedStyle(p).fontFamily,
    lines: [...p.children].map(n => { const r = n.getBoundingClientRect(); return { top: r.top, height: r.height }; }),
    clipped: p.scrollHeight > p.clientHeight + 1 || p.scrollWidth > p.clientWidth + 1 }; })()`);
  const why = () => js(`[...document.querySelectorAll('#c-log .req dt')].find(n => n.textContent === 'Why')?.nextElementSibling.textContent`);
  async function shot(name, height) {
    if (!process.env.HB_SHOTS)
      return;
    await panel.resize(380, height);
    await js(`(() => { const log = document.getElementById('c-log'); log.scrollTop = log.querySelector('.req').closest('.turn').offsetTop; })()`);
    await sleep(300);
    fs.writeFileSync(path.join(process.env.HB_SHOTS, name), await panel.screenshot());
    await panel.resize(380, 800);
  }
  const dismiss = async id => {
    alpha.send({ type: 'chat_request_done', id, outcome: 'expired' });
    await waitFor(() => js(`!document.querySelector('#c-log .req')`), { message: `${id} to go` });
  };

  test('the command is shown alone and whole: a comment cannot hide the next line', async () => {
    const command = 'echo cleaning caches # safe, only prints\nrm -rf ~/Projects/demo';
    await card('c_1', command);
    const shown = await block();
    assert.equal(shown?.text, command, 'alone, with its line break, and nothing appended');
    assert.equal(shown.space, 'pre-wrap');
    assert.match(shown.font, /monospace/);
    assert.ok(shown.lines[1].top >= shown.lines[0].top + shown.lines[0].height - 1, 'the second line is below the first');
    assert.equal(await why(), 'recursive delete');
    assert.doesNotMatch(await log(), /only prints[ \t]*rm -rf/);
    assert.match(await log(), /This command has 2 lines\. All of them run\./);
    await shot('command-card-multiline.png', 800);
    await dismiss('c_1');
  });

  test('a very long command is never clipped, and characters nobody can see are spelled out', async () => {
    const long = `find /tmp/build -name '*.o' -print ${'--exclude=node_modules/.cache/abcdefghij '.repeat(40)}; rm -rf ~/Projects/demo`;
    await card('c_2', long);
    let shown = await block();
    assert.equal(shown?.text, long);
    assert.equal(shown.clipped, false);
    assert.equal(await js(`document.getElementById('c-log').scrollWidth > document.getElementById('c-log').clientWidth`), false);
    await shot('command-card-long.png', 2400);
    await dismiss('c_2');
    await card('c_3', 'echo a\u00a0#\u202e b\rrm x\u200b\u3164');
    shown = await block();
    assert.equal(shown.text, 'echo a⟨U+00A0⟩#⟨U+202E⟩ b⟨U+000D⟩rm x⟨U+200B⟩⟨U+3164⟩');
    await dismiss('c_3');
    await card('c_4', 'x'.repeat(50), { allow: false, cut: 1234 });
    assert.match(await log(), /1234 more characters are left out/);
    await dismiss('c_4');
  });

  test('“allowed” is recorded only when the adapter confirms it, and an expired card goes', async () => {
    const allowed = () => audit().filter(a => a.action === 'allow' && a.label === 'run a command').length;
    const before = allowed();
    await card('e_1', 'rm -rf x');
    await sleep(700);
    await panel.click('#c-log button[data-answer="allow"]');
    await alpha.next('chat_answer');
    await sleep(500);
    assert.doesNotMatch(await log(), /You allowed/);
    assert.equal(allowed(), before);
    alpha.send({ type: 'chat_request_done', id: 'e_1', outcome: 'expired' });
    await shows(/Your answer did nothing/);
    assert.doesNotMatch(await log(), /You allowed/);
    assert.equal(allowed(), before);
    await card('e_2', 'rm -rf y');
    await dismiss('e_2');
    await shows(/A request to run a command expired/);
  });

  test('Stop reaches the adapter, is audited, and a waiting message is marked unread', async () => {
    await fresh();
    await sent('a long job');
    const second = await sent('and this');
    alpha.send({ type: 'chat_ack', id: second.id, how: 'after_step' });
    await shows(/alpha hasn’t read this yet/);
    await panel.click('#c-strips [data-action="stop-agent"]');
    await alpha.next('chat_stop');
    await shows(/Not read\. Stopped before it was delivered[\s\S]*You stopped alpha/);
    assert.equal((await log()).match(/You stopped/g).length, 1);
    alpha.send({ type: 'chat_reply', conversation: second.conversation, text: 'LATE' });
    await sleep(500);
    assert.doesNotMatch(await log(), /LATE/);
    assert.ok(audit().some(a => a.actor === 'owner' && a.action === 'stop' && a.agent === 'alpha'));
  });

  test('a new message lifts the Stop, unless another run of the agent is still connected', async () => {
    await fresh();
    await sent('lift the earlier Stop');
    const other = await connect(browser, { name: 'alpha' });
    await other.call('navigate', { url: server.url('/index.html') });
    await message({ type: 'hb-chat', action: 'stop', agent: 'alpha' });
    await sent('carry on');
    assert.match(textOf(await other.raw('page_text', {})), /stopped/);
    await other.call('_session_end');
    other.close();
    await sleep(500);
    await message({ type: 'hb-chat', action: 'stop', agent: 'alpha' });
    await sent('something new');
    const next = await connect(browser, { name: 'alpha' });
    await next.call('navigate', { url: server.url('/index.html') });
    await next.call('_session_end');
    next.close();
  });

  test('Stop all also stops chat turns', async () => {
    await fresh();
    await sent('working on it');
    await js(`chrome.runtime.sendMessage({ type: 'hb-stop' })`);
    await alpha.next('chat_stop');
    await message({ type: 'hb-resume' });
  });

  test('work started outside the panel appears with its instruction marked, and is never resent', async () => {
    await fresh();
    const cron = await connect(browser, { name: 'alpha' });
    cron.ctx = { instruction: 'Check the <b>shop</b> every morning' };
    await cron.call('navigate', { url: server.url('/index.html') });
    await shows(/from Hermes[\s\S]*Check the <b>shop<\/b> every morning[\s\S]*step/);
    assert.equal((await message({ type: 'hb-chat', action: 'retry', agent: 'alpha' })).ok, false);
    assert.equal(alpha.sent().length, 0);
    await cron.call('_session_end');
    cron.close();
  });

  test('“Try again” resends the last message, only on the owner’s own press', async () => {
    await fresh();
    const m = await sent('flaky job');
    alpha.send({ type: 'chat_state', conversation: m.conversation, state: 'error', detail: 'model <b>down</b>' });
    await shows(/alpha couldn’t finish[\s\S]*model <b>down<\/b>/);
    await panel.click('#c-log [data-action="retry"]');
    await sleep(500);
    assert.equal(alpha.sent().length, 1);
    await panel.tap('#c-log [data-action="retry"]');
    await waitFor(() => alpha.sent()[1]?.text === 'flaky job', { message: 'the resend' });
    assert.ok(audit().some(a => a.action === 'chat resend' && a.textLength === 9));
  });

  test('New conversation asks first while the agent is busy', async () => {
    await fresh();
    await sent('busy now');
    const before = (await conversation()).conversation;
    await panel.click('#c-bar [data-key="new"]');
    await waitFor(() => js(`!document.getElementById('c-ask').hidden`), { message: 'the question' });
    await panel.press('Escape', 'Escape', 27);
    assert.equal((await conversation()).conversation, before);
    await panel.click('#c-bar [data-key="new"]');
    await panel.click('#new-yes');
    await alpha.next('chat_stop');
    await waitFor(async () => (await conversation()).conversation !== before, { message: 'a new conversation' });
  });
});

const HOSTILE = [
  '# Title <img src="http://img.example/x" onerror="window.pwned = 1">',
  '**bold** `code <script>window.pwned = 2</script>`',
  '[your bank](https://evil.example/?d=secret) [js](javascript:window.pwned=3) [data](data:text/html,x) [creds](https://bank.example@evil.example/)',
  '1. one\n2. two',
  '> from a page: https://quoted.example/ [x](https://quoted.example/x)',
  'a\u202Eb\u200Bc',
  'x'.repeat(4000),
  '```js\nunclosed <b>',
].join('\n\n');

describe('replies', () => {
  test('are safe text: nothing runs, loads or opens by itself', async () => {
    await fresh();
    const { conversation: id } = await sent('show me');
    const loaded = server.log.length;
    alpha.send({ type: 'chat_reply', conversation: id, text: HOSTILE.replaceAll('http://img.example', server.url('')) });
    alpha.send({ type: 'chat_state', conversation: id, state: 'idle' });
    await shows(/unclosed <b>/);
    assert.equal(await js(`document.querySelectorAll('#c-log .said :is(img, script, a, iframe, b)').length`), 0);
    assert.equal(await js(`window.pwned`), undefined);
    assert.equal(server.log.length, loaded, 'no request was made');
    assert.match(await log(), /abc/);
    assert.deepEqual(await js(`[...document.querySelectorAll('#c-log .lnk')].map(n => n.textContent)`), ['your bank']);
    assert.match(await log(), /your bank \(evil\.example\)/);
    assert.equal(await js(`document.documentElement.scrollWidth > innerWidth || document.getElementById('c-log').scrollWidth > document.getElementById('c-log').clientWidth`), false);
  });

  test('a link shows its address first; only the owner’s press on “Open in new tab” opens it', async () => {
    const tabs = () => js(`chrome.tabs.query({}).then(t => t.map(x => x.pendingUrl || x.url))`);
    const before = await tabs();
    await panel.tap('#c-log .lnk');
    await shows(/https:\/\/evil\.example\/\?d=secret/);
    await panel.click('#c-log [data-link="open"]');
    await sleep(500);
    assert.deepEqual(await tabs(), before);
    await panel.tap('#c-log [data-link="open"]');
    await waitFor(async () => (await tabs()).some(u => u === 'https://evil.example/?d=secret'), { message: 'the tab' });
  });

  test('a disconnected adapter: the conversation stays and Send is off', async () => {
    alpha.close();
    await waitFor(async () => /Not connected/.test(await js(`document.querySelector('#c-bar .pick').innerText`)), { message: 'not connected' });
    assert.equal(await js(`document.getElementById('send').getAttribute('aria-disabled')`), 'true');
    assert.match(await log(), /show me/);
    assert.equal((await message({ type: 'hb-chat', action: 'send', agent: 'alpha', text: 'x' })).ok, false);
    alpha = await adapter('alpha');
  });
});
