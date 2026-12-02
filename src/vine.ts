import { CFG } from "./config";
import { schemaCurrent } from "./schema-gate";
/** Vine log: per-persona record of play ideas. Each persona writes/reads only its own rows; admin / house see all. */
import VINE_SQL from "../migrations/0018_vine.sql";
import { ensurePersonaPlaceholder } from "./admin-personas";
import { ensureDesireSchema } from "./desire";
import { addColumnIfMissing, linkedDesiresFor, type LinkedDesire } from "./vine-link";
import { AppError } from "./errors";
import { codePointLength } from "./format";
import type { Caller, MemoryDb } from "./types";
import { PERSONA_ID_RE, RESERVED_IDS } from "./types";

export const VINE_STATUSES = ["imagined", "written", "done"] as const;
export type VineStatus = (typeof VINE_STATUSES)[number];
export const VINE_CATEGORY_KEYS = ["props", "language", "identity", "custom"] as const;

const PLAY_MAX = 1000;
const KEYWORD_MAX = 60;
const KEYWORDS_MAX = 12;
const PROPOSER_MAX = 60;
const REACTION_MAX = 1000;

export interface VineRow {
  id: string;
  persona_id: string;
  entry_date: string;
  play: string;
  category: string;
  proposed_by: string;
  novel_keywords: string;
  status: VineStatus | null;
  reaction: string;
  /** Times a desire log has been linked to this entry (any status). */
  use_count: number;
  created_at: string;
  updated_at: string;
}

export type VineItem = VineRow & { linked_desires: LinkedDesire[] };

let vineSchemaReady: Promise<void> | null = null;

function splitSqlStatements(raw: string): string[] {
  return raw
    .split(";")
    .map((s: string) => s.replace(/^\s*--.*$/gm, "").trim())
    .filter(Boolean);
}

export function ensureVineSchema(db: MemoryDb): Promise<void> {
  if (!vineSchemaReady) {
    vineSchemaReady = (async () => {
      if (await schemaCurrent(db)) return;
      for (const sql of splitSqlStatements(VINE_SQL)) await db.prepare(sql).run();
      await addColumnIfMissing(db, "vine_entries", "use_count INTEGER NOT NULL DEFAULT 0");
    })().catch((error) => {
      vineSchemaReady = null;
      throw error;
    });
  }
  return vineSchemaReady;
}

/** Test helper. */
export function resetVineSchema(): void {
  vineSchemaReady = null;
}

function todayLocal(): string {
  return new Date(Date.now() + CFG.tzOffsetMs).toISOString().slice(0, 10);
}

export function canSeeAllVine(caller: Caller): boolean {
  return caller.isAdmin || caller.persona.id === "house";
}

function clean(value: string | undefined, max: number, field: string): string {
  const v = (value ?? "").normalize("NFKC").trim();
  if (codePointLength(v) > max) throw new AppError(400, "invalid", `${field} is too long (max ${max}).`);
  return v;
}

async function categoryKeys(db: MemoryDb): Promise<string[]> {
  const res = await db.prepare(`SELECT key FROM vine_categories ORDER BY sort_order, key`).all<{ key: string }>();
  return (res.results ?? []).map((r) => r.key);
}

