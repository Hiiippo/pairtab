// Side panel chat: one conversation per agent, kept here. An agent is here only when its profile
// enabled the panel (its adapter proved it holds the chat key). Messages leave only through
// `say`, which the service worker calls for the owner's own panel and nothing else.

import type { ChatFromAgent } from '../../../src/shared/protocol';
import { onRecord, type ActivityEntry } from './activity';
import { ownerDid } from './audit';
import { bridge } from './bridge';
import { sessions } from './sessions';
import type { IconName } from '../ui/icons';

export interface Step { icon: IconName; text: string; time: number }

export type Item =
  /** The owner's own words. `note` says when the agent has not read them yet. */
  | { kind: 'you'; id: string; text: string; time: number; note?: 'unread' | 'undelivered' }
  /** What a run started outside the panel was asked. Display only. */
  | { kind: 'hermes'; text: string; time: number }
  | { kind: 'say'; text: string; time: number }
  | { kind: 'work'; steps: Step[] }
  /** Your own choices and failures: never folded away. */
  | { kind: 'mark'; icon: IconName; text: string; time: number; you: boolean }
  | { kind: 'error'; text: string; time: number };

export interface Request { id: string; conversation: string; command: string; why: string; allow: boolean; cut?: number }

export interface Thread {
  agent: string;
  /** The tab whose panel it is. Without one, a panel page opened by itself. */
  tabId?: number;
  conversation: string;
  items: Item[];
  state: 'idle' | 'working' | 'error' | 'stopped';
  /** Changes when a new conversation starts. */
  run: number;
}

export const TEXT_LIMIT = 20_000;
const ITEMS = 200;
const KEY = 'chat';

let threads: Record<string, Thread> = {};
const cids = new Map<number, string>();
/** Each connected agent's `approvals.mode`, as its adapter last said. */
const modes = new Map<string, string>();
const requests = new Map<string, Request & { agent: string }>();
/** Answered by the owner, waiting for the adapter to say what became of it. */
const answering = new Map<string, Request & { agent: string; chose: boolean }>();
/** Stops pressed while the adapter was away, sent when it is back. */
const owedStops = new Map<string, Set<string>>();
const listeners = new Set<() => void>();
export const onChatChanged = (listener: () => void): void => void listeners.add(listener);

export const ready: Promise<void> = chrome.storage.session.get(KEY).then(s => {
  threads = { ...(s[KEY] as Record<string, Thread> | undefined), ...threads };
}, () => {});

let timer: ReturnType<typeof setTimeout> | undefined;
function changed(): void {
  clearTimeout(timer);
  timer = setTimeout(() => void chrome.storage.session.set({ [KEY]: threads }).catch(() => {}), 200);
  listeners.forEach(l => l());
}

const newId = () => crypto.randomUUID().slice(0, 18);

/** One conversation per agent and tab. */
const keyOf = (agent: string, tabId?: number) => tabId === undefined ? agent : `${agent}\u0000${tabId}`;

function thread(agent: string, tabId?: number): Thread {
  const key = keyOf(agent, tabId);
  return Object.hasOwn(threads, key) ? threads[key] : (threads[key] = { agent, tabId, conversation: newId(), items: [], state: 'idle', run: 1 });
}

const threadsOf = (agent: string) => Object.values(threads).filter(t => t.agent === agent);
const byConversation = (agent: string, conversation: string) => threadsOf(agent).find(t => t.conversation === conversation);
export const names = (): string[] => [...new Set(Object.values(threads).map(t => t.agent))].sort((a, b) => a.localeCompare(b));
export const conversationOf = (agent: string, tabId?: number): string => thread(agent, tabId).conversation;

function push(t: Thread, item: Item): void {
  t.items.push(item);
  if (t.items.length > ITEMS)
    t.items.splice(0, t.items.length - ITEMS);
}

