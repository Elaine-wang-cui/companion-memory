import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { applyConfig, CFG } from "../src/config";
import { daysBetween, desireGapLine, desireGapNote } from "../src/desire-gap";
import { resetSchemaGate } from "../src/schema-gate";
import { queryVine, recordVine, resetVineSchema } from "../src/vine";
import { ensureDesireSchema, resetDesireSchema } from "../src/desire";
import type { Caller, MemoryDb } from "../src/types";

/** Tiny D1-shaped adapter over node:sqlite. */
function sqliteDb(): MemoryDb {
  const raw = new DatabaseSync(":memory:");
  raw.exec(`CREATE TABLE personas (id TEXT PRIMARY KEY, display_name TEXT, relationship_to_user TEXT, self_card TEXT, created_at TEXT);
    INSERT INTO personas (id, display_name) VALUES ('alpha','Alpha'),('beta','Beta');`);
  return {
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
  } as MemoryDb;
}
const caller = (id: string, isAdmin = false): Caller => ({ persona: { id, display_name: id } as any, isAdmin });

beforeEach(() => {
  resetSchemaGate();
  resetVineSchema();
  resetDesireSchema();
  applyConfig({ TZ_OFFSET_MINUTES: "0", PRIMARY_PERSONA: "alpha", BODY_ENABLED: "1" });
});

describe("desire-gap nudge", () => {
  it("counts whole days", () => {
    expect(daysBetween("2026-12-01", "2026-12-04")).toBe(3);
    expect(daysBetween("2026-12-05", "2026-12-04")).toBe(0);
  });
  it("fires only at or past the threshold and never without history", () => {
    expect(desireGapLine("2026-12-01", "2026-12-02", 1)).toBeNull(); // last entry was yesterday
    expect(desireGapLine("2026-12-01", "2026-12-03", 1)).toBe("No desire was recorded yesterday.");
    expect(desireGapLine("2026-12-01", "2026-12-04", 1)).toBe("It's been 3 days since any desire was recorded.");
    expect(desireGapLine("2026-12-01", "2026-12-04", 3)).toBeNull(); // only 2 blank days
    expect(desireGapLine("2026-12-01", "2026-12-05", 3)).toBe("It's been 4 days since any desire was recorded.");
    expect(desireGapLine(null, "2026-12-04", 1)).toBeNull();
    expect(desireGapLine("2026-12-01", "2026-12-30", 0)).toBeNull();
  });
  it("reads the persona's last desire entry; off-switch and adult gate work", async () => {
    const db = sqliteDb();
    await ensureDesireSchema(db);
    const ins = (p: string, d: string) =>
      db.prepare(`INSERT INTO desire_logs (id, persona_id, entry_date, level_label, status, source, created_at, updated_at) VALUES (?, ?, ?, '3', 'x', 'custom', 'a', 'a')`)
        .bind(crypto.randomUUID(), p, d).run();
    await ins("alpha", "2026-11-28");
    await ins("beta", "2026-12-04");
    const now = Date.parse("2026-12-04T12:00:00Z");
    expect(await desireGapNote(db, "alpha", now)).toContain("6 days");
    expect(await desireGapNote(db, "beta", now)).toBeNull();
    expect(await desireGapNote(db, "nobody", now)).toBeNull();
    applyConfig({ BODY_ENABLED: "1", DESIRE_GAP_DAYS: "0" });
    expect(await desireGapNote(db, "alpha", now)).toBeNull();
    applyConfig({ BODY_ENABLED: "1", DESIRE_GAP_DAYS: "7" });
    expect(await desireGapNote(db, "alpha", now)).toBeNull();
    applyConfig({ BODY_ENABLED: "0" });
    expect(CFG.desireGapDays).toBe(1);
    expect(await desireGapNote(db, "alpha", now)).toBeNull();
  });
});

describe("vine log", () => {
  it("records, validates and isolates per persona", async () => {
    const db = sqliteDb();
    const a = caller("alpha"), b = caller("beta");
    const r = await recordVine(db, a, { play: "an example idea", category: "props", proposed_by: "alpha", novel_keywords: ["Sample Title", "Sample Title", "x"], status: "imagined", reaction: "sounds fun", date: "2026-12-01" });
    await recordVine(db, b, { play: "another idea", category: "language" });
    await expect(recordVine(db, a, { play: "bad", category: "nope" })).rejects.toThrow(/category/);
    await expect(recordVine(db, a, { play: "bad", category: "props", status: "later" as any })).rejects.toThrow(/status/);
    await expect(recordVine(db, a, { play: "x", category: "props", persona_id: "beta" })).rejects.toThrow(/own/);
    await expect(recordVine(db, a, { category: "props" })).rejects.toThrow(/play/);

    const mine = await queryVine(db, a);
    expect(mine.items).toHaveLength(1);
    expect(mine.items[0]!.novel_keywords).toBe('["Sample Title","x"]');
    expect(mine.text).toContain("reaction: sounds fun");
    expect((await queryVine(db, b)).items.map((i) => i.persona_id)).toEqual(["beta"]);
    // others cannot edit
    await expect(recordVine(db, b, { id: r.id, play: "hijack" })).rejects.toThrow(/own/);
    // update + filters
    await recordVine(db, a, { id: r.id, status: "done" });
    expect((await queryVine(db, a, { status: "done" })).items).toHaveLength(1);
    expect((await queryVine(db, a, { status: "written" })).items).toHaveLength(0);
    expect((await queryVine(db, a, { keyword: "Sample" })).items).toHaveLength(1);
    expect((await queryVine(db, a, { keyword: "100%" })).items).toHaveLength(0);
    // admin sees all and can filter; persona filter ignored for non-admin
    expect((await queryVine(db, caller("house"))).items).toHaveLength(2);
    expect((await queryVine(db, caller("admin", true), { persona_id: "beta" })).items).toHaveLength(1);
    expect((await queryVine(db, a, { persona_id: "beta" })).items.every((i) => i.persona_id === "alpha")).toBe(true);
    // house must name a persona
    await expect(recordVine(db, caller("house"), { play: "p", category: "custom" })).rejects.toThrow(/persona_id/);
  });
  it("starts empty", async () => {
    const q = await queryVine(sqliteDb(), caller("alpha"));
    expect(q.items).toEqual([]);
    expect(q.text).toContain("props, language, identity, custom");
  });
});
