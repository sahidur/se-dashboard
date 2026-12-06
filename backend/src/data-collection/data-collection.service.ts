import { Injectable, NotFoundException, ConflictException, ForbiddenException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, ILike, In, IsNull, ObjectLiteral } from 'typeorm';
import { likeContains } from '../common/utils/like-utils';
import { DcSchool } from './entities/dc-school.entity';
import { DcBasicInfo } from './entities/dc-basic-info.entity';
import { DcInfrastructure } from './entities/dc-infrastructure.entity';
import { DcStudentsInfo } from './entities/dc-students-info.entity';
import { DcTeachersInfo } from './entities/dc-teachers-info.entity';
import { DcTeacherIndividual } from './entities/dc-teacher-individual.entity';
import { DcTeachersDevelopment } from './entities/dc-teachers-development.entity';
import { DcRevenue } from './entities/dc-revenue.entity';
import { DcFeeStructure } from './entities/dc-fee-structure.entity';
import { DcFeeStructureLog } from './entities/dc-fee-structure-log.entity';
import { DcRevenueBudgetTotal } from './entities/dc-revenue-budget-total.entity';
import { DcRevenueBudgetMonthly } from './entities/dc-revenue-budget-monthly.entity';
import { DcRevenueActualTotal } from './entities/dc-revenue-actual-total.entity';
import { DcRevenueActualMonthly } from './entities/dc-revenue-actual-monthly.entity';
import { DcPerformance } from './entities/dc-performance.entity';
import { DcAlumni } from './entities/dc-alumni.entity';
import { DcPedagogicalAchievement } from './entities/dc-pedagogical-achievement.entity';
import { DcCocurricular } from './entities/dc-cocurricular.entity';
import { DcStudentsPerformance } from './entities/dc-students-performance.entity';
import { DcStudentPerformance } from './entities/dc-student-performance.entity';
import { DcActivityParticipation } from './entities/dc-activity-participation.entity';
import { DcEventParticipation } from './entities/dc-event-participation.entity';
import { DcFormDraft } from './entities/dc-form-draft.entity';
import {
  CreateDcSchoolDto,
  UpdateDcSchoolDto,
  UpsertBasicInfoDto,
  UpsertInfrastructureDto,
  UpsertStudentsInfoDto,
  UpsertTeachersInfoDto,
  CreateTeacherIndividualDto,
  UpsertTeachersDevelopmentDto,
  UpsertRevenueDto,
  UpsertFeeStructureDto,
  UpsertRevenueBudgetTotalDto,
  UpsertRevenueBudgetMonthlyDto,
  UpsertRevenueActualTotalDto,
  UpsertRevenueActualMonthlyDto,
  UpsertPerformanceDto,
  CreateAlumniDto,
  UpdateAlumniDto,
  UpdateTeacherIndividualDto,
  UpsertPedagogicalAchievementDto,
  UpsertCocurricularDto,
  UpsertStudentsPerformanceDto,
  UpsertStudentPerformanceDto,
  UpsertActivityParticipationDto,
  CreateEventParticipationDto,
  UpdateEventParticipationDto,
  UpsertFormDraftDto,
} from './dto';
import { StudentFee, StudentFeeStatus } from '../fee-collection/entities/student-fee.entity';
import { Student } from '../students/entities/student.entity';
import { StudentEnrollment } from '../students/entities/student-enrollment.entity';
import { AcademicYear } from '../fee-management/entities/academic-year.entity';
import { FinanceReportsService } from '../fee-collection/finance-reports.service';
import { UsersService } from '../users/users.service';

/** Union of fee keys stored on monthly revenue records across school categories. */
const REVENUE_MONTHLY_FEE_KEYS = [
  'tuitionFee', 'admissionFee', 'sessionFee', 'assessmentFee', 'sportsFee',
  'syllabusFee', 'admissionForm', 'testimonialFee', 'othersFee', 'transportFee',
  'exerciseBookFee', 'labLibraryFee', 'projectClubFee', 'sscRegistrationFee',
  'boatFee', 'terminalAssessment1Fee', 'terminalAssessment2Fee',
  'formativeAssessmentFee', 'classroomLibraryFee', 'eventFee', 'playActivityFee',
] as const;

const REVENUE_MONTHLY_FEE_KEYS_BY_CATEGORY: Record<string, readonly string[]> = {
  brac_primary: [
    'admissionFee', 'sessionFee', 'tuitionFee', 'assessmentFee', 'sportsFee',
    'admissionForm', 'exerciseBookFee', 'testimonialFee', 'othersFee',
  ],
  brac_secondary: [
    'tuitionFee', 'admissionFee', 'sessionFee', 'assessmentFee', 'labLibraryFee',
    'projectClubFee', 'sportsFee', 'sscRegistrationFee', 'admissionForm', 'boatFee',
    'testimonialFee', 'othersFee',
  ],
  brac_academy: [
    'admissionFee', 'tuitionFee', 'sessionFee', 'assessmentFee', 'sportsFee',
    'syllabusFee', 'admissionForm', 'testimonialFee', 'othersFee', 'transportFee',
    'terminalAssessment1Fee', 'terminalAssessment2Fee', 'formativeAssessmentFee',
    'classroomLibraryFee', 'eventFee', 'playActivityFee',
  ],
};

@Injectable()
export class DataCollectionService {
  constructor(
    @InjectRepository(DcSchool) private schoolRepo: Repository<DcSchool>,
    @InjectRepository(DcBasicInfo) private basicInfoRepo: Repository<DcBasicInfo>,
    @InjectRepository(DcInfrastructure) private infraRepo: Repository<DcInfrastructure>,
    @InjectRepository(DcStudentsInfo) private studentsRepo: Repository<DcStudentsInfo>,
    @InjectRepository(DcTeachersInfo) private teachersRepo: Repository<DcTeachersInfo>,
    @InjectRepository(DcTeacherIndividual) private teacherIndividualRepo: Repository<DcTeacherIndividual>,
    @InjectRepository(DcTeachersDevelopment) private teachersDevRepo: Repository<DcTeachersDevelopment>,
    @InjectRepository(DcRevenue) private revenueRepo: Repository<DcRevenue>,
    @InjectRepository(DcFeeStructure) private feeStructureRepo: Repository<DcFeeStructure>,
    @InjectRepository(DcFeeStructureLog) private feeStructureLogRepo: Repository<DcFeeStructureLog>,
    @InjectRepository(DcRevenueBudgetTotal) private revBudgetTotalRepo: Repository<DcRevenueBudgetTotal>,
    @InjectRepository(DcRevenueBudgetMonthly) private revBudgetMonthlyRepo: Repository<DcRevenueBudgetMonthly>,
    @InjectRepository(DcRevenueActualTotal) private revActualTotalRepo: Repository<DcRevenueActualTotal>,
    @InjectRepository(DcRevenueActualMonthly) private revActualMonthlyRepo: Repository<DcRevenueActualMonthly>,
    @InjectRepository(DcPerformance) private performanceRepo: Repository<DcPerformance>,
    @InjectRepository(DcAlumni) private alumniRepo: Repository<DcAlumni>,
    @InjectRepository(DcPedagogicalAchievement) private pedagAchievRepo: Repository<DcPedagogicalAchievement>,
    @InjectRepository(DcCocurricular) private cocurricularRepo: Repository<DcCocurricular>,
    @InjectRepository(DcStudentsPerformance) private studentsPerfRepo: Repository<DcStudentsPerformance>,
    @InjectRepository(DcStudentPerformance) private studentPerfRepo: Repository<DcStudentPerformance>,
    @InjectRepository(DcActivityParticipation) private activityPartRepo: Repository<DcActivityParticipation>,
    @InjectRepository(DcEventParticipation) private eventPartRepo: Repository<DcEventParticipation>,
    @InjectRepository(DcFormDraft) private formDraftRepo: Repository<DcFormDraft>,
    @InjectRepository(Student) private studentCountRepo: Repository<Student>,
    @InjectRepository(StudentFee) private studentFeeRepo: Repository<StudentFee>,
    @InjectRepository(AcademicYear) private academicYearRepo: Repository<AcademicYear>,
    private financeReportsService: FinanceReportsService,
    private usersService: UsersService,
  ) {}

  // ===================== Helper =====================

  private isAdminRole(roles: string[]): boolean {
    return roles.includes('Super Admin') || roles.includes('Admin');
  }

  /** School IDs explicitly assigned to a user via Users > Assign Schools (in addition to ones they created). */
  private async getAssignedSchoolIds(userId: string): Promise<string[]> {
    const assigned = await this.usersService.getSchools(userId);
    return assigned.map((s) => s.id);
  }

  private async validateSchoolAccess(schoolId: string, userId: string, roles: string[]): Promise<DcSchool> {
    const school = await this.schoolRepo.findOne({ where: { id: schoolId } });
    if (!school) {
      throw new NotFoundException('School not found or access denied');
    }
    if (this.isAdminRole(roles) || school.createdById === userId) {
      return school;
    }
    const assignedIds = await this.getAssignedSchoolIds(userId);
    if (assignedIds.includes(schoolId)) {
      return school;
    }
    throw new NotFoundException('School not found or access denied');
  }

  /**
   * Whether the user is allowed to overwrite/edit data that has already been
   * submitted for a form. Super Admin/Admin always can (matches their
   * existing full-access bypass elsewhere in this service); any other role
   * needs the dedicated `data-collection-edit:update` permission, granted
   * per-role in Role Management. Roles WITHOUT it can still create brand-new
   * records (governed by the normal `data-collection:create` permission) —
   * they just can't modify a record that already exists.
   */
  private async canEditSubmittedData(userId: string, roles: string[]): Promise<boolean> {
    if (this.isAdminRole(roles)) return true;
    const fullUser = await this.usersService.findOneById(userId);
    const permissions = fullUser?.roles?.flatMap((r) => r.permissions || []) ?? [];
    return permissions.some(
      (p) => p.module === 'data-collection-edit' && p.action === 'update',
    );
  }

  /** Throws 403 if `existing` is true (i.e. this call would overwrite a previously-submitted record) and the user lacks edit-submitted-data permission. */
  private async assertCanEditExisting(existing: boolean, userId: string, roles: string[]): Promise<void> {
    if (!existing) return;
    const allowed = await this.canEditSubmittedData(userId, roles);
    if (!allowed) {
      throw new ForbiddenException(
        'This data has already been submitted. You do not have permission to edit submitted data — ask an administrator to grant "Edit Submitted Data" in Role Management.',
      );
    }
  }

  /** PostgreSQL unique-violation (23505) surfaced by TypeORM save failures. */
  private isUniqueViolation(error: unknown): boolean {
    const err = error as { code?: string; driverError?: { code?: string } };
    return (err.driverError?.code ?? err.code) === '23505';
  }

  /**
   * Save with a clear 409 instead of an unhandled 500 when the unique index
   * rejects the write (e.g. two concurrent submissions of the same form).
   */
  private async saveGuarded<T extends ObjectLiteral>(repo: Repository<T>, entity: T): Promise<T> {
    try {
      return await repo.save(entity);
    } catch (error) {
      if (this.isUniqueViolation(error)) {
        throw new ConflictException(
          'A record with the same identifying details already exists',
        );
      }
      throw error;
    }
  }

  /**
   * Un-deletes a soft-deleted row found by an upsert lookup. Every upsert
   * below is find-then-insert against a table whose unique index ALSO
   * contains soft-deleted rows (they sit in the recycle bin), so a plain
   * findOne misses those tombstones and re-submitting a deleted year/month/
   * grade INSERTed over them — PostgreSQL 23505 → HTTP 500 "Internal server
   * error" for exactly those months. Reviving the tombstone instead makes
   * re-submission work; note the revived row carries the NEW values (the
   * previous ones were already discarded by the delete).
   */
  private reviveIfDeleted(record: { deletedAt?: Date | null } | null | undefined): void {
    if (record) record.deletedAt = null;
  }

  /**
   * Chronological ordering for the month-keyed forms. `month` is stored as a
   * full month NAME (varchar), so a SQL `ORDER BY month ASC` sorts it
   * alphabetically (April, August, December…) instead of chronologically —
   * these tables must be sorted in JS. Newest academic year first.
   */
  private compareYearThenMonth(
    a: { academicYear: number; month: string },
    b: { academicYear: number; month: string },
  ): number {
    const yDiff = Number(b.academicYear ?? 0) - Number(a.academicYear ?? 0);
    if (yDiff !== 0) return yDiff;
    const order = DataCollectionService.MONTH_ORDER;
    return order.indexOf(a.month) - order.indexOf(b.month);
  }

  // ===================== School CRUD =====================

  /**
   * `total_students` on a school is OWNED by the Students module: it is always
   * the live count of registered (non soft-deleted) students in
   * `edu_students` — the system-wide source of truth for every student count
   * and gender split — and can never be set or edited through the school API.
   * Every school response is stamped with the freshly counted value here.
   */
  private async applyRegisteredStudentCounts(schools: DcSchool[]): Promise<void> {
    if (schools.length === 0) return;
    const rows = await this.studentCountRepo
      .createQueryBuilder('student')
      .select('student.school_id', 'schoolId')
      .addSelect('COUNT(*)', 'total')
      .where('student.school_id IN (:...ids)', { ids: schools.map((s) => s.id) })
      .groupBy('student.school_id')
      .getRawMany<{ schoolId: string; total: string }>();
    const counts = new Map(rows.map((r) => [r.schoolId, Number(r.total)]));
    for (const school of schools) {
      school.totalStudents = counts.get(school.id) ?? 0;
    }
  }

  async createSchool(dto: CreateDcSchoolDto, userId: string): Promise<DcSchool> {
    // Auto-generate code if not provided
    const code = dto.code || `SCH-${Date.now().toString(36).toUpperCase()}`;
    // withDeleted: soft-deleted schools keep occupying the app-level code
    // namespace — without this the check misses them and reusing the code
    // silently forks it (or 500s if a DB unique index ever backs it).
    const existing = await this.schoolRepo.findOne({ where: { code }, withDeleted: true });
    if (existing) {
      throw new ConflictException(
        existing.deletedAt
          ? `School code "${code}" already exists (in the recycle bin)`
          : `School code "${code}" already exists`,
      );
    }
    const school = this.schoolRepo.create({ ...dto, code, createdById: userId });
    return this.saveGuarded(this.schoolRepo, school);
  }

