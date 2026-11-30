/**
 * One-off migration: renames the teacher designation "Assistant Teacher"
 * to "Teacher" across all existing rows in `dc_teacher_individual`
 * (Teachers' Information form).
 *
 * Exact-match only — "Assistant Head Teacher" rows are untouched.
 *
 * Run: npm run migrate:teacher-designation
 */
import { NestFactory } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { AppModule } from './app.module';
import { DcTeacherIndividual } from './data-collection/entities/dc-teacher-individual.entity';

async function run() {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn'],
  });

  try {
    const dataSource = app.get(DataSource);
    const repo = dataSource.getRepository(DcTeacherIndividual);

    const affected = await repo.count({ where: { designation: 'Assistant Teacher' } });
    console.log(`Found ${affected} teacher record(s) with designation "Assistant Teacher"`);

    if (affected === 0) {
      console.log('Nothing to update.');
      return;
    }

    await dataSource
      .createQueryBuilder()
      .update(DcTeacherIndividual)
      .set({ designation: 'Teacher' })
      .where('designation = :designation', { designation: 'Assistant Teacher' })
      .execute();

    console.log(`✅ Renamed "Assistant Teacher" → "Teacher" for ${affected} record(s)`);

    const remaining = await repo.count({ where: { designation: 'Assistant Teacher' } });
    console.log(remaining === 0 ? '🎉 Migration completed!' : `❌ ${remaining} record(s) still hold the old value`);
  } catch (error) {
    console.error('❌ Migration failed:', error);
    process.exitCode = 1;
  } finally {
    await app.close();
  }
}

run();
