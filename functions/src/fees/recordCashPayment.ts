/**
 * POST /recordCashPayment — a coach or the centre manager took cash at the
 * court and records it from the register. The parent fills in nothing.
 *
 * The payment is written under the collector's name and stays marked
 * "with <collector>" (cashStatus WITH_COLLECTOR) until an admin records that
 * the cash was handed in, so the office can always see who holds what.
 *
 * Same safety rules as the public page: no double charge for a month that is
 * already covered, and an amount that matches no plan is held for an admin
 * to verify instead of being marked paid.
 */

import { onRequest } from 'firebase-functions/v2/https';
import { logger } from 'firebase-functions';
import { z } from 'zod';
import { db } from '../admin.js';
import { requireStaff } from '../http/requireAdmin.js';
import { generateExternalInvoiceNo, assignExternalStudentId } from './invoiceCounter.js';
import {
  CYCLE_MONTHS,
  coverageEndMonth,
  coverageOverlaps,
  paymentCoverage,
  formatCoverage,
  isFeeExemptCentre,
  cycleAmountPaise,
  type BillingCycle,
} from '@bba/shared';

const schema = z.object({
  studentId: z.string().min(1).max(64),
  /** The register batch the student was on when the cash was taken. */
  batchId: z.string().min(1).max(64),
  month: z.string().regex(/^\d{4}-\d{2}$/),
  amountRupees: z.number().int().positive().max(200_000),
  billingCycle: z.enum(['MONTHLY', 'QUARTERLY']).optional(),
});

