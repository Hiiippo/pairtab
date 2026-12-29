import type { Content } from '../../../../src/shared/protocol';
import { debuggerFor } from '../cdp';
import { fieldTarget, focusTarget, pointTarget, refuseTypeAhead, stillFocused } from '../gate';
import { assertNoBlockedFrame, blockedFrameError, hasBlockedFrame } from '../framerules';
import { assertFocusAllowed, assertFocusSafe, refused, setTypingGuard } from '../guard';
import { moveCursor, passClicks, showWorking } from '../indicator';
import type { Hop } from '../delivery';
import { click, drag, hover, parseModifiers, pressChord, resolveChord, typeText, wheel } from '../input';
import { beforeInput } from '../newtabs';
import { callFrame, ensureAgent, frames, parseRef, resolveRefPoint } from '../page';
import { askPaste, askUpload, checkRisk, type Approved, type RiskTarget } from '../policy';
import { capture, currentFrame, frameFor, fromCss, rememberShot, resizeImage, screenshot, toCss, viewport, type Frame } from '../screenshots';
import { getSettings } from '../settings';
import { result, sleep, text, ToolError } from '../util';
import { checkContinue, dialogWords, settleAfterAction, useTab, type Ctx, type ToolFn } from './common';

interface Point { x: number; y: number; desc?: string; covered?: string; frame: Frame; shown: [number, number] }

async function targetPoint(ctx: Ctx, tabId: number, args: Record<string, any>, key: 'coordinate' | 'start_coordinate' = 'coordinate', scroll = true): Promise<Point> {
  const frame = await currentFrame(ctx.session, tabId);
  if (key === 'coordinate' && args.ref) {
    const p = await resolveRefPoint(tabId, args.ref, scroll);
    if (!p.inViewport)
      throw new ToolError(args.action === 'scroll' ? `${args.ref} (${p.desc}) is not in view, so a scroll there would turn something else. Bring it into view with scroll_to first.`
        : scroll ? `${args.ref} (${p.desc}) could not be scrolled into view.`
        : `${args.ref} (${p.desc}) is not in view, and scrolling now would move what is at the start point. Scroll until both are visible, then take the start point from a new screenshot.`, 'not_visible');
    return { x: p.x, y: p.y, desc: `${p.desc} [${parseRef(args.ref).ref}]`, covered: p.covered, frame, shown: fromCss(frame, p.x, p.y) };
  }
  if (args[key] === undefined) {
    throw new ToolError(key === 'coordinate'
      ? `${args.action} needs a coordinate [x, y] from a screenshot, or a ref from outline_page / find.`
      : 'left_click_drag needs start_coordinate [x, y].', 'bad_args');
  }
  const css = toCss(frame, args[key], key);
  return { ...css, frame, shown: [Math.round(args[key][0]), Math.round(args[key][1])] };
}

async function describeAt(tabId: number, x: number, y: number): Promise<string> {
  try {
    return await callFrame<string>(tabId, 0, 'hit', x, y);
  } catch {
    return '';
  }
}

/** What is at a point, hit tested with our own controls out of the way. */
async function look(tabId: number, point: { x: number; y: number }, ref?: string): Promise<RiskTarget> {
  await passClicks(tabId, true);
  try {
    return await pointTarget(tabId, point, ref);
  } finally {
    await passClicks(tabId, false);
  }
}

/**
 * A ref was turned into a point earlier in the call, and the page may have moved since (a resize,
 * a reflow, a hover). Unless something already lay on the element then, the point must still hit it:
 * otherwise the input would go elsewhere and be reported as done on the element.
 */
async function assertStillOnRef(tabId: number, point: Point, ref: unknown, route: Hop[] | undefined, undone = 'pressed', dragging = false): Promise<void> {
  if (!ref || point.covered)
    return;
  const parsed = parseRef(ref);
  const hop = route?.find(h => h.frameId === parsed.frameId);
  if (!hop || !await callFrame<boolean>(tabId, parsed.frameId, 'isAt', parsed.ref, hop.x, hop.y, dragging))
    throw new ToolError(`${point.desc} moved away from where it was found, or something now lies over it, so it was not ${undone}. Look at the page again.`, 'moved_target');
}

