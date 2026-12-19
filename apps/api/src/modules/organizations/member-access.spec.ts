import { ForbiddenException } from '@nestjs/common';
import { Prisma, Role } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { TelegramNotificationsService } from '../telegram/telegram-notifications.service';
import { revokeMemberAccess } from './member-access';
import { OrganizationsService } from './organizations.service';

const member = { id: 'm', userId: 'u', role: Role.ACCOUNTANT };

function client(allowedUsers: string[]) {
  return {
    $queryRaw: jest.fn().mockResolvedValue([{ allowedUsers }]),
    assistantSettings: { update: jest.fn() },
    assistantPreference: { updateMany: jest.fn() },
    assistantRoute: { deleteMany: jest.fn() },
    assistantAlert: { updateMany: jest.fn() },
    assistantContext: { deleteMany: jest.fn() },
    assistantBatch: { updateMany: jest.fn() },
    assistantDraft: { updateMany: jest.fn() },
    assistantInput: { updateMany: jest.fn() },
    telegramPairingToken: { deleteMany: jest.fn() },
    telegramExpenseDraft: { updateMany: jest.fn() },
    auditLog: { createMany: jest.fn() },
    orgMember: { delete: jest.fn() },
  };
}

describe('Revocación de acceso del asistente', () => {
  it.each([
    { allowed: ['u'], expected: { allowedUsers: [], enabled: false } },
    { allowed: ['otro', 'u'], expected: { allowedUsers: ['otro'] } },
    { allowed: ['otro'], expected: null },
    { allowed: [], expected: null },
  ])('la baja nunca amplía la lista $allowed', async ({ allowed, expected }) => {
    const db = client(allowed);
    await revokeMemberAccess(db as unknown as Prisma.TransactionClient, 'org', 'admin', [member]);
    if (expected) {
      expect(db.assistantSettings.update).toHaveBeenCalledWith({ where: { orgId: 'org' }, data: expected });
    } else expect(db.assistantSettings.update).not.toHaveBeenCalled();
    const scope = { orgId: 'org', userId: { in: ['u'] } };
    expect(db.assistantPreference.updateMany).toHaveBeenCalledWith({
      where: scope, data: { consentScope: null, consentAt: null, aliases: {} },
    });
    expect(db.assistantDraft.updateMany.mock.calls[0][0].where).toMatchObject({
      input: scope, batch: scope, entryId: null, state: { in: ['DRAFT', 'SENDING'] },
    });
    expect(db.assistantAlert.updateMany.mock.calls[0][0]).toMatchObject({
      where: scope, data: { version: { increment: 1 }, enabled: false, leaseId: null, leaseUntil: null },
    });
  });

  it('revalida al administrador antes de dar de baja o notificar', async () => {
    const db = client([]);
    db.$queryRaw.mockResolvedValueOnce([member]);
    const prisma = { $transaction: (fn: (tx: typeof db) => unknown) => fn(db) } as unknown as PrismaService;
    const notify = jest.fn();
    const service = new OrganizationsService(prisma, { notify } as unknown as TelegramNotificationsService);
    await expect(service.removeMember('org', 'target', 'u')).rejects.toThrow(ForbiddenException);
    expect(db.orgMember.delete).not.toHaveBeenCalled();
    expect(db.assistantPreference.updateMany).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });
});
