// Real mouse and keyboard input through CDP (Input.dispatch*). Coordinates are top-level viewport
// CSS pixels. A JavaScript dialog blocks the page, so input calls race against dialogs opening.

import { debuggerFor, type TabDebugger } from './cdp';
import { expectArrival, notConfirmed, spotFor, type Hop, type Spot } from './delivery';
import { frameSessions } from './page';
import { EDITING_COMMANDS, keyForChar, lookupKey, MODIFIER_BITS, modifierKey, type KeyDef } from './keys';
import { beforeInput } from './newtabs';
import { assertTabAllowed, dialogHidden } from './framerules';
import { isRestrictedUrl, sleep, ToolError, withTimeout } from './util';

const isMac = navigator.userAgent.includes('Mac OS X');
const mouse = new Map<number, { x: number; y: number }>();

export function lastMouse(tabId: number): { x: number; y: number } | undefined {
  return mouse.get(tabId);
}

/**
 * Keys go to whatever has focus, and clicks to whatever is there, so the tab's address is checked
 * before every input event: nothing is ever typed or clicked into a browser or extension page.
 */
async function assertWebPage(tabId: number): Promise<void> {
  const tab = await chrome.tabs.get(tabId);
  if (isRestrictedUrl(tab.url) || tab.pendingUrl && isRestrictedUrl(tab.pendingUrl))
    throw new ToolError('This tab left the web page, so no more input was sent. Agents may not control browser or extension pages.', 'restricted');
}

/**
 * Runs a CDP input command, but returns early if a JavaScript dialog opens meanwhile. Unless it only
 * lets go of a button or key, the page the tab shows must still be one the owner allows.
 */
async function guarded<T>(d: TabDebugger, run: () => Promise<T>, letGo = false): Promise<T | undefined> {
  if (d.dialog)
    throw await dialogError(d);
  await assertWebPage(d.tabId);
  if (!letGo)
    await assertTabAllowed(d.tabId);
  let off: () => void = () => {};
  const dialog = new Promise<'dialog'>(resolve => {
    off = d.onEvent(method => {
      if (method === 'Page.javascriptDialogOpening')
        resolve('dialog');
    });
  });
  try {
    // A starved hidden tab can take very long to take one input event; fail clearly instead of hanging.
    const value = await Promise.race([withTimeout(run(), 20_000, 'The tab did not take the input within 20 seconds (it may be busy or hidden). Check the page before trying again.'), dialog]);
    return value === 'dialog' ? undefined : value as T;
  } finally {
    off();
  }
}

/** Input a page can open a tab on: a press, a release, a key. Moving and scrolling are not. */
const act = (d: TabDebugger, method: 'Input.dispatchMouseEvent' | 'Input.dispatchKeyEvent' | 'Input.insertText', params: Record<string, unknown>, sessionId?: string) =>
  guarded(d, async () => {
    await beforeInput(d.tabId);
    return d.send(method, params, sessionId);
  }, params.type === 'mouseReleased' || params.type === 'keyUp');

/** Judges the point as the page is now and says which frames lead to it. */
type Locate = () => Promise<Hop[] | undefined>;

/** The sessions of the frames on a way, looked up before the gate's final read (see spotFor). */
const sessionsFor = async (tabId: number, route: Hop[] | undefined) =>
  (route?.length ?? 0) > 1 ? frameSessions(tabId) : () => undefined;

/**
 * Lets the button go where it went down. A frame the press replaced takes its session with it; the
 * release then goes to the tab, outside the page, so the button does not stay down and nothing
 * unchecked gets it.
 */
async function release(d: TabDebugger, spot: Spot, params: Record<string, unknown>): Promise<void> {
  const event = { type: 'mouseReleased', buttons: 0, ...params };
  try {
    await act(d, 'Input.dispatchMouseEvent', { ...event, x: spot.x, y: spot.y }, spot.sessionId);
  } catch (error) {
    if (!spot.sessionId)
      throw error;
    await act(d, 'Input.dispatchMouseEvent', { ...event, x: -1, y: -1 });
  }
}

export async function dialogError(d: TabDebugger): Promise<ToolError> {
  const info = d.dialog!;
  // A dialog from a page or frame the agent may not read keeps its words.
  const words = await dialogHidden(d.tabId, info) ? '' : `: "${info.message}"`;
  return new ToolError(`A JavaScript ${info.type} dialog is open in this tab${words}. It blocks the page. Answer it with dialog (accept true or false) first.`, 'dialog_open');
}

