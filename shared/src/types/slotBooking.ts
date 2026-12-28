import type { YearMonth } from './common.js';

export const SlotBookingStatus = {
  PENDING_PAYMENT: 'PENDING_PAYMENT',
  PENDING_VERIFICATION: 'PENDING_VERIFICATION',
  CONFIRMED: 'CONFIRMED',
  REJECTED: 'REJECTED',
  EXPIRED: 'EXPIRED',
} as const;
export type SlotBookingStatus = (typeof SlotBookingStatus)[keyof typeof SlotBookingStatus];

export const SlotPlanType = {
  TWO_DAY: 'TWO_DAY',
  THREE_DAY: 'THREE_DAY',
  FOUR_DAY: 'FOUR_DAY',
  GAMES_DAY: 'GAMES_DAY',
  COMPLETE_BUNDLE: 'COMPLETE_BUNDLE',
} as const;
export type SlotPlanType = (typeof SlotPlanType)[keyof typeof SlotPlanType];

/**
 * Tue & Thu run only the 6–7 AM session, tracked as its own bookable slot with
 * its own capacity (distinct from the Mon/Wed/Fri 6–7 AM band).
 */
export const TUE_THU_SLOT = '06:00-07:00-tt';
export function isTueThuSlot(slot: string): boolean {
  return slot === TUE_THU_SLOT;
}

export interface SlotBookingDocument {
  id: string;
  centreId: string;
  /** First month this booking covers. For monthly, the only month. */
  month: YearMonth;

  /**
   * Every month this booking covers, e.g. ['2026-09','2026-10','2026-11'] for
   * a quarterly booking.
   *
   * Exists because the roster query is per-month. A quarterly booking is filed
   * under a single `month`, so querying month == '2026-10' would drop that
   * participant off October's roster entirely and the coach could not mark
   * their attendance. Rosters therefore query
   * where('coversMonths','array-contains', month) instead.
   *
   * Always includes `month`, so monthly bookings have exactly one entry and
   * behave identically. Bookings written before quarterly existed have no
   * such field and are backfilled to [month] — see backfillSlotBookingCoverage.
   */
  coversMonths: YearMonth[];

  participantName: string;
  /**
   * The student this booking is for.
   *
   * The /fees flow has always known it — the payer picks their child from the
   * autocomplete before paying — but it was not written here, which severed
   * the booking from every other record about that student. Without it a Ruia
   * booking cannot become an enrolment, cannot appear on a batch roster,
   * cannot be marked present against a student, and cannot be reconciled
   * against fees. Matching on name instead is how the wrong child gets
   * credited.
   *
   * Null on bookings written before this field existed, and on any taken by
   * hand for someone with no student record yet.
   */
  studentId: string | null;
  /**
   * Phone and email are NOT here — they live in the private subcollection
   * below. This document is world-readable so /fees can show live slot counts
   * and who's booked, which meant every parent's phone number and email were
   * readable by anyone who queried the collection.
   *
   * A name on a public booking list is the feature; a phone number is not.
   */

  planType: SlotPlanType;
  timeSlot: string;
  /**
   * Which weekdays this participant will actually attend (0=Sun … 6=Sat).
   * Captured at booking time so a daily roster (who's on court on which day,
   * in which slot) can be built without phoning every parent. For plans where
   * the days are fixed (3-day, Games Day, Bundle) this is derived
   * automatically; only 2-day and 4-day present a choice.
   */
  selectedDays: number[];
  amountPaise: number;

  status: SlotBookingStatus;
  upiTransactionId: string | null;

  verifiedBy: string | null;
  verifiedAt: string | null;
  rejectionReason: string | null;

  createdAt: string;
  updatedAt: string;
}

/**
 * Contact details for a booking — stored at
 * `slotBookings/{id}/private/contact`, readable only by an admin.
 *
 * A subcollection rather than fields on the parent because Firestore rules
 * are all-or-nothing per document: there is no way to allow reading some
 * fields of a document and not others. Splitting the document is the only
 * way to keep the public slot list working while protecting the PII.
 */
export interface SlotBookingContact {
  participantPhone: string;
  participantEmail: string | null;
}

/** Path of the private contact document for a booking. */
export function slotBookingContactPath(bookingId: string): string {
  return `slotBookings/${bookingId}/private/contact`;
}

