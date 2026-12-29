// Decides what the on-page overlay shows. Injected only into the session's own tabs, and only when an
// agent acts there (or waits for the owner).

import type { PageView } from '../content/indicator';
import { pendingQuestions } from './approvals';
import { bridge } from './bridge';
import { sessions, type Session } from './sessions';
import { getSettings } from './settings';
import { holdOn, question as holdQuestion } from './signin';

/** How long after its last action an agent still counts as working. */
export const IDLE_AFTER_MS = 10_000;

/** Tabs where an overlay has been shown. */
const framed = new Set<number>();
const denied = new Map<number, { key: string; text: string }>();

export const active = (s: Session): boolean => !s.stopped && (!!s.busy || (s.acted !== undefined && Date.now() - s.acted < IDLE_AFTER_MS));

async function send(tabId: number, message: Record<string, unknown>): Promise<boolean> {
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'hb-indicator', ...message }, { frameId: 0 });
    return true;
  } catch {
    return false;
  }
}

async function ensure(tabId: number): Promise<boolean> {
  if (await send(tabId, { op: 'ping' }))
    return true;
  try {
    await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ['content/indicator.js'], injectImmediately: true });
    return true;
  } catch {
    return false;
  }
}

function viewFor(session: Session, tabId: number): PageView {
  const base: PageView = { state: 'idle', held: false, agent: session.title, sessionId: session.id, text: '' };
  if (session.stopped) {
    return { ...base, state: 'stopped', notice: { key: `stopped:${session.stops}`, icon: 'state-stopped', title: 'Stopped', text: `${session.title} has let go of your tabs. To let it carry on, press Resume in the PairTab side panel.` } };
  }
  const working = active(session);
  if (!bridge.connected) {
    return framed.has(tabId) ? { ...base, state: 'reconnecting', held: true, text: `${session.title} is paused, reconnecting` } : base;
  }
  const hold = holdOn(tabId);
  if (hold) {
    const q = holdQuestion(hold);
    return { ...base, state: 'waiting', held: true, target: 'focus', card: { ...q.card, key: q.id, hint: `When you’re done, press “${q.buttons[1][1]}” or “${q.buttons[0][1]}” in the PairTab window or side panel.` } };
  }
  const q = pendingQuestions().find(x => x.sessionId === session.id);
  if (q) {
    return q.tabId === tabId
      ? { ...base, state: 'waiting', held: true, target: q.target, card: { ...q.card, key: q.id, hint: 'Answer in the PairTab window or side panel. Nothing happens until you do.' } }
      : { ...base, state: 'waiting', held: framed.has(tabId), text: `${session.title} needs your OK in another tab` };
  }
  if (session.error?.tabId === tabId)
    return { ...base, state: 'error', notice: { key: `error:${session.error.at}`, icon: 'state-error', title: `${session.title} has stopped`, text: 'It couldn’t carry on with this page. There’s nothing you need to do here.' } };
  const note = denied.get(tabId);
  const notice = note ? { key: note.key, icon: 'deny' as const, title: 'Denied', text: note.text } : undefined;
  return working ? { ...base, state: 'working', held: true, text: `${session.title} is working`, notice } : { ...base, notice };
}

/** Brings one tab's overlay up to date. */
export async function render(tabId: number): Promise<void> {
  const session = sessions.ownerOf(tabId);
  if (!session || !(await getSettings()).indicator)
    return;
  const view = viewFor(session, tabId);
  const needed = view.held || !!view.card;
  if (!framed.has(tabId) && !needed)
    return;
  if (!(await ensure(tabId)) || sessions.ownerOf(tabId) !== session)
    return;
  framed.add(tabId);
  await send(tabId, { op: 'render', view });
}

export async function renderAll(): Promise<void> {
  await Promise.all([...framed, ...sessions.all().flatMap(s => [...s.tabs].filter(t => holdOn(t) && !framed.has(t)))].map(render));
}

export async function showWorking(session: Session, tabId: number): Promise<void> {
  if (sessions.ownerOf(tabId) !== session)
    return;
  session.acted = Date.now();
  framed.add(tabId);
  await render(tabId);
}

export async function moveCursor(tabId: number, x: number, y: number, kind: 'move' | 'click' = 'move'): Promise<void> {
  if (!(await getSettings()).indicator)
    return;
  void send(tabId, { op: 'cursor', x, y, kind });
}

/** While the agent's click lands, our controls do not take it. */
export async function passClicks(tabId: number, on: boolean): Promise<void> {
  await send(tabId, { op: 'pass', on });
}

export function showDenied(tabId: number, text: string): void {
  denied.set(tabId, { key: `denied:${Date.now()}`, text });
  void render(tabId);
}

export function forgetOverlay(tabId: number): void {
  framed.delete(tabId);
  denied.delete(tabId);
}

/** Re-shows the overlay after the page navigates. Notices end with the page. */
export function onNavigated(tabId: number): void {
  denied.delete(tabId);
  const session = sessions.ownerOf(tabId);
  if (session && !session.stopped && (holdOn(tabId) || (framed.has(tabId) && active(session))))
    void render(tabId);
  else
    framed.delete(tabId);
}
