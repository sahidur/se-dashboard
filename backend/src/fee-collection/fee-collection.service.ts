import {
  Injectable,
  Optional,
  NotFoundException,
  BadRequestException,
  HttpException,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FeeReconcileService } from './fee-reconcile.service';
import {
  Repository,
  In,
  IsNull,
  DataSource,
  EntityManager,
} from 'typeorm';
import { StudentFee, StudentFeeStatus } from './entities/student-fee.entity';
import { likeContains } from '../common/utils/like-utils';
import { Payment, PaymentStatus } from './entities/payment.entity';
import { Receipt, ReceiptStatus } from './entities/receipt.entity';
import { Student, StudentStatus } from '../students/entities/student.entity';
import { FeeStructure } from '../fee-management/entities/fee-structure.entity';
import { StudentDiscount } from '../fee-management/entities/student-discount.entity';
import { FeeHead } from '../fee-management/entities/fee-head.entity';
import {
  GenerateFeesDto,
  CollectPaymentDto,
  PaymentAllocationDto,
  ListPaymentsQueryDto,
} from './dto/fee-collection.dto';
import {
  toMoney,
  buildBreakdown,
  computeFeeTotals,
  breakdownEquals,
  isAdmissionRulesEnabled,
  selectStructureRows,
  isFeeMonthAfterDate,
  toDateOnly,
  StudentFeeContext,
} from '../fee-management/fee-calculation';
import { AcademicYear, AcademicYearStatus } from '../fee-management/entities/academic-year.entity';
import { loadFeeContexts, feeContextKey } from './fee-context';
import { computeHeadWisePaid, mergePartialBreakdown } from './head-wise-paid';

@Injectable()
export class FeeCollectionService {
  private readonly logger = new Logger(FeeCollectionService.name);

  constructor(
    @InjectRepository(StudentFee)
    private readonly feesRepo: Repository<StudentFee>,
    @InjectRepository(Payment)
    private readonly paymentsRepo: Repository<Payment>,
    @InjectRepository(Receipt)
    private readonly receiptsRepo: Repository<Receipt>,
    @InjectRepository(Student)
    private readonly studentsRepo: Repository<Student>,
    private readonly dataSource: DataSource,
    // Optional so the service can still be built without it (unit tests).
    @Optional()
    private readonly reconcile?: FeeReconcileService,
  ) {}

  // ---------- Fee generation (snapshot) ----------

  /**
   * Snapshots the monthly fee for every active student: standard fee
   * (school + academic year + class + month + fee head) minus applicable
   * student discounts. Idempotent — existing rows are never rewritten, so
   * later fee-structure changes cannot alter historical student fees.
   *
   * Fee schedule is enforced here: YEARLY heads are charged only in January,
   * HALF_YEARLY heads only in July — regardless of which months the operator
   * entered them in on the structure grid.
   */
  async generateFees(dto: GenerateFeesDto): Promise<{
    created: number;
    skipped: number;
    notAdmitted: number;
    failed: { admissionNumber: string; reason: string }[];
  }> {
    const rulesOn = isAdmissionRulesEnabled();
    return this.dataSource.transaction(async (manager) => {
      // Dropouts are still billed up to and including their dropout month.
      const candidates = await manager.find(Student, {
        where: {
          schoolId: dto.schoolId,
          status: In([StudentStatus.ACTIVE, StudentStatus.DROPOUT]),
          deletedAt: IsNull(),
          ...(dto.classId ? { classId: dto.classId } : {}),
        },
      });
      const year = await manager.findOne(AcademicYear, {
        where: { id: dto.academicYearId },
        withDeleted: true,
      });
      // A closed or deleted academic year is an immutable financial period —
      // no new dues may be generated against it.
      if (!year || year.deletedAt || year.status === AcademicYearStatus.CLOSED) {
        throw new BadRequestException('This academic year is closed');
      }
      const students = candidates.filter((s) => {
        if (s.status !== StudentStatus.DROPOUT) return true;
        const dropoutDate = toDateOnly(s.statusDate);
        return !!dropoutDate && !isFeeMonthAfterDate(year, dto.month, dropoutDate);
      });
      if (students.length === 0) return { created: 0, skipped: 0, notAdmitted: 0, failed: [] };

      const studentIds = students.map((s) => s.id);
      // Soft-deleted rows still occupy the (student, year, month) unique
      // index — counting them as existing prevents a unique violation if
      // the same month is ever regenerated.
      const existing = await manager.find(StudentFee, {
        where: {
          academicYearId: dto.academicYearId,
          month: dto.month,
          studentId: In(studentIds),
        },
        withDeleted: true,
      });
      const existingByStudent = new Map(existing.map((f) => [f.studentId, f]));

      const classIds = [...new Set(students.map((s) => s.classId).filter(Boolean))];
      const structures = classIds.length
        ? await manager.find(FeeStructure, {
            where: {
              schoolId: dto.schoolId,
              academicYearId: dto.academicYearId,
              classId: In(classIds),
              // Catch-up of yearly/half-yearly heads reads other months' rows.
              ...(rulesOn ? {} : { month: dto.month }),
            },
            relations: ['feeHead'],
          })
        : [];
      const contexts = rulesOn
        ? await loadFeeContexts(
            manager,
            students.map((s) => ({ studentId: s.id, academicYearId: dto.academicYearId })),
          )
        : new Map<string, StudentFeeContext>();
      const discounts = await manager.find(StudentDiscount, {
        where: { academicYearId: dto.academicYearId, studentId: In(studentIds), isActive: true },
      });

      let created = 0;
      let skipped = 0;
      let notAdmitted = 0;
      const failed: { admissionNumber: string; reason: string }[] = [];

      for (const [index, student] of students.entries()) {
        if (existingByStudent.has(student.id)) {
          skipped++;
          continue;
        }
        const ctx = contexts.get(feeContextKey(student.id, dto.academicYearId)) ?? null;
        // Not admitted yet for this month: no due is generated at all.
        if (ctx && (ctx.firstBillableMonth === null || dto.month < ctx.firstBillableMonth)) {
          notAdmitted++;
          continue;
        }
        const savepoint = `fee_generation_${index}`;
        let savepointCreated = false;
        // One bad student (e.g. a mis-keyed discount) must not abort the
        // whole batch — the failure is reported, the rest still generate.
        try {
          const rows = selectStructureRows(
            structures.filter((f) => f.classId === student.classId),
            ctx,
            dto.month,
          );
          const breakdown = buildBreakdown(rows, discounts, student.id, dto.month);
          const { baseAmount, discountAmount, payableAmount } = computeFeeTotals(breakdown);
          if (payableAmount < 0) {
            throw new BadRequestException(
              `Discount exceeds fee for student ${student.admissionNumber}`,
            );
          }

          // A concurrent generation can win the unique student/year/month
          // insert after our existing-row check. Recover that row-level error
          // without leaving PostgreSQL's enclosing transaction aborted.
          await manager.query(`SAVEPOINT ${savepoint}`);
          savepointCreated = true;
          await manager.save(
            manager.create(StudentFee, {
              studentId: student.id,
              academicYearId: dto.academicYearId,
              schoolId: dto.schoolId,
              classId: student.classId,
              sectionId: student.sectionId,
              month: dto.month,
              breakdown,
              baseAmount: baseAmount.toFixed(2),
              discountAmount: discountAmount.toFixed(2),
              payableAmount: payableAmount.toFixed(2),
              paidAmount: '0.00',
              status: StudentFeeStatus.DUE,
            }),
          );
          await manager.query(`RELEASE SAVEPOINT ${savepoint}`);
          savepointCreated = false;
          created++;
        } catch (error) {
          if (savepointCreated) {
            await manager.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
            await manager.query(`RELEASE SAVEPOINT ${savepoint}`);
          }
          const dbError = error as { code?: string; driverError?: { code?: string } };
          if ((dbError.driverError?.code ?? dbError.code) === '23505') {
            skipped++;
            continue;
          }
          // Only our own (HttpException) messages are client-safe; raw DB /
          // runtime errors would disclose table/column/constraint names.
          if (!(error instanceof HttpException)) {
            this.logger.error(
              `Fee generation failed for student ${student.id}: ${(error as Error)?.message ?? error}`,
            );
          }
          failed.push({
            admissionNumber: student.admissionNumber,
            reason: error instanceof HttpException ? error.message : 'Could not generate fee',
          });
        }
      }

      return { created, skipped, notAdmitted, failed };
    });
  }

