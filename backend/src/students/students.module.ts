import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { StudentsService } from './students.service';
import { StudentsController } from './students.controller';
import { Student } from './entities/student.entity';
import { StudentEnrollment } from './entities/student-enrollment.entity';
import { SchoolClass } from './entities/school-class.entity';
import { SchoolSection } from './entities/section.entity';
import { DcSchool } from '../data-collection/entities/dc-school.entity';
import { AcademicYear } from '../fee-management/entities/academic-year.entity';
import { UsersModule } from '../users/users.module';
import { FeeCollectionModule } from '../fee-collection/fee-collection.module';
import { SchoolScopeGuard } from './school-scope.guard';

@Module({
  imports: [
    TypeOrmModule.forFeature([Student, StudentEnrollment, SchoolClass, SchoolSection, DcSchool, AcademicYear]),
    UsersModule,
    FeeCollectionModule,
  ],
  controllers: [StudentsController],
  providers: [StudentsService, SchoolScopeGuard],
  exports: [StudentsService],
})
export class StudentsModule {}
