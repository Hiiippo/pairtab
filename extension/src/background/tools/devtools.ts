import { debuggerFor, existingDebugger, formatRemoteObject, type TabDebugger } from '../cdp';
import { assertNoBlockedFrame, recordHidden } from '../framerules';
import { pageHasSensitiveField } from '../guard';
import { beforeInput } from '../newtabs';
import { blockedBy, unapproved } from '../policy';
import { testHooks } from '../screenshots';
import { getSettings, isDevHost } from '../settings';
import { holdError, holdOn } from '../signin';
import { capLines, hostnameOf, redactText, redactUrl, sleep, text, ToolError } from '../util';
import { dialogWords, useTab, type Ctx, type ToolFn } from './common';

/** True only in the test build. */
declare const __HB_TEST__: boolean;

const SERIALIZE = `function () {
  const seen = new WeakSet();
  const MAX_KEYS = 100, MAX_ITEMS = 100, MAX_DEPTH = 5;
  const node = (n) => {
    if (n.nodeType === Node.TEXT_NODE) return '#text ' + JSON.stringify((n.textContent || '').slice(0, 200));
    if (n.nodeType === Node.DOCUMENT_NODE) return '#document ' + (n.URL || '');
    if (n.nodeType !== Node.ELEMENT_NODE) return n.nodeName;
    const html = n.outerHTML || '';
    return html.length > 400 ? html.slice(0, 400) + '…' : html;
  };
  const conv = (v, depth) => {
    if (v === undefined) return '[undefined]';
    if (v === null || typeof v === 'number' || typeof v === 'boolean' || typeof v === 'string') return v;
    if (typeof v === 'bigint') return v.toString() + 'n';
    if (typeof v === 'symbol') return v.toString();
    if (typeof v === 'function') return '[Function ' + (v.name || 'anonymous') + ']';
    if (typeof Node !== 'undefined' && v instanceof Node) return node(v);
    if (v instanceof Error) return v.name + ': ' + v.message;
    if (v instanceof Date) return v.toISOString();
    if (v instanceof RegExp) return v.toString();
    if (v === window) return '[Window ' + location.href + ']';
    if (seen.has(v)) return '[Circular]';
    if (depth > MAX_DEPTH) return Array.isArray(v) ? '[Array(' + v.length + ')]' : '[Object]';
    seen.add(v);
    if (v instanceof Map) return { '[Map]': Array.from(v.entries()).slice(0, MAX_ITEMS).map(([k, x]) => [conv(k, depth + 1), conv(x, depth + 1)]) };
    if (v instanceof Set) return { '[Set]': Array.from(v).slice(0, MAX_ITEMS).map(x => conv(x, depth + 1)) };
    if (Array.isArray(v) || (typeof NodeList !== 'undefined' && (v instanceof NodeList || v instanceof HTMLCollection)) || ArrayBuffer.isView(v)) {
      const arr = Array.from(v).slice(0, MAX_ITEMS).map(x => conv(x, depth + 1));
      if (v.length > MAX_ITEMS) arr.push('… ' + (v.length - MAX_ITEMS) + ' more');
      return arr;
    }
    const out = {};
    const keys = Object.keys(v);
    for (const k of keys.slice(0, MAX_KEYS)) {
      try { out[k] = conv(v[k], depth + 1); } catch (e) { out[k] = '[Error reading]'; }
    }
    if (keys.length > MAX_KEYS) out['…'] = (keys.length - MAX_KEYS) + ' more keys';
    return out;
  };
  const value = conv(this, 0);
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}`;

/** The tab's current document, if scripts may run in it: its context's id, which only it has. */
async function checkedDocument(ctx: Ctx, d: TabDebugger, devSites: string[]): Promise<string> {
  await d.ensureAttached();
  for (let attempt = 0; attempt < 20; attempt++) {
    const { frameTree } = await d.send('Page.getFrameTree');
    const context = d.pageContexts.get(frameTree.frame.id);
    if (context) {
      const host = hostnameOf(context.origin);
      const url = `${frameTree.frame.url}${frameTree.frame.urlFragment ?? ''}`;
      if (!isDevHost(host, devSites) || await blockedBy(url) || await unapproved(ctx.session, url))
        throw new ToolError(`JavaScript only runs on localhost and on development sites the owner listed and allowed, not on ${host || 'this page'}. Use read, find, click and type instead.`, 'js_not_allowed');
      return context.uniqueId;
    }
    await sleep(100);
  }
  throw new ToolError('The page is still changing, so the code was not run. Try again.', 'stale_page');
}

