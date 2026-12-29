// Safety rules: the owner's site rules, the first-visit question for "ask" sites, and a hold on
// actions that look like buying, sending, posting or deleting.

import { askOwner, type Ask } from './approvals';
import { ownerDid } from './audit';
import type { Hop } from './delivery';
import { showDenied } from './indicator';
import { frames } from './page';
import { classifyDialog, classifyRisk } from './risk';
import type { Session } from './sessions';
import { sessions } from './sessions';
import { getSettings, saveSettings } from './settings';
import { ruleSpecificity, siteRuleFor } from './siterules';
import type { Ctx } from './tools/common';
import { hostnameOf, ToolError } from './util';

export interface Block { category: string; label: string; domain: string }

/** Whether one of the owner's site rules blocks a URL (the most specific matching rule wins). */
export async function blockedBy(url: string): Promise<Block | null> {
  const host = hostnameOf(url);
  if (!host || !/^https?:/i.test(url.trim()))
    return null;
  const settings = await getSettings();
  const rule = siteRuleFor(url, host, settings.siteRules);
  return rule?.action === 'block' ? { category: 'rule', label: 'blocked by your site rules', domain: rule.pattern } : null;
}

/** A site under "ask first" that the owner has not allowed this conversation. */
export async function unapproved(session: Session, url: string): Promise<boolean> {
  const host = hostnameOf(url);
  if (!host || !/^https?:/i.test(url.trim()) || session.approvedSites.has(host))
    return false;
  const settings = await getSettings();
  return (siteRuleFor(url, host, settings.siteRules)?.action ?? settings.sitePolicy) === 'ask';
}

/** The address as the site question words it, when there is more to it than the site: it goes along. */
function addressShown(url: string): string | undefined {
  const u = new URL(url);
  if (!u.search && !u.hash && u.pathname.length <= 24)
    return undefined;
  return u.href.length <= 300 ? u.href : `${u.href.slice(0, 200)} … ${u.href.slice(-60)} (${u.href.length} characters)`;
}

/** Checks a URL before an agent opens it. Throws when the site is blocked or the owner says no. */
export async function checkSite(session: Session, url: string): Promise<void> {
  const block = await blockedBy(url);
  if (block) {
    throw new ToolError(`${hostnameOf(url)} is blocked for agents (${block.label}). Only the owner can change this; do not try to reach it another way.`, 'blocked_site');
  }
  if (!await unapproved(session, url))
    return;
  const host = hostnameOf(url);
  const settings = await getSettings();
  const address = addressShown(url);
  const answer = await askOwner(session, {
    kind: 'site',
    icon: 'navigate',
    title: `Let ${session.title} use ${host}?`,
    what: ['Open ', { b: address ?? new URL(url).origin }, '. It will be able to read and act on this site in its own tabs.'],
    where: new URL(url).hostname,
    log: `use ${host}`,
    buttons: [['once', 'Allow for this session'], ['always', 'Always allow'], ['deny', 'Deny']],
  });
  if (answer === 'always') {
    await saveSettings({ siteRules: [...settings.siteRules.filter(r => r.pattern !== host), { pattern: host, action: 'allow' }] });
    session.approvedSites.add(host);
    ownerDid('always allow', { site: host, agent: session.title });
  } else if (answer === 'once') {
    session.approvedSites.add(host);
  } else {
    throw new ToolError(`The owner did not allow this session to use ${host}.`, 'site_denied');
  }
}

// ── class 2: only the owner can allow these ──

export interface RiskTarget {
  text: string;
  role: string;
  unreadable?: boolean;
  /** The row, list item, card or dialog around it: which item it acts on. */
  context?: string;
  /** For the card's words only, never judged or compared: the name a person reads on it, */
  name?: string;
  /** the surroundings without their fields, when there are any, */
  inside?: string;
  /** and those fields, each with its label. */
  fields?: string;
  /** A hash of what names that item to the page (pictures, fields, addresses). Only compared. */
  facts?: string;
  /** Another control would be described to the owner in the same words. */
  unclear?: boolean;
  /** A fill that ticks a box or chooses an option. */
  toggles?: boolean;
  /** Which element, in which frame and document. */
  key?: string;
  /** The frame the input goes to. */
  frameId?: number;
  /** For a control in a dialog: what the dialog says. Judged like the control's own words. */
  dialog?: string;
  /** The dialog around it was too large to read through. */
  vast?: boolean;
  /** A password, card or code field. */
  sensitive?: boolean;
  /** The frames that lead to a point's target, so input can be sent to the one judged. */
  route?: Hop[];
  /** For a key: the focused element in each frame on the way. */
  focus?: Array<{ frameId: number; key: string }>;
}

