-- Discovery-quality reviews (PRODUCT.md §9, F20). A reviewer takes a 50-item sample of a fresh feed
-- session and rates each item. Items keep a snapshot of what was shown so later re-cleaning of the
-- pool doesn't change past evaluations.
CREATE TABLE review_samples (
  id           INTEGER PRIMARY KEY,
  reviewer     TEXT NOT NULL,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  pool_size    INTEGER NOT NULL,      -- active items in the pool when sampled
  note         TEXT                   -- qualitative: does the feed encourage curiosity?
);

CREATE TABLE review_items (
  sample_id    INTEGER NOT NULL REFERENCES review_samples(id) ON DELETE CASCADE,
  position     INTEGER NOT NULL,      -- 1-based order in the feed
  item_id      INTEGER NOT NULL REFERENCES items(id),
  snapshot     TEXT NOT NULL,         -- JSON: what the reviewer saw (title, source, kind, format, dates, region, url)
  interesting  INTEGER,               -- NULL until rated; then 0/1
  unfamiliar   INTEGER,
  low_quality  INTEGER,               -- low quality or spam
  broken       INTEGER,               -- the original could not be reached in one click
  repetitive   INTEGER,               -- near-duplicate of another item in this sample
  outside_us   INTEGER,               -- reviewer's call; NULL = use the region-based default
  note         TEXT,
  rated_at     TEXT,
  PRIMARY KEY (sample_id, item_id)
);

CREATE INDEX review_items_order ON review_items (sample_id, position);
