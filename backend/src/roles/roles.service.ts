import {
  Injectable,
  NotFoundException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import { Role } from './entities/role.entity';
import { Permission } from './entities/permission.entity';
import { CreateRoleDto } from './dto/create-role.dto';
import { UpdateRoleDto } from './dto/update-role.dto';
import { UsersService } from '../users/users.service';
import { AuditService } from '../common/audit/audit.service';
import { PRIVILEGED_ROLE_NAMES, EXCLUSIVE_RESOURCES } from './privileged-roles';

/** Readable permission label: `module:action` or `module:action:resource`. */
const permLabel = (p: {
  module: string;
  action: string;
  resource?: string | null;
}) => `${p.module}:${p.action}${p.resource ? `:${p.resource}` : ''}`;

@Injectable()
export class RolesService {
  constructor(
    @InjectRepository(Role)
    private rolesRepository: Repository<Role>,
    @InjectRepository(Permission)
    private permissionsRepository: Repository<Permission>,
    private usersService: UsersService,
    private auditService: AuditService,
    private dataSource: DataSource,
  ) {}

  /**
   * The acting user's power. Returns null when there is no actor context
   * (internal/system callers such as seeding) — guards treat that as trusted
   * system access; every HTTP controller passes the real authenticated actor.
   */
  private async actorPower(actorId?: string): Promise<{
    isSuperAdmin: boolean;
    best: number;
    heldRoleIds: Set<string>;
    /** Granted permission keys: `${module}:${action}:${resource ?? ''}`
     * (empty resource segment = wildcard/umbrella grant). */
    permissionKeys: Set<string>;
  } | null> {
    if (!actorId) return null;
    const actor = await this.usersService.findOneById(actorId);
    if (!actor) throw new ForbiddenException('Acting user not found');
    const isSuperAdmin = (actor.roles || []).some((r) => r.name === 'Super Admin');
    const best = Math.min(
      ...(actor.roles || []).map((r) => r.hierarchy ?? Number.POSITIVE_INFINITY),
      Number.POSITIVE_INFINITY,
    );
    return {
      isSuperAdmin,
      best,
      heldRoleIds: new Set((actor.roles || []).map((r) => r.id)),
      permissionKeys: new Set(
        (actor.roles || []).flatMap((r) =>
          (r.permissions || []).map(
            (p) => `${p.module}:${p.action}:${p.resource ?? ''}`,
          ),
        ),
      ),
    };
  }

  /** Non-Super-Admins may not create roles stronger than their own level. */
  private assertCanCreateRole(
    actor: Awaited<ReturnType<RolesService['actorPower']>>,
    hierarchy: number,
  ): void {
    if (!actor || actor.isSuperAdmin) return;
    if (hierarchy < actor.best) {
      throw new ForbiddenException(
        'You cannot create roles with more privileges than your own',
      );
    }
  }

  /**
   * "You cannot give what you don't have": a non-Super-Admin may only embed
   * permissions into a created/edited role that they themselves hold — either
   * the exact resource-scoped grant or an umbrella (resource-less) grant on
   * the same module+action. Without this, an Admin could mint a same-level
   * role carrying arbitrary permissions (e.g. users:delete) and self-assign
   * it, escalating to Super-Admin-equivalent power without ever holding it.
   */
  private assertPermissionsWithinActorGrants(
    actor: Awaited<ReturnType<RolesService['actorPower']>>,
    perms: Array<{ module: string; action: string; resource?: string | null }>,
  ): void {
    if (!actor || actor.isSuperAdmin || !perms.length) return;
    const holds = (
      p: { module: string; action: string; resource?: string | null },
    ) =>
      actor.permissionKeys.has(`${p.module}:${p.action}:${p.resource ?? ''}`) ||
      // Exclusive per-question grants are NOT covered by wildcard grants
      // (HtLeadershipGuard ignores wildcards), so a wildcard holder must not
      // be able to mint them either.
      (!EXCLUSIVE_RESOURCES.includes(p.resource ?? '') &&
        actor.permissionKeys.has(`${p.module}:${p.action}:`));
    if (!perms.every(holds)) {
      throw new ForbiddenException(
        'You cannot grant permissions you do not hold yourself',
      );
    }
  }

  /**
   * Non-Super-Admins may not modify/delete roles stronger than their own
   * level, nor any role they currently hold (editing your own role is a
   * direct permission-escalation path).
   */
  private assertCanModifyRole(
    actor: Awaited<ReturnType<RolesService['actorPower']>>,
    role: Role,
  ): void {
    if (!actor || actor.isSuperAdmin) return;
    // "Super Admin"/"Admin" are recognised BY NAME as global administrators
    // (school-scope bypass, GlobalAdminGuard, ...). Only a Super Admin may
    // touch them: otherwise a same-hierarchy custom role holding roles:update
    // could strip the Admin role down to a permission subset it holds and
    // then self-assign it, escalating to global admin.
    if (PRIVILEGED_ROLE_NAMES.includes(role.name)) {
      throw new ForbiddenException('Only a Super Admin can modify a privileged role');
    }
    if ((role.hierarchy ?? Number.POSITIVE_INFINITY) < actor.best) {
      throw new ForbiddenException(
        'You cannot modify roles with more privileges than your own',
      );
    }
    if (actor.heldRoleIds.has(role.id)) {
      throw new ForbiddenException(
        'You cannot modify a role that is assigned to you — ask a higher-privileged administrator',
      );
    }
  }

  async create(createRoleDto: CreateRoleDto, actorId?: string): Promise<Role> {
    const actor = await this.actorPower(actorId);
    if (['Super Admin', 'Admin'].includes(createRoleDto.name) && actor && !actor.isSuperAdmin) {
      throw new ForbiddenException('Only a Super Admin can create a privileged role');
    }
    const existing = await this.rolesRepository.findOne({
      where: { name: createRoleDto.name },
    });
    if (existing) {
      throw new ConflictException('Role name already exists');
    }

    const hierarchy = createRoleDto.hierarchy ?? 0;
    this.assertCanCreateRole(actor, hierarchy);
    // Escalation guard: the new role may only carry permissions the actor
    // already holds themselves.
    this.assertPermissionsWithinActorGrants(
      actor,
      createRoleDto.permissions ?? [],
    );

    const role = this.rolesRepository.create({
      name: createRoleDto.name,
      description: createRoleDto.description,
      hierarchy,
    });

    const savedRole = await this.rolesRepository.save(role);

    if (createRoleDto.permissions?.length) {
      const permissions = createRoleDto.permissions.map((p) =>
        this.permissionsRepository.create({
          module: p.module,
          action: p.action,
          resource: p.resource ?? null,
          roleId: savedRole.id,
        }),
      );
      savedRole.permissions = await this.permissionsRepository.save(permissions);
    }

    await this.auditService.record({
      action: 'CREATE',
      module: 'Role',
      entityId: savedRole.id,
      newData: {
        name: savedRole.name,
        description: savedRole.description ?? null,
        hierarchy: savedRole.hierarchy,
        permissions: (savedRole.permissions || []).map(permLabel),
      },
    });

    return savedRole;
  }

  async findAll(): Promise<Role[]> {
    return this.rolesRepository.find({
      relations: ['permissions'],
      order: { hierarchy: 'ASC', name: 'ASC' },
    });
  }

  async findOne(id: string): Promise<Role> {
    // Membership (the full users relation) is deliberately NOT loaded here:
    // it would hand every member's email, phone and name to any holder of
    // the modest `roles:read` permission — an unscoped, platform-wide user
    // directory (security audit R1). Member listing lives behind
    // GlobalAdminGuard: GET /roles/:id/members → findOneWithMembers().
    const role = await this.rolesRepository.findOne({
      where: { id },
      relations: ['permissions'],
    });
    if (!role) {
      throw new NotFoundException('Role not found');
    }
    return role;
  }

  /**
   * Role membership directory — administrative capability only. The route is
   * gated by GlobalAdminGuard; this method exists so the member data has a
   * single, clearly-labelled source instead of being an unnoticed side
   * effect of every GET /roles/:id.
   */
  async findOneWithMembers(id: string): Promise<Role> {
    const role = await this.rolesRepository.findOne({
      where: { id },
      relations: ['permissions', 'users'],
    });
    if (!role) {
      throw new NotFoundException('Role not found');
    }
    return role;
  }

  async update(
    id: string,
    updateRoleDto: UpdateRoleDto,
    actorId?: string,
  ): Promise<Role> {
    const role = await this.rolesRepository.findOne({
      where: { id },
      relations: ['permissions'],
    });
    if (!role) {
      throw new NotFoundException('Role not found');
    }
    // Privilege guard: no self-service edits to your own role, and no edits
    // to roles above your level.
    const actor = await this.actorPower(actorId);
    this.assertCanModifyRole(actor, role);
    if (updateRoleDto.name && ['Super Admin', 'Admin'].includes(updateRoleDto.name) && actor && !actor.isSuperAdmin) {
      throw new ForbiddenException('Only a Super Admin can name a privileged role');
    }

    if (
      updateRoleDto.hierarchy !== undefined &&
      updateRoleDto.hierarchy !== role.hierarchy &&
      actor &&
      !actor.isSuperAdmin
    ) {
      // Non-Super-Admins may only DEMOTE a role (raise the hierarchy number).
      // Allowing a raise up to the actor's own level ("===") was exploitable:
      // lifting a widely-held role to the actor's hierarchy multiplies the
      // actor's management reach over every holder of it.
      if (updateRoleDto.hierarchy < role.hierarchy) {
        throw new ForbiddenException(
          'Only a Super Admin can raise a role\'s privilege level',
        );
      }
      if (updateRoleDto.hierarchy < actor.best) {
        throw new ForbiddenException(
          'You cannot raise a role above your own privilege level',
        );
      }
    }

    if (updateRoleDto.name && updateRoleDto.name !== role.name) {
      const existing = await this.rolesRepository.findOne({
        where: { name: updateRoleDto.name },
      });
      if (existing) {
        throw new ConflictException('Role name already exists');
      }
    }

    const before = {
      name: role.name,
      description: role.description ?? null,
      hierarchy: role.hierarchy,
      permissions: (role.permissions || []).map(permLabel),
    };

    Object.assign(role, {
      ...(updateRoleDto.name && { name: updateRoleDto.name }),
      ...(updateRoleDto.description !== undefined && {
        description: updateRoleDto.description,
      }),
      ...(updateRoleDto.hierarchy !== undefined && {
        hierarchy: updateRoleDto.hierarchy,
      }),
    });

    if (updateRoleDto.permissions) {
      // Escalation guard: permissions ADDED by this edit may only be ones the
      // actor holds themselves (keeping a role's existing grants — e.g. an
      // exclusive ht-leadership grant set by a Super Admin — is not a grant).
      const existingKeys = new Set(
        (role.permissions || []).map((p) => `${p.module}:${p.action}:${p.resource ?? ''}`),
      );
      this.assertPermissionsWithinActorGrants(
        actor,
        updateRoleDto.permissions.filter(
          (p) => !existingKeys.has(`${p.module}:${p.action}:${p.resource ?? ''}`),
        ),
      );
      // Delete-then-recreate must be atomic: a mid-flight failure otherwise
      // leaves the role with ZERO permissions (silent total revocation).
      const permissions = updateRoleDto.permissions.map((p) =>
        this.permissionsRepository.create({
          module: p.module,
          action: p.action,
          resource: p.resource ?? null,
          roleId: id,
        }),
      );
      if (this.dataSource) {
        role.permissions = await this.dataSource.transaction(async (manager) => {
          await manager.delete(Permission, { roleId: id });
          return manager.save(permissions);
        });
      } else {
        // Fallback for non-transactional contexts (unit-test doubles).
        await this.permissionsRepository.delete({ roleId: id });
        role.permissions = await this.permissionsRepository.save(permissions);
      }
    }

    const after = {
      name: role.name,
      description: role.description ?? null,
      hierarchy: role.hierarchy,
      permissions: (role.permissions || []).map(permLabel),
    };

    const permissionsChanged =
      JSON.stringify(before.permissions) !== JSON.stringify(after.permissions);
    await this.auditService.record({
      action: permissionsChanged ? 'PERMISSIONS_UPDATE' : 'UPDATE',
      module: 'Role',
      entityId: role.id,
      oldData: before,
      newData: after,
    });

    return this.rolesRepository.save(role);
  }

  async remove(id: string, actorId?: string): Promise<void> {
    const role = await this.rolesRepository.findOne({
      where: { id },
      relations: ['permissions'],
    });
    if (!role) {
      throw new NotFoundException('Role not found');
    }
    // Privilege guard: cannot delete roles at/above your own level.
    this.assertCanModifyRole(await this.actorPower(actorId), role);
    // A role still assigned to users must not be deleted: the junction rows
    // cascade away, silently stripping every holder (hundreds of accounts
    // with one call) with no user-level audit trail.
    const holderCount = await this.usersService.countHoldersOfRole(id);
    if (holderCount > 0) {
      throw new ConflictException(
        `This role is still assigned to ${holderCount} user${holderCount === 1 ? '' : 's'} — reassign them first`,
      );
    }
    await this.auditService.record({
      action: 'DELETE',
      module: 'Role',
      entityId: role.id,
      oldData: {
        name: role.name,
        description: role.description ?? null,
        hierarchy: role.hierarchy,
        permissions: (role.permissions || []).map(permLabel),
      },
    });
    await this.rolesRepository.remove(role);
  }

  async seedDefaultRoles(actorId?: string): Promise<void> {
    if (actorId && !(await this.actorPower(actorId))?.isSuperAdmin) {
      throw new ForbiddenException('Only a Super Admin can seed default roles');
    }
    const defaultRoles = [
      {
        name: 'Super Admin',
        description: 'Full access to all features',
        hierarchy: 0,
        permissions: [
          { module: 'dashboard', actions: ['create', 'read', 'update', 'delete'] },
          { module: 'users', actions: ['create', 'read', 'update', 'delete'] },
          { module: 'roles', actions: ['create', 'read', 'update', 'delete'] },
          { module: 'surveys', actions: ['create', 'read', 'update', 'delete'] },
          { module: 'categories', actions: ['create', 'read', 'update', 'delete'] },
          { module: 'school-records', actions: ['create', 'read', 'update', 'delete'] },
          { module: 'geo-locations', actions: ['create', 'read', 'update', 'delete'] },
          { module: 'user-designations', actions: ['create', 'read', 'update', 'delete'] },
          { module: 'admin-tools', actions: ['create', 'read', 'update', 'delete'] },
          { module: 'assigned-surveys', actions: ['create', 'read', 'update', 'delete'] },
          { module: 'data-collection', actions: ['create', 'read', 'update', 'delete'] },
          { module: 'data-collection-edit', actions: ['update'] },
          { module: 'school-monitoring', actions: ['create', 'read', 'update', 'delete'] },
          { module: 'school-monitoring-edit', actions: ['update', 'delete'] },
          { module: 'programme-overview', actions: ['create', 'read', 'update', 'delete'] },
          { module: 'school-information', actions: ['create', 'read', 'update', 'delete'] },
          { module: 'activity-logs', actions: ['create', 'read', 'update', 'delete'] },
          { module: 'student-management', actions: ['create', 'read', 'update', 'delete'] },
          { module: 'fee-management', actions: ['create', 'read', 'update', 'delete'] },
          { module: 'fee-collection', actions: ['create', 'read', 'update', 'delete'] },
          { module: 'finance-reports', actions: ['create', 'read', 'update', 'delete'] },
        ],
      },
      {
        name: 'Admin',
        description: 'Manages users, roles, surveys, and categories',
        hierarchy: 1,
        permissions: [
          { module: 'dashboard', actions: ['read'] },
          { module: 'users', actions: ['create', 'read', 'update'] },
          { module: 'roles', actions: ['create', 'read', 'update'] },
          { module: 'surveys', actions: ['create', 'read', 'update', 'delete'] },
          { module: 'categories', actions: ['create', 'read', 'update', 'delete'] },
          { module: 'school-records', actions: ['read', 'update'] },
          { module: 'geo-locations', actions: ['create', 'read', 'update'] },
          { module: 'user-designations', actions: ['create', 'read', 'update'] },
          { module: 'admin-tools', actions: ['create', 'read', 'update'] },
          { module: 'assigned-surveys', actions: ['read'] },
          { module: 'data-collection', actions: ['create', 'read', 'update', 'delete'] },
          { module: 'data-collection-edit', actions: ['update'] },
          { module: 'school-monitoring', actions: ['create', 'read', 'update', 'delete'] },
          { module: 'school-monitoring-edit', actions: ['update', 'delete'] },
          { module: 'programme-overview', actions: ['read'] },
          { module: 'school-information', actions: ['read'] },
          { module: 'activity-logs', actions: ['read'] },
          { module: 'student-management', actions: ['create', 'read', 'update', 'delete'] },
          { module: 'data-collection', actions: ['create', 'update'], resource: 'ht-leadership' },
          { module: 'fee-management', actions: ['create', 'read', 'update', 'delete'] },
          { module: 'fee-collection', actions: ['create', 'read', 'update', 'delete'] },
          { module: 'finance-reports', actions: ['read'] },
        ],
      },
      {
        name: 'Survey Creator',
        description: 'Can create and manage surveys',
        hierarchy: 2,
        permissions: [
          { module: 'surveys', actions: ['create', 'read', 'update'] },
          { module: 'categories', actions: ['read'] },
          { module: 'school-records', actions: ['read'] },
          { module: 'assigned-surveys', actions: ['read'] },
          { module: 'data-collection', actions: ['create', 'read', 'update'] },
          { module: 'programme-overview', actions: ['read'] },
        ],
      },
      {
        name: 'School Admin',
        description: 'Can view and manage school-related info',
        hierarchy: 3,
        permissions: [
          { module: 'dashboard', actions: ['read'] },
          { module: 'school-records', actions: ['create', 'read', 'update'] },
          { module: 'geo-locations', actions: ['read'] },
          { module: 'assigned-surveys', actions: ['read'] },
          { module: 'data-collection', actions: ['create', 'read', 'update'] },
          { module: 'school-monitoring', actions: ['create', 'read'] },
          { module: 'school-information', actions: ['read'] },
          { module: 'student-management', actions: ['create', 'read', 'update'] },
          { module: 'data-collection', actions: ['create', 'update'], resource: 'ht-leadership' },
          { module: 'fee-management', actions: ['create', 'read', 'update'] },
          { module: 'fee-collection', actions: ['create', 'read', 'update'] },
          { module: 'finance-reports', actions: ['read'] },
        ],
      },
      {
        name: 'Accounts',
        description: 'Collects fees, issues receipts and views collection reports',
        hierarchy: 3,
        permissions: [
          { module: 'dashboard', actions: ['read'] },
          { module: 'student-management', actions: ['read'] },
          { module: 'fee-management', actions: ['read'] },
          { module: 'fee-collection', actions: ['create', 'read', 'update'] },
          { module: 'finance-reports', actions: ['read'] },
        ],
      },
      {
        name: 'Auditor',
        description: 'Read-only access to students, fees, payments and reports',
        hierarchy: 3,
        permissions: [
          { module: 'dashboard', actions: ['read'] },
          { module: 'student-management', actions: ['read'] },
          { module: 'fee-management', actions: ['read'] },
          { module: 'fee-collection', actions: ['read'] },
          { module: 'finance-reports', actions: ['read'] },
          { module: 'activity-logs', actions: ['read'] },
        ],
      },
      {
        name: 'Teacher',
        description: 'Can respond to surveys assigned to them and view students',
        hierarchy: 4,
        permissions: [
          { module: 'surveys', actions: ['read'] },
          { module: 'school-records', actions: ['read'] },
          { module: 'assigned-surveys', actions: ['read'] },
          { module: 'student-management', actions: ['read'] },
        ],
      },
      {
        name: 'Alumni',
        description: 'Can respond to surveys or view specific reports',
        hierarchy: 5,
        permissions: [
          { module: 'surveys', actions: ['read'] },
          { module: 'assigned-surveys', actions: ['read'] },
        ],
      },
    ];

    for (const roleData of defaultRoles) {
      const existing = await this.rolesRepository.findOne({
        where: { name: roleData.name },
        relations: ['permissions'],
      });

      const ensurePermissions = async (roleId: string, current: Permission[]) => {
        const existingKeys = new Set(
          (current || []).map((p) => `${p.module}:${p.action}:${p.resource || '*'}`),
        );
        const missing: Permission[] = [];

        for (const perm of roleData.permissions) {
          for (const action of perm.actions) {
            const key = `${perm.module}:${action}:${perm.resource || '*'}`;
            if (!existingKeys.has(key)) {
              missing.push(
                this.permissionsRepository.create({
                  module: perm.module,
                  action: action as any,
                  resource: perm.resource ?? null,
                  roleId,
                }),
              );
            }
          }
        }

        if (missing.length) {
          await this.permissionsRepository.save(missing);
        }
      };

      if (!existing) {
        const role = await this.rolesRepository.save(
          this.rolesRepository.create({
            name: roleData.name,
            description: roleData.description,
            hierarchy: roleData.hierarchy,
          }),
        );
        await ensurePermissions(role.id, []);
      } else {
        await ensurePermissions(existing.id, existing.permissions || []);
      }
    }
  }
}
