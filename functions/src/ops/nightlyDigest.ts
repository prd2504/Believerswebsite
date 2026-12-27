/**
 * Nightly operations digest — 10:30 PM IST, to the owner.
 *
 * Runs in order:
 *   1. Re-sync every student's fee standing from /payments (self-healing).
 *   2. Read the day (expected sessions, registers, marks).
 *   3. Store /attendanceDaily/{date} — the durable punctuality record.
 *   4. Email one report covering every centre: registers, attendance,
 *      attended-without-fee, absence streaks, fees, renewals, lapsed
 *      enrolments, and coach punctuality month-to-date.
 *
 * Also callable on demand (runOpsDigest) for a given date, or to run the
 * watchdog / fee sync by hand.
 */

import { onSchedule } from 'firebase-functions/v2/scheduler';
import { onRequest } from 'firebase-functions/v2/https';
import { logger } from 'firebase-functions';
import { FieldPath } from 'firebase-admin/firestore';
import { db } from '../admin.js';
import { sendMail } from '../fees/mailer.js';
import { requireAdminLike } from '../http/requireAdmin.js';
import {
  istNow,
  addMonths,
  formatMonthLabel,
  FEE_GRACE_DAY,
  NEW_JOINER_GRACE_DAYS,
  isFeeExemptCentre,
  centreClosureOn,
  summariseCashHeld,
  RUIA_SLOT_BOOKING_CENTRE_ID,
  hourSlotLabel,
  compareSlots,
  type AttendanceDailyDocument,
  type AttendanceDailySession,
} from '@bba/shared';
import { syncAllFeeStanding } from './feeStanding.js';
import { runAttendanceWatch } from './attendanceWatch.js';
import {
  loadDay, fmtTime12, istClock, esc, APP_URL,
  type DayContext, type DaySession, type StudentLite,
} from './opsDay.js';

const REGION = 'asia-south1';
const OWNER_RECIPIENTS = ['prdeshpande2504@gmail.com'];
/** Absent at this many consecutive scheduled sessions → flagged as a dropout risk. */
const ABSENCE_STREAK = 3;

// ── Data ────────────────────────────────────────────────────────────────────

interface CentreRoll {
  paid: StudentLite[];
  renewalPending: StudentLite[];
  lapsed: StudentLite[];
  newJoiners: StudentLite[];
}

