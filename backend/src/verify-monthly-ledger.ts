/**
 * One-off verification of the new paginated monthly ledger endpoint.
 * Picks a real school + the current academic year, then exercises:
 *  - no month filter  -> rows across all months, paginated, totals cover ALL rows
 *  - month filter     -> only that month
 *  - class filter     -> narrowed scope
 *  - search           -> server-side student search
 *  - pagination       -> page 2 differs from page 1, page clamping works
 *
 * Run: npm run verify:monthly-ledger
 */
import { NestFactory } from '@nestjs/core';
import { DataSource, In } from 'typeorm';
import { AppModule } from './app.module';
import { FeeCollectionService } from './fee-collection/fee-collection.service';
import { DcSchool } from './data-collection/entities/dc-school.entity';
import { AcademicYear } from './fee-management/entities/academic-year.entity';
import { StudentFee } from './fee-collection/entities/student-fee.entity';

async function run() {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn'],
  });

  try {
    const service = app.get(FeeCollectionService);
    const ds = app.get(DataSource);
    const schools = await ds.getRepository(DcSchool).find({ take: 3 });
    const years = await ds.getRepository(AcademicYear).find({ order: { name: 'DESC' }, take: 5 });

    for (const school of schools) {
      const year =
        years.find((y) => y.name === String(new Date().getFullYear())) ?? years[0];
      if (!year) continue;

      console.log(`\n=== School ${school.name} • year ${year.name} ===`);

      // 1. All months, page 1
      const all = await service.monthlyLedger({
        schoolId: school.id,
        academicYearId: year.id,
        page: 1,
        pageSize: 25,
      });
      const monthsListed = [...new Set(all.rows.map((r) => r.fee?.month).filter(Boolean))];
      console.log(
        `all-months view: total=${all.total} pages=${all.totalPages} pageRows=${all.rows.length} ` +
          `monthsOnPage=${monthsListed.join(',')} notGenerated=${all.rows.filter((r) => !r.fee).length}`,
      );
      console.log(
        `totals(ALL filtered rows): base=${all.totals.base} discount=${all.totals.discount} ` +
          `payable=${all.totals.payable} paid=${all.totals.paid} due=${all.totals.due} prevDue=${all.totals.prev}`,
      );

      // 2. Page 2 must differ from page 1 when there is more data
      if (all.totalPages > 1) {
        const p2 = await service.monthlyLedger({
          schoolId: school.id,
          academicYearId: year.id,
          page: 2,
          pageSize: 25,
        });
        const overlap = all.rows.some((a) =>
          p2.rows.some((b) => a.student.id === b.student.id && a.fee?.id === b.fee?.id),
        );
        console.log(`page2: rows=${p2.rows.length} overlapsWithPage1=${overlap}`);
      }

      // 3. Month filter
      const feb = await service.monthlyLedger({
        schoolId: school.id,
        academicYearId: year.id,
        month: 2,
        page: 1,
        pageSize: 25,
      });
      const wrongMonth = feb.rows.filter((r) => r.fee && r.fee.month !== 2).length;
      console.log(
        `month=2 filter: total=${feb.total} rows=${feb.rows.length} wrongMonthRows=${wrongMonth} ` +
          `payable=${feb.totals.payable}`,
      );

      // 4. Class filter (first class that has fees)
      const feeSample = await ds.getRepository(StudentFee).findOne({
        where: { schoolId: school.id, academicYearId: year.id },
      });
      if (feeSample?.classId) {
        const byClass = await service.monthlyLedger({
          schoolId: school.id,
          academicYearId: year.id,
          classId: feeSample.classId,
          page: 1,
          pageSize: 500,
        });
        console.log(`class filter: total=${byClass.total} (school-wide was ${all.total})`);
      }

      // 5. Search
      if (all.rows.length > 0) {
        const needle = all.rows[0].student.name.split(' ')[0];
        const searched = await service.monthlyLedger({
          schoolId: school.id,
          academicYearId: year.id,
          search: needle,
          page: 1,
          pageSize: 500,
        });
        const allMatch = searched.rows.every((r) =>
          r.student.name.toLowerCase().includes(needle.toLowerCase()),
        );
        console.log(
          `search="${needle}": total=${searched.total} allRowsMatch=${allMatch} ` +
            `(unfiltered was ${all.total})`,
        );
      }

      // 6. Page beyond the end clamps back
      const beyond = await service.monthlyLedger({
        schoolId: school.id,
        academicYearId: year.id,
        page: 9999,
        pageSize: 25,
      });
      console.log(`page=9999 clamps to page=${beyond.page} of ${beyond.totalPages}`);
    }
    console.log('\n✅ Ledger verification complete.');
  } catch (error) {
    console.error('❌ Verification failed:', error);
    process.exitCode = 1;
  } finally {
    await app.close();
  }
}

run();