/** What the owner approved in this call, so the second press of a double click does not ask again. */
export type Approved = Set<string>;

const identityOf = (t: RiskTarget) => JSON.stringify([t.key, t.role, t.text, t.context ?? '', t.facts ?? '', t.dialog ?? '']);

/** Refused without a question: a question that cannot say what it is about protects nothing. */
function unclear(ctx: Ctx, why: string): ToolError {
  ctx.audit.cls = 3;
  return new ToolError(`Refused: ${why} Nothing was done. Do not try another way; ask the owner to do this themselves.`, 'unclear_target');
}

/**
 * Holds an action whose target looks sensitive until the owner allows it, once. There is no flag or
 * setting an agent can use to skip this. `readTarget` finds the element that will get the input as
 * the page is now; it runs again after the owner answers, and the action goes ahead only on the same
 * element, in the same frame and page, with the same label and the same item around it. A target
 * that cannot be read or told apart is refused.
 */
export async function checkRisk(ctx: Ctx, readTarget: () => Promise<RiskTarget>, what: string, point: { x: number; y: number } | 'focus' = 'focus', approved?: Approved): Promise<RiskTarget> {
  const target = await readTarget();
  if (target.unreadable)
    throw unclear(ctx, 'what would receive this input cannot be checked.');
  const own = classifyRisk(target.text);
  // What could not be read through may say anything, so the owner is asked.
  const risk = own ?? (target.dialog ? classifyDialog(target.dialog) : null)
    ?? (target.vast ? { kind: 'other', verb: 'use a control in a very large dialog', matched: '' } : null);
  const identity = identityOf(target);
  if (!risk || approved?.has(identity))
    return target;
  const label = (target.name || target.text || 'unknown element').slice(0, 80);
  // Held for something the page says about it beyond its name, such as an id: say what that is.
  const marked = own && target.name && !classifyRisk(target.name) ? risk.matched : '';
  ctx.audit.label = label;
  if (target.unclear)
    throw unclear(ctx, `“${label}” looks sensitive and cannot be told apart from another control with the same name.`);
  const tabId = ctx.effect?.tabId ?? ctx.session.currentTabId;
  const surroundings = target.inside ?? target.context;
  const around = surroundings && surroundings !== label ? surroundings.slice(0, 160) : '';
  const urlNow = async () => tabId === undefined ? undefined : (await chrome.tabs.get(tabId).catch(() => undefined))?.url;
  const before = await urlNow();
  await approve(ctx, {
    kind: 'action',
    icon: ({ purchase: 'submit', money: 'card', send: 'send', delete: 'delete' } as const)[risk.kind as 'send'] ?? 'alert',
    title: `Allow ${ctx.session.title} to ${risk.verb}?`,
    what: [`${what[0].toUpperCase()}${what.slice(1)} `, { b: `“${label}”` }, ...(marked ? [' (the page marks it ', { b: `“${marked}”` }, ')'] : []), ...(around ? [' in ', { b: `“${around}”` }] : [])],
    fields: target.fields,
    where: await whereOf(tabId, target.frameId),
    log: risk.verb,
    tabId,
    target: point,
  }, label);
  // The page may have changed while the owner was deciding.
  const again = await readTarget().catch(() => undefined);
  if (!again || identityOf(again) !== identity || await urlNow() !== before)
    throw new ToolError('The page changed while waiting for approval, so nothing was done. Look at the page again.', 'stale_approval');
  approved?.add(identity);
  return again;
}

/**
 * Pasting puts the owner's clipboard, which the agent cannot otherwise see, into the page. It is
 * asked about every time, whatever the field is called, and goes ahead only into the same element.
 */
