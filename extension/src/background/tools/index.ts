import type { ToolResult } from '../../../../src/shared/protocol';
import { describe, record } from '../activity';
import { bridge } from '../bridge';
import { debuggerFor, existingDebugger } from '../cdp';
import { SENSITIVE_MESSAGE } from '../guard';
import { agentActing, arm, disarm, settle } from '../newtabs';
import { showWorking } from '../indicator';
import { accepted, NOT_ACCEPTED, noticeReady } from '../notice';
import { sessions, type Session } from '../sessions';
import { holdOn, holdsReady } from '../signin';
import { errorResult, hostnameOf, ToolError, withTimeout } from '../util';
import { askToSignIn, sensitiveKind, signIn } from './signin';
import { normalizeUrl, type Ctx, type ToolFn } from './common';
import { fileUpload, formInput, pointer } from './computer';
import { debugTool } from './debug';
import { javascriptTool, readConsole, readNetwork } from './devtools';
import { find, getPageText, readPage, waitFor } from './read';
import { handleDialog, navigate, resizeWindow, sessionEnd, tabsClose, tabsContext, tabsCreate, turnEnd } from './tabs';

/** True only in the test build (scripts/build.mjs --test); release builds carry no test hooks. */
declare const __HB_TEST__: boolean;

const TOOLS: Record<string, ToolFn> = {
  tabs_list: tabsContext,
  tab_new: tabsCreate,
  tab_close: tabsClose,
  navigate,
  outline_page: readPage,
  find,
  page_text: getPageText,
  wait_for: waitFor,
  pointer,
  form_input: formInput,
  run_js: javascriptTool,
  console_log: readConsole,
  network_log: readNetwork,
  upload_files: fileUpload,
  resize: resizeWindow,
  dialog: handleDialog,
  sign_in: signIn,
  _session_end: sessionEnd,
  _turn_end: turnEnd,
};
if (__HB_TEST__)
  TOOLS._debug = debugTool;

/** Tools that work while a session is stopped: they only report. */
const ALWAYS_ALLOWED = new Set(['tabs_list', '_session_end', '_turn_end', '_debug']);
/** Tools that work before the owner accepted the notice: none touches a tab. */
const BEFORE_NOTICE = new Set(['_session_end', '_turn_end', '_debug']);
const LOOK = new Set(['tabs_list', 'outline_page', 'find', 'page_text', 'wait_for', 'console_log', 'network_log']);
const LOOK_ACTIONS = new Set(['screenshot', 'zoom', 'wait', 'scroll', 'scroll_to', 'hover']);

export function hasTool(name: string): boolean {
  return Object.hasOwn(TOOLS, name);
}

const stoppedError = (reason: string) => new ToolError(`The owner stopped this agent in the browser (${reason}). Do not continue with browser actions and do not work around it; tell them. Only they can resume it, from the PairTab side panel.`, 'stopped');
const notAccepted = () => new ToolError(NOT_ACCEPTED, 'not_accepted');

/** The host an agent asked to open, when that is what was refused. */
function askedHost(name: string, args: Record<string, any>): string | undefined {
  if (name !== 'navigate' && name !== 'tab_new' || typeof args.url !== 'string' || args.url === 'back' || args.url === 'forward')
    return undefined;
  try {
    return hostnameOf(normalizeUrl(args.url)) || undefined;
  } catch {
    return undefined;
  }
}

