import { forgetReceipts } from '../telegram/telegram-routes';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { OrgMember, Prisma, Role } from '@prisma/client';
import { lockWriter } from '../../common/approval-policy';
import { canApprove } from '../../common/tx-filters';

type Tx = Prisma.TransactionClient;
type Member = Pick<OrgMember, 'id' | 'userId' | 'role'>;

export async function lockAdministrator(tx: Tx, orgId: string, actorId: string, ownerOnly = false) {
  const actor = await lockWriter(tx, orgId, actorId);
  if (ownerOnly ? actor.role !== Role.OWNER : !canApprove(actor.role)) throw new ForbiddenException();
}

/** El bloqueo de la membresía se comparte con los servicios que escriben en nombre del usuario. */
export async function lockMembers(tx: Tx, orgId: string, memberIds: string[]) {
  if (!memberIds.length) return [];
  return tx.$queryRaw<Member[]>`
    SELECT id, "userId", role FROM org_members
    WHERE "orgId" = ${orgId} AND id IN (${Prisma.join(memberIds)})
    ORDER BY id FOR UPDATE`;
}

export async function lockMember(tx: Tx, orgId: string, memberId: string) {
  const [member] = await lockMembers(tx, orgId, [memberId]);
  if (!member) throw new NotFoundException('El miembro no pertenece a esta organización.');
  if (member.role === Role.OWNER) throw new ForbiddenException('No se puede modificar al propietario.');
  return member;
}

/** Invalidar accesos en la misma transacción que la baja o pérdida del permiso de escritura.
 * Las solicitudes ya enviadas, operaciones, entregas y auditorías conservan su identidad. */
export async function revokeMemberAccess(tx: Tx, orgId: string, actorId: string, members: Member[]) {
  if (!members.length) return;
  const userIds = members.map((member) => member.userId);
  const scope = { orgId, userId: { in: userIds } };
  const now = new Date();
  const [settings] = await tx.$queryRaw<{ allowedUsers: string[] }[]>`
    SELECT "allowedUsers" FROM assistant_settings WHERE "orgId" = ${orgId} FOR UPDATE`;
  if (settings?.allowedUsers.length) {
    const removed = new Set(userIds);
    const allowedUsers = settings.allowedUsers.filter((id) => !removed.has(id));
    // Una lista vacía significa acceso general. Si se quitó al último, cerrar por defecto.
    if (allowedUsers.length !== settings.allowedUsers.length) {
      await tx.assistantSettings.update({
        where: { orgId }, data: { allowedUsers, ...(!allowedUsers.length && { enabled: false }) },
      });
    }
  }
  await tx.assistantPreference.updateMany({
    where: scope, data: { consentAt: null, consentScope: null, aliases: {} },
  });
  await tx.assistantAlert.updateMany({
    where: scope,
    data: { enabled: false, version: { increment: 1 }, leaseId: null, leaseUntil: null, lastError: 'ACCESS' },
  });
  await forgetReceipts(tx, scope);
  await tx.assistantContext.deleteMany({ where: scope });
  await tx.assistantRoute.deleteMany({ where: { orgId, privateUserId: { in: userIds } } });
  await tx.assistantBatch.updateMany({
    where: { ...scope, state: { in: ['ACTIVE', 'PAUSED', 'REVIEW'] } },
    data: { state: 'EXPIRED', expiresAt: now, screen: {}, version: { increment: 1 } },
  });
  await tx.assistantDraft.updateMany({
    where: { batch: scope, input: scope, state: { in: ['DRAFT', 'SENDING'] }, entryId: null },
    data: { state: 'REMOVED', selected: false },
  });
  // El inbox no debe reanudar extracciones incompletas de la membresía anterior.
  await tx.assistantInput.updateMany({
    where: { ...scope, state: { in: ['RECEIVED', 'TRANSCRIBED', 'EXTRACTED', 'ANSWERED'] } },
    data: { state: 'DONE', extraction: null },
  });
  await tx.telegramPairingToken.deleteMany({ where: scope });
  await tx.telegramExpenseDraft.updateMany({
    where: { ...scope, expiresAt: { gt: now }, state: { notIn: ['CANCELLED', 'SAVED', 'FAILED'] } },
    data: { state: 'CANCELLED', expiresAt: now, version: { increment: 1 } },
  });
  await tx.auditLog.createMany({
    data: members.map((member) => ({
      orgId, userId: actorId, entity: 'OrgMember', entityId: member.id, action: 'ASSISTANT_ACCESS_REVOKE',
      metadata: { userId: member.userId, previousRole: member.role },
    })),
  });
}
