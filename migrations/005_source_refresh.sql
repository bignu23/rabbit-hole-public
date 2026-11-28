-- When a source's data for an item was last re-fetched (YouTube's 30-day refresh rule, D11).
ALTER TABLE items ADD COLUMN source_refreshed_at TEXT;
