-- Rabbit Hole initial schema. See docs/PLAN.md §2.

CREATE TABLE sources (
  id                   TEXT PRIMARY KEY,
  name                 TEXT NOT NULL,
  homepage_url         TEXT NOT NULL,
  adapter              TEXT NOT NULL,
  kind                 TEXT NOT NULL,          -- archive | museum | community | editorial | indie-web | media
  enabled              INTEGER NOT NULL DEFAULT 1,
  weight               REAL NOT NULL DEFAULT 1,
  trust_tier           INTEGER NOT NULL DEFAULT 2,
  default_region       TEXT,
  default_language     TEXT,
  config               TEXT NOT NULL DEFAULT '{}',   -- JSON
  cursor               TEXT,                         -- JSON, adapter-owned
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  disabled_reason      TEXT,
  created_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE items (
  id                  INTEGER PRIMARY KEY,
  source_id           TEXT NOT NULL REFERENCES sources(id),
  external_id         TEXT NOT NULL,
  url                 TEXT NOT NULL,
  canonical_url       TEXT NOT NULL,
  url_hash            TEXT NOT NULL,
  title_key           TEXT NOT NULL,          -- normalised title+creator+year, for near-duplicate detection
  format              TEXT NOT NULL,          -- image | article | document | video | audio | discussion | website
  title               TEXT NOT NULL,
  excerpt             TEXT,
  creator             TEXT,
  date_start          TEXT,
  date_end            TEXT,
  date_precision      TEXT NOT NULL DEFAULT 'unknown',
  date_display        TEXT,
  published_online_at TEXT,
  era_bucket          TEXT NOT NULL DEFAULT 'unknown',
  region              TEXT NOT NULL DEFAULT 'unknown',
  country             TEXT,
  language            TEXT,
  subjects            TEXT NOT NULL DEFAULT '[]',   -- JSON array of source subjects
  subject_bucket      TEXT NOT NULL DEFAULT 'unknown',
  thumb_url           TEXT,
  thumb_w             INTEGER,
  thumb_h             INTEGER,
  embed_url           TEXT,
  media_url           TEXT,
  duration_s          INTEGER,
  license_code        TEXT,
  license_url         TEXT,
  rights_note         TEXT,
  allow_thumbnail     INTEGER NOT NULL DEFAULT 0,
  allow_embed         INTEGER NOT NULL DEFAULT 0,
  community_context   TEXT,                         -- JSON
  safety_flags        TEXT NOT NULL DEFAULT '[]',   -- JSON
  quality_score       REAL NOT NULL DEFAULT 0,
  quality_reasons     TEXT NOT NULL DEFAULT '[]',   -- JSON [[rule, points], ...]
  status              TEXT NOT NULL DEFAULT 'active', -- active | dead | withdrawn
  times_served        INTEGER NOT NULL DEFAULT 0,
  last_checked_at     TEXT,
  run_id              INTEGER REFERENCES ingestion_runs(id),
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (source_id, external_id),
  UNIQUE (url_hash)
);

CREATE INDEX items_status_source ON items (status, source_id);
CREATE INDEX items_title_key ON items (source_id, title_key);

CREATE TABLE ingestion_runs (
  id            INTEGER PRIMARY KEY,
  source_id     TEXT NOT NULL REFERENCES sources(id),
  started_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  finished_at   TEXT,
  status        TEXT NOT NULL DEFAULT 'running',  -- running | success | partial | failed
  requests      INTEGER NOT NULL DEFAULT 0,
  fetched       INTEGER NOT NULL DEFAULT 0,
  accepted      INTEGER NOT NULL DEFAULT 0,
  rejected      INTEGER NOT NULL DEFAULT 0,
  duplicates    INTEGER NOT NULL DEFAULT 0,
  error_message TEXT,
  log           TEXT NOT NULL DEFAULT '[]'        -- JSON array of notable events (http errors, retries)
);

CREATE INDEX ingestion_runs_source ON ingestion_runs (source_id, started_at);

-- Candidates that did not become items: invalid, unsafe, low quality, or duplicates.
CREATE TABLE rejections (
  id                    INTEGER PRIMARY KEY,
  run_id                INTEGER NOT NULL REFERENCES ingestion_runs(id),
  source_id             TEXT NOT NULL REFERENCES sources(id),
  external_id           TEXT,
  url                   TEXT,
  title                 TEXT,
  reason_code           TEXT NOT NULL,
  detail                TEXT,
  duplicate_of_item_id  INTEGER REFERENCES items(id),
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX rejections_run ON rejections (run_id);
CREATE INDEX rejections_reason ON rejections (source_id, reason_code);

-- Anonymous visitor state (used from M5). No personal data: random id only.
CREATE TABLE visitors (
  id           TEXT PRIMARY KEY,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  last_seen_at TEXT
);

CREATE TABLE interactions (
  visitor_id TEXT NOT NULL REFERENCES visitors(id),
  item_id    INTEGER NOT NULL REFERENCES items(id),
  kind       TEXT NOT NULL,   -- seen | opened | dismissed
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (visitor_id, item_id, kind)
);

CREATE TABLE saves (
  visitor_id TEXT NOT NULL REFERENCES visitors(id),
  item_id    INTEGER NOT NULL REFERENCES items(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (visitor_id, item_id)
);
