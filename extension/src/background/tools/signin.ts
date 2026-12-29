// sign_in: ask the owner to sign in in this tab and wait. Nothing here reads the page while waiting.

import { record } from '../activity';
import { notifyOwner } from '../approvals';
import { callFrame, ensureAgent } from '../page';
import { sessions, type Session } from '../sessions';
import { allHolds, holdOn, startHold, takeOutcome, waitForHold, type Hold, type Outcome, type SigninKind } from '../signin';
import { text, ToolError } from '../util';
import { checkContinue, useTab, type ToolFn } from './common';

/** Reads only which kind of field the page has, before the tab is held. */
export async function sensitiveKind(tabId: number): Promise<SigninKind> {
  await ensureAgent(tabId, [0]).catch(() => {});
  return await callFrame<SigninKind>(tabId, 0, 'sensitiveKind').catch(() => 'password' as const);
}

export async function askToSignIn(session: Session, tabId: number, kind: SigninKind): Promise<Hold> {
  const fresh = !holdOn(tabId);
  const hold = await startHold(tabId, kind, session);
  if (fresh) {
    record({ time: Date.now(), session: session.title, icon: hold.kind === 'card' ? 'card' : 'lock', summary: hold.kind === 'card' ? 'Reached a page that needs your card details' : 'Reached a page that needs your password', ok: true });
    notifyOwner(`${session.title} needs you`, hold.kind === 'card' ? 'Enter your card details yourself.' : 'Sign in yourself.', hold.id);
  }
  return hold;
}

function report(outcome: Outcome) {
  return text(outcome === 'continue' ? 'The owner says they have finished signing in. Look at the page again.'
    : outcome === 'skip' ? 'The owner skipped this step. Carry on without it and do not try to sign in another way.'
    : 'The sign-in tab was closed.');
}

export const signIn: ToolFn = async (ctx, args) => {
  const tabId = await sessions.resolveTab(ctx.session, args.tabId);
  ctx.effect = { tabId };
  if (!ctx.session.attended) {
    notifyOwner(`${ctx.session.title} needs you`, 'A page asks you to sign in.');
    throw new ToolError('Needs the owner to sign in. This is an unattended run, so nobody is asked to wait. Report it and continue with other work.', 'needs_owner');
  }
  let hold = holdOn(tabId);
  if (!hold) {
    const done = takeOutcome(tabId);
    if (done)
      return report(done);
    await useTab(ctx, args);
    const kind: SigninKind = args.kind === 'card' || args.kind === 'password' ? args.kind : await sensitiveKind(tabId);
    hold = await askToSignIn(ctx.session, tabId, kind);
  }
  const seconds = Math.min(170, Math.max(0, Number(args.seconds ?? 120)));
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end && allHolds().some(h => h.id === hold.id)) {
    checkContinue(ctx);
    const stop = new AbortController();
    const outcome = await waitForHold(hold.id, Math.min(200, end - Date.now()), stop.signal);
    stop.abort();
    if (outcome) {
      takeOutcome(tabId);
      return report(outcome);
    }
  }
  const late = takeOutcome(tabId);
  return late ? report(late) : text('Still waiting for the owner to sign in. Nothing on this tab can be read until they answer. Call sign_in again to keep waiting, or tell them and end your turn.');
};
