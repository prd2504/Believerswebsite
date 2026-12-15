/**
 * Unified attendance marking — shows ALL expected students for a given day/centre
 * across ALL batches in a single flat list grouped by time slot. Coach marks
 * absences only (everyone defaults to PRESENT). On save, marks are distributed
 * back to the correct batch sessions.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, X, Clock, ShieldCheck, UserPlus, Sparkles, Trash2, ChevronDown, ChevronUp, Ban, Undo2, ClipboardPaste } from 'lucide-react';
import { toast } from 'sonner';
import { cn } from '@/lib/cn';
import {
  type BatchDocument,
  type CentreDocument,
  type CentreClosure,
  type StudentDocument,
  type AttendanceStatus,
  type AttendanceRecord,
  type AttendeeType,
  type DayOfWeek,
  type RegisterFeeState,
  DAY_OF_WEEK_LABELS,
  SESSION_NOT_HELD_REASONS,
  registerFeeState,
  isExpectedOnRegister,
  isFeeExemptCentre,
  centreClosureOn,
  formatMonthLabel,
} from '@bba/shared';
import {
  getOrCreateSession,
  saveAttendanceMarks,
  getAttendanceRecords,
  getSession,
  setSessionNotHeld,
  type AttendanceMarkInput,
} from '@/services/attendanceService';
import { getBatchRosterForDay } from '@/services/enrollmentService';
import { getStudentById, getAllStudents } from '@/services/studentService';
import { PasteListPanel, type PasteApplyPlan } from '@/components/attendance/PasteListPanel';
import { CashDialog } from '@/components/attendance/CashDialog';

const STATUS_OPTIONS: {
  value: AttendanceStatus;
  label: string;
  icon: React.ReactNode;
  color: string;
}[] = [
  { value: 'PRESENT', label: 'Present', icon: <Check size={14} />, color: 'bg-green-100 text-green-700 border-green-300' },
  { value: 'ABSENT', label: 'Absent', icon: <X size={14} />, color: 'bg-red-100 text-red-700 border-red-300' },
  { value: 'LATE', label: 'Late', icon: <Clock size={14} />, color: 'bg-yellow-100 text-yellow-700 border-yellow-300' },
  { value: 'EXCUSED', label: 'Excused', icon: <ShieldCheck size={14} />, color: 'bg-blue-100 text-blue-700 border-blue-300' },
];

interface QuickRow {
  key: string;
  studentId: string | null;
  batchId: string;
  batchName: string;
  attendeeType: AttendeeType;
  displayName: string;
  status: AttendanceStatus;
  note: string;
  timeSlot: string;
  walkIn?: { name: string; phone: string; notes?: string };
  /** Fee standing for this session's month. Undefined for walk-ins / ad-hoc rows. */
  feeState?: RegisterFeeState;
  /** Why an enrolled student is not on today's register. */
  offReason?: 'UNPAID' | 'NO_DAYS';
  /** Monthly fee on the enrolment, for the "Cash received" default. */
  monthlyFeePaise?: number;
}

/** Fee states where a coach may take cash at the court. */
const CASH_STATES: RegisterFeeState[] = ['DUE', 'NEW', 'UNPAID'];

const FEE_TAG: Partial<Record<RegisterFeeState, [string, string]>> = {
  DUE: ['Fee due', 'bg-amber-100 text-amber-800'],
  NEW: ['New', 'bg-sky-100 text-sky-700'],
  UNPAID: ['Unpaid', 'bg-red-100 text-red-700'],
};

interface SlotGroup {
  slotLabel: string;
  slotKey: string;
  rows: QuickRow[];
}

interface QuickAttendanceProps {
  /**
   * Batches to mark for. Already scoped by the caller — this component shows
   * every batch it is handed that runs on the selected day. There is
   * deliberately no centreId prop: it took one, ignored it, and read
   * batch.centreId instead, which made the component look centre-scoped when
   * it never was.
   */
  batches: BatchDocument[];
  /** Used to leave out centres that are closed on the chosen date. */
  centres?: CentreDocument[];
  /** Open on this date (YYYY-MM-DD) instead of today — e.g. a missed register. */
  initialDate?: string;
  userId: string;
  onDone?: () => void;
}

