/**
 * Office: put a Ruia student in a slot directly — a fee carried forward
 * (credit), a cash payer, or a booking lost after payment. Confirmed at once
 * so the student is on the coach's register; no fee is charged here.
 */

import { useEffect, useMemo, useState } from 'react';
import { Loader2, X } from 'lucide-react';
import { toast } from 'sonner';
import { SLOT_PLANS, getSlotPlanDays, type SlotPlanType, type StudentDocument } from '@bba/shared';
import { cn } from '@/lib/cn';
import { getAllStudents } from '@/services/studentService';
import { adminCreateBooking } from '@/services/slotBookingService';

const DAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const slotLabel = (s: string) => s.endsWith('-tt') ? '6 to 7 am (Tue/Thu)' : s.replace(/^0?(\d+):00-0?(\d+):00$/, (_, a, b) => `${a} to ${b} am`);
const fmtMonth = (m: string) => new Date(`${m}-01T12:00:00`).toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
const next = (m: string, n: number) => { const [y, mo] = m.split('-').map(Number); const d = new Date(y, mo - 1 + n, 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };

export function AddSlotBookingDialog({ ruiaCentreId, month, onClose, onAdded, initialStudentId }: {
  ruiaCentreId: string | null;
  month: string;
  initialStudentId?: string;
  onClose: () => void;
  onAdded: () => void;
}) {
  const [students, setStudents] = useState<StudentDocument[]>([]);
  const [q, setQ] = useState('');
  const [student, setStudent] = useState<StudentDocument | null>(null);
  const [planType, setPlanType] = useState<SlotPlanType>('TWO_DAY' as SlotPlanType);
  const [timeSlot, setTimeSlot] = useState('');
  const [days, setDays] = useState<number[]>([]);
  const [count, setCount] = useState(1);
  const [note, setNote] = useState(initialStudentId ? 'Paid ahead (3-month plan or rollover)' : 'Fee carried forward');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    getAllStudents().then((all) => {
      setStudents(all);
      if (initialStudentId) setStudent(all.find((s) => s.id === initialStudentId) ?? null);
    }).catch(() => toast.error('Could not load students'));
  }, [initialStudentId]);
  const matches = useMemo(() => {
    const t = q.trim().toLowerCase();
    if (t.length < 2) return [];
    return students.filter((s) => (!ruiaCentreId || s.primaryCentreId === ruiaCentreId) && s.name.toLowerCase().includes(t)).slice(0, 8);
  }, [q, students, ruiaCentreId]);

  const plan = SLOT_PLANS.find((p) => p.planType === planType)!;
  const pd = getSlotPlanDays(planType);
  useEffect(() => { setTimeSlot(plan.timeSlots[0] ?? ''); setDays(pd.fixed ? pd.choices : []); }, [planType]); // eslint-disable-line react-hooks/exhaustive-deps

  const months = Array.from({ length: count }, (_, i) => next(month, i));
  const ready = !!student && !!timeSlot && days.length === pd.pick;

  async function save() {
    if (!student) return;
    setSaving(true);
    try {
      await adminCreateBooking({ studentId: student.id, planType, timeSlot, selectedDays: days, months, note });
      toast.success(`${student.name} booked: ${slotLabel(timeSlot)}, ${months.map(fmtMonth).join(', ')}`);
      onAdded();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not add the booking');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 sm:items-center sm:p-4">
      <div className="flex max-h-[92vh] w-full max-w-md flex-col rounded-t-2xl bg-white shadow-xl sm:rounded-2xl">
        <div className="flex items-center justify-between border-b border-gray-100 px-4 py-3">
          <h3 className="text-sm font-semibold text-brand-secondary">Add a booking (office)</h3>
          <button onClick={onClose} className="btn-ghost p-1.5"><X size={16} /></button>
        </div>
        <div className="space-y-3 overflow-y-auto p-4 text-sm">
          {!student ? (
            <div>
              <label className="label">Student</label>
              <input autoFocus className="input" placeholder="Type a name" value={q} onChange={(e) => setQ(e.target.value)} />
              <div className="mt-1 space-y-1">
                {matches.map((s) => (
                  <button key={s.id} type="button" onClick={() => setStudent(s)} className="block w-full rounded-lg px-3 py-2 text-left hover:bg-gray-50">
                    {s.name} <span className="text-xs text-gray-400">{s.externalStudentId ?? ''}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <p className="flex items-center justify-between rounded-lg bg-gray-50 px-3 py-2">
              <span className="font-medium text-brand-secondary">{student.name}</span>
              <button type="button" onClick={() => setStudent(null)} className="text-xs text-brand-primary">Change</button>
            </p>
          )}
          <div>
            <label className="label">Plan</label>
            <select className="input" value={planType} onChange={(e) => setPlanType(e.target.value as SlotPlanType)}>
              {SLOT_PLANS.map((p) => <option key={p.planType} value={p.planType}>{p.label}</option>)}
            </select>
          </div>
          <div>
            <label className="label">Time slot</label>
            <div className="flex flex-wrap gap-1.5">
              {plan.timeSlots.map((s) => (
                <button key={s} type="button" onClick={() => setTimeSlot(s)}
                  className={cn('rounded-full border px-3 py-1.5 text-xs font-medium', timeSlot === s ? 'border-brand-primary bg-brand-primary text-white' : 'border-gray-200 text-gray-600')}>
                  {slotLabel(s)}
                </button>
              ))}
            </div>
          </div>
          {!pd.fixed && (
            <div>
              <label className="label">Days (pick {pd.pick})</label>
              <div className="flex flex-wrap gap-1.5">
                {pd.choices.map((d) => (
                  <button key={d} type="button"
                    onClick={() => setDays((cur) => cur.includes(d) ? cur.filter((x) => x !== d) : cur.length >= pd.pick ? cur : [...cur, d].sort())}
                    className={cn('rounded-full border px-3 py-1.5 text-xs font-medium', days.includes(d) ? 'border-brand-primary bg-brand-primary text-white' : 'border-gray-200 text-gray-600')}>
                    {DAY[d]}
                  </button>
                ))}
              </div>
            </div>
          )}
          <div>
            <label className="label">Months</label>
            <select className="input" value={count} onChange={(e) => setCount(Number(e.target.value))}>
              {[1, 2, 3].map((n) => <option key={n} value={n}>{Array.from({ length: n }, (_, i) => fmtMonth(next(month, i))).join(', ')}</option>)}
            </select>
          </div>
          <div>
            <label className="label">Note</label>
            <input className="input" value={note} onChange={(e) => setNote(e.target.value)} />
          </div>
          <p className="text-xs text-gray-500">Confirmed straight away, so the student shows on the coach&apos;s register. No fee is charged here.</p>
        </div>
        <div className="flex justify-end gap-2 border-t border-gray-100 p-3">
          <button onClick={onClose} className="btn-secondary text-xs">Cancel</button>
          <button onClick={save} disabled={!ready || saving} className="btn-primary text-xs disabled:opacity-50">
            {saving ? <Loader2 size={13} className="animate-spin" /> : null} Add booking
          </button>
        </div>
      </div>
    </div>
  );
}
