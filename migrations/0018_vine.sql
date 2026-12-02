-- Vine log: a small per-persona log of ideas / scenes the household has played with or wants to try.
-- Each persona writes and reads only its own rows. Novel links are stored as plain keywords (never copied text).
CREATE TABLE IF NOT EXISTS vine_categories (
  key TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0
);

INSERT OR IGNORE INTO vine_categories (key, label, sort_order) VALUES ('props', 'Props', 1);
INSERT OR IGNORE INTO vine_categories (key, label, sort_order) VALUES ('language', 'Language', 2);
INSERT OR IGNORE INTO vine_categories (key, label, sort_order) VALUES ('identity', 'Identity', 3);
INSERT OR IGNORE INTO vine_categories (key, label, sort_order) VALUES ('custom', 'Custom', 4);

CREATE TABLE IF NOT EXISTS vine_entries (
  id TEXT PRIMARY KEY,
  persona_id TEXT NOT NULL REFERENCES personas(id),
  entry_date TEXT NOT NULL,
  play TEXT NOT NULL,
  category TEXT NOT NULL REFERENCES vine_categories(key),
  proposed_by TEXT NOT NULL DEFAULT '',
  novel_keywords TEXT NOT NULL DEFAULT '[]',
  status TEXT CHECK (status IS NULL OR status IN ('imagined', 'written', 'done')),
  reaction TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (length(play) > 0)
);

CREATE INDEX IF NOT EXISTS idx_vine_entries_persona_date
  ON vine_entries(persona_id, entry_date DESC, updated_at DESC);
