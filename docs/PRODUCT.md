# Rabbit Hole — Product Requirements

> See [SOURCES.md](SOURCES.md) for source research.

## 1. What Rabbit Hole is

Rabbit Hole is an endless discovery feed for the interesting, obscure, forgotten, creative and unexpected corners of the internet. A user opens it and immediately scrolls through a mix of historical photographs, archived advertisements, essays, odd scientific papers, short films, field recordings, independent websites and niche discussions — material that could be from yesterday or from 1890.

**Core philosophy:** curiosity decides what users explore; popularity does not decide what they see.

The app is a _doorway_, not a destination. Every card exists to help someone decide whether to step through to the original source. We show enough context to make that decision, then get out of the way.

## 2. What makes it different

| Conventional feeds optimise for… | Rabbit Hole optimises for…                                              |
| -------------------------------- | ----------------------------------------------------------------------- |
| Engagement and time-on-app       | The quality of each discovery                                           |
| Recency                          | Age-blind: a 1923 lantern slide competes equally with a 2025 essay      |
| Popularity and votes             | Intrinsic interest; votes are at most a _quality gate_, never a ranking |
| Reinforcing existing interests   | Breadth and unfamiliar subjects; history only removes what you've seen  |
| Keeping you in the app           | Sending you to the original source                                      |
| Generated summaries              | Original material, with its own title, excerpt and attribution          |

Distinguishing characteristics:

1. **Archive-first.** Public archives and museum collections are first-class sources, not an afterthought. Old material resurfaces deliberately.
2. **Diversity is a hard constraint, not a hope.** The feed builder enforces mixes of format, source, era, region and subject on every page.
3. **Transparent, rule-based quality.** Every item's quality score is a list of human-readable reasons that can be inspected and tested. No opaque ML ranking.
4. **Honest about provenance.** Source, original date (with precision such as "c. 1890"), licence and content type are always visible. Community content is labelled as unverified.
5. **Useful with zero profile.** No onboarding, no interest picker, no account. The first scroll should already be good.

## 3. What Rabbit Hole is not

