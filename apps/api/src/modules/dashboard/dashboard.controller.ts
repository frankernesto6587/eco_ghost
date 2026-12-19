import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsDateString } from 'class-validator';
import { DashboardService } from './dashboard.service';
import { Role } from '@prisma/client';
import { CurrentUser, OrgId, OrgRole } from '../../common/decorators';
import { RolesGuard } from '../../common/guards';
import { CorrectionVisibilityDto } from '../approvals/dto';

export class DashboardQueryDto extends CorrectionVisibilityDto {
  @ApiPropertyOptional({ enum: ['entries', 'legs'] })
  @IsOptional()
  @IsIn(['entries', 'legs'])
  view?: 'entries' | 'legs';

  @ApiPropertyOptional({ example: '2026-01-01' })
  @IsOptional()
  @IsDateString()
  from?: string;

  @ApiPropertyOptional({ example: '2026-01-31' })
  @IsOptional()
  @IsDateString()
  to?: string;
}

@ApiTags('dashboard')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Controller('dashboard')
export class DashboardController {
  constructor(private readonly dashboardService: DashboardService) {}

  @Get('overview')
  getOverview(
    @OrgId() orgId: string,
    @CurrentUser('id') userId: string,
    @OrgRole() role: Role,
    @Query() query: DashboardQueryDto,
  ) {
    return this.dashboardService.getOverview(orgId, { userId, role }, query.from, query.to, query.view, query.includeCorrections);
  }
}