function dayDiff(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

export function rollByCentre(ctx: DayContext): Map<string, CentreRoll> {
  const month = ctx.date.slice(0, 7);
  const prev = addMonths(month, -1);
  const out = new Map<string, CentreRoll>();
  const seen = new Set<string>();
  for (const e of ctx.enrollments) {
    const key = `${e.centreId}|${e.studentId}`;
    if (seen.has(key) || e.pausedMonths.includes(month)) continue;
    seen.add(key);
    const s = ctx.students.get(e.studentId);
    if (!s) continue;
    if (!out.has(e.centreId)) out.set(e.centreId, { paid: [], renewalPending: [], lapsed: [], newJoiners: [] });
    const roll = out.get(e.centreId)!;
    // Fees paid outside the app (Bandra Gymkhana): everyone enrolled counts as paid.
    if (s.feeMonths.includes(month) || isFeeExemptCentre(ctx.centres.get(e.centreId)?.code)) roll.paid.push(s);
    else if (e.startDate && dayDiff(e.startDate, ctx.date) >= 0 && dayDiff(e.startDate, ctx.date) <= NEW_JOINER_GRACE_DAYS) roll.newJoiners.push(s);
    else if (s.feeMonths.includes(prev)) roll.renewalPending.push(s);
    else roll.lapsed.push(s);
  }
  const byName = (a: StudentLite, b: StudentLite) => a.name.localeCompare(b.name);
  out.forEach((r) => { r.paid.sort(byName); r.renewalPending.sort(byName); r.lapsed.sort(byName); r.newJoiners.sort(byName); });
  return out;
}

/** Paid students absent at their last N register marks. */
async function absenceStreaks(ctx: DayContext): Promise<Map<string, { student: StudentLite; lastPresent: string | null }[]>> {
  const from = new Date(Date.parse(`${ctx.date}T00:00:00Z`) - 27 * 86_400_000).toISOString().slice(0, 10);
  const snap = await db.collectionGroup('records')
    .where('sessionDate', '>=', from)
    .where('sessionDate', '<=', ctx.date)
    .get();
  const byStudent = new Map<string, { date: string; status: string }[]>();
  snap.docs.forEach((d) => {
    const r = d.data();
    if (!r.studentId || (r.attendeeType !== 'REGULAR' && r.attendeeType !== 'MAKEUP')) return;
    const list = byStudent.get(r.studentId) ?? [];
    list.push({ date: r.sessionDate, status: r.status });
    byStudent.set(r.studentId, list);
  });
  const month = ctx.date.slice(0, 7);
  const out = new Map<string, { student: StudentLite; lastPresent: string | null }[]>();
  byStudent.forEach((marks, sid) => {
    const s = ctx.students.get(sid);
    if (!s || s.status !== 'ACTIVE') return;
    if (!s.feeMonths.includes(month) && !isFeeExemptCentre(ctx.centres.get(s.primaryCentreId)?.code)) return;
    marks.sort((a, b) => b.date.localeCompare(a.date));
    if (marks.length < ABSENCE_STREAK || !marks.slice(0, ABSENCE_STREAK).every((m) => m.status === 'ABSENT')) return;
    const lastPresent = marks.find((m) => m.status === 'PRESENT' || m.status === 'LATE')?.date ?? null;
    const list = out.get(s.primaryCentreId) ?? [];
    list.push({ student: s, lastPresent });
    out.set(s.primaryCentreId, list);
  });
  return out;
}

interface FeeDay { todayCount: number; todayPaise: number; todayNames: string[]; monthPaise: number; monthCount: number }

async function feesByCentre(ctx: DayContext): Promise<Map<string, FeeDay>> {
  const month = ctx.date.slice(0, 7);
  // Start of the month in IST, as UTC ISO — paidAt is stored in UTC.
  const fromIso = new Date(Date.parse(`${month}-01T00:00:00+05:30`)).toISOString();
  const snap = await db.collection('payments').where('paidAt', '>=', fromIso).get();
  const out = new Map<string, FeeDay>();
  snap.docs.forEach((d) => {
    const p = d.data();
    if (p.status !== 'PAID' || !p.paidAt) return;
    const paidDate = istNow(new Date(p.paidAt as string)).date;
    if (paidDate.slice(0, 7) !== month || paidDate > ctx.date) return;
    const f = out.get(p.centreId) ?? { todayCount: 0, todayPaise: 0, todayNames: [], monthPaise: 0, monthCount: 0 };
    f.monthPaise += (p.totalAmountPaise as number) ?? 0;
    f.monthCount++;
    if (paidDate === ctx.date) {
      f.todayCount++;
      f.todayPaise += (p.totalAmountPaise as number) ?? 0;
      const name = ctx.students.get(p.studentId)?.name ?? 'Unknown';
      f.todayNames.push(`${name}${(p.coverageMonths as number) > 1 ? ' (3 months)' : ''}`);
    }
    out.set(p.centreId, f);
  });
  return out;
}

interface CoachTally { name: string; expected: number; onTime: number; late: number; missing: number }

async function coachMonthToDate(ctx: DayContext, today: AttendanceDailySession[]): Promise<CoachTally[]> {
  const month = ctx.date.slice(0, 7);
  const snap = await db.collection('attendanceDaily')
    .where(FieldPath.documentId(), '>=', `${month}-01`)
    .where(FieldPath.documentId(), '<', ctx.date)
    .get();
  const all: { date: string; s: AttendanceDailySession }[] = today.map((s) => ({ date: ctx.date, s }));
  snap.docs.forEach((d) => (((d.data() as AttendanceDailyDocument).sessions) ?? []).forEach((s) => all.push({ date: d.id, s })));
  const tally = new Map<string, CoachTally>();
  all.forEach(({ date, s }) => {
    if (s.status === 'NOT_HELD') return;
    // A centre closed after the fact (Ruia's renovation overran): its
    // untaken sessions were never really due, so they don't count against anyone.
    if ((s.status === 'MISSING' || s.status === 'PENDING')
        && centreClosureOn(ctx.centres.get(s.centreId)?.code, date)) return;
    const ids = s.coachIds.length ? s.coachIds : ['__none__'];
    ids.forEach((id) => {
      const t = tally.get(id) ?? { name: id === '__none__' ? 'No coach assigned' : (ctx.people.get(id)?.name ?? id), expected: 0, onTime: 0, late: 0, missing: 0 };
      t.expected++;
      if (s.status === 'ON_TIME') t.onTime++;
      else if (s.status === 'LATE') t.late++;
      else t.missing++;
      tally.set(id, t);
    });
  });
  return Array.from(tally.values()).sort((a, b) => (a.onTime / a.expected) - (b.onTime / b.expected));
}

function toDaily(s: DaySession): AttendanceDailySession {
  return {
    batchId: s.batchId,
    batchName: s.batchName,
    centreId: s.centreId,
    coachIds: s.coachIds,
    endTime: s.endTime,
    // Nothing is "pending" once the day is over.
    status: s.status === 'PENDING' ? 'MISSING' : s.status,
    minutesAfterEnd: s.minutesAfterEnd,
    expected: s.expected,
    present: s.present,
    absent: s.absent,
    unpaidPresent: s.unpaidPresent.length,
    trials: s.trials.length,
    notHeldReason: s.notHeldReason,
    byHour: s.byHour,
  };
}

/** One line of counts pointing at Admin → Data Health, where the full lists live. */
function dataToFixHtml(ctx: DayContext): string {
  const month = ctx.date.slice(0, 7);
  const active = Array.from(ctx.students.values()).filter((s) => s.status === 'ACTIVE');
  const enrolled = new Set(ctx.enrollments.map((e) => e.studentId));
  const digits = (p: string | null) => {
    const d = (p ?? '').replace(/\D/g, '');
    return d.length === 12 && d.startsWith('91') ? d.slice(2) : d;
  };
  const parts = [
    [active.filter((s) => s.feeMonths.includes(month) && !enrolled.has(s.id)).length, 'paid but in no batch'],
    [active.filter((s) => digits(s.phone).length !== 10).length, 'missing or wrong phone'],
    [active.filter((s) => !s.email?.trim()).length, 'no email (no receipts or gate passes)'],
  ].filter(([n]) => (n as number) > 0) as [number, string][];
  if (!parts.length) return '';
  return `<p style="${H3}">Data to fix</p>
    <p style="margin:0;font-size:13px">${parts.map(([n, label]) => `<strong>${n}</strong> ${label}`).join(' · ')}
    — <a href="${APP_URL}/admin/data-health" style="color:#E8593C">full lists in Data Health</a> (copy-paste ready for Jaydeep).</p>`;
}

// ── Email ───────────────────────────────────────────────────────────────────

function inr(paise: number): string {
  return new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(Math.round(paise / 100));
}

const H3 = 'margin:18px 0 6px;font-size:13px;text-transform:uppercase;letter-spacing:.06em;color:#64748b';
const TD = 'padding:6px 8px;border-bottom:1px solid #f1f5f9;font-size:13px;vertical-align:top';

const STATUS_BADGE: Record<string, [string, string]> = {
  ON_TIME: ['On time', '#15803d'],
  LATE: ['Late', '#b45309'],
  MISSING: ['Missing', '#b91c1c'],
  PENDING: ['Missing', '#b91c1c'],
  NOT_HELD: ['Not held', '#64748b'],
};

function names(list: StudentLite[], withPhone = false, max = 40): string {
  const shown = list.slice(0, max).map((s) => esc(s.name) + (withPhone && s.phone ? ` <span style="color:#94a3b8">${esc(s.phone)}</span>` : ''));
  return shown.join(', ') + (list.length > max ? ` … +${list.length - max} more` : '');
}

export function buildNightlyHtml(
  ctx: DayContext,
  roll: Map<string, CentreRoll>,
  streaks: Awaited<ReturnType<typeof absenceStreaks>>,
  fees: Map<string, FeeDay>,
  coaches: CoachTally[],
  /** Extra "needs attention" lines (already HTML-safe), e.g. failed steps. */
  extraActions: string[] = [],
): { subject: string; html: string } {
  const month = ctx.date.slice(0, 7);
  const dayOfMonth = Number(ctx.date.slice(8, 10));
  const dateLabel = new Date(`${ctx.date}T12:00:00+05:30`).toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long' });

  const missing = ctx.sessions.filter((s) => s.status === 'MISSING' || s.status === 'PENDING');
  const late = ctx.sessions.filter((s) => s.status === 'LATE');
  const unpaidPresent = ctx.sessions.flatMap((s) => s.unpaidPresent);
  const streakCount = Array.from(streaks.values()).reduce((t, l) => t + l.length, 0);
  // A closed centre's roll is reported in its block but doesn't raise alarms.
  const openRolls = Array.from(roll.entries()).filter(([cid]) => !ctx.closures.has(cid)).map(([, r]) => r);
  const lapsedCount = openRolls.reduce((t, r) => t + r.lapsed.length, 0);
  const renewCount = openRolls.reduce((t, r) => t + r.renewalPending.length, 0);
  const present = ctx.sessions.reduce((t, s) => t + s.present, 0);
  const expected = ctx.sessions.filter((s) => s.status !== 'NOT_HELD').reduce((t, s) => t + s.expected, 0);
  const feesToday = Array.from(fees.values()).reduce((t, f) => t + f.todayPaise, 0);

  const actions: string[] = [...extraActions];
  if (ctx.idleBatches.length) actions.push(`<strong>${ctx.idleBatches.length}</strong> batch${ctx.idleBatches.length === 1 ? '' : 'es'} scheduled today had nobody on the register — see the reason under each centre`);
  if (missing.length) actions.push(`<strong>${missing.length}</strong> register${missing.length === 1 ? '' : 's'} never taken`);
  if (unpaidPresent.length) actions.push(`<strong>${unpaidPresent.length}</strong> trained without a fee for ${formatMonthLabel(month)}`);
  if (streakCount) actions.push(`<strong>${streakCount}</strong> paid student${streakCount === 1 ? '' : 's'} absent ${ABSENCE_STREAK}+ sessions in a row`);
  if (renewCount && dayOfMonth > FEE_GRACE_DAY) actions.push(`<strong>${renewCount}</strong> renewal${renewCount === 1 ? '' : 's'} overdue (paid last month, not this)`);
  if (lapsedCount) actions.push(`<strong>${lapsedCount}</strong> still enrolled but unpaid 2+ months — end their enrolment if they've left`);

  const centreIds = Array.from(new Set([
    ...ctx.sessions.map((s) => s.centreId),
    ...roll.keys(),
    ...fees.keys(),
    ...ctx.closures.keys(),
    ...ctx.idleBatches.map((b) => b.centreId),
  ])).filter((id) => ctx.centres.has(id))
    .sort((a, b) => (ctx.centres.get(a)!.name).localeCompare(ctx.centres.get(b)!.name));

  const centreBlocks = centreIds.map((cid) => {
    const centre = ctx.centres.get(cid)!;
    const sessions = ctx.sessions.filter((s) => s.centreId === cid);
    const r = roll.get(cid) ?? { paid: [], renewalPending: [], lapsed: [], newJoiners: [] };
    const f = fees.get(cid);
    const st = streaks.get(cid) ?? [];
    const closure = ctx.closures.get(cid);

    const sessionRows = sessions.map((s) => {
      const [label, colour] = STATUS_BADGE[s.status] ?? ['?', '#64748b'];
      const coach = s.coachIds.map((id) => ctx.people.get(id)?.name ?? '?').join(', ') || '<span style="color:#b91c1c">no coach</span>';
      const when = s.status === 'NOT_HELD' ? esc(s.notHeldReason)
        : s.takenAt ? `${istClock(s.takenAt)}${s.status === 'LATE' && s.minutesAfterEnd ? ` (${Math.round(s.minutesAfterEnd / 60 * 10) / 10}h after)` : ''}` : '—';
      const counts = s.status === 'NOT_HELD' || !s.takenAt ? `${s.expected} expected`
        : `<span style="color:#15803d;font-weight:600">${s.present}P</span> / <span style="color:#b91c1c">${s.absent}A</span> · ${s.expected} expected`
          + (s.trials.length ? ` · ${s.trials.length} trial` : '')
          + (s.unpaidPresent.length ? ` · <span style="color:#b91c1c">${s.unpaidPresent.length} unpaid</span>` : '');
      return `<tr>
        <td style="${TD}">${fmtTime12(s.startTime)}<br><span style="color:#64748b">${esc(s.batchName)}</span></td>
        <td style="${TD}">${coach}</td>
        <td style="${TD}"><span style="color:${colour};font-weight:600">${label}</span><br><span style="color:#94a3b8;font-size:12px">${when}</span></td>
        <td style="${TD}">${counts}</td></tr>`;
    }).join('');

    const unpaid = sessions.flatMap((s) => s.unpaidPresent.map((u) => esc(u.name)));
    const trials = sessions.flatMap((s) => s.trials.map((t) => `${esc(t.name)}${t.phone ? ` <span style="color:#94a3b8">${esc(t.phone)}</span>` : ''}`));

    return `<div style="margin:0 0 26px;border:1px solid #e2e8f0;border-radius:10px;padding:14px 16px">
      <h2 style="margin:0 0 2px;font-size:16px;color:#0D1B2A">${esc(centre.name)}</h2>
      <p style="margin:0;font-size:12px;color:#64748b">
        ${r.paid.length} paid for ${formatMonthLabel(month)}
        ${r.newJoiners.length ? ` · ${r.newJoiners.length} new` : ''}
        ${r.renewalPending.length ? ` · ${r.renewalPending.length} renewal${r.renewalPending.length === 1 ? '' : 's'} pending` : ''}
        ${f ? ` · ${inr(f.monthPaise)} collected this month` : ''}
      </p>

      ${closure ? `<p style="margin:12px 0 0;padding:10px 12px;background:#f1f5f9;border-radius:8px;font-size:13px;color:#334155">
        <strong>Closed — ${esc(closure.reason)}</strong> until ${esc(new Date(`${closure.to}T12:00:00+05:30`).toLocaleDateString('en-IN', { day: 'numeric', month: 'long' }))}.
        No sessions or registers are expected here, so none are reported as missing.</p>` : ''}
      ${sessions.length ? `<p style="${H3}">Registers today</p>
      <table style="width:100%;border-collapse:collapse">${sessionRows}</table>` : ''}
      ${(() => {
        // Who came in which hour, across every batch and plan at this centre.
        const hours = new Map<string, number>();
        sessions.forEach((s) => Object.entries(s.byHour ?? {}).forEach(([h, n]) => hours.set(h, (hours.get(h) ?? 0) + n)));
        if (!hours.size) return '';
        const line = Array.from(hours.entries()).sort(([a], [b]) => compareSlots(a, b))
          .map(([h, n]) => `${esc(hourSlotLabel(h))}: <strong>${n}</strong>`).join(' &nbsp;·&nbsp; ');
        return `<p style="margin:8px 0 0;font-size:13px;color:#0D1B2A">Players by hour: ${line}</p>`;
      })()}
      ${(() => {
        if (closure) return '';
        const idle = ctx.idleBatches.filter((b) => b.centreId === cid);
        if (idle.length) {
          return `<p style="${H3};color:#b45309">Scheduled today, but nobody on the register</p>
          <table style="width:100%;border-collapse:collapse">${idle.map((b) => `<tr>
            <td style="${TD}">${esc(b.batchName)}</td>
            <td style="${TD};color:#9a3412">${esc(b.reason)} — fix in Admin → Roster</td></tr>`).join('')}</table>`;
        }
        if (sessions.length) return '';
        return (ctx.activeBatchesByCentre.get(cid) ?? 0) === 0
          ? `<p style="${H3};color:#b45309">No active batches are set up for this centre — create them in Admin → Batches</p>`
          : `<p style="${H3}">No batch here runs on this day of the week</p>`;
      })()}

      ${unpaid.length ? `<p style="${H3};color:#b91c1c">Trained without a fee for ${formatMonthLabel(month)}</p><p style="margin:0;font-size:13px">${unpaid.join(', ')}</p>` : ''}
      ${trials.length ? `<p style="${H3}">Trials — follow up</p><p style="margin:0;font-size:13px">${trials.join(' · ')}</p>` : ''}
      ${st.length ? `<p style="${H3};color:#b45309">Absent ${ABSENCE_STREAK}+ sessions in a row (paid)</p><p style="margin:0;font-size:13px">${st.map((x) => `${esc(x.student.name)}${x.student.phone ? ` <span style="color:#94a3b8">${esc(x.student.phone)}</span>` : ''}${x.lastPresent ? ` <span style="color:#94a3b8">· last came ${x.lastPresent.slice(5)}</span>` : ''}`).join(' · ')}</p>` : ''}
      ${f && f.todayCount ? `<p style="${H3}">Fees received today</p><p style="margin:0;font-size:13px">${f.todayCount} · ${inr(f.todayPaise)} — ${f.todayNames.map(esc).join(', ')}</p>` : ''}
      ${r.renewalPending.length ? `<p style="${H3}">${dayOfMonth > FEE_GRACE_DAY ? 'Renewals overdue' : `Renewals due by ${FEE_GRACE_DAY} ${formatMonthLabel(month)}`}</p><p style="margin:0;font-size:13px">${names(r.renewalPending, true)}</p>` : ''}
      ${r.lapsed.length ? `<p style="${H3}">Enrolled but unpaid 2+ months — off the register</p><p style="margin:0;font-size:13px;color:#64748b">${names(r.lapsed)}</p>` : ''}
    </div>`;
  }).join('');

  const coachRows = coaches.map((c) => {
    const pct = c.expected ? Math.round((c.onTime / c.expected) * 100) : 0;
    const colour = pct >= 90 ? '#15803d' : pct >= 70 ? '#b45309' : '#b91c1c';
    return `<tr><td style="${TD}">${esc(c.name)}</td>
      <td style="${TD};text-align:right;color:${colour};font-weight:600">${pct}%</td>
      <td style="${TD};text-align:right">${c.onTime}/${c.expected}</td>
      <td style="${TD};text-align:right">${c.late}</td>
      <td style="${TD};text-align:right;color:${c.missing ? '#b91c1c' : 'inherit'}">${c.missing}</td></tr>`;
  }).join('');

  const subject = `BBA nightly — ${ctx.date}: ${present}/${expected} attended`
    + (missing.length ? ` · ${missing.length} register${missing.length === 1 ? '' : 's'} missing` : ' · all registers in')
    + (feesToday ? ` · ${inr(feesToday)} collected` : '');

  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"></head>
<body style="margin:0;padding:16px;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#1f2937">
<div style="max-width:720px;margin:0 auto;background:#fff;border-radius:12px;overflow:hidden">
  <div style="background:#0D1B2A;padding:18px 22px;color:#fff">
    <div style="font-size:18px;font-weight:700">Nightly operations — ${esc(dateLabel)}</div>
    <div style="font-size:13px;opacity:.8;margin-top:4px">${present} of ${expected} expected students attended · ${ctx.sessions.length} sessions · ${inr(feesToday)} collected today</div>
  </div>
  <div style="padding:16px 22px;background:${actions.length ? '#fff7ed' : '#f0fdf4'};border-bottom:1px solid #e2e8f0;font-size:14px">
    ${actions.length
      ? `<div style="font-weight:700;margin-bottom:6px">Needs attention</div><ul style="margin:0;padding-left:18px">${actions.map((a) => `<li>${a}</li>`).join('')}</ul>`
      : '<strong style="color:#15803d">Nothing needs attention today.</strong>'}
  </div>
  <div style="padding:18px 22px">
    ${centreBlocks || '<p>No activity recorded.</p>'}
    ${dataToFixHtml(ctx)}
    ${coaches.length ? `<p style="${H3}">Coach punctuality — ${formatMonthLabel(month)} to date</p>
    <table style="width:100%;border-collapse:collapse">
      <tr><th style="${TD};text-align:left">Coach</th><th style="${TD};text-align:right">On time</th><th style="${TD};text-align:right">Taken</th><th style="${TD};text-align:right">Late</th><th style="${TD};text-align:right">Missing</th></tr>
      ${coachRows}</table>
    <p style="font-size:12px;color:#94a3b8">On time = saved by 9 pm the same day. Sessions marked "Not held" are excluded.</p>` : ''}
    <p style="font-size:12px;color:#94a3b8;border-top:1px solid #e2e8f0;padding-top:12px;margin-top:20px">
      Expected = paid for ${formatMonthLabel(month)}, last month's payers until the ${FEE_GRACE_DAY}th, and new joiners for ${NEW_JOINER_GRACE_DAYS} days.
      <a href="${APP_URL}/admin/attendance" style="color:#E8593C">Open today's board</a>
    </p>
  </div>
</div></body></html>`;

  return { subject, html };
}

// ── Run ─────────────────────────────────────────────────────────────────────

/** Run one step; on failure record why and carry on with a fallback, so one bad step can't kill the email. */
async function step<T>(name: string, problems: string[], fallback: T, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    logger.error(`[nightlyDigest] step failed: ${name}`, { err });
    problems.push(`<strong>System:</strong> the "${esc(name)}" step failed tonight (${esc((err as Error)?.message ?? 'unknown error')}) — that part of this report may be incomplete`);
    return fallback;
  }
}

async function writeDaily(date: string, nowMs: number): Promise<{ ctx: DayContext; daily: AttendanceDailyDocument }> {
  const ctx = await loadDay(date, nowMs, { withRecords: true });
  const daily: AttendanceDailyDocument = {
    date,
    generatedAt: new Date(nowMs).toISOString(),
    sessions: ctx.sessions.map(toDaily),
  };
  await db.collection('attendanceDaily').doc(date).set(daily);
  return { ctx, daily };
}

/** Payments whose rows never reached the Google Sheet (recorded by onFeePaymentCreated). */
/** Public payments held because the amount matched no plan — waiting on an admin. */
async function paymentsAwaitingVerification(ctx: DayContext): Promise<string[]> {
  const snap = await db.collection('payments').where('needsVerification', '==', true).get();
  return snap.docs.filter((d) => d.data().status === 'PENDING').map((d) => {
    const p = d.data();
    return `${ctx.students.get(p.studentId)?.name ?? 'Unknown'} ₹${Math.round((p.totalAmountPaise as number) / 100)}`;
  });
}

/** Cash taken at the court that hasn't been handed in yet, per collector. */
async function cashWithCollectors(): Promise<string[]> {
  const snap = await db.collection('payments').where('cashStatus', '==', 'WITH_COLLECTOR').get();
  const held = summariseCashHeld(snap.docs.map((d) => ({ id: d.id, ...(d.data() as any) })));
  return held.map((h) => `${h.name} ₹${Math.round(h.totalPaise / 100).toLocaleString('en-IN')} (${h.count})`);
}

/**
 * Parents who tapped Pay and went to their UPI app but never came back to
 * confirm — in the last 3 days, started over 2 hours ago, and with no payment
 * for that month since. Usually paid and forgot; worth matching to the bank.
 */
async function unconfirmedAttempts(nowMs: number): Promise<string[]> {
  const since = new Date(nowMs - 3 * 86_400_000).toISOString();
  const before = new Date(nowMs - 2 * 3_600_000).toISOString();
  const snap = await db.collection('feeIntents').where('startedAt', '>=', since).get();
  const open = snap.docs.map((d) => d.data()).filter((i) => i.status === 'STARTED' && String(i.startedAt) <= before);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const i of open) {
    const key = `${i.studentId}_${i.month}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const paid = await db.collection('payments').where('studentId', '==', i.studentId).where('month', '==', i.month).limit(1).get();
    if (!paid.empty) continue;
    out.push(`${i.studentName} ₹${Math.round(i.amountPaise / 100)} (${i.centreCode})`);
  }
  return out;
}

