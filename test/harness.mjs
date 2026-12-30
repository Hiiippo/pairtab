// Test harness: starts a throwaway headless Chromium with the built extension and a native host
// installed into its own user data dir, plus a local web server for fixtures. Nothing touches the
// user's real browser profile.

import { spawn, spawnSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hostScript = path.join(root, 'plugin', 'pairtab', 'host.py');
const extensionDir = path.join(root, 'dist', 'extension-test');
const fixtures = path.join(root, 'test', 'fixtures');
const NATIVE_HOST_NAME = 'dev.pairtab.host';
export const EXTENSION_ID = 'hjibnamchomcbjgbfgpbfniamfpdlgjn';

export function chromiumPath() {
  for (const p of [process.env.HB_TEST_CHROMIUM, '/usr/lib/chromium/chromium', '/usr/bin/chromium', '/usr/bin/google-chrome'].filter(Boolean)) {
    if (fs.existsSync(p))
      return p;
  }
  throw new Error('Chromium not found; set HB_TEST_CHROMIUM');
}

export const sleep = ms => new Promise(r => setTimeout(r, ms));

export async function waitFor(fn, { timeout = 15000, interval = 100, message = 'condition' } = {}) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last)
        return last;
    } catch (e) {
      last = e;
    }
    await sleep(interval);
  }
  throw new Error(`Timed out waiting for ${message}${last instanceof Error ? `: ${last.message}` : ''}`);
}

/** Static server for test/fixtures plus a few dynamic routes. */
export async function startServer() {
  const log = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    log.push({ method: req.method, path: url.pathname });
    if (url.pathname === '/api/echo') {
      let body = '';
      req.on('data', c => body += c);
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
        res.end(JSON.stringify({ method: req.method, query: Object.fromEntries(url.searchParams), body }));
      });
      return;
    }
    if (url.pathname === '/api/fail') {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('nope');
      return;
    }
    if (url.pathname === '/slow') {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<title>Slow</title><h1>Slow page</h1>');
      }, Number(url.searchParams.get('ms') ?? 1500));
      return;
    }
    if (url.pathname === '/redirect') {
      res.writeHead(302, { location: url.searchParams.get('to') ?? '/' });
      res.end();
      return;
    }
    if (url.pathname === '/upload' && req.method === 'POST') {
      let size = 0;
      req.on('data', c => size += c.length);
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<title>Uploaded</title><p id="size">${size}</p>`);
      });
      return;
    }
    let file = path.join(fixtures, decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname));
    if (!file.startsWith(fixtures) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404, { 'content-type': 'text/html' });
      res.end('<title>Not found</title>404');
      return;
    }
    const type = { '.html': 'text/html', '.js': 'text/javascript', '.png': 'image/png', '.css': 'text/css', '.json': 'application/json' }[path.extname(file)] ?? 'application/octet-stream';
    res.writeHead(200, { 'content-type': type + (type.startsWith('text') ? '; charset=utf-8' : '') });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return {
    port,
    log,
    /** Same server, two origins: 127.0.0.1 and localhost. */
    url: (p = '/') => `http://127.0.0.1:${port}${p}`,
    otherOrigin: (p = '/') => `http://localhost:${port}${p}`,
    close: () => new Promise(r => { server.closeAllConnections?.(); server.close(r); }),
  };
}

const windows = process.platform === 'win32';

