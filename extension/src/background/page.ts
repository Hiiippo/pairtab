// Calls into the page agent (content/page-agent.ts), which runs in the extension's isolated world
// in each frame of an owned tab. It is injected on demand, only into the session's own tabs.

import { debuggerFor, tabIsOwned, type OwnContext } from './cdp';
import { assertPageAllowed, blockedFrameError, checkFrame } from './framerules';
import { blockedBy } from './policy';
import { sleep, ToolError, withTimeout } from './util';

const AGENT_FILE = 'content/page-agent.js';

export interface ParsedRef { frameId: number; ref: string }

/** Accepts ref_12, ref_f3_12, and the forms other tools use (e12, @e12, 12). */
export function parseRef(input: unknown): ParsedRef {
  const raw = String(input ?? '').trim().replace(/^@/, '').replace(/^\[|\]$/g, '');
  let m = /^ref_f(\d+)_(\d+)$/.exec(raw);
  if (m)
    return { frameId: Number(m[1]), ref: raw };
  m = /^(?:ref_?|e)?(\d+)$/.exec(raw);
  if (m)
    return { frameId: 0, ref: `ref_${m[1]}` };
  throw new ToolError(`"${raw}" is not a ref. Refs look like ref_12; get them from outline_page or find.`, 'bad_ref');
}

export async function ensureAgent(tabId: number, frameIds?: number[]): Promise<void> {
  if (!tabIsOwned(tabId))
    throw new ToolError(`Tab ${tabId} is no longer in this session.`, 'not_owned');
  try {
    await withTimeout(chrome.scripting.executeScript({
      target: frameIds ? { tabId, frameIds } : { tabId, allFrames: true },
      files: [AGENT_FILE],
      injectImmediately: true,
    }), 20_000, 'The page did not respond within 20 seconds (it may be frozen or busy).');
  } catch (error: any) {
    if (error instanceof ToolError)
      throw error;
    const message = String(error?.message ?? error);
    if (message.includes('Cannot access') || message.includes('cannot be scripted'))
      throw new ToolError(`This page cannot be read by extensions (${message}). Navigate to a normal web page.`, 'restricted');
    if (message.includes('No tab with id'))
      throw new ToolError('The tab was closed.', 'closed');
    // Some frames (sandboxed, about:blank without a document yet) refuse injection; the rest still work.
    if (!frameIds && !message.includes('Frame with ID'))
      throw new ToolError(`Cannot read the page: ${message}`);
  }
}

/** Calls a page agent method in one frame. Injects the agent first if the frame does not have it. */
const refCounters = new Map<number, number>();

export function forgetTab(tabId: number): void {
  refCounters.delete(tabId);
}

export async function callFrame<T = any>(tabId: number, frameId: number, method: string, ...args: unknown[]): Promise<T> {
  if (!tabIsOwned(tabId))
    throw new ToolError(`Tab ${tabId} is no longer in this session (the user may have taken it back). Call tabs_list.`, 'not_owned');
  // These read and send nothing: they tell a frame its id, name its <iframe>s and hold typing back.
  const exempt = method === 'ping' || method === 'guard' || method === 'tokenFor';
  for (let attempt = 0; attempt < 2; attempt++) {
    let results: chrome.scripting.InjectionResult<any>[];
    // Every read and input is bound to the document that was checked: a page that has left since gets nothing.
    const documentId = exempt ? undefined : await checkFrame(tabId, frameId);
    try {
      // A page stuck in a loop never answers; give up so the session's later calls can run.
      results = await withTimeout(chrome.scripting.executeScript({
        target: documentId ? { tabId, documentIds: [documentId] } : { tabId, frameIds: [frameId] },
        func: agentCall,
        args: [method, args, frameId === 0 ? refCounters.get(tabId) ?? 0 : 0, frameId],
        injectImmediately: true,
      }), 30_000, 'The page did not respond within 30 seconds (it may be frozen or busy).');
    } catch (error: any) {
      if (error instanceof ToolError)
        throw error;
      const message = String(error?.message ?? error);
      if (message.includes('No frame with id') || message.includes('Frame with ID') || message.includes('No document with'))
        throw new ToolError('That frame is gone (the page changed). Read the page again to get fresh refs.', 'stale_ref');
      if (message.includes('Cannot access') || message.includes('cannot be scripted'))
        throw new ToolError(`This page cannot be read by extensions (${message}). Navigate to a normal web page.`, 'restricted');
      throw new ToolError(`Cannot reach the page: ${message}`);
    }
    const wrapped = results[0]?.result;
    if (wrapped && wrapped.__missing) {
      await ensureAgent(tabId, [frameId]);
      continue;
    }
    // The address can change without a new document; what came from a blocked one is dropped.
    if (documentId && await blockedBy(String(wrapped?.__u ?? '')))
      throw blockedFrameError();
    if (documentId && frameId === 0)
      await assertPageAllowed(tabId, String(wrapped?.__u ?? ''));
    if (frameId === 0 && typeof wrapped?.__c === 'number')
      refCounters.set(tabId, Math.max(refCounters.get(tabId) ?? 0, wrapped.__c));
    const value = wrapped?.__v;
    if (value && value.__error)
      throw new ToolError(value.__error, value.code ?? 'page_error');
    return value as T;
  }
  throw new ToolError('The page agent did not load in this frame.');
}