  /**
   * Recalculates not-fully-paid fee snapshots (status DUE or PARTIAL) for a
   * month against the CURRENT fee structure and discounts. Intentionally
   * overrides the snapshot-immutability of generated fees so a discount or
   * structure added after generation can be reconciled. On partially-paid
   * rows only the heads with nothing collected are re-priced — lines with
   * collected money are never rewritten. Paid/overpaid/cancelled rows are
   * never touched.
   */
  async recalculateFees(dto: GenerateFeesDto): Promise<{ updated: number; skipped: number }> {
    return this.dataSource.transaction((manager) =>
      this.recalculateMonthInManager(manager, dto),
    );
  }

  /** Same as recalculateFees, but joins the caller's transaction. */
  async recalculateFeesWith(
    manager: EntityManager,
    dto: GenerateFeesDto,
  ): Promise<{ updated: number; skipped: number }> {
    return this.recalculateMonthInManager(manager, dto);
  }

  /**
   * Recalculates one student's not-fully-paid fee snapshots — every month of
   * the academic year (or of one specific year) — against the current fee
   * structure and discounts. Runs inside the discount create/update/remove
   * transaction so a discount added under the Student Discounts tab is
   * reflected in Monthly Collection immediately: generated snapshots are
   * otherwise never rewritten, because generateFees skips existing months.
   * Partial rows are rebuilt only on the heads with nothing collected;
   * paid/overpaid/cancelled rows are never touched.
   */
  async recalculateStudentFees(
    studentId: string,
    academicYearId?: string,
    manager?: EntityManager,
  ): Promise<{ updated: number; skipped: number }> {
    const run = (m: EntityManager) =>
      this.recalculateStudentInManager(m, studentId, academicYearId);
    return manager ? run(manager) : this.dataSource.transaction(run);
  }

  private async recalculateMonthInManager(
    manager: EntityManager,
    dto: GenerateFeesDto,
  ): Promise<{ updated: number; skipped: number }> {
    // Closed/deleted years are immutable financial periods — no re-pricing.
    const year = await manager.findOne(AcademicYear, {
      where: { id: dto.academicYearId },
      withDeleted: true,
    });
    if (!year || year.deletedAt || year.status === AcademicYearStatus.CLOSED) {
      throw new BadRequestException('This academic year is closed');
    }
    return this.recalculateScopeInManager(manager, dto);
  }

  /**
   * Recalculates the not-fully-paid snapshots of a school/year scope — one
   * month, or the whole year when no month is given (the ledger view reads
   * every month at once). Shares the per-row logic with the month variant.
   */
  private async recalculateScopeInManager(
    manager: EntityManager,
    scope: { schoolId: string; academicYearId: string; month?: number; classId?: string },
  ): Promise<{ updated: number; skipped: number }> {
    const fees = await manager.find(StudentFee, {
      where: {
        schoolId: scope.schoolId,
        academicYearId: scope.academicYearId,
        ...(scope.month ? { month: scope.month } : {}),
        // Partial rows too: a later head-level discount (e.g. Admission Fee
        // after some heads were collected) must reach the month's invoice.
        status: In([StudentFeeStatus.DUE, StudentFeeStatus.PARTIAL]),
        ...(scope.classId ? { classId: scope.classId } : {}),
      },
      // Row locks: a concurrent collectPayment/cancelPayment must not commit
      // between this read and the save below — without the lock the in-memory
      // stale paidAmount is written back and a paid month re-opens (double
      // collection). Both paths always run inside a transaction.
      lock: { mode: 'pessimistic_write' },
    });
    if (fees.length === 0) return { updated: 0, skipped: 0 };

    const discounts = await manager.find(StudentDiscount, {
      where: {
        academicYearId: scope.academicYearId,
        studentId: In(fees.map((f) => f.studentId)),
        isActive: true,
      },
    });
    const structures = await this.loadStructures(manager, fees);
    return this.recalculateRows(manager, fees, structures, discounts, await this.contextsFor(manager, fees));
  }

  /** Per-(student, year) admission context; empty (legacy behaviour) when rules are off. */
  private async contextsFor(
    manager: EntityManager,
    fees: StudentFee[],
  ): Promise<Map<string, StudentFeeContext>> {
    if (!isAdmissionRulesEnabled()) return new Map();
    return loadFeeContexts(manager, fees);
  }

  private async recalculateStudentInManager(
    manager: EntityManager,
    studentId: string,
    academicYearId?: string,
  ): Promise<{ updated: number; skipped: number }> {
    // Scope recalculation to the student's current school so a discount added
    // after a cross-school transfer never rewrites unpaid snapshots belonging
    // to the student's previous school.
    const student = await manager.findOne(Student, {
      where: { id: studentId },
      select: ['id', 'schoolId'],
    });
    const fees = await manager.find(StudentFee, {
      where: {
        studentId,
        ...(student?.schoolId ? { schoolId: student.schoolId } : {}),
        // Partial rows too — see recalculateMonthInManager.
        status: In([StudentFeeStatus.DUE, StudentFeeStatus.PARTIAL]),
        ...(academicYearId ? { academicYearId } : {}),
      },
      // Row locks — same lost-update guard as recalculateScopeInManager.
      lock: { mode: 'pessimistic_write' },
    });
    if (fees.length === 0) return { updated: 0, skipped: 0 };

    // A student can carry fee rows across academic years (e.g. after a
    // promotion) while discounts are year-scoped — filter per row below.
    const discounts = await manager.find(StudentDiscount, {
      where: { studentId, isActive: true },
    });
    const structures = await this.loadStructures(manager, fees);
    return this.recalculateRows(manager, fees, structures, discounts, await this.contextsFor(manager, fees));
  }

