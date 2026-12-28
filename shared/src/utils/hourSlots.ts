/**
 * Hour slots: the unit attendance is counted in.
 *
 * A coach runs a block (Ruia 6 to 9 am) and players on different plans come
 * in for an hour of it (6 to 7, 7 to 8, 8 to 9). What the academy needs to
 * know is who came in which hour, whatever their plan or batch. So the
 * register groups by hour slot, every record stores the hour it was taken in,
 * and reports count by hour.
 *
 * A slot is keyed "HH:MM-HH:MM" (24-hour, IST, plain hyphen).
 */

export interface HourSlotBatch {
  startTime: string;
  endTime: string;
  timeSlots?: ReadonlyArray<{ startTime?: string | null; endTime?: string | null }> | null;
}

const toMin = (t: string): number => {
  const [h, m] = t.split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
};
const fromMin = (n: number): string =>
  `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;

export function slotKey(startTime: string, endTime: string): string {
  return `${startTime}-${endTime}`;
}

/** Accepts "06:00–07:00", "06:00 - 07:00" or "06:00-07:00"; returns the canonical key, or null. */
export function normaliseSlotKey(raw: string | null | undefined): string | null {
  const m = String(raw ?? '').match(/(\d{1,2}):(\d{2})\s*[-–—]\s*(\d{1,2}):(\d{2})/);
  if (!m) return null;
  return `${m[1].padStart(2, '0')}:${m[2]}-${m[3].padStart(2, '0')}:${m[4]}`;
}

export function slotStart(key: string): string {
  return key.slice(0, 5);
}

/**
 * The hour slots a batch runs. Slots set on the batch win (Admin → Batches →
 * time slots). Otherwise a block longer than an hour that divides into whole
 * hours is split hour by hour (6 to 9 → 6-7, 7-8, 8-9); anything else is one
 * slot covering the whole block.
 */
export function hourSlotsOf(batch: HourSlotBatch): string[] {
  const set = (batch.timeSlots ?? [])
    .filter((s): s is { startTime: string; endTime: string } => !!s.startTime && !!s.endTime);
  if (set.length) {
    return [...set].sort((a, b) => toMin(a.startTime) - toMin(b.startTime))
      .map((s) => slotKey(s.startTime, s.endTime));
  }
  const start = toMin(batch.startTime);
  const end = toMin(batch.endTime);
  const span = end - start;
  if (span > 60 && span % 60 === 0 && span <= 6 * 60) {
    const out: string[] = [];
    for (let t = start; t < end; t += 60) out.push(slotKey(fromMin(t), fromMin(t + 60)));
    return out;
  }
  return [slotKey(batch.startTime, batch.endTime)];
}

/**
 * Which hour a player is in. A batch with one slot needs no answer; otherwise
 * the hour saved on their enrolment (timeSlotStartTime) decides it. Null
 * means the coach has to say, once — the answer is then saved for next time.
 */
export function playerSlot(batch: HourSlotBatch, enrolmentStart: string | null | undefined): string | null {
  const slots = hourSlotsOf(batch);
  if (slots.length === 1) return slots[0];
  if (!enrolmentStart) return null;
  return slots.find((k) => slotStart(k) === enrolmentStart) ?? null;
}

/** "06:00-07:00" → "6 to 7 am"; "11:00-12:30" → "11 am to 12:30 pm"; "17:00-18:00" → "5 to 6 pm". */
export function hourSlotLabel(key: string): string {
  const k = normaliseSlotKey(key);
  if (!k) return key;
  const part = (t: string) => {
    const [h, m] = t.split(':').map(Number);
    const h12 = h % 12 === 0 ? 12 : h % 12;
    return { text: m ? `${h12}:${String(m).padStart(2, '0')}` : `${h12}`, ampm: h < 12 ? 'am' : 'pm' };
  };
  const a = part(k.slice(0, 5));
  const b = part(k.slice(6));
  return a.ampm === b.ampm ? `${a.text} to ${b.text} ${b.ampm}` : `${a.text} ${a.ampm} to ${b.text} ${b.ampm}`;
}

/** Sort slot keys by start time. */
export function compareSlots(a: string, b: string): number {
  return toMin(slotStart(a)) - toMin(slotStart(b)) || a.localeCompare(b);
}

export interface HourSummaryRow {
  centreId: string;
  hour: string;
  /** Days this hour had players recorded. */
  days: number;
  /** Player visits over those days. */
  total: number;
  /** Average players per day it ran, one decimal. */
  average: number;
  busiest: { date: string; players: number } | null;
}

/**
 * Players per hour slot per centre over a set of daily summaries (one month
 * of /attendanceDaily). Days are counted per centre and hour, so an hour that
 * only runs on weekends averages over weekends.
 */
export function summariseHours(
  days: ReadonlyArray<{ date: string; sessions: ReadonlyArray<{ centreId: string; byHour?: Record<string, number> }> }>,
): HourSummaryRow[] {
  const acc = new Map<string, { centreId: string; hour: string; perDay: Map<string, number> }>();
  for (const d of days) {
    for (const s of d.sessions) {
      for (const [h, n] of Object.entries(s.byHour ?? {})) {
        const hour = normaliseSlotKey(h) ?? h;
        const k = `${s.centreId}|${hour}`;
        const a = acc.get(k) ?? { centreId: s.centreId, hour, perDay: new Map() };
        a.perDay.set(d.date, (a.perDay.get(d.date) ?? 0) + n);
        acc.set(k, a);
      }
    }
  }
  return Array.from(acc.values()).map(({ centreId, hour, perDay }) => {
    const entries = Array.from(perDay.entries()).filter(([, n]) => n > 0);
    const total = entries.reduce((t, [, n]) => t + n, 0);
    const top = entries.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
    return {
      centreId, hour, days: entries.length, total,
      average: entries.length ? Math.round((total / entries.length) * 10) / 10 : 0,
      busiest: top ? { date: top[0], players: top[1] } : null,
    };
  }).filter((r) => r.days > 0)
    .sort((a, b) => a.centreId.localeCompare(b.centreId) || compareSlots(a.hour, b.hour));
}
