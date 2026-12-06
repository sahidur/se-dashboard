'use client';

import { useState, useEffect, useMemo, useRef } from 'react';
import { Header } from '@/components/layout/header';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Modal } from '@/components/ui/modal';
import { DateInput } from '@/components/ui/date-input';
import {
  HandCoins,
  Printer,
  BadgeCheck,
  Download,
} from 'lucide-react';
import * as XLSX from 'xlsx';
import api, { getErrorMessage } from '@/lib/api';
import { formatDate } from '@/lib/utils';
import { Select,
  useSchools,
  useAcademicYears,
  MONTHS,
  formatBDT,
  monthName,
  feeStatusBadge,
} from '@/components/fee/filters';

interface ClassRow {
  id: string;
  name: string;
  sections: { id: string; name: string; isActive: boolean }[];
}

interface LedgerRow {
  student: {
    id: string;
    admissionNumber: string;
    referenceNumber: string | null;
    guardianPhone: string | null;
    name: string;
    rollNumber: number | null;
    status?: string;
    className: string | null;
    sectionName: string | null;
  };
  fee: {
    id: string;
    month: number;
    baseAmount: number;
    discountAmount: number;
    payableAmount: number;
    paidAmount: number;
    dueAmount: number;
    status: string;
    breakdown: { feeHeadId: string; feeHeadName: string; base: number; discount: number; payable: number }[];
  } | null;
  previousDue: number;
  totalDue: number;
}

interface PageMeta {
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  totals: { base: number; discount: number; payable: number; paid: number; due: number; prev: number };
}

interface HeadDue {
  feeHeadId: string;
  feeHeadName: string;
  payable: number;
  paid: number;
  due: number;
}

interface PaymentAllocation {
  feeHeadId: string;
  feeHeadName: string;
  amount: number;
}

interface ReceiptData {
  receipt: {
    receiptNumber: string;
    amount: string;
    status: string;
    student: { name: string; admissionNumber: string; school?: { name: string }; schoolClass?: { name: string }; section?: { name: string } };
  };
  payment: { amount: string; paymentMethod: string; paymentDate: string; transactionRef: string | null; paymentTransactionId: string | null; allocations?: PaymentAllocation[] };
  fee: { month: number; payableAmount: string; paidAmount: string; baseAmount: string; discountAmount: string };
}

// The Excel export always fetches the full filtered list page by page, so
// the sheet never depends on what happens to be rendered on screen.
const EXPORT_PAGE_SIZE = 200;
const PAGE_SIZE_OPTIONS = [10, 25, 50, 100, 200];

