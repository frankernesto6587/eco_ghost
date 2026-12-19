import { forgetReceipts } from '../telegram/telegram-routes';
import { Body, ConflictException, Controller, ForbiddenException, Patch, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Prisma, Role } from '@prisma/client';
import { lockWriter } from '../../common/approval-policy';
import { CurrentUser, OrgId, Roles } from '../../common/decorators';
import { RolesGuard } from '../../common/guards';
import { Configuration, object, organizationCatalog, parseSettings, ready, valid } from './configuration';

@ApiTags('assistant')
@ApiBearerAuth()
@UseGuards(RolesGuard)
@Controller('assistant')
export class DirectController {
  constructor(private readonly config: Configuration) {}

  @Patch('direct')
  @Roles(Role.OWNER, Role.ADMIN, Role.ACCOUNTANT)
  @ApiOperation({ summary: 'Activar o desactivar el chat directo en mi propia cuenta vinculada' })
  async change(@OrgId() orgId: string, @CurrentUser('id') userId: string, @Body() body: unknown) {
    valid(
      object(body) &&
        Object.keys(body).length === 2 &&
        typeof body.enabled === 'boolean' &&
        typeof body.consentVersion === 'string' &&
        body.consentVersion.length <= 128,
    );
    const { enabled, consentVersion } = body;
    try {
      return await this.config.db.$transaction(async (db) => {
        const { telegramId } = await lockWriter(db, orgId, userId);
        // Un usuario con varias organizaciones debe elegir expresamente el destino en Eco.
        // El chatId y el usuario salen de la sesión y del vínculo, nunca del formulario.
        await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'direct:' + userId}))`;
        const current = await db.assistantRoute.findUnique({ where: { privateUserId: userId } });
        if (!enabled) {
          if (!current || current.orgId !== orgId) return { enabled };
          const target = { orgId, userId, chatId: current.chatId, threadId: 0 };
          await forgetReceipts(db, target);
          await db.assistantContext.deleteMany({ where: target });
          await db.assistantBatch.updateMany({
            where: { ...target, state: { in: ['ACTIVE', 'PAUSED', 'REVIEW'] } },
            data: { state: 'CANCELLED', expiresAt: new Date(), screen: {}, version: { increment: 1 } },
          });
          await db.assistantRoute.delete({ where: { id: current.id } });
        } else {
          valid(telegramId !== null && telegramId > 0n, 'Vincula Telegram antes de activar el chat directo.');
          if (current && (current.orgId !== orgId || current.chatId !== telegramId)) {
            throw new ConflictException('Desactiva primero el chat directo en la otra organización.');
          }
          await db.$queryRaw`SELECT "orgId" FROM assistant_settings WHERE "orgId" = ${orgId} FOR SHARE`;
          const settings = await db.assistantSettings.findUnique({ where: { orgId } });
          if (
            !ready() ||
            !settings?.enabled ||
            (settings.allowedUsers.length && !settings.allowedUsers.includes(userId))
          ) {
            throw new ForbiddenException('Asistente desactivado o sin autorización.');
          }
          parseSettings(settings, await organizationCatalog(db, orgId, settings.providers));
          const [identity] = await db.$queryRaw<{ consentScope: string }[]>`
            SELECT p."consentScope" FROM assistant_preferences p
            JOIN org_members m ON m."orgId" = p."orgId" AND m."userId" = p."userId"
            WHERE p."orgId" = ${orgId} AND p."userId" = ${userId} AND p."consentAt" >= m."joinedAt"
            FOR SHARE OF p`;
          if (
            !identity ||
            identity.consentScope !== consentVersion ||
            consentVersion !== (await this.config.consentScope(orgId, settings, db))
          ) {
            throw new ConflictException(
              'Revisa los permisos y acepta los destinos actuales antes de activar el chat.',
            );
          }
          if (current) return { enabled };
          await db.assistantRoute.create({
            data: { orgId, privateUserId: userId, chatId: telegramId, threadId: 0, dedicated: true },
          });
        }
        await db.auditLog.create({
          data: {
            orgId,
            userId,
            entity: 'AssistantPreference',
            entityId: userId,
            action: enabled ? 'ASSISTANT_DIRECT_ENABLE' : 'ASSISTANT_DIRECT_DISABLE',
          },
        });
        return { enabled };
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && ['P2002', 'P2034'].includes(error.code)) {
        throw new ConflictException('El destino cambió. Actualiza los ajustes del chat directo.');
      }
      throw error;
    }
  }
}
