import {
  Body, ConflictException, Controller, Delete, ForbiddenException, Get, NotFoundException,
  Param, Patch, ServiceUnavailableException, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AssistantSettings, Prisma, Role } from '@prisma/client';
import { lockWriter } from '../../common/approval-policy';
import { CurrentUser, OrgId, Roles } from '../../common/decorators';
import { RolesGuard } from '../../common/guards';
import { forgetReceipts, groupRoutes, resetConsent } from '../telegram/telegram-routes';
import { normalize } from './operations';
import {
  Configuration, Model, Selection, Settings, aliases, organizationCatalog, defaults, json, object,
  parseSettings, periods, ready, valid,
} from './configuration';

const WRITERS = [Role.OWNER, Role.ADMIN, Role.ACCOUNTANT] as const;
const PROVIDERS = Object.keys(defaults.providers) as (keyof Selection)[];
const permitted = (cfg: AssistantSettings, userId: string) => !cfg.allowedUsers.length || cfg.allowedUsers.includes(userId);

async function availableModels(db: Prisma.TransactionClient, orgId: string) {
  try {
    return await organizationCatalog(db, orgId);
  } catch {
    // Un error del JSON de entorno podría contener un fragmento de su contenido.
    throw new ServiceUnavailableException('El catálogo del servidor requiere revisión');
  }
}

function safeModel(m: Model) {
  return { id: m.id, stage: m.stage, model: m.model, host: new URL(m.url).host };
}

function usageError(code: string | null): string | null {
  if (!code) return null;
  switch (code) {
    case 'LIMIT': return 'Límite de uso alcanzado';
    case 'UNAVAILABLE': return 'Proveedor no disponible';
    case 'INVALID': return 'Respuesta no válida';
    case 'AUDIO': return 'Formato de audio no compatible';
    case 'DENIED': return 'Acceso al proveedor denegado';
    default: return 'Error de procesamiento';
  }
}

function publicSettings(row: AssistantSettings, models: Model[], admin: boolean): Settings {
  // No devolver el JSON completo ni una URL configurada previamente como proveedor.
  const providers = { ...defaults.providers };
  for (const field of PROVIDERS) {
    const id = object(row.providers) && row.providers[field];
    if (typeof id === 'string' && models.some((m) => m.id === id && field.startsWith(m.stage))) providers[field] = id;
  }
  return {
    enabled: row.enabled, providers, monthlyLimitMicros: row.monthlyLimitMicros, dailyLimit: row.dailyLimit,
    expiryHours: row.expiryHours, retentionHours: row.retentionHours, allowedUsers: admin ? row.allowedUsers : [],
  };
}

function personalSettings(body: unknown) {
  valid(object(body) && typeof body.consent === 'boolean' && typeof body.compact === 'boolean' &&
    typeof body.consentVersion === 'string' && object(body.aliases));
  valid(Object.keys(body).every((k) => ['consent', 'compact', 'aliases', 'consentVersion'].includes(k)));
  const entries = aliases(body.aliases);
  const keys = Object.keys(entries).map(normalize);
  valid(keys.length === Object.keys(body.aliases).length && keys.length === new Set(keys).size &&
    keys.every((k) => k !== 'prototype' && !Object.hasOwn(Object.prototype, k)), 'Revisa los alias duplicados o reservados');
  return { consent: body.consent, compact: body.compact, consentVersion: body.consentVersion, entries };
}

async function assertOwner(db: Prisma.TransactionClient, orgId: string, userId: string) {
  const member = await lockWriter(db, orgId, userId);
  if (member.role !== Role.OWNER) throw new ForbiddenException('Solo el propietario configura el asistente');
}

@ApiTags('assistant')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Controller('assistant')
export class SettingsController {
  constructor(private readonly configuration: Configuration) {}

