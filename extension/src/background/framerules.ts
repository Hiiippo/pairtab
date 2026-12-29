// What may be read or used in a tab, decided again for every read and input: the page the tab shows
// must be one the owner's site rules allow (not blocked, not still waiting for a yes), and a frame is
// off limits when its own address, or that of a frame it lies in, is blocked.

import { debuggerFor } from './cdp';
import { blockedBy, unapproved } from './policy';
import { sessions } from './sessions';
import { getSettings } from './settings';
import { ToolError, withTimeout } from './util';

export const blockedFrameError = () => new ToolError('This tab has a frame at an address that the owner\'s site rules block, so it is not read or used. Do not try to reach it another way.', 'blocked_frame');

export const siteNotAllowedError = () => new ToolError('This tab has gone to a site the owner has not allowed yet, so nothing was read or done there. Call again and the owner is asked.', 'site_not_allowed');

type Frame = chrome.webNavigation.GetAllFrameResultDetails;

const hasBlockRules = async () => (await getSettings()).siteRules.some(r => r.action === 'block');

// The address each document was loaded from: a page can rewrite the one it shows.
const loadedFrom = new Map<string, string>();
/** When a frame at a blocked address was last seen in a tab: a picture can lag behind the frames. */
const blockedSeen = new Map<number, number>();
const PICTURE_QUIET_MS = 1000;

function noteAddress(details: { tabId: number; frameId: number; url: string }): void {
  if (details.frameId !== 0) {
    void blockedBy(details.url).then(block => {
      if (block)
        blockedSeen.set(details.tabId, Date.now());
    });
  }
}

chrome.webNavigation.onCommitted.addListener(details => {
  const documentId = (details as { documentId?: string }).documentId;
  if (documentId) {
    loadedFrom.set(documentId, details.url);
    if (loadedFrom.size > 3000)
      loadedFrom.delete(loadedFrom.keys().next().value!);
  }
  noteAddress(details);
});
chrome.webNavigation.onHistoryStateUpdated.addListener(noteAddress);
chrome.webNavigation.onReferenceFragmentUpdated.addListener(noteAddress);

/** Whether the document is at, or was loaded from, a blocked address. */
async function isBlocked(frame: { url: string; documentId?: string }): Promise<boolean> {
  const loaded = frame.documentId ? loadedFrom.get(frame.documentId) : undefined;
  return !!(await blockedBy(frame.url) || loaded && await blockedBy(loaded));
}

async function blockedOf(all: Frame[], frame: Frame): Promise<boolean> {
  for (let f: Frame | undefined = frame, depth = 0; f && depth < 30; depth++) {
    if (await isBlocked(f))
      return true;
    const parent: number = f.parentFrameId;
    f = all.find(x => x.frameId === parent);
  }
  return false;
}

/** Throws unless the owner's site rules let this session use a page at `url`. */
export async function assertPageAllowed(tabId: number, url: string): Promise<void> {
  if (await blockedBy(url))
    throw blockedFrameError();
  const session = sessions.ownerOf(tabId);
  if (!session)
    throw new ToolError(`Tab ${tabId} is no longer in this session.`, 'not_owned');
  if (await unapproved(session, url))
    throw siteNotAllowedError();
}

/** The same for the page the tab shows now. Returns its document's id. */
export async function assertTabAllowed(tabId: number): Promise<string | undefined> {
  const top = await chrome.webNavigation.getFrame({ tabId, frameId: 0 }).catch(() => null);
  if (!top) {
    await assertPageAllowed(tabId, (await chrome.tabs.get(tabId)).url ?? '');
    return undefined;
  }
  const documentId = (top as { documentId?: string }).documentId;
  if (await isBlocked({ url: top.url, documentId }))
    throw blockedFrameError();
  await assertPageAllowed(tabId, top.url);
  return documentId;
}

/**
 * Before a frame is read or given input. Returns the id of the document that was checked, so that the
 * work is bound to it.
 */
export async function checkFrame(tabId: number, frameId: number): Promise<string> {
  const all = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null) ?? [];
  const frame = all.find(f => f.frameId === frameId);
  const top = all.find(f => f.frameId === 0);
  if (!frame || !top)
    throw new ToolError('That frame is gone (the page changed). Read the page again to get fresh refs.', 'stale_ref');
  if (await blockedOf(all, frame))
    throw blockedFrameError();
  await assertPageAllowed(tabId, top.url);
  return frame.documentId;
}

/** Whether the frame shows Chrome's own error page, which holds nothing of its address. */
export const showsErrorPage = (tabId: number, frameId: number): Promise<boolean> =>
  // No answer counts as not the error page: the stricter of the two.
  withTimeout(chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, func: () => 1, injectImmediately: true }), 10_000, 'The frame did not respond.')
    .then(() => false, (error: any) => String(error?.message ?? error).includes('error page'));

/** Whether the tab shows anything of a blocked address in one of its frames. */
export async function hasBlockedFrame(tabId: number): Promise<boolean> {
  if (!await hasBlockRules())
    return false;
  const all = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null);
  if (!all)
    return true;
  for (const frame of all) {
    // A request the network rules refused leaves the error page.
    if (await blockedOf(all, frame) && !await showsErrorPage(tabId, frame.frameId))
      return true;
  }
  return false;
}

export async function assertNoBlockedFrame(tabId: number): Promise<void> {
  if (await hasBlockedFrame(tabId))
    throw blockedFrameError();
}

/**
 * Takes a picture of the tab, which shows every frame: only of a page that may be used, the same one
 * before and after, with no blocked frame then or just before.
 */
export async function pictureOfAllowed<T>(tabId: number, take: () => Promise<T>): Promise<T> {
  const changed = () => new ToolError('The page changed while the picture was taken, so it was dropped. Try again.', 'stale_page');
  let left = false;
  const off = debuggerFor(tabId).onEvent((method, params) => {
    if (method === 'Page.frameNavigated' && !params.frame?.parentId)
      left = true;
  });
  const quiet = () => {
    if (Date.now() - (blockedSeen.get(tabId) ?? -PICTURE_QUIET_MS) < PICTURE_QUIET_MS)
      throw blockedFrameError();
  };
  try {
    const before = await assertTabAllowed(tabId);
    await assertNoBlockedFrame(tabId);
    if (await hasBlockRules())
      quiet();
    const out = await take();
    await assertNoBlockedFrame(tabId);
    if (await hasBlockRules())
      quiet();
    if (await assertTabAllowed(tabId) !== before || left)
      throw changed();
    return out;
  } finally {
    off();
  }
}

/**
 * Whether a dialog's words stay unread. Which frame raised it is not certain (a blank frame has no
 * address of its own), so any blocked frame in the tab counts.
 */
export async function dialogHidden(tabId: number, dialog: { url?: string } | undefined): Promise<boolean> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  const session = sessions.ownerOf(tabId);
  if (!tab || !session || await blockedBy(tab.url ?? '') || await blockedBy(dialog?.url ?? '') || await unapproved(session, tab.url ?? ''))
    return true;
  if (!await hasBlockRules())
    return false;
  const all = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null);
  if (!all)
    return true;
  for (const frame of all) {
    if (await isBlocked(frame))
      return true;
  }
  return false;
}

/** Whether a console message or request may be shown, by where it came from. */
export async function recordHidden(tabId: number, record: { page?: string; from?: string[] }): Promise<boolean> {
  const session = sessions.ownerOf(tabId);
  if (!session || await unapproved(session, record.page ?? ''))
    return true;
  if (!record.from)
    return hasBlockRules();
  for (const url of record.from) {
    if (await blockedBy(url))
      return true;
  }
  return false;
}
