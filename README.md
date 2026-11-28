# Rabbit Hole

An endless discovery feed for the interesting, obscure, forgotten and unexpected corners of the internet.

Rabbit Hole runs locally with Node and SQLite. Each installation builds its own feed from the configured sources.

- [Product requirements](docs/PRODUCT.md)
- [Content sources](docs/SOURCES.md)

## Requirements

- Node.js 24+ (`node -v`)
- No other services. Data lives in a single SQLite file under `data/`.

## Setup

```bash
npm ci
cp .env.example .env        # optional; every setting has a default
npm run migrate             # creates data/rabbit-hole.db and registers sources
```

Keep `.env` local and use your own credentials. Set `CRAWLER_CONTACT` to an email or URL where source operators can reach you. Wikimedia limits
unidentified clients to ~10 requests/minute, so without it the Commons adapter deliberately runs slowly
(one request every 6.5 s; a 200-item run takes ~45 s).

Set `YOUTUBE_API_KEY` in `.env` to your own key restricted to YouTube Data API v3. YouTube's terms allow API data to be
kept for 30 days: the server (hourly) and every `npm run ingest` refresh YouTube items after 25 days and erase any
still unrefreshed at 30, so run one of them at least that often.

## Collect content

```bash
npm run ingest -- --list                 # show sources
npm run ingest -- wikimedia-commons      # one batch (≤200 candidates) from one source
npm run ingest -- --all                  # every enabled source
npm run ingest -- --due                  # only sources whose interval has elapsed (for cron)
npm run ingest -- wikimedia-commons -v   # verbose: show each request
```

Or let the web server collect on a schedule: set `INGEST_SCHEDULE=1` in `.env` (each source runs every
`intervalHours`, default 12; failing sources back off and are auto-paused after 5 failures).

### Sources

| Kind                                      | Sources                                                                                                                                                                                                                          |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Collections & archives                    | Wikimedia Commons · Wellcome Collection · Internet Archive: Digital Library of India, Great 78 Project, radio aporee field recordings, Prelinger Archives, AdViews historic TV advertising                                       |
| Editorial (feed + sitemap back catalogue) | The Public Domain Review · Sahapedia · Himal Southasian · Aeon · Psyche · Nautilus · Rest of World · Africa Is a Country · 99% Invisible · In Our Time (BBC) · Damn Interesting · Futility Closet · BLDGBLOG · Low-tech Magazine |
| Film & video (YouTube API)                | Archive channels: Films Division, British Pathé, NFB, Museum of Classic Chicago Television, PeriscopeFilm, Huntley Film Archives, US National Archives, INA, BFI India on Film · Kagi Small YouTube channels                     |
| Community & independent web               | Hacker News (links, sampled from random past windows) · 4chan archived threads (14 worksafe boards, text-only) · Kagi Small Web blogs                                                                                            |

Definitions, weights and seed vocabularies live in [src/sources/definitions.ts](src/sources/definitions.ts).
Research behind each choice is in [docs/SOURCES.md](docs/SOURCES.md).

Each run samples a different random slice of the source, so repeated runs grow the pool. Re-fetched items are
recorded as duplicates, never stored twice.

## Run the app

```bash
npm run dev      # feed at http://localhost:5173 (Vite), API/admin on :3000 (proxied, so /admin works on :5173 too)
```

Production-style:

```bash
npm run build    # builds the web UI into dist/web
npm start        # one server: feed at http://127.0.0.1:3000, admin at /admin
```

Feed API: `GET /api/feed` returns 20 cards and a `session`; pass `?session=<id>` for the next page and
`&shuffle=1` for a fresh one. Admin → **Feed preview** shows what a fresh session gets and checks the diversity
rules on every page.

