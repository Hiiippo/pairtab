// Questions only the owner can answer. They are shown in extension pages (a small window and the
// side panel), which web pages and agents cannot reach: agents only control their own web tabs.
// Never render an approval inside a controlled page, where the agent's own input could click it.

import { askCard, type Button, type Card, type Seg } from '../ui/cards';
import type { IconName } from '../ui/icons';
import { disarm } from './newtabs';
import type { Session } from './sessions';
import { getSettings } from './settings';
import { newId, ToolError, withTimeout } from './util';

export interface Question {
  id: string;
  kind: 'action' | 'site' | 'upload' | 'download';
  agent: string;
  sessionId: string;
  title: string;
  /** What, where and which agent. */
  card: Card;
  /** [value, label]. The first is never the default: Deny has focus. */
  buttons: Button[];
  expiresAt: number;
  /** The tab it is about, and the thing in it, for the overlay's amber corners. */
  tabId?: number;
  target?: { x: number; y: number } | 'focus';
  /** "buy something": used in the activity log after the answer. */
  log: string;
}

export interface Ask {
  kind: Question['kind'];
  icon: IconName;
  title: string;
  what: Seg[];
  /** What is filled in around the thing, one "label: value" after another. */
  fields?: string;
  where: string;
  buttons: Button[];
  log: string;
  tabId?: number;
  target?: Question['target'];
  /** Ask also in an unattended run: the thing may be the owner's own (a download). */
  evenUnattended?: boolean;
}

export type Answer = string;

const pending = new Map<string, { question: Question; resolve: (answer: Answer) => void; windowId?: number }>();
const listeners = new Set<() => void>();
let lastId: string | undefined;

export function onQuestionsChanged(listener: () => void): void {
  listeners.add(listener);
}

const changed = () => listeners.forEach(l => l());

export function pendingQuestions(): Question[] {
  return [...pending.values()].map(p => p.question);
}

export function lastQuestionId(): string | undefined {
  return lastId && pending.has(lastId) ? lastId : undefined;
}

export function answerQuestion(id: string, answer: Answer): void {
  const p = pending.get(id);
  if (!p)
    return;
  pending.delete(id);
  p.resolve(answer);
  if (p.windowId !== undefined)
    void chrome.windows.remove(p.windowId).catch(() => {});
  changed();
}

/** Stop denies everything the stopped session is waiting for. */
export function denySession(sessionId: string): void {
  for (const [id, p] of pending) {
    if (p.question.sessionId === sessionId)
      answerQuestion(id, 'stopped');
  }
}

/** The page an approval was asked about is gone. A download's question is about the file, and stays. */
export function expireQuestions(sessionId: string, tabId: number): void {
  for (const [id, p] of pending) {
    if (p.question.sessionId === sessionId && p.question.kind !== 'download' && (p.question.tabId ?? tabId) === tabId)
      answerQuestion(id, 'navigated');
  }
}

/** Without the connection nobody would hear the answer, so the question is withdrawn, never replayed. */
export function withdrawAll(): void {
  for (const id of [...pending.keys()])
    answerQuestion(id, 'disconnected');
}

export function notifyOwner(title: string, message: string, id = ''): void {
  chrome.notifications?.create(id, { type: 'basic', iconUrl: chrome.runtime.getURL('icons/icon-128.png'), title, message }, () => void chrome.runtime.lastError);
}

/** A click on a request's notification is the owner asking for its window. */
chrome.notifications?.onClicked.addListener(id => {
  const windowId = pending.get(id)?.windowId;
  if (windowId !== undefined)
    void chrome.windows.update(windowId, { focused: true }).catch(() => {});
});

/**
 * A request's small window: at the side of `beside` (else of the window used last) and never
 * focused. The notification, the badge and the group title say that it is waiting.
 */
export async function requestWindow(id: string, height: number, width: number, beside?: number): Promise<number | undefined> {
  const main = await (beside === undefined ? chrome.windows.getLastFocused({ windowTypes: ['normal'] }) : chrome.windows.get(beside)).catch(() => undefined);
  const win = await chrome.windows.create({
    url: chrome.runtime.getURL(`ui/approval.html?id=${id}`), type: 'popup', width, height, focused: false,
    ...(main?.left !== undefined && main.width ? { left: Math.max(0, main.left + main.width - width - 24), top: (main.top ?? 0) + 96 } : {}),
  }).catch(() => undefined);
  // Bounces the Dock icon; raises nothing.
  if (win?.id !== undefined)
    void chrome.windows.update(win.id, { drawAttention: true }).catch(() => {});
  return win?.id;
}

/**
 * Asks the owner and returns their answer: a button value, "deny" or "stopped". Throws when nobody
 * is there (an unattended run) or nobody answers in time. Silence is never approval.
 */
export async function askOwner(session: Session, ask: Ask): Promise<Answer> {
  if (!session.attended && !ask.evenUnattended) {
    notifyOwner(`${session.title} needs you`, ask.title);
    throw new ToolError(`Needs the owner: ${ask.title} This is an unattended run, so it was not done. Report it and continue with other work.`, 'needs_owner');
  }
  // Nothing of the agent's is going on while it waits: what the owner opens from their shared tab is theirs.
  if (session.shared !== undefined)
    await withTimeout(disarm(session.shared), 1000, 'busy').catch(() => {});
  const settings = await getSettings();
  const id = newId('q_');
  const question: Question = {
    id, kind: ask.kind, title: ask.title, card: askCard(session.title, ask), buttons: ask.buttons, log: ask.log, tabId: ask.tabId, target: ask.target,
    agent: session.title, sessionId: session.id, expiresAt: Date.now() + settings.confirmTimeout * 1000,
  };
  const answer = new Promise<Answer>(resolve => pending.set(id, { question, resolve }));
  lastId = id;
  changed();
  const timer = setTimeout(() => answerQuestion(id, 'timeout'), settings.confirmTimeout * 1000);
  notifyOwner(`${session.title} needs you`, ask.title, id);
  const windowId = await requestWindow(id, 460, 440);
  const entry = pending.get(id);
  if (entry)
    entry.windowId = windowId;
  else if (windowId !== undefined)
    void chrome.windows.remove(windowId).catch(() => {});
  const result = await answer;
  clearTimeout(timer);
  if (result === 'timeout')
    throw new ToolError(`The owner did not answer within ${settings.confirmTimeout} seconds, so it was not done: ${ask.title}`, 'confirm_timeout');
  if (result === 'stopped')
    throw new ToolError('The owner pressed Stop while this was waiting for approval. It was not done.', 'stopped');
  if (result === 'navigated')
    throw new ToolError('The shared tab moved to another page, or stopped being shared, while this was waiting for approval. It was not done. Look at the page again.', 'stale_approval');
  if (result === 'disconnected')
    throw new ToolError('The connection was lost while this was waiting for approval, so it was not done. Ask again if it is still wanted.', 'disconnected');
  return result;
}

chrome.windows.onRemoved.addListener(windowId => {
  // Closing the window is "no".
  for (const [id, p] of pending) {
    if (p.windowId === windowId)
      answerQuestion(id, 'deny');
  }
});
