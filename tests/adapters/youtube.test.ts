import { afterEach, describe, expect, it } from 'vitest';
import {
  broadcastYear,
  cleanDescription,
  cleanVideoTitle,
  parseChannelList,
  parseIsoDuration,
  titleYear,
  uploadsPlaylist,
  youtube,
} from '../../src/adapters/youtube.ts';
import { HttpClient } from '../../src/http/client.ts';
import { isRejection, type ItemDraft } from '../../src/ingest/types.ts';
import { ctxBase, fixtureJson, seededRandom } from '../helpers.ts';

/**
 * Fixtures keep the real API response structure and status fields, but titles, descriptions and
 * thumbnails are replaced: YouTube API data may not be stored beyond 30 days, and fixtures are
 * kept in git.
 */
const videos = fixtureJson('youtube/videos.json').items as any[];
const playlist = fixtureJson('youtube/playlist-items.json');
const long = videos.find((v) => v.contentDetails.duration !== 'PT34S')!;
const short = videos.find((v) => v.contentDetails.duration === 'PT34S')!;
const archiveCtx = { config: { archive: true, minDurationS: 60 }, source: {} as any };
const channel = { id: 'UCEV8LcN8kq2up4mRM_SCOZw', name: 'Films Division', region: 'south-asia' };
const with_ = (v: any, patch: Record<string, any>) => ({
  ...v,
  snippet: { ...v.snippet, ...(patch.snippet ?? {}) },
  status: { ...v.status, ...(patch.status ?? {}) },
});

