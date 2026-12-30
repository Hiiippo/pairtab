// Service worker entry. Wires the native bridge, sessions, tools, safety rules and UI messages.

import { PROTOCOL_VERSION } from '../../../src/shared/protocol';
import type { BrowserInfo, ClientToHost, HostToClient, HostToExtension } from '../../../src/shared/protocol';
import { record, recent } from './activity';
import { answerQuestion, denySession, notifyOwner, pendingQuestions, withdrawAll, type Question } from './approvals';
import { ownerDid } from './audit';
import { bridge } from './bridge';
import * as chat from './chat';
import { debuggerFor, detachLeftoverDebuggers, setUserCanceledHandler } from './cdp';
import { installDownloadGuard } from './downloads';
import { active, onNavigated, render } from './indicator';
import { accept, accepted, decline, noticeReady, noticeState, onNoticeChanged } from './notice';
import { forgetTab } from './page';
import * as panels from './panels';
import { blockedBy } from './policy';
import { sessions, type Session } from './sessions';
import { getSettings, migrateStoredSettings, saveSettings } from './settings';
import { allHolds, holdsReady, releaseHold } from './signin';
import { groupLook, installStatus, offline, overallState, refreshStatus, sessionState, waiting } from './status';
import { callTool, hasTool } from './tools/index';
import { errorMessage, hostnameOf } from './util';

const clientSessions = new Map<number, Session>();

function reply(cid: number, msg: HostToClient): void {
  bridge.send({ t: 'msg', cid, msg });
}

function browserInfo(): BrowserInfo {
  return { extensionVersion: chrome.runtime.getManifest().version, protocolVersion: PROTOCOL_VERSION };
}

async function onOpen(cid: number, msg: ClientToHost): Promise<void> {
  if (msg.type !== 'hello')
    return;
  try {
    let spec = msg.session;
    // A panel conversation is the same session as the one its tab was shared with.
    if (spec.conversation !== undefined)
      spec = { ...spec, id: `panel:${spec.name}:${String(spec.conversation).slice(0, 40)}`, resume: false, persistent: true };
    const session = await sessions.open(spec, cid, msg.client.agent);
    clientSessions.set(cid, session);
    reply(cid, { type: 'hello', id: msg.id, browser: browserInfo(), session: { id: session.id, name: session.title, color: session.color } });
  } catch (error) {
    reply(cid, { type: 'error', id: msg.id, error: errorMessage(error) });
  }
}

async function onCall(cid: number, msg: ClientToHost): Promise<void> {
  const session = clientSessions.get(cid);
  if (msg.type === 'cancel') {
    // Not queued: the running call checks this between steps.
    if (session) {
      session.cancelGen++;
      denySession(session.id);
    }
    return;
  }
  if (msg.type !== 'call')
    return;
  if (!session || !sessions.sessions.has(session.id)) {
    reply(cid, { type: 'error', id: msg.id, error: 'This session ended. Reconnect to start a new one.', code: 'no_session' });
    return;
  }
  if (msg.tool === '_reload') {
    await onReload(cid, msg.id);
    return;
  }
  if (!hasTool(msg.tool)) {
    reply(cid, { type: 'error', id: msg.id, error: `Unknown tool "${msg.tool}".` });
    return;
  }
  session.attended = msg.ctx?.attended !== false;
  session.step = msg.ctx?.step?.slice(0, 120);
  if (msg.ctx?.instruction && accepted())
    chat.fromHermes(session.name, String(msg.ctx.instruction));
  const result = await callTool(session, msg.tool, msg.args ?? {});
  reply(cid, { type: 'result', id: msg.id, result });
}

/**
 * The installer's last step of an update: take the new files from disk, without a click. Only while
 * nothing is going on. Stop, sign-in holds, tabs and settings are stored and survive it; side panels
 * close, and "allow for this session" is asked again. No agent tool maps to this.
 */
