// Moving from the old install folder: the owner presses "Load unpacked" on the new folder, without
// removing the old extension. The key in the manifest keeps the ID, so Chrome replaces the old one
// and keeps what it stored (site rules, the accepted notice). Also when Chrome restarted in between
// and found the old folder gone.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { openExtensionPage } from './extension-page.mjs';
import { root, startBrowser, waitFor } from './harness.mjs';

const scratch = process.env.HB_TEST_TMP || path.join(root, '.testrun');
fs.mkdirSync(scratch, { recursive: true });
const made = [];

/** A private copy of the built extension, under the given name. */
function copyOfExtension(name) {
  const dir = fs.mkdtempSync(path.join(scratch, 'ren-'));
  made.push(dir);
  fs.cpSync(path.join(root, 'dist', 'extension-test'), dir, { recursive: true });
  const manifest = path.join(dir, 'manifest.json');
  fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifest, 'utf8')), name }));
  return dir;
}

after(() => {
  for (const dir of made)
    fs.rmSync(dir, { recursive: true, force: true });
});

async function stored(browser) {
  const page = await openExtensionPage(browser, 'ui/settings.html');
  await waitFor(() => page.evaluate('!!chrome.storage'), { message: 'the settings page' });
  const value = await page.evaluate(`chrome.storage.local.get(['settings', 'notice']).then(s => ({ ...s, name: chrome.runtime.getManifest().name }))`);
  page.close();
  return value;
}

for (const restarted of [false, true]) {
  describe(`replaced by loading the new folder${restarted ? ', after a restart without the old one' : ''}`, () => {
    test('one extension, the same ID, settings and the accepted notice kept', async () => {
      const before = copyOfExtension('The old name');
      const next = copyOfExtension('PairTab for Hermes');
      const browser = await startBrowser({ name: 'rename', extension: before, loadUnpacked: true, extraArgs: ['--remote-debugging-port=0'] });
      try {
        const page = await openExtensionPage(browser, 'ui/settings.html');
        await waitFor(() => page.evaluate('!!chrome.storage'), { message: 'the settings page' });
        await page.evaluate(`chrome.runtime.sendMessage({ type: 'hb-settings-save', settings: { sitePolicy: 'ask', siteRules: [{ pattern: 'bank.example', action: 'block' }] } })`);
        page.close();
        const was = await waitFor(async () => {
          const value = await stored(browser);
          return value.settings?.siteRules?.length && value;
        }, { message: 'the settings to be saved' });
        assert.ok(was.notice.accepted, 'the notice was accepted');

        fs.renameSync(before, `${before}.gone`);
        made.push(`${before}.gone`);
        if (restarted)
          await browser.restart({ connected: false });
        await browser.loadUnpacked(next);
        await browser.socket();

        const now = await stored(browser);
        assert.equal(now.name, 'PairTab for Hermes');
        assert.deepEqual(now.settings, was.settings);
        assert.deepEqual(now.notice, was.notice);
      } finally {
        await browser.close();
      }
    });
  });
}
