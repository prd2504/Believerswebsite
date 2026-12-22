/**
 * Coach home — today's sessions and whether each register is saved, the
 * month's session count (the number payroll is built from), and any
 * scheduled days with no register.
 */

import { useState, useEffect, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { ClipboardCheck, BarChart3, CheckCircle2, AlertTriangle, Clock, Ban, ChevronRight, Banknote } from 'lucide-react';
import { toast } from 'sonner';
import { useAuth } from '@/hooks/useAuth';
import { cn } from '@/lib/cn';
import { paths } from '@/router/paths';
import { getBatchesByCoach } from '@/services/batchService';
import { getAllCentres } from '@/services/centreService';
import { getSessionsByDateRange } from '@/services/attendanceService';
import { CardSkeleton } from '@/components/common/LoadingSkeleton';
import { summariseCoachMonth, liveState, formatMinutes, type CoachMonthSummary, type TodayStatus } from '@/lib/coachSessions';
import { formatMonthLabel, istNow, hourSlotsOf, hourSlotLabel } from '@bba/shared';
import { getMyCashHeld, type CashPaymentRow } from '@/services/feePayService';
import { getAllStudents } from '@/services/studentService';

const TODAY_STYLE: Record<TodayStatus, { label: string; cls: string; icon: React.ReactNode }> = {
  SAVED: { label: 'Register saved', cls: 'bg-green-100 text-green-700', icon: <CheckCircle2 size={13} /> },
  DUE: { label: 'Mark attendance', cls: 'bg-brand-primary text-white', icon: <ClipboardCheck size={13} /> },
  UPCOMING: { label: 'Later today', cls: 'bg-gray-100 text-gray-600', icon: <Clock size={13} /> },
  NOT_HELD: { label: 'Not held', cls: 'bg-gray-100 text-gray-600', icon: <Ban size={13} /> },
  CLOSED: { label: 'Closed', cls: 'bg-slate-100 text-slate-600', icon: <Ban size={13} /> },
};

function shortDate(date: string): string {
  return new Date(`${date}T12:00:00`).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
}

export default function CoachDashboard() {
  const { profile } = useAuth();
  const [summary, setSummary] = useState<CoachMonthSummary | null>(null);
  const [batchCount, setBatchCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [cash, setCash] = useState<{ rows: CashPaymentRow[]; names: Map<string, string> } | null>(null);
  const today = istNow().date;

  const load = useCallback(async () => {
    if (!profile) return;
    try {
      setLoading(true);
      const [allBatches, centres] = await Promise.all([getBatchesByCoach(profile.id), getAllCentres()]);
      const batches = allBatches.filter((b) => b.status === 'ACTIVE');
      setBatchCount(batches.length);
      const monthStart = `${today.slice(0, 7)}-01`;
      const sessions = (await Promise.all(
        batches.map((b) => getSessionsByDateRange(b.id, monthStart, today).catch(() => [])),
      )).flat();
      setSummary(summariseCoachMonth({
        uid: profile.id,
        batches,
        sessions,
        centreCodes: new Map(centres.map((c) => [c.id, c.centreCode])),
        today,
        nowMs: Date.now(),
      }));
      // Cash taken at the court and not yet handed in. A failure here must not
      // blank the rest of the home screen.
      try {
        const rows = await getMyCashHeld(profile.id);
        if (rows.length) {
          const students = await getAllStudents().catch(() => []);
          setCash({ rows, names: new Map(students.map((st) => [st.id, st.name])) });
        } else {
          setCash(null);
        }
      } catch (e) {
        console.warn('[coach] cash held unavailable', e);
      }
    } catch (err) {
      console.error(err);
      toast.error('Failed to load dashboard');
    } finally {
      setLoading(false);
    }
  }, [profile, today]);

  useEffect(() => { load(); }, [load]);

  if (loading || !summary) {
    return (
      <div className="p-4">
        <h1 className="mb-4 text-lg font-bold text-brand-secondary">Home</h1>
        <CardSkeleton count={3} />
      </div>
    );
  }

  const onTimePct = summary.counted ? Math.round((summary.onTime / summary.counted) * 100) : null;

  return (
    <div className="p-4">
      <h1 className="mb-0.5 text-lg font-bold text-brand-secondary">
        Hi, {profile?.name?.split(' ')[0] ?? 'Coach'}
      </h1>
      <p className="mb-5 text-xs text-gray-400">
        {new Date(`${today}T12:00:00`).toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long' })}
      </p>

      {/* Today */}
      <h2 className="mb-2 text-sm font-semibold text-brand-secondary">Today</h2>
      {summary.today.length === 0 ? (
        <p className="mb-6 rounded-xl bg-white p-4 text-sm text-gray-500 shadow-sm">
          {batchCount === 0
            ? 'You are not assigned to any batch yet. Ask your admin to assign you.'
            : 'No sessions for you today.'}
        </p>
      ) : (
        <div className="mb-6 space-y-2">
          {summary.today.map(({ batch, status, detail }) => {
            // Live phase for a batch not yet submitted: on now, over, or overdue.
            const live = status === 'DUE' || status === 'UPCOMING'
              ? liveState({ batch, date: today, nowMs: Date.now(), session: null, hours: hourSlotsOf(batch) })
              : null;
            const st = live?.phase === 'LIVE'
              ? { label: 'Live now', cls: 'bg-red-600 text-white', icon: <span className="h-2 w-2 rounded-full bg-white" /> }
              : live?.phase === 'OVERDUE'
                ? { label: 'Overdue', cls: 'bg-red-100 text-red-700', icon: <AlertTriangle size={13} /> }
                : TODAY_STYLE[status];
            const actionable = status === 'DUE' || status === 'UPCOMING' || status === 'SAVED';
            const body = (
              <>
                <div className="min-w-0">
                  <p className="truncate text-sm font-semibold text-brand-secondary">{batch.name}</p>
                  <p className="text-xs text-gray-400">
                    {batch.startTime}–{batch.endTime}
                    {status === 'SAVED' && detail && ` · saved ${new Date(detail).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })}`}
                    {(status === 'NOT_HELD' || status === 'CLOSED') && detail && ` · ${detail}`}
                  </p>
                  {live && live.phase !== 'LATER' && live.phase !== 'OFF' && (
                    <p className={cn('text-xs font-medium', live.phase === 'OVERDUE' ? 'text-red-600' : live.phase === 'DUE' ? 'text-amber-700' : 'text-gray-600')}>
                      {live.phase === 'SOON' && `Starts in ${formatMinutes(live.minutesLeft ?? 0)}`}
                      {live.phase === 'LIVE' && `${live.currentHour ? `${hourSlotLabel(live.currentHour)} on now · ` : ''}ends in ${formatMinutes(live.minutesLeft ?? 0)}`}
                      {live.phase === 'DUE' && `Submit by ${new Date(live.deadlineMs).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' })} · ${formatMinutes(live.minutesLeft ?? 0)} left`}
                      {live.phase === 'OVERDUE' && 'Was due within an hour of the end. Submit now.'}
                    </p>
                  )}
                </div>
                <span className={cn('flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-xs font-semibold', st.cls)}>
                  {st.icon} {st.label}
                </span>
              </>
            );
            return actionable ? (
              <Link key={batch.id} to={paths.coach.attendance} className="card flex items-center justify-between gap-3 active:bg-gray-50">
                {body}
              </Link>
            ) : (
              <div key={batch.id} className="card flex items-center justify-between gap-3">{body}</div>
            );
          })}
        </div>
      )}

      {/* This month */}
      <h2 className="mb-2 text-sm font-semibold text-brand-secondary">{formatMonthLabel(today.slice(0, 7))}</h2>
      <div className="mb-3 grid grid-cols-3 gap-2">
        <div className="card p-3 text-center">
          <p className="text-2xl font-bold text-brand-secondary">{summary.counted}</p>
          <p className="text-[11px] leading-tight text-gray-500">sessions counted</p>
        </div>
        <div className="card p-3 text-center">
          <p className={cn('text-2xl font-bold', summary.missing.length ? 'text-red-600' : 'text-brand-secondary')}>{summary.missing.length}</p>
          <p className="text-[11px] leading-tight text-gray-500">no register</p>
        </div>
        <div className="card p-3 text-center">
          <p className={cn('text-2xl font-bold', onTimePct === null ? 'text-gray-300' : onTimePct >= 90 ? 'text-green-600' : onTimePct >= 70 ? 'text-amber-600' : 'text-red-600')}>
            {onTimePct === null ? '—' : `${onTimePct}%`}
          </p>
          <p className="text-[11px] leading-tight text-gray-500">saved on time</p>
        </div>
      </div>

      {summary.countedByBatch.length > 0 && (
        <p className="mb-3 text-xs text-gray-500">
          {summary.countedByBatch.map((b) => `${b.batchName}: ${b.sessions}`).join(' · ')}
          {summary.notHeld > 0 && ` · ${summary.notHeld} not held`}
        </p>
      )}

      <Link to={paths.coach.salary} className="mb-6 flex items-center justify-between rounded-xl bg-sky-50 px-3 py-2.5 text-xs text-sky-800">
        <span className="flex items-center gap-2">
          <Banknote size={15} />
          Your payroll is built from these sessions. A session counts once its register is saved.
        </span>
        <ChevronRight size={14} className="shrink-0" />
      </Link>

      {summary.missing.length > 0 && (
        <div className="mb-6 rounded-xl border border-red-200 bg-red-50 p-3">
          <p className="flex items-center gap-1.5 text-sm font-semibold text-red-800">
            <AlertTriangle size={15} /> No register saved
          </p>
          <p className="mt-0.5 text-xs text-red-700">
            These sessions are not counted yet. Tap one to mark it — or mark it &ldquo;Not held&rdquo; if it didn&apos;t happen.
          </p>
          <div className="mt-2 space-y-1.5">
            {summary.missing.slice(0, 8).map((m) => (
              <Link
                key={`${m.batchId}_${m.date}`}
                to={`${paths.coach.attendance}?date=${m.date}`}
                className="flex items-center justify-between rounded-lg bg-white px-3 py-2 text-sm"
              >
                <span className="min-w-0 truncate">
                  <span className="font-medium text-brand-secondary">{shortDate(m.date)}</span>
                  <span className="ml-2 text-xs text-gray-500">{m.batchName}</span>
                </span>
                <ChevronRight size={14} className="shrink-0 text-gray-400" />
              </Link>
            ))}
            {summary.missing.length > 8 && (
              <p className="text-xs text-red-700">+ {summary.missing.length - 8} more earlier this month</p>
            )}
          </div>
        </div>
      )}

      {cash && cash.rows.length > 0 && (() => {
        const total = cash.rows.reduce((t, r) => t + r.totalAmountPaise, 0);
        return (
          <div className="mb-6 rounded-xl border border-emerald-200 bg-emerald-50 p-3">
            <p className="flex items-center justify-between text-sm font-semibold text-emerald-900">
              <span className="flex items-center gap-1.5"><Banknote size={15} /> Cash with you</span>
              <span>₹{Math.round(total / 100).toLocaleString('en-IN')}</span>
            </p>
            <p className="mt-0.5 text-xs text-emerald-800">
              Hand this to the office. It clears from here once they mark it received.
            </p>
            <div className="mt-2 space-y-1">
              {cash.rows.slice(0, 8).map((r) => (
                <div key={r.id} className="flex items-center justify-between rounded-lg bg-white px-3 py-1.5 text-xs">
                  <span className="min-w-0 truncate text-brand-secondary">
                    {cash.names.get(r.studentId) ?? 'Student'}
                    <span className="ml-1.5 text-gray-400">{formatMonthLabel(r.month)}</span>
                  </span>
                  <span className="shrink-0 font-medium text-emerald-800">₹{Math.round(r.totalAmountPaise / 100).toLocaleString('en-IN')}</span>
                </div>
              ))}
              {cash.rows.length > 8 && <p className="text-xs text-emerald-800">+ {cash.rows.length - 8} more</p>}
            </div>
          </div>
        );
      })()}

      {/* Quick actions */}
      <div className="grid grid-cols-2 gap-3">
        <Link to={paths.coach.attendance} className="card flex items-center gap-2 text-sm font-medium text-brand-primary">
          <ClipboardCheck size={16} /> Mark Attendance
        </Link>
        <Link to={paths.coach.progress} className="card flex items-center gap-2 text-sm font-medium text-brand-primary">
          <BarChart3 size={16} /> Enter Scores
        </Link>
      </div>
    </div>
  );
}