export const javascriptTool: ToolFn = async (ctx, args) => {
  const settings = await getSettings();
  if (!settings.allowJavascript)
    throw new ToolError('Running JavaScript is turned off by the owner.', 'disabled');
  const code = String(args.text ?? '');
  if (!code.trim())
    throw new ToolError('js needs code.', 'bad_args');
  const tabId = await useTab(ctx, args);
  // A script in one tab can reach a window it shares an origin with, so none runs during a sign-in.
  const held = [...ctx.session.tabs].find(holdOn);
  if (held !== undefined)
    throw holdError(held);
  // Page JavaScript can click and fill anything without the checks the other actions get, so it
  // only runs on local pages and development sites the owner listed.
  const host = hostnameOf((await chrome.tabs.get(tabId)).url);
  if (!isDevHost(host, settings.devSites))
    throw new ToolError(`JavaScript only runs on localhost and on development sites the owner listed, not on ${host || 'this page'}. Use read, find, click and type instead.`, 'js_not_allowed');
  ctx.audit.cls = 1;
  const d = debuggerFor(tabId);
  // The script is bound to one document, and that document is the one judged here: if the tab has
  // gone elsewhere by the time the script is sent, it does not run at all.
  const page = await checkedDocument(ctx, d, settings.devSites);
  // Looked at after binding, so a page arrived at meanwhile is the one looked at.
  await assertNoBlockedFrame(tabId);
  if (await pageHasSensitiveField(tabId))
    throw new ToolError('This page has a password, card or security-code field, so JavaScript is not run on it. Use read, find and click, and ask the owner to sign in.', 'sensitive_field');
  let off: () => void = () => {};
  const dialog = new Promise<'dialog'>(resolve => {
    off = d.onEvent(m => {
      if (m === 'Page.javascriptDialogOpening')
        resolve('dialog');
    });
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), 30_000); });
  let r: any;
  try {
    await beforeInput(tabId, true);
    if (__HB_TEST__)
      await testHooks.leaveBeforeScript(tabId);
    const evaluation = d.send('Runtime.evaluate', {
      uniqueContextId: page,
      expression: code,
      replMode: true,
      awaitPromise: true,
      returnByValue: false,
      generatePreview: true,
      userGesture: true,
      includeCommandLineAPI: true,
    });
    r = await Promise.race([evaluation, dialog, timeout]);
  } catch (error: any) {
    if (/context with specified id|uniqueContextId/i.test(String(error?.message ?? error)))
      throw new ToolError('The page changed before the code could run, so it was not run. Look at the page again.', 'stale_page');
    throw error;
  } finally {
    off();
    clearTimeout(timer);
  }
  if (r === 'dialog')
    return text(`The code opened a JavaScript ${d.dialog?.type} dialog${await dialogWords(ctx.session, tabId, d.dialog)}. It blocks the page until answered with dialog.`);
  if (r === 'timeout') {
    await d.send('Runtime.terminateExecution').catch(() => {});
    throw new ToolError('The code ran for more than 30 seconds and was stopped.', 'timeout');
  }
  if (r.exceptionDetails) {
    const e = r.exceptionDetails;
    const description = e.exception?.description ?? e.exception?.value ?? e.text;
    return { content: [{ type: 'text', text: `Error: ${description}` }], isError: true };
  }
  const value = r.result;
  let output: string;
  if (value.type === 'undefined') {
    output = 'undefined';
  } else if (value.objectId) {
    try {
      const s = await d.send('Runtime.callFunctionOn', { objectId: value.objectId, functionDeclaration: SERIALIZE, returnByValue: true });
      output = typeof s.result?.value === 'string' ? s.result.value : JSON.stringify(s.result?.value);
    } catch {
      output = formatRemoteObject(value);
    } finally {
      void d.send('Runtime.releaseObject', { objectId: value.objectId }).catch(() => {});
    }
  } else if (value.type === 'string') {
    output = value.value;
  } else {
    output = formatRemoteObject(value);
  }
  return text(capLines(output, 50_000, 'Return less data, for example with .slice() or by picking fields.'));
};

