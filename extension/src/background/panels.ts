// The side panel belongs to one tab: it is opened there by the owner's click, shown only there, and
// that tab is what its chat agent sees. Nothing here is reachable by an agent: a panel is opened
// only by the toolbar button, and sharing starts only when the owner's own panel page connects.

import type { TabContext } from '../../../src/shared/protocol';
import * as chat from './chat';
import { accepted, noticeReady, onNoticeChanged } from './notice';
import { sessions, type Session } from './sessions';
import { hostnameOf, isRestrictedUrl } from './util';

const KEY = 'panels';
const PANEL = 'ui/panel.html';

interface Panel {
  ports: Set<chrome.runtime.Port>;
  /** The agent the owner picked in this tab's panel. */
  agent?: string;
  /** The owner took the tab out of its group: not shared again until they ask. */
  ended?: boolean;
}

export interface ShareStatus { shared: boolean; agent?: string; host?: string; why?: string; canShare?: boolean }

const panels = new Map<number, Panel>();
/** Chrome gives a tab a new id when it discards or swaps it; the panel's address keeps the old one. */
const renamed = new Map<number, number>();

const panel = (tabId: number): Panel => {
  let p = panels.get(tabId);
  if (!p)
    panels.set(tabId, p = { ports: new Set() });
  return p;
};

const current = (tabId: number): number => {
  for (let next = renamed.get(tabId), i = 0; next !== undefined && i < 20; next = renamed.get(tabId), i++)
    tabId = next;
  return tabId;
};

/** The tab whose panel a message or a connection comes from, if it comes from a panel page. */
export function tabOfPanel(url: string | undefined): number | undefined {
  try {
    const u = new URL(url ?? '');
    if (u.origin + u.pathname !== chrome.runtime.getURL(PANEL))
      return undefined;
    const id = Number(u.searchParams.get('tab') ?? NaN);
    return Number.isInteger(id) && id > 0 ? current(id) : undefined;
  } catch {
    return undefined;
  }
}

/** The owner's click on the toolbar button. Both calls are made at once: opening needs the click. */
function open(tab: chrome.tabs.Tab): void {
  const tabId = tab.id;
  if (tabId === undefined || !chrome.sidePanel)
    return;
  void chrome.sidePanel.setOptions({ tabId, path: `${PANEL}?tab=${tabId}`, enabled: true }).catch(() => {});
  void chrome.sidePanel.open({ tabId }).catch(() => {});
  // A click on a tab whose panel is open asks for it to be shared again.
  panel(tabId).ended = false;
  void sync(tabId);
}

let queue: Promise<unknown> = Promise.resolve();
let restoredNow: () => void;
/** Nothing is shared before the sessions of an earlier worker are back, or they would be made twice. */
const restored = new Promise<void>(resolve => { restoredNow = resolve; });

/** Shares the tab of an open panel with the agent picked there, if it can be. Never ends a share. */
export function sync(tabId: number): Promise<void> {
  const next = queue.then(async () => {
    await restored;
    await noticeReady;
    await chat.ready;
    const p = panels.get(tabId);
    if (!p?.ports.size || !accepted())
      return;
    const s = await decide(tabId, p);
    if (s.canShare && !p.ended)
      await sessions.share(tabId, s.agent!, chat.conversationOf(s.agent!, tabId));
  });
  queue = next.catch(() => {});
  return next;
}

/** What is so for a panel's tab, and whether it could be shared now. */
async function decide(tabId: number, p: Panel | undefined): Promise<ShareStatus> {
  const names = chat.names();
  const agent = p?.agent && names.includes(p.agent) ? p.agent : names[0];
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (!tab)
    return { shared: false, why: 'This tab is gone.' };
  const url = tab.pendingUrl || tab.url || '';
  const held = sessions.sharing(tabId);
  const host = isRestrictedUrl(url) ? undefined : hostnameOf(url) || undefined;
  if (!agent)
    return { shared: false, host, why: 'No agent has chat in this panel, so nothing is shared.' };
  if (held && held.name === agent && held.conversation === chat.conversationOf(agent, tabId))
    return { shared: true, agent, host, why: isRestrictedUrl(url) ? 'Agents can’t read or use this page. A web page in this tab can be.' : undefined };
  if (!held && isRestrictedUrl(url))
    return { shared: false, agent, why: 'This page can’t be shared: Chrome’s own pages, the Web Store and local files are closed to extensions.' };
  const owner = sessions.ownerOf(tabId);
  if (owner && !owner.conversation && sessions.live(owner))
    return { shared: false, agent, host, why: `${owner.title} is working in this tab, so it was not shared. Take it out of its group to share it.` };
  return { shared: false, agent, host, canShare: true, why: p?.ended ? 'You ended sharing for this tab.' : undefined };
}

