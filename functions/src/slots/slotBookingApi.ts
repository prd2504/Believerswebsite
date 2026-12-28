/**
 * Slot booking writes, moved server-side to get phone numbers out of public
 * reach.
 *
 * The booking document is world-readable — that's deliberate, it's what lets
 * /fees show live slot counts and who has booked. But it also carried
 * participantPhone and participantEmail, so anyone who queried the collection
 * could dump every parent's contact details.
 *
 * Firestore rules are all-or-nothing per document: there is no way to allow
 * reading a document's name but not its phone number. So contact details move
 * to `slotBookings/{id}/private/contact`, which only an admin can read.
 *
 * That in turn means the public page can no longer create bookings directly
 * (it would need to write the private doc) nor run the duplicate check (it
 * queried by phone). Both now happen here, where the phone never leaves the
 * server.
 */

import { onRequest } from 'firebase-functions/v2/https';
import { logger } from 'firebase-functions';
import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../admin.js';
import { config } from '../config.js';
import { checkRateLimit } from '../fees/rateLimiter.js';
import { requireAdminLike } from '../http/requireAdmin.js';
import {
  bookingCoverMonths, isBookingWindowOpen, paymentCoversMonth, SLOT_PLANS, RUIA_SLOT_BOOKING_CENTRE_ID as RUIA_SLOT_CENTRE,
  bookingDays, fullDaysFor, RUIA_SATURDAY_SLOT, DAY_SHORT,
} from '@bba/shared';

const REGION = 'asia-south1';

const PLAN_TYPES = ['TWO_DAY', 'THREE_DAY', 'FOUR_DAY', 'GAMES_DAY', 'COMPLETE_BUNDLE'];
const DEAD_STATUSES = new Set(['REJECTED', 'EXPIRED']);
/** A phone clock a few minutes fast must not lose a parent their booking at the opening minute. */
const OPENING_GRACE_MS = 5 * 60 * 1000;

function normPhone(s: unknown): string {
  const d = String(s ?? '').replace(/\D/g, '');
  return d.length === 12 && d.startsWith('91') ? d.slice(2) : d;
}

interface BookingAsk {
  centreId: string;
  month: string;
  planType: string;
  timeSlot: string;
  phone: string;
  studentId: string | null;
  coversMonths: string[];
  selectedDays: number[];
}

type BookingVerdict =
  | { kind: 'bad'; status: number; error: string }
  | { kind: 'duplicate'; bookingId: string }
  | { kind: 'ok'; overCapacity: boolean; fullNote: string | null };

const validCovers = bookingCoverMonths;

/**
 * Every rule a booking must pass, in one place, used both by the check the
 * page runs BEFORE the parent pays and by the booking itself — so a booking
 * the check allowed is never refused after the money has moved.
 */