  async findAllSchools(userId: string, roles: string[], search?: string): Promise<DcSchool[]> {
    const admin = this.isAdminRole(roles);
    const relations = { createdBy: true };

    let baseWhere: any[] = [];
    if (!admin) {
      const assignedIds = await this.getAssignedSchoolIds(userId);
      baseWhere = assignedIds.length
        ? [{ createdById: userId }, { id: In(assignedIds) }]
        : [{ createdById: userId }];
    }

    if (search) {
      const searchClauses = admin
        ? [{ name: ILike(likeContains(search)) }, { code: ILike(likeContains(search)) }]
        : baseWhere.flatMap((w) => [
            { ...w, name: ILike(likeContains(search)) },
            { ...w, code: ILike(likeContains(search)) },
          ]);
      const found = await this.schoolRepo.find({
        where: searchClauses,
        relations,
        order: { createdAt: 'DESC' },
      });
      await this.applyRegisteredStudentCounts(found);
      return found;
    }

    const found = await this.schoolRepo.find({
      where: admin ? {} : baseWhere,
      relations,
      order: { createdAt: 'DESC' },
    });
    await this.applyRegisteredStudentCounts(found);
    return found;
  }

  async findOneSchool(id: string, userId: string, roles: string[]): Promise<DcSchool> {
    const school = await this.validateSchoolAccess(id, userId, roles);
    await this.applyRegisteredStudentCounts([school]);
    return school;
  }

  /**
   * Identity/structural fields of a school: `code` is the admission-number
   * prefix, `schoolCategory` decides which BA/BPS/BSS forms apply, and
   * `isActive` takes the school out of service. Users merely ASSIGNED to a
   * school may edit its descriptive data but not these (mass assignment,
   * OWASP A01/A08); admins and the school's creator keep full control.
   */
  private static readonly SCHOOL_PROTECTED_FIELDS = ['code', 'schoolCategory', 'isActive'] as const;

  async updateSchool(id: string, dto: UpdateDcSchoolDto, userId: string, roles: string[]): Promise<DcSchool> {
    const school = await this.validateSchoolAccess(id, userId, roles);
    const changed = DataCollectionService.SCHOOL_PROTECTED_FIELDS.filter(
      (f) => dto[f] !== undefined && dto[f] !== school[f],
    );
    if (changed.length && !this.isAdminRole(roles) && school.createdById !== userId) {
      throw new ForbiddenException(
        `Only an administrator or the school's creator can change: ${changed.join(', ')}`,
      );
    }
    if (dto.code !== undefined && dto.code !== school.code) {
      // Same namespace rule as createSchool: codes must stay unique.
      const existing = await this.schoolRepo.findOne({ where: { code: dto.code }, withDeleted: true });
      if (existing && existing.id !== school.id) {
        throw new ConflictException(`School code "${dto.code}" already exists`);
      }
    }
    Object.assign(school, dto);
    return this.saveGuarded(this.schoolRepo, school);
  }

  async deleteSchool(id: string, userId: string, roles: string[]): Promise<void> {
    const school = await this.validateSchoolAccess(id, userId, roles);
    if (!this.isAdminRole(roles) && school.createdById !== userId) {
      throw new ForbiddenException(
        "Only an administrator or the school's creator can delete this school",
      );
    }
    await this.schoolRepo.softRemove(school);
  }

  // ===================== Dashboard =====================

  /**
   * Which data-collection forms the caller may READ. The umbrella dashboard /
   * profile routes accept any `data-collection:read` grant (AccessGuard treats
   * resource-less requirements as satisfied by form-scoped grants), so the
   * per-form restriction must be applied to the response here — otherwise a
   * role granted only e.g. `alumni` would read teacher PII, revenue, etc.
   * Admin tier, wildcard `data-collection:read`, and (when `allowModules` is
   * given) any listed umbrella module grant (e.g. school-information:read for
   * the school-information page, which is by design an all-forms view) see
   * everything.
   */
  private async readableFormsPredicate(
    userId: string,
    roles: string[],
    allowModules: string[] = [],
  ): Promise<(resource: string) => boolean> {
    if (this.isAdminRole(roles)) return () => true;
    const fullUser = await this.usersService.findOneById(userId);
    const perms = (fullUser?.roles || []).flatMap((r) => r.permissions || []);
    const all = perms.some(
      (p) =>
        p.action === 'read' &&
        ((p.module === 'data-collection' && !p.resource) ||
          (allowModules.includes(p.module) && !p.resource)),
    );
    if (all) return () => true;
    const granted = new Set(
      perms
        .filter((p) => p.module === 'data-collection' && p.action === 'read' && p.resource)
        .map((p) => p.resource as string),
    );
    return (resource) => granted.has(resource);
  }

  async getDashboard(schoolId: string, userId: string, roles: string[]) {
    const school = await this.validateSchoolAccess(schoolId, userId, roles);
    // Completion status/counts are overview data; form CONTENTS are only
    // returned for forms the caller may read (form-scoped grants).
    const canRead = await this.readableFormsPredicate(userId, roles);
    const [basicInfo, infra, studentsCount, teacherIndividualCount, teachersDevCount, revenue, feeStructureCount, revBudgetTotal, revBudgetMonthlyCount, revActualTotal, revActualMonthlyCount, performance, alumni, pedagAchievCount, cocurricularCount, studentsPerfCount, studentPerfCount, activityPartCount, eventPartCount] =
      await Promise.all([
        this.basicInfoRepo.findOne({ where: { schoolId }, order: { academicYear: 'DESC' } }),
        this.infraRepo.findOne({ where: { schoolId }, order: { academicYear: 'DESC' } }),
        this.studentsRepo.count({ where: { schoolId } }),
        this.teacherIndividualRepo.count({ where: { schoolId } }),
        this.teachersDevRepo.count({ where: { schoolId } }),
        this.revenueRepo.findOne({ where: { schoolId }, order: { academicYear: 'DESC' } }),
        this.feeStructureRepo.count({ where: { schoolId } }),
        this.revBudgetTotalRepo.findOne({ where: { schoolId }, order: { academicYear: 'DESC' } }),
        this.revBudgetMonthlyRepo.count({ where: { schoolId } }),
        this.revActualTotalRepo.findOne({ where: { schoolId } , order: { academicYear: 'DESC' } }),
        this.revActualMonthlyRepo.count({ where: { schoolId } }),
        this.performanceRepo.findOne({ where: { schoolId }, order: { academicYear: 'DESC' } }),
        this.alumniRepo.find({ where: { schoolId } }),
        this.pedagAchievRepo.count({ where: { schoolId } }),
        this.cocurricularRepo.count({ where: { schoolId } }),
        this.studentsPerfRepo.count({ where: { schoolId } }),
        this.studentPerfRepo.count({ where: { schoolId } }),
        this.activityPartRepo.count({ where: { schoolId } }),
        this.eventPartRepo.count({ where: { schoolId } }),
      ]);

    // Infrastructure Status: submitted when campus or building data exists
    const infraSubmitted = !!(infra && (infra.campusStatus || infra.buildingStatus));
    // Classroom Status: submitted when classroom-specific boolean fields are filled
    const classroomSubmitted = !!(
      infra &&
      (infra.classroomNewFurniture !== null || infra.classroomRenovationRequired !== null)
    );

    return {
      school,
      forms: {
        basicInformation: { submitted: !!basicInfo, data: canRead('basic-info') ? basicInfo : null },
        infrastructure: { submitted: infraSubmitted, data: canRead('infrastructure') ? infra : null },
        classroomStatus: { submitted: classroomSubmitted },
        studentsInfo: { submitted: studentsCount > 0, count: studentsCount },
        teachersInfo: { submitted: teacherIndividualCount > 0, count: teacherIndividualCount },
        teachersDev: { submitted: teachersDevCount > 0, count: teachersDevCount },
        revenue: { submitted: !!revenue, data: canRead('revenue') ? revenue : null },
        feeStructure: { submitted: feeStructureCount > 0, count: feeStructureCount },
        revenueBudgetTotal: { submitted: !!revBudgetTotal },
        revenueBudgetMonthly: { submitted: revBudgetMonthlyCount > 0, count: revBudgetMonthlyCount },
        revenueActualTotal: { submitted: !!revActualTotal },
        revenueActualMonthly: { submitted: revActualMonthlyCount > 0, count: revActualMonthlyCount },
        performance: { submitted: !!performance, data: canRead('performance') ? performance : null },
        alumni: { submitted: alumni.length > 0, count: alumni.length, data: canRead('alumni') ? alumni : [] },
        pedagogicalAchievements: { submitted: pedagAchievCount > 0, count: pedagAchievCount },
        cocurricular: { submitted: cocurricularCount > 0, count: cocurricularCount },
        studentsPerformance: { submitted: studentsPerfCount > 0, count: studentsPerfCount },
        studentPerformance: { submitted: studentPerfCount > 0, count: studentPerfCount },
        activityParticipation: { submitted: activityPartCount > 0, count: activityPartCount },
        eventParticipation: { submitted: eventPartCount > 0, count: eventPartCount },
      },
    };
  }

  // ===================== Basic Information =====================

  async upsertBasicInfo(dto: UpsertBasicInfoDto, userId: string, roles: string[]): Promise<DcBasicInfo> {
    await this.validateSchoolAccess(dto.schoolId, userId, roles);
    let record = await this.basicInfoRepo.findOne({
      where: { schoolId: dto.schoolId, academicYear: dto.academicYear },
    });
    await this.assertCanEditExisting(!!record, userId, roles);
    if (record) {
      Object.assign(record, dto);
    } else {
      record = this.basicInfoRepo.create({ ...dto, createdById: userId });
    }
    return this.saveGuarded(this.basicInfoRepo, record);
  }

  async getBasicInfo(
    schoolId: string,
    userId: string,
    roles: string[],
    academicYear?: number,
  ): Promise<DcBasicInfo | null> {
    await this.validateSchoolAccess(schoolId, userId, roles);
    return this.basicInfoRepo.findOne({
      where: academicYear ? { schoolId, academicYear } : { schoolId },
      order: { academicYear: 'DESC' },
    });
  }

  // ===================== Infrastructure =====================

  async upsertInfrastructure(dto: UpsertInfrastructureDto, userId: string, roles: string[]): Promise<DcInfrastructure> {
    await this.validateSchoolAccess(dto.schoolId, userId, roles);
    let record = await this.infraRepo.findOne({
      where: { schoolId: dto.schoolId, academicYear: dto.academicYear },
      withDeleted: true,
    });
    await this.assertCanEditExisting(!!record && !record.deletedAt, userId, roles);
    if (record) {
      this.reviveIfDeleted(record);
      Object.assign(record, dto);
    } else {
      record = this.infraRepo.create({ ...dto, createdById: userId });
    }
    return this.saveGuarded(this.infraRepo, record);
  }

  async getInfrastructure(schoolId: string, userId: string, roles: string[], academicYear?: number): Promise<DcInfrastructure | null> {
    await this.validateSchoolAccess(schoolId, userId, roles);
    return this.infraRepo.findOne({
      where: academicYear ? { schoolId, academicYear } : { schoolId },
      order: { academicYear: 'DESC' },
    });
  }

  /**
   * Soft-delete the yearly infrastructure record. NOTE: the entity stores
   * BOTH the Infrastructure Status and Classroom Status forms' data in a
   * single row, so deleting it removes both for that academic year.
   */
  async deleteInfrastructure(id: string, userId: string, roles: string[]): Promise<void> {
    const record = await this.infraRepo.findOne({ where: { id } });
    if (!record) throw new NotFoundException('Infrastructure record not found');
    await this.validateSchoolAccess(record.schoolId, userId, roles);
    // Deleting submitted data is an edit of submitted data: without this, a
    // delete followed by a fresh submit bypassed "Edit Submitted Data".
    await this.assertCanEditExisting(true, userId, roles);
    await this.infraRepo.softRemove(record);
  }

  // ===================== Students Info =====================

  async upsertStudentsInfo(dto: UpsertStudentsInfoDto, userId: string, roles: string[]): Promise<DcStudentsInfo> {
    await this.validateSchoolAccess(dto.schoolId, userId, roles);
    let record = await this.studentsRepo.findOne({
      where: { schoolId: dto.schoolId, academicYear: dto.academicYear, month: dto.month, grade: dto.grade },
      withDeleted: true,
    });
    // A soft-deleted row for this key (record deleted → recycle bin) must not
    // block re-submission: treat it as a NEW submission (no edit permission
    // required) and revive it — see reviveIfDeleted.
    await this.assertCanEditExisting(!!record && !record.deletedAt, userId, roles);
    if (record) {
      this.reviveIfDeleted(record);
      Object.assign(record, dto);
    } else {
      record = this.studentsRepo.create({ ...dto, createdById: userId });
    }
    return this.saveGuarded(this.studentsRepo, record);
  }

  async getStudentsInfo(schoolId: string, userId: string, roles: string[]): Promise<DcStudentsInfo[]> {
    await this.validateSchoolAccess(schoolId, userId, roles);
    const GRADE_ORDER = ['play_learn','nursery','g1','g2','g3','g4','g5','g6','g7','g8','g9','g10'];
    const records = await this.studentsRepo.find({
      where: { schoolId },
      relations: { createdBy: true },
    });
    return records.sort((a, b) => {
      const yDiff = this.compareYearThenMonth(a, b);
      if (yDiff !== 0) return yDiff;
      return GRADE_ORDER.indexOf(a.grade) - GRADE_ORDER.indexOf(b.grade);
    });
  }

  async deleteStudentsInfo(id: string, userId: string, roles: string[]): Promise<void> {
    const record = await this.studentsRepo.findOne({ where: { id } });
    if (!record) throw new NotFoundException('Student record not found');
    await this.validateSchoolAccess(record.schoolId, userId, roles);
    // Deleting submitted data is an edit of submitted data: without this, a
    // delete followed by a fresh submit bypassed "Edit Submitted Data".
    await this.assertCanEditExisting(true, userId, roles);
    await this.studentsRepo.softRemove(record);
  }

  // ===================== Teachers Info =====================

  async upsertTeachersInfo(dto: UpsertTeachersInfoDto, userId: string, roles: string[]): Promise<DcTeachersInfo> {
    await this.validateSchoolAccess(dto.schoolId, userId, roles);
    let record = await this.teachersRepo.findOne({ where: { schoolId: dto.schoolId } });
    await this.assertCanEditExisting(!!record, userId, roles);
    if (record) {
      Object.assign(record, dto);
    } else {
      record = this.teachersRepo.create({ ...dto, createdById: userId });
    }
    return this.saveGuarded(this.teachersRepo, record);
  }

  async getTeachersInfo(schoolId: string, userId: string, roles: string[]): Promise<DcTeachersInfo | null> {
    await this.validateSchoolAccess(schoolId, userId, roles);
    return this.teachersRepo.findOne({ where: { schoolId } });
  }

  // ===================== Teacher Individual (multi-entry) =====================

  async createTeacherIndividual(dto: CreateTeacherIndividualDto, userId: string, roles: string[]): Promise<DcTeacherIndividual> {
    await this.validateSchoolAccess(dto.schoolId, userId, roles);
    const record = this.teacherIndividualRepo.create({ ...dto, createdById: userId });
    return this.teacherIndividualRepo.save(record);
  }