describe('youtube normalise (real response structure)', () => {
  it('makes a linked video card with the API thumbnail and the year from the title', () => {
    const d = youtube.normalise({ video: long, channel }, archiveCtx) as ItemDraft;
    expect(isRejection(d)).toBe(false);
    expect(d).toMatchObject({
      externalId: long.id,
      url: `https://www.youtube.com/watch?v=${long.id}`,
      format: 'video',
      dateText: '1937',
      region: 'south-asia',
      creator: 'Fixture Channel',
      rightsNote: 'Standard YouTube Licence',
    });
    expect(d.title).toMatch(/^Fixture video \d+$/);
    expect(d.thumbUrl).toMatch(/^https:\/\/i\.ytimg\.com\//);
    expect(d.excerpt).not.toMatch(/subscribe|https?:/i);
    expect(d.durationS).toBe(parseIsoDuration(long.contentDetails.duration));
    expect(d.embedUrl).toBeUndefined();
  });

  it('uses the upload date for non-archive channels', () => {
    const d = youtube.normalise(
      { video: long, channel },
      { config: { archive: false }, source: {} as any },
    ) as ItemDraft;
    expect(d.dateText).toBe(long.snippet.publishedAt);
  });

  it.each([
    ['short_video', short, {}],
    ['not_public', long, { status: { privacyStatus: 'private' } }],
    ['not_embeddable', long, { status: { embeddable: false } }],
    ['made_for_kids', long, { status: { madeForKids: true } }],
    ['live_broadcast', long, { snippet: { liveBroadcastContent: 'upcoming' } }],
  ])('rejects %s', (reason, video, patch) => {
    expect(youtube.normalise({ video: with_(video, patch), channel }, archiveCtx)).toMatchObject({
      rejected: true,
      reasonCode: reason,
    });
  });

  it('skips channels matching blockedChannelPattern', () => {
    const r = youtube.normalise(
      { video: with_(long, { snippet: { channelTitle: 'PyCon US' } }), channel },
      { config: { blockedChannelPattern: '\\bpycon\\b' }, source: {} as any },
    );
    expect(r).toMatchObject({ reasonCode: 'off_topic_channel' });
  });

  it('marks Creative Commons videos as CC BY', () => {
    const d = youtube.normalise(
      { video: with_(long, { status: { license: 'creativeCommon' } }), channel },
      archiveCtx,
    ) as ItemDraft;
    expect(d.licenseCode).toBe('CC BY 3.0');
  });
});

describe('youtube helpers', () => {
  it('reads Kagi smallyt lines', () => {
    expect(
      parseChannelList(
        '\nhttps://www.youtube.com/feeds/videos.xml?channel_id=UC_msctwlIh2cwM8yAtaju1A # Nick Sibicky https://www.youtube.com/channel/UC_msctwlIh2cwM8yAtaju1A\n# comment\n',
      ),
    ).toEqual([{ id: 'UC_msctwlIh2cwM8yAtaju1A', name: 'Nick Sibicky' }]);
    expect(uploadsPlaylist('UCEV8LcN8kq2up4mRM_SCOZw')).toBe('UUEV8LcN8kq2up4mRM_SCOZw');
  });

  it.each([
    ['PT58M21S', 3501],
    ['PT34S', 34],
    ['PT1H', 3600],
    ['P1DT2S', 86402],
    ['nonsense', null],
  ])('duration %s → %s', (iso, seconds) => expect(parseIsoDuration(iso)).toBe(seconds));

  it.each([
    ['Swinging London Reaches Venezuela (1969) | Archive Highlight', '1969'],
    ['1960 Homemade Autogyro', '1960'],
    ['Jose Greco Spanish Flamenco Dances, 1940s - Archive Film 1009', '1940s'],
    ['Room 2049', null],
    ['No year here', null],
  ])('title year %j → %s', (title, year) => {
    expect(titleYear(title, new Date('2026-11-11'))).toBe(year);
  });

  it('reads broadcast years from archive description headers', () => {
    expect(broadcastYear('La rage de lire | TF1 | 25/06/1980 Exilé…')).toBe('1980');
    expect(broadcastYear('1960s. Checkpoints at the Little Saint Bernard Pass')).toBe('1960s');
    expect(broadcastYear('Uploaded 25/06/2026')).toBeNull();
  });

  it.each([
    [
      '1960 Homemade Autogyro #interesting #vintage #aviation',
      'British Pathé',
      '1960 Homemade Autogyro',
    ],
    [
      'Swinging London Reaches Venezuela (1969) | Archive Highlight',
      'British Pathé',
      'Swinging London Reaches Venezuela',
    ],
    [
      "Ça fait quoi d'avoir 20 ans en l'an 2000 ? | INA Socitété",
      'INA Société',
      "Ça fait quoi d'avoir 20 ans en l'an 2000 ?",
    ],
    [
      '📚 Michel Serres : faut-il brûler la science ? | INA Culture',
      'INA Culture',
      'Michel Serres : faut-il brûler la science ?',
    ],
    [
      'REDEFINED - BUTTER CHICKEN TO GO | Full Documentary | National Film Board of Canada',
      'NFB',
      'REDEFINED - BUTTER CHICKEN TO GO',
    ],
    ['Gaming - In Darkness', 'Somebody', 'Gaming - In Darkness'],
  ])('cleans title %j', (title, channelTitle, expected) => {
    expect(cleanVideoTitle(title, channelTitle)).toBe(expected);
  });

  it('keeps the descriptive sentences of a description', () => {
    expect(
      cleanDescription(
        'Wing commander Kenneth Wallis shows off his homemade flying vehicle in 1960. Join this channel to get access to perks:\nhttps://x.example',
      ),
    ).toBe('Wing commander Kenneth Wallis shows off his homemade flying vehicle in 1960.');
    expect(
      cleanDescription(
        'Vous reconnaissez une personne dans le reportage ? 🔔 Activez les notifications 🔔\nReportage de 1996 sur les derniers bistrots.',
      ),
    ).toBe('Reportage de 1996 sur les derniers bistrots.');
    expect(cleanDescription('Subscribe!')).toBeNull();
  });
});

describe('youtube fetchBatch', () => {
  const saved = process.env.YOUTUBE_API_KEY;
  afterEach(() => {
    process.env.YOUTUBE_API_KEY = saved;
  });

  it('walks uploads playlists, sends the key only in a header, and stores page tokens', async () => {
    process.env.YOUTUBE_API_KEY = 'test-key-123';
    const calls: { url: string; key: string | undefined }[] = [];
    const ids = playlist.items.map((i: any) => i.contentDetails.videoId);
    const http = new HttpClient({
      userAgent: 'RabbitHole/test',
      sleep: async () => {},
      fetchImpl: (async (input: string, init?: RequestInit) => {
        const headers = init?.headers as Record<string, string>;
        calls.push({ url: String(input), key: headers['x-goog-api-key'] });
        const body = String(input).includes('/playlistItems')
          ? { ...playlist, nextPageToken: 'PAGE2' }
          : { items: videos.map((v, i) => ({ ...v, id: ids[i] })) };
        return new Response(JSON.stringify(body), { status: 200 });
      }) as typeof fetch,
    });
    const result = await youtube.fetchBatch(
      {
        ...ctxBase(http, [ids[0]]),
        source: {} as any,
        config: { channels: [channel], archive: true, channelsPerRun: 1, videosPerChannel: 3 },
        maxCandidates: 50,
        contactConfigured: false,
        random: seededRandom(1),
        log: () => {},
      },
      null,
    );
    expect(calls.map((c) => c.key)).toEqual(['test-key-123', 'test-key-123']);
    expect(calls.every((c) => !c.url.includes('test-key-123') && !c.url.includes('key='))).toBe(
      true,
    );
    expect(calls[0]!.url).toContain('playlistId=UUEV8LcN8kq2up4mRM_SCOZw');
    expect(calls[1]!.url).not.toContain(ids[0]);
    expect(result.cursor).toEqual({ pages: { [channel.id]: 'PAGE2' } });
    expect(result.raw.length).toBeGreaterThan(0);
  });

  it('walks a curated playlist with its own cursor, preserving channel attribution', async () => {
    process.env.YOUTUBE_API_KEY = 'test-key';
    const calls: string[] = [];
    const http = new HttpClient({
      userAgent: 'RabbitHole/test',
      sleep: async () => {},
      fetchImpl: (async (input: string) => {
        calls.push(String(input));
        return new Response(
          JSON.stringify(
            String(input).includes('/playlistItems')
              ? { ...playlist, nextPageToken: 'NEXT' }
              : {
                  items: videos.map((v, i) => ({
                    ...v,
                    id: playlist.items[i]?.contentDetails.videoId,
                  })),
                },
          ),
        );
      }) as typeof fetch,
    });
    const result = await youtube.fetchBatch(
      {
        ...ctxBase(http),
        source: {} as any,
        config: {
          channels: [{ ...channel, playlistId: 'PL-curated' }],
          channelsPerRun: 1,
          videosPerChannel: 3,
        },
        maxCandidates: 10,
        contactConfigured: true,
        random: seededRandom(),
        log: () => {},
      },
      { pages: { 'PL-curated': 'PREV', [channel.id]: 'UPLOADS' } },
    );
    expect(calls[0]).toContain('playlistId=PL-curated');
    expect(calls[0]).toContain('pageToken=PREV');
    expect(result.cursor).toEqual({ pages: { 'PL-curated': 'NEXT', [channel.id]: 'UPLOADS' } });
    expect((result.raw[0] as any).channel.id).toBe(channel.id);
  });

  it('fails clearly without a key', async () => {
    process.env.YOUTUBE_API_KEY = '';
    await expect(
      youtube.fetchBatch({ config: { channels: [channel] } } as any, null),
    ).rejects.toThrow(/YOUTUBE_API_KEY/);
  });
});
