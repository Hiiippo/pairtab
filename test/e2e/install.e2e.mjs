// Clean install, from the README alone: a new empty HOME, so Hermes makes a new ~/.hermes, and the
// commands are read out of README.md and run as written. Default profile only, then a second profile.
//   HB_TEST_CHROMIUM, HERMES_SOURCE (read only), HERMES_PYTHON, HERMES_RUNTIME_DIR
// Run:  sh scripts/test-install.sh        (tests the last commit: the README clones the repository)
//
// The only departures from the README, because a test must not touch this Mac's own Chrome:
// `--manifest-dir` and `--no-open` on install.sh and doctor, PAIRTAB_HOME in place of the real home, a
// throwaway browser for "Load unpacked", and `hermes gateway run` in place of the service commands.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { after, before, describe, test } from 'node:test';
import { openExtensionPage } from '../extension-page.mjs';
import { chromiumPath, root, sleep, startServer, waitFor } from '../harness.mjs';

const need = name => process.env[name] || assert.fail(`set ${name}`);
const base = fs.mkdtempSync(path.join(process.env.HB_TEST_TMP || path.join(root, '.testrun'), 'ci-'));
const home = path.join(base, 'home'), work = path.join(base, 'work'), udd = path.join(base, 'udd');
const hermes = path.join(home, '.hermes'), browserHome = path.join(home, '.pairtab');
const source = path.join(work, 'pairtab');
const manifests = path.join(udd, 'NativeMessagingHosts');
let server, model, modelPort, browser, panel, gateway, env;

