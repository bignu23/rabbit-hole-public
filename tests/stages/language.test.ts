import { describe, expect, it } from 'vitest';
import { normaliseLanguage } from '../../src/ingest/stages/language.ts';

describe('normaliseLanguage', () => {
  it.each([
    ['English', 'en'],
    ['eng', 'en'],
    ['en-US', 'en'],
    ['en', 'en'],
    ['Hindi', 'hi'],
    ['hin', 'hi'],
    ['ben', 'bn'],
    ['per', 'fa'],
    ['German', 'de'],
    ['ta-IN', 'ta'],
    ['Hakka', 'hakka'],
    ['English; French', 'en'],
    ['und', null],
    ['', null],
    [null, null],
  ])('%s → %s', (input, expected) => {
    expect(normaliseLanguage(input)).toBe(expected);
  });
});
