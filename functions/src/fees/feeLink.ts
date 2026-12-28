/**
 * Personal fee links: /fees?k=<token> opens the fees page with the student,
 * centre, plan and amount already filled in, so a parent pays in a couple of
 * taps instead of finding themselves in a list and filling a form.
 *
 * A token is 32 random hex characters stored on the student as feeLinkToken.
 * It reveals only what the fees page already shows anyone who searches a
 * name (name, batch, plan prices) plus a masked email and the month the
 * student is paid through. Never the phone number or the full email.
 * Resetting a link makes the old one stop working at once.
 */

import { randomUUID } from 'node:crypto';
import { onRequest } from 'firebase-functions/v2/https';
import { logger } from 'firebase-functions';
import { db } from '../admin.js';
import { checkRateLimit } from './rateLimiter.js';
import { requireAdminLike } from '../http/requireAdmin.js';
import { feeLinkUrl, hasRealPhone, isFeeLinkToken } from '@bba/shared';

const REGION = 'asia-south1';

export function appBaseUrl(): string {
  return process.env.APP_BASE_URL ?? 'https://bba-sports-prod.web.app';
}

export function maskPhone(phone: string | null | undefined): string {
  if (!phone) return '—';
  const digits = String(phone).replace(/\D/g, '');
  const local = digits.length === 12 && digits.startsWith('91') ? digits.slice(2) : digits;
  if (local.length < 6) return '—';
  return `${local.slice(0, 2)}****${local.slice(-4)}`;
}

export function maskEmail(email: string | null | undefined): string | null {
  if (!email || !email.includes('@')) return null;
  const [user, domain] = email.trim().split('@');
  const shown = user.length <= 2 ? user.slice(0, 1) : user.slice(0, 2);
  return `${shown}${'*'.repeat(Math.max(3, user.length - shown.length))}@${domain}`;
}

/** The student fields the fees page needs: batch, current fee and the batch's plans. */
export async function enrichStudentForFees(s: { id: string; [k: string]: any }) {
  const enrollSnap = await db.collection('enrollments')
    .where('studentId', '==', s.id)
    .where('status', '==', 'ACTIVE')
    .limit(1)
    .get();

  let batchName = '';
  let monthlyFeeRupees = 0;
  let daysPerWeek = 0;
  let frequencyPlans: Array<{ daysPerWeek: number; monthlyFeePaise: number }> = [];

  if (!enrollSnap.empty) {
    const enroll = enrollSnap.docs[0].data();
    monthlyFeeRupees = Math.round((enroll.monthlyFeePaise ?? 0) / 100);
    daysPerWeek = enroll.daysPerWeek ?? 0;
    const batchDoc = await db.collection('batches').doc(enroll.batchId).get();
    if (batchDoc.exists) {
      const batchData = batchDoc.data()!;
      batchName = batchData.name ?? '';
      frequencyPlans = (batchData.frequencyPlans ?? []).map((p: any) => ({
        daysPerWeek: Number(p.daysPerWeek),
        monthlyFeePaise: Number(p.monthlyFeePaise),
      }));
    }
  }

  return {
    studentId: s.id,
    name: String(s.name ?? ''),
    maskedPhone: maskPhone(s.phone),
    externalStudentId: (s.externalStudentId as string) ?? null,
    batchName,
    monthlyFeeRupees,
    daysPerWeek,
    frequencyPlans,
    hasEmail: !!s.email,
    /** No usable mobile on file (missing, or a placeholder like 99999 99999). */
    needsPhone: !hasRealPhone(s.phone as string | null),
    /** Last month the fees cover (credits included): Ruia books a seat without paying for these. */
    coveredThrough: (s.feeCoveredThrough as string | null) ?? null,
  };
}

/** Return the student's fee-link token, creating one if they have none. */
export async function ensureFeeLinkToken(studentId: string): Promise<string> {
  const ref = db.collection('students').doc(studentId);
  const snap = await ref.get();
  const existing = snap.exists ? snap.data()?.feeLinkToken : null;
  if (isFeeLinkToken(existing)) return existing;
  const token = randomUUID().replace(/-/g, '');
  await ref.update({ feeLinkToken: token, updatedAt: new Date().toISOString() });
  return token;
}

export function studentFeeLink(token: string): string {
  return feeLinkUrl(appBaseUrl(), token);
}

/**
 * Public: GET /feeLink?k=<token> → what the fees page needs to open straight
 * on the payment screen for this student.
 */
