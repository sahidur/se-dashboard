import {
  Injectable,
  Optional,
  NotFoundException,
  ConflictException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In, IsNull, EntityManager } from 'typeorm';
import { likeContains } from '../common/utils/like-utils';
import { Student, StudentStatus, StudentGender } from './entities/student.entity';
import { StudentEnrollment } from './entities/student-enrollment.entity';
import { SchoolClass } from './entities/school-class.entity';
import { SchoolSection } from './entities/section.entity';
import { DcSchool } from '../data-collection/entities/dc-school.entity';
import {
  FeeReconcileService,
  ReconcileSummary,
  DropoutCutoffSummary,
} from '../fee-collection/fee-reconcile.service';
import { isAdmissionRulesEnabled, toDateOnly } from '../fee-management/fee-calculation';
import { UsersService } from '../users/users.service';
import {
  CreateClassDto,
  UpdateClassDto,
  CreateSectionDto,
  UpdateSectionDto,
  CreateStudentDto,
  UpdateStudentDto,
  PromoteStudentsDto,
  PromotionPreviewDto,
  TransferStudentDto,
  ListStudentsQueryDto,
  BulkUploadStudentsDto,
} from './dto/student.dto';

export interface BulkRowResult {
  row: number;
  name: string;
  admissionNumber?: string;
  error: string;
}

interface BulkStudentFields {
  name: string;
  rollNumber?: number;
  gender?: StudentGender;
  dateOfBirth?: string;
  admissionDate?: string;
  guardianName?: string;
  guardianPhone?: string;
  address?: string;
  referenceNumber?: string;
  birthCertificateId?: string;
  religion?: string;
  studentType?: 'new' | 'existing';
}

@Injectable()
export class StudentsService {
  private readonly logger = new Logger(StudentsService.name);

  constructor(
    @InjectRepository(Student)
    private readonly studentsRepo: Repository<Student>,
    @InjectRepository(StudentEnrollment)
    private readonly enrollmentsRepo: Repository<StudentEnrollment>,
    @InjectRepository(SchoolClass)
    private readonly classesRepo: Repository<SchoolClass>,
    @InjectRepository(SchoolSection)
    private readonly sectionsRepo: Repository<SchoolSection>,
    @InjectRepository(DcSchool)
    private readonly dcSchoolsRepo: Repository<DcSchool>,
    @Optional()
    private readonly feeReconcile?: FeeReconcileService,
    @Optional()
    private readonly usersService?: UsersService,
  ) {}

  /**
   * Keeps `dc_schools.total_students` truthful: the school's student counter
   * is derived from the registered (non soft-deleted) student list, never
   * from a manual entry. Called inside the caller's transaction when one is
   * available.
   */
  private async syncSchoolStudentCount(
    manager: EntityManager,
    schoolId?: string | null,
  ): Promise<void> {
    if (!schoolId) return;
    const total = await manager.count(Student, { where: { schoolId } });
    await manager.update(DcSchool, schoolId, { totalStudents: total });
  }

  /**
   * Creates or updates the enrollment row for (student, school, year).
   * Soft-deleted tombstones are revived — the unique index includes them, so
   * a plain insert after a recycle-bin delete would throw 23505.
   */
  private async upsertEnrollment(
    manager: EntityManager,
    data: {
      studentId: string;
      schoolId: string;
      academicYearId: string;
      classId?: string | null;
      sectionId?: string | null;
      rollNumber?: number | null;
      status?: StudentStatus;
      statusDate?: Date | null;
      statusComment?: string | null;
      createdById?: string | null;
    },
  ): Promise<StudentEnrollment> {
    let enrollment = await manager.findOne(StudentEnrollment, {
      where: {
        studentId: data.studentId,
        schoolId: data.schoolId,
        academicYearId: data.academicYearId,
      },
      withDeleted: true,
    });
    if (!enrollment) {
      enrollment = manager.create(StudentEnrollment, {
        ...data,
        status: data.status ?? StudentStatus.ACTIVE,
      });
    } else {
      enrollment.deletedAt = null;
      enrollment.classId = data.classId ?? null;
      enrollment.sectionId = data.sectionId ?? null;
      enrollment.rollNumber = data.rollNumber ?? null;
      enrollment.status = data.status ?? StudentStatus.ACTIVE;
      enrollment.statusDate = data.statusDate ?? null;
      enrollment.statusComment = data.statusComment ?? null;
    }
    return manager.save(StudentEnrollment, enrollment);
  }

  /**
   * Mirrors the student profile row's CURRENT state into its enrollment row
   * for the current academic year (registration / profile edits). The student
   * row stays the single source of truth for "where the student is now";
   * enrollments for PAST years are never touched here.
   *
   * `transferred` maps to ACTIVE on the current school's enrollment: the
   * transfer event itself is recorded as the closed 'transferred' row on the
   * school the student LEFT, while the receiving school counts the student as
   * actively enrolled from that year on.
   */
  private async enrollFromStudent(
    manager: EntityManager,
    student: Student,
    userId?: string,
  ): Promise<void> {
    if (!student.academicYearId) return;
    // A 'transferred' marker on the profile describes the transfer EVENT (the
    // closed row lives on the school the student left); at the school the
    // student currently attends the enrollment is simply active.
    const transferred = student.status === StudentStatus.TRANSFERRED;
    await this.upsertEnrollment(manager, {
      studentId: student.id,
      schoolId: student.schoolId,
      academicYearId: student.academicYearId,
      classId: student.classId ?? null,
      sectionId: student.sectionId ?? null,
      rollNumber: student.rollNumber ?? null,
      status: transferred ? StudentStatus.ACTIVE : student.status,
      statusDate: transferred ? null : (student.statusDate ?? null),
      statusComment: transferred ? null : (student.statusComment ?? null),
      createdById: userId ?? null,
    });
  }

  /**
   * Re-applies the admission-date fee rules to one student inside the caller's
   * transaction. No-op until FEE_ADMISSION_RULES=on.
   */
  private async reconcileFees(
    manager: EntityManager,
    studentId: string,
    userId?: string,
  ): Promise<ReconcileSummary | undefined> {
    if (!this.feeReconcile || !isAdmissionRulesEnabled()) return undefined;
    const result = await this.feeReconcile.reconcileStudent(
      studentId,
      { actorId: userId ?? null },
      manager,
    );
    return result.summary;
  }

