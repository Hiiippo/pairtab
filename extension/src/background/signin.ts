// "Sign in yourself": while the owner types a password or card into a tab, agents do not read it.
//
// A held tab has no debugger (so no screenshots, input, console or network capture) and the page
// agent refuses it: cdp.ts and page.ts ask sessions whether a tab may be driven, and a held one may
// not. Only Continue or Skip, from an extension page, ends the hold. The hold belongs to the tab, not
// to a call or a session, so it survives reconnects, Stop, moving the tab and worker restarts.

import { selfButtons, selfCard, type Button, type Card } from '../ui/cards';
import { requestWindow } from './approvals';
import { disposeDebugger, setReplayCutoff } from './cdp';
import { disarm } from './newtabs';
import { newId, ToolError, withTimeout } from './util';

export type SigninKind = 'password' | 'card';
export type Outcome = 'continue' | 'skip' | 'closed';

export interface Hold {
  /** Shared by a tab and the tabs it opened while held (a sign-in popup). */
  id: string;
  tabId: number;
  kind: SigninKind;
  sessionId: string;
  agent: string;
  host: string;
}

const KEY = 'hb-signin';

const holds = new Map<number, Hold>();
/** When each tab was released: console messages from before are not replayed to the agent. */
const released = new Map<number, number>();
/** A release the agent has not been told about yet. */
const unreported = new Map<number, Outcome>();
const waiters = new Map<string, Set<(o: Outcome) => void>>();
const windows = new Map<string, number>();
const listeners = new Set<() => void>();

export const onHoldsChanged = (listener: () => void): void => void listeners.add(listener);
const changed = () => listeners.forEach(l => l());

export const holdOn = (tabId: number): Hold | undefined => holds.get(tabId);
export const allHolds = (): Hold[] => [...holds.values()];

export const holdError = (tabId: number) => new ToolError(
  `Tab ${tabId} is waiting for the owner to sign in (or enter card details) themselves. Until they press Continue or Skip in PairTab you cannot read, screenshot or act on it. Do not try another way. Use the sign_in action to wait for them.`, 'signin_wait');

export function assertNotHeld(tabId: number): void {
  if (holds.has(tabId))
    throw holdError(tabId);
}

const save = (): Promise<unknown> => {
  const data = { [KEY]: { holds: [...holds.values()], released: [...released] } };
  return Promise.all([chrome.storage.session.set(data), chrome.storage.local.set(data)]);
};

async function load(): Promise<void> {
  let data: any = (await chrome.storage.session.get(KEY))[KEY];
  // After an extension reload only the local copy is left.
  data ??= (await chrome.storage.local.get(KEY))[KEY];
  for (const h of (data?.holds ?? []) as Hold[]) {
    if (await chrome.tabs.get(h.tabId).then(() => true, () => false))
      holds.set(h.tabId, h);
  }
  for (const [tabId, at] of (data?.released ?? []) as Array<[number, number]>) {
    released.set(tabId, at);
    setReplayCutoff(tabId, at);
  }
  changed();
}

/** Tool calls wait for this, so none runs before the holds are back. */
export const holdsReady: Promise<void> = load().catch(() => {});

/** Tests only: what an extension reload does. */
export async function simulateReload(): Promise<void> {
  holds.clear();
  await chrome.storage.session.remove(KEY);
  await load();
}

export function question(hold: Hold): { id: string; kind: 'signin'; agent: string; sessionId: string; tabId: number; title: string; card: Card; buttons: Button[] } {
  const card = selfCard(hold.agent, hold.kind, hold.host);
  return { id: hold.id, kind: 'signin', agent: hold.agent, sessionId: hold.sessionId, tabId: hold.tabId, title: card.title, card, buttons: selfButtons(hold.kind) };
}

/** Starts waiting on a tab. When this resolves, nothing is attached to it. */
export async function startHold(tabId: number, kind: SigninKind, session: { id: string; title: string }): Promise<Hold> {
  const existing = holds.get(tabId);
  if (existing)
    return existing;
  const tab = await chrome.tabs.get(tabId);
  let host = 'this page';
  try {
    host = new URL(tab.url ?? '').hostname || host;
  } catch {}
  const hold: Hold = { id: newId('signin_'), tabId, kind, sessionId: session.id, agent: session.title, host };
  holds.set(tabId, hold);
  unreported.delete(tabId);
  await save();
  await withTimeout(disarm(tabId), 1000, 'busy').catch(() => {});
  await disposeDebugger(tabId);
  changed();
  void openWindow(hold);
  return hold;
}

