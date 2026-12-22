/**
 * Players by hour: for a month, how many players came in each hour slot at
 * each centre — whatever their plan or batch. Read from the nightly
 * /attendanceDaily summaries, so it costs one query however busy the month.
 */

import { useEffect, useMemo, useState } from 'react';
import { collection, documentId, getDocs, query, where } from 'firebase/firestore';
import { Loader2 } from 'lucide-react';
import {
  COLLECTIONS, formatMonthLabel, hourSlotLabel, istNow, summariseHours,
  type AttendanceDailyDocument, type CentreDocument,
} from '@bba/shared';
import { db } from '@/lib/firebase';

export function HourlyReport({ centres, centreFilter }: { centres: CentreDocument[]; centreFilter: string }) {
  const [month, setMonth] = useState(istNow().date.slice(0, 7));
  const [docs, setDocs] = useState<AttendanceDailyDocument[] | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    setDocs(null);
    setError('');
    getDocs(query(
      collection(db, COLLECTIONS.attendanceDaily),
      where(documentId(), '>=', `${month}-01`),
      where(documentId(), '<=', `${month}-31`),
    ))
      .then((snap) => setDocs(snap.docs.map((d) => d.data() as AttendanceDailyDocument)))
      .catch(() => setError('Could not load the month. Check your connection and try again.'));
  }, [month]);

  const rows = useMemo(() => summariseHours(docs ?? []).filter((r) => !centreFilter || r.centreId === centreFilter), [docs, centreFilter]);
  const byCentre = useMemo(() => {
    const m = new Map<string, typeof rows>();
    rows.forEach((r) => m.set(r.centreId, [...(m.get(r.centreId) ?? []), r]));
    return m;
  }, [rows]);
  const nameOf = (id: string) => centres.find((c) => c.id === id)?.name ?? 'Unknown centre';
  const maxAvg = Math.max(1, ...rows.map((r) => r.average));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-brand-secondary">Players by hour</h2>
          <p className="text-xs text-gray-500">From saved registers, counted each night. Every plan and batch in the same hour counts together.</p>
        </div>
        <input type="month" value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} className="input w-auto py-1.5 text-sm" />
      </div>

      {error && <p className="rounded-lg bg-red-50 p-3 text-xs text-red-700">{error}</p>}
      {!docs && !error && <div className="flex justify-center py-8"><Loader2 className="animate-spin text-gray-400" /></div>}
      {docs && rows.length === 0 && (
        <p className="rounded-lg bg-gray-50 p-4 text-sm text-gray-500">
          No hour data for {formatMonthLabel(month)} yet. Hours are recorded from registers saved after this update, and appear the morning after.
        </p>
      )}

      {Array.from(byCentre.entries()).map(([cid, list]) => (
        <div key={cid} className="rounded-lg border border-gray-200 p-3">
          <p className="mb-2 text-sm font-semibold text-brand-secondary">{nameOf(cid)}</p>
          <div className="space-y-2">
            {list.map((r) => (
              <div key={r.hour} className="grid grid-cols-[88px_minmax(0,1fr)] items-center gap-3 text-sm sm:grid-cols-[110px_minmax(0,1fr)_auto]">
                <span className="font-medium text-gray-700">{hourSlotLabel(r.hour)}</span>
                <div className="flex items-center gap-2">
                  <div className="h-5 rounded bg-brand-primary/80" style={{ width: `${Math.max(4, (r.average / maxAvg) * 100)}%` }} />
                  <span className="shrink-0 text-xs font-semibold text-brand-secondary">{r.average} a day</span>
                </div>
                <span className="col-span-2 text-xs text-gray-500 sm:col-span-1">
                  {r.total} visits over {r.days} day{r.days === 1 ? '' : 's'}
                  {r.busiest && ` · busiest ${new Date(`${r.busiest.date}T12:00:00`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })} (${r.busiest.players})`}
                </span>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
