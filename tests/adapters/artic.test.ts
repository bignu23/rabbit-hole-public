import { describe, it, expect } from 'vitest';
import { artic } from '../../src/adapters/artic.ts';
import { ctxBase, fixtureJson, routedHttp, json, seededRandom, memoryDb } from '../helpers.ts';
import { syncSources } from '../../src/db/sources.ts';
import { isRejection, type ItemDraft } from '../../src/ingest/types.ts';
const body = fixtureJson('artic/artworks.json');
const ctx = { config: {}, source: {} as any };
describe('artic recorded API data', () => {
  it('starts the access-blocked pilot disabled and preserves admin choices across sync', () => {
    const db = memoryDb();
    expect(db.prepare("SELECT enabled FROM sources WHERE id='artic'").pluck().get()).toBe(0);
    db.prepare("UPDATE sources SET enabled=1 WHERE id='artic'").run();
    syncSources(db);
    expect(db.prepare("SELECT enabled FROM sources WHERE id='artic'").pluck().get()).toBe(1);
    db.close();
  });
  it('keeps real dates, public-domain images, artist attribution and source origin', () => {
    for (const work of body.data) {
      const d = artic.normalise(work, ctx) as ItemDraft;
      expect(isRejection(d)).toBe(false);
      expect(d.url).toBe(`https://www.artic.edu/artworks/${work.id}`);
      expect(d.thumbUrl).toContain(`/${work.image_id}/full/843,/`);
      expect(d.licenseCode).toBe('CC0');
      expect(d.creator).toBe(work.artist_display);
      expect(d.dateDisplay).toBe(work.date_display);
    }
    expect(
      (artic.normalise({ ...body.data[0], place_of_origin: 'Mexico' }, ctx) as ItemDraft).region,
    ).toBe('latin-america');
    expect(
      (artic.normalise({ ...body.data[0], place_of_origin: null }, ctx) as ItemDraft).region,
    ).toBe('unknown');
  });
  it.each([
    [{ is_public_domain: false }, 'not_public_domain'],
    [{ image_id: null }, 'no_image'],
    [{ image_id: '../../evil' }, 'no_image'],
    [{ id: 'oops' }, 'invalid_payload'],
  ])('rejects unusable record %j', (patch, reasonCode) => {
    expect(artic.normalise({ ...body.data[0], ...patch }, ctx)).toMatchObject({
      rejected: true,
      reasonCode,
    });
  });
  it('samples beyond the first page and skips known artworks', async () => {
    const { http, urls } = routedHttp([['https://api.artic.edu/', () => json(body)]]);
    const result = await artic.fetchBatch(
      {
        ...ctxBase(http, [String(body.data[0].id)]),
        config: { seeds: ['Mexico'], seedsPerRun: 1 },
        source: {} as any,
        maxCandidates: 3,
        contactConfigured: true,
        random: seededRandom(),
        log: () => {},
      },
      null,
    );
    expect(result.raw).toHaveLength(3);
    expect(result.raw).not.toContainEqual(body.data[0]);
    const params = JSON.parse(new URL(urls[1]!).searchParams.get('params')!);
    expect(params.page).toBeGreaterThan(1);
    expect(params.query.bool.filter).toContainEqual({ term: { is_public_domain: true } });
  });
});
