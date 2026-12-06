import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  Query,
  UseGuards,
  ParseUUIDPipe,
  ParseIntPipe,
  BadRequestException,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import { FeeCollectionService } from './fee-collection.service';
import { FeeReconcileService } from './fee-reconcile.service';
import {
  GenerateFeesDto,
  CollectPaymentDto,
  CancelPaymentDto,
  ListPaymentsQueryDto,
  ListFeeAdjustmentsQueryDto,
  ResolveFeeAdjustmentDto,
  MoveAdjustmentPaymentsDto,
} from './dto/fee-collection.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AccessGuard } from '../auth/guards/access.guard';
import { Permissions } from '../common/decorators/permissions.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { SchoolScopeGuard } from '../students/school-scope.guard';

@ApiTags('Fee Collection')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, AccessGuard, SchoolScopeGuard)
@Controller('fee-collection')
export class FeeCollectionController {
  constructor(
    private readonly service: FeeCollectionService,
    private readonly reconcileService: FeeReconcileService,
  ) {}

  @Post('generate')
  @Permissions({ module: 'fee-collection', action: 'create', resource: 'monthly-collection' })
  @ApiOperation({ summary: 'Generate monthly fee snapshots for active students' })
  generate(@Body() dto: GenerateFeesDto) {
    return this.service.generateFees(dto);
  }

  @Post('recalculate')
  @Permissions({ module: 'fee-collection', action: 'create', resource: 'monthly-collection' })
  @ApiOperation({
    summary:
      'Recalculate unpaid fee snapshots against the current structure/discounts (paid months untouched)',
  })
  recalculate(@Body() dto: GenerateFeesDto) {
    return this.service.recalculateFees(dto);
  }

  @Get('monthly')
  @Permissions({ module: 'fee-collection', action: 'read', resource: 'monthly-collection' })
  @ApiOperation({ summary: 'Monthly collection list for a class/section' })
  monthly(
    @Query('schoolId', ParseUUIDPipe) schoolId: string,
    @Query('academicYearId', ParseUUIDPipe) academicYearId: string,
    @Query('month', ParseIntPipe) month: number,
    @Query('classId', new ParseUUIDPipe({ optional: true })) classId?: string,
    @Query('sectionId', new ParseUUIDPipe({ optional: true })) sectionId?: string,
  ) {
    if (month < 1 || month > 12) throw new BadRequestException('Month must be between 1 and 12');
    return this.service.monthlyCollection(
      schoolId,
      academicYearId,
      month,
      classId || undefined,
      sectionId || undefined,
    );
  }

  @Get('monthly-ledger')
  @Permissions({ module: 'fee-collection', action: 'read', resource: 'monthly-collection' })
  @ApiOperation({
    summary:
      'Paginated student-month fee ledger for a school/year (month/class/section/search filters optional)',
  })
  monthlyLedger(
    @Query('schoolId', ParseUUIDPipe) schoolId: string,
    @Query('academicYearId', ParseUUIDPipe) academicYearId: string,
    @Query('month', new ParseIntPipe({ optional: true })) month?: number,
    @Query('classId', new ParseUUIDPipe({ optional: true })) classId?: string,
    @Query('sectionId', new ParseUUIDPipe({ optional: true })) sectionId?: string,
    @Query('search') search?: string,
    @Query('page', new ParseIntPipe({ optional: true })) page?: number,
    @Query('pageSize', new ParseIntPipe({ optional: true })) pageSize?: number,
  ) {
    if (month != null && (month < 1 || month > 12)) {
      throw new BadRequestException('Month must be between 1 and 12');
    }
    return this.service.monthlyLedger({
      schoolId,
      academicYearId,
      month,
      classId: classId || undefined,
      sectionId: sectionId || undefined,
      search: search || undefined,
      page,
      pageSize,
    });
  }

  @Post('payments')
  @Permissions({ module: 'fee-collection', action: 'create', resource: 'monthly-collection' })
  @ApiOperation({ summary: 'Collect a payment (full or partial) and issue a receipt' })
  collect(
    @Body() dto: CollectPaymentDto,
    @CurrentUser('id') userId: string,
  ) {
    return this.service.collectPayment(dto, userId);
  }

