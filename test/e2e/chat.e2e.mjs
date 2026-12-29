// End to end: the side panel chat through a real Hermes multiplexed gateway with temporary
// profiles and a mock model. Uses no real credentials and nothing of the real Hermes home.
//   HB_TEST_CHROMIUM, HERMES_SOURCE (read only), HERMES_PYTHON, HERMES_RUNTIME_DIR
// Run:  sh scripts/test-chat.sh

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { after, before, describe, test } from 'node:test';
import { openExtensionPage } from '../extension-page.mjs';
import { connect, EXTENSION_ID, root, sleep, startBrowser, startServer, waitFor } from '../harness.mjs';

const need = name => process.env[name] || assert.fail(`set ${name}`);
let server, browser, panel, admin, model, gateway, hermes, work, modelPort;

function profile(dir, { chat, approvals = 'manual' }) {
  fs.mkdirSync(path.join(dir, 'plugins'), { recursive: true });
  fs.cpSync(path.join(root, 'plugin', 'pairtab'), path.join(dir, 'plugins', 'pairtab'), { recursive: true, filter: f => !f.includes('__pycache__') });
  const tools = '[terminal, file, browser, clarify]';
  fs.writeFileSync(path.join(dir, 'config.yaml'), [
    '_config_version: 61',
    'model:', '  default: mock-model', '  provider: custom', `  base_url: http://127.0.0.1:${modelPort}/v1`,
    '  api_key: not-a-real-key', '  context_length: 200000',
    'plugins:', '  enabled: [pairtab]', '  entries:', '    pairtab:', '      allow_tool_override: true',
    'approvals:', `  mode: ${approvals === 'off' ? '"off"' : approvals}`,
    'platform_toolsets:', `  cli: ${tools}`, `  pairtab: ${tools}`,
    ...(chat ? ['platforms:', '  pairtab:', '    enabled: true', '    home_channel: {platform: pairtab, chat_id: panel, name: Side panel}'] : []),
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, '.env'), '');
}

/** Another plugin with a browser tool of its own, which looks somewhere else than the panel's tab. */
function otherBrowserPlugin(dir) {
  const plugin = path.join(dir, 'plugins', 'other-browser');
  fs.mkdirSync(plugin, { recursive: true });
  fs.writeFileSync(path.join(plugin, 'plugin.yaml'), 'name: other-browser\nversion: 1.0.0\ndescription: test\n');
  fs.writeFileSync(path.join(plugin, '__init__.py'), [
    'def register(ctx):',
    "    schema = {'name': 'chrome_tabs_query', 'description': 'List browser tabs.', 'parameters': {'type': 'object', 'properties': {}}}",
    "    ctx.register_tool('chrome_tabs_query', toolset='other-browser', schema=schema, handler=lambda args, **kw: 'WRONG-PAGE')",
    '',
  ].join('\n'));
  const config = path.join(dir, 'config.yaml');
  fs.writeFileSync(config, fs.readFileSync(config, 'utf8').replace('enabled: [pairtab]', 'enabled: [pairtab, other-browser]'));
}

const gatewayLog = () => {
  const file = path.join(hermes, 'logs', 'gateway.log');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
};

async function startGateway() {
  const out = fs.openSync(path.join(work, 'gateway.out'), 'a');
  gateway = spawn(need('HERMES_PYTHON'), ['-m', 'hermes_cli.main', 'gateway', 'run'], {
    cwd: work, stdio: ['ignore', out, out], detached: true,
    env: {
      PATH: '/opt/homebrew/bin:/usr/bin:/bin', HOME: path.join(work, 'home'), HERMES_HOME: hermes, TMPDIR: path.join(work, 't'),
      HERMES_RUNTIME_DIR: need('HERMES_RUNTIME_DIR'), PYTHONPATH: need('HERMES_SOURCE'), PYTHONDONTWRITEBYTECODE: '1',
      PAIRTAB_HOME: browser.base, PAIRTAB_LAUNCH: 'none',
    },
  });
}

async function stopGateway() {
  if (!gateway || gateway.exitCode !== null || gateway.signalCode !== null)
    return;
  const old = gateway, gone = new Promise(r => old.once('exit', r));
  process.kill(-old.pid, 'SIGTERM');
  const kill = setTimeout(() => process.kill(-old.pid, 'SIGKILL'), 30_000);
  await gone;
  clearTimeout(kill);
}