  async getTeacherIndividuals(schoolId: string, userId: string, roles: string[]): Promise<DcTeacherIndividual[]> {
    await this.validateSchoolAccess(schoolId, userId, roles);
    return this.teacherIndividualRepo.find({
      where: { schoolId },
      relations: { createdBy: true },
      order: { academicYear: 'DESC', createdAt: 'DESC' },
    });
  }

  async updateTeacherIndividual(id: string, dto: UpdateTeacherIndividualDto, userId: string, roles: string[]): Promise<DcTeacherIndividual> {
    const record = await this.teacherIndividualRepo.findOne({ where: { id } });
    if (!record) throw new NotFoundException('Teacher record not found');
    await this.validateSchoolAccess(record.schoolId, userId, roles);
    await this.assertCanEditExisting(true, userId, roles);
    const { schoolId: _ignored, ...rest } = dto as CreateTeacherIndividualDto & { schoolId?: string };
    Object.assign(record, rest);
    return this.teacherIndividualRepo.save(record);
  }

  async deleteTeacherIndividual(id: string, userId: string, roles: string[]): Promise<void> {
    const record = await this.teacherIndividualRepo.findOne({
      where: { id },
      relations: { school: true },
    });
    if (!record) throw new NotFoundException('Teacher record not found');
    await this.validateSchoolAccess(record.schoolId, userId, roles);
    // Deleting submitted data is an edit of submitted data: without this, a
    // delete followed by a fresh submit bypassed "Edit Submitted Data".
    await this.assertCanEditExisting(true, userId, roles);
    await this.teacherIndividualRepo.softRemove(record);
  }

  // ===================== Teachers Development (per month) =====================

  async upsertTeachersDevelopment(dto: UpsertTeachersDevelopmentDto, userId: string, roles: string[]): Promise<DcTeachersDevelopment> {
    await this.validateSchoolAccess(dto.schoolId, userId, roles);
    let record = await this.teachersDevRepo.findOne({
      where: { schoolId: dto.schoolId, academicYear: dto.academicYear, month: dto.month },
      withDeleted: true,
    });
    await this.assertCanEditExisting(!!record && !record.deletedAt, userId, roles);
    if (record) {
      this.reviveIfDeleted(record);
      Object.assign(record, dto);
    } else {
      record = this.teachersDevRepo.create({ ...dto, createdById: userId });
    }
    return this.saveGuarded(this.teachersDevRepo, record);
  }

  async getTeachersDevelopment(schoolId: string, userId: string, roles: string[]): Promise<DcTeachersDevelopment[]> {
    await this.validateSchoolAccess(schoolId, userId, roles);
    const records = await this.teachersDevRepo.find({
      where: { schoolId },
      relations: { createdBy: true },
    });
    return records.sort((a, b) => this.compareYearThenMonth(a, b));
  }

  async deleteTeachersDevelopment(id: string, userId: string, roles: string[]): Promise<void> {
    const record = await this.teachersDevRepo.findOne({ where: { id } });
    if (!record) throw new NotFoundException('Development record not found');
    await this.validateSchoolAccess(record.schoolId, userId, roles);
    // Deleting submitted data is an edit of submitted data: without this, a
    // delete followed by a fresh submit bypassed "Edit Submitted Data".
    await this.assertCanEditExisting(true, userId, roles);
    await this.teachersDevRepo.softRemove(record);
  }

  // ===================== Revenue =====================

  async upsertRevenue(dto: UpsertRevenueDto, userId: string, roles: string[]): Promise<DcRevenue> {
    await this.validateSchoolAccess(dto.schoolId, userId, roles);
    let record = await this.revenueRepo.findOne({
      where: { schoolId: dto.schoolId, academicYear: dto.academicYear },
    });
    await this.assertCanEditExisting(!!record, userId, roles);
    if (record) {
      Object.assign(record, dto);
    } else {
      record = this.revenueRepo.create({ ...dto, createdById: userId });
    }
    return this.saveGuarded(this.revenueRepo, record);
  }

  async getRevenue(
    schoolId: string,
    userId: string,
    roles: string[],
    academicYear?: number,
  ): Promise<DcRevenue | null> {
    await this.validateSchoolAccess(schoolId, userId, roles);
    return this.revenueRepo.findOne({
      where: academicYear ? { schoolId, academicYear } : { schoolId },
      order: { academicYear: 'DESC' },
    });
  }

  // ===================== Performance =====================

  async upsertPerformance(dto: UpsertPerformanceDto, userId: string, roles: string[]): Promise<DcPerformance> {
    await this.validateSchoolAccess(dto.schoolId, userId, roles);
    let record = await this.performanceRepo.findOne({
      where: { schoolId: dto.schoolId, academicYear: dto.academicYear },
    });
    await this.assertCanEditExisting(!!record, userId, roles);
    if (record) {
      Object.assign(record, dto);
    } else {
      record = this.performanceRepo.create({ ...dto, createdById: userId });
    }
    return this.saveGuarded(this.performanceRepo, record);
  }

  async getPerformance(
    schoolId: string,
    userId: string,
    roles: string[],
    academicYear?: number,
  ): Promise<DcPerformance | null> {
    await this.validateSchoolAccess(schoolId, userId, roles);
    return this.performanceRepo.findOne({
      where: academicYear ? { schoolId, academicYear } : { schoolId },
      order: { academicYear: 'DESC' },
    });
  }

  // ===================== Alumni =====================

  async createAlumni(dto: CreateAlumniDto, userId: string, roles: string[]): Promise<DcAlumni> {
    await this.validateSchoolAccess(dto.schoolId, userId, roles);
    const record = this.alumniRepo.create({ ...dto, createdById: userId });
    return this.alumniRepo.save(record);
  }

  async getAlumniBySchool(schoolId: string, userId: string, roles: string[]): Promise<DcAlumni[]> {
    await this.validateSchoolAccess(schoolId, userId, roles);
    return this.alumniRepo.find({ where: { schoolId }, order: { academicYear: 'DESC', createdAt: 'DESC' } });
  }

  async updateAlumni(id: string, dto: UpdateAlumniDto, userId: string, roles: string[]): Promise<DcAlumni> {
    const record = await this.alumniRepo.findOne({ where: { id } });
    if (!record) throw new NotFoundException('Alumni record not found');
    await this.validateSchoolAccess(record.schoolId, userId, roles);
    await this.assertCanEditExisting(true, userId, roles);
    // Strip schoolId: the access check above validated the record's CURRENT
    // school. Honouring a new schoolId here would silently relocate the record
    // to another school (cross-tenant injection) without any access check.
    const { schoolId: _ignored, ...rest } = dto as CreateAlumniDto & { schoolId?: string };
    Object.assign(record, rest);
    return this.alumniRepo.save(record);
  }

  async deleteAlumni(id: string, userId: string, roles: string[]): Promise<void> {
    const record = await this.alumniRepo.findOne({ where: { id } });
    if (!record) throw new NotFoundException('Alumni record not found');
    await this.validateSchoolAccess(record.schoolId, userId, roles);
    // Deleting submitted data is an edit of submitted data: without this, a
    // delete followed by a fresh submit bypassed "Edit Submitted Data".
    await this.assertCanEditExisting(true, userId, roles);
    await this.alumniRepo.softRemove(record);
  }

  // ===================== Fee Structure =====================

  async upsertFeeStructure(dto: UpsertFeeStructureDto, userId: string, roles: string[]): Promise<DcFeeStructure> {
    await this.validateSchoolAccess(dto.schoolId, userId, roles);
    let record = await this.feeStructureRepo.findOne({
      where: { schoolId: dto.schoolId, academicYear: dto.academicYear, month: dto.month, grade: dto.grade },
      relations: ['createdBy', 'updatedBy'],
      withDeleted: true,
    });
    await this.assertCanEditExisting(!!record && !record.deletedAt, userId, roles);
    if (record) {
      this.reviveIfDeleted(record);
      // Snapshot only the record's own columns for the audit jsonb: the
      // loaded relations are full User entities whose properties include
      // password hashes, PINs and refresh tokens — storing them verbatim in
      // previous_data/new_data (and returning them via getFeeStructureLogs)
      // would leak credentials into the log table.
      const { createdBy: _prevCreatedBy, updatedBy: _prevUpdatedBy, ...prev } = {
        ...record,
      };
      Object.assign(record, dto, { updatedById: userId });
      await this.saveGuarded(this.feeStructureRepo, record);
      const {
        createdBy: _newCreatedBy,
        updatedBy: _newUpdatedBy,
        ...newSnapshot
      } = record as unknown as Record<string, unknown>;
      // Write audit log
      await this.feeStructureLogRepo.save(
        this.feeStructureLogRepo.create({
          schoolId: dto.schoolId,
          month: dto.month,
          grade: dto.grade,
          previousData: prev as unknown as Record<string, unknown>,
          newData: newSnapshot as Record<string, unknown>,
          editedById: userId,
        }),
      );
    } else {
      record = this.feeStructureRepo.create({ ...dto, createdById: userId });
      await this.saveGuarded(this.feeStructureRepo, record);
    }
    return record;
  }

  async getFeeStructures(schoolId: string, userId: string, roles: string[]): Promise<DcFeeStructure[]> {
    await this.validateSchoolAccess(schoolId, userId, roles);
    const records = await this.feeStructureRepo.find({
      where: { schoolId },
      relations: ['createdBy', 'updatedBy'],
    });
    return records.sort((a, b) => {
      const d = this.compareYearThenMonth(a, b);
      return d !== 0 ? d : a.grade.localeCompare(b.grade);
    });
  }

  async getFeeStructureLogs(schoolId: string, userId: string, roles: string[]): Promise<DcFeeStructureLog[]> {
    if (!this.isAdminRole(roles)) throw new ForbiddenException('Access denied');
    return this.feeStructureLogRepo.find({
      where: { schoolId },
      relations: ['editedBy'],
      order: { editedAt: 'DESC' },
    });
  }

  async deleteFeeStructure(id: string, userId: string, roles: string[]): Promise<void> {
    const record = await this.feeStructureRepo.findOne({ where: { id } });
    if (!record) throw new NotFoundException('Fee structure record not found');
    await this.validateSchoolAccess(record.schoolId, userId, roles);
    // Deleting submitted data is an edit of submitted data: without this, a
    // delete followed by a fresh submit bypassed "Edit Submitted Data".
    await this.assertCanEditExisting(true, userId, roles);
    await this.feeStructureRepo.softRemove(record);
  }

  // ===================== Revenue Budget Total =====================

  async upsertRevenueBudgetTotal(dto: UpsertRevenueBudgetTotalDto, userId: string, roles: string[]): Promise<DcRevenueBudgetTotal> {
    await this.validateSchoolAccess(dto.schoolId, userId, roles);
    let record = await this.revBudgetTotalRepo.findOne({
      where: { schoolId: dto.schoolId, academicYear: dto.academicYear },
      withDeleted: true,
    });
    await this.assertCanEditExisting(!!record && !record.deletedAt, userId, roles);
    if (record) {
      this.reviveIfDeleted(record);
      Object.assign(record, dto, { updatedById: userId });
    } else {
      record = this.revBudgetTotalRepo.create({ ...dto, createdById: userId });
    }
    return this.saveGuarded(this.revBudgetTotalRepo, record);
  }

  async getRevenueBudgetTotal(schoolId: string, userId: string, roles: string[], academicYear?: number): Promise<DcRevenueBudgetTotal | null> {
    await this.validateSchoolAccess(schoolId, userId, roles);
    return this.revBudgetTotalRepo.findOne({
      where: academicYear ? { schoolId, academicYear } : { schoolId },
      order: { academicYear: 'DESC' },
    });
  }

  async deleteRevenueBudgetTotal(id: string, userId: string, roles: string[]): Promise<void> {
    const record = await this.revBudgetTotalRepo.findOne({ where: { id } });
    if (!record) throw new NotFoundException('Revenue record not found');
    await this.validateSchoolAccess(record.schoolId, userId, roles);
    // Deleting submitted data is an edit of submitted data: without this, a
    // delete followed by a fresh submit bypassed "Edit Submitted Data".
    await this.assertCanEditExisting(true, userId, roles);
    await this.revBudgetTotalRepo.softRemove(record);
  }

  // ===================== Revenue Budget Monthly =====================

  private calcPct(target: number, achievement: number): number {
    if (!target || target === 0) return 0;
    return Math.min(parseFloat(((achievement / target) * 100).toFixed(2)), 9999.99);
  }

  private monthlyFeeKeysForCategory(category?: string): readonly string[] {
    return REVENUE_MONTHLY_FEE_KEYS_BY_CATEGORY[category ?? ''] ?? REVENUE_MONTHLY_FEE_KEYS;
  }

  /** Sum the persisted fee target/achievement pairs shown for this school. */
  private monthlyTotals(record: Record<string, unknown>, feeKeys: readonly string[]): { target: number; achievement: number } {
    let target = 0;
    let achievement = 0;
    for (const key of feeKeys) {
      target += Number(record[`${key}Target`] ?? 0) || 0;
      achievement += Number(record[`${key}Achievement`] ?? 0) || 0;
    }
    return { target, achievement };
  }

  async upsertRevenueBudgetMonthly(dto: UpsertRevenueBudgetMonthlyDto, userId: string, roles: string[]): Promise<DcRevenueBudgetMonthly> {
    const school = await this.validateSchoolAccess(dto.schoolId, userId, roles);
    let record = await this.revBudgetMonthlyRepo.findOne({
      where: { schoolId: dto.schoolId, academicYear: dto.academicYear, month: dto.month },
      withDeleted: true,
    });
    await this.assertCanEditExisting(!!record && !record.deletedAt, userId, roles);
    if (record) {
      this.reviveIfDeleted(record);
      Object.assign(record, dto, { updatedById: userId });
    } else {
      record = this.revBudgetMonthlyRepo.create({ ...dto, createdById: userId });
    }
    const feeKeys = this.monthlyFeeKeysForCategory(school.schoolCategory);
    const activeKeys = new Set(feeKeys);
    for (const key of REVENUE_MONTHLY_FEE_KEYS) {
      if (!activeKeys.has(key)) {
        (record as unknown as Record<string, unknown>)[`${key}Target`] = 0;
        (record as unknown as Record<string, unknown>)[`${key}Achievement`] = 0;
      }
    }
    const totals = this.monthlyTotals(record as unknown as Record<string, unknown>, feeKeys);
    record.collectionPct = this.calcPct(totals.target, totals.achievement);
    return this.saveGuarded(this.revBudgetMonthlyRepo, record);
  }

  async getRevenueBudgetMonthly(schoolId: string, userId: string, roles: string[]): Promise<DcRevenueBudgetMonthly[]> {
    await this.validateSchoolAccess(schoolId, userId, roles);
    const records = await this.revBudgetMonthlyRepo.find({ where: { schoolId } });
    return records.sort((a, b) => this.compareYearThenMonth(a, b));
  }

