/**
 * "Someone else came?" — one search over every player at the centre, with
 * the hour already chosen. The coach taps a name and they're on the register
 * for that hour: no batch to pick, no "makeup / extra" to choose. A name
 * that isn't in the system is added as a trial.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, Search, Sparkles, UserPlus, X } from 'lucide-react';
import { hourSlotLabel, type StudentDocument } from '@bba/shared';
import { cn } from '@/lib/cn';
import { getAllStudents } from '@/services/studentService';

export type AddPlayerPick =
  | { kind: 'student'; student: StudentDocument; hour: string }
  | { kind: 'trial'; name: string; phone: string; hour: string };

// One read of the student list per visit to the register, shared by every
// open of the sheet — a coach adding five players shouldn't wait five times.
let studentsOnce: Promise<StudentDocument[]> | null = null;
function loadStudents(): Promise<StudentDocument[]> {
  if (!studentsOnce) {
    studentsOnce = getAllStudents().catch((err) => { studentsOnce = null; throw err; });
  }
  return studentsOnce;
}

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();

export function AddPlayerSheet({ hours, initialHour, centreIds, centreBatchIds, presentIds, onPick, onClose }: {
  hours: string[];
  initialHour: string | null;
  centreIds: string[];
  /** Every batch at these centres — "enrolled here" means in one of them. */
  centreBatchIds: ReadonlySet<string>;
  /** `${studentId}|${hour}` already marked present. */
  presentIds: ReadonlySet<string>;
  onPick: (pick: AddPlayerPick) => void;
  onClose: () => void;
}) {
  const [hour, setHour] = useState(initialHour ?? hours[0] ?? '');
  const [q, setQ] = useState('');
  const [students, setStudents] = useState<StudentDocument[] | null>(null);
  const [error, setError] = useState('');
  const [trialPhone, setTrialPhone] = useState('');
  const [showTrial, setShowTrial] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    loadStudents().then(setStudents).catch(() => setError('Could not load players. Check your connection and try again.'));
    inputRef.current?.focus();
  }, []);

  const pool = useMemo(() => (students ?? []).filter((s) =>
    centreIds.includes(s.primaryCentreId) && s.status !== 'LEFT' && s.status !== 'GRADUATED'), [students, centreIds]);

  const matches = useMemo(() => {
    const query = norm(q);
    if (query.length < 2) return [];
    const words = query.split(' ');
    return pool
      .filter((s) => { const n = norm(s.name); return words.every((w) => n.includes(w)); })
      .sort((a, b) => {
        // Names that start with what was typed first, then enrolled players.
        const sa = norm(a.name).startsWith(query) ? 0 : 1;
        const sb = norm(b.name).startsWith(query) ? 0 : 1;
        const ea = a.batchIds?.some((id) => centreBatchIds.has(id)) ? 0 : 1;
        const eb = b.batchIds?.some((id) => centreBatchIds.has(id)) ? 0 : 1;
        return sa - sb || ea - eb || a.name.localeCompare(b.name);
      })
      .slice(0, 25);
  }, [pool, q, centreBatchIds]);

  function pickStudent(s: StudentDocument) {
    onPick({ kind: 'student', student: s, hour });
    setQ('');
    inputRef.current?.focus();
  }

  function addTrial() {
    onPick({ kind: 'trial', name: q.trim(), phone: trialPhone, hour });
    setQ('');
    setTrialPhone('');
    setShowTrial(false);
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 sm:items-center sm:p-4" onClick={onClose}>
      <div
        className="flex max-h-[88vh] w-full max-w-md flex-col rounded-t-2xl bg-white shadow-xl sm:rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-gray-100 px-4 py-3">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-brand-secondary">
            <UserPlus size={16} /> Who else came?
          </h3>
          <button onClick={onClose} className="btn-ghost p-1.5" aria-label="Close"><X size={16} /></button>
        </div>

        <div className="space-y-3 px-4 pt-3">
          {hours.length > 1 && (
            <div className="flex flex-wrap gap-1.5">
              {hours.map((h) => (
                <button
                  key={h}
                  type="button"
                  onClick={() => setHour(h)}
                  className={cn(
                    'rounded-full border px-3 py-1.5 text-xs font-semibold transition',
                    hour === h ? 'border-brand-primary bg-brand-primary text-white' : 'border-gray-200 text-gray-600',
                  )}
                >
                  {hourSlotLabel(h)}
                </button>
              ))}
            </div>
          )}
          <div className="relative">
            <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
            <input
              ref={inputRef}
              value={q}
              onChange={(e) => { setQ(e.target.value); setShowTrial(false); }}
              placeholder={`Type a name for ${hour ? hourSlotLabel(hour) : 'this hour'}`}
              className="input pl-9 text-base"
              autoComplete="off"
            />
          </div>
        </div>

        <div className="min-h-[120px] flex-1 overflow-y-auto px-4 py-3">
          {error && <p className="rounded-lg bg-red-50 p-2.5 text-xs text-red-700">{error}</p>}
          {!students && !error && <div className="flex justify-center py-6"><Loader2 className="animate-spin text-gray-400" /></div>}
          {students && norm(q).length < 2 && (
            <p className="py-4 text-center text-xs text-gray-400">Type at least 2 letters of the name.</p>
          )}
          <div className="space-y-1">
            {matches.map((s) => {
              const here = presentIds.has(`${s.id}|${hour}`);
              const enrolled = s.batchIds?.some((id) => centreBatchIds.has(id));
              return (
                <button
                  key={s.id}
                  type="button"
                  disabled={here}
                  onClick={() => pickStudent(s)}
                  className="flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2.5 text-left hover:bg-gray-50 disabled:opacity-50"
                >
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-medium text-brand-secondary">{s.name}</span>
                    <span className="text-[11px] text-gray-400">
                      {here ? 'Already marked present' : enrolled ? 'Enrolled here' : 'Not enrolled in a batch here'}
                      {s.status !== 'ACTIVE' && ` · ${s.status.toLowerCase().replace('_', ' ')}`}
                    </span>
                  </span>
                  {!here && <UserPlus size={16} className="shrink-0 text-brand-primary" />}
                </button>
              );
            })}
          </div>

          {students && norm(q).length >= 2 && (
            <div className="mt-3 rounded-lg border border-dashed border-gray-300 p-3">
              {!showTrial ? (
                <button type="button" onClick={() => setShowTrial(true)} className="flex w-full items-center gap-2 text-left text-sm text-gray-600">
                  <Sparkles size={15} className="text-pink-500" />
                  {matches.length ? 'Not in the list?' : 'No player by that name.'} Add <strong className="truncate">{q.trim()}</strong> as a new player (trial)
                </button>
              ) : (
                <div className="space-y-2">
                  <p className="text-xs text-gray-600">New player <strong>{q.trim()}</strong> at {hourSlotLabel(hour)}</p>
                  <input
                    value={trialPhone}
                    onChange={(e) => setTrialPhone(e.target.value)}
                    className="input text-base"
                    inputMode="tel"
                    placeholder="Phone (optional, helps the office follow up)"
                  />
                  <button type="button" onClick={addTrial} className="btn-primary w-full justify-center text-sm">Add trial</button>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="border-t border-gray-100 px-4 py-3">
          <button type="button" onClick={onClose} className="btn-secondary w-full justify-center text-sm">Done</button>
        </div>
      </div>
    </div>
  );
}