  // ---------- Classes ----------

  async createClass(dto: CreateClassDto): Promise<SchoolClass> {
    const duplicate = await this.classesRepo.findOne({
      where: {
        schoolId: dto.schoolId,
        name: dto.name,
        deletedAt: IsNull(),
      },
      withDeleted: true,
    });
    if (duplicate && !duplicate.deletedAt) {
      throw new ConflictException(
        `Class "${dto.name}" already exists for this school`,
      );
    }
    return this.classesRepo.save(this.classesRepo.create(dto));
  }

  findClasses(schoolId: string, activeOnly = false): Promise<SchoolClass[]> {
    return this.classesRepo.find({
      where: {
        schoolId,
        ...(activeOnly ? { isActive: true, deletedAt: IsNull() } : {}),
      },
      relations: ['sections'],
      order: { sequence: 'ASC', name: 'ASC' },
    });
  }

  async updateClass(id: string, dto: UpdateClassDto): Promise<SchoolClass> {
    const schoolClass = await this.classesRepo.findOne({ where: { id } });
    if (!schoolClass) throw new NotFoundException('Class not found');
    Object.assign(schoolClass, dto);
    return this.classesRepo.save(schoolClass);
  }

  async removeClass(id: string): Promise<void> {
    const schoolClass = await this.classesRepo.findOne({ where: { id } });
    if (!schoolClass) throw new NotFoundException('Class not found');
    const inUse = await this.studentsRepo.count({
      where: { classId: id, deletedAt: IsNull() },
    });
    if (inUse > 0) {
      throw new ConflictException(
        `Class is assigned to ${inUse} student(s). Deactivate it instead of deleting.`,
      );
    }
    await this.classesRepo.softRemove(schoolClass);
  }

  // ---------- Sections ----------

  async createSection(dto: CreateSectionDto): Promise<SchoolSection> {
    const schoolClass = await this.classesRepo.findOne({
      where: { id: dto.classId },
    });
    if (!schoolClass) throw new NotFoundException('Class not found');
    const duplicate = await this.sectionsRepo.findOne({
      where: { classId: dto.classId, name: dto.name, deletedAt: IsNull() },
    });
    if (duplicate) {
      throw new ConflictException(
        `Section "${dto.name}" already exists for this class`,
      );
    }
    return this.sectionsRepo.save(this.sectionsRepo.create(dto));
  }

  findSections(classId: string, activeOnly = false): Promise<SchoolSection[]> {
    return this.sectionsRepo.find({
      where: {
        classId,
        ...(activeOnly ? { isActive: true, deletedAt: IsNull() } : {}),
      },
      order: { name: 'ASC' },
    });
  }

  async updateSection(
    id: string,
    dto: UpdateSectionDto,
  ): Promise<SchoolSection> {
    const section = await this.sectionsRepo.findOne({ where: { id } });
    if (!section) throw new NotFoundException('Section not found');
    Object.assign(section, dto);
    return this.sectionsRepo.save(section);
  }

  async removeSection(id: string): Promise<void> {
    const section = await this.sectionsRepo.findOne({ where: { id } });
    if (!section) throw new NotFoundException('Section not found');
    const inUse = await this.studentsRepo.count({
      where: { sectionId: id, deletedAt: IsNull() },
    });
    if (inUse > 0) {
      throw new ConflictException(
        `Section is assigned to ${inUse} student(s). Deactivate it instead of deleting.`,
      );
    }
    await this.sectionsRepo.softRemove(section);
  }

  // ---------- Students ----------

  private async admissionPrefix(
    schoolId: string,
    academicYearName: string,
  ): Promise<string> {
    const school = await this.studentsRepo.manager
      .getRepository('DcSchool')
      .findOne({ where: { id: schoolId } });
    const schoolCode: string = school?.['code'] ?? 'SCH';
    return `${schoolCode}-${academicYearName}-`;
  }

  private async maxAdmissionSequence(
    schoolId: string,
    prefix: string,
  ): Promise<number> {
    const rows = await this.studentsRepo
      .createQueryBuilder('s')
      .select('s.admission_number', 'adm')
      .where('s.school_id = :schoolId', { schoolId })
      .andWhere('s.admission_number LIKE :prefix', { prefix: `${prefix}%` })
      .withDeleted()
      .getRawMany();
    let max = 0;
    for (const row of rows) {
      const seq = parseInt(row.adm.slice(prefix.length), 10);
      if (!isNaN(seq) && seq > max) max = seq;
    }
    return max;
  }

  private async nextAdmissionNumber(
    schoolId: string,
    academicYearName: string,
  ): Promise<string> {
    const prefix = await this.admissionPrefix(schoolId, academicYearName);
    const max = await this.maxAdmissionSequence(schoolId, prefix);
    return `${prefix}${String(max + 1).padStart(4, '0')}`;
  }

  async createStudent(
    dto: CreateStudentDto,
    userId: string,
  ): Promise<Student> {
    if (dto.classId) {
      const schoolClass = await this.classesRepo.findOne({ where: { id: dto.classId, schoolId: dto.schoolId } });
      if (!schoolClass) throw new BadRequestException('Selected class does not belong to the selected school');
    }
    if (dto.sectionId) {
      if (!dto.classId) {
        throw new BadRequestException('Section requires a class');
      }
      const section = await this.sectionsRepo.findOne({
        where: { id: dto.sectionId },
      });
      if (!section || section.classId !== dto.classId) {
        throw new BadRequestException(
          'Selected section does not belong to the selected class',
        );
      }
    }

    let yearName = String(new Date().getFullYear());
    if (dto.academicYearId) {
      const year = await this.studentsRepo.manager
        .getRepository('AcademicYear')
        .findOne({ where: { id: dto.academicYearId } });
      if (year) yearName = year.name;
    }

    const admissionNumber = await this.nextAdmissionNumber(
      dto.schoolId,
      yearName,
    );

    if (dto.studentType && !dto.academicYearId) {
      throw new BadRequestException('Select an academic year to set the student type');
    }
    const { studentType, ...rest } = dto;

    return this.studentsRepo.manager.transaction(async (manager) => {
      const saved = await manager.save(
        manager.create(Student, {
          ...rest,
          dateOfBirth: dto.dateOfBirth ?? undefined,
          admissionDate: dto.admissionDate ?? undefined,
          studentType: studentType ?? null,
          studentTypeAcademicYearId: studentType ? dto.academicYearId : null,
          admissionNumber,
          createdById: userId,
        }),
      );
      const feeReconcile = await this.reconcileFees(manager, saved.id, userId);
      await this.syncSchoolStudentCount(manager, saved.schoolId);
      await this.enrollFromStudent(manager, saved, userId);
      return feeReconcile ? Object.assign(saved, { feeReconcile }) : saved;
    });
  }

