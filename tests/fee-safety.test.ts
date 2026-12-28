/**
 * Guards for the public fees page (Graphify review, Dec 2026):
 *  1. a public payment is PAID only with a matching amount AND a fees-page screenshot;
 *  2. the public student search returns a few matches, never a whole roster;
 *  4. reports count only confirmed PAID payments as paid.
 */
import { describe, it, expect } from 'vitest';
import {
  feeHoldNote,
  filterStudentsByName,
  isFeeScreenshotUrl,
  paymentAwaitingVerification,
  paymentCountsAsPaid,
  publicPaymentVerdict,
  STUDENT_SEARCH_MAX_RESULTS,
} from '@bba/shared';

const BUCKETS = ['bba-sports-prod.firebasestorage.app', 'bba-sports-prod.appspot.com'];
const CENTRE = 'centreDadar123';
const shot = (path: string, bucket = BUCKETS[0]) =>
  `https://firebasestorage.googleapis.com/v0/b/${bucket}/o/${encodeURIComponent(path)}?alt=media&token=abc`;

describe('isFeeScreenshotUrl', () => {
  it('accepts a fees-page screenshot for the same centre in our bucket', () => {
    expect(isFeeScreenshotUrl(shot(`fee-screenshots/${CENTRE}/2026-12-20_x1.jpg`), CENTRE, BUCKETS)).toBe(true);
    expect(isFeeScreenshotUrl(shot(`fee-screenshots/${CENTRE}/a.png`, BUCKETS[1]), CENTRE, BUCKETS)).toBe(true);
  });

  it('rejects missing or malformed URLs', () => {
    expect(isFeeScreenshotUrl(null, CENTRE, BUCKETS)).toBe(false);
    expect(isFeeScreenshotUrl(undefined, CENTRE, BUCKETS)).toBe(false);
    expect(isFeeScreenshotUrl('', CENTRE, BUCKETS)).toBe(false);
    expect(isFeeScreenshotUrl('not a url', CENTRE, BUCKETS)).toBe(false);
  });

  it('rejects any other host, even one that looks like ours', () => {
    expect(isFeeScreenshotUrl('https://example.com/proof.jpg', CENTRE, BUCKETS)).toBe(false);
    expect(isFeeScreenshotUrl(
      shot(`fee-screenshots/${CENTRE}/a.jpg`).replace('firebasestorage.googleapis.com', 'firebasestorage.googleapis.com.evil.io'),
      CENTRE, BUCKETS,
    )).toBe(false);
    expect(isFeeScreenshotUrl(shot(`fee-screenshots/${CENTRE}/a.jpg`).replace('https:', 'http:'), CENTRE, BUCKETS)).toBe(false);
  });

  it("rejects someone else's bucket", () => {
    expect(isFeeScreenshotUrl(shot(`fee-screenshots/${CENTRE}/a.jpg`, 'attacker.appspot.com'), CENTRE, BUCKETS)).toBe(false);
  });

  it('rejects a screenshot filed under another centre or another folder', () => {
    expect(isFeeScreenshotUrl(shot('fee-screenshots/otherCentre/a.jpg'), CENTRE, BUCKETS)).toBe(false);
    expect(isFeeScreenshotUrl(shot(`issue-photos/${CENTRE}/a.jpg`), CENTRE, BUCKETS)).toBe(false);
    expect(isFeeScreenshotUrl(shot(`fee-screenshots/${CENTRE}/`), CENTRE, BUCKETS)).toBe(false);
    expect(isFeeScreenshotUrl(shot(`fee-screenshots/${CENTRE}/../otherCentre/a.jpg`), CENTRE, BUCKETS)).toBe(false);
  });

  it('rejects everything when no bucket is configured', () => {
    expect(isFeeScreenshotUrl(shot(`fee-screenshots/${CENTRE}/a.jpg`), CENTRE, [])).toBe(false);
  });
});

