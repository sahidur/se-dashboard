'use client';

import { useState, useEffect, useCallback, useMemo } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { Header } from '@/components/layout/header';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Modal } from '@/components/ui/modal';
import { Badge } from '@/components/ui/badge';
import {
  Plus,
  Edit,
  Trash2,
  User,
  GraduationCap,
  Wallet,
  Percent,
  CalendarCheck,
  ClipboardList,
  History,
  School as SchoolIcon,
} from 'lucide-react';
import api, { getErrorMessage } from '@/lib/api';
import { formatDate } from '@/lib/utils';
import { Select, useAcademicYears, monthName, formatBDT, feeStatusBadge } from '@/components/fee/filters';

interface StudentDetail {
  id: string;
  admissionNumber: string;
  name: string;
  dateOfBirth: string | null;
  gender: string | null;
  guardianName: string | null;
  guardianPhone: string | null;
  address: string | null;
  status: string;
  statusDate: string | null;
  statusComment: string | null;
  rollNumber: number | null;
  admissionDate: string | null;
  isPwd: boolean | null;
  isEthnic: boolean | null;
  religion: string | null;
  school: { id: string; name: string } | null;
  schoolClass: { id: string; name: string } | null;
  section: { id: string; name: string } | null;
  academicYear: { id: string; name: string } | null;
}

interface FeeSummary {
  baseAmount: number;
  discountAmount: number;
  payableAmount: number;
  paidAmount: number;
  dueAmount: number;
  months: {
    id: string;
    month: number;
    baseAmount: number;
    discountAmount: number;
    payableAmount: number;
    paidAmount: number;
    dueAmount: number;
    status: string;
  }[];
}

interface DiscountRow {
  id: string;
  feeHead: { id: string; name: string; category?: string | null } | null;
  type: string;
  value: string;
  isRecurring: boolean;
  effectiveFromMonth: number | null;
  effectiveToMonth: number | null;
  reason: string | null;
  isActive: boolean;
  academicYear: { id: string; name: string } | null;
}

interface EnrollmentHistoryRow {
  id: string;
  academicYearId: string;
  academicYear: string | null;
  schoolId: string;
  schoolName: string | null;
  classId: string | null;
  className: string | null;
  sectionId: string | null;
  sectionName: string | null;
  rollNumber: number | null;
  status: string;
  statusDate: string | null;
  statusComment: string | null;
}

const emptyDiscount = {
  academicYearId: '',
  feeHeadId: '',
  type: 'percentage',
  value: '',
  isRecurring: 'true',
  effectiveFromMonth: '',
  effectiveToMonth: '',
  reason: '',
};

const statusBadgeClass = (status: string) =>
  status === 'active'
    ? 'bg-green-100 text-green-800'
    : status === 'transferred'
      ? 'bg-blue-100 text-blue-800'
      : status === 'graduated'
        ? 'bg-purple-100 text-purple-800'
        : status === 'dropout'
          ? 'bg-orange-100 text-orange-800'
          : 'bg-gray-200 text-gray-700';

type TabKey = 'enrollment' | 'fees' | 'discounts' | 'attendance' | 'marks';

