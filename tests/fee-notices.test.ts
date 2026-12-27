import { describe, it, expect } from 'vitest';
import { activeFeeNotices } from '@bba/shared';

describe('fees page notices', () => {
  it('Dadar sees fees and gate pass on 30 Oct; RBI sees no gate pass', () => {
    expect(activeFeeNotices('DAD', '2026-10-30').map((n) => n.id)).toEqual(['fees-nov-2026', 'gate-pass-dadar']);
    expect(activeFeeNotices('RBI', '2026-10-30').map((n) => n.id)).toEqual(['fees-nov-2026']);
  });
  it('December: fees for Dadar and RBI till the 5th, gate pass for Dadar, closure note for Ruia', () => {
    expect(activeFeeNotices('DAD', '2026-12-01').map((n) => n.id)).toEqual(['fees-dec-2026', 'gate-pass-dadar-dec']);
    expect(activeFeeNotices('RBI', '2026-12-06').map((n) => n.id)).toEqual([]);
    expect(activeFeeNotices('RUI', '2026-12-10').map((n) => n.id)).toEqual(['ruia-closed-dec-2026']);
  });
  it('Diwali notice runs to 11 Nov and each notice expires on its own', () => {
    expect(activeFeeNotices('RBI', '2026-11-08').map((n) => n.id)).toEqual(['diwali-2026']);
    expect(activeFeeNotices('BAN', '2026-11-11').map((n) => n.id)).toEqual(['diwali-2026']);
    expect(activeFeeNotices('RBI', '2026-11-12')).toEqual([]);
    expect(activeFeeNotices('RUI', '2026-10-30')).toEqual([]);
  });
  it('January: fees notice for Dadar, RBI and Ruia till the 5th; Ruia booking notice; Dadar gate pass in January', () => {
    expect(activeFeeNotices('RBI', '2026-12-27').map((n) => n.id)).toEqual(['fees-jan-2027']);
    expect(activeFeeNotices('RUI', '2026-12-27').map((n) => n.id)).toEqual(['fees-jan-2027', 'ruia-bookings-jan-2027']);
    expect(activeFeeNotices('DAD', '2027-01-02').map((n) => n.id)).toEqual(['fees-jan-2027', 'gate-pass-dadar-jan']);
    expect(activeFeeNotices('DAD', '2027-01-06').map((n) => n.id)).toEqual(['gate-pass-dadar-jan']);
    expect(activeFeeNotices('BAN', '2026-12-27')).toEqual([]);
  });
});
