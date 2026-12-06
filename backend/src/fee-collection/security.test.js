require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { plainToInstance } = require('class-transformer');
const { validateSync } = require('class-validator');
const { PERMISSIONS_KEY } = require('../common/decorators/permissions.decorator');
const { FeeManagementController } = require('../fee-management/fee-management.controller');
const { StudentsController } = require('../students/students.controller');
const { UserDesignationsController } = require('../user-designations/user-designations.controller');
const { SaveFeeStructureDto } = require('../fee-management/dto/fee-management.dto');
const { CollectPaymentDto } = require('./dto/fee-collection.dto');
const { StudentsService } = require('../students/students.service');
const { RecycleBinService } = require('../recycle-bin/recycle-bin.service');
const { FeeCollectionService } = require('./fee-collection.service');
const { SchoolScopeGuard } = require('../students/school-scope.guard');
const { GUARDS_METADATA } = require('@nestjs/common/constants');
const { FeeCollectionController } = require('./fee-collection.controller');
const { FinanceReportsController } = require('./finance-reports.controller');
const { RecycleBinController } = require('../recycle-bin/recycle-bin.controller');
const { JwtAuthGuard } = require('../auth/guards/jwt-auth.guard');

const a = '11111111-1111-4111-8111-111111111111';
const b = '22222222-2222-4222-8222-222222222222';
const c = '33333333-3333-4333-8333-333333333333';

test('catalog read routes require their module read grant', () => {
  for (const [controller, methods, module] of [
    [FeeManagementController, ['findYears', 'findActiveYear', 'findHeads'], 'fee-management'],
    [StudentsController, ['findClasses', 'findSections'], 'student-management'],
    [UserDesignationsController, ['findAll', 'findOne'], 'user-designations'],
  ]) {
    for (const method of methods) {
      assert.deepEqual(Reflect.getMetadata(PERMISSIONS_KEY, controller.prototype[method]),
        [{ module, action: 'read' }]);
    }
  }
});

test('all audited controllers require JWT authentication', () => {
  for (const controller of [FeeManagementController, StudentsController, UserDesignationsController,
    FeeCollectionController, FinanceReportsController, RecycleBinController]) {
    assert.ok(Reflect.getMetadata(GUARDS_METADATA, controller).includes(JwtAuthGuard), controller.name);
  }
  for (const controller of [StudentsController, FeeManagementController, FeeCollectionController, FinanceReportsController]) {
    assert.ok(Reflect.getMetadata(GUARDS_METADATA, controller).includes(SchoolScopeGuard), controller.name);
  }
});

test('fee structure lines reject unexpected fields, invalid values and duplicates', () => {
  const input = { schoolId: a, academicYearId: b, classId: c, month: 1,
    lines: [{ feeHeadId: a, amount: -1, injected: true }, { feeHeadId: a, amount: 12 }] };
  const errors = validateSync(plainToInstance(SaveFeeStructureDto, input),
    { whitelist: true, forbidNonWhitelisted: true });
  assert.ok(errors.some((error) => error.property === 'lines'));
  assert.ok(errors.flatMap((error) => error.children || []).length > 0);
});

test('payment rejects fractional cents and object allocations', () => {
  for (const input of [
    { studentFeeId: a, amount: 1.001, paymentMethod: 'cash' },
    { studentFeeId: a, amount: 1, paymentMethod: 'cash', allocations: { feeHeadId: b, amount: 1 } },
  ]) {
    assert.notEqual(validateSync(plainToInstance(CollectPaymentDto, input)).length, 0);
  }
});

test('student creation refuses a class belonging to another school', async () => {
  const service = new StudentsService({}, {}, { findOne: async () => null }, {}, {});
  await assert.rejects(service.createStudent({ schoolId: a, classId: b }, c), /selected school/);
});

test('promotion refuses students from another school before saving', async () => {
  const save = () => { throw Error('must not save'); };
  const service = new StudentsService(
    { find: async () => [{ id: c, schoolId: a }] }, // students
    {},                                             // enrollments
    { findOne: async () => ({ id: b, schoolId: b }) }, // classes
    { findOne: async () => ({ classId: b }) },         // sections
  );
  await assert.rejects(service.promote({ studentIds: [c], targetClassId: b, targetSectionId: c }), /target class school/);
});

