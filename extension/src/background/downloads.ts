// Downloads while agents have tabs. Chrome does not say which tab started a download, so every
// download is held for the owner unless it can be tied to one of the owner's own tabs: its referring
// page is open in a tab no agent owns, and nothing about it matches a tab an agent owns. A download
// without a referrer (rel=noreferrer, data:) cannot be tied, and how long ago the agent acted does
// not matter.
//
// Holding: a download cannot get its name, and so cannot finish, until this extension has answered
// Chrome's onDeterminingFilename. Chrome waits 15 seconds for that and then finishes it anyway
// (pause() does not stop it either). So after 10 seconds without an answer the download is cancelled,
// which leaves nothing on disk, and an "allow" given later fetches the address again.

import { record } from './activity';
import { askOwner, notifyOwner } from './approvals';
import { sessions, type Session } from './sessions';
import { hostnameOf } from './util';

/** How long Chrome is made to wait for the owner. Its own limit is 15 seconds. */
const HOLD_MS = 10_000;
/** Downloads being held now, so that a restarted extension removes what Chrome let through. */
const HELD = 'heldDownloads';

type Report = (session: Session, site: string, approval: string, name: string, result: string) => void;
type Held = { url: string; name: string; session: string; sure: boolean };
type Suggest = (suggestion?: chrome.downloads.FilenameSuggestion) => void;

const originOf = (url: string | undefined): string => {
  try {
    const origin = new URL(url ?? '').origin;
    return origin === 'null' ? '' : origin;
  } catch {
    return '';
  }
};

/** The session that has to answer for a download, and whether it is surely an agent's. */
async function holderOf(item: chrome.downloads.DownloadItem): Promise<{ session: Session; sure: boolean } | undefined> {
  // A shared tab counts only while its agent is at work in it.
  const agents = sessions.all().filter(s => [...s.tabs].some(t => sessions.agentHolds(t)));
  if (!agents.length)
    return undefined;
  const origins = new Set([originOf(item.referrer), originOf(item.url), originOf(item.finalUrl)].filter(Boolean));
  const tabs = await chrome.tabs.query({});
  const agentTab = tabs.find(t => t.id !== undefined && sessions.agentHolds(t.id) && origins.has(originOf(t.url)));
  if (agentTab)
    return { session: sessions.ownerOf(agentTab.id!)!, sure: true };
  // A frame in an agent's tab: it may be the agent's download or the owner's own, so the owner is asked.
  for (const t of tabs) {
    if (t.id === undefined || !sessions.agentHolds(t.id))
      continue;
    const frames = await chrome.webNavigation.getAllFrames({ tabId: t.id }).catch(() => null);
    if (frames?.some(f => origins.has(originOf(f.url))))
      return { session: sessions.ownerOf(t.id)!, sure: false };
  }
  const referrer = originOf(item.referrer);
  if (referrer && tabs.some(t => t.id !== undefined && !sessions.agentHolds(t.id) && originOf(t.url) === referrer))
    return undefined;
  return { session: agents.sort((a, b) => b.lastActivity - a.lastActivity)[0], sure: false };
}

const find = async (id: number) => (await chrome.downloads.search({ id }))[0];

/** Removes the download and whatever it left. True when it had already finished, so was not held. */
async function discard(id: number): Promise<boolean> {
  await chrome.downloads.cancel(id).catch(() => {});
  const finished = (await find(id))?.state === 'complete';
  await chrome.downloads.removeFile(id).catch(() => {});
  await chrome.downloads.erase({ id }).catch(() => {});
  return finished;
}

const stored = async (): Promise<Record<string, Held>> => (await chrome.storage.local.get(HELD))[HELD] as Record<string, Held> ?? {};

let storing: Promise<unknown> = Promise.resolve();

function remember(id: number, held: Held | undefined): Promise<unknown> {
  return storing = storing.then(async () => {
    const all = await stored();
    if (held)
      all[id] = held;
    else
      delete all[id];
    await chrome.storage.local.set({ [HELD]: all });
  }).catch(() => {});
}

function tell(who: string, summary: string): void {
  record({ time: Date.now(), session: who, icon: 'alert', summary, ok: false });
  notifyOwner('PairTab: a download', summary);
}

/** What was being held when the extension went away: Chrome lets those finish, so they are removed. */
async function sweep(left: Record<string, Held>): Promise<void> {
  for (const [key, held] of Object.entries(left)) {
    const id = Number(key);
    // Ids start over when the download history is cleared: never someone else's file.
    if ((await find(id))?.url === held.url && await discard(id)) {
      tell('', `${held.name} finished while PairTab was restarting, before you answered. It was not held. The file has been removed`);
      sessions.sessions.get(held.session)?.notes.push(`${held.sure ? held.name : 'A download that may have come from your tab'} finished while the extension was restarting, before the owner answered, so it was not held. The file has since been removed.`);
    }
    await remember(id, undefined);
  }
}

/** Downloads this extension starts again after a late "allow", by address. */
const again = new Map<string, { name: string; mime: string; changed?: boolean }>();

