import { describe, expect, it } from 'vitest';
import {
  decodeEntities,
  normaliseForKey,
  stripCallToAction,
  stripHtml,
  truncateExcerpt,
} from '../../src/ingest/stages/text.ts';

describe('stripHtml', () => {
  it('removes tags, scripts and collapses whitespace', () => {
    expect(
      stripHtml(
        '<p>Ancient <a href="x">cross</a></p>\n<script>evil()</script><p>near   the pool</p>',
      ),
    ).toBe('Ancient cross near the pool');
  });
  it('decodes entities', () => {
    expect(decodeEntities('Fish &amp; chips &#8211; &#x2014; &quot;ok&quot; &unknown;')).toBe(
      'Fish & chips – — "ok" &unknown;',
    );
  });
  it('handles empty input', () => {
    expect(stripHtml(null)).toBe('');
    expect(stripHtml(undefined)).toBe('');
  });
});

describe('truncateExcerpt', () => {
  it('leaves short text alone', () => {
    expect(truncateExcerpt('Short text.', 300)).toBe('Short text.');
  });
  it('prefers a sentence boundary', () => {
    const text =
      'First sentence is here and is long enough. Second sentence goes on and on and on.';
    expect(truncateExcerpt(text, 60)).toBe('First sentence is here and is long enough.');
  });
  it('falls back to a word boundary with an ellipsis', () => {
    const out = truncateExcerpt('word '.repeat(100), 50);
    expect(out.length).toBeLessThanOrEqual(51);
    expect(out.endsWith('…')).toBe(true);
    expect(out).not.toMatch(/\s…$/);
  });
});

describe('normaliseForKey', () => {
  it('strips diacritics, case and punctuation', () => {
    expect(normaliseForKey('  Rêverie — Peinture, sur Porcelaine! ')).toBe(
      'reverie peinture sur porcelaine',
    );
  });
});

describe('stripCallToAction', () => {
  it.each([
    [
      'Low-paid labour fuels the driverless future - by Aeon Video Watch on Aeon',
      'Low-paid labour fuels the driverless future',
    ],
    ['A long essay about bees. Read more…', 'A long essay about bees.'],
    ['A podcast about maps. Listen on Apple Podcasts', 'A podcast about maps.'],
    ['How to read on a train', 'How to read on a train'],
    ['Watch on Aeon', ''],
  ])('%s', (input, expected) => {
    expect(stripCallToAction(input)).toBe(expected);
  });
});