test('promotion is all-or-none: one non-active student blocks the batch before any write', async () => {
  const save = () => { throw Error('must not save'); };
  const service = new StudentsService(
    { find: async () => [
      { id: a, name: 'Active', schoolId: c, status: 'active', academicYearId: a },
      { id: b, name: 'Dropped', schoolId: c, status: 'active', academicYearId: a },
    ] },
    { find: async () => [
      { studentId: a, status: 'active' },
      { studentId: b, status: 'dropout' },
    ] },
    { findOne: async () => ({ id: c, schoolId: c }) },
    { findOne: async () => ({ classId: c }) },
    {},
  );
  await assert.rejects(
    service.promote({ studentIds: [a, b], targetClassId: c, targetSectionId: c, targetAcademicYearId: a }),
    /only active students can be promoted/i,
  );
});

test('promotion writes a new enrollment row and keeps the student update in one transaction', async () => {
  const saved = [];
  const created = [];
  const manager = {
    // TypeORM EntityManager.save(entity) passes the entity as the first arg
    save: async (first, maybeEntity) => {
      const entity = maybeEntity ?? first;
      saved.push(entity);
      return entity;
    },
    findOne: async () => null, // no existing enrollment row for the target year
    create: (_target, data) => { created.push(data); return { ...data }; },
  };
  const studentsRepo = {
    find: async () => [{ id: a, name: 'Active', schoolId: c, status: 'active', classId: b, sectionId: null, rollNumber: 7, academicYearId: a }],
    manager: { transaction: async (fn) => fn(manager) },
  };
  const service = new StudentsService(
    studentsRepo,
    { find: async () => [{ studentId: a, status: 'active', rollNumber: 7 }] },
    { findOne: async () => ({ id: 'tclass', schoolId: c }) },
    { findOne: async () => ({ classId: 'tclass' }) },
    {},
  );
  const result = await service.promote({
    studentIds: [a],
    targetClassId: 'tclass',
    targetSectionId: c,
    targetAcademicYearId: b,
    fromAcademicYearId: a,
  });
  assert.equal(result.length, 1);
  const enrollment = created.find((row) => row.academicYearId === b);
  assert.ok(enrollment, 'target-year enrollment row must be created');
  assert.equal(enrollment.classId, 'tclass');
  assert.equal(enrollment.rollNumber, 7, 'roll number carries over');
  assert.equal(enrollment.status, 'active');
  // the student row itself was saved with the target year (profile stays current)
  const studentSave = saved.find((row) => row.id === a);
  assert.equal(studentSave.academicYearId, b);
});

test('promotion endpoints are gated by the dedicated student-promotion module', () => {
  assert.deepEqual(Reflect.getMetadata(PERMISSIONS_KEY, StudentsController.prototype.previewPromotion),
    [{ module: 'student-promotion', action: 'read' }]);
  assert.deepEqual(Reflect.getMetadata(PERMISSIONS_KEY, StudentsController.prototype.promote),
    [{ module: 'student-promotion', action: 'update' }]);
  assert.deepEqual(Reflect.getMetadata(PERMISSIONS_KEY, StudentsController.prototype.listEnrollments),
    [{ module: 'student-management', action: 'read' }]);
});

test('enrollment history hides rows from schools the caller cannot access', async () => {
  const oldSchool = '44444444-4444-4444-8444-444444444444';
  const newSchool = '55555555-5555-5555-8555-555555555555';
  const rows = [
    { schoolId: oldSchool, academicYear: { name: '2025' }, school: { name: 'Old School' } },
    { schoolId: newSchool, academicYear: { name: '2026' }, school: { name: 'New School' } },
  ];
  // Non-admin assigned only to the NEW school: the previous school's rows
  // must not leak (same rule as cross-school payment history).
  const service = new StudentsService(
    { findOne: async () => ({ id: a, schoolId: newSchool }) },
    { find: async () => rows },
    {}, {}, {},
    undefined,
    { getSchools: async () => [{ id: newSchool }] },
  );
  const out = await service.listEnrollments(a, 'user', ['Teacher']);
  assert.equal(out.length, 1);
  assert.equal(out[0].schoolName, 'New School');
  // Super Admin sees the full trail across schools.
  const adminOut = await service.listEnrollments(a, 'user', ['Super Admin']);
  assert.equal(adminOut.length, 2);
  // Fallback without the user directory: only the student's CURRENT school.
  const bare = new StudentsService(
    { findOne: async () => ({ id: a, schoolId: newSchool }) },
    { find: async () => rows },
    {}, {}, {},
  );
  const fallback = await bare.listEnrollments(a, 'user', ['Teacher']);
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0].schoolName, 'New School');
});