/**
 * The check directly before a mouse button goes down or up: hit test the point (our own controls
 * out of the way) and hold the action if what is there needs the owner. While a question is open
 * the page's Stop takes clicks again.
 */
function pointGate(ctx: Ctx, tabId: number, point: { x: number; y: number }, what: string, approved: Approved, ref?: string): () => Promise<RiskTarget> {
  const read = () => look(tabId, point, ref);
  return async () => {
    const target = await checkRisk(ctx, read, what, { x: point.x, y: point.y }, approved);
    await passClicks(tabId, true);
    return target;
  };
}

export const pointer: ToolFn = async (ctx, args) => {
  checkContinue(ctx);
  const action = String(args.action ?? '');
  switch (action) {
    case 'screenshot': return await doScreenshot(ctx, args);
    case 'zoom': return await doZoom(ctx, args);
    case 'left_click': case 'right_click': case 'double_click': case 'triple_click': return await doClick(ctx, args, action);
    case 'hover': return await doHover(ctx, args);
    case 'left_click_drag': return await doDrag(ctx, args);
    case 'type': return await doType(ctx, args);
    case 'key': return await doKey(ctx, args);
    case 'scroll': return await doScroll(ctx, args);
    case 'scroll_to': return await doScrollTo(ctx, args);
    case 'wait': {
      const seconds = Math.min(30, Math.max(0, Number(args.duration ?? 1)));
      const end = Date.now() + seconds * 1000;
      while (Date.now() < end) {
        checkContinue(ctx);
        await sleep(Math.min(100, end - Date.now()));
      }
      return text(`Waited ${seconds} second(s).`);
    }
    default:
      throw new ToolError(`Unknown pointer action "${action}". Use one of: screenshot, left_click, right_click, double_click, triple_click, hover, left_click_drag, type, key, scroll, scroll_to, zoom, wait.`, 'bad_args');
  }
};

async function doScreenshot(ctx: Ctx, args: Record<string, any>) {
  const tabId = await useTab(ctx, args);
  const scale = args.scale !== undefined ? Math.min(1, Math.max(0.1, Number(args.scale))) : 1;
  // A picture shows every frame. Looked at again afterwards, for one that arrived meanwhile.
  await assertNoBlockedFrame(tabId);
  const { shot, frame, image } = await screenshot(ctx.session, tabId, scale);
  await assertNoBlockedFrame(tabId);
  const note = scale < 1 ? ` The image is shown at ${image.width}x${image.height}; give coordinates in the full ${frame.width}x${frame.height} frame.` : '';
  const content: Content[] = [
    { type: 'image', data: image.data, mimeType: image.mimeType },
    { type: 'text', text: `Screenshot of tab ${tabId} (${frame.width}x${frame.height}, imageId ${shot.id}). Coordinates for clicks use this ${frame.width}x${frame.height} frame.${note}` },
  ];
  return result(content, { tabId, imageId: shot.id, width: frame.width, height: frame.height });
}

async function doZoom(ctx: Ctx, args: Record<string, any>) {
  const tabId = await useTab(ctx, args);
  const region = args.region;
  if (!Array.isArray(region) || region.length !== 4 || !region.every((n: unknown) => typeof n === 'number'))
    throw new ToolError('zoom needs region [x0, y0, x1, y1] in screenshot pixels.', 'bad_args');
  const frame = await currentFrame(ctx.session, tabId);
  const a = toCss(frame, [Math.min(region[0], region[2]), Math.min(region[1], region[3])], 'region');
  const b = toCss(frame, [Math.max(region[0], region[2]), Math.max(region[1], region[3])], 'region');
  const cw = b.x - a.x;
  const ch = b.y - a.y;
  if (cw < 2 || ch < 2)
    throw new ToolError('The zoom region is too small.', 'bad_args');
  const settings = await getSettings();
  const vp = await viewport(tabId);
  // Render at up to 4x so small text gets real detail, then fit the image limits.
  const target = await frameFor(cw * 4, ch * 4);
  const clipScale = Math.min(4, Math.max(0.25, target.width / (cw * vp.dpr)));
  await assertNoBlockedFrame(tabId);
  const out = await capture(tabId, { clip: { x: a.x, y: a.y, width: cw, height: ch, scale: clipScale }, width: target.width, height: target.height, format: settings.screenshot.format });
  await assertNoBlockedFrame(tabId);
  const scale = args.scale !== undefined ? Math.min(1, Math.max(0.1, Number(args.scale))) : 1;
  const image = scale < 1 ? await resizeImage(out, Math.max(1, Math.round(out.width * scale)), Math.max(1, Math.round(out.height * scale))) : out;
  const shot = rememberShot(ctx.session, tabId, out);
  return result([
    { type: 'image', data: image.data, mimeType: image.mimeType },
    { type: 'text', text: `Zoomed into [${region.join(', ')}] of tab ${tabId}, shown at ${image.width}x${image.height} (imageId ${shot.id}). Coordinates for clicks still use the ${frame.width}x${frame.height} screenshot frame.` },
  ], { imageId: shot.id });
}

