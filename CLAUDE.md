# Working on Rabbit Hole

Read the [product requirements](docs/PRODUCT.md) and [source research](docs/SOURCES.md) for project context.

## Commands

- `npm run dev`: feed at http://localhost:5173, API/admin on :3000 (proxied)
- `npm run check`: types (server + web), Prettier, Vitest. Must pass before committing.
- `npm run test:e2e`: builds the UI, runs Playwright at 375 px and 1280 px against an offline test server
- `npm run ingest -- <source-id> | --all | --due`
- `npx tsx scripts/reclean-items.ts`: re-apply cleaning rules to stored items after changing them

## Non-negotiables

- No fabricated or placeholder content in the feed. Synthetic data is for tests only.
- Respect sources: honest User-Agent, robots.txt and Crawl-delay, rate limits. **Never get around bot protection.**
- Store metadata only (title, short excerpt, date, link, licensed thumbnail). No full text, no re-hosted media,
  no LLM summaries or LLM-based ranking.
- Feed diversity is rule-based and tested (`src/feed/select.ts`). Visitor history only _removes_ items; it never
  personalises ranking.
- Privacy: a random cookie id only. No IP addresses, user agents, analytics or third-party scripts.
- Every quality or safety rule gets a unit test. Every adapter is tested against recorded real responses
  (`scripts/record-fixture.ts`).

## Code map

- `src/adapters/`: one module per source type. `src/sources/definitions.ts` holds weights, seeds and config.
- `src/ingest/`: pipeline and stages (dates, geo, licence, safety, quality, dedupe), feeds and page metadata, scheduler.
- `src/feed/`: discovery engine (`select.ts`, pure and deterministic) and service (sessions, candidates, cards).
- `src/visitors/`: anonymous seen/dismissed/saved state.
- `src/server/`: Hono app (API, admin, built UI). `web/src/`: Preact UI. `e2e/`: Playwright. `tests/`: Vitest.
