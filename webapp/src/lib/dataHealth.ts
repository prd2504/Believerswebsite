/**
 * Data-health checks — pure, so they can be tested without Firebase.
 * Each check names what it breaks and how the centre manager fixes it.
 */

import { addMonths, formatMonthLabel, hourSlotsOf, hourSlotLabel, playerSlot } from '@bba/shared';
import type {
  BatchDocument, EnrollmentDocument, StudentDocument, UserDocument,
} from '@bba/shared';

export type Severity = 'high' | 'medium' | 'low';

export interface Item { key: string; name: string; centreId: string; detail: string; phone?: string | null }

export interface Check {
  id: string;
  title: string;
  why: string;
  fix: string;
  severity: Severity;
  items: Item[];
}

export const SEVERITY_STYLE: Record<Severity, string> = {
  high: 'bg-red-100 text-red-700',
  medium: 'bg-amber-100 text-amber-800',
  low: 'bg-gray-100 text-gray-600',
};

function phoneDigits(p: string | null | undefined): string {
  const d = (p ?? '').replace(/\D/g, '');
  return d.length === 12 && d.startsWith('91') ? d.slice(2) : d;
}

function normName(n: string): string {
  return n.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function buildChecks(input: {
  students: StudentDocument[];
  enrollments: EnrollmentDocument[];
  batches: BatchDocument[];
  coaches: UserDocument[];
  month: string;
  /** Centres whose fees are collected outside the app (no lapsed check there). */
  feeExemptCentreIds?: ReadonlySet<string>;
  /** Present marks from recent registers, to find students attending a batch they're not enrolled in. */
  recentPresent?: readonly { studentId: string; batchId: string; date: string }[];
}): Check[] {
  const { students, enrollments, batches, coaches, month } = input;
  const exempt = input.feeExemptCentreIds ?? new Set<string>();
  const active = students.filter((s) => s.status === 'ACTIVE');
  const batchById = new Map(batches.map((b) => [b.id, b]));
  const studentById = new Map(students.map((s) => [s.id, s]));
  const enrolByStudent = new Map<string, EnrollmentDocument[]>();
  enrollments.forEach((e) => {
    const list = enrolByStudent.get(e.studentId) ?? [];
    list.push(e);
    enrolByStudent.set(e.studentId, list);
  });
  const item = (s: StudentDocument, detail: string): Item =>
    ({ key: s.id, name: s.name, centreId: s.primaryCentreId, detail, phone: s.phone });

  const paidNotEnrolled = active
    .filter((s) => s.feeMonths?.includes(month) && !(enrolByStudent.get(s.id)?.length))
    .map((s) => item(s, `Paid for ${formatMonthLabel(month)}`));

  const inactiveBatch: Item[] = [];
  const dayMismatch: Item[] = [];
  enrollments.forEach((e) => {
    const s = studentById.get(e.studentId);
    if (!s || s.status !== 'ACTIVE') return;
    const b = batchById.get(e.batchId);
    if (!b || b.status !== 'ACTIVE') {
      inactiveBatch.push({ ...item(s, b ? `${b.name} (${b.status})` : 'Batch deleted'), key: `${s.id}_${e.batchId}` });
      return;
    }
    const offDays = e.selectedDays.filter((d) => !b.offeredDays.includes(d));
    if (e.selectedDays.length !== e.daysPerWeek || offDays.length) {
      dayMismatch.push({
        ...item(s, `${b.name}: ${e.selectedDays.length} day(s) picked for a ${e.daysPerWeek}-day plan${offDays.length ? ', some on days the batch does not run' : ''}`),
        key: `${s.id}_${e.batchId}`,
      });
    }
  });

  const prev = addMonths(month, -1);
  const lapsed = active
    .filter((s) => s.feeMonths && !exempt.has(s.primaryCentreId) && (enrolByStudent.get(s.id)?.length ?? 0) > 0
      && !s.feeMonths.includes(month) && !s.feeMonths.includes(prev))
    .map((s) => item(s, s.feeCoveredThrough ? `Last paid ${formatMonthLabel(s.feeCoveredThrough)}` : 'Never paid'));

  const noPhone = active.filter((s) => !phoneDigits(s.phone)).map((s) => item(s, 'No phone number'));
  const badPhone = active
    .filter((s) => { const d = phoneDigits(s.phone); return d && d.length !== 10; })
    .map((s) => item(s, `“${s.phone}” is not a 10-digit mobile`));
  const noEmail = active.filter((s) => !s.email?.trim()).map((s) => item(s, 'No email'));
  const noId = active.filter((s) => !s.externalStudentId).map((s) => item(s, 'No BBA ID'));

  const groups = new Map<string, StudentDocument[]>();
  active.forEach((s) => {
    const k = `${s.primaryCentreId}|${normName(s.name)}`;
    groups.set(k, [...(groups.get(k) ?? []), s]);
  });
  const duplicates: Item[] = [];
  groups.forEach((list) => {
    if (list.length < 2) return;
    list.forEach((s) => duplicates.push(item(s, `${list.length} active records with this name${s.externalStudentId ? ` · ${s.externalStudentId}` : ''}`)));
  });

  const assigned = new Set(batches.filter((b) => b.status === 'ACTIVE').flatMap((b) => b.coachIds));
  const coachNoEmail = coaches
    .filter((c) => assigned.has(c.id) && !c.email?.trim())
    .map((c) => ({ key: c.id, name: c.name, centreId: c.centreIds?.[0] ?? '', detail: 'Coach — no email', phone: c.phone }));
  const batchNoCoach = batches
    .filter((b) => b.status === 'ACTIVE' && b.coachIds.length === 0)
    .map((b) => ({ key: b.id, name: b.name, centreId: b.centreId, detail: `${b.startTime}–${b.endTime}` }));

  // A batch running several hours (Ruia 6 to 9) with a player whose hour is
  // unknown: the coach has to pick it on the register until it's set.
  const hourNotSet: Item[] = [];
  enrollments.forEach((e) => {
    const s = studentById.get(e.studentId);
    const b = batchById.get(e.batchId);
    if (!s || s.status !== 'ACTIVE' || !b || b.status !== 'ACTIVE') return;
    const hours = hourSlotsOf(b);
    if (hours.length > 1 && !playerSlot(b, e.timeSlotStartTime)) {
      hourNotSet.push({ ...item(s, `${b.name}: runs ${hours.map(hourSlotLabel).join(', ')} — which hour?`), key: `${s.id}_${b.id}_hour` });
    }
  });

  // Coaches who left (suspended) or were never approved, still on a batch:
  // reminders go nowhere and payroll may credit the wrong person.
  const coachById = new Map(coaches.map((c) => [c.id, c]));
  const goneCoach: Item[] = [];
  batches.filter((b) => b.status === 'ACTIVE').forEach((b) => {
    b.coachIds.forEach((id) => {
      const c = coachById.get(id);
      if (c && c.accountStatus && c.accountStatus !== 'ACTIVE') {
        goneCoach.push({ key: `${b.id}_${id}`, name: b.name, centreId: b.centreId, detail: `${c.name} (${String(c.accountStatus).toLowerCase().replace('_', ' ')}) is still assigned` });
      }
    });
  });

  const wrongCentre: Item[] = [];
  enrollments.forEach((e) => {
    const s = studentById.get(e.studentId);
    const b = batchById.get(e.batchId);
    if (!s || s.status !== 'ACTIVE' || !b || !s.primaryCentreId || b.centreId === s.primaryCentreId) return;
    wrongCentre.push({ ...item(s, `Enrolled in ${b.name} — a different centre from their own`), key: `${s.id}_${b.id}_centre` });
  });

  const enrolledPair = new Set(enrollments.map((e) => `${e.studentId}|${e.batchId}`));
  const lastSeen = new Map<string, { studentId: string; batchId: string; date: string; times: number }>();
  (input.recentPresent ?? []).forEach((m) => {
    const key = `${m.studentId}|${m.batchId}`;
    if (enrolledPair.has(key)) return;
    const cur = lastSeen.get(key);
    lastSeen.set(key, { ...m, date: cur && cur.date > m.date ? cur.date : m.date, times: (cur?.times ?? 0) + 1 });
  });
  const attendingNotEnrolled: Item[] = Array.from(lastSeen.values()).flatMap((m) => {
    const s = studentById.get(m.studentId);
    const b = batchById.get(m.batchId);
    if (!s || s.status !== 'ACTIVE' || !b) return [];
    return [{ ...item(s, `Came to ${b.name} ${m.times}× — last on ${m.date.slice(8)}/${m.date.slice(5, 7)} — not enrolled there`), key: `${m.studentId}_${m.batchId}` }];
  });

  return [
    { id: 'wrongCentre', severity: 'high', items: wrongCentre,
      title: 'Enrolled at a different centre from their own',
      why: 'Usually a centre change where the batch was not moved — they stay on the old centre’s register and are priced from its plans.',
      fix: 'Roster → end the old enrolment and enrol them in a batch at their centre.' },
    { id: 'attendingNotEnrolled', severity: 'high', items: attendingNotEnrolled,
      title: 'Coming to class but not enrolled in that batch',
      why: 'They only show on the register when someone adds them by hand, and fees and capacity don’t count them.',
      fix: 'Roster → enrol them in that batch with their days (or move their enrolment there).' },
    { id: 'paidNotEnrolled', severity: 'high', items: paidNotEnrolled,
      title: 'Paid but not in any batch',
      why: 'They have paid this month but appear on no register, so their attendance is never taken.',
      fix: 'Roster → enrol them in the right batch and days.' },
    { id: 'inactiveBatch', severity: 'high', items: inactiveBatch,
      title: 'Enrolled in a closed or deleted batch',
      why: 'That batch no longer runs, so they are on no register.',
      fix: 'Roster → move them to a running batch.' },
    { id: 'batchNoCoach', severity: 'high', items: batchNoCoach,
      title: 'Batches with no coach assigned',
      why: 'Nobody gets the reminder when its register is missing; it goes straight to the manager.',
      fix: 'Coaches → assign a coach to the batch.' },
    { id: 'goneCoach', severity: 'high', items: goneCoach,
      title: 'Batches still assigned to a coach who has left',
      why: 'Register reminders go to someone who no longer coaches, and sessions may be credited to them.',
      fix: 'Coaches → Edit the right coach and tick the batch; remove the old one (suspending a coach now does this).' },
    { id: 'hourNotSet', severity: 'medium', items: hourNotSet,
      title: 'Players whose hour is not set',
      why: 'Their batch runs more than one hour, so the coach has to pick their hour on the register each time until it is saved.',
      fix: 'Nothing to do in most cases: the coach picks it once on the register and it is remembered. Or set it in Roster.' },
    { id: 'coachNoEmail', severity: 'high', items: coachNoEmail,
      title: 'Coaches with no email',
      why: 'Attendance reminders cannot reach them.',
      fix: 'Coaches → add their email.' },
    { id: 'dayMismatch', severity: 'medium', items: dayMismatch,
      title: 'Attendance days don’t match their plan',
      why: 'They are missing from the register on days they should come (or listed on days the batch doesn’t run).',
      fix: 'Roster → edit the student’s days.' },
    { id: 'lapsed', severity: 'medium', items: lapsed,
      title: 'Enrolled but unpaid for 2+ months',
      why: 'Already off the register. If they have left, end the enrolment so batch capacity is freed.',
      fix: 'Call the family; if they’ve left, Roster → end enrolment.' },
    { id: 'noPhone', severity: 'medium', items: noPhone,
      title: 'No phone number',
      why: 'No way to chase fees, absences or renewals.',
      fix: 'Students → edit → add the parent’s mobile.' },
    { id: 'badPhone', severity: 'medium', items: badPhone,
      title: 'Phone number looks wrong',
      why: 'Calls and messages will fail.',
      fix: 'Students → edit → correct the mobile.' },
    { id: 'noEmail', severity: 'medium', items: noEmail,
      title: 'No email',
      why: 'Fee receipts and gate passes are sent by email — these families get neither.',
      fix: 'Students → edit → add the parent’s email.' },
    { id: 'duplicates', severity: 'low', items: duplicates,
      title: 'Possible duplicates',
      why: 'Fees and attendance can be split across two records of the same child.',
      fix: 'Check if it’s the same child; if so, merge or set one inactive.' },
    { id: 'noId', severity: 'low', items: noId,
      title: 'No BBA student ID',
      why: 'The spreadsheet matches by ID; without one, sheet fee status may not line up.',
      fix: 'Assigned automatically on their next payment — no action unless it persists.' },
  ];
}
