// Side panel: watch, answer and stop. It is never required for the agent to work.

import { blockedCard, type Button, type Card } from './cards';
import { installChat, renderChat } from './chatview';
import { renderGate, type GateView } from './gate';
import { icon, logoMark, type IconName } from './icons';
import { NOTICE } from './notice-text';
import { el, request, send } from './view';

type State = 'idle' | 'working' | 'waiting' | 'reconnecting' | 'stopped' | 'error';

interface Agent {
  id: string; title: string; state: State; stopped?: string; now?: string; detail?: string;
  blocked?: { host: string; why: string };
  tabs: Array<{ id: number; title?: string; host: string; active: boolean }>;
}
interface Question { id: string; sessionId: string; card: Card; buttons: Button[] }

const $ = (id: string) => document.getElementById(id)!;
let previous = '';
let said = '';
let shownGate: GateView | null = null;
/** "Read the notice" was pressed after an earlier "Not now". */
let reviewing = false;

const HEADING: Record<State, string> = {
  idle: 'Idle', working: 'Working', waiting: 'Waiting for you', reconnecting: 'Reconnecting', stopped: 'Stopped by you', error: 'Something went wrong',
};
const IDLE_TEXT = 'When an agent starts work in this browser, you’ll see it here. There’s nothing to start or connect.';
const OFFLINE_TEXT = 'Hermes isn’t running. This will connect by itself when it is.';

/** Agents whose profile takes chat messages: the copy says so. */
let chatting = new Set<string>();

function nowText(a: Agent): string {
  switch (a.state) {
    case 'idle': return 'Not doing anything in this browser right now.';
    case 'working': return a.now ?? 'Thinking about the next step';
    case 'waiting': return 'Waiting for you';
    case 'reconnecting': return `${a.title} is paused. The connection will come back by itself.`;
    case 'stopped': return chatting.has(a.title)
      ? `${a.title} has let go of your tabs. To let it carry on, send it a message in Chat, or press Resume and give it a new instruction in Hermes.`
      : `${a.title} has let go of your tabs. To let it carry on, press Resume, then give it a new instruction in Hermes.`;
    case 'error': return `${a.title} couldn’t carry on with this page, so it stopped and let go. It will report this in Hermes.`;
  }
}

function actionButton(label: string, action: string, key: string, onClick: () => void, cls = 'btn sm'): HTMLElement {
  const b = el('button', { type: 'button', class: cls, 'data-action': action, 'data-key': key }, label);
  b.addEventListener('click', onClick);
  return b;
}

const act = (message: Record<string, unknown>) => void send(message).then(() => refresh());

function hold(state: State, heading: string, agent: string | undefined, ...body: Array<Node | undefined>): HTMLElement {
  return el('section', { class: 'hold', 'data-state': state, 'aria-label': agent ? `Status of ${agent}` : 'Status' },
    el('div', { class: 'hold-top' }, icon(`state-${state}` as IconName, 18), el('h1', {}, heading),
      agent ? el('span', { class: 'agent' }, 'Agent ', el('b', {}, agent)) : undefined),
    ...body.filter((n): n is Node => !!n));
}

