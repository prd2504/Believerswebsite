import { describe, it, expect } from 'vitest';
import {
  FEE_HELP_CONTACT,
  feeLinkUrl,
  feeLinkShareMessage,
  isFeeLinkToken,
  suggestFeeMonth,
  summariseCashHeld,
  upiIssueMessage,
  upiIssueText,
  upiPayUrl,
  whatsappUrl,
} from '@bba/shared';

const TOKEN = '0123456789abcdef0123456789abcdef';

describe('fee link tokens', () => {
  it('accepts exactly 32 lowercase hex characters', () => {
    expect(isFeeLinkToken(TOKEN)).toBe(true);
    expect(isFeeLinkToken(TOKEN.toUpperCase())).toBe(false);
    expect(isFeeLinkToken(TOKEN.slice(1))).toBe(false);
    expect(isFeeLinkToken(`${TOKEN}0`)).toBe(false);
    expect(isFeeLinkToken('')).toBe(false);
    expect(isFeeLinkToken(null)).toBe(false);
  });

  it('builds the link on the fees page, ignoring a trailing slash', () => {
    expect(feeLinkUrl('https://x.web.app/', TOKEN)).toBe(`https://x.web.app/fees?k=${TOKEN}`);
    expect(feeLinkUrl('https://x.web.app', TOKEN)).toBe(`https://x.web.app/fees?k=${TOKEN}`);
  });
});

