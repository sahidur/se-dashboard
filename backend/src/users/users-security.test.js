require('ts-node/register/transpile-only');
require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { UsersService } = require('./users.service');

const a = '11111111-1111-4111-8111-111111111111';
const b = '22222222-2222-4222-8222-222222222222';
const c = '33333333-3333-4333-8333-333333333333';

const schoolAdmin = {
  id: 'actor-1',
  roles: [{ name: 'School Admin', hierarchy: 3 }],
  schools: [{ id: a }],
};
const globalAdmin = {
  id: 'actor-2',
  roles: [{ name: 'Admin', hierarchy: 1 }],
  schools: [],
};

function makeService({ actorById = {}, createdSchools = [] } = {}) {
  const usersRepo = {
    findOne: async ({ where }) => {
      if (where.email) return null;
      return actorById[where.id] || null;
    },
    create: (data) => ({ ...data }),
    save: async (entity) => entity,
    update: async () => {},
  };
  const calls = [];
  const qb = {
    calls,
    andWhere(cond, params) { calls.push({ cond, params }); return qb; },
    orderBy() { return qb; },
    getMany: async () => [],
  };
  const schoolsRepo = {
    find: async ({ where }) =>
      createdSchools.filter((s) => s.createdById === where.createdById).map(({ id }) => ({ id })),
    findBy: async (conditions) => {
      const ids = conditions.id?.value ?? conditions.id ?? [];
      return ids.map((id) => ({ id }));
    },
    createQueryBuilder: () => qb,
  };
  return { service: new UsersService(usersRepo, {}, schoolsRepo, {}), qb, usersRepo };
}

test('user creation cannot hand out schools outside the actor footprint', async () => {
  const { service } = makeService({
    actorById: { [schoolAdmin.id]: schoolAdmin },
    createdSchools: [{ id: c, createdById: schoolAdmin.id }],
  });

  // School Admin owns schools a + c; a request touching b must be refused.
  await assert.rejects(
    service.create(
      { firstName: 'X', lastName: 'Y', email: 'x@example.org', password: 'Password123!', schoolIds: [a, b] },
      schoolAdmin.id,
    ),
    /only assign schools/,
  );

  const saved = await service.create(
    { firstName: 'X', lastName: 'Y', email: 'x@example.org', password: 'Password123!', schoolIds: [a, c] },
    schoolAdmin.id,
  );
  assert.deepEqual(saved.schools.map((s) => s.id).sort(), [a, c]);
});

test('system callers (no actor) stay trusted for seeding', async () => {
  const { service } = makeService();
  const saved = await service.create({
    firstName: 'S', lastName: 'S', email: 's@example.org', password: 'Password123!', schoolIds: [a, b],
  });
  assert.equal(saved.schools.length, 2);
});

test('school registry picker is scoped to grantable schools for non-admin actors', async () => {
  const { service, qb } = makeService({
    actorById: { [schoolAdmin.id]: schoolAdmin },
    createdSchools: [{ id: c, createdById: schoolAdmin.id }],
  });

  await service.findAvailableSchools({ search: 'sch%' }, schoolAdmin.id);
  assert.ok(qb.calls.some((call) => call.cond.includes('school.id IN (:...grantableIds)')));
  assert.deepEqual(
    qb.calls.find((call) => call.cond.includes('grantableIds')).params.grantableIds.sort(),
    [a, c],
  );
  // LIKE metacharacters in the search term are escaped, not honoured.
  assert.ok(qb.calls.some((call) => call.params && call.params.search === '%sch\\%%'));

  const admin = makeService({ actorById: { [globalAdmin.id]: globalAdmin } });
  await admin.service.findAvailableSchools({}, globalAdmin.id);
  assert.ok(!admin.qb.calls.some((call) => call.cond.includes('grantableIds')));

  // Actor with no school footprint sees an empty picker instead of the registry.
  const empty = makeService({
    actorById: { 'actor-3': { id: 'actor-3', roles: [{ name: 'Custom', hierarchy: 3 }], schools: [] } },
  });
  const rows = await empty.service.findAvailableSchools({}, 'actor-3');
  assert.deepEqual(rows, []);
});

test('activity trail of more privileged users cannot be read by lower tiers', async () => {
  const superAdmin = { id: 'target', roles: [{ name: 'Super Admin', hierarchy: 0 }] };
  const teacher = { id: 'target2', roles: [{ name: 'Teacher', hierarchy: 4 }] };
  const usersRepo = {
    findOne: async ({ where }) => {
      if (where.id === 'actor') return globalAdmin;
      if (where.id === 'target') return superAdmin;
      if (where.id === 'target2') return teacher;
      return null;
    },
  };
  const qb = {
    where() { return qb; }, andWhere() { return qb; },
    orderBy() { return qb; }, take() { return qb; }, getMany: async () => [],
  };
  const service = new UsersService(usersRepo, {}, {}, {
    createQueryBuilder: () => qb,
  });

  await assert.rejects(service.getActivity('target', 'actor'), /more privileges/);
  assert.deepEqual(await service.getActivity('target2', 'actor'), []);
});

