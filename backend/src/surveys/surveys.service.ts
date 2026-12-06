import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In, DataSource, EntityManager } from 'typeorm';
import { Survey, SurveyStatus, LinkedEntityType } from './entities/survey.entity';
import { SurveyField } from './entities/survey-field.entity';
import { SurveySection } from './entities/survey-section.entity';
import { SurveyResponse } from './entities/survey-response.entity';
import { SurveyAnswer } from './entities/survey-answer.entity';
import { SurveyAssignment } from './entities/survey-assignment.entity';
import { SurveyStatusLog } from './entities/survey-status-log.entity';
import { SchoolRecord } from './entities/school-record.entity';
import { SurveyCategory } from './entities/survey-category.entity';
import { CreateSurveyDto } from './dto/create-survey.dto';
import { UpdateSurveyDto } from './dto/update-survey.dto';
import { UpdateSurveyCategoryDto } from './dto/update-survey-category.dto';
import { CreateSurveyCategoryDto } from './dto/create-survey-category.dto';
import { SubmitSurveyResponseDto } from './dto/submit-response.dto';
import { UsersService } from '../users/users.service';
import { likeContains } from '../common/utils/like-utils';

@Injectable()
export class SurveysService {
  constructor(
    @InjectRepository(Survey)
    private surveysRepository: Repository<Survey>,
    @InjectRepository(SurveyField)
    private fieldsRepository: Repository<SurveyField>,
    @InjectRepository(SurveySection)
    private sectionsRepository: Repository<SurveySection>,
    @InjectRepository(SurveyResponse)
    private responsesRepository: Repository<SurveyResponse>,
    @InjectRepository(SurveyAnswer)
    private answersRepository: Repository<SurveyAnswer>,
    @InjectRepository(SurveyAssignment)
    private assignmentsRepository: Repository<SurveyAssignment>,
    @InjectRepository(SurveyStatusLog)
    private statusLogRepository: Repository<SurveyStatusLog>,
    @InjectRepository(SchoolRecord)
    private schoolRecordRepository: Repository<SchoolRecord>,
    @InjectRepository(SurveyCategory)
    private categoryRepository: Repository<SurveyCategory>,
    private usersService: UsersService,
    // Optional so unit tests constructing the service manually keep working;
    // when present, submissions run in a single transaction.
    @Optional() private readonly dataSource?: DataSource,
  ) {}

  // ===================== Access control helpers =====================

  private isAdminRole(roles: string[]): boolean {
    return roles.includes('Super Admin') || roles.includes('Admin');
  }

  /**
   * Whether the user may read non-public survey data (drafts, other people's
   * responses, school records). True for admins and any role granted the
   * `surveys:update` / `school-records:read` permission in Role Management.
   */
  private async hasPermission(
    userId: string,
    module: string,
    action: string,
  ): Promise<boolean> {
    const fullUser = await this.usersService.findOneById(userId);
    if (!fullUser) return false;
    if (fullUser.roles?.some((r) => r.name === 'Super Admin')) return true;
    const permissions = fullUser.roles?.flatMap((r) => r.permissions || []) ?? [];
    return permissions.some((p) => p.module === module && p.action === action);
  }

  /**
   * Object-level guard for GET /surveys/:id. Published surveys are readable by
   * any authenticated user (respondents need them for the fill flow); draft /
   * closed / archived surveys are only visible to their creator or to users
   * with survey-management rights.
   */
  private async assertSurveyReadAccess(
    survey: Survey,
    userId: string,
    roles: string[],
  ): Promise<void> {
    if (survey.status === SurveyStatus.PUBLISHED) return;
    if (this.isAdminRole(roles)) return;
    if (survey.createdById === userId) return;
    if (await this.hasPermission(userId, 'surveys', 'update')) return;
    // Same "not found" as a missing survey so existence is not disclosed.
    throw new NotFoundException('Survey not found');
  }

  /**
   * Write guard for survey-management endpoints (edit, status change, delete,
   * assignments, copy). The creator always may; otherwise only admin-tier
   * roles (Super Admin/Admin). Peer Survey Creators must not be able to
   * tamper with each other's forms — the coarse surveys:update permission
   * alone is not sufficient for object-level access.
   */
  private async assertSurveyWriteAccess(
    survey: Survey,
    userId: string,
  ): Promise<void> {
    if (survey.createdById === userId) return;
    const fullUser = await this.usersService.findOneById(userId);
    const roles = fullUser?.roles?.map((r) => r.name) ?? [];
    if (this.isAdminRole(roles)) return;
    throw new ForbiddenException(
      'You can only modify surveys you created',
    );
  }

  /**
   * Object-level guard for a single survey response: the respondent can always
   * read their own response; everyone else needs survey-management rights.
   * Without this, any authenticated user could enumerate other users' answers
   * (and respondent PII) by iterating UUIDs (IDOR/BOLA).
   */
  private async assertResponseReadAccess(
    response: SurveyResponse,
    userId: string,
  ): Promise<void> {
    if (response.respondentId === userId) return;
    // Object-level: the coarse surveys:update grant is NOT enough to read
    // another creator's respondents (same rule as assertSurveyWriteAccess).
    const surveyCreatorId =
      response.survey?.createdById ??
      (await this.surveysRepository.findOne({ where: { id: response.surveyId } }))?.createdById;
    if (surveyCreatorId && surveyCreatorId === userId) return;
    const user = await this.usersService.findOneById(userId);
    if (user?.roles?.some((r) => this.isAdminRole([r.name]))) return;
    throw new NotFoundException('Response not found');
  }

  /**
   * Management-level access for BULK response/assignment listings. These
   * endpoints expose every respondent's identity + answers, so neither the
   * coarse `surveys:read` nor `surveys:update` grant is sufficient on its
   * own: only the survey's creator or admin-tier roles (Super Admin/Admin)
   * qualify — mirroring assertSurveyWriteAccess, so peer Survey Creators
   * cannot dump each other's respondents' PII. For cross-survey listings
   * (`surveyId` null) non-admins are scoped to their own surveys by the
   * caller; this returns whether the caller is admin-tier.
   */
  private async assertResponseManagementAccess(
    surveyId: string | null,
    userId: string,
  ): Promise<boolean> {
    const fullUser = await this.usersService.findOneById(userId);
    const roles = fullUser?.roles?.map((r) => r.name) ?? [];
    if (this.isAdminRole(roles)) return true;
    if (surveyId) {
      const survey = await this.surveysRepository.findOne({
        where: { id: surveyId },
      });
      if (!survey) throw new NotFoundException('Survey not found');
      if (survey.createdById === userId) return false;
    } else if (await this.hasPermission(userId, 'surveys', 'update')) {
      return false;
    }
    throw new ForbiddenException(
      'You do not have access to survey responses',
    );
  }