export interface SlotBookingConfig {
  centreId: string;
  weekdayCapacity: number;
  saturdayCapacity: number;
  isOpen: boolean;
  closedSlots: string[];
  /**
   * ISO timestamp before which bookings are not accepted — lets a booking
   * window be announced ("opens 9:30 PM tonight") and unlock on its own,
   * with no one needing to flip a switch at the exact minute.
   *
   * null / absent = no scheduled gate, behave as before. `isOpen` stays the
   * master kill switch and is checked independently, so setting it false
   * closes bookings immediately regardless of this value.
   *
   * Note: evaluated against the visitor's device clock, so a badly-set phone
   * clock can be a few minutes out either way. Good enough for announcing a
   * window; it is not a security boundary.
   */
  openAt: string | null;

  /**
   * Per-month opening times, e.g. { '2026-10': '2026-09-25T21:30:00+05:30' }.
   *
   * `openAt` alone cannot express a recurring monthly window: it is a single
   * global timestamp, so setting a future one to gate October would also
   * block September bookings that should still be open. Keying by the month
   * being booked scopes the gate to exactly that month.
   *
   * Populated automatically — see the scheduled slot-window function. A month
   * with no entry falls back to `openAt`, so existing behaviour is unchanged.
   */
  openAtByMonth?: Record<string, string> | null;

  /** Auto-schedule the next month's window. Off unless explicitly enabled. */
  autoOpenEnabled?: boolean | null;
  /** Day of the PRECEDING month that bookings open. Defaults to 25. */
  autoOpenDayOfMonth?: number | null;
  /** Opening time on that day, "HH:mm" IST. Defaults to "21:30". */
  autoOpenTime?: string | null;

  updatedAt: string;
  updatedBy: string | null;
}

export const DEFAULT_SLOT_CONFIG: Omit<SlotBookingConfig, 'centreId' | 'updatedAt' | 'updatedBy'> = {
  weekdayCapacity: 8,
  saturdayCapacity: 8,
  isOpen: true,
  closedSlots: [],
  openAt: null,
};

/**
 * Whether bookings are currently accepted, given the config and "now".
 * Both the /fees flow and the standalone /book portal call this so they can
 * never disagree about whether the window is open.
 *
 * `isOpen: false` closes immediately regardless of openAt (master kill switch).
 * A missing or unparseable `openAt` means no scheduled gate — fails open, so a
 * typo can never lock everyone out.
 */
export function isBookingWindowOpen(
  config:
    | { isOpen: boolean; openAt: string | null; openAtByMonth?: Record<string, string> | null }
    | null
    | undefined,
  now: Date = new Date(),
  targetMonth?: string,
): boolean {
  if (!config) return true;             // config not loaded yet — don't block
  if (!config.isOpen) return false;     // manual kill switch wins

  // A month-specific gate wins over the global one, so scheduling October's
  // opening can never close September.
  const perMonth = targetMonth ? config.openAtByMonth?.[targetMonth] : undefined;
  const gate = perMonth ?? config.openAt;

  if (!gate) return true;               // no scheduled gate
  const opens = new Date(gate);
  if (isNaN(opens.getTime())) return true; // unparseable → treat as no gate
  return now.getTime() >= opens.getTime();
}

/**
 * When bookings for `bookingMonth` should open, given the auto-open rule.
 * Returns an IST ISO timestamp on the configured day of the PRECEDING month —
 * the same day /fees starts filing bookings under the new month.
 */
