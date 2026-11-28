-- Feed sessions: one per scroll session (a fresh one on Shuffle). Holds the random seed, the ids
-- already served in this session, and a short summary of the most recent cards so diversity rules
-- (no adjacent same source, etc.) carry across page boundaries. No personal data.
CREATE TABLE feed_sessions (
  id          TEXT PRIMARY KEY,           -- random token
  seed        INTEGER NOT NULL,
  pages       INTEGER NOT NULL DEFAULT 0,
  served      TEXT NOT NULL DEFAULT '[]', -- JSON array of item ids
  recent      TEXT NOT NULL DEFAULT '[]', -- JSON array of recent card summaries (newest last)
  visitor_id  TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX feed_sessions_updated ON feed_sessions (updated_at);
-- Candidate loading filters active items per source.
CREATE INDEX IF NOT EXISTS items_source_active ON items (source_id, status, id);