/** Writes a launcher that runs the native host with `env`, as the installer's does. */
function hostLauncher(binDir, env) {
  if (windows) {
    const wrapper = path.join(binDir, 'native-host.bat');
    const sets = Object.entries(env).map(([k, v]) => `set "${k}=${v}"`).join('\r\n');
    fs.writeFileSync(wrapper, `@echo off\r\nsetlocal\r\n${sets}\r\n"${process.env.HB_TEST_PYTHON ?? 'python'}" -I "${hostScript}" %*\r\n`);
    return wrapper;
  }
  const wrapper = path.join(binDir, 'native-host');
  const exports = Object.entries(env).map(([k, v]) => `export ${k}='${String(v).replace(/'/g, `'\\''`)}'`).join('\n');
  fs.writeFileSync(wrapper, `#!/bin/sh\n${exports}\nexec /usr/bin/env python3 -I '${hostScript}' "$@"\n`, { mode: 0o755 });
  return wrapper;
}

/**
 * Windows finds native hosts only through the registry, which is this user's real one: on a CI
 * runner, never on someone's computer.
 */
function registerOnWindows(manifest) {
  if (!process.env.CI)
    throw new Error('On Windows these tests write the registry, so they run only with CI set (a throwaway machine).');
  for (const vendor of ['Google\\Chrome', 'Google\\Chrome for Testing', 'Chromium']) {
    const key = `HKCU\\Software\\${vendor}\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`;
    spawnSync('reg', ['add', key, '/ve', '/t', 'REG_SZ', '/d', manifest, '/f'], { stdio: 'ignore' });
  }
}

/** The browser and, where there are process groups, everything it started. */
export function killBrowser(pid, signal) {
  // Windows has no groups; Chrome's helpers end by themselves when the browser process does.
  process.kill(windows ? pid : -pid, signal);
}

/**
 * Windows: the host and its launcher run in their folder and end a moment after the browser, and
 * until then it cannot be removed. rmSync's own retries do not cover that: EBUSY from a folder inside
 * is thrown at once. A process that never ends still fails the test.
 */
async function removeFolder(folder, timeout = 15000) {
  const end = Date.now() + timeout;
  for (;;) {
    try {
      return fs.rmSync(folder, { recursive: true, force: true });
    } catch (error) {
      if (!['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(error.code) || Date.now() > end)
        throw error;
      await sleep(200);
    }
  }
}

/** A connected socket to a host, authenticated when it listens on a port (as the plugin does). */
async function dialHost(info, base) {
  const sock = await new Promise((resolve, reject) => {
    const s = info.socket ? net.createConnection(info.socket) : net.createConnection(info.port, '127.0.0.1');
    s.once('connect', () => resolve(s));
    s.once('error', reject);
  });
  if (info.socket)
    return sock;
  const key = fs.readFileSync(path.join(base, 'ipc.key'), 'utf8').trim();
  const proof = (role, nonce) => createHmac('sha256', key).update(`ipc-${role}:${info.port}:${nonce}`).digest('hex');
  const nonce = randomBytes(16).toString('hex');
  sock.write(JSON.stringify({ type: 'auth', nonce }) + '\n');
  const challenge = await new Promise((resolve, reject) => {
    let buffer = '';
    const read = data => {
      buffer += data;
      if (!buffer.includes('\n'))
        return;
      sock.off('data', read);
      resolve(JSON.parse(buffer));
    };
    sock.on('data', read);
    sock.once('close', () => reject(new Error('the host ended the handshake')));
  });
  if (challenge.proof !== proof('host', nonce))
    throw new Error('the host could not prove itself');
  sock.write(JSON.stringify({ type: 'auth_ok', proof: proof('client', challenge.nonce) }) + '\n');
  return sock;
}

/** The switch the owner turns on in chrome://extensions before "Load unpacked". */
async function developerModeOn(pipe) {
  const { targetId } = await pipe('Target.createTarget', { url: 'chrome://extensions' });
  const { sessionId } = await pipe('Target.attachToTarget', { targetId, flatten: true });
  await waitFor(async () => (await pipe('Runtime.evaluate', {
    expression: `chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }).then(() => true)`,
    awaitPromise: true, returnByValue: true,
  }, sessionId)).result.value === true, { message: 'developer mode' });
  await pipe('Target.closeTarget', { targetId });
}

/** A throwaway headless Chromium with the extension and the native host. */
export async function startBrowser({ name = 'test', headless = process.env.HB_TEST_HEADED !== '1', env = {}, extraExtensions = [], extraArgs = [], fresh = false, toolbar = false, extension = extensionDir, loadUnpacked = false, prefs = {} } = {}) {
  const base = fs.mkdtempSync(path.join(process.env.HB_TEST_TMP || os.tmpdir(), `hb-${name}-`));
  const udd = path.join(base, 'udd');
  const sockDir = path.join(base, 'run');
  const binDir = path.join(base, 'bin');
  fs.mkdirSync(path.join(udd, 'NativeMessagingHosts'), { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  // The owner's download folder, as their Chrome setting names it. Without it Chrome on macOS writes to
  // the real ~/Downloads, whatever HOME says.
  const downloads = path.join(base, 'downloads');
  fs.mkdirSync(downloads);
  fs.mkdirSync(path.join(udd, 'Default'));
  fs.writeFileSync(path.join(udd, 'Default', 'Preferences'), JSON.stringify({ download: { default_directory: downloads, prompt_for_download: false }, ...prefs }));
  // HB_TEST_IPC=tcp runs the Windows channel (loopback port and key) on any system.
  const hostEnv = { PAIRTAB_HOME: base, HB_TEST_MODE: '1', ...(process.env.HB_TEST_IPC ? { PAIRTAB_IPC: process.env.HB_TEST_IPC } : {}), ...env };
  const wrapper = hostLauncher(binDir, hostEnv);
  fs.writeFileSync(path.join(udd, 'NativeMessagingHosts', `${NATIVE_HOST_NAME}.json`), JSON.stringify({
    name: NATIVE_HOST_NAME, description: 'test', path: wrapper, type: 'stdio', allowed_origins: [`chrome-extension://${EXTENSION_ID}/`],
  }));
  if (windows)
    registerOnWindows(path.join(udd, 'NativeMessagingHosts', `${NATIVE_HOST_NAME}.json`));
  const args = [
    `--user-data-dir=${udd}`,
    // loadUnpacked: installed into the profile as the owner's "Load unpacked" does, not by flag.
    ...(loadUnpacked ? ['--enable-unsafe-extension-debugging', '--remote-debugging-pipe'] : [
      `--load-extension=${[extension, ...extraExtensions].join(',')}`,
      `--disable-extensions-except=${[extension, ...extraExtensions].join(',')}`]),
    '--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-background-networking',
    '--disable-component-update', '--disable-features=Translate,MediaRouter,OptimizationHints', '--password-store=basic',
    '--use-mock-keychain', '--window-size=1280,900', '--disable-gpu',
    ...extraArgs,
    // To click the toolbar button for real (Extensions.triggerAction is only given to a pipe).
    ...(toolbar ? ['--remote-debugging-pipe', '--enable-unsafe-extension-debugging'] : []),
  ];
  if (headless)
    args.push('--headless=new', '--screen-info={2560x1440}');
  else
    args.push('--class=hb-test');
  args.push('about:blank');
  const logFile = path.join(base, 'chromium.log');
  const out = fs.openSync(logFile, 'a');
  let proc;
  let exited = false;
  /** The DevTools pipe of this browser, for the toolbar click. */
  let pipe;
  const pipeTo = child => {
    let buffer = '', seq = 0;
    const waiting = new Map();
    child.stdio[4].on('data', data => {
      buffer += data;
      const parts = buffer.split('\0');
      buffer = parts.pop();
      for (const part of parts) {
        const message = JSON.parse(part);
        waiting.get(message.id)?.(message);
        waiting.delete(message.id);
      }
    });
    child.stdio[3].on('error', () => {});
    return (method, params = {}, sessionId) => new Promise((resolve, reject) => {
      const id = ++seq;
      waiting.set(id, m => m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result));
      child.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
  };
  const launch = argv => {
    exited = false;
    const piped = toolbar || loadUnpacked;
    const stdio = ['ignore', out, out, ...(piped ? ['pipe', 'pipe'] : [])];
    const child = spawn(chromiumPath(), argv, { stdio, detached: !windows, env: { ...process.env, ...hostEnv } });
    child.on('exit', () => { if (child === proc) exited = true; });
    if (piped)
      pipe = pipeTo(child);
    return child;
  };
  if (!headless && process.env.HB_TEST_BACKGROUND === '1' && process.platform === 'darwin') {
    // Headed, started without coming to the front, so that "it never came to the front" means something.
    const app = chromiumPath().replace(/\/Contents\/MacOS\/[^/]+$/, '');
    spawn('open', ['-g', '-n', '-a', app, '--stdout', logFile, '--stderr', logFile, '--args', ...args], { stdio: 'ignore' });
    const pid = await waitFor(() => Number(spawnSync('pgrep', ['-f', '-o', '--', `--user-data-dir=${udd}`], { encoding: 'utf8' }).stdout.trim()) || undefined,
      { timeout: 15000, message: 'the headed Chromium to start' });
    proc = { pid, external: true };
    const poll = setInterval(() => { try { process.kill(pid, 0); } catch { exited = true; clearInterval(poll); } }, 300);
    poll.unref();
  } else if (!headless && process.env.HB_TEST_HYPRLAND === '1') {
    // Headed, on a hidden Hyprland special workspace, so the test window does not take the screen.
    for (const [k, v] of Object.entries(hostEnv))
      fs.appendFileSync(logFile, `env ${k}=${v}\n`);
    const launcher = path.join(base, 'bin', 'chromium-launch');
    const envExports = Object.entries(hostEnv).map(([k, v]) => `export ${k}='${String(v).replace(/'/g, `'\\''`)}'`).join('\n');
    fs.writeFileSync(launcher, `#!/bin/sh\n${envExports}\nexec '${chromiumPath()}' ${args.map(a => `'${a}'`).join(' ')} >> '${logFile}' 2>&1\n`, { mode: 0o755 });
    spawn('hyprctl', ['dispatch', `hl.dsp.exec_cmd(${JSON.stringify(launcher)}, { workspace = "special:hbtest silent" })`], { stdio: 'ignore' });
    const pid = await waitFor(() => {
      const r = spawnSync('pgrep', ['-f', '-o', '--', `--user-data-dir=${udd}`], { encoding: 'utf8' });
      return Number(r.stdout.trim()) || undefined;
    }, { timeout: 15000, message: 'the headed Chromium to start' });
    proc = { pid, external: true };
    const poll = setInterval(() => { try { process.kill(pid, 0); } catch { exited = true; clearInterval(poll); } }, 300);
    poll.unref();
  } else {
    proc = launch(args);
  }
  const browser = {
    base, udd, sockDir, downloads, env: hostEnv, logFile,
    get proc() { return proc; },
    /** Runs an expression in the extension's service worker. Needs `toolbar` (the DevTools pipe). */
    async inWorker(expression) {
      const target = await waitFor(async () => (await pipe('Target.getTargets', { filter: [{}] })).targetInfos
        .find(t => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${EXTENSION_ID}/`)), { message: 'the service worker' });
      const { sessionId } = await pipe('Target.attachToTarget', { targetId: target.targetId, flatten: true });
      const r = await pipe('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
      await pipe('Target.detachFromTarget', { sessionId });
      if (r.exceptionDetails)
        throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    },
    /** "Load unpacked" again, on a browser started with `loadUnpacked`. */
    async loadUnpacked(folder) {
      await pipe('Extensions.loadUnpacked', { path: folder });
    },
    /** The owner's click on the toolbar button, on the tab showing exactly `url`. */
    async clickToolbar(url) {
      const target = await waitFor(async () => (await pipe('Target.getTargets', { filter: [{}] })).targetInfos.find(t => t.type === 'tab' && t.url === url), { message: `the tab ${url}` });
      await pipe('Extensions.triggerAction', { id: EXTENSION_ID, targetId: target.targetId });
    },
    /**
     * Quits Chrome as its owner would and starts it again on the same profile, restoring the session
     * ("Continue where you left off"). Needs --remote-debugging-port=0. `crash` kills it instead.
     */
    async restart({ crash = false, connected = true } = {}) {
      const portFile = path.join(udd, 'DevToolsActivePort');
      if (crash) {
        killBrowser(proc.pid, 'SIGKILL');
      } else {
        const [port, endpoint] = fs.readFileSync(portFile, 'utf8').trim().split('\n');
        const socket = new WebSocket(`ws://127.0.0.1:${port}${endpoint}`);
        await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
        socket.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
      }
      await waitFor(() => exited, { message: 'Chromium to quit' });
      fs.rmSync(portFile, { force: true });
      proc = launch([...args.filter(a => a !== 'about:blank'), '--restore-last-session']);
      await waitFor(() => fs.existsSync(portFile), { message: 'Chromium to start again' });
      if (connected)
        await browser.socket();
    },
    async socket() {
      return await waitFor(() => {
        if (exited)
          throw new Error(`Chromium exited; see ${logFile}`);
        if (!fs.existsSync(sockDir))
          return undefined;
        const info = fs.readdirSync(sockDir).filter(f => f.endsWith('.json'))
          // A host that was killed leaves its file behind.
          .filter(f => { try { process.kill(Number(f.slice(0, -5)), 0); return true; } catch { return false; } })
          .map(f => JSON.parse(fs.readFileSync(path.join(sockDir, f), 'utf8')));
        return info.find(i => i.browser);
      }, { timeout: 30000, message: 'the extension to connect to the native host' });
    },
    /** A new authenticated connection to the newest live host. */
    async dial() {
      // Retried: a killed host leaves its files behind until the next one tidies up.
      return await waitFor(async () => await dialHost(await browser.socket(), base), { message: 'the host socket' });
    },
    async close() {
      if (!exited) {
        const stop = signal => { try { proc.external ? process.kill(proc.pid, signal) : killBrowser(proc.pid, signal); } catch {} };
        stop('SIGTERM');
        await waitFor(() => exited, { timeout: 5000 }).catch(() => stop('SIGKILL'));
      }
      if (!process.env.HB_KEEP_TMP)
        await removeFolder(base);
    },
  };
  try {
    if (loadUnpacked) {
      await developerModeOn(pipe);
      await pipe('Extensions.loadUnpacked', { path: extension });
    }
    await browser.socket();
    // Unless the test is about them: the notice is accepted and new sites are not asked about.
    if (!fresh) {
      const setup = await connect(browser, { name: 'setup' });
      await setup.debug('notice', { accept: true }).catch(() => {});
      await setup.debug('settings', { settings: { sitePolicy: 'allow' } });
      await setup.call('_session_end');
      setup.close();
    }
  } catch (e) {
    const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').slice(-3000) : '';
    await browser.close();
    throw new Error(`${e.message}\n${log}`);
  }
  return browser;
}

let counter = 0;

/** A direct socket client speaking the host protocol, as the plugin does. */
export async function connect(browser, { name = 'test', id, persistent = false, resume = false, placement, color, closeTabsOnEnd, conversation } = {}) {
  const sock = await browser.dial();
  const pending = new Map();
  const events = [];
  let seq = 0;
  const rl = readline.createInterface({ input: sock });
  // Windows resets the connection where the others close it, when a test ends the host or the
  // browser. Without these the reset fails whatever test is running.
  sock.on('error', () => {});
  rl.on('error', () => {});
  rl.on('line', line => {
    const msg = JSON.parse(line);
    if (msg.type === 'event') {
      events.push(msg);
      return;
    }
    const p = pending.get(msg.id);
    if (p) {
      pending.delete(msg.id);
      p(msg);
    }
  });
  const request = (msg, timeout = 60000) => new Promise((resolve, reject) => {
    const reqId = ++seq;
    const timer = setTimeout(() => { pending.delete(reqId); reject(new Error(`timeout: ${JSON.stringify(msg).slice(0, 200)}`)); }, timeout);
    pending.set(reqId, m => { clearTimeout(timer); resolve(m); });
    sock.write(JSON.stringify({ ...msg, id: reqId }) + '\n');
  });
  // Headed runs keep agent tabs in the test window, so no new window opens on the user's workspace.
  if (!placement && process.env.HB_TEST_HEADED === '1')
    placement = 'tab';
  const spec = { id: id ?? `test:${name}:${process.pid}-${++counter}`, name, persistent, resume, placement, color, closeTabsOnEnd, conversation };
  const hello = await request({ type: 'hello', client: { name: 'test', kind: 'test', version: '0', pid: process.pid, agent: 'test' }, session: spec });
  if (hello.type !== 'hello')
    throw new Error(`hello failed: ${JSON.stringify(hello)}`);
  const client = {
    spec, hello, events,
    /** Context sent with every call: task, attended, step. */
    ctx: {},
    async raw(tool, args = {}, timeout) {
      const reply = await request({ type: 'call', tool, args, ctx: client.ctx }, timeout);
      if (reply.type === 'error')
        return { content: [{ type: 'text', text: reply.error }], isError: true };
      return reply.result;
    },
    /** Calls a tool and throws if it failed. */
    async call(tool, args = {}, timeout) {
      const r = await client.raw(tool, args, timeout);
      if (r.isError)
        throw new Error(`${tool} failed: ${textOf(r)}`);
      return r;
    },
    async text(tool, args, timeout) {
      return textOf(await client.call(tool, args, timeout));
    },
    debug(op, args = {}) {
      return client.call('_debug', { op, ...args });
    },
    close() {
      rl.close();
      sock.destroy();
    },
  };
  return client;
}

export function textOf(result) {
  return result.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
}

export function images(result) {
  return result.content.filter(c => c.type === 'image');
}

/** Finds the ref of the first snapshot line matching a regex. */
export function refOf(snapshot, pattern) {
  for (const line of snapshot.split('\n')) {
    if (pattern.test(line)) {
      const m = /\[(ref_[\w]+)\]/.exec(line);
      if (m)
        return m[1];
    }
  }
  throw new Error(`No line matching ${pattern} in:\n${snapshot.slice(0, 3000)}`);
}

