// The owner's own site rules. The list is empty by default: there is no built-in block list.
// A domain pattern matches itself and its subdomains.

export function matchesDomain(host: string, domain: string): boolean {
  const d = domain.toLowerCase().replace(/^\*\./, '').replace(/^\./, '');
  return host === d || host.endsWith('.' + d);
}

/**
 * An address as written, and as a server would read it: no user name or fragment, and for the second
 * form the codes spelled out and the path walked.
 */
function forms(url: string): string[] {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return [url.toLowerCase()];
  }
  const origin = `${u.protocol}//${u.hostname.replace(/\.+$/, '')}${u.port ? `:${u.port}` : ''}`;
  const spelled = (s: string): string => {
    for (let i = 0; i < 3; i++) {
      const next = s.replace(/(%[0-9a-f]{2})+/gi, run => {
        try {
          return decodeURIComponent(run);
        } catch {
          return run;
        }
      });
      if (next === s)
        break;
      s = next;
    }
    return s;
  };
  const walked: string[] = [];
  const parts = spelled(u.pathname).replace(/\\/g, '/').split('/');
  for (const [i, part] of parts.entries()) {
    if (part === '..')
      walked.pop();
    else if (part !== '.' && (part || i === parts.length - 1))
      walked.push(part);
  }
  return [`${origin}${u.pathname}${u.search}`, `${origin}/${walked.join('/')}${spelled(u.search)}`].map(s => s.toLowerCase());
}

/**
 * Simple site patterns: "example.com" (and subdomains), "*.example.com", or a full URL prefix. A
 * prefix matches any way of writing an address under it; with `every`, only if all of them do.
 */
export function matchesPattern(url: string, host: string, pattern: string, every = false): boolean {
  const p = pattern.trim().toLowerCase();
  if (!p)
    return false;
  if (p.includes('://')) {
    const prefixes = forms(p.replace(/\*$/, ''));
    const under = (form: string) => prefixes.some(prefix => form.startsWith(prefix));
    return every ? forms(url).every(under) : forms(url).some(under);
  }
  return matchesDomain(host, p.replace(/\/.*$/, ''));
}

/**
 * How specific a site rule is. When several rules match a page, the most specific one wins:
 * a URL prefix beats any domain, and a longer domain beats a shorter one (mail.example.com beats example.com).
 */
export function ruleSpecificity(pattern: string): number {
  const p = pattern.trim().toLowerCase();
  if (p.includes('://'))
    return 100 + Math.min(p.length, 800);
  return p.replace(/^\*\./, '').replace(/\/.*$/, '').split('.').filter(Boolean).length;
}

/** The site rule that decides a URL: the most specific match, or the later one of two equal matches. */
export function siteRuleFor<R extends { pattern: string; action?: string }>(url: string, host: string, rules: R[]): R | undefined {
  let best: R | undefined;
  let bestScore = -1;
  for (const rule of rules) {
    // A block or ask rule holds for every spelling of an address; an allow rule only where no spelling leaves it.
    if (!matchesPattern(url, host, rule.pattern, rule.action === 'allow'))
      continue;
    const score = ruleSpecificity(rule.pattern);
    if (score >= bestScore) {
      best = rule;
      bestScore = score;
    }
  }
  return best;
}

/**
 * Cleans up a site typed by the user: "Example.com", "*.example.com" and "https://example.com/" become
 * "example.com"; a URL with a path stays a URL prefix. Returns null when it is not a site.
 */
export function normalizeSitePattern(input: string): string | null {
  let p = input.trim().toLowerCase();
  if (!p)
    return null;
  if (/^https?:\/\//.test(p)) {
    let url: URL;
    try {
      url = new URL(p.replace(/\*$/, ''));
    } catch {
      return null;
    }
    if (!url.hostname)
      return null;
    if ((url.pathname === '/' || url.pathname === '') && !url.search && !url.hash)
      return url.hostname.replace(/\.$/, '');
    return `${url.protocol}//${url.host}${url.pathname}${url.search}`;
  }
  if (p.includes('://'))
    return null;
  p = p.replace(/^\*\./, '').replace(/^\./, '').replace(/[/?#].*$/, '').replace(/:\d+$/, '').replace(/\.$/, '');
  if (!p || !/^[a-z0-9\u00a1-\uffff-]+(\.[a-z0-9\u00a1-\uffff-]+)*$/.test(p))
    return null;
  try {
    return new URL(`http://${p}/`).hostname;
  } catch {
    return null;
  }
}