  /**
   * Object-level guard for school records: creators see their own records;
   * everything else requires the same permission as the admin-wide listing.
   */
  private async assertSchoolRecordReadAccess(
    record: SchoolRecord,
    userId: string,
  ): Promise<void> {
    if (record.createdById === userId) return;
    // school-records:read is a module grant, not a tenant grant: outside the
    // admin tier it only covers records created within the reader's own
    // schools (creator shares a school with them).
    if (await this.hasPermission(userId, 'school-records', 'read')) {
      const tenant = await this.usersService.findTenantUserIds(userId);
      if (!tenant || tenant.has(record.createdById)) return;
    }
    throw new NotFoundException('School record not found');
  }

  /**
   * Whether the user may respond to the given survey. Mirrors
   * findAssignedSurveys(): an assignment matches when it targets the user
   * directly, one of their roles, or one of their assigned schools — minus
   * per-assignment exclusions. Managers (surveys:update) bypass the check so
   * they can preview/test their own forms.
   */
  private async assertCanRespond(surveyId: string, userId: string): Promise<void> {
    if (await this.hasPermission(userId, 'surveys', 'update')) return;

    const fullUser = await this.usersService.findOneById(userId);
    if (!fullUser) throw new ForbiddenException('You are not assigned to this survey');

    const roleIds = new Set((fullUser.roles || []).map((r) => r.id));
    const schoolIds = new Set((fullUser.schools || []).map((s) => s.id));

    const assignments = await this.assignmentsRepository.find({
      where: { surveyId },
    });

    for (const a of assignments) {
      if (a.userId && a.userId === userId) return;
      const excluded = Array.isArray(a.excludeUserIds) && a.excludeUserIds.includes(userId);
      if (excluded) continue;
      if (a.roleId && roleIds.has(a.roleId)) return;
      if (a.schoolId && schoolIds.has(a.schoolId)) return;
    }

    throw new ForbiddenException('You are not assigned to this survey');
  }

  /** Clamp pagination parameters to prevent negative OFFSET or unbounded queries. */
  private sanitizePaging(
    page = 1,
    limit = 20,
    maxLimit = 200,
  ): { numPage: number; numLimit: number } {
    const rawPage = Number(page);
    const rawLimit = Number(limit);
    const numPage = Number.isFinite(rawPage) && rawPage > 0 ? Math.floor(rawPage) : 1;
    const numLimit =
      Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.min(Math.floor(rawLimit), maxLimit)
        : 20;
    return { numPage, numLimit };
  }

  private assertValidDateParam(raw: string | undefined, name: string): Date | undefined {
    if (!raw) return undefined;
    const parsed = new Date(raw);
    if (Number.isNaN(parsed.getTime())) {
      throw new BadRequestException(`Invalid ${name}`);
    }
    return parsed;
  }

  async create(
    createSurveyDto: CreateSurveyDto,
    userId: string,
  ): Promise<Survey> {
    const survey = this.surveysRepository.create({
      title: createSurveyDto.title,
      description: createSurveyDto.description,
      category: createSurveyDto.category,
      status: createSurveyDto.status || SurveyStatus.DRAFT,
      wasPublished: createSurveyDto.status === SurveyStatus.PUBLISHED,
      startDate: createSurveyDto.startDate
        ? new Date(createSurveyDto.startDate)
        : undefined,
      endDate: createSurveyDto.endDate
        ? new Date(createSurveyDto.endDate)
        : undefined,
      linkedEntityType:
        createSurveyDto.linkedEntityType || LinkedEntityType.NONE,
      createsSchoolRecord: createSurveyDto.createsSchoolRecord || false,
      createdById: userId,
    });

    const savedSurvey = await this.surveysRepository.save(survey);

    // Create sections with fields
    if (createSurveyDto.sections?.length) {
      for (const [sIdx, s] of createSurveyDto.sections.entries()) {
        const section = this.sectionsRepository.create({
          title: s.title,
          description: s.description,
          order: s.order ?? sIdx,
          surveyId: savedSurvey.id,
        });
        const savedSection = await this.sectionsRepository.save(section);

        if (s.fields?.length) {
          const fields = s.fields.map((f, fIdx) =>
            this.fieldsRepository.create({
              label: f.label,
              fieldName: f.fieldName || undefined,
              fieldType: f.fieldType,
              isRequired: f.isRequired || false,
              options: f.options || undefined,
              validationRules: f.validationRules || undefined,
              placeholder: f.placeholder,
              helpText: f.helpText,
              order: f.order ?? fIdx,
              allowedFileTypes: f.allowedFileTypes,
              maxFileSize: f.maxFileSize,
              surveyId: savedSurvey.id,
              sectionId: savedSection.id,
            }),
          );
          await this.fieldsRepository.save(fields);
        }
      }
    }

    // Create standalone fields (no section)
    if (createSurveyDto.fields?.length) {
      const fields = createSurveyDto.fields.map((f, index) =>
        this.fieldsRepository.create({
          label: f.label,
          fieldName: f.fieldName || undefined,
          fieldType: f.fieldType,
          isRequired: f.isRequired || false,
          options: f.options || undefined,
          validationRules: f.validationRules || undefined,
          placeholder: f.placeholder,
          helpText: f.helpText,
          order: f.order ?? index,
          allowedFileTypes: f.allowedFileTypes,
          maxFileSize: f.maxFileSize,
          surveyId: savedSurvey.id,
          sectionId: f.sectionId || undefined,
        }),
      );
      await this.fieldsRepository.save(fields);
    }

    // Create assignments
    if (createSurveyDto.assignments?.length) {
      const assignments = createSurveyDto.assignments.map((a) =>
        this.assignmentsRepository.create({
          surveyId: savedSurvey.id,
          userId: a.userId,
          roleId: a.roleId,
          schoolId: a.schoolId,
          excludeUserIds: a.excludeUserIds || undefined,
        }),
      );
      await this.assignmentsRepository.save(assignments);
    }

    return this.findOne(savedSurvey.id);
  }

