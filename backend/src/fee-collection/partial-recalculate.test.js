require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { FeeCollectionService } = require('./fee-collection.service.ts');
const { mergePartialBreakdown, computeHeadWisePaid } = require('./head-wise-paid.ts');
const { buildBreakdown, computeFeeTotals } = require('../fee-management/fee-calculation.ts');

process.env.FEE_ADMISSION_RULES = 'on';

const YEAR = { id: 'y2026', name: '2026', startDate: '2026-01-01', endDate: '2026-12-31' };
const TUITION = { id: 'h-tuition', name: 'Tuition Fee', feeSchedule: 'monthly', applicableTo: 'all' };
const ADMISSION = { id: 'h-adm', name: 'Admission Fee', feeSchedule: 'yearly', applicableTo: 'new_students' };
const ANNUAL = { id: 'h-annual', name: 'Annual Fund', feeSchedule: 'monthly', applicableTo: 'all' };

const row = (head, month, amount) => ({
  schoolId: 's1',
  academicYearId: YEAR.id,
  classId: 'c1',
  month,
  feeHeadId: head.id,
  feeHead: head,
  amount: String(amount),
});

// Tuition every month; Admission Fee only in January (one-time annual head,
// caught up in the first billable month of a student admitted later).
const STRUCTURE = [
  ...Array.from({ length: 12 }, (_, i) => row(TUITION, i + 1, 1000)),
  row(ADMISSION, 1, 500),
];

const line = (head, base, discount = 0) => ({
  feeHeadId: head.id,
  feeHeadName: head.name,
  base,
  discount,
  payable: base - discount,
});

// The reported scenario: student admitted in February. February's fee was
// generated with tuition + the caught-up Admission Fee; tuition was collected,
// the Admission Fee head is still unpaid, so the month is PARTIAL.
const partialFebruaryFee = (overrides = {}) => ({
  id: 'fee-feb',
  studentId: 'st1',
  schoolId: 's1',
  academicYearId: YEAR.id,
  classId: 'c1',
  month: 2,
  status: 'partial',
  baseAmount: '1500.00',
  discountAmount: '0.00',
  payableAmount: '1500.00',
  paidAmount: '1000.00',
  breakdown: [line(TUITION, 1000), line(ADMISSION, 500)],
  ...overrides,
});

const tuitionPayment = {
  id: 'p1',
  studentFeeId: 'fee-feb',
  amount: '1000.00',
  status: 'completed',
  allocations: [{ feeHeadId: TUITION.id, feeHeadName: TUITION.name, amount: 1000 }],
};

// Admitted inside February → isNew, so the new_students Admission Fee applies.
const studentFixture = () => ({
  id: 'st1',
  schoolId: 's1',
  admissionDate: '2026-02-10',
  studentType: null,
  studentTypeAcademicYearId: null,
});

const discount = (overrides = {}) => ({
  id: 'd1',
  studentId: 'st1',
  academicYearId: YEAR.id,
  feeHeadId: ADMISSION.id,
  type: 'fixed',
  value: '200.00',
  isRecurring: false,
  effectiveFromMonth: 2,
  effectiveToMonth: 2,
  isActive: true,
  ...overrides,
});

function fakeManager(data) {
  return {
    findOne: async () => {
      const v = data.Student;
      return Array.isArray(v) ? (v[0] ?? null) : (v ?? null);
    },
    find: async (Entity) => {
      const v = data[Entity.name];
      if (v === undefined) return [];
      return Array.isArray(v) ? v : [v];
    },
    save: async (entity) => {
      data.saved.push(entity);
      return entity;
    },
    saved: data.saved,
  };
}

const service = () => new FeeCollectionService(null, null, null, null, null);

test('a discount added after generation reaches a partially-paid month (reported bug)', async () => {
  const fee = partialFebruaryFee();
  const manager = fakeManager({
    saved: [],
    Student: [studentFixture()],
    AcademicYear: [YEAR],
    StudentFee: [fee],
    StudentDiscount: [discount()],
    FeeStructure: STRUCTURE,
    Payment: [tuitionPayment],
  });

  const { updated } = await service().recalculateStudentFees('st1', YEAR.id, manager);

  assert.equal(updated, 1);
  // The collected tuition line is untouched — money already taken never moves.
  assert.deepEqual(fee.breakdown[0], line(TUITION, 1000));
  // The uncollected Admission Fee head picked up the new discount.
  assert.deepEqual(fee.breakdown[1], line(ADMISSION, 500, 200));
  assert.equal(fee.baseAmount, '1500.00');
  assert.equal(fee.discountAmount, '200.00');
  assert.equal(fee.payableAmount, '1300.00');
  assert.equal(fee.paidAmount, '1000.00');
  assert.equal(fee.status, 'partial');
  assert.ok(manager.saved.includes(fee));
});