export default function StudentProfilePage() {
  const params = useParams<{ id: string }>();
  const id = params?.id;
  const router = useRouter();
  const { data: years = [] } = useAcademicYears();

  const [student, setStudent] = useState<StudentDetail | null>(null);
  const [enrollments, setEnrollments] = useState<EnrollmentHistoryRow[]>([]);
  const [discounts, setDiscounts] = useState<DiscountRow[]>([]);
  const [feeHeads, setFeeHeads] = useState<{ id: string; name: string; category: string | null }[]>([]);
  // Heads actually charged to the student's class (of the selected year) in
  // the selected academic year, taken from the class fee structure itself.
  const [structureHeads, setStructureHeads] = useState<Map<string, { name: string; category: string | null }>>(new Map());
  const [loading, setLoading] = useState(true);

  // Year explorer: the selected year drives every tab below.
  const [selectedYearId, setSelectedYearId] = useState<string>('');
  const [activeTab, setActiveTab] = useState<TabKey>('enrollment');
  const [yearSummary, setYearSummary] = useState<FeeSummary | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(false);

  const [showModal, setShowModal] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState({ ...emptyDiscount });
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    if (!id) return;
    try {
      const [s, d, heads, enr] = await Promise.all([
        api.get(`/students/${id}`),
        api.get(`/student-discounts/student/${id}`).catch(() => ({ data: [] })),
        api.get('/fee-heads?activeOnly=true').catch(() => ({ data: [] })),
        api.get(`/students/${id}/enrollments`).catch(() => ({ data: [] })),
      ]);
      setStudent(s.data);
      setDiscounts(d.data);
      setFeeHeads(heads.data);
      const enrollmentRows: EnrollmentHistoryRow[] = enr.data ?? [];
      setEnrollments(enrollmentRows);
      // Default explorer year = the student's current academic year, falling
      // back to their latest enrollment year.
      const defaultYear =
        s.data.academicYear?.id ?? enrollmentRows[0]?.academicYearId ?? '';
      setSelectedYearId((prev) => prev || defaultYear);
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    load();
  }, [load]);

  // Chronological timeline (oldest → newest); the newest row is "Current".
  const timeline = useMemo(
    () =>
      [...enrollments].sort((a, b) =>
        String(a.academicYear ?? '').localeCompare(String(b.academicYear ?? '')),
      ),
    [enrollments],
  );

  const selectedEnrollment = useMemo(
    () => enrollments.find((e) => e.academicYearId === selectedYearId) ?? null,
    [enrollments, selectedYearId],
  );

  const isCurrentYear = !!student?.academicYear?.id && selectedYearId === student.academicYear.id;

  // Year-scoped fee ledger for the selected year.
  useEffect(() => {
    let cancelled = false;
    // Deferred to a microtask so setState is not synchronous within the
    // effect body (react-hooks/set-state-in-effect).
    void Promise.resolve().then(async () => {
      if (!id || !selectedYearId) {
        setYearSummary(null);
        return;
      }
      setSummaryLoading(true);
      try {
        const { data } = await api.get(
          `/fee-collection/students/${id}/fee-summary?academicYearId=${selectedYearId}`,
        );
        if (!cancelled) setYearSummary(data);
      } catch {
        if (!cancelled) setYearSummary(null);
      } finally {
        if (!cancelled) setSummaryLoading(false);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [id, selectedYearId]);

  // Heads charged to the student's class (for the selected year's enrollment)
  // under the given academic year.
  const loadStructureHeads = useCallback(
    async (yearId: string, classId?: string | null) => {
      const effectiveClassId = classId ?? student?.schoolClass?.id ?? null;
      if (!yearId || !student?.school?.id || !effectiveClassId) {
        setStructureHeads(new Map());
        return;
      }
      try {
        const { data } = await api.get(
          `/fee-structures?schoolId=${student.school.id}&academicYearId=${yearId}&classId=${effectiveClassId}`,
        );
        const heads = new Map<string, { name: string; category: string | null }>();
        for (const r of data as { feeHead?: { id: string; name: string; category?: string | null } | null }[]) {
          if (r.feeHead) heads.set(r.feeHead.id, { name: r.feeHead.name, category: r.feeHead.category ?? null });
        }
        setStructureHeads(heads);
      } catch {
        setStructureHeads(new Map());
      }
    },
    [student],
  );

  const openCreate = () => {
    setEditingId(null);
    const yearId = selectedYearId || student?.academicYear?.id || years[0]?.id || '';
    setForm({
      ...emptyDiscount,
      academicYearId: yearId,
    });
    void loadStructureHeads(yearId, selectedEnrollment?.classId ?? null);
    setShowModal(true);
  };

  const openEdit = (d: DiscountRow) => {
    setEditingId(d.id);
    const yearId = d.academicYear?.id ?? '';
    setForm({
      academicYearId: yearId,
      feeHeadId: d.feeHead?.id ?? '',
      type: d.type,
      value: String(parseFloat(d.value)),
      isRecurring: d.isRecurring ? 'true' : 'false',
      effectiveFromMonth: d.effectiveFromMonth ? String(d.effectiveFromMonth) : '',
      effectiveToMonth: d.effectiveToMonth ? String(d.effectiveToMonth) : '',
      reason: d.reason ?? '',
    });
    void loadStructureHeads(yearId, selectedEnrollment?.classId ?? null);
    setShowModal(true);
  };

  // Scope list = only the heads the student's class actually charges, so the
  // dropdown stays short and every pick is guaranteed to apply.
  const headOptions = useMemo(() => {
    const options = [{ value: '', label: 'Total eligible fee' }];
    for (const [headId, head] of structureHeads) {
      options.push({
        value: headId,
        label: head.category ? `${head.name} (${head.category.replaceAll('_', ' ')})` : head.name,
      });
    }
    return options;
  }, [structureHeads]);

  const handleSave = async () => {
    if (!form.academicYearId) {
      alert('Select an academic year');
      return;
    }
    setSaving(true);
    try {
      const payload = {
        studentId: id,
        academicYearId: form.academicYearId,
        feeHeadId: form.feeHeadId || null,
        type: form.type,
        value: form.value,
        isRecurring: form.isRecurring === 'true',
        effectiveFromMonth: form.effectiveFromMonth ? Number(form.effectiveFromMonth) : null,
        effectiveToMonth: form.effectiveToMonth ? Number(form.effectiveToMonth) : null,
        reason: form.reason || null,
      };
      if (editingId) {
        await api.patch(`/student-discounts/${editingId}`, payload);
      } else {
        await api.post('/student-discounts', payload);
      }
      setShowModal(false);
      load();
    } catch (error) {
      alert(getErrorMessage(error, 'Failed to save discount'));
    } finally {
      setSaving(false);
    }
  };

  const removeDiscount = async (d: DiscountRow) => {
    if (!confirm('Remove this discount?')) return;
    try {
      await api.delete(`/student-discounts/${d.id}`);
      load();
    } catch (error) {
      alert(getErrorMessage(error, 'Failed to remove discount'));
    }
  };

  const removeStudent = async () => {
    if (!confirm(`Delete student "${student?.name}"? Their financial history will be preserved.`)) return;
    try {
      await api.delete(`/students/${id}`);
      router.push('/students');
    } catch (error) {
      alert(getErrorMessage(error, 'Failed to delete student'));
    }
  };

  if (loading) {
    return (
      <div className="flex h-64 items-center justify-center">
        <div className="h-8 w-8 animate-spin rounded-full border-4 border-brand-500 border-t-transparent" />
      </div>
    );
  }

  if (!student) {
    return (
      <>
        <Header title="Student Profile" />
        <div className="page-container">
          <p className="py-16 text-center text-gray-400">Student not found</p>
        </div>
      </>
    );
  }

  const yearDiscounts = discounts.filter((d) => d.academicYear?.id === selectedYearId);
  const tabs: { key: TabKey; label: string; icon: React.ComponentType<{ size?: number; className?: string }> }[] = [
    { key: 'enrollment', label: 'Enrollment', icon: GraduationCap },
    { key: 'fees', label: 'Fees', icon: Wallet },
    { key: 'discounts', label: 'Discounts', icon: Percent },
    { key: 'attendance', label: 'Attendance', icon: CalendarCheck },
    { key: 'marks', label: 'Marks', icon: ClipboardList },
  ];

  return (
    <>
      <Header
        title={student.name}
        subtitle={`${student.admissionNumber} — ${student.school?.name ?? ''}`}
        actions={
          <>
            <Button size="sm" variant="outline" onClick={removeStudent} className="text-red-600 hover:bg-red-50">
              Delete
            </Button>
            <Button size="sm" variant="outline" onClick={() => router.push('/students')}>
              Back to list
            </Button>
          </>
        }
      />
      <div className="page-container space-y-4">
        {/* ── Top: identity + current academic + guardian ── */}
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          <Card>
            <CardContent className="p-4">
              <div className="mb-3 flex items-center gap-3">
                <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-brand-50 text-brand-600">
                  <User size={18} />
                </span>
                <h3 className="font-semibold text-gray-900">Basic Information</h3>
              </div>
              <dl className="space-y-2 text-sm">
                {[
                  ['Student ID', student.admissionNumber],
                  ['Name', student.name],
                  ['Date of Birth', student.dateOfBirth ? formatDate(student.dateOfBirth) : '-'],
                  ['Gender', student.gender ?? '-'],
                  ['Religion', student.religion ?? '-'],
                ].map(([k, v]) => (
                  <div key={k} className="flex justify-between gap-4">
                    <dt className="text-gray-500">{k}</dt>
                    <dd className="text-right font-medium text-gray-900">{v}</dd>
                  </div>
                ))}
              </dl>
              <div className="mt-3 flex flex-wrap gap-1.5 border-t pt-3">
                <span className={`rounded-full px-2 py-0.5 text-xs font-medium capitalize ${statusBadgeClass(student.status)}`}>
                  {student.status}
                </span>
                {student.isPwd && (
                  <Badge className="border-0 bg-brand-50 text-brand-700 hover:bg-brand-50">PWD</Badge>
                )}
                {student.isEthnic && (
                  <Badge className="border-0 bg-brand-50 text-brand-700 hover:bg-brand-50">Ethnic</Badge>
                )}
              </div>
              {student.statusComment && (
                <p className="mt-2 text-xs text-gray-500">{student.statusComment}</p>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardContent className="p-4">
              <div className="mb-3 flex items-center gap-3">
                <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-brand-50 text-brand-600">
                  <GraduationCap size={18} />
                </span>
                <h3 className="font-semibold text-gray-900">Current Academic</h3>
              </div>
              <dl className="space-y-2 text-sm">
                {[
                  ['Academic Year', student.academicYear?.name ?? '-'],
                  ['Class', student.schoolClass?.name ?? '-'],
                  ['Section', student.section?.name ?? '-'],
                  ['Roll Number', student.rollNumber ?? '-'],
                  ['Admission Date', student.admissionDate ? formatDate(student.admissionDate) : '-'],
                  ...(student.statusDate
                    ? [[`${student.status} Date`, formatDate(student.statusDate)]]
                    : []),
                ].map(([k, v]) => (
                  <div key={k} className="flex justify-between gap-4">
                    <dt className="text-gray-500">{k}</dt>
                    <dd className="text-right font-medium capitalize text-gray-900">{v}</dd>
                  </div>
                ))}
              </dl>
            </CardContent>
          </Card>

          <Card>
            <CardContent className="p-4">
              <div className="mb-3 flex items-center gap-3">
                <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-brand-50 text-brand-600">
                  <SchoolIcon size={18} />
                </span>
                <h3 className="font-semibold text-gray-900">Guardian & School</h3>
              </div>
              <dl className="space-y-2 text-sm">
                {[
                  ['Guardian', student.guardianName ?? '-'],
                  ['Phone', student.guardianPhone ?? '-'],
                  ['Address', student.address ?? '-'],
                  ['School', student.school?.name ?? '-'],
                ].map(([k, v]) => (
                  <div key={k} className="flex justify-between gap-4">
                    <dt className="text-gray-500">{k}</dt>
                    <dd className="text-right font-medium text-gray-900">{v}</dd>
                  </div>
                ))}
              </dl>
            </CardContent>
          </Card>
        </div>

        {/* ── Academic history explorer: pick a year, tabs below follow ── */}
        <Card>
          <CardContent className="p-4">
            <div className="mb-3 flex items-center gap-2">
              <History size={16} className="text-brand-600" />
              <h3 className="font-semibold text-gray-900">Academic History</h3>
              <span className="text-xs text-gray-400">— select a year to explore its records below</span>
            </div>
            {timeline.length === 0 ? (
              <p className="py-2 text-sm text-gray-400">No enrollment history recorded yet.</p>
            ) : (
              <div className="flex flex-wrap gap-2">
                {timeline.map((e, idx) => {
                  const isSelected = e.academicYearId === selectedYearId;
                  const isLatest = idx === timeline.length - 1;
                  return (
                    <button
                      key={e.id}
                      type="button"
                      onClick={() => setSelectedYearId(e.academicYearId)}
                      className={`group relative rounded-xl border px-4 py-2.5 text-left transition-all ${
                        isSelected
                          ? 'border-brand-500 bg-brand-50 shadow-sm ring-1 ring-brand-500'
                          : 'border-gray-200 bg-white hover:border-brand-300 hover:bg-brand-50/40'
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        <span className={`text-sm font-bold ${isSelected ? 'text-brand-700' : 'text-gray-900'}`}>
                          {e.academicYear ?? '—'}
                        </span>
                        {isLatest && (
                          <span className="rounded-full bg-brand-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-brand-700">
                            Current
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 text-xs text-gray-500">
                        {e.className ?? '—'}
                        {e.sectionName ? ` · Sec ${e.sectionName}` : ''}
                      </div>
                      <span
                        className={`absolute right-2 top-2 h-2 w-2 rounded-full ${statusBadgeClass(e.status).split(' ')[0]}`}
                        title={e.status}
                      />
                    </button>
                  );
                })}
              </div>
            )}
          </CardContent>
        </Card>

        {/* ── Tabs for the selected year ── */}
        <Card>
          <div className="border-b border-gray-100 px-4">
            <div className="flex gap-1 overflow-x-auto">
              {tabs.map((t) => {
                const Icon = t.icon;
                const active = activeTab === t.key;
                const disabled = (t.key === 'attendance' || t.key === 'marks');
                return (
                  <button
                    key={t.key}
                    type="button"
                    disabled={disabled}
                    onClick={() => setActiveTab(t.key)}
                    className={`flex items-center gap-1.5 whitespace-nowrap border-b-2 px-3 py-2.5 text-sm font-medium transition-colors ${
                      disabled
                        ? 'cursor-not-allowed border-transparent text-gray-300'
                        : active
                          ? 'border-brand-500 text-brand-700'
                          : 'border-transparent text-gray-500 hover:text-gray-800'
                    }`}
                  >
                    <Icon size={15} />
                    {t.label}
                    {t.key === 'fees' && isCurrentYear && <span className="text-[10px] font-normal text-gray-400">· now</span>}
                    {disabled && <span className="text-[10px] font-normal">soon</span>}
                  </button>
                );
              })}
            </div>
          </div>
          <CardContent className="p-4">
            {/* Year context line */}
            <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
              <span className="font-semibold text-gray-900">{selectedEnrollment?.academicYear ?? '—'}</span>
              <span className="text-gray-500">
                {selectedEnrollment?.className ?? student.schoolClass?.name ?? '—'}
                {selectedEnrollment?.sectionName ? ` · Section ${selectedEnrollment.sectionName}` : ''}
                {selectedEnrollment?.rollNumber != null ? ` · Roll ${selectedEnrollment.rollNumber}` : ''}
              </span>
              {selectedEnrollment && (
                <span className={`rounded-full px-2 py-0.5 text-xs font-medium capitalize ${statusBadgeClass(selectedEnrollment.status)}`}>
                  {selectedEnrollment.status}
                </span>
              )}
              {!isCurrentYear && (
                <span className="rounded-full bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-700">
                  Past year — read-only view
                </span>
              )}
            </div>

            {/* ── Enrollment tab ── */}
            {activeTab === 'enrollment' && (
              selectedEnrollment ? (
                <dl className="grid grid-cols-1 gap-x-8 gap-y-2 text-sm sm:grid-cols-2">
                  {[
                    ['Academic Year', selectedEnrollment.academicYear ?? '-'],
                    ['School', selectedEnrollment.schoolName ?? '-'],
                    ['Class', selectedEnrollment.className ?? '-'],
                    ['Section', selectedEnrollment.sectionName ?? '-'],
                    ['Roll Number', selectedEnrollment.rollNumber ?? '-'],
                    ['Status', selectedEnrollment.status],
                    ...(selectedEnrollment.statusDate
                      ? [[`${selectedEnrollment.status} Date`, formatDate(selectedEnrollment.statusDate)]]
                      : []),
                  ].map(([k, v]) => (
                    <div key={k} className="flex justify-between gap-4 border-b border-gray-50 pb-1.5">
                      <dt className="text-gray-500">{k}</dt>
                      <dd className="text-right font-medium capitalize text-gray-900">{v}</dd>
                    </div>
                  ))}
                  {selectedEnrollment.statusComment && (
                    <div className="sm:col-span-2">
                      <p className="text-xs text-gray-500">
                        <span className="font-medium">Comment: </span>
                        {selectedEnrollment.statusComment}
                      </p>
                    </div>
                  )}
                </dl>
              ) : (
                <p className="py-6 text-center text-sm text-gray-400">
                  No enrollment record for this year.
                </p>
              )
            )}

            {/* ── Fees tab ── */}
            {activeTab === 'fees' && (
              summaryLoading ? (
                <p className="py-6 text-center text-sm text-gray-400">Loading fees…</p>
              ) : !yearSummary || yearSummary.months.length === 0 ? (
                <div className="py-8 text-center">
                  <Wallet size={32} className="mx-auto mb-2 text-gray-300" />
                  <p className="text-sm text-gray-400">No fee records for {selectedEnrollment?.academicYear ?? 'this year'}.</p>
                </div>
              ) : (
                <>
                  <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
                    {[
                      ['Gross Annual Fee', yearSummary.baseAmount],
                      ['Total Discount', yearSummary.discountAmount],
                      ['Total Payable', yearSummary.payableAmount],
                      ['Total Paid', yearSummary.paidAmount],
                      ['Total Due', yearSummary.dueAmount],
                    ].map(([label, value], i) => (
                      <div key={label as string} className={`rounded-lg p-3 ${i === 4 ? 'bg-red-50' : 'bg-gray-50'}`}>
                        <p className="text-xs text-gray-500">{label}</p>
                        <p className={`text-lg font-bold ${i === 4 ? 'text-red-700' : 'text-gray-900'}`}>
                          BDT {formatBDT(value as number)}
                        </p>
                      </div>
                    ))}
                  </div>
                  <div className="mt-4 overflow-x-auto">
                    <table className="modern-table">
                      <thead className="border-b bg-gray-50 text-left text-xs uppercase text-gray-500">
                        <tr>
                          <th scope="col" className="px-3 py-2">Month</th>
                          <th scope="col" className="px-3 py-2">Gross Annual Fee</th>
                          <th scope="col" className="px-3 py-2">Discount</th>
                          <th scope="col" className="px-3 py-2">Payable</th>
                          <th scope="col" className="px-3 py-2">Paid</th>
                          <th scope="col" className="px-3 py-2">Due</th>
                          <th scope="col" className="px-3 py-2">Status</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y">
                        {yearSummary.months.map((m) => (
                          <tr key={m.id}>
                            <td className="px-3 py-2">{monthName(m.month)}</td>
                            <td className="px-3 py-2">{formatBDT(m.baseAmount)}</td>
                            <td className="px-3 py-2">{formatBDT(m.discountAmount)}</td>
                            <td className="px-3 py-2">{formatBDT(m.payableAmount)}</td>
                            <td className="px-3 py-2">{formatBDT(m.paidAmount)}</td>
                            <td className="px-3 py-2">{formatBDT(m.dueAmount)}</td>
                            <td className="px-3 py-2">
                              <span className={`rounded-full px-2 py-0.5 text-xs font-medium capitalize ${feeStatusBadge(m.status)}`}>
                                {m.status}
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )
            )}

            {/* ── Discounts tab ── */}
            {activeTab === 'discounts' && (
              <>
                <div className="mb-3 flex items-center justify-between">
                  <p className="text-sm text-gray-500">
                    Discounts applied in {selectedEnrollment?.academicYear ?? 'this year'}
                  </p>
                  <Button size="sm" onClick={openCreate}>
                    <Plus size={14} className="mr-1" aria-hidden="true" /> Add Discount
                  </Button>
                </div>
                {yearDiscounts.length === 0 ? (
                  <p className="py-4 text-center text-sm text-gray-400">
                    No discounts assigned for {selectedEnrollment?.academicYear ?? 'this year'}
                  </p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="modern-table">
                      <thead className="border-b bg-gray-50 text-left text-xs uppercase text-gray-500">
                        <tr>
                          <th scope="col" className="px-3 py-2">Scope</th>
                          <th scope="col" className="px-3 py-2">Type</th>
                          <th scope="col" className="px-3 py-2">Value</th>
                          <th scope="col" className="px-3 py-2">Period</th>
                          <th scope="col" className="px-3 py-2">Reason</th>
                          <th scope="col" className="px-3 py-2">Action</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y">
                        {yearDiscounts.map((d) => (
                          <tr key={d.id} className={d.isActive ? '' : 'opacity-50'}>
                            <td className="px-3 py-2">
                              {d.feeHead
                                ? d.feeHead.category
                                  ? `${d.feeHead.name} (${d.feeHead.category.replaceAll('_', ' ')})`
                                  : d.feeHead.name
                                : 'Total eligible fee'}
                            </td>
                            <td className="px-3 py-2 capitalize">{d.type}</td>
                            <td className="px-3 py-2">{d.type === 'percentage' ? `${parseFloat(d.value)}%` : formatBDT(d.value)}</td>
                            <td className="px-3 py-2">
                              {d.isRecurring
                                ? 'Recurring (every month)'
                                : `${d.effectiveFromMonth ?? 1}–${d.effectiveToMonth ?? 12}`}
                            </td>
                            <td className="px-3 py-2">{d.reason ?? '-'}</td>
                            <td className="px-3 py-2">
                              <div className="flex gap-1">
                                <button
                                  onClick={() => openEdit(d)}
                                  aria-label="Edit discount"
                                  className="inline-flex h-9 w-9 items-center justify-center rounded-lg tap-target-sm text-gray-500 hover:bg-gray-100"
                                >
                                  <Edit size={14} aria-hidden="true" />
                                </button>
                                <button
                                  onClick={() => removeDiscount(d)}
                                  aria-label="Delete discount"
                                  className="inline-flex h-9 w-9 items-center justify-center rounded-lg tap-target-sm text-gray-500 hover:bg-red-50 hover:text-red-600"
                                >
                                  <Trash2 size={14} aria-hidden="true" />
                                </button>
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            )}

            {/* ── Attendance / Marks placeholders ── */}
            {(activeTab === 'attendance' || activeTab === 'marks') && (
              <div className="py-10 text-center">
                {activeTab === 'attendance' ? (
                  <CalendarCheck size={32} className="mx-auto mb-2 text-gray-300" />
                ) : (
                  <ClipboardList size={32} className="mx-auto mb-2 text-gray-300" />
                )}
                <p className="text-sm font-medium text-gray-500">
                  {activeTab === 'attendance' ? 'Attendance' : 'Marks'} — coming soon
                </p>
                <p className="mt-1 text-xs text-gray-400">
                  Once introduced, {activeTab === 'attendance' ? 'attendance' : 'exam marks'} for{' '}
                  {selectedEnrollment?.academicYear ?? 'each academic year'} will appear here,
                  kept separate year by year.
                </p>
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Discount modal */}
      <Modal isOpen={showModal} onClose={() => setShowModal(false)} title={editingId ? 'Edit Discount' : 'Add Discount'}>
        <div className="space-y-3">
          <Select
            label="Academic Year *"
            value={form.academicYearId}
            onChange={(v) => {
              setForm({ ...form, academicYearId: v });
              void loadStructureHeads(v, selectedEnrollment?.classId ?? null);
            }}
            placeholder="Select year"
            disabled={!!editingId}
            options={years.map((y) => ({ value: y.id, label: y.name }))}
          />
          <Select
            label="Scope"
            value={form.feeHeadId}
            onChange={(v) => setForm({ ...form, feeHeadId: v })}
            placeholder="Total eligible fee"
            options={headOptions}
          />
          {structureHeads.size === 0 && (
            <p className="text-xs text-amber-600">
              This class has no fee structure for the selected year — only a total-fee
              discount can apply. Set up the class fee structure to discount a specific head.
            </p>
          )}
          <div className="grid grid-cols-2 gap-3">
            <Select
              label="Discount Type"
              value={form.type}
              onChange={(v) => setForm({ ...form, type: v })}
              options={[
                { value: 'percentage', label: 'Percentage (%)' },
                { value: 'fixed', label: 'Fixed Amount (BDT)' },
              ]}
            />
            <Input
              label={form.type === 'percentage' ? 'Discount (%)' : 'Discount (BDT)'}
              type="number"
              step="0.01"
              value={form.value}
              onChange={(e) => setForm({ ...form, value: e.target.value })}
            />
          </div>
          <Select
            label="Apply"
            value={form.isRecurring}
            onChange={(v) => setForm({ ...form, isRecurring: v })}
            options={[
              { value: 'true', label: 'Recurring (every month)' },
              { value: 'false', label: 'One-time (month range)' },
            ]}
          />
          {form.isRecurring === 'false' && (
            <div className="grid grid-cols-2 gap-3">
              <Select
                label="From Month"
                value={form.effectiveFromMonth}
                onChange={(v) => setForm({ ...form, effectiveFromMonth: v })}
                placeholder="January (default)"
                options={Array.from({ length: 12 }, (_, i) => ({ value: String(i + 1), label: monthName(i + 1) }))}
              />
              <Select
                label="To Month"
                value={form.effectiveToMonth}
                onChange={(v) => setForm({ ...form, effectiveToMonth: v })}
                placeholder="December (default)"
                options={Array.from({ length: 12 }, (_, i) => ({ value: String(i + 1), label: monthName(i + 1) }))}
              />
            </div>
          )}
          <Input label="Reason" value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} />
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="outline" onClick={() => setShowModal(false)}>Cancel</Button>
          <Button onClick={handleSave} disabled={saving}>{saving ? 'Saving…' : 'Save Discount'}</Button>
        </div>
      </Modal>
    </>
  );
}