  private async loadStructures(
    manager: EntityManager,
    fees: StudentFee[],
  ): Promise<FeeStructure[]> {
    const schoolIds = [...new Set(fees.map((f) => f.schoolId))];
    const yearIds = [...new Set(fees.map((f) => f.academicYearId))];
    const months = [...new Set(fees.map((f) => f.month))];
    const classIds = [...new Set(fees.map((f) => f.classId).filter(Boolean))] as string[];
    if (!schoolIds.length || !yearIds.length || !months.length) return [];
    return manager.find(FeeStructure, {
      where: {
        schoolId: In(schoolIds),
        academicYearId: In(yearIds),
        // With admission rules on, catch-up reads the head's scheduled month.
        ...(isAdmissionRulesEnabled() ? {} : { month: In(months) }),
        ...(classIds.length ? { classId: In(classIds) } : {}),
      },
      relations: ['feeHead'],
    });
  }

  private async recalculateRows(
    manager: EntityManager,
    fees: StudentFee[],
    structures: FeeStructure[],
    discounts: StudentDiscount[],
    contexts: Map<string, StudentFeeContext> = new Map(),
  ): Promise<{ updated: number; skipped: number }> {
    // Completed payments per partially-paid fee: collected money pins its
    // head's line, only the not-yet-collected heads are re-priced below.
    const partialIds = fees
      .filter((f) => toMoney(parseFloat(f.paidAmount)) > 0)
      .map((f) => f.id);
    const paymentsByFee = new Map<string, Payment[]>();
    if (partialIds.length) {
      const payments = await manager.find(Payment, {
        where: { studentFeeId: In(partialIds), status: PaymentStatus.COMPLETED },
      });
      for (const p of payments) {
        const list = paymentsByFee.get(p.studentFeeId) ?? [];
        list.push(p);
        paymentsByFee.set(p.studentFeeId, list);
      }
    }

    let updated = 0;
    let skipped = 0;
    for (const fee of fees) {
      // Defensive re-check of the query-level scope: paid/overpaid/cancelled
      // rows must never be rewritten even if a caller hands one in.
      if (fee.status !== StudentFeeStatus.DUE && fee.status !== StudentFeeStatus.PARTIAL) {
        skipped++;
        continue;
      }
      const ctx = contexts.get(feeContextKey(fee.studentId, fee.academicYearId)) ?? null;
      // Rows before the admission month are not rebuilt here (and not voided
      // either - that is the reconcile routine's explicit, audited job).
      if (ctx && (ctx.firstBillableMonth === null || fee.month < ctx.firstBillableMonth)) {
        skipped++;
        continue;
      }
      // classId/year/month come from the fee row itself — the snapshot
      // belongs to the class at generation time, not the student's current one.
      const rows = selectStructureRows(
        structures.filter(
          (s) =>
            s.schoolId === fee.schoolId &&
            s.classId === fee.classId &&
            s.academicYearId === fee.academicYearId,
        ),
        ctx,
        fee.month,
      );
      // A recalculation must never degrade to the legacy month-only selection
      // for rows that carry admission-rule billing: such rows hold catch-up
      // heads (e.g. an Admission Fee billed in the admission month) that the
      // legacy selection does not produce, and rebuilding without the context
      // silently DELETES that billing — a real money loss, not a re-price
      // (this exact sequence once stripped a paid February package down to
      // three monthly heads). So:
      //  - rules on + context missing (student/year unresolvable): skip the
      //    row entirely — only the reconcile may touch it;
      //  - rules off (legacy mode): rows whose stored heads exceed the legacy
      //    selection were billed under the rules — leave them to the reconcile
      //    too; plain legacy rows still re-price normally.
      if (!ctx) {
        const selectedHeadIds = new Set(rows.map((r) => r.feeHeadId));
        const hasRuleDrivenHeads = (fee.breakdown ?? []).some(
          (l) => !selectedHeadIds.has(l.feeHeadId),
        );
        if (isAdmissionRulesEnabled() || hasRuleDrivenHeads) {
          skipped++;
          continue;
        }
      }
      const applicableDiscounts = discounts.filter(
        (d) => d.academicYearId === fee.academicYearId,
      );

      const paid = toMoney(parseFloat(fee.paidAmount));
      const headPaid =
        paid > 0
          ? computeHeadWisePaid(fee.breakdown ?? [], paymentsByFee.get(fee.id) ?? [])
          : new Map<string, number>();

      // Fully-unpaid rows rebuild wholesale. Partially-paid rows keep every
      // line with collected money and re-price only the unpaid heads — this
      // is how a discount added after generation reaches the invoice without
      // ever moving money already collected. No structure row left for the
      // month means the current structure no longer charges anything: an
      // unpaid row is cleared, a partial one keeps only its collected lines.
      let breakdown: StudentFee['breakdown'];
      if (!rows.length) {
        breakdown = paid > 0
          ? (fee.breakdown ?? []).filter((l) => (headPaid.get(l.feeHeadId) ?? 0) > 0)
          : [];
      } else {
        const rebuilt = buildBreakdown(rows, applicableDiscounts, fee.studentId, fee.month);
        breakdown = paid > 0 ? mergePartialBreakdown(fee.breakdown ?? [], rebuilt, headPaid) : rebuilt;
      }
      const totals = computeFeeTotals(breakdown);

      const unchanged =
        breakdownEquals(breakdown, fee.breakdown ?? []) &&
        totals.baseAmount === toMoney(parseFloat(fee.baseAmount)) &&
        totals.discountAmount === toMoney(parseFloat(fee.discountAmount)) &&
        totals.payableAmount === toMoney(parseFloat(fee.payableAmount));
      if (unchanged) {
        skipped++;
        continue;
      }
      // Defensive: a recalculation must never push the payable below the
      // money already collected (would only happen on corrupt legacy data).
      if (paid > 0 && totals.payableAmount < paid) {
        skipped++;
        continue;
      }
      fee.breakdown = breakdown;
      fee.baseAmount = totals.baseAmount.toFixed(2);
      fee.discountAmount = totals.discountAmount.toFixed(2);
      fee.payableAmount = totals.payableAmount.toFixed(2);
      if (paid > 0) fee.status = this.deriveStatus(totals.payableAmount, paid);
      await manager.save(fee);
      updated++;
    }
    return { updated, skipped };
  }

  // ---------- Monthly collection ----------

