// Sessions and tab ownership. Each agent session owns a set of tabs and one Chrome tab group.
// One rule (borrowed from Microsoft's Playwright extension design): a tab has zero or one owner,
// and only this module changes owners. Group membership follows ownership and the other way round:
// dragging a tab into a session's group gives it to that session; dragging it out releases it.

import { SESSION_COLORS } from '../../../src/shared/protocol';
import type { GroupColor, SessionSpec } from '../../../src/shared/protocol';
import { denySession, expireQuestions, pendingQuestions } from './approvals';
import { debuggerFor, disposeDebugger, existingDebugger, setOwnershipCheck, setOwnersTabCheck, setPageOpenHandler } from './cdp';
import { forgetOverlay } from './indicator';
import { agentActing, disarm, setKeepOpenCheck, takeOpen } from './newtabs';
import { accepted, noticeReady } from './notice';
import { getSettings } from './settings';
import { allHolds, holdOn, inheritHold, moveHold, onHoldsChanged, reassignHolds, reassignHoldsOn } from './signin';
import { isNewTabPage, isRestrictedUrl, sleep, ToolError, withTimeout } from './util';

export const DONE_PREFIX = '✓ ';
/** In front of a group's label when the agent's turn is finished: the owner can close the tabs. */
export const FINISHED_PREFIX = '✅ ';
const STORAGE_KEY = 'sessions';
const STOP_KEY = 'hb-stop-latch';
// Session storage is cleared when the extension reloads (an update); this copy in
// local storage brings sessions back afterwards. restore() keeps only groups that still exist.
const BACKUP_KEY = 'sessions-backup';
const LEFTOVER_KEY = 'leftover-groups';
const GRACE_MS = 60_000;
declare const __HB_TEST__: boolean;

export interface Shot {
  id: string;
  data: string;       // base64
  mimeType: string;
  width: number;
  height: number;
  tabId: number;
  time: number;
}


export class Session {
  readonly id: string;
  name: string;
  title: string;
  color: GroupColor;
  spec: SessionSpec;
  groupId?: number;
  windowId?: number;
  tabs = new Set<number>();
  currentTabId?: number;
  /** The side panel conversation this is, if it is one. It takes over nobody's tabs. */
  conversation?: string;
  /** The owner's tab shared with this conversation: never closed, never marked, never passed on. */
  shared?: number;
  /** Whether it was put in the group; a pinned tab is not, since grouping would unpin it. */
  sharedGrouped?: boolean;
  /** The owner's own group it came from, and goes back to. */
  previousGroup?: { id: number; title: string | undefined; color: `${chrome.tabGroups.Color}` };
  sharedUrl?: string;
  /** Why the share ended, until there is another. */
  shareGone?: string;
  clients = new Set<number>();
  /** After a lost connection or a restart it counts as at work until then: its turn may not be over. */
  liveUntil = 0;
  /** Its last turn ended well and nothing has used its tabs since. Set only by `turnFinished`. */
  finished = false;
  /** Things the agent has to hear that are no call's result. Added to the next one. */
  notes: string[] = [];
  /** "groupId:title" as last written to its group. */
  painted?: string;
  agent?: string;
  stopped?: string;
  /** Bumped when the agent cancels its running call; long actions check it between steps. */
  cancelGen = 0;
  lastActivity = Date.now();
  createdAt = Date.now();
  queue: Promise<unknown> = Promise.resolve();
  /** Calls running or queued. */
  running = 0;
  shots: Shot[] = [];
  approvedSites = new Set<string>();
  /** Set by each call: whether the owner can be asked, and its label. */
  attended = true;
  step?: string;
  /** What is running right now, for the side panel. */
  busy?: string;
  /** When it last acted on a page. */
  acted?: number;
  /** How often it was stopped, so each stop shows its own notice. */
  stops = 0;
  /** A failure it cannot act around, until its next successful action. */
  error?: { at: number; tabId?: number; detail: string };
  /** The last site it was refused, until it gets somewhere else or the owner closes the note. */
  blocked?: { host: string; why: string };
  private stopHooks = new Set<(reason: string) => void>();
  /** Last screenshot frame per tab: coordinates in tool calls refer to it. */
  frames = new Map<number, { width: number; height: number; cssWidth: number; cssHeight: number }>();

  constructor(spec: SessionSpec, title: string, color: GroupColor) {
    this.id = spec.id;
    this.name = spec.name;
    this.spec = spec;
    this.title = title;
    this.color = color;
  }

  onStop(hook: (reason: string) => void): () => void {
    this.stopHooks.add(hook);
    return () => this.stopHooks.delete(hook);
  }

  fireStop(reason: string): void {
    for (const hook of this.stopHooks)
      hook(reason);
  }

  /** Runs tool calls of one session one at a time, so their input events do not mix. */
  run<T>(fn: () => Promise<T>): Promise<T> {
    this.running++;
    const next = this.queue.then(fn, fn);
    const done = () => void this.running--;
    next.then(done, done);
    // A call that hangs (agents give up after 180 s) must not block every later call.
    this.queue = withTimeout(next, 200_000, 'stuck').catch(() => {});
    return next;
  }
}

type Listener = () => void;

class SessionManager {
  sessions = new Map<string, Session>();
  private owners = new Map<number, Session>();
  private listeners = new Set<Listener>();
  private groupQueue: Promise<unknown> = Promise.resolve();
  /** Tabs being moved by us, so the group change events they cause are ignored. */
  private moving = new Set<number>();
  /**
   * Shares being set up, by tab. Chrome can report our own move into the group after it is done, so
   * a change of group is judged only once the share says whether the tab is in one.
   */
  private settingUp = new Map<number, Promise<void>>();
  /** Tests only: the next share gets Chrome's report of its own move late. */
  lateGroupEvent = false;
  /** Ids of sessions that are gone, and whose they were: a Stop button drawn just before still means them. */
  private former = new Map<string, string>();

  private drop(session: Session): void {
    this.sessions.delete(session.id);
    this.former.set(session.id, session.name);
    if (this.former.size > 500)
      this.former.delete(this.former.keys().next().value!);
  }

  onChange(listener: Listener): void {
    this.listeners.add(listener);
  }

  changed(): void {
    for (const l of this.listeners)
      l();
    void this.persist();
  }

  /** Set by status.ts: the tab group's label and colour in the agent's current state. */
  lookFor: (session: Session) => [string, `${chrome.tabGroups.Color}`] = s => [s.title, 'cyan'];

  /** Every title of a live session's group is written here, so `painted` is what the group really says. */
  private async paint(session: Session, groupId: number, [title, color]: [string, `${chrome.tabGroups.Color}`], more: { collapsed?: boolean } = {}): Promise<void> {
    await chrome.tabGroups.update(groupId, { title, color, ...more });
    session.painted = `${groupId}:${title}`;
  }

  async relabel(session: Session, look: [string, `${chrome.tabGroups.Color}`]): Promise<void> {
    const groupId = session.groupId;
    if (groupId === undefined)
      return;
    // Not after the session ended: its group then says "✓ name".
    await this.groupChange(async () => {
      if (this.sessions.get(session.id) === session)
        await this.paint(session, groupId, look);
    }).catch(() => {});
  }

  ownerOf(tabId: number): Session | undefined {
    return this.owners.get(tabId);
  }

  all(): Session[] {
    return [...this.sessions.values()];
  }

  // ── session lifecycle ──

