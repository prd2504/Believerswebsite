/**
 * "Bookings for January open at 6:30 pm on 27 Dec" — set and see the opening
 * time for the month being booked. The fees page counts down to it and the
 * booking function refuses bookings before it.
 */

import { useEffect, useState } from 'react';
import { CalendarClock, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { isBookingWindowOpen, type SlotBookingConfig } from '@bba/shared';
import { setBookingOpenAt } from '@/services/slotBookingService';

const fmtMonth = (m: string) => new Date(`${m}-01T12:00:00`).toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
const fmtWhen = (iso: string) => new Date(iso).toLocaleString('en-IN', {
  weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata',
});
/** ISO with offset → "YYYY-MM-DDTHH:mm" in IST, for a datetime-local input. */
function toLocalInput(iso: string | null | undefined): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  return new Date(t + 5.5 * 3_600_000).toISOString().slice(0, 16);
}

export function BookingOpenCard({ centreId, month, config, adminUid }: {
  centreId: string;
  month: string;
  config: SlotBookingConfig | null;
  adminUid: string;
}) {
  const current = config?.openAtByMonth?.[month] ?? config?.openAt ?? null;
  const [value, setValue] = useState(toLocalInput(current));
  const [saving, setSaving] = useState(false);
  useEffect(() => { setValue(toLocalInput(current)); }, [current]);

  const open = isBookingWindowOpen(config, new Date(), month);

  async function save(iso: string) {
    setSaving(true);
    try {
      await setBookingOpenAt(centreId, month, iso, adminUid);
      toast.success(`Bookings for ${fmtMonth(month)} open ${fmtWhen(iso)}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not save');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="mb-5 rounded-xl border border-indigo-100 bg-indigo-50/60 p-4">
      <p className="flex items-center gap-2 text-sm font-semibold text-indigo-900">
        <CalendarClock size={16} /> Bookings for {fmtMonth(month)}
        <span className={`ml-auto rounded-full px-2 py-0.5 text-xs font-semibold ${open ? 'bg-green-100 text-green-800' : 'bg-amber-100 text-amber-800'}`}>
          {config && !config.isOpen ? 'Portal switched off' : open ? 'Open now' : 'Not open yet'}
        </span>
      </p>
      <p className="mt-1 text-xs text-indigo-900/80">
        {current ? `Opening time: ${fmtWhen(current)} (India time).` : 'No opening time set, so bookings are open as soon as the month can be picked.'}
      </p>
      <div className="mt-3 flex flex-wrap items-end gap-2">
        <div>
          <label className="mb-1 block text-xs font-medium text-gray-600">Open at (India time)</label>
          <input type="datetime-local" value={value} onChange={(e) => setValue(e.target.value)} className="input py-1.5 text-sm" />
        </div>
        <button
          type="button"
          disabled={saving || !value}
          onClick={() => save(`${value}:00+05:30`)}
          className="btn-primary py-1.5 text-xs disabled:opacity-60"
        >
          {saving ? <Loader2 size={13} className="animate-spin" /> : null} Save opening time
        </button>
      </div>
      <p className="mt-2 text-[11px] text-gray-500">
        The fees page shows a countdown until then, and bookings sent earlier are refused.
      </p>
    </div>
  );
}