const cidOf = (agent: string): number | undefined => [...cids].find(([, name]) => name === agent)?.[0];
export const connectedAgent = (agent: string): boolean => bridge.connected && cidOf(agent) !== undefined;
export const busy = (agent: string): boolean => threadsOf(agent).some(t => t.state === 'working');
export const pendingRequests = () => [...requests.values()];

/** What the panel of one tab shows: each agent's conversation there. */
export function agents(tabId?: number): Array<Thread & { name: string; connected: boolean; approvals?: string; requests: Request[] }> {
  return names().map(name => {
    const t = thread(name, tabId);
    return { ...t, name, connected: connectedAgent(name), approvals: modes.get(name), requests: pendingRequests().filter(r => r.agent === name && r.conversation === t.conversation) };
  });
}

/** Command requests waiting in the panel of another tab, so they are not missed. */
export function requestsElsewhere(tabId?: number): Array<{ agent: string; tabId?: number; id: string }> {
  return pendingRequests().map(r => ({ agent: r.agent, id: r.id, tabId: byConversation(r.agent, r.conversation)?.tabId }))
    .filter(r => r.tabId !== undefined && r.tabId !== tabId);
}

/** A closed tab ends its conversations. */
export function dropTab(tabId: number): void {
  void ready.then(() => {
    for (const [key, t] of Object.entries(threads)) {
      if (t.tabId !== tabId)
        continue;
      stopTurns(t.agent, t.conversation);
      // Kept under its own name while the agent is here, or it would vanish from the picker.
      delete threads[key];
      thread(t.agent);
    }
    changed();
  });
}

/** Chrome gave the tab another id. */
export function moveTab(removed: number, added: number): void {
  void ready.then(() => {
    for (const [key, t] of Object.entries(threads)) {
      if (t.tabId !== removed)
        continue;
      delete threads[key];
      t.tabId = added;
      threads[keyOf(t.agent, added)] = t;
    }
    changed();
  });
}

function toAgent(cid: number, msg: import('../../../src/shared/protocol').ChatToAgent): void {
  bridge.send({ t: 'msg', cid, msg });
}

function settle(t: Thread): void {
  for (const item of t.items) {
    if (item.kind === 'you' && item.note === 'unread')
      delete item.note;
  }
}

export function fromAgent(cid: number, msg: ChatFromAgent): void {
  void ready.then(() => {
    if (msg.type === 'chat_agent') {
      const name = String(msg.agent).slice(0, 80);
      if (cidOf(name) !== undefined && cidOf(name) !== cid) {
        toAgent(cid, { type: 'chat_refused', error: `Another profile already uses the name "${name}".` });
        return;
      }
      cids.set(cid, name);
      thread(name);
      for (const conversation of owedStops.get(name) ?? [])
        toAgent(cid, { type: 'chat_stop', conversation });
      owedStops.delete(name);
      changed();
      return;
    }
    const agent = cids.get(cid);
    if (agent === undefined)
      return;
    // An answer for a conversation the owner has left finds none.
    const t = 'conversation' in msg ? byConversation(agent, msg.conversation) : undefined;
    if (msg.type === 'chat_mode') {
      modes.set(agent, String(msg.approvals).slice(0, 20));
    } else if (msg.type === 'chat_request_done') {
      settled(agent, msg.id, msg.outcome);
    } else if (msg.type === 'chat_ack') {
      const item = threadsOf(agent).flatMap(x => x.items).find(i => i.kind === 'you' && i.id === msg.id);
      if (item?.kind === 'you') {
        if (msg.how === 'after_step')
          item.note = 'unread';
        else
          delete item.note;
      }
    } else if (!t) {
      return;
    } else if (msg.type === 'chat_reply') {
      if (t.state === 'stopped')
        return;
      settle(t);
      push(t, { kind: 'say', text: String(msg.text), time: Date.now() });
    } else if (msg.type === 'chat_request') {
      // Asked again: an answer on its way never arrived.
      answering.delete(msg.id);
      requests.set(msg.id, { agent, id: msg.id, conversation: msg.conversation, command: String(msg.command), why: String(msg.why), allow: msg.allow === true, cut: Number(msg.cut) || undefined });
    } else if (msg.type === 'chat_state') {
      if (t.state === 'stopped' && msg.state !== 'stopped')
        return;
      t.state = msg.state;
      if (msg.state === 'idle')
        settle(t);
      if (msg.state === 'error') {
        settle(t);
        push(t, { kind: 'error', text: msg.detail ?? 'Hermes reported that the task failed.', time: Date.now() });
      }
    }
    changed();
  });
}

