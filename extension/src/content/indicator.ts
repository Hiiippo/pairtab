// The on-page overlay from the approved design: frame, agent cursor, target corners, the Stop tab,
// an information-only request card and notices. It renders what the background sends and decides
// nothing. There is no Allow, Deny, Continue or Skip here: the page and the agent's own clicks can
// reach this overlay, so answers are given only in extension pages. Stop is the one action.

import type { Card } from '../ui/cards';
import { agentCursor, icon, type IconName } from '../ui/icons';
import tokens from '../ui/tokens.css';
import styles from '../ui/ui.css';
import { el, request } from '../ui/view';

export interface PageView {
  state: 'idle' | 'working' | 'waiting' | 'reconnecting' | 'stopped' | 'error';
  /** Whether an agent has hold of this page: only then is there a frame and a Stop tab. */
  held: boolean;
  agent: string;
  sessionId: string;
  /** The Stop tab's words. */
  text: string;
  card?: Card & { key: string; hint: string };
  notice?: { key: string; icon: IconName; title: string; text: string };
  /** What an approval is about, in viewport pixels, or the focused element. */
  target?: { x: number; y: number } | 'focus';
}

type Edge = 'top' | 'bottom';
type Align = 'left' | 'center' | 'right';
const ANCHORS: Array<[Edge, Align]> = [['bottom', 'center'], ['bottom', 'right'], ['top', 'right'], ['top', 'center'], ['top', 'left'], ['bottom', 'left']];

