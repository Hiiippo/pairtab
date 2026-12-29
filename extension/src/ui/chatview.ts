// The chat view of the side panel: agent picker, conversation, active agents and message box.
// It decides nothing about safety: the service worker checks every message again.

import { commandCard, type Button, type Card } from './cards';
import { icon, type IconName } from './icons';
import { rich } from './rich';
import { el, request, send } from './view';

export interface Step { icon: IconName; text: string; time: number }
export type Item =
  | { kind: 'you'; id: string; text: string; time: number; note?: 'unread' | 'undelivered' }
  | { kind: 'hermes'; text: string; time: number }
  | { kind: 'say'; text: string; time: number }
  | { kind: 'work'; steps: Step[] }
  | { kind: 'mark'; icon: IconName; text: string; time: number; you: boolean }
  | { kind: 'error'; text: string; time: number };
export interface ChatAgent {
  name: string; connected: boolean; state: 'idle' | 'working' | 'error' | 'stopped'; run: number; items: Item[];
  approvals?: string;
  requests: Array<{ id: string; command: string; why: string; allow: boolean; cut?: number }>;
  conversation: string;
}
export interface BrowserAgent { id: string; title: string; state: string; tabs: unknown[]; now?: string; conversation?: string; sharedTab?: number }
export interface Question { id: string; sessionId: string; agent: string; card: Card; buttons: Button[] }
export interface ChatState {
  connected: boolean; offline: boolean; stoppedAll?: string;
  chat: ChatAgent[]; sessions: BrowserAgent[]; questions: Question[];
  /** Only in the panel of a tab: what of that tab is shared, and requests waiting in other tabs. */
  share?: { shared: boolean; agent?: string; host?: string; why?: string; canShare?: boolean };
  elsewhere?: Array<{ agent: string; tabId?: number; id: string }>;
}

