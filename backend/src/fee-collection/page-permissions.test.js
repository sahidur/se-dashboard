require('ts-node/register/transpile-only');
require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { AccessGuard } = require('../auth/guards/access.guard');
const { PERMISSIONS_KEY } = require('../common/decorators/permissions.decorator');
const { ROLES_KEY } = require('../common/decorators/roles.decorator');
const { FeeCollectionController } = require('./fee-collection.controller.ts');
const { FinanceReportsController } = require('./finance-reports.controller.ts');
const { FeeMigrationReportsController } = require('./fee-migration-reports.controller.ts');
const { FeeManagementController } = require('../fee-management/fee-management.controller.ts');

// ── AccessGuard: umbrella vs page-scoped grants ─────────────────────────

/**
 * Builds an AccessGuard whose reflector hands back exactly `required` and
 * whose usersService resolves a single "Custom" role carrying `grants`.
 */
const makeGuard = (grants, requiredPermission) => {
  const reflector = {
    getAllAndOverride: (key) => (key === PERMISSIONS_KEY ? requiredPermission : undefined),
  };
  const usersService = {
    findOneById: async () => ({ roles: [{ name: 'Custom', permissions: grants }] }),
  };
  return new AccessGuard(reflector, usersService);
};

const requestContext = () => ({
  getHandler: () => ({}),
  getClass: () => ({}),
  switchToHttp: () => ({
    getRequest: () => ({ user: { id: 'u1', roles: [{ name: 'Custom' }] } }),
  }),
});

// The decorator carries an ARRAY of required permissions (OR semantics).
const required = (module, action, resource) =>
  resource === undefined ? [{ module, action }] : [{ module, action, resource }];

const UMBRELLA_READ = [{ module: 'fee-collection', action: 'read' }];
const MONTHLY_SCOPED = [{ module: 'fee-collection', action: 'read', resource: 'monthly-collection' }];

test('an umbrella module grant satisfies a page-scoped requirement', async () => {
  const guard = makeGuard(UMBRELLA_READ, required('fee-collection', 'read', 'monthly-collection'));
  assert.equal(await guard.canActivate(requestContext()), true);
});

test('a page-scoped grant unlocks its own page only', async () => {
  const attempt = (req) => {
    const g = new AccessGuard({ getAllAndOverride: (key) => (key === PERMISSIONS_KEY ? req : undefined) }, {
      findOneById: async () => ({ roles: [{ name: 'Custom', permissions: MONTHLY_SCOPED }] }),
    });
    return g.canActivate(requestContext());
  };

  // Own page: allowed.
  assert.equal(
    await attempt(required('fee-collection', 'read', 'monthly-collection')),
    true,
  );
  // Another page of the same module: denied.
  assert.equal(
    await attempt(required('fee-collection', 'read', 'payment-history')),
    false,
  );
  // Resource-less requirements (shared endpoints) accept any grant on module+action.
  assert.equal(await attempt(required('fee-collection', 'read')), true);
  // Other actions and other modules stay denied.
  assert.equal(await attempt(required('fee-collection', 'create')), false);
  assert.equal(
    await attempt(required('finance-reports', 'read', 'collection-report')),
    false,
  );
});

test('no matching grant denies a page-scoped requirement', async () => {
  const guard = makeGuard(
    [{ module: 'student-management', action: 'read' }],
    required('fee-collection', 'read', 'monthly-collection'),
  );
  assert.equal(await guard.canActivate(requestContext()), false);
});

test('a page-scoped create on one page cannot collect payments (cross-page escalation closed)', async () => {
  // Collecting money (POST /payments) requires create scoped to the Monthly
  // Collection page — a fee-adjustments-scoped create must not unlock it.
  const guard = makeGuard(
    [{ module: 'fee-collection', action: 'create', resource: 'fee-adjustments' }],
    required('fee-collection', 'create', 'monthly-collection'),
  );
  assert.equal(await guard.canActivate(requestContext()), false);
});

// ── Controller wiring: page endpoints carry the page resource ───────────

const permOf = (controller, method) =>
  Reflect.getMetadata(PERMISSIONS_KEY, controller.prototype[method]);