  async open(spec: SessionSpec, cid: number | undefined, agent?: string): Promise<Session> {
    let session = this.sessions.get(spec.id);
    if (!session) {
      const title = this.uniqueTitle(spec.name);
      const color = spec.color && spec.color !== 'grey' && SESSION_COLORS.includes(spec.color) ? spec.color : this.freeColor();
      session = new Session(spec, title, color);
      session.stopped = this.stopReasonFor(session);
      this.sessions.set(spec.id, session);
    } else {
      session.spec = { ...session.spec, ...spec };
    }
    session.conversation = session.spec.conversation;
    if (agent)
      session.agent = agent;
    // Before anything is awaited: a connected session is never taken over.
    if (cid !== undefined)
      session.clients.add(cid);
    // An agent connects when it is about to use the browser.
    session.finished = false;
    session.lastActivity = Date.now();
    // Taking tabs back is an agent command too: not before the notice is accepted.
    await noticeReady;
    if (session.spec.resume && accepted()) {
      const opened = session;
      const next = this.takeOverQueue.then(() => this.takeOver(opened));
      this.takeOverQueue = next.catch(() => {});
      await next.catch(() => {});
    }
    this.changed();
    return session;
  }

  /** `lost` when the connection to the host broke, rather than the client saying goodbye. */
  async clientClosed(cid: number, lost = false): Promise<void> {
    for (const session of this.sessions.values()) {
      if (!session.clients.delete(cid))
        continue;
      session.liveUntil = lost ? Date.now() + GRACE_MS : 0;
      // A stopped one stays, so the panel keeps its Resume button.
      if (!session.clients.size && session.spec.persistent && !session.tabs.size && !session.stopped)
        this.drop(session);
      else if (!session.clients.size && !session.spec.persistent) {
        // Give a restarting MCP server a moment to come back with the same session id.
        setTimeout(() => {
          if (!session.clients.size && this.sessions.get(session.id) === session)
            void this.end(session);
        }, 3000);
      }
      this.changed();
    }
  }

  /** Ends a session: its tabs stay open and become free, and its group turns grey with a check mark. */
  async end(session: Session, options: { closeTabs?: boolean } = {}): Promise<void> {
    if (this.sessions.get(session.id) !== session)
      return;
    this.drop(session);
    // The owner's shared tab goes back to them first: it is never closed or marked.
    await this.unshare(session, 'closed');
    const settings = await getSettings();
    const closeTabs = options.closeTabs ?? session.spec.closeTabsOnEnd ?? settings.closeTabsOnSessionEnd;
    const tabIds = [...session.tabs];
    // A tab the owner is signing in on, or is looking at, is never closed under them.
    const onScreen = await Promise.all(tabIds.map(id => this.onScreen(session, id)));
    const closable = tabIds.filter((id, i) => !holdOn(id) && !onScreen[i]);
    if (!closeTabs && session.groupId !== undefined && tabIds.length)
      await this.remember([{ name: session.name, title: session.title, groupId: session.groupId, tabs: await marksOf(tabIds) }]);
    for (const tabId of tabIds)
      await this.release(tabId, { keepInGroup: true });
    if (closeTabs) {
      await Promise.all(closable.map(id => this.closeTab(id)));
    } else if (session.groupId !== undefined) {
      const groupId = session.groupId;
      await this.groupChange(() => chrome.tabGroups.update(groupId, { color: 'grey', title: DONE_PREFIX + session.title })).catch(() => {});
    }
    this.changed();
  }

  /**
   * The agent's turn ended well. Not marked while it is stopped, failed, or waiting for the owner:
   * that work is not done, also after the owner has answered.
   */
  turnFinished(session: Session): void {
    session.finished = session.shared === undefined && !session.stopped && !session.error && !this.needsOwner(session);
    if (session.finished)
      session.acted = undefined;
    this.changed();
  }

  /** An approval or a sign-in is open for this session or one of its tabs. */
  needsOwner(s: Session): boolean {
    return pendingQuestions().some(q => q.sessionId === s.id)
      || allHolds().some(h => h.sessionId === s.id || s.tabs.has(h.tabId));
  }

  // ── taking over after earlier sessions ──

  private takeOverQueue: Promise<unknown> = Promise.resolve();

  /**
   * At work now: connected (the plugin disconnects at the end of each turn), running, waiting for the
   * owner, or cut off so recently that it may still be.
   */
  live(s: Session): boolean {
    return s.clients.size > 0 || s.liveUntil > Date.now() || s.running > 0 || pendingQuestions().some(q => q.sessionId === s.id);
  }

  /**
   * A session takes over what earlier sessions of the same agent left: all of it while no other one
   * is at work, so there is one group. Next to a working one, a session without tabs takes over one
   * idle group at most, so numbers never exceed the number of sessions that worked at once.
   * Only ownership moves. Approvals stay behind with the old session; Stop and sign-in holds go along.
   */
  private async takeOver(session: Session): Promise<void> {
    if (this.sessions.get(session.id) !== session)
      return;
    const others = () => this.all().filter(s => s !== session && s.name === session.name);
    const concurrent = others().some(s => this.live(s));
    if (!concurrent || !session.tabs.size) {
      let taken = false;
      for (const old of others().sort((a, b) => numberOf(a) - numberOf(b))) {
        if (!(concurrent && taken))
          taken = await this.absorb(session, old) || taken;
      }
      const { [LEFTOVER_KEY]: leftovers = [] } = await chrome.storage.local.get(LEFTOVER_KEY) as { [LEFTOVER_KEY]?: Leftover[] };
      for (const left of leftovers.filter(l => l.name === session.name)) {
        if (!(concurrent && taken))
          taken = await this.adopt(session, left) || taken;
      }
    }
    session.title = this.uniqueTitle(session.name, session);
    reassignHolds([session.id], session);
    const groupId = session.groupId;
    if (groupId !== undefined)
      await this.groupChange(() => this.paint(session, groupId, this.lookFor(session))).catch(() => {});
  }

  /** Moves an idle session's tabs to another of the same agent and forgets it. True if it had tabs. */
  private async absorb(session: Session, old: Session): Promise<boolean> {
    // A panel conversation keeps what is its own, the owner's shared tab above all.
    if (old.conversation || this.live(old) || this.sessions.get(old.id) !== old)
      return false;
    // Ask Chrome where the tabs are now: the owner may have just dragged one out, and its release
    // is still on the way. Nothing changes until after the last await.
    const popups = new Set((await chrome.windows.getAll()).filter(w => w.type === 'popup').map(w => w.id));
    const now = new Map((await chrome.tabs.query({})).map(t => [t.id, t]));
    // Checked again, and everything up to gather happens at once: neither session can have come
    // back to life or gone away halfway.
    if (this.live(old) || this.sessions.get(old.id) !== old || this.sessions.get(session.id) !== session)
      return false;
    this.drop(old);
    if (old.stopped) {
      session.stopped = old.stopped;
      for (const k of this.stopKeys(session))
        this.stopLatch.keys[k] = old.stopped;
      // The name still covers the old chat; its id would bring the Stop back after Resume.
      delete this.stopLatch.keys[`id:${old.id}`];
    }
    reassignHolds([old.id], session);
    const source = old.groupId;
    const current = old.currentTabId;
    const tabIds: number[] = [];
    for (const tabId of [...old.tabs]) {
      const tab = now.get(tabId);
      if (tab && (popups.has(tab.windowId) || source !== undefined && tab.groupId === source))
        tabIds.push(tabId);
      else
        void this.forget(tabId);
    }
    void this.updateBlockRules();
    if (!tabIds.length)
      return false;
    if (session.groupId === undefined && tabIds.some(id => now.get(id)!.groupId === source)) {
      session.groupId = source;
      session.windowId = old.windowId;
    }
    if (current !== undefined && tabIds.includes(current))
      session.currentTabId ??= current;
    for (const tabId of tabIds)
      this.claim(tabId, session, { group: false });
    await this.gather(tabIds, session, source);
    return true;
  }