async function evaluateBooking(a: BookingAsk): Promise<BookingVerdict> {
  const plan = SLOT_PLANS.find((p) => p.planType === a.planType);
  if (!plan) return { kind: 'bad', status: 400, error: 'Unknown plan' };
  if (a.timeSlot && !plan.timeSlots.includes(a.timeSlot)) {
    return { kind: 'bad', status: 400, error: 'That time slot is not part of this plan. Go back and pick another.' };
  }

  const cfgSnap = await db.collection('slotBookingConfig').doc(a.centreId).get();
  const cfg = cfgSnap.exists ? cfgSnap.data()! : null;
  if (cfg) {
    const gate = { isOpen: cfg.isOpen !== false, openAt: cfg.openAt ?? null, openAtByMonth: cfg.openAtByMonth ?? null };
    // Every month the booking covers must be open: a 3-month plan started a
    // month early must not reach into a month whose bookings haven't opened.
    const shut = a.coversMonths.find((m) => !isBookingWindowOpen(gate, new Date(Date.now() + OPENING_GRACE_MS), m));
    if (shut) {
      const at = cfg.openAtByMonth?.[shut] ?? cfg.openAt;
      return {
        kind: 'bad', status: 403,
        error: cfg.isOpen === false
          ? 'Bookings are closed right now.'
          : `Bookings for ${new Date(`${shut}-01T12:00:00`).toLocaleDateString('en-IN', { month: 'long' })} open ${at ? new Date(at).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' }) : 'soon'}.`,
      };
    }
    if (Array.isArray(cfg.closedSlots) && cfg.closedSlots.includes(a.timeSlot)) {
      return { kind: 'bad', status: 409, error: 'That slot is closed for new bookings. Please pick another.' };
    }
  }

  // Bookings made for this month, plus earlier ones carried into it (a
  // 3-month plan, or a fee credit) — both hold a seat this month.
  const [byMonth, byCover] = await Promise.all([
    db.collection('slotBookings').where('centreId', '==', a.centreId).where('month', '==', a.month).get(),
    db.collection('slotBookings').where('centreId', '==', a.centreId).where('coversMonths', 'array-contains', a.month).get(),
  ]);
  const seen = new Map<string, FirebaseFirestore.QueryDocumentSnapshot>();
  [...byMonth.docs, ...byCover.docs].forEach((d) => seen.set(d.id, d));
  const live = Array.from(seen.values()).filter((d) => !DEAD_STATUSES.has(String(d.data().status ?? '')));

  // The same player booking the same plan again (a second tap, a retry). A
  // sibling on the same parent phone is a different student, not a duplicate.
  const samePlan = live.filter((d) => d.data().planType === a.planType);
  let dup = a.studentId ? samePlan.find((d) => d.data().studentId === a.studentId) : undefined;
  if (!dup) {
    const unlinked = samePlan.filter((d) => !d.data().studentId || !a.studentId);
    const contacts = await Promise.all(unlinked.map((d) => d.ref.collection('private').doc('contact').get()));
    dup = unlinked.find((_, i) => contacts[i].exists && normPhone(contacts[i].data()?.participantPhone) === a.phone);
  }
  if (dup) return { kind: 'duplicate', bookingId: dup.id };

  // Seats are counted per slot per day (a Mon/Wed player takes a Monday and
  // a Wednesday seat). The Complete Bundle also takes a Saturday seat.
  const others = live.map((d) => d.data() as { planType: string; timeSlot?: string; selectedDays?: number[] });
  const days = a.selectedDays.length ? a.selectedDays : bookingDays({ planType: a.planType });
  const checks: { slot: string; cap: number }[] = [];
  if (a.timeSlot && a.timeSlot !== RUIA_SATURDAY_SLOT) checks.push({ slot: a.timeSlot, cap: Number(cfg?.weekdayCapacity ?? 8) });
  if (a.planType === 'COMPLETE_BUNDLE' || a.planType === 'GAMES_DAY' || a.timeSlot === RUIA_SATURDAY_SLOT) {
    checks.push({ slot: RUIA_SATURDAY_SLOT, cap: Number(cfg?.saturdayCapacity ?? 8) });
  }
  const full = checks.flatMap((c) => fullDaysFor(others, c.slot, days, c.cap).map((d) => ({ d, cap: c.cap })));
  const fullNote = full.length
    ? `This time is full on ${full.map((f) => DAY_SHORT[f.d]).join(', ')} (${full[0].cap} players a day). Please pick another time or day.`
    : null;
  // Advisory for now: a full day is flagged on the booking and shown on the
  // page, never refused.
  return { kind: 'ok', overCapacity: full.length > 0, fullNote };
}

/**
 * Has this phone already booked this plan for this month?
 *
 * Called BEFORE payment so a duplicate is caught while nothing has been
 * charged — never a paid-but-rejected booking. Reads the private contact docs
 * of candidate bookings; the phone is compared here and never returned.
 */
