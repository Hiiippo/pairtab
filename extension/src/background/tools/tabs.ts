import { debuggerFor, existingDebugger } from '../cdp';
import { arm } from '../newtabs';
import { blockedBy, checkRisk, checkSite } from '../policy';
import { sessions, type Session } from '../sessions';
import { assertNotHeld } from '../signin';
import { hostnameOf, isRestrictedUrl, redactUrl, sleep, text, ToolError } from '../util';
import { blockedFrameError } from '../framerules';
import { testHooks } from '../screenshots';
import { dialogWords, normalizeUrl, shownTab, tabLine, useTab, waitForLoad, type ToolFn } from './common';

async function sessionTabs(ctx: Parameters<ToolFn>[0]): Promise<chrome.tabs.Tab[]> {
  const tabs = await Promise.all([...ctx.session.tabs].map(id => chrome.tabs.get(id).catch(() => undefined)));
  return tabs.filter((t): t is chrome.tabs.Tab => !!t).sort((a, b) => a.windowId - b.windowId || a.index - b.index);
}

export const tabsContext: ToolFn = async (ctx, args) => {
  let tabs = await sessionTabs(ctx);
  let created = false;
  if (!tabs.length && args.createIfEmpty) {
    await sessions.createTab(ctx.session, {});
    tabs = await sessionTabs(ctx);
    created = true;
  }
  const s = ctx.session;
  tabs = await Promise.all((await Promise.all(tabs.map(t => shownTab(ctx.session, t)))).map(async t =>
    await blockedBy(t.url ?? '') ? { ...t, title: '(blocked site)', url: `${hostnameOf(t.url)} (blocked)` } : t));
  const head = `Session "${s.title}" (tab group "${sessions.lookFor(s)[0]}")${s.stopped ? ` — STOPPED: ${s.stopped}` : ''}.`;
  const sharing = !s.conversation ? '' : s.shared !== undefined ? `\nTab ${s.shared} is the owner's own tab, shared with you.`
    : `\nNo tab of the owner's is shared with you${s.shareGone ? ` (${s.shareGone})` : ''}: you cannot see their page.`;
  if (!tabs.length) {
    return text(`${head}${sharing}\nNo tabs yet. Call tabs_list with createIfEmpty: true, or tab_new.`, { session: s.title, tabs: [] });
  }
  const lines = tabs.map(t => tabLine(t, s.currentTabId));
  return text(`${head}${created ? ' Created a new tab.' : ''}${sharing}\n${tabs.length} tab(s):\n${lines.join('\n')}`, {
    session: s.title,
    color: s.color,
    currentTabId: s.currentTabId,
    tabs: tabs.map(t => ({ tabId: t.id, title: t.title, url: t.url, active: t.active })),
  });
};

export const tabsCreate: ToolFn = async (ctx, args) => {
  let url: string | undefined;
  if (typeof args.url === 'string' && args.url) {
    url = normalizeUrl(args.url);
    checkScheme(url);
    await checkSite(ctx.session, url);
  }
  const tab = await sessions.createTab(ctx.session, { url });
  ctx.effect = { tabId: tab.id };
  if (url)
    await waitForLoad(tab.id!, 20_000);
  const fresh = await shownTab(ctx.session, await chrome.tabs.get(tab.id!).catch(() => tab));
  return text(`Created tab ${tab.id} in group "${ctx.session.title}"${url ? `: "${fresh.title}" ${fresh.url}` : ''}. It is now the current tab.`, { tabId: tab.id, url: fresh.url, title: fresh.title });
};

export const tabsClose: ToolFn = async (ctx, args) => {
  if (args.tabId === undefined)
    throw new ToolError('tabId is required.', 'bad_args');
  const tabId = await sessions.resolveTab(ctx.session, args.tabId);
  ctx.effect = { tabId };
  assertNotHeld(tabId);
  if (ctx.session.shared === tabId)
    throw new ToolError(`Tab ${tabId} is the owner's own tab, shared with you. It is never closed by an agent.`, 'shared_tab');
  if (await sessions.onScreen(ctx.session, tabId))
    throw new ToolError(`The owner is looking at tab ${tabId}, so it was not closed: that would switch their window. Leave it open; they can close it.`, 'on_screen');
  await sessions.release(tabId, { keepInGroup: true });
  await sessions.closeTab(tabId);
  const left = ctx.session.tabs.size;
  return text(`Closed tab ${tabId}. ${left ? `${left} tab(s) left in the group; current tab is ${ctx.session.currentTabId}.` : 'The group has no tabs left.'}`);
};