export function parseModifiers(spec: unknown): number {
  if (!spec)
    return 0;
  let bits = 0;
  for (const part of String(spec).split(/[+\s,]+/).filter(Boolean)) {
    const key = modifierKey(part, isMac);
    if (!key)
      throw new ToolError(`Unknown modifier "${part}". Use ctrl, shift, alt or cmd/meta.`, 'bad_args');
    bits |= MODIFIER_BITS[key];
  }
  return bits;
}

/**
 * Chrome finds the frame under the pointer in what the tab is drawing. A hidden tab draws little or
 * nothing. A screencast makes it draw (it is not shown or focused), so it runs for as long as the
 * pointer input does. Input for a frame of another site goes to that frame (delivery.ts) and does
 * not depend on this; scrolling and whatever Chrome routes itself still do.
 */
async function drawing<T>(d: TabDebugger, input: () => Promise<T>): Promise<T> {
  if (d.dialog || ((await chrome.webNavigation.getAllFrames({ tabId: d.tabId }).catch(() => null))?.length ?? 0) < 2)
    return input();
  await assertWebPage(d.tabId);
  try {
    await withTimeout((async () => {
      await d.send('Page.startScreencast', { format: 'jpeg', quality: 1, maxWidth: 32, maxHeight: 32 });
      // Two animation frames in every frame of the tab: by then each has drawn what it holds.
      await chrome.scripting.executeScript({
        target: { tabId: d.tabId, allFrames: true }, injectImmediately: true,
        func: () => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
      });
    })(), 1_000, 'no frame').catch(() => {}); // Nothing drawn in time: the input is still sent.
    return await input();
  } finally {
    void d.send('Page.stopScreencast').catch(() => {});
  }
}

async function move(d: TabDebugger, x: number, y: number, steps = 1): Promise<void> {
  const from = mouse.get(d.tabId) ?? { x, y };
  for (let i = 1; i <= steps; i++) {
    const px = from.x + ((x - from.x) * i) / steps;
    const py = from.y + ((y - from.y) * i) / steps;
    await guarded(d, () => d.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: px, y: py, button: 'none' }));
  }
  mouse.set(d.tabId, { x, y });
}

/** Moves the pointer to a point, in whichever session draws what is there. */
async function moveTo(d: TabDebugger, x: number, y: number, spot: Spot, steps = 1): Promise<void> {
  if (!spot.sessionId)
    return move(d, x, y, steps);
  await guarded(d, () => d.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: spot.x, y: spot.y, button: 'none' }, spot.sessionId));
  mouse.set(d.tabId, { x, y });
}

export async function hover(tabId: number, x: number, y: number, locate: Locate, own?: { frameId: number; ref: string }): Promise<void> {
  const d = debuggerFor(tabId);
  await drawing(d, async () => {
    const route = await locate();
    const spot = spotFor({ x, y }, route, await sessionsFor(tabId, route));
    const arrived = await expectArrival(tabId, spot, 'hover', true, own);
    await moveTo(d, x, y, spot, 3);
    if (!d.dialog && !await arrived())
      throw notConfirmed('The mouse pointer');
  });
}

export async function click(tabId: number, x: number, y: number, options: { button?: 'left' | 'right' | 'middle'; clickCount?: number; modifiers?: number; locate: Locate; beforePress: Locate }): Promise<{ dialog?: boolean }> {
  const d = debuggerFor(tabId);
  const button = options.button ?? 'left';
  const count = options.clickCount ?? 1;
  const modifiers = options.modifiers ?? 0;
  return drawing(d, async () => {
    let route = await options.locate();
    await moveTo(d, x, y, spotFor({ x, y }, route, await sessionsFor(tabId, route)));
    for (let i = 1; i <= count; i++) {
      // After the pointer arrived (hovering can change what is there), and again for each press.
      const known = await sessionsFor(tabId, route);
      route = await options.beforePress();
      const spot = spotFor({ x, y }, route, known);
      // In the owner's shared tab this can wait for the page, so it comes before the last check.
      await beforeInput(tabId);
      const arrived = await expectArrival(tabId, spot, 'press');
      await act(d, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: spot.x, y: spot.y, button, clickCount: i, modifiers, buttons: button === 'left' ? 1 : button === 'right' ? 2 : 4 }, spot.sessionId);
      if (d.dialog)
        return { dialog: true };
      await release(d, spot, { button, clickCount: i, modifiers });
      if (d.dialog)
        return { dialog: true };
      if (!await arrived())
        throw notConfirmed('The press');
    }
    return {};
  });
}