async function doClick(ctx: Ctx, args: Record<string, any>, action: string) {
  const tabId = await useTab(ctx, args);
  let point = await targetPoint(ctx, tabId, args);
  await ensureAgent(tabId).catch(() => {});
  const before = (await chrome.tabs.get(tabId)).url;
  const what = point.desc ?? (await describeAt(tabId, point.x, point.y)) ?? '';
  void showWorking(ctx.session, tabId);
  const button = action === 'right_click' ? 'right' : 'left';
  const clickCount = action === 'double_click' ? 2 : action === 'triple_click' ? 3 : 1;
  const verbFor = { left_click: 'press', right_click: 'right-click', double_click: 'double-click', triple_click: 'triple-click' }[action]!;
  let r: { dialog?: boolean };
  // An element that moved before anything was pressed is found again, and judged again from scratch.
  for (let attempt = 1; ; attempt++) {
    let pressing = false;
    void moveCursor(tabId, point.x, point.y, 'click');
    ctx.effect = { tabId, x: point.x, y: point.y, kind: 'click' };
    const gate = pointGate(ctx, tabId, point, verbFor, new Set(), args.ref);
    const locate = async () => (await look(tabId, point)).route;
    const beforePress = async () => {
      const { route } = await gate();
      await assertStillOnRef(tabId, point, args.ref, route);
      pressing = true;
      return route;
    };
    try {
      r = await click(tabId, point.x, point.y, { button, clickCount, modifiers: parseModifiers(args.modifiers), locate, beforePress })
        .finally(() => void passClicks(tabId, false));
      break;
    } catch (error: any) {
      if (error?.code !== 'moved_target' || pressing || attempt === 3)
        throw error;
    }
    await sleep(150);
    checkContinue(ctx);
    point = await targetPoint(ctx, tabId, args);
  }
  const notes: string[] = [];
  if (point.covered)
    notes.push(`Note: ${point.covered} was on top of the element, so it may have received the click instead.`);
  const d = debuggerFor(tabId);
  if (r.dialog || d.dialog)
    notes.push(`A JavaScript ${d.dialog?.type ?? ''} dialog opened${await dialogWords(ctx.session, tabId, d.dialog)}. Answer it with dialog.`);
  else
    notes.push((await settleAfterAction(ctx.session, tabId, before)).trim());
  const verb = { left_click: 'Clicked', right_click: 'Right-clicked', double_click: 'Double-clicked', triple_click: 'Triple-clicked' }[action];
  return text(`${verb} ${what ? what + ' ' : ''}at (${point.shown[0]}, ${point.shown[1]}).${notes.filter(Boolean).length ? ' ' + notes.filter(Boolean).join(' ') : ''}`, { covered: !!point.covered });
}

