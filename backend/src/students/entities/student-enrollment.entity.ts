import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  Index,
  Unique,
  JoinColumn,
  ManyToOne,
  CreateDateColumn,
  UpdateDateColumn,
  DeleteDateColumn,
} from 'typeorm';
import { Student, StudentStatus } from './student.entity';
import { DcSchool } from '../../data-collection/entities/dc-school.entity';
import { SchoolClass } from './school-class.entity';
import { SchoolSection } from './section.entity';
import { AcademicYear } from '../../fee-management/entities/academic-year.entity';
import { User } from '../../users/entities/user.entity';

/**
 * One row per student per academic year: the grade/class the student was in
 * during that year. Promotion INSERTS a new row (history is never overwrit-
 * ten); the student profile row keeps pointing at the CURRENT year so every
 * existing "current grade" consumer keeps working.
 *
 * Uniqueness is per (student, school, year): a mid-year transfer to another
 * school legitimately produces two rows for the same year (the old school's
 * closed 'transferred' row and the new school's 'active' row), each counting
 * only inside its own school's year-filtered views.
 *
 * Any future per-student, year-specific feature (attendance, class marking,
 * exam records...) must anchor to this table (student_id + academic_year_id)
 * instead of the student row's mutable "current class", so historical records
 * keep resolving to the grade the student was in at that time.
 */
@Entity('edu_student_enrollments')
@Unique('uq_enrollment_student_school_year', ['studentId', 'schoolId', 'academicYearId'])
@Index('idx_enrollment_school_year', ['schoolId', 'academicYearId'])
export class StudentEnrollment {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @ManyToOne(() => Student, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'student_id' })
  @Index('idx_enrollment_student')
  student: Student;

  @Column({ name: 'student_id' })
  studentId: string;

  @ManyToOne(() => DcSchool, { nullable: false })
  @JoinColumn({ name: 'school_id' })
  school: DcSchool;

  @Column({ name: 'school_id' })
  schoolId: string;

  @ManyToOne(() => AcademicYear, { nullable: false })
  @JoinColumn({ name: 'academic_year_id' })
  academicYear: AcademicYear;

  @Column({ name: 'academic_year_id' })
  academicYearId: string;

  @ManyToOne(() => SchoolClass, { nullable: true })
  @JoinColumn({ name: 'class_id' })
  schoolClass: SchoolClass | null;

  @Column({ name: 'class_id', nullable: true })
  classId: string | null;

  @ManyToOne(() => SchoolSection, { nullable: true })
  @JoinColumn({ name: 'section_id' })
  section: SchoolSection | null;

  @Column({ name: 'section_id', nullable: true })
  sectionId: string | null;

  @Column({ name: 'roll_number', type: 'int', nullable: true })
  rollNumber: number | null;

  @Column({ type: 'enum', enum: StudentStatus, default: StudentStatus.ACTIVE })
  status: StudentStatus;

  // Effective date when status != active (dropout / transferred / ...). NULL
  // for active/inactive — mirrors the student row's status fields.
  @Column({ name: 'status_date', type: 'date', nullable: true })
  statusDate: Date | null;

  @Column({ name: 'status_comment', type: 'text', nullable: true })
  statusComment: string | null;

  @ManyToOne(() => User, { nullable: true })
  @JoinColumn({ name: 'created_by_id' })
  createdBy: User | null;

  @Column({ name: 'created_by_id', nullable: true })
  createdById: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;

  @DeleteDateColumn({ name: 'deleted_at' })
  deletedAt: Date | null;
}
