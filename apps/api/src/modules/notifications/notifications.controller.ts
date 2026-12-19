import { Body, Controller, Get, HttpCode, HttpStatus, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsArray, IsOptional, IsString } from 'class-validator';
import { Notification, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CurrentUser, OrgId } from '../../common/decorators';
import { RolesGuard } from '../../common/guards';
import { notificationAccess } from './notification-access';

export class MarkReadDto {
  @ApiPropertyOptional({ description: 'Ids a marcar como leidos; sin ids, todos' })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  ids?: string[];
}

/** Avisos para el usuario en la organizacion activa (p. ej. "tu gasto fue aprobado"). */
@ApiTags('notifications')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  @ApiOperation({ summary: 'Mis avisos, los mas nuevos primero' })
  async list(@OrgId() orgId: string, @CurrentUser('id') userId: string) {
    const allowed = await notificationAccess(this.prisma, orgId, userId);
    return this.prisma.$queryRaw<Notification[]>`
      SELECT n.* FROM notifications n WHERE ${allowed} ORDER BY n."createdAt" DESC, n.id DESC LIMIT 50`;
  }

  @Post('read')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Marcar como leidos' })
  async markRead(@OrgId() orgId: string, @CurrentUser('id') userId: string, @Body() dto: MarkReadDto) {
    if (dto.ids?.length === 0) return;
    const allowed = await notificationAccess(this.prisma, orgId, userId);
    const selected = dto.ids ? Prisma.sql`AND n.id IN (${Prisma.join(dto.ids)})` : Prisma.empty;
    await this.prisma.$executeRaw`
      UPDATE notifications n SET "isRead" = true WHERE NOT n."isRead" AND ${allowed} ${selected}`;
  }
}
