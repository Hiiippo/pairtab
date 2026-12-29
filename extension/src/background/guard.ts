// Keeps agents out of password, card and code fields, in every frame, before and during typing.

import { callFrame, childFrames, ensureAgent, frames } from './page';
import { ToolError } from './util';

export const SENSITIVE_MESSAGE = 'Refused: this is a password, card or security-code field, and agents never type into these. Ask the owner to sign in (or fill it in) themselves in this tab, then continue. Do not try another way and do not ask them for the value.';

/** A refused attempt to type into such a field: the owner is then asked to do it themselves. */
export const refused = () => Object.assign(new ToolError(SENSITIVE_MESSAGE, 'sensitive_field'), { askSignIn: true });

/** Throws when the focused field, following focus into iframes, is sensitive or cannot be checked. */
export async function assertFocusSafe(tabId: number): Promise<void> {
  await ensureAgent(tabId).catch(() => {});
  let frameId = 0;
  for (let depth = 0; depth < 5; depth++) {
    const r = await callFrame<{ sensitive: boolean; frame?: { token: string } }>(tabId, frameId, 'sensitiveFocus');
    if (r.sensitive)
      throw refused();
    if (!r.frame)
      return;
    const child = (await childFrames(tabId, frameId)).get(r.frame.token);
    if (child === undefined)
      break;
    frameId = child;
  }
  throw new ToolError('The focused field is in a frame that cannot be checked, so nothing was typed. Ask the owner to fill it in.', 'sensitive_field');
}

/** Turns the typing guard on or off in every frame. Returns true when it had to block input. */
export async function setTypingGuard(tabId: number, on: boolean): Promise<boolean> {
  const results = await Promise.all((await frames(tabId)).slice(0, 30).map(f => callFrame<boolean>(tabId, f.frameId, 'guard', on).catch(() => false)));
  return results.some(Boolean);
}

export async function pageHasSensitiveField(tabId: number): Promise<boolean> {
  await ensureAgent(tabId).catch(() => {});
  for (const f of (await frames(tabId)).slice(0, 30)) {
    if (await callFrame<boolean>(tabId, f.frameId, 'hasSensitive').catch(() => false))
      return true;
  }
  return false;
}