test('fee-collection read endpoints are scoped to their menu pages', () => {
  assert.deepEqual(permOf(FeeCollectionController, 'monthly'), [
    { module: 'fee-collection', action: 'read', resource: 'monthly-collection' },
  ]);
  assert.deepEqual(permOf(FeeCollectionController, 'monthlyLedger'), [
    { module: 'fee-collection', action: 'read', resource: 'monthly-collection' },
  ]);
  assert.deepEqual(permOf(FeeCollectionController, 'listPayments'), [
    { module: 'fee-collection', action: 'read', resource: 'payment-history' },
  ]);
  assert.deepEqual(permOf(FeeCollectionController, 'receipt'), [
    { module: 'fee-collection', action: 'read', resource: 'payment-history' },
  ]);
  assert.deepEqual(permOf(FeeCollectionController, 'adjustments'), [
    { module: 'fee-collection', action: 'read', resource: 'fee-adjustments' },
  ]);
});

test('fee-collection write endpoints are scoped to the page they belong to', () => {
  // Money-moving actions must not be unlocked by a page-scoped create on a
  // DIFFERENT fee-collection page (e.g. fee-adjustments create must not
  // allow collecting payments).
  assert.deepEqual(permOf(FeeCollectionController, 'generate'), [
    { module: 'fee-collection', action: 'create', resource: 'monthly-collection' },
  ]);
  assert.deepEqual(permOf(FeeCollectionController, 'recalculate'), [
    { module: 'fee-collection', action: 'create', resource: 'monthly-collection' },
  ]);
  assert.deepEqual(permOf(FeeCollectionController, 'collect'), [
    { module: 'fee-collection', action: 'create', resource: 'monthly-collection' },
  ]);
  assert.deepEqual(permOf(FeeCollectionController, 'cancel'), [
    { module: 'fee-collection', action: 'delete', resource: 'payment-history' },
  ]);
  assert.deepEqual(permOf(FeeCollectionController, 'movePayments'), [
    { module: 'fee-collection', action: 'delete', resource: 'fee-adjustments' },
  ]);
  assert.deepEqual(permOf(FeeCollectionController, 'resolveAdjustment'), [
    { module: 'fee-collection', action: 'update', resource: 'fee-adjustments' },
  ]);
  assert.deepEqual(permOf(FeeCollectionController, 'receipts'), [
    { module: 'fee-collection', action: 'read', resource: 'payment-history' },
  ]);
});

test('shared student reads and maintenance endpoints stay module-level', () => {
  // Shared student reads (collect modal + student profile) stay module-level.
  assert.deepEqual(permOf(FeeCollectionController, 'duesByHead'), [
    { module: 'fee-collection', action: 'read' },
  ]);
  assert.deepEqual(permOf(FeeCollectionController, 'summary'), [
    { module: 'fee-collection', action: 'read' },
  ]);
  assert.deepEqual(permOf(FeeCollectionController, 'reconcile'), [
    { module: 'fee-collection', action: 'create' },
  ]);
});

test('migration report downloads are scoped to Fee Adjustments', () => {
  assert.deepEqual(permOf(FeeMigrationReportsController, 'list'), [
    { module: 'fee-collection', action: 'read', resource: 'fee-adjustments' },
  ]);
  assert.deepEqual(permOf(FeeMigrationReportsController, 'download'), [
    { module: 'fee-collection', action: 'read', resource: 'fee-adjustments' },
  ]);
});

test('every finance report endpoint is scoped to its report page', () => {
  const expected = {
    collection: ['read', 'collection-report'],
    dues: ['read', 'dues-report'],
    classWise: ['read', 'class-wise-report'],
    sectionWise: ['read', 'class-wise-report'],
    feeHeads: ['read', 'fee-head-report'],
    revenue: ['read', 'revenue-report'],
    plannedRevenue: ['read', 'planned-revenue-report'],
    aopTargets: ['read', 'planned-revenue-report'],
    saveAopTargets: ['create', 'planned-revenue-report'],
    studentFees: ['read', 'student-ledger-report'],
    ledger: ['read', 'student-ledger-report'],
  };
  for (const [method, [action, resource]] of Object.entries(expected)) {
    assert.deepEqual(
      permOf(FinanceReportsController, method),
      [{ module: 'finance-reports', action, resource }],
      `finance-reports ${method}`,
    );
  }
});

test('the fee structure grid is scoped; fee heads / academic years stay module-level', () => {
  assert.deepEqual(permOf(FeeManagementController, 'findStructure'), [
    { module: 'fee-management', action: 'read', resource: 'fee-structure' },
  ]);
  assert.deepEqual(permOf(FeeManagementController, 'saveStructure'), [
    { module: 'fee-management', action: 'create', resource: 'fee-structure' },
  ]);
  assert.deepEqual(permOf(FeeManagementController, 'findHeads'), [
    { module: 'fee-management', action: 'read' },
  ]);
  assert.deepEqual(permOf(FeeManagementController, 'findYears'), [
    { module: 'fee-management', action: 'read' },
  ]);
});
