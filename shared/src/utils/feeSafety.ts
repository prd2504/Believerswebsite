/**
 * Guards for the public /fees page. Pure functions so the backend and the
 * tests share exactly one definition.
 *
 * Background: the Graphify review of the fees code (Dec 2026) found that the
 * public submitFeePayment endpoint marked a payment PAID on the caller's word
 * alone, as long as the amount matched a plan price. A PAID payment triggers
 * the receipt email and, at Dadar, the gate pass. These helpers decide when a
 * public submission may go straight to PAID and when it waits for an admin.
 */

/** Why a public submission was held for an admin instead of marked paid. */
export type FeeHoldReason = 'PAYER_UNSURE' | 'AMOUNT_MISMATCH' | 'NO_PROOF';

export interface PublicPaymentVerdict {
  status: 'PAID' | 'PENDING';
  holdReason: FeeHoldReason | null;
}

/**
 * True when `url` is a Firebase Storage download URL for an object under
 * fee-screenshots/<centreId>/ in one of `allowedBuckets`. That is the only
 * place the fees page uploads a payment screenshot to, so any other URL (or a
 * screenshot filed under a different centre) is not accepted as proof.
 */
export function isFeeScreenshotUrl(
  url: string | null | undefined,
  centreId: string,
  allowedBuckets: readonly string[],
): boolean {
  if (!url || !centreId || allowedBuckets.length === 0) return false;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.hostname !== 'firebasestorage.googleapis.com') return false;
  // /v0/b/<bucket>/o/<url-encoded object path>
  const m = /^\/v0\/b\/([^/]+)\/o\/([^/]+)$/.exec(u.pathname);
  if (!m) return false;
  const [, bucket, encodedPath] = m;
  if (!allowedBuckets.includes(bucket)) return false;
  let objectPath: string;
  try {
    objectPath = decodeURIComponent(encodedPath);
  } catch {
    return false;
  }
  if (objectPath.includes('..')) return false;
  const prefix = `fee-screenshots/${centreId}/`;
  return objectPath.startsWith(prefix) && objectPath.length > prefix.length;
}

/**
 * Decide the status of a payment submitted on the public fees page.
 *
 * A payment goes straight to PAID only when the amount matches a known plan
 * price (or the centre has no prices to check against) AND it carries proof:
 * a payment screenshot uploaded through the fees page. Everything else is
 * recorded as PENDING for an admin to Mark Paid, which is when the receipt
 * and gate pass go out.
 *
 * Order matters only for the reason shown to the admin: the parent's own
 * doubt first, then a wrong amount, then missing proof.
 */
export function publicPaymentVerdict(input: {
  payerUnsure: boolean;
  amountMatchesPlan: boolean;
  hasProof: boolean;
}): PublicPaymentVerdict {
  if (input.payerUnsure) return { status: 'PENDING', holdReason: 'PAYER_UNSURE' };
  if (!input.amountMatchesPlan) return { status: 'PENDING', holdReason: 'AMOUNT_MISMATCH' };
  if (!input.hasProof) return { status: 'PENDING', holdReason: 'NO_PROOF' };
  return { status: 'PAID', holdReason: null };
}

/** The note an admin sees on a held payment. */
export function feeHoldNote(reason: FeeHoldReason, amountRupees: number): string {
  switch (reason) {
    case 'PAYER_UNSURE':
      return 'Parent says the money was debited but their UPI app showed failed or pending. Check the bank statement, then Mark Paid.';
    case 'AMOUNT_MISMATCH':
      return `Amount ₹${amountRupees} does not match any plan price — check the payment, then Mark Paid.`;
    case 'NO_PROOF':
      return `No payment screenshot was attached to this ₹${amountRupees} payment — check the bank statement or with the coach, then Mark Paid.`;
  }
}

/**
 * Whether a payment counts as paid for reports. Only a confirmed PAID payment
 * does: PENDING and OVERDUE are money not yet confirmed, and REFUNDED /
 * WAIVED no longer hold the months they covered.
 */
export function paymentCountsAsPaid(status: string | null | undefined): boolean {
  return status === 'PAID';
}

/** A payment that is recorded and waiting for an admin to check it. */
export function paymentAwaitingVerification(status: string | null | undefined): boolean {
  return status === 'PENDING';
}

/** Shortest search the public student search answers. */
export const STUDENT_SEARCH_MIN_CHARS = 2;
/** Most names the public student search returns for one query. */
export const STUDENT_SEARCH_MAX_RESULTS = 8;

function normaliseName(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Server-side name filter for the public student search. Returns at most
 * STUDENT_SEARCH_MAX_RESULTS matches for a query of at least
 * STUDENT_SEARCH_MIN_CHARS characters, and nothing for a shorter one, so the
 * endpoint can no longer hand out a centre's whole roster in one call.
 * Names that start with the query come first, then alphabetical.
 */
export function filterStudentsByName<T extends { name?: unknown }>(
  students: readonly T[],
  query: string | null | undefined,
  limit: number = STUDENT_SEARCH_MAX_RESULTS,
): T[] {
  const q = normaliseName(String(query ?? ''));
  if (q.length < STUDENT_SEARCH_MIN_CHARS) return [];
  const scored = students
    .map((s) => ({ s, name: normaliseName(String(s.name ?? '')) }))
    .filter(({ name }) => name.includes(q))
    .sort((a, b) => {
      const aStarts = a.name.startsWith(q) || a.name.includes(` ${q}`) ? 0 : 1;
      const bStarts = b.name.startsWith(q) || b.name.includes(` ${q}`) ? 0 : 1;
      return aStarts - bStarts || a.name.localeCompare(b.name);
    });
  return scored.slice(0, Math.max(0, limit)).map(({ s }) => s);
}
