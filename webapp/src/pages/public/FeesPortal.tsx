import { useState, useMemo, useEffect, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery, keepPreviousData } from '@tanstack/react-query';
import {
  ChevronRight,
  ChevronLeft,
  Search,
  UserPlus,
  User,
  Users,
  BadgeIndianRupee,
  Loader2,
  CheckCircle2,
  AlertCircle,
  Check,
  Upload,
  Building2,
  Calendar,
  Receipt,
  Clock,
  Pencil,
  Banknote,
  X,
  RotateCcw,
} from 'lucide-react';
import { cn } from '@/lib/cn';
import {
  formatINR, COMPANY, SLOT_PLANS, TUE_THU_SLOT, isTueThuSlot,
  RUIA_HALF_PRICE_MONTHS, slotPlanPricePaise,
  isBookingWindowOpen, getSlotPlanDays,
  BillingCycle, QUARTERLY_LAUNCH_MONTH, CYCLE_MONTHS,
  cycleAmountPaise, cycleSavingPaise, formatCoverage, monthRank, coveredMonths,
  activeFeeNotices, istNow, hasRealPhone, isFeeExemptCentre,
  slotDayCounts, fullDaysFor, DAY_SHORT,
  FEE_LINK_PARAM, isFeeLinkToken, suggestFeeMonth, upiPayUrl as buildUpiPayUrl,
  type SlotPlanType, type SlotBookingDocument,
} from '@bba/shared';
import { ref, uploadBytes, getDownloadURL } from 'firebase/storage';
import { uploadObjectPath } from '../../lib/uploadPath';
import { storage } from '@/lib/firebase';
import { UpiPayPanel, type PayPhase } from '@/components/fees/UpiPayPanel';
import { fetchFeeLink, type FeeLinkView } from '@/services/feePayService';
import { loadRecentPayers, rememberPayer, forgetPayer, type RecentPayer } from '@/lib/feeRecents';
import {
  fetchActiveCentres,
  searchStudentsByCentre,
  registerStudent,
  submitFeePayment,
  type CentreOption,
  type StudentSearchResult,
  type FeeSubmissionResult,
  type ExistingPlayer,
} from '@/services/publicFeesService';
import {
  subscribeToBookings,
  subscribeToConfig,
  createBooking,
  precheckBooking,
} from '@/services/slotBookingService';

// ── Constants ───────────────────────────────────────────────────────────────

const RUIA_CENTRE_CODE = 'RUI';
const RUIA_BOOKING_CENTRE_ID = 'ruia-college';
/** Indexed by JS day number (0=Sun … 6=Sat) — matches getSlotPlanDays(). */
const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

interface CentreFeeConfig { centreCode: string; upiId: string }
const CENTRE_FEE_CONFIG: Record<string, CentreFeeConfig> = {
  DAD: { centreCode: 'DAD', upiId: '85287401@ubin' },
  RBI: { centreCode: 'RBI', upiId: '85287401@ubin' },
  RUI: { centreCode: 'RUI', upiId: '85287401@ubin' },
  BAN: { centreCode: 'BAN', upiId: '85287401@ubin' },
};

// ── Helpers ─────────────────────────────────────────────────────────────────

function getDefaultMonth(): string {
  const d = new Date();
  const target = d.getDate() >= 25
    ? new Date(d.getFullYear(), d.getMonth() + 1, 1)
    : new Date(d.getFullYear(), d.getMonth(), 1);
  return `${target.getFullYear()}-${String(target.getMonth() + 1).padStart(2, '0')}`;
}

function formatMonth(m: string): string {
  const [y, mo] = m.split('-');
  return new Date(Number(y), Number(mo) - 1).toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
}

/**
 * Rewrite raw YYYY-MM codes coming back from the server into readable months —
 * the duplicate-payment 409 embeds one, and "2026-08" in an error a parent
 * reads mid-payment is needlessly cryptic.
 */
function humanizeError(msg: string): string {
  return msg.replace(/\b(\d{4})-(0[1-9]|1[0-2])\b/g, (whole, y, mo) => {
    const d = new Date(Number(y), Number(mo) - 1);
    return isNaN(d.getTime())
      ? whole
      : d.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
  });
}

function getMonthOptions(include?: string): string[] {
  const now = new Date();
  const list = Array.from({ length: 4 }, (_, i) => {
    const d = new Date(now.getFullYear(), now.getMonth() + i - 1, 1);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  });
  // A personal link can suggest a month past this window (someone paid well
  // ahead) — it must still be selectable, or the dropdown would silently show
  // a different month from the one being paid.
  if (include && !list.includes(include)) list.push(include);
  return list.sort();
}

function formatTimeSlot(slot: string): string {
  if (isTueThuSlot(slot)) return '6 – 7 AM · Tue/Thu';
  return slot.split('-').map((t) => {
    const [h, m] = t.split(':').map(Number);
    const ampm = h < 12 ? 'AM' : 'PM';
    const h12 = h === 0 ? 12 : h > 12 ? h - 12 : h;
    return m === 0 ? `${h12} ${ampm}` : `${h12}:${m.toString().padStart(2, '0')} ${ampm}`;
  }).join(' – ');
}

function isSaturdaySlot(slot: string) { return slot === '07:00-09:00'; }

/**
 * Downscale + re-encode a screenshot to a small JPEG before upload so the
 * upload is fast on mobile data. Falls back to the original file on any failure
 * or if compression doesn't actually shrink it.
 */
async function compressImage(file: File, maxDim = 1280, quality = 0.7): Promise<Blob> {
  try {
    const dataUrl: string = await new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result as string);
      r.onerror = reject;
      r.readAsDataURL(file);
    });
    const img: HTMLImageElement = await new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = reject;
      i.src = dataUrl;
    });
    const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.width * scale);
    canvas.height = Math.round(img.height * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) return file;
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob: Blob | null = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
    return blob && blob.size < file.size ? blob : file;
  } catch {
    return file;
  }
}

// ── Types ───────────────────────────────────────────────────────────────────

type Step = 'centre' | 'lookup' | 'form' | 'slot' | 'payment' | 'success';

// ── Wizard state persistence ─────────────────────────────────────────────────
// Survives the round-trip to a UPI app (which can reload / evict this page on
// return). Scoped to the browser-tab session so a fresh visit always starts clean.
const PERSIST_KEY = 'bba_fees_wizard_v1';
function loadPersistedState(): Record<string, any> {
  try {
    const raw = sessionStorage.getItem(PERSIST_KEY);
    if (!raw) return {};
    const data = JSON.parse(raw);
    // Never resume into the terminal success screen (its `result` isn't persisted).
    if (!data || data.step === 'success') return {};
    return data;
  } catch { return {}; }
}

// ── Main component ─────────────────────────────────────────────────────────

