import { Body, Controller, Delete, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { CurrentUser, OrgId, Roles } from '../../../common/decorators';
import { RolesGuard } from '../../../common/guards';
import { object, valid } from '../configuration';
import { AlertsService } from './alerts.service';

function version(value: unknown) {
  valid(typeof value === 'number' && Number.isSafeInteger(value) && value > 0, 'Revisa la versión de la alerta.');
  return value;
}

@ApiTags('assistant')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Roles(Role.OWNER, Role.ADMIN, Role.ACCOUNTANT)
@Controller('assistant/alerts')
export class AlertsController {
  constructor(private readonly alerts: AlertsService) {}

  @Get()
  list(@OrgId() orgId: string, @CurrentUser('id') userId: string) {
    return this.alerts.list(orgId, userId);
  }

  @Post()
  async create(@OrgId() orgId: string, @CurrentUser('id') userId: string, @Body() body: unknown) {
    valid(object(body) && Object.keys(body).length === 2 && typeof body.text === 'string' && typeof body.routeId === 'string');
    return this.alerts.save(await this.alerts.access(orgId, userId, body.routeId), body.routeId, body.text);
  }

  @Patch(':id')
  async update(@OrgId() orgId: string, @CurrentUser('id') userId: string, @Param('id') id: string, @Body() body: unknown) {
    valid(object(body));
    const expected = version(body.version);
    if (typeof body.enabled === 'boolean' && Object.keys(body).length === 2) {
      return this.alerts.change(orgId, userId, id, expected, body.enabled ? 'resume' : 'pause');
    }
    valid(Object.keys(body).length === 3 && typeof body.text === 'string' && typeof body.routeId === 'string');
    return this.alerts.save(await this.alerts.access(orgId, userId, body.routeId), body.routeId, body.text, { id, version: expected });
  }

  @Delete(':id')
  remove(@OrgId() orgId: string, @CurrentUser('id') userId: string, @Param('id') id: string, @Body() body: unknown) {
    valid(object(body) && Object.keys(body).length === 1);
    return this.alerts.change(orgId, userId, id, version(body.version), 'remove');
  }
}