export async function status(tabId: number): Promise<ShareStatus> {
  await queue;
  return decide(tabId, panels.get(tabId));
}

/** What the chat agent is told along with the owner's message. */
export async function told(tabId: number | undefined): Promise<TabContext> {
  if (tabId === undefined)
    return { shared: false, why: 'This panel is not on a tab.' };
  await sync(tabId);
  const s = await status(tabId);
  const session = sessions.sharing(tabId);
  if (!s.shared || !session)
    return { shared: false, why: s.why ?? 'The tab is not shared yet.' };
  // The message is about the page the owner is on, whatever tab the agent used last.
  session.currentTabId = tabId;
  return { shared: true, id: tabId, host: s.host, why: s.why };
}

const save = () => void chrome.storage.session.set({ [KEY]: [...panels].map(([id, p]) => [id, p.agent, p.ended]) }).catch(() => {});

export async function select(tabId: number, agent: string): Promise<void> {
  if (!chat.names().includes(agent))
    return;
  panel(tabId).agent = agent;
  save();
  await sync(tabId);
}

/** The panel's "Share this tab". */
export async function shareAgain(tabId: number): Promise<void> {
  panel(tabId).ended = false;
  save();
  await sync(tabId);
}

/** The owner took the shared tab out of its group. */
sessions.onUngrouped = tabId => {
  panel(tabId).ended = true;
  save();
};

async function closed(tabId: number): Promise<void> {
  await queue;
  const p = panels.get(tabId);
  if (p?.ports.size)
    return;
  if (p)
    p.ended = false;
  const session: Session | undefined = sessions.sharing(tabId);
  if (session)
    await sessions.unshare(session, 'closed');
}

export function installPanels(): void {
  chrome.action.onClicked.addListener(open);
  chrome.runtime.onConnect.addListener(port => {
    if (port.name !== 'hb-panel' || port.sender?.id !== chrome.runtime.id)
      return;
    const tabId = tabOfPanel(port.sender.url);
    if (tabId === undefined || port.sender.tab?.id !== undefined && sessions.ownerOf(port.sender.tab.id))
      return;
    panel(tabId).ports.add(port);
    void sync(tabId);
    port.onDisconnect.addListener(() => {
      const now = current(tabId);
      panels.get(now)?.ports.delete(port);
      void closed(now);
    });
  });
  chrome.tabs.onUpdated.addListener((tabId, change) => {
    // A panel opened on a page that could not be shared shares the web page that follows.
    if (change.url && panels.get(tabId)?.ports.size)
      void sync(tabId);
  });
  chrome.tabs.onRemoved.addListener(tabId => {
    panels.delete(tabId);
    save();
    chat.dropTab(tabId);
  });
  chrome.tabs.onReplaced.addListener((added, removed) => {
    renamed.set(removed, added);
    const p = panels.get(removed);
    if (p) {
      panels.delete(removed);
      panels.set(added, p);
    }
    chat.moveTab(removed, added);
  });
  const all = () => {
    for (const tabId of panels.keys())
      void sync(tabId);
  };
  // An agent that connects, or a new conversation.
  chat.onChatChanged(all);
  onNoticeChanged(all);
}

/** Before the panels are opened anew: nothing global, so no panel follows the owner around. */
export async function setUp(): Promise<void> {
  await chrome.sidePanel?.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});
  await chrome.sidePanel?.setOptions({ enabled: false }).catch(() => {});
  const { [KEY]: saved } = await chrome.storage.session.get(KEY);
  for (const [tabId, agent, ended] of (saved ?? []) as Array<[number, string?, boolean?]>) {
    // What the owner has just done wins over what was saved.
    const p = panel(tabId);
    p.agent ??= agent;
    p.ended ??= ended;
  }
}

/** After a service worker restart: a share whose panel is no longer there ends. */
export async function verify(): Promise<void> {
  const contexts = await chrome.runtime.getContexts({}).catch(() => []);
  const open = new Set(contexts.map(c => tabOfPanel(c.documentUrl)));
  for (const session of sessions.all()) {
    if (session.shared !== undefined && !open.has(session.shared))
      await sessions.unshare(session, 'closed');
  }
  restoredNow();
}
