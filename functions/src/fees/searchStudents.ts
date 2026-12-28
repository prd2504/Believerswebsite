import { onRequest } from 'firebase-functions/v2/https';
import { logger } from 'firebase-functions';
import { filterStudentsByName } from '@bba/shared';
import { db } from '../admin.js';
import { searchStudentsSchema } from './validation.js';
import { checkRateLimit } from './rateLimiter.js';
import { enrichStudentForFees } from './feeLink.js';

/**
 * Name search for the public /fees page.
 *
 *   GET /searchStudents?centreCode=DAD&q=aar
 *
 * Returns at most 8 ACTIVE / ON_HOLD students at the centre whose name
 * contains `q` (2+ characters), phone numbers masked, enriched with batch
 * name, monthly fee and the batch's frequencyPlans. Without a usable `q` it
 * returns no students, only `centrePlans` (the centre's plan prices, which
 * the page shows a newly registered student).
 *
 * This used to return the centre's whole roster for client-side filtering,
 * so one unauthenticated call listed every student's name, masked phone and
 * batch (Graphify review, Dec 2026). The filter now runs here.
 */

export const searchStudents = onRequest(
  {
    region: 'asia-south1',
    cors: true,
    timeoutSeconds: 30,
  },
  async (req, res): Promise<void> => {
    const centreCode = req.query.centreCode ?? req.body?.centreCode;
    const rawQ = req.query.q ?? req.body?.q;
    const parsed = searchStudentsSchema.safeParse({
      centreCode,
      q: typeof rawQ === 'string' ? rawQ : undefined,
    });
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: 'Validation failed', details: parsed.error.flatten() });
      return;
    }

    // One parent types several letters, so allow a few lookups per name.
    const ip = req.ip ?? req.header('x-forwarded-for') ?? 'anon';
    if (!checkRateLimit(`search:${ip}`, 300, 5 * 60 * 1000)) {
      res.status(429).json({ ok: false, error: 'Too many requests. Try again in a few minutes.' });
      return;
    }

    try {
      const centreSnap = await db
        .collection('centres')
        .where('centreCode', '==', parsed.data.centreCode)
        .where('active', '==', true)
        .limit(1)
        .get();

      if (centreSnap.empty) {
        res.status(404).json({ ok: false, error: `Centre "${parsed.data.centreCode}" not found` });
        return;
      }

      const centreId = centreSnap.docs[0].id;

      const isNameSearch = (parsed.data.q ?? '').trim().length >= 2;

      // The centre's plan prices, one per days/week (lowest wins on a clash).
      // Only for the plans call (no name), so a name search costs no extra read.
      let centrePlans: Array<{ daysPerWeek: number; monthlyFeePaise: number }> = [];
      if (!isNameSearch) {
        const batchSnap = await db.collection('batches')
          .where('centreId', '==', centreId).where('status', '==', 'ACTIVE').get();
        const plans = new Map<number, number>();
        batchSnap.docs.forEach((b) => ((b.data().frequencyPlans as any[]) ?? []).forEach((p) => {
          const days = Number(p?.daysPerWeek);
          const fee = Number(p?.monthlyFeePaise);
          if (!(days > 0) || !(fee > 0)) return;
          const prev = plans.get(days);
          if (prev === undefined || fee < prev) plans.set(days, fee);
        }));
        centrePlans = Array.from(plans.entries())
          .map(([daysPerWeek, monthlyFeePaise]) => ({ daysPerWeek, monthlyFeePaise }))
          .sort((a, b) => a.daysPerWeek - b.daysPerWeek);
      }

      let results: Awaited<ReturnType<typeof enrichStudentForFees>>[] = [];
      if (isNameSearch) {
        const studentsSnap = await db
          .collection('students')
          .where('primaryCentreId', '==', centreId)
          .get();
        const active = studentsSnap.docs
          .map((d) => ({ id: d.id, ...d.data() }) as { id: string; name?: unknown; status?: unknown })
          .filter((s) => s.status === 'ACTIVE' || s.status === 'ON_HOLD');
        const matches = filterStudentsByName(active, parsed.data.q);
        results = await Promise.all(matches.map((s) => enrichStudentForFees(s)));
      }

      logger.info('[searchStudents] returned', { centreCode: parsed.data.centreCode, count: results.length });

      res.set('Cache-Control', 'private, max-age=60');
      res.status(200).json({ ok: true, students: results, centrePlans });
    } catch (err) {
      logger.error('[searchStudents] error', { err });
      res.status(500).json({ ok: false, error: 'Internal server error' });
    }
  },
);
