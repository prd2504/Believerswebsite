import { describe, it, expect } from 'vitest';
import {
  hourSlotsOf, playerSlot, hourSlotLabel, normaliseSlotKey, compareSlots, summariseHours,
} from '@bba/shared';

describe('hour slots', () => {
  it('splits a 6 to 9 block into hours when no slots are set', () => {
    expect(hourSlotsOf({ startTime: '06:00', endTime: '09:00' })).toEqual(['06:00-07:00', '07:00-08:00', '08:00-09:00']);
  });

  it('keeps a one-hour or odd-length batch whole', () => {
    expect(hourSlotsOf({ startTime: '18:00', endTime: '19:00' })).toEqual(['18:00-19:00']);
    expect(hourSlotsOf({ startTime: '18:00', endTime: '19:30' })).toEqual(['18:00-19:30']);
  });

  it('uses the slots set on the batch over splitting', () => {
    expect(hourSlotsOf({
      startTime: '06:00', endTime: '09:00',
      timeSlots: [{ startTime: '07:00', endTime: '09:00' }, { startTime: '06:00', endTime: '07:00' }],
    })).toEqual(['06:00-07:00', '07:00-09:00']);
  });

  it("finds a player's hour from their enrolment, or asks", () => {
    const ruia = { startTime: '06:00', endTime: '09:00' };
    expect(playerSlot(ruia, '07:00')).toBe('07:00-08:00');
    expect(playerSlot(ruia, null)).toBeNull();
    expect(playerSlot(ruia, '10:00')).toBeNull();
    expect(playerSlot({ startTime: '18:00', endTime: '19:00' }, null)).toBe('18:00-19:00');
  });

  it('reads old dash styles and labels hours plainly', () => {
    expect(normaliseSlotKey('6:00–7:00')).toBe('06:00-07:00');
    expect(normaliseSlotKey('nonsense')).toBeNull();
    expect(hourSlotLabel('06:00-07:00')).toBe('6 to 7 am');
    expect(hourSlotLabel('17:00-18:00')).toBe('5 to 6 pm');
    expect(hourSlotLabel('11:00-12:30')).toBe('11 am to 12:30 pm');
    expect(['08:00-09:00', '06:00-07:00', '17:00-18:00'].sort(compareSlots)).toEqual(['06:00-07:00', '08:00-09:00', '17:00-18:00']);
  });

  it('sums players per hour per centre over a month, across batches', () => {
    const rows = summariseHours([
      { date: '2026-12-21', sessions: [
        { centreId: 'rui', byHour: { '06:00-07:00': 5, '07:00-08:00': 3 } },
        { centreId: 'rui', byHour: { '06:00-07:00': 2 } },
      ] },
      { date: '2026-12-22', sessions: [{ centreId: 'rui', byHour: { '06:00-07:00': 9 } }] },
    ]);
    expect(rows).toEqual([
      { centreId: 'rui', hour: '06:00-07:00', days: 2, total: 16, average: 8, busiest: { date: '2026-12-22', players: 9 } },
      { centreId: 'rui', hour: '07:00-08:00', days: 1, total: 3, average: 3, busiest: { date: '2026-12-21', players: 3 } },
    ]);
  });
});
