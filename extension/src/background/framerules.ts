// The owner's block rules, applied to every frame of a tab: a frame is off limits when its own
// address, or that of a frame it lies in, is blocked.

import { blockedBy } from './policy';
import { getSettings } from './settings';
import { ToolError, withTimeout } from './util';

export const blockedFrameError = () => new ToolError('This tab has a frame at an address that the owner\'s site rules block, so it is not read or used. Do not try to reach it another way.', 'blocked_frame');

type Frame = chrome.webNavigation.GetAllFrameResultDetails;

const hasBlockRules = async () => (await getSettings()).siteRules.some(r => r.action === 'block');

async function blockedOf(all: Frame[], frame: Frame): Promise<boolean> {
  for (let f: Frame | undefined = frame, depth = 0; f && depth < 30; depth++) {
    if (await blockedBy(f.url))
      return true;
    const parent: number = f.parentFrameId;
    f = all.find(x => x.frameId === parent);
  }
  return false;
}

/**
 * Before a frame is read or given input. Returns the id of the document that was checked, so that the
 * work can be bound to it; nothing while there are no block rules.
 */
export async function checkFrame(tabId: number, frameId: number): Promise<string | undefined> {
  if (!await hasBlockRules())
    return undefined;
  const all = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null) ?? [];
  const frame = all.find(f => f.frameId === frameId);
  if (!frame)
    throw new ToolError('That frame is gone (the page changed). Read the page again to get fresh refs.', 'stale_ref');
  if (await blockedOf(all, frame))
    throw blockedFrameError();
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
