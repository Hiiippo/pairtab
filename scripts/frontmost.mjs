// Headed check on macOS: agents at work never make the test Chrome the frontmost app. Run by hand;
// a test browser window appears. It reads which app is in front and never changes it.
//   HB_TEST_CHROMIUM=... node scripts/frontmost.mjs
import { spawnSync } from 'node:child_process';
import { connect, refOf, sleep, startBrowser, startServer } from '../test/harness.mjs';

const lsappinfo = (...args) => spawnSync('lsappinfo', args, { encoding: 'utf8' }).stdout.trim();
const front = () => {
  const info = lsappinfo('info', lsappinfo('front'));
  const pid = Number(/\bpid = (\d+)/.exec(info)?.[1]);
  if (!pid)
    throw new Error(`Cannot read which app is in front:\n${info}`);
  return { pid, name: /^"([^"]*)"/.exec(info)?.[1] };
};

const server = await startServer();
process.env.HB_TEST_BACKGROUND = '1';
const browser = await startBrowser({ name: 'front', headless: false });
let status = 0;
try {
  const admin = await connect(browser, { name: 'admin' });
  // placement is given so that the harness does not choose for headed runs.
  const a = await connect(browser, { name: 'front', placement: 'tab' });
  await sleep(3000);
  const start = front();
  console.log(`test Chrome pid ${browser.proc.pid}; in front before the agent acts: ${start.name} (${start.pid})`);
  const seen = new Map();
  const timer = setInterval(() => { const f = front(); seen.set(`${f.name} (${f.pid})`, f.pid); }, 100);
  const step = async (name, run) => {
    await run();
    await sleep(700);
    console.log(`${name.padEnd(12)} in front: ${front().name}`);
  };
  const ref = async label => refOf(await a.text('outline_page', { filter: 'interactive' }), label);
  await step('open', () => a.call('navigate', { url: server.url('/nofocus.html') }));
  await step('popup', async () => a.call('pointer', { action: 'left_click', ref: await ref(/Window open/) }));
  await step('screenshot', () => a.call('pointer', { action: 'screenshot' }));
  await step('approval', async () => {
    await a.call('navigate', { url: server.url('/risky.html') });
    const click = a.raw('pointer', { action: 'left_click', ref: await ref(/button "Buy now"/) });
    await sleep(2000);
    await admin.debug('answer', { answer: 'deny' });
    await click;
  });
  await step('sign-in', async () => {
    await a.call('navigate', { url: server.url('/signin.html') });
    await a.call('sign_in', { seconds: 2 });
    await admin.debug('release-holds', { answer: 'skip' });
  });
  const own = await connect(browser, { name: 'windowed', placement: 'window' });
  await step('new window', () => own.call('navigate', { url: server.url('/index.html') }));
  clearInterval(timer);
  console.log(`apps seen in front: ${[...seen.keys()].join(', ')}`);
  if (start.pid === browser.proc.pid) {
    console.log('INCONCLUSIVE: the test Chrome was already in front when it started.');
    status = 2;
  } else if ([...seen.values()].includes(browser.proc.pid)) {
    console.log('FAIL: the test Chrome came to the front.');
    status = 1;
  } else {
    console.log('PASS: the test Chrome never came to the front.');
  }
} finally {
  await browser.close();
  await server.close();
}
process.exit(status);
