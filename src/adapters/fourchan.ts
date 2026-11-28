import { z } from 'zod';
import { stripHtml, truncateExcerpt } from '../ingest/stages/text.ts';
import type {
  AdapterContext,
  FetchResult,
  NormaliseResult,
  SourceAdapter,
} from '../ingest/types.ts';

/**
 * 4chan archived threads via the read-only JSON API at a.4cdn.org (owner decision D2).
 *
 * Only finished threads from a board's own archive are used: they are closed to replies, so
 * the reply count is final. Cards are text-only (subject and opening post, never images) and
 * link to the thread on 4chan, as the API terms require. 4chan deletes archived threads after
 * roughly one to two weeks; the link checker re-checks these links daily and removes dead ones.
 *
 * API rules: at most one request per second; attribute and link to 4chan; no cloning.
 * The API host's robots.txt disallows crawlers, but the API is published for third-party
 * clients under those rules, like the other APIs we use (SOURCES.md).
 */

export interface FourchanBoard {
  board: string;
  title: string;
}

export interface FourchanConfig {
  boards: FourchanBoard[];
  boardsPerRun: number;
  /** Thread JSON requests per board per run (each is one API call at ≤ 1 req/s). */
  threadsPerBoard: number;
  minReplies: number;
  /** Minimum characters of opening-post text (after removing markup and reply links). */
  minOpChars: number;
}

export const API_BASE = 'https://a.4cdn.org';
const MIN_INTERVAL_MS = 1100;

function readConfig(raw: Record<string, unknown>): FourchanConfig {
  return {
    boards: (raw.boards as FourchanBoard[]) ?? [],
    boardsPerRun: Number(raw.boardsPerRun ?? 4),
    threadsPerBoard: Number(raw.threadsPerBoard ?? 12),
    minReplies: Number(raw.minReplies ?? 30),
    minOpChars: Number(raw.minOpChars ?? 60),
  };
}

const PostSchema = z.object({
  no: z.number(),
  time: z.number(),
  sub: z.string().optional(),
  com: z.string().optional(),
  replies: z.number().optional(),
  images: z.number().optional(),
  sticky: z.number().optional(),
  archived: z.number().optional(),
});

export interface FourchanRaw {
  board: FourchanBoard;
  op: unknown;
}

export function threadUrl(board: string, no: number): string {
  return `https://boards.4chan.org/${board}/thread/${no}`;
}