/** The indented command blocks of one README section, in order. */
function blocks(section) {
  const text = fs.readFileSync(path.join(source ?? root, 'README.md'), 'utf8');
  const part = text.split(new RegExp(`^## ${section}$`, 'm'))[1]?.split(/^## /m)[0];
  assert.ok(part, `the README has a section ${section}`);
  return [...part.matchAll(/(?:^(?: {4}| {8})\S.*\n)+/gm)].map(m => m[0].replace(/^ +/gm, ''));
}
const readmeBlock = (section, pattern) => blocks(section).find(b => pattern.test(b)) ?? assert.fail(`no ${pattern} under ${section}`);

/** A command as a test may run it: never the real Chrome, its folders or the file manager. */
function safe(script) {
  script = script.replace(/^(.*(?:sh install\.sh|pairtab doctor).*?)( +#.*)?$/gm, (_, command) =>
    `${command} --manifest-dir '${manifests}'${command.includes('install.sh') ? ' --no-open' : ''}`);
  for (const line of script.split('\n').filter(l => /install\.sh|installer\.py|install\.py/.test(l) && !l.includes('git clone')))
    assert.ok(line.includes(manifests) && line.includes('--no-open'), `would touch the real Chrome: ${line}`);
  return script;
}

const command = (script, tty) => tty ? ['/usr/bin/python3', [path.join(root, 'test', 'e2e', 'tty_yes.py'), '/bin/bash', '-e', '-c', script]]
  : ['/bin/bash', ['-e', '-c', script]];

function sh(script, cwd = source, { tty = false } = {}) {
  script = safe(script);
  process.stderr.write(`\n$ ${script.trim()}\n`);
  const r = spawnSync(...command(script, tty), { cwd, env, encoding: 'utf8', timeout: 600_000, input: tty ? undefined : '' });
  assert.equal(r.status, 0, `${script}\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
}
const hermesCli = (...args) => sh(`hermes ${args.join(' ')}`, work);
/** Without blocking this process, which serves the test page. */
function hermesRun(...args) {
  process.stderr.write(`\n$ hermes ${args.join(' ')}\n`);
  return new Promise((resolve, reject) => {
    const child = spawn(path.join(work, 'bin', 'hermes'), args, { cwd: work, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', d => out += d);
    child.stderr.on('data', d => out += d);
    child.on('exit', code => code === 0 ? resolve(out) : reject(new Error(`exit ${code}\n${out}`)));
  });
}
const config = profile => fs.readFileSync(path.join(profile === 'default' ? hermes : path.join(hermes, 'profiles', profile), 'config.yaml'), 'utf8');
const backups = dir => fs.existsSync(path.join(dir, 'backups', 'pairtab')) ? fs.readdirSync(path.join(dir, 'backups', 'pairtab')) : [];

/** What `hermes setup` would have done: a model, here the mock one. */
function setupModel(profile) {
  for (const [key, value] of [['model.provider', 'custom'], ['model.default', 'mock-model'], ['model.base_url', `http://127.0.0.1:${modelPort}/v1`],
    ['model.api_key', 'not-a-real-key'], ['model.context_length', '200000']])
    hermesCli('-p', profile, 'config', 'set', key, value);
}

function chatOn(profile) {
  const command = readmeBlock('Side panel chat', /chat on/).split('\n')[0];
  return sh(command.replace('<profile>', profile));
}

function startGateway() {
  const out = fs.openSync(path.join(base, 'gateway.out'), 'a');
  gateway = spawn(path.join(work, 'bin', 'hermes'), ['gateway', 'run'], { cwd: work, env, stdio: ['ignore', out, out], detached: true });
  gateway.on('exit', (code, signal) => process.stderr.write(`\n[hermes gateway run ended: ${code ?? signal}]\n`));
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
const tail = () => fs.readFileSync(path.join(base, 'gateway.out'), 'utf8').slice(-4000);
const until = (fn, message, timeout = 90_000) => waitFor(fn, { message, timeout })
  .catch(async e => { throw new Error(`${e.message}\n${await log()}\n${tail()}`); });
const has = selector => js(`!!document.querySelector(${JSON.stringify(selector)})`);
const click = async selector => { await until(() => has(selector), selector); await sleep(600); await panel.click(selector); };
async function say(message) {
  await js(`(() => { const t = document.getElementById('msg'); t.focus(); t.value = ${JSON.stringify(message)}; t.dispatchEvent(new Event('input')); })()`);
  await panel.press('Enter', 'Enter', 13);
}
async function choose(agent) {
  await click('#c-bar .pick');
  await click(`#sheet .ag-pick[data-agent="${agent}"]`);
}
async function fresh(agent) {
  await click('#c-bar [data-key="new"]');
  await until(async () => new RegExp(`What should ${agent} do`).test(await log()), 'a new conversation');
}
const agents = () => js(`chrome.runtime.sendMessage({ type: 'hb-state' }).then(s => s.chat.filter(a => a.connected).map(a => a.name))`);

/** README step 6 through the panel: the site is asked about, then Buy now, which is denied. */
async function trial(agent) {
  await fresh(agent);
  await say(`BUY ${server.url('/risky.html')}`);
  await click('#c-log button[data-answer="once"]');
  // The site card has a Deny too: wait until it has gone, so the next one is Buy now's.
  await until(async () => !(await has('#c-log button[data-answer="once"]')), 'the site request to go');
  await click('#c-log button[data-answer="deny"]');
  await until(async () => /MOCK-DONE BUY[\s\S]*did not allow/.test(await log()), `${agent}: the denied Buy now`);
}

before(async () => {
  for (const dir of [home, path.join(work, 'bin'), manifests, path.join(base, 't')])
    fs.mkdirSync(dir, { recursive: true });
  // The `hermes` command a user has.
  fs.writeFileSync(path.join(work, 'bin', 'hermes'), `#!/bin/sh\nPYTHONPATH='${need('HERMES_SOURCE')}' exec '${need('HERMES_PYTHON')}' -m hermes_cli.main "$@"\n`, { mode: 0o755 });
  env = {
    PATH: `${path.join(work, 'bin')}:${path.dirname(process.execPath)}:/opt/homebrew/bin:/usr/bin:/bin`, HOME: home, TMPDIR: path.join(base, 't'),
    TERM: 'xterm-256color', PYTHONDONTWRITEBYTECODE: '1', HERMES_RUNTIME_DIR: need('HERMES_RUNTIME_DIR'),
    PAIRTAB_HOME: browserHome, PAIRTAB_LAUNCH: 'none',
  };
  server = await startServer();
  model = spawn(need('HERMES_PYTHON'), [path.join(root, 'test', 'e2e', 'chat_model.py')], { stdio: ['ignore', 'pipe', 'inherit'], env: { PATH: '/usr/bin:/bin', PYTHONDONTWRITEBYTECODE: '1' } });
  modelPort = Number(await new Promise(r => readline.createInterface({ input: model.stdout }).once('line', r)));
  assert.ok(sh('hermes config path', work).includes(hermes), 'Hermes uses the new home, not the real one');
  setupModel('default');
}, { timeout: 900_000 });

after(async () => {
  await stopGateway();
  model?.kill();
  panel?.close();
  if (browser && browser.exitCode === null)
    process.kill(-browser.pid, 'SIGTERM');
  await server?.close();
  if (process.env.HB_KEEP_TMP)
    console.log(`kept ${base}`);
  else {
    await sleep(2000);
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  }
});

describe('clean install from the README', () => {
  test('clone and one command: it asks, Hermes asks consent, it waits for Chrome, the checks pass', async () => {
    // The first block is read from this checkout: there is no clone to read it from yet.
    const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
    const first = /^ {4}git clone https:\/\/github\.com\/Hiiippo\/pairtab pairtab && .*\n(?: {4}.*\n)+/m.exec(readme)?.[0].replace(/^ +/gm, '');
    assert.match(first ?? '', /^sh install\.sh$/m, 'the install block');
    // The test clones this checkout, not the published repository.
    const script = safe(first.replace('https://github.com/Hiiippo/pairtab', `'${root}'`));
    process.stderr.write(`\n$ ${script.trim()}\n`);
    let out = '';
    const installer = spawn(...command(script, true), { cwd: work, env, stdio: ['ignore', 'pipe', 'pipe'] });
    installer.stdout.on('data', d => out += d);
    installer.stderr.on('data', d => out += d);
    const ended = new Promise(r => installer.on('exit', r));
    // Then the owner's part: load the folder and Accept, while the installer waits.
    await waitFor(() => /Waiting for Chrome to connect/.test(out), { message: 'the installer to wait for Chrome', timeout: 600_000 })
      .catch(e => assert.fail(`${e.message}\n${out}`));
    const extension = path.join(browserHome, 'extension');
    const log = fs.openSync(path.join(base, 'chromium.log'), 'a');
    browser = spawn(chromiumPath(), [`--user-data-dir=${udd}`, `--load-extension=${extension}`, `--disable-extensions-except=${extension}`,
      '--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-background-networking', '--disable-component-update',
      '--password-store=basic', '--use-mock-keychain', '--headless=new', '--screen-info={2560x1440}', '--remote-debugging-port=0', 'about:blank'],
    { stdio: ['ignore', log, log], detached: true, env: { PATH: '/usr/bin:/bin', HOME: home } });
    assert.equal(await ended, 0, out);
    assert.match(out, /Load unpacked/);
    assert.match(out, /Grant these capabilities\?/);
    assert.match(out, /Granted: tools\.override/);
    assert.match(out, /ok {3}Chrome is connected/);
    assert.match(out, /ok {3}this profile may replace browser_exec/);
    assert.ok(fs.existsSync(path.join(hermes, 'config.yaml.before-pairtab')) || !fs.existsSync(path.join(hermes, 'config.yaml')));
    assert.ok(!fs.existsSync(path.join(hermes, 'profiles')), 'there is only the default profile');
    assert.doesNotMatch(config('default'), /^approvals:/m);
    panel = await openExtensionPage({ udd }, 'ui/panel.html');
    await waitFor(() => has('#gate button[data-action="accept"], #gate [data-answer="accept"], #gate .btn.solid'), { message: 'the notice' });
    assert.match(await text('#gate'), /Commands follow your Hermes settings/);
    await js(`chrome.runtime.sendMessage({ type: 'hb-notice', action: 'accept' })`);
  }, { timeout: 900_000 });

  test('a one-shot run uses the visible browser', async () => {
    await js(`chrome.runtime.sendMessage({ type: 'hb-settings-save', settings: { sitePolicy: 'allow' } })`);
    const served = server.log.length;
    await hermesRun('chat', '-q', `OPEN ${server.url('/index.html')}`);
    assert.ok(server.log.slice(served).some(r => r.path === '/index.html'), 'the page was opened in the test browser');
    await js(`chrome.runtime.sendMessage({ type: 'hb-settings-save', settings: { sitePolicy: 'ask' } })`);
  }, { timeout: 420_000 });

  test('chat on: one command, idempotent, keeps comments and other keys, never adds approvals', () => {
    const file = path.join(hermes, 'config.yaml');
    fs.appendFileSync(file, '# my own note\nmy_own_key: 7\n');
    const before = config('default');
    assert.doesNotMatch(before, /^approvals:/m);
    assert.match(chatOn('default'), /Side panel chat is on[\s\S]*approvals\.mode is smart/);
    const after = config('default');
    assert.match(after, /# my own note\nmy_own_key: 7/);
    assert.match(after, /pairtab:\n\s+enabled: true/);
    assert.doesNotMatch(after, /^approvals:/m);
    assert.equal(backups(hermes).length, 1);
    assert.equal(fs.readFileSync(path.join(hermes, 'backups', 'pairtab', backups(hermes)[0]), 'utf8'), before);
    assert.match(chatOn('default'), /on for profile default already/);
    assert.equal(config('default'), after);
    assert.equal(backups(hermes).length, 1);
  }, { timeout: 300_000 });

  test('the gateway and the panel: the default profile alone, on a new install', async () => {
    await js(`chrome.storage.local.get('settings')`);
    startGateway();
    await until(async () => (await agents()).includes('hermes'), 'the agent', 600_000);
    await until(async () => /Some commands run without asking \(approvals\.mode: smart\)/.test(await text('#msg-mode')), 'the approvals line');
    await trial('hermes');
  }, { timeout: 900_000 });

  test('a second profile: the README line without questions, no multiplex setting by hand', async () => {
    await stopGateway();
    hermesCli('profile', 'create', 'work');
    setupModel('work');
    const line = /`(sh install\.sh --yes [^`]*)`/.exec(fs.readFileSync(path.join(source, 'README.md'), 'utf8').replace(/\n/g, ' '))?.[1];
    assert.match(line ?? '', /--profiles default,work --chat --allow-tool-override$/);
    assert.match(sh(line), /Done\./);
    assert.doesNotMatch(config('default') + config('work'), /multiplex_profiles: *false|standalone|^approvals:/m);
    const out = sh('hermes -p work pairtab doctor');
    assert.match(out, /ok {3}this profile may replace browser_exec/);
    startGateway();
    await until(async () => (await agents()).sort().join() === 'hermes,work', 'both agents', 600_000);
    await choose('work');
    await trial('work');
    await choose('hermes');
    await fresh('hermes');
    await say('still here');
    await until(async () => /MOCK-ECHO[\s\S]*still here/.test(await log()), 'the default agent');
  }, { timeout: 900_000 });

  test('settings without editing YAML, and chat off', () => {
    const uploads = path.join(home, 'HermesUploads');
    fs.mkdirSync(uploads);
    // Without a terminal these two are refused; in one, they ask.
    const typed = (...args) => sh(`hermes -p work pairtab set ${args.join(' ')}`, work, { tty: true });
    const untouched = config('work');
    for (const args of [['upload_dirs', `'${uploads}'`], ['agent_name', 'helper']])
      assert.throws(() => hermesCli('-p', 'work', 'pairtab', 'set', ...args), /typed in a terminal/);
    assert.equal(config('work'), untouched);
    fs.mkdirSync(path.join(home, '.ssh'));
    for (const hidden of ['.ssh', '.hermes'])
      assert.throws(() => typed('upload_dirs', `'${path.join(home, hidden)}'`), /hidden or belongs to Hermes/);
    assert.match(typed('upload_dirs', `'${uploads}'`), /Type yes to go on/);
    typed('agent_name', 'helper');
    hermesCli('-p', 'work', 'pairtab', 'set', 'vision', 'off');
    assert.match(config('work'), new RegExp(`upload_dirs:\\s+- ${fs.realpathSync(uploads)}`));
    assert.match(config('work'), /agent_name: helper/);
    assert.match(config('work'), /vision: ["']off["']/);
    for (const bad of [['set', 'upload_dirs', '"$HOME"'], ['set', 'vision', 'maybe'], ['set', 'approvals', 'off'], ['chat', 'yes']])
      assert.throws(() => hermesCli('-p', 'work', 'pairtab', ...bad));
    typed('agent_name');
    assert.doesNotMatch(config('work'), /agent_name/);
    assert.match(hermesCli('-p', 'work', 'pairtab', 'chat', 'off'), /is off for profile work\./);
    assert.match(hermesCli('-p', 'work', 'pairtab', 'chat', 'off'), /already/);
    assert.match(hermesCli('-p', 'work', 'pairtab', 'chat', 'status'), /: off[\s\S]*approvals\.mode: smart/);
    assert.match(hermesCli('-p', 'default', 'pairtab', 'chat', 'status'), /: on/);
    assert.doesNotMatch(config('default') + config('work'), /^approvals:/m);
  }, { timeout: 600_000 });

  test('update and uninstall, each one command', async () => {
    await stopGateway();
    const update = readmeBlock('Update, roll back, remove', /install\.sh update/).split('\n')[0].replace(/ +#.*$/, '');
    assert.match(sh(`${update} --yes`), /git pull --ff-only[\s\S]*Done\./);
    const remove = readmeBlock('Update, roll back, remove', /install\.sh uninstall/).split('\n')[0].replace(/ +#.*$/, '');
    sh(`${remove} --yes`);
    for (const profile of [hermes, path.join(hermes, 'profiles', 'work')])
      assert.ok(!fs.existsSync(path.join(profile, 'plugins', 'pairtab')));
    assert.ok(!fs.existsSync(path.join(browserHome, 'host')) && !fs.existsSync(path.join(manifests, 'dev.pairtab.host.json')));
    assert.doesNotMatch(config('default') + config('work'), /^approvals:/m);
  }, { timeout: 600_000 });
});