  async findAll(
    page = 1,
    limit = 20,
    filters?: {
      category?: string;
      status?: SurveyStatus;
      search?: string;
    },
    userId?: string,
  ) {
    const query = this.surveysRepository
      .createQueryBuilder('survey')
      .leftJoinAndSelect('survey.fields', 'field')
      .leftJoinAndSelect('survey.sections', 'section')
      .leftJoinAndSelect('survey.createdBy', 'creator')
      .select([
        'survey',
        'field',
        'section',
        'creator.id',
        'creator.firstName',
        'creator.lastName',
      ]);

    if (userId) {
      const user = await this.usersService.findOneById(userId);
      const admin = user?.roles?.some((role) => this.isAdminRole([role.name]));
      if (!admin && !(await this.hasPermission(userId, 'surveys', 'update'))) {
        query.andWhere('(survey.status = :published OR survey.createdById = :viewerId)', {
          published: SurveyStatus.PUBLISHED,
          viewerId: userId,
        });
      }
    }

    if (filters?.category) {
      query.andWhere('survey.category = :category', {
        category: filters.category,
      });
    }
    if (filters?.status) {
      if (!Object.values(SurveyStatus).includes(filters.status)) {
        throw new BadRequestException('Invalid survey status');
      }
      query.andWhere('survey.status = :status', { status: filters.status });
    }
    if (filters?.search) {
      query.andWhere(
        '(survey.title ILIKE :search OR survey.description ILIKE :search)',
        { search: likeContains(filters.search) },
      );
    }

    query
      .orderBy('survey.createdAt', 'DESC')
      .addOrderBy('section.order', 'ASC')
      .addOrderBy('field.order', 'ASC');

    const { numPage, numLimit } = this.sanitizePaging(page, limit, 200);
    query.skip((numPage - 1) * numLimit).take(numLimit);

    const [data, total] = await query.getManyAndCount();
    return {
      data,
      meta: {
        total,
        page: numPage,
        limit: numLimit,
        totalPages: Math.ceil(total / numLimit),
      },
    };
  }

  async findOne(id: string): Promise<Survey> {
    const survey = await this.surveysRepository.findOne({
      where: { id },
      relations: [
        'fields',
        'sections',
        'sections.fields',
        'createdBy',
        'assignments',
        'assignments.user',
        'assignments.role',
        'assignments.school',
      ],
      order: {
        sections: { order: 'ASC' },
        fields: { order: 'ASC' },
      },
    });
    if (!survey) {
      throw new NotFoundException('Survey not found');
    }
    return survey;
  }

  /** GET /surveys/:id — findOne() with object-level read enforcement. */
  async findOneForUser(
    id: string,
    userId: string,
    roles: string[],
  ): Promise<Survey> {
    const survey = await this.findOne(id);
    await this.assertSurveyReadAccess(survey, userId, roles);
    // Creator minimisation (security audit S1): the full createdBy entity
    // would disclose the author's email, phone and lastLogin to ANY
    // authenticated reader of a published survey. Only the display name is
    // public — internal flows keep using survey.createdById.
    if (survey.createdBy) {
      survey.createdBy = {
        id: survey.createdBy.id,
        firstName: survey.createdBy.firstName,
        lastName: survey.createdBy.lastName,
      } as Survey['createdBy'];
    }
    // Assignment lists carry the full assigned User entities (names, emails,
    // phones): they are management data for the survey's OWNER (or admin-tier
    // roles) only. The write path already blocks peer `surveys:update`
    // holders from touching other creators' surveys — the read must too
    // (security audit S2), otherwise they could enumerate who was assigned
    // to every other creator's form.
    if (survey.createdById !== userId && !this.isAdminRole(roles)) {
      survey.assignments = [];
    }
    return survey;
  }

  async findAssignedSurveys(
    userId: string,
    userRoleIds: string[],
    userSchoolIds: string[] = [],
  ) {
    const NIL_UUID = '00000000-0000-0000-0000-000000000000';
    const query = this.surveysRepository
      .createQueryBuilder('survey')
      .leftJoinAndSelect('survey.fields', 'field')
      .leftJoinAndSelect('survey.sections', 'section')
      .leftJoinAndSelect('survey.assignments', 'assignment')
      .where('survey.status = :status', { status: SurveyStatus.PUBLISHED })
      .andWhere(
        '(assignment.userId = :userId OR assignment.roleId IN (:...roleIds) OR assignment.schoolId IN (:...schoolIds))',
        {
          userId,
          roleIds: userRoleIds.length ? userRoleIds : [NIL_UUID],
          schoolIds: userSchoolIds.length ? userSchoolIds : [NIL_UUID],
        },
      )
      .andWhere(
        '(survey.endDate IS NULL OR survey.endDate >= :now)',
        { now: new Date() },
      )
      .orderBy('survey.createdAt', 'DESC')
      .addOrderBy('section.order', 'ASC')
      .addOrderBy('field.order', 'ASC');

    const surveys = await query.getMany();
    const roleSet = new Set(userRoleIds);
    const schoolSet = new Set(userSchoolIds);
    return surveys
      .filter((s) =>
        (s.assignments || []).some((a) => {
          if (a.userId && a.userId === userId) return true;
          if (Array.isArray(a.excludeUserIds) && a.excludeUserIds.includes(userId)) {
            return false;
          }
          if (a.roleId && roleSet.has(a.roleId)) return true;
          if (a.schoolId && schoolSet.has(a.schoolId)) return true;
          return false;
        }),
      )
      .map((s) => {
        // Don't leak the survey's full assignment list to respondents.
        const copy = { ...s };
        delete (copy as Partial<Survey>).assignments;
        return copy as Survey;
      });
  }

