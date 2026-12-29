// The state of each agent and of the extension as a whole, and everything that shows it outside the
// pages: toolbar icon, badge, tooltip and tab group labels. Also keeps the page overlays current.

import { pendingQuestions, onQuestionsChanged } from './approvals';
import { bridge } from './bridge';
import { onChatChanged, pendingRequests } from './chat';
import { active, IDLE_AFTER_MS, renderAll } from './indicator';
import { accepted } from './notice';
import { FINISHED_PREFIX, sessions, type Session } from './sessions';
import { allHolds, onHoldsChanged, question as holdQuestion } from './signin';

export type State = 'idle' | 'working' | 'waiting' | 'reconnecting' | 'stopped' | 'error';

/** After this long without the host, say Hermes is not running. */
const OFFLINE_AFTER_MS = 30_000;
let disconnectedAt: number | undefined = Date.now();

export const offline = () => !bridge.connected && disconnectedAt !== undefined && Date.now() - disconnectedAt >= OFFLINE_AFTER_MS;

/** Everything waiting for the owner. A stopped agent's requests wait until it is resumed. */
export function waiting() {
  return [...pendingQuestions(), ...allHolds().filter(h => !sessions.sessions.get(h.sessionId)?.stopped).map(holdQuestion)];
}

export function sessionState(s: Session): State {
  if (!bridge.connected)
    return 'reconnecting';
  if (s.stopped)
    return 'stopped';
  if (waiting().some(q => q.sessionId === s.id))
    return 'waiting';
  if (s.error)
    return 'error';
  return active(s) ? 'working' : 'idle';
}

export function overallState(): State {
  if (!bridge.connected)
    return 'reconnecting';
  const states = sessions.all().map(sessionState);
  if (waiting().length)
    return 'waiting';
  return (['error', 'stopped', 'working'] as State[]).find(x => states.includes(x)) ?? (sessions.globalStop ? 'stopped' : 'idle');
}

const GROUP: Record<State, [string, `${chrome.tabGroups.Color}`]> = {
  idle: ['', 'cyan'], working: ['', 'cyan'], waiting: [': needs you', 'yellow'], reconnecting: [': reconnecting', 'grey'],
  stopped: [': stopped', 'grey'], error: [': error', 'red'],
};

export const groupTitle = (name: string, state: State = 'idle') => `PairTab · ${name}${GROUP[state][0]}`;

/**
 * Whether the group carries the check mark: the turn is finished and nothing has happened since. Not
 * while another conversation of the same agent is still at work; the mark appears when that one ends.
 */
export function isDone(s: Session): boolean {
  return s.finished && !s.stopped && !s.error && !sessions.needsOwner(s)
    && !sessions.ofAgent(s.name).some(o => o !== s && !o.finished && sessions.live(o));
}

export function groupLook(s: Session): [string, `${chrome.tabGroups.Color}`] {
  if (isDone(s))
    return [FINISHED_PREFIX + groupTitle(s.title), GROUP.idle[1]];
  const state = sessionState(s);
  return [groupTitle(s.shared === undefined ? s.title : `${s.title} (shared)`, state), GROUP[state][1]];
}

const TOOLTIP: Record<State, string> = {
  idle: 'idle', working: 'an agent is working', waiting: 'an agent needs you', reconnecting: 'reconnecting by itself',
  stopped: 'stopped by you', error: 'an agent hit a problem and stopped',
};

let shown = '';
let timer: ReturnType<typeof setTimeout> | undefined;
let queued = false;

async function apply(): Promise<void> {
  const asked = pendingRequests().length;
  const state = asked && bridge.connected ? 'waiting' : overallState();
  const count = waiting().length + asked;
  const badge = count ? String(count) : state === 'error' ? '!' : '';
  const key = `${state}:${badge}:${offline()}:${accepted()}`;
  if (key !== shown) {
    shown = key;
    const sizes = [16, 32, 48, 128];
    void chrome.action.setIcon({ path: Object.fromEntries(sizes.map(n => [n, chrome.runtime.getURL(`icons/toolbar-${state}-${n}.png`)])) }).catch(() => {});
    void chrome.action.setTitle({ title: `PairTab for Hermes: ${!accepted() ? 'agents are off until you accept the notice' : offline() ? 'waiting for Hermes' : TOOLTIP[state]}` });
    void chrome.action.setBadgeText({ text: badge });
    void chrome.action.setBadgeBackgroundColor({ color: count ? '#8A5200' : '#B3261E' });
    void chrome.action.setBadgeTextColor({ color: '#FFFFFF' });
  }
  for (const s of sessions.all()) {
    if (s.groupId === undefined)
      continue;
    const look = groupLook(s);
    if (s.painted !== `${s.groupId}:${look[0]}`)
      await sessions.relabel(s, look);
  }
  await renderAll();
  // Working turns into idle by itself; reconnecting turns into "Hermes is not running".
  clearTimeout(timer);
  if (sessions.all().some(active))
    timer = setTimeout(refreshStatus, Math.min(IDLE_AFTER_MS, 1000));
  else if (!bridge.connected && !offline())
    timer = setTimeout(refreshStatus, OFFLINE_AFTER_MS);
}

let applying: Promise<unknown> = Promise.resolve();

export function refreshStatus(): void {
  if (queued)
    return;
  queued = true;
  setTimeout(() => {
    queued = false;
    applying = applying.then(apply, apply).catch(() => {});
  }, 30);
}

export function installStatus(): void {
  sessions.onChange(refreshStatus);
  onQuestionsChanged(refreshStatus);
  onChatChanged(refreshStatus);
  onHoldsChanged(refreshStatus);
  bridge.onStatus(() => {
    if (bridge.connected)
      disconnectedAt = undefined;
    else
      disconnectedAt ??= Date.now();
    refreshStatus();
  });
  refreshStatus();
}