/** True only in the test build (scripts/build.mjs --test). */
declare const __HB_TEST__: boolean;

function checkScheme(url: string): void {
  if (/^\s*javascript:/i.test(url))
    throw new ToolError('javascript: URLs are not allowed. Use run_js to run code.', 'bad_args');
  // Local files can hold anything (keys, documents); agents may not open them.
  if (/^\s*file:/i.test(url))
    throw new ToolError('Agents may not open local files (file:// URLs). Use upload_files to give a page a file.', 'restricted');
  // Only web pages and about:blank: every other address is a browser or extension page.
  if (isRestrictedUrl(url))
    throw new ToolError(`Agents may not open browser pages like ${redactUrl(url)}.`, 'restricted');
}

const LEAVE = 'The page asks "Leave site? Changes you made may not be saved." Navigation was cancelled. If losing the unsaved input is fine, call navigate again with force: true.';

/**
 * Chrome would switch the owner to the tab to show that question, so it is never raised: a page that
 * would ask is found first, and then told not to (newtabs.ts).
 */
async function leaveQuietly(tabId: number, d: ReturnType<typeof debuggerFor>, force: boolean): Promise<void> {
  if (!force) {
    const used = await d.send('Runtime.evaluate', { expression: 'navigator.userActivation.hasBeenActive', returnByValue: true });
    const { result } = await d.send('Runtime.evaluate', { expression: 'window', objectGroup: 'hb-leave' });
    const { listeners } = await d.send('DOMDebugger.getEventListeners', { objectId: result.objectId });
    await d.send('Runtime.releaseObjectGroup', { objectGroup: 'hb-leave' });
    // Ours is the passive one.
    if (used.result.value && listeners.some((l: { type: string; passive: boolean }) => l.type === 'beforeunload' && !l.passive))
      throw new ToolError(LEAVE, 'beforeunload');
  }
  await arm(tabId);
}

/**
 * Page.navigate's reply ('loading' if the site is still not answering). Chrome sends none, ever, when
 * the page starts a navigation of its own at the same moment. Then the tab either stands there
 * loaded, or another page arrives in it while the tab goes on saying it is loading.
 */
async function navigateReply(navigation: Promise<any>, tabId: number, arrivedAt: () => number): Promise<any> {
  let done = false;
  let value: any;
  const settled = navigation.then(v => { value = v; }, () => {}).then(() => { done = true; });
  const started = Date.now();
  let idleSince = 0;
  while (Date.now() - started < 30_000) {
    await Promise.race([settled, sleep(100)]);
    if (done)
      return value;
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (!tab)
      return undefined;
    idleSince = tab.status === 'complete' ? idleSince || Date.now() : 0;
    const since = arrivedAt() || idleSince;
    if (since && Date.now() - since >= 3000)
      throw new ToolError('The browser did not confirm that it opened the address: the page was probably navigating by itself at that moment. Look at the tab, then call navigate again.', 'navigation_lost');
  }
  return 'loading';
}