  async update(
    id: string,
    updateSurveyDto: UpdateSurveyDto,
    actorId?: string,
  ): Promise<Survey> {
    const survey = await this.surveysRepository.findOne({
      where: { id },
      relations: ['fields', 'sections'],
    });
    if (!survey) {
      throw new NotFoundException('Survey not found');
    }
    // Ownership guard: only the creator or admin-tier roles may edit.
    if (actorId) {
      await this.assertSurveyWriteAccess(survey, actorId);
    }

    // Only drafts can have fields/sections edited
    if (
      survey.status !== SurveyStatus.DRAFT &&
      (updateSurveyDto.fields || updateSurveyDto.sections)
    ) {
      throw new ForbiddenException(
        'Only draft surveys can have their fields edited',
      );
    }

    // Status changes must use updateStatus so transitions and audit logs cannot be bypassed.
    if (
      updateSurveyDto.status !== undefined &&
      updateSurveyDto.status !== survey.status
    ) {
      throw new BadRequestException('Use the status endpoint to change survey status');
    }

    // Update survey properties
    Object.assign(survey, {
      ...(updateSurveyDto.title && { title: updateSurveyDto.title }),
      ...(updateSurveyDto.description !== undefined && {
        description: updateSurveyDto.description,
      }),
      ...(updateSurveyDto.category && { category: updateSurveyDto.category }),
      ...(updateSurveyDto.startDate && {
        startDate: new Date(updateSurveyDto.startDate),
      }),
      ...(updateSurveyDto.endDate && {
        endDate: new Date(updateSurveyDto.endDate),
      }),
      ...(updateSurveyDto.linkedEntityType !== undefined && {
        linkedEntityType: updateSurveyDto.linkedEntityType,
      }),
      ...(updateSurveyDto.createsSchoolRecord !== undefined && {
        createsSchoolRecord: updateSurveyDto.createsSchoolRecord,
      }),
    });

    await this.surveysRepository.save(survey);

    // Update sections if provided
    if (updateSurveyDto.sections) {
      await this.sectionsRepository.delete({ surveyId: id });
      await this.fieldsRepository.delete({ surveyId: id });

      for (const [sIdx, s] of updateSurveyDto.sections.entries()) {
        const section = this.sectionsRepository.create({
          title: s.title,
          description: s.description,
          order: s.order ?? sIdx,
          surveyId: id,
        });
        const savedSection = await this.sectionsRepository.save(section);

        if (s.fields?.length) {
          const fields = s.fields.map((f, fIdx) =>
            this.fieldsRepository.create({
              label: f.label,
              fieldName: f.fieldName || undefined,
              fieldType: f.fieldType,
              isRequired: f.isRequired || false,
              options: f.options || null,
              validationRules: f.validationRules || null,
              placeholder: f.placeholder,
              helpText: f.helpText,
              order: f.order ?? fIdx,
              allowedFileTypes: f.allowedFileTypes,
              maxFileSize: f.maxFileSize,
              surveyId: id,
              sectionId: savedSection.id,
            }),
          );
          await this.fieldsRepository.save(fields);
        }
      }
    }

    // Update standalone fields if provided (and no sections update)
    if (updateSurveyDto.fields && !updateSurveyDto.sections) {
      await this.fieldsRepository.delete({ surveyId: id });
      const fields = updateSurveyDto.fields.map((f, index) =>
        this.fieldsRepository.create({
          label: f.label,
          fieldName: f.fieldName || undefined,
          fieldType: f.fieldType,
          isRequired: f.isRequired || false,
          options: f.options || null,
          validationRules: f.validationRules || null,
          placeholder: f.placeholder,
          helpText: f.helpText,
          order: f.order ?? index,
          allowedFileTypes: f.allowedFileTypes,
          maxFileSize: f.maxFileSize,
          surveyId: id,
        }),
      );
      await this.fieldsRepository.save(fields);
    }

    // Update assignments if provided
    if (updateSurveyDto.assignments) {
      await this.assignmentsRepository.delete({ surveyId: id });
      const assignments = updateSurveyDto.assignments.map((a) =>
        this.assignmentsRepository.create({
          surveyId: id,
          userId: a.userId,
          roleId: a.roleId,
          schoolId: a.schoolId,
          excludeUserIds: a.excludeUserIds || undefined,
        }),
      );
      await this.assignmentsRepository.save(assignments);
    }

    return this.findOne(id);
  }

  // ===================== Status Management =====================

  async updateStatus(
    id: string,
    newStatus: SurveyStatus,
    userId: string,
  ): Promise<Survey> {
    const survey = await this.surveysRepository.findOne({ where: { id } });
    if (!survey) {
      throw new NotFoundException('Survey not found');
    }
    // Ownership guard: only the creator or admin-tier roles may publish/close.
    if (userId) {
      await this.assertSurveyWriteAccess(survey, userId);
    }

    const validTransitions: Record<SurveyStatus, SurveyStatus[]> = {
      [SurveyStatus.DRAFT]: [SurveyStatus.PUBLISHED],
      [SurveyStatus.PUBLISHED]: [SurveyStatus.CLOSED],
      [SurveyStatus.CLOSED]: [SurveyStatus.ARCHIVED],
      [SurveyStatus.ARCHIVED]: [],
    };

    if (!validTransitions[survey.status]?.includes(newStatus)) {
      throw new BadRequestException(
        `Cannot transition from "${survey.status}" to "${newStatus}"`,
      );
    }

    const fromStatus = survey.status;

    // Set wasPublished flag when first published
    if (newStatus === SurveyStatus.PUBLISHED) {
      survey.wasPublished = true;
    }

    survey.status = newStatus;
    await this.surveysRepository.save(survey);

    // Log the status change
    const log = this.statusLogRepository.create({
      surveyId: id,
      fromStatus: fromStatus as string,
      toStatus: newStatus as string,
      changedById: userId,
    });
    await this.statusLogRepository.save(log);

    return this.findOne(id);
  }

  async getStatusLogs(surveyId: string, userId?: string): Promise<SurveyStatusLog[]> {
    const survey = await this.surveysRepository.findOne({ where: { id: surveyId } });
    if (!survey) {
      throw new NotFoundException('Survey not found');
    }
    // Status logs disclose the identities of whoever managed the survey —
    // gate them like the status-change endpoint itself (creator/admin-tier).
    if (userId) {
      await this.assertSurveyWriteAccess(survey, userId);
    }
    return this.statusLogRepository.find({
      where: { surveyId },
      relations: ['changedBy'],
      order: { changedAt: 'DESC' },
    });
  }

  // ===================== Delete (Soft) =====================

  async remove(id: string, actorId?: string): Promise<void> {
    const survey = await this.surveysRepository.findOne({ where: { id } });
    if (!survey) {
      throw new NotFoundException('Survey not found');
    }
    // Ownership guard: only the creator or admin-tier roles may delete.
    if (actorId) {
      await this.assertSurveyWriteAccess(survey, actorId);
    }

    if (survey.wasPublished) {
      throw new ForbiddenException(
        'This survey was published and can never be deleted.',
      );
    }

    await this.surveysRepository.softRemove(survey);
  }

  // ===================== Assignment Management =====================

  async addAssignment(
    surveyId: string,
    assignment: {
      userId?: string;
      roleId?: string;
      schoolId?: string;
      excludeUserIds?: string[];
    },
    actorId?: string,
  ): Promise<SurveyAssignment> {
    const survey = await this.surveysRepository.findOne({
      where: { id: surveyId },
    });
    if (!survey) {
      throw new NotFoundException('Survey not found');
    }
    // Ownership guard: assignments control who can respond — only the
    // creator or admin-tier roles may change them.
    if (actorId) {
      await this.assertSurveyWriteAccess(survey, actorId);
    }
    const entity = this.assignmentsRepository.create({
      surveyId,
      userId: assignment.userId,
      roleId: assignment.roleId,
      schoolId: assignment.schoolId,
      excludeUserIds: assignment.excludeUserIds || undefined,
    });
    return this.assignmentsRepository.save(entity);
  }