describe('publicPaymentVerdict', () => {
  it('marks PAID only with a matching amount and proof', () => {
    expect(publicPaymentVerdict({ payerUnsure: false, amountMatchesPlan: true, hasProof: true }))
      .toEqual({ status: 'PAID', holdReason: null });
  });

  it('holds a payment with no screenshot, even at the right amount', () => {
    expect(publicPaymentVerdict({ payerUnsure: false, amountMatchesPlan: true, hasProof: false }))
      .toEqual({ status: 'PENDING', holdReason: 'NO_PROOF' });
  });

  it('holds a wrong amount even with a screenshot', () => {
    expect(publicPaymentVerdict({ payerUnsure: false, amountMatchesPlan: false, hasProof: true }))
      .toEqual({ status: 'PENDING', holdReason: 'AMOUNT_MISMATCH' });
  });

  it("puts the parent's own doubt first", () => {
    expect(publicPaymentVerdict({ payerUnsure: true, amountMatchesPlan: false, hasProof: false }))
      .toEqual({ status: 'PENDING', holdReason: 'PAYER_UNSURE' });
  });

  it('gives the admin a note for every hold reason', () => {
    expect(feeHoldNote('NO_PROOF', 2000)).toMatch(/No payment screenshot.*₹2000.*Mark Paid/);
    expect(feeHoldNote('AMOUNT_MISMATCH', 1)).toMatch(/₹1 does not match/);
    expect(feeHoldNote('PAYER_UNSURE', 2000)).toMatch(/bank statement/);
  });
});

describe('filterStudentsByName', () => {
  const roster = [
    'Aarav Shah', 'Aarya Patil', 'Kiaan Aarons', 'Riya Mehta', 'Aaradhya Iyer',
    'Om Aar', 'Zoya Khan', 'Aarush Rao', 'Aarohi Das', 'Aaryan Jain', 'Aashi Kapoor',
  ].map((name, i) => ({ id: `s${i}`, name }));

  it('returns nothing for a query under 2 characters', () => {
    expect(filterStudentsByName(roster, '')).toEqual([]);
    expect(filterStudentsByName(roster, 'a')).toEqual([]);
    expect(filterStudentsByName(roster, '   ')).toEqual([]);
    expect(filterStudentsByName(roster, undefined)).toEqual([]);
  });

  it('never returns more than the cap, however broad the query', () => {
    const out = filterStudentsByName(roster, 'aa');
    expect(out.length).toBe(STUDENT_SEARCH_MAX_RESULTS);
    expect(STUDENT_SEARCH_MAX_RESULTS).toBe(8);
  });

  it('matches case- and space-insensitively and puts name-starts first', () => {
    const out = filterStudentsByName(roster, '  AAR  ', 20).map((s) => s.name);
    expect(out).toContain('Kiaan Aarons');
    expect(out.every((n) => n.toLowerCase().includes('aar'))).toBe(true);
    expect(filterStudentsByName(roster, 'riya')).toEqual([{ id: 's3', name: 'Riya Mehta' }]);
  });

  it('ranks a name that starts with the query above one that only contains it', () => {
    const out = filterStudentsByName(
      [{ id: '1', name: 'Mariya Sen' }, { id: '2', name: 'Riya Mehta' }],
      'riya',
    );
    expect(out.map((s) => s.id)).toEqual(['2', '1']);
  });
});

describe('payment status for reports', () => {
  it('counts only PAID as paid', () => {
    expect(paymentCountsAsPaid('PAID')).toBe(true);
    for (const s of ['PENDING', 'OVERDUE', 'REFUNDED', 'WAIVED', undefined, null, '']) {
      expect(paymentCountsAsPaid(s as string)).toBe(false);
    }
  });

  it('flags PENDING as waiting for verification', () => {
    expect(paymentAwaitingVerification('PENDING')).toBe(true);
    expect(paymentAwaitingVerification('OVERDUE')).toBe(false);
    expect(paymentAwaitingVerification('PAID')).toBe(false);
  });
});