/** One audit line per action. Typed text is recorded as its length only, the site as its host only. */
async function audit(ctx: Ctx, name: string, args: Record<string, any>, r: ToolResult, code: string | undefined): Promise<void> {
  const tabId = ctx.effect?.tabId ?? ctx.session.currentTabId;
  const tab = tabId !== undefined ? await chrome.tabs.get(tabId).catch(() => undefined) : undefined;
  const typed = name === 'pointer' && args.action === 'type' ? String(args.text ?? '').length
    : name === 'form_input' && args.value !== undefined ? String(args.value).length : undefined;
  const cls = code === 'blocked_site' || code === 'sensitive_field' || code === 'restricted' || code === 'signin_wait' || code === 'not_accepted' ? 3
    : ctx.audit.cls ?? (LOOK.has(name) || (name === 'pointer' && LOOK_ACTIONS.has(args.action)) ? 0 : 1);
  bridge.send({
    t: 'audit',
    entry: {
      agent: ctx.session.title,
      session: ctx.session.id,
      // A refused open names the site that was refused, not the one the tab stayed on.
      site: (r.isError ? askedHost(name, args) : undefined) ?? (hostnameOf(tab?.url) || undefined),
      action: name === 'pointer' ? String(args.action) : name,
      label: ctx.audit.label,
      class: cls,
      result: r.isError ? code ?? 'error' : 'ok',
      approval: ctx.audit.approval,
      textLength: typed,
    },
  });
}

async function runTool(session: Session, name: string, args: Record<string, any>): Promise<ToolResult> {
  if (!hasTool(name))
    return errorResult(new ToolError(`Unknown tool "${name}".`));
  const fn = TOOLS[name];
  const ctx: Ctx = { session, cancelGen: session.cancelGen, audit: {} };
  const internal = name.startsWith('_');
  const started = Date.now();
  session.lastActivity = started;
  // The group is in use again: its check mark goes at once.
  if (!internal)
    session.finished = false;
  let r: ToolResult;
  let code: string | undefined;
  let acting: number | undefined;
  let unhook = () => {};
  try {
    await holdsReady;
    await noticeReady;
    if (!accepted() && !BEFORE_NOTICE.has(name))
      throw notAccepted();
    if (session.stopped && !ALWAYS_ALLOWED.has(name))
      throw stoppedError(session.stopped);
    if (!internal) {
      session.busy = session.step || describe(name, args).now;
      sessions.changed();
      // A shared tab is under the block rules only while its agent works in it.
      if (session.shared !== undefined)
        await sessions.updateBlockRules();
    }
    // Stop answers at once, whatever the tool is in the middle of. The tool's own later steps fail,
    // because a stopped session cannot drive its tabs.
    const stopped = new Promise<never>((_, reject) => {
      unhook = session.onStop(reason => reject(stoppedError(reason)));
    });
    if (opensThings(name, args))
      acting = await startActing(session, args.tabId, name === 'run_js');
    r = ALWAYS_ALLOWED.has(name) ? await fn(ctx, args) : await Promise.race([fn(ctx, args), stopped]);
  } catch (error: any) {
    const failed = !accepted() ? notAccepted() : session.stopped ? stoppedError(session.stopped) : error;
    code = failed?.code;
    r = errorResult(failed);
    // Typing into a password or card field was refused: ask the owner to do it, and stop reading.
    const at = ctx.effect?.tabId;
    if (failed === error && error?.askSignIn && session.attended && at !== undefined) {
      const asked = await sensitiveKind(at).then(kind => askToSignIn(session, at, kind)).then(() => true, () => false);
      if (asked)
        r = errorResult(new ToolError(`${SENSITIVE_MESSAGE} The owner has been asked to do it in that tab. Until they press Continue or Skip you cannot read or act on it. Call sign_in to wait for them.`, 'sensitive_field'));
    }
  } finally {
    if (acting !== undefined)
      stopActing(session, acting, name === 'run_js');
    // Going to a page opens nothing, so the guard put up for "Leave site?" comes off a shared tab at once.
    if (name === 'navigate' && session.shared !== undefined)
      void disarm(session.shared).catch(() => {});
    unhook();
    session.busy = undefined;
    session.lastActivity = Date.now();
    // After the grace in which the page may still act on the agent's click (newtabs.ts).
    if (session.shared !== undefined)
      setTimeout(() => void sessions.updateBlockRules(), 5_600);
  }
  const tabId = ctx.effect?.tabId;
  if (!internal)
    await noteState(session, name, args, code, tabId, r);
  if (tabId !== undefined && !r.isError && name !== 'tab_close' && accepted()) {
    if (name !== 'console_log' && name !== 'network_log')
      void showWorking(session, tabId);
  }
  if (!internal) {
    const words = describe(name, args);
    if (code === 'blocked_site')
      record({ time: started, session: session.title, icon: 'blocked', summary: `Didn’t open ${session.blocked?.host ?? 'a site'}: it’s on your blocked list`, ok: false, tabId });
    else if (name !== 'sign_in' && name !== 'tabs_list' && code !== 'stopped' && code !== 'not_accepted')
      record({ time: started, session: session.title, icon: r.isError ? 'alert' : words.icon, summary: r.isError ? words.failed : words.done, ok: !r.isError, tabId });
    await audit(ctx, name, args, r, code);
    sessions.changed();
    if (session.notes.length)
      r = { ...r, content: [...r.content, ...session.notes.splice(0).map(note => ({ type: 'text' as const, text: note }))] };
  }
  return r;
}

