/**
 * The coach always knows where today's batch stands, on every screen:
 *
 *   Starting soon → LIVE (which hour is on, time left; mark players as they
 *   arrive) → Batch over, submit by <deadline> (countdown) → Overdue.
 *
 * A bar under the top bar carries it all session, and a pop-up appears once
 * when a batch goes live and once when it ends without a register. The
 * deadline is the same on-time rule payroll and the nightly email use.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { AlertTriangle, Clock, Radio, X } from 'lucide-react';
import { centreClosureOn, hourSlotLabel, hourSlotsOf, istNow, type BatchDocument, type CentreDocument, type SessionDocument } from '@bba/shared';
import { useAuth } from '@/hooks/useAuth';
import { cn } from '@/lib/cn';
import { paths } from '@/router/paths';
import { getBatchesByCoach } from '@/services/batchService';
import { getAllCentres } from '@/services/centreService';
import { getSession } from '@/services/attendanceService';
import { formatMinutes, liveState, REGISTER_SAVED_EVENT, type LivePhase, type LiveState } from '@/lib/coachSessions';


const URGENCY: Partial<Record<LivePhase, number>> = { OVERDUE: 4, DUE: 3, LIVE: 2, SOON: 1 };

const clock = (ms: number) => new Date(ms).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' });

/** One session as the coach sees it: batches at the same centre and time are one item. */
interface Item { batch: BatchDocument; name: string; state: LiveState }

// The state comes first so it survives truncation on a narrow phone.
function headline(i: Item): string {
  const s = i.state;
  switch (s.phase) {
    case 'SOON': return `Starts in ${formatMinutes(s.minutesLeft ?? 0)} · ${i.name}`;
    case 'LIVE': return `LIVE${s.currentHour ? ` · ${hourSlotLabel(s.currentHour)}` : ''} · ${i.name}`;
    case 'DUE': return `Submit by ${clock(s.deadlineMs)} · ${i.name}`;
    case 'OVERDUE': return `Overdue · ${i.name}`;
    default: return '';
  }
}

function subline(i: Item): string {
  const s = i.state;
  switch (s.phase) {
    case 'SOON': return 'Open the register when players start arriving.';
    case 'LIVE': return `Ends in ${formatMinutes(s.minutesLeft ?? 0)}. ${s.savedAt ? 'Saved — keep updating as players arrive.' : 'Mark players as they arrive.'}`;
    case 'DUE': return `Batch over. ${formatMinutes(s.minutesLeft ?? 0)} left to submit on time.`;
    case 'OVERDUE': return `Was due by ${clock(s.deadlineMs)}. Submit now; it counts as late.`;
    default: return '';
  }
}

const STYLE: Partial<Record<LivePhase, string>> = {
  SOON: 'bg-slate-800 text-white',
  LIVE: 'bg-red-600 text-white',
  DUE: 'bg-amber-500 text-amber-950',
  OVERDUE: 'bg-red-800 text-white',
};

function seen(key: string): boolean {
  try { return localStorage.getItem(key) === '1'; } catch { return false; }
}
function markSeen(key: string) {
  try { localStorage.setItem(key, '1'); } catch { /* private mode: popup may show again */ }
}

