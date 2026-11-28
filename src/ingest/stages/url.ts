import { createHash } from 'node:crypto';
import { normaliseForKey } from './text.ts';

const TRACKING_PARAMS =
  /^(utm_\w+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|ref|ref_src|igshid|_hsenc|_hsmi)$/i;

export function isHttpUrl(value: string | null | undefined): boolean {
  if (!value) return false;
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Canonical form used for display and deduplication: lowercase host, no default port,
 * no fragment, no tracking parameters, sorted query, no trailing slash (except root).
 */
export function canonicalUrl(value: string): string {
  const u = new URL(value);
  u.hash = '';
  u.hostname = u.hostname.toLowerCase().replace(/^www\./, '');
  if (
    (u.protocol === 'https:' && u.port === '443') ||
    (u.protocol === 'http:' && u.port === '80')
  ) {
    u.port = '';
  }
  const params = [...u.searchParams.entries()]
    .filter(([k]) => !TRACKING_PARAMS.test(k))
    .sort(([a], [b]) => a.localeCompare(b));
  u.search = '';
  for (const [k, v] of params) u.searchParams.append(k, v);
  if (u.pathname.length > 1) u.pathname = u.pathname.replace(/\/+$/, '');
  return u.toString();
}

/** Remove tracking parameters only (for media URLs we pass through to the browser). */
export function stripTracking(value: string): string {
  try {
    const u = new URL(value);
    for (const k of [...u.searchParams.keys()])
      if (TRACKING_PARAMS.test(k)) u.searchParams.delete(k);
    return u.toString();
  } catch {
    return value;
  }
}

/** Hash ignoring scheme, so http/https variants of the same page collide. */
export function urlHash(canonical: string): string {
  const withoutScheme = canonical.replace(/^https?:\/\//, '');
  return createHash('sha256').update(withoutScheme).digest('hex').slice(0, 32);
}

/** Near-duplicate key: normalised title + creator + start year. */
export function titleKey(
  title: string,
  creator: string | null | undefined,
  year: string | null,
): string {
  return [normaliseForKey(title), normaliseForKey(creator), year?.slice(0, 4) ?? ''].join('|');
}
