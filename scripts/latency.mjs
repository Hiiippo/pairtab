// Latency of actions on a visible and a hidden agent tab. Not part of the test run.
//   HB_TEST_CHROMIUM=... node scripts/latency.mjs [rounds]
//   HB_FLAGS="--disable-renderer-backgrounding" adds browser flags, to compare.
import os from 'node:os';
import { connect, refOf, startBrowser, startServer } from '../test/harness.mjs';

const rounds = Number(process.argv[2] ?? 20);
const server = await startServer();
const browser = await startBrowser({ name: 'latency', extraArgs: (process.env.HB_FLAGS ?? '').split(' ').filter(Boolean) });
const a = await connect(browser, { name: 'latency' });
const admin = await connect(browser, { name: 'admin' });
await a.call('navigate', { url: server.url('/keys.html') });
const ref = refOf(await a.text('outline_page', { filter: 'interactive' }), /textbox "Type here"/);
const own = (await a.call('tabs_list', {})).structured.currentTabId;
const other = (await admin.debug('open-user-tab', { url: 'about:blank', active: true })).structured.tabId;

const actions = {
  hover: ['pointer', { action: 'hover', ref }],
  drag: ['pointer', { action: 'left_click_drag', start_coordinate: [300, 300], coordinate: [340, 340] }],
  read: ['page_text', {}],
  click: ['pointer', { action: 'left_click', ref }],
  'type 20': ['pointer', { action: 'type', text: 'abcdefghij0123456789' }],
  screenshot: ['pointer', { action: 'screenshot' }],
};

console.log(`load average ${os.loadavg().map(n => n.toFixed(0)).join(' ')}, ${os.cpus().length} cores; median / max ms`);
for (const [where, tabId] of [['visible', own], ['hidden', other]]) {
  await admin.debug('activate', { tabId });
  for (const [name, [tool, args]] of Object.entries(actions)) {
    const times = [];
    for (let i = 0; i < (name === 'screenshot' ? Math.ceil(rounds / 4) : rounds); i++) {
      const t = performance.now();
      await a.call(tool, args);
      times.push(performance.now() - t);
    }
    times.sort((x, y) => x - y);
    console.log(`${where.padEnd(8)} ${name.padEnd(11)} ${times[times.length >> 1].toFixed(0).padStart(6)} / ${times.at(-1).toFixed(0)}`);
  }
}
a.close();
admin.close();
await browser.close();
await server.close();
