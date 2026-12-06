import { Repository, In, ILike, Brackets, IsNull } from 'typeorm';
import { InjectRepository } from '@nestjs/typeorm';
import * as bcrypt from 'bcryptjs';
import { randomInt } from 'crypto';
import {
  Injectable,
  NotFoundException,
  ConflictException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { User } from './entities/user.entity';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { Role } from '../roles/entities/role.entity';
import { DcSchool } from '../data-collection/entities/dc-school.entity';
import { AuditLog } from '../common/entities/audit-log.entity';
import { getAuditContext } from '../common/audit/audit-context';
import { sanitizeAuditData } from '../common/audit/sanitize-audit-data';
import { PRIVILEGED_AUDIT_MODULES } from '../common/audit/privileged-modules';
import { likeContains } from '../common/utils/like-utils';
import { hashRefreshToken } from '../auth/refresh-token-hash';
import { PRIVILEGED_ROLE_NAMES, EXCLUSIVE_RESOURCES } from '../roles/privileged-roles';

@Injectable()
export class UsersService {
  constructor(
    @InjectRepository(User)
    private usersRepository: Repository<User>,
    @InjectRepository(Role)
    private rolesRepository: Repository<Role>,
    @InjectRepository(DcSchool)
    private schoolsRepository: Repository<DcSchool>,
    @InjectRepository(AuditLog)
    private auditLogRepository: Repository<AuditLog>,
  ) {}

  /**
   * Writes an explicit audit row (same shape/attribution as
   * AuditService.record) WITHOUT depending on AuditService: AuditService
   * itself depends on UsersService, so injecting it here creates a
   * UsersService ↔ AuditService import cycle that resolves to `undefined`
   * at runtime in some module-load orders (broke the schema-sync boot).
   */
  private async recordAudit(entry: {
    action: string;
    module: string;
    entityId?: string;
    oldData?: Record<string, any>;
    newData?: Record<string, any>;
  }): Promise<void> {
    const ctx = getAuditContext();
    try {
      await this.auditLogRepository.insert({
        ...entry,
        oldData: entry.oldData ? sanitizeAuditData(entry.oldData) : undefined,
        newData: entry.newData ? sanitizeAuditData(entry.newData) : undefined,
        userId: ctx.userId,
        ipAddress: ctx.ipAddress,
        userAgent: ctx.userAgent,
      });
    } catch (error) {
      // Logging must never break the primary operation — surface the loss.
      console.error(
        `AUDIT WRITE FAILED (${entry.action} ${entry.module} ${entry.entityId ?? ''}): ${(error as Error)?.message ?? error}`,
      );
    }
  }

  // ===================== Privilege-hierarchy helpers =====================
  // Role.hierarchy: lower number = more powerful ('Super Admin' = 0). These
  // guards stop holders of `users:update` / `users:create` from escalating to
  // (or tampering with) privileges at or above their own level.

  /**
   * The acting user's power: Super Admin flag + best (lowest) hierarchy.
   * Returns null when there is no actor context (CLI seeding and other
   * internal/system callers) — guards treat that as trusted system access,
   * while every HTTP controller passes the real authenticated actor.
   */
  private async actorPower(
    actorId?: string,
  ): Promise<{
    isSuperAdmin: boolean;
    holdsPrivilegedRole: boolean;
    best: number;
    /** Granted permission keys: `${module}:${action}:${resource ?? ''}`
     * (empty resource segment = wildcard/umbrella grant). */
    permissionKeys: Set<string>;
  } | null> {
    if (!actorId) return null;
    const actor = await this.usersRepository.findOne({
      where: { id: actorId },
      relations: ['roles', 'roles.permissions'],
    });
    if (!actor) return null;
    return this.userPower(actor);
  }

  private userPower(user: Pick<User, 'roles'>): {
    isSuperAdmin: boolean;
    holdsPrivilegedRole: boolean;
    best: number;
    permissionKeys: Set<string>;
  } {
    const isSuperAdmin = (user.roles || []).some((r) => r.name === 'Super Admin');
    const holdsPrivilegedRole = (user.roles || []).some((r) =>
      PRIVILEGED_ROLE_NAMES.includes(r.name),
    );
    const best = Math.min(
      ...(user.roles || []).map((r) => r.hierarchy ?? Number.POSITIVE_INFINITY),
      Number.POSITIVE_INFINITY,
    );
    const permissionKeys = new Set(
      (user.roles || []).flatMap((r) =>
        ((r as any).permissions || []).map(
          (p: { module: string; action: string; resource?: string | null }) =>
            `${p.module}:${p.action}:${p.resource ?? ''}`,
        ),
      ),
    );
    return { isSuperAdmin, holdsPrivilegedRole, best, permissionKeys };
  }

  private targetBestHierarchy(roles?: Role[] | null): number {
    if (!roles?.length) return Number.POSITIVE_INFINITY;
    return Math.min(
      ...roles.map((r) => r.hierarchy ?? Number.POSITIVE_INFINITY),
    );
  }

  /**
   * A non-Super-Admin actor may not manage (edit/deactivate/reset/delete)
   * users whose strongest role is more powerful than the actor's own.
   * `mutation` (identity/power changes: edit, status, reset, roles, delete)
   * additionally forbids touching accounts holding a privileged role NAME —
   * hierarchy equality is not enough, or a same-level custom role could
   * strip "Admin" from real admins (whose power is recognised by name).
   */
  private assertCanManageTarget(
    actor: { isSuperAdmin: boolean; best: number } | null,
    targetRoles?: Role[] | null,
    mutation = false,
  ): void {
    if (!actor || actor.isSuperAdmin) return;
    const targetBest = this.targetBestHierarchy(targetRoles);
    if (targetBest < actor.best) {
      throw new ForbiddenException(
        'You cannot manage users who have more privileges than you',
      );
    }
    if (
      mutation &&
      (targetRoles || []).some((r) => PRIVILEGED_ROLE_NAMES.includes(r.name))
    ) {
      throw new ForbiddenException(
        'Only a Super Admin can manage administrator accounts',
      );
    }
  }

  /**
   * Full management check for HTTP callers: hierarchy (assertCanManageTarget)
   * PLUS tenant scope. A non-global actor (not Super Admin/Admin) may only
   * manage users whose every assigned school lies inside the actor's own
   * school footprint — otherwise e.g. a school-level `users:update` holder
   * could reset the password of a user in another school and log in as them,
   * inheriting that school's access. Users without schools are manageable only
   * when strictly less privileged than the actor. Self-management passes.
   */
  private async assertManageable(
    actorId: string | undefined,
    actor: Awaited<ReturnType<UsersService['actorPower']>>,
    target: { id: string; roles?: Role[] | null },
    mutation = false,
  ): Promise<void> {
    this.assertCanManageTarget(actor, target.roles, mutation);
    if (!actorId || !actor || actor.isSuperAdmin || target.id === actorId) return;
    const scope = await this.schoolGrantScope(actorId);
    if (scope.global) return;
    const withSchools = await this.usersRepository.findOne({
      where: { id: target.id },
      relations: ['schools'],
    });
    const schoolIds = (withSchools?.schools || []).map((s) => s.id);
    const inTenant = schoolIds.length
      ? schoolIds.every((id) => scope.ids.has(id))
      : this.targetBestHierarchy(target.roles) > actor.best;
    if (!inTenant) {
      throw new ForbiddenException('You can only manage users within your own schools');
    }
  }

  /** Number of users holding the given role (used by role-deletion guard). */
  async countHoldersOfRole(roleId: string): Promise<number> {
    return this.usersRepository.count({ where: { roles: { id: roleId } } });
  }

  /**
   * Availability invariant: an operation that would deactivate, strip the
   * administrator roles from, or delete the LAST active holder of a
   * privileged role is rejected — losing every Super Admin leaves no
   * in-app recovery path (only direct DB access).
   */
  private async assertNotLastActivePrivileged(target: {
    roles?: Role[] | null;
  }): Promise<void> {
    const holdsPrivileged = (target.roles || []).some((r) =>
      PRIVILEGED_ROLE_NAMES.includes(r.name),
    );
    if (!holdsPrivileged) return;
    const remaining = await this.usersRepository.count({
      where: {
        isActive: true,
        deletedAt: IsNull(),
        roles: { name: In(PRIVILEGED_ROLE_NAMES as string[]) },
      },
    });
    if (remaining <= 1) {
      throw new BadRequestException(
        'Cannot remove the last active administrator account — promote another administrator first',
      );
    }
  }

  /**
   * A non-Super-Admin actor may not grant roles that are more powerful than
   * the actor's own strongest role.
   */
  private assertCanAssignRoles(
    actor: Awaited<ReturnType<UsersService['actorPower']>>,
    rolesToAssign: Role[],
    /** Roles the target already holds (re-submitting them is not a grant). */
    existingRoles?: Role[] | null,
  ): void {
    if (!actor || actor.isSuperAdmin || !rolesToAssign.length) return;
    // Global-admin roles are recognised by NAME across the app (school-scope
    // bypass etc.), so hierarchy alone is not a sufficient check: a custom
    // role at the same level must not be able to hand out "Admin".
    if (
      !actor.holdsPrivilegedRole &&
      rolesToAssign.some(
        (r) =>
          PRIVILEGED_ROLE_NAMES.includes(r.name) &&
          !(existingRoles || []).some((e) => e.id === r.id),
      )
    ) {
      throw new ForbiddenException(
        'Only an administrator can assign administrator roles',
      );
    }
    const assignedBest = this.targetBestHierarchy(rolesToAssign);
    if (assignedBest < actor.best) {
      throw new ForbiddenException(
        'You cannot assign roles with more privileges than your own',
      );
    }
  }

  /**
   * "You cannot give what you don't have": every role being assigned must
   * carry only permissions the actor holds themself — exact resource grant or
   * an umbrella (resource-less) grant on the same module+action. Blocks
   * same-hierarchy escalation where an Admin assigns a peer-level role that
   * carries permissions beyond their own (e.g. after minting such a role or
   * having one injected into a lower-tier role).
   */
  private assertRolesWithinActorGrants(
    actor: Awaited<ReturnType<UsersService['actorPower']>>,
    rolesToAssign: Role[],
  ): void {
    if (!actor || actor.isSuperAdmin || !rolesToAssign.length) return;
    const perms = rolesToAssign.flatMap(
      (r) =>
        ((r as any).permissions || []) as Array<{
          module: string;
          action: string;
          resource?: string | null;
        }>,
    );
    if (!perms.length) return;
    const holds = (p: { module: string; action: string; resource?: string | null }) =>
      actor.permissionKeys.has(`${p.module}:${p.action}:${p.resource ?? ''}`) ||
      // Exclusive grants (ht-leadership) are not covered by wildcards.
      (!EXCLUSIVE_RESOURCES.includes(p.resource ?? '') &&
        actor.permissionKeys.has(`${p.module}:${p.action}:`));
    if (!perms.every(holds)) {
      throw new ForbiddenException(
        'You cannot assign roles carrying permissions you do not hold yourself',
      );
    }
  }

  /** Roles must be loaded with `relations: ['permissions']` before calling. */
  private async findRolesWithPermissions(ids: string[]): Promise<Role[]> {
    if (!ids?.length) return [];
    return this.rolesRepository.find({
      where: { id: In(ids) },
      relations: ['permissions'],
    });
  }

  /**
   * The schools an actor may grant to other users (or enumerate for
   * assignment): their own assigned schools plus the schools they created.
   * Admin-tier roles ('Super Admin'/'Admin') are global administrators by
   * design and get `global: true`. System callers (no actorId) are trusted.
   */
  private async schoolGrantScope(
    actorId: string,
  ): Promise<{ global: boolean; ids: Set<string> }> {
    const actor = await this.usersRepository.findOne({
      where: { id: actorId },
      relations: ['roles', 'schools'],
    });
    if (!actor) throw new ForbiddenException('Actor not found');
    if (
      (actor.roles || []).some(
        (r) => r.name === 'Super Admin' || r.name === 'Admin',
      )
    ) {
      return { global: true, ids: new Set<string>() };
    }
    const created = await this.schoolsRepository.find({
      where: { createdById: actor.id },
      select: ['id'],
    });
    return {
      global: false,
      ids: new Set<string>([
        ...(actor.schools || []).map((s) => s.id),
        ...created.map((s) => s.id),
      ]),
    };
  }

  /**
   * School assignments widen a user's data-collection / monitoring / finance
   * visibility, so "you cannot give what you don't have" applies to schools
   * too: a non-admin holder of `users:update` may only assign schools they can
   * access themself (created or assigned). Without this, such a user could
   * self-assign any school UUID and immediately read/write that school's data.
   * Admin-tier roles are global administrators by design and may assign any
   * school. System callers (no actorId) are treated as trusted.
   */
  private async assertCanGrantSchoolAccess(
    actorId: string | undefined,
    schoolIds: string[],
  ): Promise<void> {
    if (!actorId || !schoolIds?.length) return;
    const scope = await this.schoolGrantScope(actorId);
    if (scope.global) return;
    if (!schoolIds.every((id) => scope.ids.has(id))) {
      throw new ForbiddenException(
        'You can only assign schools you have access to yourself',
      );
    }
  }

  /**
   * Tenant proxy for data that is owned by a USER rather than by a school
   * (e.g. survey school records, which point at the legacy `schools` table):
   * returns null for global admins (no restriction) or the ids of the user
   * plus every user sharing one of their schools (assigned or created).
   */
  async findTenantUserIds(userId: string): Promise<Set<string> | null> {
    const scope = await this.schoolGrantScope(userId);
    if (scope.global) return null;
    const ids = new Set<string>([userId]);
    if (!scope.ids.size) return ids;
    const colleagues = await this.usersRepository
      .createQueryBuilder('colleague')
      .select('colleague.id')
      .innerJoin('colleague.schools', 'colleagueSchool')
      .where('colleagueSchool.id IN (:...tenantSchoolIds)', { tenantSchoolIds: [...scope.ids] })
      .getMany();
    for (const c of colleagues) ids.add(c.id);
    const creators = await this.schoolsRepository.find({
      where: { id: In([...scope.ids]) },
      select: ['id', 'createdById'],
    });
    for (const s of creators) if (s.createdById) ids.add(s.createdById);
    return ids;
  }

  async logActivity(params: {
    action: string;
    module: string;
    entityId?: string;
    userId?: string;
    oldData?: Record<string, any>;
    newData?: Record<string, any>;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<void> {
    const log = this.auditLogRepository.create(params);
    await this.auditLogRepository.save(log);
  }

  async create(createUserDto: CreateUserDto, actorId?: string): Promise<User> {
    const existing = await this.usersRepository.findOne({
      where: { email: createUserDto.email },
    });
    if (existing) {
      throw new ConflictException('Email already in use');
    }

    const user = this.usersRepository.create({
      firstName: createUserDto.firstName,
      lastName: createUserDto.lastName,
      email: createUserDto.email,
      // Always hash. Previously a value starting with '$2' was stored verbatim
      // as an "already hashed" shortcut, which silently persisted any password
      // beginning with those characters in plaintext.
      password: await bcrypt.hash(createUserDto.password, 12),
      // Fresh accounts start with a current token version.
      passwordChangedAt: new Date(),
      phone: createUserDto.phone,
      pin: createUserDto.pin,
      designation: createUserDto.designation,
      base: createUserDto.base,
      geoLocationId: createUserDto.geoLocationId,
      profilePicture: createUserDto.profilePicture,
    });

    if (createUserDto.roleIds?.length) {
      const roles = await this.findRolesWithPermissions(createUserDto.roleIds);
      // Prevent non-Super-Admins from creating users more powerful than
      // themselves, or granting permissions beyond their own.
      const actor = await this.actorPower(actorId);
      this.assertCanAssignRoles(actor, roles);
      this.assertRolesWithinActorGrants(actor, roles);
      user.roles = roles;
    }

    if (createUserDto.schoolIds?.length) {
      // School access is a privilege grant, not a profile field: the actor
      // may only hand out schools they can access themself (admins exempt),
      // exactly like update()/addSchools(). Without this check a holder of
      // `users:create` could mint an account scoped to every school and use
      // it to read/write all tenants' data.
      await this.assertCanGrantSchoolAccess(actorId, createUserDto.schoolIds);
      user.schools = await this.schoolsRepository.findBy({ id: In(createUserDto.schoolIds) });
    }

    // The pre-check above races with concurrent registrations; the DB unique
    // index backstops integrity — translate its violation into the intended
    // 409 instead of a raw 500.
    let saved: User;
    try {
      saved = await this.usersRepository.save(user);
    } catch (error) {
      if ((error as { code?: string })?.code === '23505') {
        throw new ConflictException('Email already in use');
      }
      throw error;
    }
    // Activity is recorded automatically by the global audit subscriber.
    return saved;
  }

  async findAll(
    page = 1,
    limit = 20,
    search?: string,
    searchName?: string,
    searchPhone?: string,
    searchEmail?: string,
    actorId?: string,
  ) {
    // Clamp paging inputs: an unbounded `limit` turns this heavy multi-join
    // query into a cheap DoS, and a zero/negative page yields a negative skip.
    const safePage = Number.isFinite(page) && page > 0 ? Math.floor(page) : 1;
    const safeLimit =
      Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 200) : 20;

    // Bulk user directory = administrative capability (OWASP A01 – broken
    // function-level authorization). AccessGuard only proves the caller holds
    // SOME `users:read` grant — which can also come from a custom role built
    // in Role Management or a role seed that predates this rule. That grant
    // must not translate into a paginated directory of other people's names,
    // emails and phone numbers. Cross-user reads are reserved for global
    // administrators ('Super Admin'/'Admin'); every other authenticated user
    // manages their own information through GET /users/me and
    // PATCH /users/me/profile only.
    const actor = actorId ? await this.actorPower(actorId) : null;
    if (actorId && !actor?.holdsPrivilegedRole) {
      throw new ForbiddenException(
        'Only administrators can list users; your own profile is available via /users/me',
      );
    }
    const query = this.usersRepository
      .createQueryBuilder('user')
      .leftJoinAndSelect('user.roles', 'role')
      .leftJoinAndSelect('user.geoLocation', 'geoLocation')
      .leftJoinAndSelect('geoLocation.parent', 'geoLocationParent')
      .leftJoinAndSelect('geoLocationParent.parent', 'geoLocationGrandparent')
      .leftJoinAndSelect('geoLocationGrandparent.parent', 'geoLocationGreatGrandparent')
      .select([
        'user.id',
        'user.firstName',
        'user.lastName',
        'user.email',
        'user.phone',
        'user.profilePicture',
        // NOTE: user.pin is deliberately NOT selected here — personal
        // identifiers are not part of admin listing output.
        'user.designation',
        'user.base',
        'user.isActive',
        'user.lastLoginAt',
        'user.createdAt',
        'role.id',
        'role.name',
        'geoLocation.id',
        'geoLocation.name',
        'geoLocation.type',
        'geoLocationParent.id',
        'geoLocationParent.name',
        'geoLocationParent.type',
        'geoLocationGrandparent.id',
        'geoLocationGrandparent.name',
        'geoLocationGrandparent.type',
        'geoLocationGreatGrandparent.id',
        'geoLocationGreatGrandparent.name',
        'geoLocationGreatGrandparent.type',
      ]);

    const conditions: string[] = [];
    const params: Record<string, string> = {};

    if (search) {
      conditions.push(
        '(user.firstName ILIKE :search OR user.lastName ILIKE :search OR user.email ILIKE :search)',
      );
      params.search = likeContains(search);
    }
    if (searchName) {
      conditions.push(
        '(user.firstName ILIKE :searchName OR user.lastName ILIKE :searchName)',
      );
      params.searchName = likeContains(searchName);
    }
    if (searchPhone) {
      conditions.push('user.phone ILIKE :searchPhone');
      params.searchPhone = likeContains(searchPhone);
    }
    if (searchEmail) {
      conditions.push('user.email ILIKE :searchEmail');
      params.searchEmail = likeContains(searchEmail);
    }

    if (conditions.length > 0) {
      query.where(conditions.join(' AND '), params);
    }

    // Tenant scope (OWASP A01): global admins and system callers see every
    // user; anyone else sees themself, users sharing one of their schools,
    // and school-less users strictly below their own privilege level (e.g.
    // accounts they just created) — never other tenants' staff or admins.
    if (actorId) {
      // `actor` was already loaded for the bulk-list gate above — reuse it
      // instead of querying it a second time.
      const scope = actor?.isSuperAdmin ? null : await this.schoolGrantScope(actorId);
      if (actor && scope && !scope.global) {
        const sharesSchool = this.usersRepository
          .createQueryBuilder('scopeU')
          .select('scopeU.id')
          .innerJoin('scopeU.schools', 'scopeS')
          .where('scopeS.id IN (:...scopeSchoolIds)');
        const hasSchools = this.usersRepository
          .createQueryBuilder('anyU')
          .select('anyU.id')
          .innerJoin('anyU.schools', 'anyS');
        const notBelow = this.usersRepository
          .createQueryBuilder('strongU')
          .select('strongU.id')
          .innerJoin('strongU.roles', 'strongR')
          .where('strongR.hierarchy <= :actorBest');
        query.andWhere(
          new Brackets((w) => {
            w.where('user.id = :scopeActorId', { scopeActorId: actorId });
            if (scope.ids.size) {
              w.orWhere(`user.id IN (${sharesSchool.getQuery()})`, {
                scopeSchoolIds: [...scope.ids],
              });
            }
            w.orWhere(
              `(user.id NOT IN (${hasSchools.getQuery()}) AND user.id NOT IN (${notBelow.getQuery()}))`,
              { actorBest: Number.isFinite(actor.best) ? actor.best : 2147483647 },
            );
          }),
        );
      }
    }

    query.orderBy('user.createdAt', 'DESC');
    query.skip((safePage - 1) * safeLimit).take(safeLimit);

    const [data, total] = await query.getManyAndCount();
    return {
      data,
      meta: {
        total,
        page: safePage,
        limit: safeLimit,
        totalPages: Math.ceil(total / safeLimit),
      },
    };
  }

  async findOneById(id: string): Promise<User | null> {
    return this.usersRepository.findOne({
      where: { id },
      relations: [
        'roles',
        'roles.permissions',
        'geoLocation',
        'geoLocation.parent',
        'geoLocation.parent.parent',
        'geoLocation.parent.parent.parent',
        'schools',
      ],
    });
  }

  /**
   * Serialize a User for a viewer who MAY see the PIN (the account owner or a
   * Super Admin). Returns a plain object because ClassSerializerInterceptor
   * only strips @Exclude() fields from class instances — so an explicit
   * field ALLOWLIST is used instead of a blacklist destructure: any sensitive
   * column added to the User entity later cannot silently leak through here.
   */
  private toSelfView(user: User): Record<string, any> {
    return {
      id: user.id,
      firstName: user.firstName,
      lastName: user.lastName,
      email: user.email,
      phone: user.phone,
      profilePicture: user.profilePicture,
      pin: user.pin ?? null,
      designation: user.designation,
      base: user.base,
      geoLocationId: user.geoLocationId,
      geoLocation: user.geoLocation,
      schools: user.schools,
      isActive: user.isActive,
      lastLoginAt: user.lastLoginAt,
      roles: user.roles,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
    };
  }

  /**
   * GET /users/:id — detail view with PIN minimisation: the personal PIN is
   * only returned to the user themself or to a Super Admin. Other viewers
   * holding users:read (e.g. plain Admins) get the record without it.
   */
  async findOneForViewer(id: string, viewerId: string): Promise<Record<string, any> | null> {
    const user = await this.findOneById(id);
    if (!user) return null;
    if (user.id === viewerId) return this.toSelfView(user);
    // Viewing ANOTHER user's profile is the same administrative capability as
    // the bulk directory (same policy as findAll): otherwise a holder of
    // `users:read` via a custom non-admin role could still enumerate
    // colleagues one ID at a time even with the list endpoint closed.
    const viewerPower = await this.actorPower(viewerId);
    if (!viewerPower?.holdsPrivilegedRole) {
      throw new ForbiddenException(
        'Only administrators can view other users; your own profile is available via /users/me',
      );
    }
    const viewer = await this.usersRepository.findOne({
      where: { id: viewerId },
      relations: ['roles'],
    });
    const isSuperAdmin = viewer?.roles?.some((r) => r.name === 'Super Admin');
    if (!isSuperAdmin) {
      // Tenant/hierarchy scope for the detail view (same rules as the list
      // and mutations): out-of-tenant users are invisible (404), and a
      // more-privileged user's school footprint is not disclosed.
      try {
        await this.assertManageable(viewerId, await this.actorPower(viewerId), user);
      } catch {
        const scope = await this.schoolGrantScope(viewerId);
        if (scope.global) {
          (user as any).schools = undefined;
        } else {
          // Visible (as in the list) when the user shares one of the viewer's
          // schools, but only the shared part of their footprint is shown.
          const shared = (user.schools || []).filter((s) => scope.ids.has(s.id));
          if (!shared.length) return null;
          user.schools = shared;
        }
      }
      // The entity itself is safe: pin (like password/refreshToken) is
      // @Exclude()'d in the entity definition.
      return user as any;
    }
    return this.toSelfView(user);
  }

  /**
   * GET /users/me — the current user's own profile, including their own PIN
   * (only the owner may see it) but never the password/refresh hashes.
   */
  async findOneForSelf(id: string): Promise<Record<string, any> | null> {
    const user = await this.findOneById(id);
    if (!user) return null;
    return this.toSelfView(user);
  }

  /**
   * Lightweight lookup used by JwtStrategy on every request.
   * Fetches id, active flag, email, passwordChangedAt (token version) and
   * role names only (roles are re-read live so demotions take effect
   * immediately instead of at next token refresh).
   * Returns null if the user does not exist or is deactivated.
   */
  async findActiveUserById(
    id: string,
  ): Promise<(Pick<User, 'id' | 'isActive' | 'email' | 'passwordChangedAt'> & { roles: Role[] }) | null> {
    const user = await this.usersRepository.findOne({
      where: { id },
      select: ['id', 'isActive', 'email', 'passwordChangedAt'],
      relations: ['roles'],
    });
    if (!user || !user.isActive) return null;
    return user as (Pick<User, 'id' | 'isActive' | 'email' | 'passwordChangedAt'> & { roles: Role[] }) | null;
  }

  async findOneByEmail(email: string): Promise<User | null> {
    return this.usersRepository.findOne({
      where: { email },
      relations: ['roles', 'roles.permissions'],
    });
  }

  async update(id: string, updateUserDto: UpdateUserDto, actorId?: string): Promise<User> {
    const user = await this.usersRepository.findOne({
      where: { id },
      relations: ['roles'],
    });
    if (!user) {
      throw new NotFoundException('User not found');
    }

    // Privilege guard: non-Super-Admins cannot edit more powerful users, nor
    // grant them stronger roles.
    const actor = await this.actorPower(actorId);
    await this.assertManageable(actorId, actor, user, true);
    let newRoles: Role[] | undefined;
    if (updateUserDto.roleIds) {
      newRoles = await this.findRolesWithPermissions(updateUserDto.roleIds);
      this.assertCanAssignRoles(actor, newRoles, user.roles);
      this.assertRolesWithinActorGrants(actor, newRoles);
      // Stripping the target's privileged roles must not leave the platform
      // without an active administrator.
      if (
        (user.roles || []).some((r) => PRIVILEGED_ROLE_NAMES.includes(r.name)) &&
        !newRoles.some((r) => PRIVILEGED_ROLE_NAMES.includes(r.name))
      ) {
        await this.assertNotLastActivePrivileged(user);
      }
    }
    // Deactivation must not remove the last active administrator either.
    if (updateUserDto.isActive === false) {
      await this.assertNotLastActivePrivileged(user);
    }

    // Email change = ownership of the account's login identifier (security
    // assessment). Without an ownership-verification flow, accepting a new
    // email would let the unverified address log in with the previously
    // configured password. Only global administrators ('Super Admin'/'Admin')
    // may change an email; the self-service profile endpoint rejects email
    // outright at the DTO level — this guard is the defence-in-depth layer
    // for PATCH /users/:id (e.g. a custom role holding users:update).
    if (updateUserDto.email && updateUserDto.email !== user.email) {
      if (actorId && !actor?.holdsPrivilegedRole) {
        throw new ForbiddenException(
          'Only administrators can change an email address',
        );
      }
      const existing = await this.usersRepository.findOne({
        where: { email: updateUserDto.email },
      });
      if (existing) {
        throw new ConflictException('Email already in use');
      }
    }

    // Designation is an organisational classification — same administrator-
    // only rule as email (security assessment). Unchanged resubmissions pass
    // so partial saves of other fields by non-admins are not broken; the
    // self-service profile endpoint rejects designation at the DTO level.
    if (
      updateUserDto.designation !== undefined &&
      updateUserDto.designation !== (user.designation ?? null) &&
      actorId &&
      !actor?.holdsPrivilegedRole
    ) {
      throw new ForbiddenException(
        'Only administrators can change a designation',
      );
    }

    Object.assign(user, {
      ...(updateUserDto.firstName && { firstName: updateUserDto.firstName }),
      ...(updateUserDto.lastName && { lastName: updateUserDto.lastName }),
      ...(updateUserDto.email && { email: updateUserDto.email }),
      ...(updateUserDto.phone !== undefined && { phone: updateUserDto.phone }),
      ...(updateUserDto.pin !== undefined && { pin: updateUserDto.pin }),
      ...(updateUserDto.designation !== undefined && {
        designation: updateUserDto.designation,
      }),
      ...(updateUserDto.base !== undefined && { base: updateUserDto.base }),
      ...(updateUserDto.geoLocationId !== undefined && {
        geoLocationId: updateUserDto.geoLocationId,
      }),
      ...(updateUserDto.profilePicture !== undefined && {
        profilePicture: updateUserDto.profilePicture,
      }),
      ...(updateUserDto.isActive !== undefined && {
        isActive: updateUserDto.isActive,
      }),
    });

    const previousRoleNames = (user.roles || []).map((r) => r.name);
    if (updateUserDto.roleIds) {
      user.roles = newRoles!;
    }

    if (updateUserDto.schoolIds) {
      // Assigning schools is a privilege grant, not a profile edit: the actor
      // must hold access to every school in the new list (admins exempt).
      await this.assertCanGrantSchoolAccess(actorId, updateUserDto.schoolIds);
      user.schools = await this.schoolsRepository.findBy({ id: In(updateUserDto.schoolIds) });
    }

    let saved: User;
    try {
      saved = await this.usersRepository.save(user);
    } catch (error) {
      // Concurrent email change racing the pre-check surfaces as a unique
      // violation — return the intended 409, not a 500.
      if ((error as { code?: string })?.code === '23505') {
        throw new ConflictException('Email already in use');
      }
      throw error;
    }
    // Same junction-only audit gap as assignRoles: a roleIds-only PATCH would
    // otherwise leave no readable trace of who gained/lost which roles.
    if (updateUserDto.roleIds) {
    await this.recordAudit({
      action: 'ASSIGN_ROLES',
      module: 'users',
      entityId: user.id,
      oldData: { roleNames: previousRoleNames },
      newData: { roleIds: updateUserDto.roleIds, roleNames: (newRoles ?? []).map((r) => r.name) },
    });
    }
    // Update activity is recorded automatically by the global audit subscriber.
    return saved;
  }

  async setStatus(id: string, isActive: boolean, actorId?: string): Promise<User> {
    const user = await this.usersRepository.findOne({
      where: { id },
      relations: ['roles'],
    });
    if (!user) {
      throw new NotFoundException('User not found');
    }
    // Non-Super-Admins cannot deactivate/activate more powerful users.
    await this.assertManageable(actorId, await this.actorPower(actorId), user, true);
    // Deactivation must not remove the last active administrator.
    if (!isActive) await this.assertNotLastActivePrivileged(user);
    user.isActive = isActive;
    // Deactivation revokes the stored refresh token, so reactivating the
    // account later does not resurrect sessions issued before it.
    if (!isActive) user.refreshToken = null;
    const saved = await this.usersRepository.save(user);
    // Status change is recorded automatically by the global audit subscriber.
    return saved;
  }

  async getSchools(userId: string, actorId?: string): Promise<DcSchool[]> {
    const user = await this.usersRepository.findOne({
      where: { id: userId },
      relations: ['schools', 'roles'],
    });
    if (!user) {
      throw new NotFoundException('User not found');
    }
    // A user's school list is their tenant footprint. When an HTTP actor is
    // given, apply the same hierarchy rule as mutations; internal callers
    // (no actorId) and self-views pass through.
    if (actorId) {
      await this.assertManageable(actorId, await this.actorPower(actorId), user);
    }
    return user.schools || [];
  }

  /**
   * Schools available to assign to a user, sourced from the real Data
   * Collection school registry (dc_schools), with optional search + geo
   * (division/district/upazila) filters used by the assign-schools UI.
   *
   * Cross-tenant enumeration guard: a non-admin actor only sees the schools
   * they could actually grant (their own footprint — same rule as
   * assertCanGrantSchoolAccess), so the picker never advertises schools the
   * assignment would then reject. Admin-tier actors see the full registry.
   */
  async findAvailableSchools(
    filters: {
      search?: string;
      division?: string;
      district?: string;
      upazila?: string;
    },
    actorId?: string,
  ): Promise<DcSchool[]> {
    const query = this.schoolsRepository.createQueryBuilder('school');

    if (actorId) {
      const scope = await this.schoolGrantScope(actorId);
      if (!scope.global) {
        if (!scope.ids.size) return [];
        query.andWhere('school.id IN (:...grantableIds)', {
          grantableIds: [...scope.ids],
        });
      }
    }

    if (filters.search?.trim()) {
      query.andWhere(
        '(school.name ILIKE :search OR school.code ILIKE :search)',
        { search: likeContains(filters.search.trim()) },
      );
    }
    if (filters.division?.trim()) {
      query.andWhere('school.division ILIKE :division', {
        division: likeContains(filters.division.trim()),
      });
    }
    if (filters.district?.trim()) {
      query.andWhere('school.district ILIKE :district', {
        district: likeContains(filters.district.trim()),
      });
    }
    if (filters.upazila?.trim()) {
      query.andWhere('school.upazila ILIKE :upazila', {
        upazila: likeContains(filters.upazila.trim()),
      });
    }

    query.orderBy('school.name', 'ASC');
    return query.getMany();
  }

  async addSchools(userId: string, schoolIds: string[], actorId?: string): Promise<DcSchool[]> {
    const user = await this.usersRepository.findOne({
      where: { id: userId },
      relations: ['schools', 'roles'],
    });
    if (!user) {
      throw new NotFoundException('User not found');
    }
    // School access widens data-collection/monitoring visibility, so treat it
    // like any other target-user mutation: hierarchy guard applies, and the
    // actor may only grant schools they can access themself (admins exempt).
    await this.assertManageable(actorId, await this.actorPower(actorId), user);
    await this.assertCanGrantSchoolAccess(actorId, schoolIds);
    const newSchools = await this.schoolsRepository.findBy({ id: In(schoolIds) });
    const existingIds = new Set((user.schools || []).map((s) => s.id));
    const merged = [...(user.schools || [])];
    for (const school of newSchools) {
      if (!existingIds.has(school.id)) {
        merged.push(school);
        existingIds.add(school.id);
      }
    }
    user.schools = merged;
    await this.usersRepository.save(user);
    return user.schools;
  }

  async removeSchool(userId: string, schoolId: string, actorId?: string): Promise<DcSchool[]> {
    const user = await this.usersRepository.findOne({
      where: { id: userId },
      relations: ['schools', 'roles'],
    });
    if (!user) {
      throw new NotFoundException('User not found');
    }
    await this.assertManageable(actorId, await this.actorPower(actorId), user);
    user.schools = (user.schools || []).filter((s) => s.id !== schoolId);
    await this.usersRepository.save(user);
    return user.schools;
  }

  async getActivity(userId: string, actorId?: string, limit = 50): Promise<AuditLog[]> {
    const user = await this.usersRepository.findOne({
      where: { id: userId },
      relations: ['roles'],
    });
    if (!user) {
      throw new NotFoundException('User not found');
    }
    // A user's activity trail is privileged data: apply the same hierarchy
    // rule as getSchools() so a lower-tier manager cannot inspect the trail
    // of users more privileged than themselves (e.g. Admin → Super Admin).
    await this.assertManageable(actorId, await this.actorPower(actorId), user);
    // Same privileged-module filter as AuditService: a plain admin with
    // users:read must not see how the platform's roles/permissions were
    // configured via another user's (e.g. a Super Admin's) activity trail.
    const power = await this.actorPower(actorId);
    const isSuperAdmin = power?.isSuperAdmin ?? false;
    const qb = this.auditLogRepository.createQueryBuilder('log');
    // Brackets keep (A OR B) AND C precedence — without them TypeORM emits
    // "A OR B AND C", which would let the Role/Permission entries through.
    qb.where(
      new Brackets((w) => {
        w.where('log.userId = :userId', { userId }).orWhere(
          '(log.module = :module AND log.entityId = CAST(:userId AS varchar))',
          { module: 'users', userId },
        );
      }),
    );
    if (!isSuperAdmin) {
      qb.andWhere('log.module NOT IN (:...privileged)', {
        privileged: PRIVILEGED_AUDIT_MODULES,
      });
    }
    qb.orderBy('log.createdAt', 'DESC').take(limit);
    return qb.getMany();
  }

  async resetPassword(id: string, actorId?: string): Promise<{ newPassword: string }> {
    const user = await this.usersRepository.findOne({
      where: { id },
      relations: ['roles'],
    });
    if (!user) {
      throw new NotFoundException('User not found');
    }
    // Privilege escalation guard: resetting a more powerful user's password
    // would hand their account to the caller.
    const actor = await this.actorPower(actorId);
    await this.assertManageable(actorId, actor, user);
    // A reset returns the new password to the caller, i.e. it is an account
    // TAKEOVER primitive. Stricter than other management actions: the target
    // must be strictly less privileged (no Admin -> Admin peer takeover).
    // Own password: use change-password, which requires the current password.
    if (actor && !actor.isSuperAdmin) {
      if (user.id === actorId) {
        throw new ForbiddenException('Use "Change password" to change your own password');
      }
      if (!(this.targetBestHierarchy(user.roles) > actor.best)) {
        throw new ForbiddenException(
          'You can only reset passwords of users with fewer privileges than you',
        );
      }
    }
    // Use cryptographically secure random bytes; `randomInt` draws uniformly
    // (byte % n is subtly biased when 256 is not divisible by n).
    const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
    const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
    const specials = '@#$!';
    const allChars = chars + upper + specials;
    let newPassword = '';
    for (let i = 0; i < 12; i++) {
      newPassword += allChars[randomInt(allChars.length)];
    }
    // Ensure at least one uppercase and one special
    const upIdx = randomInt(12);
    const spIdx = randomInt(12);
    const pwArr = newPassword.split('');
    pwArr[upIdx] = upper[randomInt(upper.length)];
    pwArr[spIdx] = specials[randomInt(specials.length)];
    newPassword = pwArr.join('');
    const hashedPassword = await bcrypt.hash(newPassword, 12);
    const changedAt = new Date();
    // Also revoke the refresh token: any session obtained before the reset
    // must not survive it. passwordChangedAt additionally invalidates every
    // outstanding ACCESS token (checked per request by JwtStrategy).
    await this.usersRepository.update(id, {
      password: hashedPassword,
      passwordChangedAt: changedAt,
      refreshToken: null as any,
    });
    await this.logActivity({
      action: 'RESET_PASSWORD',
      module: 'users',
      entityId: id,
      // userId is the affected account; record who performed the reset so
      // the log doesn't misattribute the action to the victim.
      userId: id,
      newData: actorId ? { resetByActorId: actorId } : undefined,
    });
    return { newPassword };
  }

  async remove(id: string, actorId?: string): Promise<void> {
    const user = await this.usersRepository.findOne({
      where: { id },
      relations: ['roles'],
    });
    if (!user) {
      throw new NotFoundException('User not found');
    }
    // Non-Super-Admins cannot delete more powerful users; and deleting an
    // administrator must never remove the last active one.
    await this.assertManageable(actorId, await this.actorPower(actorId), user, true);
    await this.assertNotLastActivePrivileged(user);
    // Revoke sessions first so a later recycle-bin restore can't revive them.
    await this.usersRepository.update(user.id, { refreshToken: null as any });
    user.refreshToken = null;
    await this.usersRepository.softRemove(user);
    // Deletion is recorded automatically by the global audit subscriber.
  }

  async updateRefreshToken(
    userId: string,
    refreshToken: string | null,
  ): Promise<void> {
    // Full-length SHA-256, NOT bcrypt (72-byte truncation made all of a
    // user's JWT refresh tokens collide) — see auth/refresh-token-hash.ts.
    const hashedToken = refreshToken ? hashRefreshToken(refreshToken) : null;
    await this.usersRepository.update(userId, { refreshToken: hashedToken as any });
  }

  async updateLastLogin(userId: string): Promise<void> {
    await this.usersRepository.update(userId, { lastLoginAt: new Date() });
  }

  async updatePassword(
    userId: string,
    hashedPassword: string,
    changedAt: Date = new Date(),
  ): Promise<void> {
    // passwordChangedAt acts as the token version: JwtStrategy compares the
    // `pwv` claim in every access token against this timestamp, killing
    // tokens issued before the change.
    await this.usersRepository.update(userId, {
      password: hashedPassword,
      passwordChangedAt: changedAt,
    });
  }

  async updateProfilePicture(
    userId: string,
    profilePicture: string,
  ): Promise<void> {
    await this.usersRepository.update(userId, { profilePicture });
  }

  async assignRoles(userId: string, roleIds: string[], actorId?: string): Promise<User> {
    const user = await this.usersRepository.findOne({
      where: { id: userId },
      relations: ['roles'],
    });
    if (!user) {
      throw new NotFoundException('User not found');
    }
    const roles = await this.findRolesWithPermissions(roleIds);
    // Privilege escalation guard: non-Super-Admins cannot grant roles stronger
    // than their own, roles carrying permissions they don't hold themselves,
    // nor change the roles of more powerful users.
    const actor = await this.actorPower(actorId);
    await this.assertManageable(actorId, actor, user, true);
    this.assertCanAssignRoles(actor, roles, user.roles);
    this.assertRolesWithinActorGrants(actor, roles);
    // Stripping the target's privileged roles must not leave the platform
    // without an active administrator (an empty roleIds list included).
    if (
      (user.roles || []).some((r) => PRIVILEGED_ROLE_NAMES.includes(r.name)) &&
      !roles.some((r) => PRIVILEGED_ROLE_NAMES.includes(r.name))
    ) {
      await this.assertNotLastActivePrivileged(user);
    }
    const previousRoleIds = (user.roles || []).map((r) => r.id);
    const previousRoleNames = (user.roles || []).map((r) => r.name);
    user.roles = roles;
    const saved = await this.usersRepository.save(user);
    // Role ASSIGNMENT changes only touch the ManyToMany junction, which the
    // global audit subscriber records without identifying WHO gained/lost
    // which role — write an explicit, readable entry (privilege-escalation
    // forensics).
    await this.recordAudit({
      action: 'ASSIGN_ROLES',
      module: 'users',
      entityId: user.id,
      oldData: { roleIds: previousRoleIds, roleNames: previousRoleNames },
      newData: { roleIds, roleNames: roles.map((r) => r.name) },
    });
    return saved;
  }
}
