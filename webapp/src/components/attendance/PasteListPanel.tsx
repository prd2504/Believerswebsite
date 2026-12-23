/**
 * Paste a list of names (a WhatsApp message, a note) and turn it into marks.
 * Nothing is saved here: it fills the register on screen, and the coach or
 * manager reviews it and taps Save as usual.
 */

import { hourSlotsOf } from '@bba/shared';
import { useMemo, useState } from 'react';
import { X, ClipboardPaste, AlertTriangle } from 'lucide-react';
import { cn } from '@/lib/cn';
import { getAllStudents } from '@/services/studentService';
import { parsePastedList, matchPastedName, type Candidate, type PastedName } from '@/lib/attendancePaste';
import type { BatchDocument, StudentDocument } from '@bba/shared';

export interface PasteRowRef { key: string; studentId: string; displayName: string; batchId: string }

export interface PasteApplyPlan {
  /** Centre whose register this list covers — "others absent" applies only there. */
  centreId: string;
  markOthersAbsent: boolean;
  presentStudentIds: string[];
  bringInKeys: string[];
  addStudents: { student: StudentDocument; batchId: string; timeSlot: string }[];
  addTrials: { name: string; batchId: string; timeSlot: string }[];
}

type Choice = { type: 'student'; id: string } | { type: 'trial' } | { type: 'skip' } | { type: 'unset' };

interface Line { pasted: PastedName; options: Candidate[]; choice: Choice; note: string }

function slotFor(batches: BatchDocument[], hour: number | null, fallbackBatchId: string) {
  if (hour !== null) {
    for (const b of batches) {
      const h = hourSlotsOf(b).find((k) => Number(k.slice(0, 2)) === hour);
      if (h) return { batchId: b.id, timeSlot: h };
    }
  }
  const b = batches.find((x) => x.id === fallbackBatchId) ?? batches[0];
  const slots = hourSlotsOf(b);
  // One hour: that's it. Several and no hour given: the coach picks it on the register.
  return { batchId: b.id, timeSlot: slots.length === 1 ? slots[0] : '' };
}

const fmtDate = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });

export function PasteListPanel({
  batches, sessionDate, registerRows, offRows, onChangeDate, onApply, onClose,
}: {
  batches: BatchDocument[];
  sessionDate: string;
  registerRows: PasteRowRef[];
  offRows: PasteRowRef[];
  onChangeDate: (date: string) => void;
  onApply: (plan: PasteApplyPlan) => void;
  onClose: () => void;
}) {
  const [text, setText] = useState('');
  const [lines, setLines] = useState<Line[] | null>(null);
  const [listDate, setListDate] = useState<string | null>(null);
  const [batchId, setBatchId] = useState(batches[0]?.id ?? '');
  const [othersAbsent, setOthersAbsent] = useState(true);
  const [busy, setBusy] = useState(false);
  const [students, setStudents] = useState<StudentDocument[] | null>(null);
  const [error, setError] = useState('');

  const centreId = batches.find((b) => b.id === batchId)?.centreId ?? batches[0]?.centreId ?? '';
  const studentById = useMemo(() => new Map((students ?? []).map((s) => [s.id, s])), [students]);

  async function runMatch() {
    setError('');
    const parsed = parsePastedList(text);
    setListDate(parsed.date);
    if (!parsed.names.length) { setError('No names found. Paste one name per line.'); return; }
    setBusy(true);
    try {
      const all = students ?? (await getAllStudents()).filter((s) => s.status === 'ACTIVE');
      if (!students) setStudents(all);
      const seen = new Set<string>();
      const pool: Candidate[] = [];
      registerRows.filter((r) => batches.find((b) => b.id === r.batchId)?.centreId === centreId)
        .forEach((r) => { if (!seen.has(r.studentId)) { seen.add(r.studentId); pool.push({ id: r.studentId, name: r.displayName, tier: 0 }); } });
      offRows.filter((r) => batches.find((b) => b.id === r.batchId)?.centreId === centreId)
        .forEach((r) => { if (!seen.has(r.studentId)) { seen.add(r.studentId); pool.push({ id: r.studentId, name: r.displayName, tier: 1 }); } });
      all.filter((s) => s.primaryCentreId === centreId && !seen.has(s.id))
        .forEach((s) => pool.push({ id: s.id, name: s.name, tier: 2 }));

      setLines(parsed.names.map((pasted) => {
        const m = matchPastedName(pasted.name, pool);
        if (m.kind === 'match') {
          return {
            pasted, options: [m.candidate], choice: { type: 'student', id: m.candidate.id },
            note: m.candidate.tier === 0 ? (m.exact ? '' : `read as ${m.candidate.name}`)
              : m.candidate.tier === 1 ? 'not paid this month — will be added'
              : 'not in today\'s schedule — will be added',
          };
        }
        if (m.kind === 'ambiguous') return { pasted, options: m.options, choice: { type: 'unset' }, note: 'more than one student — choose' };
        return {
          pasted, options: m.suggestions,
          choice: pasted.markedNew || !m.suggestions.length ? { type: 'trial' } : { type: 'unset' },
          note: m.suggestions.length ? 'not found — did you mean?' : 'not found — will be added as new / trial',
        };
      }));
    } catch (err) {
      console.error(err);
      setError('Could not load students. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  }

  const unresolved = (lines ?? []).filter((l) => l.choice.type === 'unset').length;

  function apply() {
    if (!lines) return;
    const regIds = new Set(registerRows.map((r) => r.studentId));
    const offByStudent = new Map(offRows.map((r) => [r.studentId, r.key]));
    const plan: PasteApplyPlan = {
      centreId, markOthersAbsent: othersAbsent, presentStudentIds: [], bringInKeys: [], addStudents: [], addTrials: [],
    };
    lines.forEach((l) => {
      const target = slotFor(batches.filter((b) => b.centreId === centreId), l.pasted.slotHour, batchId);
      if (l.choice.type === 'student') {
        const id = l.choice.id;
        if (regIds.has(id)) plan.presentStudentIds.push(id);
        else if (offByStudent.has(id)) plan.bringInKeys.push(offByStudent.get(id)!);
        else if (studentById.get(id)) plan.addStudents.push({ student: studentById.get(id)!, ...target });
      } else if (l.choice.type === 'trial') {
        plan.addTrials.push({ name: l.pasted.name, ...target });
      }
    });
    onApply(plan);
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 sm:items-center sm:p-4">
      <div className="flex max-h-[92vh] w-full max-w-lg flex-col rounded-t-2xl bg-white shadow-xl sm:rounded-2xl">
        <div className="flex items-center justify-between border-b border-gray-100 px-4 py-3">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-brand-secondary">
            <ClipboardPaste size={16} /> Paste a list of who came
          </h3>
          <button onClick={onClose} className="btn-ghost p-1.5" aria-label="Close"><X size={16} /></button>
        </div>

        <div className="flex-1 space-y-3 overflow-y-auto p-4">
          {batches.length > 1 && (
            <div>
              <label className="label">Register / batch</label>
              <select value={batchId} onChange={(e) => setBatchId(e.target.value)} className="input text-sm">
                {batches.map((b) => <option key={b.id} value={b.id}>{b.name} ({b.startTime}–{b.endTime})</option>)}
              </select>
            </div>
          )}

          {!lines && (
            <>
              <textarea
                value={text}
                onChange={(e) => setText(e.target.value)}
                rows={10}
                className="input font-mono text-sm"
                placeholder={'Date 01/12/26\nKriti\nShreya\nPraneet (new student)\n\n6 to 7 Batch\nMayank\nAdvait'}
                autoFocus
              />
              <p className="text-xs text-gray-500">
                One name per line. A date line and headers like &ldquo;6 to 7 Batch&rdquo; are understood.
                Spelling slips are fine — you&apos;ll check every match before anything is saved.
              </p>
            </>
          )}

          {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700">{error}</p>}

          {lines && listDate && listDate !== sessionDate && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
              <p className="flex items-center gap-1.5 font-semibold"><AlertTriangle size={13} /> This list is for {fmtDate(listDate)}</p>
              <p className="mt-0.5">The register on screen is for {fmtDate(sessionDate)}.</p>
              <button
                type="button"
                onClick={() => { onChangeDate(listDate); setLines(null); }}
                className="mt-2 rounded-lg bg-amber-600 px-3 py-1.5 font-semibold text-white"
              >
                Switch to {fmtDate(listDate)}, then match again
              </button>
            </div>
          )}

          {lines && (
            <div className="space-y-1.5">
              {lines.map((l, i) => (
                <div key={i} className={cn('rounded-lg border px-3 py-2', l.choice.type === 'unset' ? 'border-amber-300 bg-amber-50' : 'border-gray-100')}>
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-sm font-medium text-brand-secondary">{l.pasted.name}</p>
                    <select
                      value={l.choice.type === 'student' ? l.choice.id : l.choice.type}
                      onChange={(e) => {
                        const v = e.target.value;
                        const choice: Choice = v === 'trial' || v === 'skip' || v === 'unset' ? { type: v } : { type: 'student', id: v };
                        setLines((prev) => prev!.map((x, j) => (j === i ? { ...x, choice } : x)));
                      }}
                      className="input w-auto max-w-[60%] py-1 text-xs"
                    >
                      {l.choice.type === 'unset' && <option value="unset">Choose…</option>}
                      {l.options.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
                      <option value="trial">Add as new / trial</option>
                      <option value="skip">Skip</option>
                    </select>
                  </div>
                  {l.note && <p className="mt-0.5 text-[11px] text-gray-500">{l.note}</p>}
                </div>
              ))}
              <label className="flex items-start gap-2 pt-2 text-xs text-gray-600">
                <input type="checkbox" checked={othersAbsent} onChange={(e) => setOthersAbsent(e.target.checked)} className="mt-0.5" />
                Mark everyone else on this centre&apos;s register as absent
              </label>
            </div>
          )}
        </div>

        <div className="flex gap-2 border-t border-gray-100 p-3">
          {lines ? (
            <>
              <button type="button" onClick={() => setLines(null)} className="btn-secondary flex-1 text-sm">Edit list</button>
              <button type="button" onClick={apply} disabled={unresolved > 0} className="btn-primary flex-1 text-sm">
                {unresolved > 0 ? `Choose ${unresolved} name${unresolved === 1 ? '' : 's'}` : 'Fill the register'}
              </button>
            </>
          ) : (
            <button type="button" onClick={runMatch} disabled={busy || !text.trim()} className="btn-primary flex-1 text-sm">
              {busy ? 'Matching…' : 'Match names'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