async function onReload(cid: number, id: number): Promise<void> {
  await Promise.all([holdsReady, noticeReady, chat.ready]);
  // A connected conversation is in the middle of a turn: they disconnect when it ends.
  const busy = sessions.all().some(s => s.busy || [...s.clients].some(other => other !== cid))
    || pendingQuestions().length > 0 || allHolds().length > 0
    || chat.pendingRequests().length > 0 || chat.names().some(chat.busy);
  reply(cid, { type: 'result', id, result: busy
    ? { isError: true, content: [{ type: 'text', text: 'An agent is at work or waiting for you, so the extension was not reloaded.' }] }
    : { content: [{ type: 'text', text: 'Reloading.' }] } });
  if (!busy) {
    ownerDid('extension reload');
    // After the answer has left.
    setTimeout(() => chrome.runtime.reload(), 300);
  }
}

bridge.onMessage((message: HostToExtension) => {
  switch (message.t) {
    case 'host':
      bridge.send({ t: 'info', browser: browserInfo() });
      break;
    case 'audit_failed':
      record({ time: Date.now(), session: '', icon: 'alert', summary: `The audit log could not be written (${String(message.reason).slice(0, 100)}). Actions go on but are not logged`, ok: false });
      notifyOwner('PairTab cannot write its audit log', 'Check the free disk space. Actions are not being logged.');
      refreshStatus();
      break;
    case 'open':
      void onOpen(message.cid, message.msg);
      break;
    case 'msg':
      void onCall(message.cid, message.msg);
      break;
    case 'chat':
      chat.fromAgent(message.cid, message.msg);
      break;
    case 'close':
      chat.disconnected(message.cid);
      for (const cid of message.cid === -1 ? [...clientSessions.keys()] : [message.cid]) {
        clientSessions.delete(cid);
        void sessions.clientClosed(cid, message.cid === -1);
      }
      break;
  }
});

// ── toolbar, tab groups and overlays follow the state ──

sessions.lookFor = groupLook;
installStatus();
onNoticeChanged(() => refreshStatus());
let wasConnected = false;
bridge.onStatus(() => {
  // Once per loss: every failed retry reports "disconnected" again.
  const lost = wasConnected && !bridge.connected;
  wasConnected = bridge.connected;
  if (!lost || !pendingQuestions().length && !sessions.all().some(active))
    return;
  record({ time: Date.now(), session: '', icon: 'link', summary: 'Lost the connection to Hermes', ok: false });
  withdrawAll();
});

// ── stop ──

const UNKNOWN_SESSION = { ok: false, error: 'That session is no longer known, so nothing was changed.' };

/** False when the id means nothing: the owner must not be told that something was stopped. */
async function stop(sessionId: string | undefined, reason: string): Promise<boolean> {
  // Stopping one conversation stops every conversation of that agent.
  const agent = sessionId ? sessions.agentOf(sessionId) : undefined;
  if (sessionId && agent === undefined)
    return false;
  for (const s of agent === undefined ? sessions.all() : sessions.ofAgent(agent)) {
    if (!s.stopped && s.tabs.size)
      record({ time: Date.now(), session: s.title, icon: 'stop', summary: `You stopped ${s.title}`, ok: true, you: true });
  }
  ownerDid(sessionId ? 'stop' : 'stop all', { agent });
  chat.stopTurns(agent);
  if (agent !== undefined)
    await sessions.stopAgent(agent, reason);
  else
    await sessions.stopAll(reason);
  return true;
}