/** A small window with the buttons, at the side and without taking the focus: the field needs it. */
async function openWindow(hold: Hold): Promise<void> {
  const tab = await chrome.tabs.get(hold.tabId).catch(() => undefined);
  const windowId = await requestWindow(hold.id, 400, 420, tab?.windowId);
  if (windowId === undefined)
    return;
  if (allHolds().some(h => h.id === hold.id))
    windows.set(hold.id, windowId);
  else
    await chrome.windows.remove(windowId).catch(() => {});
}

chrome.notifications?.onClicked.addListener(id => {
  const windowId = windows.get(id);
  if (windowId !== undefined)
    void chrome.windows.update(windowId, { focused: true }).catch(() => {});
});

function finish(id: string, outcome: Outcome): void {
  for (const resolve of waiters.get(id) ?? [])
    resolve(outcome);
  waiters.delete(id);
  const windowId = windows.get(id);
  windows.delete(id);
  if (windowId !== undefined)
    void chrome.windows.remove(windowId).catch(() => {});
}

/** The owner's Continue or Skip. Returns the hold that ended, if there was one. */
export async function releaseHold(id: string, outcome: 'continue' | 'skip'): Promise<Hold | undefined> {
  const mine = allHolds().filter(h => h.id === id);
  if (!mine.length)
    return undefined;
  const at = Date.now();
  for (const h of mine) {
    released.set(h.tabId, at);
    setReplayCutoff(h.tabId, at);
    unreported.set(h.tabId, outcome);
    holds.delete(h.tabId);
  }
  await save();
  finish(id, outcome);
  changed();
  return mine[0];
}

export function takeOutcome(tabId: number): Outcome | undefined {
  const o = unreported.get(tabId);
  unreported.delete(tabId);
  return o;
}

/** Resolves when the owner answers, or with undefined after `ms`. */
export function waitForHold(id: string, ms: number, signal: AbortSignal): Promise<Outcome | undefined> {
  return new Promise(resolve => {
    const set = waiters.get(id) ?? new Set();
    waiters.set(id, set);
    const done = (o: Outcome | undefined) => {
      clearTimeout(timer);
      set.delete(done);
      resolve(o);
    };
    const timer = setTimeout(() => done(undefined), ms);
    set.add(done);
    signal.addEventListener('abort', () => done(undefined), { once: true });
  });
}

/** A tab opened by a held tab (a sign-in popup) is held with it. Synchronous, so nothing attaches first. */
export function inheritHold(tabId: number, openerTabId: number | undefined): void {
  const from = openerTabId === undefined ? undefined : holds.get(openerTabId);
  if (!from || holds.has(tabId))
    return;
  holds.set(tabId, { ...from, tabId });
  void save();
  void disposeDebugger(tabId);
  changed();
}

/** The owner's waiting sign-ins follow their tabs to the session that took them over. */
export function reassignHolds(from: string[], to: { id: string; title: string }): void {
  giveHolds(allHolds().filter(h => from.includes(h.sessionId)), to);
}

/** The same for tabs taken back from a session that had ended. */
export function reassignHoldsOn(tabIds: number[], to: { id: string; title: string }): void {
  giveHolds(allHolds().filter(h => tabIds.includes(h.tabId)), to);
}

function giveHolds(holding: Hold[], to: { id: string; title: string }): void {
  const mine = holding.filter(h => h.sessionId !== to.id || h.agent !== to.title);
  if (!mine.length)
    return;
  for (const h of mine) {
    h.sessionId = to.id;
    h.agent = to.title;
  }
  void save();
  changed();
}

export function moveHold(removed: number, added: number): void {
  const h = holds.get(removed);
  if (!h)
    return;
  holds.delete(removed);
  holds.set(added, { ...h, tabId: added });
  void save();
  changed();
}

chrome.tabs.onRemoved.addListener(tabId => {
  unreported.delete(tabId);
  released.delete(tabId);
  const h = holds.get(tabId);
  if (!h)
    return;
  holds.delete(tabId);
  void save();
  if (!allHolds().some(x => x.id === h.id))
    finish(h.id, 'closed');
  changed();
});

chrome.webNavigation.onCreatedNavigationTarget.addListener(d => inheritHold(d.tabId, d.sourceTabId));
