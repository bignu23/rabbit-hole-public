import { feed } from '../adapters/feed.ts';
import { artic } from '../adapters/artic.ts';
import { fourchan } from '../adapters/fourchan.ts';
import { youtube } from '../adapters/youtube.ts';
import { hackerNews } from '../adapters/hacker-news.ts';
import { internetArchive } from '../adapters/internet-archive.ts';
import { wellcome } from '../adapters/wellcome.ts';
import { wikimediaCommons } from '../adapters/wikimedia-commons.ts';
import type { SourceAdapter } from './types.ts';

const ADAPTERS: Record<string, SourceAdapter> = {
  [artic.id]: artic,
  [wikimediaCommons.id]: wikimediaCommons,
  [internetArchive.id]: internetArchive,
  [wellcome.id]: wellcome,
  [feed.id]: feed,
  [hackerNews.id]: hackerNews,
  [fourchan.id]: fourchan,
  [youtube.id]: youtube,
};

export function getAdapter(id: string): SourceAdapter {
  const adapter = ADAPTERS[id];
  if (!adapter) throw new Error(`No adapter registered for "${id}"`);
  return adapter;
}

export function adapterIds(): string[] {
  return Object.keys(ADAPTERS);
}
