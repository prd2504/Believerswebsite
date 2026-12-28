/**
 * Student management page — list students with search/filter, create/edit/delete,
 * plus a per-row "Enrol" action that opens the EnrollmentDialog.
 */

import { useState, useEffect, useCallback, useMemo } from 'react';
import { Plus, Users, Search, UserPlus, Download, Link2 } from 'lucide-react';
import { toast } from 'sonner';
import { useAuth } from '@/hooks/useAuth';
import {
  getAllStudents,
  createStudent,
  updateStudent,
  deleteStudent,
  changeStudentStatus,
} from '@/services/studentService';
import { getAllCentres } from '@/services/centreService';
import { getAllBatches } from '@/services/batchService';
import { getEnrollmentsByStudent } from '@/services/enrollmentService';
import { StudentCard } from '@/components/students/StudentCard';
import { StudentForm } from '@/components/students/StudentForm';
import { EnrollmentDialog } from '@/components/students/EnrollmentDialog';
import { StatusChangeDialog } from '@/components/students/StatusChangeDialog';
import { EmptyState } from '@/components/common/EmptyState';
import { CardSkeleton } from '@/components/common/LoadingSkeleton';
import { exportStudentsCsv } from '@/lib/csv';
import { FeeLinkDialog, CentreFeeLinksDialog } from '@/components/students/FeeLinkDialog';
import type { StudentDocument, CentreDocument, BatchDocument, StudentStatus } from '@bba/shared';
import type { StudentFormValues } from '@/lib/schemas/studentSchema';

type Mode = 'list' | 'create' | 'edit';

