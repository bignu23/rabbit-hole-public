import { describe, expect, it } from 'vitest';
import { archivePreview, decideLicence } from '../../src/ingest/stages/licence.ts';

describe('decideLicence', () => {
  it.each([
    ['Public domain', null, 'PD'],
    ['PD-US', null, 'PD'],
    ['CC0', null, 'CC0'],
    [null, 'https://creativecommons.org/publicdomain/zero/1.0/', 'CC0'],
    ['CC BY-SA 4.0', 'https://creativecommons.org/licenses/by-sa/4.0', 'CC BY-SA 4.0'],
    ['CC BY 2.0', null, 'CC BY 2.0'],
    ['CC BY-NC-ND 3.0', null, 'CC BY-NC-ND 3.0'],
    [null, 'https://creativecommons.org/licenses/by/3.0/', 'CC BY 3.0'],
    ['GFDL 1.2', null, 'GFDL'],
    ['Attribution', null, 'Attribution'],
  ])('%s / %s → %s with thumbnail allowed', (label, url, code) => {
    const d = decideLicence(label, url);
    expect(d.code).toBe(code);
    expect(d.allowThumbnail).toBe(true);
  });

  it.each([
    [null, null],
    ['All rights reserved', null],
    ['Copyrighted', null],
    ['', ''],
  ])('unknown or restrictive (%s) → no thumbnail', (label, url) => {
    const d = decideLicence(label, url);
    expect(d.code).toBeNull();
    expect(d.allowThumbnail).toBe(false);
  });

  it('never allows embeds by default', () => {
    expect(decideLicence('CC0').allowEmbed).toBe(false);
  });
});

describe('Internet Archive source previews', () => {
  const context = {
    adapter: 'internet-archive',
    externalId: 'example',
    url: 'https://archive.org/details/example',
  };
  it.each(['document', 'video', 'audio'])(
    'allows %s previews without inventing rights',
    (format) => {
      expect(archivePreview({ ...context, format })).toBe(
        'https://archive.org/services/img/example',
      );
      expect(decideLicence(null).code).toBeNull();
    },
  );
  it.each([
    { ...context, format: 'image' },
    { ...context, format: 'article' },
    { ...context, format: 'document', adapter: 'feed' },
    { ...context, format: 'document', url: 'https://archive.org.evil.test/details/example' },
  ])('does not extend the exception: %j', (input) => {
    expect(archivePreview(input)).toBeNull();
  });
});