describe('upiPayUrl', () => {
  it('rounds the amount and keeps the note short and plain', () => {
    const url = upiPayUrl({ upiId: '85287401@ubin', payeeName: 'BBA Sports', amountRupees: 2500.4, note: 'BBA Sanaya 2027-01' });
    expect(url.startsWith('upi://pay?')).toBe(true);
    expect(url).toContain('pa=85287401%40ubin');
    expect(url).toContain('am=2500&');
    expect(url).toContain('cu=INR');
    expect(url).toContain('tn=BBA%20Sanaya%202027-01');
  });

  it('strips characters UPI apps reject and caps the note at 40', () => {
    const url = upiPayUrl({ upiId: 'a@b', payeeName: 'P', amountRupees: 1, note: `BBA Ann&é#${'x'.repeat(60)}` });
    const tn = decodeURIComponent(url.split('tn=')[1]);
    expect(tn).not.toMatch(/[&é#]/);
    expect(tn.length).toBeLessThanOrEqual(40);
  });

  it('falls back to a default note when nothing usable is left', () => {
    expect(upiPayUrl({ upiId: 'a@b', payeeName: 'P', amountRupees: 1, note: '###' })).toContain('tn=BBA%20Fee');
  });
});

describe('UPI problem message', () => {
  const msg = upiIssueMessage({
    studentName: 'Sanaya Jain', centreName: 'Dadar', monthLabel: 'January 2027', amountRupees: 2500, issueCode: 'RECEIVER',
  });
  const lines = msg.split('\n');

  it('opens with the greeting and spaces the blocks with blank lines', () => {
    expect(lines[0]).toBe(`${FEE_HELP_CONTACT.name} sir,`);
    expect(lines[1]).toBe('');
    expect(msg).toContain('\n\nStudent: Sanaya Jain\nCentre: Dadar\nMonth: January 2027\nAmount: Rs 2,500\n\n');
    expect(msg).toContain(upiIssueText('RECEIVER'));
    expect(lines[lines.length - 1]).toBe('Thank you');
  });

  it('has no bullet or symbol at the start of any line', () => {
    for (const l of lines) expect(l).not.toMatch(/^\s*[-•*>#]/);
  });

  it('uses the generic line for an unknown code', () => {
    expect(upiIssueText('NOPE')).toBe(upiIssueText('OTHER'));
  });

  it('opens WhatsApp to the number with the message encoded', () => {
    const url = whatsappUrl('+91 90221 02921', msg);
    expect(url.startsWith('https://wa.me/919022102921?text=')).toBe(true);
    expect(decodeURIComponent(url.split('text=')[1])).toBe(msg);
  });
});

describe('feeLinkShareMessage', () => {
  it('puts the link on its own line with no symbols', () => {
    const m = feeLinkShareMessage('Aarav', `https://x/fees?k=${TOKEN}`);
    expect(m.split('\n')).toContain(`https://x/fees?k=${TOKEN}`);
    for (const l of m.split('\n')) expect(l).not.toMatch(/^\s*[-•*>#]/);
  });
});

describe('suggestFeeMonth', () => {
  it('suggests the current month when never paid or behind', () => {
    expect(suggestFeeMonth('2026-12', null)).toEqual({ month: '2026-12', paidUpThrough: null });
    expect(suggestFeeMonth('2026-12', '2026-11')).toEqual({ month: '2026-12', paidUpThrough: null });
  });

  it('suggests the month after cover when already paid, across a year end', () => {
    expect(suggestFeeMonth('2026-12', '2026-12')).toEqual({ month: '2027-01', paidUpThrough: '2026-12' });
    expect(suggestFeeMonth('2026-12', '2027-02')).toEqual({ month: '2027-03', paidUpThrough: '2027-02' });
  });
});

describe('summariseCashHeld', () => {
  const coachA = { uid: 'a', name: 'Aakash' };
  const coachB = { uid: 'b', name: 'Jaydeep' };
  it('totals cash still with each collector, largest first', () => {
    const out = summariseCashHeld([
      { id: '1', totalAmountPaise: 250000, status: 'PAID', cashStatus: 'WITH_COLLECTOR', cashCollectedBy: coachA },
      { id: '2', totalAmountPaise: 300000, status: 'PAID', cashStatus: 'WITH_COLLECTOR', cashCollectedBy: coachB },
      { id: '3', totalAmountPaise: 250000, status: 'PENDING', cashStatus: 'WITH_COLLECTOR', cashCollectedBy: coachA },
      { id: '4', totalAmountPaise: 999900, status: 'PAID', cashStatus: 'HANDED_OVER', cashCollectedBy: coachA },
      { id: '5', totalAmountPaise: 999900, status: 'REFUNDED', cashStatus: 'WITH_COLLECTOR', cashCollectedBy: coachB },
      { id: '6', totalAmountPaise: 999900, status: 'PAID', cashStatus: null, cashCollectedBy: null },
    ]);
    expect(out).toEqual([
      { uid: 'a', name: 'Aakash', totalPaise: 500000, count: 2, paymentIds: ['1', '3'] },
      { uid: 'b', name: 'Jaydeep', totalPaise: 300000, count: 1, paymentIds: ['2'] },
    ]);
  });
});

describe('Ruia half-price December 2026', () => {
  it('halves every plan for December only, to whole rupees', async () => {
    const { SLOT_PLANS, slotPlanPricePaise } = await import('@bba/shared');
    const dec = SLOT_PLANS.map((p) => slotPlanPricePaise(p, '2026-12') / 100);
    expect(dec).toEqual(SLOT_PLANS.map((p) => Math.round(p.amountPaise / 200)));
    expect(dec).toEqual([1500, 2000, 2250, 750, 2750]);
    for (const p of SLOT_PLANS) expect(slotPlanPricePaise(p, '2027-01')).toBe(p.amountPaise);
  });

  it('reopens Ruia on 16 December', async () => {
    const { centreClosureOn } = await import('@bba/shared');
    expect(centreClosureOn('RUI', '2026-12-15')).not.toBeNull();
    expect(centreClosureOn('RUI', '2026-12-16')).toBeNull();
  });

  it('shows the reopening notice, not the closed one, from 15 December', async () => {
    const { activeFeeNotices } = await import('@bba/shared');
    const ids = activeFeeNotices('RUI', '2026-12-16').map((n) => n.id);
    expect(ids).toContain('ruia-reopens-dec-2026');
    expect(ids).not.toContain('ruia-closed-dec-2026');
  });
});

describe('slot booking months (server check)', () => {
  it('accepts its own month or three in a row, refuses anything else', async () => {
    const { bookingCoverMonths, isBookingWindowOpen } = await import('@bba/shared');
    expect(bookingCoverMonths('2026-12', undefined)).toEqual(['2026-12']);
    expect(bookingCoverMonths('2026-11', ['2026-11', '2026-12', '2027-01'])).toEqual(['2026-11', '2026-12', '2027-01']);
    expect(bookingCoverMonths('2026-11', ['2027-01'])).toBeNull();
    expect(bookingCoverMonths('2026-11', ['2026-11', '2027-01'])).toBeNull();
    expect(bookingCoverMonths('2026-11', ['2026-11', '2026-12', '2027-02'])).toBeNull();
    // A November 3-month booking reaches January, so January's opening time applies.
    const cfg = { isOpen: true, openAt: null, openAtByMonth: { '2027-01': '2026-12-27T18:30:00+05:30' } };
    const covers = bookingCoverMonths('2026-11', ['2026-11', '2026-12', '2027-01'])!;
    expect(covers.every((m) => isBookingWindowOpen(cfg, new Date('2026-12-27T18:00:00+05:30'), m))).toBe(false);
    expect(covers.every((m) => isBookingWindowOpen(cfg, new Date('2026-12-27T18:31:00+05:30'), m))).toBe(true);
  });
});

describe('real phone numbers', () => {
  it('spots missing numbers and placeholders', async () => {
    const { hasRealPhone } = await import('@bba/shared');
    expect(hasRealPhone('9820012345')).toBe(true);
    expect(hasRealPhone('+91 98200 12345')).toBe(true);
    expect(hasRealPhone('99999 99999')).toBe(false);
    expect(hasRealPhone('9999999999')).toBe(false);
    expect(hasRealPhone('9876543210')).toBe(false);
    expect(hasRealPhone('12345')).toBe(false);
    expect(hasRealPhone('')).toBe(false);
    expect(hasRealPhone(null)).toBe(false);
  });
});

describe('Ruia seats per batch per day', () => {
  it('counts each player only on their own days, and stops at the limit', async () => {
    const { slotDayCounts, fullDaysFor } = await import('@bba/shared');
    const b = (planType: string, timeSlot: string, selectedDays: number[] = []) => ({ planType, timeSlot, selectedDays });
    const bookings = [
      ...Array.from({ length: 8 }, () => b('TWO_DAY', '07:00-08:00', [1, 3])),   // 8 on Mon+Wed
      b('THREE_DAY', '07:00-08:00'),                                              // Mon/Wed/Fri (fixed)
      b('TWO_DAY', '08:00-09:00', [1, 5]),
      b('GAMES_DAY', '07:00-09:00'),
    ];
    expect(slotDayCounts(bookings, '07:00-08:00')).toEqual({ 1: 9, 3: 9, 5: 1 });
    expect(slotDayCounts(bookings, '07:00-09:00')).toEqual({ 6: 1 });
    expect(fullDaysFor(bookings, '07:00-08:00', [3, 5], 8)).toEqual([3]);   // Wednesday full
    expect(fullDaysFor(bookings, '07:00-08:00', [5], 8)).toEqual([]);       // Friday has room
    expect(fullDaysFor(bookings, '08:00-09:00', [1, 3], 8)).toEqual([]);
  });
});

describe('Ruia roster days', () => {
  it('puts fixed-day plans on their days even with no saved days', async () => {
    const { bookingDays } = await import('@bba/shared');
    expect(bookingDays({ planType: 'THREE_DAY', selectedDays: [] })).toEqual([1, 3, 5]);
    expect(bookingDays({ planType: 'GAMES_DAY', selectedDays: [] })).toEqual([6]);
    expect(bookingDays({ planType: 'TWO_DAY', selectedDays: [] })).toEqual([]);
    expect(bookingDays({ planType: 'TWO_DAY', selectedDays: [1, 3] })).toEqual([1, 3]);
  });
});

describe('Tue/Thu batch', () => {
  it('counts a mixed-day plan on Tuesday and Thursday', async () => {
    const { slotDayCounts } = await import('@bba/shared');
    const vinay = { planType: 'FOUR_DAY', timeSlot: '06:00-07:00', selectedDays: [1, 2, 3, 4] };
    expect(slotDayCounts([vinay], '06:00-07:00')).toEqual({ 1: 1, 3: 1, 5: 0 });
    expect(slotDayCounts([vinay], '06:00-07:00-tt')).toEqual({ 2: 1, 4: 1 });
  });
});