/** What the panel and the overlay show besides working and waiting: a failure or a blocked site. */
async function noteState(session: Session, name: string, args: Record<string, any>, code: string | undefined, tabId: number | undefined, r: ToolResult): Promise<void> {
  if (code === 'blocked_by_other_extension') {
    const tab = tabId !== undefined ? await chrome.tabs.get(tabId).catch(() => undefined) : undefined;
    session.error = { at: Date.now(), tabId, detail: `${code} · ${hostnameOf(tab?.url) || 'page'} · ${new Date().toLocaleTimeString()}` };
  } else if (code === 'blocked_site') {
    const tab = tabId !== undefined ? await chrome.tabs.get(tabId).catch(() => undefined) : undefined;
    const host = askedHost(name, args) ?? (hostnameOf(tab?.url?.split('#')[1] ?? tab?.url) || 'a site');
    session.blocked = { host, why: 'It’s on your blocked list. You manage that list in this extension’s settings.' };
  } else if (!r.isError && name !== 'tabs_list') {
    session.error = undefined;
    if (name === 'navigate' || name === 'tab_new')
      session.blocked = undefined;
  }
}

/** Whether the call can make a page open a tab, a file chooser or a print dialog. */
const opensThings = (name: string, args: Record<string, any>) => name === 'run_js' || name === 'form_input'
  || name === 'pointer' && !LOOK_ACTIONS.has(args.action);

/** For that time the page's new tabs come to us, and a file input opens no chooser. */
async function startActing(session: Session, asked: unknown, scripted: boolean): Promise<number | undefined> {
  const tabId = asked === undefined || asked === null || asked === '' ? session.currentTabId : Number(asked);
  if (tabId === undefined || sessions.ownerOf(tabId) !== session || session.stopped || holdOn(tabId) || existingDebugger(tabId)?.dialog)
    return undefined;
  // A tab that cannot be attached fails in the tool itself, with its own message.
  await withTimeout((async () => {
    const d = debuggerFor(tabId);
    await d.ownContexts();
    await d.send('Page.setInterceptFileChooserDialog', { enabled: true });
    // A shared tab is armed by the input itself (newtabs.ts, beforeInput), not while the call asks or waits.
    if (session.shared !== tabId)
      await arm(tabId, scripted);
  })(), 3000, 'busy').catch(() => {});
  return tabId;
}

/** Not awaited: a page with a dialog open answers only after the dialog. */
function stopActing(session: Session, tabId: number, scripted: boolean): void {
  // Not after the tab left the session (unshared, handed on, dragged out): it must work as before.
  if (holdOn(tabId) || sessions.ownerOf(tabId) !== session)
    return;
  if (session.shared !== tabId || agentActing(tabId))
    void settle(tabId, scripted);
  setTimeout(() => {
    if (!agentActing(tabId))
      void existingDebugger(tabId)?.send('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {});
  }, 5_500);
}

/** Entry point for calls from agents: one call at a time per session. */
export function callTool(session: Session, name: string, args: Record<string, any>): Promise<ToolResult> {
  return session.run(() => runTool(session, name, args));
}
