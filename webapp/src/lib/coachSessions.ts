/**
 * A coach's month at a glance: sessions that count towards payroll, sessions
 * marked not held, and scheduled days with no register saved.
 *
 * "Counted" uses the same rule as the payroll job (functions/src/payroll/
 * autoPayroll.ts): the register was saved, the session is not marked not
 * held, and the coach is among those who saved it.
 */

import { batchEndTime, centreClosureOn, creditedCoachUid, istWallClockMs, REGISTER_ON_TIME_MINUTES } from '@bba/shared';

export interface CoachBatchLite {
  id: string;
  name: string;
  centreId: string;
  offeredDays: readonly number[];
  startTime: string;
  endTime: string;
  timeSlots?: ReadonlyArray<{ startTime?: string | null; endTime?: string | null }> | null;
  coachIds?: readonly string[];
}

export interface CoachSessionLite {
  batchId: string;
  sessionDate: string;
  cancelled: boolean;
  cancellationReason?: string | null;
  firstTakenAt?: string | null;
  endedAt?: string | null;
  coachIds: readonly string[];
  takenBy?: string | null;
  takenByRole?: string | null;
}

export type TodayStatus = 'SAVED' | 'NOT_HELD' | 'DUE' | 'UPCOMING' | 'CLOSED';

export interface CoachMonthSummary {
  counted: number;
  countedByBatch: { batchName: string; sessions: number }[];
  onTime: number;
  notHeld: number;
  /** Scheduled, already over, and no register saved (most recent first). */
  missing: { batchId: string; batchName: string; date: string }[];
  today: { batch: CoachBatchLite; status: TodayStatus; detail: string | null }[];
}

function datesFrom(monthStart: string, today: string): string[] {
  const out: string[] = [];
  const d = new Date(`${monthStart}T00:00:00Z`);
  const end = new Date(`${today}T00:00:00Z`);
  while (d <= end) { out.push(d.toISOString().slice(0, 10)); d.setUTCDate(d.getUTCDate() + 1); }
  return out;
}

export function summariseCoachMonth(input: {
  uid: string;
  batches: readonly CoachBatchLite[];
  sessions: readonly CoachSessionLite[];
  /** centreId → centre code, for closures. */
  centreCodes: ReadonlyMap<string, string | null | undefined>;
  /** IST today, YYYY-MM-DD. */
  today: string;
  nowMs: number;
}): CoachMonthSummary {
  const { uid, batches, sessions, centreCodes, today, nowMs } = input;
  const byKey = new Map(sessions.map((s) => [`${s.batchId}|${s.sessionDate}`, s]));
  const taken = (s: CoachSessionLite | undefined) => !!s && !s.cancelled && !!(s.firstTakenAt || s.endedAt);

  const out: CoachMonthSummary = { counted: 0, countedByBatch: [], onTime: 0, notHeld: 0, missing: [], today: [] };

  for (const b of batches) {
    let n = 0;
    const end = batchEndTime(b);
    for (const date of datesFrom(`${today.slice(0, 7)}-01`, today)) {
      const s = byKey.get(`${b.id}|${date}`);
      const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
      const closed = !!centreClosureOn(centreCodes.get(b.centreId), date);
      const scheduled = b.offeredDays.includes(weekday) && !closed;
      const endMs = istWallClockMs(date, end);

      if (s?.cancelled) out.notHeld++;
      if (taken(s) && creditedCoachUid(s!, b.coachIds ?? []) === uid) {
        n++;
        const at = Date.parse((s!.firstTakenAt ?? s!.endedAt)!);
        if ((at - endMs) / 60_000 <= REGISTER_ON_TIME_MINUTES) out.onTime++;
      }
      if (date === today) {
        if (closed && !s) out.today.push({ batch: b, status: 'CLOSED', detail: centreClosureOn(centreCodes.get(b.centreId), date)!.reason });
        else if (s?.cancelled) out.today.push({ batch: b, status: 'NOT_HELD', detail: s.cancellationReason ?? null });
        else if (taken(s)) out.today.push({ batch: b, status: 'SAVED', detail: s!.firstTakenAt ?? s!.endedAt ?? null });
        else if (scheduled) out.today.push({ batch: b, status: nowMs >= istWallClockMs(date, b.startTime || '00:00') ? 'DUE' : 'UPCOMING', detail: null });
      } else if (scheduled && !s) {
        out.missing.push({ batchId: b.id, batchName: b.name, date });
      } else if (scheduled && s && !s.cancelled && !taken(s)) {
        out.missing.push({ batchId: b.id, batchName: b.name, date });
      }
    }
    out.counted += n;
    if (n > 0) out.countedByBatch.push({ batchName: b.name, sessions: n });
  }
  out.missing.sort((a, b) => b.date.localeCompare(a.date));
  out.today.sort((a, b) => a.batch.startTime.localeCompare(b.batch.startTime));
  return out;
}