Admin pages: **Sources** (health and next run per source), **Runs** (history, errors, event log),
**Rejections** (every candidate that didn't become an item, with a reason), **Items** (random sample with
quality reasons), **Stats** (pool composition by source, format, era, region, subject, language — with the
milestone targets), **Duplicates** (what matched what, including across sources), **Feed preview**, and
**Review** (the 50-item discovery-quality evaluation against the PRODUCT.md §9 targets, with CSV export). Set
`ADMIN_PASSWORD` to protect them (user `admin`); production admin requests require it.
The feed is accessible to anyone who can reach the server. Use a private network or an authenticated HTTPS proxy if you want to limit who can use your instance.

The server checks a rotating batch of 20 due source links each minute, and checks stale feed picks before
serving them. Confirmed 404/410 links are marked dead; temporary failures and access restrictions remain
active and retry later. Healthy checks last 30 days. Cold feed pages can take longer while sources respond.
Admin → Items searches by exact numeric ID or title substring and filters by status, with quality and link-health details.

## Privacy

Rabbit Hole has no accounts. It recognises a browser by a random ID in a first-party cookie and stores only which
items that ID has seen, hidden or saved, plus the day it was last active. It stores no IP address, user agent or
analytics, and loads no third-party scripts. The Saved screen's **Your data** section shows the counts and offers
**Clear seen history** and **Delete everything**. Visitors inactive for 400 days are deleted automatically.
Thumbnails are hotlinked from the original sources. If you host the app, check your provider’s request logging settings.

## Development

```bash
npm test             # unit + integration tests (no network; uses recorded fixtures)
npm run typecheck
npm run format       # prettier
npm run check        # typecheck + format check + unit/integration tests
npm run check:links -- 20  # check a rotating batch of due source links
npm run test:e2e     # builds the UI, then Playwright at 375 px and 1280 px (offline test server)
npx tsx scripts/screenshots.ts   # with `npm run dev` running: screenshots of each card type
```

First run of the browser tests needs Playwright's Chromium: `npx playwright install chromium`.

Offline tests use a mix of synthetic data and recorded source metadata. When recording new fixtures, keep only the fields needed for testing and remove credentials, tracking fields, and private data.

```bash
npx tsx scripts/record-commons-fixture.ts <name> "<pool category>" [seed|-] [limit]
npx tsx scripts/record-fixture.ts <out/path> <url> [--head] [--items=N]
```

## Layout

```
migrations/            numbered SQL migrations
src/config.ts          env config and crawler User-Agent
src/db/                database open/migrate, source sync
src/http/client.ts     polite HTTP client (rate limits, retries, Retry-After, timeouts)
src/http/robots.ts     robots.txt (RFC 9309) parsing and per-origin cache
src/ingest/pipeline.ts validate → enrich → licence → safety → dedupe → quality → store
src/ingest/stages/     one module per pipeline stage, each unit-tested
src/ingest/feeds.ts    RSS/Atom and sitemap parsing
src/ingest/page-meta.ts link-preview metadata (title, description, date) from a page head
src/ingest/scheduler.ts in-process scheduler (no queue/Redis)
src/adapters/          one module per source
src/sources/           source definitions (weights, seeds, config)
src/feed/select.ts     discovery engine: pure, deterministic page selection with diversity rules
src/feed/service.ts    feed sessions, weighted candidate loading, /api/feed cards
src/server/            Hono app: feed API, built UI, health, admin pages, pool stats
src/visitors/          anonymous visitor state: seen, dismissed, saved, deletion, retention
web/src/               Preact feed UI: app shell, card per format, Saved screen, seen tracking, audio
e2e/                   Playwright tests (scripts/e2e-server.ts serves offline test data)
src/cli/               migrate and ingest commands
tests/                 vitest suites and recorded fixtures
```

CI is defined in `.github/workflows/ci.yml`: Node 24 on Ubuntu, `npm ci`, `npm run check`, then the offline
Playwright suite on phone and desktop. Browser reports and failure traces are retained for seven days.
No production credentials or live database are needed. It runs on pushes, pull requests and manual dispatch
once the workflow is committed and pushed. Deployment remains a separate manual decision.