/** The owner's answer from an extension page, to an approval or to a sign-in request. */
async function answer(id: string, value: string): Promise<void> {
  const q: Question | undefined = pendingQuestions().find(x => x.id === id);
  if (q) {
    const allowed = value !== 'deny';
    record({ time: Date.now(), session: q.agent, icon: allowed ? 'allow' : 'deny', summary: allowed ? `You allowed ${q.agent} to ${q.log}${value === 'always' ? '' : ', once'}` : `You denied: ${q.log}`, ok: true, you: true });
    const where = q.card.rows.find(([name]) => name === 'Where')?.[1].map(v => typeof v === 'string' ? v : v.b).join('');
    ownerDid(allowed ? 'allow' : 'deny', { agent: q.agent, site: where, label: q.log });
    answerQuestion(id, value);
    return;
  }
  if (value !== 'continue' && value !== 'skip')
    return;
  const hold = await releaseHold(id, value);
  if (!hold)
    return;
  ownerDid(value === 'continue' ? 'sign-in continue' : 'sign-in skip', { agent: hold.agent });
  const card = hold.kind === 'card';
  record({ time: Date.now(), session: hold.agent, icon: 'person', summary: value === 'continue' ? (card ? 'You entered your card details' : 'You signed in yourself') : (card ? 'You skipped the card details' : 'You skipped signing in'), ok: true, you: true });
  const owner = sessions.ownerOf(hold.tabId);
  if (owner && !owner.stopped) {
    // Attach again, so console and network logs restart from here.
    await debuggerFor(hold.tabId).ensureAttached().catch(() => {});
    owner.acted = Date.now();
  }
  await render(hold.tabId);
  refreshStatus();
}

setUserCanceledHandler(() => void stop(undefined, 'the owner clicked Cancel on Chrome\'s debugging bar'));

chrome.commands.onCommand.addListener(command => {
  if (command === 'stop-agents')
    void stop(undefined, 'the owner pressed the stop shortcut');
});

/** Settles once the stored sessions are back, and with them who has which tab. */
let sessionsRestored = () => {};
installDownloadGuard((session, site, approval, name, result) => bridge.send({
  t: 'audit',
  entry: { agent: session.title, session: session.id, site, action: 'download', label: name, class: 2, result, approval },
}), new Promise<void>(resolve => sessionsRestored = resolve));

// ── UI and content script messages ──

async function state(tabId?: number) {
  const settings = await getSettings();
  await holdsReady;
  // "In view" is the tab on screen: the active one of the window used last.
  const [shown] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
  return {
    state: overallState(),
    connected: bridge.connected,
    offline: offline(),
    lastError: bridge.lastError,
    sessions: await Promise.all(sessions.all().map(async s => ({
      id: s.id, title: s.title, state: sessionState(s), stopped: s.stopped, busy: s.busy, attended: s.attended,
      conversation: s.conversation, sharedTab: s.shared,
      now: s.busy ?? s.step, detail: s.error?.detail, blocked: s.blocked,
      tabs: (await Promise.all([...s.tabs].map(id => chrome.tabs.get(id).catch(() => undefined)))).filter(Boolean)
        .map(t => ({ id: t!.id, title: t!.title, url: t!.url, host: hostnameOf(t!.url) || t!.url || '', active: t!.id === shown?.id })),
    }))),
    stoppedAll: sessions.globalStop,
    questions: waiting(),
    activity: (await recent()).slice(-50),
    settings: { sitePolicy: settings.sitePolicy, siteRules: settings.siteRules, devSites: settings.devSites },
    notice: noticeState(),
    chat: accepted() ? (await chat.ready, chat.agents(tabId)) : [],
    share: tabId === undefined || !accepted() ? undefined : await panels.status(tabId),
    elsewhere: accepted() ? chat.requestsElsewhere(tabId) : [],
  };
}

