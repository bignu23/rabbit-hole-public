export interface LicenceDecision {
  code: string | null;
  allowThumbnail: boolean;
  allowEmbed: boolean;
}

/**
 * Normalise a source's licence label and decide what we may show.
 * Thumbnails are shown only when the licence is recognised as open (public domain or
 * Creative Commons / GFDL). Non-commercial (NC) licences are permitted while Rabbit Hole is
 * non-commercial — see approved decision D10 in docs/PLAN.md. Unknown → text card only.
 */
export function decideLicence(
  label: string | null | undefined,
  url?: string | null,
): LicenceDecision {
  const raw = `${label ?? ''} ${url ?? ''}`.toLowerCase();
  let code: string | null = null;

  if (/\bcc0\b|publicdomain\/zero/.test(raw)) code = 'CC0';
  else if (/public domain|^\s*pd\b|\bpd-|publicdomain\/mark|\bpdm\b/.test(raw)) code = 'PD';
  else {
    const cc = raw.match(/\bcc[ -]?(by(?:[ -](?:nc|sa|nd))*)(?:[ -](\d\.\d))?/);
    const ccUrl = raw.match(/creativecommons\.org\/licenses\/([a-z-]+)\/(\d\.\d)/);
    if (cc) {
      code = `CC ${cc[1]!.replace(/[ ]/g, '-').toUpperCase()}${cc[2] ? ' ' + cc[2] : ''}`;
    } else if (ccUrl) {
      code = `CC ${ccUrl[1]!.toUpperCase()} ${ccUrl[2]}`;
    } else if (/\bgfdl\b|gnu free documentation/.test(raw)) code = 'GFDL';
    else if (/\bart libre\b|\bfree art\b/.test(raw)) code = 'FAL';
    else if (/^\s*attribution\b/.test(raw)) code = 'Attribution';
  }

  const open = code !== null;
  return { code, allowThumbnail: open, allowEmbed: false };
}

/**
 * D11: YouTube API clients may show the thumbnails the API returns, alongside a link to the
 * video. Only YouTube's own image host qualifies; the video's licence is unchanged.
 */
export function youtubeThumbnail(adapter: string, thumbUrl: string | null): boolean {
  if (adapter !== 'youtube' || !thumbUrl) return false;
  try {
    return new URL(thumbUrl).hostname === 'i.ytimg.com';
  } catch {
    return false;
  }
}

/** D12: source-owned IA previews, without changing the underlying work's licence. */
export function archivePreview(context: {
  adapter: string;
  format: string;
  externalId: string;
  url: string;
}): string | null {
  if (
    context.adapter !== 'internet-archive' ||
    !['document', 'video', 'audio'].includes(context.format)
  )
    return null;
  const canonical = `https://archive.org/details/${encodeURIComponent(context.externalId)}`;
  if (context.url !== canonical) return null;
  return `https://archive.org/services/img/${encodeURIComponent(context.externalId)}`;
}
