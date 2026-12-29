// Chrome switches to every tab a page opens, also from a hidden tab, and may raise its window. So
// while an agent acts in a tab, the page does not open tabs itself: it asks us, and we open them
// inactive. Outside that time (the owner's own clicks) everything behaves as usual. The price: a tab
// opened this way has no window.opener.

import { withTimeout } from './util';

export const BINDING = '__hbNewTab';
/** Page timers may still open a tab this long after the agent's action (user activation lasts 5 s). */
const GRACE_MS = 5_000;
const armedUntil = new Map<number, number>();
/** How many tabs the page may still ask for. The page can call the binding itself, so it is counted here. */
const opens = new Map<number, number>();

/** Whether an agent is acting in the tab, so what it opens now is the agent's doing. */
export const agentActing = (tabId: number): boolean => (armedUntil.get(tabId) ?? 0) > Date.now();

/** Set by sessions.ts: the owner's shared tab, which a page must not close on the agent's click. */
let isOwnersTab: (tabId: number) => boolean = () => false;
export const setKeepOpenCheck = (check: typeof isOwnersTab): void => void (isOwnersTab = check);

async function set(tabId: number, ms: number, scripted: boolean): Promise<void> {
  armedUntil.set(tabId, Date.now() + ms);
  await chrome.scripting.executeScript({
    target: { tabId, allFrames: true }, world: 'MAIN', injectImmediately: true,
    func: guard, args: [ms, scripted, BINDING, isOwnersTab(tabId)],
  }).catch(() => {});
}

export function takeOpen(tabId: number): boolean {
  const left = opens.get(tabId) ?? 0;
  if (!left || !agentActing(tabId))
    return false;
  opens.set(tabId, left - 1);
  return true;
}

/** Before an agent's action. `scripted` for run_js, which opens tabs without a click. */
export const arm = (tabId: number, scripted = false): Promise<void> => {
  opens.set(tabId, 5);
  return set(tabId, 200_000, scripted);
};
/** After it. */
export const settle = (tabId: number, scripted = false): Promise<void> => set(tabId, GRACE_MS, scripted);
/**
 * In the owner's shared tab the guard is armed only here, directly before the agent's input or
 * script: what the owner opens while the agent waits or reads stays theirs.
 */
export async function beforeInput(tabId: number, scripted = false): Promise<void> {
  if (!isOwnersTab(tabId) || !scripted && (armedUntil.get(tabId) ?? 0) - Date.now() > GRACE_MS)
    return;
  await withTimeout(arm(tabId, scripted), 3000, 'busy').catch(() => {});
}

/** At once, as when the owner takes the tab to sign in. It counts before the page has heard of it. */
export function disarm(tabId: number): Promise<void> {
  if (!armedUntil.has(tabId))
    return Promise.resolve();
  const told = set(tabId, 0, false);
  armedUntil.delete(tabId);
  return told;
}

