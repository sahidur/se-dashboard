require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { FeeCollectionService } = require('./fee-collection.service.ts');

// Regression tests for the reported data loss (student admitted in February,
// 10% Admission-fee discount): a recalculation that runs WITHOUT the
// admission-rules context — e.g. from an environment where
// FEE_ADMISSION_RULES is not set, such as a one-off script — must never
// strip the catch-up "admission package" (tuition + Admission Fee + other
// January-only heads) off a not-fully-paid invoice.

const YEAR = { id: 'y2026', name: '2026', startDate: '2026-01-01', endDate: '2026-12-31' };
const TUITION = { id: 'h-tuition', name: 'Monthly Tuition Fee', feeSchedule: 'monthly', applicableTo: 'all' };
const PLAYZONE = { id: 'h-play', name: 'Play Zone fee', feeSchedule: 'monthly', applicableTo: 'all' };
const COMPUTER = { id: 'h-comp', name: 'Computer Lab fee', feeSchedule: 'monthly', applicableTo: 'all' };
const ADMISSION = { id: 'h-adm', name: 'Admission Fee', feeSchedule: 'yearly', applicableTo: 'new_students' };
const FORMFEE = { id: 'h-form', name: 'Admission Form Fee', feeSchedule: 'monthly', applicableTo: 'new_students' };
const SPORTS = { id: 'h-sports', name: 'Sports Fee', feeSchedule: 'yearly', applicableTo: 'all' };
const LIBRARY = { id: 'h-lib', name: 'Classroom library fee', feeSchedule: 'yearly', applicableTo: 'all' };
const FORMATIVE = { id: 'h-formative', name: 'Formative Assessment Fee', feeSchedule: 'yearly', applicableTo: 'all' };
const BOOKS = { id: 'h-books', name: 'Books and Materials Fee', feeSchedule: 'yearly', applicableTo: 'all' };
const EVENT = { id: 'h-event', name: 'Event fee', feeSchedule: 'yearly', applicableTo: 'all' };

const row = (head, month, amount) => ({
  schoolId: 's1',
  academicYearId: YEAR.id,
  classId: 'c1',
  month,
  feeHeadId: head.id,
  feeHead: head,
  amount: String(amount),
});

// The real class grid: monthly heads every month, one-time heads only in
// January (charged there, or caught up in the admission month).
const STRUCTURE = [
  ...Array.from({ length: 12 }, (_, i) => row(TUITION, i + 1, 1600)),
  ...Array.from({ length: 12 }, (_, i) => row(PLAYZONE, i + 1, 250)),
  ...Array.from({ length: 12 }, (_, i) => row(COMPUTER, i + 1, 250)),
  row(ADMISSION, 1, 13000),
  row(FORMFEE, 1, 200),
  row(SPORTS, 1, 400),
  row(LIBRARY, 1, 1200),
  row(FORMATIVE, 1, 100),
  row(BOOKS, 1, 2770),
  row(EVENT, 1, 300),
];

const line = (head, base, discount = 0) => ({
  feeHeadId: head.id,
  feeHeadName: head.name,
  base,
  discount,
  payable: base - discount,
});

// February after the admission-date reconcile correctly added the package to
// the paid month: three monthly heads collected (2100), seven catch-up heads
// still due, status partial, payable 20070.
const strippedVictimFee = () => ({
  id: 'fee-feb',
  studentId: 'st1',
  schoolId: 's1',
  academicYearId: YEAR.id,
  classId: 'c1',
  month: 2,
  status: 'partial',
  baseAmount: '20070.00',
  discountAmount: '0.00',
  payableAmount: '20070.00',
  paidAmount: '2100.00',
  breakdown: [
    line(TUITION, 1600),
    line(PLAYZONE, 250),
    line(COMPUTER, 250),
    line(ADMISSION, 13000),
    line(FORMFEE, 200),
    line(SPORTS, 400),
    line(LIBRARY, 1200),
    line(FORMATIVE, 100),
    line(BOOKS, 2770),
    line(EVENT, 300),
  ],
});

const monthlyPayment = {
  id: 'p1',
  studentFeeId: 'fee-feb',
  amount: '2100.00',
  status: 'completed',
  allocations: [
    { feeHeadId: TUITION.id, feeHeadName: TUITION.name, amount: 1600 },
    { feeHeadId: PLAYZONE.id, feeHeadName: PLAYZONE.name, amount: 250 },
    { feeHeadId: COMPUTER.id, feeHeadName: COMPUTER.name, amount: 250 },
  ],
};

// Admitted 1 February (stored as the late-January UTC instant) → first
// billable month 2, new student.
const studentFixture = () => ({
  id: 'st1',
  schoolId: 's1',
  admissionDate: '2026-02-01',
  studentType: null,
  studentTypeAcademicYearId: null,
});

