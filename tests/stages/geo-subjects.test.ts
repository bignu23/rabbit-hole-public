import { describe, expect, it } from 'vitest';
import { detectRegion } from '../../src/ingest/stages/geo.ts';
import { detectSubjectBucket } from '../../src/ingest/stages/subjects.ts';

describe('detectRegion', () => {
  it.each([
    [{ title: 'Theyyam of Kerala 3' }, 'south-asia'],
    [{ title: 'Loxodonta africana (Serengeti, 2009)' }, 'sub-saharan-africa'],
    [
      { title: 'Széchenyi Chain Bridge in Budapest at night', subjects: ['Bridges in Hungary'] },
      'europe',
    ],
    [{ title: 'Lies Noor (c. 1956)', subjects: ['Films of Indonesia'] }, 'southeast-asia'],
    [{ title: 'Portrait', subjects: ['American Indian portraits'] }, 'north-america'],
    [{ title: 'A plate of fine china' }, 'unknown'],
    [{ title: 'Roast turkey' }, 'unknown'],
    [{ title: 'Untitled' }, 'unknown'],
    // Gaps found in the first 50-item evaluation (2026-11-11).
    [{ title: 'Volgograd Tatra T3 Tram No 3026' }, 'europe'],
    [{ title: 'Blaze away', subjects: ['Two-Step', 'UK'] }, 'europe'],
    [{ title: "Anse Source d'Argent - La Digue - Seychelles - 03" }, 'sub-saharan-africa'],
    [{ title: 'Niue oli 2019309 lrg' }, 'oceania'],
    [
      { title: 'A skeleton dressed as a peasant woman', subjects: ['Lithographs', 'Boston'] },
      'north-america',
    ],
    [{ title: 'Paramaribo, Surinam: the room of a natural historian' }, 'latin-america'],
    [{ title: 'Ho Chi Minh City at night' }, 'southeast-asia'],
    [{ title: 'Street map', subjects: ['British Columbia'] }, 'north-america'],
    // Ambiguous names stay out of the gazetteer.
    [{ title: "Lord Melbourne reads Sir John Campbell's letter" }, 'unknown'],
    [{ title: 'Florence Nightingale with her lamp' }, 'unknown'],
  ])('%j → %s', (fields, region) => {
    expect(detectRegion(fields)).toBe(region);
  });

  it('weights the title above subjects and returns unknown on a tie', () => {
    expect(detectRegion({ title: 'Kyoto', subjects: ['Paris'] })).toBe('east-asia');
    expect(detectRegion({ title: 'x', subjects: ['Kyoto', 'Paris'] })).toBe('unknown');
  });
});

describe('detectSubjectBucket', () => {
  it.each([
    [{ title: 'Bronze-winged jacana', subjects: ['Birds of India'] }, 'nature'],
    [{ title: 'Thira festival of andalurkkavu', subjects: ['Theyyam'] }, 'folklore-religion'],
    [{ title: 'First flight', excerpt: 'The first powered aircraft flight' }, 'transport'],
    [{ title: 'Map of the Indian Ocean', subjects: ['Old maps'] }, 'maps-places'],
    [{ title: 'Xyzzy' }, 'unknown'],
  ])('%j → %s', (fields, bucket) => {
    expect(detectSubjectBucket(fields)).toBe(bucket);
  });
});