async function doHover(ctx: Ctx, args: Record<string, any>) {
  const tabId = await useTab(ctx, args);
  let point = await targetPoint(ctx, tabId, args);
  await ensureAgent(tabId).catch(() => {});
  // As for a click: an element the pointer missed is found again. Hovering presses nothing, so it
  // can be repeated.
  for (let attempt = 1; ; attempt++) {
    void moveCursor(tabId, point.x, point.y);
    ctx.effect = { tabId, x: point.x, y: point.y, kind: 'hover' };
    const own = args.ref && !point.covered ? parseRef(args.ref) : undefined;
    try {
      await hover(tabId, point.x, point.y, async () => {
        const { route } = await look(tabId, point);
        await passClicks(tabId, true);
        await assertStillOnRef(tabId, point, args.ref, route, 'hovered');
        return route;
      }, own).finally(() => void passClicks(tabId, false));
      break;
    } catch (error: any) {
      if (!args.ref || error?.code !== 'moved_target' && error?.code !== 'not_confirmed')
        throw error;
      if (attempt === 3)
        throw new ToolError(`The pointer did not reach ${point.desc} (it moved, or something lies over it), so it was not hovered. Look at the page again.`, 'moved_target');
    }
    await sleep(150);
    checkContinue(ctx);
    point = await targetPoint(ctx, tabId, args);
  }
  await sleep(300);
  const what = point.desc ?? (await describeAt(tabId, point.x, point.y));
  const note = point.covered ? ` Note: ${point.covered} was on top of the element, so the pointer may be over that instead.` : '';
  return text(`Moved the mouse over ${what || 'the page'} at (${point.shown[0]}, ${point.shown[1]}).${note}`);
}

async function doDrag(ctx: Ctx, args: Record<string, any>) {
  const tabId = await useTab(ctx, args);
  const from = await targetPoint(ctx, tabId, args, 'start_coordinate');
  // The start is a point the caller saw, so finding a ref to drop on must not scroll the page.
  let to = await targetPoint(ctx, tabId, args, 'coordinate', false);
  await ensureAgent(tabId).catch(() => {});
  let held: string | undefined;
  // A drop target that moved before anything was pressed is found again, and both ends are judged
  // again from scratch.
  for (let attempt = 1; ; attempt++) {
    void moveCursor(tabId, from.x, from.y);
    ctx.effect = { tabId, x: from.x, y: from.y, x2: to.x, y2: to.y, kind: 'drag' };
    const approved: Approved = new Set();
    const start = pointGate(ctx, tabId, from, 'press and drag', approved);
    const end = pointGate(ctx, tabId, to, 'drop onto', approved, args.ref);
    // Dragged text must not land in a password, card or code field.
    const endChecked = async () => {
      const target = await end();
      if (target.sensitive)
        throw refused();
      return target.route;
    };
    try {
      await drag(tabId, from, to, {
        locate: async () => (await look(tabId, from)).route,
        // Both ends are judged before anything is pressed, the start last so it is the freshest.
        beforePress: async () => {
          const last = await endChecked();
          const first = (await start()).route;
          if (args.ref) {
            // The start is only a point: what is found there again must be what was there before.
            const way = first?.map(h => `${h.frameId}:${h.key}`).join('|');
            if (held !== undefined && way !== held)
              throw new ToolError('What is at the start point changed, so nothing was pressed. Look at the page again.', 'stale_approval');
            held = way;
            await assertStillOnRef(tabId, to, args.ref, last, 'dragged onto');
            const { frameId } = parseRef(args.ref);
            const hop = first?.find(h => h.frameId === frameId);
            if (hop)
              await callFrame(tabId, frameId, 'grab', hop.x, hop.y);
          }
          return { to: last, from: first };
        },
        beforeRelease: async () => {
          const last = await endChecked();
          await assertStillOnRef(tabId, to, args.ref, last, 'dropped on: the drag was called off', true).catch(error => {
            throw error?.code === 'moved_target' ? new ToolError(error.message, 'stale_approval') : error;
          });
          return last;
        },
      }).finally(() => void passClicks(tabId, false));
      break;
    } catch (error: any) {
      // Only the check before the press raises this code.
      if (error?.code !== 'moved_target' || attempt === 3)
        throw error;
    }
    await sleep(150);
    checkContinue(ctx);
    to = await targetPoint(ctx, tabId, args, 'coordinate', false);
  }
  void moveCursor(tabId, to.x, to.y);
  const note = to.covered ? ` Note: ${to.covered} was on top of the element, so it may have received the drop instead.` : '';
  return text(`Dragged from (${from.shown[0]}, ${from.shown[1]}) to (${to.shown[0]}, ${to.shown[1]}).${note}`);
}

