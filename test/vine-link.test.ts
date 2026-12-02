import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { applyConfig } from "../src/config";
import { ensureDesireSchema, getDesire, listDesires, resetDesireSchema, saveDesire } from "../src/desire";
import { resetSchemaGate } from "../src/schema-gate";
import { queryVine, recordVine, resetVineSchema } from "../src/vine";
import type { Caller, MemoryDb } from "../src/types";

let batches: number[] = [];

/** Tiny D1-shaped adapter over node:sqlite, with an atomic batch() like D1's. */
function sqliteDb(): { db: MemoryDb; raw: DatabaseSync } {
  const raw = new DatabaseSync(":memory:");
  raw.exec(`CREATE TABLE personas (id TEXT PRIMARY KEY, display_name TEXT, relationship_to_user TEXT, self_card TEXT, created_at TEXT, updated_at TEXT);
    INSERT INTO personas (id, display_name) VALUES ('alpha','Alpha'),('beta','Beta');
    CREATE TABLE api_keys (id TEXT PRIMARY KEY, persona_id TEXT, key_hash TEXT, label TEXT, is_admin INTEGER NOT NULL DEFAULT 0, created_at TEXT);
    INSERT INTO api_keys (id, persona_id, key_hash, label, is_admin) VALUES ('k1','alpha','h1','test',0),('k2','beta','h2','test',0);`);
  const db: any = {
    prepare(sql: string) {
      let args: any[] = [];
      const st: any = {
        bind(...a: any[]) { args = a; return st; },
        async all() { return { results: raw.prepare(sql).all(...args) }; },
        async first() { return raw.prepare(sql).get(...args) ?? null; },
        async run() { const r = raw.prepare(sql).run(...args); return { meta: { changes: Number(r.changes) } }; },
      };
      return st;
    },
    async batch(stmts: any[]) {
      batches.push(stmts.length);
      raw.exec("BEGIN");
      try { for (const s of stmts) await s.run(); raw.exec("COMMIT"); } catch (e) { raw.exec("ROLLBACK"); throw e; }
    },
  };
  return { db, raw };
}
const caller = (id: string, isAdmin = false): Caller => ({ persona: { id, display_name: id } as any, isAdmin });

const desire = (extra: Record<string, unknown> = {}) => ({ level: 3, status: "x", source: "custom", source_custom: "sample", ...extra }) as any;
const count = (raw: DatabaseSync, table: string) => Number((raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as any).n);
const useCount = (raw: DatabaseSync, id: string) => Number((raw.prepare(`SELECT use_count AS n FROM vine_entries WHERE id = ?`).get(id) as any).n);

beforeEach(() => {
  batches = [];
  resetSchemaGate();
  resetVineSchema();
  resetDesireSchema();
  applyConfig({ TZ_OFFSET_MINUTES: "0", PRIMARY_PERSONA: "alpha", BODY_ENABLED: "1" });
});

async function setup() {
  const { db, raw } = sqliteDb();
  await ensureDesireSchema(db);
  const a = caller("alpha"), b = caller("beta");
  const v1 = (await recordVine(db, a, { play: "sample idea one", category: "props", status: "imagined" })).id;
  const v2 = (await recordVine(db, a, { play: "sample idea two", category: "language", status: "written" })).id;
  const v3 = (await recordVine(db, a, { play: "sample idea three", category: "custom", status: "done" })).id;
  const other = (await recordVine(db, b, { play: "someone else's idea", category: "props" })).id;
  return { db, raw, a, b, v1, v2, v3, other };
}