  /**
   * Takes back a group no session holds any more (ended, or left by a browser restart or an extension
   * reload). Only tabs that were the agent's: by id while the group is the very same one, after a
   * restart (new ids) by address. A tab the owner put there is left, with the group, to the owner.
   */
  private async adopt(session: Session, left: Leftover): Promise<boolean> {
    const held = new Set(this.all().map(s => s.groupId));
    const groups = (await chrome.tabGroups.query({}))
      .filter(g => !held.has(g.id) && isLabelOf(g.title, left.title))
      .sort((a, b) => Number(b.id === left.groupId) - Number(a.id === left.groupId));
    for (const group of groups) {
      const tabs = await chrome.tabs.query({ groupId: group.id });
      const hashes = left.tabs.map(t => t.hash);
      const ours: chrome.tabs.Tab[] = [];
      for (const tab of tabs) {
        if (tab.id === undefined || this.owners.has(tab.id) || isNewTabPage(tab))
          continue;
        if (group.id === left.groupId) {
          // The id alone is not enough: the owner may have gone elsewhere in this tab since it was let
          // go. Only a tab waiting for their sign-in, which nothing can read, has no address to match.
          const mark = left.tabs.find(t => t.id === tab.id);
          if (mark && (holdOn(tab.id) || !isLeaving(tab) && isAt(mark, tab.url, await hashOf(tab))))
            ours.push(tab);
          continue;
        }
        const hash = await hashOf(tab);
        const at = hash ? hashes.indexOf(hash) : -1;
        if (at >= 0) {
          hashes.splice(at, 1);
          ours.push(tab);
        }
      }
      if (!ours.length)
        continue;
      // Looked at again after the last await: a tab the owner has moved out since stays theirs.
      const now = await chrome.tabs.query({ groupId: group.id });
      if (this.sessions.get(session.id) !== session)
        return false;
      const still = new Map(now.map(t => [t.id, t]));
      const mine = ours.filter(t => {
        const tab = still.get(t.id);
        return tab && !this.owners.has(t.id!) && (holdOn(t.id!) || tab.url === t.url && tab.pendingUrl === t.pendingUrl);
      });
      if (!mine.length)
        continue;
      const forgotten = this.forgetLeftover(left);
      if (session.groupId === undefined && mine.length === now.length) {
        session.groupId = group.id;
        session.windowId = group.windowId;
      } else if (mine.length < now.length && group.title?.startsWith(FINISHED_PREFIX)) {
        // What stays behind is the owner's: it must not say it can be closed.
        const title = group.title.slice(FINISHED_PREFIX.length);
        await this.groupChange(() => chrome.tabGroups.update(group.id, { title })).catch(() => {});
      }
      session.currentTabId ??= mine.find(t => t.active)?.id;
      const tabIds = mine.map(t => t.id!);
      for (const tabId of tabIds)
        this.claim(tabId, session, { group: false });
      reassignHoldsOn(tabIds, session);
      await forgotten;
      await this.gather(tabIds, session, group.id);
      return true;
    }
    // Nothing found: Chrome may still be restoring it, so the record is kept.
    return false;
  }

