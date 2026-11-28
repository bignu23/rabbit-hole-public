import { scoreCandidate, DEFAULT_RULES } from '../../src/feed/select.ts';
import { expect, it } from 'vitest';
import { currentEventsMultiplier } from '../../src/feed/current-events.ts';
const now = new Date('2026-11-11T00:00:00Z');
const base = {
  title: 'The presidential election',
  excerpt: null,
  format: 'article',
  date_start: '2026-11-01',
};
it('down-weights recent political material without excluding it', () => {
  expect(currentEventsMultiplier(base, now)).toBe(0.5);
  expect(currentEventsMultiplier({ ...base, title: 'Breaking news: a new discovery' }, now)).toBe(
    0.5,
  );
});
it.each([
  { date_start: '1930' },
  { date_start: '2024' },
  { date_start: null },
  { date_start: '2027' },
  { title: 'Political posters from 1930' },
  { title: 'A history of elections' },
  { format: 'image' },
  { title: 'The birds of Kerala' },
])('preserves historical, unknown, non-editorial and unrelated items: %j', (change) => {
  expect(currentEventsMultiplier({ ...base, ...change }, now)).toBe(1);
});
it('penalty expires as the material ages', () => {
  expect(currentEventsMultiplier(base, new Date('2028-01-01'))).toBe(1);
});

it('uses news domains with exact host boundaries and original dates', () => {
  expect(
    currentEventsMultiplier(
      { ...base, title: 'A developing story', url: 'https://www.bbc.com/story' },
      now,
    ),
  ).toBe(0.5);
  expect(
    currentEventsMultiplier(
      { ...base, title: 'A developing story', url: 'https://bbc.com.evil.test/story' },
      now,
    ),
  ).toBe(1);
  expect(
    currentEventsMultiplier({ ...base, date_start: '1930', url: 'https://www.bbc.com/story' }, now),
  ).toBe(1);
});

it('reduces the selector score without changing diversity rules', () => {
  const c = {
    id: 1,
    sourceId: 's',
    format: 'article',
    era: '2020+',
    region: 'unknown',
    subject: 'unknown',
    creator: null,
    quality: 3,
    timesServed: 0,
  };
  const normal = scoreCandidate(c, [], DEFAULT_RULES, 0.5);
  expect(scoreCandidate({ ...c, rankingMultiplier: 0.5 }, [], DEFAULT_RULES, 0.5)).toBe(
    normal * 0.5,
  );
});
