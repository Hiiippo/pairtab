// The request window. It is an extension page, out of reach of web pages and agents.

import { request, send } from './view';

const id = new URLSearchParams(location.search).get('id');

async function show(): Promise<void> {
  const state = await send({ type: 'hb-state' });
  const question = state.questions.find((q: { id: string }) => q.id === id);
  if (!question) {
    window.close();
    return;
  }
  const answer = (value: string) => void send({ type: 'hb-answer', id, answer: value }).then(() => window.close());
  document.getElementById('card')!.replaceChildren(request(question.card, { actions: { id: question.id, buttons: question.buttons, answer } }));
  // Deny has the focus, so Enter never approves. A sign-in request takes no focus: the field needs it.
  document.querySelector<HTMLButtonElement>('button[data-answer="deny"]')?.focus();
}

document.addEventListener('keydown', event => {
  if (event.key === 'Escape')
    document.querySelector<HTMLButtonElement>('[data-answer="deny"], [data-answer="skip"]')?.click();
});

void show();
// The request can be answered in the panel, or withdrawn.
setInterval(() => void send({ type: 'hb-state' }).then(state => {
  if (!state.questions.some((q: { id: string }) => q.id === id))
    window.close();
}), 700);
