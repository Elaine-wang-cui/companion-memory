-- Vine <-> desire links. Two additive columns, nothing else.
--   vine_entries.use_count : how many times a desire log has been linked to this vine entry (any status).
--   desire_logs.vine_ids   : JSON array (max 8) of vine entry ids linked when the desire was recorded.
-- The runtime schema check also adds these columns; re-running ADD COLUMN on an existing column
-- reports "duplicate column" and can be ignored. Rollback: migrations-rollback/0019_vine_link.down.sql
ALTER TABLE vine_entries ADD COLUMN use_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE desire_logs ADD COLUMN vine_ids TEXT NOT NULL DEFAULT '[]';
