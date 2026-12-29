import type { Content, ToolResult } from '../../../src/shared/protocol';

/** An error whose message is meant for the agent, so it says what to do next. */
export class ToolError extends Error {
  constructor(message: string, readonly code = 'tool_error') {
    super(message);
  }
}

export const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new ToolError(message, 'timeout')), ms); }),
  ]);
}

export function text(t: string, structured?: unknown): ToolResult {
  return { content: [{ type: 'text', text: t }], structured };
}

export function result(content: Content[], structured?: unknown): ToolResult {
  return { content, structured };
}

export function errorResult(error: unknown): ToolResult {
  const message = error instanceof Error ? error.message : String(error);
  return { content: [{ type: 'text', text: `Error: ${message}` }], isError: true };
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk)
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk) as unknown as number[]);
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++)
    bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export async function blobToBase64(blob: Blob): Promise<string> {
  return bytesToBase64(new Uint8Array(await blob.arrayBuffer()));
}

export function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

/** Cut text at a line boundary and say how much was left out. */
export function capLines(output: string, maxChars: number, hint: string): string {
  if (output.length <= maxChars)
    return output;
  let cut = output.lastIndexOf('\n', maxChars);
  if (cut < maxChars * 0.5)
    cut = maxChars;
  return `${output.slice(0, cut)}\n\n[Output truncated at ${cut} of ${output.length} characters. ${hint}]`;
}

export function hostnameOf(url: string | undefined): string {
  try {
    // "www.example.com." is the same site as "www.example.com"; drop the trailing dot so site
    // site rules still match.
    return new URL(url ?? '').hostname.replace(/\.+$/, '');
  } catch {
    return '';
  }
}

/**
 * Pages agents may not open or control: everything that is not an ordinary web page. Decided from
 * the parsed address, so "chrome-extension:id/page" counts the same as "chrome-extension://id/page".
 */
/** The blank page of a tab the owner just opened (Cmd+T), loaded or still loading. */
export function isNewTabPage(tab: { url?: string; pendingUrl?: string }): boolean {
  return /^[a-z]+:\/\/(newtab|new-tab-page)(\/|$)/.test(tab.pendingUrl || tab.url || '');
}

export function isRestrictedUrl(url: string | undefined): boolean {
  if (!url)
    return false;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return true;
  }
  // about:blank and about:srcdoc are ordinary empty pages; other about: pages are browser pages.
  if (u.protocol === 'about:')
    return !/^(blank|srcdoc)$/.test(u.pathname);
  if (u.protocol !== 'http:' && u.protocol !== 'https:')
    return true;
  const host = u.hostname.replace(/\.+$/, '');
  return host === 'chromewebstore.google.com' || (host === 'chrome.google.com' && u.pathname.startsWith('/webstore'));
}

const SECRET_PARAM = /^(.*token.*|.*secret.*|.*passw.*|pwd|key|api[-_]?key|apikey|access[-_]?key|auth.*|sig|signature|session.*|sid|code|otp|credential.*|jwt|bearer|x-amz-.*|client_secret|refresh_token)$/i;

/** Hides sign-in codes, tokens and passwords carried in an address. Relative addresses stay relative. */
export function redactUrl(raw: string): string {
  const absolute = /^[a-z][a-z0-9+.-]*:/i.test(raw);
  try {
    const u = new URL(raw, 'http://relative.invalid');
    let changed = false;
    if (u.username || u.password) {
      u.username = 'REDACTED';
      u.password = '';
      changed = true;
    }
    for (const key of Array.from(u.searchParams.keys())) {
      if (SECRET_PARAM.test(key)) {
        u.searchParams.set(key, 'REDACTED');
        changed = true;
      }
    }
    // Implicit sign-in flows put them after the "#".
    if (u.hash.slice(1).split(/[&?#/]/).some(part => part.includes('=') && SECRET_PARAM.test(part.split('=')[0]))) {
      u.hash = '#REDACTED';
      changed = true;
    }
    if (!changed)
      return raw;
    return absolute ? u.toString() : u.toString().replace('http://relative.invalid', '');
  } catch {
    return raw.length > 300 ? raw.slice(0, 300) + '…' : raw;
  }
}

/** Redacts every address inside a piece of page output, including a title that is just the address. */
export function redactText(text: string): string {
  return text
    .replace(/href="([^"]*)"/g, (_, href: string) => `href="${redactUrl(href)}"`)
    .replace(/https?:\/\/[^\s"<>]+/g, url => redactUrl(url))
    // Chrome shows an untitled page's address without its scheme as the title.
    .replace(/(^|[\s"])((?:[\w-]+\.)*[\w-]+(?::\d+)?\/[^\s"<>]*[?#][^\s"<>]*)/g, (_, lead: string, url: string) => lead + redactUrl(`http://${url}`).slice(7));
}

export function newId(prefix: string): string {
  return `${prefix}${Math.random().toString(36).slice(2, 10)}`;
}
