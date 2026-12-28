/**
 * Admin payments page — create fees, record cash payments, track overdue.
 */

import { useState, useEffect, useCallback, useMemo, type ReactNode } from 'react';
import {
  Plus,
  IndianRupee,
  Download,
  Search,
  RefreshCw,
  LayoutGrid,
  LayoutList,
  Columns3,
  ChevronDown,
  ChevronUp,
  CheckCircle2,
  XCircle,
  Ticket,
  Clock,
  ExternalLink,
  Trash2,
  Settings,
  Lock,
  ChevronLeft,
  ChevronRight,
  Archive,
  Unlock,
  CalendarDays,
  Users,
  ShieldCheck,
  AlertTriangle,
  Wrench,
  RotateCcw,
} from 'lucide-react';
import { cn } from '@/lib/cn';
import { exportPaymentsCsv } from '@/lib/csv';
import { toast } from 'sonner';
import { useAuth } from '@/hooks/useAuth';
import {
  getAllPayments,
  createPayment,
  updatePayment,
  deletePayment,
  markPaymentPaid,
  waivePayment,
  generateMonthlyFees,
  confirmPaymentMonthly,
} from '@/services/paymentService';
import {
  getBookingsForMonth,
  verifyBooking,
  rejectBooking,
  deleteBooking,
  subscribeToConfig,
  updateBookingConfig,
  getBookingContacts,
  confirmPaidBookings,
  paidWithoutSeat,
} from '@/services/slotBookingService';
import {
  getMonthlySummary,
  closeMonth,
  reopenMonth,
} from '@/services/monthCloseoutService';
import { getAllCentres } from '@/services/centreService';
import {
  checkCentreLaunchReadiness,
  setCentreCounters,
  type CentreLaunchCheck,
  type IdCounterHealth,
} from '@/services/centreLaunchCheckService';
import { getAllBatches } from '@/services/batchService';
import { getAllStudents } from '@/services/studentService';
import { PaymentCard } from '@/components/payments/PaymentCard';
import { RenewalsTab } from '@/components/payments/RenewalsTab';
import { PendingFeesTab } from '@/components/payments/PendingFeesTab';
import { CashAndUpiPanel } from '@/components/payments/CashAndUpiPanel';
import { BookingOpenCard } from '@/components/payments/BookingOpenCard';
import { AddSlotBookingDialog } from '@/components/payments/AddSlotBookingDialog';
import { FeeCreditPanel } from '@/components/payments/FeeCreditPanel';
import { PaymentForm } from '@/components/payments/PaymentForm';
import { EmptyState } from '@/components/common/EmptyState';
import { CardSkeleton } from '@/components/common/LoadingSkeleton';
import {
  formatINR,
  paiseToRupees,
  SlotBookingStatus,
  SLOT_PLANS,
  DEFAULT_SLOT_CONFIG,
  TUE_THU_SLOT,
  RUIA_SLOT_BOOKING_CENTRE_ID,
  slotDayCounts,
  DAY_SHORT,
  bookingDays,
  QUARTERLY_LAUNCH_MONTH,
  monthRank,
  paymentCoverage,
  paymentCoversMonth,
  formatCoverage,
  quarterlyAmountPaise,
} from '@bba/shared';
import { buildDayRoster, ROSTER_STATUSES, type DayRoster } from '@/lib/slotRoster';
import type {
  PaymentDocument,
  CentreDocument,
  BatchDocument,
  StudentDocument,
  SlotBookingDocument,
  SlotBookingConfig,
  PaymentMonthlySummary,
} from '@bba/shared';
import type { PaymentFormValues } from '@/lib/schemas/paymentSchema';

type PageTab = 'payments' | 'slotBookings' | 'renewals' | 'pendingFees' | 'launchCheck' | 'credits';
type Mode = 'list' | 'create' | 'edit';
type ViewMode = 'card' | 'table' | 'detail';
type SortField = 'month' | 'status' | 'total' | 'dueDate' | 'student';
type SortDir = 'asc' | 'desc';

const VIEW_OPTIONS: { id: ViewMode; label: string; icon: typeof LayoutGrid }[] = [
  { id: 'card', label: 'Cards', icon: LayoutGrid },
  { id: 'table', label: 'Table', icon: Columns3 },
  { id: 'detail', label: 'Details', icon: LayoutList },
];

function fmtMonth(m: string) {
  if (!m) return '—';
  const [y, mo] = m.split('-');
  const d = new Date(Number(y), Number(mo) - 1);
  return d.toLocaleDateString('en-IN', { month: 'short', year: 'numeric' });
}

function fmtMonthLong(m: string) {
  if (!m) return '—';
  const [y, mo] = m.split('-');
  const d = new Date(Number(y), Number(mo) - 1);
  return d.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
}

function currentMonth(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function shiftMonth(m: string, delta: number): string {
  const [y, mo] = m.split('-').map(Number);
  const d = new Date(y, mo - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function fmtDate(d: string | null) {
  if (!d) return '—';
  return new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
}

const STATUS_PILL: Record<string, string> = {
  PENDING: 'bg-yellow-50 text-yellow-700',
  PAID: 'bg-green-50 text-green-700',
  OVERDUE: 'bg-red-50 text-red-700',
  WAIVED: 'bg-blue-50 text-blue-700',
  REFUNDED: 'bg-gray-100 text-gray-500',
};

function CycleTag({ payment, suspect, onConfirmMonthly }: {
  payment: PaymentDocument;
  suspect: boolean;
  onConfirmMonthly?: (p: PaymentDocument) => void;
}) {
  const cov = paymentCoverage(payment);
  if (payment.needsVerification && payment.status !== 'PAID') {
    return (
      <span
        className="mt-1 block w-fit rounded-full bg-red-50 px-2 py-0.5 text-[11px] font-medium text-red-700"
        title={payment.verificationReason ?? undefined}
      >
        Check amount — matches no plan · verify, then Mark Paid
      </span>
    );
  }
  if (cov.months > 1) {
    return (
      <span className="mt-1 block w-fit whitespace-nowrap rounded-full bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-700">
        Quarterly · {formatCoverage(cov.start, cov.months)}
      </span>
    );
  }
  if (suspect) {
    return (
      <span className="mt-1 flex w-fit flex-wrap items-center gap-1.5">
        <span
          className="whitespace-nowrap rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-700"
          title="Amount matches a 3-month price, but the payment was saved as monthly — so it only covers this one month"
        >
          Saved as monthly · looks quarterly
        </span>
        {onConfirmMonthly && (
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); onConfirmMonthly(payment); }}
            className="whitespace-nowrap rounded-full border border-gray-200 bg-white px-2 py-0.5 text-[11px] font-medium text-gray-600 hover:bg-gray-50"
            title="This really is a monthly fee (e.g. a longer daily session) — stop flagging it"
          >
            It&apos;s monthly
          </button>
        )}
      </span>
    );
  }
  return null;
}

// ─── Sort header for table view ───────────────────────────────────────────────

function SortButton({
  field,
  label,
  current,
  dir,
  onSort,
}: {
  field: SortField;
  label: string;
  current: SortField;
  dir: SortDir;
  onSort: (f: SortField) => void;
}) {
  const active = current === field;
  return (
    <button
      onClick={() => onSort(field)}
      className="flex items-center gap-1 text-xs font-semibold uppercase tracking-wide text-gray-500 hover:text-gray-700"
    >
      {label}
      {active && (dir === 'asc' ? <ChevronUp size={12} /> : <ChevronDown size={12} />)}
    </button>
  );
}

// ─── Expandable detail row ────────────────────────────────────────────────────

