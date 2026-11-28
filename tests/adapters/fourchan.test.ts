import { describe, expect, it } from 'vitest';
import {
  fourchan,
  isGeneralThread,
  postText,
  threadTitle,
  threadUrl,
} from '../../src/adapters/fourchan.ts';
import { screenSafety } from '../../src/ingest/stages/safety.ts';
import { isRejection, type ItemDraft } from '../../src/ingest/types.ts';
import { SOURCE_DEFINITIONS } from '../../src/sources/definitions.ts';
import { ctxBase, fixtureJson, json, routedHttp, seededRandom } from '../helpers.ts';

const board = { board: 'p', title: 'Photography' };
const config = { boards: [board], minReplies: 30, minOpChars: 60 };
const ctx = { config, source: {} as any };
// Synthetic opening posts in the 4chan API shape.
const ops = fixtureJson<any[]>('4chan/ops-p.json');
const op = (no: number) => ops.find((o) => o.no === no);

describe('4chan normalise (synthetic opening posts)', () => {
  it('turns a finished thread into a text-only discussion card linking to 4chan', () => {
    const d = fourchan.normalise({ board, op: op(101) }, ctx) as ItemDraft;
    expect(isRejection(d)).toBe(false);
    expect(d).toMatchObject({
      externalId: 'p/101',
      url: 'https://boards.4chan.org/p/thread/101',
      format: 'discussion',
      title: 'Learning to photograph winter light',
      creator: '4chan /p/ · Photography',
      communityContext: { community: '4chan /p/', comments: 73 },
    });
    expect(d.thumbUrl).toBeUndefined();
    expect(d.excerpt).toMatch(/^I am practising photography/);
    expect(d.dateText).toBe(new Date(op(101).time * 1000).toISOString());
  });

  it.each([
    [102, 'below_min_replies'],
    [103, 'general_thread'],
    [104, 'short_post'],
  ])('rejects thread %i as %s', (no, reason) => {
    expect(fourchan.normalise({ board, op: op(no) }, ctx)).toMatchObject({
      rejected: true,
      reasonCode: reason,
      externalId: `p/${no}`,
    });
  });

  it('rejects stickies and malformed posts', () => {
    expect(fourchan.normalise({ board, op: { ...op(101), sticky: 1 } }, ctx)).toMatchObject({
      reasonCode: 'sticky_thread',
    });
    expect(fourchan.normalise({ board, op: { no: 'x' } }, ctx)).toMatchObject({
      reasonCode: 'invalid_payload',
    });
  });
});

describe('4chan helpers', () => {
  it('strips reply links and markup from posts', () => {
    expect(
      postText(
        'Previously: <a href="/p/thread/1#p1" class="quotelink">&gt;&gt;4524132</a><br><span class="quote">&gt;be me</span> st<wbr>ill here',
      ),
    ).toBe('Previously: >be me still here');
  });

  it('titles a subject-less thread with its first sentence, or a cut opening', () => {
    expect(threadTitle('', 'Why did lighthouses use Fresnel lenses? I never understood it.')).toBe(
      'Why did lighthouses use Fresnel lenses?',
    );
    expect(threadTitle('', 'word '.repeat(40)).length).toBeLessThanOrEqual(100);
    expect(threadTitle('Subject', 'Body.')).toBe('Subject');
  });

  it.each([
    ['/gg/ - Gear General', '', true],
    ['/rpt/ Recent Photos Thread', '', true],
    ['/metal/', '', true],
    ['Sci-fi thread #412', '', true],
    ['Photo thread', 'Former thread: >>123', true],
    ['', 'Paintings edition. FAQ: see the pastebin', true],
    ['Photography Forums Suck', 'Is /p/ really the last bastion?', false],
    ['Lighthouses', 'Why Fresnel lenses?', false],
  ])('general thread: %j / %j → %s', (subject, text, expected) => {
    expect(isGeneralThread(subject, text)).toBe(expected);
  });

  it('builds thread URLs on boards.4chan.org', () => {
    expect(threadUrl('his', 18754235)).toBe('https://boards.4chan.org/his/thread/18754235');
  });
});

describe('4chan safety terms (D2: strict, whole words where prefixes misfire)', () => {
  const terms = (SOURCE_DEFINITIONS.find((s) => s.id === '4chan')!.config as any)
    .extraSafetyTerms as string[];
  const ok = (title: string) => screenSafety({ title, extraTerms: terms }).ok;

  it.each([
    'are you smarter than the average good third worlder student?',
    'Why do third-worlders cry about colonialism',
    'just kys already',
    'Mexico and immigration',
    'roastie thread',
  ])('blocks %j', (title) => expect(ok(title)).toBe(false));

  it.each([
    'Cumin in Indian cooking',
    'Best cocktail for winter',
    'Dickens and the serial novel',
    'Thoth in Egyptian myth',
    'Blue tits at my feeder',
    'Fire retardant paint for a shed',
    'Which rope for a hammock?',
    'Mutton curry recipe',
    'Rapeseed fields in May',
  ])('allows %j', (title) => expect(ok(title)).toBe(true));
});

describe('4chan fetchBatch', () => {
  it('reads the archive, skips known threads and fetches at most one request per second', async () => {
    const archive = fixtureJson<number[]>('4chan/archive-p.json');
    const { http, urls, sleeps } = routedHttp([
      ['https://a.4cdn.org/p/archive.json', () => json(archive)],
      [/\/p\/thread\/\d+\.json$/, () => json({ posts: [op(101)] })],
    ]);
    const known = [`p/${archive[0]}`];
    const result = await fourchan.fetchBatch(
      {
        ...ctxBase(http, known),
        source: {} as any,
        config: { ...config, boardsPerRun: 1, threadsPerBoard: 5 },
        maxCandidates: 50,
        contactConfigured: false,
        random: seededRandom(3),
        log: () => {},
      },
      null,
    );
    expect(result.raw).toHaveLength(5);
    const threadUrls = urls.filter((u) => u.includes('/thread/'));
    expect(threadUrls).toHaveLength(5);
    expect(threadUrls.some((u) => u.endsWith(`/${archive[0]}.json`))).toBe(false);
    // Every request after the first waits ~1.1 s (the API allows one per second).
    expect(sleeps.length).toBe(urls.length - 1);
    expect(Math.min(...sleeps)).toBeGreaterThan(1000);
  });
});
