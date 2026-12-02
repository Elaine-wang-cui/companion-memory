import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PROMISE_SCHEMA_SQL, promiseSchemaStatements } from "../src/promises/schema";
import { PromiseStore, ensurePromiseSchema } from "../src/promises/store";
import { parseSurface } from "../src/promises/zone";
import { openSyntheticDb } from "./promise-sqlite";

const NY = "America/New_York";
const MIGRATION = "migrations/0020_companion_promises.sql";

async function storeAt(zone = NY) {
  const db = openSyntheticDb();
  await ensurePromiseSchema(db);
  return { db, store: new PromiseStore(db, zone) };
}

function surface(day: string, zone = NY): number {
  const parsed = parseSurface(day, zone);
  if (!parsed.ok) throw new Error(parsed.message);
  return parsed.value;
}

describe("0020 migration", () => {
  it("matches the module DDL and only creates tables and indexes if they are missing", () => {
    const file = readFileSync(MIGRATION, "utf8");
    expect(MIGRATION).toBe("migrations/0020_companion_promises.sql");
    const ddl = file
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n")
      .trim();
    expect(ddl).toBe(PROMISE_SCHEMA_SQL);
    expect(PROMISE_SCHEMA_SQL).not.toContain("garden_entries");
    expect(PROMISE_SCHEMA_SQL).not.toContain("unresolved");
    expect(PROMISE_SCHEMA_SQL).not.toContain("memory_pair_checks");
    expect(PROMISE_SCHEMA_SQL).not.toMatch(/\b(ALTER|DROP)\b/);
    for (const statement of promiseSchemaStatements()) {
      expect(
        statement.startsWith("CREATE TABLE IF NOT EXISTS") || statement.startsWith("CREATE UNIQUE INDEX IF NOT EXISTS") || statement.startsWith("CREATE INDEX IF NOT EXISTS"),
      ).toBe(true);
      expect(statement).not.toMatch(/\b(ALTER|DROP)\b/);
    }
  });

  it("can run twice and does not touch tables that were already there", () => {
    const file = readFileSync(MIGRATION, "utf8");
    const db = openSyntheticDb();
    db.raw.exec(`
      CREATE TABLE garden_entries (id TEXT PRIMARY KEY, kind TEXT, body TEXT);
      CREATE TABLE unresolved (id TEXT PRIMARY KEY, content TEXT, status TEXT);
      CREATE TABLE memory_pair_checks (a TEXT, b TEXT, verdict TEXT, checked_at TEXT);
      CREATE TABLE companion_notes (id TEXT PRIMARY KEY, persona_id TEXT, content TEXT);
      CREATE TABLE emotion_pending (id TEXT PRIMARY KEY, persona_id TEXT, payload TEXT);
      CREATE INDEX idx_garden_entries_kind ON garden_entries (kind);
      INSERT INTO garden_entries (id, kind, body) VALUES ('g1', 'promise', 'old-garden-note');
      INSERT INTO unresolved (id, content, status) VALUES ('u1', 'old-open-loop', 'open');
      INSERT INTO memory_pair_checks (a, b, verdict, checked_at) VALUES ('m1', 'm2', 'same', '2026-01-01T00:00:00.000Z');
      INSERT INTO companion_notes (id, persona_id, content) VALUES ('n1', 'synthetic', 'keep-note');
      INSERT INTO emotion_pending (id, persona_id, payload) VALUES ('e1', 'synthetic', 'keep-emotion');
    `);
    const before = preexistingCatalog(db);
    expect(() => db.raw.exec(file)).not.toThrow();
    db.raw
      .prepare(
        `INSERT INTO companion_promises
           (id, persona_id, author, "text", due_at, surface_at, checked_by, checked_at, resolution, status, created_at)
         VALUES ('synthetic-1', 'synthetic-persona', 'actor-a', 'synthetic', NULL, NULL, NULL, NULL, NULL, 'open', '2026-11-09T00:00:00.000Z')`,
      )
      .run();
    expect(() => db.raw.exec(file)).not.toThrow();
    expect(preexistingCatalog(db)).toEqual(before);
    expect(db.raw.prepare(`SELECT body FROM garden_entries`).get()).toEqual({ body: "old-garden-note" });
    expect(db.raw.prepare(`SELECT content, status FROM unresolved`).get()).toEqual({ content: "old-open-loop", status: "open" });
    expect(db.raw.prepare(`SELECT checked_at FROM memory_pair_checks`).get()).toEqual({ checked_at: "2026-01-01T00:00:00.000Z" });
    expect(db.raw.prepare(`SELECT content FROM companion_notes`).get()).toEqual({ content: "keep-note" });
    expect(db.raw.prepare(`SELECT payload FROM emotion_pending`).get()).toEqual({ payload: "keep-emotion" });
    expect(db.raw.prepare(`SELECT COUNT(*) AS n FROM companion_promises`).get()).toEqual({ n: 1 });
    expect(db.raw.prepare(`SELECT "text" AS promise_text FROM companion_promises`).get()).toEqual({ promise_text: "synthetic" });
    const names = db.raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as {
      name: string;
    }[];
    expect(names.map((row) => row.name)).toEqual([
      "companion_notes",
      "companion_promise_replies",
      "companion_promises",
      "emotion_pending",
      "garden_entries",
      "memory_pair_checks",
      "unresolved",
    ]);
  });
});