function DetailRow({
  payment: p,
  studentName,
  batchName,
  centreName,
  tag,
  carryOver,
  onMarkPaid,
  onWaive,
  onEdit,
}: {
  payment: PaymentDocument;
  studentName: string;
  batchName: string;
  centreName: string;
  tag: ReactNode;
  carryOver: boolean;
  onMarkPaid: () => void;
  onWaive: () => void;
  onEdit: () => void;
}) {
  const [open, setOpen] = useState(false);
  const isPending = !carryOver && (p.status === 'PENDING' || p.status === 'OVERDUE');

  return (
    <div>
      <button
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-gray-50 transition"
      >
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <p className="text-sm font-medium text-brand-secondary truncate">{studentName}</p>
            <span className={cn('rounded-full px-2 py-0.5 text-xs font-medium', STATUS_PILL[p.status])}>
              {p.status}
            </span>
          </div>
          <p className="text-xs text-gray-400 mt-0.5">{fmtMonth(p.month)} · {batchName}</p>
          {tag}
        </div>
        <div className="text-right shrink-0">
          <p className="text-sm font-semibold text-brand-secondary">{formatINR(p.totalAmountPaise, { withDecimals: false })}</p>
          <p className="text-xs text-gray-400">{fmtDate(p.dueDate)}</p>
        </div>
        {open ? <ChevronUp size={16} className="shrink-0 text-gray-400" /> : <ChevronDown size={16} className="shrink-0 text-gray-400" />}
      </button>

      {open && (
        <div className="border-t border-gray-50 bg-gray-50/50 px-4 py-3">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
            <div>
              <span className="text-gray-400">Base Amount</span>
              <p className="font-medium text-gray-700">{formatINR(p.baseAmountPaise, { withDecimals: false })}</p>
            </div>
            <div>
              <span className="text-gray-400">Method</span>
              <p className="font-medium text-gray-700">{p.method === 'NONE' ? '—' : p.method.replace('_', ' ')}</p>
            </div>
            <div>
              <span className="text-gray-400">Paid Date</span>
              <p className="font-medium text-gray-700">{fmtDate(p.paidAt)}</p>
            </div>
            <div>
              <span className="text-gray-400">Receipt</span>
              <p className="font-medium text-gray-700">{p.receiptNumber ?? '—'}</p>
            </div>
            <div>
              <span className="text-gray-400">Centre</span>
              <p className="font-medium text-gray-700 truncate">{centreName}</p>
            </div>
            {p.notes && (
              <div className="col-span-2">
                <span className="text-gray-400">Notes</span>
                <p className="font-medium text-gray-700">{p.notes}</p>
              </div>
            )}
          </div>
          {isPending && (
            <div className="mt-3 flex gap-2">
              <button onClick={onMarkPaid} className="rounded-lg bg-green-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-green-700">
                Mark Paid
              </button>
              <button onClick={onWaive} className="rounded-lg bg-blue-50 px-3 py-1.5 text-xs font-medium text-blue-600 hover:bg-blue-100">
                Waive
              </button>
              <button onClick={onEdit} className="rounded-lg border px-3 py-1.5 text-xs font-medium text-gray-600 hover:bg-gray-50">
                Edit
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ─── Slot Bookings Tab ────────────────────────────────────────────────────────

const BOOKING_STATUS_PILL: Record<string, string> = {
  PENDING_PAYMENT: 'bg-gray-100 text-gray-600',
  PENDING_VERIFICATION: 'bg-yellow-50 text-yellow-700',
  CONFIRMED: 'bg-green-50 text-green-700',
  REJECTED: 'bg-red-50 text-red-700',
  EXPIRED: 'bg-gray-100 text-gray-400',
};

const BOOKING_CENTRES = [
  { id: RUIA_SLOT_BOOKING_CENTRE_ID, name: 'Ruia College (Booking Portal)' },
];

const WEEKDAY_SLOTS = ['06:00-07:00', '07:00-08:00', '08:00-09:00'] as const;
const SATURDAY_SLOT = '07:00-09:00';
const ALL_SLOTS = [...WEEKDAY_SLOTS, TUE_THU_SLOT, SATURDAY_SLOT];
const SLOT_DISPLAY: Record<string, string> = {
  '06:00-07:00': '6–7 AM (MWF)',
  '07:00-08:00': '7–8 AM (MWF)',
  '08:00-09:00': '8–9 AM (MWF)',
  [TUE_THU_SLOT]: '6–7 AM (Tue/Thu)',
  '07:00-09:00': '7–9 AM (Sat)',
};

// Sun (0) has no coaching — roster only ever spans Mon–Sat.
const DAY_LABELS: Record<number, string> = { 1: 'Mon', 2: 'Tue', 3: 'Wed', 4: 'Thu', 5: 'Fri', 6: 'Sat' };
const ROSTER_DAYS = [1, 2, 3, 4, 5, 6];

function bookingSlotCount(bookings: SlotBookingDocument[], slot: string): number {
  if (slot === SATURDAY_SLOT) {
    return bookings.filter(
      (b) => b.planType === 'COMPLETE_BUNDLE' || b.planType === 'GAMES_DAY',
    ).length;
  }
  return bookings.filter(
    (b) =>
      b.timeSlot === slot &&
      (b.planType === 'TWO_DAY' || b.planType === 'THREE_DAY' || b.planType === 'FOUR_DAY' || b.planType === 'COMPLETE_BUNDLE'),
  ).length;
}

function SlotBookingsTab({ centres, profile }: { centres: CentreDocument[]; profile: { id: string } | null }) {
  // Deleting a booking is super-admin only in the database rules; a manager
  // tapping it would only ever see an error.
  const canDelete = useAuth().profile?.role === 'SUPER_ADMIN';
  const [bookings, setBookings] = useState<SlotBookingDocument[]>([]);
  // Phone/email live in a private subcollection now, so they're fetched
  // separately — an admin-only read that the public page never performs.
  const [contacts, setContacts] = useState<Map<string, { participantPhone: string; participantEmail: string | null }>>(new Map());
  const [portalConfig, setPortalConfig] = useState<SlotBookingConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [selectedCentre, setSelectedCentre] = useState(RUIA_SLOT_BOOKING_CENTRE_ID);
  const [statusFilter, setStatusFilter] = useState('');
  const [slotView, setSlotView] = useState<'list' | 'roster'>('list');
  const [showConfigEditor, setShowConfigEditor] = useState(false);
  const [showAddBooking, setShowAddBooking] = useState<false | true | string>(false);
  const [confirmingPaid, setConfirmingPaid] = useState(false);
  const [configDraft, setConfigDraft] = useState({
    weekdayCapacity: DEFAULT_SLOT_CONFIG.weekdayCapacity,
    saturdayCapacity: DEFAULT_SLOT_CONFIG.saturdayCapacity,
    isOpen: DEFAULT_SLOT_CONFIG.isOpen,
    closedSlots: [] as string[],
  });
  const [savingConfig, setSavingConfig] = useState(false);
  const [month, setMonth] = useState(() => {
    const d = new Date();
    const target = d.getDate() >= 25
      ? new Date(d.getFullYear(), d.getMonth() + 1, 1)
      : new Date(d.getFullYear(), d.getMonth(), 1);
    return `${target.getFullYear()}-${String(target.getMonth() + 1).padStart(2, '0')}`;
  });

  const allCentreOptions = useMemo(() => {
    const existing = centres.map((c) => ({ id: c.id, name: c.name }));
    const bookingIds = new Set(existing.map((c) => c.id));
    const extra = BOOKING_CENTRES.filter((c) => !bookingIds.has(c.id));
    return [...extra, ...existing];
  }, [centres]);

  // Real-time config subscription
  useEffect(() => {
    if (!selectedCentre) return;
    return subscribeToConfig(selectedCentre, (cfg) => {
      setPortalConfig(cfg);
      setConfigDraft({
        weekdayCapacity: cfg.weekdayCapacity,
        saturdayCapacity: cfg.saturdayCapacity,
        isOpen: cfg.isOpen,
        closedSlots: cfg.closedSlots ?? [],
      });
    });
  }, [selectedCentre]);

  const load = useCallback(async () => {
    if (!selectedCentre) {
      setBookings([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const data = await getBookingsForMonth(selectedCentre, month);
      setBookings(data);
      setContacts(await getBookingContacts(data.map((b) => b.id)));
    } catch (err) {
      console.error(err);
      toast.error('Failed to load slot bookings');
    } finally {
      setLoading(false);
    }
  }, [selectedCentre, month]);

  useEffect(() => { load(); }, [load]);

  const filtered = useMemo(() => {
    if (!statusFilter) return bookings;
    return bookings.filter((b) => b.status === statusFilter);
  }, [bookings, statusFilter]);

  const [unseated, setUnseated] = useState<{ studentId: string; name: string; coveredUntil: string }[]>([]);
  const ruiaCentreDocId = centres.find((c) => c.centreCode === 'RUI')?.id ?? null;
  useEffect(() => {
    if (selectedCentre !== RUIA_SLOT_BOOKING_CENTRE_ID || !ruiaCentreDocId) { setUnseated([]); return; }
    let live = true;
    paidWithoutSeat(ruiaCentreDocId, month, bookings).then((r) => { if (live) setUnseated(r); }).catch(() => undefined);
    return () => { live = false; };
  }, [selectedCentre, ruiaCentreDocId, month, bookings]);

  const pendingCount = bookings.filter(
    (b) => b.status === SlotBookingStatus.PENDING_VERIFICATION || b.status === SlotBookingStatus.PENDING_PAYMENT,
  ).length;
  const confirmedCount = bookings.filter((b) => b.status === SlotBookingStatus.CONFIRMED).length;

  // Daily roster — who's on court which day, built via the shared helper so
  // this view and the main Daily Roster page can never disagree on which
  // bookings count or how a slot is labelled.
  const dayRosters = useMemo(
    () => Object.fromEntries(ROSTER_DAYS.map((d) => [d, buildDayRoster(bookings, d)])) as Record<number, DayRoster>,
    [bookings],
  );

  // Same across every day (a booking either has selectedDays captured or it
  // doesn't) — computed once rather than reading it off day 1's group.
  const unassignedRoster = useMemo(
    () => bookings.filter((b) => ROSTER_STATUSES.has(b.status) && bookingDays(b).length === 0),
    [bookings],
  );

  const weekdayCap = portalConfig?.weekdayCapacity ?? DEFAULT_SLOT_CONFIG.weekdayCapacity;
  const saturdayCap = portalConfig?.saturdayCapacity ?? DEFAULT_SLOT_CONFIG.saturdayCapacity;
  const isPortalOpen = portalConfig?.isOpen ?? DEFAULT_SLOT_CONFIG.isOpen;
  const closedSlots = portalConfig?.closedSlots ?? [];

  const handleVerify = async (booking: SlotBookingDocument) => {
    if (!profile) return;
    try {
      await verifyBooking(booking.id, profile.id);
      toast.success(`Confirmed booking for ${booking.participantName}`);
      await load();
    } catch (err) {
      console.error(err);
      toast.error('Failed to verify booking');
    }
  };

  const handleReject = async (booking: SlotBookingDocument) => {
    if (!profile) return;
    const reason = prompt('Reason for rejection:');
    if (reason === null) return;
    try {
      await rejectBooking(booking.id, profile.id, reason || 'Payment not found');
      toast.success(`Rejected booking for ${booking.participantName}`);
      await load();
    } catch (err) {
      console.error(err);
      toast.error('Failed to reject booking');
    }
  };

  const handleDelete = async (booking: SlotBookingDocument) => {
    if (!confirm(`Delete booking for ${booking.participantName}? This cannot be undone.`)) return;
    try {
      await deleteBooking(booking.id);
      toast.success(`Deleted booking for ${booking.participantName}`);
      await load();
    } catch (err) {
      console.error(err);
      toast.error('Failed to delete booking');
    }
  };

  const handleToggleOpen = async () => {
    if (!profile || !selectedCentre) return;
    const newVal = !isPortalOpen;
    try {
      await updateBookingConfig(selectedCentre, { isOpen: newVal }, profile.id);
      toast.success(newVal ? 'Booking portal opened' : 'Booking portal closed');
    } catch (err) {
      console.error(err);
      toast.error('Failed to update portal status');
    }
  };

  const handleSaveConfig = async () => {
    if (!profile || !selectedCentre) return;
    setSavingConfig(true);
    try {
      await updateBookingConfig(
        selectedCentre,
        {
          weekdayCapacity: configDraft.weekdayCapacity,
          saturdayCapacity: configDraft.saturdayCapacity,
          isOpen: configDraft.isOpen,
          closedSlots: configDraft.closedSlots,
        },
        profile.id,
      );
      toast.success('Config saved');
      setShowConfigEditor(false);
    } catch (err) {
      console.error(err);
      toast.error('Failed to save config');
    } finally {
      setSavingConfig(false);
    }
  };

  const planLabel = (pt: string) => SLOT_PLANS.find((p) => p.planType === pt)?.label ?? pt;

  return (
    <div>
      {/* Admin controls row */}
      <div className="mb-5 flex flex-wrap items-center gap-2">
        <button
          onClick={handleToggleOpen}
          className={cn(
            'flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold transition',
            isPortalOpen
              ? 'bg-green-50 text-green-700 hover:bg-green-100'
              : 'bg-red-50 text-red-600 hover:bg-red-100',
          )}
        >
          {isPortalOpen ? (
            <>
              <span className="h-2 w-2 animate-pulse rounded-full bg-green-500" />
              Portal OPEN — Click to Close
            </>
          ) : (
            <>
              <Lock size={12} />
              Portal CLOSED — Click to Open
            </>
          )}
        </button>
        <button
          onClick={() => setShowConfigEditor(!showConfigEditor)}
          className="flex items-center gap-1.5 rounded-lg border border-gray-200 bg-white px-3 py-2 text-xs font-medium text-gray-600 transition hover:bg-gray-50"
        >
          <Settings size={13} /> Manage Capacity
        </button>
        <a
          href="/fees?centre=RUI"
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center gap-1.5 rounded-lg border border-gray-200 bg-white px-3 py-2 text-xs font-medium text-gray-600 transition hover:bg-gray-50"
        >
          <ExternalLink size={13} /> View Portal
        </a>
        <div className="ml-auto flex rounded-lg border border-gray-200 bg-white">
          <button
            onClick={() => setSlotView('list')}
            className={cn(
              'flex items-center gap-1.5 rounded-l-lg px-3 py-2 text-xs font-medium transition',
              slotView === 'list' ? 'bg-brand-primary text-white' : 'text-gray-500 hover:bg-gray-50',
            )}
          >
            <Users size={13} /> Bookings
          </button>
          <button
            onClick={() => setSlotView('roster')}
            className={cn(
              'flex items-center gap-1.5 rounded-r-lg px-3 py-2 text-xs font-medium transition',
              slotView === 'roster' ? 'bg-brand-primary text-white' : 'text-gray-500 hover:bg-gray-50',
            )}
          >
            <CalendarDays size={13} /> Daily Roster
          </button>
        </div>
      </div>

      {/* Config editor panel */}
      {profile && selectedCentre && (
        <BookingOpenCard centreId={selectedCentre} month={month} config={portalConfig} adminUid={profile.id} />
      )}

      {profile && selectedCentre === RUIA_SLOT_BOOKING_CENTRE_ID && (
        <div className="mb-5 flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => setShowAddBooking(true)} className="btn-primary py-1.5 text-xs">
            + Add a booking
          </button>
          {(() => {
            const waiting = bookings.filter((b) => b.status === SlotBookingStatus.PENDING_PAYMENT && b.studentId).length;
            return waiting > 0 ? (
              <button
                type="button"
                disabled={confirmingPaid}
                onClick={async () => {
                  setConfirmingPaid(true);
                  try {
                    const n = await confirmPaidBookings(bookings, month, profile.id);
                    toast.success(n ? `${n} paid booking${n === 1 ? '' : 's'} confirmed` : 'None of them has a paid fee for this month yet');
                    await load();
                  } catch (err) {
                    toast.error(err instanceof Error ? err.message : 'Could not confirm');
                  } finally {
                    setConfirmingPaid(false);
                  }
                }}
                className="btn-secondary py-1.5 text-xs"
              >
                {confirmingPaid ? 'Checking…' : `Confirm the paid ones (${waiting} pending payment)`}
              </button>
            ) : null;
          })()}
        </div>
      )}

      {unseated.length > 0 && (
        <div className="mb-5 rounded-xl border border-amber-200 bg-amber-50 p-3">
          <p className="text-sm font-semibold text-amber-900">
            Paid for {fmtMonth(month)} but no seat yet ({unseated.length})
          </p>
          <p className="mt-0.5 text-xs text-amber-800">
            Their fee already covers this month (3-month plan or rollover). The server seats people in the slot they had
            before, every 30 minutes; anyone still here needs a slot picked.
          </p>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {unseated.map((u) => (
              <button key={u.studentId} type="button" onClick={() => setShowAddBooking(u.studentId)}
                className="rounded-full border border-amber-300 bg-white px-3 py-1 text-xs font-medium text-amber-900 hover:bg-amber-100">
                {u.name} · book seat
              </button>
            ))}
          </div>
        </div>
      )}

      {showAddBooking && (
        <AddSlotBookingDialog
          ruiaCentreId={ruiaCentreDocId}
          initialStudentId={typeof showAddBooking === 'string' ? showAddBooking : undefined}
          month={month}
          onClose={() => setShowAddBooking(false)}
          onAdded={async () => { setShowAddBooking(false); await load(); }}
        />
      )}

      {showConfigEditor && (
        <div className="mb-5 rounded-xl border border-blue-100 bg-blue-50 p-4">
          <h3 className="mb-3 flex items-center gap-2 text-sm font-bold text-blue-800">
            <Settings size={14} /> Slot Configuration
          </h3>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs font-medium text-gray-600">
                Weekday Capacity (per MWF slot)
              </label>
              <input
                type="number"
                min={1}
                max={50}
                value={configDraft.weekdayCapacity}
                onChange={(e) =>
                  setConfigDraft((d) => ({ ...d, weekdayCapacity: Number(e.target.value) }))
                }
                className="input py-1.5 text-sm"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-gray-600">
                Saturday Capacity (Games Day)
              </label>
              <input
                type="number"
                min={1}
                max={100}
                value={configDraft.saturdayCapacity}
                onChange={(e) =>
                  setConfigDraft((d) => ({ ...d, saturdayCapacity: Number(e.target.value) }))
                }
                className="input py-1.5 text-sm"
              />
            </div>
          </div>
          <div className="mt-3">
            <label className="mb-1.5 block text-xs font-medium text-gray-600">
              Close Individual Slots (blocks new bookings for that slot)
            </label>
            <div className="flex flex-wrap gap-2">
              {ALL_SLOTS.map((slot) => (
                <button
                  key={slot}
                  type="button"
                  onClick={() =>
                    setConfigDraft((d) => ({
                      ...d,
                      closedSlots: d.closedSlots.includes(slot)
                        ? d.closedSlots.filter((s) => s !== slot)
                        : [...d.closedSlots, slot],
                    }))
                  }
                  className={cn(
                    'rounded-lg border px-2.5 py-1 text-xs font-medium transition',
                    configDraft.closedSlots.includes(slot)
                      ? 'border-red-300 bg-red-100 text-red-700'
                      : 'border-gray-200 bg-white text-gray-600 hover:border-gray-300',
                  )}
                >
                  {configDraft.closedSlots.includes(slot) ? '✗ ' : '✓ '}
                  {SLOT_DISPLAY[slot]}
                </button>
              ))}
            </div>
          </div>
          <div className="mt-4 flex gap-2">
            <button
              onClick={handleSaveConfig}
              disabled={savingConfig}
              className="btn-primary py-1.5 text-xs disabled:opacity-60"
            >
              {savingConfig ? 'Saving…' : 'Save Changes'}
            </button>
            <button onClick={() => setShowConfigEditor(false)} className="btn-secondary py-1.5 text-xs">
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Slot fill rates */}
      <div className="mb-5 rounded-xl border border-gray-100 bg-white p-4">
        <h3 className="mb-3 text-xs font-semibold uppercase tracking-wide text-gray-500">
          Players per batch per day — {fmtMonth(month)}
        </h3>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
          {ALL_SLOTS.map((slot) => {
            // Per day: the limit is "8 in this batch on a Wednesday", so each
            // day it runs is counted separately. Rejected/expired don't count.
            const liveBookings = bookings.filter((b) => b.status !== SlotBookingStatus.REJECTED && b.status !== SlotBookingStatus.EXPIRED);
            const counts = slotDayCounts(liveBookings, slot);
            const cap = slot === SATURDAY_SLOT ? saturdayCap : weekdayCap;
            const isClosed = closedSlots.includes(slot);
            const worst = Math.max(0, ...Object.values(counts));
            const isFull = worst >= cap;
            return (
              <div
                key={slot}
                className={cn(
                  'rounded-lg border p-3',
                  isClosed ? 'border-gray-200 bg-gray-50'
                    : isFull ? 'border-red-100 bg-red-50'
                      : worst >= cap * 0.8 ? 'border-amber-100 bg-amber-50'
                        : 'border-green-100 bg-green-50',
                )}
              >
                <p className="text-[11px] font-semibold text-gray-600">{SLOT_DISPLAY[slot]}</p>
                <div className="mt-1.5 space-y-0.5">
                  {Object.entries(counts).map(([d, n]) => (
                    <p key={d} className="flex items-center justify-between text-xs">
                      <span className="text-gray-500">{DAY_SHORT[Number(d)]}</span>
                      <span className={cn('font-semibold', n >= cap ? 'text-red-600' : 'text-brand-secondary')}>
                        {n}<span className="font-normal text-gray-400">/{cap}</span>
                      </span>
                    </p>
                  ))}
                </div>
                {(isFull || isClosed) && (
                  <p className="mt-1 text-[10px] font-semibold text-red-500">{isClosed ? 'Closed' : 'Full on a day'}</p>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Filters */}
      <div className="mb-5 flex flex-col gap-3 sm:flex-row sm:items-center">
        <select
          value={selectedCentre}
          onChange={(e) => setSelectedCentre(e.target.value)}
          className="input w-auto py-2 text-sm"
        >
          <option value="">Select Centre</option>
          {allCentreOptions.map((c) => (
            <option key={c.id} value={c.id}>{c.name}</option>
          ))}
        </select>
        <input
          type="month"
          value={month}
          onChange={(e) => setMonth(e.target.value)}
          className="input w-auto py-2 text-sm"
        />
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="input w-auto py-2 text-sm"
        >
          <option value="">All Statuses</option>
          <option value="PENDING_PAYMENT">Pending Payment</option>
          <option value="PENDING_VERIFICATION">Pending Verification</option>
          <option value="CONFIRMED">Confirmed</option>
          <option value="REJECTED">Rejected</option>
        </select>
        <button onClick={load} className="btn-secondary" title="Refresh">
          <RefreshCw size={16} />
        </button>
      </div>

      {/* Summary */}
      <div className="mb-5 grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="card flex items-center gap-3">
          <div className="rounded-lg bg-yellow-50 p-2"><Clock size={18} className="text-yellow-600" /></div>
          <div>
            <p className="text-xs text-gray-500">Pending</p>
            <p className="text-lg font-bold text-brand-secondary">{pendingCount}</p>
          </div>
        </div>
        <div className="card flex items-center gap-3">
          <div className="rounded-lg bg-green-50 p-2"><CheckCircle2 size={18} className="text-green-600" /></div>
          <div>
            <p className="text-xs text-gray-500">Confirmed</p>
            <p className="text-lg font-bold text-brand-secondary">{confirmedCount}</p>
          </div>
        </div>
        <div className="card flex items-center gap-3">
          <div className="rounded-lg bg-blue-50 p-2"><Ticket size={18} className="text-blue-600" /></div>
          <div>
            <p className="text-xs text-gray-500">Total</p>
            <p className="text-lg font-bold text-brand-secondary">{bookings.length}</p>
          </div>
        </div>
      </div>

      {/* Table / Roster */}
      {loading ? (
        <CardSkeleton count={4} />
      ) : !selectedCentre ? (
        <EmptyState
          icon={<Ticket size={48} />}
          title="Select a centre"
          description="Choose a centre to view slot bookings."
        />
      ) : slotView === 'roster' ? (
        confirmedCount + pendingCount === 0 ? (
          <EmptyState
            icon={<CalendarDays size={48} />}
            title="No bookings yet"
            description="The roster fills in as bookings come through for the selected month."
          />
        ) : (
          <div>
            {unassignedRoster.length > 0 && (
              <div className="mb-4 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800">
                <strong>{unassignedRoster.length}</strong> paid/confirmed booking{unassignedRoster.length !== 1 ? 's' : ''} with no
                day preference captured — not shown below, follow up directly:{' '}
                {unassignedRoster.map((b) => b.participantName).join(', ')}
              </div>
            )}
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
              {ROSTER_DAYS.map((day) => {
                const dayRoster = dayRosters[day];
                return (
                  <div key={day} className="rounded-xl border border-gray-100 bg-white p-3 shadow-sm">
                    <div className="mb-2 flex items-center justify-between">
                      <h4 className="text-sm font-bold text-brand-secondary">{DAY_LABELS[day]}</h4>
                      <span className="rounded-full bg-gray-100 px-2 py-0.5 text-[10px] font-semibold text-gray-500">
                        {dayRoster.total}
                      </span>
                    </div>
                    {dayRoster.total === 0 ? (
                      <p className="text-xs text-gray-300">No one yet</p>
                    ) : (
                      <div className="space-y-2.5">
                        {dayRoster.groups.map((group) => (
                          <div key={group.label}>
                            <p className="text-[10px] font-semibold uppercase tracking-wide text-gray-400">
                              {group.label} · {group.bookings.length}
                            </p>
                            <ul className="mt-0.5 space-y-0.5">
                              {group.bookings.map((b) => (
                                <li key={b.id} className="flex items-center gap-1 text-xs text-gray-700">
                                  <span
                                    className={cn(
                                      'h-1.5 w-1.5 shrink-0 rounded-full',
                                      b.status === SlotBookingStatus.CONFIRMED ? 'bg-green-500' : 'bg-yellow-500',
                                    )}
                                    title={b.status === SlotBookingStatus.CONFIRMED ? 'Confirmed' : 'Pending verification'}
                                  />
                                  <span className="truncate">{b.participantName}</span>
                                </li>
                              ))}
                            </ul>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )
      ) : filtered.length === 0 ? (
        <EmptyState
          icon={<Ticket size={48} />}
          title="No slot bookings"
          description="No bookings found for the selected month and filters."
        />
      ) : (
        <div className="overflow-x-auto rounded-xl border border-gray-100 bg-white shadow-sm">
          <table className="w-full text-sm">
            <thead className="border-b bg-gray-50 text-left">
              <tr>
                <th className="px-4 py-3 text-xs font-semibold uppercase tracking-wide text-gray-500">Name</th>
                <th className="px-4 py-3 text-xs font-semibold uppercase tracking-wide text-gray-500">Phone</th>
                <th className="px-4 py-3 text-xs font-semibold uppercase tracking-wide text-gray-500 hidden md:table-cell">Plan</th>
                <th className="px-4 py-3 text-xs font-semibold uppercase tracking-wide text-gray-500 hidden lg:table-cell">Slot</th>
                <th className="px-4 py-3 text-right text-xs font-semibold uppercase tracking-wide text-gray-500">Amount</th>
                <th className="px-4 py-3 text-xs font-semibold uppercase tracking-wide text-gray-500">Status</th>
                <th className="px-4 py-3" />
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-50">
              {filtered.map((b) => (
                <tr key={b.id} className="transition hover:bg-gray-50">
                  <td className="px-4 py-2.5 font-medium text-brand-secondary">
                    {b.participantName}
                    {b.month !== month && (
                      <span className="mt-1 block w-fit whitespace-nowrap rounded-full bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-700">
                        Quarterly · {fmtMonth(b.month)}
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-2.5 text-gray-600">
                    {contacts.get(b.id)?.participantPhone ?? '—'}
                  </td>
                  <td className="hidden px-4 py-2.5 text-gray-600 md:table-cell">{planLabel(b.planType)}</td>
                  <td className="hidden px-4 py-2.5 text-gray-500 lg:table-cell">{b.timeSlot}</td>
                  <td className="px-4 py-2.5 text-right font-semibold text-brand-secondary">
                    {formatINR(b.amountPaise, { withDecimals: false })}
                  </td>
                  <td className="px-4 py-2.5">
                    <span
                      className={cn(
                        'inline-block rounded-full px-2 py-0.5 text-xs font-medium',
                        BOOKING_STATUS_PILL[b.status],
                      )}
                    >
                      {b.status.replace(/_/g, ' ')}
                    </span>
                  </td>
                  <td className="px-4 py-2.5">
                    <div className="flex items-center gap-1.5">
                      {(b.status === SlotBookingStatus.PENDING_VERIFICATION ||
                        b.status === SlotBookingStatus.PENDING_PAYMENT) && (
                        <>
                          <button
                            onClick={() => handleVerify(b)}
                            className="rounded-lg bg-green-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-green-700"
                            title="Verify payment"
                          >
                            <CheckCircle2 size={13} className="inline mr-0.5" /> Verify
                          </button>
                          <button
                            onClick={() => handleReject(b)}
                            className="rounded-lg bg-red-50 px-2.5 py-1 text-xs font-medium text-red-600 hover:bg-red-100"
                            title="Reject booking"
                          >
                            <XCircle size={13} className="inline mr-0.5" /> Reject
                          </button>
                        </>
                      )}
                      {b.status === SlotBookingStatus.REJECTED && b.rejectionReason && (
                        <span
                          className="max-w-[120px] truncate text-xs text-red-400"
                          title={b.rejectionReason}
                        >
                          {b.rejectionReason}
                        </span>
                      )}
                      {/* A carried-over quarterly booking is one record for all
                          three months — deleting it here would erase the months
                          before too. Manage it from the month it was booked in. */}
                      {canDelete && b.month === month && (
                        <button
                          onClick={() => handleDelete(b)}
                          className="rounded-lg p-1 text-gray-400 hover:bg-red-50 hover:text-red-500 transition"
                          title="Delete booking"
                        >
                          <Trash2 size={14} />
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// ─── Launch Check Tab ─────────────────────────────────────────────────────────

function CounterRow({
  label,
  health,
  sampleId,
  onFix,
  fixing,
}: {
  label: string;
  health: IdCounterHealth;
  sampleId: (n: number) => string;
  onFix: () => void;
  fixing: boolean;
}) {
  return (
    <div
      className={cn(
        'rounded-lg border p-3',
        health.willCollide ? 'border-red-200 bg-red-50' : 'border-gray-100 bg-gray-50/60',
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-semibold text-gray-600">{label}</p>
          <p className="mt-0.5 text-xs text-gray-500">
            Counter at <strong className="text-gray-700">{health.counter}</strong> · highest in use{' '}
            <strong className="text-gray-700">{health.maxInUse}</strong>
            {health.missing > 0 && <> · {health.missing} record(s) with no ID</>}
          </p>
          {health.willCollide && (
            <p className="mt-1 text-xs font-medium text-red-600">
              Next mint would be {sampleId(health.counter + 1)} — already taken.
            </p>
          )}
          {health.duplicates.length > 0 && (
            <p className="mt-1 text-xs text-red-600">
              Duplicated: {health.duplicates.slice(0, 6).join(', ')}
              {health.duplicates.length > 6 && ` +${health.duplicates.length - 6} more`}
            </p>
          )}
          {health.foreign.length > 0 && (
            <p className="mt-1 text-xs text-amber-600">
              Wrong prefix for this centre: {health.foreign.slice(0, 4).join(', ')}
              {health.foreign.length > 4 && ` +${health.foreign.length - 4} more`}
            </p>
          )}
        </div>
        {health.willCollide && (
          <button
            onClick={onFix}
            disabled={fixing}
            className="shrink-0 rounded-lg bg-red-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-50"
            title={`Advance the counter to ${health.maxInUse}`}
          >
            <Wrench size={12} className="mr-1 inline" />
            Set to {health.maxInUse}
          </button>
        )}
      </div>
    </div>
  );
}

function LaunchCheckTab({
  centres,
  profile,
}: {
  centres: CentreDocument[];
  profile: { id: string } | null;
}) {
  const [checks, setChecks] = useState<CentreLaunchCheck[]>([]);
  const [loading, setLoading] = useState(false);
  const [fixing, setFixing] = useState<string | null>(null);

  const run = useCallback(async () => {
    if (centres.length === 0) return;
    setLoading(true);
    try {
      const results = await Promise.all(centres.map((c) => checkCentreLaunchReadiness(c)));
      setChecks(results);
    } catch (err) {
      console.error(err);
      toast.error('Failed to run launch check');
    } finally {
      setLoading(false);
    }
  }, [centres]);

  useEffect(() => { run(); }, [run]);

  const handleFix = async (
    check: CentreLaunchCheck,
    field: 'lastStudentNo' | 'lastInvoiceNo',
    value: number,
  ) => {
    if (!profile) return;
    const what = field === 'lastStudentNo' ? 'student ID' : 'invoice';
    if (!confirm(
      `Advance ${check.centreName}'s ${what} counter to ${value}?\n\n` +
      `New ${what}s will continue from ${value + 1}. This only moves the counter forward — ` +
      `no existing record is changed.`,
    )) return;
    setFixing(`${check.centreId}_${field}`);
    try {
      await setCentreCounters(check.centreId, { [field]: value }, profile.id);
      toast.success(`${check.centreName}: ${what} counter set to ${value}`);
      await run();
    } catch (err) {
      console.error(err);
      toast.error('Failed to update counter');
    } finally {
      setFixing(null);
    }
  };

  const blocked = checks.filter((c) => c.blockers.length > 0);

  return (
    <div>
      <div className="mb-5 flex items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-brand-secondary">Launch Check</h1>
          <p className="mt-0.5 text-sm text-gray-500">
            Verify a centre is safe to take public payments before its /fees page goes live.
          </p>
        </div>
        <button onClick={run} disabled={loading} className="btn-secondary shrink-0" title="Re-run">
          <RefreshCw size={16} className={loading ? 'animate-spin' : ''} />
        </button>
      </div>

      {checks.length > 0 && (
        <div
          className={cn(
            'mb-5 flex items-center gap-3 rounded-xl border p-4',
            blocked.length === 0 ? 'border-green-100 bg-green-50' : 'border-red-100 bg-red-50',
          )}
        >
          {blocked.length === 0 ? (
            <ShieldCheck size={22} className="shrink-0 text-green-600" />
          ) : (
            <AlertTriangle size={22} className="shrink-0 text-red-600" />
          )}
          <p className={cn('text-sm font-medium', blocked.length === 0 ? 'text-green-800' : 'text-red-800')}>
            {blocked.length === 0
              ? `All ${checks.length} centre(s) clear — safe to go live.`
              : `${blocked.length} of ${checks.length} centre(s) need attention before going live.`}
          </p>
        </div>
      )}

      {loading && checks.length === 0 ? (
        <CardSkeleton count={3} />
      ) : (
        <div className="space-y-4">
          {checks.map((c) => (
            <div key={c.centreId} className="rounded-xl border border-gray-100 bg-white p-4 shadow-sm">
              <div className="mb-3 flex flex-wrap items-center gap-2">
                <h3 className="text-sm font-bold text-brand-secondary">{c.centreName}</h3>
                <span className="rounded-full bg-gray-100 px-2 py-0.5 font-mono text-[10px] font-semibold text-gray-600">
                  {c.centreCode ?? 'NO CODE'}
                </span>
                {!c.active && (
                  <span className="rounded-full bg-gray-200 px-2 py-0.5 text-[10px] font-semibold text-gray-600">
                    Inactive
                  </span>
                )}
                <span
                  className={cn(
                    'ml-auto rounded-full px-2 py-0.5 text-[10px] font-bold',
                    c.blockers.length === 0 ? 'bg-green-100 text-green-700' : 'bg-red-100 text-red-700',
                  )}
                >
                  {c.blockers.length === 0 ? 'READY' : `${c.blockers.length} ISSUE(S)`}
                </span>
              </div>

              <p className="mb-3 text-xs text-gray-400">
                {c.studentCount} student(s) · {c.paymentCount} payment(s) · {c.batchCount} batch(es)
              </p>

              <div className="space-y-2">
                <CounterRow
                  label="Student IDs"
                  health={c.students}
                  sampleId={(n) => `${c.centreCode}-${String(n).padStart(3, '0')}`}
                  fixing={fixing === `${c.centreId}_lastStudentNo`}
                  onFix={() => handleFix(c, 'lastStudentNo', c.students.maxInUse)}
                />
                <CounterRow
                  label="Invoice numbers"
                  health={c.invoices}
                  sampleId={(n) => `BBA-${c.centreCode}-${String(n).padStart(3, '0')}`}
                  fixing={fixing === `${c.centreId}_lastInvoiceNo`}
                  onFix={() => handleFix(c, 'lastInvoiceNo', c.invoices.maxInUse)}
                />
              </div>

              {c.blockers.length > 0 && (
                <ul className="mt-3 space-y-1 rounded-lg bg-red-50 p-3">
                  {c.blockers.map((b, i) => (
                    <li key={i} className="flex gap-2 text-xs text-red-700">
                      <AlertTriangle size={12} className="mt-0.5 shrink-0" />
                      {b}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ─── Main page ────────────────────────────────────────────────────────────────

export default function PaymentsPage() {
  const { profile } = useAuth();
  const [pageTab, setPageTab] = useState<PageTab>('payments');
  const [payments, setPayments] = useState<PaymentDocument[]>([]);
  const [centres, setCentres] = useState<CentreDocument[]>([]);
  const [batches, setBatches] = useState<BatchDocument[]>([]);
  const [students, setStudents] = useState<StudentDocument[]>([]);
  const [loading, setLoading] = useState(true);
  const [mode, setMode] = useState<Mode>('list');
  const [editTarget, setEditTarget] = useState<PaymentDocument | null>(null);
  const [busy, setBusy] = useState(false);
  const [showGenDialog, setShowGenDialog] = useState(false);
  const [genMonth, setGenMonth] = useState(() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  });
  const [genCentreId, setGenCentreId] = useState('');

  // Filters — month defaults to the current month so the page is always scoped
  // to "this month" instead of dumping every payment ever
  const [centreFilter, setCentreFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [monthFilter, setMonthFilter] = useState(() => currentMonth());
  const [search, setSearch] = useState('');

  // Close-month state — keyed by `${centreId}_${month}`, only meaningful when a
  // single centre is selected. We refetch when the centre+month combo changes.
  const [monthSummary, setMonthSummary] = useState<PaymentMonthlySummary | null>(null);
  const [closingMonth, setClosingMonth] = useState(false);

  useEffect(() => {
    if (!centreFilter || !monthFilter) {
      setMonthSummary(null);
      return;
    }
    let cancelled = false;
    getMonthlySummary(centreFilter, monthFilter)
      .then((s) => { if (!cancelled) setMonthSummary(s); })
      .catch(() => { if (!cancelled) setMonthSummary(null); });
    return () => { cancelled = true; };
  }, [centreFilter, monthFilter]);
  const [viewMode, setViewMode] = useState<ViewMode>('card');
  const [sortField, setSortField] = useState<SortField>('month');
  const [sortDir, setSortDir] = useState<SortDir>('desc');

  function handleSort(field: SortField) {
    if (sortField === field) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortField(field);
      setSortDir('desc');
    }
  }

  // Lookup maps
  const studentMap = useMemo(() => {
    const m = new Map<string, string>();
    students.forEach((s) => m.set(s.id, s.name));
    return m;
  }, [students]);

  const batchMap = useMemo(() => {
    const m = new Map<string, string>();
    batches.forEach((b) => m.set(b.id, b.name));
    return m;
  }, [batches]);

  const centreMap = useMemo(() => {
    const m = new Map<string, string>();
    centres.forEach((c) => m.set(c.id, c.name));
    return m;
  }, [centres]);

  /**
   * Every 3-month price a centre charges. Built from the batch plans AND from
   * monthly amounts actually paid there, so it still works for a centre whose
   * batch plans were never filled in.
   */
  const quarterlyPricesByCentre = useMemo(() => {
    const m = new Map<string, Set<number>>();
    const add = (centreId: string, monthlyPaise: number) => {
      if (!centreId || monthlyPaise <= 0) return;
      if (!m.has(centreId)) m.set(centreId, new Set());
      m.get(centreId)!.add(quarterlyAmountPaise(monthlyPaise));
    };
    batches.forEach((b) => (b.frequencyPlans ?? []).forEach((fp) => add(b.centreId, fp.monthlyFeePaise)));
    SLOT_PLANS.forEach((sp) => add(RUIA_SLOT_BOOKING_CENTRE_ID, sp.amountPaise));
    payments.forEach((p) => {
      if (paymentCoverage(p).months === 1 && p.status === 'PAID') add(p.centreId, p.totalAmountPaise);
    });
    return m;
  }, [batches, payments]);

  // A paid single-month payment, made since quarterly launched, whose amount
  // is exactly a 3-month price at its centre — almost certainly a quarterly
  // payment saved as monthly, which then only covers its first month.
  const looksQuarterly = useCallback((p: PaymentDocument) =>
    p.status === 'PAID' &&
    !p.cycleConfirmedMonthly &&
    paymentCoverage(p).months === 1 &&
    monthRank(p.month) >= monthRank(QUARTERLY_LAUNCH_MONTH) &&
    !!quarterlyPricesByCentre.get(p.centreId)?.has(p.totalAmountPaise),
  [quarterlyPricesByCentre]);

  const suspectCount = useMemo(() => payments.filter((p) => {
    if (centreFilter && p.centreId !== centreFilter) return false;
    return looksQuarterly(p);
  }).length, [payments, centreFilter, looksQuarterly]);

  const [onlySuspect, setOnlySuspect] = useState(false);

  // Filed under an earlier month but covering the one being viewed.
  const isCarryOver = useCallback(
    (p: PaymentDocument) => !onlySuspect && !!monthFilter && p.month !== monthFilter,
    [monthFilter, onlySuspect],
  );

  function handleExport() {
    // Carry-overs were collected in their own month — exporting them again
    // here would count the same money twice in any month-by-month total.
    const rows = filtered.filter((p) => !isCarryOver(p));
    if (rows.length === 0) {
      toast.info('Nothing to export.');
      return;
    }
    exportPaymentsCsv(rows, studentMap, batchMap, centreMap);
    toast.success(`Exported ${rows.length} payment records`);
  }

  // Filtered list
  const filtered = useMemo(() => {
    let result = payments;
    if (onlySuspect) result = result.filter(looksQuarterly);
    if (search) {
      const q = search.toLowerCase();
      result = result.filter((p) => {
        const sName = studentMap.get(p.studentId) ?? '';
        const bName = batchMap.get(p.batchId) ?? '';
        return sName.toLowerCase().includes(q) || bName.toLowerCase().includes(q) || (p.notes ?? '').toLowerCase().includes(q);
      });
    }
    if (centreFilter) result = result.filter((p) => p.centreId === centreFilter);
    if (statusFilter) result = result.filter((p) => p.status === statusFilter);
    if (monthFilter && !onlySuspect) {
      result = result.filter((p) =>
        p.month === monthFilter ||
        (p.status === 'PAID' && paymentCoversMonth(p, monthFilter)));
    }

    const dir = sortDir === 'asc' ? 1 : -1;
    result = [...result].sort((a, b) => {
      switch (sortField) {
        case 'month': return a.month.localeCompare(b.month) * dir;
        case 'status': return a.status.localeCompare(b.status) * dir;
        case 'total': return (a.totalAmountPaise - b.totalAmountPaise) * dir;
        case 'dueDate': return ((a.dueDate ?? '').localeCompare(b.dueDate ?? '')) * dir;
        case 'student': return ((studentMap.get(a.studentId) ?? '').localeCompare(studentMap.get(b.studentId) ?? '')) * dir;
        default: return 0;
      }
    });
    return result;
  }, [payments, search, studentMap, batchMap, centreFilter, statusFilter, monthFilter, sortField, sortDir, onlySuspect, looksQuarterly]);

  // Summary stats — money counts only in the month it was filed under.
  const ownMonth = filtered.filter((p) => !isCarryOver(p));
  const carryOverCount = filtered.length - ownMonth.length;
  const totalBilled = ownMonth.reduce((sum, p) => sum + p.totalAmountPaise, 0);
  const totalCollected = ownMonth.filter((p) => p.status === 'PAID').reduce((sum, p) => sum + p.totalAmountPaise, 0);
  const pendingCount = ownMonth.filter((p) => p.status === 'PENDING' || p.status === 'OVERDUE').length;

  const load = useCallback(async () => {
    try {
      setLoading(true);
      const [pData, cData, bData, sData] = await Promise.all([
        getAllPayments(),
        getAllCentres(),
        getAllBatches(),
        getAllStudents(),
      ]);
      setPayments(pData);
      setCentres(cData);
      setBatches(bData);
      setStudents(sData);
    } catch (err) {
      console.error(err);
      toast.error('Failed to load payments');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const handleCreate = async (values: PaymentFormValues) => {
    if (!profile) return;
    setBusy(true);
    try {
      await createPayment(values, profile.id);
      toast.success('Payment record created');
      setMode('list');
      await load();
    } catch (err) {
      console.error(err);
      toast.error('Failed to create payment');
    } finally {
      setBusy(false);
    }
  };

  const handleUpdate = async (values: PaymentFormValues) => {
    if (!profile || !editTarget) return;
    setBusy(true);
    try {
      await updatePayment(editTarget.id, values, profile.id);
      toast.success('Payment updated');
      setMode('list');
      setEditTarget(null);
      await load();
    } catch (err) {
      console.error(err);
      toast.error('Failed to update payment');
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (payment: PaymentDocument) => {
    if (!confirm('Delete this payment record? This cannot be undone.')) return;
    try {
      await deletePayment(payment.id);
      toast.success('Payment deleted');
      await load();
    } catch (err) {
      console.error(err);
      toast.error('Failed to delete payment');
    }
  };

  const handleMarkPaid = async (payment: PaymentDocument) => {
    if (!profile) return;
    const typed = prompt(
      'Payment method? Type one of: CASH, UPI, BANK_TRANSFER, CHEQUE',
      payment.method && payment.method !== 'NONE' ? payment.method : 'CASH',
    );
    if (!typed) return;
    const method = typed.trim().toUpperCase().replace(/[\s-]+/g, '_');
    if (!['CASH', 'UPI', 'BANK_TRANSFER', 'CHEQUE'].includes(method)) {
      toast.error(`"${typed}" is not a payment method. Use CASH, UPI, BANK_TRANSFER or CHEQUE.`);
      return;
    }
    try {
      await markPaymentPaid(payment.id, method as PaymentDocument['method'], null, profile.id);
      toast.success('Marked as paid');
      await load();
    } catch (err) {
      console.error(err);
      toast.error('Failed to mark as paid');
    }
  };

  // Deleting a payment is super-admin only in the database rules.
  const isSuperAdmin = profile?.role === 'SUPER_ADMIN';

  const handleConfirmMonthly = async (payment: PaymentDocument) => {
    if (!profile) return;
    if (!confirm(`Confirm ${studentMap.get(payment.studentId) ?? 'this'} payment of ${formatINR(payment.totalAmountPaise, { withDecimals: false })} is a MONTHLY fee? It will stop being flagged.`)) return;
    try {
      await confirmPaymentMonthly(payment.id, profile.id);
      setPayments((prev) => prev.map((p) => (p.id === payment.id ? { ...p, cycleConfirmedMonthly: true } : p)));
      toast.success('Marked as a monthly fee');
    } catch (err) {
      console.error(err);
      toast.error('Could not update the payment');
    }
  };

  const handleWaive = async (payment: PaymentDocument) => {
    if (!profile) return;
    if (!confirm('Waive this payment? The student will not be charged.')) return;
    try {
      await waivePayment(payment.id, profile.id, 'Waived by admin');
      toast.success('Payment waived');
      await load();
    } catch (err) {
      console.error(err);
      toast.error('Failed to waive payment');
    }
  };

  const handleEdit = (payment: PaymentDocument) => {
    setEditTarget(payment);
    setMode('edit');
  };

  const handleGenerateFees = async () => {
    if (!profile || !genMonth) return;
    setBusy(true);
    try {
      const res = await generateMonthlyFees(genMonth, profile.id, genCentreId || undefined);
      const parts = [`Generated ${res.created} fee${res.created !== 1 ? 's' : ''}`];
      if (res.skipped > 0) parts.push(`${res.skipped} already existed`);
      if (res.pausedSkipped > 0) parts.push(`${res.pausedSkipped} paused`);
      if (res.dormantSkipped > 0) parts.push(`${res.dormantSkipped} dormant/on-hold`);
      toast.success(parts.join(' · '));
      setShowGenDialog(false);
      await load();
    } catch (err) {
      console.error(err);
      toast.error('Failed to generate fees');
    } finally {
      setBusy(false);
    }
  };

  const handleCloseMonth = async () => {
    if (!profile || !centreFilter || !monthFilter) {
      toast.info('Pick a single centre and month before closing.');
      return;
    }
    if (!confirm(
      `Close ${fmtMonthLong(monthFilter)} for ${centreMap.get(centreFilter) ?? 'this centre'}? ` +
      `This snapshots the totals and marks the month read-only. You can reopen it later if needed.`,
    )) return;
    setClosingMonth(true);
    try {
      const s = await closeMonth(centreFilter, monthFilter, profile.id);
      setMonthSummary(s);
      toast.success(`${fmtMonthLong(monthFilter)} closed`);
    } catch (err) {
      console.error(err);
      toast.error('Failed to close month');
    } finally {
      setClosingMonth(false);
    }
  };

  const handleReopenMonth = async () => {
    if (!profile || !centreFilter || !monthFilter) return;
    if (!confirm(`Reopen ${fmtMonthLong(monthFilter)}? Mutation actions will be re-enabled.`)) return;
    setClosingMonth(true);
    try {
      await reopenMonth(centreFilter, monthFilter, profile.id);
      setMonthSummary((s) => (s ? { ...s, closedAt: null, closedBy: null } : null));
      toast.success(`${fmtMonthLong(monthFilter)} reopened`);
    } catch (err) {
      console.error(err);
      toast.error('Failed to reopen month');
    } finally {
      setClosingMonth(false);
    }
  };

  const monthIsClosed = !!monthSummary?.closedAt;

  function paymentToFormValues(p: PaymentDocument): Partial<PaymentFormValues> {
    return {
      studentId: p.studentId,
      batchId: p.batchId,
      centreId: p.centreId,
      month: p.month,
      baseAmountRupees: paiseToRupees(p.baseAmountPaise),
      gstRatePercent: p.gstRatePercentSnapshot,
      method: p.method,
      status: p.status,
      dueDate: p.dueDate ?? '',
      notes: p.notes ?? '',
    };
  }

  // ── Create / Edit ──

  if (mode === 'create') {
    return (
      <div className="mx-auto max-w-2xl">
        <h1 className="mb-6 text-xl font-bold text-brand-secondary">Record Payment</h1>
        <div className="card">
          <PaymentForm
            centres={centres}
            batches={batches}
            students={students}
            onSubmit={handleCreate}
            onCancel={() => setMode('list')}
            busy={busy}
          />
        </div>
      </div>
    );
  }

  if (mode === 'edit' && editTarget) {
    return (
      <div className="mx-auto max-w-2xl">
        <h1 className="mb-6 text-xl font-bold text-brand-secondary">Edit Payment</h1>
        <div className="card">
          <PaymentForm
            centres={centres}
            batches={batches}
            students={students}
            initialValues={paymentToFormValues(editTarget)}
            onSubmit={handleUpdate}
            onCancel={() => { setMode('list'); setEditTarget(null); }}
            busy={busy}
          />
        </div>
      </div>
    );
  }

  // ── List view ──

  return (
    <div>
      {/* Tab bar */}
      <div className="mb-5 flex gap-1 rounded-lg bg-gray-100 p-1">
        <button
          type="button"
          onClick={() => setPageTab('payments')}
          className={cn(
            'flex-1 rounded-md py-2 text-sm font-medium transition-colors',
            pageTab === 'payments' ? 'bg-white text-brand-secondary shadow-sm' : 'text-gray-500 hover:text-gray-700',
          )}
        >
          <IndianRupee size={14} className="inline mr-1" />
          Payments
        </button>
        <button
          type="button"
          onClick={() => setPageTab('slotBookings')}
          className={cn(
            'flex-1 rounded-md py-2 text-sm font-medium transition-colors',
            pageTab === 'slotBookings' ? 'bg-white text-brand-secondary shadow-sm' : 'text-gray-500 hover:text-gray-700',
          )}
        >
          <Ticket size={14} className="inline mr-1" />
          Slot Bookings
        </button>
        <button
          type="button"
          onClick={() => setPageTab('renewals')}
          className={cn(
            'flex-1 rounded-md py-2 text-sm font-medium transition-colors',
            pageTab === 'renewals' ? 'bg-white text-brand-secondary shadow-sm' : 'text-gray-500 hover:text-gray-700',
          )}
        >
          <CalendarDays size={14} className="inline mr-1" />
          Renewals
        </button>
        <button
          type="button"
          onClick={() => setPageTab('pendingFees')}
          className={cn(
            'flex-1 rounded-md py-2 text-sm font-medium transition-colors',
            pageTab === 'pendingFees' ? 'bg-white text-brand-secondary shadow-sm' : 'text-gray-500 hover:text-gray-700',
          )}
        >
          <AlertTriangle size={14} className="inline mr-1" />
          Pending Fees
        </button>
        <button
          type="button"
          onClick={() => setPageTab('launchCheck')}
          className={cn(
            'flex-1 rounded-md py-2 text-sm font-medium transition-colors',
            pageTab === 'launchCheck' ? 'bg-white text-brand-secondary shadow-sm' : 'text-gray-500 hover:text-gray-700',
          )}
        >
          <ShieldCheck size={14} className="inline mr-1" />
          Launch Check
        </button>
        {isSuperAdmin && (
          <button
            type="button"
            onClick={() => setPageTab('credits')}
            className={cn(
              'flex-1 rounded-md py-2 text-sm font-medium transition-colors',
              pageTab === 'credits' ? 'bg-white text-brand-secondary shadow-sm' : 'text-gray-500 hover:text-gray-700',
            )}
          >
            <RotateCcw size={14} className="inline mr-1" />
            Credits
          </button>
        )}
      </div>

      {pageTab === 'credits' && isSuperAdmin ? (
        <FeeCreditPanel />
      ) : pageTab === 'pendingFees' ? (
        <PendingFeesTab month={monthFilter || currentMonth()} />
      ) : pageTab === 'renewals' ? (
        <RenewalsTab
          payments={payments}
          centres={centres}
          students={students}
          currentMonth={monthFilter || currentMonth()}
        />
      ) : pageTab === 'launchCheck' ? (
        <LaunchCheckTab centres={centres} profile={profile} />
      ) : pageTab === 'slotBookings' ? (
        <SlotBookingsTab centres={centres} profile={profile} />
      ) : (
      <>
      {profile && <CashAndUpiPanel studentNames={studentMap} userId={profile.id} />}

      {/* Header */}
      <div className="mb-6 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-xl font-bold text-brand-secondary">Payments</h1>
          <p className="text-sm text-gray-500">
            {ownMonth.length} record{ownMonth.length !== 1 ? 's' : ''}
            {carryOverCount > 0 && ` + ${carryOverCount} quarterly carried over`}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {/* View toggle */}
          <div className="flex rounded-lg border border-gray-200 bg-white">
            {VIEW_OPTIONS.map((v) => {
              const Icon = v.icon;
              return (
                <button
                  key={v.id}
                  onClick={() => setViewMode(v.id)}
                  title={v.label}
                  className={cn(
                    'flex items-center gap-1 px-3 py-1.5 text-xs font-medium transition',
                    viewMode === v.id ? 'bg-brand-primary text-white' : 'text-gray-500 hover:bg-gray-50',
                    v.id === 'card' && 'rounded-l-lg',
                    v.id === 'detail' && 'rounded-r-lg',
                  )}
                >
                  <Icon size={14} />
                  <span className="hidden sm:inline">{v.label}</span>
                </button>
              );
            })}
          </div>
          <button onClick={handleExport} className="btn-secondary" title="Export visible rows to CSV">
            <Download size={16} /> <span className="hidden sm:inline">Export CSV</span>
          </button>
          <button
            onClick={() => {
              if (monthFilter) setGenMonth(monthFilter);
              if (centreFilter) setGenCentreId(centreFilter);
              setShowGenDialog(true);
            }}
            className="btn-secondary"
            title="Bulk-create monthly fee records"
            disabled={monthIsClosed}
          >
            <RefreshCw size={16} /> <span className="hidden sm:inline">Generate Fees</span>
          </button>
          <button
            onClick={() => setMode('create')}
            className="btn-primary"
            disabled={monthIsClosed}
          >
            <Plus size={16} /> Record Payment
          </button>
        </div>
      </div>

      {/* Month navigator — primary segregation control */}
      <div className="mb-5 flex flex-col gap-3 rounded-xl border border-gray-100 bg-white p-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-2">
          <button
            onClick={() => setMonthFilter((m) => shiftMonth(m || currentMonth(), -1))}
            className="rounded-lg border border-gray-200 p-1.5 text-gray-500 hover:bg-gray-50"
            aria-label="Previous month"
          >
            <ChevronLeft size={16} />
          </button>
          <input
            type="month"
            value={monthFilter}
            onChange={(e) => setMonthFilter(e.target.value)}
            className="input w-auto py-1.5 text-sm font-semibold"
          />
          <button
            onClick={() => setMonthFilter((m) => shiftMonth(m || currentMonth(), 1))}
            className="rounded-lg border border-gray-200 p-1.5 text-gray-500 hover:bg-gray-50"
            aria-label="Next month"
          >
            <ChevronRight size={16} />
          </button>
          <button
            onClick={() => setMonthFilter(currentMonth())}
            className={cn(
              'rounded-lg px-2.5 py-1 text-xs font-medium transition',
              monthFilter === currentMonth()
                ? 'bg-brand-primary/10 text-brand-primary'
                : 'text-gray-500 hover:bg-gray-50',
            )}
          >
            This Month
          </button>
          {monthFilter && (
            <span className="ml-2 text-sm font-semibold text-brand-secondary">
              {fmtMonthLong(monthFilter)}
            </span>
          )}
          {monthIsClosed && (
            <span className="flex items-center gap-1 rounded-full bg-gray-100 px-2 py-0.5 text-xs font-semibold text-gray-600">
              <Lock size={10} /> Closed {monthSummary?.closedAt && `· ${new Date(monthSummary.closedAt).toLocaleDateString('en-IN')}`}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {!centreFilter && (
            <span className="text-xs text-gray-400">
              Pick a centre to close / reopen the month
            </span>
          )}
          {centreFilter && !monthIsClosed && (
            <button
              onClick={handleCloseMonth}
              disabled={closingMonth}
              className="flex items-center gap-1.5 rounded-lg bg-gray-800 px-3 py-1.5 text-xs font-semibold text-white hover:bg-gray-900 disabled:opacity-50"
              title="Snapshot totals and lock this month"
            >
              <Archive size={12} /> Close Month
            </button>
          )}
          {centreFilter && monthIsClosed && (
            <button
              onClick={handleReopenMonth}
              disabled={closingMonth}
              className="flex items-center gap-1.5 rounded-lg border border-gray-200 bg-white px-3 py-1.5 text-xs font-semibold text-gray-600 hover:bg-gray-50 disabled:opacity-50"
              title="Unlock this month for edits"
            >
              <Unlock size={12} /> Reopen Month
            </button>
          )}
        </div>
      </div>

      {/* Summary cards — scoped to selected month + filters */}
      <div className="mb-5 grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="card flex items-center gap-3">
          <div className="rounded-lg bg-green-50 p-2"><IndianRupee size={18} className="text-green-600" /></div>
          <div>
            <p className="text-xs text-gray-500">Collected {monthFilter ? `in ${fmtMonth(monthFilter)}` : ''}</p>
            <p className="text-lg font-bold text-brand-secondary">{formatINR(totalCollected, { withDecimals: false })}</p>
          </div>
        </div>
        <div className="card flex items-center gap-3">
          <div className="rounded-lg bg-blue-50 p-2"><IndianRupee size={18} className="text-blue-600" /></div>
          <div>
            <p className="text-xs text-gray-500">Total Billed</p>
            <p className="text-lg font-bold text-brand-secondary">{formatINR(totalBilled, { withDecimals: false })}</p>
          </div>
        </div>
        <div className="card flex items-center gap-3">
          <div className="rounded-lg bg-yellow-50 p-2"><IndianRupee size={18} className="text-yellow-600" /></div>
          <div>
            <p className="text-xs text-gray-500">Pending / Overdue</p>
            <p className="text-lg font-bold text-brand-secondary">{pendingCount}</p>
          </div>
        </div>
      </div>

      {/* Filters */}
      <div className="mb-5 flex flex-col gap-3 sm:flex-row sm:items-center">
        <div className="relative flex-1">
          <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
          <input
            type="text"
            placeholder="Search by student, batch, or notes…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="input pl-9"
          />
        </div>
        <select value={centreFilter} onChange={(e) => setCentreFilter(e.target.value)} className="input w-auto py-2 text-sm">
          <option value="">All Centres</option>
          {centres.map((c) => (
            <option key={c.id} value={c.id}>{c.name}</option>
          ))}
        </select>
        <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} className="input w-auto py-2 text-sm">
          <option value="">All Statuses</option>
          <option value="PENDING">Pending</option>
          <option value="PAID">Paid</option>
          <option value="OVERDUE">Overdue</option>
          <option value="WAIVED">Waived</option>
          <option value="REFUNDED">Refunded</option>
        </select>
        <button
          onClick={() => setMonthFilter('')}
          className={cn(
            'rounded-lg border px-3 py-2 text-xs font-medium transition',
            monthFilter
              ? 'border-gray-200 bg-white text-gray-600 hover:bg-gray-50'
              : 'border-brand-primary bg-brand-primary/5 text-brand-primary',
          )}
          title={monthFilter ? 'Clear month filter — show all months' : 'Showing all months'}
        >
          {monthFilter ? 'Show all months' : 'All months'}
        </button>
      </div>

      {(suspectCount > 0 || onlySuspect) && (
        <div className="mb-5 flex flex-col gap-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800 sm:flex-row sm:items-center sm:justify-between">
          <p className="flex items-start gap-2">
            <AlertTriangle size={16} className="mt-0.5 shrink-0" />
            <span>
              <strong>{suspectCount}</strong> paid {suspectCount === 1 ? 'payment matches' : 'payments match'} a 3-month price
              but {suspectCount === 1 ? 'was' : 'were'} saved as monthly, so {suspectCount === 1 ? 'it covers' : 'they cover'} only one month.
            </span>
          </p>
          <button
            type="button"
            onClick={() => setOnlySuspect((v) => !v)}
            className="shrink-0 rounded-lg border border-amber-300 bg-white px-3 py-1.5 text-xs font-semibold text-amber-800 hover:bg-amber-100"
          >
            {onlySuspect ? 'Back to month view' : 'Show them'}
          </button>
        </div>
      )}

      {/* Content */}
      {loading ? (
        <CardSkeleton count={6} />
      ) : filtered.length === 0 ? (
        <EmptyState
          icon={<IndianRupee size={48} />}
          title="No payment records"
          description="Create fee entries for students to start tracking payments."
          action={
            <button onClick={() => setMode('create')} className="btn-primary">
              <Plus size={16} /> Record your first payment
            </button>
          }
        />
      ) : (
        <>
          {/* ── Card view ── */}
          {viewMode === 'card' && (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {filtered.map((p) => {
                const carry = isCarryOver(p);
                return (
                  <PaymentCard
                    key={p.id}
                    payment={p}
                    studentName={studentMap.get(p.studentId)}
                    batchName={batchMap.get(p.batchId)}
                    tag={<CycleTag payment={p} suspect={looksQuarterly(p)} onConfirmMonthly={handleConfirmMonthly} />}
                    onEdit={carry ? undefined : handleEdit}
                    onDelete={carry || !isSuperAdmin ? undefined : handleDelete}
                    onMarkPaid={carry ? undefined : handleMarkPaid}
                    onWaive={carry ? undefined : handleWaive}
                  />
                );
              })}
            </div>
          )}

          {/* ── Table view ── */}
          {viewMode === 'table' && (
            <div className="overflow-x-auto rounded-xl border border-gray-100 bg-white shadow-sm">
              <table className="w-full text-sm">
                <thead className="border-b bg-gray-50 text-left">
                  <tr>
                    <th className="px-4 py-3">
                      <SortButton field="student" label="Student" current={sortField} dir={sortDir} onSort={handleSort} />
                    </th>
                    <th className="px-4 py-3 hidden md:table-cell">
                      <span className="text-xs font-semibold uppercase tracking-wide text-gray-500">Batch</span>
                    </th>
                    <th className="px-4 py-3">
                      <SortButton field="month" label="Month" current={sortField} dir={sortDir} onSort={handleSort} />
                    </th>
                    <th className="px-4 py-3 text-right">
                      <SortButton field="total" label="Total" current={sortField} dir={sortDir} onSort={handleSort} />
                    </th>
                    <th className="px-4 py-3">
                      <SortButton field="dueDate" label="Due" current={sortField} dir={sortDir} onSort={handleSort} />
                    </th>
                    <th className="px-4 py-3">
                      <SortButton field="status" label="Status" current={sortField} dir={sortDir} onSort={handleSort} />
                    </th>
                    <th className="px-4 py-3 hidden lg:table-cell">
                      <span className="text-xs font-semibold uppercase tracking-wide text-gray-500">Method</span>
                    </th>
                    <th className="px-4 py-3" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-50">
                  {filtered.map((p) => (
                    <tr key={p.id} className="hover:bg-gray-50 transition">
                      <td className="px-4 py-2.5 font-medium text-brand-secondary max-w-[200px]">
                        <span className="block truncate">{studentMap.get(p.studentId) ?? p.studentId}</span>
                        <CycleTag payment={p} suspect={looksQuarterly(p)} onConfirmMonthly={handleConfirmMonthly} />
                      </td>
                      <td className="px-4 py-2.5 text-gray-500 max-w-[120px] truncate hidden md:table-cell">
                        {batchMap.get(p.batchId) ?? p.batchId}
                      </td>
                      <td className="px-4 py-2.5 text-gray-600 whitespace-nowrap">{fmtMonth(p.month)}</td>
                      <td className="px-4 py-2.5 text-right font-semibold text-brand-secondary whitespace-nowrap">
                        {formatINR(p.totalAmountPaise, { withDecimals: false })}
                      </td>
                      <td className="px-4 py-2.5 text-gray-500 whitespace-nowrap">{fmtDate(p.dueDate)}</td>
                      <td className="px-4 py-2.5">
                        <span className={cn('inline-block rounded-full px-2 py-0.5 text-xs font-medium', STATUS_PILL[p.status])}>
                          {p.status}
                        </span>
                      </td>
                      <td className="px-4 py-2.5 text-gray-400 hidden lg:table-cell">
                        {p.method === 'NONE' ? '—' : p.method.replace('_', ' ')}
                      </td>
                      <td className="px-4 py-2.5">
                        {!isCarryOver(p) && (p.status === 'PENDING' || p.status === 'OVERDUE') && (
                          <button
                            onClick={() => handleMarkPaid(p)}
                            className="rounded-lg bg-green-50 px-2.5 py-1 text-xs font-medium text-green-700 hover:bg-green-100 whitespace-nowrap"
                          >
                            Mark Paid
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* ── Detail view (expandable rows) ── */}
          {viewMode === 'detail' && (
            <div className="rounded-xl border border-gray-100 bg-white shadow-sm overflow-hidden divide-y divide-gray-50">
              {filtered.map((p) => (
                <DetailRow
                  key={p.id}
                  payment={p}
                  studentName={studentMap.get(p.studentId) ?? p.studentId}
                  batchName={batchMap.get(p.batchId) ?? p.batchId}
                  centreName={centreMap.get(p.centreId) ?? p.centreId}
                  tag={<CycleTag payment={p} suspect={looksQuarterly(p)} onConfirmMonthly={handleConfirmMonthly} />}
                  carryOver={isCarryOver(p)}
                  onMarkPaid={() => handleMarkPaid(p)}
                  onWaive={() => handleWaive(p)}
                  onEdit={() => handleEdit(p)}
                />
              ))}
            </div>
          )}

          <p className="mt-2 text-right text-xs text-gray-400">
            Showing {filtered.length} of {payments.length}
          </p>
        </>
      )}

      {/* Generate Monthly Fees dialog */}
      {showGenDialog && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="w-full max-w-sm rounded-lg bg-white shadow-xl">
            <div className="border-b border-gray-100 p-4">
              <h2 className="text-base font-semibold text-brand-secondary">Generate Monthly Fees</h2>
              <p className="mt-0.5 text-xs text-gray-400">
                Creates a PENDING fee record for every active enrollment. Existing records for the same student+batch+month are skipped.
              </p>
            </div>
            <div className="space-y-4 p-4">
              <div>
                <label className="label">Month</label>
                <input
                  type="month"
                  value={genMonth}
                  onChange={(e) => setGenMonth(e.target.value)}
                  className="input"
                  disabled={busy}
                />
              </div>
              <div>
                <label className="label">Centre (optional — leave blank for all)</label>
                <select
                  value={genCentreId}
                  onChange={(e) => setGenCentreId(e.target.value)}
                  className="input"
                  disabled={busy}
                >
                  <option value="">All Centres</option>
                  {centres.map((c) => (
                    <option key={c.id} value={c.id}>{c.name}</option>
                  ))}
                </select>
              </div>
            </div>
            <div className="flex justify-end gap-2 border-t border-gray-100 p-4">
              <button onClick={() => setShowGenDialog(false)} className="btn-secondary" disabled={busy}>Cancel</button>
              <button onClick={handleGenerateFees} className="btn-primary" disabled={busy || !genMonth}>
                {busy ? 'Generating…' : 'Generate'}
              </button>
            </div>
          </div>
        </div>
      )}
      </>
      )}
    </div>
  );
}