function todayStr(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function dayOfWeekFromIso(iso: string): DayOfWeek {
  const [y, m, d] = iso.split('-').map(Number);
  const date = new Date(Date.UTC(y, (m ?? 1) - 1, d ?? 1));
  return date.getUTCDay() as DayOfWeek;
}

export function QuickAttendance({ batches, centres = [], initialDate, userId, onDone }: QuickAttendanceProps) {
  const [sessionDate, setSessionDate] = useState(() =>
    (initialDate && /^\d{4}-\d{2}-\d{2}$/.test(initialDate) ? initialDate : todayStr()));
  const [rows, setRows] = useState<QuickRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [hasExisting, setHasExisting] = useState(false);
  const [droppedNames, setDroppedNames] = useState<string[]>([]);
  const [loadError, setLoadError] = useState('');
  /** Bumped by Retry, so the load effect re-runs without anything else changing. */
  const [reloadNonce, setReloadNonce] = useState(0);
  const [saveError, setSaveError] = useState('');
  const [savedAt, setSavedAt] = useState<Date | null>(null);
  const [showPicker, setShowPicker] = useState<null | 'student' | 'trial'>(null);
  const [showPaste, setShowPaste] = useState(false);
  const [pickerBatchId, setPickerBatchId] = useState('');
  const [collapsedSlots, setCollapsedSlots] = useState<Set<string>>(new Set());
  /** Enrolled but not expected this month (no fee). Not saved unless moved onto the register. */
  const [offRegister, setOffRegister] = useState<QuickRow[]>([]);
  const [showOffRegister, setShowOffRegister] = useState(false);
  /** batchId → reason, for sessions marked as not held today. */
  const [notHeld, setNotHeld] = useState<Map<string, string>>(new Map());
  const [notHeldFor, setNotHeldFor] = useState<string | null>(null);
  /** batchId → why nobody is on its register today (shown under the batch). */
  const [emptyWhy, setEmptyWhy] = useState<Map<string, string>>(new Map());
  // "Cash received" dialog for this row.
  const [cashFor, setCashFor] = useState<QuickRow | null>(null);

  const dayOfWeek = useMemo(() => dayOfWeekFromIso(sessionDate), [sessionDate]);

  /** centreId → closure in force on the chosen date. */
  const closedCentres = useMemo(() => {
    const m = new Map<string, { name: string; closure: CentreClosure }>();
    centres.forEach((c) => {
      const closure = centreClosureOn(c.centreCode, sessionDate);
      if (closure) m.set(c.id, { name: c.name, closure });
    });
    return m;
  }, [centres, sessionDate]);

  const batchesForDay = useMemo(
    () => batches.filter((b) =>
      b.status === 'ACTIVE' && b.offeredDays.includes(dayOfWeek) && !closedCentres.has(b.centreId)),
    [batches, dayOfWeek, closedCentres],
  );
  const closedHere = useMemo(
    () => Array.from(closedCentres.entries()).filter(([id]) => batches.some((b) => b.centreId === id)),
    [closedCentres, batches],
  );

  // The parent refreshes its batch list after every save, handing over a new
  // array with the same batches. Keying the load on the ids (not the array)
  // stops that refresh from reloading the register and wiping "Saved at".
  const batchKey = batchesForDay.map((b) => b.id).join(',');
  const batchesRef = useRef(batchesForDay);
  batchesRef.current = batchesForDay;

  useEffect(() => {
    const batchesForDay = batchesRef.current;
    setSaveError('');
    setSavedAt(null);
    if (batchesForDay.length === 0) {
      setRows([]);
      setOffRegister([]);
      setNotHeld(new Map());
      setHasExisting(false);
      return;
    }

    setLoading(true);
    setLoadError('');

    // A superseded load must not write its rows over a newer one — changing
    // the date twice quickly would otherwise leave the first date's register
    // on screen under the second date's heading.
    let cancelled = false;

    /**
     * The Firestore SDK does not time out. On a weak connection it queues a
     * read and waits — indefinitely — rather than rejecting, so `finally`
     * never runs and the skeleton stays up forever with no error and no way
     * out. That is precisely what a coach standing at the court sees: a page
     * that never loads and never explains itself.
     *
     * Racing the load against a deadline turns that into something he can act
     * on.
     */
    const deadline = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('TIMEOUT')), 20_000));

    (async () => {
      try {
        const allRows: QuickRow[] = [];
        const offRows: QuickRow[] = [];
        const heldMap = new Map<string, string>();
        let foundExisting = false;
        // Enrolled people who never make it onto the register, and why. A
        // roster that is quietly short is worse than one that says so — it is
        // what turns "a student is missing" into a week of nobody noticing.
        const dropped: string[] = [];

        // Every batch at once, then every student at once: a coach on weak
        // courtside data waits for ~3 round trips, not ~2 per batch.
        const perBatch = await Promise.race([
          Promise.all(batchesForDay.map((batch) => Promise.all([
            getBatchRosterForDay(batch.id, dayOfWeek),
            getAttendanceRecords(batch.id, sessionDate).catch(() => [] as AttendanceRecord[]),
            getSession(batch.id, sessionDate).catch(() => null),
          ]))),
          deadline,
        ]);

        const studentIds = new Set<string>();
        perBatch.forEach(([roster, records]) => {
          [...roster.today, ...roster.noDays].forEach((e) => studentIds.add(e.studentId));
          records.forEach((r) => { if (r.studentId) studentIds.add(r.studentId); });
        });
        const fetched = await Promise.race([
          Promise.all(Array.from(studentIds).map((id) => getStudentById(id))),
          deadline,
        ]);
        const studentDocMap = new Map(
          fetched.filter((s): s is StudentDocument => s !== null).map((s) => [s.id, s]),
        );

        const whyMap = new Map<string, string>();
        batchesForDay.forEach((batch, i) => {
          const [roster, records, session] = perBatch[i];
          const enrollments = roster.today;
          if (enrollments.length === 0 && records.length === 0) {
            const parts = [
              roster.otherDays ? `${roster.otherDays} enrolled on other days only` : '',
              roster.noDays.length ? `${roster.noDays.length} with no days set` : '',
              roster.ended ? `${roster.ended} ended` : '',
            ].filter(Boolean);
            whyMap.set(batch.id, `Nobody is enrolled for ${DAY_OF_WEEK_LABELS[dayOfWeek]}`
              + (parts.length ? ` (${parts.join(', ')})` : ' — no active enrolments in this batch')
              + '. Fix in Admin → Roster.');
          }
          // Active but no days set: never on any register by day, so surface
          // them here rather than let them vanish.
          roster.noDays.forEach((e) => {
            const s = studentDocMap.get(e.studentId);
            if (!s || s.status !== 'ACTIVE' || records.some((r) => r.id === s.id)) return;
            offRows.push({
              key: `${s.id}_${batch.id}`,
              studentId: s.id,
              batchId: batch.id,
              batchName: batch.name,
              attendeeType: 'REGULAR',
              displayName: s.name,
              status: 'PRESENT',
              note: '',
              timeSlot: `${batch.startTime}–${batch.endTime}`,
              offReason: 'NO_DAYS',
            });
          });
          if (session?.cancelled) heldMap.set(batch.id, session.cancellationReason ?? 'Not held');

          if (records.length > 0) foundExisting = true;
          const recordById = new Map(records.map((r) => [r.id, r]));
          const feeExempt = isFeeExemptCentre(centres.find((c) => c.id === batch.centreId)?.centreCode);

          for (const enrollment of enrollments) {
            const s = studentDocMap.get(enrollment.studentId);
            if (!s) { dropped.push(`${enrollment.studentId} (no student record)`); continue; }
            if (s.status !== 'ACTIVE') { dropped.push(`${s.name} (marked ${s.status})`); continue; }

            const r = recordById.get(s.id);
            const slotStart = enrollment.timeSlotStartTime;
            let timeSlot: string;

            if (slotStart) {
              const slotDef = batch.timeSlots.find((ts) => ts.startTime === slotStart);
              timeSlot = slotDef
                ? `${slotDef.startTime}–${slotDef.endTime}`
                : `${slotStart}`;
            } else {
              timeSlot = `${batch.startTime}–${batch.endTime}`;
            }

            // No fee data yet (never synced) reads as paid, not unpaid — an
            // empty register on rollout day would be worse than a long one.
            const feeState: RegisterFeeState = s.feeMonths
              ? registerFeeState({
                  feeMonths: s.feeMonths,
                  enrolledOn: enrollment.startDate,
                  pausedMonths: enrollment.pausedMonths,
                  sessionDate,
                  feeExempt,
                })
              : 'PAID';
            if (!r && feeState === 'PAUSED') { dropped.push(`${s.name} (paused this month)`); continue; }

            const row: QuickRow = {
              key: `${s.id}_${batch.id}`,
              studentId: s.id,
              batchId: batch.id,
              batchName: batch.name,
              attendeeType: (r?.attendeeType ?? 'REGULAR') as AttendeeType,
              displayName: s.name,
              status: r?.status ?? 'PRESENT',
              note: r?.note ?? '',
              timeSlot,
              feeState,
              monthlyFeePaise: enrollment.monthlyFeePaise ?? 0,
            };
            // Already marked (an earlier save) stays put; otherwise only the
            // expected go on the register — the rest wait in "Not paid".
            if (r || isExpectedOnRegister(feeState)) allRows.push(row);
            else offRows.push({ ...row, offReason: 'UNPAID' });
          }

          const regularStudentIds = new Set(enrollments.map((e) => e.studentId));
          const adhocRecords = records.filter(
            (r) => !r.studentId || !regularStudentIds.has(r.studentId),
          );

          for (const r of adhocRecords) {
            const stu = r.studentId ? studentDocMap.get(r.studentId) : undefined;
            const displayName = stu?.name ?? r.walkInName ?? 'Walk-in';

            allRows.push({
              key: `adhoc_${r.id}_${batch.id}`,
              studentId: r.studentId,
              batchId: batch.id,
              batchName: batch.name,
              attendeeType: r.attendeeType,
              displayName,
              status: r.status,
              note: r.note ?? '',
              timeSlot: `${batch.startTime}–${batch.endTime}`,
              walkIn:
                r.attendeeType === 'TRIAL' && !r.studentId
                  ? { name: r.walkInName ?? '', phone: r.walkInPhone ?? '', notes: r.walkInNotes ?? '' }
                  : undefined,
            });
          }
        });

        if (cancelled) return;
        setRows(allRows);
        setOffRegister(offRows.sort((a, b) => a.displayName.localeCompare(b.displayName)));
        setShowOffRegister(false);
        setNotHeld(heldMap);
        setEmptyWhy(whyMap);
        setHasExisting(foundExisting);
        setDroppedNames(dropped);
      } catch (err) {
        if (cancelled) return;
        console.error('[QuickAttendance] roster load failed', err);
        const code = (err as { code?: string })?.code ?? '';
        setLoadError(
          (err as Error)?.message === 'TIMEOUT'
            ? 'The roster is taking too long to load — usually a weak connection. Tap Retry, or move somewhere with better signal.'
            : code === 'permission-denied'
              ? "You don't have access to one of today's batches. Ask your admin to check your assignment."
              : code === 'unavailable'
                ? 'No connection to the server. Tap Retry once you have signal.'
                : (err as Error)?.message || 'Could not load the roster.',
        );
        setRows([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => { cancelled = true; };
  }, [batchKey, sessionDate, dayOfWeek, reloadNonce]);

  /** Rows for batches that are actually running today. */
  const liveRows = useMemo(() => rows.filter((r) => !notHeld.has(r.batchId)), [rows, notHeld]);
  const liveOffRegister = useMemo(
    () => offRegister.filter((r) => !notHeld.has(r.batchId)),
    [offRegister, notHeld],
  );

  const slotGroups = useMemo((): SlotGroup[] => {
    const map = new Map<string, QuickRow[]>();
    liveRows.forEach((r) => {
      const arr = map.get(r.timeSlot) ?? [];
      arr.push(r);
      map.set(r.timeSlot, arr);
    });
    return Array.from(map.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([slotLabel, slotRows]) => ({
        slotLabel,
        slotKey: slotLabel,
        rows: slotRows.sort((a, b) => a.displayName.localeCompare(b.displayName)),
      }));
  }, [liveRows]);

  /** Fill the register from a pasted list (see PasteListPanel). Nothing is saved until Save. */
  function applyPaste(plan: PasteApplyPlan) {
    const centreOf = (batchId: string) => batchesForDay.find((b) => b.id === batchId)?.centreId;
    const present = new Set(plan.presentStudentIds);
    const bringIn = offRegister.filter((r) => plan.bringInKeys.includes(r.key)).map((r) => ({ ...r, status: 'PRESENT' as const }));
    const added: QuickRow[] = plan.addStudents.map(({ student, batchId, timeSlot }) => ({
      key: `${student.id}_${batchId}`,
      studentId: student.id,
      batchId,
      batchName: batchesForDay.find((b) => b.id === batchId)?.name ?? '',
      attendeeType: 'REGULAR',
      displayName: student.name,
      status: 'PRESENT',
      note: 'Not enrolled in this batch — added from a pasted list',
      timeSlot,
    }));
    const trials: QuickRow[] = plan.addTrials.map(({ name, batchId, timeSlot }) => ({
      key: `trial:${name.toLowerCase().replace(/[^a-z]+/g, '-')}_${batchId}`,
      studentId: null,
      batchId,
      batchName: batchesForDay.find((b) => b.id === batchId)?.name ?? '',
      attendeeType: 'TRIAL',
      displayName: name,
      status: 'PRESENT',
      note: '',
      timeSlot,
      walkIn: { name, phone: '' },
    }));
    setOffRegister((prev) => prev.filter((r) => !plan.bringInKeys.includes(r.key)));
    setRows((prev) => {
      const existingKeys = new Set(prev.map((r) => r.key));
      const updated = prev.map((r) => {
        if (r.studentId && present.has(r.studentId)) return { ...r, status: 'PRESENT' as const };
        if (plan.markOthersAbsent && r.attendeeType !== 'TRIAL' && centreOf(r.batchId) === plan.centreId) {
          return { ...r, status: 'ABSENT' as const };
        }
        return r;
      });
      return [...updated, ...[...bringIn, ...added, ...trials].filter((r) => !existingKeys.has(r.key))];
    });
    setShowPaste(false);
    toast.success(`Register filled: ${present.size + bringIn.length + added.length + trials.length} present. Check it, then tap Save.`);
  }

  function cameToday(row: QuickRow) {
    setOffRegister((prev) => prev.filter((r) => r.key !== row.key));
    setRows((prev) => [...prev, { ...row, status: 'PRESENT' }]);
    toast.info(row.offReason === 'NO_DAYS'
      ? `${row.displayName} added. Set their days in Roster so they appear automatically.`
      : `${row.displayName} added — they'll be flagged as attending without a fee.`);
  }

  async function markNotHeld(batch: BatchDocument, reason: string | null) {
    setNotHeldFor(null);
    try {
      await setSessionNotHeld(batch.id, batch.centreId, sessionDate, reason, userId);
      setNotHeld((prev) => {
        const next = new Map(prev);
        if (reason) next.set(batch.id, reason); else next.delete(batch.id);
        return next;
      });
      toast.success(reason ? `${batch.name} marked as not held` : `${batch.name} is back on today's register`);
      onDone?.();
    } catch (err) {
      console.error(err);
      toast.error("Couldn't update the session — check your connection and try again.");
    }
  }

  function patch(key: string, p: Partial<QuickRow>) {
    setRows((prev) => prev.map((r) => (r.key === key ? { ...r, ...p } : r)));
  }

  function removeRow(key: string) {
    setRows((prev) => prev.filter((r) => r.key !== key));
  }

  function toggleSlotCollapse(slotKey: string) {
    setCollapsedSlots((prev) => {
      const next = new Set(prev);
      if (next.has(slotKey)) next.delete(slotKey);
      else next.add(slotKey);
      return next;
    });
  }

  function markAllAs(status: AttendanceStatus) {
    setRows((prev) => prev.map((r) => ({ ...r, status })));
  }

  function markSlotAs(slotKey: string, status: AttendanceStatus) {
    setRows((prev) =>
      prev.map((r) => (r.timeSlot === slotKey ? { ...r, status } : r)),
    );
  }

  function addExistingStudent(student: StudentDocument, type: AttendeeType, batchId: string) {
    if (rows.find((r) => r.studentId === student.id && r.batchId === batchId)) {
      toast.info(`${student.name} is already on the list.`);
      setShowPicker(null);
      return;
    }
    const batch = batchesForDay.find((b) => b.id === batchId);
    if (!batch) return;

    setOffRegister((prev) => prev.filter((r) => r.key !== `${student.id}_${batchId}`));
    setRows((prev) => [
      ...prev,
      {
        key: `${student.id}_${batchId}`,
        studentId: student.id,
        batchId,
        batchName: batch.name,
        attendeeType: type,
        displayName: student.name,
        status: 'PRESENT',
        note: '',
        timeSlot: `${batch.startTime}–${batch.endTime}`,
      },
    ]);
    setShowPicker(null);
  }

  function addTrial(name: string, phone: string, notes: string, batchId: string) {
    if (!name.trim()) {
      toast.error('Name is required for trial.');
      return;
    }
    const batch = batchesForDay.find((b) => b.id === batchId);
    if (!batch) return;

    const phoneSlug = phone.replace(/\D/g, '') || `${Date.now()}`;
    const key = `trial:${phoneSlug}_${batchId}`;
    if (rows.find((r) => r.key === key)) {
      toast.info('That trial entry already exists.');
      return;
    }

    setRows((prev) => [
      ...prev,
      {
        key,
        studentId: null,
        batchId,
        batchName: batch.name,
        attendeeType: 'TRIAL',
        displayName: name.trim(),
        status: 'PRESENT',
        note: '',
        timeSlot: `${batch.startTime}–${batch.endTime}`,
        walkIn: { name: name.trim(), phone: phone.trim(), notes: notes.trim() || undefined },
      },
    ]);
    setShowPicker(null);
  }

  async function handleSave() {
    if (liveRows.length === 0) return;
    setSaving(true);
    setSaveError('');

    try {
      const byBatch = new Map<string, QuickRow[]>();
      liveRows.forEach((r) => {
        const arr = byBatch.get(r.batchId) ?? [];
        arr.push(r);
        byBatch.set(r.batchId, arr);
      });

      // Each batch writes its own session + records, so they save in parallel.
      await Promise.all(Array.from(byBatch).map(async ([batchId, batchRows]) => {
        const batch = batchesForDay.find((b) => b.id === batchId);
        if (!batch) return;

        await getOrCreateSession(batchId, batch.centreId, sessionDate, userId);
        const marks: AttendanceMarkInput[] = batchRows.map((r) => ({
          studentId: r.studentId,
          attendeeType: r.attendeeType,
          status: r.status,
          note: r.note || undefined,
          walkIn: r.walkIn,
          feeState: r.feeState,
          // A walk-in added without a phone needs its own record id, or two of
          // them saved together would land on the same record.
          ...(r.walkIn && !r.walkIn.phone.replace(/\D/g, '')
            ? { recordId: `trial_${r.walkIn.name.toLowerCase().replace(/[^a-z]+/g, '-')}` }
            : {}),
        }));
        await saveAttendanceMarks(batchId, sessionDate, sessionDate, marks, userId);
      }));

      toast.success(`Attendance saved for ${liveRows.length} students across ${byBatch.size} batch${byBatch.size !== 1 ? 'es' : ''}`);
      setSavedAt(new Date());
      setHasExisting(true);
      onDone?.();
    } catch (err) {
      console.error(err);
      // A 3-second toast is not enough to act on, and "Failed to save
      // attendance" is the same message whether the coach was signed out,
      // offline, or denied by the rules. Show what actually went wrong, and
      // leave it on screen next to the button that failed.
      const code = (err as { code?: string })?.code ?? '';
      const detail =
        code === 'permission-denied'
          ? "You don't have permission to mark this batch. Ask your admin to assign you to it."
          : code === 'unavailable' || code === 'deadline-exceeded'
            ? 'No connection to the server. Your marks are still on screen — try again once you have signal.'
            : (err as Error)?.message || 'Unknown error';
      setSaveError(detail);
      toast.error('Attendance not saved');
    } finally {
      setSaving(false);
    }
  }

  const counts = useMemo(() => {
    return liveRows.reduce(
      (acc, r) => {
        acc[r.status] = (acc[r.status] ?? 0) + 1;
        return acc;
      },
      {} as Record<AttendanceStatus, number>,
    );
  }, [liveRows]);

  return (
    <div className="space-y-5">
      {/* Date selector */}
      {/* Stacks on a phone. Side by side, the date field is a fixed 176px next
          to a flex-1 sibling — but an iOS date input will not shrink below the
          intrinsic width of its own locale format, so it overflows and the day
          label lands on top of it. */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
        <div className="w-full sm:w-44">
          <label className="label">Date</label>
          <input
            type="date"
            value={sessionDate}
            onChange={(e) => setSessionDate(e.target.value)}
            className="input w-full min-w-0"
            disabled={saving}
          />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-brand-secondary">
            {DAY_OF_WEEK_LABELS[dayOfWeek]}
          </p>
          <p className="text-xs text-gray-400">
            {batchesForDay.length} batch{batchesForDay.length !== 1 ? 'es' : ''} scheduled
            {liveRows.length > 0 && ` · ${liveRows.length} students`}
          </p>
        </div>
      </div>

      {closedHere.map(([id, { name, closure }]) => (
        <p key={id} className="rounded-lg bg-slate-100 px-3 py-2 text-xs text-slate-700">
          <strong>{name}</strong> is closed ({closure.reason.toLowerCase()}) until{' '}
          {new Date(`${closure.to}T12:00:00`).toLocaleDateString('en-IN', { day: 'numeric', month: 'long' })} — no attendance to mark there.
        </p>
      ))}

      {hasExisting && (
        <p className="text-xs text-yellow-600">
          Attendance was already recorded for some batches. You are editing existing records.
        </p>
      )}

      {droppedNames.length > 0 && (
        <div className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
          <p className="font-semibold">
            {droppedNames.length} enrolled student{droppedNames.length === 1 ? '' : 's'} not shown
          </p>
          <p className="mt-0.5">{droppedNames.join(' · ')}</p>
        </div>
      )}

      {/* Today's sessions — a session that didn't happen is marked, not left missing */}
      {batchesForDay.length > 0 && !loading && (
        <div className="space-y-1.5">
          {batchesForDay.map((b) => {
            const reason = notHeld.get(b.id);
            return (
              <div key={b.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-gray-100 px-3 py-2">
                <div className="min-w-0 text-xs">
                  <p>
                    <span className="font-medium text-brand-secondary">{b.name}</span>
                    <span className="ml-1 text-gray-400">{b.startTime}–{b.endTime}</span>
                  </p>
                  {!reason && emptyWhy.get(b.id) && (
                    <p className="mt-0.5 text-amber-700">{emptyWhy.get(b.id)}</p>
                  )}
                </div>
                {reason ? (
                  <span className="flex items-center gap-2">
                    <span className="rounded-full bg-gray-100 px-2 py-0.5 text-[11px] font-medium text-gray-600">Not held · {reason}</span>
                    <button type="button" onClick={() => markNotHeld(b, null)} className="flex items-center gap-1 text-[11px] font-medium text-brand-primary" disabled={saving}>
                      <Undo2 size={12} /> Undo
                    </button>
                  </span>
                ) : notHeldFor === b.id ? (
                  <span className="flex flex-wrap items-center gap-1">
                    {SESSION_NOT_HELD_REASONS.map((r) => (
                      <button key={r} type="button" onClick={() => markNotHeld(b, r)} className="rounded-full border border-gray-200 px-2 py-0.5 text-[11px] text-gray-600 hover:bg-gray-50">
                        {r}
                      </button>
                    ))}
                    <button type="button" onClick={() => setNotHeldFor(null)} className="btn-ghost p-1"><X size={12} /></button>
                  </span>
                ) : (
                  <button type="button" onClick={() => setNotHeldFor(b.id)} className="flex items-center gap-1 text-[11px] font-medium text-gray-500 hover:text-gray-700" disabled={saving}>
                    <Ban size={12} /> Not held today?
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Quick "mark all" */}
      {liveRows.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-gray-500">Mark all:</span>
          {STATUS_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              onClick={() => markAllAs(opt.value)}
              className={cn('rounded border px-2 py-1 text-xs font-medium transition-colors', opt.color)}
              disabled={saving}
            >
              {opt.label}
            </button>
          ))}
        </div>
      )}

      {/* Roster grouped by time slot */}
      {loadError ? (
        <div className="rounded-lg border border-red-200 bg-red-50 p-4">
          <p className="text-sm font-semibold text-red-800">Couldn&apos;t load the roster</p>
          <p className="mt-1 text-xs leading-relaxed text-red-700">{loadError}</p>
          <button
            type="button"
            onClick={() => setReloadNonce((n) => n + 1)}
            className="mt-3 rounded-lg bg-red-600 px-4 py-2 text-xs font-semibold text-white"
          >
            Retry
          </button>
        </div>
      ) : loading ? (
        <div className="space-y-3">
          {[1, 2, 3].map((i) => (
            <div key={i} className="h-16 animate-pulse rounded-lg bg-gray-100" />
          ))}
        </div>
      ) : liveRows.length === 0 ? (
        <p className="py-6 text-center text-sm text-gray-400">
          {batchesForDay.length === 0
            ? 'No batches scheduled for this day.'
            : batchesForDay.every((b) => notHeld.has(b.id))
              ? 'All sessions today are marked as not held.'
              : 'No paid students expected today.'}
        </p>
      ) : (
        <div className="space-y-4">
          {slotGroups.map((group) => {
            const collapsed = collapsedSlots.has(group.slotKey);
            const slotCounts = group.rows.reduce(
              (acc, r) => {
                acc[r.status] = (acc[r.status] ?? 0) + 1;
                return acc;
              },
              {} as Record<string, number>,
            );

            return (
              <div key={group.slotKey} className="rounded-lg border border-gray-200">
                {/* Slot header */}
                <button
                  type="button"
                  onClick={() => toggleSlotCollapse(group.slotKey)}
                  className="flex w-full items-center justify-between rounded-t-lg bg-gray-50 px-4 py-2.5"
                >
                  <div className="flex items-center gap-3">
                    <span className="text-sm font-semibold text-brand-secondary">
                      {group.slotLabel}
                    </span>
                    <span className="rounded-full bg-white px-2 py-0.5 text-xs font-medium text-gray-600 shadow-sm">
                      {group.rows.length} student{group.rows.length !== 1 ? 's' : ''}
                    </span>
                    {(slotCounts.ABSENT ?? 0) > 0 && (
                      <span className="rounded-full bg-red-100 px-2 py-0.5 text-[10px] font-medium text-red-700">
                        {slotCounts.ABSENT} absent
                      </span>
                    )}
                  </div>
                  {collapsed ? <ChevronDown size={16} className="text-gray-400" /> : <ChevronUp size={16} className="text-gray-400" />}
                </button>

                {!collapsed && (
                  <div className="p-3">
                    {/* Per-slot mark all */}
                    <div className="mb-2 flex flex-wrap gap-1">
                      {STATUS_OPTIONS.map((opt) => (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() => markSlotAs(group.slotKey, opt.value)}
                          className={cn('rounded border px-1.5 py-0.5 text-[10px] font-medium', opt.color)}
                          disabled={saving}
                        >
                          All {opt.label}
                        </button>
                      ))}
                    </div>

                    <div className="space-y-1.5">
                      {group.rows.map((row) => (
                        <div
                          key={row.key}
                          className={cn(
                            'flex flex-col gap-1.5 rounded-lg border p-2.5 sm:flex-row sm:items-center',
                            row.status === 'PRESENT'
                              ? 'border-green-100 bg-green-50/30'
                              : row.status === 'ABSENT'
                                ? 'border-red-100 bg-red-50/30'
                                : 'border-gray-100',
                          )}
                        >
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-1.5">
                              <p className="truncate text-sm font-medium text-brand-secondary">
                                {row.displayName}
                              </p>
                              {row.feeState && FEE_TAG[row.feeState] && (
                                <span className={cn('shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium', FEE_TAG[row.feeState]![1])}>
                                  {FEE_TAG[row.feeState]![0]}
                                </span>
                              )}
                              {row.studentId && row.feeState && CASH_STATES.includes(row.feeState) && (
                                <button
                                  type="button"
                                  onClick={() => setCashFor(row)}
                                  disabled={saving}
                                  className="shrink-0 rounded-full border border-emerald-300 bg-white px-2 py-0.5 text-[10px] font-semibold text-emerald-700 hover:bg-emerald-50"
                                >
                                  ₹ Cash
                                </button>
                              )}
                              {row.attendeeType !== 'REGULAR' && (
                                <span className={cn(
                                  'shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium',
                                  row.attendeeType === 'MAKEUP' ? 'bg-purple-100 text-purple-700' :
                                  row.attendeeType === 'EXTRA' ? 'bg-indigo-100 text-indigo-700' :
                                  'bg-pink-100 text-pink-700',
                                )}>
                                  {row.attendeeType}
                                </span>
                              )}
                            </div>
                            {row.walkIn?.phone && (
                              <p className="text-xs text-gray-400">{row.walkIn.phone}</p>
                            )}
                          </div>

                          {/* Status toggle — simplified: tap toggles PRESENT ↔ ABSENT, long press shows all options */}
                          <div className="flex items-center gap-1.5">
                            {STATUS_OPTIONS.map((opt) => (
                              <button
                                key={opt.value}
                                type="button"
                                onClick={() => patch(row.key, { status: opt.value })}
                                disabled={saving}
                                className={cn(
                                  'flex items-center gap-0.5 rounded-full border px-2 py-1 text-xs font-medium transition-colors',
                                  row.status === opt.value
                                    ? opt.color
                                    : 'border-gray-200 text-gray-400 hover:border-gray-300',
                                )}
                              >
                                {opt.icon}
                                <span className="hidden sm:inline">{opt.label}</span>
                              </button>
                            ))}

                            {row.attendeeType !== 'REGULAR' && (
                              <button
                                type="button"
                                onClick={() => removeRow(row.key)}
                                className="btn-ghost p-1 text-red-400 hover:text-red-600"
                                disabled={saving}
                              >
                                <Trash2 size={14} />
                              </button>
                            )}
                          </div>

                          {row.status !== 'PRESENT' && (
                            <input
                              type="text"
                              placeholder="Note"
                              value={row.note}
                              onChange={(e) => patch(row.key, { note: e.target.value })}
                              className="input mt-1 py-1 text-xs sm:mt-0 sm:w-36"
                              disabled={saving}
                            />
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Enrolled but not expected today (no fee, or no days set) — one tap away if they came */}
      {!loading && !loadError && liveOffRegister.length > 0 && (
        <div className="rounded-lg border border-dashed border-gray-300">
          <button
            type="button"
            onClick={() => setShowOffRegister((v) => !v)}
            className="flex w-full items-center justify-between px-4 py-2.5 text-left"
          >
            <span className="text-sm font-medium text-gray-600">
              Not on today&apos;s register
              <span className="ml-2 rounded-full bg-gray-100 px-2 py-0.5 text-xs text-gray-500">{liveOffRegister.length}</span>
            </span>
            {showOffRegister ? <ChevronUp size={16} className="text-gray-400" /> : <ChevronDown size={16} className="text-gray-400" />}
          </button>
          {showOffRegister && (
            <div className="space-y-1.5 border-t border-gray-100 p-3">
              <p className="text-xs text-gray-500">
                Enrolled, but not expected today — so they won&apos;t be marked absent.
                If one of them came, tap <strong>Came today</strong> and they&apos;ll be recorded.
              </p>
              {liveOffRegister.map((row) => (
                <div key={row.key} className="flex items-center justify-between gap-2 rounded-lg bg-gray-50 px-3 py-2">
                  <p className="min-w-0 truncate text-sm text-gray-700">
                    {row.displayName}
                    <span className={cn('ml-1.5 text-xs', row.offReason === 'NO_DAYS' ? 'text-amber-700' : 'text-gray-400')}>
                      {row.offReason === 'NO_DAYS'
                        ? 'Days not set in Roster'
                        : row.feeState === 'PAID'
                          ? 'Cash recorded'
                          : `Not paid for ${formatMonthLabel(sessionDate.slice(0, 7))}`}
                    </span>
                  </p>
                  {row.studentId && row.offReason === 'UNPAID' && row.feeState !== 'PAID' && (
                    <button
                      type="button"
                      onClick={() => setCashFor(row)}
                      className="shrink-0 rounded-full border border-emerald-300 bg-white px-2.5 py-1 text-xs font-medium text-emerald-700 hover:bg-emerald-50"
                      disabled={saving}
                    >
                      ₹ Cash
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => cameToday(row)}
                    className="shrink-0 rounded-full border border-green-300 bg-white px-2.5 py-1 text-xs font-medium text-green-700 hover:bg-green-50"
                    disabled={saving}
                  >
                    Came today
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {cashFor && cashFor.studentId && (
        <CashDialog
          studentId={cashFor.studentId}
          studentName={cashFor.displayName}
          batchId={cashFor.batchId}
          month={sessionDate.slice(0, 7)}
          monthlyFeePaise={cashFor.monthlyFeePaise ?? 0}
          onClose={() => setCashFor(null)}
          onRecorded={() => {
            const key = cashFor.key;
            setRows((prev) => prev.map((r) => (r.key === key ? { ...r, feeState: 'PAID' } : r)));
            setOffRegister((prev) => prev.map((r) => (r.key === key ? { ...r, feeState: 'PAID' } : r)));
            setCashFor(null);
          }}
        />
      )}

      {/* Add attendee */}
      {batchesForDay.length > 0 && (
        <div className="flex flex-wrap gap-2 border-t border-gray-100 pt-3">
          <button
            type="button"
            onClick={() => {
              setPickerBatchId(batchesForDay[0]?.id ?? '');
              setShowPicker('student');
            }}
            className="btn-secondary text-xs"
            disabled={saving}
          >
            <UserPlus size={14} /> Add student (makeup / extra)
          </button>
          <button
            type="button"
            onClick={() => {
              setPickerBatchId(batchesForDay[0]?.id ?? '');
              setShowPicker('trial');
            }}
            className="btn-secondary text-xs"
            disabled={saving}
          >
            <Sparkles size={14} /> Add trial / walk-in
          </button>
          <button
            type="button"
            onClick={() => setShowPaste(true)}
            className="btn-secondary text-xs"
            disabled={saving || loading}
          >
            <ClipboardPaste size={14} /> Paste a list
          </button>
        </div>
      )}

      {showPaste && (
        <PasteListPanel
          batches={batchesForDay}
          sessionDate={sessionDate}
          registerRows={rows.filter((r) => r.studentId).map((r) => ({ key: r.key, studentId: r.studentId!, displayName: r.displayName, batchId: r.batchId }))}
          offRows={offRegister.filter((r) => r.studentId).map((r) => ({ key: r.key, studentId: r.studentId!, displayName: r.displayName, batchId: r.batchId }))}
          onChangeDate={(d) => setSessionDate(d)}
          onApply={applyPaste}
          onClose={() => setShowPaste(false)}
        />
      )}

      {/* Summary & save */}
      {liveRows.length > 0 && (
        <div className="flex items-center justify-between border-t border-gray-100 pt-4">
          <div className="flex flex-wrap gap-3 text-xs text-gray-500">
            <span className="text-green-600">{counts.PRESENT ?? 0} present</span>
            <span className="text-yellow-600">{counts.LATE ?? 0} late</span>
            <span className="text-red-600">{counts.ABSENT ?? 0} absent</span>
            <span className="text-blue-600">{counts.EXCUSED ?? 0} excused</span>
            <span className="text-gray-500">{liveRows.length} total</span>
          </div>
          <button onClick={handleSave} disabled={saving || liveRows.length === 0} className="btn-primary">
            {saving
              ? `Saving ${liveRows.length}…`
              : hasExisting ? 'Update Attendance' : 'Save Attendance'}
          </button>
        </div>
      )}

      {saveError && (
        <div className="rounded-lg border border-red-200 bg-red-50 p-3">
          <p className="text-xs font-semibold text-red-800">Attendance was not saved</p>
          <p className="mt-1 text-xs text-red-700">{saveError}</p>
          <button
            type="button"
            onClick={handleSave}
            disabled={saving}
            className="mt-2 rounded bg-red-600 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-60"
          >
            Try again
          </button>
        </div>
      )}

      {savedAt && !saveError && (
        <p className="text-center text-xs text-green-700">
          Saved at {savedAt.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })}.
        </p>
      )}

      {/* Picker modals */}
      {showPicker === 'student' && (
        <StudentPickerWithBatch
          batches={batchesForDay}
          defaultBatchId={pickerBatchId}
          excludeKeys={new Set(rows.map((r) => r.key))}
          onPick={(student, type, batchId) => addExistingStudent(student, type, batchId)}
          onClose={() => setShowPicker(null)}
        />
      )}
      {showPicker === 'trial' && (
        <TrialDialogWithBatch
          batches={batchesForDay}
          defaultBatchId={pickerBatchId}
          onAdd={(name, phone, notes, batchId) => addTrial(name, phone, notes, batchId)}
          onClose={() => setShowPicker(null)}
        />
      )}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Student Picker with batch selection

interface StudentPickerWithBatchProps {
  batches: BatchDocument[];
  defaultBatchId: string;
  excludeKeys: Set<string>;
  onPick: (s: StudentDocument, type: AttendeeType, batchId: string) => void;
  onClose: () => void;
}

function StudentPickerWithBatch({ batches, defaultBatchId, excludeKeys, onPick, onClose }: StudentPickerWithBatchProps) {
  const [students, setStudents] = useState<StudentDocument[]>([]);
  const [search, setSearch] = useState('');
  const [type, setType] = useState<AttendeeType>('MAKEUP');
  const [batchId, setBatchId] = useState(defaultBatchId);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    getAllStudents()
      .then((all) => setStudents(all.filter((s) => s.status === 'ACTIVE')))
      .catch((err) => { console.error(err); toast.error('Failed to load students'); })
      .finally(() => setLoading(false));
  }, []);

  const matches = useMemo(() => {
    let filtered = students.filter((s) => !excludeKeys.has(`${s.id}_${batchId}`));
    if (search.trim()) {
      const q = search.toLowerCase();
      filtered = filtered.filter(
        (s) => s.name.toLowerCase().includes(q) || s.guardianName.toLowerCase().includes(q) || s.phone?.includes(q),
      );
    }
    return filtered.slice(0, 20);
  }, [students, search, excludeKeys, batchId]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="w-full max-w-md rounded-lg bg-white shadow-xl">
        <div className="flex items-center justify-between border-b border-gray-100 p-3">
          <h3 className="text-sm font-semibold text-brand-secondary">Add student to roster</h3>
          <button onClick={onClose} className="btn-ghost p-1.5"><X size={16} /></button>
        </div>
        <div className="p-3 space-y-2">
          {batches.length > 1 && (
            <select value={batchId} onChange={(e) => setBatchId(e.target.value)} className="input text-sm">
              {batches.map((b) => (
                <option key={b.id} value={b.id}>{b.name}</option>
              ))}
            </select>
          )}
          <div className="flex gap-2">
            <button type="button" onClick={() => setType('MAKEUP')} className={cn('flex-1 rounded border px-2 py-1 text-xs', type === 'MAKEUP' ? 'border-purple-300 bg-purple-50 text-purple-700' : 'border-gray-200 text-gray-500')}>
              Makeup
            </button>
            <button type="button" onClick={() => setType('EXTRA')} className={cn('flex-1 rounded border px-2 py-1 text-xs', type === 'EXTRA' ? 'border-indigo-300 bg-indigo-50 text-indigo-700' : 'border-gray-200 text-gray-500')}>
              Extra session
            </button>
          </div>
          <input type="text" placeholder="Search by name, guardian, phone…" value={search} onChange={(e) => setSearch(e.target.value)} className="input" autoFocus />
          <div className="max-h-80 space-y-1 overflow-y-auto">
            {loading ? (
              <p className="py-4 text-center text-xs text-gray-400">Loading…</p>
            ) : matches.length === 0 ? (
              <p className="py-4 text-center text-xs text-gray-400">No matches</p>
            ) : (
              matches.map((s) => (
                <button key={s.id} type="button" onClick={() => onPick(s, type, batchId)} className="w-full rounded p-2 text-left text-sm hover:bg-gray-50">
                  <p className="font-medium text-brand-secondary">{s.name}</p>
                  <p className="text-xs text-gray-400">{s.guardianName} {s.phone && `· ${s.phone}`}</p>
                </button>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Trial Dialog with batch selection

interface TrialDialogWithBatchProps {
  batches: BatchDocument[];
  defaultBatchId: string;
  onAdd: (name: string, phone: string, notes: string, batchId: string) => void;
  onClose: () => void;
}

function TrialDialogWithBatch({ batches, defaultBatchId, onAdd, onClose }: TrialDialogWithBatchProps) {
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [notes, setNotes] = useState('');
  const [batchId, setBatchId] = useState(defaultBatchId);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="w-full max-w-md rounded-lg bg-white shadow-xl">
        <div className="flex items-center justify-between border-b border-gray-100 p-3">
          <h3 className="text-sm font-semibold text-brand-secondary">Add trial / walk-in</h3>
          <button onClick={onClose} className="btn-ghost p-1.5"><X size={16} /></button>
        </div>
        <div className="space-y-3 p-3">
          {batches.length > 1 && (
            <div>
              <label className="label">Batch</label>
              <select value={batchId} onChange={(e) => setBatchId(e.target.value)} className="input text-sm">
                {batches.map((b) => (
                  <option key={b.id} value={b.id}>{b.name}</option>
                ))}
              </select>
            </div>
          )}
          <div>
            <label className="label">Name</label>
            <input autoFocus value={name} onChange={(e) => setName(e.target.value)} className="input" placeholder="Trial attendee's name" />
          </div>
          <div>
            <label className="label">Phone</label>
            <input value={phone} onChange={(e) => setPhone(e.target.value)} className="input" placeholder="+91 98765 43210" />
          </div>
          <div>
            <label className="label">Notes (optional)</label>
            <input value={notes} onChange={(e) => setNotes(e.target.value)} className="input" placeholder="How did they hear about us?" />
          </div>
        </div>
        <div className="flex justify-end gap-2 border-t border-gray-100 p-3">
          <button onClick={onClose} className="btn-secondary text-xs">Cancel</button>
          <button onClick={() => onAdd(name, phone, notes, batchId)} className="btn-primary text-xs">Add</button>
        </div>
      </div>
    </div>
  );
}