describe("vine <-> desire links", () => {
  it("adds 1 to use_count per link, in the same batch as the insert, for any status", async () => {
    const { db, raw, a, v1, v2, v3 } = await setup();
    const r = await saveDesire(db, a, desire({ vine_ids: [v1, v2, v3] }));
    expect(batches).toEqual([4]); // 1 insert + 3 bumps in one batch
    expect([v1, v2, v3].map((v) => useCount(raw, v))).toEqual([1, 1, 1]);
    await saveDesire(db, a, desire({ vine_ids: [v1] }));
    expect(useCount(raw, v1)).toBe(2);
    expect(useCount(raw, v2)).toBe(1);
    expect(JSON.parse(r.item.vine_ids!)).toEqual([v1, v2, v3]);
    // no links: nothing is bumped
    await saveDesire(db, a, desire());
    expect([v1, v2, v3].map((v) => useCount(raw, v))).toEqual([2, 1, 1]);
  });

  it("de-duplicates ids and caps at 8 distinct", async () => {
    const { db, raw, a, v1 } = await setup();
    const r = await saveDesire(db, a, desire({ vine_ids: [v1, v1, ` ${v1} `] }));
    expect(JSON.parse(r.item.vine_ids!)).toEqual([v1]);
    expect(useCount(raw, v1)).toBe(1);
    const nine = Array.from({ length: 9 }, (_, i) => `id-${i}`);
    const before = count(raw, "desire_logs");
    await expect(saveDesire(db, a, desire({ vine_ids: nine }))).rejects.toThrow(/At most 8/);
    expect(count(raw, "desire_logs")).toBe(before);
    // 8 distinct ids built from 8 real entries is accepted
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) ids.push((await recordVine(db, a, { play: `bulk ${i}`, category: "custom" })).id);
    await saveDesire(db, a, desire({ vine_ids: [...ids, ...ids] }));
    expect(ids.map((i) => useCount(raw, i))).toEqual(Array(8).fill(1));
  });

  it("answers 404 for another persona's entry and writes nothing", async () => {
    const { db, raw, a, other, v1 } = await setup();
    const before = count(raw, "desire_logs");
    await expect(saveDesire(db, a, desire({ vine_ids: [other] }))).rejects.toMatchObject({ status: 404 });
    expect(count(raw, "desire_logs")).toBe(before);
    expect(useCount(raw, other)).toBe(0);
    expect(useCount(raw, v1)).toBe(0);
  });

  it("answers 404 for a mixed list (valid + unknown / foreign) and writes nothing, not even a bump", async () => {
    const { db, raw, a, other, v1, v2 } = await setup();
    await expect(saveDesire(db, a, desire({ vine_ids: [v1, "no-such-id", v2] }))).rejects.toMatchObject({ status: 404 });
    await expect(saveDesire(db, a, desire({ vine_ids: [v1, other] }))).rejects.toMatchObject({ status: 404 });
    expect(count(raw, "desire_logs")).toBe(0);
    expect([v1, v2, other].map((v) => useCount(raw, v))).toEqual([0, 0, 0]);
    expect(batches).toEqual([]);
  });

  it("admin writing for a persona may only link that persona's entries; no placeholder persona on 404", async () => {
    const { db, raw, v1, other } = await setup();
    const admin = caller("admin", true);
    await expect(saveDesire(db, admin, desire({ persona_id: "alpha", vine_ids: [other] }))).rejects.toMatchObject({ status: 404 });
    await expect(saveDesire(db, admin, desire({ persona_id: "gamma", vine_ids: [v1] }))).rejects.toMatchObject({ status: 404 });
    expect(raw.prepare(`SELECT 1 FROM personas WHERE id = 'gamma'`).get()).toBeUndefined();
    await saveDesire(db, admin, desire({ persona_id: "alpha", vine_ids: [v1] }));
    expect(useCount(raw, v1)).toBe(1);
  });

  it("rolls the whole batch back if any statement fails", async () => {
    const { db, raw, a, v1 } = await setup();
    raw.exec(`CREATE TRIGGER boom BEFORE UPDATE ON vine_entries BEGIN SELECT RAISE(ABORT, 'boom'); END;`);
    await expect(saveDesire(db, a, desire({ vine_ids: [v1] }))).rejects.toThrow(/boom/);
    expect(count(raw, "desire_logs")).toBe(0);
    expect(useCount(raw, v1)).toBe(0);
  });

  it("vine_query returns use_count and linked desires, only the persona's own", async () => {
    const { db, a, b, v1, v2, other } = await setup();
    const d1 = await saveDesire(db, a, desire({ date: "2026-12-01", vine_ids: [v1, v2] }));
    const d2 = await saveDesire(db, a, desire({ date: "2026-12-02", vine_ids: [v1] }));
    await saveDesire(db, b, desire({ vine_ids: [other] }));
    const q = await queryVine(db, a);
    const byId = Object.fromEntries(q.items.map((i) => [i.id, i]));
    expect(byId[v1]!.use_count).toBe(2);
    expect(byId[v1]!.linked_desires.map((d) => d.id)).toEqual([d2.item.id, d1.item.id]); // newest first
    expect(byId[v2]!.linked_desires.map((d) => d.id)).toEqual([d1.item.id]);
    expect(q.text).toContain("used 2 times");
    expect(q.text).toContain("linked desires:");
    expect(q.text).not.toContain("someone else's idea");
    const qb = await queryVine(db, b);
    expect(qb.items).toHaveLength(1);
    expect(qb.items[0]!.use_count).toBe(1);
    expect(qb.items[0]!.linked_desires).toHaveLength(1);
    // no desire text (trigger / mood) leaks into the vine view
    expect(JSON.stringify(q.items)).not.toContain("mood");
  });

  it("list_desires / get_desire return linked vines with their counts", async () => {
    const { db, a, b, v1, v2 } = await setup();
    const d = await saveDesire(db, a, desire({ vine_ids: [v1, v2] }));
    await saveDesire(db, a, desire({ vine_ids: [v1] }));
    const list = await listDesires(db, a);
    const mine = list.items.find((i) => i.id === d.item.id)!;
    expect(mine.vine_ids).toEqual([v1, v2]);
    expect(mine.linked_vines.map((v) => [v.id, v.use_count])).toEqual([[v1, 2], [v2, 1]]);
    expect(list.text).toContain("linked vines:");
    const got = await getDesire(db, a, d.item.id);
    expect(got.linked_vines.map((v) => v.play)).toEqual(["sample idea one", "sample idea two"]);
    expect(got.text).toContain("used 2 times");
    // another persona cannot open it
    await expect(getDesire(db, b, d.item.id)).rejects.toMatchObject({ status: 403 });
  });
});

