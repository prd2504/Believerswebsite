import { describe, it, expect } from 'vitest';
import { liveState, formatMinutes } from '../webapp/src/lib/coachSessions';
import { hourSlotsOf } from '@bba/shared';

// Wednesday 23 Dec 2026, Ruia 6 to 9 am.
const ruia = { startTime: '06:00', endTime: '09:00', offeredDays: [1, 2, 3, 4, 5] };
const at = (hhmm: string) => Date.parse(`2026-12-23T${hhmm}:00+05:30`);
const state = (hhmm: string, session: Parameters<typeof liveState>[0]['session'] = null, extra = {}) =>
  liveState({ batch: ruia, date: '2026-12-23', nowMs: at(hhmm), session, hours: hourSlotsOf(ruia), ...extra });

describe('coach live state', () => {
  it('is later, then starting soon in the half hour before', () => {
    expect(state('05:00').phase).toBe('LATER');
    expect(state('05:40')).toMatchObject({ phase: 'SOON', minutesLeft: 20 });
  });

  it('is live during the session, with the hour on now and time left', () => {
    expect(state('07:15')).toMatchObject({ phase: 'LIVE', currentHour: '07:00-08:00', minutesLeft: 105 });
  });

  it('stays live after an early save, so late arrivals can be added', () => {
    expect(state('07:15', { firstTakenAt: '2026-12-23T01:40:00.000Z' }).phase).toBe('LIVE');
  });

  it('is due until 9 pm after the batch ends, then overdue', () => {
    expect(state('09:20')).toMatchObject({ phase: 'DUE', minutesLeft: 700 });
    expect(state('20:59').phase).toBe('DUE');
    expect(state('21:01').phase).toBe('OVERDUE');
  });

  it('is done once saved after the session, and respects not held, closed and off days', () => {
    expect(state('09:20', { firstTakenAt: '2026-12-23T03:45:00.000Z' }).phase).toBe('SAVED');
    expect(state('07:00', { cancelled: true }).phase).toBe('NOT_HELD');
    expect(state('07:00', null, { closed: true }).phase).toBe('CLOSED');
    expect(liveState({ batch: ruia, date: '2026-12-27', nowMs: Date.parse('2026-12-27T07:00:00+05:30') }).phase).toBe('OFF');
  });

  it('formats minutes plainly', () => {
    expect(formatMinutes(45)).toBe('45 min');
    expect(formatMinutes(60)).toBe('1h');
    expect(formatMinutes(105)).toBe('1h 45m');
  });
});