- Not an RSS reader or news aggregator (recency is not a ranking signal; current politics and news are down-weighted, per D5).
- Not a Pinterest-style image wall (every image carries title, date, origin and context).
- Not a Reddit/HN clone (no voting, no ranking by votes, no comment threads of our own).
- Not a personalised echo chamber (clicks cannot take over the feed).
- Not an AI trivia feed (no generated summaries or "facts"; we show the source's own words).

## 4. Users and use

Primary user: a curious person with a few spare minutes who wants to stumble onto something they would never have searched for. Desktop and mobile web are equally important.

Success is measured by **discovery quality**, not engagement (see §9).

## 5. Content scope

The feed will eventually support these formats, each with its own card presentation:

| Format          | Examples                                               | Card emphasis                                                                  |
| --------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------ |
| Image           | Historical photos, art, maps, illustrations, artifacts | The image, then title, date, origin                                            |
| Article         | Essays, blog posts, research write-ups                 | Title, excerpt, publication, reading time                                      |
| Book / document | Archived books, magazines, newspapers, ads, papers     | Cover/page scan, title, year, collection                                       |
| Video           | Documentaries, short films, animation                  | Thumbnail, duration, channel/archive                                           |
| Audio           | Podcasts, field recordings, old radio, music archives  | Inline play where the source permits, duration                                 |
| Discussion      | Niche community threads                                | Title, community, enough context; labelled "community discussion — unverified" |
| Website         | Independent sites, interactive experiments             | Site name, description, domain                                                 |

Inline playback is optional; linking to the original is always acceptable and often preferable.

Content must not be overwhelmingly US-, English-, technology- or politics-centric. Regional diversity — including India and other under-represented regions — is a requirement measured in evaluation, not a nice-to-have.

## 6. Functional requirements (MVP)

### Feed

- F1. Opening the app shows the feed immediately — no splash, onboarding or sign-in.
- F2. Infinite scroll through mixed-format cards; next page loads before the user reaches the end.
- F3. Every card shows: source name, original/publication date when known (with precision), a short description or excerpt when available, and format.
- F4. Every card opens the item at its original source (new tab).
- F5. **Shuffle** produces a fresh, different feed instantly.
- F6. The feed never shows an item the user has already seen or dismissed (within the same browser), and never shows the same item twice in one session.
- F7. Within any window of ~10 cards: no two adjacent cards from the same source; at least 3 formats represented when the pool allows; a mix of eras.

### Saving and history

- F8. Save / unsave any item; a **Saved** screen lists saved items, newest first.
- F9. Dismiss ("not for me") hides an item permanently for that browser.
- F10. Seen tracking is automatic (card substantially visible for about a second) and invisible to the user.
- F11. _(Built in M5 — saved items are also excluded from the feed, as repeats.)_ No accounts in MVP. State is tied to an anonymous random browser identifier; no personal data is collected. Users can clear their history.

### Content integrity and safety

- F12. Every item stores and shows attribution and links to the original. Licence/rights information is stored per item and shown where known.
- F13. Thumbnails, excerpts and embeds are used only where the source's terms permit; otherwise a text card links out.
- F14. No full copyrighted articles are stored or displayed — only title, short excerpt (or the source's own description) and link.
- F15. Explicit, hateful, exploitative and otherwise unsafe content is filtered at ingestion; anonymous communities face stricter filtering or are excluded.
- F16. Duplicates (same URL, same external ID, or near-identical title from the same source) are merged.
- F17. Dead links and removed content are detected and withdrawn from the feed.
- F18. No placeholder or fabricated content ever appears in the feed. If a source is unavailable the feed simply has less of it.

### Operations

- F19. An admin area shows per-source health (last run, success/failure, items fetched/accepted/rejected/duplicated), recent failures with error messages, rejected items with reasons, and detected duplicates.
- F20. A built-in **review tool** samples 50 random feed items and records manual ratings (interesting? unfamiliar? low quality? repetitive?) to support the evaluation in §9.
- F21. Each source integration can be disabled, fail or be replaced without affecting the rest of the app.
- F22. Documented, reproducible local development setup.

## 7. Non-functional requirements

- Fast: first cards visible in under ~1.5 s on a typical connection; scrolling never stalls on our server.
- Responsive and accessible: works from 360 px phones to wide desktops; keyboard navigable; images have alt text derived from titles; respects reduced-motion.
- Polite crawler: identifies itself with a descriptive User-Agent, respects robots.txt, API terms and rate limits, and caches responses.
- Privacy: no third-party analytics or trackers in MVP; only an anonymous identifier and the user's seen/saved/dismissed lists.
- Cheap to run: a single small server should be enough for MVP.

## 8. Future directions (not MVP)

- **Follow the Rabbit Hole** — from any item, explore related material across other sources and formats (shared subjects, places, people, eras).
- **Surprise Me** — a mode that deliberately picks subjects the user has _not_ engaged with.
- **Collections** — user-organised groups of saved items.
- **Balance controls** — light sliders for format/era mix (e.g. "more audio", "older") without building an interest profile.
- **Discovery trails** — revisit the sequence of items and connections that led to a discovery.
- Optional accounts to sync saves across devices.

## 9. Success criteria

Primary measure: **discovery quality**. Early evaluation protocol, run with the built-in review tool after each content-affecting milestone:

Sample 50 random feed items and record:

| Question                                             | MVP target (approved 2026-11-11, D7)         |
| ---------------------------------------------------- | -------------------------------------------- |
| Genuinely interesting                                | ≥ 50% (25 / 50)                              |
| Introduces a subject unfamiliar to the reviewer      | ≥ 40%                                        |
| Low quality, broken or spam                          | ≤ 10%                                        |
| Repetitive (near-duplicate of another in the sample) | ≤ 4% (2 / 50)                                |
| Distinct sources in sample                           | ≥ 5 (with ≥ 3 substantially different kinds) |
| Formats in sample                                    | ≥ 4                                          |
| Items whose original date is before 1990             | ≥ 30%                                        |
| Items primarily about / from outside the US          | ≥ 50%                                        |
| Original material reachable in one click             | 100%                                         |

The final question — "does the feed encourage curiosity?" — is a qualitative note recorded with each evaluation.

## 10. Out of scope for MVP

Accounts, social features, comments, voting, advanced personalisation, native mobile apps, dozens of integrations, generated summaries, translation, full-text search, and the future features in §8.
