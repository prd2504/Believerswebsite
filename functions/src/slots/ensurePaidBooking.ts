/**
 * Every Ruia fee payment must end up as a seat on the roster.
 *
 * The fees page books the seat from the parent's phone after the payment is
 * recorded. If that second call fails (network drops, the window check, a
 * closed tab), the parent has paid and is on nobody's list. The payment
 * carries what they picked (slotRequest), so the server books it here:
 *   - payment PAID          → a CONFIRMED booking
 *   - payment held to check → a PENDING_VERIFICATION booking (on the roster,
 *                             marked yellow), confirmed when it's marked paid
 * An existing booking for the student and month is reused: confirmed if the
 * fee is paid, never duplicated.
 */

import { logger } from 'firebase-functions';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { db } from '../admin.js';
import {
  paymentCoverage, paymentCoversMonth, RUIA_SLOT_BOOKING_CENTRE_ID, SLOT_PLANS,
} from '@bba/shared';

const DEAD = new Set(['REJECTED', 'EXPIRED']);

function istMonth(): string {
  return new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 7);
}
function monthsBetween(start: string, end: string): string[] {
  const out: string[] = [];
  let [y, m] = start.split('-').map(Number);
  while (out.length < 24) {
    const k = `${y}-${String(m).padStart(2, '0')}`;
    if (k > end) break;
    out.push(k);
    m++; if (m > 12) { m = 1; y++; }
  }
  return out;
}
const RUIA_CODE = 'RUI';

function bookingMonths(x: FirebaseFirestore.DocumentData): string[] {
  return Array.isArray(x.coversMonths) && x.coversMonths.length ? x.coversMonths.map(String) : [String(x.month)];
}

export async function ensureBookingForPayment(
  paymentId: string,
  p: FirebaseFirestore.DocumentData,
): Promise<'created' | 'confirmed' | 'exists' | 'skipped'> {
  const paid = p.status === 'PAID';
  const held = p.status === 'PENDING' && !!p.needsVerification;
  if ((!paid && !held) || !p.studentId || !p.month) return 'skipped';

  const centre = p.centreId ? (await db.doc(`centres/${p.centreId}`).get()).data() : null;
  if (String(centre?.centreCode ?? '') !== RUIA_CODE) return 'skipped';

  // Months this fee pays for, credits included, from this month on (no seats
  // are made for months already over), at most three.
  const cov = paymentCoverage(p as any);
  const thisMonth = istMonth();
  const months = monthsBetween(cov.start < thisMonth ? thisMonth : cov.start, cov.end).slice(0, 3);
  if (!months.length) return 'skipped';
  const existing = await db.collection('slotBookings').where('studentId', '==', String(p.studentId)).get();
  const live = existing.docs.filter((d) => {
    const x = d.data();
    return x.centreId === RUIA_SLOT_BOOKING_CENTRE_ID && !DEAD.has(String(x.status))
      && bookingMonths(x).some((m) => months.includes(m));
  });

  let confirmed = 0;
  for (const d of live) {
    const st = String(d.data().status);
    const target = paid ? 'CONFIRMED' : 'PENDING_VERIFICATION';
    if (st === 'CONFIRMED' || st === target) continue;
    if (st !== 'PENDING_PAYMENT' && !(paid && st === 'PENDING_VERIFICATION')) continue;
    await d.ref.update({
      status: target, paymentId,
      ...(paid ? { verifiedBy: 'auto: fee paid', verifiedAt: new Date().toISOString() } : {}),
      updatedAt: new Date().toISOString(),
    });
    confirmed++;
  }
  // Months already holding a seat are done; book only the rest.
  const missing = months.filter((m) => !live.some((d) => bookingMonths(d.data()).includes(m)));
  if (!missing.length) return confirmed ? 'confirmed' : 'exists';
  months.splice(0, months.length, ...missing);

  // What to book: what the parent picked on this payment, else their most
  // recent earlier Ruia booking (a 3-month payer whose months were rolled
  // over never picked a January slot; they keep the one they had).
  let req = p.slotRequest as { planType?: string; timeSlot?: string; selectedDays?: number[]; phone?: string } | null;
  let fromEarlier = false;
  if (!req?.planType) {
    const prev = existing.docs
      .map((d) => d.data())
      .filter((x) => x.centreId === RUIA_SLOT_BOOKING_CENTRE_ID && x.status !== 'REJECTED' && x.planType)
      .sort((a, b) => String(b.month).localeCompare(String(a.month)))[0];
    if (prev) {
      req = { planType: prev.planType, timeSlot: prev.timeSlot, selectedDays: prev.selectedDays ?? [] };
      fromEarlier = true;
    }
  }
  const plan = SLOT_PLANS.find((x) => x.planType === req?.planType);
  if (!req || !plan) return 'skipped';             // nothing known: Slot Bookings lists these for the office
  const timeSlot = plan.timeSlots.includes(String(req.timeSlot)) ? String(req.timeSlot) : plan.timeSlots[0];

  const student = (await db.doc(`students/${p.studentId}`).get()).data() ?? {};
  const now = new Date().toISOString();
  // Deterministic id: two runs (trigger + catch-up) can never make two seats.
  const ref = db.collection('slotBookings').doc(`pay_${paymentId}_${months[0]}`);
  try {
    await db.runTransaction(async (tx) => {
      const cur = await tx.get(ref);
      if (cur.exists) throw new Error('exists');
      tx.set(ref, {
        centreId: RUIA_SLOT_BOOKING_CENTRE_ID,
        month: months[0],
        coversMonths: months,
        participantName: String(student.name ?? ''),
        studentId: String(p.studentId),
        planType: plan.planType,
        timeSlot,
        selectedDays: (req.selectedDays ?? []).map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).slice(0, 7),
        amountPaise: Number(p.totalAmountPaise ?? 0),
        status: paid ? 'CONFIRMED' : 'PENDING_VERIFICATION',
        paymentId,
        upiTransactionId: null,
        verifiedBy: paid ? 'auto: fee paid' : null,
        verifiedAt: paid ? now : null,
        rejectionReason: null,
        adminNote: fromEarlier
          ? 'Paid ahead (3-month plan or rollover): seat copied from their earlier booking, check the slot'
          : 'Booked from the fee payment (the page could not book it)',
        createdAt: String(p.createdAt ?? now),
        updatedAt: now,
      });
      tx.set(ref.collection('private').doc('contact'), {
        participantPhone: String(req.phone ?? '').replace(/\D/g, '').slice(-10) || String(student.phone ?? '').replace(/\D/g, '').slice(-10),
        participantEmail: (student.email as string) ?? (p.payerEmail as string) ?? null,
        createdAt: now,
      });
    });
  } catch (e) {
    if ((e as Error).message === 'exists') return 'exists';
    throw e;
  }
  logger.info('[ensureBookingForPayment] booked from payment', { paymentId, months, timeSlot, paid });
  return 'created';
}