/** The check directly before a key that presses or picks: judged, then still focused. */
async function keyGate(ctx: Ctx, tabId: number, key: string, what: string): Promise<void> {
  const target = await checkRisk(ctx, () => focusTarget(tabId, key), what);
  // In the owner's shared tab this can wait for the page, so it comes before the last check.
  await beforeInput(tabId);
  await stillFocused(tabId, target);
}

/**
 * The check directly before a paste: the owner is always asked, then the focus is checked again.
 */
async function pasteGate(ctx: Ctx, tabId: number): Promise<void> {
  const target = await askPaste(ctx, async () => {
    const read = await focusTarget(tabId, ' ');
    const at = read.focus?.[read.focus.length - 1];
    const info = at && await callFrame<{ focused: string }>(tabId, at.frameId, 'info').catch(() => undefined);
    return { ...read, into: info?.focused.replace(/ \[ref_\w+\]$/, '') };
  });
  await beforeInput(tabId);
  await stillFocused(tabId, target);
}

/** The keys that put the clipboard into a page, however they are spelled. */
const pastes = (def: { key: string; keyCode: number }, mods: string[]) =>
  def.keyCode === 86 && (mods.includes('Control') || mods.includes('Meta')) || def.key === 'Insert' && mods.includes('Shift');

async function focusedInfo(tabId: number): Promise<{ focused: string; url: string }> {
  try {
    const info = await callFrame<{ focused: string; url: string }>(tabId, 0, 'info');
    return info;
  } catch {
    return { focused: '', url: '' };
  }
}

/** Watches for the page being replaced under a run of keys. */
function watchNavigation(tabId: number): { done: () => void; check: () => void } {
  let navigated = false;
  const off = debuggerFor(tabId).onEvent((method, params) => {
    if (method === 'Page.frameNavigated' && !params.frame?.parentId)
      navigated = true;
  });
  return {
    done: off,
    check: () => {
      if (navigated)
        throw new ToolError(`The page changed while typing, so typing stopped. Check what was entered, then type the rest.`, 'navigated');
    },
  };
}

async function doType(ctx: Ctx, args: Record<string, any>) {
  if (typeof args.text !== 'string')
    throw new ToolError('type needs text.', 'bad_args');
  const tabId = await useTab(ctx, args);
  void showWorking(ctx.session, tabId);
  await ensureAgent(tabId).catch(() => {});
  await assertFocusSafe(tabId);
  const before = await focusedInfo(tabId);
  ctx.effect = { tabId, kind: 'type' };
  // A navigation replaces the page and its guard, so typing ends there.
  const navigation = watchNavigation(tabId);
  await setTypingGuard(tabId, true);
  let blocked = false;
  try {
    await typeText(tabId, args.text, async (previous, next) => {
      checkContinue(ctx);
      if (previous === '\n' || previous === '\t') {
        await sleep(100);
        await assertFocusSafe(tabId);
        if (await setTypingGuard(tabId, true))
          throw refused();
      }
      navigation.check();
      // A letter or space in a focused list picks a choice by itself.
      if (next !== '\n' && next !== '\r' && next !== '\t')
        await refuseTypeAhead(tabId);
      else
        await assertFocusAllowed(tabId);
      // A line break presses Enter and a space presses a focused button, so each one is judged by
      // what has the focus right now.
      if (next === '\n' || next === '\r')
        await keyGate(ctx, tabId, 'Enter', 'type a line break (Enter) into');
      else if (next === ' ')
        await keyGate(ctx, tabId, ' ', 'press Space on');
    });
  } finally {
    navigation.done();
    blocked = await setTypingGuard(tabId, false);
  }
  if (blocked)
    throw refused();
  const where = before.focused ? ` into ${before.focused}` : '';
  const warn = before.focused ? '' : ' Nothing seemed to have focus (unless it is inside a frame); click the field first if the text did not appear.';
  return text(`Typed ${args.text.length} character(s)${where}.${warn}`);
}