export async function drag(tabId: number, from: { x: number; y: number }, to: { x: number; y: number }, gate: { locate: Locate; beforePress: () => Promise<{ from?: Hop[]; to?: Hop[] }>; beforeRelease: Locate }): Promise<void> {
  const d = debuggerFor(tabId);
  await drawing(d, () => dragDrawn(d, from, to, gate));
}

const sameFrames = (a: Hop[] | undefined, b: Hop[] | undefined) =>
  !!a && !!b && a.length === b.length && a.every((hop, i) => hop.frameId === b[i].frameId);

/**
 * The frame pressed in keeps the pointer: a release goes to its document wherever the pointer is,
 * past whatever lies over it. So a drag starts and ends in one frame, or does not start.
 */
async function dragDrawn(d: TabDebugger, from: { x: number; y: number }, to: { x: number; y: number }, gate: { locate: Locate; beforePress: () => Promise<{ from?: Hop[]; to?: Hop[] }>; beforeRelease: Locate }): Promise<void> {
  const seen = await gate.locate();
  await moveTo(d, from.x, from.y, spotFor(from, seen, await sessionsFor(d.tabId, seen)));
  const known = await sessionsFor(d.tabId, seen);
  const routes = await gate.beforePress();
  if (!sameFrames(routes.from, routes.to))
    throw new ToolError('The drag would start in one frame and end in another (or on something over the frame), where the drop cannot be checked. Nothing was pressed. Ask the owner to do this themselves.', 'unclear_target');
  const start = spotFor(from, routes.from, known);
  const goal = spotFor(to, routes.to, known);
  const moveHeld = (x: number, y: number) => guarded(d, () => d.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 }, start.sessionId));
  await beforeInput(d.tabId);
  const pressed = await expectArrival(d.tabId, start, 'press');
  await act(d, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: start.x, y: start.y, button: 'left', clickCount: 1, buttons: 1 }, start.sessionId);
  let end = goal;
  let dropped: () => Promise<boolean> = async () => false;
  try {
    if (!d.dialog && !await pressed())
      throw notConfirmed('The press that starts the drag');
    const steps = 12;
    for (let i = 1; i <= steps; i++) {
      await moveHeld(start.x + ((goal.x - start.x) * i) / steps, start.y + ((goal.y - start.y) * i) / steps);
      await sleep(16);
    }
    const knownNow = await sessionsFor(d.tabId, routes.to);
    const route = await gate.beforeRelease();
    // The same frames, with the point at the same place in each: none has moved.
    const still = sameFrames(route, routes.to) && route!.every((hop, i) => Math.abs(hop.x - routes.to![i].x) <= 0.5 && Math.abs(hop.y - routes.to![i].y) <= 0.5);
    const now = still ? spotFor(to, route, knownNow) : undefined;
    if (!now || now.sessionId !== goal.sessionId)
      throw new ToolError('The drop point moved or its frame changed during the drag, so the drag was called off and nothing was dropped. Look at the page again.', 'stale_approval');
    end = now;
    // What ends a native drag fires on the element dragged, so any element of the frame will do.
    dropped = await expectArrival(d.tabId, end, 'release', false);
  } catch (error) {
    // Let go outside the page, as a person does to call a drag off: nothing is dropped or clicked.
    end = { sessionId: start.sessionId, x: -1, y: -1 };
    await moveHeld(-1, -1).catch(() => {});
    throw error;
  } finally {
    await release(d, end, { button: 'left', clickCount: 1 });
  }
  mouse.set(d.tabId, to);
  if (!d.dialog && !await dropped())
    throw notConfirmed('The drop');
}

export async function wheel(tabId: number, x: number, y: number, deltaX: number, deltaY: number, beforeTurn?: () => Promise<unknown>): Promise<void> {
  const d = debuggerFor(tabId);
  await drawing(d, async () => {
    await move(d, x, y);
    await beforeTurn?.();
    await guarded(d, () => d.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX, deltaY, button: 'none' }));
  });
}

async function keyEvent(d: TabDebugger, type: 'keyDown' | 'keyUp' | 'rawKeyDown' | 'char', def: KeyDef, modifiers: number, text?: string, commands?: string[]): Promise<void> {
  await act(d, 'Input.dispatchKeyEvent', {
    type,
    key: def.key,
    code: def.code,
    windowsVirtualKeyCode: def.keyCode,
    nativeVirtualKeyCode: def.keyCode,
    modifiers,
    text,
    unmodifiedText: text,
    location: def.location ?? 0,
    autoRepeat: false,
    isKeypad: false,
    commands,
  });
}