/**
 * Ruia payments from the last week with no slot booking for that month — a
 * booking refused after payment (slot closed, double tap) or never created.
 * The parent has paid; the coordinator needs to give them a seat.
 */
async function ruiaPaidNoBooking(ctx: DayContext, nowMs: number): Promise<string[]> {
  const rui = Array.from(ctx.centres.values()).find((c) => c.code === 'RUI');
  if (!rui) return [];
  const since = new Date(nowMs - 7 * 86_400_000).toISOString();
  const pays = await db.collection('payments').where('centreId', '==', rui.id).get();
  const recent = pays.docs.map((d) => d.data())
    .filter((p) => p.status === 'PAID' && String(p.createdAt ?? '') >= since && p.paymentSource !== 'ADMIN_MANUAL');
  if (!recent.length) return [];
  const bookings = await db.collection('slotBookings').where('centreId', '==', RUIA_SLOT_BOOKING_CENTRE_ID).get();
  const seated = new Set<string>();
  bookings.docs.forEach((d) => {
    const b = d.data();
    if (['REJECTED', 'EXPIRED'].includes(String(b.status)) || !b.studentId) return;
    const covers: string[] = Array.isArray(b.coversMonths) && b.coversMonths.length ? b.coversMonths : [String(b.month)];
    covers.forEach((m) => seated.add(`${b.studentId}|${m}`));
  });
  return recent
    .filter((p) => !seated.has(`${p.studentId}|${p.month}`))
    .map((p) => `${ctx.students.get(p.studentId)?.name ?? 'Unknown'} (${formatMonthLabel(String(p.month))}`
      + `${p.slotRequest?.timeSlot ? `, asked for ${p.slotRequest.timeSlot}` : ''}${p.slotRequest?.phone ? `, ${p.slotRequest.phone}` : ''}, ${p.externalInvoiceNo ?? ''})`);
}