  async listStudents(query: ListStudentsQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    // Year-scoped mode: the filter asks "who was enrolled HERE in that year" —
    // answered from the enrollment history, not the student's mutable current
    // class. Grade/section/roll/status for that year come from the enrollment.
    const yearScoped = !!query.academicYearId;

    if (yearScoped) {
      const enrQb = this.enrollmentsRepo
        .createQueryBuilder('enr')
        .innerJoin(
          'enr.student',
          'stu',
          'stu.deleted_at IS NULL',
        )
        // The DISTINCT pagination wrapper requires the ORDER BY columns to be
        // part of the inner SELECT — roll/name/id of the joined student.
        .addSelect('stu.id')
        .addSelect('stu.name')
        .leftJoinAndSelect('enr.schoolClass', 'enrClass')
        .leftJoinAndSelect('enr.section', 'enrSection')
        .where('enr.academicYearId = :enrYearId', { enrYearId: query.academicYearId })
        .skip((page - 1) * limit)
        .take(limit);
      // The school filter matches the ENROLLMENT's school: a student who
      // transferred out mid-year still appears in the old school's year view
      // (their current profile school_id already points at the new school).
      if (query.schoolId) enrQb.andWhere('enr.schoolId = :enrSchoolId', { enrSchoolId: query.schoolId });
      if (query.classId) enrQb.andWhere('enr.classId = :classId', { classId: query.classId });
      if (query.sectionId) enrQb.andWhere('enr.sectionId = :sectionId', { sectionId: query.sectionId });
      if (query.status) enrQb.andWhere('enr.status = :status', { status: query.status });
      if (query.search) {
        enrQb.andWhere(
          '(stu.name ILIKE :search OR stu.guardian_name ILIKE :search OR stu.guardian_phone ILIKE :search OR stu.admission_number ILIKE :search OR stu.reference_number ILIKE :search)',
          { search: likeContains(query.search) },
        );
      }
      // Class lists read top-to-bottom by roll: 1, 2, 3… Students without a
      // roll go last (name-ordered); the id tiebreaker keeps pagination stable.
      enrQb
        .orderBy('enr.rollNumber', 'ASC', 'NULLS LAST')
        .addOrderBy('stu.name', 'ASC')
        .addOrderBy('stu.id', 'ASC');

      const [enrollments, total] = await enrQb.getManyAndCount();
      const studentIds = enrollments.map((e) => e.studentId);
      const students = studentIds.length
        ? await this.studentsRepo.find({
            where: { id: In(studentIds) },
            relations: ['schoolClass', 'section', 'academicYear'],
          })
        : [];
      const studentById = new Map(students.map((s) => [s.id, s]));
      const items = enrollments.map((enrollment) => {
        const student = studentById.get(enrollment.studentId);
        return student ? { ...student, yearEnrollment: enrollment } : null;
      }).filter(Boolean);
      return { items, total, page, limit };
    }

    const qb = this.studentsRepo
      .createQueryBuilder('student')
      .leftJoinAndSelect('student.schoolClass', 'schoolClass')
      .leftJoinAndSelect('student.section', 'section')
      .leftJoinAndSelect('student.academicYear', 'academicYear')
      .where('student.deleted_at IS NULL')
      .skip((page - 1) * limit)
      .take(limit)
      // Class lists read top-to-bottom by roll: 1, 2, 3… Students without a
      // roll go last (name-ordered); the id tiebreaker keeps pagination
      // stable when rolls repeat or are missing. NOTE: orderBy must use
      // PROPERTY names — with take/skip pagination TypeORM resolves them
      // against entity metadata for its DISTINCT wrapper; raw column names
      // crash it (empty student list).
      .orderBy('student.rollNumber', 'ASC', 'NULLS LAST')
      .addOrderBy('student.name', 'ASC')
      .addOrderBy('student.id', 'ASC');

    if (query.schoolId) qb.andWhere('student.school_id = :schoolId', { schoolId: query.schoolId });
    if (query.classId) qb.andWhere('student.class_id = :classId', { classId: query.classId });
    if (query.sectionId) qb.andWhere('student.section_id = :sectionId', { sectionId: query.sectionId });
    if (query.status) qb.andWhere('student.status = :status', { status: query.status });
    if (query.search) {
      qb.andWhere(
        '(student.name ILIKE :search OR student.guardian_name ILIKE :search OR student.guardian_phone ILIKE :search OR student.admission_number ILIKE :search OR student.reference_number ILIKE :search)',
        { search: likeContains(query.search) },
      );
    }

    const [items, total] = await qb.getManyAndCount();
    return { items, total, page, limit };
  }

  async findStudent(id: string): Promise<Student> {
    const student = await this.studentsRepo.findOne({
      where: { id },
      relations: ['school', 'schoolClass', 'section', 'academicYear'],
    });
    if (!student) throw new NotFoundException('Student not found');
    return student;
  }

