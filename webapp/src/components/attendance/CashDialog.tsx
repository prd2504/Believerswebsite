/**
 * "Cash received" from the register: the coach or manager confirms the amount
 * and it's recorded under their name, with a receipt emailed to the parent.
 * The parent fills in nothing.
 */

import { useState } from 'react';
import { Banknote, Loader2, X } from 'lucide-react';
import { toast } from 'sonner';
import {
  QUARTERLY_LAUNCH_MONTH, cycleAmountPaise, formatCoverage, formatINR, formatMonthLabel, monthRank,
} from '@bba/shared';
import { cn } from '@/lib/cn';
import { recordCashPayment } from '@/services/feePayService';

interface Props {
  studentId: string;
  studentName: string;
  batchId: string;
  /** Fee month the cash is for — the register's month. */
  month: string;
  /** The student's monthly fee from their enrolment, in paise (0 if unknown). */
  monthlyFeePaise: number;
  onClose: () => void;
  onRecorded: () => void;
}

export function CashDialog({ studentId, studentName, batchId, month, monthlyFeePaise, onClose, onRecorded }: Props) {
  const quarterlyOk = monthlyFeePaise > 0 && monthRank(month) >= monthRank(QUARTERLY_LAUNCH_MONTH);
  const [cycle, setCycle] = useState<'MONTHLY' | 'QUARTERLY'>('MONTHLY');
  const planRupees = (c: 'MONTHLY' | 'QUARTERLY') => Math.round(cycleAmountPaise(monthlyFeePaise, c) / 100);
  const [amount, setAmount] = useState(monthlyFeePaise > 0 ? String(planRupees('MONTHLY')) : '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const rupees = Number(amount) || 0;

  async function save() {
    if (rupees <= 0) { setError('Enter the amount you received.'); return; }
    setSaving(true);
    setError('');
    try {
      const r = await recordCashPayment({ studentId, batchId, month, amountRupees: rupees, billingCycle: cycle });
      toast.success(
        r.pendingVerification
          ? `₹${rupees} recorded for ${studentName}. The amount doesn't match a plan, so the office will confirm it.`
          : r.hasEmail
            ? `₹${rupees} cash recorded for ${studentName}. Receipt is being emailed.`
            : `₹${rupees} cash recorded for ${studentName}. No email on file, so no receipt was sent.`,
      );
      onRecorded();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not record the cash.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 p-0 sm:items-center sm:p-4">
      <div className="w-full max-w-sm rounded-t-2xl bg-white shadow-xl sm:rounded-2xl">
        <div className="flex items-center justify-between border-b border-gray-100 px-4 py-3">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-brand-secondary">
            <Banknote size={16} className="text-emerald-600" /> Cash received
          </h3>
          <button onClick={onClose} className="btn-ghost p-1.5" disabled={saving}><X size={16} /></button>
        </div>

        <div className="space-y-4 p-4">
          <div>
            <p className="text-base font-semibold text-brand-secondary">{studentName}</p>
            <p className="text-xs text-gray-500">
              Fee for {cycle === 'QUARTERLY' ? formatCoverage(month, 3) : formatMonthLabel(month)}
            </p>
          </div>

          {quarterlyOk && (
            <div className="grid grid-cols-2 gap-2">
              {(['MONTHLY', 'QUARTERLY'] as const).map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => { setCycle(c); setAmount(String(planRupees(c))); }}
                  className={cn(
                    'rounded-lg border px-3 py-2 text-left text-xs transition',
                    cycle === c ? 'border-brand-primary bg-brand-primary/5 text-brand-secondary' : 'border-gray-200 text-gray-500',
                  )}
                >
                  <span className="block font-semibold">{c === 'MONTHLY' ? '1 month' : '3 months'}</span>
                  {formatINR(cycleAmountPaise(monthlyFeePaise, c), { withDecimals: false })}
                </button>
              ))}
            </div>
          )}

          <div>
            <label className="label">Amount received (₹)</label>
            <input
              type="number"
              inputMode="numeric"
              value={amount}
              onChange={(e) => setAmount(e.target.value.replace(/\D/g, ''))}
              className="input text-lg font-semibold"
              placeholder="Amount"
            />
            {monthlyFeePaise === 0 && (
              <p className="mt-1 text-xs text-amber-700">No fee is set on this student&apos;s enrolment — type what you were paid.</p>
            )}
          </div>

          {error && <p className="rounded-lg bg-red-50 p-2.5 text-xs text-red-700">{error}</p>}

          <button
            type="button"
            onClick={save}
            disabled={saving || rupees <= 0}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 py-3 text-sm font-bold text-white transition hover:bg-emerald-500 disabled:opacity-50"
          >
            {saving ? <Loader2 size={16} className="animate-spin" /> : <Banknote size={16} />}
            {saving ? 'Saving…' : `I received ₹${rupees.toLocaleString('en-IN')} in cash`}
          </button>
          <p className="text-center text-[11px] text-gray-400">
            It&apos;s recorded under your name until you hand the cash to the office.
          </p>
        </div>
      </div>
    </div>
  );
}