// ── Live session state (coach live bar / home) ──────────────────────────────

/** Fired by the register after a save, so the coach's live bar updates at once. */
export const REGISTER_SAVED_EVENT = 'bba:register-saved';

/** Show "starting soon" this long before a batch starts. */
export const LIVE_SOON_MINUTES = 30;

export type LivePhase = 'LATER' | 'SOON' | 'LIVE' | 'DUE' | 'OVERDUE' | 'SAVED' | 'NOT_HELD' | 'CLOSED' | 'OFF';

export interface LiveState {
  phase: LivePhase;
  /** When the batch starts / ends, and the on-time deadline (ms). */
  startMs: number;
  endMs: number;
  deadlineMs: number;
  /** The hour slot running now, during LIVE (e.g. "07:00-08:00"). */
  currentHour: string | null;
  /** Minutes to the next thing that matters: start, end, or the deadline. */
  minutesLeft: number | null;
  /** Register already saved today (it can still be updated while live). */
  savedAt: string | null;
}

/**
 * Where a batch stands for the coach right now. The deadline is the same
 * on-time rule payroll and the nightly email use (REGISTER_ON_TIME_MINUTES
 * after the batch ends), so the countdown never disagrees with the report.
 * A register saved during the session keeps it LIVE: players still arrive.
 */
export function liveState(input: {
  batch: { startTime: string; endTime: string; offeredDays: readonly number[]; timeSlots?: ReadonlyArray<{ startTime?: string | null; endTime?: string | null }> | null };
  date: string;
  nowMs: number;
  session?: { cancelled?: boolean; firstTakenAt?: string | null; endedAt?: string | null } | null;
  closed?: boolean;
  hours?: readonly string[];
}): LiveState {
  const { batch, date, nowMs, session } = input;
  const startMs = istWallClockMs(date, batch.startTime || '00:00');
  const endMs = istWallClockMs(date, batchEndTime(batch));
  const deadlineMs = endMs + REGISTER_ON_TIME_MINUTES * 60_000;
  const savedAt = session && !session.cancelled ? (session.firstTakenAt ?? session.endedAt ?? null) : null;
  const base = { startMs, endMs, deadlineMs, currentHour: null as string | null, minutesLeft: null as number | null, savedAt };
  const mins = (ms: number) => Math.max(0, Math.ceil((ms - nowMs) / 60_000));
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();

  if (input.closed) return { ...base, phase: 'CLOSED' };
  if (!batch.offeredDays.includes(weekday)) return { ...base, phase: 'OFF' };
  if (session?.cancelled) return { ...base, phase: 'NOT_HELD' };
  if (nowMs >= startMs && nowMs < endMs) {
    const hhmm = new Date(nowMs + 5.5 * 3_600_000).toISOString().slice(11, 16);
    const currentHour = (input.hours ?? []).find((h) => h.slice(0, 5) <= hhmm && hhmm < h.slice(6)) ?? null;
    return { ...base, phase: 'LIVE', currentHour, minutesLeft: mins(endMs) };
  }
  if (nowMs < startMs) {
    const soon = startMs - nowMs <= LIVE_SOON_MINUTES * 60_000;
    return { ...base, phase: soon ? 'SOON' : 'LATER', minutesLeft: mins(startMs) };
  }
  if (savedAt) return { ...base, phase: 'SAVED' };
  return nowMs < deadlineMs
    ? { ...base, phase: 'DUE', minutesLeft: mins(deadlineMs) }
    : { ...base, phase: 'OVERDUE', minutesLeft: null };
}

/** "1h 20m", "45 min". */
export function formatMinutes(m: number): string {
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const r = m % 60;
  return r ? `${h}h ${r}m` : `${h}h`;
}
