/**
 * Personal fee links, payment attempts / UPI problem reports, and cash taken
 * at the court. Server side lives in functions/src/fees/{feeLink,feeIntent,
 * recordCashPayment}.ts.
 */

import {
  collection, doc, getDocs, query, where, writeBatch, updateDoc,
} from 'firebase/firestore';
import { auth, db } from '@/lib/firebase';
import type { CentreOption, StudentSearchResult } from '@/services/publicFeesService';

const FUNCTIONS_BASE = import.meta.env.VITE_FUNCTIONS_BASE_URL
  || `https://${import.meta.env.VITE_FUNCTIONS_REGION || 'asia-south1'}-${import.meta.env.VITE_FIREBASE_PROJECT_ID}.cloudfunctions.net`;

async function readJson(res: Response, fallback: string): Promise<any> {
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON error page */ }
  if (!res.ok || data?.ok === false) {
    const err = new Error(data?.error || `${fallback} (HTTP ${res.status})`) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  return data;
}

async function authedPost(fn: string, body: unknown, fallback: string): Promise<any> {
  const user = auth.currentUser;
  if (!user) throw new Error('You are signed out. Reload and sign in again.');
  const token = await user.getIdToken();
  const res = await fetch(`${FUNCTIONS_BASE}/${fn}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  return readJson(res, fallback);
}

// ── Public (fees page) ───────────────────────────────────────────────────────

export interface FeeLinkView {
  centre: CentreOption;
  student: StudentSearchResult;
  maskedEmail: string | null;
  coveredThrough: string | null;
}

export async function fetchFeeLink(token: string): Promise<FeeLinkView> {
  const res = await fetch(`${FUNCTIONS_BASE}/feeLink?k=${encodeURIComponent(token)}`);
  return readJson(res, 'Could not open this fee link');
}

interface IntentBase {
  centreCode: string;
  studentId: string;
  month: string;
  amountRupees: number;
  billingCycle?: 'MONTHLY' | 'QUARTERLY';
}

/**
 * Record that the parent tapped Pay. Sent with keepalive so it survives the
 * page handing over to the UPI app; never throws.
 */
export async function startFeeIntent(input: IntentBase): Promise<string | null> {
  try {
    const res = await fetch(`${FUNCTIONS_BASE}/feeIntent`, {
      method: 'POST',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'START', ...input }),
    });
    const data = await res.json().catch(() => null);
    return data?.intentId ?? null;
  } catch {
    return null;
  }
}

/** Tell the office UPI failed. keepalive so it still goes if WhatsApp opens over the page. */
export async function reportUpiIssue(input: IntentBase & { issueCode: string; intentId?: string | null }): Promise<void> {
  try {
    await fetch(`${FUNCTIONS_BASE}/feeIntent`, {
      method: 'POST',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'ISSUE', ...input }),
    });
  } catch { /* the WhatsApp message is the main channel; this is the backstop */ }
}

// ── Admin: fee links ─────────────────────────────────────────────────────────

export async function getStudentFeeLink(studentId: string): Promise<string> {
  return (await authedPost('feeLinkAdmin', { action: 'get', studentId }, 'Could not get the fee link')).url;
}

export async function resetStudentFeeLink(studentId: string): Promise<string> {
  return (await authedPost('feeLinkAdmin', { action: 'reset', studentId }, 'Could not reset the fee link')).url;
}

export interface CentreFeeLink { studentId: string; name: string; phone: string | null; url: string }

export async function getCentreFeeLinks(centreCode: string): Promise<CentreFeeLink[]> {
  return (await authedPost('feeLinkAdmin', { action: 'centre', centreCode }, 'Could not load the fee links')).links;
}

// ── Coach / manager: cash ────────────────────────────────────────────────────

export interface CashResult {
  paymentId: string;
  externalInvoiceNo: string;
  pendingVerification: boolean;
  hasEmail: boolean;
}

export async function recordCashPayment(input: {
  studentId: string;
  batchId: string;
  month: string;
  amountRupees: number;
  billingCycle?: 'MONTHLY' | 'QUARTERLY';
}): Promise<CashResult> {
  return authedPost('recordCashPayment', input, 'Could not record the cash');
}

export interface CashPaymentRow {
  id: string;
  studentId: string;
  month: string;
  totalAmountPaise: number;
  status: string;
  cashStatus: string | null;
  cashCollectedBy: { uid: string; name: string; role: string } | null;
  createdAt: string;
  externalInvoiceNo: string | null;
  centreId: string;
}

function toCashRow(id: string, d: any): CashPaymentRow {
  return {
    id,
    studentId: d.studentId,
    month: d.month,
    totalAmountPaise: d.totalAmountPaise ?? 0,
    status: d.status,
    cashStatus: d.cashStatus ?? null,
    cashCollectedBy: d.cashCollectedBy ?? null,
    createdAt: d.createdAt ?? '',
    externalInvoiceNo: d.externalInvoiceNo ?? null,
    centreId: d.centreId ?? '',
  };
}

/** Cash this coach took that the office hasn't marked received. */
export async function getMyCashHeld(uid: string): Promise<CashPaymentRow[]> {
  const snap = await getDocs(query(collection(db, 'payments'), where('cashCollectedBy.uid', '==', uid)));
  return snap.docs
    .map((d) => toCashRow(d.id, d.data()))
    .filter((p) => p.cashStatus === 'WITH_COLLECTOR' && (p.status === 'PAID' || p.status === 'PENDING'))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Admin: all cash still with collectors. */
export async function getCashWithCollectors(): Promise<CashPaymentRow[]> {
  const snap = await getDocs(query(collection(db, 'payments'), where('cashStatus', '==', 'WITH_COLLECTOR')));
  return snap.docs.map((d) => toCashRow(d.id, d.data()))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function markCashHandedOver(paymentIds: string[], byUid: string): Promise<void> {
  const now = new Date().toISOString();
  for (let i = 0; i < paymentIds.length; i += 400) {
    const batch = writeBatch(db);
    for (const id of paymentIds.slice(i, i + 400)) {
      batch.update(doc(db, 'payments', id), {
        cashStatus: 'HANDED_OVER', cashHandedOverAt: now, cashHandedOverBy: byUid,
        updatedAt: now, updatedBy: byUid,
      });
    }
    await batch.commit();
  }
}

// ── Admin: UPI problems ──────────────────────────────────────────────────────

export interface UpiIssueRow {
  id: string;
  studentId: string;
  studentName: string;
  centreName: string;
  month: string;
  amountPaise: number;
  issueCode: string;
  message: string;
  createdAt: string;
}

export async function getOpenUpiIssues(): Promise<UpiIssueRow[]> {
  const snap = await getDocs(query(collection(db, 'upiIssues'), where('status', '==', 'OPEN')));
  return snap.docs
    .map((d) => ({ id: d.id, ...(d.data() as Omit<UpiIssueRow, 'id'>) }))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function resolveUpiIssue(id: string, byUid: string): Promise<void> {
  await updateDoc(doc(db, 'upiIssues', id), { status: 'RESOLVED', resolvedAt: new Date().toISOString(), resolvedBy: byUid });
}