  /**
   * The main collection view: lists students of a class/section with their
   * fee snapshot for the month, their previous arrear and payment status.
   *
   * Snapshots are generated once and never rewritten, so rows created before
   * a structure grid was saved or edited (Nursery students whose month-1 fees
   * were generated before their structure existed showed no heads at all)
    * would render stale head lists and amounts forever. Reconcile the
    * not-fully-paid rows of exactly this view's scope (school + year + month +
    * class) before reading: DUE rows are rebuilt from the current
    * structure/discounts; partial rows only on the heads with nothing
    * collected; paid rows are never touched. Best-effort — a sync failure must
    * never blank the collection grid.
   */
  async monthlyCollection(
    schoolId: string,
    academicYearId: string,
    month: number,
    classId?: string,
    sectionId?: string,
  ) {
    try {
      await this.recalculateFees({
        schoolId,
        academicYearId,
        month,
        ...(classId ? { classId } : {}),
      });
    } catch (error) {
      // sync is best-effort — the read below still returns the stored rows,
      // but a failure must leave a trace (OWASP A09).
      this.logger.warn(`Fee recalculation (monthly view) failed: ${(error as Error)?.message ?? error}`);
    }
    const candidates = await this.studentsRepo.find({
      where: {
        schoolId,
        // Dropouts stay listed while they still have a bill for this month or
        // dues from earlier months (filtered below).
        status: In([StudentStatus.ACTIVE, StudentStatus.DROPOUT]),
        deletedAt: IsNull(),
        ...(classId ? { classId } : {}),
        ...(sectionId ? { sectionId } : {}),
      },
      relations: ['schoolClass', 'section'],
      order: { rollNumber: 'ASC', name: 'ASC' },
    });
    if (candidates.length === 0) return [];

    const studentIds = candidates.map((s) => s.id);
    // schoolId filter: a student who transferred mid-year also carries fee
    // snapshots belonging to their previous school — those rows are another
    // tenant's money and must never render in this school's collection grid.
    const fees = await this.feesRepo.find({
      where: { schoolId, academicYearId, studentId: In(studentIds) },
    });

    const feeByStudentMonth = new Map<string, StudentFee>();
    for (const fee of fees) {
      // A voided (cancelled) month is not billed: it shows as no fee and never
      // adds to the student's total due.
      if (fee.month === month && fee.status !== StudentFeeStatus.CANCELLED) {
        feeByStudentMonth.set(fee.studentId, fee);
      }
    }

    // previous arrear: total due from all months before the selected month
    const previousDueByStudent = new Map<string, number>();
    for (const fee of fees) {
      if (fee.month >= month || fee.status === StudentFeeStatus.CANCELLED) continue;
      const due = parseFloat(fee.payableAmount) - parseFloat(fee.paidAmount);
      if (due > 0) {
        previousDueByStudent.set(
          fee.studentId,
          toMoney((previousDueByStudent.get(fee.studentId) ?? 0) + due),
        );
      }
    }

    const students = candidates.filter(
      (s) =>
        s.status !== StudentStatus.DROPOUT ||
        feeByStudentMonth.has(s.id) ||
        (previousDueByStudent.get(s.id) ?? 0) > 0,
    );

    return students.map((student) => {
      const fee = feeByStudentMonth.get(student.id) ?? null;
      const currentFee = fee
        ? {
            id: fee.id,
            baseAmount: parseFloat(fee.baseAmount),
            discountAmount: parseFloat(fee.discountAmount),
            payableAmount: parseFloat(fee.payableAmount),
            paidAmount: parseFloat(fee.paidAmount),
            dueAmount: toMoney(parseFloat(fee.payableAmount) - parseFloat(fee.paidAmount)),
            status: fee.status,
            breakdown: fee.breakdown,
          }
        : null;
      return {
        student: {
          id: student.id,
          admissionNumber: student.admissionNumber,
          referenceNumber: student.referenceNumber ?? null,
          guardianPhone: student.guardianPhone ?? null,
          name: student.name,
          rollNumber: student.rollNumber,
          status: student.status,
          className: student.schoolClass?.name ?? null,
          sectionName: student.section?.name ?? null,
        },
        currentFee,
        previousDue: toMoney(previousDueByStudent.get(student.id) ?? 0),
        totalDue: fee
          ? toMoney(
              (previousDueByStudent.get(student.id) ?? 0) +
                (parseFloat(fee.payableAmount) - parseFloat(fee.paidAmount)),
            )
          : toMoney(previousDueByStudent.get(student.id) ?? 0),
      };
    });
  }

