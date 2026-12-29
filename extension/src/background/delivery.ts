// Where pointer input has to be sent so that it reaches the element the gate judged, the last check
// that it is still there, and the proof that the input arrived. Chrome finds a frame of another site
// under a point only in what the tab has drawn; a hidden tab may have drawn nothing, and the press
// then stops at the <iframe> element with no error. Sent to the frame's own DevTools session, with
// the frame's coordinates, it needs no such search.

import type { OwnContext } from './cdp';
import { callFrame } from './page';
import { ToolError } from './util';

/** One frame on the way from the top document to the target, with the point in its coordinates. */
export interface Hop {
  frameId: number;
  x: number;
  y: number;
  /** The element the gate judged at the point in this frame (on the way: the <iframe>); '' for none. */
  key?: string;
}

/** Where to send input: a DevTools session (none: the tab's own) and the point as it counts there. */
export interface Spot {
  sessionId?: string;
  x: number;
  y: number;
  /** The frames to the target. Unknown: arrival cannot be shown, and nothing may be pressed. */
  route?: Hop[];
}

/**
 * The spot for a point whose way through the frames is `route` (as the gate walked it). `known`
 * holds the frames' sessions, looked up before the gate's read: nothing slow may come after it.
 */
export function spotFor(point: { x: number; y: number }, route: Hop[] | undefined, known: (frameId: number) => OwnContext | undefined): Spot {
  if (!route?.length)
    return { x: point.x, y: point.y };
  if (route.length === 1)
    return { x: point.x, y: point.y, route };
  const sessions = route.map(h => {
    const context = known(h.frameId);
    if (!context)
      throw new ToolError('A frame on the way to that point cannot be told apart right now, so nothing was pressed. Look at the page again.', 'stale_approval');
    return context.sessionId;
  });
  const sessionId = sessions[sessions.length - 1];
  if (!sessionId)
    return { x: point.x, y: point.y, route };
  // The session's coordinates are those of the outermost frame it draws on this way.
  let top = route.length - 1;
  while (top > 0 && sessions[top - 1] === sessionId)
    top--;
  return { sessionId, x: route[top].x, y: route[top].y, route };
}

const waiting = new Map<string, { tabId: number; frameId: number; done: () => void }>();

chrome.runtime.onMessage.addListener((message, sender) => {
  if (message?.type !== 'hbp-arrived' || sender.id !== chrome.runtime.id)
    return false;
  const wait = waiting.get(String(message.nonce));
  if (wait && sender.tab?.id === wait.tabId && sender.frameId === wait.frameId)
    wait.done();
  return false;
});

const moved = () => new ToolError('What is at that point is no longer what was checked, so nothing was pressed or dropped there. Look at the page again.', 'stale_approval');

/**
 * Call directly before the input is sent. For a press or a release it first looks, in every frame on
 * the way, that the element the gate judged is still at the point, and throws if that cannot be
 * shown. The returned function waits, briefly, until the target frame says the input arrived; false
 * means that cannot be shown, not that it did not happen.
 */
export async function expectArrival(tabId: number, spot: Spot, kind: 'press' | 'hover' | 'release', atElement = true, own?: { frameId: number; ref: string }): Promise<() => Promise<boolean>> {
  const judged = kind !== 'hover';
  const target = spot.route?.[spot.route.length - 1];
  if (!target) {
    if (judged)
      throw moved();
    return async () => false;
  }
  if (judged) {
    for (const hop of spot.route!.slice(0, -1)) {
      if (!await callFrame<boolean>(tabId, hop.frameId, 'stillAt', hop.x, hop.y, hop.key ?? '').catch(() => false))
        throw moved();
    }
  }
  const nonce = crypto.randomUUID();
  let done: () => void = () => {};
  const arrived = new Promise<boolean>(resolve => { done = () => resolve(true); });
  waiting.set(nonce, { tabId, frameId: target.frameId, done });
  const armed = await callFrame<boolean>(tabId, target.frameId, 'expectInput', nonce, kind, target.x, target.y, judged ? target.key ?? '' : null, atElement, own?.frameId === target.frameId ? own.ref : undefined)
    .catch(() => false);
  if (judged && !armed) {
    waiting.delete(nonce);
    throw moved();
  }
  return async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ok = armed && await Promise.race([arrived, new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 2000); })]);
    clearTimeout(timer);
    waiting.delete(nonce);
    return ok;
  };
}

export const notConfirmed = (what: string) => new ToolError(`${what} could not be shown to have reached its target, so do not count it as done. It may or may not have taken effect, and it was not repeated. Look at the page before trying again.`, 'not_confirmed');