// Runs in the page's isolated world. Must be self-contained.
function agentCall(method: string, args: unknown[], minCounter: number, frameId: number): unknown {
  const agent = (globalThis as any).__hb;
  if (!agent)
    return { __missing: true };
  agent.bump(minCounter);
  agent.frame?.(frameId);
  const wrap = (v: unknown) => ({ __v: v, __c: agent.counter, __u: location.href });
  try {
    const value = agent.call(method, args);
    if (value && typeof value.then === 'function')
      return value.then(wrap, (e: any) => wrap({ __error: String(e?.message ?? e), code: e?.code }));
    return wrap(value);
  } catch (e: any) {
    return wrap({ __error: String(e?.message ?? e), code: e?.code });
  }
}

export interface FrameInfo { frameId: number; parentFrameId: number; url: string }

export async function frames(tabId: number): Promise<FrameInfo[]> {
  const all = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null);
  return (all ?? []).map(f => ({ frameId: f.frameId, parentFrameId: f.parentFrameId, url: f.url }));
}

/**
 * Our context in the frame with a given id, among the frames that have been told their id; undefined
 * when the frame cannot be told. Its sessionId is the DevTools session that draws the frame: none
 * for the tab's own. Frames of another site run in sessions of their own, the rest share their parent's.
 */
export async function frameSessions(tabId: number): Promise<(frameId: number) => OwnContext | undefined> {
  const d = debuggerFor(tabId);
  const found = new Map<number, OwnContext[]>();
  await Promise.all((await d.ownContexts()).map(async context => {
    const r = await withTimeout(d.send<any>('Runtime.evaluate', { contextId: context.id, expression: 'globalThis.__hb?.frameId', returnByValue: true }, context.sessionId), 5000, 'The frame did not respond.').catch(() => undefined);
    const id = r?.result?.value;
    if (typeof id === 'number')
      found.set(id, [...found.get(id) ?? [], context]);
  }));
  // Two documents claiming one frame id: no telling which is current.
  return id => found.get(id)?.length === 1 ? found.get(id)![0] : undefined;
}

/**
 * Maps the parent's names for its <iframe> elements to the child frames' ids, through DevTools:
 * Chrome says which element owns which frame. Nothing goes through the page, which could lie.
 * A frame that cannot be mapped for certain is left out, and callers then refuse.
 */