export const navigate: ToolFn = async (ctx, args) => {
  if (typeof args.url !== 'string' || !args.url)
    throw new ToolError('url is required.', 'bad_args');
  let tabId: number;
  try {
    tabId = await useTab(ctx, args, { allowRestricted: true, allowBlocked: true, allowDialog: true });
  } catch (error: any) {
    if (error?.code !== 'no_tab' && error?.code !== 'not_shared' || args.tabId !== undefined)
      throw error;
    // Like Claude in Chrome: navigate without a tab gets the session a tab first.
    const tab = await sessions.createTab(ctx.session, {});
    tabId = tab.id!;
    ctx.effect = { tabId };
  }
  const before = await chrome.tabs.get(tabId);
  // A tab on a browser or extension page (the blocked page, say) is left without a debugger.
  const d = isRestrictedUrl(before.url) ? undefined : debuggerFor(tabId);
  if (d?.dialog && d.dialog.type !== 'beforeunload') {
    // A blocked site's dialog text is page content too.
    const words = await dialogWords(ctx.session, tabId, d.dialog);
    throw new ToolError(`A JavaScript ${d.dialog.type} dialog is open${words}. Answer it with dialog first.`, 'dialog_open');
  }

  if (args.url === 'back' || args.url === 'forward') {
    const history = await d?.send('Page.getNavigationHistory').catch(() => undefined);
    const target = history?.entries[history.currentIndex + (args.url === 'back' ? -1 : 1)];
    if (history) {
      if (!target)
        throw new ToolError(`There is no page to go ${args.url} to.`, 'no_history');
      checkScheme(target.url);
      // Asked before the guard goes up: a question takes it down again on a shared tab.
      await checkSite(ctx.session, target.url);
    }
    if (d)
      await leaveQuietly(tabId, d, !!args.force);
    if (history) {
      await d!.send('Page.navigateToHistoryEntry', { entryId: target.id });
    } else if (args.url === 'back') {
      await chrome.tabs.goBack(tabId);
    } else {
      await chrome.tabs.goForward(tabId);
    }
    await waitForLoad(tabId, 20_000);
    return await describeArrival(ctx.session, tabId, before.url);
  }

  const url = normalizeUrl(args.url);
  checkScheme(url);
  await checkSite(ctx.session, url);
  if (d)
    await leaveQuietly(tabId, d, !!args.force);

  let beforeUnload = false;
  let arrivedAt = 0;
  const off = d?.onEvent((method, params) => {
    if (method === 'Page.javascriptDialogOpening' && params.type === 'beforeunload')
      beforeUnload = true;
    if (method === 'Page.frameNavigated' && !params.frame?.parentId)
      arrivedAt = Date.now();
  });
  try {
    if (!d) {
      await chrome.tabs.update(tabId, { url });
    } else {
      let navigation: Promise<any>;
      if (__HB_TEST__ && testHooks.loseNavigateReply) {
        testHooks.loseNavigateReply = false;
        navigation = new Promise(() => {});
      } else {
        navigation = d.send('Page.navigate', { url, transitionType: 'typed' });
      }
      const winner = await Promise.race([navigation, (async () => {
        for (let i = 0; i < 40 && !beforeUnload; i++)
          await sleep(50);
        return beforeUnload ? 'beforeunload' : undefined;
      })()]);
      if (winner === 'beforeunload' || beforeUnload) {
        if (!args.force) {
          await d.send('Page.handleJavaScriptDialog', { accept: false }).catch(() => {});
          throw new ToolError('The page asks "Leave site? Changes you made may not be saved." Navigation was cancelled. If losing the unsaved input is fine, call navigate again with force: true.', 'beforeunload');
        }
        await d.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
      }
      const result = await navigateReply(navigation, tabId, () => arrivedAt);
      if (result === 'loading')
        return await describeArrival(ctx.session, tabId, before.url, true);
      if (result?.errorText === 'net::ERR_BLOCKED_BY_CLIENT') {
        // A redirect met a block rule. The blocked page is on its way into the tab.
        for (let i = 0; i < 60 && !(await chrome.tabs.get(tabId)).url?.startsWith(chrome.runtime.getURL('ui/blocked.html')); i++)
          await sleep(50);
        await describeArrival(ctx.session, tabId, before.url);
      }
      if (result?.errorText && result.errorText !== 'net::ERR_ABORTED')
        throw new ToolError(`Could not load ${url}: ${result.errorText}.`, 'load_failed');
    }
  } finally {
    off?.();
  }
  const state = await waitForLoad(tabId, 30_000);
  return await describeArrival(ctx.session, tabId, before.url, state === 'timeout');
};

async function describeArrival(session: Session, tabId: number, beforeUrl: string | undefined, slow = false): Promise<ReturnType<ToolFn> extends Promise<infer R> ? R : never> {
  const tab = await chrome.tabs.get(tabId);
  const url = tab.url || tab.pendingUrl || '';
  if (url.startsWith(chrome.runtime.getURL('ui/blocked.html')) || await blockedBy(url))
    throw new ToolError('That site is blocked for agents (a redirect led to a blocked site). Do not try to reach it another way.', 'blocked_site');
  const shown = await shownTab(session, tab);
  const address = shown.url ?? '';
  const notes: string[] = [];
  if (slow)
    notes.push('The page is still loading.');
  const d = existingDebugger(tabId);
  if (d?.dialog)
    notes.push(`A JavaScript ${d.dialog.type} dialog is open${await dialogWords(session, tabId, d.dialog)}. Answer it with dialog.`);
  return text(`Tab ${tabId} is at ${address}${shown.title ? ` — "${shown.title}"` : ''}.${beforeUrl && hostnameOf(beforeUrl) !== hostnameOf(url) ? '' : ''}${notes.length ? ' ' + notes.join(' ') : ''}`, { tabId, url: address, title: shown.title });
}