  async updateStudent(id: string, dto: UpdateStudentDto, userId?: string): Promise<Student> {
    const student = await this.findStudent(id);
    if (dto.classId) {
      const schoolClass = await this.classesRepo.findOne({ where: { id: dto.classId, schoolId: student.schoolId } });
      if (!schoolClass) throw new BadRequestException('Selected class does not belong to the selected school');
      if (!dto.sectionId && student.sectionId && dto.classId !== student.classId) {
        throw new BadRequestException('Select a section of the new class');
      }
    }
    if (dto.sectionId) {
      const classId = dto.classId ?? student.classId;
      const section = await this.sectionsRepo.findOne({
        where: { id: dto.sectionId },
      });
      if (!section || section.classId !== classId) {
        throw new BadRequestException(
          'Selected section does not belong to the selected class',
        );
      }
    }
    const before = {
      admissionDate: toDateOnly(student.admissionDate),
      classId: student.classId ?? null,
      academicYearId: student.academicYearId ?? null,
      status: student.status,
      statusDate: toDateOnly(student.statusDate),
      studentType: student.studentType ?? null,
      studentTypeAcademicYearId: student.studentTypeAcademicYearId ?? null,
    };

    const { studentType, ...rest } = dto;
    const oldSchoolId = student.schoolId;
    const oldAcademicYearId = student.academicYearId;
    Object.assign(student, rest);

    this.normalizeStatusDetails(student, dto, before.status);
    // Explicit new/existing marker. It belongs to one academic year, so a
    // marker left over from an earlier year is history: it is never cleared
    // by a form that shows the field as blank for the current year.
    if (studentType !== undefined) {
      const effectiveYear = student.academicYearId ?? null;
      const stale =
        !!before.studentType && before.studentTypeAcademicYearId !== effectiveYear;
      if (studentType === null) {
        if (!stale) {
          student.studentType = null;
          student.studentTypeAcademicYearId = null;
        }
      } else {
        if (!effectiveYear) {
          throw new BadRequestException('Select an academic year to set the student type');
        }
        student.studentType = studentType;
        student.studentTypeAcademicYearId = effectiveYear;
      }
    }

    const feeRelevantChange =
      before.admissionDate !== toDateOnly(student.admissionDate) ||
      before.classId !== (student.classId ?? null) ||
      before.academicYearId !== (student.academicYearId ?? null) ||
      before.status !== student.status ||
      before.studentType !== (student.studentType ?? null) ||
      before.studentTypeAcademicYearId !== (student.studentTypeAcademicYearId ?? null);

    // Dropout date set / moved / withdrawn: months after it are cancelled (or
    // brought back). Independent of the admission-date rules flag.
    const dropoutChange =
      (before.status === StudentStatus.DROPOUT || student.status === StudentStatus.DROPOUT) &&
      (before.status !== student.status || before.statusDate !== toDateOnly(student.statusDate));

    const admissionRulesChange =
      feeRelevantChange && !!this.feeReconcile && isAdmissionRulesEnabled();

    if (!this.feeReconcile || (!dropoutChange && !admissionRulesChange)) {
      const saved = await this.studentsRepo.save(student);
      await this.syncSchoolStudentCount(this.dcSchoolsRepo.manager, saved.schoolId);
      if (oldSchoolId && oldSchoolId !== saved.schoolId) {
        await this.syncSchoolStudentCount(this.dcSchoolsRepo.manager, oldSchoolId);
        await this.closeEnrollmentAtSchool(
          this.studentsRepo.manager,
          saved.id,
          oldSchoolId,
          oldAcademicYearId ?? saved.academicYearId,
        );
      }
      await this.enrollFromStudent(this.studentsRepo.manager, saved, userId);
      return saved;
    }
    // Admission date / type / class / year / dropout changed: recalculate the
    // student's dues in the same transaction so the two can never disagree.
    return this.studentsRepo.manager.transaction(async (manager) => {
      const saved = await manager.save(student);
      const dropoutFees = dropoutChange
        ? await this.feeReconcile!.applyDropoutCutoff(manager, id, { actorId: userId ?? null })
        : undefined;
      const feeReconcile = await this.reconcileFees(manager, id, userId);
      await this.syncSchoolStudentCount(manager, saved.schoolId);
      if (oldSchoolId && oldSchoolId !== saved.schoolId) {
        await this.syncSchoolStudentCount(manager, oldSchoolId);
        await this.closeEnrollmentAtSchool(
          manager,
          saved.id,
          oldSchoolId,
          oldAcademicYearId ?? saved.academicYearId,
        );
      }
      await this.enrollFromStudent(manager, saved, userId);
      const extra: { feeReconcile?: ReconcileSummary; dropoutFees?: DropoutCutoffSummary } = {};
      if (feeReconcile) extra.feeReconcile = feeReconcile;
      if (dropoutFees) extra.dropoutFees = dropoutFees;
      return Object.assign(saved, extra);
    });
  }

  private static readonly STATUS_WITH_DATE: Partial<Record<StudentStatus, string>> = {
    [StudentStatus.DROPOUT]: 'Dropout',
    [StudentStatus.TRANSFERRED]: 'Transfer',
    [StudentStatus.WITHDRAWN]: 'Withdrawal',
    [StudentStatus.GRADUATED]: 'Graduation',
  };

  /**
   * Dropout / transferred / withdrawn / graduated carry a date and a comment;
   * other statuses carry neither. Changing the status never inherits the
   * previous status's date or comment.
   */
  private normalizeStatusDetails(
    student: Student,
    dto: UpdateStudentDto,
    previousStatus: StudentStatus,
  ): void {
    const label = StudentsService.STATUS_WITH_DATE[student.status];
    if (!label) {
      student.statusDate = null;
      student.statusComment = null;
      return;
    }
    const statusChanged = previousStatus !== student.status;
    if (statusChanged) {
      if (dto.statusDate === undefined) student.statusDate = null;
      if (dto.statusComment === undefined) student.statusComment = null;
    }
    const date = toDateOnly(student.statusDate);
    if (statusChanged && !date) {
      throw new BadRequestException(`${label} date is required`);
    }
    const admission = toDateOnly(student.admissionDate);
    if (date && admission && date < admission) {
      throw new BadRequestException(`${label} date cannot be before the admission date`);
    }
    const comment = (student.statusComment ?? '').trim();
    student.statusComment = comment ? comment : null;
  }