  // Bulk add multiple assignments at once
  async addBulkAssignments(
    surveyId: string,
    assignments: Array<{
      userId?: string;
      roleId?: string;
      schoolId?: string;
      excludeUserIds?: string[];
    }>,
    actorId?: string,
  ): Promise<SurveyAssignment[]> {
    const survey = await this.surveysRepository.findOne({
      where: { id: surveyId },
    });
    if (!survey) {
      throw new NotFoundException('Survey not found');
    }
    if (actorId) {
      await this.assertSurveyWriteAccess(survey, actorId);
    }

    const entities = assignments.map((a) =>
      this.assignmentsRepository.create({
        surveyId,
        userId: a.userId,
        roleId: a.roleId,
        schoolId: a.schoolId,
        excludeUserIds: a.excludeUserIds || undefined,
      }),
    );
    return this.assignmentsRepository.save(entities);
  }

  async removeAssignment(assignmentId: string, actorId?: string): Promise<void> {
    const assignment = await this.assignmentsRepository.findOne({
      where: { id: assignmentId },
      relations: ['survey'],
    });
    if (!assignment) {
      throw new NotFoundException('Assignment not found');
    }
    // Ownership guard via the parent survey (assignment itself has no owner).
    if (actorId && assignment.survey) {
      await this.assertSurveyWriteAccess(assignment.survey, actorId);
    }
    await this.assignmentsRepository.remove(assignment);
  }

  async getAssignments(
    surveyId: string,
    userId?: string,
  ): Promise<SurveyAssignment[]> {
    // Assignments expose the identity/contact data of assigned users.
    if (userId) {
      await this.assertResponseManagementAccess(surveyId, userId);
    }
    return this.assignmentsRepository.find({
      where: { surveyId },
      relations: ['user', 'role', 'school'],
    });
  }

  // ===================== Copy/Duplicate =====================

  async copySurvey(id: string, userId: string): Promise<Survey> {
    const original = await this.findOne(id);
    // Copying duplicates the full structure — require write access on the
    // source so one creator cannot clone another's unpublished forms.
    await this.assertSurveyWriteAccess(original, userId);

    const newSurvey = this.surveysRepository.create({
      title: `${original.title} (Copy)`,
      description: original.description,
      category: original.category,
      status: SurveyStatus.DRAFT,
      linkedEntityType: original.linkedEntityType,
      createsSchoolRecord: original.createsSchoolRecord,
      createdById: userId,
    });
    const saved = await this.surveysRepository.save(newSurvey);

    // Copy sections and fields
    if (original.sections?.length) {
      for (const origSection of original.sections) {
        const section = this.sectionsRepository.create({
          title: origSection.title,
          description: origSection.description,
          order: origSection.order,
          surveyId: saved.id,
        });
        const savedSection = await this.sectionsRepository.save(section);

        if (origSection.fields?.length) {
          const fields = origSection.fields.map((f) =>
            this.fieldsRepository.create({
              label: f.label,
              fieldType: f.fieldType,
              isRequired: f.isRequired,
              options: f.options,
              validationRules: f.validationRules,
              placeholder: f.placeholder,
              helpText: f.helpText,
              order: f.order,
              allowedFileTypes: f.allowedFileTypes,
              maxFileSize: f.maxFileSize,
              surveyId: saved.id,
              sectionId: savedSection.id,
            }),
          );
          await this.fieldsRepository.save(fields);
        }
      }
    }

    // Copy standalone fields
    const standaloneFields = (original.fields || []).filter(
      (f) => !f.sectionId,
    );
    if (standaloneFields.length) {
      const fields = standaloneFields.map((f) =>
        this.fieldsRepository.create({
          label: f.label,
          fieldType: f.fieldType,
          isRequired: f.isRequired,
          options: f.options,
          validationRules: f.validationRules,
          placeholder: f.placeholder,
          helpText: f.helpText,
          order: f.order,
          allowedFileTypes: f.allowedFileTypes,
          maxFileSize: f.maxFileSize,
          surveyId: saved.id,
        }),
      );
      await this.fieldsRepository.save(fields);
    }

    return this.findOne(saved.id);
  }

  // ===================== Survey Responses =====================