  /**
   * The whole-year collection ledger: one row per student-month fee snapshot
   * (every generated month at once, not a single selected month), paginated
   * and searchable. The month/class/section filters narrow the rows; with no
   * month filter every generated month of every active student is listed.
   * Active students without any generated fee appear once as a "not
   * generated" row; dropouts without any bill are left out.
   *
   * Like monthlyCollection, not-fully-paid rows are reconciled against the
   * current structure/discounts before reading (best-effort) — the filtered
   * month only when one is selected, otherwise the whole year in one pass.
   */
  async monthlyLedger(params: {
    schoolId: string;
    academicYearId: string;
    month?: number;
    classId?: string;
    sectionId?: string;
    search?: string;
    page?: number;
    pageSize?: number;
  }): Promise<{
    rows: {
      student: {
        id: string;
        admissionNumber: string;
        referenceNumber: string | null;
        guardianPhone: string | null;
        name: string;
        rollNumber: number | null;
        status?: string;
        className: string | null;
        sectionName: string | null;
      };
      fee: {
        id: string;
        month: number;
        baseAmount: number;
        discountAmount: number;
        payableAmount: number;
        paidAmount: number;
        dueAmount: number;
        status: string;
        breakdown: StudentFee['breakdown'];
      } | null;
      previousDue: number;
      totalDue: number;
    }[];
    total: number;
    page: number;
    pageSize: number;
    totalPages: number;
    totals: { base: number; discount: number; payable: number; paid: number; due: number; prev: number };
  }> {
    const page = Math.max(1, Math.floor(params.page ?? 1));
    const pageSize = Math.min(500, Math.max(1, Math.floor(params.pageSize ?? 50)));
    const month = params.month;

    try {
      await this.dataSource.transaction((manager) =>
        this.recalculateScopeInManager(manager, {
          schoolId: params.schoolId,
          academicYearId: params.academicYearId,
          month,
          classId: params.classId,
        }),
      );
    } catch (error) {
      // sync is best-effort — the read below still returns the stored rows,
      // but a failure must leave a trace (OWASP A09).
      this.logger.warn(`Fee recalculation (ledger view) failed: ${(error as Error)?.message ?? error}`);
    }

    const candidates = await this.studentsRepo.find({
      where: {
        schoolId: params.schoolId,
        status: In([StudentStatus.ACTIVE, StudentStatus.DROPOUT]),
        deletedAt: IsNull(),
        ...(params.classId ? { classId: params.classId } : {}),
        ...(params.sectionId ? { sectionId: params.sectionId } : {}),
      },
      relations: ['schoolClass', 'section'],
      order: { rollNumber: 'ASC', name: 'ASC' },
    });
    const zeroTotals = { base: 0, discount: 0, payable: 0, paid: 0, due: 0, prev: 0 };
    if (candidates.length === 0) {
      return { rows: [], total: 0, page, pageSize, totalPages: 0, totals: zeroTotals };
    }

    const studentIds = candidates.map((s) => s.id);
    // schoolId filter — same cross-tenant bleed guard as monthlyCollection.
    const fees = await this.feesRepo.find({
      where: { schoolId: params.schoolId, academicYearId: params.academicYearId, studentId: In(studentIds) },
    });

    const feesByStudent = new Map<string, StudentFee[]>();
    for (const fee of fees) {
      const list = feesByStudent.get(fee.studentId) ?? [];
      list.push(fee);
      feesByStudent.set(fee.studentId, list);
    }
    for (const list of feesByStudent.values()) list.sort((a, b) => a.month - b.month);

    const toStudentInfo = (student: Student) => ({
      id: student.id,
      admissionNumber: student.admissionNumber,
      referenceNumber: student.referenceNumber ?? null,
      guardianPhone: student.guardianPhone ?? null,
      name: student.name,
      rollNumber: student.rollNumber,
      status: student.status,
      className: student.schoolClass?.name ?? null,
      sectionName: student.section?.name ?? null,
    });

    const rows: {
      student: ReturnType<typeof toStudentInfo>;
      fee: {
        id: string;
        month: number;
        baseAmount: number;
        discountAmount: number;
        payableAmount: number;
        paidAmount: number;
        dueAmount: number;
        status: string;
        breakdown: StudentFee['breakdown'];
      } | null;
      previousDue: number;
      totalDue: number;
    }[] = [];

    for (const student of candidates) {
      const studentFees = feesByStudent.get(student.id) ?? [];
      if (studentFees.length === 0) {
        // Dropouts without any bill are irrelevant to collection.
        if (student.status === StudentStatus.DROPOUT) continue;
        rows.push({ student: toStudentInfo(student), fee: null, previousDue: 0, totalDue: 0 });
        continue;
      }

      // Arrear from all earlier months of the year — computed from the
      // student's full year (cancelled months excluded), independent of the
      // month filter, so each row shows the true previous due.
      const billable = studentFees.filter((f) => f.status !== StudentFeeStatus.CANCELLED);
      const previousDueByMonth = new Map<number, number>();
      let running = 0;
      for (const fee of billable) {
        previousDueByMonth.set(fee.month, running);
        const due = toMoney(parseFloat(fee.payableAmount) - parseFloat(fee.paidAmount));
        if (due > 0) running = toMoney(running + due);
      }

      for (const fee of billable) {
        if (month && fee.month !== month) continue;
        const dueAmount = toMoney(parseFloat(fee.payableAmount) - parseFloat(fee.paidAmount));
        const previousDue = previousDueByMonth.get(fee.month) ?? 0;
        rows.push({
          student: toStudentInfo(student),
          fee: {
            id: fee.id,
            month: fee.month,
            baseAmount: parseFloat(fee.baseAmount),
            discountAmount: parseFloat(fee.discountAmount),
            payableAmount: parseFloat(fee.payableAmount),
            paidAmount: parseFloat(fee.paidAmount),
            dueAmount,
            status: fee.status,
            breakdown: fee.breakdown,
          },
          previousDue,
          totalDue: toMoney(previousDue + dueAmount),
        });
      }
    }

    // Search matches any one of: name, roll, admission number (ID), reference
    // number or guardian phone — case-insensitive substring (same rule the
    // old client-side filter used, now applied before pagination so pages and
    // the Excel export always agree).
    const q = (params.search ?? '').trim().toLowerCase().slice(0, 100);
    const filtered = q
      ? rows.filter((r) => {
          const s = r.student;
          return (
            (s.name ?? '').toLowerCase().includes(q) ||
            (s.admissionNumber ?? '').toLowerCase().includes(q) ||
            (s.rollNumber != null && String(s.rollNumber).includes(q)) ||
            (s.referenceNumber ?? '').toLowerCase().includes(q) ||
            (s.guardianPhone ?? '').toLowerCase().includes(q)
          );
        })
      : rows;

    const totals = filtered.reduce(
      (acc, r) => {
        acc.base += r.fee?.baseAmount ?? 0;
        acc.discount += r.fee?.discountAmount ?? 0;
        acc.payable += r.fee?.payableAmount ?? 0;
        acc.paid += r.fee?.paidAmount ?? 0;
        acc.due += r.fee?.dueAmount ?? 0;
        acc.prev += r.previousDue;
        return acc;
      },
      { ...zeroTotals },
    );

    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.min(page, totalPages);
    const start = (safePage - 1) * pageSize;
    return {
      rows: filtered.slice(start, start + pageSize),
      total,
      page: safePage,
      pageSize,
      totalPages,
      totals,
    };
  }

  // ---------- Payments ----------

  private async nextReceiptNumber(
    manager: EntityManager,
  ): Promise<string> {
    // Business year in Bangladesh time (payments are dated in Asia/Dhaka); the
    // server's UTC year mislabelled receipts issued 00:00â€“05:59 on 1 January.
    const year = Number(
      new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka', year: 'numeric' }).format(new Date()),
    );
    // Serialize concurrent numbering — two simultaneous payments for different
    // students must never compute the same receipt number.
    await manager.query(`SELECT pg_advisory_xact_lock(hashtext('edu_receipts_${year}'))`);
    const prefix = `RCPT-${year}-`;
    const rows = await manager
      .createQueryBuilder(Receipt, 'r')
      .select('r.receipt_number', 'rn')
      .where('r.receipt_number LIKE :prefix', { prefix: `${prefix}%` })
      .withDeleted()
      .getRawMany();
    let max = 0;
    for (const row of rows) {
      const seq = parseInt(row.rn.slice(prefix.length), 10);
      if (!isNaN(seq) && seq > max) max = seq;
    }
    return `${prefix}${String(max + 1).padStart(6, '0')}`;
  }

  /**
   * Posts a payment against a specific month's student fee, generates the
   * unique receipt and updates the fee's paid/due state — all in one
   * transaction.
   *
   * The payment is allocated per fee head:
   *  - explicit `allocations` pay selected heads only (sum must equal amount);
   *  - heads with `installmentAllowed` accept partial amounts, other heads
   *    must be paid in full;
   *  - with no `allocations` the amount is applied head-by-head (full heads
   *    first, installment heads absorb the remainder).
   */
  async collectPayment(dto: CollectPaymentDto, userId: string) {
    const amount = toMoney(dto.amount);

    // Payments must land on the BD calendar day they are recorded at the
    // latest — future-dating distorts every date-bucketed report.
    if (dto.paymentDate) {
      const bdToday = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka' }).format(
        new Date(),
      );
      if (dto.paymentDate.slice(0, 10) > bdToday) {
        throw new BadRequestException('Payment date cannot be in the future');
      }
    }