export function CoachLiveBar() {
  const { profile } = useAuth();
  const isCoach = profile?.role === 'COACH';
  const location = useLocation();
  const navigate = useNavigate();
  const [batches, setBatches] = useState<BatchDocument[]>([]);
  const [centres, setCentres] = useState<CentreDocument[]>([]);
  const [sessions, setSessions] = useState<Map<string, SessionDocument | null>>(new Map());
  const [now, setNow] = useState(() => Date.now());
  const [popup, setPopup] = useState<{ item: Item; key: string } | null>(null);
  const today = istNow().date;

  const loadSessions = useCallback(async (list: BatchDocument[]) => {
    const pairs = await Promise.all(list.map(async (b) => [b.id, await getSession(b.id, istNow().date).catch(() => null)] as const));
    setSessions(new Map(pairs));
  }, []);

  // Batches once per sign-in; today's sessions every 2 minutes, on return to
  // the app, and right after a register is saved.
  useEffect(() => {
    if (!isCoach || !profile) return;
    let stop = false;
    Promise.all([getBatchesByCoach(profile.id), getAllCentres()])
      .then(([b, c]) => {
        if (stop) return;
        const active = b.filter((x) => x.status === 'ACTIVE');
        setBatches(active);
        setCentres(c);
        loadSessions(active);
      })
      .catch((err) => console.warn('[CoachLiveBar] load failed', err));
    return () => { stop = true; };
  }, [isCoach, profile, loadSessions]);

  useEffect(() => {
    if (!isCoach || batches.length === 0) return;
    const tick = setInterval(() => setNow(Date.now()), 30_000);
    const refresh = setInterval(() => loadSessions(batches), 120_000);
    const onVisible = () => { if (document.visibilityState === 'visible') { setNow(Date.now()); loadSessions(batches); } };
    const onSaved = () => loadSessions(batches);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener(REGISTER_SAVED_EVENT, onSaved);
    return () => {
      clearInterval(tick); clearInterval(refresh);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener(REGISTER_SAVED_EVENT, onSaved);
    };
  }, [isCoach, batches, loadSessions]);

  const items = useMemo<Item[]>(() => {
    const each = batches.map((batch) => ({
      batch,
      name: batch.name,
      state: liveState({
        batch,
        date: today,
        nowMs: now,
        session: sessions.get(batch.id) ?? null,
        closed: !!centreClosureOn(centres.find((c) => c.id === batch.centreId)?.centreCode, today),
        hours: hourSlotsOf(batch),
      }),
    })).filter((i) => URGENCY[i.state.phase]);
    // Ruia's plan batches share one court time: show them as one session,
    // named after the centre and the time, in its most urgent state.
    const groups = new Map<string, Item[]>();
    each.forEach((i) => {
      const k = `${i.batch.centreId}|${i.batch.startTime}|${i.batch.endTime}`;
      groups.set(k, [...(groups.get(k) ?? []), i]);
    });
    return Array.from(groups.values()).map((g) => {
      const worst = [...g].sort((a, b) => URGENCY[b.state.phase]! - URGENCY[a.state.phase]!)[0];
      if (g.length === 1) return worst;
      const centre = centres.find((c) => c.id === worst.batch.centreId)?.name ?? worst.batch.name;
      return { ...worst, name: `${centre.split(' ')[0]} ${hourSlotLabel(`${worst.batch.startTime}-${worst.batch.endTime}`)}` };
    }).sort((a, b) => (URGENCY[b.state.phase]! - URGENCY[a.state.phase]!) || a.state.startMs - b.state.startMs);
  }, [batches, sessions, centres, now, today]);

  const onRegister = location.pathname.startsWith(paths.coach.attendance);

  // Pop up once when a batch goes live, and once when it ends unsubmitted.
  useEffect(() => {
    if (onRegister || popup) return;
    const next = items.find((i) => {
      const p = i.state.phase;
      if (p !== 'LIVE' && p !== 'DUE' && p !== 'OVERDUE') return false;
      if (p === 'LIVE' && i.state.savedAt) return false;
      return !seen(`bba.live.${today}.${i.batch.id}.${p === 'LIVE' ? 'live' : 'due'}`);
    });
    if (next) setPopup({ item: next, key: `bba.live.${today}.${next.batch.id}.${next.state.phase === 'LIVE' ? 'live' : 'due'}` });
  }, [items, onRegister, popup, today]);

  if (!isCoach || items.length === 0) return null;
  const top = items[0];

  function closePopup(go: boolean) {
    if (popup) markSeen(popup.key);
    setPopup(null);
    if (go) navigate(paths.coach.attendance);
  }

  return (
    <>
      <Link
        to={paths.coach.attendance}
        className={cn('flex items-center gap-3 px-4 py-2.5 text-left', STYLE[top.state.phase])}
      >
        {top.state.phase === 'LIVE' ? (
          <span className="relative flex h-3 w-3 shrink-0">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-white opacity-75 motion-reduce:animate-none" />
            <span className="relative inline-flex h-3 w-3 rounded-full bg-white" />
          </span>
        ) : top.state.phase === 'SOON' ? <Clock size={16} className="shrink-0" /> : <AlertTriangle size={16} className="shrink-0" />}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-bold">{headline(top)}</span>
          <span className="block truncate text-xs opacity-90">
            {subline(top)}{items.length > 1 && ` · +${items.length - 1} more`}
          </span>
        </span>
        {!onRegister && (
          <span className="shrink-0 rounded-lg bg-white/20 px-2.5 py-1.5 text-xs font-bold">
            {top.state.phase === 'SOON' ? 'Open' : top.state.phase === 'LIVE' ? 'Mark' : 'Submit'}
          </span>
        )}
      </Link>

      {popup && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 p-4 sm:items-center">
          <div className="w-full max-w-sm overflow-hidden rounded-2xl bg-white shadow-xl">
            <div className={cn('flex items-center gap-2 px-5 py-4', STYLE[popup.item.state.phase])}>
              {popup.item.state.phase === 'LIVE' ? <Radio size={20} /> : <AlertTriangle size={20} />}
              <p className="text-base font-bold">
                {popup.item.state.phase === 'LIVE' ? 'Your batch is live' : popup.item.state.phase === 'DUE' ? 'Batch over: submit attendance' : 'Attendance overdue'}
              </p>
              <button onClick={() => closePopup(false)} className="ml-auto rounded p-1 opacity-80 hover:opacity-100" aria-label="Close"><X size={18} /></button>
            </div>
            <div className="space-y-2 px-5 py-4 text-sm text-gray-700">
              <p className="font-semibold text-brand-secondary">{popup.item.name}</p>
              {popup.item.state.phase === 'LIVE' ? (
                <>
                  <p>{popup.item.state.currentHour ? `${hourSlotLabel(popup.item.state.currentHour)} is on now. ` : ''}Ends at {clock(popup.item.state.endMs)}.</p>
                  <p>Mark players as they arrive. You can save as you go and update it until the end.</p>
                </>
              ) : popup.item.state.phase === 'DUE' ? (
                <>
                  <p>Submit by <strong>{clock(popup.item.state.deadlineMs)}</strong> ({formatMinutes(popup.item.state.minutesLeft ?? 0)} left) to count as on time.</p>
                  <p className="text-xs text-gray-500">Your payroll and punctuality are built from submitted registers.</p>
                </>
              ) : (
                <p>It was due by {clock(popup.item.state.deadlineMs)}. Submit it now; it will show as late.</p>
              )}
              <button onClick={() => closePopup(true)} className="btn-primary mt-2 w-full justify-center">
                {popup.item.state.phase === 'LIVE' ? 'Open the register' : 'Submit attendance'}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