export const checkSlotBookingDuplicate = onRequest(
  { region: REGION, cors: true, timeoutSeconds: 30 },
  async (req, res): Promise<void> => {
    if (req.method !== 'POST') { res.status(405).json({ ok: false }); return; }

    const body = req.body ?? {};
    const p = normPhone(body.phone);
    const month = String(body.month ?? '');
    if (p.length !== 10 || !body.centreId || !/^20\d{2}-(0[1-9]|1[0-2])$/.test(month)) {
      res.status(400).json({ ok: false, error: 'phone, centreId and month are required' });
      return;
    }

    const ip = req.ip ?? req.header('x-forwarded-for') ?? 'anon';
    if (!checkRateLimit(`slotdup:${ip}`, 200, 10 * 60 * 1000)) {
      res.status(429).json({ ok: false, error: 'Too many requests' });
      return;
    }

    try {
      const covers = validCovers(month, body.coversMonths);
      if (!covers) { res.status(400).json({ ok: false, error: 'Invalid months' }); return; }
      const v = await evaluateBooking({
        centreId: String(body.centreId), month, planType: String(body.planType ?? ''),
        timeSlot: String(body.timeSlot ?? ''), phone: p,
        studentId: body.studentId ? String(body.studentId) : null, coversMonths: covers,
        selectedDays: Array.isArray(body.selectedDays) ? body.selectedDays.map(Number) : [],
      });
      // `duplicate` kept for older pages; `blocked` says why the page must
      // not let the parent pay.
      res.status(200).json({
        ok: true,
        duplicate: v.kind === 'duplicate',
        // The 8-a-day limit is advisory for now: a full day is reported
        // (fullNote) but never blocks a booking or a payment.
        blocked: v.kind === 'bad' ? v.error : null,
        fullNote: v.kind === 'ok' ? v.fullNote : null,
        overCapacity: v.kind === 'ok' ? v.overCapacity : false,
      });
    } catch (err) {
      logger.error('[checkSlotBookingDuplicate] failed', { err });
      // Fail OPEN: a checker that errors must not block a legitimate booking.
      // The worst case is a duplicate that an admin resolves; the alternative
      // is turning away someone trying to pay.
      res.status(200).json({ ok: true, duplicate: false, degraded: true });
    }
  },
);

/**
 * Create a booking plus its private contact document, atomically.
 *
 * Public — no account is needed to book — but the client can no longer write
 * these documents itself, so the shape is validated here rather than trusted.
 */
export const createSlotBooking = onRequest(
  { region: REGION, cors: true, timeoutSeconds: 30 },
  async (req, res): Promise<void> => {
    if (req.method !== 'POST') { res.status(405).json({ ok: false }); return; }

    const b = req.body ?? {};
    const phone = normPhone(b.participantPhone);
    const name = String(b.participantName ?? '').trim();

    if (name.length < 2) { res.status(400).json({ ok: false, error: 'Name is required' }); return; }
    if (phone.length !== 10) { res.status(400).json({ ok: false, error: 'A 10-digit phone is required' }); return; }
    if (!b.centreId || !/^\d{4}-\d{2}$/.test(String(b.month ?? ''))) {
      res.status(400).json({ ok: false, error: 'centreId and month (YYYY-MM) are required' });
      return;
    }
    if (!PLAN_TYPES.includes(b.planType)) { res.status(400).json({ ok: false, error: 'Unknown plan' }); return; }

    const ip = req.ip ?? req.header('x-forwarded-for') ?? 'anon';
    if (!checkRateLimit(`slotbook:${phone || ip}`, 10, 10 * 60 * 1000)
      || !checkRateLimit(`slotbook-ip:${ip}`, 60, 10 * 60 * 1000)) {
      res.status(429).json({ ok: false, error: 'Too many requests. Try again shortly.' });
      return;
    }

    try {
      const centreId = String(b.centreId);
      const month = String(b.month);
      const timeSlot = String(b.timeSlot ?? '');
      const covers = validCovers(month, b.coversMonths);
      if (!covers) { res.status(400).json({ ok: false, error: 'Invalid months' }); return; }

      const v = await evaluateBooking({
        centreId, month, planType: String(b.planType), timeSlot, phone,
        studentId: b.studentId ? String(b.studentId) : null, coversMonths: covers,
        selectedDays: Array.isArray(b.selectedDays) ? b.selectedDays.map(Number) : [],
      });
      if (v.kind === 'bad') { res.status(v.status).json({ ok: false, error: v.error }); return; }
      if (v.kind === 'duplicate') { res.status(200).json({ ok: true, bookingId: v.bookingId, duplicate: true }); return; }
      const { overCapacity, fullNote } = v;

      // Already paid for this month (the fees page records the payment just
      // before the booking): confirm the seat now, so it reaches the coach's
      // register without anyone having to approve it by hand.
      let paidFor = false;
      if (b.studentId) {
        const pays = await db.collection('payments').where('studentId', '==', String(b.studentId)).get();
        paidFor = pays.docs.some((d) => {
          const p = d.data();
          return p.status === 'PAID' && paymentCoversMonth(
            { month: String(p.month), coverageMonths: p.coverageMonths ?? null, coverageEndMonth: p.coverageEndMonth ?? null }, month);
        });
      }

      const now = new Date().toISOString();
      const coversMonths = covers;

      const ref = db.collection('slotBookings').doc();

      const batch = db.batch();
      batch.set(ref, {
        centreId: String(b.centreId),
        month: String(b.month),
        coversMonths,
        participantName: name,
        // The link that lets a booking become an enrolment, appear on a batch
        // roster, and be reconciled against fees. The /fees flow has always
        // known it; it just wasn't written here.
        studentId: b.studentId ? String(b.studentId) : null,
        planType: b.planType,
        timeSlot: String(b.timeSlot ?? ''),
        selectedDays: Array.isArray(b.selectedDays) ? b.selectedDays.map(Number).filter((d: number) => Number.isInteger(d) && d >= 0 && d <= 6).slice(0, 7) : [],
        amountPaise: Number(b.amountPaise) || 0,
        status: paidFor ? 'CONFIRMED' : 'PENDING_PAYMENT',
        ...(overCapacity ? { overCapacity: true, overCapacityNote: fullNote } : {}),
        upiTransactionId: null,
        verifiedBy: paidFor ? 'auto: fee paid' : null,
        verifiedAt: paidFor ? now : null,
        rejectionReason: null,
        createdAt: now,
        updatedAt: now,
      });
      // Contact goes in the private subcollection, never on the public doc.
      batch.set(ref.collection('private').doc('contact'), {
        participantPhone: phone,
        participantEmail: b.participantEmail ? String(b.participantEmail) : null,
        createdAt: now,
      });
      await batch.commit();

      logger.info('[createSlotBooking] created', { bookingId: ref.id, centreId, month, overCapacity });
      res.status(201).json({ ok: true, bookingId: ref.id });
    } catch (err) {
      logger.error('[createSlotBooking] failed', { err });
      res.status(500).json({ ok: false, error: 'Could not create the booking' });
    }
  },
);

