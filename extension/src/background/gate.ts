// The gate's eyes: which element will really receive an input. A point is hit tested, through
// frames, and a key goes to whatever has focus at that moment. Every input that can press, tick,
// drop, submit or send is judged by these directly before it is dispatched.

import type { Hop } from './delivery';
import { callFrame, childOf, parseRef } from './page';
import type { RiskTarget } from './policy';
import { classifyRisk } from './risk';
import { ToolError } from './util';

type Read = RiskTarget & { frame?: { token: string; x: number; y: number; key?: string } };

const uncheckedFrame = () => new ToolError('What is there is an embedded page that cannot be checked (it may still be loading), so nothing was done. Look at the page again, or ask the owner to do this step.', 'unchecked_frame');

/** Follows a point or the focus down through iframes to the element that will get the input. */
async function followFrames(tabId: number, method: 'target' | 'enterTarget' | 'spaceTarget' | 'arrowTarget' | 'choiceTarget', point?: { x: number; y: number }, key?: string): Promise<RiskTarget> {
  const read = (frameId: number, at?: { x: number; y: number }) =>
    callFrame<Read>(tabId, frameId, method, ...(method === 'target' ? [null, at!.x, at!.y] : key ? [key] : []));
  let frameId = 0;
  let r = await read(0, point);
  const outer: string[] = [];
  const contexts: string[] = [];
  const keys: string[] = [];
  const facts: string[] = [];
  const dialogs: string[] = [];
  const insides: string[] = [];
  const fields: string[] = [];
  let twinFrame = false;
  const route: Hop[] = point ? [{ frameId: 0, ...point }] : [];
  let vast = false;
  for (let depth = 0; r.frame; depth++) {
    const child = depth < 4 ? await childOf(tabId, frameId, r.frame) : undefined;
    // Undecided: nothing is pressed, typed or pointed at.
    if (child === undefined)
      throw uncheckedFrame();
    vast ||= !!r.vast;
    outer.push(r.text);
    contexts.push(r.context ?? '');
    insides.push(r.inside ?? r.context ?? '');
    dialogs.push(r.dialog ?? '');
    fields.push(r.fields ?? '');
    keys.push(`${frameId}:${r.frame.key ?? r.key}`);
    facts.push(r.facts ?? '');
    twinFrame ||= !!r.unclear;
    frameId = child;
    if (point)
      route.push({ frameId, x: r.frame.x, y: r.frame.y });
    r = await read(frameId, r.frame);
  }
  // Which element each frame showed, for the last check before the input (delivery.ts, stillFocused).
  const held = keys.map(k => ({ frameId: Number(k.slice(0, k.indexOf(':'))), key: k.slice(k.indexOf(':') + 1) }));
  held.push({ frameId, key: r.key ?? '' });
  route.forEach((hop, i) => hop.key = held[i].key);
  keys.push(`${frameId}:${r.key ?? ''}`);
  facts.push(r.facts ?? '');
  // Two frames that look alike matter only when nothing inside tells them apart either.
  const unclear = !!r.unclear || twinFrame && !r.context;
  // The iframe's own title ("Secure payment input frame") counts too.
  const shown = { name: r.name, inside: [r.inside ?? r.context, ...insides].filter(Boolean).join(' · '), fields: [r.fields, ...fields].filter(Boolean).join(' · ') || undefined };
  const dialog = [r.dialog, ...dialogs].filter(Boolean).join(' · ') || undefined;
  return { ...shown, dialog, vast: vast || !!r.vast, frameId, text: [...outer, r.text].join(' ').trim(), role: r.role, context: [r.context, ...contexts].filter(Boolean).join(' · '), facts: facts.join('|'), unclear, sensitive: r.sensitive, key: keys.join('|'), route: point ? route : undefined, focus: point ? undefined : held };
}

/** Directly before a judged key goes down: the focus is where the gate read it, in every frame. */
export async function stillFocused(tabId: number, target: RiskTarget): Promise<void> {
  for (const at of target.focus ?? []) {
    if (!await callFrame<boolean>(tabId, at.frameId, 'focusStill', at.key).catch(() => false))
      throw new ToolError('The focus is no longer where it was checked, so the key was not pressed. Look at the page again.', 'stale_approval');
  }
}

/** A read that fails is held, not guessed. Tabs that may not be driven stay errors. */
async function orUnreadable(read: () => Promise<RiskTarget>): Promise<RiskTarget> {
  try {
    return await read();
  } catch (error: any) {
    if (error?.code === 'not_owned' || error?.code === 'restricted' || error?.code === 'blocked_frame' || error?.code === 'site_not_allowed' || error?.code === 'unchecked_frame')
      throw error;
    return { text: '', role: '', unreadable: true };
  }
}

/** The element under a point. With a ref, what the ref's element is called counts as well. */
export function pointTarget(tabId: number, point: { x: number; y: number }, ref?: string): Promise<RiskTarget> {
  return orUnreadable(async () => {
    const hit = await followFrames(tabId, 'target', point);
    if (!ref)
      return hit;
    const parsed = parseRef(ref);
    const own = await callFrame<RiskTarget>(tabId, parsed.frameId, 'target', parsed.ref);
    const out = hit.text.includes(own.text) ? hit : { ...hit, text: `${hit.text} ${own.text}`.trim(), role: hit.role || own.role };
    // What is known about the ref's own element stays: it may be the only sensitive one of the two.
    // The card names the one that is the reason for asking.
    const name = !classifyRisk(hit.text) && classifyRisk(own.text) ? own.name : hit.name ?? own.name;
    return { ...out, name, dialog: hit.dialog ?? own.dialog, vast: !!hit.vast || !!own.vast, frameId: hit.frameId ?? parsed.frameId, facts: `${hit.facts ?? ''}+${own.facts ?? ''}`, unclear: !!hit.unclear || !!own.unclear && !!classifyRisk(own.text) };
  });
}

/** The field a fill would change, with what the fill would tick or choose. */
export function fieldTarget(tabId: number, ref: string, value: unknown): Promise<RiskTarget> {
  const parsed = parseRef(ref);
  return orUnreadable(async () => ({ ...await callFrame<RiskTarget>(tabId, parsed.frameId, 'fillTarget', parsed.ref, value), frameId: parsed.frameId }));
}

/** What Enter, Space or an arrow key would press or pick with the focus where it is now. */
export function focusTarget(tabId: number, key: string): Promise<RiskTarget> {
  if (key === 'Enter' || key === ' ')
    return orUnreadable(() => followFrames(tabId, key === ' ' ? 'spaceTarget' : 'enterTarget'));
  return orUnreadable(() => followFrames(tabId, 'arrowTarget', undefined, key));
}

/**
 * Before a letter is typed: a focused list jumps to a choice by its first letters, and which one is
 * not knowable. Where a choice is sensitive (or the focus cannot be read) the letter is refused.
 */
export async function refuseTypeAhead(tabId: number): Promise<void> {
  const t = await orUnreadable(() => followFrames(tabId, 'choiceTarget'));
  if (t.unreadable)
    throw new ToolError('What has the focus cannot be checked, so nothing was typed. Ask the owner to do this themselves.', 'unclear_target');
  if (classifyRisk(t.text))
    throw new ToolError('A list with a sensitive choice has the focus, and typing would pick from it by first letters. Nothing was typed. Set the value with fill and the list\'s ref, so the owner can be asked about that exact choice.', 'unclear_target');
}