export const feeLink = onRequest(
  { region: REGION, cors: true, timeoutSeconds: 30 },
  async (req, res): Promise<void> => {
    const token = String(req.query.k ?? req.body?.k ?? '').trim().toLowerCase();
    if (!isFeeLinkToken(token)) {
      res.status(400).json({ ok: false, error: 'This fee link is not valid. Please use the link exactly as it was sent.' });
      return;
    }
    const ip = req.ip ?? req.header('x-forwarded-for') ?? 'anon';
    if (!checkRateLimit(`feelink:${ip}`, 300, 5 * 60 * 1000)) {
      res.status(429).json({ ok: false, error: 'Too many requests. Try again in a few minutes.' });
      return;
    }

    try {
      const snap = await db.collection('students').where('feeLinkToken', '==', token).limit(1).get();
      if (snap.empty) {
        res.status(404).json({ ok: false, error: 'This fee link has expired or was replaced. Ask the academy for your new link, or pick your centre below.' });
        return;
      }
      const doc = snap.docs[0];
      const s = { id: doc.id, ...doc.data() } as { id: string; [k: string]: any };
      if (s.status !== 'ACTIVE' && s.status !== 'ON_HOLD') {
        res.status(410).json({ ok: false, error: 'This student is no longer active with the academy. Please contact us if that is wrong.' });
        return;
      }
      const centreDoc = s.primaryCentreId ? await db.collection('centres').doc(String(s.primaryCentreId)).get() : null;
      const c = centreDoc?.exists ? centreDoc.data()! : null;
      if (!c || !c.active || !c.centreCode) {
        res.status(404).json({ ok: false, error: "This student's centre isn't taking payments online right now." });
        return;
      }

      res.set('Cache-Control', 'private, no-store');
      res.status(200).json({
        ok: true,
        centre: { id: centreDoc!.id, name: c.name ?? '', city: c.city ?? '', centreCode: c.centreCode },
        student: await enrichStudentForFees(s),
        maskedEmail: maskEmail(s.email),
        coveredThrough: (s.feeCoveredThrough as string | null) ?? null,
      });
    } catch (err) {
      logger.error('[feeLink] error', { err });
      res.status(500).json({ ok: false, error: 'Internal server error' });
    }
  },
);

/**
 * Admin: POST /feeLinkAdmin
 *   { action: 'get',    studentId }   → { url }          (creates a token if missing)
 *   { action: 'reset',  studentId }   → { url }          (old link stops working)
 *   { action: 'centre', centreCode }  → { links: [{ studentId, name, phone, url }] }
 *   { action: 'all' }                 → { links: { [externalStudentId]: url } }  (reminder emails)
 */
export const feeLinkAdmin = onRequest(
  { region: REGION, cors: true, timeoutSeconds: 120 },
  async (req, res): Promise<void> => {
    if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'Method not allowed' }); return; }
    if (!(await requireAdminLike(req, res))) return;

    const action = String(req.body?.action ?? '');
    try {
      if (action === 'get' || action === 'reset') {
        const studentId = String(req.body?.studentId ?? '');
        const ref = db.collection('students').doc(studentId);
        if (!studentId || !(await ref.get()).exists) {
          res.status(404).json({ ok: false, error: 'Student not found' });
          return;
        }
        if (action === 'reset') {
          await ref.update({ feeLinkToken: randomUUID().replace(/-/g, ''), updatedAt: new Date().toISOString() });
        }
        const token = await ensureFeeLinkToken(studentId);
        res.status(200).json({ ok: true, url: studentFeeLink(token) });
        return;
      }

      if (action === 'centre' || action === 'all') {
        let q: FirebaseFirestore.Query = db.collection('students');
        if (action === 'centre') {
          const code = String(req.body?.centreCode ?? '').trim().toUpperCase();
          const c = await db.collection('centres').where('centreCode', '==', code).limit(1).get();
          if (c.empty) { res.status(404).json({ ok: false, error: `Centre "${code}" not found` }); return; }
          q = q.where('primaryCentreId', '==', c.docs[0].id);
        }
        const snap = await q.get();
        const active = snap.docs.filter((d) => ['ACTIVE', 'ON_HOLD'].includes(String(d.data().status)));

        // Mint missing tokens in batches of 400 (Firestore's batch limit is 500).
        const tokens = new Map<string, string>();
        let batch = db.batch();
        let pending = 0;
        const now = new Date().toISOString();
        for (const d of active) {
          let t = d.data().feeLinkToken;
          if (!isFeeLinkToken(t)) {
            t = randomUUID().replace(/-/g, '');
            batch.update(d.ref, { feeLinkToken: t, updatedAt: now });
            if (++pending === 400) { await batch.commit(); batch = db.batch(); pending = 0; }
          }
          tokens.set(d.id, t);
        }
        if (pending) await batch.commit();

        if (action === 'all') {
          const links: Record<string, string> = {};
          for (const d of active) {
            const ext = d.data().externalStudentId;
            if (ext) links[String(ext)] = studentFeeLink(tokens.get(d.id)!);
          }
          res.status(200).json({ ok: true, links });
          return;
        }
        const links = active
          .map((d) => ({
            studentId: d.id,
            name: String(d.data().name ?? ''),
            phone: (d.data().phone as string) ?? null,
            url: studentFeeLink(tokens.get(d.id)!),
          }))
          .sort((a, b) => a.name.localeCompare(b.name));
        res.status(200).json({ ok: true, links });
        return;
      }

      res.status(400).json({ ok: false, error: 'Unknown action' });
    } catch (err: any) {
      logger.error('[feeLinkAdmin] error', { action, err });
      res.status(500).json({ ok: false, error: err?.message ?? 'Internal error' });
    }
  },
);