  async deleteRevenueBudgetMonthly(id: string, userId: string, roles: string[]): Promise<void> {
    const record = await this.revBudgetMonthlyRepo.findOne({ where: { id } });
    if (!record) throw new NotFoundException('Revenue record not found');
    await this.validateSchoolAccess(record.schoolId, userId, roles);
    // Deleting submitted data is an edit of submitted data: without this, a
    // delete followed by a fresh submit bypassed "Edit Submitted Data".
    await this.assertCanEditExisting(true, userId, roles);
    await this.revBudgetMonthlyRepo.softRemove(record);
  }

  // ===================== Revenue Actual Total =====================

  async upsertRevenueActualTotal(dto: UpsertRevenueActualTotalDto, userId: string, roles: string[]): Promise<DcRevenueActualTotal> {
    await this.validateSchoolAccess(dto.schoolId, userId, roles);
    let record = await this.revActualTotalRepo.findOne({
      where: { schoolId: dto.schoolId, academicYear: dto.academicYear },
      withDeleted: true,
    });
    await this.assertCanEditExisting(!!record && !record.deletedAt, userId, roles);
    if (record) {
      this.reviveIfDeleted(record);
      Object.assign(record, dto, { updatedById: userId });
    } else {
      record = this.revActualTotalRepo.create({ ...dto, createdById: userId });
    }
    return this.saveGuarded(this.revActualTotalRepo, record);
  }

  async getRevenueActualTotal(schoolId: string, userId: string, roles: string[], academicYear?: number): Promise<DcRevenueActualTotal | null> {
    await this.validateSchoolAccess(schoolId, userId, roles);
    return this.revActualTotalRepo.findOne({
      where: academicYear ? { schoolId, academicYear } : { schoolId },
      order: { academicYear: 'DESC' },
    });
  }

  async deleteRevenueActualTotal(id: string, userId: string, roles: string[]): Promise<void> {
    const record = await this.revActualTotalRepo.findOne({ where: { id } });
    if (!record) throw new NotFoundException('Revenue record not found');
    await this.validateSchoolAccess(record.schoolId, userId, roles);
    // Deleting submitted data is an edit of submitted data: without this, a
    // delete followed by a fresh submit bypassed "Edit Submitted Data".
    await this.assertCanEditExisting(true, userId, roles);
    await this.revActualTotalRepo.softRemove(record);
  }

  // ===================== Revenue Actual Monthly =====================

  async upsertRevenueActualMonthly(dto: UpsertRevenueActualMonthlyDto, userId: string, roles: string[]): Promise<DcRevenueActualMonthly> {
    const school = await this.validateSchoolAccess(dto.schoolId, userId, roles);
    let record = await this.revActualMonthlyRepo.findOne({
      where: { schoolId: dto.schoolId, academicYear: dto.academicYear, month: dto.month },
      withDeleted: true,
    });
    await this.assertCanEditExisting(!!record && !record.deletedAt, userId, roles);
    if (record) {
      this.reviveIfDeleted(record);
      Object.assign(record, dto, { updatedById: userId });
    } else {
      record = this.revActualMonthlyRepo.create({ ...dto, createdById: userId });
    }
    const feeKeys = this.monthlyFeeKeysForCategory(school.schoolCategory);
    const activeKeys = new Set(feeKeys);
    for (const key of REVENUE_MONTHLY_FEE_KEYS) {
      if (!activeKeys.has(key)) {
        (record as unknown as Record<string, unknown>)[`${key}Target`] = 0;
        (record as unknown as Record<string, unknown>)[`${key}Achievement`] = 0;
      }
    }
    const totals = this.monthlyTotals(record as unknown as Record<string, unknown>, feeKeys);
    record.collectionPct = this.calcPct(totals.target, totals.achievement);
    return this.saveGuarded(this.revActualMonthlyRepo, record);
  }

  async getRevenueActualMonthly(schoolId: string, userId: string, roles: string[]): Promise<DcRevenueActualMonthly[]> {
    await this.validateSchoolAccess(schoolId, userId, roles);
    const records = await this.revActualMonthlyRepo.find({ where: { schoolId } });
    return records.sort((a, b) => this.compareYearThenMonth(a, b));
  }

  async deleteRevenueActualMonthly(id: string, userId: string, roles: string[]): Promise<void> {
    const record = await this.revActualMonthlyRepo.findOne({ where: { id } });
    if (!record) throw new NotFoundException('Revenue record not found');
    await this.validateSchoolAccess(record.schoolId, userId, roles);
    // Deleting submitted data is an edit of submitted data: without this, a
    // delete followed by a fresh submit bypassed "Edit Submitted Data".
    await this.assertCanEditExisting(true, userId, roles);
    await this.revActualMonthlyRepo.softRemove(record);
  }

  // ===================== Pedagogical Achievements =====================

  async upsertPedagogicalAchievement(dto: UpsertPedagogicalAchievementDto, userId: string, roles: string[]): Promise<DcPedagogicalAchievement> {
    await this.validateSchoolAccess(dto.schoolId, userId, roles);
    // Cross-field bounds: awards/A+ cannot exceed participation — unchecked,
    // "1 participated, 100000 awarded" produced a 10,000,000% SSC pass rate
    // in the Programme Overview and inflated school rankings.
    const pairs: Array<[number | undefined, number | undefined, string]> = [
      [dto.kgScholarship, dto.kgParticipated, 'KG'],
      [dto.primaryScholarship, dto.primaryParticipated, 'Primary'],
      [dto.jrScholarship, dto.jrParticipated, 'Junior'],
      [dto.sscScholarship, dto.sscParticipated, 'SSC scholarship'],
      [dto.sscAPlus, dto.sscParticipated, 'SSC A+'],
      [dto.othersScholarship, dto.othersParticipated, 'Others'],
      [dto.talentGrantAwarded, dto.talentGrantParticipated, 'Talent Grant'],
    ];
    for (const [awarded, participated, label] of pairs) {
      if (
        awarded != null &&
        participated != null &&
        participated > 0 &&
        awarded > participated
      ) {
        throw new BadRequestException(
          `${label}: awarded students (${awarded}) cannot exceed participated students (${participated})`,
        );
      }
    }
    let record = await this.pedagAchievRepo.findOne({
      where: { schoolId: dto.schoolId, year: dto.year },
      withDeleted: true,
    });
    await this.assertCanEditExisting(!!record && !record.deletedAt, userId, roles);
    if (record) {
      this.reviveIfDeleted(record);
      Object.assign(record, dto);
    } else {
      record = this.pedagAchievRepo.create({ ...dto, createdById: userId });
    }
    return this.saveGuarded(this.pedagAchievRepo, record);
  }

  async getPedagogicalAchievements(schoolId: string, userId: string, roles: string[]): Promise<DcPedagogicalAchievement[]> {
    await this.validateSchoolAccess(schoolId, userId, roles);
    return this.pedagAchievRepo.find({ where: { schoolId }, order: { year: 'DESC' } });
  }

  async deletePedagogicalAchievement(id: string, userId: string, roles: string[]): Promise<void> {
    const record = await this.pedagAchievRepo.findOne({ where: { id } });
    if (!record) throw new NotFoundException('Record not found');
    await this.validateSchoolAccess(record.schoolId, userId, roles);
    // Deleting submitted data is an edit of submitted data: without this, a
    // delete followed by a fresh submit bypassed "Edit Submitted Data".
    await this.assertCanEditExisting(true, userId, roles);
    await this.pedagAchievRepo.softRemove(record);
  }

  // ===================== Co-curricular =====================

  async upsertCocurricular(dto: UpsertCocurricularDto, userId: string, roles: string[]): Promise<DcCocurricular> {
    await this.validateSchoolAccess(dto.schoolId, userId, roles);
    let record = await this.cocurricularRepo.findOne({
      where: { schoolId: dto.schoolId, academicYear: dto.academicYear, month: dto.month, grade: dto.grade },
      withDeleted: true,
    });
    await this.assertCanEditExisting(!!record && !record.deletedAt, userId, roles);
    if (record) {
      this.reviveIfDeleted(record);
      Object.assign(record, dto);
    } else {
      record = this.cocurricularRepo.create({ ...dto, createdById: userId });
    }
    return this.saveGuarded(this.cocurricularRepo, record);
  }

  async getCocurricular(schoolId: string, userId: string, roles: string[]): Promise<DcCocurricular[]> {
    await this.validateSchoolAccess(schoolId, userId, roles);
    return this.cocurricularRepo.find({ where: { schoolId }, order: { academicYear: 'DESC', month: 'ASC', grade: 'ASC' } });
  }

  async deleteCocurricular(id: string, userId: string, roles: string[]): Promise<void> {
    const record = await this.cocurricularRepo.findOne({ where: { id } });
    if (!record) throw new NotFoundException('Record not found');
    await this.validateSchoolAccess(record.schoolId, userId, roles);
    // Deleting submitted data is an edit of submitted data: without this, a
    // delete followed by a fresh submit bypassed "Edit Submitted Data".
    await this.assertCanEditExisting(true, userId, roles);
    await this.cocurricularRepo.softRemove(record);
  }

  // ===================== Students' Performance =====================

  async upsertStudentsPerformance(dto: UpsertStudentsPerformanceDto, userId: string, roles: string[]): Promise<DcStudentsPerformance> {
    await this.validateSchoolAccess(dto.schoolId, userId, roles);
    // Cross-field bound: the reported grade counts cannot exceed the number
    // of students — inflated counts jumped schools to the top of the
    // Programme Overview ranking via the score's grade percentages.
    if (dto.numberOfStudents != null && dto.numberOfStudents > 0) {
      const gradeSum =
        (dto.gradeAPlus ?? 0) +
        (dto.gradeA ?? 0) +
        (dto.gradeAMinus ?? 0) +
        (dto.gradeB ?? 0) +
        (dto.gradeC ?? 0) +
        (dto.gradeD ?? 0) +
        (dto.gradeF ?? 0) +
        (dto.academyExcellent ?? 0) +
        (dto.academyGood ?? 0) +
        (dto.academySatisfactory ?? 0) +
        (dto.academyImprovementNeeded ?? 0);
      if (gradeSum > dto.numberOfStudents) {
        throw new BadRequestException(
          `Sum of grade counts (${gradeSum}) cannot exceed the number of students (${dto.numberOfStudents})`,
        );
      }
    }
    let record = await this.studentsPerfRepo.findOne({
      where: { schoolId: dto.schoolId, academicYear: dto.academicYear, grade: dto.grade, examName: dto.examName },
      withDeleted: true,
    });
    await this.assertCanEditExisting(!!record && !record.deletedAt, userId, roles);
    if (record) {
      this.reviveIfDeleted(record);
      Object.assign(record, dto);
    } else {
      record = this.studentsPerfRepo.create({ ...dto, createdById: userId });
    }
    return this.saveGuarded(this.studentsPerfRepo, record);
  }

  async getStudentsPerformance(schoolId: string, userId: string, roles: string[]): Promise<DcStudentsPerformance[]> {
    await this.validateSchoolAccess(schoolId, userId, roles);
    return this.studentsPerfRepo.find({ where: { schoolId }, order: { academicYear: 'DESC', grade: 'ASC', examName: 'ASC' } });
  }

  async deleteStudentsPerformance(id: string, userId: string, roles: string[]): Promise<void> {
    const record = await this.studentsPerfRepo.findOne({ where: { id } });
    if (!record) throw new NotFoundException('Record not found');
    await this.validateSchoolAccess(record.schoolId, userId, roles);
    // Deleting submitted data is an edit of submitted data: without this, a
    // delete followed by a fresh submit bypassed "Edit Submitted Data".
    await this.assertCanEditExisting(true, userId, roles);
    await this.studentsPerfRepo.softRemove(record);
  }

  // ===================== Student Performance (BA / BPS / BSS) =====================

  /** School category -> applicable formKey prefix (BA -> brac_academy, etc.). */
  private static readonly PERF_FORM_KEY_BY_CATEGORY: Record<string, string> = {
    brac_academy: 'ba-',
    brac_primary: 'bps-',
    brac_secondary: 'bss-',
  };

  /** A BA/BPS/BSS form only applies to the school type it belongs to. */
  private assertFormKeyMatchesSchool(school: DcSchool, formKey: string): void {
    const expectedPrefix = DataCollectionService.PERF_FORM_KEY_BY_CATEGORY[school.schoolCategory];
    if (!expectedPrefix || !formKey.startsWith(expectedPrefix)) {
      throw new BadRequestException(
        `Form "${formKey}" is not applicable for this school type (${school.schoolCategory ?? 'unknown category'})`,
      );
    }
  }

  async upsertStudentPerformance(dto: UpsertStudentPerformanceDto, userId: string, roles: string[]): Promise<DcStudentPerformance> {
    const school = await this.validateSchoolAccess(dto.schoolId, userId, roles);
    this.assertFormKeyMatchesSchool(school, dto.formKey);
    let record = await this.studentPerfRepo.findOne({
      where: {
        schoolId: dto.schoolId,
        academicYear: dto.academicYear,
        formKey: dto.formKey,
        grade: dto.grade,
        evaluationPeriod: dto.evaluationPeriod,
      },
      withDeleted: true,
    });
    await this.assertCanEditExisting(!!record && !record.deletedAt, userId, roles);

    const rows = dto.rows.map((r) => ({
      code: r.code,
      label: r.label,
      ...(r.domain ? { domain: r.domain } : {}),
      values: Object.fromEntries(
        Object.entries(r.values ?? {}).map(([k, v]) => [k, Math.max(0, Number(v) || 0)]),
      ),
    }));

    if (dto.appearedPercent != null && dto.numberOfStudents) {
      for (const row of rows) {
        const rowTotal = Object.values(row.values).reduce((sum, v) => sum + v, 0);
        // Unfilled rows (every scale left blank) are allowed — the entry form
        // only validates rows the user actually typed into.
        if (rowTotal > 0 && rowTotal !== dto.appearedPercent) {
          throw new BadRequestException(
            `Row "${row.label}" total (${rowTotal}) must equal Students appeared in the Evaluation (${dto.appearedPercent}).`,
          );
        }
        for (const [scale, value] of Object.entries(row.values)) {
          if (value > dto.numberOfStudents) {
            throw new BadRequestException(
              `Value for "${scale}" in row "${row.label}" (${value}) cannot exceed Number of Students (${dto.numberOfStudents}).`,
            );
          }
        }
      }
    }

    if (record) {
      this.reviveIfDeleted(record);
      Object.assign(record, dto, { rows });
    } else {
      record = this.studentPerfRepo.create({ ...dto, rows, createdById: userId });
    }
    return this.saveGuarded(this.studentPerfRepo, record);
  }

