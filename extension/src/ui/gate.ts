// The first-run notice as the design has it. The service worker enforces the gate; this only shows
// it and reports the owner's click.

import { icon, logoMark } from './icons';
import { NOTICE } from './notice-text';
import { el } from './view';

export type GateView = 'ask' | 'later';

export const terms = (): HTMLElement => el('ul', { class: 'terms', role: 'list' },
  ...NOTICE.terms.map(([title, body]) => el('li', {}, el('h2', {}, title), el('p', {}, body))));

function button(label: string, action: string, cls: string, onClick: () => void, extra: Record<string, string> = {}): HTMLElement {
  const b = el('button', { type: 'button', class: cls, 'data-gate': action, ...extra }, label);
  b.addEventListener('click', onClick);
  return b;
}

export function renderGate(root: HTMLElement, view: GateView, on: { accept: () => void; later: () => void; review: () => void }): void {
  const head = el('header', { class: 'p-head' }, logoMark(), el('span', { class: 'p-brand' }, 'PairTab for Hermes'),
    el('span', { class: 'conn', 'data-conn': 'off' }, el('i'), 'Agents off'));
  if (view === 'later') {
    root.replaceChildren(head, el('main', { class: 'p-body gate' },
      el('section', { class: 'hold', 'data-state': 'off', 'aria-labelledby': 'gate-h' },
        el('div', { class: 'hold-top' }, icon('person', 18), el('h1', { id: 'gate-h', tabindex: '-1' }, 'Not accepted yet')),
        el('p', { class: 'now' }, NOTICE.later),
        button('Read the notice', 'review', 'btn solid lg', on.review))));
  } else {
    root.replaceChildren(head,
      el('main', { class: 'p-body gate', tabindex: '0', 'aria-labelledby': 'gate-h' },
        el('h1', { class: 'gate-h', id: 'gate-h', tabindex: '-1' }, NOTICE.title), terms()),
      el('footer', { class: 'p-foot gate-foot' },
        el('p', { id: 'gate-d' }, NOTICE.duty),
        el('div', { class: 'req-act' },
          button('Accept', 'accept', 'btn solid lg', on.accept, { 'aria-describedby': 'gate-d' }),
          button('Not now', 'later', 'btn lg', on.later))));
  }
  // The heading, never Accept.
  root.querySelector<HTMLElement>('#gate-h')?.focus({ preventScroll: true });
}
