// Shown in an agent tab instead of a blocked site. It has no buttons on purpose: there is nothing to
// unblock here, and an agent could press them.

import { blockedCard } from './cards';
import { el, request, send } from './view';

const category = new URLSearchParams(location.search).get('category') ?? '';
const url = decodeURIComponent(location.hash.slice(1));
let host = url;
try {
  host = new URL(url).hostname;
} catch {}
const why = category === 'address' ? 'Its address ends in a dot, which agents may not use.'
  : 'It’s on your blocked list. You manage that list in this extension’s settings.';

function show(agent: string): void {
  const card = blockedCard(agent, host || 'This page', why);
  document.getElementById('card')!.replaceChildren(request(card, { extra: [] }),
    el('p', { class: 'sr' }, 'This site is blocked for agents. Your own tabs are not affected.'));
}

show('The agent');
// Name the agent when the background knows whose tab this is.
void (async () => {
  const tab = await chrome.tabs.getCurrent();
  const state = await send({ type: 'hb-state' });
  const session = state?.sessions?.find((s: any) => s.tabs.some((t: any) => t.id === tab?.id));
  if (session)
    show(session.title);
})().catch(() => {});