// Query-builder fake covering the chain used by UsersService.findAll().
function makeListService({ actorById = {} } = {}) {
  const usersRepo = {
    findOne: async ({ where }) => {
      if (where.email) return null;
      return actorById[where.id] || null;
    },
    createQueryBuilder: () => {
      const qb = {
        leftJoinAndSelect() { return qb; },
        select() { return qb; },
        where() { return qb; },
        andWhere() { return qb; },
        orderBy() { return qb; },
        skip() { return qb; },
        take() { return qb; },
        getManyAndCount: async () => [[], 0],
      };
      return qb;
    },
  };
  return new UsersService(usersRepo, {}, {}, {});
}

test('bulk user listing is restricted to administrative roles (audit finding)', async () => {
  // A custom role carries users:read — AccessGuard would pass the caller
  // into the controller, but the service must still refuse the bulk
  // directory of names/emails/phones to a non-administrative actor.
  const hr = {
    id: 'actor-hr',
    roles: [{ name: 'HR Manager', hierarchy: 2, permissions: [] }],
    schools: [{ id: a }],
  };
  const service = makeListService({ actorById: { [hr.id]: hr } });
  await assert.rejects(
    service.findAll(1, 20, undefined, undefined, undefined, undefined, hr.id),
    /Only administrators can list users/,
  );

  // Privileged administrators keep full access.
  const adminService = makeListService({ actorById: { [globalAdmin.id]: globalAdmin } });
  const page = await adminService.findAll(1, 20, undefined, undefined, undefined, undefined, globalAdmin.id);
  assert.deepEqual(page.data, []);

  // System callers (CLI seeding, internal jobs) stay trusted.
  const system = makeListService({});
  assert.deepEqual((await system.findAll(1, 20)).data, []);
});

test('viewing another user by ID requires an administrative role', async () => {
  const teacher = {
    id: 'actor-teacher',
    roles: [{ name: 'Teacher', hierarchy: 4, permissions: [] }],
    schools: [],
  };
  const target = {
    id: 'target-user',
    firstName: 'T', lastName: 'U',
    email: 't@example.org', phone: '+8801700000001',
    roles: [{ name: 'Teacher', hierarchy: 4 }],
    schools: [{ id: a }],
  };
  const service = makeListService({
    actorById: { [teacher.id]: teacher, 'target-user': target },
  });

  // Own profile stays accessible by ID (self-view).
  const self = await service.findOneForViewer(teacher.id, teacher.id);
  assert.equal(self.id, teacher.id);

  // Someone else's profile is refused even when users:read was granted
  // through a custom role — prevents one-by-one enumeration of colleagues.
  await assert.rejects(
    service.findOneForViewer('target-user', teacher.id),
    /Only administrators can view other users/,
  );
});

test('email and designation changes are restricted to administrators (audit finding)', async () => {
  // A school-level holder of users:update manages users in its tenant, but
  // the email address is the login identifier: changing it would let the
  // unverified address log in with the previously configured password.
  // Designation is an administrator-assigned classification.
  const actor = {
    id: 'actor-email',
    roles: [{ name: 'School Admin', hierarchy: 3 }],
    schools: [{ id: a }],
  };
  const target = {
    id: 'target-email',
    email: 'old@example.org',
    designation: null,
    roles: [{ name: 'Teacher', hierarchy: 4 }],
    schools: [{ id: a }],
  };
  const { service } = makeService({
    actorById: { 'actor-email': actor, 'target-email': target },
  });
  await assert.rejects(
    service.update('target-email', { email: 'new@example.org' }, actor.id),
    /Only administrators can change an email/,
  );
  await assert.rejects(
    service.update('target-email', { designation: 'Senior Teacher' }, actor.id),
    /Only administrators can change a designation/,
  );
  // Resubmitting the unchanged designation must NOT break partial saves.
  const untouched = await service.update('target-email', { firstName: 'New' }, actor.id);
  assert.equal(untouched.firstName, 'New');

  // Administrators keep the ability.
  const admin = makeService({
    actorById: { [globalAdmin.id]: globalAdmin, 'target-email': target },
  });
  const saved = await admin.service.update(
    'target-email',
    { email: 'new@example.org', designation: 'Senior Teacher' },
    globalAdmin.id,
  );
  assert.equal(saved.email, 'new@example.org');
  assert.equal(saved.designation, 'Senior Teacher');
});

test('self-service profile updates reject email and designation changes at the DTO level', async () => {
  const { plainToInstance } = require('class-transformer');
  const { validate } = require('class-validator');
  const { UpdateProfileDto } = require('./dto/update-profile.dto');

  const dto = plainToInstance(UpdateProfileDto, {
    firstName: 'A',
    email: 'attacker@example.org',
    designation: 'Senior Teacher',
  });
  // Same options the global ValidationPipe uses — email and designation are
  // no longer part of the self-service allowlist, so they must surface as
  // whitelist violations.
  const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: true });
  assert.ok(
    errors.some((e) => e.property === 'email'),
    'email must not be accepted by UpdateProfileDto',
  );
  assert.ok(
    errors.some((e) => e.property === 'designation'),
    'designation must not be accepted by UpdateProfileDto',
  );
});
