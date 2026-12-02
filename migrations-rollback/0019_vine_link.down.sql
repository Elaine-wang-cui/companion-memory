-- Manual rollback for 0019_vine_link.sql. Drops only the two columns it added; no rows are removed.
-- Kept outside migrations/ on purpose so `wrangler d1 migrations apply` never runs it.
-- Needs SQLite 3.35+ (D1 supports DROP COLUMN).
ALTER TABLE vine_entries DROP COLUMN use_count;
ALTER TABLE desire_logs DROP COLUMN vine_ids;