  @Get('settings')
  @Roles(...WRITERS)
  @ApiOperation({ summary: 'Configuración, consentimiento vigente y uso del asistente' })
  async settings(@OrgId() orgId: string, @CurrentUser('id') userId: string) {
    return this.configuration.db.$transaction(async (db) => {
      const member = await db.orgMember.findUnique({
        where: { userId_orgId: { userId, orgId } },
        select: { role: true, joinedAt: true, user: { select: { telegramId: true } } },
      });
      if (!member || member.role === 'VIEWER') throw new ForbiddenException();
      const models = await availableModels(db, orgId);
      const admin = member.role === Role.OWNER;
      const stored = await db.assistantSettings.findUnique({ where: { orgId } });
      const row: AssistantSettings = stored ?? { ...defaults, orgId, updatedAt: new Date(0) };
      const allowed = permitted(row, userId);
      const config = admin || allowed ? publicSettings(row, models, admin) : defaults;
      const selected = Object.values(config.providers);
      const routes = admin || allowed ? await db.assistantRoute.findMany({
        where: groupRoutes(orgId), orderBy: { id: 'asc' },
        select: { id: true, chatId: true, threadId: true, dedicated: true },
      }) : [];
      const directRoute = member.user.telegramId ? await db.assistantRoute.findFirst({
        where: { orgId, privateUserId: userId, chatId: { gt: 0n, equals: member.user.telegramId }, threadId: 0 },
        select: { id: true },
      }) : null;
      const consentVersion = await this.configuration.consentScope(orgId, row, db);
      const personal = await db.assistantPreference.findUnique({ where: { orgId_userId: { orgId, userId } } });
      const members = admin ? await db.orgMember.findMany({
        where: { orgId, role: { not: 'VIEWER' } }, orderBy: { user: { name: 'asc' } },
        select: { user: { select: { id: true, name: true } } },
      }) : [];
      const now = periods();
      const scope = { orgId, ...(!admin && { userId }) };
      const month = await db.assistantUsage.aggregate({
        where: { ...scope, createdAt: { gte: now.month } }, _sum: { costMicros: true },
      });
      const today = await db.assistantUsage.count({ where: { ...scope, createdAt: { gte: now.day } } });
      const recent = await db.assistantUsage.findMany({
        where: scope, orderBy: { createdAt: 'desc' }, take: 20,
        select: { stage: true, model: true, elapsedMs: true, error: true, costMicros: true, createdAt: true },
      });
      const serverReady = ready();
      return {
        admin, ready: serverReady, config, consentVersion,
        models: models.filter((m) => admin || selected.includes(m.id)).map(safeModel),
        routes: routes.map((r) => ({ ...r, chatId: r.chatId.toString() })),
        members: members.map((m) => m.user),
        personal: {
          direct: !!directRoute, directRouteId: directRoute?.id ?? null,
          consent: serverReady && row.enabled && allowed && !!personal?.consentAt &&
            personal.consentAt >= member.joinedAt && personal.consentScope === consentVersion,
          compact: personal?.compact ?? false, aliases: personal?.aliases ?? {},
        },
        usage: {
          monthMicros: month._sum.costMicros ?? 0, today,
          recent: recent.map((r) => ({
            ...r, stage: r.stage === 'speech' || r.stage === 'interpret' ? r.stage : 'otro',
            model: models.some((m) => m.id === r.model || m.model === r.model) ? r.model : 'Anterior',
            // Los errores de terceros pueden incluir cabeceras, transcripciones o credenciales.
            error: usageError(r.error),
          })),
        },
      };
    }, { isolationLevel: 'RepeatableRead' });
  }