  /**
   * Puts taken-over tabs into the session's one group, making it from the first if there is none.
   * Only a tab still in the group it came from is moved; one the owner has taken out is let go.
   */
  private async gather(tabIds: number[], session: Session, source: number | undefined): Promise<void> {
    for (const tabId of tabIds) {
      // Looked at inside the queue, so again before every retry while the owner is dragging.
      await this.groupChange(async () => {
        const tab = await chrome.tabs.get(tabId);
        const win = await chrome.windows.get(tab.windowId);
        // Chrome does not group tabs of popup windows.
        if (win.type !== 'normal' || this.owners.get(tabId) !== session)
          return;
        if (tab.groupId === session.groupId)
          return;
        if (tab.groupId !== source) {
          void this.forget(tabId);
          void this.updateBlockRules();
          return;
        }
        const group = session.groupId !== undefined ? await chrome.tabGroups.get(session.groupId).catch(() => undefined) : undefined;
        const groupId = group?.id;
        // Moving the tab a window is showing into another window would change what both show.
        if (group && group.windowId !== tab.windowId && tab.active)
          return;
        this.moving.add(tabId);
        try {
          if (groupId !== undefined) {
            await chrome.tabs.group({ tabIds: [tabId], groupId });
          } else {
            session.groupId = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId: tab.windowId } });
            await this.paint(session, session.groupId, this.lookFor(session), { collapsed: false });
          }
        } finally {
          this.moving.delete(tabId);
        }
      }).catch(() => {});
    }
  }

  private leftoverQueue: Promise<unknown> = Promise.resolve();

  private editLeftovers(edit: (all: Leftover[]) => Leftover[]): Promise<unknown> {
    const next = this.leftoverQueue.then(async () => {
      const { [LEFTOVER_KEY]: all = [] } = await chrome.storage.local.get(LEFTOVER_KEY) as { [LEFTOVER_KEY]?: Leftover[] };
      await chrome.storage.local.set({ [LEFTOVER_KEY]: edit(all).slice(-20) });
    });
    this.leftoverQueue = next.catch(() => {});
    return next;
  }

  private remember(records: Leftover[]): Promise<unknown> {
    const ids = new Set(records.map(r => r.groupId));
    return this.editLeftovers(all => [...all.filter(l => !ids.has(l.groupId)), ...records]);
  }

  private forgetLeftover(left: Leftover): Promise<unknown> {
    return this.editLeftovers(all => all.filter(l => l.groupId !== left.groupId));
  }

  /** A let-go tab that goes to another address is the owner's from then on, also if it comes back. */
  private async disown(tabId: number, groupId: number, url: string): Promise<void> {
    if (holdOn(tabId))
      return;
    const hash = await hashOf({ url } as chrome.tabs.Tab);
    const gone = (l: Leftover, t: TabMark) => l.groupId === groupId && t.id === tabId && !isAt(t, url, hash);
    await this.leftoverQueue;
    const { [LEFTOVER_KEY]: all = [] } = await chrome.storage.local.get(LEFTOVER_KEY) as { [LEFTOVER_KEY]?: Leftover[] };
    if (all.some(l => l.tabs.some(t => gone(l, t))))
      await this.editLeftovers(now => now.map(l => ({ ...l, tabs: l.tabs.filter(t => !gone(l, t)) })));
  }

  private uniqueTitle(name: string, self?: Session): string {
    const taken = new Set(this.all().filter(s => s !== self).map(s => s.title));
    if (!taken.has(name))
      return name;
    for (let i = 2; ; i++) {
      if (!taken.has(`${name} ${i}`))
        return `${name} ${i}`;
    }
  }

  private freeColor(): GroupColor {
    const used = new Set(this.all().map(s => s.color));
    return SESSION_COLORS.find(c => !used.has(c)) ?? SESSION_COLORS[this.sessions.size % SESSION_COLORS.length];
  }

  // ── ownership ──

  claim(tabId: number, session: Session, options: { group?: boolean; attach?: boolean } = {}): void {
    const previous = this.owners.get(tabId);
    if (previous === session)
      return;
    // A transfer: the old owner's debugger detaches first, so the new owner gets none of its state.
    const detached = previous ? this.forget(tabId) : Promise.resolve();
    this.owners.set(tabId, session);
    session.tabs.add(tabId);
    // A tab that joins a finished group is not finished with.
    session.finished = false;
    if (session.currentTabId === undefined)
      session.currentTabId = tabId;
    // Attach early, so console and network logs start now. New popup tabs can refuse the first attach
    // while they are still being set up, so retry a few times. Restricted pages attach after they navigate.
    // Not to a shared tab: Chrome's debugging bar shows when the agent first uses it.
    void detached.then(async () => {
      for (const delay of options.attach === false ? [] : [0, 150, 400, 1000, 2500]) {
        await sleep(delay);
        if (this.owners.get(tabId) !== session)
          return;
        try {
          await debuggerFor(tabId).ensureAttached();
          return;
        } catch (error: any) {
          if (error?.code === 'restricted')
            return;
        }
      }
    });
    if (options.group !== false)
      void this.moveIntoGroup(tabId, session);
    void this.updateBlockRules();
    this.changed();
  }

  /** Drops the owner of a tab right away; the returned promise ends when its debugger is detached. */
  private forget(tabId: number): Promise<void> {
    const session = this.owners.get(tabId);
    if (!session)
      return Promise.resolve();
    this.owners.delete(tabId);
    session.tabs.delete(tabId);
    session.frames.delete(tabId);
    if (session.shared === tabId) {
      // No other tab stands in for the owner's: the agent is told it cannot see it.
      session.shared = undefined;
      session.shareGone ??= 'the shared tab is gone';
      session.currentTabId = undefined;
    } else if (session.currentTabId === tabId) {
      session.currentTabId = session.shareGone ? undefined : [...session.tabs].pop();
    }
    removeIndicator(tabId);
    return disposeDebugger(tabId);
  }

  async release(tabId: number, options: { keepInGroup?: boolean } = {}): Promise<void> {
    const session = this.owners.get(tabId);
    if (!session)
      return;
    await this.forget(tabId);
    if (!options.keepInGroup && session.groupId !== undefined) {
      const tab = await chrome.tabs.get(tabId).catch(() => undefined);
      if (tab && tab.groupId === session.groupId) {
        this.moving.add(tabId);
        await this.groupChange(() => chrome.tabs.ungroup(tabId)).catch(() => {});
        this.moving.delete(tabId);
      }
    }
    void this.updateBlockRules();
    // The owner has closed or taken every tab of a finished agent: nothing is left to show.
    if (session.finished && !session.tabs.size && !session.clients.size && session.spec.persistent
      && !session.stopped && this.sessions.get(session.id) === session)
      this.drop(session);
    this.changed();
  }

  /** The tab a tool should use: the given one if this session owns it, else the current tab. */
  async resolveTab(session: Session, tabId: unknown): Promise<number> {
    if (tabId !== undefined && tabId !== null && tabId !== '') {
      const id = Number(tabId);
      if (!Number.isInteger(id))
        throw new ToolError(`tabId must be a number, got ${JSON.stringify(tabId)}.`);
      if (this.owners.get(id) !== session) {
        const exists = await chrome.tabs.get(id).then(() => true, () => false);
        throw new ToolError(exists
          ? `Tab ${id} is not in this session's tab group, so it cannot be used. Call tabs_list to list your tabs, or tab_new to open one.`
          : `Tab ${id} does not exist (it may have been closed). Call tabs_list to list your tabs.`, 'not_owned');
      }
      session.currentTabId = id;
      return id;
    }
    if (session.currentTabId !== undefined && this.owners.get(session.currentTabId) === session)
      return session.currentTabId;
    if (session.conversation && (session.shareGone || !session.tabs.size))
      throw new ToolError(`No tab of the owner's is shared with you${session.shareGone ? ` (${session.shareGone})` : ''}. You cannot see their page: say so instead of guessing. You can still open a page of your own with open.`, 'not_shared');
    throw new ToolError('This session has no tabs yet. Call tabs_list with createIfEmpty: true, or tab_new.', 'no_tab');
  }

  // ── the owner's shared tab ──

  /** Set by panels.ts: the owner took a shared tab out of its group. */
  onUngrouped: (tabId: number) => void = () => {};

  sharing(tabId: number): Session | undefined {
    return this.all().find(s => s.shared === tabId);
  }

  /**
   * Whether an agent is at work in the tab. A shared tab is the owner's own outside of that: their
   * links, downloads and blocked sites behave there as in any tab of theirs.
   */
  agentHolds(tabId: number): boolean {
    const s = this.owners.get(tabId);
    return !!s && (s.shared !== tabId || s.busy !== undefined || agentActing(tabId));
  }

  /** Whether a tab this one opens now is the agent's. From a shared tab: only what its input opened. */
  opensForAgent(tabId: number): boolean {
    const s = this.owners.get(tabId);
    return !!s && (s.shared !== tabId || agentActing(tabId));
  }

  /** Only panels.ts calls this, for a tab whose panel the owner has open. */
  async share(tabId: number, agent: string, conversation: string): Promise<void> {
    const session = await this.open({ id: `panel:${agent}:${conversation}`, name: agent, conversation, persistent: true }, undefined);
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (!tab || session.shared === tabId)
      return;
    // One tab per conversation.
    await this.unshare(session, 'closed');
    const before = this.sharing(tabId);
    let previous = tab.groupId >= 0 && !this.sessionOfGroup(tab.groupId)
      ? await chrome.tabGroups.get(tab.groupId).then(g => ({ id: g.id, title: g.title, color: g.color }), () => undefined) : undefined;
    if (before) {
      // Another agent or a new conversation in the same panel: the tab and its group move over.
      previous = before.previousGroup;
      if (before.groupId === tab.groupId && before.tabs.size === 1 && session.groupId === undefined) {
        session.groupId = before.groupId;
        before.groupId = undefined;
      }
      before.shareGone = 'it was given to another conversation';
      // What the old one was asking or doing is over: it has no say on this tab any more.
      before.cancelGen++;
      expireQuestions(before.id, tabId);
      void disarm(tabId).catch(() => {});
    }
    let ready = () => {};
    this.settingUp.set(tabId, new Promise<void>(resolve => { ready = resolve; }));
    try {
      this.claim(tabId, session, { group: false, attach: false });
      session.shared = tabId;
      session.previousGroup = previous;
      session.sharedUrl = tab.url;
      session.shareGone = undefined;
      session.currentTabId = tabId;
      session.windowId = tab.windowId;
      // Grouping would unpin a pinned tab, so that one is marked in the panel only.
      session.sharedGrouped = !tab.pinned && await this.moveIntoGroup(tabId, session);
      if (__HB_TEST__ && this.lateGroupEvent) {
        // Chrome reporting our own move late, and before the share is set up.
        this.lateGroupEvent = false;
        session.sharedGrouped = undefined;
        void this.onTabChangedGroup(tabId);
        await sleep(300);
        session.sharedGrouped = true;
      }
    } finally {
      this.settingUp.delete(tabId);
      ready();
    }
    const groupId = session.groupId;
    if (session.sharedGrouped)
      await this.groupChange(() => this.paint(session, groupId!, this.lookFor(session))).catch(() => {});
    this.changed();
  }

  /** The tab is the owner's again. The conversation stays. */
  async unshare(session: Session, how: 'closed' | 'ungrouped'): Promise<void> {
    const tabId = session.shared;
    if (tabId === undefined)
      return;
    session.shared = undefined;
    session.shareGone = how === 'closed' ? 'the owner closed the panel' : 'the owner took the tab out of its group';
    const previous = session.previousGroup;
    session.previousGroup = undefined;
    expireQuestions(session.id, tabId);
    await disarm(tabId).catch(() => {});
    await this.release(tabId, { keepInGroup: how === 'ungrouped' });
    session.currentTabId = undefined;
    if (how === 'closed' && previous)
      await this.regroup(tabId, previous);
    if (!session.tabs.size && !session.clients.size && !session.stopped && this.sessions.get(session.id) === session)
      this.drop(session);
    this.changed();
  }

  /** Back into the owner's own group, made again if this tab was all there was of it. */
  private async regroup(tabId: number, previous: NonNullable<Session['previousGroup']>): Promise<void> {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (!tab)
      return;
    const group = await chrome.tabGroups.get(previous.id).catch(() => undefined);
    if (group && group.windowId !== tab.windowId)
      return;
    await this.groupChange(async () => {
      if (group) {
        await chrome.tabs.group({ tabIds: [tabId], groupId: group.id });
      } else {
        const id = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId: tab.windowId } });
        await chrome.tabGroups.update(id, { title: previous.title ?? '', color: previous.color });
      }
    }).catch(() => {});
  }

  /** A shared tab on another page: what was asked about the old one is not done. */
  private navigated(tabId: number, url: string, newDocument: boolean): void {
    const session = this.sharing(tabId);
    if (!session || !newDocument && session.sharedUrl === url)
      return;
    session.sharedUrl = url;
    expireQuestions(session.id, tabId);
  }

  // ── creating tabs ──

  /** Never shown and never focused: the owner looks when they choose to. */
  async createTab(session: Session, options: { url?: string } = {}): Promise<chrome.tabs.Tab> {
    const settings = await getSettings();
    const url = options.url || 'about:blank';
    let windowId = await this.sessionWindow(session);
    let tab: chrome.tabs.Tab;
    const newWindow = async () => {
      const win = await chrome.windows.create({ url, focused: false, type: 'normal' });
      if (!win?.tabs?.length)
        throw new ToolError('Chrome did not open a window for the new tab.');
      return win.tabs[0];
    };
    if (windowId === undefined) {
      // The agent works in the owner's window: the one used last. A new one only when none is open.
      const last = (session.spec.placement ?? settings.placement) === 'window' ? undefined
        : await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => undefined);
      tab = last?.id !== undefined ? await chrome.tabs.create({ url, windowId: last.id, active: false }) : await newWindow();
    } else {
      tab = await chrome.tabs.create({ url, windowId, active: false });
    }
    session.windowId = tab.windowId;
    this.claim(tab.id!, session, { group: false });
    await this.moveIntoGroup(tab.id!, session);
    session.currentTabId = tab.id!;
    return (await chrome.tabs.get(tab.id!).catch(() => tab));
  }

  /**
   * Whether the tab is what a window of the owner's shows right now. Closing or moving it would
   * switch that window to something else. A window with only the agent's own tabs does not count.
   */
  async onScreen(session: Session, tabId: number): Promise<boolean> {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (!tab?.active)
      return false;
    return (await chrome.tabs.query({ windowId: tab.windowId })).some(t => t.id !== undefined && t.id !== tabId && this.owners.get(t.id) !== session);
  }

  /**
   * Closes a released tab without the page's "Leave site?": Chrome would switch to the tab to ask.
   * A discarded tab has no page left to ask.
   */
  async closeTab(tabId: number): Promise<void> {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    const discarded = tab && !tab.active ? await chrome.tabs.discard(tabId).catch(() => undefined) : undefined;
    await chrome.tabs.remove(discarded?.id ?? tabId).catch(() => {});
  }

  /** A tab a page asked for while the agent was acting in it (see newtabs.ts). */
  async openFromPage(sourceId: number, url: string, name: string): Promise<void> {
    const owner = this.owners.get(sourceId);
    if (!owner || url !== 'about:blank' && isRestrictedUrl(url))
      return;
    const key = `${sourceId}:${name}`;
    let tabId = this.named.get(key);
    if (tabId === undefined || this.owners.get(tabId) !== owner) {
      const source = await chrome.tabs.get(sourceId);
      const tab = await chrome.tabs.create({ url: 'about:blank', windowId: source.windowId, index: source.index + 1, active: false, openerTabId: sourceId });
      tabId = tab.id!;
      this.named.set(key, tabId);
      this.claim(tabId, owner);
      // The block rules must include the tab before it loads anything.
      await this.updateBlockRules();
      // And it must be attached first: Chrome drops a navigation sent while attaching.
      await existingDebugger(tabId)?.ensureAttached().catch(() => {});
    }
    if (url !== 'about:blank')
      await chrome.tabs.update(tabId, { url });
  }

  private named = new Map<string, number>();

  private async sessionWindow(session: Session): Promise<number | undefined> {
    // The user may have moved the group to another window, so ask Chrome where the tabs are now.
    for (const tabId of [session.currentTabId, ...session.tabs]) {
      if (tabId === undefined)
        continue;
      const tab = await chrome.tabs.get(tabId).catch(() => undefined);
      if (tab) {
        const win = await chrome.windows.get(tab.windowId).catch(() => undefined);
        if (win?.type === 'normal')
          return tab.windowId;
      }
    }
    if (session.windowId !== undefined) {
      const win = await chrome.windows.get(session.windowId).catch(() => undefined);
      if (win?.type === 'normal')
        return win.id;
    }
    return undefined;
  }

  // ── tab groups ──

  private groupChange<T>(change: () => Promise<T>): Promise<T> {
    const next = this.groupQueue.then(() => retryOnDrag(change));
    this.groupQueue = next.catch(() => {});
    return next;
  }

  /** True when the tab is in the session's group afterwards. */
  private async moveIntoGroup(tabId: number, session: Session): Promise<boolean> {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (!tab || this.owners.get(tabId) !== session)
      return false;
    const win = await chrome.windows.get(tab.windowId).catch(() => undefined);
    if (win?.type !== 'normal')
      return false; // Chrome does not group tabs of popup windows; they stay owned anyway.
    if (session.groupId !== undefined && tab.groupId === session.groupId)
      return true;
    let grouped = false;
    this.moving.add(tabId);
    try {
      await this.groupChange(async () => {
        let groupId = session.groupId;
        if (groupId !== undefined) {
          const group = await chrome.tabGroups.get(groupId).catch(() => undefined);
          if (!group)
            groupId = session.groupId = undefined;
          // Grouping moves the tab to the group's window. Not the one a window is showing: it stays
          // where it is, still the agent's.
          else if (group.windowId !== tab.windowId && (await chrome.tabs.get(tabId)).active)
            return;
        }
        if (groupId === undefined) {
          session.groupId = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId: tab.windowId } });
          grouped = true;
          await this.paint(session, session.groupId, this.lookFor(session), { collapsed: false });
        } else {
          await chrome.tabs.group({ tabIds: [tabId], groupId });
          grouped = true;
        }
      });
    } catch {
      // The tab may be closing, or in a window that cannot have groups.
    } finally {
      this.moving.delete(tabId);
    }
    this.changed();
    return grouped;
  }

  sessionOfGroup(groupId: number | undefined): Session | undefined {
    if (groupId === undefined || groupId < 0)
      return undefined;
    return this.all().find(s => s.groupId === groupId);
  }

  // ── Chrome events ──

  /** Owned tabs that are on, or going to, a browser or extension page: nothing may attach. */
  private offWeb = new Set<number>();

  /** A tab reached or left the web. An owned tab that leaves it loses its debugger at once. */
  private onAddress(tabId: number, url: string): void {
    if (!isRestrictedUrl(url)) {
      this.offWeb.delete(tabId);
      return;
    }
    this.offWeb.add(tabId);
    if (this.owners.has(tabId))
      void disposeDebugger(tabId);
  }

  installListeners(): void {
    // Nothing attaches before the notice is accepted. A stopped session cannot attach again, so
    // nothing still running can send input. Nothing can attach to, or script, a tab the owner is
    // signing in on: this is what keeps agents from reading it.
    setOwnershipCheck(tabId => accepted() && this.owners.has(tabId) && !this.owners.get(tabId)!.stopped && !holdOn(tabId) && !this.offWeb.has(tabId));
    setKeepOpenCheck(tabId => !!this.sharing(tabId));
    setOwnersTabCheck(tabId => !!this.sharing(tabId));
    setPageOpenHandler((tabId, payload) => {
      if (!takeOpen(tabId))
        return;
      try {
        const { url, name } = JSON.parse(payload);
        void this.openFromPage(tabId, String(url), String(name)).catch(() => {});
      } catch {}
    });
    chrome.tabs.onCreated.addListener(tab => {
      if (tab.id !== undefined)
        inheritHold(tab.id, tab.openerTabId);
      // A tab Chrome opens inside a session's group (e.g. ctrl+click) belongs to it. openerTabId is
      // not used: Chrome also sets it for the owner's own new tab (Cmd+T) next to an agent's tab.
      const groupOwner = this.sessionOfGroup(tab.groupId);
      if (groupOwner && tab.id !== undefined && !this.owners.has(tab.id)) {
        // Next to a shared tab, only what the agent itself opens is its own.
        if (isNewTabPage(tab) || groupOwner.shared !== undefined && !(tab.openerTabId !== undefined && this.opensForAgent(tab.openerTabId)))
          void this.leaveGroup(tab.id);
        else
          this.claim(tab.id, groupOwner, { group: false });
      }
    });

    // Popups and links a page opens in a new tab belong to the opener's session.
    chrome.webNavigation.onCreatedNavigationTarget.addListener(d => {
      const owner = this.owners.get(d.sourceTabId);
      // The owner's own link from their shared tab is theirs.
      if (owner && !this.owners.has(d.tabId) && this.opensForAgent(d.sourceTabId))
        this.claim(d.tabId, owner);
      if (owner && agentActing(d.sourceTabId))
        void this.switchBack(d.tabId);
    });

    // What each window showed before, for switchBack.
    chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
      // Shown, a tab has the window's real size again (tools/tabs.ts, resize).
      void existingDebugger(tabId)?.send('Emulation.clearDeviceMetricsOverride').catch(() => {});
      this.shownBefore.set(windowId, [tabId, ...(this.shownBefore.get(windowId) ?? []).filter(id => id !== tabId)].slice(0, 3));
    });

    chrome.webNavigation.onBeforeNavigate.addListener(d => {
      if (d.frameId === 0)
        this.onAddress(d.tabId, d.url);
    });
    chrome.webNavigation.onCommitted.addListener(d => {
      if (d.frameId !== 0)
        return;
      this.onAddress(d.tabId, d.url);
      this.navigated(d.tabId, d.url, true);
    });
    for (const event of [chrome.webNavigation.onHistoryStateUpdated, chrome.webNavigation.onReferenceFragmentUpdated]) {
      event.addListener(d => {
        if (d.frameId === 0)
          this.navigated(d.tabId, d.url, false);
      });
    }

    chrome.tabs.onRemoved.addListener(tabId => {
      this.offWeb.delete(tabId);
      void this.release(tabId, { keepInGroup: true });
    });

    chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
      if (change.url)
        this.onAddress(tabId, change.url);
      if (change.url && !this.owners.has(tabId) && tab.groupId >= 0)
        void this.disown(tabId, tab.groupId, change.url);
      if (change.groupId !== undefined && !this.moving.has(tabId))
        void this.onTabChangedGroup(tabId);
      if (change.url && this.owners.has(tabId)) {
        // The record used after a browser restart goes by address.
        this.persistSoon();
        if (!isRestrictedUrl(change.url))
          void existingDebugger(tabId)?.ensureAttached().catch(() => {});
      }
    });

    chrome.tabs.onReplaced.addListener((added, removed) => {
      moveHold(removed, added);
      const owner = this.owners.get(removed);
      if (owner) {
        const shared = owner.shared === removed;
        if (shared)
          owner.shared = undefined;
        void this.release(removed, { keepInGroup: true });
        this.claim(added, owner, shared ? { group: false, attach: false } : {});
        if (shared) {
          owner.shared = added;
          owner.currentTabId = added;
        }
      }
    });

    chrome.tabGroups.onRemoved.addListener(group => {
      void this.groupChange(async () => {
        const session = this.sessionOfGroup(group.id);
        // Chrome removes and recreates a group that moves to another window, with the same id.
        if (session && !(await chrome.tabGroups.get(group.id).catch(() => undefined))) {
          session.groupId = undefined;
          this.changed();
        }
      });
    });
  }

  private shownBefore = new Map<number, number[]>();

  /**
   * The backstop for a tab a page opened past newtabs.ts (a page that stops its click from
   * spreading, say): Chrome has switched to it, so the window is switched back at once.
   */
  private async switchBack(opened: number): Promise<void> {
    const tab = await chrome.tabs.get(opened).catch(() => undefined);
    if (!tab?.active)
      return;
    for (const id of this.shownBefore.get(tab.windowId) ?? []) {
      if (id !== opened && await chrome.tabs.update(id, { active: true }).then(() => true, () => false))
        return;
    }
  }

  /** The owner's new tab that Chrome put in an agent's group goes back out, unclaimed. */
  private async leaveGroup(tabId: number): Promise<void> {
    this.moving.add(tabId);
    await this.groupChange(() => chrome.tabs.ungroup(tabId)).catch(() => {});
    this.moving.delete(tabId);
  }

  private async onTabChangedGroup(tabId: number): Promise<void> {
    await this.groupQueue;
    await sleep(50);
    await this.settingUp.get(tabId);
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (!tab)
      return;
    // A share began while Chrome was asked.
    if (this.settingUp.has(tabId))
      return this.onTabChangedGroup(tabId);
    const groupOwner = this.sessionOfGroup(tab.groupId);
    const owner = this.owners.get(tabId);
    if (owner?.shared === tabId) {
      // Out of its group, or into one: either ends the sharing.
      if (owner.sharedGrouped ? tab.groupId !== owner.groupId : tab.groupId >= 0) {
        this.onUngrouped(tabId);
        await this.unshare(owner, 'ungrouped');
      }
      return;
    }
    if (groupOwner === owner)
      return;
    if (groupOwner && !owner && (isNewTabPage(tab) || groupOwner.shared !== undefined)) {
      await this.leaveGroup(tabId);
    } else if (groupOwner) {
      this.claim(tabId, groupOwner, { group: false });
    } else if (owner && (owner.groupId === undefined || tab.groupId !== owner.groupId)) {
      // The user dragged the tab out of the agent's group, or ungrouped it. When it was the group's
      // last tab, Chrome has already removed the group, so decide from the tab, not the session.
      const win = await chrome.windows.get(tab.windowId).catch(() => undefined);
      if (win?.type === 'normal')
        await this.release(tabId, { keepInGroup: true });
    }
  }

  // ── stop / resume ──

  // Stop is remembered by session id and name, so an agent cannot clear it by reconnecting, by
  // ending and resuming its session, or by waiting for a service worker restart. "Stop all" also
  // stops sessions that start later, and scheduled tasks, until the user resumes.
  private stopLatch: { all?: string; keys: Record<string, string> } = { keys: {} };

  get globalStop(): string | undefined {
    return this.stopLatch.all;
  }

  private stopKeys(s: Session): string[] {
    return [`id:${s.id}`, `name:${s.name}`];
  }

  stopReasonFor(s: Session): string | undefined {
    return this.stopLatch.all ?? this.stopKeys(s).map(k => this.stopLatch.keys[k]).find(Boolean);
  }

  async stopSession(s: Session, reason: string): Promise<void> {
    s.stopped = reason;
    s.stops++;
    s.acted = undefined;
    s.finished = false;
    for (const k of this.stopKeys(s))
      this.stopLatch.keys[k] = reason;
    // Answer the waiting call, refuse what it was waiting for, and take the debugger off its tabs.
    s.fireStop(reason);
    denySession(s.id);
    this.changed();
    await Promise.all([...s.tabs].map(tabId => disposeDebugger(tabId)));
  }

  resumeSession(s: Session): void {
    for (const k of this.stopKeys(s))
      delete this.stopLatch.keys[k];
    s.stopped = this.stopLatch.all;
    this.changed();
  }

  async stopAll(reason: string): Promise<void> {
    this.stopLatch.all = reason;
    const all = [...this.sessions.values()].map(s => this.stopSession(s, reason));
    this.changed();
    await Promise.all(all);
  }

  resumeAll(): void {
    this.stopLatch = { keys: {} };
    for (const s of this.sessions.values())
      s.stopped = undefined;
    this.changed();
  }

  /** Whose session an id is or was. */
  agentOf(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.name ?? this.former.get(sessionId);
  }

  /** Every session of the same agent: one agent can have several conversations at work. */
  ofAgent(name: string): Session[] {
    return this.all().filter(s => s.name === name);
  }

  /** Latched by name too, so it holds even when no session of the agent is left. */
  async stopAgent(name: string, reason: string): Promise<void> {
    this.stopLatch.keys[`name:${name}`] = reason;
    const all = this.ofAgent(name).map(s => this.stopSession(s, reason));
    this.changed();
    await Promise.all(all);
  }

  /** Stopped by name, whether or not a session of it is left. */
  isStopped(name: string): boolean {
    return !!this.stopLatch.keys[`name:${name}`] || this.ofAgent(name).some(s => !!s.stopped);
  }

  resumeAgent(name: string): void {
    delete this.stopLatch.keys[`name:${name}`];
    this.ofAgent(name).forEach(s => this.resumeSession(s));
    this.changed();
  }

  // ── letting go ──

  /** Control does not outlive the task: an idle agent loses its debugger, later its tabs. */
  async sweepIdle(): Promise<void> {
    const { idleDetachSeconds, idleReleaseSeconds } = await getSettings();
    for (const session of this.all()) {
      const idle = (Date.now() - session.lastActivity) / 1000;
      if (session.busy || !session.tabs.size || idle < idleDetachSeconds || pendingQuestions().some(q => q.sessionId === session.id))
        continue;
      if (idle >= idleReleaseSeconds) {
        session.approvedSites.clear();
        if (session.shared === undefined && session.finished && !session.stopped && !session.error && !this.needsOwner(session)) {
          await this.leaveFinished(session);
          continue;
        }
        // A tab the owner is signing in on stays as it is until they answer.
        for (const tabId of [...session.tabs].filter(t => !holdOn(t) && t !== session.shared))
          await this.release(tabId);
      } else {
        await Promise.all([...session.tabs].map(tabId => {
          removeIndicator(tabId);
          return disposeDebugger(tabId);
        }));
      }
    }
  }

  /**
   * Lets a finished agent's tabs go but leaves them in their group, marked, so the owner still sees
   * they can be closed. The group is remembered like an ended one, for the agent's next turn.
   */
  private async leaveFinished(session: Session): Promise<void> {
    const groupId = session.groupId;
    if (groupId !== undefined) {
      await this.remember([{ name: session.name, title: session.title, groupId, tabs: await marksOf([...session.tabs]) }]);
      // It may have come back while that was written.
      if (!session.finished || this.sessions.get(session.id) !== session)
        return;
      await this.groupChange(() => chrome.tabGroups.update(groupId, { title: FINISHED_PREFIX + `PairTab · ${session.title}`, color: 'cyan' })).catch(() => {});
      if (!session.finished)
        return;
      session.groupId = undefined;
    }
    for (const tabId of [...session.tabs])
      await this.release(tabId, { keepInGroup: true });
  }

  /** The owner withdrew their acceptance: running calls end and every tab is let go. */
  async releaseAll(reason: string): Promise<void> {
    for (const session of this.all()) {
      session.fireStop(reason);
      denySession(session.id);
      session.approvedSites.clear();
      await this.unshare(session, 'closed');
      for (const tabId of [...session.tabs])
        await this.release(tabId);
    }
  }

  // ── persistence across service worker restarts ──

  private persistTimer?: ReturnType<typeof setTimeout>;
  private writing: Promise<unknown> = Promise.resolve();

  private async persist(): Promise<void> {
    clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => void this.writeNow(), 100);
  }

  private persistSoon = (): void => void this.persist();

  private writeNow(): Promise<unknown> {
    clearTimeout(this.persistTimer);
    const next = this.writing.then(() => this.write());
    this.writing = next.catch(() => {});
    return next;
  }

  private async write(): Promise<void> {
    const marks = new Map((await marksOf([...this.owners.keys()])).map(m => [m.id, m]));
    const data = this.all().map(s => ({
      spec: s.spec, title: s.title, color: s.color, groupId: s.groupId, windowId: s.windowId,
      tabs: [...s.tabs], marks: [...s.tabs].map(id => marks.get(id) ?? { id }), currentTabId: s.currentTabId, agent: s.agent,
      connected: s.clients.size > 0 || s.liveUntil > Date.now(), finished: s.finished,
      shared: s.shared, sharedGrouped: s.sharedGrouped, previousGroup: s.previousGroup, sharedUrl: s.sharedUrl, shareGone: s.shareGone,
    }));
    await Promise.all([
      chrome.storage.session.set({ [STORAGE_KEY]: data, [STOP_KEY]: this.stopLatch }),
      chrome.storage.local.set({ [BACKUP_KEY]: { [STORAGE_KEY]: data, [STOP_KEY]: this.stopLatch } }),
    ]);
  }

  /** Tests only: forget what is in memory and in session storage. */
  async forgetMemory(): Promise<void> {
    await this.writeNow();
    this.sessions.clear();
    this.owners.clear();
    await chrome.storage.session.remove([STORAGE_KEY, STOP_KEY]);
  }

  /** Tests only: drop what an extension reload drops, then restore. */
  async simulateReload(): Promise<void> {
    await this.forgetMemory();
    await this.restore();
  }

  async restore(): Promise<void> {
    let { [STORAGE_KEY]: data, [STOP_KEY]: latch } = await chrome.storage.session.get([STORAGE_KEY, STOP_KEY]);
    // Nothing in session storage: the extension was reloaded (or the browser restarted). Use the
    // local copy, so live sessions keep their groups and a Stop still holds.
    let fromBackup = false;
    if (!Array.isArray(data)) {
      const { [BACKUP_KEY]: backup } = await chrome.storage.local.get(BACKUP_KEY) as { [BACKUP_KEY]?: Record<string, unknown> };
      if (backup && typeof backup === 'object') {
        data = backup[STORAGE_KEY];
        latch = latch ?? backup[STOP_KEY];
        fromBackup = true;
      }
    }
    if (latch && typeof latch === 'object' && (latch as any).keys)
      this.stopLatch = latch as { all?: string; keys: Record<string, string> };
    if (!Array.isArray(data))
      return this.watchHolds();
    const lost: Leftover[] = [];
    for (const item of data) {
      if (fromBackup) {
        // After a browser restart the old group ids are gone (or reused by other groups), so only a
        // group that still exists with the same title is the session's. The rest is looked for again
        // when the agent comes back: Chrome may not have restored its groups yet.
        const group = item.groupId !== undefined ? await chrome.tabGroups.get(item.groupId).catch(() => undefined) : undefined;
        if (!group || !isLabelOf(group.title, item.title)) {
          if (item.groupId !== undefined && item.marks?.length)
            lost.push({ name: item.spec.name, title: item.title, groupId: item.groupId, tabs: item.marks });
          continue;
        }
      }
      const session = new Session(item.spec, item.title, item.color);
      session.stopped = this.stopReasonFor(session);
      session.groupId = item.groupId;
      session.windowId = item.windowId;
      session.agent = item.agent;
      session.finished = !!item.finished;
      // It was mid-turn: give it time to come back before another conversation takes its tabs.
      if (item.connected && !session.finished)
        session.liveUntil = Date.now() + GRACE_MS;
      this.sessions.set(session.id, session);
      session.conversation = item.spec.conversation;
      session.shareGone = item.shareGone;
      const group = item.groupId !== undefined ? await chrome.tabGroups.get(item.groupId).catch(() => undefined) : undefined;
      session.groupId = group?.id;
      let tabs = item.tabs as number[];
      // After a reload or a browser restart every panel is closed, so nothing is shared any more.
      if (fromBackup && item.shared !== undefined) {
        tabs = tabs.filter(t => t !== item.shared);
        const tab = await chrome.tabs.get(item.shared).catch(() => undefined);
        if (tab && item.groupId !== undefined && tab.groupId === item.groupId)
          await chrome.tabs.ungroup(item.shared).catch(() => {});
        session.shareGone = 'the owner closed the panel';
      }
      for (const tabId of tabs) {
        const tab = await chrome.tabs.get(tabId).catch(() => undefined);
        // Skip tabs the user took out of the group while the service worker was down.
        if (!tab || (item.groupId !== undefined && tab.groupId !== item.groupId))
          continue;
        this.owners.set(tabId, session);
        session.tabs.add(tabId);
        if (!session.stopped && !holdOn(tabId))
          debuggerFor(tabId);
      }
      if (session.tabs.has(item.shared)) {
        session.shared = item.shared;
        session.sharedGrouped = item.sharedGrouped;
        session.previousGroup = item.previousGroup;
        session.sharedUrl = item.sharedUrl;
      }
      session.currentTabId = session.tabs.has(item.currentTabId) ? item.currentTabId : session.shareGone ? undefined : [...session.tabs][0];
      // Clients reconnect on their next call. Sessions nobody comes back for end after a while.
      if (!session.spec.persistent) {
        setTimeout(() => {
          if (!session.clients.size && this.sessions.get(session.id) === session)
            void this.end(session);
        }, 60_000);
      }
    }
    if (lost.length)
      await this.remember(lost);
    // A restarted Chrome brings groups back under new ids: none of them may still say "shared".
    if (fromBackup) {
      const held = new Set(this.all().map(s => s.groupId));
      for (const g of await chrome.tabGroups.query({})) {
        if (held.has(g.id) || !/^(✅ )?(PairTab|Hermes) · .* \(shared\)/.test(g.title ?? ''))
          continue;
        for (const tab of await chrome.tabs.query({ groupId: g.id }))
          await chrome.tabs.ungroup(tab.id!).catch(() => {});
      }
    }
    this.watchHolds();
    this.changed();
  }

  /** A held tab's address is not recorded. Only after restore, so an empty list is never written over the backup. */
  private watchHolds(): void {
    onHoldsChanged(this.persistSoon);
  }

  // ── blocked sites for agent tabs (declarativeNetRequest, filled in by policy.ts) ──

  blockRulesUpdater?: (tabIds: number[]) => Promise<void>;

  async updateBlockRules(): Promise<void> {
    await this.blockRulesUpdater?.([...this.owners.keys()].filter(t => this.agentHolds(t)));
  }
}

