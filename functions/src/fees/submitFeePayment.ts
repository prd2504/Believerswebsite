import { onRequest } from 'firebase-functions/v2/https';
import { logger } from 'firebase-functions';
import { db } from '../admin.js';
import { config } from '../config.js';
import { submitFeePaymentSchema } from './validation.js';
import { checkRateLimit } from './rateLimiter.js';
import { assignExternalStudentId, generateExternalInvoiceNo } from './invoiceCounter.js';
import { ensureFeeLinkToken } from './feeLink.js';
import {
  CYCLE_MONTHS,
  coverageEndMonth,
  coverageOverlaps,
  paymentCoverage,
  formatCoverage,
  isFeeExemptCentre,
  cycleAmountPaise,
  SLOT_PLANS,
  slotPlanPricePaise,
  RUIA_CENTRE_CODE,
  feeHoldNote,
  isFeeScreenshotUrl,
  hasRealPhone,
  publicPaymentVerdict,
  type BillingCycle,
  type FeeHoldReason,
} from '@bba/shared';

function normalize(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, ' ');
}

function normalizePhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  return digits.length === 12 && digits.startsWith('91') ? digits.slice(2) : digits;
}

function rupeesToPaise(rupees: number): number {
  return Math.round(rupees * 100);
}

export const submitFeePayment = onRequest(
  {
    region: 'asia-south1',
    cors: true,
    timeoutSeconds: 60,
  },
  async (req, res): Promise<void> => {
    if (req.method !== 'POST') {
      res.status(405).json({ ok: false, error: 'Method not allowed' });
      return;
    }

    // --- Parse & validate input ---
    const parsed = submitFeePaymentSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: 'Validation failed', details: parsed.error.flatten() });
      return;
    }
    const input = parsed.data;

    // --- Auth mode ---
    const apiKey = req.header('x-api-key');
    const isSheets = !!apiKey;

    if (isSheets) {
      if (!config.sheets.apiKey || apiKey !== config.sheets.apiKey) {
        res.status(401).json({ ok: false, error: 'Invalid API key' });
        return;
      }
    } else {
      // studentId is what the current /fees autocomplete flow actually sends —
      // phone/studentName are leftovers from the old phone-lookup flow and are
      // usually absent now. Falling all the way back to a constant 'anon' key
      // would bucket every visitor's payment together, so one burst of 5
      // legitimate submissions across different students/centres would lock
      // out everyone else on the page for 10 minutes.
      const ip = req.ip ?? req.header('x-forwarded-for') ?? 'anon';
      const rateKey = input.studentId ?? input.phone ?? input.studentName ?? ip;
      if (!checkRateLimit(`fee:${rateKey}`, 5, 10 * 60 * 1000)) {
        res.status(429).json({ ok: false, error: 'Too many requests. Try again in a few minutes.' });
        return;
      }
    }

    try {
      // --- Look up centre by centreCode ---
      const centreSnap = await db.collection('centres')
        .where('centreCode', '==', input.centreCode)
        .where('active', '==', true)
        .limit(1)
        .get();

      if (centreSnap.empty) {
        res.status(404).json({ ok: false, error: `Centre with code "${input.centreCode}" not found` });
        return;
      }

      const centreDoc = centreSnap.docs[0];
      const centreId = centreDoc.id;
      const centreData = centreDoc.data();

      // Fees at this centre are paid to the venue, never to us.
      if (!isSheets && isFeeExemptCentre(input.centreCode)) {
        res.status(400).json({
          ok: false,
          error: 'Fees for this centre are paid directly to the venue, not online here. Please contact the centre manager.',
        });
        return;
      }
      // GST is not charged — BBA Sports has no GST compliance yet. The amount
      // paid is the full fee with no tax split (e.g. ₹2000 = ₹2000).
      const gstRate = 0;

      // --- Look up student ---
      const studentsSnap = await db.collection('students')
        .where('primaryCentreId', '==', centreId)
        .get();

      const students = studentsSnap.docs.map((d) => ({ id: d.id, ...d.data() })) as Array<{
        id: string;
        name: string;
        phone: string | null;
        email: string | null;
        externalStudentId: string | null;
        batchIds: string[];
      }>;

      let student: typeof students[number] | undefined;

      if (input.studentId) {
        student = students.find((s) => s.id === input.studentId);
      }

      if (!student && input.externalStudentId) {
        student = students.find((s) => s.externalStudentId === input.externalStudentId);
      }

      if (!student && input.phone) {
        const normPhone = normalizePhone(input.phone);
        student = students.find((s) => s.phone && normalizePhone(s.phone) === normPhone);
      }

      if (!student && input.studentName) {
        const normName = normalize(input.studentName);
        student = students.find((s) => normalize(s.name) === normName);
        if (!student) {
          student = students.find((s) =>
            normalize(s.name).includes(normName) || normName.includes(normalize(s.name)),
          );
        }
      }

      if (!student) {
        // SHEETS_FORM only: externalStudentId is authoritative — create the Firestore doc
        if (isSheets && input.externalStudentId && input.studentName) {
          const nowStr = new Date().toISOString();
          const today  = nowStr.slice(0, 10);
          const newStudentData = {
            name:              input.studentName,
            dateOfBirth:       '2010-01-01',
            gender:            'UNDISCLOSED',
            photoPath:         null,
            guardianName:      null,
            guardianUserId:    null,
            phone:             input.phone ?? null,
            email:             input.email ?? null,
            address:           '',
            city:              centreData.city    ?? '',
            pincode:           centreData.pincode ?? '',
            bloodGroup:        'UNKNOWN',
            emergencyContact:  { name: input.studentName, relationship: 'self', phone: input.phone ?? null },
            primaryCentreId:   centreId,
            externalStudentId: input.externalStudentId,
            batchIds:          [],
            level:             'BEGINNER',
            status:            'ACTIVE',
            statusHistory:     [],
            joinedDate:        today,
            medicalNotes:      null,
            createdAt:         nowStr,
            updatedAt:         nowStr,
            createdBy:         'SHEETS_FORM',
            updatedBy:         'SHEETS_FORM',
          };
          const newRef = await db.collection('students').add(newStudentData);
          logger.info('[submitFeePayment] auto-created student from Sheets', {
            studentId: newRef.id,
            externalStudentId: input.externalStudentId,
            centreCode: input.centreCode,
          });
          student = {
            id:                newRef.id,
            name:              input.studentName,
            phone:             input.phone ?? null,
            email:             input.email ?? null,
            externalStudentId: input.externalStudentId,
            batchIds:          [],
          };
        } else {
          res.status(404).json({
            ok: false,
            error: 'Student not found',
            hint: 'Check the name, phone, or external ID',
          });
          return;
        }
      }

      // --- Auto-assign externalStudentId if missing ---
      let externalStudentId = student.externalStudentId;
      if (!externalStudentId) {
        externalStudentId = await assignExternalStudentId(centreId, input.centreCode, student.id);
      }

      // No usable mobile on file (missing, or a placeholder like 99999 99999):
      // the payer must give one, with an email, so the academy can reach them.
      const studentPhoneMissing = !hasRealPhone(student.phone);
      if (!isSheets && studentPhoneMissing && (!input.payerPhone || !hasRealPhone(input.payerPhone) || !input.email)) {
        res.status(400).json({ ok: false, error: 'Please add your mobile number and email so we can reach you about fees and classes.' });
        return;
      }

      // The payer's email goes on the payment, not straight onto the student:
      // this endpoint is public, so a stranger who knows a studentId must not
      // be able to plant their address on the record. It is copied to the
      // student once the payment is PAID (below, and in onFeePaymentCreated
      // when an admin marks a held payment paid).

      // --- Look up active enrollment for batchId ---
      const enrollSnap = await db.collection('enrollments')
        .where('studentId', '==', student.id)
        .where('status', '==', 'ACTIVE')
        .limit(1)
        .get();

      let batchId: string;
      if (!enrollSnap.empty) {
        batchId = enrollSnap.docs[0].data().batchId;
      } else {
        batchId = student.batchIds?.[0] ?? '';
      }

      // --- Coverage / duplicate check ---
      //
      // This used to be an exact match on studentId + month + batchId, which
      // quarterly billing walks straight past: a quarterly payment made in
      // September covers Sep–Nov, but a monthly payment for October has a
      // different `month`, so nothing clashed and the parent was charged
      // twice. We now compare COVERAGE WINDOWS instead of single months.
      //
      // Fetched by studentId only (not month), because the clashing payment is
      // by definition filed under a different month. A student has a handful of
      // payments, so reading them all is cheap.
      const cycle: BillingCycle = input.billingCycle === 'QUARTERLY' ? 'QUARTERLY' : 'MONTHLY';
      const months = CYCLE_MONTHS[cycle];
      const endMonth = coverageEndMonth(input.month, months);

      const priorSnap = await db.collection('payments')
        .where('studentId', '==', student.id)
        .get();

      const incoming = { month: input.month, coverageMonths: months, coverageEndMonth: endMonth };

      // A screenshot counts once: a URL already filed on another payment
      // (copied from an earlier receipt, say) is not proof of this one.
      let hasProof = !isSheets && isFeeScreenshotUrl(input.screenshotUrl, centreId, config.feeScreenshotBuckets);
      if (hasProof) {
        const reused = await db.collection('payments')
          .where('screenshotUrl', '==', input.screenshotUrl).limit(1).get();
        if (!reused.empty) hasProof = false;
      }

      const clash = priorSnap.docs.find((d) => {
        const p = d.data();
        // A refunded or waived payment no longer holds the months it covered.
        if (p.status === 'REFUNDED' || p.status === 'WAIVED') return false;
        // A held public claim with no proof must not lock out a parent who
        // now pays with a screenshot (it may have been a stranger's attempt).
        if (hasProof && p.status === 'PENDING' && p.needsVerification && p.paymentSource === 'PUBLIC_FEES_PAGE') return false;
        if (p.batchId !== batchId) return false;
        return coverageOverlaps(incoming, {
          month: p.month,
          coverageMonths: p.coverageMonths,
          coverageEndMonth: p.coverageEndMonth,
        });
      });

      if (clash) {
        const p = clash.data();
        const covered = paymentCoverage({
          month: p.month,
          coverageMonths: p.coverageMonths,
          coverageEndMonth: p.coverageEndMonth,
        });
        res.status(409).json({
          ok: false,
          error:
            `${student.name} is already paid for ${formatCoverage(covered.start, covered.months)}` +
            ` (invoice ${p.externalInvoiceNo ?? clash.id}). ` +
            `Nothing has been charged again.`,
          existingPaymentId: clash.id,
          coveredThrough: covered.end,
          // Lets the page treat a retry of the same submission (the first
          // response was lost on a weak connection) as done, not as an error.
          sameMonth: p.month === input.month,
          externalInvoiceNo: p.externalInvoiceNo ?? null,
          externalStudentId,
          studentName: student.name,
          pendingVerification: p.status === 'PENDING',
        });
        return;
      }

      // --- Compute amounts (amountRupees is the total inclusive of GST) ---
      const totalPaise = rupeesToPaise(input.amountRupees);
      let basePaise: number;
      let gstPaise: number;
      if (gstRate > 0) {
        basePaise = Math.round((totalPaise * 100) / (100 + gstRate));
        gstPaise = totalPaise - basePaise;
      } else {
        basePaise = totalPaise;
        gstPaise = 0;
      }

      // --- Paid or held? (public page only) ---
      // The public page is unauthenticated, so the caller's word alone must
      // never make a payment PAID: PAID sends the receipt and, at Dadar, the
      // gate pass. A payment goes straight to PAID only when
      //   1. the amount matches a plan price (a centre with no prices set up
      //      can't be checked, so it passes this test), and
      //   2. it carries a payment screenshot uploaded through the fees page.
      // Anything else is recorded as PENDING with needsVerification for an
      // admin to Mark Paid. The Sheets path (API key) is trusted as before.
      let needsVerification = false;
      let holdReason: FeeHoldReason | null = null;
      if (!isSheets) {
        const batchPlans = await db.collection('batches')
          .where('centreId', '==', centreId).where('status', '==', 'ACTIVE').get();
        const monthly: number[] = [];
        batchPlans.docs.forEach((b) => ((b.data().frequencyPlans as { monthlyFeePaise?: number }[]) ?? [])
          .forEach((fp) => { if (fp.monthlyFeePaise) monthly.push(fp.monthlyFeePaise); }));
        if (!enrollSnap.empty) {
          const fee = enrollSnap.docs[0].data().monthlyFeePaise as number | undefined;
          if (fee) monthly.push(fee);
        }
        if (input.centreCode === RUIA_CENTRE_CODE) {
          // Full prices always; the half-month price too for a part-open month.
          SLOT_PLANS.forEach((p) => monthly.push(p.amountPaise, slotPlanPricePaise(p, input.month)));
        }
        // Compared against the cycle actually being paid: a monthly price sent
        // as "3 months" must not buy three months.
        const known = new Set(cycle === 'QUARTERLY'
          ? monthly.filter((m) => m > 0).map((m) => cycleAmountPaise(m, 'QUARTERLY'))
          : monthly.filter((m) => m > 0));
        const verdict = publicPaymentVerdict({
          payerUnsure: !!input.payerUnsure,
          amountMatchesPlan: known.size === 0 || known.has(totalPaise),
          hasProof,
        });
        holdReason = verdict.holdReason;
        needsVerification = verdict.status === 'PENDING';
        if (needsVerification) {
          logger.warn('[submitFeePayment] held for verification', {
            studentId: student.id, centreCode: input.centreCode, amountPaise: totalPaise, holdReason,
          });
        }
      }

      // --- Generate external invoice number ---
      const externalInvoiceNo = await generateExternalInvoiceNo(centreId, input.centreCode);

      // --- Create payment doc ---
      const now = new Date().toISOString();
      const paymentSource = isSheets ? 'SHEETS_FORM' : 'PUBLIC_FEES_PAGE';

      const paymentData = {
        studentId: student.id,
        batchId,
        centreId,
        month: input.month,
        // Coverage window. Always written, including for monthly (cycle
        // MONTHLY / 1 month / end == month), so every new payment is
        // queryable the same way and "who expires in November" is a plain
        // where('coverageEndMonth','==',...) rather than a client-side scan.
        billingCycle: cycle,
        coverageMonths: months,
        coverageEndMonth: endMonth,
        baseAmountPaise: basePaise,
        gstAmountPaise: gstPaise,
        totalAmountPaise: totalPaise,
        gstRatePercentSnapshot: gstRate,
        status: needsVerification ? 'PENDING' : 'PAID',
        method: input.method,
        dueDate: null,
        paidAt: needsVerification ? null : now,
        ...(needsVerification && holdReason ? {
          needsVerification: true,
          verificationHoldReason: holdReason,
          verificationReason: feeHoldNote(holdReason, input.amountRupees),
        } : {}),
        razorpayOrderId: null,
        razorpayPaymentId: null,
        razorpaySignature: null,
        // For a cash payment the payer picks which coach received it — surface
        // that as the payment note ("Paid to <coach>") so it's visible in the
        // admin Payments view, not just the separate coachName field. An
        // explicit note from the caller still wins if one was provided.
        notes: input.notes
          ?? (input.method === 'CASH' && input.coachName ? `Paid to ${input.coachName}` : null),
        receiptNumber: null,
        receiptPdfPath: null,
        externalInvoiceNo,
        screenshotUrl: input.screenshotUrl ?? null,
        payerEmail: input.email ?? null,
        payerPhone: input.payerPhone ?? null,
        slotRequest: input.slotRequest ?? null,
        coachName: input.coachName ?? null,
        // Carried through so the onFeePaymentCreated trigger can auto-enrol a
        // student who has no batch link yet — see that file.
        daysPerWeek: input.daysPerWeek ?? null,
        paymentSource,
        createdAt: now,
        updatedAt: now,
        createdBy: paymentSource,
        updatedBy: paymentSource,
      };

      const paymentRef = await db.collection('payments').add(paymentData);

      // A paid payment fills a missing student email (never overwrites one).
      // Held payments wait for an admin's Mark Paid (see onFeePaymentCreated).
      if (!needsVerification) {
        const patch: Record<string, string> = {};
        if (input.email && !student.email) patch.email = input.email;
        if (input.payerPhone && studentPhoneMissing) patch.phone = `+91${input.payerPhone}`;
        if (Object.keys(patch).length) {
          await db.collection('students').doc(student.id)
            .update({ ...patch, updatedAt: new Date().toISOString() })
            .catch((e) => logger.warn('[submitFeePayment] could not save payer contact', { error: e?.message }));
          if (patch.email) student.email = patch.email;
        }
      }

      logger.info('[submitFeePayment] created', {
        paymentId: paymentRef.id,
        studentId: student.id,
        externalInvoiceNo,
        source: paymentSource,
      });

      if (input.intentId) {
        await db.collection('feeIntents').doc(input.intentId)
          .update({ status: 'CONFIRMED', paymentId: paymentRef.id, confirmedAt: now })
          .catch(() => undefined); // an attempt that can't be found is no reason to fail a payment
      }

      // The page keeps this so the parent's next visit opens on their own
      // payment screen. Never fatal.
      let feeLinkToken: string | null = null;
      if (!isSheets) {
        feeLinkToken = await ensureFeeLinkToken(student.id).catch(() => null);
      }

      // Google Sheets sync (Player_Directory, Invoice_Log, Payments_<centre>,
      // Centre_Config mirror, admin_logs) + invoice/welcome emails are handled
      // asynchronously by the onFeePaymentCreated Firestore trigger, so the
      // public page gets a fast response instead of waiting on ~6 Sheets API
      // calls + SMTP. See onFeePaymentCreated.ts.

      res.status(201).json({
        ok: true,
        paymentId: paymentRef.id,
        externalInvoiceNo,
        externalStudentId,
        studentName: student.name,
        pendingVerification: needsVerification,
        pendingReason: holdReason,
        feeLinkToken,
      });
    } catch (err) {
      logger.error('[submitFeePayment] error', { err });
      res.status(500).json({ ok: false, error: 'Internal server error' });
    }
  },
);
