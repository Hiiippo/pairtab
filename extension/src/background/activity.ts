// A short log of what agents did, shown in the side panel: one plain sentence per step, with no
// selectors, tool names or typed values.

import type { IconName } from '../ui/icons';

export interface ActivityEntry {
  time: number;
  session: string;
  icon: IconName;
  summary: string;
  ok: boolean;
  /** Something the owner did. */
  you?: boolean;
  tabId?: number;
}

const MAX = 300;
let entries: ActivityEntry[] = [];
let loaded = false;
let saveTimer: ReturnType<typeof setTimeout> | undefined;

async function load(): Promise<void> {
  if (loaded)
    return;
  loaded = true;
  const { activity } = await chrome.storage.session.get('activity');
  if (Array.isArray(activity))
    entries = [...activity, ...entries].slice(-MAX);
}

const listeners = new Set<(entry: ActivityEntry) => void>();
export const onRecord = (listener: (entry: ActivityEntry) => void): void => void listeners.add(listener);

export function record(entry: ActivityEntry): void {
  listeners.forEach(l => l(entry));
  void load().then(() => {
    entries.push(entry);
    if (entries.length > MAX)
      entries = entries.slice(-MAX);
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => void chrome.storage.session.set({ activity: entries }), 300);
    chrome.runtime.sendMessage({ type: 'hb-activity-entry', entry }).catch(() => {});
  });
}

export async function recent(): Promise<ActivityEntry[]> {
  await load();
  return entries;
}

const site = (url: unknown): string => {
  const raw = String(url ?? '');
  if (raw === 'back' || raw === 'forward')
    return `the ${raw === 'back' ? 'previous' : 'next'} page`;
  try {
    return new URL(/^[a-z]+:/i.test(raw) && !/^localhost:/i.test(raw) ? raw : `https://${raw}`).hostname || 'a page';
  } catch {
    return 'a page';
  }
};

export interface Step { icon: IconName; now: string; done: string; failed: string }

const step = (icon: IconName, now: string, done: string, failed: string): Step => ({ icon, now, done, failed: `Couldn’t ${failed}` });

/** The words for a tool call: while it runs, when it worked, and when it did not. */
export function describe(tool: string, args: Record<string, any>): Step {
  switch (tool) {
    case 'navigate': return step('navigate', `Opening ${site(args.url)}`, `Opened ${site(args.url)}`, `open ${site(args.url)}`);
    case 'tab_new': return args.url ? step('navigate', `Opening ${site(args.url)}`, `Opened ${site(args.url)} in a new tab`, `open ${site(args.url)}`)
      : step('navigate', 'Opening a tab', 'Opened a tab', 'open a tab');
    case 'tab_close': return step('deny', 'Closing a tab', 'Closed a tab', 'close a tab');
    case 'pointer': switch (args.action) {
      case 'type': {
        const n = String(args.text ?? '').length;
        return step('type', 'Typing', `Typed ${n} character${n === 1 ? '' : 's'}`, 'type into the page');
      }
      case 'key': return step('type', 'Pressing a key', 'Pressed a key', 'press a key');
      case 'scroll': case 'scroll_to': return step('move', 'Scrolling the page', 'Scrolled the page', 'scroll the page');
      case 'screenshot': case 'zoom': return step('read', 'Looking at the page', 'Looked at the page', 'look at the page');
      case 'wait': return step('read', 'Waiting a moment', 'Waited a moment', 'wait');
      case 'hover': return step('move', 'Pointing at something', 'Pointed at something', 'point at something');
      case 'left_click_drag': return step('move', 'Dragging', 'Dragged something', 'drag something');
      default: return step('click', 'Clicking on the page', 'Clicked on the page', 'click on the page');
    }
    case 'form_input': return step('choose', 'Filling in a field', 'Filled in a field', 'fill in a field');
    case 'upload_files': return step('upload', 'Uploading a file', 'Uploaded a file', 'upload a file');
    case 'dialog': return step('allow', 'Answering a dialog', 'Answered a dialog', 'answer a dialog');
    case 'resize': return step('expand', 'Resizing the window', 'Resized the window', 'resize the window');
    case 'run_js': return step('submit', 'Running a script', 'Ran a script', 'run a script');
    case 'find': return step('read', 'Looking for something on the page', 'Looked for something on the page', 'search the page');
    case 'wait_for': return step('read', 'Waiting for the page', 'Waited for the page', 'find what it was waiting for');
    case 'console_log': return step('read', 'Reading the console', 'Read the console', 'read the console');
    case 'network_log': return step('link', 'Reading the network log', 'Read the network log', 'read the network log');
    case 'sign_in': return step('lock', 'Waiting for you to sign in', 'Asked you to sign in', 'ask you to sign in');
    case 'tabs_list': return step('read', 'Checking its tabs', 'Checked its tabs', 'check its tabs');
    default: return step('read', 'Reading the page', 'Read the page', 'read the page');
  }
}
