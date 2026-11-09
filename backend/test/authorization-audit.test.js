require('ts-node/register/transpile-only');
require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { GUARDS_METADATA } = require('@nestjs/common/constants');
const { RolesService } = require('../src/roles/roles.service');
const { SurveysService } = require('../src/surveys/surveys.service');
const { GeoLocationsController } = require('../src/geo-locations/geo-locations.controller');
const { GlobalAdminGuard } = require('../src/auth/guards/global-admin.guard');

// ── R1: role detail must not carry the user-membership directory ──────────

const rolesRepo = (captured) => ({
  findOne: async (options) => {
    captured.push(options);
    return { id: 'role-1', name: 'Custom', permissions: [], users: [] };
  },
});

test('GET /roles/:id no longer loads the member user directory (R1)', async () => {
  const captured = [];
  const svc = new RolesService(rolesRepo(captured), {}, {}, {});
  const role = await svc.findOne('role-1');
  assert.ok(captured[0].relations.includes('permissions'));
  assert.ok(
    !captured[0].relations.includes('users'),
    'findOne must not load the users relation — that leaked every member PII to roles:read holders',
  );
  assert.equal(role.id, 'role-1');

  // The administrative membership view keeps the relation, but its route is
  // GlobalAdminGuard-gated (asserted separately below).
  const captured2 = [];
  const svc2 = new RolesService(rolesRepo(captured2), {}, {}, {});
  await svc2.findOneWithMembers('role-1');
  assert.ok(captured2[0].relations.includes('users'));
});

test('role membership route is guarded by GlobalAdminGuard', () => {
  const guards = Reflect.getMetadata(GUARDS_METADATA, RolesControllerPrototype().findMembers) || [];
  assert.ok(guards.includes(GlobalAdminGuard), 'GET /roles/:id/members must require GlobalAdminGuard');
});

function RolesControllerPrototype() {
  const { RolesController } = require('../src/roles/roles.controller');
  return RolesController.prototype;
}

// ── S1/S2: survey detail minimisation ──────────────────────────────────────

function makeSurveysService(survey) {
  const svc = Object.create(SurveysService.prototype);
  svc.surveysRepository = {
    findOne: async ({ where }) => (where.id === survey.id ? survey : null),
  };
  svc.usersService = {
    findOneById: async () => {
      throw new Error('hasPermission must not be consulted for published surveys');
    },
  };
  return svc;
}

const fullCreator = {
  id: 'creator',
  firstName: 'Fa', lastName: 'Ti',
  email: 'creator@example.org', phone: '+8801700000002',
  lastLoginAt: new Date(),
};

function baseSurvey() {
  return {
    id: 'survey-1',
    status: 'published',
    createdById: 'creator',
    createdBy: { ...fullCreator },
    assignments: [
      { userId: 'someone', user: { ...fullCreator, id: 'someone' } },
    ],
  };
}

test('published survey detail hides the author email/phone from any viewer (S1)', async () => {
  const svc = makeSurveysService(baseSurvey());
  const out = await svc.findOneForUser('survey-1', 'viewer', ['Teacher']);
  assert.deepEqual(
    { ...out.createdBy },
    { id: 'creator', firstName: 'Fa', lastName: 'Ti' },
    'only the display name may be exposed',
  );
});

test('assignment lists are owner/admin-only, even for surveys:update peers (S2)', async () => {
  // A peer holder of surveys:update previously saw other creators' full
  // assignment lists (assigned users with emails/phones). Now stripped.
  const peer = makeSurveysService(baseSurvey());
  const stripped = await peer.findOneForUser('survey-1', 'peer', ['Survey Creator']);
  assert.deepEqual(stripped.assignments, []);

  // The survey's creator keeps the management view.
  const owner = makeSurveysService(baseSurvey());
  const kept = await owner.findOneForUser('survey-1', 'creator', ['Survey Creator']);
  assert.equal(kept.assignments.length, 1);

  // Admin-tier roles keep the management view too.
  const admin = makeSurveysService(baseSurvey());
  const adminView = await admin.findOneForUser('survey-1', 'admin-user', ['Admin']);
  assert.equal(adminView.assignments.length, 1);
});

// ── S3: school-record responses expose only minimal respondent fields ──────

test('school-record responses select a minimal respondent column set (S3)', async () => {
  let capturedSelect = null;
  const qb = {
    leftJoinAndSelect() { return qb; },
    select(cols) { capturedSelect = cols; return qb; },
    where() { return qb; },
    andWhere() { return qb; },
    orderBy() { return qb; },
    getMany: async () => [],
  };
  const svc = Object.create(SurveysService.prototype);
  svc.responsesRepository = { createQueryBuilder: () => qb };

  await svc.getSchoolRecordResponses('record-1');
  assert.ok(
    capturedSelect.includes('respondent.firstName') &&
      capturedSelect.includes('respondent.lastName'),
    'name columns are needed for display',
  );
  assert.ok(
    !capturedSelect.includes('respondent.phone'),
    'phone must not be selected for school-record response viewers',
  );
});

// ── Geo-location writes are admin-tier ─────────────────────────────────────

test('geo-location mutations require GlobalAdminGuard', () => {
  const proto = GeoLocationsController.prototype;
  for (const method of ['create', 'update', 'remove']) {
    const guards = Reflect.getMetadata(GUARDS_METADATA, proto[method]) || [];
    assert.ok(
      guards.includes(GlobalAdminGuard),
      `geo-locations.${method} must be admin-tier guarded`,
    );
  }
});