export function disconnected(cid: number): void {
  if (cid === -1) {
    // The requests are asked again when the adapter is back; an old answer is never replayed.
    cids.clear();
    requests.clear();
  } else {
    const agent = cids.get(cid);
    cids.delete(cid);
    for (const [id, r] of requests) {
      if (r.agent === agent)
        requests.delete(id);
    }
  }
  changed();
}

/** The owner's words to one agent. The caller has checked that it was the owner's panel. */
export async function say(agent: string, text: string, options: { tabId?: number; tab?: import('../../../src/shared/protocol').TabContext; resend?: boolean } = {}): Promise<{ ok: boolean; error?: string }> {
  await ready;
  const cid = cidOf(agent);
  if (cid === undefined || !bridge.connected)
    return { ok: false, error: 'That agent is not connected.' };
  text = text.slice(0, TEXT_LIMIT);
  if (!text.trim())
    return { ok: false, error: 'Nothing to send.' };
  const t = thread(agent, options.tabId);
  const id = newId();
  const working = t.state === 'working';
  // A new message is a new instruction: it lifts a Stop, unless another run of the agent is still
  // connected to the browser. That one stays stopped until the owner presses Resume.
  if (sessions.isStopped(agent) && !sessions.globalStop && !sessions.ofAgent(agent).some(s => s.clients.size)) {
    sessions.resumeAgent(agent);
    ownerDid('resume', { agent });
  }
  t.state = 'working';
  push(t, { kind: 'you', id, text, time: Date.now(), ...(working ? { note: 'unread' as const } : {}) });
  ownerDid(options.resend ? 'chat resend' : 'chat send', { agent, textLength: text.length });
  toAgent(cid, { type: 'chat_send', id, conversation: t.conversation, text, tab: options.tab });
  changed();
  return { ok: true };
}

/** "Try again": the owner's last message, once more. */
export async function retry(agent: string, options: { tabId?: number; tab?: import('../../../src/shared/protocol').TabContext } = {}): Promise<{ ok: boolean; error?: string }> {
  await ready;
  const t = threads[keyOf(agent, options.tabId)];
  const last = t && [...t.items].reverse().find(i => i.kind === 'you');
  if (last?.kind !== 'you' || t.state !== 'error')
    return { ok: false, error: 'There is nothing to try again.' };
  return say(agent, last.text, { ...options, resend: true });
}

/** Stops chat turns: all, one agent's, or one conversation. The browser side is stopped by the caller. */
export function stopTurns(agent?: string, conversation?: string): void {
  for (const t of Object.values(threads)) {
    const name = t.agent;
    const asked = () => pendingRequests().some(r => r.agent === name && r.conversation === t.conversation);
    if (agent !== undefined && name !== agent || conversation !== undefined && t.conversation !== conversation || t.state !== 'working' && !asked())
      continue;
    t.state = 'stopped';
    for (const item of t.items) {
      if (item.kind === 'you' && item.note === 'unread')
        item.note = 'undelivered';
    }
    push(t, { kind: 'mark', icon: 'stop', you: true, time: Date.now(), text: `You stopped ${name}` });
    for (const [id, r] of requests) {
      if (r.agent === name && r.conversation === t.conversation)
        requests.delete(id);
    }
    const cid = cidOf(name);
    if (cid !== undefined && bridge.connected)
      toAgent(cid, { type: 'chat_stop', conversation: t.conversation });
    else
      owedStops.set(name, (owedStops.get(name) ?? new Set()).add(t.conversation));
  }
  changed();
}