export const readConsole: ToolFn = async (ctx, args) => {
  const tabId = await useTab(ctx, args, { allowDialog: true });
  const d = existingDebugger(tabId) ?? debuggerFor(tabId);
  await d.ensureAttached().catch(() => {});
  // Plain words, not a regular expression: one that backtracks would stall the whole extension.
  const pattern = args.pattern ? String(args.pattern).toLowerCase() : '';
  // Frames speak into the same console, and what a blocked one said stays unread.
  await assertNoBlockedFrame(tabId);
  const hidden = new Set<object>();
  for (const e of d.console) {
    if (await recordHidden(tabId, e) || e.source && await blockedBy(e.source.replace(/(:\d+)+$/, '')))
      hidden.add(e);
  }
  let entries = d.console.filter(e => !hidden.has(e) && (!args.onlyErrors || e.level === 'error' || e.level === 'exception') && (!pattern || e.text.toLowerCase().includes(pattern) || e.level.includes(pattern)));
  const limit = Math.max(1, Number(args.limit ?? 100));
  entries = entries.slice(-limit);
  if (args.clear) {
    const drop = new Set(entries);
    d.console = d.console.filter(e => !drop.has(e));
  }
  if (!entries.length)
    return text(`No console messages${args.pattern ? ` containing "${args.pattern}"` : ''}${args.onlyErrors ? ' (errors only)' : ''} in tab ${tabId} since it joined the session or last changed site.`, { messages: [] });
  // Addresses in messages and their sources carry codes too.
  entries = entries.map(({ page, from, ...e }) => ({ ...e, text: redactText(e.text), source: e.source && redactText(e.source) }));
  const lines = entries.map(e => `${new Date(e.time).toISOString().slice(11, 23)} [${e.level}] ${e.text.length > 2000 ? e.text.slice(0, 2000) + '…' : e.text}${e.source ? `  (${e.source})` : ''}`);
  return text(capLines(`${entries.length} console message(s) from tab ${tabId}, oldest first:\n${lines.join('\n')}`, 50_000, 'Use pattern or limit to read fewer.'), { messages: entries });
};

export const readNetwork: ToolFn = async (ctx, args) => {
  const tabId = await useTab(ctx, args, { allowDialog: true });
  const d = existingDebugger(tabId) ?? debuggerFor(tabId);
  await d.ensureAttached().catch(() => {});
  const pattern = args.urlPattern ? String(args.urlPattern) : '';
  const shown = [];
  for (const e of [...d.network.values()]) {
    const { page, from, ...entry } = e;
    if (!await recordHidden(tabId, e))
      shown.push(entry);
  }
  let entries = shown.map(e => ({ ...e, url: redactUrl(e.url) })).filter(e => !pattern || e.url.includes(pattern));
  const limit = Math.max(1, Number(args.limit ?? 100));
  entries = entries.slice(-limit);
  if (args.clear) {
    const ids = new Set(entries.map(e => e.id));
    for (const [key, value] of d.network) {
      if (ids.has(value.id))
        d.network.delete(key);
    }
  }
  if (!entries.length)
    return text(`No network requests${pattern ? ` with "${pattern}" in the URL` : ''} in tab ${tabId} since it joined the session or last changed site.`, { requests: [] });
  const lines = entries.map(e => {
    const status = e.failed ? `FAILED (${e.failed})` : e.status !== undefined ? String(e.status) : '(pending)';
    const size = e.size !== undefined ? `, ${formatSize(e.size)}` : '';
    const time = e.end ? `, ${e.end - e.start} ms` : '';
    const url = e.url.length > 500 ? e.url.slice(0, 500) + '…' : e.url;
    return `${e.method} ${status} ${e.type.toLowerCase()} ${url}${e.mimeType ? ` [${e.mimeType}]` : ''}${size}${time}${e.fromCache ? ', cached' : ''}`;
  });
  return text(capLines(`${entries.length} request(s) from tab ${tabId}, oldest first:\n${lines.join('\n')}`, 50_000, 'Use urlPattern or limit to read fewer.'), { requests: entries });
};

function formatSize(n: number): string {
  return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
}
