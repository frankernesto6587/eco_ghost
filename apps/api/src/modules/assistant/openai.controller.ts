import {
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Header,
  Patch,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AssistantCredential, Prisma, Role } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { lockWriter } from '../../common/approval-policy';
import { CurrentUser, OrgId, Roles } from '../../common/decorators';
import { RolesGuard } from '../../common/guards';
import { resetConsent } from '../telegram/telegram-routes';
import { Configuration, json, object, valid } from './configuration';
import { credentialReady, encryptCredential, isProjectKey } from './openai-credentials';
import { usesOpenAI, withoutOpenAI } from './openai-models';

type Change = { version: string | null; key: string | null };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const select = { version: true, updatedAt: true } as const;

function statusOf(record: Pick<AssistantCredential, 'version' | 'updatedAt'> | null, active: boolean) {
  return {
    ready: credentialReady(),
    configured: !!record,
    version: record?.version ?? null,
    updatedAt: record?.updatedAt.toISOString() ?? null,
    active,
  };
}

@ApiTags('assistant')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Controller('assistant')
export class OpenAIController {
  constructor(private readonly config: Configuration) {}

  @Get('openai')
  @Roles(Role.OWNER)
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'Consultar el estado de la credencial de OpenAI de la organización' })
  status(@OrgId() orgId: string, @CurrentUser('id') userId: string) {
    return this.access(orgId, userId);
  }

  @Patch('openai')
  @Roles(Role.OWNER)
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({ summary: 'Guardar, reemplazar o retirar la credencial de OpenAI' })
  async change(@OrgId() orgId: string, @CurrentUser('id') userId: string, @Body() body: unknown) {
    valid(
      object(body) && Object.keys(body).length === 2 && Object.hasOwn(body, 'version') && Object.hasOwn(body, 'key'),
    );
    const { version, key } = body;
    valid(version === null || (typeof version === 'string' && uuid.test(version)));
    valid(key === null || isProjectKey(key), 'Introduce una clave de proyecto o de cuenta de servicio de OpenAI');
    return this.access(orgId, userId, { version, key });
  }

  private async access(orgId: string, userId: string, change?: Change) {
    try {
      return await this.config.db.$transaction(
        async (db) => {
          const member = await lockWriter(db, orgId, userId);
          if (member.role !== Role.OWNER) throw new ForbiddenException();
          if (change) {
            // Mismo orden que en la selección de modelos. También cubre el primer guardado
            // cuando todavía no hay ninguna fila de configuración o credenciales.
            await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'assistant-key:' + orgId}))`;
            await db.$queryRaw`SELECT "orgId" FROM assistant_settings WHERE "orgId" = ${orgId} FOR UPDATE`;
          }
          const settings = await db.assistantSettings.findUnique({
            where: { orgId },
            select: { enabled: true, providers: true, updatedAt: true },
          });
          const selected = !!settings && usesOpenAI(settings.providers);
          const active = selected && settings.enabled;
          const current = await db.assistantCredential.findUnique({ where: { orgId }, select });
          if (!change) return statusOf(current, active);
          if ((current?.version ?? null) !== change.version) throw new ConflictException();
          if (!current && change.key === null) return statusOf(null, active);

          let credential = null;
          if (change.key !== null) {
            const version = randomUUID();
            const data = { version, ciphertext: encryptCredential(orgId, version, change.key) };
            credential = current
              ? await db.assistantCredential.update({ where: { orgId, version: current.version }, data, select })
              : await db.assistantCredential.create({ data: { orgId, ...data }, select });
          } else if (current) {
            await db.assistantCredential.delete({
              where: { orgId, version: current.version },
              select: { orgId: true },
            });
          }

          if (selected) {
            await db.assistantSettings.update({
              where: { orgId },
              data: {
                updatedAt: new Date(Math.max(Date.now(), settings.updatedAt.getTime() + 1)),
                ...(!credential && { enabled: false, providers: json(withoutOpenAI(settings.providers)) }),
              },
            });
            await resetConsent(db, orgId);
          }
          const result = statusOf(credential, !!credential && active);
          await db.auditLog.create({
            data: {
              orgId,
              userId,
              entity: 'AssistantCredential',
              entityId: orgId,
              action: !credential
                ? 'ASSISTANT_OPENAI_REVOKE'
                : current
                  ? 'ASSISTANT_OPENAI_REPLACE'
                  : 'ASSISTANT_OPENAI_CREATE',
              metadata: { configured: result.configured, active: result.active },
            },
          });
          return result;
        },
        { isolationLevel: change ? 'ReadCommitted' : 'RepeatableRead' },
      );
    } catch (error) {
      // El filtro HTTP expone Error.message. No propagar argumentos de Prisma ni del cifrado.
      if (error instanceof ForbiddenException) throw new ForbiddenException('Solo el propietario gestiona OpenAI');
      if (
        error instanceof ConflictException ||
        (error instanceof Prisma.PrismaClientKnownRequestError && ['P2002', 'P2025', 'P2034'].includes(error.code))
      ) {
        throw new ConflictException('La credencial cambió. Actualiza los ajustes de OpenAI.');
      }
      throw new ServiceUnavailableException('No se pudo gestionar la credencial de OpenAI');
    }
  }
}