function preexistingCatalog(db: ReturnType<typeof openSyntheticDb>) {
  const rows = db.raw
    .prepare(
      `SELECT type, name, tbl_name, sql FROM sqlite_master
       WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '%companion_promise%'
       ORDER BY type, name`,
    )
    .all();
  return JSON.parse(JSON.stringify(rows));
}

describe("promise store", () => {
  it("writes due only from the page and surface only from content", async () => {
    const { db, store } = await storeAt();
    const now = Date.parse("2026-11-08T16:00:00.000Z");
    const page = await store.addPage({
      personaId: "actor-a",
      author: "actor-b",
      text: "  synthetic-page  ",
      dueAt: Date.parse("2026-11-09T20:00:00.000Z"),
      now,
    });
    const content = await store.addContent({
      personaId: "actor-a",
      text: "synthetic-content",
      surfaceAt: surface("2026-11-18"),
      now,
    });
    expect(page?.surfaceAt).toBeNull();
    expect(page?.dueAt).toBe(Date.parse("2026-11-09T20:00:00.000Z"));
    expect(page?.author).toBe("actor-b");
    expect(content?.dueAt).toBeNull();
    expect(content?.author).toBe("actor-a");
    expect(content?.surfaceAt).toBe(surface("2026-11-18"));
    const raw = db.raw.prepare(`SELECT id, surface_at, due_at FROM companion_promises ORDER BY id`).all() as {
      id: string;
      surface_at: string | null;
      due_at: string | null;
    }[];
    const pageRow = raw.find((row) => row.id.startsWith("p-"));
    const contentRow = raw.find((row) => row.id.startsWith("c-"));
    expect(pageRow?.surface_at).toBeNull();
    expect(contentRow?.due_at).toBeNull();
    expect(await store.addPage({ personaId: "actor-a", author: "actor-b", text: "   ", dueAt: null, now })).toBeNull();
  });

  it("stores a summer date at eastern daylight midnight, not a fixed -05:00", async () => {
    const { db, store } = await storeAt();
    const now = Date.parse("2026-07-01T15:00:00.000Z");
    const item = await store.addContent({ personaId: "actor-a", text: "summer", surfaceAt: surface("2026-07-15"), now });
    const winter = await store.addContent({ personaId: "actor-a", text: "winter", surfaceAt: surface("2026-01-15"), now });
    expect(item?.surfaceAt).toBe(Date.parse("2026-07-15T04:00:00.000Z"));
    expect(winter?.surfaceAt).toBe(Date.parse("2026-01-15T05:00:00.000Z"));
    const rows = db.raw.prepare(`SELECT "text" AS promise_text, surface_at FROM companion_promises`).all() as {
      promise_text: string;
      surface_at: string;
    }[];
    expect(rows.find((row) => row.promise_text === "summer")?.surface_at).toBe("2026-07-15T04:00:00.000Z");
    expect(rows.find((row) => row.promise_text === "winter")?.surface_at).toBe("2026-01-15T05:00:00.000Z");
  });

  it("lets only the other person check, and only the checker undo", async () => {
    const { store } = await storeAt();
    let now = Date.parse("2026-11-08T15:00:00.000Z");
    const item = await store.addPage({
      personaId: "actor-a",
      author: "actor-b",
      text: "synthetic-sleep",
      dueAt: Date.parse("2026-11-08T23:00:00.000Z"),
      now,
    });
    expect(item).not.toBeNull();
    const id = item!.id;
    const earlySelf = await store.toggleCheck("actor-a", id, "actor-b", now);
    expect(earlySelf.ok && earlySelf.applied).toBe(false);
    if (earlySelf.ok && !earlySelf.applied) expect(earlySelf.reason).toBe("self");
    const earlyOther = await store.toggleCheck("actor-a", id, "actor-a", now);
    expect(earlyOther.ok && earlyOther.applied).toBe(false);
    if (earlyOther.ok && !earlyOther.applied) expect(earlyOther.reason).toBe("early");
    now = Date.parse("2026-11-08T23:00:00.000Z");
    const checked = await store.toggleCheck("actor-a", id, "actor-a", now);
    expect(checked.ok && checked.applied && checked.action).toBe("check");
    if (checked.ok && checked.applied) {
      expect(checked.item.checkedBy).toBe("actor-a");
      expect(checked.item.status).toBe("done");
      expect(checked.item.bloom).toBe("open");
    }
    const wrongUndo = await store.toggleCheck("actor-a", id, "actor-b", now);
    expect(wrongUndo.ok && wrongUndo.applied).toBe(false);
    const undone = await store.toggleCheck("actor-a", id, "actor-a", now);
    expect(undone.ok && undone.applied && undone.action).toBe("uncheck");
    if (undone.ok && undone.applied) {
      expect(undone.item.checkedAt).toBeNull();
      expect(undone.item.checkedBy).toBeNull();
      expect(undone.item.resolution).toBeNull();
      expect(undone.item.status).toBe("open");
    }
  });

  it("closes as actor-a, including actor-a's own item, and ignores defer after that", async () => {
    const { store } = await storeAt();
    const now = Date.parse("2026-11-08T16:00:00.000Z");
    const own = await store.addContent({ personaId: "actor-a", text: "synthetic-own", surfaceAt: null, now });
    expect(own).not.toBeNull();
    const blocked = await store.toggleCheck("actor-a", own!.id, "actor-a", now);
    expect(blocked.ok && blocked.applied).toBe(false);
    const closed = await store.close("actor-a", own!.id, "synthetic-resolution", now);
    expect(closed.ok && closed.applied).toBe(true);
    if (closed.ok && closed.applied) {
      expect(closed.item.checkedBy).toBe("actor-a");
      expect(closed.item.resolution).toBe("synthetic-resolution");
    }
    const wake = await store.wake("actor-a", now);
    expect(wake.items).toEqual([]);
    expect(wake.remaining).toBe(0);
    const deferred = await store.defer("actor-a", own!.id, surface("2026-12-01"), now);
    expect(deferred.ok && deferred.applied).toBe(false);
    if (deferred.ok) expect(deferred.item.surfaceAt).toBeNull();

    const hers = await store.addPage({ personaId: "actor-a", author: "actor-b", text: "synthetic-hers", dueAt: null, now });
    const attributed = await store.close("actor-a", hers!.id, null, now);
    expect(attributed.ok && attributed.applied).toBe(true);
    if (attributed.ok && attributed.applied) expect(attributed.item.checkedBy).toBe("actor-a");
    const again = await store.close("actor-a", hers!.id, "later", now);
    expect(again.ok && again.applied).toBe(false);
  });

  it("defers an open item off the wake list and keeps a null surface in front", async () => {
    const { store } = await storeAt();
    let now = Date.parse("2026-11-08T16:00:00.000Z");
    const pushed = await store.addContent({ personaId: "actor-a", text: "synthetic-push", surfaceAt: null, now });
    const dated = await store.addContent({
      personaId: "actor-a",
      text: "synthetic-dated",
      surfaceAt: surface("2026-11-02"),
      now: now + 1,
    });
    now += 2;
    const empty = await store.addPage({ personaId: "actor-a", author: "actor-b", text: "synthetic-empty", dueAt: null, now });
    let wake = await store.wake("actor-a", now);
    expect(wake.items.map((item) => item.id)).toEqual([pushed!.id, empty!.id, dated!.id]);
    await store.defer("actor-a", pushed!.id, surface("2026-11-09"), now);
    wake = await store.wake("actor-a", now);
    expect(wake.items.map((item) => item.id)).toEqual([empty!.id, dated!.id]);
  });

  it("returns ten wake rows and counts the eleventh", async () => {
    const { store } = await storeAt();
    const base = Date.parse("2026-11-08T12:00:00.000Z");
    for (let index = 0; index < 11; index++) {
      await store.addContent({
        personaId: "actor-a",
        text: `synthetic-${index}`,
        surfaceAt: null,
        now: base + index * 60_000,
      });
    }
    const wake = await store.wake("actor-a", base + 11 * 60_000);
    expect(wake.items.map((item) => item.text)).toEqual(Array.from({ length: 10 }, (_, index) => `synthetic-${index}`));
    expect(wake.remaining).toBe(1);
  });

  it("does not spend a wake slot on a checked item or a future surface", async () => {
    const { store } = await storeAt();
    const now = Date.parse("2026-11-08T16:00:00.000Z");
    const kept = await store.addContent({ personaId: "actor-a", text: "synthetic-keep", surfaceAt: null, now });
    const done = await store.addContent({ personaId: "actor-a", text: "synthetic-done", surfaceAt: null, now: now + 1 });
    await store.addContent({ personaId: "actor-a", text: "synthetic-later", surfaceAt: surface("2026-11-20"), now: now + 2 });
    await store.close("actor-a", done!.id, null, now + 3);
    const wake = await store.wake("actor-a", now + 3);
    expect(wake.items.map((item) => item.id)).toEqual([kept!.id]);
    expect(wake.remaining).toBe(0);
  });

  it("a future due with no surface still wakes, and a past due with a future surface does not", async () => {
    const { store } = await storeAt();
    const now = Date.parse("2026-11-08T16:00:00.000Z");
    const page = await store.addPage({
      personaId: "actor-a",
      author: "actor-b",
      text: "future-due",
      dueAt: Date.parse("2026-12-01T15:00:00.000Z"),
      now,
    });
    const owed = await store.addPage({
      personaId: "actor-a",
      author: "actor-a",
      text: "owed-but-not-awake",
      dueAt: Date.parse("2026-11-01T15:00:00.000Z"),
      now,
    });
    await store.defer("actor-a", owed!.id, surface("2026-11-20"), now);
    const early = await store.toggleCheck("actor-a", page!.id, "actor-a", now);
    expect(early.ok && !early.applied && early.reason).toBe("early");
    const wake = await store.wake("actor-a", now);
    expect(wake.items.map((item) => item.text)).toEqual(["future-due"]);
    const pageRows = await store.page("actor-a", now);
    expect(pageRows[0]?.id).toBe(owed!.id);
    expect(pageRows[0]?.bloom).toBe("owed");
    expect(pageRows[0]?.dueAt).toBe(Date.parse("2026-11-01T15:00:00.000Z"));
    expect(pageRows[0]?.surfaceAt).toBe(surface("2026-11-20"));
    const checked = await store.toggleCheck("actor-a", owed!.id, "actor-b", now);
    expect(checked.ok && checked.applied && checked.action).toBe("check");
    const after = await store.wake("actor-a", now);
    expect(after.items.map((item) => item.text)).toEqual(["future-due"]);
  });

  it("keeps personas apart and stores a quote as text", async () => {
    const { db, store } = await storeAt();
    const now = Date.parse("2026-11-08T16:00:00.000Z");
    const mine = await store.addContent({ personaId: "actor-a", text: "'); DROP TABLE companion_promises; --", surfaceAt: null, now });
    await store.addContent({ personaId: "other", text: "other-persona", surfaceAt: null, now });
    const wake = await store.wake("actor-a", now);
    expect(wake.items.map((item) => item.id)).toEqual([mine!.id]);
    const missing = await store.toggleCheck("other", mine!.id, "actor-b", now);
    expect(missing).toEqual({ ok: false, reason: "missing" });
    const names = db.raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'companion_promises'`).all();
    expect(names).toHaveLength(1);
    const stored = db.raw.prepare(`SELECT "text" AS promise_text FROM companion_promises WHERE persona_id = 'actor-a'`).get() as {
      promise_text: string;
    };
    expect(stored.promise_text).toContain("DROP TABLE");
  });

  it("rejects a reply aimed at another persona's row", async () => {
    const { db, store } = await storeAt();
    const now = Date.parse("2026-11-08T16:00:00.000Z");
    const item = await store.addContent({ personaId: "actor-a", text: "with-reply", surfaceAt: null, now });
    const replied = await store.reply("actor-a", item!.id, "actor-b", "heard", now);
    expect(replied.ok && replied.applied).toBe(true);
    if (replied.ok && replied.applied) {
      expect(replied.item.replies).toHaveLength(1);
      expect(replied.item.replies[0]?.author).toBe("actor-b");
    }
    const foreign = await store.reply("other", item!.id, "actor-a", "nope", now);
    expect(foreign).toEqual({ ok: false, reason: "missing" });
    expect(() =>
      db.raw
        .prepare(
          `INSERT INTO companion_promise_replies (id, promise_id, persona_id, author, "text", created_at)
           VALUES ('r-foreign', ?, 'other', 'actor-a', 'nope', '2026-11-08T16:00:00.000Z')`,
        )
        .run(item!.id),
    ).toThrow();
  });

  it("leaves garden, unresolved, and memory-pair rows unchanged", async () => {
    const db = openSyntheticDb();
    db.raw.exec(`
      CREATE TABLE garden_entries (id TEXT PRIMARY KEY, kind TEXT, body TEXT);
      CREATE TABLE unresolved (id TEXT PRIMARY KEY, content TEXT, status TEXT);
      CREATE TABLE memory_pair_checks (a TEXT, b TEXT, verdict TEXT, checked_at TEXT);
      INSERT INTO garden_entries VALUES ('g1', 'promise', 'keep');
      INSERT INTO unresolved VALUES ('u1', 'keep', 'open');
      INSERT INTO memory_pair_checks VALUES ('a', 'b', 'same', '2026-01-01T00:00:00.000Z');
    `);
    await ensurePromiseSchema(db);
    const store = new PromiseStore(db, NY);
    const now = Date.parse("2026-11-08T16:00:00.000Z");
    const item = await store.addPage({ personaId: "actor-a", author: "actor-b", text: "new", dueAt: null, now });
    await store.toggleCheck("actor-a", item!.id, "actor-a", now);
    await store.close("actor-a", item!.id, "no", now);
    expect(db.raw.prepare(`SELECT COUNT(*) AS n FROM garden_entries`).get()).toEqual({ n: 1 });
    expect(db.raw.prepare(`SELECT body FROM garden_entries`).get()).toEqual({ body: "keep" });
    expect(db.raw.prepare(`SELECT content, status FROM unresolved`).get()).toEqual({ content: "keep", status: "open" });
    expect(db.raw.prepare(`SELECT COUNT(*) AS n FROM memory_pair_checks`).get()).toEqual({ n: 1 });
  });
});
