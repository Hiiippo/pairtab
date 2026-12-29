// The owner's own site rules. The list is empty by default: there is no built-in block list.
// A domain pattern matches itself and its subdomains.

export function matchesDomain(host: string, domain: string): boolean {
  const d = domain.toLowerCase().replace(/^\*\./, '').replace(/^\./, '');
  return host === d || host.endsWith('.' + d);
}

/** Simple site patterns: "example.com" (and subdomains), "*.example.com", or a full URL prefix. */
export function matchesPattern(url: string, host: string, pattern: string): boolean {
  const p = pattern.trim().toLowerCase();
  if (!p)
    return false;
  if (p.includes('://'))
    return url.toLowerCase().startsWith(p.replace(/\*$/, ''));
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
export function siteRuleFor<R extends { pattern: string }>(url: string, host: string, rules: R[]): R | undefined {
  let best: R | undefined;
  let bestScore = -1;
  for (const rule of rules) {
    if (!matchesPattern(url, host, rule.pattern))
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