export const recordCashPayment = onRequest(
  { region: 'asia-south1', cors: true, timeoutSeconds: 60 },
  async (req, res): Promise<void> => {
    if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'Method not allowed' }); return; }
    const caller = await requireStaff(req, res);
    if (!caller) return;

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: 'Check the amount and month and try again.' });
      return;
    }
    const input = parsed.data;

    try {
      const [studentSnap, batchSnap] = await Promise.all([
        db.collection('students').doc(input.studentId).get(),
        db.collection('batches').doc(input.batchId).get(),
      ]);
      if (!studentSnap.exists) { res.status(404).json({ ok: false, error: 'Student not found' }); return; }
      if (!batchSnap.exists) { res.status(404).json({ ok: false, error: 'Batch not found' }); return; }
      const student = studentSnap.data()!;
      const batch = batchSnap.data()!;

      if (caller.role === 'COACH' && !((batch.coachIds as string[]) ?? []).includes(caller.uid)) {
        res.status(403).json({ ok: false, error: "You can only record cash for your own batches." });
        return;
      }
      if (student.status !== 'ACTIVE' && student.status !== 'ON_HOLD') {
        res.status(400).json({ ok: false, error: `${student.name} is marked ${student.status}. Ask the office to reactivate them first.` });
        return;
      }

      const centreId = String(batch.centreId ?? student.primaryCentreId ?? '');
      const centreSnap = await db.collection('centres').doc(centreId).get();
      const centreCode = String(centreSnap.data()?.centreCode ?? '');
      if (!centreSnap.exists || !centreCode) {
        res.status(400).json({ ok: false, error: 'This batch has no centre code set up, so no invoice can be made. Tell the office.' });
        return;
      }
      if (isFeeExemptCentre(centreCode)) {
        res.status(400).json({ ok: false, error: 'Fees at this centre are paid to the venue, not to BBA.' });
        return;
      }

      // The student's active enrolment decides the batch the payment is filed
      // under, exactly as the public page does, so the duplicate check sees
      // both kinds of payment the same way.
      const enrollSnap = await db.collection('enrollments')
        .where('studentId', '==', input.studentId).where('status', '==', 'ACTIVE').get();
      const enrolment = enrollSnap.docs.find((d) => d.data().batchId === input.batchId) ?? enrollSnap.docs[0];
      const batchId = enrolment ? String(enrolment.data().batchId) : input.batchId;

      const cycle: BillingCycle = input.billingCycle === 'QUARTERLY' ? 'QUARTERLY' : 'MONTHLY';
      const months = CYCLE_MONTHS[cycle];
      const endMonth = coverageEndMonth(input.month, months);
      const incoming = { month: input.month, coverageMonths: months, coverageEndMonth: endMonth };

      const prior = await db.collection('payments').where('studentId', '==', input.studentId).get();
      const clash = prior.docs.find((d) => {
        const p = d.data();
        if (p.status === 'REFUNDED' || p.status === 'WAIVED') return false;
        if (p.batchId !== batchId) return false;
        return coverageOverlaps(incoming, p as any);
      });
      if (clash) {
        const p = clash.data();
        const covered = paymentCoverage(p as any);
        res.status(409).json({
          ok: false,
          error: `${student.name} is already paid for ${formatCoverage(covered.start, covered.months)}`
            + ` (${p.method === 'CASH' ? 'cash' : String(p.method ?? '').toLowerCase()}, invoice ${p.externalInvoiceNo ?? clash.id}). Nothing was recorded.`,
        });
        return;
      }

      // Amount check against the plans in force.
      const monthly: number[] = [];
      const plans = await db.collection('batches').where('centreId', '==', centreId).where('status', '==', 'ACTIVE').get();
      plans.docs.forEach((b) => ((b.data().frequencyPlans as { monthlyFeePaise?: number }[]) ?? [])
        .forEach((fp) => { if (fp.monthlyFeePaise) monthly.push(fp.monthlyFeePaise); }));
      const enrolFee = enrolment?.data().monthlyFeePaise as number | undefined;
      if (enrolFee) monthly.push(enrolFee);
      const totalPaise = input.amountRupees * 100;
      const known = new Set(cycle === 'QUARTERLY'
        ? monthly.filter((m) => m > 0).map((m) => cycleAmountPaise(m, 'QUARTERLY'))
        : monthly.filter((m) => m > 0));
      const needsVerification = known.size > 0 && !known.has(totalPaise);

      if (!student.externalStudentId) {
        await assignExternalStudentId(centreId, centreCode, input.studentId);
      }
      const externalInvoiceNo = await generateExternalInvoiceNo(centreId, centreCode);
      const now = new Date().toISOString();

      const ref = await db.collection('payments').add({
        studentId: input.studentId,
        batchId,
        centreId,
        month: input.month,
        billingCycle: cycle,
        coverageMonths: months,
        coverageEndMonth: endMonth,
        baseAmountPaise: totalPaise,
        gstAmountPaise: 0,
        totalAmountPaise: totalPaise,
        gstRatePercentSnapshot: 0,
        status: needsVerification ? 'PENDING' : 'PAID',
        method: 'CASH',
        dueDate: null,
        paidAt: needsVerification ? null : now,
        ...(needsVerification ? {
          needsVerification: true,
          verificationReason: `Cash ₹${input.amountRupees} taken by ${caller.name} does not match any plan price — confirm with them, then Mark Paid.`,
        } : {}),
        razorpayOrderId: null,
        razorpayPaymentId: null,
        razorpaySignature: null,
        notes: `Cash received by ${caller.name} at the court`,
        receiptNumber: null,
        receiptPdfPath: null,
        externalInvoiceNo,
        screenshotUrl: null,
        coachName: caller.name,
        daysPerWeek: (enrolment?.data().daysPerWeek as number | undefined) ?? null,
        paymentSource: 'COACH_CASH',
        cashCollectedBy: { uid: caller.uid, name: caller.name, role: caller.role },
        cashStatus: 'WITH_COLLECTOR',
        cashHandedOverAt: null,
        cashHandedOverBy: null,
        createdAt: now,
        updatedAt: now,
        createdBy: caller.uid,
        updatedBy: caller.uid,
      });

      logger.info('[recordCashPayment] recorded', {
        paymentId: ref.id, studentId: input.studentId, by: caller.uid, amount: input.amountRupees, needsVerification,
      });
      res.status(201).json({
        ok: true,
        paymentId: ref.id,
        externalInvoiceNo,
        pendingVerification: needsVerification,
        hasEmail: !!student.email,
      });
    } catch (err: any) {
      logger.error('[recordCashPayment] error', { err });
      res.status(500).json({ ok: false, error: 'Could not record the cash. Try again.' });
    }
  },
);
