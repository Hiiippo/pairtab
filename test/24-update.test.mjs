// An update reaches Chrome without a click: the installer asks the extension to reload itself, which
// it does only while no agent is connected. The browser loads a private copy, changed on disk here.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { connect, root, startBrowser, startServer, textOf, waitFor } from './harness.mjs';

const python = process.env.HB_TEST_PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3');
// .testrun is not there on a fresh checkout.
const scratch = process.env.HB_TEST_TMP || path.join(root, '.testrun');
fs.mkdirSync(scratch, { recursive: true });
const copy = fs.mkdtempSync(path.join(scratch, 'ext-'));
let browser, server;

/** The installer's own function, as install.py calls it. "" means it will reload. */
function reload() {
  const code = `import sys; sys.path.insert(0, sys.argv[1]); import installer; print(installer.reload_extension())`;
  return new Promise((resolve, reject) => {
    const child = spawn(python, ['-c', code, path.join(root, 'plugin', 'pairtab')],
      { env: { ...process.env, PAIRTAB_HOME: browser.base, PYTHONDONTWRITEBYTECODE: '1' } });
    let out = '', err = '';
    child.stdout.on('data', d => out += d);
    child.stderr.on('data', d => err += d);
    child.on('exit', status => status ? reject(new Error(err)) : resolve(out.trim()));
  });
}

const running = () => fs.readdirSync(browser.sockDir).filter(f => f.endsWith('.json'))
  .filter(f => { try { process.kill(Number(f.slice(0, -5)), 0); return true; } catch { return false; } })
  .map(f => JSON.parse(fs.readFileSync(path.join(browser.sockDir, f), 'utf8')).browser?.extensionVersion);

before(async () => {
  fs.cpSync(path.join(root, 'dist', 'extension-test'), copy, { recursive: true });
  server = await startServer();
  browser = await startBrowser({ name: 'update', extension: copy, loadUnpacked: true });
});

after(async () => {
  await browser?.close();
  await server?.close();
  fs.rmSync(copy, { recursive: true, force: true });
});

describe('update without a click', () => {
  test('refused while an agent is connected, done once none is; the agent keeps its tab', async () => {
    const agent = await connect(browser, { name: 'alpha', id: 'update:alpha', persistent: true, resume: true });
    await agent.call('navigate', { url: server.url('/index.html') });
    const manifest = path.join(copy, 'manifest.json');
    const content = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    fs.writeFileSync(manifest, JSON.stringify({ ...content, version: '99.0.0' }));

    assert.match(await reload(), /at work or waiting/);
    assert.equal(textOf(await agent.call('tabs_list')).includes('/index.html'), true);
    assert.ok(!running().includes('99.0.0'));

    agent.close();
    await waitFor(async () => await reload() === '', { message: 'the reload to be accepted' });
    await waitFor(() => running().includes('99.0.0'), { message: 'the new files to run', timeout: 30_000 });

    const again = await connect(browser, { name: 'alpha', id: 'update:alpha', persistent: true, resume: true });
    assert.match(await again.text('tabs_list'), /index\.html/);
    again.close();
  });
});