  async submitResponse(
    submitDto: SubmitSurveyResponseDto,
    userId: string,
  ): Promise<SurveyResponse> {
    const survey = await this.surveysRepository.findOne({
      where: { id: submitDto.surveyId },
      relations: ['fields', 'sections', 'sections.fields'],
    });
    if (!survey) {
      throw new NotFoundException('Survey not found');
    }
    if (survey.status !== SurveyStatus.PUBLISHED) {
      throw new ForbiddenException('Survey is not accepting responses');
    }
    const now = new Date();
    if (survey.startDate && new Date(survey.startDate) > now) {
      throw new ForbiddenException('Survey has not started yet');
    }
    if (survey.endDate && new Date(survey.endDate) < now) {
      throw new ForbiddenException('Survey response period has ended');
    }

    // Business rule: only assigned users may respond (direct, role or school
    // assignment; managers with surveys:update are allowed through to preview).
    await this.assertCanRespond(submitDto.surveyId, userId);

    // The linked school record (if any) must exist and belong to / be
    // readable by the respondent.
    await this.assertSchoolRecordLinkAccess(submitDto.schoolRecordId, userId);

    // If school record linkage required, validate
    if (
      survey.linkedEntityType === LinkedEntityType.SCHOOL_RECORD &&
      !survey.createsSchoolRecord &&
      !submitDto.schoolRecordId
    ) {
      throw new BadRequestException(
        'This survey requires selecting a school record',
      );
    }

    const isDraft = submitDto.isDraft === true;

    // Check if user has an existing draft for this survey
    let existingDraft: SurveyResponse | null = null;
    if (submitDto.responseId) {
      existingDraft = await this.responsesRepository.findOne({
        where: { id: submitDto.responseId, respondentId: userId },
      });
      if (
        !existingDraft ||
        existingDraft.surveyId !== survey.id ||
        existingDraft.isComplete
      ) {
        throw new NotFoundException('Draft response not found');
      }
    }

    const validFieldIds = new Set([
      ...(survey.fields || []).map((field) => field.id),
      ...(survey.sections || []).flatMap((section) => (section.fields || []).map((field) => field.id)),
    ]);
    if (submitDto.answers.some((answer) => !validFieldIds.has(answer.fieldId))) {
      throw new BadRequestException('Answer field does not belong to this survey');
    }

    // Business rule: one complete response per respondent per survey — a
    // fresh submit (or a draft finalization) is rejected once a complete
    // response already exists, so results cannot be skewed by repeat
    // submissions and createsSchoolRecord surveys cannot mint duplicates.
    if (!isDraft) {
      const existingComplete = await this.responsesRepository.findOne({
        where: { surveyId: survey.id, respondentId: userId, isComplete: true },
        select: ['id'],
      });
      if (existingComplete) {
        throw new ConflictException('You have already submitted this survey');
      }
    }

    const finalizeAnswers = async (responseId: string) => {
      await this.answersRepository.delete({ responseId });
      const answers = submitDto.answers.map((a) =>
        this.answersRepository.create({
          responseId,
          fieldId: a.fieldId,
          textValue: a.textValue,
          numberValue: a.numberValue,
          booleanValue: a.booleanValue,
          jsonValue: a.jsonValue,
          fileUrl: a.fileUrl,
        }),
      );
      await this.answersRepository.save(answers);
    };

    if (existingDraft) {
      // Update existing draft
      existingDraft.isComplete = !isDraft;
      existingDraft.schoolRecordId = submitDto.schoolRecordId || existingDraft.schoolRecordId;
      existingDraft.metadata = submitDto.metadata || existingDraft.metadata;

      if (this.dataSource) {
        await this.dataSource.transaction(async (manager) => {
          await manager.save(existingDraft!);
          await manager.delete(SurveyAnswer, { responseId: existingDraft!.id });
          const answers = submitDto.answers.map((a) =>
            manager.create(SurveyAnswer, {
              responseId: existingDraft!.id,
              fieldId: a.fieldId,
              textValue: a.textValue,
              numberValue: a.numberValue,
              booleanValue: a.booleanValue,
              jsonValue: a.jsonValue,
              fileUrl: a.fileUrl,
            }),
          );
          await manager.save(answers);
          if (!isDraft && survey.createsSchoolRecord) {
            await this.createSchoolRecordFromResponse(survey, submitDto, existingDraft!.id, userId, manager);
          }
        });
      } else {
        await this.responsesRepository.save(existingDraft);
        await finalizeAnswers(existingDraft.id);
        if (!isDraft && survey.createsSchoolRecord) {
          await this.createSchoolRecordFromResponse(survey, submitDto, existingDraft.id, userId);
        }
      }

      return this.getResponse(existingDraft.id);
    }

    // Create new response
    const response = this.responsesRepository.create({
      surveyId: submitDto.surveyId,
      respondentId: userId,
      schoolRecordId: submitDto.schoolRecordId || undefined,
      isComplete: !isDraft,
      metadata: submitDto.metadata,
    });

    if (this.dataSource) {
      const savedResponse = await this.dataSource.transaction(async (manager) => {
        const saved = await manager.save(response);
        const answers = submitDto.answers.map((a) =>
          manager.create(SurveyAnswer, {
            responseId: saved.id,
            fieldId: a.fieldId,
            textValue: a.textValue,
            numberValue: a.numberValue,
            booleanValue: a.booleanValue,
            jsonValue: a.jsonValue,
            fileUrl: a.fileUrl,
          }),
        );
        await manager.save(answers);
        if (!isDraft && survey.createsSchoolRecord) {
          await this.createSchoolRecordFromResponse(survey, submitDto, saved.id, userId, manager);
        }
        return saved;
      });
      return this.getResponse(savedResponse.id);
    }

    const savedResponse = await this.responsesRepository.save(response);

    await finalizeAnswers(savedResponse.id);

    // Create school record on final submit
    if (!isDraft && survey.createsSchoolRecord) {
      await this.createSchoolRecordFromResponse(survey, submitDto, savedResponse.id, userId);
    }

    return this.getResponse(savedResponse.id);
  }

  private async createSchoolRecordFromResponse(
    survey: Survey,
    submitDto: SubmitSurveyResponseDto,
    responseId: string,
    userId: string,
    manager?: EntityManager,
  ) {
    // Get all fields from sections too
    const allFields = [
      ...(survey.fields || []),
      ...(survey.sections?.flatMap((s) => s.fields || []) || []),
    ];

    const nameField = allFields.find(
      (f) =>
        f.label.toLowerCase().includes('school name') ||
        f.label.toLowerCase().includes('name of school'),
    );
    const nameAnswer = nameField
      ? submitDto.answers.find((a) => a.fieldId === nameField.id)
      : undefined;
    // Clamp to the varchar(255) column: an over-long "school name" answer
    // used to fail the insert AFTER the response was persisted (500 + a
    // duplicate-prone retry).
    const recordName = (
      nameAnswer?.textValue || `School Record - ${survey.title}`
    ).slice(0, 255);

    const schoolRecord = this.schoolRecordRepository.create({
      name: recordName,
      createdById: userId,
      sourceSurveyId: submitDto.surveyId,
      sourceResponseId: responseId,
      metadata: {
        surveyTitle: survey.title,
        submittedAt: new Date().toISOString(),
      },
    });
    if (manager) {
      await manager.save(schoolRecord);
    } else {
      await this.schoolRecordRepository.save(schoolRecord);
    }
  }

  /**
   * A response may only be linked to a school record the respondent owns or
   * can read — otherwise responses could be silently attached to (or detached
   * from) another user's records, corrupting per-record reporting.
   */
  private async assertSchoolRecordLinkAccess(
    schoolRecordId: string | undefined,
    userId: string,
  ): Promise<void> {
    if (!schoolRecordId) return;
    const record = await this.schoolRecordRepository.findOne({
      where: { id: schoolRecordId },
    });
    if (!record) {
      throw new BadRequestException('Linked school record not found');
    }
    await this.assertSchoolRecordReadAccess(record, userId);
  }

  // Get draft response for a user on a specific survey
  async getUserDraftResponse(
    surveyId: string,
    userId: string,
  ): Promise<SurveyResponse | null> {
    return this.responsesRepository.findOne({
      where: { surveyId, respondentId: userId, isComplete: false },
      relations: ['answers', 'answers.field'],
      order: { createdAt: 'DESC' },
    });
  }

