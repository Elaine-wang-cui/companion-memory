/** Links between desire logs and vine entries (many-to-many by id list kept on the desire row). */
import { AppError } from "./errors";
import type { MemoryDb } from "./types";

export const MAX_VINE_LINKS = 8;
const CHUNK = 40; // D1 allows at most 100 bound parameters per statement

export interface LinkedVine {
  id: string;
  play: string;
  category: string;
  status: string | null;
  use_count: number;
}

export interface LinkedDesire {
  id: string;
  entry_date: string;
  level_label: string;
  status: string;
}

/** Idempotent ADD COLUMN: only a "duplicate column" error is swallowed. */
export async function addColumnIfMissing(db: MemoryDb, table: string, columnDdl: string): Promise<void> {
  try {
    await db.prepare(`ALTER TABLE ${table} ADD COLUMN ${columnDdl}`).run();
  } catch (error) {
    if (!/duplicate column/i.test(String((error as Error)?.message ?? error))) throw error;
  }
}

export function parseVineIds(raw: string | null | undefined): string[] {
  try {
    const v = JSON.parse(raw || "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** Trim, drop empties, de-duplicate (order kept), then enforce the cap. */
export function normalizeVineIds(input: string[] | undefined): string[] {
  const out: string[] = [];
  for (const raw of input ?? []) {
    const v = String(raw ?? "").normalize("NFKC").trim();
    if (v && !out.includes(v)) out.push(v);
  }
  if (out.length > MAX_VINE_LINKS) {
    throw new AppError(400, "invalid", `At most ${MAX_VINE_LINKS} vine entries can be linked to one desire.`);
  }
  return out;
}

const chunks = <T>(xs: T[]): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += CHUNK) out.push(xs.slice(i, i + CHUNK));
  return out;
};

/**
 * Every id must be a vine entry owned by `ownerId`. A missing id and somebody else's id look the same (404),
 * so nothing leaks about other personas. Read-only: call this before any write.
 */
export async function assertOwnVines(db: MemoryDb, ownerId: string, ids: string[]): Promise<void> {
  if (!ids.length) return;
  const found = new Set<string>();
  for (const part of chunks(ids)) {
    const res = await db
      .prepare(`SELECT id FROM vine_entries WHERE persona_id = ? AND id IN (${part.map(() => "?").join(",")})`)
      .bind(ownerId, ...part)
      .all<{ id: string }>();
    for (const r of res.results ?? []) found.add(r.id);
  }
  if (ids.some((id) => !found.has(id))) throw new AppError(404, "not_found", "No such vine entry.");
}

/** use_count + 1 per link, whatever the entry's status. Returned unrun so the caller can batch them with the insert. */
export function bumpStatements(db: MemoryDb, ownerId: string, ids: string[]) {
  return ids.map((id) =>
    db.prepare(`UPDATE vine_entries SET use_count = use_count + 1 WHERE id = ? AND persona_id = ?`).bind(id, ownerId),
  );
}

/** One D1 batch (atomic) when available; sequential fallback for adapters without batch(). */
export async function runBatch(db: MemoryDb, stmts: ReturnType<MemoryDb["prepare"]>[]): Promise<void> {
  const b = (db as unknown as { batch?: (s: unknown[]) => Promise<unknown> }).batch;
  if (b) await b.call(db, stmts);
  else for (const s of stmts) await s.run();
}

/** desire id -> its linked vine entries (same persona only). */
export async function linkedVinesFor(
  db: MemoryDb,
  rows: Array<{ id: string; persona_id: string; vine_ids?: string | null }>,
): Promise<Map<string, LinkedVine[]>> {
  const out = new Map<string, LinkedVine[]>();
  const wanted = new Set<string>();
  for (const r of rows) for (const id of parseVineIds(r.vine_ids)) wanted.add(id);
  const byId = new Map<string, LinkedVine & { persona_id: string }>();
  for (const part of chunks([...wanted])) {
    const res = await db
      .prepare(`SELECT id, persona_id, play, category, status, use_count FROM vine_entries WHERE id IN (${part.map(() => "?").join(",")})`)
      .bind(...part)
      .all<LinkedVine & { persona_id: string }>();
    for (const v of res.results ?? []) byId.set(v.id, v);
  }
  for (const r of rows) {
    const list: LinkedVine[] = [];
    for (const id of parseVineIds(r.vine_ids)) {
      const v = byId.get(id);
      if (v && v.persona_id === r.persona_id) {
        list.push({ id: v.id, play: v.play, category: v.category, status: v.status ?? null, use_count: v.use_count ?? 0 });
      }
    }
    out.set(r.id, list);
  }
  return out;
}

/** vine id -> desire logs that link it (same persona only; no mood / trigger text is exposed). */
export async function linkedDesiresFor(
  db: MemoryDb,
  vines: Array<{ id: string; persona_id: string }>,
): Promise<Map<string, LinkedDesire[]>> {
  const out = new Map<string, LinkedDesire[]>();
  for (const v of vines) out.set(v.id, []);
  const index = new Map(vines.map((v) => [v.id, v.persona_id]));
  const esc = (s: string) => s.replace(/[\\%_]/g, "\\$&");
  for (const part of chunks(vines.map((v) => v.id))) {
    const inPart = new Set(part);
    const likes = part.map(() => `vine_ids LIKE ? ESCAPE '\\'`).join(" OR ");
    const res = await db
      .prepare(
        `SELECT id, persona_id, entry_date, level_label, status, vine_ids FROM desire_logs
         WHERE vine_ids <> '[]' AND (${likes}) ORDER BY entry_date DESC, updated_at DESC`,
      )
      .bind(...part.map((id) => `%${esc(JSON.stringify(id))}%`))
      .all<LinkedDesire & { persona_id: string; vine_ids: string }>();
    for (const d of res.results ?? []) {
      for (const vid of parseVineIds(d.vine_ids)) {
        if (inPart.has(vid) && index.get(vid) === d.persona_id) {
          out.get(vid)?.push({ id: d.id, entry_date: d.entry_date, level_label: d.level_label, status: d.status });
        }
      }
    }
  }
  return out;
}