/**
 * One-off: move contact details out of existing public booking documents.
 *
 * Copies phone/email into the private subcollection and DELETES them from the
 * parent. Without this the fix only protects new bookings and every existing
 * parent's number stays exposed.
 *
 * Idempotent — a booking already migrated is skipped.
 */
export const backfillSlotBookingContacts = onRequest(
  { region: REGION, cors: true, timeoutSeconds: 540 },
  async (req, res): Promise<void> => {
    if (!config.sheets.apiKey || req.header('x-api-key') !== config.sheets.apiKey) {
      res.status(401).json({ ok: false, error: 'Unauthorized' });
      return;
    }

    const dryRun = req.body?.dryRun === true;

    try {
      const snap = await db.collection('slotBookings').get();
      let migrated = 0, skipped = 0, alreadyClean = 0;

      for (const doc of snap.docs) {
        const d = doc.data();
        const hasInline = d.participantPhone !== undefined || d.participantEmail !== undefined;
        if (!hasInline) { alreadyClean++; continue; }

        if (dryRun) { migrated++; continue; }

        const contactRef = doc.ref.collection('private').doc('contact');
        const existing = await contactRef.get();

        // Copy first, delete second, in one batch. If this failed halfway the
        // wrong order would lose the number entirely — write the private copy
        // before removing the public one.
        const batch = db.batch();
        if (existing.exists) {
          skipped++;
        } else {
          batch.set(contactRef, {
            participantPhone: normPhone(d.participantPhone),
            participantEmail: d.participantEmail ?? null,
            createdAt: d.createdAt ?? new Date().toISOString(),
            migratedAt: new Date().toISOString(),
          });
        }
        batch.update(doc.ref, {
          participantPhone: FieldValue.delete(),
          participantEmail: FieldValue.delete(),
        });
        await batch.commit();
        migrated++;
      }

      logger.info('[backfillSlotBookingContacts] done', { migrated, skipped, alreadyClean, dryRun });
      res.status(200).json({ ok: true, dryRun, total: snap.size, migrated, skipped, alreadyClean });
    } catch (err: any) {
      logger.error('[backfillSlotBookingContacts] failed', { err });
      res.status(500).json({ ok: false, error: err?.message ?? 'Internal error' });
    }
  },
);