export function parseKeywords(raw: string | null | undefined): string[] {
  try {
    const v = JSON.parse(raw || "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** Keywords are only pointers to novels kept elsewhere; they are trimmed, de-duplicated and capped. */
function normalizeKeywords(input: string[] | undefined): string[] {
  const out: string[] = [];
  for (const k of input ?? []) {
    const v = clean(k, KEYWORD_MAX, "novel keyword");
    if (v && !out.includes(v)) out.push(v);
  }
  if (out.length > KEYWORDS_MAX) throw new AppError(400, "invalid", `At most ${KEYWORDS_MAX} novel keywords.`);
  return out;
}

export interface RecordVineInput {
  id?: string;
  date?: string;
  play?: string;
  category?: string;
  proposed_by?: string;
  novel_keywords?: string[];
  status?: VineStatus | null;
  reaction?: string;
  persona_id?: string;
  display_name?: string;
}

async function resolveOwner(db: MemoryDb, caller: Caller, input: RecordVineInput): Promise<string> {
  const pid = (input.persona_id ?? "").normalize("NFKC").trim();
  if (caller.persona.id === "house" || (caller.isAdmin && pid)) {
    if (!pid) throw new AppError(400, "invalid", "House must pass persona_id (a real persona).");
    if (!PERSONA_ID_RE.test(pid) || RESERVED_IDS.has(pid)) throw new AppError(400, "invalid", "Invalid persona_id.");
    return (await ensurePersonaPlaceholder(db, pid, input.display_name)).persona.id;
  }
  if (pid && pid !== caller.persona.id) throw new AppError(403, "forbidden", "You can only write your own vine log.");
  return caller.persona.id;
}

/** Create (no id) or update (id) one entry. Writes are isolated per persona. */
export async function recordVine(db: MemoryDb, caller: Caller, input: RecordVineInput) {
  await ensureVineSchema(db);
  const now = new Date().toISOString();
  const status = input.status ?? null;
  if (status !== null && !(VINE_STATUSES as readonly string[]).includes(status)) {
    throw new AppError(400, "invalid", "status must be imagined|written|done.");
  }
  if (input.category !== undefined && !(await categoryKeys(db)).includes(input.category)) {
    throw new AppError(400, "invalid", `category must be one of: ${(await categoryKeys(db)).join(", ")}.`);
  }
  if (input.date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(input.date)) {
    throw new AppError(400, "invalid", "date must be YYYY-MM-DD.");
  }

  if (input.id) {
    const row = await db.prepare(`SELECT * FROM vine_entries WHERE id = ?`).bind(input.id).first<VineRow>();
    if (!row) throw new AppError(404, "not_found", "No such vine entry.");
    if (!canSeeAllVine(caller) && row.persona_id !== caller.persona.id) {
      throw new AppError(403, "forbidden", "You can only edit your own vine log.");
    }
    const next = {
      entry_date: input.date ?? row.entry_date,
      play: input.play !== undefined ? clean(input.play, PLAY_MAX, "play") : row.play,
      category: input.category ?? row.category,
      proposed_by: input.proposed_by !== undefined ? clean(input.proposed_by, PROPOSER_MAX, "proposed_by") : row.proposed_by,
      novel_keywords: input.novel_keywords !== undefined ? JSON.stringify(normalizeKeywords(input.novel_keywords)) : row.novel_keywords,
      status: input.status !== undefined ? status : row.status,
      reaction: input.reaction !== undefined ? clean(input.reaction, REACTION_MAX, "reaction") : row.reaction,
    };
    if (!next.play) throw new AppError(400, "invalid", "play cannot be empty.");
    await db
      .prepare(
        `UPDATE vine_entries SET entry_date = ?, play = ?, category = ?, proposed_by = ?, novel_keywords = ?, status = ?, reaction = ?, updated_at = ? WHERE id = ?`,
      )
      .bind(next.entry_date, next.play, next.category, next.proposed_by, next.novel_keywords, next.status, next.reaction, now, row.id)
      .run();
    return { id: row.id, text: `Updated vine entry.\nid: ${row.id}` };
  }

  const play = clean(input.play, PLAY_MAX, "play");
  if (!play) throw new AppError(400, "invalid", "play cannot be empty.");
  if (!input.category) throw new AppError(400, "invalid", "category is required.");
  const owner = await resolveOwner(db, caller, input);
  const id = crypto.randomUUID();
  await db
    .prepare(
      `INSERT INTO vine_entries (id, persona_id, entry_date, play, category, proposed_by, novel_keywords, status, reaction, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      owner,
      input.date ?? todayLocal(),
      play,
      input.category,
      clean(input.proposed_by, PROPOSER_MAX, "proposed_by"),
      JSON.stringify(normalizeKeywords(input.novel_keywords)),
      status,
      clean(input.reaction, REACTION_MAX, "reaction"),
      now,
      now,
    )
    .run();
  return { id, text: `Recorded vine entry (${owner}).\nid: ${id}` };
}

export interface QueryVineInput {
  category?: string;
  status?: VineStatus;
  proposed_by?: string;
  keyword?: string;
  limit?: number;
  persona_id?: string;
}

export function formatVineRow(row: VineRow, showOwner: boolean, linked: LinkedDesire[] = []): string {
  const kws = parseKeywords(row.novel_keywords);
  const bits = [row.entry_date, row.category, row.status ?? "", row.proposed_by ? `by ${row.proposed_by}` : ""].filter(Boolean);
  const lines = [`${bits.join(" · ")}${showOwner ? ` · ${row.persona_id}` : ""}`, `id: ${row.id}`, `  ${row.play}`];
  if (kws.length) lines.push(`  novels: ${kws.join(", ")}`);
  if (row.reaction) lines.push(`  reaction: ${row.reaction}`);
  if (row.use_count > 0) lines.push(`  used ${row.use_count} ${row.use_count === 1 ? "time" : "times"}`);
  if (linked?.length) {
    lines.push(`  linked desires: ${linked.map((d) => `${d.entry_date} · ${d.level_label} · ${d.status} (id: ${d.id})`).join("; ")}`);
  }
  return lines.join("\n");
}

/** List entries. A persona sees only its own; admin / house may filter by persona_id or see all. */
export async function queryVine(db: MemoryDb, caller: Caller, input: QueryVineInput = {}) {
  await ensureVineSchema(db);
  await ensureDesireSchema(db); // linked desires are read from desire_logs
  const limit = Math.min(Math.max(input.limit ?? 30, 1), 100);
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (!canSeeAllVine(caller)) {
    clauses.push("persona_id = ?");
    params.push(caller.persona.id);
  } else if (input.persona_id) {
    clauses.push("persona_id = ?");
    params.push(input.persona_id.trim());
  }
  if (input.category) { clauses.push("category = ?"); params.push(input.category); }
  if (input.status) { clauses.push("status = ?"); params.push(input.status); }
  if (input.proposed_by) { clauses.push("proposed_by = ?"); params.push(input.proposed_by.normalize("NFKC").trim()); }
  if (input.keyword) {
    clauses.push("novel_keywords LIKE ? ESCAPE '\\'");
    params.push(`%${JSON.stringify(input.keyword.normalize("NFKC").trim()).slice(1, -1).replace(/[\\%_]/g, "\\$&")}%`);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const res = await db
    .prepare(`SELECT * FROM vine_entries ${where} ORDER BY entry_date DESC, updated_at DESC LIMIT ?`)
    .bind(...params, limit)
    .all<VineRow>();
  const rows = res.results ?? [];
  const links = await linkedDesiresFor(db, rows);
  const items: VineItem[] = rows.map((r) => ({ ...r, use_count: r.use_count ?? 0, linked_desires: links.get(r.id) ?? [] }));
  const cats = (await categoryKeys(db)).join(", ");
  if (!items.length) return { items, text: `No vine entries yet. Categories: ${cats}. Add one with vine_record.` };
  const showOwner = canSeeAllVine(caller);
  return { items, text: `${items.length} vine entries:\n\n${items.map((r) => formatVineRow(r, showOwner, r.linked_desires)).join("\n\n")}` };
}
