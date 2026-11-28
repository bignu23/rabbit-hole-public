import { describe, expect, it } from 'vitest';
import {
  canonicalUrl,
  isHttpUrl,
  stripTracking,
  titleKey,
  urlHash,
} from '../../src/ingest/stages/url.ts';

describe('canonicalUrl', () => {
  it('normalises host, fragment, tracking params, query order and trailing slash', () => {
    expect(canonicalUrl('https://WWW.Example.com:443/a/b/?utm_source=x&b=2&a=1#frag')).toBe(
      'https://example.com/a/b?a=1&b=2',
    );
  });
  it('keeps the root slash', () => {
    expect(canonicalUrl('https://example.com/')).toBe('https://example.com/');
  });
});

describe('urlHash', () => {
  it('treats http and https variants as the same page', () => {
    expect(urlHash(canonicalUrl('http://example.com/page'))).toBe(
      urlHash(canonicalUrl('https://www.example.com/page/')),
    );
  });
  it('differs for different pages', () => {
    expect(urlHash('https://example.com/a')).not.toBe(urlHash('https://example.com/b'));
  });
});

describe('isHttpUrl / stripTracking', () => {
  it('accepts only http(s)', () => {
    expect(isHttpUrl('https://x.org')).toBe(true);
    expect(isHttpUrl('javascript:alert(1)')).toBe(false);
    expect(isHttpUrl('not a url')).toBe(false);
    expect(isHttpUrl(null)).toBe(false);
  });
  it('removes utm parameters from media URLs', () => {
    expect(stripTracking('https://upload.wikimedia.org/a.jpg?utm_source=c&utm_campaign=i')).toBe(
      'https://upload.wikimedia.org/a.jpg',
    );
  });
});

describe('titleKey', () => {
  it('ignores case, punctuation and diacritics; includes creator and year', () => {
    expect(titleKey('Le Jockey!', 'Henri de Toulouse-Lautrec', '1899-01-01')).toBe(
      titleKey('le jockey', 'henri de toulouse lautrec', '1899'),
    );
    expect(titleKey('Le Jockey', 'X', '1899')).not.toBe(titleKey('Le Jockey', 'X', '1900'));
  });
});