  /**
   * Marks the student's enrollment at a school closed (`transferred`) — used
   * when the student leaves that school mid-way. Only an ACTIVE row is
   * closed; a dropout/withdrawn row keeps its own terminal status.
   */
  private async closeEnrollmentAtSchool(
    manager: EntityManager,
    studentId: string,
    schoolId: string,
    academicYearId?: string | null,
  ): Promise<void> {
    const where: any = { studentId, schoolId };
    if (academicYearId) where.academicYearId = academicYearId;
    const rows = await manager.find(StudentEnrollment, { where });
    for (const row of rows) {
      if (row.status !== StudentStatus.ACTIVE) continue;
      row.status = StudentStatus.TRANSFERRED;
      row.statusDate = new Date();
      row.statusComment = null;
      await manager.save(StudentEnrollment, row);
    }
  }

  async removeStudent(id: string): Promise<void> {
    const student = await this.findStudent(id);
    // Students with financial history must not be hard-deleted; the whole
    // entity is soft-deleted here, keeping all payments/fees intact.
    await this.studentsRepo.manager.transaction(async (manager) => {
      await manager.softRemove(student);
      // Enrollment rows join to the (soft-deleted) student in every year-
      // scoped count, but soft-deleting them too keeps the history rows
      // themselves out of the recycle bin's student view and any direct
      // enrollment queries.
      const enrollments = await manager.find(StudentEnrollment, {
        where: { studentId: id },
      });
      if (enrollments.length > 0) await manager.softRemove(StudentEnrollment, enrollments);
      await this.syncSchoolStudentCount(manager, student.schoolId);
    });
  }

  // ---------- Promotion / Transfer ----------

  async promote(dto: PromoteStudentsDto, userId?: string): Promise<Student[]> {
    if (dto.studentIds.length === 0) {
      throw new BadRequestException('No students selected');
    }
    const targetClass = await this.classesRepo.findOne({
      where: { id: dto.targetClassId },
    });
    if (!targetClass) throw new NotFoundException('Target class not found');
    const targetSection = await this.sectionsRepo.findOne({
      where: { id: dto.targetSectionId },
    });
    if (!targetSection || targetSection.classId !== dto.targetClassId) {
      throw new BadRequestException(
        'Target section does not belong to the target class',
      );
    }

    const students = await this.studentsRepo.find({
      where: { id: In(dto.studentIds), deletedAt: IsNull() },
    });
    if (students.length !== new Set(dto.studentIds).size) {
      throw new NotFoundException('One or more students not found');
    }
    if (students.some((student) => student.schoolId !== targetClass.schoolId)) {
      throw new BadRequestException('Students must belong to the target class school');
    }

    // All selected students must promote FROM the same academic year.
    const fromYearIds = new Set(
      students.map((s) => dto.fromAcademicYearId ?? s.academicYearId),
    );
    if (fromYearIds.has(undefined as unknown as string)) {
      throw new BadRequestException(
        'One or more students have no academic year to promote from',
      );
    }
    if (fromYearIds.size > 1) {
      throw new BadRequestException(
        'All selected students must be promoted from the same academic year',
      );
    }
    const fromYearId = [...fromYearIds][0] as string;

    // All-or-none eligibility: a non-active student can never be promoted.
    // (The preview endpoint surfaces these beforehand; this re-check guards
    // against status changes between preview and execute.)
    const fromEnrollments = await this.enrollmentsRepo.find({
      where: {
        studentId: In(students.map((s) => s.id)),
        schoolId: targetClass.schoolId,
        academicYearId: fromYearId,
      },
    });
    const enrollmentByStudent = new Map(fromEnrollments.map((e) => [e.studentId, e]));
    const blocked: string[] = [];
    for (const student of students) {
      const enrollment = enrollmentByStudent.get(student.id);
      const status = enrollment?.status ?? student.status;
      if (status !== StudentStatus.ACTIVE) {
        blocked.push(`${student.name}: current status is "${status}"`);
      }
    }
    if (blocked.length > 0) {
      throw new BadRequestException(
        `Promotion blocked — only active students can be promoted: ${blocked.slice(0, 5).join('; ')}` +
          (blocked.length > 5 ? ` (+${blocked.length - 5} more)` : ''),
      );
    }

    const sourceEnrollment = new Map(fromEnrollments.map((e) => [e.studentId, e]));
    return this.studentsRepo.manager.transaction(async (manager) => {
      const promoted: Student[] = [];
      for (const student of students) {
        student.classId = dto.targetClassId;
        student.sectionId = dto.targetSectionId;
        student.academicYearId = dto.targetAcademicYearId;
        student.status = StudentStatus.ACTIVE;
        const saved = await manager.save(student);
        // The FROM-year row is left untouched — history is preserved. The
        // target-year row is inserted (or updated when re-running promotion).
        await this.upsertEnrollment(manager, {
          studentId: saved.id,
          schoolId: saved.schoolId,
          academicYearId: dto.targetAcademicYearId,
          classId: dto.targetClassId,
          sectionId: dto.targetSectionId,
          rollNumber:
            sourceEnrollment.get(saved.id)?.rollNumber ?? (saved.rollNumber ?? null),
          status: StudentStatus.ACTIVE,
          statusDate: null,
          statusComment: null,
        });
        if (this.feeReconcile && isAdmissionRulesEnabled()) {
          await this.reconcileFees(manager, saved.id, userId);
        }
        promoted.push(saved);
      }
      return promoted;
    });
  }