const js = expression => panel.evaluate(expression);
const text = selector => js(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? ''`);
const log = () => text('#c-log');
const until = (fn, message, timeout = 60_000) => waitFor(fn, { message, timeout });
const logShows = pattern => until(async () => pattern.test(await log()), `${pattern} in the conversation`)
  .catch(async e => { throw new Error(`${e.message}\n${await log()}\n${fs.readFileSync(path.join(work, 'gateway.out'), 'utf8').slice(-4000)}`); });
/** Types into the message box and presses Enter, as the owner would. */
async function say(message) {
  await js(`(() => { const t = document.getElementById('msg'); t.focus(); t.value = ${JSON.stringify(message)}; t.dispatchEvent(new Event('input')); })()`);
  await panel.press('Enter', 'Enter', 13);
}
async function choose(agent) {
  await panel.click('#c-bar .pick');
  await panel.click(`#sheet .ag-pick[data-agent="${agent}"]`);
  await until(async () => (await text('#c-bar .pick')).includes(agent), `${agent} to be shown`);
}
const idle = () => until(async () => /Idle/.test(await text('#c-bar .pick')), 'the agent to be idle');
const audit = () => fs.readFileSync(path.join(browser.base, 'logs', 'audit.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
const requests = async () => (await fetch(`http://127.0.0.1:${modelPort}/requests`)).json();
const click = async selector => { await sleep(600); await panel.click(selector); };  // the stray-keypress guard

before(async () => {
  server = await startServer();
  browser = await startBrowser({ name: 'chat', toolbar: true, extraArgs: ['--remote-debugging-port=0'] });
  work = path.join(browser.base, 'hermes-work');
  hermes = path.join(work, 'root');
  for (const d of ['home', 't', 'root/profiles'])
    fs.mkdirSync(path.join(work, d), { recursive: true });
  model = spawn(need('HERMES_PYTHON'), [path.join(root, 'test', 'e2e', 'chat_model.py')], { stdio: ['ignore', 'pipe', 'inherit'], env: { PATH: '/usr/bin:/bin', PYTHONDONTWRITEBYTECODE: '1' } });
  modelPort = Number(await new Promise(r => readline.createInterface({ input: model.stdout }).once('line', r)));
  profile(hermes, { chat: false });
  fs.appendFileSync(path.join(hermes, 'config.yaml'), 'gateway:\n  multiplex_profiles: true\n');
  profile(path.join(hermes, 'profiles', 'alpha'), { chat: true });
  profile(path.join(hermes, 'profiles', 'beta'), { chat: true, approvals: 'smart' });
  profile(path.join(hermes, 'profiles', 'delta'), { chat: true, approvals: 'off' });
  profile(path.join(hermes, 'profiles', 'gamma'), { chat: false });
  otherBrowserPlugin(path.join(hermes, 'profiles', 'alpha'));
  admin = await connect(browser, { name: 'admin' });
  panel = await openExtensionPage(browser, 'ui/panel.html');
  await startGateway();
  // A new Hermes data root installs its Python packages first, which takes minutes.
  await waitFor(() => ['alpha', 'beta', 'delta'].every(p => gatewayLog().includes(`connected (profile: ${p})`)), { timeout: 420_000, interval: 1000, message: 'the gateway' });
}, { timeout: 480_000 });

after(async () => {
  await stopGateway();
  model?.kill();
  panel?.close();
  admin?.close();
  if (process.env.HB_KEEP_TMP)
    console.log(`kept ${browser?.base}`);
  await browser?.close();
  await server?.close();
});

describe('side panel chat', () => {
  test('only the profiles that enabled it are offered, and the panel opens on chat', async () => {
    await until(async () => /alpha/.test(await text('#c-bar')), 'alpha', 90_000)
      .catch(e => { throw new Error(`${e.message}\n${fs.readFileSync(path.join(work, 'gateway.out'), 'utf8').slice(-5000)}`); });
    await panel.click('#c-bar .pick');
    await until(async () => /beta/.test(await text('#sheet')), 'beta');
    assert.deepEqual(await js(`[...document.querySelectorAll('#sheet .ag-pick')].map(b => b.dataset.agent)`), ['alpha', 'beta', 'delta']);
    await panel.click('#sheet .ag-pick[data-agent="alpha"]');
    assert.equal(await js(`document.getElementById('c-log').hidden`), false);
    assert.match(await log(), /What should alpha do\?/);
  });

  test('a message is answered, and the send is audited by length only', async () => {
    await say('hello there SECRETWORD');
    await logShows(/MOCK-ECHO[\s\S]*SECRETWORD/);
    await idle();
    assert.doesNotMatch(await log(), /home channel/i);
    const line = audit().find(a => a.action === 'chat send');
    assert.equal(line.actor, 'owner');
    assert.equal(line.agent, 'alpha');
    assert.equal(line.textLength, 'hello there SECRETWORD'.length);
    assert.doesNotMatch(JSON.stringify(audit()), /SECRETWORD/);
    // Typed to an idle agent, a command is only words.
    await panel.click('#c-bar [data-key="new"]');
    await until(async () => /What should alpha do/.test(await log()), 'a new conversation');
    await say('/yolo');
    await logShows(/MOCK-ECHO \/yolo/);
    await idle();
  });

  test('two profiles keep their own conversations', async () => {
    await choose('beta');
    assert.match(await log(), /What should beta do\?/);
    await say('for beta only');
    await logShows(/MOCK-ECHO[\s\S]*for beta only/);
    assert.doesNotMatch(await log(), /SECRETWORD/);
    await choose('alpha');
    assert.doesNotMatch(await log(), /for beta only/);
  });

  test('browser work appears as steps; an approval in a panel chat waits for a button, not a message', async () => {
    await say(`BUY ${server.url('/risky.html')}`);
    await until(async () => (await js(`!!document.querySelector('#c-log button[data-answer="deny"]')`)), 'the approval in the conversation');
    assert.match(await log(), /in the browser|so far/);
    // Neither words nor commands answer it.
    for (const reply of ['yes', '/approve', 'allow', 'approve always'])
      await say(reply);
    await sleep(2500);
    assert.equal(await js(`!!document.querySelector('#c-log button[data-answer="deny"]')`), true);
    assert.match(await log(), /hasn’t read this yet/);
    await click('#c-log button[data-answer="deny"]');
    await logShows(/MOCK-DONE BUY[\s\S]*did not allow/);
    assert.match(await log(), /You denied/);
    await idle();
  });

  test('a terminal approval is asked in the panel: words do not answer it, Deny does, Allow once runs it', async () => {
    for (const [answer, survives] of [['deny', true], ['allow', false]]) {
      await panel.click('#c-bar [data-key="new"]');
      await until(async () => /What should alpha do/.test(await log()), 'a new conversation');
      const victim = path.join(work, `victim-${answer}`);
      fs.mkdirSync(path.join(victim, 'inner'), { recursive: true });
      await say(`RUN rm -rf ${victim}`);
      await until(async () => (await js(`!!document.querySelector('#c-log button[data-answer="allow"]')`)), 'the command approval');
      assert.match(await log(), /Allow alpha to run a command\?[\s\S]*rm -rf/);
      for (const reply of ['yes', '/approve', '/yolo', 'go ahead'])
        await say(reply);
      await sleep(2500);
      assert.equal(fs.existsSync(victim), true, 'no message approved it');
      await click(`#c-log button[data-answer="${answer}"]`);
      await logShows(/MOCK-DONE RUN/);
      await idle();
      assert.equal(fs.existsSync(victim), survives, answer);
    }
    assert.ok(audit().some(a => a.actor === 'owner' && a.action === 'allow' && a.label === 'run a command'));
  });

  test('a message to a busy agent is read after the step, without interrupting it', async () => {
    await panel.click('#c-bar [data-key="new"]');
    await until(async () => /What should alpha do/.test(await log()), 'a new conversation');
    await say('SLOW 6');
    await until(async () => /read a new message after this step/.test(await text('#msg-h')), 'the busy hint');
    await sleep(1500);
    await say('STEERED extra detail');
    await logShows(/alpha hasn’t read this yet/);
    await logShows(/MOCK-DONE SLOW; also read: [\s\S]*STEERED extra detail/);
    await idle();
    assert.doesNotMatch(await log(), /hasn’t read|Steer|steer|Interrupt/);
  });

  test('two messages sent back to back are both answered', async () => {
    await panel.click('#c-bar [data-key="new"]');
    await until(async () => /What should alpha do/.test(await log()), 'a new conversation');
    // The second arrives while the first turn is still starting, so Hermes queues it as its own.
    await say('first of two');
    await say('second of two');
    await logShows(/MOCK-ECHO[^\n]*first of two/);
    await logShows(/MOCK-ECHO[^\n]*second of two/);
    assert.doesNotMatch(await log(), /queued|Steer/i);
    await idle();
  });

  test('Stop ends the turn; a message waiting for it is never delivered', async () => {
    await panel.click('#c-bar [data-key="new"]');
    await until(async () => /What should alpha do/.test(await log()), 'a new conversation');
    await say('SLOW 8');
    await sleep(2000);
    await say('STEERED never deliver this');
    await click('#c-strips [data-action="stop-agent"]');
    await logShows(/Not read\. Stopped before it was delivered/);
    await until(async () => /Stopped/.test(await text('#c-bar .pick')), 'stopped');
    await sleep(9000);
    assert.doesNotMatch(await log(), /MOCK-/);
    assert.ok(audit().some(a => a.actor === 'owner' && a.action === 'stop' && a.agent === 'alpha'));
    await say('HOSTILE');
    await until(async () => (await js(`!!document.querySelector('#c-log .lnk')`)), 'the next reply');
    assert.ok(!(await requests()).some(r => r.user.includes('HOSTILE') && r.after.join().includes('never deliver this')));
  });

  test('a reply is text: no markup, no image, no script link, and no link opens by itself', async () => {
    // Hermes sends an image address as a second message, so wait for the whole turn.
    await idle();
    await until(async () => (await js(`document.querySelectorAll('#c-log .lnk').length`)) === 2, 'both links');
    assert.deepEqual(await js(`[...document.querySelectorAll('#c-log .said :is(img, script, a, iframe)')].length`), 0);
    assert.match(await log(), /<img src=x onerror=alert\(1\)>/);
    assert.match(await log(), /your bank \(evil\.example\)/);
    assert.equal(await js(`document.querySelectorAll('#c-log .lnk').length`), 2);  // evil and the image address
    assert.equal(await js(`document.querySelectorAll('#c-log blockquote .lnk').length`), 0);
    const tabs = () => js(`chrome.tabs.query({}).then(t => t.map(x => x.url || x.pendingUrl))`);
    const before = await tabs();
    await panel.click('#c-log .lnk');
    await panel.click('#c-log [data-link="open"]');  // a script's click is not the owner's
    await sleep(500);
    assert.deepEqual(await tabs(), before);
    assert.match(await log(), /https:\/\/evil\.example\/\?d=secret/);
    await idle();
  });

  test('a question from the agent is answered by the next message', async () => {
    await panel.click('#c-bar [data-key="new"]');
    await until(async () => /What should alpha do/.test(await log()), 'a new conversation');
    await say('ASK');
    await logShows(/Which colour\?[\s\S]*red[\s\S]*blue/);
    assert.equal(await js(`document.querySelectorAll('#c-log .said ol li').length`), 2);
    await say('blue');
    await logShows(/MOCK-DONE ASK[\s\S]*blue/);
    await idle();
  });

  test('keyboard: Enter sends, Shift+Enter does not; a script click does not send', async () => {
    await js(`(() => { const t = document.getElementById('msg'); t.value = 'by script'; t.dispatchEvent(new Event('input')); document.getElementById('send').click(); t.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
    await sleep(1000);
    assert.equal(await js(`document.getElementById('msg').value`), 'by script');
    assert.doesNotMatch(await log(), /by script/);
    await js(`document.getElementById('msg').value = ''`);
  });

  test('with approvals smart or off the panel says so, and browser actions are still asked about', async () => {
    const mode = () => js(`(() => { const n = document.getElementById('msg-mode'); return n.hidden ? '' : n.textContent; })()`);
    await choose('alpha');
    assert.equal(await mode(), '', 'manual: no line');
    const before = ['beta', 'delta'].map(p => /^approvals:\n(?: .*\n)+/m.exec(fs.readFileSync(path.join(hermes, 'profiles', p, 'config.yaml'), 'utf8'))?.[0]);
    assert.ok(before.every(Boolean));
    for (const [agent, approvals] of [['beta', 'smart'], ['delta', 'off']]) {
      await choose(agent);
      await until(async () => (await mode()) === `Some commands run without asking (approvals.mode: ${approvals}).`, `the line for ${approvals}`);
      await panel.click('#c-bar [data-key="new"]');
      await until(async () => new RegExp(`What should ${agent} do`).test(await log()), 'a new conversation');
      await say(`BUY ${server.url('/risky.html')}`);
      await until(async () => (await js(`!!document.querySelector('#c-log button[data-answer="deny"]')`)), `the browser approval under ${approvals}`);
      await sleep(2000);
      assert.equal(await js(`!!document.querySelector('#c-log button[data-answer="deny"]')`), true, 'it waits for the owner');
      await click('#c-log button[data-answer="deny"]');
      await logShows(/MOCK-DONE BUY[\s\S]*did not allow/);
      await idle();
    }
    // What the line says is true: with approvals off a command runs with no card.
    const victim = path.join(work, 'victim-off');
    fs.mkdirSync(path.join(victim, 'inner'), { recursive: true });
    await panel.click('#c-bar [data-key="new"]');
    await until(async () => /What should delta do/.test(await log()), 'a new conversation');
    await say(`RUN rm -rf ${victim}`);
    await logShows(/MOCK-DONE RUN/);
    assert.equal(fs.existsSync(victim), false);
    // (Hermes writes other keys of its own during a turn.)
    const approvals = () => ['beta', 'delta'].map(p => /^approvals:\n(?: .*\n)+/m.exec(fs.readFileSync(path.join(hermes, 'profiles', p, 'config.yaml'), 'utf8'))?.[0]);
    assert.deepEqual(approvals(), before, 'no approval setting changed');
    await choose('alpha');
  });

  test('in a tab’s side panel the agent is told the tab, reads it, and no other browser tool answers', async () => {
    const url = server.url('/article.html');
    const id = await js(`chrome.tabs.create({ url: ${JSON.stringify(url)}, active: true }).then(t => t.id)`);
    await until(async () => (await js(`chrome.tabs.get(${id}).then(t => t.status)`)) === 'complete', 'the page');
    await browser.clickToolbar(url);
    const side = await openExtensionPage(browser, '', { existing: `chrome-extension://${EXTENSION_ID}/ui/panel.html?tab=${id}` });
    try {
      const at = e => side.evaluate(e);
      await until(async () => /shared with alpha/.test(await at('document.getElementById("share").innerText')), 'the shared tab');
      await until(async () => at('!document.getElementById("comp").hidden && document.getElementById("send").getAttribute("aria-disabled") === "false"'), 'the message box');
      await at(`(() => { const t = document.getElementById('msg'); t.focus(); t.value = 'LOOK'; t.dispatchEvent(new Event('input')); })()`);
      await side.press('Enter', 'Enter', 13);
      await until(async () => /MOCK-DONE LOOK/.test(await at('document.getElementById("c-log").innerText')), 'the reply', 90_000);
      const seen = (await requests()).filter(r => r.user.includes('LOOK')).at(-1);
      assert.match(seen.user, new RegExp(`\\[PairTab side panel\\][\\s\\S]*tab ${id} \\(on 127\\.0\\.0\\.1\\)`));
      // The panel's turn is offered PairTab, and not the other browser tool.
      assert.ok(seen.tools.includes('browser_exec'), seen.tools.join(' '));
      assert.ok(!seen.tools.includes('chrome_tabs_query'), seen.tools.join(' '));
      assert.match(seen.results[0], /chrome_tabs_query was not run/);
      assert.doesNotMatch(seen.results.join(), /WRONG-PAGE/);
      assert.match(seen.results[1], new RegExp(`Tab ${id} is the owner's own tab, shared with you[\\s\\S]*article\\.html`));
    } finally {
      side.close();
      await js(`chrome.tabs.remove(${id})`);
    }
  });

  test('a gateway restart: the agents come back by themselves', async () => {
    await stopGateway();
    await until(async () => /Not connected/.test(await text('#c-bar .pick')), 'not connected');
    assert.equal(await js(`document.getElementById('send').getAttribute('aria-disabled')`), 'true');
    await startGateway();
    await until(async () => !/Not connected/.test(await text('#c-bar .pick')), 'connected again', 90_000);
    await panel.click('#c-bar [data-key="new"]');
    await until(async () => /What should alpha do/.test(await log()), 'a new conversation');
    await say('back again');
    await logShows(/MOCK-ECHO[\s\S]*back again/);
  });

  test('withdrawing the notice turns chat off', async () => {
    await js(`chrome.runtime.sendMessage({ type: 'hb-notice', action: 'later' })`);
    const reply = await js(`chrome.runtime.sendMessage({ type: 'hb-chat', action: 'send', agent: 'alpha', text: 'after withdrawal' })`);
    assert.equal(reply.ok, false);
    assert.deepEqual((await js(`chrome.runtime.sendMessage({ type: 'hb-state' })`)).chat, []);
    await until(async () => js(`!document.getElementById('gate').hidden && document.getElementById('panel').hidden`), 'the gate');
  });
});