/** A chord such as "ctrl+shift+a", "Enter" or "period", as the key and modifiers it really is. */
export function resolveChord(chord: string): { def: KeyDef; mods: string[] } {
  const parts = chord.split('+');
  // "ctrl++" means ctrl and the plus key.
  if (chord.endsWith('++')) {
    parts.splice(parts.length - 2, 2, '+');
  }
  const keyName = parts.pop()!;
  const mods: string[] = [];
  for (const part of parts) {
    const m = modifierKey(part, isMac);
    if (!m)
      throw new ToolError(`Unknown modifier "${part}" in "${chord}".`, 'bad_args');
    mods.push(m);
  }
  let def = lookupKey(keyName);
  let needsShift = false;
  if (!def) {
    const ch = keyName.length === 1 ? keyForChar(keyName) : undefined;
    if (!ch)
      throw new ToolError(`Unknown key "${keyName}". Use names like Enter, Tab, Escape, Backspace, ArrowDown, PageDown, Home, F5, or a single character.`, 'bad_args');
    def = ch.def;
    needsShift = ch.shift;
  }
  const modKey = (m: string) => lookupKey(m)!;
  if ((mods.includes('Control') || mods.includes('Meta')) && ['=', '-', '0', '+'].includes(def.key) && mods.length === 1)
    throw new ToolError('Page zoom shortcuts are not supported. Use the pointer zoom action to look closer at a region.', 'bad_args');
  if (needsShift && !mods.includes('Shift'))
    mods.push('Shift');
  return { def, mods };
}

/** Presses one chord. */
export async function pressChord(tabId: number, chord: string, beforeKey?: () => Promise<unknown>): Promise<void> {
  const d = debuggerFor(tabId);
  const { def, mods } = resolveChord(chord);
  const modKey = (m: string) => lookupKey(m)!;
  let bits = 0;
  for (const m of mods) {
    bits |= MODIFIER_BITS[m];
    await keyEvent(d, 'rawKeyDown', modKey(m), bits);
  }
  const plain = !mods.some(m => m === 'Control' || m === 'Meta' || m === 'Alt');
  const shiftText = mods.includes('Shift') && def.shiftKey ? def.shiftKey : undefined;
  const text = plain ? (shiftText ?? def.text) : undefined;
  const combo = [...mods.filter(m => m !== 'Shift'), ...(mods.includes('Shift') ? ['Shift'] : []), def.key.length === 1 ? def.key.toLowerCase() : def.key].join('+');
  const commands = EDITING_COMMANDS[combo] ? [EDITING_COMMANDS[combo]] : undefined;
  const keyDef = shiftText ? { ...def, key: shiftText } : def;
  try {
    await beforeKey?.();
    await keyEvent(d, text ? 'keyDown' : 'rawKeyDown', keyDef, bits, text, commands);
    await keyEvent(d, 'keyUp', keyDef, bits);
  } finally {
    for (const m of [...mods].reverse()) {
      bits &= ~MODIFIER_BITS[m];
      await keyEvent(d, 'keyUp', modKey(m), bits).catch(() => {});
    }
  }
}

/** Types text into the focused element, one key per character where the keyboard has it. */
export async function typeText(tabId: number, text: string, beforeEach?: (previous: string, next: string) => void | Promise<void>): Promise<void> {
  const d = debuggerFor(tabId);
  let previous = '';
  // Key by key in hidden tabs too: the checks before each key must run there, and they nearly
  // always are hidden.
  for (const ch of Array.from(text)) {
    await beforeEach?.(previous, ch);
    previous = ch;
    if (d.dialog)
      throw await dialogError(d);
    const key = ch.length === 1 ? keyForChar(ch) : undefined;
    if (!key) {
      await act(d, 'Input.insertText', { text: ch });
      continue;
    }
    if (key.shift)
      await keyEvent(d, 'rawKeyDown', lookupKey('Shift')!, MODIFIER_BITS.Shift);
    const bits = key.shift ? MODIFIER_BITS.Shift : 0;
    const t = key.def.key === 'Enter' ? '\r' : key.def.key === 'Tab' ? undefined : key.def.text ?? ch;
    await keyEvent(d, t ? 'keyDown' : 'rawKeyDown', key.def, bits, t);
    await keyEvent(d, 'keyUp', key.def, bits);
    if (key.shift)
      await keyEvent(d, 'keyUp', lookupKey('Shift')!, 0);
  }
}