  /**
   * Dry-run for the Promotion page: per-student from→to preview with
   * warnings. Read-only — never writes. The execute step re-validates
   * everything, so changes between preview and execute stay safe.
   */
  async previewPromotion(dto: PromotionPreviewDto) {
    const [targetClass, targetSection, fromYear, targetYear] = await Promise.all([
      this.classesRepo.findOne({ where: { id: dto.targetClassId } }),
      this.sectionsRepo.findOne({ where: { id: dto.targetSectionId } }),
      this.academicYearName(dto.fromAcademicYearId),
      this.academicYearName(dto.targetAcademicYearId),
    ]);
    if (!targetClass) throw new NotFoundException('Target class not found');
    if (!targetSection || targetSection.classId !== dto.targetClassId) {
      throw new BadRequestException('Target section does not belong to the target class');
    }
    // Note: from === target year is allowed — it is a class/section correction
    // within the same academic year (update-in-place, never a duplicate).

    const students = await this.studentsRepo.find({
      where: { id: In(dto.studentIds), deletedAt: IsNull() },
    });
    const fromEnrollments = await this.enrollmentsRepo.find({
      where: {
        studentId: In(dto.studentIds),
        schoolId: dto.schoolId,
        academicYearId: dto.fromAcademicYearId,
      },
      relations: ['schoolClass', 'section'],
    });
    const targetEnrollments = await this.enrollmentsRepo.find({
      where: {
        studentId: In(dto.studentIds),
        schoolId: dto.schoolId,
        academicYearId: dto.targetAcademicYearId,
      },
      relations: ['schoolClass', 'section'],
    });
    const fromByStudent = new Map(fromEnrollments.map((e) => [e.studentId, e]));
    const targetByStudent = new Map(targetEnrollments.map((e) => [e.studentId, e]));

    const rows = students.map((student) => {
      const from = fromByStudent.get(student.id) ?? null;
      const existingTarget = targetByStudent.get(student.id) ?? null;
      const warnings: string[] = [];
      let eligible = true;

      if (!from) {
        warnings.push('No enrollment record for the selected year — the target record will be created from the current profile');
      } else if (from.status !== StudentStatus.ACTIVE) {
        eligible = false;
        warnings.push(`Status is "${from.status}" — only active students can be promoted`);
      }
      if (student.schoolId !== dto.schoolId) {
        eligible = false;
        warnings.push('Student does not belong to this school');
      }
      let alreadyPromoted = false;
      let willUpdateExisting = false;
      if (existingTarget) {
        const sameTarget =
          existingTarget.classId === dto.targetClassId &&
          existingTarget.sectionId === dto.targetSectionId &&
          existingTarget.status === StudentStatus.ACTIVE;
        if (sameTarget) {
          alreadyPromoted = true;
          eligible = false;
          warnings.push('Already promoted to this class/section for the target year');
        } else {
          willUpdateExisting = true;
          warnings.push('Has an existing record for the target year — it will be updated');
        }
      }

      return {
        studentId: student.id,
        name: student.name,
        admissionNumber: student.admissionNumber,
        gender: student.gender,
        rollNumber: from?.rollNumber ?? student.rollNumber ?? null,
        fromClassName: from?.schoolClass?.name ?? null,
        fromSectionName: from?.section?.name ?? null,
        toClassName: targetClass.name,
        toSectionName: targetSection.name,
        currentStatus: from?.status ?? student.status,
        eligible,
        alreadyPromoted,
        willUpdateExisting,
        warnings,
      };
    });

    // Selected ids that matched no student at all are reported per-row.
    const foundIds = new Set(students.map((s) => s.id));
    for (const id of dto.studentIds) {
      if (!foundIds.has(id)) {
        rows.push({
          studentId: id,
          name: '(unknown student)',
          admissionNumber: null,
          gender: null,
          rollNumber: null,
          fromClassName: null,
          fromSectionName: null,
          toClassName: targetClass.name,
          toSectionName: targetSection.name,
          currentStatus: null,
          eligible: false,
          alreadyPromoted: false,
          willUpdateExisting: false,
          warnings: ['Student not found'],
        } as any);
      }
    }

    return {
      fromAcademicYear: fromYear,
      targetAcademicYear: targetYear,
      toClassName: targetClass.name,
      toSectionName: targetSection.name,
      counts: {
        total: rows.length,
        eligible: rows.filter((r) => r.eligible).length,
        blocked: rows.filter((r) => !r.eligible && !r.alreadyPromoted).length,
        alreadyPromoted: rows.filter((r) => r.alreadyPromoted).length,
        willUpdateExisting: rows.filter((r) => r.willUpdateExisting).length,
      },
      students: rows,
    };
  }

  /** Academic-year display name (cached per call) for preview output. */
  private async academicYearName(id: string): Promise<string | null> {
    const year = await this.studentsRepo.manager
      .getRepository('AcademicYear')
      .findOne({ where: { id } });
    return year?.name ?? null;
  }

  private isAdminRole(roles?: string[]): boolean {
    return roles?.includes('Super Admin') === true || roles?.includes('Admin') === true;
  }

  /**
   * Year-by-year grade history for the student profile. Cross-school scope:
   * the system hides a transferred-in student's records from schools the
   * caller cannot access (same rule as payment history) — enrollment rows of
   * other schools are filtered out for non-admin callers.
   */
  async listEnrollments(studentId: string, userId?: string, roles?: string[]) {
    const rows = await this.enrollmentsRepo.find({
      where: { studentId },
      relations: ['school', 'schoolClass', 'section', 'academicYear'],
    });
    if (!this.isAdminRole(roles)) {
      let allowed: Set<string> | null = null;
      if (this.usersService) {
        try {
          const assigned = await this.usersService.getSchools(userId ?? '');
          const created = await this.dcSchoolsRepo.find({
            where: { createdById: userId ?? '' },
            select: ['id'],
          });
          allowed = new Set([...assigned.map((s) => s.id), ...created.map((s) => s.id)]);
        } catch {
          allowed = null;
        }
      }
      if (!allowed) {
        // Fallback (no user directory available): only the student's CURRENT
        // school — the one the caller needed the scope guard to pass.
        const student = await this.studentsRepo.findOne({
          where: { id: studentId },
          select: ['id', 'schoolId'],
        });
        allowed = new Set(student ? [student.schoolId] : []);
      }
      const visible = rows.filter((r) => allowed!.has(r.schoolId));
      return this.mapEnrollmentHistory(visible);
    }
    return this.mapEnrollmentHistory(rows);
  }