  @Patch('settings')
  @Roles(Role.OWNER)
  @ApiOperation({ summary: 'Configurar los modelos y límites de la organización' })
  async configure(@OrgId() orgId: string, @CurrentUser('id') userId: string, @Body() body: unknown) {
    valid(object(body) && object(body.providers) && Object.keys(body).every((key) => Object.hasOwn(defaults, key)) &&
      Object.keys(body.providers).every((key) => Object.hasOwn(defaults.providers, key)));
    return this.configuration.db.$transaction(async (db) => {
      await assertOwner(db, orgId, userId);
      await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'assistant-key:' + orgId}))`;
      const config = parseSettings(body, await availableModels(db, orgId));
      const { providers, allowedUsers } = config;
      valid((!providers.speechFallback || providers.speech !== providers.speechFallback) &&
        (!providers.interpretFallback || providers.interpret !== providers.interpretFallback), 'Elige un respaldo distinto del modelo principal');
      if (allowedUsers.length) {
        // La baja o degradación debe serializarse con los cambios en la lista de acceso.
        const validUsers = await db.$queryRaw<{ userId: string }[]>`
          SELECT "userId" FROM org_members WHERE "orgId" = ${orgId}
          AND "userId" IN (${Prisma.join(allowedUsers)}) AND role <> 'VIEWER' ORDER BY "userId" FOR SHARE`;
        valid(validUsers.length === allowedUsers.length && validUsers.every(m => allowedUsers.includes(m.userId)),
          'La selección incluye usuarios sin permiso de escritura');
      }
      const previous = await db.assistantSettings.findUnique({ where: { orgId } });
      const data = { ...config, providers: json(providers) };
      await db.assistantSettings.upsert({ where: { orgId }, create: { ...data, orgId }, update: data });
      const changed = !previous || previous.retentionHours !== config.retentionHours ||
        PROVIDERS.some((key) => !object(previous.providers) || previous.providers[key] !== providers[key]);
      if (!config.enabled || changed) await resetConsent(db, orgId);
      else if (allowedUsers.length) {
        const excluded = { orgId, userId: { notIn: allowedUsers } };
        await db.assistantPreference.updateMany({ where: excluded, data: { consentAt: null, consentScope: null } });
        await forgetReceipts(db, excluded);
      }
      await db.auditLog.create({ data: {
        orgId, userId, action: 'ASSISTANT_CONFIGURE', entity: 'AssistantSettings', entityId: orgId,
        changes: json({ ...config, allowedUsers: allowedUsers.length }),
      } });
      return { saved: true };
    });
  }

  @Patch('preferences')
  @Roles(...WRITERS)
  @ApiOperation({ summary: 'Guardar alias personales y otorgar o retirar el consentimiento' })
  async preferences(@OrgId() orgId: string, @CurrentUser('id') userId: string, @Body() body: unknown) {
    const { consent, compact, entries, consentVersion } = personalSettings(body);
    return this.configuration.db.$transaction(async (db) => {
      const member = await lockWriter(db, orgId, userId);
      let consentScope: string | null = null;
      // La revocación sigue disponible si se deshabilitó el asistente o cambió el catálogo.
      if (consent) {
        valid(member.telegramId !== null, 'Vincula primero tu cuenta de Telegram');
        await db.$queryRaw`SELECT "orgId" FROM assistant_settings WHERE "orgId" = ${orgId} FOR SHARE`;
        const settings = await db.assistantSettings.findUnique({ where: { orgId } });
        if (!settings?.enabled || !permitted(settings, userId)) throw new ForbiddenException('Asistente no autorizado');
        valid(ready(), 'El servidor no está preparado para el asistente');
        parseSettings(settings, await availableModels(db, orgId));
        // Se puede consentir antes de conectar el chat privado, incluso sin grupos.
        await db.$queryRaw`SELECT id FROM assistant_routes WHERE "orgId" = ${orgId}
          AND "chatId" < 0 AND "privateUserId" IS NULL ORDER BY id FOR SHARE`;
        consentScope = await this.configuration.consentScope(orgId, settings, db);
        if (consentScope !== consentVersion) {
          throw new ConflictException('Han cambiado los destinos, el modo de escucha o la retención. Revisa los ajustes.');
        }
      }
      const data = { compact, aliases: json(entries), consentScope, consentAt: consent ? new Date() : null };
      const record = await db.assistantPreference.upsert({
        where: { orgId_userId: { orgId, userId } }, create: { ...data, orgId, userId }, update: data,
      });
      await forgetReceipts(db, { orgId, userId });
      await db.auditLog.create({ data: {
        orgId, userId, action: 'ASSISTANT_PREFERENCES', entity: 'AssistantPreference', entityId: record.id,
        metadata: { consent, consentScope, compact, aliases: Object.keys(entries).length },
      } });
      return { saved: true };
    });
  }

  @Patch('routes/:id')
  @Roles(Role.OWNER)
  @ApiOperation({ summary: 'Cambiar la escucha dedicada de un grupo o tema' })
  async setDedicated(@OrgId() orgId: string, @CurrentUser('id') userId: string, @Param('id') id: string, @Body() body: unknown) {
    valid(object(body) && Object.keys(body).length === 1 && Object.hasOwn(body, 'dedicated') && typeof body.dedicated === 'boolean');
    const { dedicated } = body;
    return this.configuration.db.$transaction(async (db) => {
      await assertOwner(db, orgId, userId);
      // Dos pulsaciones simultáneas deben producir una única revocación y auditoría.
      const [route] = await db.$queryRaw<{ dedicated: boolean }[]>`
        SELECT dedicated FROM assistant_routes WHERE id = ${id} AND "orgId" = ${orgId}
        AND "chatId" < 0 AND "privateUserId" IS NULL FOR UPDATE`;
      if (!route) throw new NotFoundException('Ruta no encontrada');
      if (route.dedicated === dedicated) return { dedicated };
      await db.assistantRoute.update({
        where: { id, AND: groupRoutes(orgId) }, data: { dedicated, activatedAt: new Date() },
      });
      await resetConsent(db, orgId);
      await db.auditLog.create({ data: {
        orgId, userId, action: 'ASSISTANT_ROUTE_MODE', entity: 'AssistantRoute', entityId: id,
        changes: { before: { dedicated: route.dedicated }, after: { dedicated } },
      } });
      return { dedicated };
    });
  }

  @Delete('routes/:id')
  @Roles(Role.OWNER)
  @ApiOperation({ summary: 'Revocar un grupo o tema autorizado' })
  async revoke(@OrgId() orgId: string, @CurrentUser('id') userId: string, @Param('id') id: string) {
    return this.configuration.db.$transaction(async (db) => {
      await assertOwner(db, orgId, userId);
      const route = await db.assistantRoute.findFirst({ where: { id, ...groupRoutes(orgId) } });
      if (!route) throw new NotFoundException('Ruta no encontrada');
      const { chatId, threadId } = route;
      await db.assistantRoute.delete({ where: { id, AND: groupRoutes(orgId) } });
      await db.telegramExpenseDraft.deleteMany({ where: { orgId, chatId, threadId } });
      if (!await db.assistantRoute.count({ where: { orgId, chatId } })) {
        // No reactivar el grupo completo mediante la compatibilidad del canal clásico.
        await db.organization.updateMany({ where: { id: orgId, telegramChatId: chatId }, data: { telegramChatId: null } });
      }
      await resetConsent(db, orgId);
      await db.auditLog.create({ data: { orgId, userId, action: 'ASSISTANT_ROUTE_REVOKE', entity: 'AssistantRoute', entityId: id } });
      return { revoked: true };
    }, { isolationLevel: 'Serializable' });
  }
}
