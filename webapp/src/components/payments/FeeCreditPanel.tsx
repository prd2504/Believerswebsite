/**
 * Carry paid months forward when a centre was closed (super admin only).
 *
 * Front end for the applyFeeCredit function: preview first, then apply. Each
 * credit is stamped on the payments it changed, so applying twice does
 * nothing the second time. No new payment or invoice is created; the sheet's
 * "Covers until" column is updated.
 */

import { useState } from 'react';
import { Loader2, RotateCcw } from 'lucide-react';
import { toast } from 'sonner';
import { auth } from '@/lib/firebase';

const FN = import.meta.env.VITE_FUNCTIONS_BASE_URL
  || `https://${import.meta.env.VITE_FUNCTIONS_REGION || 'asia-south1'}-${import.meta.env.VITE_FIREBASE_PROJECT_ID}.cloudfunctions.net`;

interface Result {
  key: string;
  applied: boolean;
  payments: { id: string; student: string; from: string; to: string }[];
  bookings: { id: string; participant: string; covers: string[] }[];
  bookingsNeedingCheck: { id: string; participant: string; reason: string }[];
  alreadyCredited: number;
  paidTwice: { student: string; detail: string }[];
  sheet?: { updated: number; notFound: string[]; error?: string };
}

const PRESETS = [
  {
    label: 'Ruia: October fee covers November and December',
    form: { centreCode: 'RUI', month: '2026-10', extraMonths: 2, ids: '', reason: 'Ruia renovation 12 Oct to 15 Dec' },
  },
  {
    label: 'Ruia: Jayesh and Siddhesh carried to January',
    form: { centreCode: 'RUI', month: '2026-10', extraMonths: 1, ids: 'RUI-028, RUI-046', reason: 'Away in December, carried to January' },
  },
];

const fmt = (m: string) => new Date(`${m}-01T12:00:00`).toLocaleDateString('en-IN', { month: 'short', year: 'numeric' });

export function FeeCreditPanel() {
  const [form, setForm] = useState(PRESETS[0].form);
  const [result, setResult] = useState<Result | null>(null);
  const [busy, setBusy] = useState<'preview' | 'apply' | null>(null);
  const [error, setError] = useState('');

  async function run(apply: boolean) {
    setBusy(apply ? 'apply' : 'preview');
    setError('');
    try {
      const user = auth.currentUser;
      if (!user) throw new Error('Signed out. Reload and sign in again.');
      const res = await fetch(`${FN}/applyFeeCredit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await user.getIdToken()}` },
        body: JSON.stringify({
          centreCode: form.centreCode.trim().toUpperCase(),
          month: form.month,
          extraMonths: Number(form.extraMonths),
          reason: form.reason,
          apply,
          ...(form.ids.trim() ? { onlyStudentIds: form.ids.split(/[\s,]+/).filter(Boolean) } : {}),
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) throw new Error(data?.error ?? `Request failed (HTTP ${res.status})`);
      setResult(data as Result);
      if (apply) toast.success(`Credit applied to ${data.payments.length} payment${data.payments.length === 1 ? '' : 's'}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong');
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-bold text-brand-secondary">Fee credits</h1>
        <p className="text-sm text-gray-500">
          When a centre was closed, carry a paid month forward. Preview first. Applying twice changes nothing the second time.
        </p>
      </div>

      <div className="flex flex-wrap gap-2">
        {PRESETS.map((p) => (
          <button key={p.label} type="button" onClick={() => { setForm(p.form); setResult(null); }}
            className="rounded-full border border-gray-200 bg-white px-3 py-1.5 text-xs font-medium text-gray-700 hover:border-brand-primary">
            {p.label}
          </button>
        ))}
      </div>

      <div className="grid gap-3 rounded-xl border border-gray-100 bg-white p-4 sm:grid-cols-2">
        <label className="text-xs font-medium text-gray-600">Centre code
          <input className="input mt-1" value={form.centreCode} onChange={(e) => setForm({ ...form, centreCode: e.target.value })} />
        </label>
        <label className="text-xs font-medium text-gray-600">Paid month that was lost
          <input type="month" className="input mt-1" value={form.month} onChange={(e) => setForm({ ...form, month: e.target.value })} />
        </label>
        <label className="text-xs font-medium text-gray-600">Extra months to add
          <select className="input mt-1" value={form.extraMonths} onChange={(e) => setForm({ ...form, extraMonths: Number(e.target.value) })}>
            {[1, 2, 3].map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </label>
        <label className="text-xs font-medium text-gray-600">Only these Student IDs (optional)
          <input className="input mt-1" placeholder="e.g. RUI-028, RUI-046" value={form.ids} onChange={(e) => setForm({ ...form, ids: e.target.value })} />
        </label>
        <label className="text-xs font-medium text-gray-600 sm:col-span-2">Reason (saved on each payment)
          <input className="input mt-1" value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} />
        </label>
        <div className="flex flex-wrap gap-2 sm:col-span-2">
          <button type="button" onClick={() => run(false)} disabled={!!busy} className="btn-secondary text-sm">
            {busy === 'preview' ? <Loader2 size={14} className="animate-spin" /> : null} Preview
          </button>
          <button
            type="button"
            disabled={!!busy || !result || result.applied || result.payments.length === 0}
            onClick={() => { if (window.confirm(`Apply this credit to ${result?.payments.length} payment(s)?`)) run(true); }}
            className="btn-primary text-sm disabled:opacity-50"
          >
            {busy === 'apply' ? <Loader2 size={14} className="animate-spin" /> : <RotateCcw size={14} />} Apply
          </button>
        </div>
      </div>

      {error && <p className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{error}</p>}

      {result && (
        <div className="space-y-3 rounded-xl border border-gray-100 bg-white p-4 text-sm">
          <p className={result.applied ? 'font-semibold text-green-700' : 'font-semibold text-brand-secondary'}>
            {result.applied ? 'Applied.' : 'Preview, nothing changed yet.'} {result.payments.length} payment{result.payments.length === 1 ? '' : 's'}
            {result.alreadyCredited ? ` · ${result.alreadyCredited} already had this credit` : ''}
            {result.sheet ? ` · sheet rows updated: ${result.sheet.updated}` : ''}
          </p>
          {result.payments.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead><tr className="text-left text-gray-500"><th className="py-1">Student</th><th>Covered until</th><th>New</th></tr></thead>
                <tbody>
                  {result.payments.map((p) => (
                    <tr key={p.id} className="border-t border-gray-100"><td className="py-1.5">{p.student}</td><td>{fmt(p.from)}</td><td className="font-semibold">{fmt(p.to)}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {result.bookings.length > 0 && <p className="text-xs text-gray-600">Slot bookings extended: {result.bookings.map((b) => b.participant).join(', ')}</p>}
          {result.paidTwice.length > 0 && (
            <p className="rounded-lg bg-amber-50 p-2 text-xs text-amber-800">Also paid separately for these months, check before applying: {result.paidTwice.map((p) => `${p.student} (${p.detail})`).join('; ')}</p>
          )}
          {result.bookingsNeedingCheck.length > 0 && (
            <p className="rounded-lg bg-amber-50 p-2 text-xs text-amber-800">Bookings to check by hand: {result.bookingsNeedingCheck.map((b) => `${b.participant} (${b.reason})`).join('; ')}</p>
          )}
          {result.sheet?.notFound?.length ? <p className="text-xs text-amber-700">Not found in the sheet: {result.sheet.notFound.join(', ')}</p> : null}
        </div>
      )}
    </div>
  );
}