  async getResponses(
    surveyId: string,
    page = 1,
    limit = 20,
    filters?: {
      startDate?: string;
      endDate?: string;
    },
    userId?: string,
  ) {
    // Bulk respondent listing — require management access (see helper).
    if (userId) {
      await this.assertResponseManagementAccess(surveyId, userId);
    }
    const query = this.responsesRepository
      .createQueryBuilder('response')
      .leftJoinAndSelect('response.answers', 'answer')
      .leftJoinAndSelect('answer.field', 'field')
      .leftJoinAndSelect('response.respondent', 'respondent')
      .select([
        'response',
        'answer',
        'field.id',
        'field.label',
        'field.fieldType',
        'respondent.id',
        'respondent.firstName',
        'respondent.lastName',
        'respondent.email',
      ])
      .where('response.surveyId = :surveyId', { surveyId })
      .andWhere('response.isComplete = :isComplete', { isComplete: true });

    if (filters?.startDate) {
      const start = this.assertValidDateParam(filters.startDate, 'startDate');
      query.andWhere('response.createdAt >= :startDate', {
        startDate: start,
      });
    }
    if (filters?.endDate) {
      const end = this.assertValidDateParam(filters.endDate, 'endDate');
      query.andWhere('response.createdAt <= :endDate', {
        endDate: end,
      });
    }

    query.orderBy('response.createdAt', 'DESC');
    const { numPage, numLimit } = this.sanitizePaging(page, limit, 10000);
    query.skip((numPage - 1) * numLimit).take(numLimit);

    const [data, total] = await query.getManyAndCount();
    return {
      data,
      meta: {
        total,
        page: numPage,
        limit: numLimit,
        totalPages: Math.ceil(total / numLimit),
      },
    };
  }

  async getAllResponses(
    page = 1,
    limit = 20,
    filters?: {
      startDate?: string;
      endDate?: string;
    },
    userId?: string,
  ) {
    // Cross-survey respondent listing — admins see all; survey managers only
    // the responses to surveys they created themselves.
    let ownSurveysOnly = false;
    if (userId) {
      ownSurveysOnly = !(await this.assertResponseManagementAccess(null, userId));
    }
    const query = this.responsesRepository
      .createQueryBuilder('response')
      .leftJoinAndSelect('response.survey', 'survey')
      .leftJoinAndSelect('response.respondent', 'respondent')
      .select([
        'response',
        'survey.id',
        'survey.title',
        'respondent.id',
        'respondent.firstName',
        'respondent.lastName',
        'respondent.email',
      ])
      .where('response.isComplete = :isComplete', { isComplete: true });

    if (ownSurveysOnly) {
      query.andWhere('survey.createdById = :ownerId', { ownerId: userId });
    }

    if (filters?.startDate) {
      const start = this.assertValidDateParam(filters.startDate, 'startDate');
      query.andWhere('response.createdAt >= :startDate', {
        startDate: start,
      });
    }
    if (filters?.endDate) {
      const end = this.assertValidDateParam(filters.endDate, 'endDate');
      query.andWhere('response.createdAt <= :endDate', {
        endDate: end,
      });
    }

    query.orderBy('response.createdAt', 'DESC');
    const { numPage, numLimit } = this.sanitizePaging(page, limit, 200);
    query.skip((numPage - 1) * numLimit).take(numLimit);

    const [data, total] = await query.getManyAndCount();
    return {
      data,
      meta: {
        total,
        page: numPage,
        limit: numLimit,
        totalPages: Math.ceil(total / numLimit),
      },
    };
  }

  async getResponse(id: string): Promise<SurveyResponse> {
    const response = await this.responsesRepository.findOne({
      where: { id },
      relations: ['answers', 'answers.field', 'respondent', 'survey'],
    });
    if (!response) {
      throw new NotFoundException('Response not found');
    }
    return response;
  }

  /** GET /surveys/responses/:responseId — getResponse() with IDOR protection. */
  async getResponseForUser(
    id: string,
    userId: string,
  ): Promise<SurveyResponse> {
    const response = await this.getResponse(id);
    await this.assertResponseReadAccess(response, userId);
    return response;
  }

  // Export responses as CSV

  /**
   * CSV cell quoting + formula-injection neutralisation. Answer values are
   * respondent-controlled; a cell beginning with = + - @ (tab/CR) is parsed
   * as a spreadsheet formula by Excel/LibreOffice/Sheets when an admin opens
   * the export (DDE/WEBSERVICE exfil or command execution in the admin's
   * context). Prefixing an apostrophe forces text interpretation; the
   * apostrophe is not displayed by Excel/LibreOffice.
   *
   * Every cell is ALSO wrapped in double quotes (RFC 4180): unquoted cells
   * let a respondent's comma / newline split one answer into extra columns
   * or rows whose content (e.g. `ok,=HYPERLINK(...)`) escaped the formula
   * check, which only looked at the first character of the whole value.
   */
  private static csvCell(value: unknown): string {
    let s = value === null || value === undefined ? '' : String(value);
    if (/^[=+\-@\t\r\n]/.test(s)) {
      s = `'${s}`;
    }
    return `"${s.replace(/"/g, '""')}"`;
  }

  async exportResponsesCsv(surveyId: string, userId?: string): Promise<string> {
    // CSV export contains all respondents' PII + answers — management access.
    if (userId) {
      await this.assertResponseManagementAccess(surveyId, userId);
    }
    const survey = await this.findOne(surveyId);
    // Combine section fields and standalone fields
    const allFields = [
      ...(survey.sections?.flatMap((s) =>
        (s.fields || []).sort((a, b) => a.order - b.order),
      ) || []),
      ...(survey.fields?.filter((f) => !f.sectionId)?.sort((a, b) => a.order - b.order) || []),
    ];

    const { data: responses } = await this.getResponses(surveyId, 1, 10000);

    let csv = '\uFEFF';
    const headers = [
      'Response ID',
      'Respondent Name',
      'Respondent Email',
      'Submitted At',
      ...allFields.map((f) => f.label),
    ];
    csv += headers.map((h) => SurveysService.csvCell(h)).join(',') + '\n';

    for (const resp of responses) {
      const row = [
        resp.id,
        resp.respondent
          ? `${resp.respondent.firstName} ${resp.respondent.lastName}`
          : 'Anonymous',
        resp.respondent?.email || '',
        resp.createdAt ? new Date(resp.createdAt).toISOString() : '',
      ];

      for (const field of allFields) {
        const answer = resp.answers?.find((a) => a.fieldId === field.id);
        if (!answer) {
          row.push('');
          continue;
        }
        const value =
          answer.textValue ||
          (answer.numberValue !== undefined && answer.numberValue !== null
            ? String(answer.numberValue)
            : '') ||
          (answer.booleanValue !== undefined
            ? answer.booleanValue
              ? 'Yes'
              : 'No'
            : '') ||
          (answer.jsonValue ? JSON.stringify(answer.jsonValue) : '') ||
          answer.fileUrl ||
          '';
        row.push(value);
      }

      csv += row.map((v) => SurveysService.csvCell(v)).join(',') + '\n';
    }

    return csv;
  }

  // ===================== Categories =====================