export async function newConversation(agent: string, tabId?: number): Promise<void> {
  await ready;
  const key = keyOf(agent, tabId);
  if (!Object.hasOwn(threads, key))
    return;
  stopTurns(agent, threads[key].conversation);
  threads[key] = { agent, tabId, conversation: newId(), items: [], state: 'idle', run: threads[key].run + 1 };
  changed();
}

/** A button on a command approval. Never reached by a chat message. */
export function answerRequest(id: string, allow: boolean): boolean {
  const r = requests.get(id);
  const cid = r && cidOf(r.agent);
  if (!r || cid === undefined || allow && !r.allow)
    return false;
  requests.delete(id);
  answering.set(id, { ...r, chose: allow });
  toAgent(cid, { type: 'chat_answer', id, choice: allow ? 'once' : 'deny' });
  changed();
  return true;
}

/** What became of a command request. Only the adapter's word records it as allowed or denied. */
function settled(agent: string, id: string, outcome: 'allowed' | 'denied' | 'expired' | undefined): void {
  const answered = answering.get(id);
  const r = answered ?? requests.get(id);
  if (r?.agent !== agent)
    return;
  answering.delete(id);
  requests.delete(id);
  const done = answered && (outcome === 'allowed' && answered.chose ? 'allow' : outcome === 'denied' && !answered.chose ? 'deny' : undefined);
  if (done)
    ownerDid(done, { agent, label: 'run a command' });
  else if (answered)
    ownerDid('answer too late', { agent, label: 'run a command' });
  else if (outcome !== 'expired')
    return;
  const t = byConversation(agent, r.conversation);
  if (!t)
    return;
  const text = done === 'allow' ? `You allowed ${agent} to run a command, once` : done === 'deny' ? 'You denied: run a command'
    : answered ? 'Your answer did nothing: that request was no longer waiting' : 'A request to run a command expired';
  push(t, { kind: 'mark', icon: done ?? 'alert', you: !!done, time: Date.now(), text });
}

/** The browser step being recorded joins the conversation of its agent. */
onRecord((entry: ActivityEntry) => {
  void ready.then(() => {
    // "builder 2" is the second conversation of builder. A panel conversation's steps are shown in
    // its own tab's panel.
    const panel = sessions.all().find(s => s.title === entry.session && s.conversation);
    const name = Object.hasOwn(threads, entry.session) ? entry.session : entry.session.replace(/ \d+$/, '');
    const t = panel ? byConversation(panel.name, panel.conversation!) : threads[name];
    if (!t)
      return;
    // A Stop that ended a chat turn already has its line.
    if (entry.icon === 'stop' && t.state === 'stopped')
      return;
    const last = t.items[t.items.length - 1];
    if (entry.you || !entry.ok)
      push(t, { kind: 'mark', icon: entry.icon, text: entry.summary, time: entry.time, you: !!entry.you });
    else if (last?.kind === 'work')
      last.steps.push({ icon: entry.icon, text: entry.summary, time: entry.time });
    else
      push(t, { kind: 'work', steps: [{ icon: entry.icon, text: entry.summary, time: entry.time }] });
    changed();
  });
});

/** A browser call of a run started elsewhere: its instruction is shown once. */
export function fromHermes(agent: string, instruction: string): void {
  void ready.then(() => {
    if (!Object.hasOwn(threads, agent) || busy(agent))
      return;
    const t = threads[agent];
    const text = instruction.slice(0, 300);
    const shown = [...t.items].reverse().find(i => i.kind === 'hermes' || i.kind === 'you');
    if (shown?.kind === 'hermes' && shown.text === text)
      return;
    push(t, { kind: 'hermes', text, time: Date.now() });
    changed();
  });
}