export default function StudentsPage() {
  const { profile } = useAuth();
  const [students, setStudents] = useState<StudentDocument[]>([]);
  const [centres, setCentres] = useState<CentreDocument[]>([]);
  const [batches, setBatches] = useState<BatchDocument[]>([]);
  const [loading, setLoading] = useState(true);
  const [mode, setMode] = useState<Mode>('list');
  const [editTarget, setEditTarget] = useState<StudentDocument | null>(null);
  const [enrolTarget, setEnrolTarget] = useState<StudentDocument | null>(null);
  const [statusTarget, setStatusTarget] = useState<StudentDocument | null>(null);
  const [busy, setBusy] = useState(false);

  // Filters
  const [search, setSearch] = useState('');
  const [centreFilter, setCentreFilter] = useState('');
  const [feeLinkFor, setFeeLinkFor] = useState<StudentDocument | null>(null);
  const [showCentreLinks, setShowCentreLinks] = useState(false);
  const [statusFilter, setStatusFilter] = useState('');
  const [levelFilter, setLevelFilter] = useState('');

  const centreMap = useMemo(() => {
    const m = new Map<string, string>();
    centres.forEach((c) => m.set(c.id, c.name));
    return m;
  }, [centres]);

  const batchMap = useMemo(() => {
    const m = new Map<string, string>();
    batches.forEach((b) => m.set(b.id, b.name));
    return m;
  }, [batches]);

  const filtered = useMemo(() => {
    let result = students;
    if (search) {
      const q = search.toLowerCase();
      result = result.filter(
        (s) =>
          s.name.toLowerCase().includes(q) ||
          s.guardianName.toLowerCase().includes(q) ||
          s.phone?.includes(q) ||
          s.email?.toLowerCase().includes(q),
      );
    }
    if (centreFilter) result = result.filter((s) => s.primaryCentreId === centreFilter);
    if (statusFilter) result = result.filter((s) => s.status === statusFilter);
    if (levelFilter) result = result.filter((s) => s.level === levelFilter);
    return result;
  }, [students, search, centreFilter, statusFilter, levelFilter]);

  const load = useCallback(async () => {
    try {
      setLoading(true);
      const [sData, cData, bData] = await Promise.all([
        getAllStudents(),
        getAllCentres(),
        getAllBatches(),
      ]);
      setStudents(sData);
      setCentres(cData);
      setBatches(bData);
    } catch (err) {
      console.error(err);
      toast.error('Failed to load students');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  // ── CRUD handlers ──

  const handleCreate = async (values: StudentFormValues) => {
    if (!profile) return;
    setBusy(true);
    try {
      const newId = await createStudent(values, profile.id);
      toast.success('Student created — now pick a batch to enrol them.');
      setMode('list');
      // Reload data, then immediately open enrolment dialog for the new student
      const [sData, cData, bData] = await Promise.all([
        getAllStudents(),
        getAllCentres(),
        getAllBatches(),
      ]);
      setStudents(sData);
      setCentres(cData);
      setBatches(bData);
      const created = sData.find((s) => s.id === newId);
      if (created) setEnrolTarget(created);
    } catch (err) {
      console.error(err);
      toast.error('Failed to create student');
    } finally {
      setBusy(false);
    }
  };

  const handleUpdate = async (values: StudentFormValues) => {
    if (!profile || !editTarget) return;
    setBusy(true);
    try {
      await updateStudent(editTarget.id, values, profile.id);
      toast.success('Student updated');
      // Changing the centre doesn't move the student's batch. Say so, or they
      // stay on the old centre's register and are priced from its plans.
      if (values.primaryCentreId !== editTarget.primaryCentreId) {
        const left = (await getEnrollmentsByStudent(editTarget.id).catch(() => []))
          .filter((e) => e.status === 'ACTIVE' && e.centreId !== values.primaryCentreId);
        if (left.length) {
          const names = left.map((e) => batches.find((b) => b.id === e.batchId)?.name ?? 'a batch').join(', ');
          toast.warning(
            `${values.name} is still enrolled in ${names}. In Roster, end that enrolment and enrol them in a batch at the new centre — until then they stay on the old register.`,
            { duration: 15_000 },
          );
        }
      }
      setMode('list');
      setEditTarget(null);
      await load();
    } catch (err) {
      console.error(err);
      toast.error('Failed to update student');
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (student: StudentDocument) => {
    if (student.batchIds.length > 0) {
      toast.error('End all enrolments before deleting this student.');
      return;
    }
    if (!confirm(`Delete "${student.name}"? This cannot be undone.`)) return;
    try {
      await deleteStudent(student.id);
      toast.success('Student deleted');
      await load();
    } catch (err) {
      console.error(err);
      toast.error('Failed to delete student');
    }
  };

  const handleEdit = (student: StudentDocument) => {
    setEditTarget(student);
    setMode('edit');
  };

  const handleChangeStatus = async (newStatus: StudentStatus, reason: string) => {
    if (!profile || !statusTarget) return;
    try {
      await changeStudentStatus(statusTarget.id, newStatus, reason || null, profile.id);
      toast.success(`${statusTarget.name} is now ${newStatus.replace('_', ' ')}`);
      setStatusTarget(null);
      await load();
    } catch (err) {
      console.error(err);
      toast.error('Failed to update status');
    }
  };

  function studentToFormValues(s: StudentDocument): Partial<StudentFormValues> {
    return {
      name: s.name,
      phone: s.phone ?? '',
      email: s.email ?? '',
      level: s.level,
      primaryCentreId: s.primaryCentreId,
    };
  }

  function handleExport() {
    if (filtered.length === 0) {
      toast.info('Nothing to export.');
      return;
    }
    exportStudentsCsv(filtered, centreMap);
    toast.success(`Exported ${filtered.length} students`);
  }

  // ── Create / Edit view ──

  if (mode === 'create') {
    return (
      <div className="mx-auto max-w-2xl">
        <h1 className="mb-6 text-xl font-bold text-brand-secondary">Add New Student</h1>
        <div className="card">
          <StudentForm
            centres={centres}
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
        <h1 className="mb-6 text-xl font-bold text-brand-secondary">Edit Student</h1>
        <div className="card">
          <StudentForm
            centres={centres}
            initialValues={studentToFormValues(editTarget)}
            onSubmit={handleUpdate}
            onCancel={() => { setMode('list'); setEditTarget(null); }}
            busy={busy}
          />
        </div>
      </div>
    );
  }

  // ── List view ──

  const hasFilters = !!(search || centreFilter || statusFilter || levelFilter);

  return (
    <div>
      {/* Header */}
      <div className="mb-6 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-xl font-bold text-brand-secondary">Students</h1>
          <p className="text-sm text-gray-500">
            {filtered.length} student{filtered.length !== 1 ? 's' : ''}
            {hasFilters ? ' matching filters' : ' total'}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            onClick={() => {
              if (!centreFilter) { toast.info('Pick a centre in the filter first, then tap Fee links.'); return; }
              if (!centres.find((x) => x.id === centreFilter)?.centreCode) { toast.error('This centre has no centre code, so it has no fees page.'); return; }
              setShowCentreLinks(true);
            }}
            className="btn-secondary"
            title="Personal fee links for every student at the selected centre"
          >
            <Link2 size={16} /> Fee links
          </button>
          <button onClick={handleExport} className="btn-secondary" title="Export visible rows to CSV">
            <Download size={16} /> Export CSV
          </button>
          <button onClick={() => setMode('create')} className="btn-primary">
            <Plus size={16} /> Add Student
          </button>
        </div>
      </div>

      {/* Search & filters */}
      <div className="mb-5 flex flex-col gap-3 sm:flex-row sm:items-center">
        <div className="relative flex-1">
          <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
          <input
            type="text"
            placeholder="Search by name, guardian, phone, email…"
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
          <option value="ACTIVE">Active</option>
          <option value="DORMANT">Dormant</option>
          <option value="ON_HOLD">On Hold</option>
          <option value="GRADUATED">Graduated</option>
          <option value="LEFT">Left</option>
        </select>
        <select value={levelFilter} onChange={(e) => setLevelFilter(e.target.value)} className="input w-auto py-2 text-sm">
          <option value="">All Levels</option>
          <option value="BEGINNER">Beginner</option>
          <option value="INTERMEDIATE">Intermediate</option>
          <option value="ADVANCED">Advanced</option>
        </select>
      </div>

      {/* Content */}
      {loading ? (
        <CardSkeleton count={6} />
      ) : filtered.length === 0 ? (
        <EmptyState
          icon={<Users size={48} />}
          title={
            hasFilters
              ? 'No students match your filters'
              : centres.length === 0
                ? 'Add a centre first'
                : 'No students yet'
          }
          description={
            hasFilters
              ? 'Try adjusting your search or filter criteria.'
              : centres.length === 0
                ? 'You need at least one centre before enrolling students.'
                : 'Add your first student to start managing enrolments.'
          }
          action={
            !hasFilters && centres.length > 0 ? (
              <button onClick={() => setMode('create')} className="btn-primary">
                <Plus size={16} /> Add your first student
              </button>
            ) : undefined
          }
        />
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {filtered.map((s) => (
            <div key={s.id} className="space-y-1">
              <StudentCard
                student={s}
                centreName={centreMap.get(s.primaryCentreId)}
                batchNames={s.batchIds.map((id) => batchMap.get(id)).filter(Boolean) as string[]}
                onEdit={handleEdit}
                onDelete={handleDelete}
                onChangeStatus={setStatusTarget}
              />
              <div className="flex gap-1">
                <button
                  onClick={() => setEnrolTarget(s)}
                  className="flex flex-1 items-center justify-center gap-1 rounded-lg border border-dashed border-gray-200 py-1.5 text-xs text-gray-500 hover:border-brand-primary hover:text-brand-primary"
                >
                  <UserPlus size={12} /> Enrol in batch
                </button>
                <button
                  onClick={() => setFeeLinkFor(s)}
                  className="flex flex-1 items-center justify-center gap-1 rounded-lg border border-dashed border-gray-200 py-1.5 text-xs text-gray-500 hover:border-brand-primary hover:text-brand-primary"
                >
                  <Link2 size={12} /> Fee link
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {feeLinkFor && (
        <FeeLinkDialog
          studentId={feeLinkFor.id}
          studentName={feeLinkFor.name}
          phone={feeLinkFor.phone ?? null}
          onClose={() => setFeeLinkFor(null)}
        />
      )}

      {showCentreLinks && centreFilter && (() => {
        const c = centres.find((x) => x.id === centreFilter);
        return c?.centreCode ? (
          <CentreFeeLinksDialog centreCode={c.centreCode} centreName={c.name} onClose={() => setShowCentreLinks(false)} />
        ) : null;
      })()}

      {statusTarget && (
        <StatusChangeDialog
          student={statusTarget}
          onClose={() => setStatusTarget(null)}
          onConfirm={handleChangeStatus}
        />
      )}

      {enrolTarget && profile && (
        <EnrollmentDialog
          student={enrolTarget}
          batches={batches.filter(
            (b) => b.centreId === enrolTarget.primaryCentreId && b.status === 'ACTIVE',
          )}
          userId={profile.id}
          onClose={() => setEnrolTarget(null)}
          onEnrolled={async () => {
            setEnrolTarget(null);
            await load();
          }}
        />
      )}
    </div>
  );
}
