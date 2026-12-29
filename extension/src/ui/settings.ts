// The extension's settings: the owner's site rules (where blocking is managed), and the notice with
// a way to withdraw acceptance. The service worker checks every change again.

import { terms } from './gate';
import { normalizeSitePattern } from '../background/siterules';
import { NOTICE } from './notice-text';
import { el, send } from './view';

const $ = (id: string) => document.getElementById(id)!;

async function refresh(): Promise<void> {
  const state = await send({ type: 'hb-state' });
  if (!state?.settings)
    return;
  $('rules').replaceChildren(...state.settings.siteRules.map((r: any) => {
    const remove = el('button', { type: 'button', class: 'btn sm' }, 'Remove');
    remove.addEventListener('click', () => void save({ siteRules: state.settings.siteRules.filter((x: any) => x.pattern !== r.pattern) }));
    return el('li', {}, el('span', {}, `${r.pattern}: ${r.action}`), remove);
  }));
  ($('dev-sites') as HTMLInputElement).value = state.settings.devSites.join(' ');
  ($('site-policy') as HTMLSelectElement).value = state.settings.sitePolicy;
  $('notice-state').textContent = state.notice.accepted
    ? `Accepted ${new Date(state.notice.at).toLocaleString()} (version ${state.notice.version}).`
    : NOTICE.later;
  $('withdraw').hidden = !state.notice.accepted;
}

let clearStatus: ReturnType<typeof setTimeout> | undefined;

/** "Saved" goes away by itself; an error stays until the next save. */
function say(message: string, error = false): void {
  clearTimeout(clearStatus);
  const status = $('save-status');
  status.dataset.state = error ? 'error' : 'idle';
  status.textContent = message;
  if (!error && message)
    clearStatus = setTimeout(() => say(''), 2500);
}

async function save(settings: Record<string, unknown>): Promise<boolean> {
  say('');
  let failed: string | undefined;
  try {
    const reply = await send({ type: 'hb-settings-save', settings });
    if (!reply?.ok)
      failed = reply?.error ?? 'no answer from the extension';
  } catch (error: any) {
    failed = String(error?.message ?? error);
  }
  // Invalid entries are dropped when stored: say so instead of "Saved".
  const asked = (settings.devSites as string[] | undefined) ?? [];
  await refresh();
  const kept = ($('dev-sites') as HTMLInputElement).value.split(' ');
  const dropped = asked.filter(s => !kept.includes(s.trim().toLowerCase()));
  if (!failed && dropped.length)
    failed = `not a site: ${dropped.join(', ')}`;
  say(failed ? `Not saved: ${failed}` : 'Saved', !!failed);
  return !failed;
}

$('notice').replaceChildren(el('h2', {}, NOTICE.title), terms(), el('p', {}, NOTICE.duty));
$('withdraw').addEventListener('click', () => void send({ type: 'hb-notice', action: 'withdraw' }).then(refresh));
$('rule-form').addEventListener('submit', event => {
  event.preventDefault();
  const input = $('rule-site') as HTMLInputElement;
  const action = ($('rule-action') as HTMLSelectElement).value;
  if (!normalizeSitePattern(input.value))
    return say(`Not saved: not a site: ${input.value}`, true);
  void send({ type: 'hb-state' })
    .then(state => save({ siteRules: [...state.settings.siteRules, { pattern: input.value, action }] }))
    .then(saved => { if (saved) input.value = ''; })
    .catch(error => say(`Not saved: ${error?.message ?? error}`, true));
});
$('dev-sites').addEventListener('change', () => void save({ devSites: ($('dev-sites') as HTMLInputElement).value.split(/[\s,]+/).filter(Boolean) }));
$('site-policy').addEventListener('change', () => void save({ sitePolicy: ($('site-policy') as HTMLSelectElement).value }));

void refresh();
