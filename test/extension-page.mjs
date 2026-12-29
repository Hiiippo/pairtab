// Drives one of the extension's own pages in the throwaway test browser through CDP, the way a
// person would use it. Needs --remote-debugging-port=0 on that browser.

import fs from 'node:fs';
import path from 'node:path';
import { EXTENSION_ID, waitFor } from './harness.mjs';

export async function openExtensionPage(browser, page, { width = 380, height = 800, existing } = {}) {
  const [port, endpoint] = fs.readFileSync(path.join(browser.udd, 'DevToolsActivePort'), 'utf8').trim().split('\n');
  const socket = new WebSocket(`ws://127.0.0.1:${port}${endpoint}`);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  const pending = new Map();
  let seq = 0;
  const events = new Map();
  socket.onmessage = event => {
    const message = JSON.parse(event.data);
    if (message.method)
      events.get(message.sessionId)?.(message);
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, m => m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result));
    socket.send(JSON.stringify({ id, method, params, sessionId }));
  });
  // `existing`: the address of one that is already open, such as the real side panel.
  const { targetId } = existing
    ? await waitFor(async () => (await send('Target.getTargets')).targetInfos.find(t => t.type === 'page' && t.url === existing), { message: `the page ${existing}` })
    : await send('Target.createTarget', { url: `chrome-extension://${EXTENSION_ID}/${page}`, newWindow: true, width, height, background: true });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const evaluate = async expression => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
    if (r.exceptionDetails)
      throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  await waitFor(() => evaluate('document.readyState === "complete" && !!globalThis.chrome?.runtime?.id'), { message: `${page} to load` });
  return {
    evaluate,
    resize: (width, tall = height) => send('Emulation.setDeviceMetricsOverride', { width, height: tall, deviceScaleFactor: 1, mobile: false }, sessionId),
    screenshot: async () => Buffer.from((await send('Page.captureScreenshot', {}, sessionId)).data, 'base64'),
    click: selector => waitFor(() => evaluate(`(() => { const b = document.querySelector(${JSON.stringify(selector)}); b?.click(); return !!b; })()`), { message: selector }),
    /** A real key press in this page. */
    async press(key, code = key, keyCode = 0) {
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: keyCode }, sessionId);
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode }, sessionId);
    },
    /** Evaluates in another open tab whose address matches, as that page's own script would. */
    async inTab(urlPattern, expression) {
      const target = await waitFor(async () => (await send('Target.getTargets')).targetInfos.find(t => t.type === 'page' && urlPattern.test(t.url) && t.targetId !== targetId), { message: `a tab matching ${urlPattern}` });
      const attached = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
      await waitFor(async () => (await send('Runtime.evaluate', { expression: '!!globalThis.chrome?.runtime?.id', returnByValue: true }, attached.sessionId)).result.value, { message: 'the page to load' });
      const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, attached.sessionId);
      await send('Target.detachFromTarget', { sessionId: attached.sessionId });
      return r.result.value;
    },
    /** Evaluates in a web page's tab as the owner clicking in it would (a user gesture). */
    async gesture(urlPattern, expression) {
      const target = await waitFor(async () => (await send('Target.getTargets')).targetInfos.find(t => t.type === 'page' && urlPattern.test(t.url)), { message: `a tab matching ${urlPattern}` });
      const attached = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
      const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true }, attached.sessionId);
      await send('Target.detachFromTarget', { sessionId: attached.sessionId });
      return r.result.value;
    },
    /** Evaluates inside the extension's service worker. */
    async inWorker(expression) {
      const { targetInfos } = await send('Target.getTargets');
      const worker = targetInfos.find(t => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${EXTENSION_ID}/`));
      const attached = await send('Target.attachToTarget', { targetId: worker.targetId, flatten: true });
      const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, attached.sessionId);
      await send('Target.detachFromTarget', { sessionId: attached.sessionId });
      if (r.exceptionDetails)
        throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    },
    /** The whole DOM of a web page's tab, closed shadow roots included, as JSON. */
    async pageHtml(urlPattern) {
      const { targetInfos } = await send('Target.getTargets');
      const target = targetInfos.find(t => t.type === 'page' && urlPattern.test(t.url));
      const attached = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
      const { root } = await send('DOM.getDocument', { depth: -1, pierce: true }, attached.sessionId);
      await send('Target.detachFromTarget', { sessionId: attached.sessionId });
      return JSON.stringify(root);
    },
    /** A real mouse click on an element of this page, which the page sees as the person's own. */
    async tap(selector) {
      const at = await waitFor(() => evaluate(`(() => { const n = document.querySelector(${JSON.stringify(selector)}); if (!n) return; n.scrollIntoView({ block: 'nearest' }); const r = n.getBoundingClientRect(); return r.width ? [r.x + r.width / 2, r.y + r.height / 2] : undefined; })()`), { message: selector });
      for (const type of ['mousePressed', 'mouseReleased'])
        await send('Input.dispatchMouseEvent', { type, x: at[0], y: at[1], button: 'left', clickCount: 1 }, sessionId);
    },
    dark: on => send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: on ? 'dark' : 'light' }] }, sessionId),
    /** Evaluates as our content script in a web tab, the most a hostile page could ever reach. */
    async inContentScript(urlPattern, expression) {
      const { targetInfos } = await send('Target.getTargets');
      const target = targetInfos.find(t => t.type === 'page' && urlPattern.test(t.url));
      const attached = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
      const contexts = [];
      events.set(attached.sessionId, m => m.method === 'Runtime.executionContextCreated' && contexts.push(m.params.context));
      try {
        await send('Runtime.enable', {}, attached.sessionId);
        const context = await waitFor(() => contexts.find(c => c.origin === `chrome-extension://${EXTENSION_ID}`), { message: 'the content script' });
        const r = await send('Runtime.evaluate', { expression, contextId: context.id, returnByValue: true, awaitPromise: true }, attached.sessionId);
        if (r.exceptionDetails)
          throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
        return r.result.value;
      } finally {
        events.delete(attached.sessionId);
        await send('Target.detachFromTarget', { sessionId: attached.sessionId });
      }
    },
    close: () => { socket.close(); },
  };
}
