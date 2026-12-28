/**
 * Dated notices shown on the public /fees page, per centre.
 *
 * Each one disappears on its own after `until`, so an announcement can never
 * linger past its date. Edit this list to add the next one.
 */

import type { IsoDate } from './common.js';

export interface FeeNotice {
  id: string;
  /** Centre codes it applies to. */
  centreCodes: readonly string[];
  /** Shown from / until these IST dates, inclusive. */
  from: IsoDate;
  until: IsoDate;
  tone: 'info' | 'warning';
  title: string;
  body: string;
}

export const FEE_NOTICES: readonly FeeNotice[] = [
  {
    id: 'fees-jan-2027',
    centreCodes: ['DAD', 'RBI', 'RUI'],
    from: '2026-12-25',
    until: '2027-01-05',
    tone: 'warning',
    title: 'January fees: last date 5 January',
    body: 'Please pay January fees on this page by Tuesday, 5 January. Already paid ahead, or carried forward from October at Ruia? The page shows "Paid up to January" and there is nothing to pay.',
  },
  {
    id: 'ruia-bookings-jan-2027',
    centreCodes: ['RUI'],
    from: '2026-12-26',
    until: '2027-01-05',
    tone: 'info',
    title: 'January slot bookings open Sunday 27 December, 6:30 pm',
    body: 'Book your time slot and pay on this page. Seats in each slot are first come, first served. The booking opens on its own at 6:30 pm; if you are early, the page counts down.',
  },
  {
    id: 'gate-pass-dadar-jan',
    centreCodes: ['DAD'],
    from: '2027-01-01',
    until: '2027-01-31',
    tone: 'info',
    title: 'Gate pass for Dadar',
    body: 'Your January gate pass is emailed as soon as your fee is recorded. Keep it on your phone (or printed) and show it at the gate. Entry is by gate pass.',
  },
  {
    id: 'fees-dec-2026',
    centreCodes: ['DAD', 'RBI'],
    from: '2026-11-25',
    until: '2026-12-05',
    tone: 'warning',
    title: 'December fees — last date 5 December',
    body: 'Please pay December fees on this page by Saturday, 5 December. Quarterly payers covered through December need not pay.',
  },
  {
    id: 'gate-pass-dadar-dec',
    centreCodes: ['DAD'],
    from: '2026-12-01',
    until: '2026-12-31',
    tone: 'info',
    title: 'Gate pass for Dadar',
    body: 'Your December gate pass is emailed as soon as your fee is recorded. Keep it on your phone (or printed) and show it at the gate — entry is by gate pass.',
  },
  {
    id: 'ruia-closed-dec-2026',
    centreCodes: ['RUI'],
    from: '2026-12-01',
    until: '2026-12-14',
    tone: 'warning',
    title: 'Ruia College courts still closed',
    body: 'The renovation is not finished yet, so there are no Ruia classes, fees or slot bookings for now. We will message every family as soon as the reopening date is confirmed.',
  },
  {
    id: 'ruia-reopens-dec-2026',
    centreCodes: ['RUI'],
    from: '2026-12-15',
    until: '2026-12-24',
    tone: 'info',
    title: 'Ruia College reopens Wednesday 16 December',
    body: 'Paid for October? The rest of December is free, nothing to pay. Everyone else, including anyone whose October fee was refunded, pays half the monthly fee for 16 to 31 December. Fees are back to normal from January, due by 5 January.',
  },
  {
    id: 'ruia-closed-nov-2026',
    centreCodes: ['RUI'],
    from: '2026-11-27',
    until: '2026-11-30',
    tone: 'warning',
    title: 'Ruia College courts closed through November',
    body: 'Renovation has kept the courts shut for all of November, so there is no November fee or slot booking for Ruia. The earliest the courts can reopen is 1 December — we will confirm before then.',
  },
  {
    id: 'fees-nov-2026',
    centreCodes: ['DAD', 'RBI'],
    from: '2026-10-25',
    until: '2026-11-05',
    tone: 'warning',
    title: 'November fees — last date 5 November',
    body: 'Please pay November fees on this page by Thursday, 5 November. Quarterly payers covered through November need not pay.',
  },
  {
    id: 'gate-pass-dadar',
    centreCodes: ['DAD'],
    from: '2026-10-25',
    until: '2026-11-30',
    tone: 'info',
    title: 'Gate pass for Dadar',
    body: 'Your gate pass is emailed to you as soon as your fee is recorded. Keep it on your phone (or printed) and show it at the gate — entry is by gate pass.',
  },
  {
    id: 'diwali-2026',
    centreCodes: ['DAD', 'RBI', 'BAN'],
    from: '2026-11-02',
    until: '2026-11-11',
    tone: 'info',
    title: 'Diwali vacation: 8–11 November',
    body: 'No classes from Sunday 8 to Wednesday 11 November. Classes resume on Thursday, 12 November. Happy Diwali!',
  },
];

/** Notices to show today. With no centre chosen yet, every live notice. */
export function activeFeeNotices(centreCode: string | null | undefined, today: IsoDate): FeeNotice[] {
  return FEE_NOTICES.filter((n) =>
    today >= n.from && today <= n.until && (!centreCode || n.centreCodes.includes(centreCode)));
}