function agentSection(a: Agent, questions: Question[], several: boolean): HTMLElement {
  const mine = a.state === 'reconnecting' || a.state === 'stopped' ? [] : questions.filter(q => q.sessionId === a.id);
  const requests = mine.map(q => request(q.card, {
    actions: { id: q.id, buttons: q.buttons, answer: value => act({ type: 'hb-answer', id: q.id, answer: value }) },
  }));
  for (const [i, r] of requests.entries())
    r.dataset.question = mine[i].id;
  if (a.blocked && !requests.length) {
    requests.push(request(blockedCard(a.title, a.blocked.host, a.blocked.why), {
      actions: { id: `blocked:${a.id}:${a.blocked.host}`, buttons: [['ok', 'Got it']], answer: () => act({ type: 'hb-dismiss', sessionId: a.id }) },
    }));
  }
  const controls = el('div', { class: 'hold-act' },
    a.stopped ? actionButton('Resume', 'resume', `resume:${a.id}`, () => act({ type: 'hb-resume', sessionId: a.id })) : undefined,
    // With one agent the footer's Stop is enough; with several each gets its own.
    several && !a.stopped ? actionButton(`Stop ${a.title}`, 'stop', `stop:${a.id}`, () => act({ type: 'hb-stop', sessionId: a.id })) : undefined);
  const tabs = a.tabs.length ? el('section', { class: 'sec' },
    el('h2', {}, a.tabs.length === 1 ? `Tab ${a.title} controls` : `${a.tabs.length} tabs ${a.title} controls`),
    el('ul', {}, ...a.tabs.map(t => {
      const title = t.title || '(no title)';
      return el('li', { class: 'tabrow' },
        el('span', { class: 'fav', 'aria-hidden': 'true' }, (t.host[0] ?? '·').toUpperCase()),
        el('div', { class: 'od-field' }, el('span', { class: 'od-truncate', title }, title), el('span', { class: 'host od-truncate', title: t.host }, t.host)),
        t.active ? el('span', { class: 'inview' }, 'In view') : showButton(t.id, title));
    }))) : undefined;
  return el('div', { class: 'stack', 'data-session': a.title },
    hold(a.state, HEADING[a.state], a.title,
      ...(requests.length ? requests : [el('p', { class: 'now' }, nowText(a))]),
      a.detail ? el('details', {}, el('summary', {}, 'Technical details'), el('code', {}, a.detail)) : undefined,
      controls.childElementCount ? controls : undefined),
    tabs);
}

function showButton(tabId: number, title: string): HTMLElement {
  const b = el('button', { type: 'button', class: 'btn sm', 'aria-label': `Show tab: ${title}`, 'data-key': `show:${tabId}` }, 'Show');
  b.addEventListener('click', () => void chrome.tabs.update(tabId, { active: true })
    .then(t => t && chrome.windows.update(t.windowId, { focused: true }))
    .then(() => refresh()));
  return b;
}