/** A tab as remembered for a later take-over. No address is kept in clear text. */
interface TabMark { id: number; hash?: string; blank?: boolean }
/** A group no session holds any more. */
interface Leftover { name: string; title: string; groupId: number; tabs: TabMark[] }

async function hashOf(tab: chrome.tabs.Tab): Promise<string | undefined> {
  const url = tab.url || tab.pendingUrl;
  // Blank and browser pages are anyone's: they identify nothing.
  if (!url || url === 'about:blank' || isRestrictedUrl(url))
    return undefined;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(url));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

/** Already on its way to another address. */
const isLeaving = (tab: chrome.tabs.Tab): boolean => !!tab.pendingUrl && tab.pendingUrl !== tab.url;

/** Whether the tab of this mark is still where it was. A blank page only counts within the same group. */
const isAt = (mark: TabMark, url: string | undefined, hash: string | undefined): boolean =>
  url === 'about:blank' ? !!mark.blank : !!hash && mark.hash === hash;

/** A tab the owner is signing in on, or one at the same address, is never recognised by address. */
async function marksOf(tabIds: number[]): Promise<TabMark[]> {
  const tabs = new Map((await chrome.tabs.query({})).map(t => [t.id, t]));
  const held = new Set(await Promise.all(allHolds().map(h => tabs.get(h.tabId)).map(t => t && hashOf(t))));
  return Promise.all(tabIds.map(async id => {
    const tab = tabs.get(id);
    const hash = tab && !holdOn(id) ? await hashOf(tab) : undefined;
    return { id, hash: hash && !held.has(hash) ? hash : undefined, blank: !holdOn(id) && tab?.url === 'about:blank' };
  }));
}