async function doKey(ctx: Ctx, args: Record<string, any>) {
  const keys = String(args.text ?? '').trim();
  if (!keys)
    throw new ToolError('key needs text, such as "Enter" or "ctrl+a".', 'bad_args');
  const tabId = await useTab(ctx, args);
  const chords = keys.split(/\s+/);
  const repeat = Math.min(100, Math.max(1, Math.round(Number(args.repeat ?? 1))));
  const before = (await chrome.tabs.get(tabId)).url;
  void showWorking(ctx.session, tabId);
  await ensureAgent(tabId).catch(() => {});
  ctx.effect = { tabId, kind: 'key' };
  const navigation = watchNavigation(tabId);
  await setTypingGuard(tabId, true);
  let blocked = false;
  try {
    for (let i = 0; i < repeat; i++) {
      for (const chord of chords) {
        checkContinue(ctx);
        navigation.check();
        // Judged by the key it is, not by how it is spelled ("period", "command+v").
        const { def, mods } = resolveChord(chord);
        const { key } = def;
        // Before the modifiers go down, and again directly before the key.
        await assertFocusAllowed(tabId);
        await pressChord(tabId, chord, async () => {
          await assertFocusAllowed(tabId);
          // In a password, card or code field only Tab and Escape.
          if (key !== 'Tab' && key !== 'Escape')
            await assertFocusSafe(tabId);
          // A letter or space in a focused list picks a choice by itself.
          if (key.length === 1 && !mods.includes('Control') && !mods.includes('Meta'))
            await refuseTypeAhead(tabId);
          if (pastes(def, mods))
            await pasteGate(ctx, tabId);
          // Enter or Space with any modifier (ctrl+Enter sends in many apps), judged by what has
          // focus right before this press. Each press is allowed once.
          else if (key === 'Enter' || key === ' ')
            await keyGate(ctx, tabId, key, `press ${chord} on`);
          // On a radio or a select these pick another value.
          else if (/^(Arrow(Up|Down|Left|Right)|Home|End|PageUp|PageDown)$/.test(key))
            await keyGate(ctx, tabId, key, `press ${chord} to choose`);
        });
      }
    }
  } finally {
    navigation.done();
    blocked = await setTypingGuard(tabId, false);
  }
  if (blocked)
    throw refused();
  const d = debuggerFor(tabId);
  const after = d.dialog ? ` A JavaScript ${d.dialog.type} dialog opened${await dialogWords(ctx.session, tabId, d.dialog)}. Answer it with dialog.` : await settleAfterAction(ctx.session, tabId, before);
  return text(`Pressed ${keys}${repeat > 1 ? ` ${repeat} times` : ''}.${after}`);
}

async function doScroll(ctx: Ctx, args: Record<string, any>) {
  const tabId = await useTab(ctx, args);
  const frame = await currentFrame(ctx.session, tabId);
  let x = frame.cssWidth / 2;
  let y = frame.cssHeight / 2;
  let element: Point | undefined;
  if (args.ref) {
    element = await targetPoint(ctx, tabId, args, 'coordinate', false);
    ({ x, y } = element);
  } else if (args.coordinate !== undefined) {
    ({ x, y } = toCss(frame, args.coordinate));
  }
  const direction = String(args.scroll_direction ?? 'down');
  const amount = Math.min(20, Math.max(1, Number(args.scroll_amount ?? 3)));
  const delta = amount * 100;
  const [dx, dy] = direction === 'up' ? [0, -delta] : direction === 'down' ? [0, delta] : direction === 'left' ? [-delta, 0] : direction === 'right' ? [delta, 0] : [NaN, NaN];
  if (Number.isNaN(dx))
    throw new ToolError('scroll_direction must be up, down, left or right.', 'bad_args');
  await ensureAgent(tabId, args.ref ? undefined : [0]).catch(() => {});
  const before = await callFrame<{ scrollX: number; scrollY: number }>(tabId, 0, 'info').catch(() => undefined);
  // An element that moved before the wheel turned is found again, as for a click.
  for (let attempt = 1; ; attempt++) {
    void moveCursor(tabId, x, y);
    const point = element;
    // The wheel turns whatever frame is under the point, so that is followed down first.
    if (await hasBlockedFrame(tabId) && (await look(tabId, { x, y })).unreadable)
      throw blockedFrameError();
    try {
      await wheel(tabId, x, y, dx, dy, point && (async () => {
        const { route } = await look(tabId, point);
        await passClicks(tabId, true);
        await assertStillOnRef(tabId, point, args.ref, route, 'scrolled');
      })).finally(() => void passClicks(tabId, false));
      break;
    } catch (error: any) {
      if (error?.code !== 'moved_target' || attempt === 3)
        throw error;
    }
    await sleep(150);
    checkContinue(ctx);
    element = await targetPoint(ctx, tabId, args, 'coordinate', false);
    ({ x, y } = element);
  }
  await sleep(350);
  ctx.effect = { tabId, x, y, kind: 'scroll' };
  const after = await callFrame<{ scrollX: number; scrollY: number; scrollHeight: number; height: number }>(tabId, 0, 'info').catch(() => undefined);
  let where = '';
  if (after) {
    const moved = before && (before.scrollX !== after.scrollX || before.scrollY !== after.scrollY);
    where = moved
      ? ` The page is now scrolled to ${after.scrollX},${after.scrollY} (page height ${after.scrollHeight}, viewport ${after.height}).`
      : ' The page itself did not move; an inner scrollable area under that point may have scrolled, or the page is at its end.';
  }
  const note = element?.covered ? ` Note: ${element.covered} was on top of the element, so it may have been scrolled instead.` : '';
  return text(`Scrolled ${direction} by ${amount} tick(s) at (${fromCss(frame, x, y).join(', ')}).${where}${note}`);
}