export default function FeesPortal() {
  const [persisted] = useState(loadPersistedState);
  const [step, setStep] = useState<Step>(persisted.step ?? 'centre');

  // Centre
  const { data: centres = [], isLoading: centresLoading } = useQuery({
    queryKey: ['activeCentres'],
    queryFn: fetchActiveCentres,
  });
  const [selectedCentre, setSelectedCentre] = useState<CentreOption | null>(persisted.selectedCentre ?? null);
  const isRuia = selectedCentre?.centreCode === RUIA_CENTRE_CODE;

  // ?centre=<code> lets a link point straight at one centre's form — used by
  // the legacy /book/<slug> redirect. Applied once per page load so it can't
  // fight the Back button or trap someone who resets to pick another centre.
  const [searchParams] = useSearchParams();
  const centreParam = searchParams.get('centre');
  const centreParamApplied = useRef(false);
  useEffect(() => {
    if (centreParamApplied.current || !centreParam || centres.length === 0) return;
    if (selectedCentre) { centreParamApplied.current = true; return; } // resumed session wins
    const match = centres.find(
      (c) => c.centreCode && c.centreCode.toUpperCase() === centreParam.toUpperCase(),
    );
    centreParamApplied.current = true;
    if (match) {
      setSelectedCentre(match);
      setStep((s) => (s === 'centre' ? 'lookup' : s));
    }
  }, [centreParam, centres, selectedCentre]);

  // Lookup / autocomplete
  const [nameQuery, setNameQuery] = useState('');
  const [selectedStudent, setSelectedStudent] = useState<StudentSearchResult | null>(persisted.selectedStudent ?? null);
  // The server filters names and returns at most 8, so the page never holds a
  // centre's whole roster. Wait for a short pause in typing before asking.
  const [debouncedName, setDebouncedName] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setDebouncedName(nameQuery.trim()), 250);
    return () => clearTimeout(t);
  }, [nameQuery]);
  const studentsQuery = useQuery({
    queryKey: ['centreStudents', selectedCentre?.centreCode, debouncedName.toLowerCase()],
    queryFn: () => searchStudentsByCentre(selectedCentre!.centreCode!, debouncedName),
    enabled: !!selectedCentre?.centreCode && debouncedName.length >= 2,
    placeholderData: keepPreviousData,
  });
  // The centre's plan prices, for a newly registered student with no batch yet.
  const centrePlansQuery = useQuery({
    queryKey: ['centrePlans', selectedCentre?.centreCode],
    queryFn: () => searchStudentsByCentre(selectedCentre!.centreCode!, ''),
    enabled: !!selectedCentre?.centreCode,
    staleTime: 5 * 60 * 1000,
  });
  const searchSettled = debouncedName === nameQuery.trim() && !studentsQuery.isFetching;
  const filteredStudents = useMemo(
    () => (nameQuery.trim().length < 2 ? [] : studentsQuery.data?.students ?? []),
    [nameQuery, studentsQuery.data],
  );


  // Inline register form
  const [showRegister, setShowRegister] = useState(false);
  const [regName, setRegName] = useState('');
  const [regPhone, setRegPhone] = useState('');
  const [regEmail, setRegEmail] = useState('');
  const [registering, setRegistering] = useState(false);
  const [registerError, setRegisterError] = useState('');
  // Players already registered on the entered phone (siblings) — shown so the
  // parent can pick themselves instead of creating a duplicate.
  const [existingPlayers, setExistingPlayers] = useState<ExistingPlayer[]>([]);

  // Form — plan selection
  const [month, setMonth] = useState(persisted.month ?? getDefaultMonth());
  const [payerEmail, setPayerEmail] = useState(persisted.payerEmail ?? '');
  const [payerPhone, setPayerPhone] = useState<string>(persisted.payerPhone ?? '');
  const [selectedPlanType, setSelectedPlanType] = useState<string | null>(persisted.selectedPlanType ?? null); // Ruia
  const [selectedFreqDays, setSelectedFreqDays] = useState<number | null>(persisted.selectedFreqDays ?? null); // other centres
  const [manualAmount, setManualAmount] = useState(persisted.manualAmount ?? '');
  const [useManualAmount, setUseManualAmount] = useState(persisted.useManualAmount ?? false);
  const [method, setMethod] = useState<'UPI' | 'CASH' | 'BANK_TRANSFER'>(persisted.method ?? 'UPI');
  const [selectedCoach, setSelectedCoach] = useState<string>(persisted.selectedCoach ?? ''); // cash → coach who received it
  const [billingCycle, setBillingCycle] = useState<BillingCycle>(persisted.billingCycle ?? 'MONTHLY');

  // Personal fee link (/fees?k=…) or a "Pay again" shortcut from this phone.
  const [linkToken, setLinkToken] = useState<string | null>(persisted.linkToken ?? null);
  const [linkLoading, setLinkLoading] = useState(false);
  const [linkError, setLinkError] = useState('');
  /** "pr***@gmail.com" — the receipt goes there, so no email field is needed. */
  const [maskedEmail, setMaskedEmail] = useState<string | null>(persisted.maskedEmail ?? null);
  /** Set when the student is already paid for the current fee month. */
  const [paidUpThrough, setPaidUpThrough] = useState<string | null>(persisted.paidUpThrough ?? null);
  const [recentPayers, setRecentPayers] = useState<RecentPayer[]>(loadRecentPayers);

  // One-screen UPI payment (see UpiPayPanel).
  const [payPhase, setPayPhase] = useState<PayPhase>(persisted.payPhase ?? 'choose');
  const [intentId, setIntentId] = useState<string | null>(persisted.intentId ?? null);

  // Slot step (Ruia only)
  const [selectedTimeSlot, setSelectedTimeSlot] = useState<string | null>(persisted.selectedTimeSlot ?? null);
  const [slotPhone, setSlotPhone] = useState(persisted.slotPhone ?? '');
  const [slotError, setSlotError] = useState('');
  const [slotBookings, setSlotBookings] = useState<SlotBookingDocument[]>([]);
  const [slotConfig, setSlotConfig] = useState({
    weekdayCapacity: 9, saturdayCapacity: 15,
    isOpen: true, openAt: null as string | null,
    openAtByMonth: null as Record<string, string> | null,
    closedSlots: [] as string[],
  });
  // Which weekdays the participant will attend — only asked when the plan
  // leaves a choice (2-day, 4-day); derived silently otherwise.
  const [selectedDays, setSelectedDays] = useState<number[]>(persisted.selectedDays ?? []);
  // Ticks every 15s so a page left open before the booking window opens
  // unlocks on its own, without the visitor needing to reload.
  const [now, setNow] = useState(() => new Date());

  // Payment
  const [screenshotFile, setScreenshotFile] = useState<File | null>(null);
  const [screenshotPreview, setScreenshotPreview] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');

  // Success
  const [result, setResult] = useState<FeeSubmissionResult | null>(null);
  /** Ruia: a seat booked for a month already paid for (no payment). */
  const [seatBooked, setSeatBooked] = useState<{ slot: string; month: string; already: boolean } | null>(null);
  /** Ruia: the payment was recorded but the seat booking failed. */
  const [bookingIssue, setBookingIssue] = useState<string | null>(null);

  // ── Real-time slot subscription (Ruia: slot and payment steps) ───────────
  // Kept on the payment step too: after the UPI app reloads the page, the
  // opening time and closed slots must still be known, or the page would
  // fall back to "open" and let a parent pay for a booking that is refused.
  useEffect(() => {
    if (!isRuia || (step !== 'slot' && step !== 'payment')) return;
    const unsub1 = subscribeToBookings(RUIA_BOOKING_CENTRE_ID, month, setSlotBookings);
    const unsub2 = subscribeToConfig(RUIA_BOOKING_CENTRE_ID, (cfg) => {
      setSlotConfig({
        weekdayCapacity: cfg.weekdayCapacity, saturdayCapacity: cfg.saturdayCapacity,
        isOpen: cfg.isOpen, openAt: cfg.openAt,
        openAtByMonth: cfg.openAtByMonth ?? null,
        closedSlots: cfg.closedSlots ?? [],
      });
    });
    return () => { unsub1(); unsub2(); };
  }, [isRuia, step, month]);

  // Keep `now` fresh while the countdown is on screen.
  useEffect(() => {
    if (!isRuia || (step !== 'slot' && step !== 'payment')) return;
    const id = setInterval(() => setNow(new Date()), 15_000);
    return () => clearInterval(id);
  }, [isRuia, step]);

  // ── Persist wizard state (survives the UPI-app round-trip / page reload) ───
  useEffect(() => {
    try {
      sessionStorage.setItem(PERSIST_KEY, JSON.stringify({
        step, selectedCentre, selectedStudent, month, payerEmail, payerPhone,
        selectedPlanType, selectedFreqDays, manualAmount, useManualAmount,
        method, selectedCoach, selectedTimeSlot, slotPhone, selectedDays,
        billingCycle, linkToken, maskedEmail, paidUpThrough, payPhase, intentId,
      }));
    } catch { /* private mode / quota — non-fatal */ }
  }, [step, selectedCentre, selectedStudent, month, payerEmail, payerPhone,
      selectedPlanType, selectedFreqDays, manualAmount, useManualAmount,
      method, selectedCoach, selectedTimeSlot, slotPhone, selectedDays, billingCycle,
      linkToken, maskedEmail, paidUpThrough, payPhase, intentId]);

  // ── Derived: fee plans available (own enrollment or centre-wide fallback for new students) ──
  const availablePlans = useMemo(() => {
    const own = selectedStudent?.frequencyPlans ?? [];
    if (own.length > 0) return own;
    // New registration: aggregate unique plans from all centre students
    return centrePlansQuery.data?.centrePlans ?? [];
  }, [selectedStudent, centrePlansQuery.data]);

  // ── Derived: effective amount ────────────────────────────────────────────
  /** The plan's MONTHLY rate, before any cycle multiplier. */
  const monthlyAmount = useMemo(() => {
    if (isRuia && selectedPlanType) {
      const plan = SLOT_PLANS.find((p) => p.planType === selectedPlanType);
      return plan ? Math.round(slotPlanPricePaise(plan, month) / 100) : 0;
    }
    if (!isRuia && selectedFreqDays != null) {
      const match = availablePlans.find((p) => p.daysPerWeek === selectedFreqDays);
      if (match) return Math.round(match.monthlyFeePaise / 100);
    }
    if (!isRuia && availablePlans.length === 0) return 0;
    return selectedStudent?.monthlyFeeRupees ?? 0;
  }, [isRuia, selectedPlanType, selectedFreqDays, selectedStudent, availablePlans, month]);

  // ── Billing cycle ────────────────────────────────────────────────────────
  // Quarterly is hidden entirely before its launch month, so this whole
  // feature can ship and be tested without changing anything for a parent
  // paying for an earlier month. A manual amount is inherently a one-off, so
  // it stays monthly — multiplying a hand-typed figure would be a guess.
  // A half-price Ruia month is a one-off; 3 months from it would be a guess.
  const ruiaHalfLabel = isRuia ? RUIA_HALF_PRICE_MONTHS[month] ?? null : null;
  const quarterlyAvailable =
    !ruiaHalfLabel &&
    monthRank(month) >= monthRank(QUARTERLY_LAUNCH_MONTH) &&
    !useManualAmount &&
    monthlyAmount > 0;

  const effectiveCycle: BillingCycle =
    quarterlyAvailable && billingCycle === 'QUARTERLY' ? 'QUARTERLY' : 'MONTHLY';

  const effectiveAmount = useMemo(() => {
    if (useManualAmount) return Number(manualAmount) || 0;
    if (monthlyAmount <= 0) return Number(manualAmount) || 0;
    return Math.round(cycleAmountPaise(monthlyAmount * 100, effectiveCycle) / 100);
  }, [useManualAmount, manualAmount, monthlyAmount, effectiveCycle]);

  const cycleSaving = useMemo(
    () => (monthlyAmount > 0 ? Math.round(cycleSavingPaise(monthlyAmount * 100, 'QUARTERLY') / 100) : 0),
    [monthlyAmount],
  );

  // ── Billing month sanity ─────────────────────────────────────────────────
  // The month a payment lands in is whatever the form sends, so a mis-picked
  // dropdown quietly files money against the wrong month. Computed once on
  // mount: the wizard is short-lived, and a value that shifted mid-session
  // (e.g. across midnight on the 24th) would be more confusing than stale.
  const [currentBillingMonth] = useState(getDefaultMonth);
  const monthIsPast = monthRank(month) < monthRank(currentBillingMonth);
  const monthIsAhead = monthRank(month) > monthRank(currentBillingMonth);

  // ── Booking window + day plan ────────────────────────────────────────────
  const bookingOpen = isBookingWindowOpen(slotConfig, now, month);
  const planDays = selectedPlanType ? getSlotPlanDays(selectedPlanType as SlotPlanType) : null;

  // Fixed-day plans (3-day, Games Day, Bundle) have nothing to choose — set
  // them automatically so the roster still gets the days without extra UI.
  useEffect(() => {
    if (!planDays) return;
    if (planDays.fixed) setSelectedDays(planDays.choices);
    else setSelectedDays((prev) => prev.filter((d) => planDays.choices.includes(d)));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedPlanType]);

  function toggleDay(d: number) {
    if (!planDays || planDays.fixed) return;
    setSelectedDays((prev) => {
      if (prev.includes(d)) return prev.filter((x) => x !== d);
      if (prev.length >= planDays.pick) return prev; // at the limit — ignore
      return [...prev, d].sort((a, b) => a - b);
    });
  }

  const daysSatisfied = !planDays || selectedDays.length === planDays.pick;

  // ── Slot helpers ─────────────────────────────────────────────────────────
  function getSlotCount(slot: string): number {
    if (isSaturdaySlot(slot)) {
      return slotBookings.filter((b) => b.planType === 'COMPLETE_BUNDLE' || b.planType === 'GAMES_DAY').length;
    }
    return slotBookings.filter((b) => b.timeSlot === slot &&
      (b.planType === 'TWO_DAY' || b.planType === 'THREE_DAY' || b.planType === 'FOUR_DAY' || b.planType === 'COMPLETE_BUNDLE')).length;
  }
  function getSlotCapacity(slot: string) {
    return isSaturdaySlot(slot) ? slotConfig.saturdayCapacity : slotConfig.weekdayCapacity;
  }
  function getSlotNames(slot: string): string[] {
    const bookings = isSaturdaySlot(slot)
      ? slotBookings.filter((b) => b.planType === 'COMPLETE_BUNDLE' || b.planType === 'GAMES_DAY')
      : slotBookings.filter((b) => b.timeSlot === slot &&
          (b.planType === 'TWO_DAY' || b.planType === 'THREE_DAY' || b.planType === 'FOUR_DAY' || b.planType === 'COMPLETE_BUNDLE'));
    return bookings.map((b) => b.participantName);
  }

  // Time slots available for the selected Ruia plan
  const ruiaTimeSlots = useMemo(() => {
    if (!selectedPlanType) return [];
    const plan = SLOT_PLANS.find((p) => p.planType === selectedPlanType);
    return plan?.timeSlots ?? [];
  }, [selectedPlanType]);

  // ── Handlers ───────────────────────────────────────────────────────────

  function handleCentreSelect(centre: CentreOption) {
    if (!centre.centreCode) return;
    setSelectedCentre(centre);
    setStep('lookup');
  }

  function handleStudentSelect(s: StudentSearchResult) {
    preselectPlan(s, isRuia);
    setMaskedEmail(null);
    setPaidUpThrough(null);
    setLinkToken(null);
    setPayerPhone('');
    setPayPhase('choose');
    setIntentId(null);
    setStep('form');
  }

  function preselectPlan(s: StudentSearchResult, ruia: boolean) {
    setSelectedStudent(s);
    // Pre-select plan
    if (ruia) {
      // Map enrollment days to Ruia plan
      if (s.daysPerWeek === 2) setSelectedPlanType('TWO_DAY');
      else if (s.daysPerWeek === 3) setSelectedPlanType('THREE_DAY');
      else if (s.daysPerWeek === 4) setSelectedPlanType('FOUR_DAY');
      else setSelectedPlanType(null);
    } else {
      setSelectedFreqDays(s.daysPerWeek > 0 ? s.daysPerWeek : null);
    }
    setManualAmount(s.monthlyFeeRupees > 0 ? String(s.monthlyFeeRupees) : '');
    setUseManualAmount(false);
  }

  /**
   * Open on this student's payment straight from a personal link (or a
   * "Pay again" shortcut). Everything comes fresh from the server, so a
   * changed fee or batch is never shown stale.
   */
  function applyLinkView(view: FeeLinkView, token: string) {
    const ruia = view.centre.centreCode === RUIA_CENTRE_CODE;
    setSelectedCentre(view.centre);
    preselectPlan(view.student, ruia);
    setMaskedEmail(view.maskedEmail);
    setPayerEmail('');
    const sug = suggestFeeMonth(getDefaultMonth(), view.coveredThrough);
    // Ruia: a month already paid for (a credit, a 3-month plan) still needs
    // its seat booked, so stay on it instead of jumping to the next month.
    setMonth(ruia && sug.paidUpThrough ? getDefaultMonth() : sug.month);
    setPaidUpThrough(sug.paidUpThrough);
    setMethod('UPI');
    setBillingCycle('MONTHLY');
    setPayPhase('choose');
    setIntentId(null);
    setScreenshotFile(null);
    setScreenshotPreview(null);
    setSubmitError('');
    setLinkToken(token);
    // Straight to Pay when nothing is left to decide: a known plan with a
    // price and somewhere to send the receipt. Ruia always needs its slot.
    const plan = view.student.frequencyPlans.find((x) => x.daysPerWeek === view.student.daysPerWeek);
    const ready = !ruia && !!plan && plan.monthlyFeePaise > 0 && !!view.maskedEmail && !view.student.needsPhone;
    setStep(ready ? 'payment' : 'form');
    rememberPayer({ token, name: view.student.name, centreName: view.centre.name });
    setRecentPayers(loadRecentPayers());
  }

  async function openFromToken(token: string) {
    setLinkLoading(true);
    setLinkError('');
    try {
      applyLinkView(await fetchFeeLink(token), token);
    } catch (err: any) {
      if (err?.status === 404 || err?.status === 410) {
        forgetPayer(token);
        setRecentPayers(loadRecentPayers());
      }
      setLinkError(err?.message || 'Could not open your fee link.');
      setStep('centre');
    } finally {
      setLinkLoading(false);
    }
  }

  // ?k=<token>: a personal fee link. Applied once per page load; a resumed
  // session for the same link keeps its place (e.g. back from the UPI app).
  const linkParam = searchParams.get(FEE_LINK_PARAM);
  const linkParamApplied = useRef(false);
  useEffect(() => {
    if (linkParamApplied.current) return;
    linkParamApplied.current = true;
    const t = linkParam?.trim().toLowerCase() ?? '';
    if (!t) return;
    if (!isFeeLinkToken(t)) { setLinkError('This fee link looks incomplete. Please open it exactly as it was sent, or pick your centre below.'); return; }
    if (t === persisted.linkToken && persisted.step && persisted.step !== 'centre') return;
    openFromToken(t);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Select a student already known to this centre by id — prefers the fully
  // enriched record from the loaded list (fee/plan/batch) and falls back to a
  // minimal record when it isn't in the cached list.
  function selectStudentById(studentId: string, name: string, maskedPhone: string) {
    const full = (studentsQuery.data?.students ?? []).find((s) => s.studentId === studentId);
    handleStudentSelect(full ?? {
      studentId, name, maskedPhone,
      externalStudentId: null, batchName: '', monthlyFeeRupees: 0, daysPerWeek: 0, frequencyPlans: [],
    });
  }

  async function handleRegister(confirmNew = false) {
    if (!selectedCentre?.centreCode) return;
    if (regName.trim().length < 2 || regPhone.length !== 10) {
      setRegisterError('Please fill in your full name and 10-digit phone number.');
      return;
    }
    setRegistering(true);
    setRegisterError('');
    try {
      const outcome = await registerStudent({
        centreCode: selectedCentre.centreCode,
        name: regName.trim(),
        phone: regPhone,
        email: regEmail.trim() || undefined,
        confirmNew,
      });

      if (outcome.kind === 'phoneHasPlayers') {
        // This phone already has player(s). Let the parent pick themselves
        // rather than silently creating a duplicate.
        setExistingPlayers(outcome.existingPlayers);
        return;
      }

      // A real student to use (created, or an exact match that was reused).
      if (regEmail.trim()) setPayerEmail(regEmail.trim());
      setExistingPlayers([]);
      selectStudentById(outcome.student.studentId, outcome.student.name, outcome.student.maskedPhone);
      studentsQuery.refetch();
    } catch (err: any) {
      setRegisterError(err.message || 'Registration failed');
    } finally {
      setRegistering(false);
    }
  }

  function handleContinueFromForm() {
    if (isRuia && selectedPlanType) {
      setSelectedTimeSlot(null);
      setSlotError('');
      setStep('slot');
    } else {
      setPayPhase('choose'); setStep('payment');
    }
  }

  function handleScreenshotChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setScreenshotFile(file);
    const reader = new FileReader();
    reader.onload = () => setScreenshotPreview(reader.result as string);
    reader.readAsDataURL(file);
  }

  async function handleSubmit(opts: { payerUnsure?: boolean } = {}) {
    if (!selectedCentre?.centreCode || !selectedStudent || effectiveAmount <= 0) return;
    setSubmitting(true);
    setSubmitError('');
    try {
      // Ruia's booking rules (opening time, closed slot, already booked) are
      // checked before the UPI app opens (UpiPayPanel beforePay). By the time
      // the parent confirms, the money has moved: the payment is always
      // recorded, and a booking that then fails is kept on the payment and
      // shown to the parent and the office instead of vanishing.
      let screenshotUrl: string | null = null;
      if (screenshotFile) {
        try {
          const compressed = await compressImage(screenshotFile);
          const path = uploadObjectPath('fee-screenshots', selectedCentre.id, screenshotFile.name);
          const storageRef = ref(storage, path);
          // The screenshot is optional, so it must never hold the payment
          // hostage on a slow/flaky mobile connection. Cap the whole
          // upload+URL step at 20s; if it doesn't finish, drop the screenshot
          // and let the payment (the important part) go through immediately.
          const uploadWithTimeout = (async () => {
            await uploadBytes(storageRef, compressed, { contentType: (compressed as Blob).type || 'image/jpeg' });
            return getDownloadURL(storageRef);
          })();
          const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), 20_000));
          screenshotUrl = await Promise.race([uploadWithTimeout, timeout]);
          if (!screenshotUrl) console.warn('[FeesPortal] screenshot upload timed out — continuing without it');
        } catch (uploadErr) {
          // Screenshot is optional — don't block the payment if upload fails.
          console.warn('[FeesPortal] screenshot upload failed, continuing without it', uploadErr);
        }
      }

      // The money-of-record write. Once this succeeds the payment is captured.
      const paymentResult = await submitFeePayment({
        centreCode: selectedCentre.centreCode,
        studentId: selectedStudent.studentId,
        externalStudentId: selectedStudent.externalStudentId ?? undefined,
        email: payerEmail.trim() || undefined,
        month,
        amountRupees: effectiveAmount,
        method,
        screenshotUrl,
        // Cash → the coach the payer handed it to; backend writes "Paid to <coach>"
        // into the payment note. Only meaningful for cash.
        coachName: method === 'CASH' && selectedCoach ? selectedCoach : undefined,
        // Ruia's enrolment comes from the booking below, via
        // syncBookingToEnrollments — the booking carries the plan, the time
        // band and the chosen days, which is more than daysPerWeek alone could
        // say. Elsewhere this lets the backend auto-enrol a student with no
        // batch link yet (harmless no-op for an already-enrolled student).
        daysPerWeek: isRuia ? undefined : (selectedFreqDays ?? undefined),
        billingCycle: effectiveCycle,
        intentId,
        payerUnsure: opts.payerUnsure || undefined,
        payerPhone: needsContact && payerPhoneOk ? payerPhone : undefined,
        slotRequest: isRuia && selectedPlanType ? {
          planType: selectedPlanType, timeSlot: selectedTimeSlot ?? '', selectedDays, phone: slotPhone,
        } : undefined,
      });
      if (paymentResult.feeLinkToken && selectedCentre) {
        rememberPayer({ token: paymentResult.feeLinkToken, name: paymentResult.studentName || selectedStudent.name, centreName: selectedCentre.name });
        setRecentPayers(loadRecentPayers());
      }

      // Ruia: create the slot booking. This runs AFTER the payment is recorded,
      // so we must NOT surface a resubmittable error if it fails — that would
      // invite the parent to submit again and be charged twice. If the booking
      // write fails, log it and still land on success; the payment is safe and
      // the coordinator reconciles the slot from the Payments sheet.
      setBookingIssue(null);
    setSeatBooked(null);
      if (isRuia && selectedPlanType && selectedTimeSlot && slotPhone.length === 10) {
        try {
          await createBooking({
            centreId: RUIA_BOOKING_CENTRE_ID,
            month,
            participantName: selectedStudent.name,
            // Links the booking to the student, which is what lets it become
            // an enrolment and reach every roster, register and report.
            studentId: selectedStudent.studentId,
            participantPhone: slotPhone,
            planType: selectedPlanType as SlotPlanType,
            timeSlot: selectedTimeSlot,
            selectedDays,
            // A quarterly booking must appear on all three months' rosters,
            // otherwise the coach can't mark attendance in months 2 and 3 for
            // someone who has already paid for them.
            coversMonths: coveredMonths(month, CYCLE_MONTHS[effectiveCycle]),
            amountPaise: effectiveAmount * 100,
          });
        } catch (bookingErr: any) {
          console.error('[FeesPortal] payment recorded but slot booking failed — coordinator to reconcile', bookingErr);
          setBookingIssue(bookingErr?.message || 'The slot could not be booked automatically.');
        }
      }

      setResult(paymentResult);
      setStep('success');
    } catch (err: any) {
      const raw = err?.message || 'Payment submission failed';
      // The backend rejects a second payment for the same student+month+batch.
      // That's the safety net working, not a failure — say so plainly, and
      // point at the one thing the payer can actually act on (the month).
      setSubmitError(
        /already exists/i.test(raw)
          ? `${humanizeError(raw)}. Nothing was charged again. If you meant a different month, go back and change the Fee Month — otherwise email ${COMPANY.supportEmail}.`
          : humanizeError(raw),
      );
    } finally {
      setSubmitting(false);
    }
  }

  function handleReset() {
    try { sessionStorage.removeItem(PERSIST_KEY); } catch { /* ignore */ }
    setStep('centre');
    setSelectedCentre(null);
    setNameQuery('');
    setSelectedStudent(null);
    setShowRegister(false);
    setRegName(''); setRegPhone(''); setRegEmail(''); setRegisterError(''); setExistingPlayers([]);
    setMonth(getDefaultMonth());
    setPayerEmail('');
    setPayerPhone('');
    setSelectedPlanType(null);
    setSelectedFreqDays(null);
    setManualAmount('');
    setUseManualAmount(false);
    setMethod('UPI');
    setSelectedCoach('');
    setBillingCycle('MONTHLY');
    setSelectedTimeSlot(null);
    setSelectedDays([]);
    setSlotPhone('');
    setSlotError('');
    setSlotBookings([]);
    setScreenshotFile(null);
    setScreenshotPreview(null);
    setSubmitError('');
    setResult(null);
    setBookingIssue(null);
    setSeatBooked(null);
    setLinkToken(null);
    setLinkError('');
    setMaskedEmail(null);
    setPaidUpThrough(null);
    setPayPhase('choose');
    setIntentId(null);
    setRecentPayers(loadRecentPayers());
  }

  // ── Render helpers ─────────────────────────────────────────────────────

  const feeConfig = selectedCentre?.centreCode ? CENTRE_FEE_CONFIG[selectedCentre.centreCode] : null;
  const STEPS: Step[] = isRuia
    ? ['centre', 'lookup', 'form', 'slot', 'payment', 'success']
    : ['centre', 'lookup', 'form', 'payment', 'success'];

  // A valid email is required — it's the only channel the invoice/receipt is
  // delivered on, and the record every parent needs. Cheap client-side shape
  // check; the Cloud Function validates it properly too.
  const emailValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payerEmail.trim());
  // An email already on file means the receipt has somewhere to go — the
  // field becomes optional instead of one more thing to type.
  // No usable mobile on file (missing, or a placeholder like 99999 99999):
  // ask for a mobile number and an email before payment. Bandra fees are paid
  // to the gymkhana, so nobody there pays on this page.
  const needsContact = !!selectedStudent?.needsPhone && !isFeeExemptCentre(selectedCentre?.centreCode);
  const payerPhoneOk = /^[6-9]\d{9}$/.test(payerPhone) && hasRealPhone(payerPhone);
  const emailOnFile = !!(maskedEmail || selectedStudent?.hasEmail) && !needsContact;
  const emailOk = emailValid || (emailOnFile && !payerEmail.trim());
  // Cash at these centres is recorded by the coach from the register, so a
  // parent paying cash has nothing to fill in. Ruia keeps the form: its slot
  // booking is made here.
  const cashByCoach = method === 'CASH' && !isRuia;

  // Cash payers must name which coach received the money — captured as a note
  // of record ("Paid to <coach>"). Free text, since coaches aren't maintained
  // as staff records in the app.
  const cashCoachSatisfied = method !== 'CASH' || !!selectedCoach.trim();

  const canContinueForm =
    emailOk &&
    (!needsContact || payerPhoneOk) &&
    !cashByCoach &&
    cashCoachSatisfied &&
    (isRuia
      ? !!selectedPlanType && (useManualAmount ? effectiveAmount > 0 : true)
      : effectiveAmount > 0);

  const canSubmit = (isRuia
    ? slotPhone.length === 10 && !!selectedTimeSlot && daysSatisfied && bookingOpen
    : true) && cashCoachSatisfied;

  // Single source of truth for the UPI payment string — used by both the QR
  // code and the "Open UPI App" deep link, so they can never show different
  // amounts/payees.
  // The note carries the first name and month so the bank statement line can
  // be matched to the student without a screenshot.
  const upiPayUrl = feeConfig
    ? buildUpiPayUrl({
        upiId: feeConfig.upiId,
        payeeName: 'BBA Sports',
        amountRupees: effectiveAmount,
        note: `BBA ${selectedStudent?.name.split(' ')[0] ?? ''} ${month}`,
      })
    : '';

  // Ruia: this month is already paid for (credit or 3-month plan): book the
  // seat without paying.
  const coveredUntil = selectedStudent?.coveredThrough ?? paidUpThrough ?? null;
  const seatAlreadyPaid = isRuia && !!coveredUntil && monthRank(month) <= monthRank(coveredUntil);

  async function bookPaidSeat() {
    if (!selectedStudent || !selectedPlanType || !selectedTimeSlot) return;
    setSubmitting(true);
    setSlotError('');
    try {
      const check = await precheckBooking({
        centreId: RUIA_BOOKING_CENTRE_ID, month, planType: selectedPlanType, timeSlot: selectedTimeSlot,
        phone: slotPhone, studentId: selectedStudent.studentId, selectedDays, coversMonths: [month],
      });
      if (check.blocked) { setSlotError(check.blocked); return; }
      if (!check.duplicate) {
        await createBooking({
          centreId: RUIA_BOOKING_CENTRE_ID, month, participantName: selectedStudent.name,
          studentId: selectedStudent.studentId, participantPhone: slotPhone,
          planType: selectedPlanType as SlotPlanType, timeSlot: selectedTimeSlot, selectedDays,
          coversMonths: [month], amountPaise: 0,
        });
      }
      setSeatBooked({ slot: selectedTimeSlot, month, already: check.duplicate });
      setStep('success');
    } catch (err: any) {
      setSlotError(err?.message || 'Could not book the seat. Please try again.');
    } finally {
      setSubmitting(false);
    }
  }

  const selectedSlotFull = isRuia && !!selectedTimeSlot
    && fullDaysFor(slotBookings, selectedTimeSlot, selectedDays, getSlotCapacity(selectedTimeSlot)).length > 0;
  const ruiaBlockedReason = !isRuia ? null
    : !bookingOpen ? "Bookings haven't opened yet — please wait a moment."
    : slotPhone.length !== 10 ? 'Go back and enter a valid 10-digit phone number.'
    : !selectedTimeSlot ? 'Go back and select a time slot.'
    : !daysSatisfied ? 'Go back and finish selecting your preferred days.'
    : selectedSlotFull ? 'That time has just filled up on one of your days. Go back and pick another time or day.'
    : null;

  const screenshotPicker = (
    <div>
      <label className="mb-1.5 block text-sm font-medium text-gray-300">
        <Upload size={14} className="mr-1 inline" /> Payment Screenshot
      </label>
      <p className="mb-2 text-xs text-gray-500">
        Add the screenshot from your payment app to get your receipt straight away. Without it, our team checks the payment first.
      </p>
      <label className={cn(
        'flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed py-5 transition',
        screenshotPreview ? 'border-green-500/50 bg-green-900/10' : 'border-gray-600 bg-gray-800/30 hover:border-gray-500',
      )}>
        {screenshotPreview
          ? <img src={screenshotPreview} alt="Preview" className="mb-2 h-32 rounded-lg object-contain" />
          : <Upload size={22} className="mb-2 text-gray-500" />}
        <p className="text-sm text-gray-400">{screenshotPreview ? 'Tap to change' : 'Tap to upload'}</p>
        <input type="file" accept="image/*" onChange={handleScreenshotChange} className="hidden" />
      </label>
    </div>
  );

  return (
    <div className="min-h-screen bg-gradient-to-b from-brand-secondary via-brand-secondary to-[#0D1B2E]">
      {/* Header */}
      <header className="px-4 pb-4 pt-8 text-center">
        <div className="mx-auto mb-2 flex h-16 w-16 items-center justify-center rounded-2xl bg-white p-1.5 shadow-lg shadow-black/30">
          <img src="/logo.png" alt="BBA Sports" className="h-full w-full object-contain" />
        </div>
        <h1 className="text-xl font-bold text-white">{COMPANY.brandName}</h1>
        <p className="mt-1 text-sm text-gray-400">Fee Payment Portal</p>
      </header>

      {/* Step indicator */}
      <div className="mx-auto mb-6 flex max-w-md items-center justify-center gap-2 px-4">
        {STEPS.map((s, i) => (
          <div key={s} className="flex items-center gap-2">
            <div className={cn(
              'flex h-6 w-6 items-center justify-center rounded-full text-xs font-bold',
              step === s ? 'bg-brand-primary text-white'
                : STEPS.indexOf(step) > i ? 'bg-green-500 text-white'
                : 'bg-gray-700 text-gray-400',
            )}>
              {STEPS.indexOf(step) > i ? <Check size={12} /> : i + 1}
            </div>
            {i < STEPS.length - 1 && <div className="h-0.5 w-4 bg-gray-700" />}
          </div>
        ))}
      </div>

      <main className="mx-auto max-w-md px-4 pb-12">

        {/* Dated centre notices (fees deadline, gate pass, holidays) — expire on their own */}
        {(() => {
          const code = step === 'centre' ? null : selectedCentre?.centreCode;
          const notices = activeFeeNotices(code, istNow().date);
          if (!notices.length) return null;
          const nameOf = (c: string) => centres.find((x) => x.centreCode === c)?.name ?? c;
          return (
            <div className="mb-5 space-y-2">
              {notices.map((n) => (
                <div key={n.id} className={cn(
                  'rounded-xl border p-3 text-sm',
                  n.tone === 'warning' ? 'border-amber-400/40 bg-amber-400/10 text-amber-100' : 'border-sky-400/30 bg-sky-400/10 text-sky-100',
                )}>
                  <p className="font-semibold text-white">
                    {n.title}
                    {!code && <span className="ml-2 text-xs font-normal text-gray-300">{n.centreCodes.map(nameOf).join(' · ')}</span>}
                  </p>
                  <p className="mt-0.5 text-xs leading-relaxed">{n.body}</p>
                </div>
              ))}
            </div>
          );
        })()}

        {/* ── 1. Centre selection ──────────────────────────────────── */}
        {linkLoading && (
          <div className="flex flex-col items-center justify-center gap-3 py-16 text-sm text-gray-400">
            <Loader2 size={28} className="animate-spin text-brand-primary" />
            Opening your payment…
          </div>
        )}

        {!linkLoading && step === 'centre' && (
          <div className="space-y-3">
            {linkError && (
              <div className="flex items-start gap-2 rounded-xl border border-amber-400/40 bg-amber-400/10 p-3 text-sm text-amber-100">
                <AlertCircle size={16} className="mt-0.5 shrink-0" /> <span>{linkError}</span>
              </div>
            )}

            {/* This phone has paid before — one tap back to that student's payment. */}
            {recentPayers.length > 0 && (
              <div className="mb-2 space-y-2">
                <h2 className="text-lg font-semibold text-white">Pay again</h2>
                {recentPayers.map((r) => (
                  <div key={r.token} className="flex items-center gap-2">
                    <button onClick={() => openFromToken(r.token)}
                      className="flex min-w-0 flex-1 items-center justify-between rounded-xl border border-brand-primary/40 bg-brand-primary/10 p-4 text-left transition hover:bg-brand-primary/15">
                      <div className="flex min-w-0 items-center gap-3">
                        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-brand-primary/25">
                          <RotateCcw size={18} className="text-brand-primary" />
                        </div>
                        <div className="min-w-0">
                          <p className="truncate font-semibold text-white">{r.name}</p>
                          <p className="truncate text-xs text-gray-400">{r.centreName}</p>
                        </div>
                      </div>
                      <ChevronRight size={18} className="shrink-0 text-brand-primary" />
                    </button>
                    <button onClick={() => { forgetPayer(r.token); setRecentPayers(loadRecentPayers()); }}
                      aria-label={`Remove ${r.name} from this phone`}
                      className="rounded-lg p-2 text-gray-500 transition hover:bg-gray-800 hover:text-gray-300">
                      <X size={16} />
                    </button>
                  </div>
                ))}
                <p className="pt-2 text-xs text-gray-500">Paying for someone else? Pick the centre below.</p>
              </div>
            )}

            <h2 className="text-lg font-semibold text-white">Select Your Centre</h2>
            {centresLoading ? (
              <div className="flex items-center justify-center py-12">
                <Loader2 size={24} className="animate-spin text-brand-primary" />
              </div>
            ) : centres.length === 0 ? (
              <p className="text-sm text-gray-400">No active centres available.</p>
            ) : (
              centres.filter((c) => c.centreCode).map((c) => (
                <button key={c.id} onClick={() => handleCentreSelect(c)}
                  className="flex w-full items-center justify-between rounded-xl border border-gray-700 bg-gray-800/50 p-4 text-left transition hover:border-brand-primary/50 hover:bg-gray-800">
                  <div className="flex items-center gap-3">
                    <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-brand-primary/10">
                      <Building2 size={20} className="text-brand-primary" />
                    </div>
                    <div>
                      <p className="font-medium text-white">{c.name}</p>
                      <p className="text-xs text-gray-400">{c.city}</p>
                    </div>
                  </div>
                  <ChevronRight size={18} className="text-gray-500" />
                </button>
              ))
            )}
          </div>
        )}

        {/* ── 2. Name autocomplete ─────────────────────────────────── */}
        {!linkLoading && step === 'lookup' && (
          <div className="space-y-4">
            <button onClick={() => { setStep('centre'); setNameQuery(''); setShowRegister(false); }}
              className="flex items-center gap-1 text-sm text-gray-400 hover:text-white">
              <ChevronLeft size={16} /> Back
            </button>

            <div className="rounded-xl border border-gray-700 bg-gray-800/50 p-4">
              <p className="mb-1 text-sm font-medium text-gray-300">Centre</p>
              <p className="text-white">{selectedCentre?.name}</p>
            </div>

            {!showRegister && (
              <>
                <h2 className="text-lg font-semibold text-white">Find Your Student</h2>
                <p className="text-sm text-gray-400">Type the student's name as registered.</p>

                <div className="relative">
                  <Search size={18} className="absolute left-3 top-3 text-gray-500" />
                  <input type="text" autoFocus placeholder="Student name" value={nameQuery}
                    onChange={(e) => setNameQuery(e.target.value)}
                    className="w-full rounded-xl border border-gray-700 bg-gray-800 py-3 pl-10 pr-4 text-white placeholder-gray-500 focus:border-brand-primary focus:outline-none" />
                </div>

                {nameQuery.trim().length >= 2 && !searchSettled && (
                  <div className="flex items-center gap-2 text-sm text-gray-400">
                    <Loader2 size={16} className="animate-spin" /> Searching…
                  </div>
                )}
                {studentsQuery.isError && (
                  <div className="flex items-center gap-2 rounded-lg bg-red-900/30 p-3 text-sm text-red-300">
                    <AlertCircle size={16} /> Could not load students. Please try again.
                  </div>
                )}

                {searchSettled && !studentsQuery.isError && nameQuery.trim().length >= 2 && (
                  <div className="space-y-2">
                    {filteredStudents.map((s) => (
                      <button key={s.studentId} onClick={() => handleStudentSelect(s)}
                        className="flex w-full items-center justify-between rounded-xl border border-gray-700 bg-gray-800/50 p-3 text-left transition hover:border-brand-primary/50">
                        <div>
                          <p className="font-medium text-white">{s.name}</p>
                          <p className="text-xs text-gray-400">
                            {s.maskedPhone}
                            {s.batchName && <> &middot; {s.batchName}</>}
                          </p>
                        </div>
                        <ChevronRight size={16} className="text-gray-500" />
                      </button>
                    ))}
                    {filteredStudents.length === 0 && (
                      <p className="px-1 text-sm text-gray-400">No students match &ldquo;{nameQuery.trim()}&rdquo;.</p>
                    )}
                  </div>
                )}
                {nameQuery.trim().length > 0 && nameQuery.trim().length < 2 && (
                  <p className="px-1 text-xs text-gray-500">Type at least 2 characters.</p>
                )}

                <button onClick={() => { setShowRegister(true); setRegName(nameQuery.trim()); setRegisterError(''); setExistingPlayers([]); }}
                  className="flex w-full items-center justify-center gap-2 rounded-xl border border-dashed border-gray-600 bg-gray-800/30 py-3 text-sm font-medium text-gray-300 transition hover:border-brand-primary/50 hover:text-white">
                  <UserPlus size={16} /> Can&apos;t find your name? Register a new student
                </button>
              </>
            )}

            {showRegister && (
              <>
                <h2 className="text-lg font-semibold text-white">Register New Student</h2>
                <p className="text-sm text-gray-400">We&apos;ll create a profile so you can pay. The academy will fill in the rest.</p>
                <div className="space-y-3">
                  {[
                    { label: 'Student Name', value: regName, onChange: (v: string) => { setRegName(v); setRegisterError(''); }, type: 'text', placeholder: 'Full name' },
                    { label: 'Phone Number', value: regPhone, onChange: (v: string) => { setRegPhone(v.replace(/\D/g, '').slice(0, 10)); setRegisterError(''); setExistingPlayers([]); }, type: 'tel', placeholder: '10-digit phone' },
                    { label: 'Email (for invoice)', value: regEmail, onChange: (v: string) => { setRegEmail(v); setRegisterError(''); }, type: 'email', placeholder: 'yourname@email.com (optional)' },
                  ].map(({ label, value, onChange, type, placeholder }) => (
                    <div key={label}>
                      <label className="mb-1 block text-sm font-medium text-gray-300">{label}</label>
                      <input type={type} placeholder={placeholder} value={value}
                        onChange={(e) => onChange(e.target.value)}
                        className="w-full rounded-xl border border-gray-700 bg-gray-800 px-4 py-3 text-white placeholder-gray-500 focus:border-brand-primary focus:outline-none" />
                    </div>
                  ))}
                </div>

                {/* Phone already has player(s) — let the parent pick themselves
                    instead of creating a duplicate. */}
                {existingPlayers.length > 0 && (
                  <div className="rounded-xl border border-amber-500/40 bg-amber-900/15 p-3">
                    <p className="text-sm font-medium text-amber-200">
                      This number is already registered to {existingPlayers.length === 1 ? 'a player' : 'these players'}:
                    </p>
                    <div className="mt-2 space-y-2">
                      {existingPlayers.map((pl) => (
                        <button key={pl.studentId}
                          onClick={() => { setExistingPlayers([]); if (regEmail.trim()) setPayerEmail(regEmail.trim()); selectStudentById(pl.studentId, pl.name, pl.maskedPhone); }}
                          className="flex w-full items-center justify-between rounded-lg border border-gray-700 bg-gray-800/70 p-3 text-left transition hover:border-brand-primary/60">
                          <div>
                            <p className="font-medium text-white">{pl.name}</p>
                            <p className="text-xs text-gray-400">{pl.maskedPhone}</p>
                          </div>
                          <ChevronRight size={16} className="text-gray-500" />
                        </button>
                      ))}
                    </div>
                    <p className="mt-2 text-xs text-amber-200/80">
                      Not you? If this is a different player on the same phone (e.g. a sibling), add them below.
                    </p>
                  </div>
                )}

                {registerError && (
                  <div className="flex items-center gap-2 rounded-lg bg-red-900/30 p-3 text-sm text-red-300">
                    <AlertCircle size={16} /> {registerError}
                  </div>
                )}
                <div className="flex gap-2">
                  <button onClick={() => { setShowRegister(false); setRegisterError(''); setExistingPlayers([]); }}
                    className="flex-1 rounded-xl border border-gray-700 bg-gray-800 py-3 text-sm font-semibold text-gray-300 transition hover:text-white">
                    Cancel
                  </button>
                  <button onClick={() => handleRegister(existingPlayers.length > 0)} disabled={registering}
                    className="flex flex-1 items-center justify-center gap-2 rounded-xl bg-brand-primary py-3 text-sm font-semibold text-white transition disabled:opacity-50">
                    {registering ? <Loader2 size={16} className="animate-spin" /> : <UserPlus size={16} />}
                    {registering
                      ? 'Registering…'
                      : existingPlayers.length > 0
                        ? `Add ${regName.trim() || 'new player'} anyway`
                        : 'Register & Continue'}
                  </button>
                </div>
              </>
            )}
          </div>
        )}

        {/* ── 3. Form — plan + month + method ──────────────────────── */}
        {!linkLoading && step === 'form' && selectedStudent && (
          <div className="space-y-4">
            <button onClick={() => { setStep('lookup'); setSelectedStudent(null); }}
              className="flex items-center gap-1 text-sm text-gray-400 hover:text-white">
              <ChevronLeft size={16} /> Back
            </button>

            {/* Student card */}
            <div className="rounded-xl border border-brand-primary/30 bg-brand-primary/5 p-4">
              <div className="flex items-center gap-3">
                <div className="flex h-10 w-10 items-center justify-center rounded-full bg-brand-primary/20">
                  <User size={20} className="text-brand-primary" />
                </div>
                <div>
                  <p className="font-semibold text-white">{selectedStudent.name}</p>
                  <p className="text-xs text-gray-400">
                    {selectedStudent.batchName
                      ? <>{selectedStudent.batchName} &middot; {selectedStudent.daysPerWeek} days/week</>
                      : 'New registration'}
                    {selectedStudent.externalStudentId && <> &middot; ID: {selectedStudent.externalStudentId}</>}
                  </p>
                </div>
              </div>
            </div>

            <h2 className="text-lg font-semibold text-white">Payment Details</h2>

            {/* Month */}
            <div>
              <label className="mb-1.5 block text-sm font-medium text-gray-300">
                <Calendar size={14} className="mr-1 inline" /> Fee Month
              </label>
              <select value={month} onChange={(e) => setMonth(e.target.value)}
                className={cn(
                  'w-full rounded-xl border bg-gray-800 px-4 py-3 text-white focus:outline-none',
                  monthIsPast || monthIsAhead
                    ? 'border-amber-500/60 focus:border-amber-500'
                    : 'border-gray-700 focus:border-brand-primary',
                )}>
                {getMonthOptions(month).map((m) => <option key={m} value={m}>{formatMonth(m)}</option>)}
              </select>
              {paidUpThrough && monthRank(month) > monthRank(paidUpThrough) && (
                <p className="mt-1 text-xs text-green-400">
                  <Check size={12} className="mr-1 inline" />
                  Already paid up to {formatMonth(paidUpThrough)}. This pays for {formatMonth(month)}.
                </p>
              )}
              {monthIsPast ? (
                <p className="mt-1 text-xs text-amber-400">
                  You&apos;ve selected <strong>{formatMonth(month)}</strong>, which is before the
                  current fee month ({formatMonth(currentBillingMonth)}). Only pick a past month if
                  you&apos;re clearing an unpaid fee.
                </p>
              ) : monthIsAhead ? (
                <p className="mt-1 text-xs text-amber-400">
                  You&apos;ve selected <strong>{formatMonth(month)}</strong> — that&apos;s ahead of the
                  current fee month ({formatMonth(currentBillingMonth)}).
                </p>
              ) : (
                <p className="mt-1 text-xs text-gray-500">
                  This payment will be recorded against <strong className="text-gray-300">{formatMonth(month)}</strong>.
                </p>
              )}
            </div>

            {needsContact && (
              <div className="rounded-xl border border-amber-400/40 bg-amber-400/10 p-4">
                <p className="text-sm font-semibold text-white">We don&apos;t have a mobile number for {selectedStudent.name}</p>
                <p className="mt-1 text-xs text-amber-100/90">Please add the parent&apos;s mobile number and email below, so we can reach you about fees and classes.</p>
                <label className="mt-3 mb-1.5 block text-sm font-medium text-gray-300">
                  Mobile number <span className="text-brand-primary">*</span>
                </label>
                <input type="tel" inputMode="numeric" placeholder="10-digit mobile number" value={payerPhone}
                  onChange={(e) => setPayerPhone(e.target.value.replace(/\D/g, '').slice(-10))}
                  className={cn(
                    'w-full rounded-xl border bg-gray-800 px-4 py-3 text-white placeholder-gray-500 focus:outline-none',
                    payerPhone.length === 10 && !payerPhoneOk ? 'border-red-500/60' : 'border-gray-700 focus:border-brand-primary',
                  )} />
                {payerPhone.length === 10 && !payerPhoneOk && (
                  <p className="mt-1 text-xs text-red-400">Please enter a real mobile number.</p>
                )}
              </div>
            )}

            {/* Email — invoice receipt goes here. Optional when one is on file. */}
            {emailOnFile && !payerEmail.trim() ? (
              <p className="rounded-xl border border-gray-700 bg-gray-800/40 px-4 py-3 text-xs text-gray-400">
                Receipt will be emailed to{' '}
                <strong className="text-gray-200">{maskedEmail ?? 'the email we have on file'}</strong>.
              </p>
            ) : (
            <div>
              <label className="mb-1.5 block text-sm font-medium text-gray-300">
                Email for Invoice <span className="text-brand-primary">*</span>
              </label>
              <input type="email" inputMode="email" placeholder="yourname@email.com"
                value={payerEmail} onChange={(e) => setPayerEmail(e.target.value)}
                className={cn(
                  'w-full rounded-xl border bg-gray-800 px-4 py-3 text-white placeholder-gray-500 focus:outline-none',
                  payerEmail.trim() && !emailValid
                    ? 'border-red-500/60 focus:border-red-500'
                    : 'border-gray-700 focus:border-brand-primary',
                )} />
              {payerEmail.trim() && !emailValid ? (
                <p className="mt-1 text-xs text-red-400">Please enter a valid email address.</p>
              ) : (
                <p className="mt-1 text-xs text-gray-500">Your payment receipt / invoice will be sent here.</p>
              )}
            </div>
            )}

            {/* Plan selector — Ruia */}
            {isRuia && (
              <div>
                <label className="mb-1.5 block text-sm font-medium text-gray-300">Select Plan</label>
                {ruiaHalfLabel && (
                  <p className="mb-2 rounded-lg border border-sky-400/30 bg-sky-400/10 px-3 py-2 text-xs text-sky-100">
                    Half price for {formatMonth(month)}: the courts reopen on 16 December, so this covers {ruiaHalfLabel}.
                  </p>
                )}
                <div className="space-y-2">
                  {SLOT_PLANS.map((plan) => (
                    <button key={plan.planType} onClick={() => { setSelectedPlanType(plan.planType); setUseManualAmount(false); }}
                      className={cn(
                        'flex w-full items-start justify-between rounded-xl border p-4 text-left transition',
                        selectedPlanType === plan.planType
                          ? 'border-brand-primary bg-brand-primary/10'
                          : 'border-gray-700 bg-gray-800/50 hover:border-gray-600',
                      )}>
                      <div>
                        <p className={cn('font-semibold', selectedPlanType === plan.planType ? 'text-brand-primary' : 'text-white')}>
                          {plan.label}
                        </p>
                        <p className="mt-0.5 text-xs text-gray-400">{plan.days}</p>
                      </div>
                      <div className="shrink-0 text-right">
                        <p className={cn('text-sm font-bold', selectedPlanType === plan.planType ? 'text-brand-primary' : 'text-gray-300')}>
                          {formatINR(slotPlanPricePaise(plan, month), { withDecimals: false })}
                        </p>
                        {ruiaHalfLabel && (
                          <p className="mt-0.5 text-[11px] text-gray-500">
                            <span className="line-through">{formatINR(plan.amountPaise, { withDecimals: false })}</span> &middot; {ruiaHalfLabel}
                          </p>
                        )}
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Plan selector — other centres (frequencyPlans) */}
            {!isRuia && availablePlans.length > 0 && (
              <div>
                <label className="mb-1.5 block text-sm font-medium text-gray-300">Select Plan</label>
                <div className="grid gap-2" style={{ gridTemplateColumns: `repeat(${Math.min(availablePlans.length, 3)}, 1fr)` }}>
                  {availablePlans
                    .slice()
                    .sort((a, b) => a.daysPerWeek - b.daysPerWeek)
                    .map((plan) => (
                      <button key={plan.daysPerWeek}
                        onClick={() => { setSelectedFreqDays(plan.daysPerWeek); setUseManualAmount(false); }}
                        className={cn(
                          'rounded-xl border p-3 text-center transition',
                          selectedFreqDays === plan.daysPerWeek
                            ? 'border-brand-primary bg-brand-primary/10 text-brand-primary'
                            : 'border-gray-700 bg-gray-800/50 text-gray-300 hover:border-gray-600',
                        )}>
                        <p className="text-sm font-bold">{plan.daysPerWeek} days/wk</p>
                        <p className="mt-0.5 text-xs opacity-80">
                          {formatINR(plan.monthlyFeePaise, { withDecimals: false })}
                        </p>
                      </button>
                    ))}
                </div>
              </div>
            )}

            {/* Pay monthly or quarterly. Hidden entirely before the launch
                month, so this ships without changing anything for a parent
                paying for an earlier month. */}
            {quarterlyAvailable && (
              <div>
                <label className="mb-1.5 block text-sm font-medium text-gray-300">How often?</label>
                <div className="grid grid-cols-2 gap-2">
                  {([
                    { cycle: 'MONTHLY' as const, title: 'Monthly', sub: `${formatINR(monthlyAmount * 100, { withDecimals: false })} / month` },
                    { cycle: 'QUARTERLY' as const, title: '3 Months', sub: `${formatINR(cycleAmountPaise(monthlyAmount * 100, 'QUARTERLY'), { withDecimals: false })} total` },
                  ]).map(({ cycle, title, sub }) => {
                    const active = effectiveCycle === cycle;
                    return (
                      <button
                        key={cycle}
                        type="button"
                        onClick={() => setBillingCycle(cycle)}
                        className={cn(
                          'relative rounded-xl border p-3 text-left transition',
                          active
                            ? 'border-brand-primary bg-brand-primary/10'
                            : 'border-gray-700 bg-gray-800/50 hover:border-gray-600',
                        )}
                      >
                        {cycle === 'QUARTERLY' && cycleSaving > 0 && (
                          <span className="absolute -top-2 right-2 rounded-full bg-green-600 px-2 py-0.5 text-[10px] font-bold text-white">
                            SAVE {formatINR(cycleSaving * 100, { withDecimals: false })}
                          </span>
                        )}
                        <p className={cn('text-sm font-semibold', active ? 'text-brand-primary' : 'text-white')}>
                          {title}
                        </p>
                        <p className="mt-0.5 text-xs text-gray-400">{sub}</p>
                      </button>
                    );
                  })}
                </div>
                {effectiveCycle === 'QUARTERLY' && (
                  <p className="mt-1.5 text-xs text-green-400">
                    Covers {formatCoverage(month, CYCLE_MONTHS.QUARTERLY)} — one payment, no monthly form.
                  </p>
                )}
              </div>
            )}

            {/* Amount display — only when plan-derived amount is available */}
            {!useManualAmount && effectiveAmount > 0 && (isRuia || availablePlans.length > 0) && (
              <div className="flex items-center justify-between rounded-xl border border-gray-700 bg-gray-800/50 p-4">
                <div>
                  <p className="mb-0.5 text-sm text-gray-400">Amount to Pay</p>
                  <p className="text-2xl font-bold text-white">
                    {formatINR(effectiveAmount * 100, { withDecimals: false })}
                  </p>
                </div>
                <button onClick={() => { setManualAmount(String(effectiveAmount)); setUseManualAmount(true); }}
                  className="flex items-center gap-1 rounded-lg border border-gray-600 bg-gray-700 px-3 py-2 text-xs text-gray-300 transition hover:text-white">
                  <Pencil size={12} /> Edit
                </button>
              </div>
            )}

            {/* Manual input — always shown when no plans, or when user clicked Edit */}
            {(useManualAmount || effectiveAmount === 0 || (!isRuia && availablePlans.length === 0)) && (
              <div>
                <label className="mb-1.5 block text-sm font-medium text-gray-300">
                  <BadgeIndianRupee size={14} className="mr-1 inline" /> Amount to Pay (₹)
                </label>
                <div className="flex gap-2">
                  <input type="number" inputMode="numeric" min={1} placeholder="Enter fee amount"
                    value={manualAmount} onChange={(e) => setManualAmount(e.target.value.replace(/\D/g, ''))}
                    className="flex-1 rounded-xl border border-gray-700 bg-gray-800 px-4 py-3 text-white placeholder-gray-500 focus:border-brand-primary focus:outline-none" />
                  {useManualAmount && availablePlans.length > 0 && (
                    <button onClick={() => setUseManualAmount(false)}
                      className="rounded-xl border border-gray-600 bg-gray-700 px-3 text-xs text-gray-400 transition hover:text-white">
                      Cancel
                    </button>
                  )}
                </div>
                <p className="mt-1 text-xs text-gray-500">
                  {availablePlans.length === 0
                    ? 'Enter the amount agreed with your coach.'
                    : 'Confirm the exact fee amount with your coach.'}
                </p>
              </div>
            )}

            {/* Payment method */}
            <div>
              <label className="mb-1.5 block text-sm font-medium text-gray-300">Payment Method</label>
              <div className="grid grid-cols-3 gap-2">
                {(['UPI', 'CASH', 'BANK_TRANSFER'] as const).map((m) => (
                  <button key={m} onClick={() => setMethod(m)}
                    className={cn(
                      'rounded-lg border py-2.5 text-center text-sm font-medium transition',
                      method === m
                        ? 'border-brand-primary bg-brand-primary/10 text-brand-primary'
                        : 'border-gray-700 bg-gray-800 text-gray-400 hover:text-white',
                    )}>
                    {m === 'BANK_TRANSFER' ? 'Bank' : m === 'CASH' ? 'Cash' : m}
                  </button>
                ))}
              </div>
            </div>

            {/* Cash → which coach received it. Written into the payment note as
                "Paid to <coach>" for the academy's records. */}
            {cashByCoach && (
              <div className="rounded-xl border border-emerald-500/30 bg-emerald-900/15 p-4">
                <p className="flex items-center gap-2 font-semibold text-white">
                  <Banknote size={18} className="text-emerald-400" /> Paying cash? Nothing to fill in.
                </p>
                <p className="mt-1.5 text-sm leading-relaxed text-emerald-100/90">
                  Hand the cash to your coach at the court. They record it on the spot and your receipt
                  comes by email.
                </p>
                <button type="button" onClick={() => setMethod('UPI')}
                  className="mt-3 text-xs font-medium text-emerald-300 underline underline-offset-2">
                  Pay by UPI instead
                </button>
              </div>
            )}

            {method === 'CASH' && isRuia && (
              <div>
                <label className="mb-1.5 block text-sm font-medium text-gray-300">
                  Which coach did you give the cash to? <span className="text-brand-primary">*</span>
                </label>
                <input
                  type="text"
                  value={selectedCoach}
                  onChange={(e) => setSelectedCoach(e.target.value)}
                  placeholder="Coach's name"
                  className="w-full rounded-xl border border-gray-700 bg-gray-800 px-4 py-3 text-white placeholder-gray-500 focus:border-brand-primary focus:outline-none"
                />
                <p className="mt-1 text-xs text-gray-500">Recorded on your payment for the academy's reference.</p>
              </div>
            )}

            {!cashByCoach && (
            <button onClick={handleContinueFromForm} disabled={!canContinueForm}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-brand-primary py-3 font-semibold text-white transition hover:bg-brand-primary/90 disabled:opacity-50">
              {isRuia ? 'Choose Time Slot' : 'Continue to Payment'}
              <ChevronRight size={18} />
            </button>
            )}
          </div>
        )}

        {/* ── 4. Slot booking (Ruia only) ──────────────────────────── */}
        {step === 'slot' && isRuia && selectedStudent && selectedPlanType && (
          <div className="space-y-4">
            <button onClick={() => setStep('form')}
              className="flex items-center gap-1 text-sm text-gray-400 hover:text-white">
              <ChevronLeft size={16} /> Back
            </button>

            {/* Plan recap */}
            {(() => {
              const plan = SLOT_PLANS.find((p) => p.planType === selectedPlanType)!;
              return (
                <div className="rounded-xl border border-brand-primary/30 bg-brand-primary/5 p-4">
                  <div className="flex items-center justify-between">
                    <div>
                      <p className="font-semibold text-white">{plan.label}</p>
                      <p className="text-xs text-gray-400">{plan.days} &middot; {formatMonth(month)}</p>
                    </div>
                    <p className="font-bold text-brand-primary">
                      {formatINR(effectiveAmount * 100, { withDecimals: false })}
                    </p>
                  </div>
                </div>
              );
            })()}

            <h2 className="text-lg font-semibold text-white">Book Your Slot</h2>
            <p className="text-sm text-gray-400">
              Slots are first-come-first-served. Tell us your preferred days and time — the
              coaching team confirms the final roster.
            </p>

            {/* Booking window not open yet — show when it opens and block submit.
                Unlocks on its own via the `now` tick; no reload needed. */}
            {!bookingOpen && (
              <div className="rounded-xl border border-amber-500/40 bg-amber-900/15 p-4 text-center">
                <Clock size={22} className="mx-auto mb-2 text-amber-300" />
                <p className="font-semibold text-amber-200">
                  {slotConfig.isOpen ? 'Booking opens shortly' : 'Bookings are closed'}
                </p>
                {slotConfig.isOpen && (slotConfig.openAtByMonth?.[month] ?? slotConfig.openAt) && (
                  <p className="mt-1 text-sm text-amber-100/90">
                    {formatMonth(month)} slots open at{' '}
                    <strong>
                      {new Date((slotConfig.openAtByMonth?.[month] ?? slotConfig.openAt)!).toLocaleString('en-IN', {
                        timeZone: 'Asia/Kolkata',
                        day: 'numeric', month: 'short',
                        hour: 'numeric', minute: '2-digit', hour12: true,
                      })}
                    </strong>
                  </p>
                )}
                <p className="mt-2 text-xs text-amber-200/70">
                  Keep this page open — it unlocks automatically. You can pick your slot and
                  days now; the Submit button enables when booking opens.
                </p>
              </div>
            )}

            {/* Preferred days — only when the plan leaves a real choice. */}
            {planDays && !planDays.fixed && (
              <div>
                <label className="mb-1.5 block text-sm font-medium text-gray-300">
                  Preferred days <span className="text-brand-primary">*</span>
                  <span className="ml-1 text-xs font-normal text-gray-500">
                    (pick {planDays.pick} — {selectedDays.length}/{planDays.pick} selected)
                  </span>
                </label>
                <div className="flex flex-wrap gap-2">
                  {planDays.choices.map((d) => {
                    const active = selectedDays.includes(d);
                    const atLimit = !active && selectedDays.length >= planDays.pick;
                    return (
                      <button key={d} type="button" onClick={() => toggleDay(d)} disabled={atLimit}
                        className={cn(
                          'rounded-lg border px-4 py-2 text-sm font-medium transition',
                          active
                            ? 'border-brand-primary bg-brand-primary text-white'
                            : atLimit
                              ? 'cursor-not-allowed border-gray-700 bg-gray-800/40 text-gray-600'
                              : 'border-gray-700 bg-gray-800 text-gray-300 hover:border-gray-500',
                        )}>
                        {DAY_LABELS[d]}
                      </button>
                    );
                  })}
                </div>
                <p className="mt-1 text-xs text-gray-500">
                  Tue &amp; Thu run only the 6–7 AM session.
                </p>
              </div>
            )}

            {planDays && planDays.fixed && planDays.choices.length > 0 && (
              <div className="rounded-lg border border-gray-700 bg-gray-800/40 px-3 py-2">
                <p className="text-xs text-gray-400">
                  Days for this plan:{' '}
                  <span className="font-medium text-gray-200">
                    {planDays.choices.map((d) => DAY_LABELS[d]).join(' · ')}
                  </span>
                </p>
              </div>
            )}

            {/* Phone for booking */}
            <div>
              <label className="mb-1.5 block text-sm font-medium text-gray-300">Your Phone Number</label>
              <input type="tel" placeholder="10-digit phone (for booking record)"
                value={slotPhone} onChange={(e) => { setSlotPhone(e.target.value.replace(/\D/g, '').slice(0, 10)); setSlotError(''); }}
                className="w-full rounded-xl border border-gray-700 bg-gray-800 px-4 py-3 text-white placeholder-gray-500 focus:border-brand-primary focus:outline-none" />
            </div>

            {/* Time slots */}
            <div className="space-y-3">
              {ruiaTimeSlots.map((slot) => {
                const count = getSlotCount(slot);
                const capacity = getSlotCapacity(slot);
                // Seats are per day: full means full on a day this player wants.
                const dayCounts = slotDayCounts(slotBookings, slot);
                const fullDays = fullDaysFor(slotBookings, slot, selectedDays, capacity);
                const full = fullDays.length > 0;
                const names = getSlotNames(slot);
                const isSat = isSaturdaySlot(slot);
                const isSelected = selectedTimeSlot === slot;
                const closed = slotConfig.closedSlots.includes(slot);

                if (closed) {
                  return (
                    <div key={slot} className="w-full rounded-xl border border-gray-800 bg-gray-900/40 p-4 text-left opacity-60">
                      <span className="font-semibold text-gray-400">{formatTimeSlot(slot)}</span>
                      <span className="ml-2 rounded-full bg-gray-700 px-2 py-0.5 text-xs text-gray-300">Closed for new bookings</span>
                    </div>
                  );
                }

                return (
                  // A slot is full when a day this player wants already has
                  // its limit (8 by default). Full slots can't be picked, so
                  // nobody pays for a seat that isn't there.
                  <button key={slot}
                    disabled={full && !isSelected}
                    onClick={() => setSelectedTimeSlot(isSelected ? null : slot)}
                    className={cn(
                      'w-full rounded-xl border p-4 text-left transition disabled:cursor-not-allowed disabled:opacity-50',
                      isSelected ? 'border-brand-primary bg-brand-primary/10'
                        : 'border-gray-700 bg-gray-800/50 hover:border-gray-500',
                    )}>
                    <div className="mb-2 flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <Clock size={16} className={cn(isSelected ? 'text-brand-primary' : 'text-gray-400')} />
                        <span className={cn('font-semibold', isSelected ? 'text-brand-primary' : 'text-white')}>
                          {formatTimeSlot(slot)}
                          {isSat && <span className="ml-2 text-xs font-normal text-gray-400">(Saturday)</span>}
                        </span>
                      </div>
                      <div className={cn(
                        'rounded-full px-2.5 py-0.5 text-xs font-bold',
                        full ? 'bg-yellow-900/50 text-yellow-300'
                          : count >= capacity * 0.8 ? 'bg-yellow-900/50 text-yellow-300'
                          : 'bg-green-900/50 text-green-300',
                      )}>
                        {full ? `Full on ${fullDays.map((d) => DAY_SHORT[d]).join(', ')}` : `${count} booked`}
                      </div>
                    </div>
                    <div className="mb-1 flex flex-wrap gap-1.5">
                      {Object.entries(dayCounts).map(([d, n]) => (
                        <span key={d} className={cn(
                          'rounded-md px-1.5 py-0.5 text-[11px] font-medium',
                          n >= capacity ? 'bg-red-900/50 text-red-300' : selectedDays.includes(Number(d)) ? 'bg-brand-primary/20 text-white' : 'bg-gray-700/60 text-gray-300',
                        )}>
                          {DAY_SHORT[Number(d)]} {n}/{capacity}
                        </span>
                      ))}
                    </div>

                    {/* Player names */}
                    {names.length > 0 && (
                      <div className="mt-1 flex items-start gap-2">
                        <Users size={13} className="mt-0.5 shrink-0 text-gray-500" />
                        <p className="text-xs text-gray-400 leading-relaxed">
                          {names.slice(0, 6).join(', ')}{names.length > 6 ? ` +${names.length - 6} more` : ''}
                        </p>
                      </div>
                    )}
                    {names.length === 0 && !full && (
                      <p className="mt-1 text-xs text-gray-500">No bookings yet — be the first!</p>
                    )}
                  </button>
                );
              })}

              {/* For COMPLETE_BUNDLE: also show Saturday slot info */}
              {selectedPlanType === 'COMPLETE_BUNDLE' && (
                <div className="rounded-xl border border-gray-700 bg-gray-800/30 p-4">
                  <div className="mb-2 flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <Clock size={16} className="text-gray-400" />
                      <span className="font-semibold text-gray-300">
                        7 AM – 9 AM <span className="text-xs font-normal text-gray-400">(Saturday — auto-included)</span>
                      </span>
                    </div>
                    <div className={cn(
                      'rounded-full px-2.5 py-0.5 text-xs font-bold',
                      getSlotCount('07:00-09:00') >= slotConfig.saturdayCapacity
                        ? 'bg-red-900/50 text-red-300' : 'bg-green-900/50 text-green-300',
                    )}>
                      {getSlotCount('07:00-09:00')}/{slotConfig.saturdayCapacity}
                    </div>
                  </div>
                  {getSlotNames('07:00-09:00').length > 0 && (
                    <div className="flex items-start gap-2">
                      <Users size={13} className="mt-0.5 shrink-0 text-gray-500" />
                      <p className="text-xs text-gray-400">
                        {getSlotNames('07:00-09:00').slice(0, 6).join(', ')}
                        {getSlotNames('07:00-09:00').length > 6 && ` +${getSlotNames('07:00-09:00').length - 6} more`}
                      </p>
                    </div>
                  )}
                </div>
              )}
            </div>

            {slotError && (
              <div className="flex items-center gap-2 rounded-lg bg-red-900/30 p-3 text-sm text-red-300">
                <AlertCircle size={16} /> {slotError}
              </div>
            )}

            <button
              onClick={() => {
                if (slotPhone.length !== 10) { setSlotError('Enter your 10-digit phone number.'); return; }
                if (!selectedTimeSlot) { setSlotError('Please select a time slot.'); return; }
                if (!daysSatisfied) { setSlotError(`Please pick ${planDays?.pick ?? 0} preferred day${planDays?.pick === 1 ? '' : 's'}.`); return; }
                if (!bookingOpen) { setSlotError("Bookings haven't opened yet — please wait a moment."); return; }
                setSlotError('');
                if (seatAlreadyPaid) { bookPaidSeat(); return; }
                setPayPhase('choose'); setStep('payment');
              }}
              disabled={!selectedTimeSlot || slotPhone.length !== 10 || !daysSatisfied || !bookingOpen || submitting}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-brand-primary py-3 font-semibold text-white transition hover:bg-brand-primary/90 disabled:opacity-50">
              {seatAlreadyPaid
                ? (submitting ? 'Booking…' : <>Book my seat (already paid) <ChevronRight size={18} /></>)
                : <>Continue to Payment <ChevronRight size={18} /></>}
            </button>
            {seatAlreadyPaid && (
              <p className="text-center text-xs text-green-400">
                {formatMonth(month)} is already paid for {selectedStudent.name}. Nothing to pay; just book the seat.
              </p>
            )}
          </div>
        )}

        {/* ── 5. Payment ───────────────────────────────────────────── */}
        {!linkLoading && step === 'payment' && selectedStudent && feeConfig && (
          <div className="space-y-4">
            {(payPhase === 'choose' || method !== 'UPI') && (
              <button onClick={() => setStep(isRuia ? 'slot' : 'form')}
                className="flex items-center gap-1 text-sm text-gray-400 hover:text-white">
                <ChevronLeft size={16} /> Back
              </button>
            )}

            {/* Who and what this payment is for — one glance, one tap to change. */}
            <div className="rounded-xl border border-gray-700 bg-gray-800/50 p-4">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="truncate font-semibold text-white">{selectedStudent.name}</p>
                  <p className="mt-0.5 truncate text-xs text-gray-400">
                    {selectedCentre?.name}
                    {selectedStudent.batchName && <> &middot; {selectedStudent.batchName}</>}
                  </p>
                  <p className="mt-1.5 text-sm text-gray-200">
                    <Calendar size={13} className="mr-1 inline text-gray-400" />
                    {effectiveCycle === 'QUARTERLY'
                      ? formatCoverage(month, CYCLE_MONTHS.QUARTERLY)
                      : formatMonth(month)}
                    {isRuia && selectedTimeSlot && <> &middot; {formatTimeSlot(selectedTimeSlot)}</>}
                  </p>
                  {paidUpThrough && (
                    <p className="mt-1 text-xs text-green-400">
                      <Check size={12} className="mr-1 inline" />Paid up to {formatMonth(paidUpThrough)}
                    </p>
                  )}
                </div>
                {payPhase === 'choose' && (
                  <button onClick={() => setStep('form')}
                    className="flex shrink-0 items-center gap-1 rounded-lg border border-gray-600 bg-gray-700/60 px-2.5 py-1.5 text-xs text-gray-200 transition hover:text-white">
                    <Pencil size={12} /> Change
                  </button>
                )}
              </div>
            </div>

            {method === 'UPI' ? (
              <UpiPayPanel
                phase={payPhase}
                setPhase={setPayPhase}
                amountRupees={effectiveAmount}
                upiId={feeConfig.upiId}
                upiUrl={upiPayUrl}
                studentId={selectedStudent.studentId}
                studentName={selectedStudent.name}
                centreCode={selectedCentre!.centreCode!}
                centreName={selectedCentre!.name}
                month={month}
                monthLabel={effectiveCycle === 'QUARTERLY' ? formatCoverage(month, CYCLE_MONTHS.QUARTERLY) : formatMonth(month)}
                billingCycle={effectiveCycle}
                intentId={intentId}
                setIntentId={setIntentId}
                submitting={submitting}
                submitError={submitError}
                blockedReason={ruiaBlockedReason}
                onConfirmPaid={(o) => handleSubmit(o)}
                screenshotSlot={screenshotPicker}
                hasScreenshot={!!screenshotFile}
                beforePay={isRuia && selectedPlanType ? async () => {
                  // Never let money move for a booking that will be refused.
                  const check = await Promise.race([
                    precheckBooking({
                      centreId: RUIA_BOOKING_CENTRE_ID, month, planType: selectedPlanType, timeSlot: selectedTimeSlot ?? '',
                      phone: slotPhone, studentId: selectedStudent.studentId, selectedDays,
                      coversMonths: coveredMonths(month, CYCLE_MONTHS[effectiveCycle]),
                    }),
                    new Promise<{ duplicate: boolean; blocked: string | null }>((r) => setTimeout(() => r({ duplicate: false, blocked: null }), 6000)),
                  ]);
                  if (check.blocked) return `${check.blocked} Nothing has been charged.`;
                  return check.duplicate
                    ? `${selectedStudent.name} already has a ${SLOT_PLANS.find((x) => x.planType === selectedPlanType)?.label ?? 'booking'} for ${formatMonth(month)}. No need to pay again. If that is wrong, use "Payment not going through?" below.`
                    : null;
                } : undefined}
              />
            ) : (
              <>
                <div className="rounded-xl border border-gray-700 bg-gray-800/50 p-4">
                  <h2 className="text-lg font-semibold text-white">
                    {method === 'CASH' ? 'Cash Payment' : 'Bank Transfer'}
                  </h2>
                  <p className="mt-1 text-sm text-gray-400">
                    {method === 'CASH'
                      ? 'Please pay cash to your coach and submit below for record.'
                      : 'Transfer to the academy bank account and upload proof below.'}
                  </p>
                  <p className="mt-3 text-2xl font-bold text-white">
                    {formatINR(effectiveAmount * 100, { withDecimals: false })}
                  </p>
                </div>

                {screenshotPicker}

                {submitError && (
                  <div className="flex items-center gap-2 rounded-lg bg-red-900/30 p-3 text-sm text-red-300">
                    <AlertCircle size={16} /> {submitError}
                  </div>
                )}

                {isRuia && !canSubmit && !submitting && (
                  <p className="text-center text-xs text-amber-400">
                    {ruiaBlockedReason ?? (!cashCoachSatisfied ? "Enter the coach's name above." : '')}
                  </p>
                )}

                <button onClick={() => handleSubmit()} disabled={submitting || !canSubmit}
                  className="flex w-full items-center justify-center gap-2 rounded-xl bg-green-600 py-3 font-semibold text-white transition hover:bg-green-500 disabled:opacity-50">
                  {submitting ? <Loader2 size={18} className="animate-spin" /> : <Receipt size={18} />}
                  {submitting ? 'Submitting...' : 'Submit Payment'}
                </button>
              </>
            )}
          </div>
        )}

        {/* ── 6. Success ───────────────────────────────────────────── */}
        {step === 'success' && seatBooked && !result && (
          <div className="space-y-4 text-center">
            <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-green-500/20">
              <CheckCircle2 size={40} className="text-green-400" />
            </div>
            <h2 className="text-xl font-bold text-white">{seatBooked.already ? 'Your seat is already booked' : 'Seat booked'}</h2>
            <p className="text-sm text-gray-300">
              {selectedStudent?.name} · {formatTimeSlot(seatBooked.slot)} · {formatMonth(seatBooked.month)}
            </p>
            <p className="text-sm text-gray-400">This month is already paid for, so there is nothing to pay.</p>
            <button onClick={handleReset}
              className="flex w-full items-center justify-center gap-2 rounded-xl border border-gray-700 bg-gray-800 py-3 font-semibold text-white transition hover:bg-gray-700">
              Done
            </button>
          </div>
        )}

        {step === 'success' && result && (
          <div className="space-y-4 text-center">
            <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-green-500/20">
              <CheckCircle2 size={40} className="text-green-400" />
            </div>
            <h2 className="text-xl font-bold text-white">
              {result.pendingVerification ? 'Payment Received — Being Verified' : 'Payment Recorded!'}
            </h2>
            <p className="text-sm text-gray-400">
              {!result.pendingVerification
                ? `Your fee payment for ${formatMonth(month)} has been submitted successfully.`
                : result.pendingReason === 'NO_PROOF'
                  ? `We've recorded your payment for ${formatMonth(month)}. As no screenshot came with it, our team will check it first. You'll get your invoice by email once it's confirmed.`
                  : result.pendingReason === 'PAYER_UNSURE'
                    ? `We've recorded your payment for ${formatMonth(month)}. Our team will check the bank statement first. You'll get your invoice by email once it's confirmed.`
                    : `The amount doesn't match a standard fee for ${formatMonth(month)}, so our team will verify it first. You'll get your invoice by email once it's confirmed.`}
            </p>
            {result.alreadyRecorded && (
              <p className="rounded-xl border border-sky-400/30 bg-sky-400/10 p-3 text-left text-sm text-sky-100">
                This month was already recorded for {result.studentName}, so nothing new was added. If you have just
                paid a second time by mistake, tap &ldquo;Payment not going through?&rdquo; on the payment screen next time, or message the academy, and it will be refunded.
              </p>
            )}
            {bookingIssue && (
              <div className="rounded-xl border border-amber-400/40 bg-amber-400/10 p-3 text-left text-sm text-amber-100">
                <p className="font-semibold text-white">Your payment is safe. Your seat needs the office.</p>
                <p className="mt-1">{bookingIssue} The office has your slot request and will confirm your seat. You don&apos;t need to pay or book again.</p>
              </div>
            )}
            <div className="rounded-xl border border-gray-700 bg-gray-800/50 p-4 text-left text-sm">
              <div className="space-y-2">
                <div className="flex justify-between"><span className="text-gray-400">Student</span><span className="font-medium text-white">{result.studentName}</span></div>
                <div className="flex justify-between"><span className="text-gray-400">Invoice No.</span>
                  <span className="font-mono font-medium text-brand-primary">{result.externalInvoiceNo}</span></div>
                <div className="flex justify-between"><span className="text-gray-400">Student ID</span>
                  <span className="font-mono text-white">{result.externalStudentId}</span></div>
                <div className="flex justify-between"><span className="text-gray-400">Month</span><span className="text-white">{formatMonth(month)}</span></div>
                {isRuia && selectedPlanType && selectedTimeSlot && (
                  <div className="flex justify-between">
                    <span className="text-gray-400">Slot</span>
                    <span className="text-white">{formatTimeSlot(selectedTimeSlot)}</span>
                  </div>
                )}
                <div className="flex justify-between"><span className="text-gray-400">Amount</span>
                  <span className="font-semibold text-white">{formatINR(effectiveAmount * 100, { withDecimals: false })}</span></div>
              </div>
            </div>
            <p className="text-xs text-gray-500">
              {result.pendingVerification
                ? 'Keep your payment screenshot handy in case the centre manager asks for it.'
                : 'An invoice will be sent to your registered email shortly.'}
            </p>
            {result.feeLinkToken && (
              <p className="rounded-xl border border-gray-700 bg-gray-800/40 p-3 text-xs text-gray-400">
                Next time, this phone opens straight on {result.studentName}&apos;s payment. The receipt email
                also has a personal link that does the same on any phone.
              </p>
            )}
            <button onClick={handleReset}
              className="flex w-full items-center justify-center gap-2 rounded-xl border border-gray-700 bg-gray-800 py-3 font-semibold text-white transition hover:bg-gray-700">
              Done
            </button>
          </div>
        )}

        <div className="mt-8 text-center text-xs text-gray-600">
          <p>{COMPANY.legalName}</p>
          <p className="mt-0.5">Questions? Email {COMPANY.supportEmail}</p>
        </div>
      </main>
    </div>
  );
}