export async function askPaste(ctx: Ctx, readTarget: () => Promise<RiskTarget & { into?: string }>): Promise<RiskTarget> {
  const target = await readTarget();
  if (target.unreadable)
    throw unclear(ctx, 'where this would be pasted cannot be checked.');
  const identity = identityOf(target);
  const tabId = ctx.effect?.tabId ?? ctx.session.currentTabId;
  const urlNow = async () => tabId === undefined ? undefined : (await chrome.tabs.get(tabId).catch(() => undefined))?.url;
  const before = await urlNow();
  const into = (target.into || 'what has the focus').slice(0, 80);
  ctx.audit.label = 'paste the clipboard';
  await approve(ctx, {
    kind: 'action',
    icon: 'alert',
    title: `Allow ${ctx.session.title} to paste your clipboard?`,
    what: ['Paste what is on your clipboard into ', { b: into }, '. The agent can then read it there.'],
    where: await whereOf(tabId, target.frameId),
    log: 'paste your clipboard',
    tabId,
    target: 'focus',
  }, 'paste the clipboard');
  const again = await readTarget().catch(() => undefined);
  if (!again || identityOf(again) !== identity || await urlNow() !== before)
    throw new ToolError('The page changed while waiting for approval, so nothing was pasted. Look at the page again.', 'stale_approval');
  return again;
}

/** The site an input goes to, naming the frame's too when it is another one. */
async function whereOf(tabId: number | undefined, frameId: number | undefined): Promise<string> {
  const tab = tabId === undefined ? undefined : await chrome.tabs.get(tabId).catch(() => undefined);
  const top = hostnameOf(tab?.url) || 'this page';
  if (tabId === undefined || !frameId)
    return top;
  const all = await frames(tabId);
  // A blank or generated frame has no address of its own: the nearest one above it that has.
  for (let f = all.find(x => x.frameId === frameId); f && f.frameId !== 0; f = all.find(x => x.frameId === f!.parentFrameId)) {
    const inner = hostnameOf(f.url);
    if (inner)
      return inner === top ? top : `${inner} (a frame on ${top})`;
  }
  return top;
}

export async function askUpload(ctx: Ctx, tabId: number, frameUrl: string | undefined, files: Array<{ name: string; folder?: string }>, input: string): Promise<void> {
  const top = hostnameOf((await chrome.tabs.get(tabId)).url) || 'this page';
  const inner = hostnameOf(frameUrl);
  const host = inner && inner !== top ? `${inner} (a frame on ${top})` : top;
  const list = files.map(f => f.folder ? `${f.folder}${f.folder.includes('\\') ? '\\' : '/'}${f.name}` : f.name).join(', ').slice(0, 300);
  ctx.audit.label = files.map(f => f.name).join(', ').slice(0, 80);
  await approve(ctx, { kind: 'upload', icon: 'upload', title: `Let ${ctx.session.title} upload a file?`, what: ['Upload ', { b: list }, ' into ', { b: input }], where: host, log: 'upload a file', tabId }, list);
}

async function approve(ctx: Ctx, ask: Omit<Ask, 'buttons'>, label: string): Promise<void> {
  ctx.audit.cls = 2;
  let answer: string;
  try {
    answer = await askOwner(ctx.session, { ...ask, buttons: [['allow', 'Allow once'], ['deny', 'Deny']] });
  } catch (error: any) {
    ctx.audit.approval = error?.code;
    throw error;
  }
  ctx.audit.approval = answer === 'allow' ? 'allowed' : 'denied';
  if (answer !== 'allow' && ask.tabId !== undefined)
    showDenied(ask.tabId, 'Nothing was done.');
  if (answer !== 'allow')
    throw new ToolError(`The owner did not allow this action ("${label}"). Do not try another way.`, 'action_denied');
}

// ── network-level blocking for agent tabs ──
// declarativeNetRequest session rules with a tabIds condition, so links, redirects and form posts
// in agent tabs are stopped too, not only the navigate tool. The user's own tabs are not affected.
// The priorities mirror blockedBy: more specific rules higher, so an allow rule for
// mail.example.com beats a block rule for example.com.

const RULE_BASE = 1000;
const TRAILING_DOT_PRIORITY = 10_000;
const rulePriority = (pattern: string) => 10 + ruleSpecificity(pattern);

// Updates run one after another: two at once would each try to add the same rule ids.
let rulesQueue: Promise<void> = Promise.resolve();

export function updateBlockRules(tabIds: number[]): Promise<void> {
  const next = rulesQueue.then(() => writeBlockRules(tabIds));
  rulesQueue = next.catch(() => {});
  return next;
}