  private mapEnrollmentHistory(rows: StudentEnrollment[]) {
    return rows
      .map((r) => ({
        id: r.id,
        academicYearId: r.academicYearId,
        academicYear: r.academicYear?.name ?? null,
        schoolId: r.schoolId,
        schoolName: r.school?.name ?? null,
        classId: r.classId,
        className: r.schoolClass?.name ?? null,
        sectionId: r.sectionId,
        sectionName: r.section?.name ?? null,
        rollNumber: r.rollNumber,
        status: r.status,
        statusDate: r.statusDate,
        statusComment: r.statusComment,
      }))
      .sort((a, b) => String(b.academicYear ?? '').localeCompare(String(a.academicYear ?? '')));
  }

  async transfer(id: string, dto: TransferStudentDto): Promise<Student> {
    const student = await this.findStudent(id);
    if (dto.targetSchoolId === student.schoolId) {
      throw new BadRequestException(
        'Target school must be different from the current school',
      );
    }
    // Capture BEFORE the assignments below — these describe where the
    // student is leaving from.
    const previousSchoolId = student.schoolId;
    const previousYearId = student.academicYearId;
    if (dto.targetClassId) {
      const targetClass = await this.classesRepo.findOne({ where: { id: dto.targetClassId, schoolId: dto.targetSchoolId } });
      if (!targetClass) throw new BadRequestException('Target class does not belong to the target school');
    }
    if (dto.targetSectionId) {
      if (!dto.targetClassId) throw new BadRequestException('Target section requires a target class');
      const section = await this.sectionsRepo.findOne({ where: { id: dto.targetSectionId, classId: dto.targetClassId } });
      if (!section) throw new BadRequestException('Target section does not belong to the target class');
    }
    // Fee/payment history stays attached to the student row; class/section
    // snapshots inside student_fees preserve the old financial records.
    Object.assign(student, {
      schoolId: dto.targetSchoolId,
      classId: dto.targetClassId ?? null,
      sectionId: dto.targetSectionId ?? null,
    });
    if (dto.targetAcademicYearId) {
      student.academicYearId = dto.targetAcademicYearId;
    }
    student.status = StudentStatus.TRANSFERRED;
    // This endpoint has no date/comment input: the transfer happens today.
    student.statusDate = new Date();
    student.statusComment = null;
    return this.studentsRepo.manager.transaction(async (manager) => {
      const saved = await manager.save(student);
      // Close the enrollment year at the school the student LEFT (if a row
      // exists there); the transfer trail stays visible in their history.
      await this.closeEnrollmentAtSchool(manager, saved.id, previousSchoolId, previousYearId);
      // Enroll at the receiving school for the (possibly new) academic year —
      // active there from that year on, so year-filtered counts stay correct.
      const newYearId = saved.academicYearId ?? previousYearId;
      if (newYearId) {
        await this.upsertEnrollment(manager, {
          studentId: saved.id,
          schoolId: saved.schoolId,
          academicYearId: newYearId,
          classId: saved.classId ?? null,
          sectionId: saved.sectionId ?? null,
          rollNumber: saved.rollNumber ?? null,
          status: StudentStatus.ACTIVE,
          statusDate: null,
          statusComment: null,
        });
      }
      await this.syncSchoolStudentCount(manager, saved.schoolId);
      if (previousSchoolId && previousSchoolId !== saved.schoolId) {
        await this.syncSchoolStudentCount(manager, previousSchoolId);
      }
      return saved;
    });
  }

  // ---------- Bulk upload ----------

  private normalizeGender(raw: string): StudentGender | null {
    const value = raw.trim().toLowerCase();
    if (!value) return null;
    if (['male', 'm', 'boy'].includes(value)) return StudentGender.MALE;
    if (['female', 'f', 'girl'].includes(value)) return StudentGender.FEMALE;
    if (['other'].includes(value)) return StudentGender.OTHER;
    return null;
  }

