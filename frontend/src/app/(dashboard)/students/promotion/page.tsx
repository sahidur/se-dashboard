'use client';

import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Header } from '@/components/layout/header';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import {
  ArrowRight,
  CheckCircle2,
  GraduationCap,
  TriangleAlert,
  Users,
} from 'lucide-react';
import api, { getErrorMessage } from '@/lib/api';
import { Select, useSchools, useAcademicYears } from '@/components/fee/filters';
import { useAuthStore } from '@/store/auth-store';

const PAGE_SIZE = 200;

const statusBadge = (status: string) => {
  const map: Record<string, string> = {
    active: 'bg-green-100 text-green-800',
    inactive: 'bg-gray-100 text-gray-600',
    transferred: 'bg-blue-100 text-blue-800',
    withdrawn: 'bg-red-100 text-red-800',
    graduated: 'bg-brand-100 text-brand-800',
    dropout: 'bg-orange-100 text-orange-800',
  };
  return map[status] ?? 'bg-gray-100 text-gray-700';
};

interface PromotionRow {
  studentId: string;
  name: string;
  admissionNumber: string | null;
  gender: string | null;
  rollNumber: number | null;
  fromClassName: string | null;
  fromSectionName: string | null;
  toClassName: string | null;
  toSectionName: string | null;
  currentStatus: string | null;
  eligible: boolean;
  alreadyPromoted: boolean;
  willUpdateExisting: boolean;
  warnings: string[];
}

interface PreviewResult {
  fromAcademicYear: string | null;
  targetAcademicYear: string | null;
  toClassName: string | null;
  toSectionName: string | null;
  counts: {
    total: number;
    eligible: number;
    blocked: number;
    alreadyPromoted: number;
    willUpdateExisting: number;
  };
  students: PromotionRow[];
}

interface SourceStudent {
  id: string;
  name: string;
  admissionNumber: string;
  rollNumber: number | null;
  status: string;
  gender: string | null;
  schoolClass: { id: string; name: string } | null;
  section: { id: string; name: string } | null;
  yearEnrollment: {
    rollNumber: number | null;
    status: string;
    schoolClass: { id: string; name: string } | null;
    section: { id: string; name: string } | null;
  } | null;
}