(() => {
  const g = globalThis as any;
  if (g.__hbIndicator)
    return;
  g.__hbIndicator = true;

  const host = document.createElement('div');
  host.setAttribute('data-hb-indicator', '');
  host.setAttribute('popover', 'manual');
  host.setAttribute('data-off', '');
  const shadow = host.attachShadow({ mode: 'closed' });
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(`${tokens}\n${styles}`);
  shadow.adoptedStyleSheets = [sheet];

  const frame = el('div', { class: 'frame', 'data-frame': 'none', 'aria-hidden': 'true' }, el('i', { class: 'edge' }),
    ...[0, 1, 2, 3].map(() => el('span', { class: 'corner' }, el('i'), el('i'), el('i'))));
  const target = el('div', { class: 'target brackets', 'aria-hidden': 'true' });
  target.hidden = true;
  const name = el('b');
  const cursor = el('div', { class: 'cursor', 'aria-hidden': 'true' }, el('i', { class: 'ring' }), agentCursor(), name);
  cursor.hidden = true;
  const dock = el('div', { class: 'dock', 'data-edge': 'bottom', 'data-align': 'center' });
  const root = el('div', { class: 'hb-root layer' }, frame, target, cursor, dock);
  shadow.append(root);

  let view: PageView | undefined;
  let pos: [Edge, Align] = ['bottom', 'center'];
  let userMoved = false;
  let small = false;
  let dragged = false;
  let rendered = '';
  let targetEl: Element | null = null;
  const dismissed = new Set<string>();
  let pressTimer: ReturnType<typeof setTimeout> | undefined;

  // The place of the controls is remembered per site.
  const posKey = `dock:${location.hostname}`;
  void chrome.storage.local.get(posKey).then(stored => {
    const saved = stored[posKey] as [Edge, Align] | undefined;
    if (saved) {
      pos = saved;
      place();
    }
  }).catch(() => {});
  const moveTo = (next: [Edge, Align]) => {
    pos = next;
    userMoved = true;
    void chrome.storage.local.set({ [posKey]: pos }).catch(() => {});
    place();
  };

  /** A page's modal dialog makes everything outside it inert, so the overlay goes inside it. */
  function attach(): void {
    const modal = document.querySelector('dialog:modal');
    const parent = modal ?? document.documentElement ?? document.body;
    if (host.parentNode !== parent)
      parent?.appendChild(host);
    try {
      if (!host.matches(':popover-open'))
        host.showPopover();
    } catch {}
  }

  const show = (on: boolean) => on ? host.removeAttribute('data-off') : host.setAttribute('data-off', '');

  function button(cls: string, label: string, onClick: (event: Event) => void, ...children: Array<Node | string>): HTMLElement {
    const b = el('button', { type: 'button', class: cls, ...(label ? { 'aria-label': label } : {}) }, ...children);
    b.addEventListener('click', event => {
      event.stopPropagation();
      if (event.isTrusted)
        onClick(event);
    });
    return b;
  }

  const stopButton = (v: PageView, cls: string) => {
    const b = button(cls, `Stop ${v.agent}`, () => void chrome.runtime.sendMessage({ type: 'hb-stop', sessionId: v.sessionId }).catch(() => {}),
      icon('stop', 12), 'Stop');
    b.dataset.action = 'stop';
    return b;
  };

  function handle(label: string): HTMLElement {
    const b = button('icon-btn grip-btn', label, () => {
      // A plain click steps to the next place, so dragging is never required.
      if (dragged) {
        dragged = false;
        return;
      }
      const now = ANCHORS.findIndex(a => a[0] === dock.dataset.edge && a[1] === dock.dataset.align);
      moveTo(ANCHORS[(now + 1) % ANCHORS.length]);
    }, icon('move'));
    b.addEventListener('keydown', event => {
      const cols: Align[] = ['left', 'center', 'right'];
      const [edge, align] = pos;
      const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
      const next: [Edge, Align] | undefined = step ? [edge, cols[Math.min(2, Math.max(0, cols.indexOf(align) + step))]]
        : event.key === 'ArrowUp' ? ['top', align] : event.key === 'ArrowDown' ? ['bottom', align] : undefined;
      if (!next)
        return;
      event.preventDefault();
      moveTo(next);
    });
    b.addEventListener('pointerdown', event => {
      dragged = false;
      if (event.button)
        return;
      const box = b.closest<HTMLElement>('.tab, .card')!;
      const x0 = event.clientX;
      const y0 = event.clientY;
      b.setPointerCapture(event.pointerId);
      const move = (e: PointerEvent) => {
        if (Math.hypot(e.clientX - x0, e.clientY - y0) > 4)
          dragged = true;
        if (dragged)
          box.style.transform = `translate(${e.clientX - x0}px, ${e.clientY - y0}px)`;
      };
      const up = (e: PointerEvent) => {
        b.removeEventListener('pointermove', move);
        b.removeEventListener('pointerup', up);
        b.removeEventListener('pointercancel', up);
        box.style.transform = '';
        if (dragged)
          moveTo([e.clientY < innerHeight / 2 ? 'top' : 'bottom', e.clientX < innerWidth / 3 ? 'left' : e.clientX > innerWidth * 2 / 3 ? 'right' : 'center']);
      };
      b.addEventListener('pointermove', move);
      b.addEventListener('pointerup', up);
      b.addEventListener('pointercancel', up);
    });
    return b;
  }

  function dockContent(v: PageView): Node[] {
    if (v.card) {
      const card = el('div', { class: 'card', role: 'region', 'aria-label': v.card.title, 'data-state': 'waiting' },
        request(v.card, { hint: v.card.hint, extra: [handle('Move this card. Arrow keys also move it.'), stopButton(v, 'btn sm')] }));
      return [card];
    }
    const out: Node[] = [];
    if (v.notice && !dismissed.has(v.notice.key)) {
      const key = v.notice.key;
      out.push(el('div', { class: 'notice', role: 'status', 'data-state': v.state },
        icon(v.notice.icon), el('p', {}, el('strong', {}, v.notice.title), v.notice.text),
        button('icon-btn', 'Dismiss', () => {
          dismissed.add(key);
          rendered = '';
          render();
        }, icon('deny'))));
    }
    if (v.held) {
      const glyph = icon(`state-${v.state}` as IconName);
      const toggle = (next: boolean, label: string, glyphName: IconName) => button('icon-btn', label, () => {
        small = next;
        rendered = '';
        render();
        dock.querySelector<HTMLElement>('.tab .icon-btn:last-child')?.focus({ preventScroll: true });
      }, icon(glyphName));
      out.push(el('div', { class: 'tab', role: 'region', 'aria-label': 'PairTab', 'data-state': v.state },
        ...(small ? [glyph, stopButton(v, 'btn solid sm'), toggle(false, 'Show full controls', 'expand')]
          : [handle('Move these controls. Arrow keys also move them.'), glyph, el('span', { class: 'tab-text' }, v.text), stopButton(v, 'btn solid sm'), toggle(true, 'Shrink these controls', 'shrink')])));
    }
    return out;
  }

  function render(): void {
    const v = view;
    const visible = !!v && (v.held || !!v.card || (!!v.notice && !dismissed.has(v.notice.key)));
    if (!v || !visible) {
      show(false);
      return;
    }
    attach();
    root.dataset.state = v.state;
    frame.dataset.frame = !v.held ? 'none' : v.state === 'waiting' ? 'open' : v.state === 'reconnecting' ? 'broken' : 'closed';
    name.textContent = v.agent;
    const self = v.card?.kind === 'self';
    cursor.hidden = !v.held || self || !cursor.style.getPropertyValue('--x');
    const key = JSON.stringify([v.state, v.held, v.text, v.card?.key, v.notice?.key, v.agent, small]);
    const fresh = key !== rendered;
    if (fresh && v.card?.key !== (dock.dataset.card || undefined)) {
      userMoved = false;
      dock.dataset.card = v.card?.key ?? '';
    }
    // Find the target before the card is in the way of the hit test.
    if (fresh) {
      rendered = key;
      dock.replaceChildren();
      targetEl = !v.target ? null : v.target === 'focus' ? document.activeElement : document.elementFromPoint(v.target.x, v.target.y);
      if (targetEl === document.body || targetEl === document.documentElement || targetEl === host)
        targetEl = null;
      dock.replaceChildren(...dockContent(v));
      // The agent's cursor rests on what it is asking about.
      if (targetEl && v.card?.kind === 'ask') {
        const r = targetEl.getBoundingClientRect();
        cursor.style.setProperty('--x', `${Math.round(r.left + Math.min(r.width * 0.6, 150))}px`);
        cursor.style.setProperty('--y', `${Math.round(r.top + r.height * 0.55)}px`);
        cursor.hidden = !v.held;
      }
    }
    show(true);
    place();
  }

  function place(): void {
    const r = targetEl?.isConnected ? targetEl.getBoundingClientRect() : undefined;
    const t = r && r.width && r.height ? r : undefined;
    target.hidden = !t;
    if (t)
      Object.assign(target.style, { transform: `translate(${t.left - 8}px, ${t.top - 8}px)`, width: `${t.width + 16}px`, height: `${t.height + 16}px` });
    [dock.dataset.edge, dock.dataset.align] = pos;
    const box = dock.firstElementChild;
    if (!t || userMoved || !box)
      return;
    // Never cover the thing being approved: take the first clear place, else the least covered one.
    const overlap = () => {
      // Layout position, so the arriving animation does not count.
      const height = (box as HTMLElement).offsetHeight;
      const width = (box as HTMLElement).offsetWidth;
      const x = dock.offsetLeft + (box as HTMLElement).offsetLeft - dock.offsetLeft;
      const b = box.getBoundingClientRect();
      const left = Number.isFinite(b.left) ? b.left : x;
      const y = dock.dataset.edge === 'top' ? 12 : innerHeight - height - 12;
      return Math.max(0, Math.min(left + width, t.right + 12) - Math.max(left, t.left - 12)) * Math.max(0, Math.min(y + height, t.bottom + 12) - Math.max(y, t.top - 12));
    };
    let best: [number, [Edge, Align]] = [Infinity, pos];
    for (const p of [pos, ...ANCHORS.slice(1, 5)]) {
      [dock.dataset.edge, dock.dataset.align] = p;
      const o = overlap();
      if (o < best[0])
        best = [o, p];
      if (!o)
        break;
    }
    [dock.dataset.edge, dock.dataset.align] = best[1];
    // Nothing is clear: scroll the target out from behind the card.
    if (best[0])
      targetEl!.scrollIntoView({ block: best[1][0] === 'bottom' ? 'start' : 'end', inline: 'nearest' });
  }

  const onMove = () => {
    if (view && !host.hasAttribute('data-off'))
      place();
  };
  addEventListener('scroll', onMove, { capture: true, passive: true });
  addEventListener('resize', onMove, { passive: true });

  let capturing = false;
  // A page can take the frame and Stop away. It is not put back (that could be a loop with the page's
  // own script); the owner is told once instead.
  let removedByUs = false;
  let told = false;
  new MutationObserver(records => {
    if (told || removedByUs || host.isConnected || !view || !(view.held || view.card) || capturing)
      return;
    if (!records.some(r => Array.from(r.removedNodes).includes(host)))
      return;
    told = true;
    void chrome.runtime.sendMessage({ type: 'hb-overlay-removed' }).catch(() => {});
  }).observe(document, { childList: true, subtree: true });
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type !== 'hb-indicator')
      return false;
    switch (message.op) {
      case 'ping':
        break;
      case 'render':
        view = message.view as PageView;
        if (!capturing)
          render();
        break;
      case 'cursor': {
        // May arrive just before the first view; the position is kept for it.
        cursor.style.setProperty('--x', `${Math.round(message.x)}px`);
        cursor.style.setProperty('--y', `${Math.round(message.y)}px`);
        cursor.hidden = !view?.held;
        if (message.kind === 'click') {
          // One action: the corners tighten once and a square ring marks the spot.
          clearTimeout(pressTimer);
          frame.classList.remove('grip');
          cursor.classList.remove('press');
          void frame.offsetWidth;
          frame.classList.add('grip');
          cursor.classList.add('press');
          pressTimer = setTimeout(() => cursor.classList.remove('press'), 600);
        }
        break;
      }
      case 'pass':
        // While the agent's own click lands, it goes to the page, never to our controls.
        dock.classList.toggle('pass', !!message.on);
        break;
      case 'hide-for-capture':
        capturing = true;
        show(false);
        // Wait for a frame so the screenshot does not include the overlay. A hidden page gets no
        // animation frames, so answer at once there (waiting cost 600 ms per screenshot).
        if (document.hidden) {
          sendResponse(true);
          return false;
        }
        requestAnimationFrame(() => setTimeout(() => sendResponse(true), 0));
        return true;
      case 'restore':
        capturing = false;
        render();
        break;
      case 'remove':
        removedByUs = true;
        host.remove();
        g.__hbIndicator = false;
        break;
    }
    sendResponse(true);
    return false;
  });
})();
