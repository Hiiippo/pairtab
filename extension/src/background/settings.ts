// User settings, kept in chrome.storage.local and edited in the side panel.

import { normalizeSitePattern } from './siterules';

export type SitePolicy = 'allow' | 'ask';
/** Local pages, and development sites the owner listed (exact host, or *.host). */
export function isDevHost(host: string, devSites: string[]): boolean {
  if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host.endsWith('.localhost'))
    return true;
  return devSites.some(s => s.startsWith('*.') ? host.endsWith(s.slice(1)) : host === s);
}
export type SiteAction = 'allow' | 'ask' | 'block';

export interface SiteRule { pattern: string; action: SiteAction }

/** The stored format. Versions 1 and 2 had a built-in block list; version 3 has only your own rules. */
export const SETTINGS_VERSION = 3;

export interface Settings {
  version: number;
  browserName: string;
  /** Where a session's first tab goes. */
  placement: 'window' | 'tab';
  /** Focus new agent windows. Off by default so agents do not steal focus. */
  focusNewWindows: boolean;
  screenshot: { maxLongEdge: number; maxPixels: number; format: 'jpeg' | 'png'; quality: number };
  indicator: boolean;
  /** Default for sites without a rule: ask in the browser the first time per session, or act freely. */
  sitePolicy: SitePolicy;
  /** Your own rules, none by default. When several match, the most specific wins. */
  siteRules: SiteRule[];
  /** Hosts where page JavaScript may run, besides localhost. */
  devSites: string[];
  allowJavascript: boolean;
  closeTabsOnSessionEnd: boolean;
  /** Seconds to wait for a browser confirmation before refusing. */
  confirmTimeout: number;
  /** An agent idle this long loses its debugger; idle longer, it loses its tabs. */
  idleDetachSeconds: number;
  idleReleaseSeconds: number;
}

export const DEFAULT_SETTINGS: Settings = {
  version: SETTINGS_VERSION,
  browserName: '',
  placement: 'tab',
  focusNewWindows: false,
  screenshot: { maxLongEdge: 1568, maxPixels: 1_150_000, format: 'jpeg', quality: 80 },
  indicator: true,
  sitePolicy: 'ask',
  siteRules: [],
  devSites: [],
  allowJavascript: true,
  closeTabsOnSessionEnd: false,
  confirmTimeout: 120,
  idleDetachSeconds: 180,
  idleReleaseSeconds: 1800,
};

let cached: Settings | undefined;

export async function getSettings(): Promise<Settings> {
  return cached ?? await migrateStoredSettings();
}

export async function saveSettings(patch: Partial<Settings>): Promise<Settings> {
  const next = normalizeSettings({ ...(await getSettings()), ...patch });
  cached = next;
  await chrome.storage.local.set({ settings: next });
  return next;
}

/** Reads the stored settings, and writes them back in the current format if they were saved by an older version. */
export async function migrateStoredSettings(): Promise<Settings> {
  const { settings: stored } = await chrome.storage.local.get('settings') as { settings?: Record<string, unknown> };
  const next = normalizeSettings(stored);
  cached = next;
  if (stored && stored.version !== SETTINGS_VERSION)
    await chrome.storage.local.set({ settings: next });
  return next;
}

/**
 * Fills in defaults and brings settings from any earlier version up to date. Used on every read, so
 * settings saved by an older version always load:
 * - version 1 kept blocked sites in a separate customBlocked list; they become "block" site rules;
 * - site rules are cleaned up (lower case, no "*." or "https://"), and one rule per site is kept (the last);
 * - the built-in category list of versions 1 and 2 is gone; its settings are dropped.
 */
export function normalizeSettings(stored: Record<string, unknown> | Partial<Settings> | undefined): Settings {
  const raw = (stored ?? {}) as Record<string, any>;
  const { customBlocked, riskyActions, blockedCategories, unblockedSites, ...rest } = raw;
  const rules = new Map<string, SiteRule>();
  const addRule = (pattern: unknown, action: unknown): void => {
    const p = typeof pattern === 'string' ? normalizeSitePattern(pattern) : null;
    const a = String(action).toLowerCase();
    if (!p || (a !== 'allow' && a !== 'ask' && a !== 'block'))
      return;
    rules.delete(p);
    rules.set(p, { pattern: p, action: a });
  };
  for (const pattern of Array.isArray(customBlocked) ? customBlocked : [])
    addRule(pattern, 'block');
  for (const rule of Array.isArray(raw.siteRules) ? raw.siteRules : [])
    addRule(rule?.pattern, rule?.action);
  return {
    ...DEFAULT_SETTINGS,
    ...rest,
    version: SETTINGS_VERSION,
    screenshot: { ...DEFAULT_SETTINGS.screenshot, ...raw.screenshot },
    siteRules: [...rules.values()],
    devSites: (Array.isArray(raw.devSites) ? raw.devSites : []).map(s => String(s).trim().toLowerCase()).filter(s => /^(\*\.)?[a-z0-9.-]+$/.test(s) && s !== '*.'),
  };
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.settings)
    cached = normalizeSettings(changes.settings.newValue as Record<string, unknown> | undefined);
});

/** A random id for this browser profile, so agents can tell browsers apart. */
export async function getDeviceId(): Promise<string> {
  const { deviceId } = await chrome.storage.local.get('deviceId');
  if (typeof deviceId === 'string')
    return deviceId;
  const id = crypto.randomUUID();
  await chrome.storage.local.set({ deviceId: id });
  return id;
}