export function computeAutoOpenAt(
  bookingMonth: string,
  dayOfMonth = 25,
  time = '21:30',
): string {
  const [y, m] = bookingMonth.split('-').map(Number);
  // Preceding month.
  const prev = new Date(y, m - 2, 1);
  const day = Math.min(28, Math.max(1, dayOfMonth));
  const [hh, mm] = time.split(':');
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${prev.getFullYear()}-${pad(prev.getMonth() + 1)}-${pad(day)}` +
         `T${pad(Number(hh) || 0)}:${pad(Number(mm) || 0)}:00+05:30`;
}

/**
 * Which weekdays a Ruia plan covers, and how many the participant chooses.
 * `fixed` plans have no choice to make (choices.length === pick) so the UI
 * derives them silently; the rest need a day picker.
 *
 * Day numbers follow JS convention: 0=Sun, 1=Mon … 6=Sat.
 * Mon/Wed/Fri run the full 6–9 AM band; Tue/Thu run only the 6–7 AM session.
 */
export interface SlotPlanDays {
  choices: number[];
  pick: number;
  fixed: boolean;
}

export function getSlotPlanDays(planType: SlotPlanType): SlotPlanDays {
  const spec: Record<string, { choices: number[]; pick: number }> = {
    // Tue & Thu now also run a 6–7 AM session, so a 2-day plan can be any mix
    // of Mon/Wed/Fri and Tue/Thu (e.g. both Tue+Thu, or one of each).
    [SlotPlanType.TWO_DAY]:         { choices: [1, 2, 3, 4, 5],    pick: 2 },
    [SlotPlanType.THREE_DAY]:       { choices: [1, 3, 5],          pick: 3 },
    [SlotPlanType.FOUR_DAY]:        { choices: [1, 2, 3, 4, 5],    pick: 4 },
    [SlotPlanType.GAMES_DAY]:       { choices: [6],                pick: 1 },
    [SlotPlanType.COMPLETE_BUNDLE]: { choices: [1, 3, 5, 6],       pick: 4 },
  };
  const s = spec[planType] ?? { choices: [], pick: 0 };
  return { ...s, fixed: s.choices.length === s.pick };
}

export interface SlotPlanConfig {
  planType: SlotPlanType;
  label: string;
  description: string;
  amountPaise: number;
  days: string;
  timeSlots: string[];
  includesWeekday: boolean;
  includesSaturday: boolean;
}

export const SLOT_PLANS: SlotPlanConfig[] = [
  {
    planType: SlotPlanType.TWO_DAY,
    label: '2 Days / Week',
    description: 'Pick any 2 days — Mon/Wed/Fri, or Tue & Thu (6–7 AM)',
    amountPaise: 300_000,
    days: 'Any 2 of Mon–Fri',
    // Mon/Wed/Fri offer all 3 bands; Tue/Thu only run 6–7 AM (its own slot).
    timeSlots: ['06:00-07:00', '07:00-08:00', '08:00-09:00', TUE_THU_SLOT],
    includesWeekday: true,
    includesSaturday: false,
  },
  {
    planType: SlotPlanType.THREE_DAY,
    label: '3 Days / Week',
    description: 'Mon, Wed & Fri sessions',
    amountPaise: 400_000,
    days: 'Mon, Wed, Fri',
    timeSlots: ['06:00-07:00', '07:00-08:00', '08:00-09:00'],
    includesWeekday: true,
    includesSaturday: false,
  },
  {
    planType: SlotPlanType.FOUR_DAY,
    label: '4 Days / Week',
    description: 'Any 4 mornings, Mon–Fri',
    amountPaise: 450_000,
    days: 'Any 4 of Mon–Fri',
    // Mon/Wed/Fri run 6–9 AM; Tue/Thu run only 6–7 AM (its own slot).
    timeSlots: ['06:00-07:00', '07:00-08:00', '08:00-09:00', TUE_THU_SLOT],
    includesWeekday: true,
    includesSaturday: false,
  },
  {
    planType: SlotPlanType.GAMES_DAY,
    label: 'Games Day (Saturday)',
    description: 'Saturday games & match practice',
    amountPaise: 150_000,
    days: 'Saturday',
    timeSlots: ['07:00-09:00'],
    includesWeekday: false,
    includesSaturday: true,
  },
  {
    planType: SlotPlanType.COMPLETE_BUNDLE,
    label: 'Complete Bundle',
    description: 'Mon, Wed, Fri + Saturday Games Day',
    amountPaise: 550_000,
    days: 'Mon, Wed, Fri + Saturday',
    timeSlots: ['06:00-07:00', '07:00-08:00', '08:00-09:00'],
    includesWeekday: true,
    includesSaturday: true,
  },
];

/**
 * Ruia months charged at half price because the courts were open for only
 * part of the month (renovation, reopened 16 Dec 2026). Month → the dates it
 * covers, shown next to the price.
 */
export const RUIA_HALF_PRICE_MONTHS: Record<string, string> = {
  '2026-12': '16 to 31 Dec',
};

/** What a Ruia plan costs for a given fee month, in paise (whole rupees). */
export function slotPlanPricePaise(plan: Pick<SlotPlanConfig, 'amountPaise'>, month: string): number {
  return RUIA_HALF_PRICE_MONTHS[month]
    ? Math.round(plan.amountPaise / 200) * 100
    : plan.amountPaise;
}

// ── Bookings → batches ───────────────────────────────────────────────────────

/**
 * How many sessions a week each plan buys.
 *
 * The batch side of the house thinks in `daysPerWeek` frequency plans; the
 * booking side thinks in plan types. This is the one place the two vocabularies
 * are reconciled, so a mismatch shows up here rather than in four call sites.
 *
 * COMPLETE_BUNDLE is 3 weekday mornings PLUS Saturday, which is two different
 * batches at Ruia, so it has no single answer — see resolveBookingBatchIds.
 */
export const SLOT_PLAN_DAYS_PER_WEEK: Record<string, number | null> = {
  TWO_DAY: 2,
  THREE_DAY: 3,
  FOUR_DAY: 4,
  GAMES_DAY: 1,
  COMPLETE_BUNDLE: null,
};

/** Plans that include a Saturday Games Day session. */
export const SLOT_PLANS_WITH_SATURDAY = new Set(['GAMES_DAY', 'COMPLETE_BUNDLE']);
/** Plans that include weekday morning sessions. */
export const SLOT_PLANS_WITH_WEEKDAYS = new Set(['TWO_DAY', 'THREE_DAY', 'FOUR_DAY', 'COMPLETE_BUNDLE']);

export interface BatchLike {
  id: string;
  centreId: string;
  status: string;
  offeredDays: number[];
  frequencyPlans: { daysPerWeek: number; monthlyFeePaise: number }[];
  slotPlanTypes?: string[];
  startTime: string;
}

export interface BookingLike {
  planType: string;
  timeSlot: string;
  selectedDays: number[];
}

/**
 * Which batch (or batches) a booking belongs in.
 *
 * Resolution order matters:
 *
 *  1. An explicit `slotPlanTypes` on the batch wins. That is an operator
 *     saying "this batch takes these bookings", and it should never be
 *     second-guessed by a heuristic.
 *  2. Otherwise fall back to matching the plan's days-per-week against the
 *     batch's frequency plans, split on the weekday/Saturday line so a Games
 *     Day booking cannot land in a weekday batch.
 *
 * Returns EVERY match. A Complete Bundle genuinely belongs in two batches —
 * weekday mornings and Saturday games — and collapsing that to one would drop
 * the person off one of the two rosters they have paid for.
 *
 * An empty result is a real answer: no batch serves this plan. Callers should
 * report it rather than picking the nearest thing.
 */
export function resolveBookingBatchIds(booking: BookingLike, batches: BatchLike[]): string[] {
  const active = batches.filter((b) => b.status === 'ACTIVE');

  const declared = active.filter((b) => (b.slotPlanTypes ?? []).includes(booking.planType));
  if (declared.length > 0) return declared.map((b) => b.id);

  const wantsSaturday = SLOT_PLANS_WITH_SATURDAY.has(booking.planType);
  const wantsWeekdays = SLOT_PLANS_WITH_WEEKDAYS.has(booking.planType);
  const days = SLOT_PLAN_DAYS_PER_WEEK[booking.planType] ?? null;
  const tueThu = isTueThuSlot(booking.timeSlot);

  const out: string[] = [];

  if (wantsWeekdays) {
    // Weekday batches run Mon–Fri; the Tue/Thu band is its own batch, so a
    // Tue/Thu booking must not be offered a Mon-Wed-Fri batch and vice versa.
    const weekdayBatches = active.filter((b) => b.offeredDays.some((d) => d >= 1 && d <= 5));
    const matching = weekdayBatches.filter((b) => {
      const servesTueThu = b.offeredDays.includes(2) && b.offeredDays.includes(4)
        && !b.offeredDays.includes(1) && !b.offeredDays.includes(3);
      if (tueThu !== servesTueThu) return false;
      // Complete Bundle's weekday half is three mornings.
      const want = days ?? 3;
      return b.frequencyPlans.some((p) => p.daysPerWeek === want);
    });
    out.push(...matching.map((b) => b.id));
  }

  if (wantsSaturday) {
    const satBatches = active.filter(
      (b) => b.offeredDays.includes(6) && !b.offeredDays.some((d) => d >= 1 && d <= 5),
    );
    out.push(...satBatches.map((b) => b.id));
  }

  return Array.from(new Set(out));
}

/**
 * The weekdays a booking actually attends in a given batch.
 *
 * A Complete Bundle carries Mon/Wed/Fri AND Saturday in one `selectedDays`,
 * but the Saturday batch must not list them as attending on Wednesday. Split
 * the booking's days by what the batch actually runs.
 */
export function bookingDaysForBatch(booking: BookingLike, batch: BatchLike): number[] {
  const offered = new Set(batch.offeredDays);
  // Fixed-day plans (3 days = Mon/Wed/Fri) may carry no saved days.
  const days = bookingDays(booking).filter((d) => offered.has(d));
  // Games Day bookings often carry no explicit days — the plan IS Saturday.
  if (days.length === 0 && SLOT_PLANS_WITH_SATURDAY.has(booking.planType) && offered.has(6)) {
    return [6];
  }
  return days;
}

/** "06:00-07:00" / "06:00-07:00-tt" → "06:00". Null when there is no band. */
export function slotStartTime(timeSlot: string): string | null {
  const m = /^(\d{2}:\d{2})/.exec(timeSlot);
  return m ? m[1] : null;
}

/**
 * The months a slot booking covers, checked on the server: just its own
 * month, or three months in a row starting with it (a 3-month plan).
 * Anything else is refused (null), so a booking can never claim months its
 * opening time doesn't allow.
 */
export function bookingCoverMonths(month: string, raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return [month];
  const list = raw.map(String);
  if (list.length !== 1 && list.length !== 3) return null;
  let m = month;
  for (let i = 0; i < list.length; i++) {
    if (list[i] !== m) return null;
    const [y, mo] = m.split('-').map(Number);
    const d = new Date(y, mo, 1);
    m = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  }
  return list;
}

// ── Seats per slot per day ──────────────────────────────────────────────────
// A slot's limit is per day: "no more than 8 in the 7 to 8 am batch on a
// Wednesday". A 2-day player on Mon/Wed takes a Monday seat and a Wednesday
// seat, not a seat on every day.

export const RUIA_SATURDAY_SLOT = '07:00-09:00';

/** The weekdays a slot runs (0 = Sun … 6 = Sat). */
export function slotRunDays(slot: string): number[] {
  if (slot === RUIA_SATURDAY_SLOT) return [6];
  if (isTueThuSlot(slot)) return [2, 4];
  return [1, 3, 5];
}

interface SeatBooking { planType: string; timeSlot?: string | null; selectedDays?: number[] | null }

/** The days a booking attends: what was chosen, or the plan's fixed days. */
export function bookingDays(b: SeatBooking): number[] {
  const chosen = (b.selectedDays ?? []).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6);
  if (chosen.length) return chosen;
  // A plan with no choice (3 days = Mon/Wed/Fri, Games Day = Sat) attends its
  // fixed days. A plan with a choice and none saved: unknown, counted nowhere.
  const pd = getSlotPlanDays(b.planType as SlotPlanType);
  return pd.fixed ? pd.choices : [];
}

/** Whether a booking sits in this slot at all (same rule as the fees page). */
export function bookingInSlot(b: SeatBooking, slot: string): boolean {
  if (slot === RUIA_SATURDAY_SLOT) return b.planType === 'COMPLETE_BUNDLE' || b.planType === 'GAMES_DAY';
  if (!['TWO_DAY', 'THREE_DAY', 'FOUR_DAY', 'COMPLETE_BUNDLE'].includes(b.planType)) return false;
  // Tue/Thu run only 6 to 7 am, so anyone attending a Tuesday or Thursday is
  // in that batch on those days, whatever band they picked for Mon/Wed/Fri.
  if (isTueThuSlot(slot)) return b.timeSlot === slot || bookingDays(b).some((d) => d === 2 || d === 4);
  return b.timeSlot === slot;
}

/** Players booked in a slot on each day it runs. */
export function slotDayCounts(bookings: readonly SeatBooking[], slot: string): Record<number, number> {
  const run = slotRunDays(slot);
  const out: Record<number, number> = Object.fromEntries(run.map((d) => [d, 0]));
  for (const b of bookings) {
    if (!bookingInSlot(b, slot)) continue;
    for (const d of bookingDays(b)) if (run.includes(d)) out[d] += 1;
  }
  return out;
}

/** Of the days asked for, the ones where this slot is already full. */
export function fullDaysFor(bookings: readonly SeatBooking[], slot: string, days: readonly number[], cap: number): number[] {
  const counts = slotDayCounts(bookings, slot);
  const run = slotRunDays(slot);
  const wanted = (days.length ? days : run).filter((d) => run.includes(d));
  return wanted.filter((d) => (counts[d] ?? 0) >= cap);
}

export const DAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