test('percentage discount on the uncollected head of a partial month', async () => {
  const fee = partialFebruaryFee();
  const manager = fakeManager({
    saved: [],
    Student: [studentFixture()],
    AcademicYear: [YEAR],
    StudentFee: [fee],
    StudentDiscount: [discount({ type: 'percentage', value: '10.00' })],
    FeeStructure: STRUCTURE,
    Payment: [tuitionPayment],
  });

  await service().recalculateStudentFees('st1', YEAR.id, manager);

  assert.deepEqual(fee.breakdown[1], line(ADMISSION, 500, 50));
  assert.equal(fee.discountAmount, '50.00');
  assert.equal(fee.payableAmount, '1450.00');
  assert.equal(fee.status, 'partial');
});

test('the February-to-February range keeps other months of a partial row untouched', async () => {
  const fee = partialFebruaryFee();
  const manager = fakeManager({
    saved: [],
    Student: [studentFixture()],
    AcademicYear: [YEAR],
    StudentFee: [fee],
    // Range outside February: March only.
    StudentDiscount: [discount({ effectiveFromMonth: 3, effectiveToMonth: 3 })],
    FeeStructure: STRUCTURE,
    Payment: [tuitionPayment],
  });

  const { updated } = await service().recalculateStudentFees('st1', YEAR.id, manager);

  assert.equal(updated, 0);
  assert.equal(fee.discountAmount, '0.00');
  assert.equal(fee.payableAmount, '1500.00');
  assert.ok(!manager.saved.includes(fee));
});

test('a recurring head-level discount also lands on a partial month', async () => {
  const fee = partialFebruaryFee();
  const manager = fakeManager({
    saved: [],
    Student: [studentFixture()],
    AcademicYear: [YEAR],
    StudentFee: [fee],
    StudentDiscount: [discount({ isRecurring: true, effectiveFromMonth: null, effectiveToMonth: null })],
    FeeStructure: STRUCTURE,
    Payment: [tuitionPayment],
  });

  await service().recalculateStudentFees('st1', YEAR.id, manager);

  assert.deepEqual(fee.breakdown[1], line(ADMISSION, 500, 200));
  assert.equal(fee.discountAmount, '200.00');
});

test('a 100% admission-fee discount on a partial month closes it as paid', async () => {
  const fee = partialFebruaryFee();
  const manager = fakeManager({
    saved: [],
    Student: [studentFixture()],
    AcademicYear: [YEAR],
    StudentFee: [fee],
    StudentDiscount: [discount({ value: '500.00' })],
    FeeStructure: STRUCTURE,
    Payment: [tuitionPayment],
  });

  await service().recalculateStudentFees('st1', YEAR.id, manager);

  assert.deepEqual(fee.breakdown[1], line(ADMISSION, 500, 500));
  assert.equal(fee.payableAmount, '1000.00');
  assert.equal(fee.paidAmount, '1000.00');
  // Nothing left to collect: the month flips from partial to paid.
  assert.equal(fee.status, 'paid');
});

test('fully-paid and cancelled rows are never rewritten', async () => {
  const paid = partialFebruaryFee({
    id: 'fee-paid',
    status: 'paid',
    paidAmount: '1500.00',
  });
  const cancelled = partialFebruaryFee({ id: 'fee-cancelled', status: 'cancelled' });
  const manager = fakeManager({
    saved: [],
    Student: [studentFixture()],
    AcademicYear: [YEAR],
    StudentFee: [paid, cancelled],
    StudentDiscount: [discount()],
    FeeStructure: STRUCTURE,
    Payment: [tuitionPayment],
  });

  const { updated } = await service().recalculateStudentFees('st1', YEAR.id, manager);

  assert.equal(updated, 0);
  assert.equal(paid.discountAmount, '0.00');
  assert.equal(cancelled.discountAmount, '0.00');
  assert.equal(manager.saved.length, 0);
});