/** Whether a group title is one this extension writes for a session called `title`. */
function isLabelOf(label: string | undefined, title: string): boolean {
  if (label?.startsWith(FINISHED_PREFIX))
    label = label.slice(FINISHED_PREFIX.length);
  // Groups written before 0.9.0 start with "Hermes · ": still ours after the update.
  label = label?.replace(/^Hermes · /, 'PairTab · ');
  return label === `PairTab · ${title}` || !!label?.startsWith(`PairTab · ${title}: `) || label === DONE_PREFIX + title;
}

/** 1 for "builder", 2 for "builder 2". */
const numberOf = (s: Session): number => s.title === s.name ? 1 : Number(s.title.slice(s.name.length + 1)) || 1;

async function retryOnDrag<T>(action: () => Promise<T>): Promise<T> {
  for (const delay of [100, 200, 400, 800]) {
    try {
      return await action();
    } catch (error: any) {
      if (!String(error?.message ?? '').includes('dragging'))
        throw error;
      await sleep(delay);
    }
  }
  return await action();
}

function removeIndicator(tabId: number): void {
  forgetOverlay(tabId);
  chrome.tabs.sendMessage(tabId, { type: 'hb-indicator', op: 'remove' }, { frameId: 0 }).catch(() => {});
}

export const sessions = new SessionManager();
