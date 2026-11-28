import { describe, expect, it } from 'vitest';
import { eraBucket, parseDate } from '../../src/ingest/stages/dates.ts';

const NOW = new Date('2026-11-11T00:00:00Z');
const p = (s: string | null) => parseDate(s, NOW);

describe('parseDate', () => {
  it.each([
    ['1890', '1890', null, 'year', '1890'],
    ['c. 1890', '1890', null, 'year', 'c. 1890'],
    ['circa 1956date QS:P,+1956-00-00T00:00:00', '1956', null, 'year', 'c. 1956'],
    ['1897date QS:P571,+1897-00-00T00:00:00Z/9', '1897', null, 'year', '1897'],
    ['1890s', '1890', '1899', 'decade', '1890s'],
    ['between 1890 and 1900', '1890', '1900', 'range', '1890–1900'],
    ['1818-1819', '1818', '1819', 'range', '1818–1819'],
    ['19th century', '1800', '1899', 'century', '19th century'],
    ['18th-century', '1700', '1799', 'century', '18th century'],
    ['1900-05-14', '1900-05-14', null, 'day', '14 May 1900'],
    ['2008-09-29 14:22:01', '2008-09-29', null, 'day', '29 Sep 2008'],
    ['29 September 2008 (created)', '2008-09-29', null, 'day', '29 Sep 2008'],
    ['Taken on 20 June 2013, 22:47:56', '2013-06-20', null, 'day', '20 Jun 2013'],
    ['September 29, 2008', '2008-09-29', null, 'day', '29 Sep 2008'],
    ['May 1910', '1910-05', null, 'month', 'May 1910'],
    ['<span>1903-12-17</span>', '1903-12-17', null, 'day', '17 Dec 1903'],
  ])('%s', (input, start, end, precision, display) => {
    const d = p(input);
    expect(d.start).toBe(start);
    expect(d.end).toBe(end);
    expect(d.precision).toBe(precision);
    expect(d.display).toBe(display);
  });

  it.each([null, '', 'unknown', 'Unknown date', 'n.d.', 'sometime', '3000', '0042'])(
    'returns unknown for %s',
    (input) => {
      expect(p(input).precision).toBe('unknown');
      expect(p(input).era).toBe('unknown');
    },
  );

  it('rejects future years beyond next year', () => {
    expect(p('2031').precision).toBe('unknown');
  });

  it('assigns era buckets from the start year', () => {
    expect(p('1650').era).toBe('pre-1800');
    expect(p('1890s').era).toBe('1800-1899');
    expect(p('1903').era).toBe('1900-1949');
    expect(p('1975').era).toBe('1950-1999');
    expect(p('2008').era).toBe('2000-2019');
    expect(p('2024').era).toBe('2020+');
    expect(eraBucket(null)).toBe('unknown');
  });
});
