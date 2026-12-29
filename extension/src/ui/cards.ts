// What a request card says: what, where and which agent. Plain data, no DOM: the background builds
// it and every surface renders it. Values from pages or agents are only ever inserted as text.

import type { IconName } from './icons';

/** A piece of a value; { b } is shown bold. */
export type Seg = string | { b: string };

export interface Card {
  kind: 'ask' | 'self' | 'blocked';
  icon: IconName;
  eyebrow: string;
  title: string;
  note?: string;
  /** A command, shown alone and whole. Nothing else is ever put in the same block. */
  code?: string;
  rows: Array<[string, Seg[]]>;
}

/** [value, label]. */
export type Button = [string, string];

export function askCard(agent: string, ask: { icon: IconName; title: string; what: Seg[]; fields?: string; where: string }): Card {
  const filled: Card['rows'] = ask.fields ? [['Filled in', [ask.fields]]] : [];
  return {
    kind: 'ask', icon: ask.icon, eyebrow: `${agent} needs your OK`, title: ask.title,
    rows: [['What', ask.what], ...filled, ['Where', [{ b: ask.where }]], ['Agent', [agent]]],
  };
}

/** Characters that show as nothing, as an ordinary space or as a new direction. */
const UNSEEN = /(?![\n\t ])[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/gu;

/** A command an agent wants to run: whole, on its own, with the reason in a row of its own. */
export function commandCard(agent: string, ask: { command: string; why: string; cut?: number }): Card {
  const code = ask.command.replace(UNSEEN, c => `⟨U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}⟩`);
  const lines = code.split('\n').length;
  const note = ask.cut ? `Only the start is shown: ${ask.cut} more characters are left out. You can only deny it.`
    : lines > 1 ? `This command has ${lines} lines. All of them run.` : undefined;
  return {
    kind: 'ask', icon: 'submit', eyebrow: `${agent} needs your OK`, title: `Allow ${agent} to run a command?`, note, code,
    rows: [...(ask.why ? [['Why', [ask.why]] as [string, Seg[]]] : []), ['Where', [{ b: 'This computer' }]], ['Agent', [agent]]],
  };
}

export function selfCard(agent: string, kind: 'password' | 'card', host: string): Card {
  const card = kind === 'card';
  return {
    kind: 'self', icon: card ? 'card' : 'lock', eyebrow: `${agent} needs you`,
    title: card ? 'Enter your card details yourself' : 'Sign in yourself',
    note: card
      ? `PairTab refuses to let ${agent} type in card fields it recognises, and it can miss some. ${agent} isn’t reading this page while you do.`
      : `This page asks for a password. PairTab refuses to let ${agent} type in password fields it recognises, and it can miss some. ${agent} isn’t reading this page while you do.`,
    rows: [['Where', [{ b: host }]], ['Agent', [agent]]],
  };
}

export const selfButtons = (kind: 'password' | 'card'): Button[] => [['skip', 'Skip this step'], ['continue', kind === 'card' ? 'I’ve filled it in' : 'I’ve signed in']];

export function blockedCard(agent: string, host: string, why: string): Card {
  return {
    kind: 'blocked', icon: 'blocked', eyebrow: 'Blocked site', title: `${agent} can’t work on this site`,
    note: `${agent} hasn’t read or changed anything here. It will carry on without this site.`,
    rows: [['Site', [{ b: host }]], ['Why', [why]], ['Agent', [agent]]],
  };
}
