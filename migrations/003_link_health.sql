ALTER TABLE items ADD COLUMN link_status INTEGER;
ALTER TABLE items ADD COLUMN link_error TEXT;
ALTER TABLE items ADD COLUMN link_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE items ADD COLUMN next_link_check_at TEXT;
CREATE INDEX items_link_due ON items (status, next_link_check_at, last_checked_at);