/** Runs in the page's own world, in every frame. Must not use anything outside itself. */
function guard(ms: number, scripted: boolean, binding: string, keepOpen: boolean): void {
  const w = window as any;
  if (w.__hbGuard)
    return w.__hbGuard(ms, scripted, keepOpen);
  let until = Date.now() + ms;
  let free = scripted;
  let keep = keepOpen;
  let left = 5;
  let opened = 0;
  Object.defineProperty(w, '__hbGuard', { value: (n: number, s: boolean, k: boolean) => { until = Date.now() + n; free = s; keep = k; left = 5; } });
  const armed = () => Date.now() < until;
  const nativeClose = w.close;
  w.close = function () { if (!armed() || !keep) nativeClose.call(window); };
  const send = (url: string, name: string) => {
    if (left-- > 0)
      try { w[binding](JSON.stringify({ url, name })); } catch {}
  };
  /** Whether this target would be a new tab or window, not a frame that is already there. */
  const isNew = (target: string) => {
    const t = target.toLowerCase();
    if (!t || t === '_self' || t === '_parent' || t === '_top')
      return false;
    return t === '_blank' || target !== window.name && ![...document.querySelectorAll('iframe, frame')].some(f => (f as HTMLIFrameElement).name === target);
  };
  const nameOf = (target: string) => target && target.toLowerCase() !== '_blank' ? target : `_hb${Date.now()}_${opened++}`;
  const absolute = (url: string) => new URL(url, document.baseURI).href;
  const baseTarget = () => document.querySelector('base[target]')?.getAttribute('target') ?? '';

  const nativeOpen = w.open;
  w.open = function (url?: string | URL, target?: string, features?: string) {
    const wanted = target === undefined || target === '' ? '_blank' : String(target);
    if (!armed() || !isNew(wanted))
      return nativeOpen.apply(this, arguments);
    // What the popup blocker would refuse stays refused.
    if (!free && !(navigator as any).userActivation?.isActive)
      return null;
    const name = nameOf(wanted);
    let href = url ? absolute(String(url)) : 'about:blank';
    send(href, name);
    if (/(^|,)\s*(noopener|noreferrer)/i.test(features ?? ''))
      return null;
    // A stand-in for the window: enough for "open, then set the address".
    const go = (u: string) => { href = absolute(String(u)); send(href, name); };
    const location = { get href() { return href; }, set href(u: string) { go(u); }, assign: go, replace: go };
    const stub = {
      closed: false, opener: w, focus() {}, blur() {}, postMessage() {}, close() { stub.closed = true; },
      get location() { return location; }, set location(u: any) { go(u); },
    };
    return stub;
  };

  /** Runs `handle` after the page's own handlers, so a page that cancels the event keeps its say. */
  const after = <E extends Event>(type: string, handle: (e: E) => void) => w.addEventListener(type, (first: E) => {
    if (!armed())
      return;
    const last = (e: E) => {
      if (e !== first)
        return;
      w.removeEventListener(type, last);
      if (!e.defaultPrevented)
        handle(e);
    };
    w.addEventListener(type, last);
  }, true);

  const followLink = (a: any, shift: boolean): boolean => {
    const href = typeof a.href === 'string' ? a.href : a.href?.baseVal;
    const target = a.getAttribute('target') ?? baseTarget();
    if (!href || a.hasAttribute('download') || /^\s*javascript:/i.test(href) || !(shift || isNew(target)))
      return false;
    send(absolute(href), nameOf(target));
    return true;
  };
  after<MouseEvent>('click', e => {
    const a = e.composedPath().find(n => n instanceof HTMLAnchorElement || n instanceof HTMLAreaElement || n instanceof SVGAElement);
    // Cmd and Ctrl already open a background tab.
    if (a && !e.metaKey && !e.ctrlKey && followLink(a, e.shiftKey))
      e.preventDefault();
  });
  const nativeClick = HTMLElement.prototype.click;
  HTMLElement.prototype.click = function () {
    // A link that is not in the page sends no event our listeners see.
    if (armed() && this instanceof HTMLAnchorElement && !this.isConnected && followLink(this, false))
      return;
    nativeClick.call(this);
  };

  /** A form aimed at a new tab: a GET opens in ours, anything else stays in this tab, body and all. */
  const redirectForm = (form: HTMLFormElement, submitter?: HTMLElement | null): boolean => {
    const by = submitter as HTMLButtonElement | undefined;
    const own = (name: string) => by?.getAttribute(`form${name}`) ?? form.getAttribute(name);
    const target = own('target') ?? baseTarget();
    const method = (own('method') ?? 'get').toLowerCase();
    if (!isNew(target) || method === 'dialog')
      return false;
    if (method === 'post') {
      form.setAttribute('target', '_self');
      by?.removeAttribute('formtarget');
      return false;
    }
    const url = new URL(own('action') || location.href, document.baseURI);
    url.search = new URLSearchParams(new FormData(form, by) as any).toString();
    send(url.href, nameOf(target));
    return true;
  };
  after<SubmitEvent>('submit', e => {
    if (redirectForm(e.target as HTMLFormElement, e.submitter))
      e.preventDefault();
  });
  const nativeSubmit = HTMLFormElement.prototype.submit;
  HTMLFormElement.prototype.submit = function () {
    if (armed() && redirectForm(this))
      return;
    nativeSubmit.call(this);
  };

  const nativeFocus = w.focus;
  w.focus = function () { if (!armed()) nativeFocus.call(this); };
  const nativePrint = w.print;
  w.print = function () { if (!armed()) nativePrint.call(this); };
  // Chrome switches to a hidden tab to ask "Leave site?", and full screen takes the whole screen.
  // `passive` marks this listener as ours (tools/tabs.ts looks for the page's).
  w.addEventListener('beforeunload', (e: Event) => { if (armed()) e.stopImmediatePropagation(); }, { capture: true, passive: true });
  const nativeFullscreen = Element.prototype.requestFullscreen;
  Element.prototype.requestFullscreen = function (options) {
    return armed() ? Promise.reject(new TypeError('Full screen is not available while an agent acts.')) : nativeFullscreen.call(this, options);
  };
}
