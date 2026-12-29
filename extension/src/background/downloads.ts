// Downloads while agents have tabs. Chrome does not say which tab started a download, so every
// download is held for the owner unless it can be tied to one of the owner's own tabs: its referring
// page is open in a tab no agent owns, and nothing about it matches a tab an agent owns. A download
// without a referrer (rel=noreferrer, data:) cannot be tied, and how long ago the agent acted does
// not matter.

import { askOwner } from './approvals';
import { sessions, type Session } from './sessions';
import { hostnameOf } from './util';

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

async function discard(id: number): Promise<void> {
  await chrome.downloads.cancel(id).catch(() => {});
  await chrome.downloads.removeFile(id).catch(() => {});
  await chrome.downloads.erase({ id }).catch(() => {});
}

export function installDownloadGuard(report: (session: Session, site: string, approval: string, name: string) => void): void {
  chrome.downloads.onCreated.addListener(async item => {
    if (item.byExtensionId || item.state === 'interrupted')
      return;
    const holder = await holderOf(item);
    if (!holder)
      return;
    const { session, sure } = holder;
    await chrome.downloads.pause(item.id).catch(() => {});
    const site = hostnameOf(item.finalUrl || item.url);
    const name = (item.filename || item.finalUrl || item.url).split(/[\\/]/).pop()!.split('?')[0].slice(0, 80) || 'file';
    let answer = 'deny';
    let approval = 'denied';
    try {
      answer = await askOwner(session, {
        kind: 'download',
        icon: 'alert',
        title: sure ? `Let ${session.title} download a file?` : 'Allow this download?',
        what: ['Download ', { b: name },
          sure ? '. If you deny, the file is removed.' : `. It may be from ${session.title} or from you. If you deny, the file is removed.`],
        where: site || 'this page',
        log: 'download a file',
        buttons: [['allow', 'Allow once'], ['deny', 'Deny']],
        // It may be the owner's own file, so it is not thrown away just because the run is unattended.
        evenUnattended: !sure,
      });
      approval = answer === 'allow' ? 'allowed' : 'denied';
    } catch (error: any) {
      approval = error?.code ?? 'denied';
    }
    if (answer === 'allow')
      await chrome.downloads.resume(item.id).catch(() => {});
    else
      await discard(item.id);
    report(session, site, approval, name);
  });
}