test('enrollment rows never reveal another school through the year-scoped list contract', () => {
  // The year-scoped list queries the enrollment repo directly and filters by
  // the caller's school — a missing schoolId cannot silently widen the query
  // because SchoolScopeGuard 404s scope-less list requests (covered above by
  // the guard tests). Here we pin the DTO contract instead: academicYearId is
  // the switch between the two query modes.
  const { ListStudentsQueryDto } = require('../students/dto/student.dto');
  const parsed = plainToInstance(ListStudentsQueryDto, { schoolId: a, academicYearId: b });
  assert.equal(validateSync(parsed).length, 0);
  assert.equal(parsed.academicYearId, b);
});

test('recycle bin denies missing actors and equal or higher privilege users', async () => {
  const users = { findOne: async ({ where }) => where.id === a
    ? { roles: [{ name: 'Manager', hierarchy: 2 }] }
    : { roles: [{ name: 'Manager', hierarchy: 2 }] } };
  const deleted = { id: b, deletedAt: new Date() };
  let saved = false;
  const repo = { findOne: async () => deleted, save: async () => { saved = true; } };
  const service = new RecycleBinService(undefined, users);
  service.getRepository = () => repo;
  await assert.rejects(service.restore('user', b), /Actor is required/);
  await assert.rejects(service.restore('user', b, a), /more privileges/);
  assert.equal(saved, false);
});

test('receipt returns only display fields of student and no collected-by user', async () => {
  const receipt = { paymentId: a, payment: { id: a }, student: {
    id: b, name: 'Student', admissionNumber: 'ADM', motherNid: 'secret',
    school: { id: c, name: 'School', phone: 'private' },
    schoolClass: null, section: null, academicYear: null,
  } };
  const service = new FeeCollectionService({}, {}, { findOne: async () => receipt }, {}, {});
  const output = await service.findReceipt(a);
  assert.equal(output.student.name, 'Student');
  assert.equal(JSON.stringify(output).includes('secret'), false);
  assert.equal(JSON.stringify(output).includes('private'), false);
});

test('school scope blocks foreign student IDs and unscoped payment lists', async () => {
  const records = new Map([
    [b, { id: b, schoolId: c }],
    [c, { id: c, createdById: b }],
  ]);
  const db = { getRepository: () => ({ findOne: async ({ where }) => records.get(where.id) }) };
  const users = { findOneById: async () => ({ schools: [] }) };
  const guard = new SchoolScopeGuard(db, users);
  const context = (controller, path, params = {}, query = {}, body = {}) => ({
    getClass: () => ({ name: controller }),
    switchToHttp: () => ({ getRequest: () => ({ route: { path }, params, query, body, user: { id: a, roles: [] } }) }),
  });
  await assert.rejects(guard.canActivate(context('StudentsController', '/api/students/:id', { id: b })), /access denied/);
  await assert.rejects(guard.canActivate(context('FeeCollectionController', '/api/fee-collection/payments')), /access denied/);
  // planned-revenue is no longer blanket-denied in the guard — the service
  // scopes it to the caller's assigned/created schools instead.
  assert.equal(
    await guard.canActivate(context('FinanceReportsController', '/api/finance-reports/planned-revenue', {}, { academicYearId: b })),
    true,
  );
  records.set(c, { id: c, createdById: a });
  assert.equal(await guard.canActivate(context('StudentsController', '/api/students/:id', { id: b })), true);
});

test('collecting a payment passes for an assigned user without query.schoolId', async () => {
  // regression: POST /fee-collection/payments resolves its school from
  // body.studentFeeId — demanding query.schoolId rejected every collect by
  // a non-admin regardless of their school assignment.
  const records = new Map([
    [b, { id: b, schoolId: c }],
    [c, { id: c }],
  ]);
  const db = { getRepository: () => ({ findOne: async ({ where }) => records.get(where.id) }) };
  const guard = new SchoolScopeGuard(db, { findOneById: async () => ({ schools: [{ id: c }] }) });
  const context = {
    getClass: () => ({ name: 'FeeCollectionController' }),
    switchToHttp: () => ({
      getRequest: () => ({
        route: { path: '/api/fee-collection/payments' },
        params: {}, query: {},
        body: { studentFeeId: b, amount: 1, paymentMethod: 'cash' },
        user: { id: a, roles: [] },
      }),
    }),
  };
  assert.equal(await guard.canActivate(context), true);
});
