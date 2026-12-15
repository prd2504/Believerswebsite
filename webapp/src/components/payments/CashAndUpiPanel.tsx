/**
 * Top of Admin → Payments: cash coaches have taken and not yet handed in, and
 * UPI problems parents reported from the fees page. Renders nothing when
 * both are empty, so it only takes space when there is something to do.
 */

import { useCallback, useEffect, useState } from 'react';
import { Banknote, CheckCircle2, ChevronDown, ChevronUp, MessageCircle, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { formatMonthLabel, summariseCashHeld, UPI_ISSUES } from '@bba/shared';
import {
  getCashWithCollectors, getOpenUpiIssues, markCashHandedOver, resolveUpiIssue,
  type CashPaymentRow, type UpiIssueRow,
} from '@/services/feePayService';

interface Props {
  studentNames: Map<string, string>;
  userId: string;
}

const rupees = (paise: number) => `₹${Math.round(paise / 100).toLocaleString('en-IN')}`;

export function CashAndUpiPanel({ studentNames, userId }: Props) {
  const [cash, setCash] = useState<CashPaymentRow[]>([]);
  const [issues, setIssues] = useState<UpiIssueRow[]>([]);
  const [openCollector, setOpenCollector] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [c, i] = await Promise.all([
      getCashWithCollectors().catch((e) => { console.warn('[payments] cash list', e); return []; }),
      getOpenUpiIssues().catch((e) => { console.warn('[payments] upi issues', e); return []; }),
    ]);
    setCash(c);
    setIssues(i);
  }, []);

  useEffect(() => { load(); }, [load]);

  const held = summariseCashHeld(cash);
  if (held.length === 0 && issues.length === 0) return null;

  async function handOver(uid: string, name: string, ids: string[], total: number) {
    if (!window.confirm(`Mark ${rupees(total)} from ${name} as received by the office?`)) return;
    setBusy(uid);
    try {
      await markCashHandedOver(ids, userId);
      toast.success(`${rupees(total)} from ${name} marked received`);
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not update');
    } finally {
      setBusy(null);
    }
  }

  async function resolve(id: string) {
    setBusy(id);
    try {
      await resolveUpiIssue(id, userId);
      setIssues((prev) => prev.filter((i) => i.id !== id));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not update');
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="mb-6 grid gap-3 lg:grid-cols-2">
      {held.length > 0 && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50/60 p-4">
          <p className="flex items-center gap-2 text-sm font-semibold text-emerald-900">
            <Banknote size={16} /> Cash with coaches
            <span className="ml-auto">{rupees(held.reduce((t, h) => t + h.totalPaise, 0))}</span>
          </p>
          <div className="mt-3 space-y-2">
            {held.map((h) => {
              const rows = cash.filter((c) => h.paymentIds.includes(c.id));
              const open = openCollector === h.uid;
              return (
                <div key={h.uid} className="rounded-lg bg-white p-3 shadow-sm">
                  <div className="flex items-center gap-2">
                    <button type="button" onClick={() => setOpenCollector(open ? null : h.uid)}
                      className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-sm">
                      {open ? <ChevronUp size={14} className="text-gray-400" /> : <ChevronDown size={14} className="text-gray-400" />}
                      <span className="truncate font-medium text-brand-secondary">{h.name}</span>
                      <span className="shrink-0 text-xs text-gray-500">{h.count} payment{h.count === 1 ? '' : 's'}</span>
                    </button>
                    <span className="text-sm font-semibold text-emerald-800">{rupees(h.totalPaise)}</span>
                    <button type="button" onClick={() => handOver(h.uid, h.name, h.paymentIds, h.totalPaise)}
                      disabled={busy === h.uid}
                      className="flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50">
                      {busy === h.uid ? <Loader2 size={12} className="animate-spin" /> : <CheckCircle2 size={12} />}
                      Received
                    </button>
                  </div>
                  {open && (
                    <div className="mt-2 space-y-1 border-t border-gray-100 pt-2">
                      {rows.map((r) => (
                        <div key={r.id} className="flex justify-between text-xs text-gray-600">
                          <span className="truncate">
                            {studentNames.get(r.studentId) ?? r.studentId} · {formatMonthLabel(r.month)}
                            {r.status === 'PENDING' && <span className="ml-1 text-amber-700">(amount to check)</span>}
                          </span>
                          <span className="shrink-0">{rupees(r.totalAmountPaise)} · {new Date(r.createdAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {issues.length > 0 && (
        <div className="rounded-xl border border-amber-200 bg-amber-50/60 p-4">
          <p className="flex items-center gap-2 text-sm font-semibold text-amber-900">
            <MessageCircle size={16} /> UPI problems reported
            <span className="ml-auto rounded-full bg-amber-200 px-2 py-0.5 text-xs">{issues.length}</span>
          </p>
          <div className="mt-3 space-y-2">
            {issues.map((i) => (
              <div key={i.id} className="flex items-start gap-2 rounded-lg bg-white p-3 text-xs shadow-sm">
                <div className="min-w-0 flex-1">
                  <p className="font-medium text-brand-secondary">
                    {i.studentName} · {rupees(i.amountPaise)} · {formatMonthLabel(i.month)}
                  </p>
                  <p className="text-gray-500">{i.centreName} · {new Date(i.createdAt).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}</p>
                  <p className="mt-1 text-gray-700">{UPI_ISSUES.find((u) => u.code === i.issueCode)?.label ?? i.issueCode}</p>
                </div>
                <button type="button" onClick={() => resolve(i.id)} disabled={busy === i.id}
                  className="shrink-0 rounded-lg border border-gray-200 px-2 py-1 text-xs text-gray-600 hover:bg-gray-50 disabled:opacity-50">
                  Sorted
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