async function openUpiIssues(): Promise<string[]> {
  const snap = await db.collection('upiIssues').where('status', '==', 'OPEN').get();
  return snap.docs.map((d) => {
    const i = d.data();
    return `${i.studentName} (${i.centreCode}, ₹${Math.round(i.amountPaise / 100)})`;
  });
}

async function unsyncedPayments(ctx: DayContext): Promise<string[]> {
  const snap = await db.collection('payments').where('sheetSync.status', '==', 'FAILED').get();
  return snap.docs.map((d) => {
    const p = d.data();
    return `${ctx.students.get(p.studentId)?.name ?? 'Unknown'} (${p.externalInvoiceNo ?? d.id})`;
  });
}

export async function runNightlyDigest(date: string, opts: { send: boolean }) {
  const problems: string[] = [];
  const nowMs = Date.now();

  const feeSync = await step('fee status sync', problems, null, () => syncAllFeeStanding());

  // Yesterday is rebuilt first: a register saved after last night's run was
  // frozen as "missing", and coach punctuality reads that stored copy.
  const yesterday = new Date(Date.parse(`${date}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  await step("refresh of yesterday's registers", problems, null, async () => { await writeDaily(yesterday, nowMs); return null; });

  let ctx: DayContext;
  let daily: AttendanceDailyDocument;
  try {
    ({ ctx, daily } = await writeDaily(date, nowMs));
  } catch (err) {
    // Without the day's data there is no report — say so rather than go silent.
    logger.error('[nightlyDigest] could not read the day', { err });
    if (opts.send) {
      await sendMail({
        to: OWNER_RECIPIENTS.join(', '),
        subject: `BBA nightly — ${date}: REPORT FAILED`,
        html: `<p>Tonight's operations report could not be built: <strong>${esc((err as Error)?.message ?? 'unknown error')}</strong>.</p>
               <p>Attendance and fees are unaffected; only this email failed. It will try again tomorrow night.</p>`,
      }).catch(() => undefined);
    }
    throw err;
  }

  const streaks = await step('absence check', problems, new Map() as Awaited<ReturnType<typeof absenceStreaks>>, () => absenceStreaks(ctx));
  const fees = await step('fees summary', problems, new Map<string, FeeDay>(), () => feesByCentre(ctx));
  const coaches = await step('coach punctuality', problems, [] as CoachTally[], () => coachMonthToDate(ctx, daily.sessions));
  const unsynced = await step('spreadsheet check', problems, [] as string[], () => unsyncedPayments(ctx));
  const toVerify = await step('payments awaiting verification', problems, [] as string[], () => paymentsAwaitingVerification(ctx));
  const cashHeld = await step('cash with coaches', problems, [] as string[], () => cashWithCollectors());
  const unconfirmed = await step('unconfirmed UPI attempts', problems, [] as string[], () => unconfirmedAttempts(nowMs));
  const upiProblems = await step('UPI problems', problems, [] as string[], () => openUpiIssues());
  const noSeat = await step('Ruia payments without a booking', problems, [] as string[], () => ruiaPaidNoBooking(ctx, nowMs));
  if (noSeat.length) {
    problems.unshift(`<strong>${noSeat.length}</strong> Ruia payment${noSeat.length === 1 ? '' : 's'} with no slot booking — give them a seat in Admin → Payments → Slot Bookings: ${noSeat.slice(0, 15).map(esc).join(', ')}`);
  }
  if (cashHeld.length) {
    problems.unshift(`Cash taken at the court, not yet handed in: ${cashHeld.map(esc).join(', ')}. Mark it received in Admin → Payments → Cash with coaches.`);
  }
  if (unconfirmed.length) {
    problems.unshift(`<strong>${unconfirmed.length}</strong> parent${unconfirmed.length === 1 ? '' : 's'} opened their UPI app to pay but never confirmed on the page — check the bank for: ${unconfirmed.slice(0, 15).map(esc).join(', ')}`);
  }
  if (upiProblems.length) {
    problems.unshift(`<strong>${upiProblems.length}</strong> UPI problem${upiProblems.length === 1 ? '' : 's'} reported and not marked sorted: ${upiProblems.slice(0, 15).map(esc).join(', ')}`);
  }
  if (toVerify.length) {
    problems.unshift(`<strong>${toVerify.length}</strong> online payment${toVerify.length === 1 ? '' : 's'} with an unusual amount await${toVerify.length === 1 ? 's' : ''} verification in Admin → Payments: ${toVerify.slice(0, 15).map(esc).join(', ')}`);
  }
  if (unsynced.length) {
    problems.unshift(`<strong>${unsynced.length}</strong> payment${unsynced.length === 1 ? '' : 's'} did not reach the Google Sheet — add ${unsynced.length === 1 ? 'it' : 'them'} by hand: ${unsynced.slice(0, 15).map(esc).join(', ')}${unsynced.length > 15 ? ' …' : ''}`);
  }

  const { subject, html } = buildNightlyHtml(ctx, rollByCentre(ctx), streaks, fees, coaches, problems);

  if (opts.send) {
    await sendMail({ to: OWNER_RECIPIENTS.join(', '), subject, html });
  }
  logger.info('[nightlyDigest] done', { date, sessions: ctx.sessions.length, feeSync, problems: problems.length, sent: opts.send });
  return { subject, sessions: ctx.sessions.length, feeSync, problems: problems.length, html: opts.send ? undefined : html };
}

export const nightlyOpsDigest = onSchedule(
  { schedule: '30 22 * * *', timeZone: 'Asia/Kolkata', region: REGION, timeoutSeconds: 540, memory: '512MiB' },
  async () => {
    await runNightlyDigest(istNow().date, { send: true });
  },
);

/**
 * Manual trigger. POST { action?: 'digest' | 'watch' | 'syncFees', date?: 'YYYY-MM-DD', send?: boolean }.
 * `send: false` returns the email HTML instead of mailing it — for previewing.
 */
export const runOpsDigest = onRequest(
  { region: REGION, cors: true, timeoutSeconds: 540, memory: '512MiB' },
  async (req, res): Promise<void> => {
    if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'POST only' }); return; }
    if (!(await requireAdminLike(req, res))) return;
    const action = (req.body?.action as string) ?? 'digest';
    const date = (req.body?.date as string) ?? istNow().date;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { res.status(400).json({ ok: false, error: 'date must be YYYY-MM-DD' }); return; }
    try {
      if (action === 'syncFees') { res.json({ ok: true, ...(await syncAllFeeStanding()) }); return; }
      if (action === 'watch') { res.json({ ok: true, ...(await runAttendanceWatch(Date.now())) }); return; }
      const out = await runNightlyDigest(date, { send: req.body?.send !== false });
      res.json({ ok: true, ...out });
    } catch (err) {
      logger.error('[runOpsDigest] failed', { err });
      res.status(500).json({ ok: false, error: (err as Error)?.message ?? 'Internal error' });
    }
  },
);
