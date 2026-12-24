import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { TransactionsService } from './transactions.service';
import {
  NewTransactionDto,
  UpdateTransactionDto,
  TransactionQueryDto,
  DeleteTransactionDto,
  BulkUpdateDto,
  BulkDeleteDto,
} from './dto';
import { CurrentUser, OrgId, OrgRole, Roles } from '../../common/decorators';
import { RolesGuard } from '../../common/guards';

@ApiTags('transactions')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Controller('transactions')
export class TransactionsController {
  constructor(private readonly transactionsService: TransactionsService) {}

  @Post()
  @Roles(Role.OWNER, Role.ADMIN, Role.ACCOUNTANT)
  create(
    @OrgId() orgId: string,
    @CurrentUser('id') userId: string,
    @Body() dto: NewTransactionDto,
  ) {
    const { deferApproval, ...movement } = dto;
    return this.transactionsService.create(orgId, userId, movement, undefined, deferApproval);
  }

  @Get()
  findAll(
    @OrgId() orgId: string,
    @CurrentUser('id') userId: string,
    @OrgRole() role: Role,
    @Query() query: TransactionQueryDto,
  ) {
    return this.transactionsService.findAll(orgId, query, { userId, role });
  }

  @Get('summary')
  getSummary(
    @OrgId() orgId: string,
    @CurrentUser('id') userId: string,
    @OrgRole() role: Role,
    @Query() query: TransactionQueryDto,
  ) {
    return this.transactionsService.getSummary(orgId, query, { userId, role });
  }

  @Patch('bulk')
  @Roles(Role.OWNER, Role.ADMIN, Role.ACCOUNTANT)
  bulkUpdate(
    @OrgId() orgId: string,
    @CurrentUser('id') userId: string,
    @OrgRole() role: Role,
    @Body() dto: BulkUpdateDto,
  ) {
    return this.transactionsService.bulkUpdate(orgId, userId, role, dto);
  }

  @Post('bulk/delete')
  @Roles(Role.OWNER, Role.ADMIN)
  bulkDelete(
    @OrgId() orgId: string,
    @CurrentUser('id') userId: string,
    @Body() dto: BulkDeleteDto,
  ) {
    return this.transactionsService.bulkDelete(orgId, userId, dto);
  }

  @Get(':id')
  findOne(
    @OrgId() orgId: string,
    @CurrentUser('id') userId: string,
    @OrgRole() role: Role,
    @Param('id') id: string,
  ) {
    return this.transactionsService.findOne(orgId, id, { userId, role });
  }

  @Get(':id/history')
  history(
    @OrgId() orgId: string,
    @CurrentUser('id') userId: string,
    @OrgRole() role: Role,
    @Param('id') id: string,
  ) {
    return this.transactionsService.history(orgId, id, { userId, role });
  }

  @Patch(':id')
  @Roles(Role.OWNER, Role.ADMIN)
  update(
    @OrgId() orgId: string,
    @CurrentUser('id') userId: string,
    @Param('id') id: string,
    @Body() dto: UpdateTransactionDto,
  ) {
    return this.transactionsService.update(orgId, id, userId, dto);
  }

  @Delete(':id')
  @Roles(Role.OWNER, Role.ADMIN)
  remove(
    @OrgId() orgId: string,
    @CurrentUser('id') userId: string,
    @Param('id') id: string,
    @Body() dto: DeleteTransactionDto,
  ) {
    return this.transactionsService.remove(orgId, id, userId, dto.reason);
  }

  @Patch(':id/restore')
  @Roles(Role.OWNER, Role.ADMIN)
  restore(
    @OrgId() orgId: string,
    @CurrentUser('id') userId: string,
    @Param('id') id: string,
  ) {
    return this.transactionsService.restore(orgId, id, userId);
  }
}