test('head removed from the structure: unpaid line dropped, collected line kept', async () => {
  const fee = partialFebruaryFee();
  // Structure without the Admission Fee head.
  const manager = fakeManager({
    saved: [],
    Student: [studentFixture()],
    AcademicYear: [YEAR],
    StudentFee: [fee],
    StudentDiscount: [],
    FeeStructure: STRUCTURE.filter((r) => r.feeHeadId !== ADMISSION.id),
    Payment: [tuitionPayment],
  });

  await service().recalculateStudentFees('st1', YEAR.id, manager);

  assert.equal(fee.breakdown.length, 1);
  assert.deepEqual(fee.breakdown[0], line(TUITION, 1000));
  assert.equal(fee.payableAmount, '1000.00');
});

test('head added to the structure after generation: appended to a partial month', async () => {
  const fee = partialFebruaryFee();
  const manager = fakeManager({
    saved: [],
    Student: [studentFixture()],
    AcademicYear: [YEAR],
    StudentFee: [fee],
    StudentDiscount: [],
    FeeStructure: [...STRUCTURE, row(ANNUAL, 2, 300)],
    Payment: [tuitionPayment],
  });

  await service().recalculateStudentFees('st1', YEAR.id, manager);

  assert.equal(fee.breakdown.length, 3);
  assert.deepEqual(fee.breakdown[2], line(ANNUAL, 300));
  assert.equal(fee.baseAmount, '1800.00');
  assert.equal(fee.payableAmount, '1800.00');
});

test('after the merge a payment can still be allocated head-wise against the discounted due', () => {
  const current = [line(TUITION, 1000), line(ADMISSION, 500)];
  const rebuilt = [line(TUITION, 1000), line(ADMISSION, 500, 200)];
  const headPaid = computeHeadWisePaid(current, [tuitionPayment]);
  assert.deepEqual([...headPaid], [[TUITION.id, 1000]]);

  const merged = mergePartialBreakdown(current, rebuilt, headPaid);
  assert.deepEqual(merged, [line(TUITION, 1000), line(ADMISSION, 500, 200)]);

  const totals = computeFeeTotals(merged);
  assert.equal(totals.payableAmount, 1300);

  // Collecting the discounted Admission Fee afterwards attributes correctly.
  const after = computeHeadWisePaid(merged, [
    tuitionPayment,
    {
      id: 'p2',
      studentFeeId: 'fee-feb',
      amount: '300.00',
      status: 'completed',
      allocations: [{ feeHeadId: ADMISSION.id, feeHeadName: ADMISSION.name, amount: 300 }],
    },
  ]);
  assert.deepEqual([...after], [[TUITION.id, 1000], [ADMISSION.id, 300]]);
});

test('mergePartialBreakdown keeps stored order and re-prices only unpaid heads', () => {
  const current = [line(ADMISSION, 500), line(TUITION, 1000)];
  const headPaid = new Map([[TUITION.id, 1000]]);
  const rebuilt = [line(TUITION, 1200), line(ADMISSION, 500, 200)];

  const merged = mergePartialBreakdown(current, rebuilt, headPaid);

  // Stored order preserved; the collected tuition line keeps its old amount
  // even though the structure now charges 1200.
  assert.deepEqual(merged, [line(ADMISSION, 500, 200), line(TUITION, 1000)]);
});

test('full pipeline on an unpaid row is unchanged: wholesale rebuild with discounts', async () => {
  const fee = partialFebruaryFee({ id: 'fee-feb', status: 'due', paidAmount: '0.00', breakdown: [line(TUITION, 1000), line(ADMISSION, 500)] });
  const manager = fakeManager({
    saved: [],
    Student: [studentFixture()],
    AcademicYear: [YEAR],
    StudentFee: [fee],
    StudentDiscount: [discount()],
    FeeStructure: STRUCTURE,
    Payment: [],
  });

  await service().recalculateStudentFees('st1', YEAR.id, manager);

  assert.deepEqual(fee.breakdown, [line(TUITION, 1000), line(ADMISSION, 500, 200)]);
  assert.equal(fee.discountAmount, '200.00');
  assert.equal(fee.payableAmount, '1300.00');
  assert.equal(fee.status, 'due');
});

test('a recalculated discount is visible through the exact totals the collection view reads', () => {
  const breakdown = [line(TUITION, 1000), line(ADMISSION, 500, 200)];
  const totals = computeFeeTotals(breakdown);
  const rebuilt = buildBreakdown(
    [row(TUITION, 2, 1000), row(ADMISSION, 1, 500)],
    [discount()],
    'st1',
    2,
  );
  assert.deepEqual(totals, computeFeeTotals(rebuilt));
});