/** Chat is taken from the side panel page and nowhere else: not the approval window, not a web page. */
function fromPanel(sender: chrome.runtime.MessageSender): boolean {
  return fromOwner(sender) && sender.id === chrome.runtime.id && sender.url!.split(/[?#]/)[0] === chrome.runtime.getURL('ui/panel.html');
}

async function chatMessage(message: any, tabId: number | undefined): Promise<unknown> {
  if (!accepted())
    return { ok: false, error: 'Accept the notice first.' };
  const agent = String(message.agent ?? '');
  switch (message.action) {
    case 'send':
    case 'retry': {
      if (tabId !== undefined)
        await panels.select(tabId, agent);
      const tab = await panels.told(tabId);
      return message.action === 'send' ? chat.say(agent, String(message.text ?? ''), { tabId, tab }) : chat.retry(agent, { tabId, tab });
    }
    case 'new': await chat.newConversation(agent, tabId); return { ok: true };
    case 'select':
    case 'share':
      if (tabId === undefined)
        return { ok: false, error: 'This panel is not on a tab.' };
      await (message.action === 'select' ? panels.select(tabId, agent) : panels.shareAgain(tabId));
      return { ok: true };
    case 'stop': {
      // By name: an agent working only in chat has no browser session.
      ownerDid('stop', { agent });
      chat.stopTurns(agent);
      await sessions.stopAgent(agent, 'the owner pressed Stop');
      return { ok: true };
    }
    case 'answer':
      return { ok: chat.answerRequest(String(message.id), message.answer === 'allow') };
  }
  return { ok: false, error: 'unknown message' };
}

/**
 * Whether a message comes from the extension's own UI, used by the owner. A tab an agent owns is
 * never that, whatever it shows: an agent must not be able to answer, resume or change settings by
 * driving one of our pages.
 */
function fromOwner(sender: chrome.runtime.MessageSender): boolean {
  if (!sender.url?.startsWith(chrome.runtime.getURL('')))
    return false;
  if (sender.tab?.url?.startsWith('http'))
    return false;
  return sender.tab?.id === undefined || !sessions.ownerOf(sender.tab.id);
}

const overlayTold = new Map<number, number>();

/** The page under an agent took the overlay away: the owner hears it, at most once a minute per tab. */
function overlayRemoved(tabId: number | undefined): void {
  const session = tabId === undefined ? undefined : sessions.ownerOf(tabId);
  if (tabId === undefined || !session || Date.now() - (overlayTold.get(tabId) ?? 0) < 60_000)
    return;
  overlayTold.set(tabId, Date.now());
  record({ time: Date.now(), session: session.title, icon: 'alert', summary: 'The page removed the frame and Stop button. Stop is still in this panel and on Alt+Shift+K', ok: false, tabId });
  notifyOwner('A page removed PairTab’s Stop button', `${session.title}: stop it from the side panel or with Alt+Shift+K.`);
  refreshStatus();
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== 'string' || !message.type.startsWith('hb-'))
    return false;
  // Only our own pages may answer, resume or change settings. A content script may only stop.
  const fromExtensionPage = fromOwner(sender);
  const handle = async (): Promise<unknown> => {
    if (message.type === 'hb-stop') {
      const stopped = await stop(message.sessionId, message.sessionId ? 'the owner pressed Stop' : 'the owner pressed Stop all');
      return stopped ? { ok: true } : UNKNOWN_SESSION;
    }
    if (message.type === 'hb-overlay-removed') {
      overlayRemoved(sender.tab?.id);
      return { ok: true };
    }
    if (!fromExtensionPage)
      return { ok: false, error: 'not allowed' };
    await noticeReady;
    switch (message.type) {
      case 'hb-state':
        return await state(panels.tabOfPanel(sender.url));
      case 'hb-chat':
        return fromPanel(sender) ? await chatMessage(message, panels.tabOfPanel(sender.url)) : { ok: false, error: 'not allowed' };
      case 'hb-notice': {
        if (message.action === 'accept') {
          // Only the panel offers Accept.
          if (!sender.url!.startsWith(chrome.runtime.getURL('ui/panel.html')))
            return { ok: false, error: 'not allowed' };
          await accept();
          ownerDid('notice accepted', { label: `version ${noticeState().version}` });
        } else {
          const had = accepted();
          await decline();
          chat.stopTurns();
          if (had)
            await sessions.releaseAll('the owner withdrew their acceptance of the notice');
          ownerDid(had ? 'notice withdrawn' : 'notice not accepted');
        }
        return { ok: true };
      }
      case 'hb-resume': {
        const agent = message.sessionId ? sessions.agentOf(message.sessionId) : undefined;
        if (message.sessionId && agent === undefined)
          return UNKNOWN_SESSION;
        if (agent !== undefined)
          sessions.resumeAgent(agent);
        else
          sessions.resumeAll();
        ownerDid(message.sessionId ? 'resume' : 'resume all', { agent });
        return { ok: true };
      }
      case 'hb-answer':
        await answer(String(message.id), String(message.answer));
        return { ok: true };
      case 'hb-dismiss': {
        const s = sessions.sessions.get(message.sessionId);
        if (s) {
          s.blocked = undefined;
          sessions.changed();
        }
        return { ok: true };
      }
      case 'hb-settings-save': {
        const { sitePolicy, siteRules, devSites } = message.settings ?? {};
        const change = Object.fromEntries(Object.entries({ sitePolicy, siteRules, devSites }).filter(([, v]) => v !== undefined));
        await saveSettings(change);
        ownerDid('settings', { label: Object.keys(change).join(', ') });
        return { ok: true };
      }
    }
    return { ok: false, error: 'unknown message' };
  };
  handle().then(sendResponse, error => sendResponse({ ok: false, error: errorMessage(error) }));
  return true;
});