const admissionDiscount = (overrides = {}) => ({
  id: 'd1',
  studentId: 'st1',
  academicYearId: YEAR.id,
  feeHeadId: ADMISSION.id,
  type: 'percentage',
  value: '10.00',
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

const withEnv = (value, fn) => {
  const previous = process.env.FEE_ADMISSION_RULES;
  process.env.FEE_ADMISSION_RULES = value;
  return Promise.resolve(fn()).finally(() => {
    if (previous === undefined) delete process.env.FEE_ADMISSION_RULES;
    else process.env.FEE_ADMISSION_RULES = previous;
  });
};

test('rules OFF: a context-less recalculation must not strip the catch-up package off a partial invoice', async () =>
  withEnv('', async () => {
    const fee = strippedVictimFee();
    const before = JSON.stringify(fee.breakdown);
    const manager = fakeManager({
      saved: [],
      Student: [studentFixture()],
      AcademicYear: [YEAR],
      StudentFee: [fee],
      StudentDiscount: [],
      FeeStructure: STRUCTURE,
      Payment: [monthlyPayment],
    });

    const { updated } = await service().recalculateStudentFees('st1', YEAR.id, manager);

    assert.equal(updated, 0);
    assert.equal(manager.saved.length, 0);
    assert.equal(JSON.stringify(fee.breakdown), before);
    assert.equal(fee.status, 'partial');
    assert.equal(fee.payableAmount, '20070.00');
  }));

test('rules OFF: a fully-unpaid row carrying catch-up heads is also left alone', async () =>
  withEnv('', async () => {
    const fee = strippedVictimFee();
    fee.status = 'due';
    fee.paidAmount = '0.00';
    const before = JSON.stringify(fee.breakdown);
    const manager = fakeManager({
      saved: [],
      Student: [studentFixture()],
      AcademicYear: [YEAR],
      StudentFee: [fee],
      StudentDiscount: [],
      FeeStructure: STRUCTURE,
      Payment: [],
    });

    const { updated } = await service().recalculateStudentFees('st1', YEAR.id, manager);

    assert.equal(updated, 0);
    assert.equal(JSON.stringify(fee.breakdown), before);
  }));

test('rules OFF: plain legacy rows without rule-driven heads still re-price normally', async () =>
  withEnv('', async () => {
    const fee = {
      id: 'fee-nov',
      studentId: 'st1',
      schoolId: 's1',
      academicYearId: YEAR.id,
      classId: 'c1',
      month: 11,
      status: 'due',
      baseAmount: '2100.00',
      discountAmount: '0.00',
      payableAmount: '2100.00',
      paidAmount: '0.00',
      breakdown: [line(TUITION, 1600), line(PLAYZONE, 250), line(COMPUTER, 250)],
    };
    const manager = fakeManager({
      saved: [],
      Student: [studentFixture()],
      AcademicYear: [YEAR],
      StudentFee: [fee],
      StudentDiscount: [
        { id: 'd2', studentId: 'st1', academicYearId: YEAR.id, feeHeadId: TUITION.id, type: 'percentage', value: '10.00', isRecurring: true, effectiveFromMonth: null, effectiveToMonth: null, isActive: true },
      ],
      FeeStructure: STRUCTURE,
      Payment: [],
    });

    const { updated } = await service().recalculateStudentFees('st1', YEAR.id, manager);

    assert.equal(updated, 1);
    assert.deepEqual(fee.breakdown[0], line(TUITION, 1600, 160));
    assert.equal(fee.payableAmount, '1940.00');
  }));

test('rules ON but context unresolvable: the row is skipped, never legacy-rebuilt', async () =>
  withEnv('on', async () => {
    const fee = strippedVictimFee();
    const before = JSON.stringify(fee.breakdown);
    const manager = fakeManager({
      saved: [],
      // No student / year rows: loadFeeContexts cannot resolve a context.
      Student: [],
      AcademicYear: [],
      StudentFee: [fee],
      StudentDiscount: [],
      FeeStructure: STRUCTURE,
      Payment: [monthlyPayment],
    });

    const { updated, skipped } = await service().recalculateStudentFees('st1', YEAR.id, manager);

    assert.equal(updated, 0);
    assert.equal(skipped, 1);
    assert.equal(JSON.stringify(fee.breakdown), before);
    assert.equal(fee.status, 'partial');
  }));

test('rules ON with the context: the 10% Admission-fee discount reaches the catch-up line (the reported request)', async () =>
  withEnv('on', async () => {
    const fee = strippedVictimFee();
    const manager = fakeManager({
      saved: [],
      Student: [studentFixture()],
      AcademicYear: [YEAR],
      StudentFee: [fee],
      StudentDiscount: [admissionDiscount()],
      FeeStructure: STRUCTURE,
      Payment: [monthlyPayment],
    });

    const { updated } = await service().recalculateStudentFees('st1', YEAR.id, manager);

    assert.equal(updated, 1);
    // Collected monthly heads keep their stored lines and amounts.
    assert.deepEqual(fee.breakdown[0], line(TUITION, 1600));
    assert.deepEqual(fee.breakdown[1], line(PLAYZONE, 250));
    assert.deepEqual(fee.breakdown[2], line(COMPUTER, 250));
    // The uncollected Admission Fee head is re-priced with the discount — and
    // every other catch-up head survives the recalculation.
    assert.deepEqual(fee.breakdown[3], line(ADMISSION, 13000, 1300));
    assert.ok(fee.breakdown.some((l) => l.feeHeadId === BOOKS.id && l.payable === 2770));
    assert.ok(fee.breakdown.some((l) => l.feeHeadId === EVENT.id && l.payable === 300));
    assert.equal(fee.baseAmount, '20070.00');
    assert.equal(fee.discountAmount, '1300.00');
    assert.equal(fee.payableAmount, '18770.00');
    assert.equal(fee.paidAmount, '2100.00');
    assert.equal(fee.status, 'partial');
  }));
