// View helpers only. No safety decision is made in a view: the background checks everything again.

import type { Button, Card, Seg } from './cards';
import { icon } from './icons';

export function send<T = any>(message: Record<string, unknown>): Promise<T> {
  return chrome.runtime.sendMessage(message) as Promise<T>;
}

type Child = Node | string | false | undefined;

export function el(tag: string, attrs: Record<string, string> = {}, ...children: Child[]): HTMLElement {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs))
    node.setAttribute(k, v);
  node.append(...children.filter((c): c is Node | string => !!c));
  return node;
}

const segments = (value: Seg[]): Array<Node | string> => value.map(s => typeof s === 'string' ? s : el('strong', {}, s.b));

/**
 * One block per line, so a real new line (numbered, at the margin) never looks like a long line
 * that wrapped. The text is the command, character for character.
 */
function codeBlock(code: string): HTMLElement {
  const lines = code.split('\n');
  return el('pre', { class: lines.length > 1 ? 'req-code numbered' : 'req-code', 'aria-label': 'Command' },
    ...lines.map((line, i) => el('span', {}, i < lines.length - 1 ? `${line}\n` : line)));
}

/** Stray keypresses must not answer a request that has only just appeared. */
const GUARD_MS = 500;
const firstSeen = new Map<string, number>();

export interface Actions {
  /** Identifies the request, for the stray-keypress guard. */
  id: string;
  buttons: Button[];
  answer: (value: string) => void;
}

/**
 * The request content, shared by the panel, the approval window, the blocked page and the on-page
 * card. Buttons exist only when `actions` is given, which only extension pages do. Deny (or Skip)
 * comes first; only Deny is filled.
 */
export function request(card: Card, options: { actions?: Actions; hint?: string; extra?: Node[]; titleId?: string } = {}): HTMLElement {
  const { actions } = options;
  let row: HTMLElement | undefined;
  if (actions) {
    if (!firstSeen.has(actions.id))
      firstSeen.set(actions.id, performance.now());
    const rank = (v: string) => v === 'deny' || v === 'skip' ? 0 : 1;
    row = el('div', { class: 'req-act' }, ...[...actions.buttons].sort((a, b) => rank(a[0]) - rank(b[0])).map(([value, label]) => {
      const b = el('button', { type: 'button', class: value === 'deny' ? 'btn solid' : 'btn', 'data-answer': value, 'data-key': `${actions.id}:${value}` }, label);
      b.addEventListener('click', () => {
        if (performance.now() - firstSeen.get(actions.id)! >= GUARD_MS)
          actions.answer(value);
      });
      return b;
    }));
  }
  const hint = options.hint !== undefined ? el('p', { class: 'req-hint' }, options.hint)
    : !actions ? undefined
    : card.kind === 'ask' ? el('p', { class: 'req-hint' }, 'Nothing happens until you choose. ', el('span', { class: 'nowrap' }, el('kbd', {}, 'Esc'), ' denies.'))
    : card.kind === 'self' ? el('p', { class: 'req-hint' }, `Take your time. ${card.eyebrow.replace(/ needs you$/, '')} waits until you’re back.`)
    : undefined;
  return el('div', { class: 'req' },
    el('div', { class: 'req-top' }, icon(card.icon), el('p', { class: 'req-eyebrow' }, card.eyebrow), ...(options.extra ?? [])),
    el('h2', options.titleId ? { id: options.titleId } : {}, card.title),
    card.note ? el('p', { class: 'req-note' }, card.note) : undefined,
    card.code === undefined ? undefined : codeBlock(card.code),
    el('dl', {}, ...card.rows.flatMap(([k, v]) => [el('dt', {}, k), el('dd', {}, ...segments(v))])),
    row,
    hint);
}