type Look = 'idle' | 'working' | 'waiting' | 'reconnecting' | 'stopped' | 'error' | 'off';
const WORD: Record<Look, string> = {
  idle: 'Idle', working: 'Working', waiting: 'Waiting for you', reconnecting: 'Reconnecting',
  stopped: 'Stopped by you', error: 'Something went wrong', off: 'Not connected',
};
const SHORT: Partial<Record<Look, string>> = { waiting: 'Needs you', stopped: 'Stopped', error: 'Problem' };

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const clock = (time: number) => new Date(time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
/** "builder 2" is the second conversation of builder. */
const base = (title: string) => title.replace(/ \d+$/, '');
const named = (name: string) => el('bdi', {}, name);

let selected: string | undefined;
let view: 'chat' | 'activity' | undefined;
let open = false;
let asking = false;
let last: ChatState | undefined;
let shownConversation = '';
let stick = true;
const drafts = new Map<string, string>();
const unfolded = new Set<string>();
const announced = new Map<string, number>();
let redraw = () => {};

const current = () => last?.chat.find(a => a.name === selected);
const say = (text: string) => { $('live').textContent = text; };
/** In a tab's panel, the browser session of this conversation only; other work has its own row. */
const sessionsOf = (s: ChatState, name: string) => {
  const conversation = s.share && s.chat.find(a => a.name === name)?.conversation;
  return s.sessions.filter(a => (a.title === name || base(a.title) === name) && (!s.share || a.conversation === conversation));
};
const questionsOf = (s: ChatState, name: string) => {
  const own = s.share && new Set(sessionsOf(s, name).map(a => a.id));
  return s.questions.filter(q => (q.agent === name || base(q.agent) === name) && (!own || own.has(q.sessionId)));
};

interface LookInfo { key: Look; live: boolean; holds: boolean; doing: string }

function look(s: ChatState, a: ChatAgent): LookInfo {
  const own = sessionsOf(s, a.name);
  const holds = own.some(x => x.state === 'working');
  const active = a.state === 'working' || holds;
  const key: Look = !s.connected ? (s.offline ? 'off' : 'reconnecting')
    : questionsOf(s, a.name).length || a.requests.length ? 'waiting'
    : a.state === 'stopped' || own.some(x => x.state === 'stopped') && a.state !== 'working' ? 'stopped'
    : a.state === 'error' || own.some(x => x.state === 'error') ? 'error'
    : active ? 'working'
    : a.connected ? 'idle' : 'off';
  const live = key === 'working' || key === 'waiting' || key === 'reconnecting' && active;
  const doing = key === 'waiting' ? 'Nothing happens until you choose.'
    : key === 'reconnecting' ? (live ? 'Paused. This will come back by itself.' : '')
    : live ? own.find(x => x.state === 'working')?.now ?? 'Working on your message' : '';
  return { key, live, holds, doing };
}

/** The closed frame means an agent holds a page; work without one shows the reply glyph. */
function glyph(l: LookInfo, size = 16): SVGElement {
  const name = l.key === 'off' ? 'state-reconnecting' : l.key === 'working' && !l.holds ? 'reply' : `state-${l.key}`;
  return icon(name as IconName, size);
}

function button(attrs: Record<string, string>, onClick: (event: MouseEvent) => void, ...children: Array<Node | string>): HTMLElement {
  const b = el('button', { type: 'button', ...attrs }, ...children);
  b.addEventListener('click', onClick);
  return b;
}

const chat = (message: Record<string, unknown>) => send({ type: 'hb-chat', ...message }).then(r => { redraw(); return r; });

const stop = (name: string) => void chat({ action: 'stop', agent: name });

function stopButton(name: string, onClick: () => void): HTMLElement {
  return button({ class: 'btn solid tall', 'data-action': 'stop-agent', 'data-key': `chat-stop:${name}`, 'aria-label': `Stop ${name}` }, onClick, icon('stop'), 'Stop');
}

/** "Go to tab": the owner's own click is the only thing that moves them. */
const goTo = (tabId: number) => void chrome.tabs.update(tabId, { active: true })
  .then(t => t && chrome.windows.update(t.windowId, { focused: true })).catch(() => {});

function shareLine(s: ChatState): void {
  const target = $('share'), share = s.share;
  target.hidden = !share;
  patch(target, share ?? null, () => {
    if (!share)
      return [];
    const words = share.shared
      ? [el('p', {}, 'This tab is shared with ', named(share.agent!), share.host ? ` (${share.host})` : '', '. ', share.why ?? 'Close the panel or take the tab out of its group to stop.')]
      : [el('p', {}, 'This tab is not shared. ', share.why ?? '')];
    return share.canShare && !share.shared
      ? [...words, button({ class: 'btn sm', 'data-action': 'share', 'data-key': 'share' }, () => void chat({ action: 'share' }), 'Share this tab')]
      : words;
  });
}

function choose(name: string): void {
  selected = name;
  if (last?.share)
    void chat({ action: 'select', agent: name });
  view = 'chat';
  open = asking = false;
  stick = true;
  redraw();
  if (!$('comp').hidden)
    $('msg').focus();
}

/** Replaces a region only when it changed, keeping focus on the same control. */
function patch(target: HTMLElement, signature: unknown, build: () => Array<Node | string>): void {
  const sig = JSON.stringify(signature);
  if (target.dataset.sig === sig)
    return;
  const on = document.activeElement as HTMLElement | null;
  const key = on && target.contains(on) ? on.dataset.key : undefined;
  target.dataset.sig = sig;
  target.replaceChildren(...build());
  if (key)
    target.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
}

function bar(s: ChatState, a: ChatAgent | undefined): void {
  const l = a && look(s, a);
  patch($('c-bar'), [a?.name, l, view, open, s.chat.length], () => {
    const there = view === 'activity';
    const word = l ? SHORT[l.key] ?? WORD[l.key] : '';
    const pick = a && l
      ? button({ class: 'pick', 'data-state': l.key, 'data-key': 'pick', 'aria-expanded': String(open), 'aria-controls': 'sheet', 'aria-label': `Agent: ${a.name}, ${word}. Change agent` },
        () => { open = !open; redraw(); if (open) $('sheet').querySelector<HTMLElement>('[aria-current="true"]')?.focus(); },
        glyph(l), el('bdi', { class: 'pick-name cut' }, a.name), el('span', { class: 'pick-state' }, word), turn())
      : el('p', { class: 'bar-none' }, 'No agents yet');
    const toggle = button({ class: 'bar-btn', 'data-key': 'view', 'data-view': there ? 'chat' : 'activity', title: there ? 'Chat' : 'Activity' },
      () => { view = there ? 'chat' : 'activity'; open = false; redraw(); },
      icon(there ? 'chat' : 'activity'), el('span', {}, there ? 'Chat' : 'Activity'));
    const fresh = a ? button({ class: 'bar-btn', 'data-key': 'new', title: 'New conversation', 'aria-label': 'New conversation' }, () => {
      if (look(last!, current()!).live) {
        asking = true;
        redraw();
        $('c-ask').querySelector('button')?.focus();
      } else {
        startNew();
      }
    }, icon('new'), el('span', {}, 'New')) : undefined;
    return [pick, toggle, ...(fresh ? [fresh] : [])];
  });
}

const turn = () => {
  const i = icon('expand');
  i.classList.add('turn-icon');
  return i;
};

function startNew(): void {
  asking = false;
  stick = true;
  drafts.delete(selected!);
  void chat({ action: 'new', agent: selected }).then(() => $('msg').focus());
}

function sheet(s: ChatState): void {
  const target = $('sheet');
  target.hidden = !open;
  patch(target, open ? [selected, s.chat.map(a => [a.name, look(s, a)])] : null, () => !open ? [] : [
    el('ul', { role: 'list', 'aria-label': 'Agents' }, ...s.chat.map(a => {
      const l = look(s, a), on = a.name === selected;
      return el('li', { class: 'ag', 'data-state': l.key },
        button({ class: 'ag-pick', 'data-agent': a.name, 'data-key': `agent:${a.name}`, ...(on ? { 'aria-current': 'true' } : {}) }, () => choose(a.name),
          glyph(l), el('span', { class: 'od-field' }, named(a.name), el('span', { class: 'ag-state' }, el('b', {}, WORD[l.key]), l.doing ? `. ${l.doing}` : '')),
          on ? icon('allow') : el('span')),
        ...(l.live ? [stopButton(a.name, () => stop(a.name))] : []));
    })),
    el('p', { class: 'sheet-note' }, 'Agents come from Hermes. Add or rename them there.'),
  ]);
}

function hint(s: ChatState, a: ChatAgent): string {
  const l = look(s, a);
  if (l.key === 'off')
    return 'You can write now and send when Hermes is back.';
  if (l.key === 'reconnecting')
    return 'You can keep writing. Send works again once connected.';
  if (l.key === 'waiting')
    return 'A message can’t approve this. Use the buttons in the request.';
  if (l.live)
    return `${a.name} will read a new message after this step.`;
  if (s.stoppedAll)
    return 'All agents are stopped. To let them use the browser again, press Resume all in Activity.';
  if (l.key === 'stopped')
    return `Send a message to give ${a.name} something new to do.`;
  return 'Enter sends. Shift+Enter starts a new line.';
}

const steps = (list: Step[]) => el('ol', { class: 'log steps' }, ...list.map(x => el('li', {}, icon(x.icon), el('span', {}, x.text), el('time', {}, clock(x.time)))));

function who(name: Node | string, time: number, small?: string): HTMLElement {
  return el('h2', { class: 'who' }, name, ...(small ? [el('small', {}, small)] : []), el('time', {}, clock(time)));
}

function itemNode(a: ChatAgent, item: Item, key: string, live: boolean): HTMLElement {
  switch (item.kind) {
    case 'you':
      return el('div', { class: 'turn you' }, who('You', item.time), el('div', { class: 'said', dir: 'auto' }, item.text),
        ...(item.note ? [el('p', { class: 'turn-note' }, item.note === 'unread' ? `${a.name} hasn’t read this yet` : 'Not read. Stopped before it was delivered.')] : []));
    case 'hermes':
      return el('div', { class: 'turn you' }, who('Instruction', item.time, 'from Hermes'), el('div', { class: 'said', dir: 'auto' }, item.text));
    case 'say': {
      const said = el('div', { class: 'said', dir: 'auto' });
      said.append(rich(item.text, say));
      return el('div', { class: 'turn' }, who(named(a.name), item.time), said);
    }
    case 'work': {
      const n = item.steps.length, count = `${n} ${n === 1 ? 'step' : 'steps'}`, latest = item.steps[n - 1];
      const expanded = unfolded.has(key);
      const fold = button({ class: 'fold', 'data-key': `fold:${key}`, 'aria-expanded': String(expanded) },
        () => { if (!unfolded.delete(key)) unfolded.add(key); redraw(); },
        icon(live ? latest.icon : 'activity'),
        el('span', { class: 'od-field' }, el('span', {}, live ? latest.text : `${count} in the browser`), el('small', {}, live ? `${count} so far` : latest.text)),
        turn());
      return el('div', { class: 'turn slim' }, el('div', {}, fold, ...(expanded ? [steps(item.steps)] : [])));
    }
    case 'mark':
      return el('div', { class: 'turn slim' }, el('ol', { class: 'log mark' }, el('li', item.you ? { class: 'you' } : {}, icon(item.icon), el('span', {}, item.text), el('time', {}, clock(item.time)))));
    case 'error':
      return el('div', { class: 'turn' }, el('section', { class: 'hold', 'data-state': 'error' },
        el('div', { class: 'hold-top' }, icon('state-error', 18), el('h2', {}, `${a.name} couldn’t finish`)),
        el('p', {}, item.text),
        button({ class: 'btn tall', 'data-action': 'retry', 'data-key': `retry:${key}` }, event => { if (event.isTrusted) void chat({ action: 'retry', agent: a.name }); }, 'Try again'),
        el('p', { class: 'sub' }, 'This sends your last message again. Steps already taken aren’t undone.')));
  }
}

function requestNode(card: Card, id: string, buttons: Button[], answer: (value: string) => void): HTMLElement {
  return el('div', { class: 'turn' }, el('section', { class: 'hold', 'data-state': 'waiting', 'aria-label': 'Request' },
    request(card, { actions: { id, buttons, answer } })));
}

function empty(a: ChatAgent | undefined): HTMLElement {
  return el('div', { class: 'turn' }, el('section', { class: 'hold', 'data-state': 'idle' },
    el('p', { class: 'now' }, ...(a ? ['What should ', named(a.name), ' do?'] : ['No agents yet'])),
    el('p', { class: 'sub' }, a ? 'Ask a question, or give it a job in this browser. Agents can also start from Hermes, with this panel closed.'
      : 'Turn on the side panel for an agent in Hermes and it will appear here.')));
}

/** Touches only what changed, so open links, selections and focus survive. */
function conversation(s: ChatState, a: ChatAgent | undefined): void {
  const log = $('c-log');
  const id = a ? `${a.name}/${a.run}` : '';
  if (id !== shownConversation) {
    shownConversation = id;
    log.replaceChildren();
    unfolded.clear();
    stick = true;
  }
  log.setAttribute('aria-label', a ? `Conversation with ${a.name}` : 'Conversation');
  const rows: Array<{ sig: string; build: () => HTMLElement; asks?: boolean }> = [];
  if (a) {
    const busy = look(s, a).live;
    a.items.forEach((item, i) => {
      const key = `${id}/${i}`;
      const live = item.kind === 'work' && busy && i === a.items.length - 1;
      rows.push({ sig: JSON.stringify([key, item, live, item.kind === 'work' && unfolded.has(key)]), build: () => itemNode(a, item, key, live) });
    });
    for (const r of a.requests) {
      rows.push({ sig: `req:${r.id}`, asks: true, build: () => requestNode(
        commandCard(a.name, r),
        r.id, r.allow ? [['deny', 'Deny'], ['allow', 'Allow once']] : [['deny', 'Deny']], value => void chat({ action: 'answer', id: r.id, answer: value })) });
    }
    for (const q of questionsOf(s, a.name)) {
      rows.push({ sig: `q:${q.id}`, asks: true, build: () => requestNode(q.card, q.id, q.buttons, value => void send({ type: 'hb-answer', id: q.id, answer: value }).then(() => redraw())) });
    }
  }
  if (!rows.length)
    rows.push({ sig: `empty:${id}`, build: () => empty(a) });
  let newRequest: HTMLElement | undefined;
  rows.forEach((row, i) => {
    const old = log.children[i] as HTMLElement | undefined;
    if (old?.dataset.sig === row.sig)
      return;
    const focused = old?.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.key : undefined;
    const node = row.build();
    node.dataset.sig = row.sig;
    if (row.asks)
      newRequest = node;
    if (old)
      old.replaceWith(node);
    else
      log.append(node);
    if (focused)
      node.querySelector<HTMLElement>(`[data-key="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
  });
  while (log.children.length > rows.length)
    log.lastElementChild!.remove();
  // A request starts at its question.
  if (stick)
    log.scrollTop = newRequest ? newRequest.offsetTop : log.scrollHeight;

  // A finished reply is announced once.
  if (a) {
    const count = a.items.filter(i => i.kind === 'say').length;
    if (count > (announced.get(id) ?? count)) {
      const reply = [...a.items].reverse().find(i => i.kind === 'say') as { text: string };
      say(`${a.name} replied. ${reply.text.slice(0, 200)}`);
    }
    announced.set(id, count);
  }
}

function strip(state: Look, mark: SVGElement, name: string, word: string, doing: string, ...buttons: HTMLElement[]): HTMLElement {
  return el('div', { class: 'strip', 'data-state': state }, mark,
    el('div', { class: 'strip-t' }, el('p', { class: 'strip-who' }, ...(name ? [el('bdi', { class: 'cut' }, name)] : []), el('span', {}, word)),
      ...(doing ? [el('p', { class: 'strip-now od-clamp-2' }, doing)] : [])),
    ...(buttons.length ? [el('div', { class: 'strip-b' }, ...buttons)] : []));
}

/** Every active agent, not only the one you're talking to. */
function strips(s: ChatState): void {
  const rows: Array<{ sig: unknown; first: number; build: () => HTMLElement }> = [];
  for (const a of s.chat) {
    const l = look(s, a);
    if (!l.live || view === 'activity' && a.name === selected)
      continue;
    const here = a.name === selected;
    rows.push({ sig: [a.name, l, here], first: here ? 0 : l.key === 'waiting' ? 1 : 2, build: () => {
      const go = l.key !== 'waiting' ? [] : here
        ? [button({ class: 'btn tall', 'data-action': 'show-request', 'data-key': 'show-request' }, () => {
          const first = $('c-log').querySelector<HTMLElement>('.req button');
          first?.scrollIntoView({ block: 'nearest' });
          first?.focus({ preventScroll: true });
        }, 'Show request')]
        : [button({ class: 'btn tall', 'data-action': 'review', 'data-key': `review:${a.name}`, 'aria-label': `Review the request from ${a.name}` }, () => choose(a.name), 'Review')];
      return strip(l.key, glyph(l, 18), a.name, WORD[l.key], l.doing, ...go, stopButton(a.name, () => stop(a.name)));
    } });
  }
  // Work that is not this panel's conversation (another tab's, or started outside the panel, or by
  // an agent without chat): seen and stopped here too.
  for (const b of s.sessions) {
    const covered = s.chat.some(a => (a.name === b.title || a.name === base(b.title)) && (!s.share || a.conversation === b.conversation && look(s, a).live));
    if (view === 'activity' || covered || b.state !== 'working' && b.state !== 'waiting')
      continue;
    const state = b.state as Look;
    rows.push({ sig: [b.id, b.state, b.now, b.sharedTab], first: 3, build: () => strip(state, icon(`state-${state}` as IconName, 18), b.title, WORD[state], b.now ?? '',
      ...(state === 'waiting' ? [button({ class: 'btn tall', 'data-key': `review:${b.id}` }, () => { view = 'activity'; redraw(); }, 'Review')] : []),
      ...(b.sharedTab !== undefined ? [button({ class: 'btn tall', 'data-action': 'go-to-tab', 'data-key': `go:${b.id}` }, () => goTo(b.sharedTab!), 'Go to tab')] : []),
      stopButton(b.title, () => void send({ type: 'hb-stop', sessionId: b.id }).then(() => redraw()))) });
  }
  for (const r of s.elsewhere ?? []) {
    rows.push({ sig: ['elsewhere', r.id], first: 1, build: () => strip('waiting', icon('state-waiting', 18), r.agent, WORD.waiting, 'A request is waiting in the panel of another tab.',
      button({ class: 'btn tall', 'data-action': 'go-to-tab', 'data-key': `go:${r.id}` }, () => goTo(r.tabId!), 'Go to tab')) });
  }
  rows.sort((a, b) => a.first - b.first);
  const more = rows.length > 2 ? rows.length - 1 : 0;
  const offline = view !== 'activity' && !s.connected && !rows.length;
  patch($('c-strips'), [rows.map(r => r.sig), offline, s.offline], () => {
    if (offline) {
      return [strip('reconnecting', icon('state-reconnecting', 18), '', s.offline ? 'Hermes isn’t running' : 'Reconnecting',
        s.offline ? 'This will connect by itself when it is.' : 'The connection will come back by itself.')];
    }
    return [...rows.slice(0, more ? 1 : 2).map(r => r.build()),
      ...(more ? [strip('working', icon('state-working', 18), '', `${more} more agents active`, '',
        button({ class: 'btn tall', 'data-key': 'show-agents' }, () => { open = true; redraw(); }, 'Show agents'))] : [])];
  });
}

function composer(s: ChatState, a: ChatAgent | undefined): void {
  $('comp').hidden = view !== 'chat' || !a;
  if (!a)
    return;
  const text = $<HTMLTextAreaElement>('msg');
  $('msg-label').textContent = `Message ${a.name}`;
  $('msg-h').textContent = hint(s, a);
  const loose = a.connected && a.approvals !== undefined && a.approvals !== 'manual';
  $('msg-mode').hidden = !loose;
  $('msg-mode').textContent = loose ? `Some commands run without asking (approvals.mode: ${a.approvals}).` : '';
  $('send').setAttribute('aria-disabled', String(!s.connected || !a.connected));
  if (text.dataset.agent !== a.name) {
    text.dataset.agent = a.name;
    text.value = drafts.get(a.name) ?? '';
    grow();
  }
}

function grow(): void {
  const text = $<HTMLTextAreaElement>('msg');
  text.style.height = 'auto';
  text.style.height = `${Math.min(text.scrollHeight + 2, 132)}px`;
}

/** Only the owner's own key press or click reaches this. */
async function submit(): Promise<void> {
  const a = current(), text = $<HTMLTextAreaElement>('msg');
  const value = text.value.trim();
  if (!a || !value || !last?.connected || !a.connected)
    return; // the draft stays
  text.value = '';
  drafts.delete(a.name);
  grow();
  stick = true;
  const result = await chat({ action: 'send', agent: a.name, text: value });
  if (result?.ok) {
    say('Sent');
  } else if (!text.value) {
    text.value = value;
    drafts.set(a.name, value);
    say(result?.error ?? 'Not sent');
  }
}

export function installChat(refresh: () => void): void {
  redraw = refresh;
  const text = $<HTMLTextAreaElement>('msg');
  text.addEventListener('input', () => { drafts.set(selected!, text.value); grow(); });
  text.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing)
      return;
    event.preventDefault();
    if (event.isTrusted && !event.repeat)
      void submit();
  });
  $('send').addEventListener('click', event => { if (event.isTrusted) void submit(); });
  const log = $('c-log');
  log.addEventListener('scroll', () => { stick = log.scrollHeight - log.scrollTop - log.clientHeight < 48; aim(); });
  // A narrower panel or a taller footer can push a request out of sight without any new state.
  new ResizeObserver(() => {
    if (stick && !log.querySelector('.req'))
      log.scrollTop = log.scrollHeight;
    aim();
  }).observe(log);
  $('newest').addEventListener('click', () => { stick = true; log.scrollTop = log.scrollHeight; log.focus({ preventScroll: true }); aim(); });
  $('new-no').addEventListener('click', () => { asking = false; redraw(); $('c-bar').querySelector<HTMLElement>('[data-key="new"]')?.focus(); });
  $('new-yes').addEventListener('click', startNew);
  document.addEventListener('keydown', event => {
    if (open && $('sheet').contains(event.target as Node) && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      const all = [...$('sheet').querySelectorAll<HTMLElement>('.ag-pick')];
      const i = all.indexOf((event.target as Element).closest('.ag')!.querySelector<HTMLElement>('.ag-pick')!);
      all[{ ArrowDown: Math.min(i + 1, all.length - 1), ArrowUp: Math.max(i - 1, 0), Home: 0, End: all.length - 1 }[event.key as 'End']].focus();
    } else if (event.key === 'Escape' && (open || asking)) {
      event.preventDefault();
      const from = open ? 'pick' : 'new';
      open = asking = false;
      redraw();
      $('c-bar').querySelector<HTMLElement>(`[data-key="${from}"]`)?.focus();
    }
  });
  // Escape in a request denies, skips or closes it.
  log.addEventListener('keydown', event => {
    const req = (event.target as Element).closest('.req');
    if (event.key !== 'Escape' || !req)
      return;
    event.preventDefault();
    req.querySelector<HTMLButtonElement>('[data-answer="deny"], [data-answer="skip"]')?.click();
  });
}

function aim(): void {
  const log = $('c-log'), req = log.querySelector('.req button');
  const box = log.getBoundingClientRect(), r = req?.getBoundingClientRect();
  const show = $('c-strips').querySelector<HTMLElement>('[data-action="show-request"]');
  if (show)
    show.hidden = !r || r.top >= box.top && r.bottom <= box.bottom;
  $('newest').hidden = stick || !!req || view !== 'chat';
}

/** Draws the chat parts for a state; returns which view the panel is on. */
export function renderChat(s: ChatState): 'chat' | 'activity' {
  last = s;
  if (!selected || !s.chat.some(a => a.name === selected))
    selected = s.chat.find(a => a.name === s.share?.agent)?.name ?? s.chat[0]?.name;
  shareLine(s);
  // Chat is what the panel opens on, once an agent has it.
  view ??= s.chat.length ? 'chat' : undefined;
  const shown = view ?? 'activity';
  const a = current();
  bar(s, a);
  $('chat-h').textContent = shown === 'activity' ? 'Activity' : a ? `Chat with ${a.name}` : 'Chat';
  sheet(s);
  if (asking && (!a || !look(s, a).live))
    asking = false;
  $('c-ask').hidden = !asking;
  if (asking && a)
    $('ask-t').replaceChildren(named(a.name), ' is still busy. Starting a new conversation will stop it.');
  $('c-log').hidden = shown !== 'chat';
  $('body').hidden = shown === 'chat';
  if (shown === 'chat')
    conversation(s, a);
  strips(s);
  composer(s, a);
  aim();
  return shown;
}