async function doScrollTo(ctx: Ctx, args: Record<string, any>) {
  if (!args.ref)
    throw new ToolError('scroll_to needs a ref.', 'bad_args');
  const tabId = await useTab(ctx, args);
  const { frameId, ref } = parseRef(args.ref);
  const message = await callFrame<string>(tabId, frameId, 'scrollTo', ref);
  return text(message);
}

// ── forms and files ──

export const formInput: ToolFn = async (ctx, args) => {
  if (args.ref === undefined || args.value === undefined)
    throw new ToolError('form_input needs ref and value.', 'bad_args');
  const tabId = await useTab(ctx, args);
  const { frameId, ref } = parseRef(args.ref);
  void showWorking(ctx.session, tabId);
  ctx.effect = { tabId, kind: 'input' };
  // The field that will really change: a group around a tick box is that tick box.
  await ensureAgent(tabId).catch(() => {});
  const field = (await callFrame<{ ref: string }>(tabId, frameId, 'resolveField', ref)).ref;
  // Setting a checkbox, switch or button-like control is a click, so it gets the same check.
  const target = () => fieldTarget(tabId, field, args.value);
  const seen = await target();
  if (seen.unreadable || seen.toggles || ['checkbox', 'radio', 'switch', 'button', 'menuitemcheckbox', 'menuitemradio'].includes(seen.role))
    await checkRisk(ctx, target, 'change');
  await beforeInput(tabId);
  const message = await callFrame<string>(tabId, frameId, 'formInput', field, args.value).catch(error => {
    throw error?.code === 'sensitive_field' ? refused() : error;
  });
  return text(message);
};

export const fileUpload: ToolFn = async (ctx, args) => {
  const files = args.files;
  if (!Array.isArray(files) || !files.length)
    throw new ToolError('No files were received.', 'bad_args');
  if (!args.ref)
    throw new ToolError('upload needs the ref of a file input.', 'bad_args');
  const tabId = await useTab(ctx, args);
  const { frameId, ref } = parseRef(args.ref);
  const frameUrl = (await frames(tabId)).find(f => f.frameId === frameId)?.url;
  await ensureAgent(tabId, [frameId]).catch(() => {});
  const inputNow = () => callFrame<{ key: string; label: string }>(tabId, frameId, 'uploadTarget', ref);
  const input = await inputNow();
  await askUpload(ctx, tabId, frameUrl, files.map((f: any) => ({ name: String(f.name), folder: typeof f.folder === 'string' ? f.folder : undefined })), input.label);
  // The same input, in the same document: a reloaded frame may name another one alike.
  if ((await inputNow().catch(() => undefined))?.key !== input.key)
    throw new ToolError('The page changed while waiting for approval, so nothing was done. Look at the page again.', 'stale_approval');
  const message = await callFrame<string>(tabId, frameId, 'setFiles', ref, files.map((f: any) => ({ name: f.name, mimeType: f.mimeType, data: f.data, lastModified: f.lastModified })));
  ctx.effect = { tabId, kind: 'upload' };
  return text(message);
};