export const resizeWindow: ToolFn = async (ctx, args) => {
  const width = Math.round(Number(args.width));
  const height = Math.round(Number(args.height));
  if (!(width >= 200 && height >= 150 && width <= 10000 && height <= 10000))
    throw new ToolError('width and height must be numbers between 200x150 and 10000x10000.', 'bad_args');
  const tabId = await useTab(ctx, args, { allowRestricted: true, allowBlocked: true, allowDialog: true });
  const tab = await chrome.tabs.get(tabId);
  if (ctx.session.shared === tabId)
    throw new ToolError(`Tab ${tabId} is the owner's own tab, shared with you. Its window is not resized.`, 'shared_tab');
  const shared = (await chrome.tabs.query({ windowId: tab.windowId })).some(t => t.id !== undefined && sessions.ownerOf(t.id) !== ctx.session);
  // Restoring a minimized or full-screen window would bring it up in front of the owner.
  const { state } = await chrome.windows.get(tab.windowId);
  if (state === 'minimized' || state === 'fullscreen')
    throw new ToolError(`The window of tab ${tabId} is ${state}, so it was not resized: that would bring it up in front of the owner.`, 'bad_args');
  let win: chrome.windows.Window;
  try {
    win = await chrome.windows.update(tab.windowId, { width, height });
  } catch (error: any) {
    const message = String(error?.message ?? error);
    if (/bounds|screen/i.test(message))
      throw new ToolError(`A ${width}x${height} window does not fit on this screen. Try a smaller size.`, 'bad_args');
    throw error;
  }
  // A hidden tab keeps its old size until it is shown, so it is given the new one until then.
  const [shown] = await chrome.tabs.query({ windowId: tab.windowId, active: true });
  if (shown && shown.id !== tabId && shown.width && shown.height)
    await debuggerFor(tabId).send('Emulation.setDeviceMetricsOverride', { width: shown.width, height: shown.height, deviceScaleFactor: 0, mobile: false });
  return text(`Resized the window of tab ${tabId} to ${win.width}x${win.height}.${win.width !== width || win.height !== height ? ' (The window manager adjusted the size.)' : ''}${shared ? ' Note: this window also has the user\'s own tabs.' : ''}`, { width: win.width, height: win.height });
};

export const handleDialog: ToolFn = async (ctx, args) => {
  // A blocked site's dialog may be dismissed to free the tab, but not read or accepted.
  const tabId = await useTab(ctx, args, { allowDialog: true, allowBlocked: !args.accept });
  const d = debuggerFor(tabId);
  if (!d.dialog)
    return text('No JavaScript dialog is open in this tab.');
  const info = d.dialog;
  const blocked = !!await blockedBy((await chrome.tabs.get(tabId)).url ?? '') || !!await blockedBy(info.url ?? '');
  if (args.accept && blocked)
    throw blockedFrameError();
  // Accepting "Delete all files?" is the delete. Unapproved sites are asked about before that too.
  if (args.accept && info.type !== 'alert') {
    await checkRisk(ctx, async () => ({ text: d.dialog?.message ?? '', role: d.dialog?.type ?? '' }), 'accept the dialog');
    // Also the same words again are another dialog: only the one that was asked about is accepted.
    if (d.dialog !== info)
      throw new ToolError('The dialog changed while waiting for approval, so nothing was done. Look at the page again.', 'stale_approval');
  }
  const words = await dialogWords(ctx.session, tabId, info);
  await d.send('Page.handleJavaScriptDialog', { accept: !!args.accept, promptText: typeof args.promptText === 'string' ? args.promptText : undefined });
  d.dialog = undefined;
  await sleep(100);
  return text(blocked ? 'Dismissed the dialog of a blocked site.' : `${args.accept ? 'Accepted' : 'Dismissed'} the ${info.type} dialog${words.replace(/^:/, '')}.`);
};


export const sessionEnd: ToolFn = async (ctx, args) => {
  await sessions.end(ctx.session, { closeTabs: !!args.closeTabs });
  return text(`Ended session "${ctx.session.title}". ${args.closeTabs ? 'Its tabs were closed.' : 'Its tabs stay open in a grey group.'}`);
};

/** Sent by the plugin after a turn that ended well and used the browser. No agent action maps to it. */
export const turnEnd: ToolFn = async ctx => {
  sessions.turnFinished(ctx.session);
  return text('ok');
};