/**
 * Office: put a student in a slot directly (POST, admin or manager signed in).
 *
 *   { studentId, planType, timeSlot, selectedDays: number[], months: ['2027-01'], note? }
 *
 * For seats the fees page can't make: a fee carried forward, a cash payer,
 * a booking lost after payment. Created CONFIRMED (so it reaches the coach's
 * register at once) with no amount, since no new fee is charged here. The
 * opening time does not apply; a seat the same student already holds for one
 * of those months with the same plan is reported, not duplicated.
 */
export const adminCreateSlotBooking = onRequest(
  { region: REGION, cors: true, timeoutSeconds: 30 },
  async (req, res): Promise<void> => {
    if (req.method !== 'POST') { res.status(405).json({ ok: false }); return; }
    const caller = await requireAdminLike(req, res);
    if (!caller) return;
    const b = req.body ?? {};
    const studentId = String(b.studentId ?? '');
    const plan = SLOT_PLANS.find((p) => p.planType === b.planType);
    const timeSlot = String(b.timeSlot ?? '');
    const months: string[] = Array.isArray(b.months) ? b.months.map(String).filter((m: string) => /^20\d{2}-(0[1-9]|1[0-2])$/.test(m)) : [];
    if (!studentId || !plan || !months.length || months.length > 3) {
      res.status(400).json({ ok: false, error: 'Student, plan and month are required' });
      return;
    }
    if (!plan.timeSlots.includes(timeSlot)) {
      res.status(400).json({ ok: false, error: 'That time slot is not part of this plan' });
      return;
    }
    try {
      const sSnap = await db.collection('students').doc(studentId).get();
      if (!sSnap.exists) { res.status(404).json({ ok: false, error: 'Student not found' }); return; }
      const student = sSnap.data()!;

      const existing = await db.collection('slotBookings').where('studentId', '==', studentId).get();
      const clash = existing.docs.find((d) => {
        const x = d.data();
        if (DEAD_STATUSES.has(String(x.status ?? '')) || x.planType !== plan.planType) return false;
        const covers: string[] = Array.isArray(x.coversMonths) && x.coversMonths.length ? x.coversMonths : [String(x.month)];
        return covers.some((m) => months.includes(m));
      });
      if (clash) {
        const x = clash.data();
        res.status(409).json({
          ok: false,
          error: `${student.name} already has this plan for ${months.join(', ')} (${x.timeSlot || 'no slot'}, ${String(x.status).toLowerCase().replace('_', ' ')}). Edit that booking instead.`,
          bookingId: clash.id,
        });
        return;
      }

      const now = new Date().toISOString();
      const ref = db.collection('slotBookings').doc();
      const batch = db.batch();
      batch.set(ref, {
        centreId: RUIA_SLOT_CENTRE,
        month: months[0],
        coversMonths: months,
        participantName: String(student.name ?? ''),
        studentId,
        planType: plan.planType,
        timeSlot,
        selectedDays: Array.isArray(b.selectedDays) ? b.selectedDays.map(Number).filter((d: number) => Number.isInteger(d) && d >= 0 && d <= 6).slice(0, 7) : [],
        amountPaise: 0,
        status: 'CONFIRMED',
        upiTransactionId: null,
        verifiedBy: caller.uid ?? 'admin',
        verifiedAt: now,
        rejectionReason: null,
        adminNote: String(b.note ?? '').slice(0, 200) || 'Added by the office',
        createdAt: now,
        updatedAt: now,
      });
      batch.set(ref.collection('private').doc('contact'), {
        participantPhone: normPhone(student.phone),
        participantEmail: (student.email as string) ?? null,
        createdAt: now,
      });
      await batch.commit();
      logger.info('[adminCreateSlotBooking] created', { bookingId: ref.id, studentId, months, by: caller.uid });
      res.status(201).json({ ok: true, bookingId: ref.id });
    } catch (err: any) {
      logger.error('[adminCreateSlotBooking] failed', { err });
      res.status(500).json({ ok: false, error: err?.message ?? 'Could not create the booking' });
    }
  },
);