  async getStudentPerformance(
    schoolId: string,
    userId: string,
    roles: string[],
    formKey?: string,
  ): Promise<DcStudentPerformance[]> {
    const school = await this.validateSchoolAccess(schoolId, userId, roles);
    if (formKey) this.assertFormKeyMatchesSchool(school, formKey);
    return this.studentPerfRepo.find({
      where: { schoolId, ...(formKey ? { formKey } : {}) },
      order: { academicYear: 'DESC', formKey: 'ASC', grade: 'ASC', evaluationPeriod: 'ASC' },
    });
  }

  /**
   * Same records as getStudentPerformance() but with the jsonb `rows` flattened
   * into "<indicator> — <scale>" columns, for the generic School Information
   * form-data viewer/export.
   */
  async getStudentPerformanceFlat(
    schoolId: string,
    userId: string,
    roles: string[],
    formKey: string,
  ): Promise<Record<string, unknown>[]> {
    const records = await this.getStudentPerformance(schoolId, userId, roles, formKey);
    return records.map((rec) => {
      const flat: Record<string, unknown> = {
        academicYear: rec.academicYear,
        grade: rec.grade,
        evaluationPeriod: rec.evaluationPeriod,
        numberOfStudents: rec.numberOfStudents,
        appearedPercent: rec.appearedPercent,
      };
      for (const row of rec.rows ?? []) {
        for (const [scale, value] of Object.entries(row.values ?? {})) {
          flat[`${row.code}. ${row.label} — ${scale}`] = value;
        }
      }
      flat.createdAt = rec.createdAt;
      return flat;
    });
  }

  async deleteStudentPerformance(id: string, userId: string, roles: string[]): Promise<void> {
    const record = await this.studentPerfRepo.findOne({ where: { id } });
    if (!record) throw new NotFoundException('Record not found');
    await this.validateSchoolAccess(record.schoolId, userId, roles);
    // Deleting submitted data is an edit of submitted data: without this, a
    // delete followed by a fresh submit bypassed "Edit Submitted Data".
    await this.assertCanEditExisting(true, userId, roles);
    await this.studentPerfRepo.softRemove(record);
  }

  // ===================== Activity Participation (Corner/Club/Library/Lab) =====================

  async upsertActivityParticipation(dto: UpsertActivityParticipationDto, userId: string, roles: string[]): Promise<DcActivityParticipation> {
    await this.validateSchoolAccess(dto.schoolId, userId, roles);
    let record = await this.activityPartRepo.findOne({
      where: { schoolId: dto.schoolId, item: dto.item, year: dto.year, month: dto.month, grade: dto.grade },
      withDeleted: true,
    });
    await this.assertCanEditExisting(!!record && !record.deletedAt, userId, roles);
    if (record) {
      this.reviveIfDeleted(record);
      Object.assign(record, dto);
    } else {
      record = this.activityPartRepo.create({ ...dto, createdById: userId });
    }
    return this.saveGuarded(this.activityPartRepo, record);
  }

  async getActivityParticipation(schoolId: string, userId: string, roles: string[]): Promise<DcActivityParticipation[]> {
    await this.validateSchoolAccess(schoolId, userId, roles);
    return this.activityPartRepo.find({ where: { schoolId }, order: { year: 'DESC', month: 'ASC', item: 'ASC', grade: 'ASC' } });
  }

  async deleteActivityParticipation(id: string, userId: string, roles: string[]): Promise<void> {
    const record = await this.activityPartRepo.findOne({ where: { id } });
    if (!record) throw new NotFoundException('Record not found');
    await this.validateSchoolAccess(record.schoolId, userId, roles);
    // Deleting submitted data is an edit of submitted data: without this, a
    // delete followed by a fresh submit bypassed "Edit Submitted Data".
    await this.assertCanEditExisting(true, userId, roles);
    await this.activityPartRepo.softRemove(record);
  }

  // ===================== Event Participation =====================

  async createEventParticipation(dto: CreateEventParticipationDto, userId: string, roles: string[]): Promise<DcEventParticipation> {
    await this.validateSchoolAccess(dto.schoolId, userId, roles);
    const totalAwarded = (dto.maleAwarded || 0) + (dto.femaleAwarded || 0) + (dto.othersAwarded || 0);
    const record = this.eventPartRepo.create({ ...dto, totalAwarded, createdById: userId });
    return this.eventPartRepo.save(record);
  }

  async getEventParticipation(schoolId: string, userId: string, roles: string[]): Promise<DcEventParticipation[]> {
    await this.validateSchoolAccess(schoolId, userId, roles);
    return this.eventPartRepo.find({ where: { schoolId }, order: { academicYear: 'DESC', createdAt: 'DESC' } });
  }

  async updateEventParticipation(id: string, dto: UpdateEventParticipationDto, userId: string, roles: string[]): Promise<DcEventParticipation> {
    const record = await this.eventPartRepo.findOne({ where: { id } });
    if (!record) throw new NotFoundException('Event participation record not found');
    await this.validateSchoolAccess(record.schoolId, userId, roles);
    await this.assertCanEditExisting(true, userId, roles);
    // Strip schoolId — see updateAlumni (cross-tenant relocation guard).
    const { schoolId: _ignored, ...rest } = dto as CreateEventParticipationDto & { schoolId?: string };
    Object.assign(record, rest);
    record.totalAwarded = (record.maleAwarded || 0) + (record.femaleAwarded || 0) + (record.othersAwarded || 0);
    return this.eventPartRepo.save(record);
  }

  async deleteEventParticipation(id: string, userId: string, roles: string[]): Promise<void> {
    const record = await this.eventPartRepo.findOne({ where: { id } });
    if (!record) throw new NotFoundException('Event participation record not found');
    await this.validateSchoolAccess(record.schoolId, userId, roles);
    // Deleting submitted data is an edit of submitted data: without this, a
    // delete followed by a fresh submit bypassed "Edit Submitted Data".
    await this.assertCanEditExisting(true, userId, roles);
    await this.eventPartRepo.softRemove(record);
  }

  // ===================== Programme Overview (aggregated) =====================