describe("migration 0019 and its rollback", () => {
  const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  const cols = (raw: DatabaseSync, t: string) => (raw.prepare(`PRAGMA table_info(${t})`).all() as any[]).map((c) => c.name);

  it("only adds two columns, keeps rows, and the rollback drops only those two", () => {
    const raw = new DatabaseSync(":memory:");
    raw.exec(`CREATE TABLE personas (id TEXT PRIMARY KEY); INSERT INTO personas VALUES ('alpha');`);
    raw.exec(read("migrations/0011_desire.sql"));
    raw.exec(read("migrations/0018_vine.sql"));
    raw.exec(`INSERT INTO desire_logs (id, persona_id, entry_date, level_label, status, source, created_at, updated_at) VALUES ('d1','alpha','2026-12-01','3','x','custom','t','t');
      INSERT INTO vine_entries (id, persona_id, entry_date, play, category, created_at, updated_at) VALUES ('v1','alpha','2026-12-01','sample','props','t','t');`);
    const desireBefore = cols(raw, "desire_logs"), vineBefore = cols(raw, "vine_entries");

    raw.exec(read("migrations/0019_vine_link.sql"));
    expect(cols(raw, "desire_logs").filter((c) => !desireBefore.includes(c))).toEqual(["vine_ids"]);
    expect(cols(raw, "vine_entries").filter((c) => !vineBefore.includes(c))).toEqual(["use_count"]);
    expect(raw.prepare(`SELECT vine_ids FROM desire_logs WHERE id='d1'`).get()).toEqual({ vine_ids: "[]" });
    expect(raw.prepare(`SELECT use_count FROM vine_entries WHERE id='v1'`).get()).toEqual({ use_count: 0 });
    raw.exec(`UPDATE vine_entries SET use_count = 5`);

    raw.exec(read("migrations-rollback/0019_vine_link.down.sql"));
    expect(cols(raw, "desire_logs")).toEqual(desireBefore);
    expect(cols(raw, "vine_entries")).toEqual(vineBefore);
    expect(count(raw, "desire_logs")).toBe(1);
    expect(count(raw, "vine_entries")).toBe(1);
    expect(raw.prepare(`SELECT play FROM vine_entries WHERE id='v1'`).get()).toEqual({ play: "sample" });
  });

  it("the runtime schema check is idempotent over an already-migrated database", async () => {
    const { db, raw } = sqliteDb();
    await recordVine(db, caller("alpha"), { play: "p", category: "props" });
    resetSchemaGate(); resetVineSchema();
    await queryVine(db, caller("alpha")); // ALTERs again -> duplicate column swallowed
    expect(cols(raw, "vine_entries").filter((c) => c === "use_count")).toHaveLength(1);
  });
});
