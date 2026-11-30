/**
 * One-off verification + remediation for the discount-on-partial-month bug.
 *
 * The recalculation used to skip PARTIALLY-paid months (paidAmount > 0), so a
 * discount added to the student profile after generation — e.g. an Admission
 * Fee discount for a student admitted in February whose other heads were
 * already collected — never reached the generated invoice, no matter how
 * often "Refresh Fee" was clicked.
 *
 * This script:
 *  1. Reports every PARTIAL invoice whose uncollected head has an active
 *     head-level discount that SHOULD have applied (proof of the bug's reach).
 *  2. Runs the fixed recalculateStudentFees for those students.
 *  3. Reports the before/after discount & payable per affected invoice.
 *
 * Run: npm run verify:discount-recalc
 */
import { NestFactory } from '@nestjs/core';
import { In, IsNull } from 'typeorm';
import { AppModule } from './app.module';
import { FeeCollectionService } from './fee-collection/fee-collection.service';
import { StudentFee, StudentFeeStatus } from './fee-collection/entities/student-fee.entity';
import { StudentDiscount } from './fee-management/entities/student-discount.entity';

interface Snapshot {
  id: string;
  studentId: string;
  month: number;
  discountAmount: string;
  payableAmount: string;
  breakdown: StudentFee['breakdown'];
}

function discountAppliesInMonth(d: StudentDiscount, month: number): boolean {
  if (d.isRecurring) return true;
  return month >= (d.effectiveFromMonth ?? 1) && month <= (d.effectiveToMonth ?? 12);
}

async function run() {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn'],
  });

  try {
    const feesRepo = app.get('StudentFeeRepository');
    const discountsRepo = app.get('StudentDiscountRepository');
    const feeCollection = app.get(FeeCollectionService);

    const partials = (await feesRepo.find({
      where: { status: In([StudentFeeStatus.PARTIAL]) },
    })) as StudentFee[];

    const byStudent = new Map<string, StudentFee[]>();
    for (const f of partials) {
      const list = byStudent.get(f.studentId) ?? [];
      list.push(f);
      byStudent.set(f.studentId, list);
    }

    const discounts = (await discountsRepo.find({
      where: { isActive: true },
      relations: ['feeHead'],
    })) as StudentDiscount[];
    const discountsByStudent = new Map<string, StudentDiscount[]>();
    for (const d of discounts) {
      const list = discountsByStudent.get(d.studentId) ?? [];
      list.push(d);
      discountsByStudent.set(d.studentId, list);
    }

    // PARTIAL invoices with an uncollected head that has a matching active
    // head-level discount which is not reflected in the stored line yet.
    const affected = new Map<string, { fee: StudentFee; head: string; value: string; type: string }[]>();
    for (const [studentId, fees] of byStudent) {
      for (const fee of fees) {
        for (const line of fee.breakdown ?? []) {
          if (line.discount > 0) continue; // already discounted
          if (parseFloat(fee.paidAmount) <= 0) continue;
          const headPaidOrCollected = line.payable < line.base; // partially collected head itself
          if (headPaidOrCollected) continue;
          const matches = (discountsByStudent.get(studentId) ?? []).filter(
            (d) =>
              d.academicYearId === fee.academicYearId &&
              d.feeHeadId === line.feeHeadId &&
              discountAppliesInMonth(d, fee.month),
          );
          for (const d of matches) {
            const list = affected.get(studentId) ?? [];
            list.push({ fee, head: line.feeHeadName, value: d.value, type: d.type });
            affected.set(studentId, list);
          }
        }
      }
    }

    const invoiceCount = new Set([...affected.values()].flat().map((a) => a.fee.id)).size;
    console.log(
      `\nFound ${affected.size} student(s) with ${invoiceCount} partial invoice(s) whose uncollected head has an unapplied discount`,
    );

    if (affected.size === 0) {
      console.log('Nothing to fix — every partial invoice already reflects its discounts.');
      return;
    }

    for (const [studentId, items] of affected) {
      const before = new Map<string, Snapshot>();
      for (const { fee } of items) {
        before.set(fee.id, {
          id: fee.id,
          studentId,
          month: fee.month,
          discountAmount: fee.discountAmount,
          payableAmount: fee.payableAmount,
          breakdown: fee.breakdown,
        });
      }

      await feeCollection.recalculateStudentFees(studentId);

      const after = (await feesRepo.find({ where: { id: In([...before.keys()]) } })) as StudentFee[];
      for (const fee of after) {
        const was = before.get(fee.id)!;
        const changed =
          was.discountAmount !== fee.discountAmount || was.payableAmount !== fee.payableAmount;
        console.log(
          `\n• student ${studentId} • month ${fee.month} • ${changed ? 'FIXED' : 'unchanged'}`,
        );
        console.log(
          `  discount: ${was.discountAmount} -> ${fee.discountAmount} | payable: ${was.payableAmount} -> ${fee.payableAmount} | paid: ${fee.paidAmount} | status: ${fee.status}`,
        );
        for (const line of fee.breakdown ?? []) {
          const oldLine = (was.breakdown ?? []).find((l) => l.feeHeadId === line.feeHeadId);
          const diff = oldLine && (oldLine.discount !== line.discount || oldLine.payable !== line.payable);
          console.log(
            `  - ${line.feeHeadName}: base ${line.base}, discount ${line.discount}, payable ${line.payable}${diff ? `  (was discount ${oldLine!.discount}, payable ${oldLine!.payable})` : ''}`,
          );
        }
      }
    }

    console.log('\n✅ Verification complete.');
  } catch (error) {
    console.error('❌ Verification failed:', error);
    process.exitCode = 1;
  } finally {
    await app.close();
  }
}

run();