export default function MonthlyCollectionPage() {
  const { data: schools = [] } = useSchools();
  const { data: years = [] } = useAcademicYears();

  // No school is auto-selected — the user picks one first.
  const [schoolId, setSchoolId] = useState('');
  const [academicYearId, setAcademicYearId] = useState('');
  // '' = all months (the ledger lists every generated month).
  const [month, setMonth] = useState('');
  const [classId, setClassId] = useState('');
  const [sectionId, setSectionId] = useState('');
  const [classes, setClasses] = useState<ClassRow[]>([]);

  const [rows, setRows] = useState<LedgerRow[]>([]);
  const [meta, setMeta] = useState<PageMeta | null>(null);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState('');
  const [search, setSearch] = useState('');
  const [exporting, setExporting] = useState(false);

  const [collectTarget, setCollectTarget] = useState<LedgerRow | null>(null);
  // One idempotency key per payment attempt on a fee: a double click or a
  // retried request replays the original payment instead of posting twice.
  const idempotencyRef = useRef<{ feeId: string; key: string } | null>(null);
  const [headDues, setHeadDues] = useState<HeadDue[]>([]);
  const [headAllocs, setHeadAllocs] = useState<Record<string, { checked: boolean; amount: string }>>({});
  const [loadingDues, setLoadingDues] = useState(false);
  const [amountNotice, setAmountNotice] = useState('');
  const [collectForm, setCollectForm] = useState({
    paymentMethod: 'mfs',
    transactionRef: '',
    bankName: '',
    paymentTransactionId: '',
    paymentDate: new Date().toISOString().slice(0, 10),
  });
  const [collecting, setCollecting] = useState(false);

  const [receipt, setReceipt] = useState<ReceiptData | null>(null);
  const [feeHeadInfo, setFeeHeadInfo] = useState<Record<string, { installmentAllowed: boolean; feeSchedule: string }>>({});

  // Year defaults to the current calendar year, then the active year.
  const activeSchoolId = schoolId;
  const currentYearName = String(new Date().getFullYear());
  const defaultYearId =
    (years.find((y) => y.name === currentYearName) ?? years.find((y) => y.status === 'active') ?? years[0])?.id ?? '';
  const activeYearId = academicYearId || defaultYearId;
  const activeYearName = years.find((y) => y.id === activeYearId)?.name ?? '';

  useEffect(() => {
    api
      .get('/fee-heads?activeOnly=true')
      .then(({ data }) => {
        const next: Record<string, { installmentAllowed: boolean; feeSchedule: string }> = {};
        for (const h of data) next[h.id] = { installmentAllowed: !!h.installmentAllowed, feeSchedule: h.feeSchedule ?? 'monthly' };
        setFeeHeadInfo(next);
      })
      .catch(() => setFeeHeadInfo({}));
  }, []);

  // Reset class/section/page when the school changes (render-time adjustment)
  const [lastSchool, setLastSchool] = useState(activeSchoolId);
  if (lastSchool !== activeSchoolId) {
    setLastSchool(activeSchoolId);
    setClassId('');
    setSectionId('');
    setPage(1);
  }

  useEffect(() => {
    if (!activeSchoolId) return;
    api
      .get(`/students/classes?schoolId=${activeSchoolId}&activeOnly=true`)
      .then(({ data }) => setClasses(data))
      .catch(() => setClasses([]));
  }, [activeSchoolId]);

  const buildParams = (p: number, size: number) => {
    const params = new URLSearchParams({
      schoolId: activeSchoolId,
      academicYearId: activeYearId,
      page: String(p),
      pageSize: String(size),
    });
    if (month) params.set('month', month);
    if (classId) params.set('classId', classId);
    if (sectionId) params.set('sectionId', sectionId);
    if (search.trim()) params.set('search', search.trim());
    return params;
  };

  const loadLedger = async () => {
    if (!activeSchoolId || !activeYearId) {
      setRows([]);
      setMeta(null);
      return;
    }
    setLoading(true);
    setMessage('');
    try {
      const { data } = await api.get(`/fee-collection/monthly-ledger?${buildParams(page, pageSize)}`);
      setRows(data.rows ?? []);
      setMeta({
        total: data.total ?? 0,
        page: data.page ?? page,
        pageSize: data.pageSize ?? pageSize,
        totalPages: data.totalPages ?? 0,
        totals: data.totals,
      });
      if (data.page !== page) setPage(data.page);
    } catch (error) {
      setRows([]);
      setMeta(null);
      setMessage(getErrorMessage(error, 'Failed to load collection list'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    // Deferred to a microtask so the loader's setState is not synchronous
    // within the effect (react-hooks/set-state-in-effect). A short debounce
    // keeps typing in the search box from firing a request per keystroke.
    const delay = search ? 300 : 0;
    const t = setTimeout(() => {
      void Promise.resolve().then(loadLedger);
    }, delay);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSchoolId, activeYearId, month, classId, sectionId, search, page, pageSize]);

  const sectionOptions = useMemo(() => {
    const cls = classes.find((c) => c.id === classId);
    return (cls?.sections ?? []).map((s) => ({ value: s.id, label: s.name }));
  }, [classes, classId]);

  const openCollect = async (row: LedgerRow) => {
    if (!row.fee) return;
    setCollectTarget(row);
    setHeadDues([]);
    setHeadAllocs({});
    setAmountNotice('');
    setCollectForm({
      paymentMethod: 'mfs',
      transactionRef: row.student.referenceNumber ?? '',
      bankName: '',
      paymentTransactionId: '',
      paymentDate: new Date().toISOString().slice(0, 10),
    });
    if (!activeYearId) return;
    setLoadingDues(true);
    try {
      const { data } = await api.get(
        `/fee-collection/students/${row.student.id}/dues-by-head?academicYearId=${activeYearId}`,
      );
      const monthEntry = (data.months ?? []).find((m: { id: string }) => m.id === row.fee?.id);
      const dues: HeadDue[] = monthEntry?.heads ?? [];
      setHeadDues(dues);
      const allocs: Record<string, { checked: boolean; amount: string }> = {};
      for (const h of dues) allocs[h.feeHeadId] = { checked: true, amount: String(h.due) };
      setHeadAllocs(allocs);
    } catch {
      // fallback: distribute the month's remaining due proportionally
      const currentFee = row.fee;
      if (!currentFee) return;
      const payableTotal = currentFee.breakdown.reduce((s, b) => s + b.payable, 0);
      const allocs: Record<string, { checked: boolean; amount: string }> = {};
      for (const b of currentFee.breakdown) {
        const share = payableTotal > 0 ? b.payable / payableTotal : 0;
        allocs[b.feeHeadId] = {
          checked: true,
          amount: String(Math.round(currentFee.dueAmount * share * 100) / 100),
        };
      }
      setHeadAllocs(allocs);
    } finally {
      setLoadingDues(false);
    }
  };

  const updateAlloc = (headId: string, patch: { checked?: boolean; amount?: string }) => {
    setHeadAllocs((prev) => ({
      ...prev,
      [headId]: { checked: patch.checked ?? prev[headId]?.checked ?? false, amount: patch.amount ?? prev[headId]?.amount ?? '0' },
    }));
  };

  const selectedAllocations = useMemo(
    () =>
      headDues
        .filter((h) => headAllocs[h.feeHeadId]?.checked)
        .map((h) => ({
          feeHeadId: h.feeHeadId,
          feeHeadName: h.feeHeadName,
          amount: Math.round((parseFloat(headAllocs[h.feeHeadId]?.amount ?? '0') || 0) * 100) / 100,
        }))
        .filter((a) => a.amount > 0),
    [headDues, headAllocs],
  );

  const allocTotal = useMemo(
    () => Math.round(selectedAllocations.reduce((s, a) => s + a.amount, 0) * 100) / 100,
    [selectedAllocations],
  );

  const handleCollect = async () => {
    if (!collectTarget?.fee) return;
    if (selectedAllocations.length === 0 || allocTotal <= 0) {
      alert('Select at least one fee head to pay');
      return;
    }
    for (const a of selectedAllocations) {
      const head = headDues.find((h) => h.feeHeadId === a.feeHeadId);
      if (!head) continue;
      if (!feeHeadInfo[a.feeHeadId]?.installmentAllowed && head.due - a.amount > 0.009) {
        alert(`"${head.feeHeadName}" does not accept installments — the full ${formatBDT(head.due)} is required`);
        return;
      }
    }
    const feeId = collectTarget.fee.id;
    if (idempotencyRef.current?.feeId !== feeId && typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
      idempotencyRef.current = { feeId, key: crypto.randomUUID() };
    }
    setCollecting(true);
    try {
      const { data } = await api.post('/fee-collection/payments', {
        studentFeeId: feeId,
        idempotencyKey: idempotencyRef.current?.feeId === feeId ? idempotencyRef.current.key : undefined,
        amount: allocTotal,
        allocations: selectedAllocations.map((a) => ({ feeHeadId: a.feeHeadId, amount: a.amount })),
        paymentMethod: collectForm.paymentMethod,
        transactionRef: collectForm.transactionRef || undefined,
        bankName: collectForm.bankName || undefined,
        paymentTransactionId: collectForm.paymentTransactionId || undefined,
        paymentDate: collectForm.paymentDate,
      });
      idempotencyRef.current = null; // next payment on this fee is a new attempt
      setReceipt({
        receipt: data.receipt,
        payment: data.payment,
        fee: data.fee,
      });
      setCollectTarget(null);
      loadLedger();
    } catch (error) {
      alert(getErrorMessage(error, 'Payment failed'));
    } finally {
      setCollecting(false);
    }
  };

  const exportExcel = async () => {
    if (!activeSchoolId || !activeYearId) return;
    setExporting(true);
    try {
      // Fetch every page of the current filter (school, year, month, class,
      // section and search all included) so the sheet holds the whole
      // filtered list, not just the visible page.
      const first = await api.get(`/fee-collection/monthly-ledger?${buildParams(1, EXPORT_PAGE_SIZE)}`);
      const all: LedgerRow[] = [...(first.data.rows ?? [])];
      const totalPages: number = first.data.totalPages ?? 1;
      for (let p = 2; p <= totalPages; p++) {
        const { data } = await api.get(`/fee-collection/monthly-ledger?${buildParams(p, EXPORT_PAGE_SIZE)}`);
        all.push(...(data.rows ?? []));
      }

      // The ledger is always fetched for the one selected school, so the
      // school name is the same on every exported row.
      const schoolName = schools.find((s) => s.id === activeSchoolId)?.name ?? '';
      const header = [
        'School', 'Student', 'Admission No', 'Reference No', 'Class', 'Section',
        'Roll', 'Guardian Phone', 'Month', 'Gross Fee', 'Discount', 'Payable',
        'Paid', 'Due', 'Previous Due', 'Total Due', 'Status',
      ];
      const aoa: (string | number)[][] = [
        header,
        ...all.map((r) => [
          schoolName,
          r.student.name,
          r.student.admissionNumber,
          r.student.referenceNumber ?? '',
          r.student.className ?? '',
          r.student.sectionName ?? '',
          r.student.rollNumber ?? '',
          r.student.guardianPhone ?? '',
          r.fee ? monthName(r.fee.month) : 'Not generated',
          r.fee?.baseAmount ?? 0,
          r.fee?.discountAmount ?? 0,
          r.fee?.payableAmount ?? 0,
          r.fee?.paidAmount ?? 0,
          r.fee?.dueAmount ?? 0,
          r.previousDue,
          r.totalDue,
          r.fee?.status ?? 'not generated',
        ]),
      ];
      const wb = XLSX.utils.book_new();
      const ws = XLSX.utils.aoa_to_sheet(aoa);
      ws['!cols'] = [
        { wch: 30 }, { wch: 24 }, { wch: 14 }, { wch: 14 }, { wch: 12 }, { wch: 12 },
        { wch: 8 }, { wch: 16 }, { wch: 12 }, { wch: 12 }, { wch: 10 }, { wch: 12 },
        { wch: 12 }, { wch: 10 }, { wch: 13 }, { wch: 12 }, { wch: 12 },
      ];
      XLSX.utils.book_append_sheet(wb, ws, 'Monthly Collection');
      // Server-provided label, sanitized so it can never carry path characters.
      const safeYear = (activeYearName || 'export').replace(/[^A-Za-z0-9._-]+/g, '-');
      XLSX.writeFile(wb, `monthly-collection-${safeYear}.xlsx`);
    } catch (error) {
      alert(getErrorMessage(error, 'Excel export failed'));
    } finally {
      setExporting(false);
    }
  };

  const totals = meta?.totals;
  const showTable = !!activeSchoolId && !!activeYearId;

  return (
    <>
      <Header
        title="Monthly Collection"
        subtitle="Generate fees and collect monthly payments"
        actions={
          <>
            <Button
              size="sm"
              variant="outline"
              disabled={!showTable || exporting}
              onClick={exportExcel}
            >
              <Download size={14} className="mr-1" aria-hidden="true" /> {exporting ? 'Preparing…' : 'Download Excel'}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={!showTable || !month}
              title={!month ? 'Select a month to generate fees' : undefined}
              onClick={async () => {
                if (!month) {
                  alert('Select a month to generate fees');
                  return;
                }
                try {
                  const body = {
                    schoolId: activeSchoolId,
                    academicYearId: activeYearId,
                    month: parseInt(month, 10),
                    classId: classId || undefined,
                  };
                  const { data } = await api.post('/fee-collection/generate', body);
                  // Generate skips months that already exist — the recalculate
                  // pass is what makes later discount/structure changes show up
                  // on unpaid rows of the already-generated months.
                  let refreshed = '';
                  try {
                    const { data: recalc } = await api.post('/fee-collection/recalculate', body);
                    if (recalc?.updated) refreshed = `, refreshed ${recalc.updated} unpaid record(s)`;
                  } catch {
                    // recalculation is best-effort — generation result still stands
                  }
                  const failedCount = Array.isArray(data.failed) ? data.failed.length : 0;
                  const failedDetail = failedCount
                    ? ` — failed: ${data.failed.map((f: { admissionNumber: string; reason: string }) => `${f.admissionNumber} (${f.reason})`).join('; ')}`
                    : '';
                  const notAdmittedNote = data.notAdmitted
                    ? `, ${data.notAdmitted} student(s) not yet admitted in this month skipped`
                    : '';
                  setMessage(`Generated ${data.created} fee record(s) (${data.skipped} already existed${notAdmittedNote})${refreshed}.${failedDetail}`);
                  loadLedger();
                } catch (error) {
                  alert(getErrorMessage(error, 'Fee generation failed'));
                }
              }}
            >
              Generate / Refresh Fees
            </Button>
          </>
        }
      />
      <div className="page-container">
        <Card className="mb-4">
          <CardContent className="grid grid-cols-1 gap-3 p-4 sm:grid-cols-3 lg:grid-cols-6">
            <Select label="School" value={activeSchoolId} onChange={(v) => { setSchoolId(v); setPage(1); }} placeholder="Select school" options={schools.map((s) => ({ value: s.id, label: s.name }))} />
            <Select label="Academic Year" value={activeYearId} onChange={(v) => { setAcademicYearId(v); setPage(1); }} placeholder="Select year" options={years.map((y) => ({ value: y.id, label: `${y.name}${y.status === 'active' ? ' (active)' : ''}` }))} />
            <Select
              label="Month"
              value={month}
              onChange={(v) => { setMonth(v); setPage(1); }}
              options={[{ value: '', label: 'All months' }, ...MONTHS.map((m) => ({ value: String(m.value), label: m.label }))]}
            />
            <Select
              label="Class"
              value={classId}
              onChange={(v) => {
                setClassId(v);
                setSectionId('');
                setPage(1);
              }}
              placeholder="All classes"
              options={classes.map((c) => ({ value: c.id, label: c.name }))}
            />
            <Select label="Section" value={sectionId} onChange={(v) => { setSectionId(v); setPage(1); }} placeholder="All sections" options={sectionOptions} />
            <Input
              label="Search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Name, roll, ID, reference or phone"
            />
          </CardContent>
        </Card>

        {message && <p className="mb-3 rounded-lg bg-brand-50 px-3 py-2 text-sm text-brand-700">{message}</p>}

        {!activeSchoolId ? (
          <p className="py-12 text-center text-sm text-gray-400">Select a school to list the monthly collection</p>
        ) : !activeYearId ? (
          <p className="py-12 text-center text-sm text-gray-400">Select an academic year</p>
        ) : loading ? (
          <div className="flex h-40 items-center justify-center" role="status" aria-live="polite">
            <div className="h-8 w-8 animate-spin rounded-full border-4 border-brand-500 border-t-transparent" aria-hidden="true" />
          </div>
        ) : (
          <Card>
            <CardContent className="p-0">
              <div className="overflow-x-auto">
                <table className="modern-table">
                  <thead className="border-b bg-gray-50 text-left text-xs uppercase text-gray-500">
                    <tr>
                      <th scope="col" className="px-4 py-3">Student</th>
                      <th scope="col" className="px-4 py-3">Reference No</th>
                      <th scope="col" className="px-4 py-3">Month</th>
                      <th scope="col" className="px-4 py-3">Gross Total Fee</th>
                      <th scope="col" className="px-4 py-3">Discount</th>
                      <th scope="col" className="px-4 py-3">Payable</th>
                      <th scope="col" className="px-4 py-3">Paid</th>
                      <th scope="col" className="px-4 py-3">Current Due</th>
                      <th scope="col" className="px-4 py-3">Previous Due</th>
                      <th scope="col" className="px-4 py-3">Status</th>
                      <th scope="col" className="px-4 py-3">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {rows.length === 0 ? (
                      <tr><td colSpan={11} className="px-4 py-12 text-center text-gray-400">No students — add students or generate fees</td></tr>
                    ) : (
                      rows.map((row) => (
                        <tr key={`${row.student.id}-${row.fee?.month ?? 'none'}`} className="hover:bg-gray-50">
                          <td className="px-4 py-3">
                            <p className="font-medium text-gray-900">
                              {row.student.name}
                              {row.student.status === 'dropout' && (
                                <span className="ml-2 rounded-full bg-orange-100 px-2 py-0.5 text-xs font-medium text-orange-800">
                                  Dropout
                                </span>
                              )}
                            </p>
                            <p className="text-xs text-gray-400">
                              {row.student.admissionNumber}
                              {row.student.rollNumber != null ? ` · Roll ${row.student.rollNumber}` : ''}
                            </p>
                          </td>
                          <td className="px-4 py-3 font-mono text-xs">{row.student.referenceNumber ?? '-'}</td>
                          <td className="px-4 py-3">{row.fee ? monthName(row.fee.month) : '-'}</td>
                          <td className="px-4 py-3">{row.fee ? formatBDT(row.fee.baseAmount) : '-'}</td>
                          <td className="px-4 py-3">{row.fee ? formatBDT(row.fee.discountAmount) : '-'}</td>
                          <td className="px-4 py-3">{row.fee ? formatBDT(row.fee.payableAmount) : '-'}</td>
                          <td className="px-4 py-3">{row.fee ? formatBDT(row.fee.paidAmount) : '-'}</td>
                          <td className={`px-4 py-3 font-medium ${row.fee && row.fee.dueAmount > 0 ? 'text-red-600' : ''}`}>
                            {row.fee ? formatBDT(row.fee.dueAmount) : '-'}
                          </td>
                          <td className={`px-4 py-3 ${row.previousDue > 0 ? 'font-medium text-orange-600' : ''}`}>
                            {formatBDT(row.previousDue)}
                          </td>
                          <td className="px-4 py-3">
                            {row.fee ? (
                              <span className={`rounded-full px-2 py-0.5 text-xs font-medium capitalize ${feeStatusBadge(row.fee.status)}`}>
                                {row.fee.status}
                              </span>
                            ) : (
                              <span className="rounded-full bg-gray-100 px-2 py-0.5 text-xs font-medium text-gray-500">
                                not generated
                              </span>
                            )}
                          </td>
                          <td className="px-4 py-3">
                            {row.fee && row.fee.dueAmount > 0 && (
                              <Button size="sm" onClick={() => openCollect(row)}>
                                <HandCoins size={14} className="mr-1" aria-hidden="true" /> Collect
                              </Button>
                            )}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                  {totals && rows.length > 0 && (
                    <tfoot className="border-t bg-gray-50 text-sm font-semibold">
                      <tr>
                        <td className="px-4 py-2">Total (all pages)</td>
                        <td className="px-4 py-2"></td>
                        <td className="px-4 py-2"></td>
                        <td className="px-4 py-2">{formatBDT(totals.base)}</td>
                        <td className="px-4 py-2">{formatBDT(totals.discount)}</td>
                        <td className="px-4 py-2">{formatBDT(totals.payable)}</td>
                        <td className="px-4 py-2">{formatBDT(totals.paid)}</td>
                        <td className="px-4 py-2">{formatBDT(totals.due)}</td>
                        <td className="px-4 py-2">{formatBDT(totals.prev)}</td>
                        <td colSpan={2}></td>
                      </tr>
                    </tfoot>
                  )}
                </table>
              </div>
              {meta && meta.total > 0 && (
                <div className="flex flex-col items-center justify-between gap-3 border-t px-4 py-3 text-sm sm:flex-row">
                  <p className="text-gray-500">
                    Showing {(meta.page - 1) * meta.pageSize + 1}–{Math.min(meta.page * meta.pageSize, meta.total)} of {meta.total} record(s)
                  </p>
                  <div className="flex items-center gap-2">
                    <select
                      className="h-8 rounded-lg border border-gray-300 bg-white px-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500/15"
                      value={String(pageSize)}
                      onChange={(e) => {
                        setPageSize(parseInt(e.target.value, 10));
                        setPage(1);
                      }}
                      aria-label="Rows per page"
                    >
                      {PAGE_SIZE_OPTIONS.map((n) => (
                        <option key={n} value={n}>{n} / page</option>
                      ))}
                    </select>
                    <Button size="sm" variant="outline" disabled={meta.page <= 1} onClick={() => setPage(meta.page - 1)}>
                      Previous
                    </Button>
                    <span className="text-xs text-gray-500">Page {meta.page} of {meta.totalPages}</span>
                    <Button size="sm" variant="outline" disabled={meta.page >= meta.totalPages} onClick={() => setPage(meta.page + 1)}>
                      Next
                    </Button>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        )}
      </div>

      {/* Collect payment modal */}
      <Modal isOpen={!!collectTarget} onClose={() => setCollectTarget(null)} title="Collect Payment" size="lg">
        {collectTarget && (
          <>
            <div className="mb-4 rounded-lg bg-gray-50 p-3 text-sm">
              <p className="font-semibold text-gray-900">
                {collectTarget.student.name} ({collectTarget.student.admissionNumber})
              </p>
              <p className="text-gray-500">
                {collectTarget.student.className} · Section {collectTarget.student.sectionName ?? '-'} ·{' '}
                {collectTarget.fee ? monthName(collectTarget.fee.month) : ''}
              </p>
              {collectTarget.fee && (
                <div className="mt-3">
                  {loadingDues ? (
                    <p className="py-2 text-xs text-gray-400">Loading head-wise dues…</p>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full min-w-[480px] text-xs">
                      <thead className="text-left text-gray-500">
                        <tr>
                          <th scope="col" className="py-1">Pay</th>
                          <th scope="col" className="py-1">Fee Head</th>
                          <th scope="col" className="py-1">Payable</th>
                          <th scope="col" className="py-1">Paid</th>
                          <th scope="col" className="py-1">Due</th>
                          <th scope="col" className="py-1">Amount Now</th>
                        </tr>
                      </thead>
                      <tbody>
                        {headDues.length === 0 ? (
                          <tr>
                            <td colSpan={6} className="py-2 text-gray-400">
                              This month has no head-wise due left.
                            </td>
                          </tr>
                        ) : (
                          headDues.map((h) => {
                            const alloc = headAllocs[h.feeHeadId];
                            const installment = feeHeadInfo[h.feeHeadId]?.installmentAllowed ?? false;
                            const schedule = feeHeadInfo[h.feeHeadId]?.feeSchedule ?? 'monthly';
                            return (
                              <tr key={h.feeHeadId}>
                                <td className="py-1">
                                  <input
                                    type="checkbox"
                                    id={`collect-head-${h.feeHeadId}`}
                                    checked={alloc?.checked ?? false}
                                    onChange={(e) =>
                                      updateAlloc(h.feeHeadId, { checked: e.target.checked, amount: String(h.due) })
                                    }
                                  />
                                </td>
                                <td className="py-1">
                                  <label htmlFor={`collect-head-${h.feeHeadId}`}>
                                    {h.feeHeadName}
                                    <span className="ml-1 text-gray-400">
                                      {schedule === 'yearly'
                                        ? '(yearly)'
                                        : schedule === 'half_yearly'
                                          ? '(half-yearly)'
                                          : installment
                                            ? '(installment ok)'
                                            : ''}
                                    </span>
                                  </label>
                                </td>
                                <td className="py-1">{formatBDT(h.payable)}</td>
                                <td className="py-1">{formatBDT(h.paid)}</td>
                                <td className="py-1 font-medium">{formatBDT(h.due)}</td>
                                <td className="py-1">
                                  <input
                                    type="number"
                                    min="0"
                                    max={h.due}
                                    step="0.01"
                                    value={alloc?.amount ?? ''}
                                    disabled={!alloc?.checked}
                                    aria-label={`Amount to pay for ${h.feeHeadName}`}
                                    onChange={(e) => {
                                      const raw = e.target.value;
                                      const val = parseFloat(raw);
                                      if (raw !== '' && !Number.isNaN(val) && val > h.due) {
                                        updateAlloc(h.feeHeadId, { amount: String(h.due) });
                                        setAmountNotice(`"${h.feeHeadName}" amount cannot exceed its due (${formatBDT(h.due)}) — set to the full due`);
                                      } else {
                                        updateAlloc(h.feeHeadId, { amount: raw });
                                        setAmountNotice('');
                                      }
                                    }}
                                    onWheel={(e) => (e.target as HTMLInputElement).blur()}
                                    className={`h-7 w-24 rounded border px-2 text-xs focus:outline-none focus:ring-1 focus:ring-amber-400 disabled:bg-gray-50 disabled:text-gray-400 ${
                                      installment ? '' : 'bg-gray-50'
                                    }`}
                                    title={installment ? 'Installment accepted — partial amount allowed' : 'Paid in full (no installments)'}
                                  />
                                  {!installment && <span className="ml-1 text-gray-400">full</span>}
                                </td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                      </table>
                    </div>
                  )}
                  {amountNotice && (
                    <p className="mt-2 text-xs font-medium text-red-600">{amountNotice}</p>
                  )}
                  {headDues.length > 0 && (
                    <div className="mt-2 flex items-center justify-between">
                      <div className="flex gap-3 text-xs">
                        <button
                          type="button"
                          className="text-amber-600 hover:underline"
                          onClick={() =>
                            setHeadAllocs(
                              Object.fromEntries(headDues.map((h) => [h.feeHeadId, { checked: true, amount: String(h.due) }])),
                            )
                          }
                        >
                          Pay All Heads
                        </button>
                        <button
                          type="button"
                          className="text-gray-400 hover:underline"
                          onClick={() => setHeadAllocs({})}
                        >
                          Clear
                        </button>
                      </div>
                      <p className="text-sm">
                        Total to pay: <strong className="text-gray-900">BDT {formatBDT(allocTotal)}</strong>
                      </p>
                    </div>
                  )}
                </div>
              )}
              <p className="mt-2 text-xs text-gray-500">
                Previous due ({formatBDT(collectTarget.previousDue)}) belongs to earlier months — select that month in the
                filter and collect it from its own row.
              </p>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Select
                label="Payment Method"
                value={collectForm.paymentMethod}
                onChange={(v) => setCollectForm({ ...collectForm, paymentMethod: v })}
                options={[
                  { value: 'cash', label: 'Cash' },
                  { value: 'bank', label: 'Bank' },
                  { value: 'mfs', label: 'Mobile Financial Service' },
                  { value: 'card', label: 'Card' },
                  { value: 'other', label: 'Other' },
                ]}
              />
              {collectForm.paymentMethod !== 'cash' && (
                <>
                  <Input
                    label="Reference ID"
                    value={collectForm.transactionRef}
                    readOnly
                    title="Auto-filled from the student's reference number"
                    className="cursor-not-allowed bg-gray-50 text-gray-500"
                  />
                  <Input label="Bank / MFS Name" value={collectForm.bankName} onChange={(e) => setCollectForm({ ...collectForm, bankName: e.target.value })} />
                  <Input
                    label="Payment Transaction ID"
                    value={collectForm.paymentTransactionId}
                    onChange={(e) =>
                      setCollectForm({ ...collectForm, paymentTransactionId: e.target.value.replace(/[^a-zA-Z0-9]/g, '') })
                    }
                    title="Letters and digits only (optional)"
                  />
                </>
              )}
              <DateInput label="Payment Date" value={collectForm.paymentDate} onChange={(v) => setCollectForm({ ...collectForm, paymentDate: v })} />
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <Button variant="outline" onClick={() => setCollectTarget(null)}>Cancel</Button>
              <Button onClick={handleCollect} disabled={collecting}>
                <HandCoins size={14} className="mr-1" aria-hidden="true" /> {collecting ? 'Processing…' : 'Collect Payment'}
              </Button>
            </div>
          </>
        )}
      </Modal>

      {/* Receipt modal */}
      <Modal isOpen={!!receipt} onClose={() => setReceipt(null)} title="Payment Receipt" size="md">
        {receipt && (
          <div id="receipt-print" className="text-sm">
            <div className="mb-3 text-center">
              <p className="text-lg font-bold text-gray-900">{receipt.receipt.student.school?.name ?? 'School'}</p>
              <p className="text-xs text-gray-500">Money Receipt</p>
            </div>
            <dl className="space-y-1.5 border-y py-3">
              {[
                ['Receipt No', receipt.receipt.receiptNumber],
                ['Payment Date', formatDate(receipt.payment.paymentDate)],
                ['Student', `${receipt.receipt.student.name} (${receipt.receipt.student.admissionNumber})`],
                ['Class', `${receipt.receipt.student.schoolClass?.name ?? '-'} · Section ${receipt.receipt.student.section?.name ?? '-'}`],
                ['Fee Month', monthName(receipt.fee.month)],
                ['Gross Annual Fee', `BDT ${formatBDT(receipt.fee.baseAmount)}`],
                ['Discount', `BDT ${formatBDT(receipt.fee.discountAmount)}`],
                ['Payable', `BDT ${formatBDT(receipt.fee.payableAmount)}`],
                ['Amount Paid', `BDT ${formatBDT(receipt.payment.amount)}`],
                ...(receipt.payment.allocations ?? []).map(
                  (a) => [`Paid — ${a.feeHeadName}`, `BDT ${formatBDT(a.amount)}`] as [string, string],
                ),
                ['Remaining Due', `BDT ${formatBDT(Math.max(0, parseFloat(receipt.fee.payableAmount) - parseFloat(receipt.fee.paidAmount)))}`],
                ['Payment Method', receipt.payment.paymentMethod.toUpperCase()],
                ...(receipt.payment.transactionRef ? [['Reference', receipt.payment.transactionRef]] : []),
                ...(receipt.payment.paymentTransactionId ? [['Transaction ID', receipt.payment.paymentTransactionId]] : []),
              ].map(([k, v]) => (
                <div key={k as string} className="flex justify-between">
                  <dt className="text-gray-500">{k}</dt>
                  <dd className="font-medium text-gray-900">{v}</dd>
                </div>
              ))}
            </dl>
            <p className="mt-3 flex items-center gap-1 text-green-700">
              <BadgeCheck size={16} /> Payment recorded successfully
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <Button variant="outline" onClick={() => window.print()}>
                <Printer size={14} className="mr-1" aria-hidden="true" /> Print
              </Button>
              <Button onClick={() => setReceipt(null)}>Done</Button>
            </div>
          </div>
        )}
      </Modal>
    </>
  );
}
