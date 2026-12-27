/**
 * Public: POST /feeIntent — the two things the fees page reports besides a
 * finished payment.
 *
 *   { kind: 'START', ... }  The parent tapped "Pay" and was sent to their UPI
 *     app. Recorded so a payment that was made but never confirmed on the page
 *     still leaves a trace (the nightly email lists them).
 *   { kind: 'ISSUE', issueCode, ... }  UPI failed. Recorded, emailed to the
 *     owner, and shown in Admin → Payments; the page also opens WhatsApp with
 *     the same message for the parent to send.
 *
 * Nothing here moves money or marks anything paid.
 */

import { onRequest } from 'firebase-functions/v2/https';
import { logger } from 'firebase-functions';
import { z } from 'zod';
import { db } from '../admin.js';
import { checkRateLimit } from './rateLimiter.js';
import { sendMail } from './mailer.js';
import { FEE_HELP_CONTACT, UPI_ISSUES, formatMonthLabel, upiIssueMessage } from '@bba/shared';

const OWNER = 'prdeshpande2504@gmail.com';

const schema = z.object({
  kind: z.enum(['START', 'ISSUE']),
  centreCode: z.string().min(2).max(5).transform((s) => s.trim().toUpperCase()),
  studentId: z.string().min(1).max(64),
  month: z.string().regex(/^\d{4}-\d{2}$/),
  amountRupees: z.number().positive().max(1_000_000),
  billingCycle: z.enum(['MONTHLY', 'QUARTERLY']).optional(),
  issueCode: z.enum(UPI_ISSUES.map((i) => i.code) as [string, ...string[]]).optional(),
  intentId: z.string().max(64).optional().nullable(),
});

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
}

export const feeIntent = onRequest(
  { region: 'asia-south1', cors: true, timeoutSeconds: 30 },
  async (req, res): Promise<void> => {
    if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'Method not allowed' }); return; }
    // sendBeacon / keepalive callers may post text/plain.
    let body = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
    const parsed = schema.safeParse(body);
    if (!parsed.success) { res.status(400).json({ ok: false, error: 'Validation failed' }); return; }
    const input = parsed.data;

    const ip = req.ip ?? req.header('x-forwarded-for') ?? 'anon';
    const limit = input.kind === 'ISSUE' ? 5 : 20;
    if (!checkRateLimit(`intent:${input.kind}:${input.studentId}`, limit, 30 * 60 * 1000)
      || !checkRateLimit(`intent-ip:${ip}`, 300, 30 * 60 * 1000)) {
      res.status(429).json({ ok: false, error: 'Too many requests. Try again in a few minutes.' });
      return;
    }

    try {
      const [studentSnap, centreSnap] = await Promise.all([
        db.collection('students').doc(input.studentId).get(),
        db.collection('centres').where('centreCode', '==', input.centreCode).limit(1).get(),
      ]);
      if (!studentSnap.exists || centreSnap.empty
        || studentSnap.data()!.primaryCentreId !== centreSnap.docs[0].id) {
        res.status(404).json({ ok: false, error: 'Student not found at this centre' });
        return;
      }
      const studentName = String(studentSnap.data()!.name ?? '');
      const centreName = String(centreSnap.docs[0].data().name ?? input.centreCode);
      const now = new Date().toISOString();
      const amountPaise = Math.round(input.amountRupees * 100);

      if (input.kind === 'START') {
        const ref = await db.collection('feeIntents').add({
          studentId: input.studentId,
          studentName,
          centreId: centreSnap.docs[0].id,
          centreCode: input.centreCode,
          month: input.month,
          amountPaise,
          billingCycle: input.billingCycle ?? 'MONTHLY',
          status: 'STARTED',
          startedAt: now,
          paymentId: null,
        });
        res.status(201).json({ ok: true, intentId: ref.id });
        return;
      }

      const issueCode = input.issueCode ?? 'OTHER';
      const message = upiIssueMessage({
        studentName, centreName, monthLabel: formatMonthLabel(input.month),
        amountRupees: input.amountRupees, issueCode,
      });
      const ref = await db.collection('upiIssues').add({
        studentId: input.studentId,
        studentName,
        centreId: centreSnap.docs[0].id,
        centreCode: input.centreCode,
        centreName,
        month: input.month,
        amountPaise,
        issueCode,
        message,
        intentId: input.intentId ?? null,
        status: 'OPEN',
        createdAt: now,
        resolvedAt: null,
        resolvedBy: null,
      });
      if (input.intentId) {
        await db.collection('feeIntents').doc(input.intentId).update({ status: 'ISSUE', issueId: ref.id })
          .catch(() => undefined);
      }

      // The email is the backstop for a parent who never presses Send in WhatsApp.
      try {
        await sendMail({
          to: OWNER,
          subject: `UPI problem: ${studentName} · ${centreName} · ₹${Math.round(input.amountRupees)}`,
          html: `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.6">
            <p style="white-space:pre-line">${esc(message)}</p>
            <p style="color:#666;font-size:12px">Reported from the fees page at ${esc(new Date(now).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }))}.
            It is listed under Admin → Payments → UPI problems until you mark it sorted.
            The parent was also offered WhatsApp to ${FEE_HELP_CONTACT.display}.</p></div>`,
        });
      } catch (err: any) {
        logger.warn('[feeIntent] issue email failed', { error: err?.message });
      }
      res.status(201).json({ ok: true, issueId: ref.id });
    } catch (err) {
      logger.error('[feeIntent] error', { err });
      res.status(500).json({ ok: false, error: 'Internal server error' });
    }
  },
);
