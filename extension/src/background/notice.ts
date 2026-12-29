// The first-run notice gate. Until the owner accepts the current version, no agent command runs and
// no debugger is attached. A missing or unreadable record means not accepted.

import { NOTICE_VERSION } from '../ui/notice-text';

const KEY = 'notice';

interface Stored { accepted?: number; at?: number; later?: number }

let stored: Stored = {};
const listeners = new Set<() => void>();

export const onNoticeChanged = (listener: () => void): void => void listeners.add(listener);

export const accepted = (): boolean => stored.accepted === NOTICE_VERSION;

export function noticeState(): { version: number; accepted: boolean; at?: number; later: boolean } {
  return { version: NOTICE_VERSION, accepted: accepted(), at: accepted() ? stored.at : undefined, later: stored.later === NOTICE_VERSION };
}

export const NOT_ACCEPTED = 'Open PairTab from the Chrome toolbar and accept the notice first. Nothing was done; do not try another way.';

function read(value: unknown): void {
  stored = value && typeof value === 'object' ? value as Stored : {};
  listeners.forEach(l => l());
}

/** Agent commands wait for this, so none runs before the record was read. */
export const noticeReady: Promise<void> = chrome.storage.local.get(KEY).then(s => read(s[KEY]), () => read(undefined));

async function write(next: Stored): Promise<void> {
  // Saved first: if the save fails the notice stays up.
  await chrome.storage.local.set({ [KEY]: next });
  read(next);
}

export const accept = (): Promise<void> => write({ accepted: NOTICE_VERSION, at: Date.now() });
/** "Not now", and withdrawing an earlier acceptance. */
export const decline = (): Promise<void> => write({ later: NOTICE_VERSION });

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[KEY])
    read(changes[KEY].newValue);
});
