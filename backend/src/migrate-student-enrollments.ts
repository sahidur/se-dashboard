/**
 * Backfills edu_student_enrollments — one enrollment row per registered
 * student, derived from the student profile's current academic year + class.
 *
 * Safe to re-run (idempotent): existing rows are skipped, soft-deleted
 * tombstones are revived. Run after deploying the enrollment feature:
 *   npm run build && npm run migrate:student-enrollments
 */
import { NestFactory } from '@nestjs/core';
import { getDataSourceToken } from '@nestjs/typeorm';
import { AppModule } from './app.module';

async function main() {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: false });
  const ds = app.get(getDataSourceToken());

  // Every non-deleted student gets a row for their profile's current academic
  // year, mirroring the profile's class/section/roll/status.
  const inserted = await ds.query(`
    WITH existing AS (
      SELECT student_id, school_id, academic_year_id
      FROM bep.edu_student_enrollments
      WHERE deleted_at IS NULL
    )
    INSERT INTO bep.edu_student_enrollments
      (student_id, school_id, academic_year_id, class_id, section_id,
       roll_number, status, status_date, status_comment, created_at, updated_at)
    SELECT s.id, s.school_id, s.academic_year_id, s.class_id, s.section_id,
           s.roll_number, s.status::text::bep.edu_student_enrollments_status_enum,
           s.status_date, s.status_comment, now(), now()
    FROM bep.edu_students s
    LEFT JOIN existing e
      ON e.student_id = s.id AND e.school_id = s.school_id
      AND e.academic_year_id = s.academic_year_id
    WHERE s.deleted_at IS NULL
      AND s.academic_year_id IS NOT NULL
      AND e.student_id IS NULL
    RETURNING id`);

  // Revive soft-deleted tombstones whose student is still registered.
  const revived = await ds.query(`
    UPDATE bep.edu_student_enrollments e
    SET deleted_at = NULL, updated_at = now()
    FROM bep.edu_students s
    WHERE s.id = e.student_id AND s.deleted_at IS NULL
      AND e.deleted_at IS NOT NULL
    RETURNING e.id AS id`);

  const total = await ds.query(`
    SELECT COUNT(*)::int AS n FROM bep.edu_student_enrollments WHERE deleted_at IS NULL`);
  const students = await ds.query(`
    SELECT COUNT(*)::int AS n FROM bep.edu_students
    WHERE deleted_at IS NULL AND academic_year_id IS NOT NULL`);
  console.log(`[enrollment-backfill] inserted: ${Array.isArray(inserted) ? inserted.length : inserted.rowCount}, revived: ${Array.isArray(revived) ? revived.length : revived.rowCount}`);
  console.log(`[enrollment-backfill] enrollment rows: ${total[0].n}, eligible students: ${students[0].n}`);

  await app.close();
  if (Number(total[0].n) !== Number(students[0].n)) {
    console.error('[enrollment-backfill] MISMATCH — investigate before relying on year-scoped counts');
    process.exit(1);
  }
  console.log('[enrollment-backfill] OK');
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
