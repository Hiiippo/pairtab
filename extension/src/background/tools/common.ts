import type { ToolResult } from '../../../../src/shared/protocol';
import { existingDebugger } from '../cdp';
import { dialogError } from '../input';
import type { Session } from '../sessions';
import { sessions } from '../sessions';
import { assertNotHeld, holdOn, takeOutcome } from '../signin';
import { blockedBy, checkSite, unapproved } from '../policy';
import { hostnameOf, isRestrictedUrl, redactText, redactUrl, sleep, ToolError } from '../util';

export interface Ctx {
  session: Session;
  /** Filled by tools for the indicator and the audit log. */
  audit: { cls?: 0 | 1 | 2 | 3; approval?: string; label?: string; site?: string };
  effect?: { tabId?: number; x?: number; y?: number; x2?: number; y2?: number; kind?: string };
  /** session.cancelGen when the call started. */
  cancelGen?: number;
}

/** Throws when the user pressed Stop, or the agent cancelled this call, so long actions end early. */
export function checkContinue(ctx: Ctx): void {
  if (ctx.session.stopped)
    throw new ToolError(`The user stopped this agent session in the browser (${ctx.session.stopped}). The action was cut short.`, 'stopped');
  if (ctx.cancelGen !== undefined && ctx.session.cancelGen !== ctx.cancelGen)
    throw new ToolError('The call was cancelled.', 'cancelled');
}

export type ToolFn = (ctx: Ctx, args: Record<string, any>) => Promise<ToolResult>;

/** Resolves the tab for a call and checks that it can be used right now. */
export async function useTab(ctx: Ctx, args: Record<string, any>, options: {
  allowDialog?: boolean;
  /** The tab may show a browser or extension page (only for calls that leave it or size its window). */
  allowRestricted?: boolean;
  /** The tab may show a site the owner blocked (only for calls that read nothing from it). */
  allowBlocked?: boolean;
} = {}): Promise<number> {
  const tabId = await sessions.resolveTab(ctx.session, args.tabId);
  ctx.effect = { ...ctx.effect, tabId };
  // Before anything else: nothing on a tab the owner is signing in on, not even its address.
  assertNotHeld(tabId);
  takeOutcome(tabId);
  const tab = await chrome.tabs.get(tabId);
  if (isRestrictedUrl(tab.url)) {
    if (!options.allowRestricted) {
      if (tab.url?.startsWith(chrome.runtime.getURL('ui/blocked.html')))
        throw new ToolError(`Tab ${tabId} was sent to a site that is blocked for agents. Navigate it elsewhere or close it.`, 'blocked_site');
      throw new ToolError(`Tab ${tabId} shows ${redactUrl(tab.url ?? '')}, which browser extensions may not control. Navigate it to a normal web page first.`, 'restricted');
    }
  } else if (!options.allowBlocked) {
    // A blocked site that reached the tab some other way (a link, a redirect, the user dragged the
    // tab in) stays off limits, and with the "ask" policy a new site reached by a link is asked about
    // before the agent can read or act on it.
    const block = await blockedBy(tab.url ?? '');
    if (block)
      throw new ToolError(`Tab ${tabId} shows ${hostnameOf(tab.url)}, which is blocked for agents (${block.label}). Navigate it elsewhere or close it.`, 'blocked_site');
    await checkSite(ctx.session, tab.url ?? '');
  }
  const d = existingDebugger(tabId);
  if (!options.allowDialog && d?.dialog)
    throw await dialogError(d);
  return tabId;
}

export async function waitForLoad(tabId: number, timeoutMs = 15_000): Promise<'complete' | 'timeout'> {
  const deadline = Date.now() + timeoutMs;
  // Give a navigation that the action may have started a moment to begin.
  await sleep(50);
  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (!tab)
      return 'complete';
    if (tab.status === 'complete')
      return 'complete';
    if (existingDebugger(tabId)?.dialog)
      return 'complete';
    await sleep(100);
  }
  return 'timeout';
}

/** After an action: if it started a navigation, wait for it (briefly) so the next read sees the new page. */
export async function settleAfterAction(session: Session, tabId: number, beforeUrl: string | undefined): Promise<string> {
  await sleep(80);
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (!tab)
    return ' The tab closed.';
  if (tab.status === 'loading' || (tab.pendingUrl && tab.pendingUrl !== beforeUrl)) {
    const state = await waitForLoad(tabId, 10_000);
    const after = await chrome.tabs.get(tabId).catch(() => undefined);
    if (after && after.url !== beforeUrl)
      return ` The page navigated to ${(await shownTab(session, after)).url ?? ''}${state === 'timeout' ? ' (still loading)' : ''}.`;
  } else if (tab.url !== beforeUrl) {
    return ` The URL changed to ${(await shownTab(session, tab)).url ?? ''}.`;
  }
  return '';
}

/** What a dialog says, unless it belongs to a page or frame the agent may not read. */
export async function dialogWords(session: Session, tabId: number, dialog: { message: string; url?: string } | undefined): Promise<string> {
  const url = (await chrome.tabs.get(tabId).catch(() => undefined))?.url ?? '';
  return await blockedBy(url) || await blockedBy(dialog?.url ?? '') || await unapproved(session, url) ? '' : `: \"${dialog?.message ?? ''}\"`;
}

/**
 * A tab as this session may see it. The request for a page is sent before anyone can be asked, so a
 * site still waiting for the owner's yes shows its name and nothing more.
 */
export async function shownTab(session: Session, tab: chrome.tabs.Tab): Promise<chrome.tabs.Tab> {
  const url = tab.url || tab.pendingUrl || '';
  if (tab.id !== undefined && !holdOn(tab.id) && await unapproved(session, url))
    return { ...tab, title: '(not allowed yet)', url: `${new URL(url).origin}/ (the rest is withheld until the owner allows this site)`, pendingUrl: undefined };
  return visibleTab(tab);
}

/** What an agent may know about a tab: no codes from its address, and while the owner signs in, less. */
export function visibleTab(tab: chrome.tabs.Tab): chrome.tabs.Tab {
  return tab.id !== undefined && holdOn(tab.id)
    ? { ...tab, title: '(waiting for the owner to sign in)', url: `${hostnameOf(tab.url) || 'page'} (not readable)`, pendingUrl: undefined }
    : { ...tab, title: tab.title && redactText(tab.title), url: tab.url && redactUrl(tab.url), pendingUrl: tab.pendingUrl && redactUrl(tab.pendingUrl) };
}

export function tabLine(tab: chrome.tabs.Tab, current?: number): string {
  const flags = [tab.id === current ? 'current' : '', tab.active ? 'active' : '', tab.status === 'loading' ? 'loading' : ''].filter(Boolean);
  return `- tabId ${tab.id}: "${tab.title || '(no title)'}" ${tab.url || tab.pendingUrl || 'about:blank'}${flags.length ? ` (${flags.join(', ')})` : ''}`;
}

export function normalizeUrl(input: string): string {
  const url = input.trim();
  if (!url)
    throw new ToolError('url is empty.', 'bad_args');
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url) || /^(about|data|javascript|file|mailto|blob|view-source|chrome|chrome-extension):/i.test(url))
    return url;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/.test(url))
    return `http://${url}`;
  return `https://${url}`;
}