/** Fetches a cancelled download once more. False when that did not give the file. */
async function fetchAgain(url: string, name: string, mime: string): Promise<boolean> {
  const wanted: { name: string; mime: string; changed?: boolean } = { name, mime };
  again.set(url, wanted);
  try {
    const id = await chrome.downloads.download({ url, filename: name, conflictAction: 'uniquify' });
    let item = await find(id);
    // A large one is left to finish by itself.
    for (let i = 0; i < 50 && item?.state === 'in_progress'; i++) {
      await new Promise(r => setTimeout(r, 200));
      item = await find(id);
    }
    return !wanted.changed && !!item && item.state !== 'interrupted';
  } catch {
    return false;
  } finally {
    again.delete(url);
  }
}

export function installDownloadGuard(report: Report, ready: Promise<unknown>): void {
  /** Downloads Chrome is waiting on. The listener must stay while there are any. */
  let waiting = 0;
  let restored = false;
  // Read before any download of this run is added.
  const left = stored();

  async function handle(item: chrome.downloads.DownloadItem, suggest: Suggest, done: () => void): Promise<void> {
    const arrived = Date.now();
    await ready;
    const holder = item.state === 'interrupted' ? undefined : await holderOf(item).catch(() => undefined);
    if (!holder) {
      suggest();
      return done();
    }
    const { session, sure } = holder;
    const url = item.finalUrl || item.url;
    const site = hostnameOf(url);
    const name = (item.filename || url).split(/[\\/]/).pop()!.split('?')[0].slice(0, 80) || 'file';
    await remember(item.id, { url: item.url, name, session: session.id, sure });

    const asked = askOwner(session, {
      kind: 'download',
      icon: 'alert',
      title: sure ? `Let ${session.title} download a file?` : 'Allow this download?',
      what: ['Download ', { b: name },
        `.${sure ? '' : ` It may be from ${session.title} or from you.`} Nothing is saved under that name unless you allow it.${url.startsWith('blob:') ? ' The page made this file itself: answer within 10 seconds, or it may no longer be possible to save it.' : ''}`],
      where: site || 'this page',
      log: 'download a file',
      buttons: [['allow', 'Allow once'], ['deny', 'Deny']],
      // It may be the owner's own file, so it is not thrown away just because the run is unattended.
      evenUnattended: !sure,
    }).then(
      answer => answer === 'allow' ? 'allowed' : 'denied',
      (error: any): string => error?.code ?? 'denied',
    );

    let missed = false;
    /** Chrome did not wait. The agent is not told the name of what may be the owner's own file. */
    const notHeld = (removed: boolean) => {
      missed = true;
      const after = removed ? ' The file has been removed' : '';
      tell(session.title, `${name} had already finished before you answered, so it was not held.${after}`);
      session.notes.push(`${sure ? `${name} from ${site || 'the page'}` : 'A download that may have come from your tab'} had already finished before the owner answered, so it was not held.${after && `${after}.`}`);
    };
    let approval = await Promise.race([asked, new Promise<undefined>(r => setTimeout(r, Math.max(0, HOLD_MS - (Date.now() - arrived))))]);

    // Whether Chrome still waits for us: then "allow" lets this very download go on.
    let kept = false;
    if (approval === 'allowed') {
      await remember(item.id, undefined);
      if ((await find(item.id))?.state === 'complete') {
        notHeld(false);
      } else {
        kept = true;
        suggest();
      }
    } else {
      if (await discard(item.id))
        notHeld(true);
      await remember(item.id, undefined);
    }
    done();
    approval ??= await asked;

    let result = approval === 'allowed' ? 'ok' : 'refused';
    // Allowed after it was cancelled above: fetch it once more.
    if (approval === 'allowed' && !kept && (await find(item.id))?.state !== 'complete' && !await fetchAgain(url, name, item.mime)) {
      result = 'error';
      tell(session.title, `You allowed ${name}, but it could not be fetched again, so nothing was saved. Start the download again and answer within 10 seconds`);
      session.notes.push(`${sure ? name : 'A download that may have come from your tab'}: the owner allowed it, but it could not be fetched again, so it was not saved.`);
    }
    report(session, site, missed ? `${approval}, not held: already finished` : approval, name, result);
  }

  const listener = (item: chrome.downloads.DownloadItem, suggest: Suggest): boolean | void => {
    if (item.byExtensionId) {
      const wanted = item.byExtensionId === chrome.runtime.id ? again.get(item.url) : undefined;
      if (wanted && item.mime !== wanted.mime) {
        // The address now gives something else (a form's answer, say): not what was asked about.
        wanted.changed = true;
        void discard(item.id);
      } else {
        suggest(wanted && { filename: wanted.name, conflictAction: 'uniquify' });
      }
      return;
    }
    waiting++;
    let settled = false;
    const done = () => {
      if (!settled) {
        settled = true;
        waiting--;
        sync();
      }
    };
    void handle(item, suggest, done).finally(done);
    return true;
  };

  // Registered only while an agent has tabs: otherwise the owner's downloads never pass through here.
  // At the start it is registered at once, for the download that may have woken the worker.
  const event = chrome.downloads.onDeterminingFilename;
  function sync(): void {
    if (!restored)
      return;
    const needed = waiting > 0 || again.size > 0 || sessions.all().some(s => s.tabs.size > 0);
    if (needed && !event.hasListener(listener))
      event.addListener(listener);
    else if (!needed && event.hasListener(listener))
      event.removeListener(listener);
  }
  event.addListener(listener);
  sessions.onChange(sync);
  void ready.then(async () => {
    restored = true;
    sync();
    await sweep(await left);
  });
}