  @Get('payments')
  @Permissions({ module: 'fee-collection', action: 'read', resource: 'payment-history' })
  @ApiOperation({ summary: 'Payment history' })
  listPayments(@Query() query: ListPaymentsQueryDto) {
    return this.service.listPayments(query);
  }

  @Post('payments/:id/cancel')
  @Permissions({ module: 'fee-collection', action: 'delete', resource: 'payment-history' })
  @ApiOperation({ summary: 'Cancel a payment (void receipt, roll back paid amount)' })
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelPaymentDto,
    @CurrentUser('id') userId: string,
  ) {
    return this.service.cancelPayment(id, dto.reason, userId);
  }

  @Get('payments/:id/receipt')
  @Permissions({ module: 'fee-collection', action: 'read', resource: 'payment-history' })
  @ApiOperation({ summary: 'Receipt details for reprint' })
  receipt(@Param('id', ParseUUIDPipe) id: string) {
    return this.service.findReceipt(id);
  }

  @Get('receipts')
  @Permissions({ module: 'fee-collection', action: 'read', resource: 'payment-history' })
  @ApiOperation({ summary: 'Search receipts of a school' })
  receipts(
    @Query('schoolId', ParseUUIDPipe) schoolId: string,
    @Query('search') search?: string,
  ) {
    return this.service.findReceipts(schoolId, search);
  }

  @Get('students/:id/dues')
  @Permissions({ module: 'fee-collection', action: 'read' })
  @ApiOperation({ summary: 'Month-wise dues of a student (origin month preserved)' })
  dues(@Param('id', ParseUUIDPipe) id: string) {
    return this.service.studentDues(id);
  }

  @Get('students/:id/dues-by-head')
  @Permissions({ module: 'fee-collection', action: 'read' })
  @ApiOperation({ summary: 'Head-wise dues of a student per month (for the dues detail modal)' })
  duesByHead(@Param('id', ParseUUIDPipe) id: string, @Query('academicYearId', new ParseUUIDPipe({ optional: true })) academicYearId?: string) {
    return this.service.studentDuesByHead(id, academicYearId || undefined);
  }

  @Get('students/:id/fee-summary')
  @Permissions({ module: 'fee-collection', action: 'read' })
  @ApiOperation({ summary: 'Fee summary + month ledger of a student (optionally year-scoped)' })
  summary(
    @Param('id', ParseUUIDPipe) id: string,
    @Query('academicYearId', new ParseUUIDPipe({ optional: true })) academicYearId?: string,
  ) {
    return this.service.studentFeeSummary(id, academicYearId || undefined);
  }

  @Post('students/:id/reconcile')
  @Permissions({ module: 'fee-collection', action: 'create' })
  @ApiOperation({
    summary:
      'Re-apply admission-date fee rules to one student (voids pre-admission dues, never touches collected money)',
  })
  reconcile(@Param('id', ParseUUIDPipe) id: string, @CurrentUser('id') userId: string) {
    return this.reconcileService.reconcileStudent(id, { actorId: userId });
  }

  @Get('adjustments')
  @Permissions({ module: 'fee-collection', action: 'read', resource: 'fee-adjustments' })
  @ApiOperation({ summary: 'Money flagged for Finance review after fee reconciliation' })
  adjustments(@Query() query: ListFeeAdjustmentsQueryDto) {
    return this.reconcileService.listAdjustments(query);
  }

  @Post('adjustments/:id/move-payments')
  @Permissions({ module: 'fee-collection', action: 'delete', resource: 'fee-adjustments' })
  @ApiOperation({
    summary:
      'Apply the payments of a pre-admission month to the admission month (or later). Receipts and amounts stay unchanged.',
  })
  movePayments(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: MoveAdjustmentPaymentsDto,
    @CurrentUser('id') userId: string,
  ) {
    return this.reconcileService.moveAdjustmentPayments(id, dto.targetMonth, userId);
  }

  @Post('adjustments/:id/resolve')
  @Permissions({ module: 'fee-collection', action: 'update', resource: 'fee-adjustments' })
  @ApiOperation({ summary: 'Record how Finance resolved a flagged adjustment' })
  resolveAdjustment(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ResolveFeeAdjustmentDto,
    @CurrentUser('id') userId: string,
  ) {
    return this.reconcileService.resolveAdjustment(id, dto, userId);
  }
}