export default function PromotionPage() {
  const router = useRouter();
  const hasPermission = useAuthStore((s) => s.hasPermission);
  const allowed = hasPermission('student-promotion', 'read');

  const { data: schools = [] } = useSchools();
  const { data: years = [] } = useAcademicYears();

  const [schoolId, setSchoolId] = useState('');
  const [fromYearId, setFromYearId] = useState('');
  const [fromClassId, setFromClassId] = useState('');
  const [fromSectionId, setFromSectionId] = useState('');

  const [classes, setClasses] = useState<{ id: string; name: string; sections: { id: string; name: string; isActive: boolean }[] }[]>([]);
  const [students, setStudents] = useState<SourceStudent[]>([]);
  const [loadingStudents, setLoadingStudents] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);

  const [toYearId, setToYearId] = useState('');
  const [toClassId, setToClassId] = useState('');
  const [toSectionId, setToSectionId] = useState('');

  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [checking, setChecking] = useState(false);
  const [executing, setExecuting] = useState(false);
  const [result, setResult] = useState<{ promoted: number } | null>(null);
  const [error, setError] = useState('');

  const activeSchoolId = schoolId || (schools[0]?.id ?? '');

  useEffect(() => {
    if (!activeSchoolId) return;
    api
      .get(`/students/classes?schoolId=${activeSchoolId}&activeOnly=true`)
      .then(({ data }) => setClasses(data))
      .catch(() => setClasses([]));
  }, [activeSchoolId]);

  // Reset the class/section filters when the school changes (render-time)
  const [lastSchool, setLastSchool] = useState(activeSchoolId);
  if (lastSchool !== activeSchoolId) {
    setLastSchool(activeSchoolId);
    setFromClassId('');
    setFromSectionId('');
  }

  // Default target year = the year right after the source year (by name).
  // Render-time adjustment (same pattern as the school-change reset above).
  const [lastFromYear, setLastFromYear] = useState(fromYearId);
  if (lastFromYear !== fromYearId) {
    setLastFromYear(fromYearId);
    const from = years.find((y) => y.id === fromYearId);
    const fromNum = from ? parseInt(from.name, 10) : NaN;
    const next = years.find((y) => !isNaN(fromNum) && parseInt(y.name, 10) === fromNum + 1);
    setToYearId(next?.id ?? '');
  }

  const loadStudents = async () => {
    if (!activeSchoolId || !fromYearId) {
      setStudents([]);
      setSelected([]);
      return;
    }
    setLoadingStudents(true);
    try {
      const params = new URLSearchParams({
        schoolId: activeSchoolId,
        academicYearId: fromYearId,
        limit: String(PAGE_SIZE),
      });
      if (fromClassId) params.set('classId', fromClassId);
      if (fromSectionId) params.set('sectionId', fromSectionId);
      const { data } = await api.get(`/students?${params.toString()}`);
      const rows: SourceStudent[] = data.items ?? [];
      setStudents(rows);
      // Only active enrollments are promotable; preselect them.
      setSelected(
        rows.filter((s) => (s.yearEnrollment?.status ?? s.status) === 'active').map((s) => s.id),
      );
    } catch {
      setStudents([]);
      setSelected([]);
    } finally {
      setLoadingStudents(false);
    }
  };

  useEffect(() => {
    void Promise.resolve().then(loadStudents);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSchoolId, fromYearId, fromClassId, fromSectionId]);

  const toSectionOptions = useMemo(() => {
    const cls = classes.find((c) => c.id === toClassId);
    return (cls?.sections ?? []).map((s) => ({ value: s.id, label: s.name }));
  }, [classes, toClassId]);

  const fromYear = years.find((y) => y.id === fromYearId);
  const toYear = years.find((y) => y.id === toYearId);
  const canPreview =
    !!fromYearId && !!toYearId && !!toClassId && !!toSectionId && selected.length > 0;

  const runPreview = async () => {
    setError('');
    setPreview(null);
    setChecking(true);
    try {
      const { data } = await api.post<PreviewResult>('/students/promotion/preview', {
        schoolId: activeSchoolId,
        fromAcademicYearId: fromYearId,
        targetAcademicYearId: toYearId,
        targetClassId: toClassId,
        targetSectionId: toSectionId,
        studentIds: selected,
      });
      setPreview(data);
    } catch (e) {
      setError(getErrorMessage(e, 'Preview failed'));
    } finally {
      setChecking(false);
    }
  };

  const execute = async () => {
    if (!preview) return;
    const eligibleIds = preview.students
      .filter((r) => r.eligible && selected.includes(r.studentId))
      .map((r) => r.studentId);
    if (eligibleIds.length === 0) {
      setError('No eligible students to promote.');
      return;
    }
    if (
      !confirm(
        `Promote ${eligibleIds.length} student(s) to ${preview.toClassName} for ${preview.targetAcademicYear ?? 'the target year'}?`,
      )
    ) {
      return;
    }
    setExecuting(true);
    setError('');
    try {
      const { data } = await api.post('/students/promote', {
        studentIds: eligibleIds,
        targetClassId: toClassId,
        targetSectionId: toSectionId,
        targetAcademicYearId: toYearId,
        fromAcademicYearId: fromYearId,
      });
      setResult({ promoted: Array.isArray(data) ? data.length : eligibleIds.length });
      setPreview(null);
      await loadStudents();
    } catch (e) {
      setError(getErrorMessage(e, 'Promotion failed'));
    } finally {
      setExecuting(false);
    }
  };

  if (!allowed) {
    return (
      <>
        <Header title="Student Grade Promotion" />
        <div className="page-container">
          <p className="py-16 text-center text-gray-400">
            You do not have permission to access the Promotion module. Ask an administrator to
            grant &ldquo;Student Grade Promotion&rdquo; in Role Management.
          </p>
        </div>
      </>
    );
  }

  return (
    <>
      <Header
        title="Student Grade Promotion"
        subtitle="Move a class to their next grade for a new academic year — history is kept year by year"
        actions={
          <Button size="sm" variant="outline" onClick={() => router.push('/students')}>
            Back to list
          </Button>
        }
      />
      <div className="page-container space-y-4">
        {result && (
          <div className="flex items-center gap-2 rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-800">
            <CheckCircle2 size={16} aria-hidden="true" />
            {result.promoted} student(s) promoted. Their previous year&rsquo;s record is preserved.
          </div>
        )}
        {error && (
          <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
            {error}
          </div>
        )}

        {/* Step 1+2: source */}
        <Card>
          <CardContent className="p-4">
            <h3 className="mb-3 flex items-center gap-2 font-semibold text-gray-900">
              <Users size={16} aria-hidden="true" /> 1. Source class
            </h3>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <Select
                label="School"
                value={activeSchoolId}
                onChange={(v) => setSchoolId(v)}
                options={schools.map((s) => ({ value: s.id, label: s.name }))}
              />
              <Select
                label="From Academic Year"
                value={fromYearId}
                onChange={(v) => setFromYearId(v)}
                placeholder="Select year"
                options={years.map((y) => ({ value: y.id, label: y.name }))}
              />
              <Select
                label="From Class (optional)"
                value={fromClassId}
                onChange={(v) => setFromClassId(v)}
                placeholder="All classes"
                options={classes.map((c) => ({ value: c.id, label: c.name }))}
              />
            </div>

            {fromYearId && (
              <div className="mt-4 overflow-x-auto">
                <table className="modern-table w-full text-sm">
                  <thead className="border-b bg-gray-50 text-left text-xs uppercase text-gray-500">
                    <tr>
                      <th scope="col" className="px-3 py-2">
                        <input
                          type="checkbox"
                          aria-label="Select all students"
                          checked={students.length > 0 && selected.length === students.length}
                          onChange={(e) =>
                            setSelected(
                              e.target.checked
                                ? students
                                    .filter((s) => (s.yearEnrollment?.status ?? s.status) === 'active')
                                    .map((s) => s.id)
                                : [],
                            )
                          }
                        />
                      </th>
                      <th scope="col" className="px-3 py-2">Admission No</th>
                      <th scope="col" className="px-3 py-2">Name</th>
                      <th scope="col" className="px-3 py-2">Class</th>
                      <th scope="col" className="px-3 py-2">Section</th>
                      <th scope="col" className="px-3 py-2">Roll</th>
                      <th scope="col" className="px-3 py-2">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {loadingStudents ? (
                      <tr>
                        <td colSpan={7} className="px-3 py-8 text-center text-gray-400">
                          Loading…
                        </td>
                      </tr>
                    ) : students.length === 0 ? (
                      <tr>
                        <td colSpan={7} className="px-3 py-8 text-center text-gray-400">
                          No students enrolled in {fromYear?.name ?? 'this year'} for this school
                        </td>
                      </tr>
                    ) : (
                      students.map((s) => {
                        const enr = s.yearEnrollment;
                        const enrStatus = enr?.status ?? s.status;
                        const isActive = enrStatus === 'active';
                        return (
                          <tr key={s.id} className={isActive ? '' : 'opacity-60'}>
                            <td className="px-3 py-2">
                              <input
                                type="checkbox"
                                disabled={!isActive}
                                aria-label={`Select ${s.name}`}
                                checked={selected.includes(s.id)}
                                onChange={(e) =>
                                  setSelected((prev) =>
                                    e.target.checked
                                      ? [...prev, s.id]
                                      : prev.filter((id) => id !== s.id),
                                  )
                                }
                              />
                            </td>
                            <td className="px-3 py-2 font-mono text-xs">{s.admissionNumber}</td>
                            <td className="px-3 py-2 font-medium text-gray-800">{s.name}</td>
                            <td className="px-3 py-2">{enr?.schoolClass?.name ?? s.schoolClass?.name ?? '-'}</td>
                            <td className="px-3 py-2">{enr?.section?.name ?? s.section?.name ?? '-'}</td>
                            <td className="px-3 py-2">{enr?.rollNumber ?? s.rollNumber ?? '-'}</td>
                            <td className="px-3 py-2">
                              <span className={`rounded-full px-2 py-0.5 text-xs font-medium capitalize ${statusBadge(enrStatus)}`}>
                                {enrStatus}
                              </span>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>

        {/* Step 3: target */}
        <Card>
          <CardContent className="p-4">
            <h3 className="mb-3 flex items-center gap-2 font-semibold text-gray-900">
              <GraduationCap size={16} aria-hidden="true" /> 2. Target
            </h3>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <Select
                label="To Academic Year"
                value={toYearId}
                onChange={(v) => setToYearId(v)}
                placeholder="Select year"
                options={years.map((y) => ({ value: y.id, label: y.name }))}
              />
              <Select
                label="To Class"
                value={toClassId}
                onChange={(v) => setToClassId(v)}
                placeholder="Select class"
                options={classes.map((c) => ({ value: c.id, label: c.name }))}
              />
              <Select
                label="To Section"
                value={toSectionId}
                onChange={(v) => setToSectionId(v)}
                placeholder="Select section"
                options={toSectionOptions}
              />
            </div>
            <p className="mt-2 text-xs text-gray-400">
              Roll numbers carry over from the source year. Promoting into the same year is
              allowed — it corrects that year&rsquo;s record instead of duplicating it.
            </p>
            <div className="mt-3 flex items-center justify-end gap-2">
              <Button disabled={!canPreview || checking} onClick={runPreview}>
                {checking ? 'Checking…' : `Preview ${selected.length} student(s)`}
              </Button>
            </div>
          </CardContent>
        </Card>

        {/* Step 4: preview + execute */}
        {preview && (
          <Card>
            <CardContent className="p-4">
              <h3 className="mb-1 flex items-center gap-2 font-semibold text-gray-900">
                <TriangleAlert size={16} aria-hidden="true" /> 3. Preview & confirm
              </h3>
              <p className="mb-3 text-sm text-gray-500">
                {preview.fromAcademicYear} → {preview.targetAcademicYear} ·{' '}
                {preview.toClassName} / {preview.toSectionName} ·{' '}
                <span className="font-medium text-green-700">{preview.counts.eligible} ready</span>
                {preview.counts.alreadyPromoted > 0 && (
                  <>, <span className="font-medium text-gray-500">{preview.counts.alreadyPromoted} already promoted</span></>
                )}
                {preview.counts.blocked > 0 && (
                  <>, <span className="font-medium text-red-600">{preview.counts.blocked} blocked</span></>
                )}
              </p>
              <div className="max-h-80 overflow-auto rounded-lg border">
                <table className="modern-table w-full text-sm">
                  <thead className="sticky top-0 border-b bg-gray-50 text-left text-xs uppercase text-gray-500">
                    <tr>
                      <th scope="col" className="px-3 py-2">Student</th>
                      <th scope="col" className="px-3 py-2">From</th>
                      <th scope="col" className="px-3 py-2"></th>
                      <th scope="col" className="px-3 py-2">To</th>
                      <th scope="col" className="px-3 py-2">Notes</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {preview.students.map((r) => (
                      <tr key={r.studentId} className={r.eligible ? '' : 'bg-gray-50'}>
                        <td className="px-3 py-2">
                          <div className="font-medium text-gray-800">{r.name}</div>
                          <div className="font-mono text-xs text-gray-400">{r.admissionNumber}</div>
                        </td>
                        <td className="px-3 py-2 text-gray-600">
                          {preview.fromAcademicYear} · {r.fromClassName ?? '—'} · {r.fromSectionName ?? '—'}
                        </td>
                        <td className="px-3 py-2">
                          <ArrowRight size={14} className="text-gray-400" aria-hidden="true" />
                        </td>
                        <td className="px-3 py-2 text-gray-800">
                          {preview.targetAcademicYear} · {r.toClassName} · {r.toSectionName}
                        </td>
                        <td className="px-3 py-2">
                          {r.warnings.length === 0 ? (
                            <Badge className="border-0 bg-green-100 text-green-800 hover:bg-green-100">OK</Badge>
                          ) : (
                            <div className="space-y-1">
                              {r.warnings.map((w, i) => (
                                <p key={i} className={`text-xs ${r.eligible ? 'text-amber-700' : 'text-red-600'}`}>
                                  • {w}
                                </p>
                              ))}
                            </div>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="mt-3 flex justify-end gap-2">
                <Button variant="outline" onClick={() => setPreview(null)}>
                  Cancel
                </Button>
                <Button
                  disabled={executing || preview.counts.eligible === 0}
                  onClick={execute}
                >
                  {executing
                    ? 'Promoting…'
                    : `Promote ${preview.counts.eligible} student(s)`}
                </Button>
              </div>
            </CardContent>
          </Card>
        )}
      </div>
    </>
  );
}