async function refresh(): Promise<void> {
  const state = await send({ type: 'hb-state' }).catch(() => undefined);
  if (!state?.sessions)
    return;
  const snapshot = JSON.stringify(state);
  if (snapshot === previous)
    return;
  previous = snapshot;
  const gate: GateView | null = state.notice.accepted ? null : state.notice.later && !reviewing ? 'later' : 'ask';
  $('panel').hidden = !!gate;
  $('gate').hidden = !gate;
  if (gate !== shownGate) {
    shownGate = gate;
    if (gate)
      renderGate($('gate'), gate, { accept: () => void decide('accept'), later: () => void decide('later'), review: () => { reviewing = true; previous = ''; void refresh(); } });
    if (gate === 'later')
      $('live').textContent = said = `Not accepted yet. ${NOTICE.later}`;
  }
  if (gate)
    return;

  const overall: State = state.state;
  document.body.dataset.state = overall;
  const conn = state.connected ? 'on' : state.offline ? 'off' : 'retry';
  $('conn').dataset.conn = conn;
  $('conn-text').textContent = { on: 'Connected', retry: 'Reconnecting', off: 'Not connected' }[conn];

  const body = $('body');
  const top = body.scrollTop;
  const focused = (document.activeElement as HTMLElement | null)?.dataset?.key;

  // Agents with nothing to show (no tab, nothing asked, not stopped) stay out of the way.
  chatting = new Set(state.chat.map((a: { name: string }) => a.name));
  const agents: Agent[] = state.sessions.filter((a: Agent) => a.tabs.length || a.stopped || a.blocked || a.state !== 'idle');
  const several = agents.length > 1;
  const resumeAll = state.stoppedAll
    ? actionButton('Resume all', 'resume', 'resume:all', () => act({ type: 'hb-resume' }), 'btn') : undefined;
  if (!agents.length) {
    const idle: State = !state.connected ? 'reconnecting' : state.stoppedAll ? 'stopped' : 'idle';
    $('agents').replaceChildren(hold(idle, idle === 'reconnecting' ? (state.offline ? 'Waiting for Hermes' : 'Reconnecting') : HEADING[idle], undefined,
      el('p', { class: 'now' }, idle === 'reconnecting' ? (state.offline ? OFFLINE_TEXT : 'The connection to Hermes will come back by itself.') : idle === 'stopped' ? 'All agents are stopped.' : IDLE_TEXT), resumeAll));
  } else {
    $('agents').replaceChildren(...agents.map(a => agentSection(a, state.questions, several)), ...(resumeAll ? [resumeAll] : []));
  }

  // Stop is always in reach while an agent is active; the footer goes away when there is nothing to stop.
  // In the chat view the active agents' own rows do that.
  const view = renderChat(state);
  const active = view === 'chat' ? [] : agents.filter(a => !a.stopped);
  const foot = $('foot');
  foot.hidden = !active.length;
  delete foot.dataset.session;
  if (active.length) {
    const one = active.length === 1 ? active[0] : undefined;
    if (one && !several)
      foot.dataset.session = one.title;
    const stop = actionButton('', 'stop', 'stop:foot', () => act(one && !several ? { type: 'hb-stop', sessionId: one.id } : { type: 'hb-stop' }), 'btn solid lg');
    stop.id = 'stop';
    stop.append(icon('stop'), one && !several ? `Stop ${one.title}` : 'Stop all agents');
    foot.replaceChildren(stop);
  } else {
    foot.replaceChildren();
  }

  $('activity').replaceChildren(state.activity.length
    ? el('ol', { class: 'log' }, ...state.activity.slice().reverse().slice(0, 200).map((l: any) => el('li', l.you ? { class: 'you' } : {},
      icon(l.icon),
      el('span', {}, several && !l.you ? `${l.session}: ${l.summary}` : l.summary),
      el('time', {}, new Date(l.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })))))
    : el('p', { class: 'empty' }, 'Each step an agent takes will be listed here in plain words.'));

  body.scrollTop = top;
  $('c-foot').hidden = $('comp').hidden && $('foot').hidden && !$('c-strips').childElementCount;
  if (focused)
    document.querySelector<HTMLElement>(`[data-key="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });

  // Announce state changes and requests, not every action.
  const asking: Question | undefined = state.questions[0];
  const say = asking ? `${asking.card.eyebrow}. ${asking.card.title}` : overall === 'idle' ? 'Idle' : HEADING[overall];
  if (say !== said)
    $('live').textContent = said = say;
}

async function decide(action: 'accept' | 'later'): Promise<void> {
  reviewing = false;
  await send({ type: 'hb-notice', action });
  previous = '';
  await refresh();
  if (action === 'accept')
    $('live').textContent = said = 'Accepted. Agents can now work in this browser.';
}

/** The side panel of one tab: while this document lives, that tab is shared. */
function link(): void {
  const port = chrome.runtime.connect({ name: 'hb-panel' });
  // The service worker restarted.
  port.onDisconnect.addListener(() => setTimeout(link, 300));
}
if (new URLSearchParams(location.search).has('tab'))
  link();

$('logo').replaceWith(logoMark());
installChat(() => { previous = ''; void refresh(); });
$('send').prepend(icon('send'));
$('settings').addEventListener('click', () => void chrome.runtime.openOptionsPage());
// Escape in the notice means Not now.
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && shownGate === 'ask') {
    event.preventDefault();
    void decide('later');
  }
});
// Escape inside a request denies, skips or closes it.
$('agents').addEventListener('keydown', event => {
  const req = (event.target as Element).closest('.req');
  if (event.key !== 'Escape' || !req)
    return;
  event.preventDefault();
  req.querySelector<HTMLButtonElement>('[data-answer="deny"], [data-answer="skip"], [data-answer="ok"]')?.click();
});
void refresh();
setInterval(() => void refresh(), 500);