  private static readonly MONTH_ORDER = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
  ];

  /**
   * Students' Information is captured once per school/year/grade/MONTH, so summing
   * the raw rows counts the same pupils again for every month reported. Collapse to
   * the latest reported month per school+grade — that snapshot is the enrolment.
   */
  private latestStudentSnapshot(records: DcStudentsInfo[]): DcStudentsInfo[] {
    const latest = new Map<string, DcStudentsInfo>();
    for (const rec of records) {
      const key = `${rec.schoolId}::${rec.grade}`;
      const current = latest.get(key);
      const order = DataCollectionService.MONTH_ORDER;
      if (!current || order.indexOf(rec.month) >= order.indexOf(current.month)) {
        latest.set(key, rec);
      }
    }
    return [...latest.values()];
  }

  /**
   * Distinct academic years that have any submitted data for the given schools,
   * newest first. `dc_activity_participation` / `dc_pedagogical_achievement`
   * keep their year in a `year` column instead of `academicYear`.
   */
  private yearSources(): { repo: Repository<any>; field: string }[] {
    return [
      { repo: this.basicInfoRepo, field: 'academicYear' },
      { repo: this.infraRepo, field: 'academicYear' },
      { repo: this.studentsRepo, field: 'academicYear' },
      { repo: this.teacherIndividualRepo, field: 'academicYear' },
      { repo: this.teachersDevRepo, field: 'academicYear' },
      { repo: this.feeStructureRepo, field: 'academicYear' },
      { repo: this.revBudgetTotalRepo, field: 'academicYear' },
      { repo: this.revActualTotalRepo, field: 'academicYear' },
      { repo: this.revBudgetMonthlyRepo, field: 'academicYear' },
      { repo: this.revActualMonthlyRepo, field: 'academicYear' },
      { repo: this.cocurricularRepo, field: 'academicYear' },
      { repo: this.studentsPerfRepo, field: 'academicYear' },
      { repo: this.studentPerfRepo, field: 'academicYear' },
      { repo: this.performanceRepo, field: 'academicYear' },
      { repo: this.revenueRepo, field: 'academicYear' },
      { repo: this.eventPartRepo, field: 'academicYear' },
      { repo: this.alumniRepo, field: 'academicYear' },
      { repo: this.activityPartRepo, field: 'year' },
      { repo: this.pedagAchievRepo, field: 'year' },
    ];
  }

  private async getAvailableAcademicYears(schoolIds: string[]): Promise<number[]> {
    if (schoolIds.length === 0) return [];

    const results = await Promise.all(
      this.yearSources().map(({ repo, field }) =>
        repo
          .createQueryBuilder('r')
          .select(`DISTINCT r.${field}`, 'year')
          .where('r.schoolId IN (:...ids)', { ids: schoolIds })
          .getRawMany<{ year: number | string | null }>(),
      ),
    );

    const years = new Set<number>();
    for (const rows of results) {
      for (const row of rows) {
        const y = Number(row.year);
        // 0 is the entity default for rows created before academicYear existed.
        if (Number.isFinite(y) && y > 0) years.add(y);
      }
    }
    return [...years].sort((a, b) => b - a);
  }

  /**
   * Distinct schools that submitted ANY form data per academic year. Used to
   * pick the programme overview's default year (the newest year with real
   * coverage, not merely the newest year some single school touched) and to
   * scope the overview to the schools that actually have data for a year.
   */
  private async getAcademicYearCoverage(schoolIds: string[]): Promise<Map<number, Set<string>>> {
    const coverage = new Map<number, Set<string>>();
    if (schoolIds.length === 0) return coverage;

    const results = await Promise.all(
      this.yearSources().map(({ repo, field }) =>
        repo
          .createQueryBuilder('r')
          // Aliases are mandatory: without them Postgres returns the raw
          // snake_case column names (academic_year), so row.year/schoolId
          // would be undefined and the coverage map would come back empty.
          // NOTE: .distinct(true) (not DISTINCT inside .select) — addSelect
          // prepends its column, which would place DISTINCT mid-select-list
          // and produce invalid SQL.
          .select(`r.${field}`, 'year')
          .addSelect('r.schoolId', 'schoolId')
          .distinct(true)
          .where('r.schoolId IN (:...ids)', { ids: schoolIds })
          .getRawMany<{ year: number | string | null; schoolId: string }>(),
      ),
    );

    for (const rows of results) {
      for (const row of rows) {
        // Defensive key lookup: an unquoted alias folds to lowercase in
        // Postgres, so the raw row may carry schoolid/school_id instead.
        const raw = row as Record<string, unknown>;
        const y = Number(raw.year ?? raw.academic_year);
        const schoolId = String(raw.schoolId ?? raw.schoolid ?? raw.school_id ?? '');
        // 0 is the entity default for rows created before academicYear existed.
        if (!Number.isFinite(y) || y <= 0 || !schoolId) continue;
        const schools = coverage.get(y) ?? new Set<string>();
        schools.add(schoolId);
        coverage.set(y, schools);
      }
    }
    return coverage;
  }

  async getProgrammeOverview(
    userId: string,
    roles: string[],
    category?: string,
    academicYear?: number,
  ) {
    const admin = this.isAdminRole(roles);
    const categoryWhere = category ? { schoolCategory: category } : {};

    let where: any;
    if (admin) {
      where = { ...categoryWhere };
    } else {
      const assignedIds = await this.getAssignedSchoolIds(userId);
      where = assignedIds.length
        ? [
            { createdById: userId, ...categoryWhere },
            { id: In(assignedIds), ...categoryWhere },
          ]
        : [{ createdById: userId, ...categoryWhere }];
    }

    const schools = await this.schoolRepo.find({ where });
    const schoolIds = schools.map((s) => s.id);

    if (schoolIds.length === 0) {
      return this.emptyOverview(schools, academicYear ?? null, []);
    }

    // Every dc_* table now stores one row per academic year, so without this
    // filter a school with two years of data would be counted twice.
    //
    // Default year = the CURRENT year. That is what users expect to see first;
    // if the current year has no submissions yet, fall back to the year with
    // the widest school coverage (newest wins ties) so the page is not all
    // zeros. Picking the absolute newest year instead zeroed whole categories
    // (a single 2027 test submission blanked BRAC Academy's 2025/2026 data).
    const yearCoverage = await this.getAcademicYearCoverage(schoolIds);
    const availableYears = [...yearCoverage.keys()].sort((a, b) => b - a);
    const currentYear = new Date().getFullYear();
    const year =
      academicYear ??
      (yearCoverage.has(currentYear)
        ? currentYear
        : availableYears.reduce<number | null>(
            (best, y) =>
              best === null || yearCoverage.get(y)!.size > yearCoverage.get(best)!.size
                ? y
                : best,
            null,
          ));

    const teacherQb = this.teacherIndividualRepo
      .createQueryBuilder('t')
      .select('t.school_id', 'schoolId')
      .addSelect('t.gender', 'gender')
      .addSelect('COUNT(*)', 'cnt')
      .where('t.school_id IN (:...ids)', { ids: schoolIds })
      .groupBy('t.school_id')
      .addGroupBy('t.gender');
    if (year != null) teacherQb.andWhere('t.academic_year = :year', { year });

    const studentWhere = {
      schoolId: In(schoolIds),
      ...(year != null ? { academicYear: year } : {}),
    };

    // Year-scoped student counts come from the enrollment history: for the
    // selected academic year, each (student, school) enrollment row counts
    // once — a mid-year transferee counts at BOTH schools they attended that
    // year, while the programme-wide TOTALS count DISTINCT students so nobody
    // is double-counted at that level. The all-time registry counts are only
    // a fallback when NO year was resolved at all; when a specific year was
    // selected that has no academic-year row, no enrollments can exist for it
    // and the counts must be zero — falling back to the registry there made a
    // year like 2027 display the previous year's (2026) student figures.
    const ayRows = year != null
      ? await this.academicYearRepo.find({ where: { name: String(year) } })
      : [];
    const enrollmentScoped = ayRows.length > 0;
    const studentScope: 'enrollment' | 'allTime' | 'empty' = enrollmentScoped
      ? 'enrollment'
      : year == null
        ? 'allTime'
        : 'empty';
    const ayIds = ayRows.map((a) => a.id);
    const schoolExpr = enrollmentScoped ? 'enr.school_id' : 'student.school_id';

    const studentCountQb = this.studentCountRepo.createQueryBuilder('student');
    if (enrollmentScoped) {
      studentCountQb
        .innerJoin(
          StudentEnrollment,
          'enr',
          'enr.student_id = student.id AND enr.academic_year_id IN (:...ayIds) AND enr.deleted_at IS NULL',
          { ayIds },
        )
        .where('enr.school_id IN (:...ids)', { ids: schoolIds });
    } else if (studentScope === 'allTime') {
      studentCountQb.where('student.school_id IN (:...ids)', { ids: schoolIds });
    } else {
      // Selected year has no academic-year row → it cannot have enrollments.
      studentCountQb.where('1 = 0');
    }
    studentCountQb
      .select(schoolExpr, 'schoolId')
      .addSelect('COUNT(*)', 'total')
      .addSelect("COUNT(CASE WHEN student.gender = 'male' THEN 1 END)", 'boys')
      .addSelect("COUNT(CASE WHEN student.gender = 'female' THEN 1 END)", 'girls')
      .addSelect('COUNT(CASE WHEN student.is_pwd = true THEN 1 END)', 'pwd')
      .addSelect('COUNT(CASE WHEN student.is_ethnic = true THEN 1 END)', 'ethnic')
      .groupBy(schoolExpr);

    const studentTotalsQb = this.studentCountRepo.createQueryBuilder('student');
    if (enrollmentScoped) {
      studentTotalsQb
        .innerJoin(
          StudentEnrollment,
          'enr',
          'enr.student_id = student.id AND enr.academic_year_id IN (:...ayIds) AND enr.deleted_at IS NULL',
          { ayIds },
        )
        .where('enr.school_id IN (:...ids)', { ids: schoolIds });
    } else if (studentScope === 'allTime') {
      studentTotalsQb.where('student.school_id IN (:...ids)', { ids: schoolIds });
    } else {
      // Selected year has no academic-year row → it cannot have enrollments.
      studentTotalsQb.where('1 = 0');
    }
    studentTotalsQb
      .select('COUNT(DISTINCT student.id)', 'total')
      .addSelect(
        "COUNT(DISTINCT CASE WHEN student.gender = 'male' THEN student.id END)",
        'boys',
      )
      .addSelect(
        "COUNT(DISTINCT CASE WHEN student.gender = 'female' THEN student.id END)",
        'girls',
      )
      .addSelect('COUNT(DISTINCT CASE WHEN student.is_pwd = true THEN student.id END)', 'pwd')
      .addSelect(
        'COUNT(DISTINCT CASE WHEN student.is_ethnic = true THEN student.id END)',
        'ethnic',
      );

    // Parallel aggregate queries
    const [
      teacherRows, studentRecords, studentCountRows, studentTotalsRow,
      teacherIndividuals, teachersDevRecords, activityRecords,
      pedagRecords, studentsPerfRecords, eventRecords,
      studentPerfBssRecords, performanceRecords,
    ] = await Promise.all([
      teacherQb.getRawMany(),
      this.studentsRepo.find({ where: studentWhere }),
      // ── Registered students (edu_students) joined to their enrollment
      // history: the system-wide source of truth for student totals, gender
      // splits, PWD and ethnic counts. ──
      studentCountQb.getRawMany<
        { schoolId: string; total: string; boys: string; girls: string; pwd: string; ethnic: string }
      >(),
      studentTotalsQb.getRawOne<
        { total: string; boys: string; girls: string; pwd: string; ethnic: string }
      >(),
      // ── School-ranking inputs (mirror the Overall Score / 3.00 in
      // school-information: Students', Teachers', Revenue Collection and
      // Pedagogical Performance status groups; Infrastructure & Head
      // Teachers' are informational only and excluded) ──
      this.teacherIndividualRepo.find({
        where: studentWhere,
        select: ['schoolId', 'trainingReceived', 'assessmentScore'],
      }),
      this.teachersDevRepo.find({
        where: studentWhere,
        select: ['schoolId', 'teacherDropoutRate'],
      }),
      // Activity participation + pedagogical achievements use a `year` column.
      this.activityPartRepo.find({
        where: year != null
          ? { schoolId: In(schoolIds), year }
          : { schoolId: In(schoolIds) },
        select: ['schoolId', 'item', 'year', 'participationRate'],
      }),
      this.pedagAchievRepo.find({
        where: year != null
          ? { schoolId: In(schoolIds), year }
          : { schoolId: In(schoolIds) },
      }),
      this.studentsPerfRepo.find({
        where: studentWhere,
        select: ['schoolId', 'examName', 'gradeAPlus', 'gradeA', 'numberOfStudents'],
      }),
      this.eventPartRepo.find({
        where: studentWhere,
        select: ['schoolId'],
      }),
      // ── SSC results (BRAC Secondary): BSS-1 subject-wise rows (grade=SSC)
      // for the dynamic SSC pass / A+ rates in the Programme Overview ──
      this.studentPerfRepo.find({
        where: {
          schoolId: In(schoolIds),
          ...(year != null ? { academicYear: year } : {}),
        },
      }),
      // Board Exam Pass Rate (%) — direct Performance-form field, fallback
      // source for the SSC pass rate when no BSS-1 SSC data was submitted
      this.performanceRepo.find({
        where: schoolIds.map((id) =>
          year != null ? { schoolId: id, academicYear: year } : { schoolId: id },
        ),
        select: ['schoolId', 'boardExamPassRate'],
      }),
    ]);

    // Aggregate teacher counts
    const teacherMap: Record<string, { male: number; female: number }> = {};
    for (const row of teacherRows) {
      if (!teacherMap[row.schoolId]) teacherMap[row.schoolId] = { male: 0, female: 0 };
      const g = (row.gender ?? '').toLowerCase();
      if (g === 'male') teacherMap[row.schoolId].male += parseInt(row.cnt, 10);
      else if (g === 'female') teacherMap[row.schoolId].female += parseInt(row.cnt, 10);
    }

    // Student totals + gender split + PWD + ethnic all come from the
    // registered students (edu_students) — the system-wide source of truth.
    const studentMap: Record<string, { boys: number; girls: number; total: number; pwd: number; ethnic: number }> = {};
    for (const row of studentCountRows) {
      studentMap[row.schoolId] = {
        boys: Number(row.boys),
        girls: Number(row.girls),
        total: Number(row.total),
        pwd: Number(row.pwd),
        ethnic: Number(row.ethnic),
      };
    }

    // ── School-ranking aggregates (grouped per school) ──
    const attendVals: Record<string, number[]> = {};
    const dropoutVals: Record<string, number[]> = {};
    for (const rec of studentRecords) {
      if (rec.attendanceRate != null) (attendVals[rec.schoolId] ??= []).push(Number(rec.attendanceRate));
      if (rec.dropoutRate != null) (dropoutVals[rec.schoolId] ??= []).push(Number(rec.dropoutRate));
    }
    const teacherStats: Record<string, { total: number; basic: number; subject: number; aGrade: number }> = {};
    for (const t of teacherIndividuals) {
      const e = (teacherStats[t.schoolId] ??= { total: 0, basic: 0, subject: 0, aGrade: 0 });
      e.total++;
      const tr = (t.trainingReceived || '').toLowerCase();
      if (tr.includes('basic')) e.basic++;
      if (tr.includes('subject')) e.subject++;
      if (Number(t.assessmentScore) >= 80) e.aGrade++;
    }
    const tDropVals: Record<string, number[]> = {};
    for (const d of teachersDevRecords) {
      if (d.teacherDropoutRate != null) (tDropVals[d.schoolId] ??= []).push(Number(d.teacherDropoutRate));
    }
    const libVals: Record<string, number[]> = {};
    const labVals: Record<string, number[]> = {};
    const cornerHas: Record<string, boolean> = {};
    const clubHas: Record<string, boolean> = {};
    for (const a of activityRecords) {
      const item = String(a.item || '').toLowerCase();
      if (item.includes('library') && a.participationRate != null) (libVals[a.schoolId] ??= []).push(Number(a.participationRate));
      if (item.includes('lab') && a.participationRate != null) (labVals[a.schoolId] ??= []).push(Number(a.participationRate));
      if (item.includes('corner')) cornerHas[a.schoolId] = true;
      if (item.includes('club')) clubHas[a.schoolId] = true;
    }
    // Latest pedagogical-achievement record per school (highest `year` wins).
    const pedagMap: Record<string, DcPedagogicalAchievement> = {};
    for (const p of pedagRecords) {
      const cur = pedagMap[p.schoolId];
      if (!cur || p.year > cur.year) pedagMap[p.schoolId] = p;
    }
    const perfBySchool: Record<string, DcStudentsPerformance[]> = {};
    for (const r of studentsPerfRecords) (perfBySchool[r.schoolId] ??= []).push(r);
    const eventHas: Record<string, boolean> = {};
    for (const e of eventRecords) eventHas[e.schoolId] = true;

    // Build per-school rows
    // ── Auto-calculated revenue from the fee-collection module (billed vs
    // collected per actual student). Finance figures come ONLY from the new
    // finance modules — no fallback to the old reported revenue forms. ──
    const feeRevenue = await this.buildFeeRevenue(schoolIds, year);

    // ── SSC results per school (BRAC Secondary) — dynamic source for the
    // "Pass rate in SSC exam" and "% of students obtained A+ in SSC exam"
    // metrics of the Programme Overview category breakdown. These metrics are
    // scoped to BRAC Secondary schools ONLY. Primary source for both: the
    // Pedagogical Achievements form (students awarded / A+ ÷ students
    // participated in the SSC level). Fallbacks: the BSS-1 form ("Grade 6–10
    // & SSC — Subject-wise Results", rows hold A+…F counts per subject) and
    // then the Performance form's "Board Exam Pass Rate (%)". When both
    // evaluation periods were filled, the Annual one wins (single exam year).
    // ──
    const secondarySchoolIds = new Set(
      schools.filter((s) => s.schoolCategory === 'brac_secondary').map((s) => s.id),
    );
    const pedagSscBySchool = new Map<string, { participated: number; awarded: number; aPlus: number }>();
    for (const [schoolId, p] of Object.entries(pedagMap)) {
      if (!secondarySchoolIds.has(schoolId)) continue;
      const participated = Number(p.sscParticipated) || 0;
      const awarded = Number(p.sscScholarship) || 0;
      const aPlus = Number(p.sscAPlus) || 0;
      if (participated > 0) pedagSscBySchool.set(schoolId, { participated, awarded, aPlus });
    }
    const boardExamRateBySchool = new Map<string, number>();
    for (const p of performanceRecords) {
      const rate = Number(p.boardExamPassRate);
      if (rate > 0) boardExamRateBySchool.set(p.schoolId, rate);
    }
    const sscBySchool = new Map<string, { pass: number; aPlus: number; total: number }>();
    {
      const bySchool = new Map<string, DcStudentPerformance[]>();
      for (const rec of studentPerfBssRecords) {
        if (rec.formKey !== 'bss-1' || rec.grade !== 'SSC') continue;
        const list = bySchool.get(rec.schoolId) ?? [];
        list.push(rec);
        bySchool.set(rec.schoolId, list);
      }
      for (const [schoolId, recs] of bySchool) {
        if (!secondarySchoolIds.has(schoolId)) continue;
        // Prefer the Annual assessment when both periods were submitted
        const chosen = recs.some((r) => r.evaluationPeriod === 'Annual')
          ? recs.filter((r) => r.evaluationPeriod === 'Annual')
          : recs;
        let aPlus = 0;
        let fail = 0;
        let total = 0;
        for (const rec of chosen) {
          for (const row of rec.rows ?? []) {
            let rowTotal = 0;
            let rowAPlus = 0;
            let rowFail = 0;
            for (const [label, count] of Object.entries(row.values ?? {})) {
              const n = Number(count) || 0;
              rowTotal += n;
              if (label === 'A+') rowAPlus = n;
              else if (label === 'F') rowFail = n;
            }
            aPlus += rowAPlus;
            fail += rowFail;
            total += rowTotal;
          }
        }
        if (total > 0) sscBySchool.set(schoolId, { pass: total - fail, aPlus, total });
      }
    }
    const sscRate = (s: { pass: number; aPlus: number; total: number } | undefined, metric: 'pass' | 'aPlus') =>
      s && s.total > 0 ? ((metric === 'pass' ? s.pass : s.aPlus) / s.total) * 100 : null;

    // AOP plan figures per school — the pure plan baseline:
    // AOP target students × category fee structure (no discounts, no link to
    // the enrolled student list). Supplies the planned revenue baseline and
    // the yearly student target (Σ AOP target students per class).
    const aopSummary = await this.financeReportsService.aopPlannedSummary(schoolIds, year);

    // Schools in scope for the selected year: any school with year-scoped data
    // — dc form submissions, enrollments, generated fee snapshots or an AOP
    // plan. Without this filter "Total Schools" (and the ranking list) counted
    // every school in the system for every year, so e.g. 2027 — with nothing
    // submitted — still displayed all schools. When no year was resolved at
    // all (no data anywhere) the full school list is kept.
    let activeSchoolIds: Set<string> | null = null;
    if (year != null) {
      activeSchoolIds = new Set(yearCoverage.get(year) ?? []);
      if (enrollmentScoped) {
        for (const row of studentCountRows) {
          if (Number(row.total) > 0) activeSchoolIds.add(row.schoolId);
        }
      }
      for (const schoolId of feeRevenue.keys()) activeSchoolIds.add(schoolId);
      for (const schoolId of aopSummary.keys()) activeSchoolIds.add(schoolId);
    }

    const schoolRows = schools
      .filter((school) => !activeSchoolIds || activeSchoolIds.has(school.id))
      .map((school) => {
      const t = teacherMap[school.id] ?? { male: 0, female: 0 };
      const s = studentMap[school.id] ?? { boys: 0, girls: 0, total: 0, pwd: 0, ethnic: 0 };
      const feeRev = feeRevenue.get(school.id) ?? null;
      const aop = aopSummary.get(school.id) ?? null;
      const aopPlanned = aop?.planned ?? 0;
      const aopStudents = aop?.targetStudents ?? 0;

      // Finance figures come ONLY from the new finance modules: the planned
      // baseline from the AOP targets (target students × fee structure, no
      // discounts) or the generated fee plan; billed/collected from the
      // fee-collection module. No fallback to the old reported revenue
      // forms — a school with no fee data simply shows no finance data.
      const budgetRevenueTarget =
        aopPlanned > 0 ? aopPlanned : (feeRev?.planned ?? 0);
      const actualRevenueTarget = feeRev?.planned ?? 0;
      const actualRevenueAchievement = feeRev?.collected ?? 0;

      // Overall score out of 3.00 — same rules as the school-information page
      const overallScore = this.computeSchoolOverallScore({
        studentTotal: s.total,
        // enrolment is graded against the plan's student count (AOP only)
        studentTarget: aopStudents > 0 ? aopStudents : null,
        attendance: this.avgOrNull(attendVals[school.id]),
        dropout: this.avgOrNull(dropoutVals[school.id]),
        teacherCount: teacherStats[school.id]?.total ?? 0,
        basicTrained: teacherStats[school.id]?.basic ?? null,
        subjectTrained: teacherStats[school.id]?.subject ?? null,
        aGradeTeachers: teacherStats[school.id]?.aGrade ?? null,
        teacherDropout: this.avgOrNull(tDropVals[school.id]),
        plannedTarget: budgetRevenueTarget,
        actualTarget: actualRevenueTarget,
        collected: actualRevenueAchievement,
        libraryPct: this.avgOrNull(libVals[school.id]),
        labPct: this.avgOrNull(labVals[school.id]),
        hasCorner: !!cornerHas[school.id],
        hasClub: !!clubHas[school.id],
        scholarshipCount: pedagMap[school.id]
          ? Number(pedagMap[school.id].kgScholarship) +
            Number(pedagMap[school.id].primaryScholarship) +
            Number(pedagMap[school.id].jrScholarship) +
            Number(pedagMap[school.id].sscScholarship) +
            Number(pedagMap[school.id].othersScholarship) +
            Number(pedagMap[school.id].talentGrantAwarded)
          : null,
        performance: perfBySchool[school.id] ?? [],
        hasEvents: !!eventHas[school.id],
      });

      // The yearly student target is the plan's student count — AOP targets only.
      const yearlyStudentTarget = aopStudents;

      // Dynamic SSC metrics (BRAC Secondary schools only): Pedagogical
      // Achievements (awarded ÷ participated, A+ ÷ participated) first, then
      // BSS-1 subject-wise results and the Board Exam Pass Rate field as
      // fallbacks. Null for every other school category.
      const isSecondarySchool = school.schoolCategory === 'brac_secondary';
      const schoolSsc = sscBySchool.get(school.id);
      const pedagSsc = pedagSscBySchool.get(school.id);
      // Legacy rows may carry awarded > participated — cap at 100%.
      const sscPassRate = isSecondarySchool
        ? pedagSsc != null
          ? Math.min(100, (pedagSsc.awarded / pedagSsc.participated) * 100)
          : sscRate(schoolSsc, 'pass') ?? boardExamRateBySchool.get(school.id) ?? null
        : null;
      const sscAPlusRate = isSecondarySchool
        ? pedagSsc != null
          ? Math.min(100, (pedagSsc.aPlus / pedagSsc.participated) * 100)
          : sscRate(schoolSsc, 'aPlus')
        : null;

      return {
        id: school.id,
        name: school.name,
        code: school.code,
        category: school.schoolCategory ?? 'Unknown',
        district: school.district,
        division: school.division,
        upazila: school.upazila,
        establishedYear: school.establishedYear ?? null,
        governmentApproval: school.governmentApproval ?? null,
        teachers: { male: t.male, female: t.female, total: t.male + t.female },
        students: s,
        yearlyStudentTarget,
        budgetRevenueTarget,
        /** AOP plan figure (target students × fee structure) when set, 0 when absent */
        aopPlannedRevenue: aopPlanned,
        /** Collected per the fee-collection module (billed vs paid) */
        budgetRevenueAchievement: feeRev?.collected ?? 0,
        actualRevenueTarget,
        actualRevenueAchievement,
        /** Auto-calculated from fee collection when the school has generated fees. */
        feeCollection: feeRev,
        /** SSC exam results (BRAC Secondary) — null when nothing was submitted */
        sscPassRate,
        sscAPlusRate,
        overallScore,
        overallGrade:
          overallScore == null ? null : overallScore >= 2.5 ? 'A' : overallScore >= 1.5 ? 'B' : 'C',
      };
    });

    // Rank highest score first; schools without any data sink to the bottom.
    schoolRows.sort((x, y) => {
      if (x.overallScore == null && y.overallScore == null) return 0;
      if (x.overallScore == null) return 1;
      if (y.overallScore == null) return -1;
      return y.overallScore - x.overallScore;
    });

    // Programme totals
    // Programme totals
    const totals = schoolRows.reduce(
      (acc, r) => {
        acc.totalSchools++;
        acc.totalTeachersMale += r.teachers.male;
        acc.totalTeachersFemale += r.teachers.female;
        acc.totalTeachers += r.teachers.total;
        acc.totalStudentsBoys += r.students.boys;
        acc.totalStudentsGirls += r.students.girls;
        acc.totalStudents += r.students.total;
        acc.totalPWD += r.students.pwd;
        acc.totalEthnic += r.students.ethnic;
        acc.yearlyStudentTarget += r.yearlyStudentTarget;
        acc.budgetRevenueTarget += r.budgetRevenueTarget;
        acc.budgetRevenueAchievement += r.budgetRevenueAchievement;
        acc.actualRevenueTarget += r.actualRevenueTarget;
        acc.actualRevenueAchievement += r.actualRevenueAchievement;
        return acc;
      },
      {
        totalSchools: 0, totalTeachersMale: 0, totalTeachersFemale: 0, totalTeachers: 0,
        totalStudentsBoys: 0, totalStudentsGirls: 0, totalStudents: 0, totalPWD: 0, totalEthnic: 0,
        yearlyStudentTarget: 0, budgetRevenueTarget: 0, budgetRevenueAchievement: 0,
        actualRevenueTarget: 0, actualRevenueAchievement: 0,
        sscPassRate: null as number | null, sscAPlusRate: null as number | null,
      },
    );

    // Programme-wide student totals count DISTINCT students for the year —
    // a mid-year transferee appears in two schools' rows but must be counted
    // once at programme level. (All-time fallback scope: the per-school rows
    // already count each student once, so the reduce result stands.)
    if (enrollmentScoped && studentTotalsRow) {
      totals.totalStudents = Number(studentTotalsRow.total);
      totals.totalStudentsBoys = Number(studentTotalsRow.boys);
      totals.totalStudentsGirls = Number(studentTotalsRow.girls);
      totals.totalPWD = Number(studentTotalsRow.pwd);
      totals.totalEthnic = Number(studentTotalsRow.ethnic);
    }

    // Category breakdown
    const categories: Record<string, typeof totals> = {};
    for (const r of schoolRows) {
      const cat = r.category;
      if (!categories[cat]) {
        categories[cat] = { ...totals };
        Object.keys(categories[cat]).forEach((k) => (categories[cat][k as keyof typeof totals] = 0));
      }
      categories[cat].totalSchools++;
      categories[cat].totalTeachersMale += r.teachers.male;
      categories[cat].totalTeachersFemale += r.teachers.female;
      categories[cat].totalTeachers += r.teachers.total;
      categories[cat].totalStudentsBoys += r.students.boys;
      categories[cat].totalStudentsGirls += r.students.girls;
      categories[cat].totalStudents += r.students.total;
      categories[cat].totalPWD += r.students.pwd;
      categories[cat].totalEthnic += r.students.ethnic;
      categories[cat].yearlyStudentTarget += r.yearlyStudentTarget;
      categories[cat].budgetRevenueTarget += r.budgetRevenueTarget;
      categories[cat].budgetRevenueAchievement += r.budgetRevenueAchievement;
      categories[cat].actualRevenueTarget += r.actualRevenueTarget;
      categories[cat].actualRevenueAchievement += r.actualRevenueAchievement;
    }

    // ── SSC metrics for the BRAC Secondary category table ──
    // Primary source: the Pedagogical Achievements form (Σ awarded ÷ Σ
    // participated and Σ A+ ÷ Σ participated in SSC across schools of the
    // category). Fallbacks: the subject-weighted BSS-1 SSC results, and for
    // the pass rate the mean of the Board Exam Pass Rate fields.
    const sscCatAgg = { pass: 0, aPlus: 0, total: 0 };
    const pedagCatAgg = { awarded: 0, participated: 0, aPlus: 0 };
    const boardRates: number[] = [];
    for (const r of schoolRows) {
      if (r.category !== 'brac_secondary') continue;
      const ped = pedagSscBySchool.get(r.id);
      if (ped) {
        pedagCatAgg.awarded += ped.awarded;
        pedagCatAgg.participated += ped.participated;
        pedagCatAgg.aPlus += ped.aPlus;
      }
      const s = sscBySchool.get(r.id);
      if (s) {
        sscCatAgg.pass += s.pass;
        sscCatAgg.aPlus += s.aPlus;
        sscCatAgg.total += s.total;
      }
      const boardRate = boardExamRateBySchool.get(r.id);
      if (boardRate != null) boardRates.push(boardRate);
    }
    const sscPassRate =
      pedagCatAgg.participated > 0
        ? (pedagCatAgg.awarded / pedagCatAgg.participated) * 100
        : sscCatAgg.total > 0
          ? (sscCatAgg.pass / sscCatAgg.total) * 100
          : boardRates.length > 0
            ? boardRates.reduce((a, b) => a + b, 0) / boardRates.length
            : null;
    const sscAPlusRate =
      pedagCatAgg.participated > 0
        ? (pedagCatAgg.aPlus / pedagCatAgg.participated) * 100
        : sscCatAgg.total > 0
          ? (sscCatAgg.aPlus / sscCatAgg.total) * 100
          : null;
    totals.sscPassRate = sscPassRate;
    totals.sscAPlusRate = sscAPlusRate;
    if (categories['brac_secondary']) {
      categories['brac_secondary'].sscPassRate = sscPassRate;
      categories['brac_secondary'].sscAPlusRate = sscAPlusRate;
    }

    return { totals, categories, schools: schoolRows, academicYear: year, availableYears };
  }

  /** Simple mean of a list of numbers; null when the list is empty. */
  private avgOrNull(vals?: number[]): number | null {
    if (!vals || vals.length === 0) return null;
    return vals.reduce((a, b) => a + b, 0) / vals.length;
  }

  /**
   * Auto-calculated revenue figures per school from the fee-collection module
   * (edu_student_fees snapshots — one row per student per month):
   *   Planned  = Σ payable amounts (fees generated for the actual students)
   *   Collected = Σ paid amounts (real payments, head allocations included)
   *   Outstanding dues / % of collection / deficit are derived from those two.
   * Schools without generated fees get no entry — the overview then shows no
   * finance figures for them (no fallback to the old reported revenue forms).
   */
  private async buildFeeRevenue(
    schoolIds: string[],
    academicYear: number | null,
  ): Promise<Map<string, { planned: number; collected: number; outstanding: number; collectionPct: number | null; deficit: number }>> {
    const result = new Map<string, { planned: number; collected: number; outstanding: number; collectionPct: number | null; deficit: number }>();
    if (academicYear == null || schoolIds.length === 0) return result;

    const ay = await this.academicYearRepo.findOne({ where: { name: String(academicYear) } });
    if (!ay) return result;

    const fees = await this.studentFeeRepo.find({
      where: { schoolId: In(schoolIds), academicYearId: ay.id, deletedAt: IsNull() },
      select: ['schoolId', 'payableAmount', 'paidAmount', 'status'],
    });

    const bySchool = new Map<string, { planned: number; collected: number }>();
    for (const f of fees) {
      if (f.status === StudentFeeStatus.CANCELLED) continue;
      const row = bySchool.get(f.schoolId) ?? { planned: 0, collected: 0 };
      row.planned += parseFloat(f.payableAmount);
      row.collected += parseFloat(f.paidAmount);
      bySchool.set(f.schoolId, row);
    }

    for (const [schoolId, row] of bySchool) {
      const planned = Math.round(row.planned * 100) / 100;
      const collected = Math.round(row.collected * 100) / 100;
      const outstanding = Math.max(planned - collected, 0);
      result.set(schoolId, {
        planned,
        collected,
        outstanding,
        collectionPct: planned > 0 ? Math.round(Math.min(100, (collected / planned) * 100) * 100) / 100 : null,
        deficit: Math.round((collected - planned) * 100) / 100,
      });
    }
    return result;
  }

  /**
   * Overall school score out of 3.00 — server-side mirror of the Status Groups
   * computed in the school-information page (section 8.3/8.4 of the rating doc):
   *   A / Green = 3 • B / Yellow = 2 • C / Red = 1  (percent: ≥80 / 70–79 / <70)
   * The four graded groups (Students', Teachers', Revenue Collection,
   * Pedagogical Performance) each contribute their indicator-point average;
   * the overall score is the mean of those group averages. Infrastructure &
   * Head Teachers' status are informational only and excluded, matching the
* rating document. Complementary rows (retention, dues) are excluded to
    * avoid double-counting. Missing data never inflates a grade: indicators
    * without submitted data contribute 0 points but stay in their group's
    * denominator, and groups without any submitted form contribute 0 while
    * still counting in the overall score (always ÷ 4). Returns null only
    * when no group has gradable data at all.
    */
  private computeSchoolOverallScore(i: {
    studentTotal: number;
    studentTarget: number | null;
    attendance: number | null;
    dropout: number | null;
    teacherCount: number;
    basicTrained: number | null;
    subjectTrained: number | null;
    aGradeTeachers: number | null;
    teacherDropout: number | null;
    plannedTarget: number;
    actualTarget: number;
    collected: number;
    libraryPct: number | null;
    labPct: number | null;
    hasCorner: boolean;
    hasClub: boolean;
    scholarshipCount: number | null;
    performance: DcStudentsPerformance[];
    hasEvents: boolean;
  }): number | null {
    const cap100 = (v: number | null) => (v == null ? null : Math.min(100, Math.max(0, v)));
    const pctPoint = (p: number | null): number | null => (p == null ? null : p >= 80 ? 3 : p >= 70 ? 2 : 1);
    const groupAvg = (pts: (number | null)[]): number | null => {
      // Missing indicators contribute 0 points but stay in the denominator —
      // same "no data ≠ skip" rule as the section-level average, so a
      // partially-filled form cannot inflate its group grade.
      if (pts.length === 0) return null;
      return pts.reduce<number>((a, b) => a + (b ?? 0), 0) / pts.length;
    };
    // Students' · Teachers' · Revenue Collection · Pedagogical Performance
    const GROUP_COUNT = 4;

    // ── Students' Status ──
    const enrollPct = i.studentTarget != null && i.studentTarget > 0
      ? cap100((i.studentTotal / i.studentTarget) * 100)
      : null;
    const retention = i.dropout == null ? null : 100 - i.dropout; // dropout graded on retention
    const studentsAvg = groupAvg([pctPoint(enrollPct), pctPoint(retention), pctPoint(cap100(i.attendance))]);

    // ── Teachers' Status ──
    const pctOf = (count: number | null): number | null =>
      i.teacherCount > 0 && count != null ? (count / i.teacherCount) * 100 : null;
    const teacherRetention = i.teacherDropout == null ? null : 100 - i.teacherDropout;
    const teachersAvg = groupAvg([
      pctPoint(cap100(teacherRetention)),
      pctPoint(cap100(pctOf(i.basicTrained))),
      pctPoint(cap100(pctOf(i.subjectTrained))),
      pctPoint(cap100(pctOf(i.aGradeTeachers))),
    ]);

    // ── Revenue Collection Status (dues row excluded — complement of collected) ──
    const collectedPct = i.actualTarget > 0 ? cap100((i.collected / i.actualTarget) * 100) : null;
    const vsPlanPct = i.plannedTarget > 0 ? cap100((i.collected / i.plannedTarget) * 100) : null;
    const revenueAvg = groupAvg([pctPoint(collectedPct), pctPoint(vsPlanPct)]);

    // ── Pedagogical Performance Status ──
    const latestPedag = i.performance.some((r) => (r.examName || '') === 'Annual')
      ? i.performance.filter((r) => (r.examName || '') === 'Annual')
      : i.performance;
    const perfTotal = latestPedag.reduce((s, r) => s + (r.numberOfStudents || 0), 0);
    const perfTop = latestPedag.reduce((s, r) => s + (r.gradeAPlus || 0) + (r.gradeA || 0), 0);
    const sscTopPct = perfTotal > 0 ? cap100((perfTop / perfTotal) * 100) : null;
    const scholarPct = i.scholarshipCount != null && i.studentTotal > 0
      ? cap100((i.scholarshipCount / i.studentTotal) * 100)
      : null;
    const pedagAvg = groupAvg([
      pctPoint(cap100(i.libraryPct)),
      pctPoint(cap100(i.labPct)),
      i.hasCorner ? 3 : null,
      i.hasClub ? 3 : null,
      pctPoint(scholarPct),
      pctPoint(sscTopPct),
      i.hasEvents ? 3 : null,
    ]);

    const groups = [studentsAvg, teachersAvg, revenueAvg, pedagAvg].filter(
      (g): g is number => g != null,
    );
    // Equal 25% weight per graded section — ALWAYS divide by the full four
    // sections. A section with no submitted data contributes 0 points but
    // stays in the denominator, otherwise a school that filled only one or
    // two forms would score an inflated average (e.g. one perfect section
    // would grade 3.00/3.00 = A). Null only when nothing is gradable at all.
    return groups.length ? groups.reduce((a, b) => a + b, 0) / GROUP_COUNT : null;
  }

  private emptyOverview(
    schools: DcSchool[],
    academicYear: number | null = null,
    availableYears: number[] = [],
  ) {
    return {
      totals: {
        totalSchools: 0, totalTeachersMale: 0, totalTeachersFemale: 0, totalTeachers: 0,
        totalStudentsBoys: 0, totalStudentsGirls: 0, totalStudents: 0, totalPWD: 0, totalEthnic: 0,
        yearlyStudentTarget: 0, budgetRevenueTarget: 0, budgetRevenueAchievement: 0,
        actualRevenueTarget: 0, actualRevenueAchievement: 0,
        sscPassRate: null, sscAPlusRate: null,
      },
      categories: {},
      schools: [],
      academicYear,
      availableYears,
    };
  }

  // ===================== School Profile Overview =====================

  async getSchoolProfile(
    schoolId: string,
    userId: string,
    roles: string[],
    academicYear?: number,
  ) {
    const school = await this.validateSchoolAccess(schoolId, userId, roles);

    // Scope every category to a single academic year, otherwise the aggregated
    // status-breakdown tables would sum multiple years' rows together.
    const availableYears = await this.getAvailableAcademicYears([schoolId]);
    const year = academicYear ?? availableYears[0] ?? null;
    const yearWhere: { academicYear?: number } = year != null ? { academicYear: year } : {};
    // Activity participation + pedagogical achievements use a `year` column.
    const legacyYearWhere: { year?: number } = year != null ? { year } : {};

    const [
      infrastructure,
      students,
      teachers,
      teachersDevelopment,
      feeStructures,
      revenueBudgetTotal,
      revenueActualTotal,
      pedagogicalAchievements,
      performance,
      cocurricular,
      studentsPerformance,
      activityParticipation,
      eventParticipation,
      alumni,
    ] = await Promise.all([
      this.infraRepo.findOne({ where: { schoolId, ...yearWhere }, order: { academicYear: 'DESC' } }),
      this.studentsRepo.find({ where: { schoolId, ...yearWhere } }),
      this.teacherIndividualRepo.find({ where: { schoolId, ...yearWhere }, order: { name: 'ASC' } }),
      this.teachersDevRepo.find({ where: { schoolId, ...yearWhere } }),
      this.feeStructureRepo.find({ where: { schoolId, ...yearWhere } }),
      this.revBudgetTotalRepo.findOne({ where: { schoolId, ...yearWhere }, order: { academicYear: 'DESC' } }),
      this.revActualTotalRepo.findOne({ where: { schoolId, ...yearWhere }, order: { academicYear: 'DESC' } }),
      this.pedagAchievRepo.find({ where: { schoolId, ...legacyYearWhere }, order: { year: 'DESC' } }),
      this.performanceRepo.findOne({ where: { schoolId, ...yearWhere }, order: { academicYear: 'DESC' } }),
      this.cocurricularRepo.find({ where: { schoolId, ...yearWhere } }),
      this.studentsPerfRepo.find({ where: { schoolId, ...yearWhere } }),
      this.activityPartRepo.find({ where: { schoolId, ...legacyYearWhere } }),
      this.eventPartRepo.find({ where: { schoolId, ...yearWhere } }),
      this.alumniRepo.find({ where: { schoolId, ...yearWhere }, order: { graduationYear: 'DESC' } }),
    ]);

    // ── Aggregate students by grade (latest month snapshot per grade) ──
    const studentsByGrade = this.latestStudentSnapshot(students);
    // ── Student totals from the registered student list (edu_students) — the
    // system-wide source of truth for student counts, gender splits, PWD and
    // ethnic counts. Year-scoped: when the profile is viewed for an academic
    // year, counts come from that year's enrollment records. The all-time
    // registry count is only the fallback when NO year was resolved at all —
    // for a selected year with no academic-year row no enrollments can exist,
    // so the totals are zero (falling back to the registry made e.g. 2027
    // display the previous year's figures). ──
    const profileAyRow =
      year != null
        ? await this.academicYearRepo.findOne({ where: { name: String(year) } })
        : null;
    let studentTotals: { boys: number; girls: number; pwd: number; ethnic: number; total: number };
    if (profileAyRow) {
      const enrRow = await this.studentCountRepo
        .createQueryBuilder('student')
        .innerJoin(
          StudentEnrollment,
          'enr',
          'enr.student_id = student.id AND enr.academic_year_id = :ayId AND enr.deleted_at IS NULL AND enr.school_id = :enrSchoolId',
          { ayId: profileAyRow.id, enrSchoolId: schoolId },
        )
        .select('COUNT(*)', 'total')
        .addSelect("COUNT(CASE WHEN student.gender = 'male' THEN 1 END)", 'boys')
        .addSelect("COUNT(CASE WHEN student.gender = 'female' THEN 1 END)", 'girls')
        .addSelect('COUNT(CASE WHEN student.is_pwd = true THEN 1 END)', 'pwd')
        .addSelect('COUNT(CASE WHEN student.is_ethnic = true THEN 1 END)', 'ethnic')
        .getRawOne<{ total: string; boys: string; girls: string; pwd: string; ethnic: string }>();
      studentTotals = {
        boys: Number(enrRow?.boys ?? 0),
        girls: Number(enrRow?.girls ?? 0),
        pwd: Number(enrRow?.pwd ?? 0),
        ethnic: Number(enrRow?.ethnic ?? 0),
        total: Number(enrRow?.total ?? 0),
      };
    } else if (year == null) {
      const [registeredGenderRows, registeredPwdCount, registeredEthnicCount] = await Promise.all([
        this.studentCountRepo
          .createQueryBuilder('student')
          .select('student.gender', 'gender')
          .addSelect('COUNT(*)', 'cnt')
          .where('student.school_id = :schoolId', { schoolId })
          .groupBy('student.gender')
          .getRawMany<{ gender: string | null; cnt: string }>(),
        this.studentCountRepo.count({ where: { schoolId, isPwd: true } }),
        this.studentCountRepo.count({ where: { schoolId, isEthnic: true } }),
      ]);
      studentTotals = {
        boys: 0,
        girls: 0,
        pwd: registeredPwdCount,
        ethnic: registeredEthnicCount,
        total: 0,
      };
      for (const row of registeredGenderRows) {
        const cnt = parseInt(row.cnt, 10);
        studentTotals.total += cnt;
        if (row.gender === 'male') studentTotals.boys += cnt;
        else if (row.gender === 'female') studentTotals.girls += cnt;
      }
    } else {
      // Selected year has no academic-year row → no enrollments can exist for
      // it; show zeros instead of the all-time registry counts.
      studentTotals = { boys: 0, girls: 0, pwd: 0, ethnic: 0, total: 0 };
    }

    // ── Teacher gender split ──
    const teacherTotals = teachers.reduce(
      (acc, t) => ({
        male: acc.male + (t.gender === 'Male' ? 1 : 0),
        female: acc.female + (t.gender === 'Female' ? 1 : 0),
        total: acc.total + 1,
      }),
      { male: 0, female: 0, total: 0 },
    );

    // Month-name column can't be ordered in SQL. Sort oldest → newest so the
    // status tables can read the most recent assessment off the end.
    teachersDevelopment.sort((a, b) => {
      const yDiff = Number(a.academicYear ?? 0) - Number(b.academicYear ?? 0);
      if (yDiff !== 0) return yDiff;
      const order = DataCollectionService.MONTH_ORDER;
      return order.indexOf(a.month) - order.indexOf(b.month);
    });

    // Count of the 6 categories that have at least one record (used for the
    // placeholder grade / completeness indicator until a real rating exists).
    const categoriesWithData = [
      !!infrastructure,
      studentsByGrade.length > 0,
      teachers.length > 0,
      feeStructures.length > 0 || !!revenueBudgetTotal || !!revenueActualTotal,
      pedagogicalAchievements.length > 0 || !!performance,
      alumni.length > 0,
    ].filter(Boolean).length;

    // ── Auto-calculated revenue from the fee-collection module (same year) ──
    // Billed (payable) vs collected (paid) per generated student-fee snapshots.
    let feeCollection: {
      planned: number;
      collected: number;
      outstanding: number;
      collectionPct: number | null;
      deficit: number;
    } | null = null;
    if (year != null) {
      const ay = await this.academicYearRepo.findOne({ where: { name: String(year) } });
      if (ay) {
        const feeRows = await this.studentFeeRepo.find({
          where: { schoolId, academicYearId: ay.id, deletedAt: IsNull() },
          select: ['payableAmount', 'paidAmount', 'status'],
        });
        const active = feeRows.filter((f) => f.status !== StudentFeeStatus.CANCELLED);
        if (active.length > 0) {
          const planned = active.reduce((s, f) => s + parseFloat(f.payableAmount), 0);
          const collected = active.reduce((s, f) => s + parseFloat(f.paidAmount), 0);
          feeCollection = {
            planned: Math.round(planned * 100) / 100,
            collected: Math.round(collected * 100) / 100,
            outstanding: Math.max(planned - collected, 0),
            collectionPct:
              planned > 0 ? Math.round(Math.min(100, (collected / planned) * 100) * 100) / 100 : null,
            deficit: Math.round((collected - planned) * 100) / 100,
          };
        }
      }
    }

    const canRead = await this.readableFormsPredicate(userId, roles, ['school-information']);
    const pick = <T, D>(resource: string, value: T, denied: D): T | D =>
      canRead(resource) ? value : denied;
    const teachersVisible = canRead('teachers-individual') || canRead('teachers');
    const zeroStudents = { boys: 0, girls: 0, pwd: 0, ethnic: 0, total: 0 };

    return {
      school,
      infrastructure: pick('infrastructure', infrastructure, null),
      students: pick('students', studentsByGrade, []),
      studentTotals: pick('students', studentTotals, zeroStudents),
      teachers: teachersVisible ? teachers : [],
      teacherTotals: teachersVisible ? teacherTotals : { male: 0, female: 0, total: 0 },
      teachersDevelopment: pick('teachers-development', teachersDevelopment, []),
      feeStructures: pick('fee-structure', feeStructures, []),
      revenueBudgetTotal: pick('revenue-budget-total', revenueBudgetTotal, null),
      revenueActualTotal: pick('revenue-actual-total', revenueActualTotal, null),
      feeCollection:
        canRead('revenue') || canRead('revenue-actual-total') || canRead('revenue-budget-total')
          ? feeCollection
          : null,
      pedagogicalAchievements: pick('pedagogical-achievements', pedagogicalAchievements, []),
      performance: pick('performance', performance, null),
      cocurricular: pick('cocurricular', cocurricular, []),
      studentsPerformance: pick('students-performance', studentsPerformance, []),
      activityParticipation: pick('activity-participation', activityParticipation, []),
      eventParticipation: pick('event-participation', eventParticipation, []),
      alumni: pick('alumni', alumni, []),
      meta: {
        categoriesWithData,
        totalCategories: 6,
        academicYear: year,
        availableYears,
      },
    };
  }

  // ===================== Form Drafts (server-side, per-user) =====================
  //
  // Drafts let a user save in-progress form data privately so it's visible if
  // they come back later on ANY device (unlike the old localStorage-only
  // version). Always scoped by userId in the query — a user can only ever
  // read/write their OWN drafts, and drafts are never exposed to other users
  // or reflected in real form responses/dashboards.

  private assertFormKey(formKey: string): string {
    const trimmed = String(formKey ?? '').trim();
    if (!trimmed || trimmed.length > 100) {
      throw new BadRequestException('Invalid formKey');
    }
    return trimmed;
  }

  async getFormDraft(
    schoolId: string,
    formKey: string,
    userId: string,
    roles: string[],
  ): Promise<DcFormDraft | null> {
    const safeKey = this.assertFormKey(formKey);
    await this.validateSchoolAccess(schoolId, userId, roles);
    return this.formDraftRepo.findOne({ where: { schoolId, formKey: safeKey, userId } });
  }

  async saveFormDraft(dto: UpsertFormDraftDto, userId: string, roles: string[]): Promise<DcFormDraft> {
    const safeKey = this.assertFormKey(dto.formKey);
    await this.validateSchoolAccess(dto.schoolId, userId, roles);
    let draft = await this.formDraftRepo.findOne({
      where: { schoolId: dto.schoolId, formKey: safeKey, userId },
    });
    if (draft) {
      draft.data = dto.data;
    } else {
      draft = this.formDraftRepo.create({
        schoolId: dto.schoolId,
        formKey: safeKey,
        userId,
        data: dto.data,
      });
    }
    return this.formDraftRepo.save(draft);
  }

  async clearFormDraft(
    schoolId: string,
    formKey: string,
    userId: string,
    roles: string[],
  ): Promise<{ success: boolean }> {
    const safeKey = this.assertFormKey(formKey);
    await this.validateSchoolAccess(schoolId, userId, roles);
    await this.formDraftRepo.delete({ schoolId, formKey: safeKey, userId });
    return { success: true };
  }
}
