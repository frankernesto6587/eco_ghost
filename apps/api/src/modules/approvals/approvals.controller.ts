import { Body, Controller, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { CurrentUser, OrgId, OrgRole, Roles } from '../../common/decorators';
import { RolesGuard } from '../../common/guards';
import { ApprovalsService } from './approvals.service';
import {
  ApprovalQueryDto, ApprovalVersionDto, ApproveDto, BatchApproveDto, CorrectionVersionDto,
  CorrectionVisibilityDto, EditApprovalDto, ProposeCorrectionDto, RejectCorrectionDto, RejectDto,
} from './dto';

@ApiTags('approvals')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Controller('approvals')
export class ApprovalsController {
  constructor(private readonly approvals: ApprovalsService) {}

  @Get()
  @ApiOperation({ summary: 'Bandeja: lo que espera revision (review) o lo que envie yo (mine)' })
  list(@OrgId() orgId: string, @CurrentUser('id') userId: string, @OrgRole() role: Role, @Query() q: ApprovalQueryDto) {
    return this.approvals.list(orgId, { userId, role }, q);
  }

  @Get('counts')
  @ApiOperation({ summary: 'Numeros para las insignias' })
  counts(@OrgId() orgId: string, @CurrentUser('id') userId: string, @OrgRole() role: Role,
    @Query() query: CorrectionVisibilityDto) {
    return this.approvals.counts(orgId, { userId, role }, query.includeCorrections);
  }

  @Post(':id/corrections')
  @Roles(Role.OWNER, Role.ADMIN)
  @ApiOperation({ summary: 'Proponer una corrección sin modificar el movimiento contabilizado' })
  proposeCorrection(@OrgId() orgId: string, @CurrentUser('id') userId: string, @OrgRole() role: Role,
    @Param('id') id: string, @Body() dto: ProposeCorrectionDto) {
    return this.approvals.proposeCorrection(orgId, { userId, role }, id, dto.edits, dto.version);
  }

  @Post('corrections/:id/approve')
  @Roles(Role.OWNER, Role.ADMIN)
  @ApiOperation({ summary: 'Aplicar la corrección revisada al movimiento original' })
  approveCorrection(@OrgId() orgId: string, @CurrentUser('id') userId: string, @OrgRole() role: Role,
    @Param('id') id: string, @Body() dto: CorrectionVersionDto) {
    return this.approvals.approveCorrection(orgId, { userId, role }, id, dto.version);
  }

  @Post('corrections/:id/reject')
  @Roles(Role.OWNER, Role.ADMIN)
  @ApiOperation({ summary: 'Rechazar la corrección y conservar el movimiento' })
  rejectCorrection(@OrgId() orgId: string, @CurrentUser('id') userId: string, @OrgRole() role: Role,
    @Param('id') id: string, @Body() dto: RejectCorrectionDto) {
    return this.approvals.rejectCorrection(orgId, { userId, role }, id, dto.reason, dto.version);
  }

  @Post('corrections/:id/withdraw')
  @Roles(Role.OWNER, Role.ADMIN)
  @ApiOperation({ summary: 'Retirar mi corrección pendiente sin retirar el movimiento' })
  withdrawCorrection(@OrgId() orgId: string, @CurrentUser('id') userId: string, @OrgRole() role: Role,
    @Param('id') id: string, @Body() dto: CorrectionVersionDto) {
    return this.approvals.withdrawCorrection(orgId, { userId, role }, id, dto.version);
  }

  @Post('batch-approve')
  @Roles(Role.OWNER, Role.ADMIN)
  @ApiOperation({ summary: 'Aprobar una selección confirmada, con resultado por solicitud' })
  batchApprove(@OrgId() orgId: string, @CurrentUser('id') userId: string, @OrgRole() role: Role, @Body() dto: BatchApproveDto) {
    return this.approvals.batchApprove(orgId, { userId, role }, dto);
  }

  @Post(':id/approve')
  @Roles(Role.OWNER, Role.ADMIN)
  @ApiOperation({ summary: 'Aprobar, con correcciones opcionales' })
  approve(@OrgId() orgId: string, @CurrentUser('id') userId: string, @OrgRole() role: Role, @Param('id') id: string, @Body() dto: ApproveDto) {
    return this.approvals.approve(orgId, { userId, role }, id, dto.edits, dto.version);
  }

  @Post(':id/reject')
  @Roles(Role.OWNER, Role.ADMIN)
  @ApiOperation({ summary: 'Rechazar con motivo' })
  reject(@OrgId() orgId: string, @CurrentUser('id') userId: string, @OrgRole() role: Role, @Param('id') id: string, @Body() dto: RejectDto) {
    return this.approvals.reject(orgId, { userId, role }, id, dto.reason, dto.version);
  }

  @Post(':id/request-correction')
  @Roles(Role.OWNER, Role.ADMIN)
  @ApiOperation({ summary: 'Devolver la solicitud al autor para que la corrija' })
  requestCorrection(@OrgId() orgId: string, @CurrentUser('id') userId: string, @OrgRole() role: Role, @Param('id') id: string, @Body() dto: RejectDto) {
    return this.approvals.reject(orgId, { userId, role }, id, dto.reason, dto.version, true);
  }

  @Patch(':id')
  @Roles(Role.OWNER, Role.ADMIN, Role.ACCOUNTANT)
  @ApiOperation({ summary: 'El autor corrige lo suyo pendiente o rechazado (un rechazado se reenvia)' })
  edit(@OrgId() orgId: string, @CurrentUser('id') userId: string, @OrgRole() role: Role, @Param('id') id: string, @Body() dto: EditApprovalDto) {
    const { version, ...edits } = dto;
    return this.approvals.edit(orgId, { userId, role }, id, edits, version);
  }

  @Post(':id/resubmit')
  @Roles(Role.OWNER, Role.ADMIN, Role.ACCOUNTANT)
  @ApiOperation({ summary: 'Reenviar un rechazado sin cambios' })
  resubmit(@OrgId() orgId: string, @CurrentUser('id') userId: string, @OrgRole() role: Role, @Param('id') id: string, @Body() dto: ApprovalVersionDto) {
    return this.approvals.resubmit(orgId, { userId, role }, id, dto?.version);
  }

  @Post(':id/withdraw')
  @Roles(Role.OWNER, Role.ADMIN, Role.ACCOUNTANT)
  @ApiOperation({ summary: 'Retirar lo mio pendiente o rechazado' })
  withdraw(@OrgId() orgId: string, @CurrentUser('id') userId: string, @OrgRole() role: Role, @Param('id') id: string, @Body() dto: ApprovalVersionDto) {
    return this.approvals.withdraw(orgId, { userId, role }, id, dto?.version);
  }
}
