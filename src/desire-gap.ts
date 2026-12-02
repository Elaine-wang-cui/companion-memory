import { CFG, localShift } from "./config";
import { ensureDesireSchema } from "./desire";
import type { MemoryDb } from "./types";

const DAY_MS = 86_400_000;

/** Whole local days between two YYYY-MM-DD dates (never negative). */
export function daysBetween(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.max(0, Math.round((b - a) / DAY_MS));
}

/**
 * Consecutive blank local days ending yesterday (today is the new session, not counted).
 * Last entry yesterday → 0; last entry the day before yesterday → 1 (yesterday was blank).
 */
export function blankDays(lastEntryDate: string, today: string): number {
  return Math.max(0, daysBetween(lastEntryDate, today) - 1);
}

/**
 * The gentle line, or null when fewer than `threshold` days ending yesterday were blank (or the feature is off).
 * 1 blank day → yesterday wording; 2+ → "It's been N days since any desire was recorded." (N = days since the last entry).
 */
export function desireGapLine(lastEntryDate: string | null, today: string, threshold: number): string | null {
  if (!(threshold > 0) || !lastEntryDate) return null;
  const blank = blankDays(lastEntryDate, today);
  if (blank < threshold) return null;
  if (blank === 1) return "No desire was recorded yesterday.";
  return `It's been ${daysBetween(lastEntryDate, today)} days since any desire was recorded.`;
}

/**
 * Session-start nudge. Needs the adult feature on (BODY_ENABLED) and DESIRE_GAP_DAYS > 0 (default 1; 0 turns it off).
 * A persona that has never recorded a desire is not nudged. Failures never break session start.
 */
export async function desireGapNote(db: MemoryDb, personaId: string, nowMs = Date.now()): Promise<string | null> {
  if (!CFG.adult || !(CFG.desireGapDays > 0)) return null;
  try {
    await ensureDesireSchema(db);
    const row = await db
      .prepare(`SELECT MAX(entry_date) AS last FROM desire_logs WHERE persona_id = ?`)
      .bind(personaId)
      .first<{ last: string | null }>();
    return desireGapLine(row?.last ?? null, localShift(nowMs).toISOString().slice(0, 10), CFG.desireGapDays);
  } catch {
    return null;
  }
}