    try {
      return await this.dataSource.transaction((manager) =>
        this.collectPaymentInManager(manager, dto, userId, amount),
      );
    } catch (error) {
      // A concurrent request carrying the same idempotency key for a
      // different fee can win the unique index after both pass the in-tx
      // pre-check (READ COMMITTED). One retry re-enters the replay branch
      // and surfaces the proper 400 instead of a raw 500.
      if (
        (error as { code?: string })?.code === '23505' &&
        dto.idempotencyKey
      ) {
        return await this.dataSource.transaction((manager) =>
          this.collectPaymentInManager(manager, dto, userId, amount),
        );
      }
      throw error;
    }
  }

  private async collectPaymentInManager(
    manager: EntityManager,
    dto: CollectPaymentDto,
    userId: string,
    amount: number,
  ) {
    {
      const fee = await manager
        .createQueryBuilder(StudentFee, 'f')
        .setLock('pessimistic_write')
        .where('f.id = :id', { id: dto.studentFeeId })
        .getOne();
      if (!fee) throw new NotFoundException('Student fee record not found');

      // Idempotent replay (double click / retried request): checked under the
      // fee row lock, so a concurrent duplicate waits for the first insert and
      // then finds it here instead of posting a second payment + receipt.
      if (dto.idempotencyKey) {
        const previous = await manager.findOne(Payment, {
          where: { idempotencyKey: dto.idempotencyKey },
        });
        if (previous) {
          if (
            previous.studentFeeId !== fee.id ||
            previous.collectedById !== userId ||
            toMoney(parseFloat(previous.amount)) !== amount
          ) {
            throw new BadRequestException('Idempotency key was already used for a different payment');
          }
          const previousReceipt = await manager.findOne(Receipt, {
            where: { paymentId: previous.id },
            relations: ['student', 'student.school', 'student.schoolClass', 'student.section'],
          });
          return { payment: previous, receipt: previousReceipt, fee };
        }
      }

      if (fee.status === StudentFeeStatus.CANCELLED) {
        throw new BadRequestException('This fee record is cancelled');
      }

      // Closed or deleted academic years are immutable financial periods —
      // no new money may be posted against them (checked after the replay
      // branch so a genuine replay of a historical payment still returns it).
      const year = await manager.findOne(AcademicYear, {
        where: { id: fee.academicYearId },
        withDeleted: true,
      });
      if (!year || year.deletedAt || year.status === AcademicYearStatus.CLOSED) {
        throw new BadRequestException('This academic year is closed');
      }
      // A payment dated before the academic year even began can only be a
      // data-entry mistake — it would corrupt every date-bucketed report.
      if (dto.paymentDate && year.startDate) {
        const yearStart = new Date(year.startDate).toISOString().slice(0, 10);
        if (dto.paymentDate.slice(0, 10) < yearStart) {
          throw new BadRequestException(
            `Payment date cannot be before the academic year start (${yearStart})`,
          );
        }
      }

      const payable = parseFloat(fee.payableAmount);
      const alreadyPaid = parseFloat(fee.paidAmount);
      const remaining = toMoney(payable - alreadyPaid);
      if (remaining <= 0) {
        throw new BadRequestException('This month is already fully paid');
      }
      if (amount > remaining) {
        throw new BadRequestException(
          `Amount exceeds remaining due of ${remaining.toFixed(2)}`,
        );
      }

      // head-wise payment state: what each head has already received
      const breakdown = fee.breakdown ?? [];
      const completedPayments = await manager.find(Payment, {
        where: { studentFeeId: fee.id, status: PaymentStatus.COMPLETED },
      });
      const headPaid = computeHeadWisePaid(breakdown, completedPayments);

      const heads = breakdown.length
        ? await manager.find(FeeHead, { where: { id: In(breakdown.map((b) => b.feeHeadId)) } })
        : [];
      const installmentByHead = new Map(heads.map((h) => [h.id, h.installmentAllowed]));

      const allocations = dto.allocations?.length
        ? this.validateAllocations(dto.allocations, breakdown, headPaid, installmentByHead, amount)
        : this.autoAllocate(amount, breakdown, headPaid, installmentByHead);

      const student = await manager.findOne(Student, {
        where: { id: fee.studentId },
      });
      if (!student) throw new NotFoundException('Student not found');
      // Dropouts still owe the months up to their dropout month (later months
      // are cancelled and rejected above), so they can pay those dues.
      if (student.status !== StudentStatus.ACTIVE && student.status !== StudentStatus.DROPOUT) {
        throw new BadRequestException('Payments can only be collected for active or dropout students');
      }

      const payment = await manager.save(
        manager.create(Payment, {
          studentId: fee.studentId,
          studentFeeId: fee.id,
          schoolId: fee.schoolId,
          amount: amount.toFixed(2),
          allocations,
          paymentMethod: dto.paymentMethod,
          transactionRef: dto.transactionRef,
          bankName: dto.bankName,
          paymentTransactionId: dto.paymentTransactionId,
          paymentDate: dto.paymentDate ? new Date(dto.paymentDate) : new Date(),
          collectedById: userId,
          status: PaymentStatus.COMPLETED,
          idempotencyKey: dto.idempotencyKey ?? null,
        }),
      );

      const receiptNumber = await this.nextReceiptNumber(manager);
      const receipt = await manager.save(
        manager.create(Receipt, {
          receiptNumber,
          paymentId: payment.id,
          studentId: fee.studentId,
          amount: amount.toFixed(2),
          issuedById: userId,
          status: ReceiptStatus.ACTIVE,
        }),
      );

      const newPaid = toMoney(alreadyPaid + amount);
      fee.paidAmount = newPaid.toFixed(2);
      fee.status = this.deriveStatus(payable, newPaid);
      await manager.save(fee);

      // The freshly saved receipt has no relations loaded — the client renders
      // receipt.student.{name,admissionNumber,school,schoolClass,section} in
      // the receipt modal immediately after this call, and a bare entity
      // crashed it with a TypeError after every successful collection. Reload
      // it with the same shape GET /payments/:id/receipt returns.
      const issuedReceipt = await manager.findOne(Receipt, {
        where: { id: receipt.id },
        relations: ['student', 'student.school', 'student.schoolClass', 'student.section'],
      });

      return { payment, receipt: issuedReceipt ?? receipt, fee };
    }
  }

  private validateAllocations(
    allocations: PaymentAllocationDto[],
    breakdown: StudentFee['breakdown'],
    headPaid: Map<string, number>,
    installmentByHead: Map<string, boolean>,
    amount: number,
  ): Array<{ feeHeadId: string; feeHeadName: string; amount: number }> {
    const byId = new Map(breakdown.map((b) => [b.feeHeadId, b]));
    const seen = new Set<string>();
    const result: Array<{ feeHeadId: string; feeHeadName: string; amount: number }> = [];
    let total = 0;

    for (const alloc of allocations) {
      const head = byId.get(alloc.feeHeadId);
      if (!head) {
        throw new BadRequestException('Allocation references a fee head that is not part of this month fee');
      }
      if (seen.has(alloc.feeHeadId)) {
        throw new BadRequestException(`Fee head "${head.feeHeadName}" is allocated more than once`);
      }
      seen.add(alloc.feeHeadId);

      const line = toMoney(alloc.amount);
      const headRemaining = toMoney(head.payable - (headPaid.get(alloc.feeHeadId) ?? 0));
      if (line > headRemaining + 0.009) {
        throw new BadRequestException(
          `Allocated ${line.toFixed(2)} for "${head.feeHeadName}" exceeds its remaining due of ${headRemaining.toFixed(2)}`,
        );
      }
      if (!installmentByHead.get(alloc.feeHeadId) && headRemaining - line > 0.009) {
        throw new BadRequestException(
          `"${head.feeHeadName}" does not accept installments — it must be paid in full (${headRemaining.toFixed(2)})`,
        );
      }

      total = toMoney(total + line);
      result.push({ feeHeadId: head.feeHeadId, feeHeadName: head.feeHeadName, amount: line });
    }

    if (toMoney(total) !== toMoney(amount)) {
      throw new BadRequestException(
        `Allocated total (${total.toFixed(2)}) does not match the payment amount (${amount.toFixed(2)})`,
      );
    }
    return result;
  }

  private autoAllocate(
    amount: number,
    breakdown: StudentFee['breakdown'],
    headPaid: Map<string, number>,
    installmentByHead: Map<string, boolean>,
  ): Array<{ feeHeadId: string; feeHeadName: string; amount: number }> {
    let left = amount;
    const result: Array<{ feeHeadId: string; feeHeadName: string; amount: number }> = [];

    for (const head of breakdown) {
      if (left <= 0.009) break;
      const headRemaining = toMoney(head.payable - (headPaid.get(head.feeHeadId) ?? 0));
      if (headRemaining <= 0) continue;
      const installment = installmentByHead.get(head.feeHeadId) ?? false;
      const pay = installment
        ? Math.min(headRemaining, left)
        : left + 0.009 >= headRemaining
          ? headRemaining
          : 0;
      if (pay <= 0) continue;
      result.push({ feeHeadId: head.feeHeadId, feeHeadName: head.feeHeadName, amount: toMoney(pay) });
      left = toMoney(left - pay);
    }

    if (left > 0.009) {
      throw new BadRequestException(
        'The amount cannot cover the remaining fee heads in full. Heads that do not accept installments must be paid in full — select heads and amounts explicitly.',
      );
    }
    return result;
  }

  private deriveStatus(payable: number, paid: number): StudentFeeStatus {
    if (paid >= payable) return StudentFeeStatus.PAID;
    if (paid > 0) return StudentFeeStatus.PARTIAL;
    return StudentFeeStatus.DUE;
  }

  /**
   * Cancels a payment (e.g. wrong entry): the payment and its receipt are
   * voided, never deleted, and the fee's paid amount is rolled back.
   */
  async cancelPayment(paymentId: string, reason: string, userId: string) {
    const result = await this.dataSource.transaction(async (manager) => {
      const payment = await manager.createQueryBuilder(Payment, 'p')
        .setLock('pessimistic_write')
        .where('p.id = :paymentId', { paymentId })
        .getOne();
      if (!payment) throw new NotFoundException('Payment not found');
      if (payment.status !== PaymentStatus.COMPLETED) {
        throw new BadRequestException('Payment is already cancelled/refunded');
      }

      const fee = await manager.createQueryBuilder(StudentFee, 'f')
        .setLock('pessimistic_write')
        .where('f.id = :feeId', { feeId: payment.studentFeeId })
        .getOne();
      if (!fee) throw new NotFoundException('Student fee record not found');

      payment.status = PaymentStatus.CANCELLED;
      payment.cancelReason = reason;
      payment.cancelledById = userId;
      payment.cancelledAt = new Date();
      await manager.save(payment);

      // Saved through the entity (not a bulk UPDATE) so the receipt
      // cancellation lands in the audit trail like the payment's does.
      const receipts = await manager.find(Receipt, { where: { paymentId } });
      for (const receipt of receipts) {
        receipt.status = ReceiptStatus.CANCELLED;
        receipt.cancelledAt = new Date();
        await manager.save(receipt);
      }

      const paidFromActive = await manager
        .createQueryBuilder(Payment, 'p')
        .select('COALESCE(SUM(p.amount), 0)', 'total')
        .where('p.student_fee_id = :feeId', { feeId: fee.id })
        .andWhere('p.status = :status', { status: PaymentStatus.COMPLETED })
        .getRawOne();

      const newPaid = toMoney(parseFloat(paidFromActive.total));
      fee.paidAmount = newPaid.toFixed(2);
      fee.status = this.deriveStatus(parseFloat(fee.payableAmount), newPaid);
      await manager.save(fee);

      return { payment, fee };
    });

    // The month may now be empty (e.g. a payment recorded before the student's
    // admission month): re-apply the admission-date rules so it is voided and
    // drops out of every due. Best effort - the cancellation above is already
    // committed, and saving the student again would repeat this.
    let feeReconcile: unknown;
    if (this.reconcile && isAdmissionRulesEnabled()) {
      try {
        feeReconcile = (
          await this.reconcile.reconcileStudent(result.payment.studentId, { actorId: userId })
        ).summary;
      } catch (error) {
        this.logger.warn(
          `Fee reconcile after cancelling payment ${paymentId} failed: ${(error as Error)?.message ?? error}`,
        );
      }
    }
    return { ...result, feeReconcile };
  }

  async listPayments(query: ListPaymentsQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const qb = this.paymentsRepo
      .createQueryBuilder('p')
      .leftJoin('p.student', 'student')
      .addSelect(['student.id', 'student.name', 'student.admissionNumber', 'student.schoolId'])
      .leftJoinAndSelect('p.studentFee', 'fee')
      .leftJoin('p.collectedBy', 'collectedBy')
      .addSelect(['collectedBy.id', 'collectedBy.firstName', 'collectedBy.lastName'])
      .orderBy('p.paymentDate', 'DESC')
      .skip((page - 1) * limit)
      .take(limit);

    if (query.schoolId) qb.andWhere('p.school_id = :schoolId', { schoolId: query.schoolId });
    if (query.studentId) qb.andWhere('p.student_id = :studentId', { studentId: query.studentId });
    if (query.month) qb.andWhere('fee.month = :month', { month: query.month });
    if (query.paymentMethod) qb.andWhere('p.payment_method = :method', { method: query.paymentMethod });
    // Date filters compare on the BD calendar day (payment_date is timestamptz;
    // forcing UTC day boundaries mis-bucketed early-morning local payments).
    if (query.dateFrom)
      qb.andWhere(`(p.payment_date AT TIME ZONE 'Asia/Dhaka')::date >= :dateFrom`, { dateFrom: query.dateFrom });
    if (query.dateTo)
      qb.andWhere(`(p.payment_date AT TIME ZONE 'Asia/Dhaka')::date <= :dateTo`, { dateTo: query.dateTo });

    const [items, total] = await qb.getManyAndCount();
    return { items, total, page, limit };
  }

  async findReceipt(paymentId: string) {
    const receipt = await this.receiptsRepo.findOne({
      where: { paymentId },
      relations: [
        'payment',
        'payment.studentFee',
        'student',
        'student.school',
        'student.schoolClass',
        'student.section',
        'student.academicYear',
      ],
    });
    if (!receipt) throw new NotFoundException('Receipt not found');
    const { student, ...details } = receipt;
    return {
      ...details,
      student: {
        id: student.id,
        name: student.name,
        admissionNumber: student.admissionNumber,
        school: student.school && { id: student.school.id, name: student.school.name },
        schoolClass: student.schoolClass && { id: student.schoolClass.id, name: student.schoolClass.name },
        section: student.section && { id: student.section.id, name: student.section.name },
        academicYear: student.academicYear && { id: student.academicYear.id, name: student.academicYear.name },
      },
    };
  }

  async findReceipts(schoolId: string, search?: string) {
    if (search && search.length > 150) throw new BadRequestException('Search is too long');
    const qb = this.receiptsRepo
      .createQueryBuilder('r')
      .leftJoinAndSelect('r.payment', 'payment')
      .leftJoinAndSelect('payment.studentFee', 'fee')
      .leftJoin('r.student', 'student')
      .addSelect(['student.id', 'student.name', 'student.admissionNumber'])
      .where('payment.school_id = :schoolId', { schoolId })
      .orderBy('r.createdAt', 'DESC')
      .take(100);

    if (search) {
      qb.andWhere('(r.receipt_number ILIKE :search OR student.name ILIKE :search OR student.admission_number ILIKE :search)', {
        search: likeContains(search),
      });
    }
    return qb.getMany();
  }

  // ---------- Student dues ----------

  /**
   * Reconciles a student's unpaid snapshots for every academic year present
   * in their fee rows. Year-scoped so rows of one year are never recomputed
   * against another year's structure. Best-effort — callers render the stored
   * rows if the sync fails.
   */
  private async syncStudentFeeSnapshots(studentId: string): Promise<void> {
    try {
      const rows = await this.feesRepo.find({
        where: { studentId },
        select: ['academicYearId'],
      });
      for (const yearId of [...new Set(rows.map((r) => r.academicYearId))]) {
        await this.recalculateStudentFees(studentId, yearId);
      }
    } catch (error) {
      // sync is best-effort — the reads below still return the stored rows,
      // but a failure must leave a trace (OWASP A09).
      this.logger.warn(`Fee recalculation for student ${studentId} failed: ${(error as Error)?.message ?? error}`);
    }
  }

  /** All month rows for a student (paid and unpaid) — preserves the origin month of each due. */
  async studentDues(studentId: string) {
    await this.syncStudentFeeSnapshots(studentId);
    const fees = await this.feesRepo.find({
      where: { studentId },
      order: { month: 'ASC' },
    });
    return fees
      .filter((f) => f.status !== StudentFeeStatus.CANCELLED)
      .map((f) => ({
        id: f.id,
        month: f.month,
        baseAmount: parseFloat(f.baseAmount),
        discountAmount: parseFloat(f.discountAmount),
        payableAmount: parseFloat(f.payableAmount),
        paidAmount: parseFloat(f.paidAmount),
        dueAmount: toMoney(parseFloat(f.payableAmount) - parseFloat(f.paidAmount)),
        status: f.status,
        breakdown: f.breakdown,
      }));
  }

  async studentFeeSummary(studentId: string, academicYearId?: string) {
    await this.syncStudentFeeSnapshots(studentId);
    const fees = await this.feesRepo.find({
      where: {
        studentId,
        deletedAt: IsNull(),
        ...(academicYearId ? { academicYearId } : {}),
      },
    });
    const active = fees.filter((f) => f.status !== StudentFeeStatus.CANCELLED);
    const baseAmount = toMoney(active.reduce((s, f) => s + parseFloat(f.baseAmount), 0));
    const discountAmount = toMoney(active.reduce((s, f) => s + parseFloat(f.discountAmount), 0));
    const payableAmount = toMoney(active.reduce((s, f) => s + parseFloat(f.payableAmount), 0));
    const paidAmount = toMoney(active.reduce((s, f) => s + parseFloat(f.paidAmount), 0));
    return {
      baseAmount,
      discountAmount,
      payableAmount,
      paidAmount,
      dueAmount: toMoney(payableAmount - paidAmount),
      months: active
        .sort((a, b) => a.month - b.month)
        .map((f) => ({
          id: f.id,
          month: f.month,
          baseAmount: parseFloat(f.baseAmount),
          discountAmount: parseFloat(f.discountAmount),
          payableAmount: parseFloat(f.payableAmount),
          paidAmount: parseFloat(f.paidAmount),
          dueAmount: toMoney(parseFloat(f.payableAmount) - parseFloat(f.paidAmount)),
          status: f.status,
        })),
    };
  }

  /**
   * Head-wise dues of a student, month by month — powers the dues detail
   * modal. Each due month lists every fee head with its payable, paid and
   * due amount (installment-friendly partial payments included).
   */
  async studentDuesByHead(studentId: string, academicYearId?: string) {
    await this.syncStudentFeeSnapshots(studentId);
    const fees = await this.feesRepo.find({
      where: {
        studentId,
        deletedAt: IsNull(),
        ...(academicYearId ? { academicYearId } : {}),
      },
      order: { month: 'ASC' },
    });

    const active = fees.filter((f) => {
      if (f.status === StudentFeeStatus.CANCELLED) return false;
      return toMoney(parseFloat(f.payableAmount) - parseFloat(f.paidAmount)) > 0;
    });

    if (active.length === 0) {
      return {
        months: [],
        totals: { payable: 0, paid: 0, due: 0 },
      };
    }

    const payments = await this.paymentsRepo.find({
      where: { studentId, status: PaymentStatus.COMPLETED },
    });
    const paymentsByFee = new Map<string, Payment[]>();
    for (const p of payments) {
      const list = paymentsByFee.get(p.studentFeeId) ?? [];
      list.push(p);
      paymentsByFee.set(p.studentFeeId, list);
    }

    let totals = { payable: 0, paid: 0, due: 0 };
    const months = active.map((f) => {
      const breakdown = f.breakdown ?? [];
      const headPaid = computeHeadWisePaid(breakdown, paymentsByFee.get(f.id) ?? []);

      const heads = breakdown
        .map((b) => {
          const paid = toMoney(headPaid.get(b.feeHeadId) ?? 0);
          const due = toMoney(b.payable - paid);
          return {
            feeHeadId: b.feeHeadId,
            feeHeadName: b.feeHeadName,
            payable: toMoney(b.payable),
            paid,
            due,
          };
        })
        // Fully-paid heads stay visible in a partially-due month so the
        // month totals reconcile with the fee's stored paidAmount (dropping
        // them would make collected money vanish from the sums).
        .filter((h) => h.due > 0.009 || h.paid > 0.009);

      const payable = toMoney(heads.reduce((s, h) => s + h.payable, 0));
      const paid = toMoney(heads.reduce((s, h) => s + h.paid, 0));
      const due = toMoney(heads.reduce((s, h) => s + h.due, 0));
      totals = {
        payable: toMoney(totals.payable + payable),
        paid: toMoney(totals.paid + paid),
        due: toMoney(totals.due + due),
      };

      return {
        id: f.id,
        academicYearId: f.academicYearId,
        month: f.month,
        heads,
        payable,
        paid,
        due,
        status: f.status,
      };
    });

    return { months, totals };
  }

  async findFeeById(id: string): Promise<StudentFee> {
    const fee = await this.feesRepo.findOne({ where: { id } });
    if (!fee) throw new NotFoundException('Student fee record not found');
    return fee;
  }
}