  async getCategories(): Promise<SurveyCategory[]> {
    return this.categoryRepository.find({
      where: { isActive: true },
      order: { sortOrder: 'ASC', name: 'ASC' },
    });
  }

  async getAllCategories(): Promise<SurveyCategory[]> {
    return this.categoryRepository.find({
      order: { sortOrder: 'ASC', name: 'ASC' },
    });
  }

  async createCategory(data: CreateSurveyCategoryDto): Promise<SurveyCategory> {
    const existing = await this.categoryRepository.findOne({
      where: { name: data.name },
    });
    if (existing) {
      throw new BadRequestException('Category already exists');
    }
    // Explicit field allowlist — never spread the request body onto the entity.
    const category = this.categoryRepository.create({
      name: data.name,
      description: data.description,
      sortOrder: data.sortOrder || 0,
      ...(data.isActive !== undefined && { isActive: data.isActive }),
    });
    return this.categoryRepository.save(category);
  }

  async updateCategory(
    id: string,
    data: UpdateSurveyCategoryDto,
  ): Promise<SurveyCategory> {
    const category = await this.categoryRepository.findOne({ where: { id } });
    if (!category) {
      throw new NotFoundException('Category not found');
    }
    if (data.name && data.name !== category.name) {
      const existing = await this.categoryRepository.findOne({
        where: { name: data.name },
      });
      if (existing) {
        throw new BadRequestException('Category name already exists');
      }
    }
    Object.assign(category, data);
    return this.categoryRepository.save(category);
  }

  async deleteCategory(id: string): Promise<void> {
    const category = await this.categoryRepository.findOne({ where: { id } });
    if (!category) {
      throw new NotFoundException('Category not found');
    }
    await this.categoryRepository.softRemove(category);
  }

  // ===================== Stats =====================

  async getSurveyStats(surveyId: string, userId?: string) {
    const survey = await this.surveysRepository.findOne({
      where: { id: surveyId },
      relations: ['fields', 'sections'],
    });
    if (!survey) {
      throw new NotFoundException('Survey not found');
    }
    // Response counts of a draft reveal its activity — restrict to the same
    // viewers as the management endpoints (creator/admin-tier).
    if (userId) {
      await this.assertSurveyWriteAccess(survey, userId);
    }

    const totalResponses = await this.responsesRepository.count({
      where: { surveyId, isComplete: true },
    });

    return {
      surveyId,
      title: survey.title,
      totalResponses,
      totalFields: survey.fields?.length || 0,
      totalSections: survey.sections?.length || 0,
      status: survey.status,
      wasPublished: survey.wasPublished,
      linkedEntityType: survey.linkedEntityType,
      createsSchoolRecord: survey.createsSchoolRecord,
    };
  }

  // ===================== School Records =====================

  async getSchoolRecords(userId: string): Promise<SchoolRecord[]> {
    return this.schoolRecordRepository.find({
      where: { createdById: userId, isActive: true },
      relations: ['school'],
      order: { createdAt: 'DESC' },
    });
  }

  async getAllSchoolRecords(requesterId?: string): Promise<SchoolRecord[]> {
    // Tenant scope: non-admin readers only see records created within their
    // own schools (see assertSchoolRecordReadAccess).
    const tenant = requesterId
      ? await this.usersService.findTenantUserIds(requesterId)
      : null;
    if (tenant) {
      return this.schoolRecordRepository.find({
        where: { isActive: true, createdById: In([...tenant]) },
        relations: ['school', 'createdBy'],
        order: { createdAt: 'DESC' },
      });
    }
    return this.schoolRecordRepository.find({
      where: { isActive: true },
      relations: ['school', 'createdBy'],
      order: { createdAt: 'DESC' },
    });
  }

  async getSchoolRecord(
    id: string,
    requesterId?: string,
  ): Promise<SchoolRecord> {
    const record = await this.schoolRecordRepository.findOne({
      where: { id },
      relations: ['school', 'createdBy'],
    });
    if (!record) {
      throw new NotFoundException('School record not found');
    }
    // Object-level check: creators see their own records; everyone else needs
    // the admin-wide school-records:read permission (or Super Admin).
    if (requesterId) {
      await this.assertSchoolRecordReadAccess(record, requesterId);
    }
    return record;
  }

  async getSchoolRecordResponses(schoolRecordId: string, requesterId?: string) {
    if (requesterId) {
      const record = await this.schoolRecordRepository.findOne({
        where: { id: schoolRecordId },
      });
      if (!record) {
        throw new NotFoundException('School record not found');
      }
      await this.assertSchoolRecordReadAccess(record, requesterId);
    }
    // Respondent minimisation (security audit S3): full User entities would
    // hand phone/designation/lastLogin to every school-records reader — the
    // same column allowlist the bulk getResponses() already applies.
    return this.responsesRepository
      .createQueryBuilder('response')
      .leftJoinAndSelect('response.survey', 'survey')
      .leftJoinAndSelect('response.answers', 'answer')
      .leftJoinAndSelect('answer.field', 'field')
      .leftJoinAndSelect('response.respondent', 'respondent')
      .select([
        'response',
        'survey.id',
        'survey.title',
        'answer',
        'field.id',
        'field.label',
        'field.fieldType',
        'respondent.id',
        'respondent.firstName',
        'respondent.lastName',
        'respondent.email',
      ])
      .where('response.schoolRecordId = :schoolRecordId', { schoolRecordId })
      .andWhere('response.isComplete = :isComplete', { isComplete: true })
      .orderBy('response.createdAt', 'DESC')
      .getMany();
  }

  // Transfer school record ownership
  async transferSchoolRecordOwnership(
    recordId: string,
    newOwnerId: string,
    actorId?: string,
  ): Promise<SchoolRecord> {
    const record = await this.schoolRecordRepository.findOne({
      where: { id: recordId },
    });
    if (!record) {
      throw new NotFoundException('School record not found');
    }
    // Only the current owner or admin-tier roles may transfer ownership.
    if (actorId && record.createdById !== actorId) {
      const fullUser = await this.usersService.findOneById(actorId);
      const roles = fullUser?.roles?.map((r) => r.name) ?? [];
      if (!this.isAdminRole(roles)) {
        throw new ForbiddenException(
          'Only the record owner or an administrator can transfer ownership',
        );
      }
    }
    // The target must be a real, active account — otherwise records could be
    // silently handed to a deleted/nonexistent user id.
    const target = await this.usersService.findActiveUserById(newOwnerId);
    if (!target) {
      throw new BadRequestException('Target owner not found or deactivated');
    }
    record.createdById = newOwnerId;
    return this.schoolRecordRepository.save(record);
  }
}