/**
 * Every 30 minutes: every paid Ruia fee still covering this month or later
 * (and held ones from the last 45 days) gets its seat; pending bookings whose
 * fee has since been paid are confirmed.
 */
export const ruiaPaidBookingCatchup = onSchedule(
  { schedule: 'every 30 minutes', region: 'asia-south1', timeZone: 'Asia/Kolkata', timeoutSeconds: 300 },
  async () => {
    const ruia = await db.collection('centres').where('centreCode', '==', RUIA_CODE).limit(1).get();
    if (ruia.empty) return;
    const since = new Date(Date.now() - 45 * 86400000).toISOString();
    // One equality filter (no composite index needed); the date is checked here.
    const all = await db.collection('payments').where('centreId', '==', ruia.docs[0].id).get();
    const thisMonth = istMonth();
    const pays = { size: 0, docs: all.docs.filter((d) => {
      const x = d.data();
      if (x.status === 'PAID') return paymentCoverage(x as any).end >= thisMonth;
      return String(x.createdAt ?? '') >= since;
    }) };
    pays.size = pays.docs.length;
    const tally: Record<string, number> = {};
    for (const d of pays.docs) {
      try {
        const r = await ensureBookingForPayment(d.id, d.data());
        tally[r] = (tally[r] ?? 0) + 1;
      } catch (e) {
        logger.warn('[ruiaPaidBookingCatchup] failed', { id: d.id, error: (e as Error)?.message });
      }
    }
    // Pending-payment bookings whose student has paid (booked before paying).
    const waiting = await db.collection('slotBookings')
      .where('centreId', '==', RUIA_SLOT_BOOKING_CENTRE_ID).where('status', '==', 'PENDING_PAYMENT').get();
    for (const b of waiting.docs) {
      const x = b.data();
      if (!x.studentId) continue;
      const sp = await db.collection('payments').where('studentId', '==', x.studentId).get();
      const hit = sp.docs.find((d) => d.data().status === 'PAID' && bookingMonths(x).some((m) => paymentCoversMonth(d.data() as any, m)));
      if (!hit) continue;
      await b.ref.update({ status: 'CONFIRMED', paymentId: hit.id, verifiedBy: 'auto: fee paid', verifiedAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
      tally.confirmedWaiting = (tally.confirmedWaiting ?? 0) + 1;
    }
    logger.info('[ruiaPaidBookingCatchup] done', { payments: pays.size, ...tally });
  },
);
