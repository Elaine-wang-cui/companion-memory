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

/** The gentle line, or null when the gap is below the threshold (or the feature is off). */
export function desireGapLine(lastEntryDate: string | null, today: string, threshold: number): string | null {
  if (!(threshold > 0) || !lastEntryDate) return null;
  const gap = daysBetween(lastEntryDate, today);
  if (gap < threshold) return null;
  return `It's been ${gap} days since any desire was recorded (last: ${lastEntryDate}). No pressure — only if it feels true, save_desire is there.`;
}

/**
 * Session-start nudge. Needs the adult feature on (BODY_ENABLED) and DESIRE_GAP_DAYS > 0 (default 3; 0 turns it off).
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