type DnrRule = chrome.declarativeNetRequest.Rule;
const { RuleActionType, ResourceType } = chrome.declarativeNetRequest;
/** Pages, frames and everything they request: pictures, scripts, fetches, sockets. */
const ALL_TYPES = Object.values(ResourceType);

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const domainOf = (pattern: string) => pattern.replace(/^\*\./, '').replace(/\/.*$/, '');

/** Builds the session rules for the given agent tabs. Exported for tests of the rule shapes only. */
export async function buildBlockRules(tabIds: number[]): Promise<DnrRule[]> {
  const settings = await getSettings();
  const rules: DnrRule[] = [];
  if (!tabIds.length)
    return rules;
  // The request is refused; main.ts then puts the blocked page in the tab. No redirect here: that
  // would make the page reachable, and the extension detectable, from any website.
  const block = (priority: number, condition: Omit<chrome.declarativeNetRequest.RuleCondition, 'tabIds' | 'resourceTypes'>, regexFilter = '^.+$') => {
    rules.push({
      id: 0, priority,
      action: { type: RuleActionType.BLOCK },
      condition: { ...condition, ...(condition.requestDomains ? {} : { regexFilter }), tabIds, resourceTypes: ALL_TYPES },
    });
  };
  const allow = (priority: number, condition: Omit<chrome.declarativeNetRequest.RuleCondition, 'tabIds' | 'resourceTypes'>) => {
    rules.push({ id: 0, priority, action: { type: RuleActionType.ALLOW }, condition: { ...condition, tabIds, resourceTypes: ALL_TYPES } });
  };

  // Your rules, grouped by priority. allow and ask both let the page load (ask is asked by the next tool call).
  const byPriority = new Map<string, { priority: number; action: 'block' | 'allow'; domains: string[] }>();
  for (const rule of settings.siteRules) {
    const action = rule.action === 'block' ? 'block' : 'allow';
    const priority = rulePriority(rule.pattern);
    if (rule.pattern.includes('://')) {
      // A URL prefix. Skip ones RE2 or the filter syntax could misread; blockedBy still checks them.
      const prefix = rule.pattern.replace(/\*$/, '');
      if (!/^[\x21-\x7e]+$/.test(prefix))
        continue;
      const regex = `^${escapeRegex(prefix)}.*$`;
      // The same address written with a user name is the same address.
      if (action === 'block')
        block(priority, {}, regex.replace('://', '://([^/?#]*@)?'));
      else
        allow(priority, { regexFilter: regex });
      continue;
    }
    const key = `${action}:${priority}`;
    const group = byPriority.get(key) ?? { priority, action, domains: [] };
    group.domains.push(domainOf(rule.pattern));
    byPriority.set(key, group);
  }
  for (const group of byPriority.values()) {
    if (group.action === 'block')
      block(group.priority, { requestDomains: group.domains });
    else
      allow(group.priority, { requestDomains: group.domains });
  }

  // A host name ending in a dot ("example.com.") is the same site but slips past domain rules.
  // Real sites never need it, so while there is a block rule agent tabs may not load such addresses.
  if (settings.siteRules.some(r => r.action === 'block'))
    block(TRAILING_DOT_PRIORITY, {}, '^https?://[^/?#]*\\.(:[0-9]+)?([/?#].*)?$');

  rules.forEach((rule, i) => { rule.id = RULE_BASE + i; });
  return rules;
}

async function writeBlockRules(tabIds: number[]): Promise<void> {
  const addRules = await buildBlockRules(tabIds);
  const existing = await chrome.declarativeNetRequest.getSessionRules().catch(() => [] as DnrRule[]);
  const removeRuleIds = existing.map(r => r.id).filter(id => id >= RULE_BASE);
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds, addRules });
  } catch (error) {
    // Chrome rejects the whole update if one rule is bad. Keep the ones by domain, which are always
    // valid; blockedBy still checks every rule on each tool call.
    console.warn('PairTab: cannot update all block rules', error);
    const safe = addRules.filter(r => !!r.condition.requestDomains || r.priority === TRAILING_DOT_PRIORITY);
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds, addRules: safe }).catch(e => {
      console.warn('PairTab: cannot update block rules', e);
    });
  }
}

sessions.blockRulesUpdater = updateBlockRules;
