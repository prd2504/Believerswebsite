/**
 * Every 30 minutes: give the sheet any held payment whose rows it doesn't
 * have yet — those held before held payments were written to the sheet, and
 * any whose first write failed. Marked "[PENDING]" there until Mark Paid.
 */

import { onSchedule } from 'firebase-functions/v2/scheduler';
import { logger } from 'firebase-functions';
import { db } from '../admin.js';
import { syncHeldPayment } from './onFeePaymentCreated.js';

export const heldPaymentSheetCatchup = onSchedule(
  { schedule: 'every 30 minutes', region: 'asia-south1', timeZone: 'Asia/Kolkata', timeoutSeconds: 300 },
  async () => {
    const snap = await db.collection('payments')
      .where('status', '==', 'PENDING')
      .where('needsVerification', '==', true)
      .limit(200)
      .get();
    let synced = 0;
    for (const d of snap.docs) {
      const p = d.data();
      if (p.heldSheetSyncedAt || p.sideEffectsCompletedAt) continue;
      if (!['PUBLIC_FEES_PAGE', 'ADMIN_MANUAL', 'COACH_CASH'].includes(String(p.paymentSource))) continue;
      try {
        if ((await syncHeldPayment(d.id)) === 'synced') synced++;
      } catch (e) {
        logger.warn('[heldPaymentSheetCatchup] failed', { id: d.id, error: (e as Error)?.message });
      }
    }
    logger.info('[heldPaymentSheetCatchup] done', { checked: snap.size, synced });
  },
);