  private normalizeDate(raw: string): string | null {
    const value = raw.trim();
    if (!value) return null;
    const iso = value.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (iso) {
      return `${iso[1]}-${iso[2].padStart(2, '0')}-${iso[3].padStart(2, '0')}`;
    }
    // Excel serial date (a plain number, e.g. 45005)
    const serial = value.match(/^\d{5}(?:\.\d+)?$/);
    if (serial) {
      const date = new Date(Math.round((Number(value) - 25569) * 86400000));
      if (!isNaN(date.getTime())) return date.toISOString().slice(0, 10);
    }
    // DD/MM/YYYY or DD-MM-YYYY (spreadsheet exports in this region)
    const dmy = value.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
    if (dmy) {
      const day = Number(dmy[1]);
      const month = Number(dmy[2]);
      if (day >= 1 && day <= 31 && month >= 1 && month <= 12) {
        return `${dmy[3]}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      }
    }
    return null;
  }

  async bulkUploadStudents(
    dto: BulkUploadStudentsDto,
    userId: string,
  ): Promise<{ total: number; inserted: number; failed: BulkRowResult[]; errors: BulkRowResult[] }> {
    const school = await this.studentsRepo.manager
      .getRepository('DcSchool')
      .findOne({ where: { id: dto.schoolId } });
    if (!school) throw new NotFoundException('School not found');

    if (dto.classId) {
      const schoolClass = await this.classesRepo.findOne({
        where: { id: dto.classId, schoolId: dto.schoolId },
      });
      if (!schoolClass) {
        throw new BadRequestException('Selected class does not belong to the selected school');
      }
    }
    if (dto.sectionId) {
      if (!dto.classId) throw new BadRequestException('Section requires a class');
      const section = await this.sectionsRepo.findOne({
        where: { id: dto.sectionId },
      });
      if (!section || section.classId !== dto.classId) {
        throw new BadRequestException('Selected section does not belong to the selected class');
      }
    }

    let yearName = String(new Date().getFullYear());
    if (dto.academicYearId) {
      const year = await this.studentsRepo.manager
        .getRepository('AcademicYear')
        .findOne({ where: { id: dto.academicYearId } });
      if (!year) throw new NotFoundException('Academic year not found');
      yearName = year.name;
    }

    // Validate every row first; if anything is invalid, nothing is imported
    // and the caller gets the full per-row error list to fix and re-upload.
    const errors: BulkRowResult[] = [];
    const rows: { row: number; entity: BulkStudentFields }[] = [];

    dto.students.forEach((row, index) => {
      // +2: spreadsheet rows are 1-based and row 1 is the header
      const rowNo = index + 2;
      const fail = (error: string) => {
        errors.push({ row: rowNo, name: (row.name ?? '').trim(), error });
      };
      const name = (row.name ?? '').trim();
      if (!name) {
        fail('Name is required');
        return;
      }

      const entity: BulkStudentFields = { name };

      if (row.rollNumber != null && String(row.rollNumber).trim() !== '') {
        const roll = parseInt(String(row.rollNumber).trim(), 10);
        if (isNaN(roll) || roll < 1) {
          fail('Roll number must be a positive whole number');
          return;
        }
        entity.rollNumber = roll;
      }

      if (row.gender != null && row.gender.trim() !== '') {
        const gender = this.normalizeGender(row.gender);
        if (!gender) {
          fail(`Unknown gender "${row.gender.trim()}" — use Male, Female or Other`);
          return;
        }
        entity.gender = gender;
      }

      for (const [key, label] of [
        ['dateOfBirth', 'Date of birth'],
        ['admissionDate', 'Admission date'],
      ] as const) {
        const raw = row[key];
        if (raw != null && String(raw).trim() !== '') {
          const iso = this.normalizeDate(String(raw));
          if (!iso) {
            fail(`${label} is not a valid date — use YYYY-MM-DD, DD/MM/YYYY or a date cell`);
            return;
          }
          entity[key] = iso;
        }
      }

      for (const key of [
        'guardianName',
        'guardianPhone',
        'address',
        'referenceNumber',
        'birthCertificateId',
        'religion',
      ] as const) {
        const raw = row[key];
        if (raw != null && String(raw).trim() !== '') {
          entity[key] = String(raw).trim();
        }
      }

      if (row.studentType != null && String(row.studentType).trim() !== '') {
        const value = String(row.studentType).trim().toLowerCase();
        if (['new', 'n'].includes(value)) entity.studentType = 'new';
        else if (['existing', 'old', 'o', 'e'].includes(value)) entity.studentType = 'existing';
        else {
          fail(`Unknown student type "${String(row.studentType).trim()}" — use New or Old (or leave blank)`);
          return;
        }
        if (!dto.academicYearId) {
          fail('Student type needs an academic year selected for the import');
          return;
        }
      }

      rows.push({ row: rowNo, entity });
    });

    if (errors.length > 0) {
      return { total: dto.students.length, inserted: 0, failed: [], errors };
    }

    const prefix = await this.admissionPrefix(dto.schoolId, yearName);
    let sequence = await this.maxAdmissionSequence(dto.schoolId, prefix);
    const numbered = rows.map(({ row, entity }) => {
      sequence += 1;
      const admissionNumber = `${prefix}${String(sequence).padStart(4, '0')}`;
      const student = this.studentsRepo.create({
        ...entity,
        schoolId: dto.schoolId,
        academicYearId: dto.academicYearId,
        classId: dto.classId,
        sectionId: dto.sectionId,
        status: StudentStatus.ACTIVE,
        admissionNumber,
        studentTypeAcademicYearId: entity.studentType ? dto.academicYearId : undefined,
        createdById: userId,
      });
      return { row, student };
    });

    // Fast path: batched inserts. If a batch fails (e.g. a concurrent request
    // grabbed an admission number), fall back to row-by-row so only the
    // genuinely broken rows are reported.
    const failed: BulkRowResult[] = [];
    let inserted = 0;
    const CHUNK_SIZE = 200;
    for (let i = 0; i < numbered.length; i += CHUNK_SIZE) {
      const chunk = numbered.slice(i, i + CHUNK_SIZE);
      try {
        await this.studentsRepo.insert(chunk.map((c) => c.student));
        inserted += chunk.length;
      } catch {
        for (const { row, student } of chunk) {
          try {
            await this.studentsRepo.insert(student);
            inserted += 1;
          } catch {
            failed.push({
              row,
              name: student.name,
              admissionNumber: student.admissionNumber,
              error: `Could not save (admission number ${student.admissionNumber} may conflict) — retry this row`,
            });
          }
        }
      }
    }

    // Late admissions get the months their class already has. Failures here
    // must not undo an import that is already committed - they are logged and
    // the dues can be re-applied per student.
    if (inserted > 0) {
      await this.syncSchoolStudentCount(this.dcSchoolsRepo.manager, dto.schoolId);
      // Enrollment history rows for every imported student (the roster's
      // first academic year). Non-fatal: a failure is logged, not thrown.
      if (dto.academicYearId) {
        try {
          const savedStudents = await this.studentsRepo.find({
            where: {
              schoolId: dto.schoolId,
              admissionNumber: In(numbered.map((n) => n.student.admissionNumber)),
            },
            select: ['id', 'schoolId', 'classId', 'sectionId', 'rollNumber'],
          });
          const rows = savedStudents.map((s) =>
            this.enrollmentsRepo.create({
              studentId: s.id,
              schoolId: s.schoolId,
              academicYearId: dto.academicYearId!,
              classId: s.classId ?? null,
              sectionId: s.sectionId ?? null,
              rollNumber: s.rollNumber ?? null,
              status: StudentStatus.ACTIVE,
              createdById: userId,
            }),
          );
          if (rows.length > 0) await this.enrollmentsRepo.save(rows, { chunk: 200 });
        } catch (error) {
          this.logger.warn(
            `Enrollment rows after bulk upload failed: ${(error as Error)?.message ?? error}`,
          );
        }
      }
    }
    if (inserted > 0 && this.feeReconcile && isAdmissionRulesEnabled()) {
      const saved = await this.studentsRepo.find({
        where: {
          schoolId: dto.schoolId,
          admissionNumber: In(numbered.map((n) => n.student.admissionNumber)),
        },
        select: ['id'],
      });
      for (const s of saved) {
        try {
          await this.feeReconcile.reconcileStudent(s.id, { actorId: userId });
        } catch (error) {
          this.logger.warn(
            `Fee reconcile after bulk upload failed for student ${s.id}: ${(error as Error)?.message ?? error}`,
          );
        }
      }
    }

    return { total: dto.students.length, inserted, failed, errors: [] };
  }
}