/** Opening-post HTML → plain text: drop reply links (>>123), keep greentext as plain lines. */
export function postText(html: string | undefined): string {
  if (!html) return '';
  return stripHtml(
    html
      .replace(/<a[^>]*class="quotelink"[^>]*>[\s\S]*?<\/a>/gi, ' ')
      .replace(/<wbr\s*\/?>/gi, '')
      .replace(/<br\s*\/?>/gi, '\n'),
  )
    .replace(/>>\d+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Recurring "general" threads (e.g. "/sfg/ - Science Fiction General #412") repeat endlessly. */
const GENERAL_SUBJECT = /(\bgeneral\b|\/\w{1,12}\/|\bthread\s*#?\d+\s*$|#\d+\s*$)/i;
/** Recurring threads also announce themselves in the post: "Previous thread:", FAQs, pastebins. */
const GENERAL_POST =
  /(\b(previous|former|prev|old|last)( thread)?\s*[:>]|\bfaq\s*:|\bedition\b|pastebin\.com|\brules\s*:)/i;

export function isGeneralThread(subject: string, text: string): boolean {
  return GENERAL_SUBJECT.test(subject) || GENERAL_POST.test(text);
}

/** A title from the subject, else the opening of the post cut at a word boundary. */
export function threadTitle(subject: string, text: string): string {
  if (subject) return subject;
  const firstSentence = text.match(/^(.{20,120}?[.?!])(\s|$)/)?.[1];
  if (firstSentence) return firstSentence;
  return truncateExcerpt(text, 100);
}

function shuffle<T>(items: T[], random: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

export const fourchan: SourceAdapter = {
  id: '4chan',

  async fetchBatch(ctx: AdapterContext): Promise<FetchResult> {
    const config = readConfig(ctx.config);
    const raw: FourchanRaw[] = [];
    const warnings: string[] = [];
    const boards = shuffle(config.boards, ctx.random).slice(0, config.boardsPerRun);
    for (const board of boards) {
      if (raw.length >= ctx.maxCandidates) break;
      let ids: number[];
      try {
        ids = await ctx.http.getJson<number[]>(`${API_BASE}/${board.board}/archive.json`, {
          minIntervalMs: MIN_INTERVAL_MS,
        });
      } catch (err) {
        warnings.push(`/${board.board}/ archive: ${err instanceof Error ? err.message : err}`);
        continue;
      }
      const known = ctx.knownExternalIds(ids.map((no) => `${board.board}/${no}`));
      const fresh = shuffle(
        ids.filter((no) => !known.has(`${board.board}/${no}`)),
        ctx.random,
      ).slice(0, config.threadsPerBoard);
      ctx.log('4chan_request', { board: board.board, archived: ids.length, sampled: fresh.length });
      for (const no of fresh) {
        if (raw.length >= ctx.maxCandidates) break;
        try {
          const thread = await ctx.http.getJson<{ posts?: unknown[] }>(
            `${API_BASE}/${board.board}/thread/${no}.json`,
            { minIntervalMs: MIN_INTERVAL_MS },
          );
          const op = thread.posts?.[0];
          if (op) raw.push({ board, op });
        } catch (err) {
          // Threads can be deleted between the archive listing and the fetch.
          ctx.log('4chan_thread_failed', {
            board: board.board,
            no,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
    // Every board unreachable means the source is down: fail the run so it backs off.
    if (boards.length > 0 && warnings.length === boards.length)
      throw new Error(warnings.join('; '));
    return { raw, cursor: null, warnings };
  },

  normalise(record: unknown, ctx): NormaliseResult {
    const config = readConfig(ctx.config);
    const { board, op } = (record ?? {}) as Partial<FourchanRaw>;
    const parsed = PostSchema.safeParse(op);
    if (!parsed.success || !board?.board) {
      return {
        rejected: true,
        reasonCode: 'invalid_payload',
        detail: parsed.success ? 'missing board' : parsed.error.issues[0]?.message,
        externalId:
          board?.board && (op as { no?: number })?.no
            ? `${board.board}/${(op as { no: number }).no}`
            : null,
      };
    }
    const p = parsed.data;
    const externalId = `${board.board}/${p.no}`;
    const url = threadUrl(board.board, p.no);
    const subject = stripHtml(p.sub);
    const text = postText(p.com);
    const title = threadTitle(subject, text);
    const base = { externalId, url, title };
    if (p.sticky) return { rejected: true, reasonCode: 'sticky_thread', ...base };
    if (isGeneralThread(subject, text))
      return { rejected: true, reasonCode: 'general_thread', detail: subject || title, ...base };
    const replies = p.replies ?? 0;
    if (replies < config.minReplies)
      return {
        rejected: true,
        reasonCode: 'below_min_replies',
        detail: `${replies} < ${config.minReplies}`,
        ...base,
      };
    if (text.length < config.minOpChars)
      return {
        rejected: true,
        reasonCode: 'short_post',
        detail: `${text.length} chars`,
        ...base,
      };
    const postedAt = new Date(p.time * 1000).toISOString();
    return {
      externalId,
      url,
      format: 'discussion',
      title,
      // When the subject is the title, the post is the excerpt; otherwise skip the repeated opening.
      excerpt: subject ? text : text.slice(title.replace(/…$/, '').length).trim() || null,
      creator: `4chan /${board.board}/ · ${board.title}`,
      dateText: postedAt,
      publishedOnlineAt: postedAt,
      language: 'en',
      subjects: [board.title],
      communityContext: {
        community: `4chan /${board.board}/`,
        comments: replies,
        postedAt,
      },
      signals: { comments: replies },
    };
  },
};