// ── lifecycle ──

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === 'reconnect' && !bridge.connected)
    bridge.connect();
  if (alarm.name === 'reconnect') {
    void sessions.sweepIdle();
    // A cut-off conversation stops counting as at work by time alone, which may bring a mark.
    refreshStatus();
  }
});

chrome.runtime.onStartup.addListener(() => bridge.connect());

chrome.webNavigation.onCompleted.addListener(details => {
  if (details.frameId !== 0)
    return;
  onNavigated(details.tabId);
});

chrome.tabs.onRemoved.addListener(tabId => forgetTab(tabId));

// Backstop for the network block rules: a brand-new agent tab (a popup, say) can start loading
// before the rules include its tab id. Catch blocked sites at navigation time too.
async function enforceBlock(tabId: number, url: string): Promise<void> {
  // The owner's own browsing in a shared tab, or from it, is theirs.
  if (sessions.ownerOf(tabId)) {
    if (!sessions.agentHolds(tabId))
      return;
  } else {
    const opener = (await chrome.tabs.get(tabId).catch(() => undefined))?.openerTabId;
    if (opener === undefined || !sessions.opensForAgent(opener))
      return;
  }
  const host = /^https?:\/\/([^/?#]*)/i.exec(url)?.[1].replace(/:\d+$/, '') ?? '';
  const block = await blockedBy(url)
    ?? (host.endsWith('.') && (await getSettings()).siteRules.some(r => r.action === 'block') ? { category: 'address' } : null);
  if (!block)
    return;
  const page = chrome.runtime.getURL(`ui/blocked.html?category=${encodeURIComponent(block.category)}`);
  await chrome.tabs.update(tabId, { url: `${page}#${url}` }).catch(() => {});
}
// The network rule refused the request (a redirect, say): the error page is replaced by ours.
chrome.webNavigation.onErrorOccurred.addListener(d => {
  if (d.frameId === 0 && d.error === 'net::ERR_BLOCKED_BY_CLIENT')
    void enforceBlock(d.tabId, d.url);
});
chrome.webNavigation.onBeforeNavigate.addListener(d => {
  if (d.frameId === 0)
    void enforceBlock(d.tabId, d.url);
});
chrome.webNavigation.onCommitted.addListener(d => {
  if (d.frameId === 0 && !d.url.startsWith(chrome.runtime.getURL('')))
    void enforceBlock(d.tabId, d.url);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.settings)
    void sessions.updateBlockRules();
});

chrome.runtime.onInstalled.addListener(() => void migrateStoredSettings());

async function start(): Promise<void> {
  sessions.installListeners();
  // At once: a click or a panel's connection may be what woke the worker.
  panels.installPanels();
  await panels.setUp().catch(() => {});
  await holdsReady;
  await noticeReady;
  await sessions.restore().catch(() => {});
  sessionsRestored();
  await panels.verify().catch(() => {});
  await detachLeftoverDebuggers().catch(() => {});
  await chrome.alarms.create('reconnect', { periodInMinutes: 0.5 });
  bridge.connect();
}

void start();