export async function childFrames(tabId: number, parentId: number): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  const kids = (await frames(tabId)).filter(f => f.parentFrameId === parentId).slice(0, 40);
  if (!kids.length)
    return map;
  const wanted = [parentId, ...kids.map(k => k.frameId)];
  // Injects the agent where it is missing, and tells each frame its id.
  await Promise.all(wanted.map(id => callFrame(tabId, id, 'ping').catch(() => {})));
  const d = debuggerFor(tabId);
  const command = <T>(method: string, params: Record<string, unknown>, sessionId?: string) =>
    withTimeout(d.send<T>(method, params, sessionId), 5000, 'The frame did not respond.');
  for (let attempt = 0; attempt < 4 && map.size < kids.length; attempt++) {
    if (attempt)
      await sleep(30 * attempt);
    const only = await frameSessions(tabId);
    const parent = only(parentId);
    if (!parent)
      continue;
    for (const kid of kids) {
      const child = only(kid.frameId);
      if (!child)
        continue;
      try {
        const owner = await command<any>('DOM.getFrameOwner', { frameId: child.frameId }, parent.sessionId);
        const node = await command<any>('DOM.resolveNode', { backendNodeId: owner.backendNodeId, executionContextId: parent.id }, parent.sessionId);
        const r = await command<any>('Runtime.callFunctionOn', { objectId: node.object.objectId, functionDeclaration: 'function () { return globalThis.__hb.call("tokenFor", [this]); }', returnByValue: true }, parent.sessionId);
        if (typeof r.result?.value === 'string')
          map.set(r.result.value, kid.frameId);
      } catch {
        // The frame just changed; the next round looks again.
      }
    }
  }
  return map;
}

/**
 * The frame an element holds: its id; null when it holds no page (an <object> or <embed> showing a
 * picture, say), which is certain only once every child frame has another element; undefined when
 * that cannot be told.
 */
export async function childOf(tabId: number, parentId: number, holder: { token: string; optional?: boolean }): Promise<number | null | undefined> {
  const map = await childFrames(tabId, parentId);
  const child = map.get(holder.token);
  if (child !== undefined || !holder.optional)
    return child;
  return (await frames(tabId)).filter(f => f.parentFrameId === parentId).length === map.size ? null : undefined;
}

/** Where a frame's viewport lies inside the top-level viewport (CSS pixels), and its scale there. */
export async function frameOffset(tabId: number, frameId: number): Promise<{ x: number; y: number; sx: number; sy: number }> {
  if (frameId === 0)
    return { x: 0, y: 0, sx: 1, sy: 1 };
  const all = await frames(tabId);
  let x = 0;
  let y = 0;
  let sx = 1;
  let sy = 1;
  let current = all.find(f => f.frameId === frameId);
  let guard = 0;
  while (current && current.frameId !== 0 && guard++ < 20) {
    const parentId = current.parentFrameId;
    const map = await childFrames(tabId, parentId);
    const token = [...map].find(([, id]) => id === current!.frameId)?.[0];
    const rects = await callFrame<Array<{ token: string; x: number; y: number; sx: number; sy: number }>>(tabId, parentId, 'frameRects');
    const rect = token ? rects.find(r => r.token === token) : undefined;
    if (!rect)
      throw new ToolError('Cannot locate the frame on the page (it may be hidden).');
    // What has been added up so far lies inside this frame, so its scale applies to it.
    x = rect.x + x * rect.sx;
    y = rect.y + y * rect.sy;
    sx *= rect.sx;
    sy *= rect.sy;
    current = all.find(f => f.frameId === parentId);
  }
  return { x, y, sx, sy };
}

export interface ResolvedPoint {
  x: number;            // top-level viewport CSS px
  y: number;
  desc: string;
  covered?: string;
  inViewport: boolean;
}

/** Finds where to click for a ref: scrolls it into view and returns its center in top-level CSS pixels. */
export async function resolveRefPoint(tabId: number, refInput: unknown, scroll = true): Promise<ResolvedPoint> {
  const { frameId, ref } = parseRef(refInput);
  const r = await callFrame<{ x: number; y: number; desc: string; covered?: string; inViewport: boolean }>(tabId, frameId, 'resolve', ref, { scroll });
  const offset = await frameOffset(tabId, frameId);
  return { ...r, x: offset.x + r.x * offset.sx, y: offset.y + r.y * offset.sy };
}
