import { describe, it, expect } from 'vitest';
import { parsePastedList, matchPastedName, osaDistance, type Candidate } from '../webapp/src/lib/attendancePaste';

const MESSAGE = `add these names as attendance for 01 december
Date 01/12/26
Krti
Hrushin
Sia
Sherya
Praneet (new student)

6 to 7 Batch
Mayank
Srushti`;

describe('reading a pasted list', () => {
  const out = parsePastedList(MESSAGE.split('\n').slice(1).join('\n'));

  it('picks up the date', () => {
    expect(out.date).toBe('2026-12-01');
  });

  it('reads names, strips notes, flags new students', () => {
    expect(out.names.map((n) => n.name)).toEqual(['Krti', 'Hrushin', 'Sia', 'Sherya', 'Praneet', 'Mayank', 'Srushti']);
    expect(out.names.find((n) => n.name === 'Praneet')?.markedNew).toBe(true);
  });

  it('a "6 to 7 Batch" header puts the names after it in the 6 PM slot', () => {
    expect(out.names.find((n) => n.name === 'Sia')?.slotHour).toBeNull();
    expect(out.names.find((n) => n.name === 'Mayank')?.slotHour).toBe(18);
  });

  it('ignores bullets and numbering', () => {
    expect(parsePastedList('1. Aarav\n- Diya\n• Kabir').names.map((n) => n.name)).toEqual(['Aarav', 'Diya', 'Kabir']);
  });
});

describe('matching a name to a student', () => {
  const students: Candidate[] = [
    { id: 'kriti', name: 'Kriti Sharma', tier: 0 },
    { id: 'shreya', name: 'Shreya Patil', tier: 0 },
    { id: 'sia', name: 'Sia Mehta', tier: 2 },
    { id: 'gaurav', name: 'Gaurav Joshi', tier: 2 },
    { id: 'ayush1', name: 'Ayush Rao', tier: 2 },
    { id: 'ayush2', name: 'Ayush Kulkarni', tier: 2 },
    { id: 'mayank-reg', name: 'Mayank Shah', tier: 0 },
    { id: 'mayank-other', name: 'Mayank Iyer', tier: 2 },
  ];

  it('a one-letter slip or a swapped pair still matches', () => {
    expect(osaDistance('sherya', 'shreya')).toBe(1);
    expect(matchPastedName('Krti', students)).toMatchObject({ kind: 'match', candidate: { id: 'kriti' }, exact: false });
    expect(matchPastedName('Sherya', students)).toMatchObject({ kind: 'match', candidate: { id: 'shreya' } });
  });

  it('finds students who are not on today\'s schedule', () => {
    expect(matchPastedName('Sia', students)).toMatchObject({ kind: 'match', candidate: { id: 'sia' }, exact: true });
  });

  it('prefers the student on today\'s register when two share a first name', () => {
    expect(matchPastedName('Mayank', students)).toMatchObject({ kind: 'match', candidate: { id: 'mayank-reg' } });
  });

  it('asks when two equally likely students share the name', () => {
    const r = matchPastedName('Ayush', students);
    expect(r.kind).toBe('ambiguous');
    expect(r.kind === 'ambiguous' && r.options.map((o) => o.id).sort()).toEqual(['ayush1', 'ayush2']);
  });

  it('only suggests loose matches, never picks them', () => {
    const r = matchPastedName('Garv', students);
    expect(r.kind).toBe('none');
    expect(r.kind === 'none' && r.suggestions.map((s) => s.id)).toContain('gaurav');
  });

  it('an unknown name comes back unmatched', () => {
    expect(matchPastedName('Praneet', students)).toMatchObject({ kind: 'none' });
  });
});
