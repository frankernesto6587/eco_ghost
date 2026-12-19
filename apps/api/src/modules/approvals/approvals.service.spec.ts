import { BadRequestException, ConflictException, ForbiddenException, ValidationPipe } from '@nestjs/common';
import { Role, TransactionStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { TelegramNotificationsService } from '../telegram/telegram-notifications.service';
import { TransactionsService } from '../transactions/transactions.service';
import { ApprovalsService } from './approvals.service';
import { BatchApproveDto } from './dto';

const actor = { userId: 'owner', role: Role.OWNER, telegramId: 11n };
const other = { userId: 'admin', role: Role.ADMIN };
const account = { id: 'a', currency: 'MN', name: 'Efectivo', isActive: true };

function setup() {
  const head = {
    orgId: 'org', id: 'tx', createdBy: actor.userId, accountId: account.id, account, description: 'Agua', tags: [],
    date: new Date('2026-11-02T02:00:00Z'), type: 'EXPENSE', amount: 20000, debtId: null, debt: null,
    version: 1, aiAssisted: true, aiOperationId: 'op1', source: 'telegram', status: TransactionStatus.PENDING as TransactionStatus,
    linkedTransaction: null, correctionRequested: false, deletedAt: null,
  };
  const member = { role: Role.OWNER as Role, telegramId: actor.telegramId, autoApprove: true };
  const writer = jest.fn().mockResolvedValue([member]);
  const db = {
    $transaction: async <T>(run: (client: unknown) => Promise<T>) => run(db),
    $executeRaw: jest.fn(),
    $queryRaw: writer,
    organization: { findUnique: jest.fn().mockResolvedValue({ closedThrough: null }) },
    orgMember: { findFirst: jest.fn().mockResolvedValue(null) },
    account: { findMany: jest.fn().mockResolvedValue([account]) },
    transaction: {
      findFirst: jest.fn().mockImplementation(async () => ({ ...head })),
      findUniqueOrThrow: jest.fn().mockImplementation(async () => ({ ...head })),
      updateMany: jest.fn().mockImplementation(async ({ data }: { data: object }) => {
        Object.assign(head, data, { version: head.version + 1 });
      }),
      update: jest.fn(),
    },
    telegramOutbox: { create: jest.fn() },
    auditLog: { create: jest.fn() },
    notification: { create: jest.fn() },
    user: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const edits = jest.fn().mockImplementation(async (_db, _org, _row, dto: { amount: number }) => {
    head.amount = dto.amount;
  });
  const notifications = { notify: jest.fn(), notifyPending: jest.fn() };
  const service = new ApprovalsService(db as unknown as PrismaService,
    { applyEdits: edits } as unknown as TransactionsService, notifications as unknown as TelegramNotificationsService);
  return { db, service, head, member, notifications };
}

describe('Aprobaciones con IA', () => {
  it('editar, pedir correcciones y reenviar nunca autoaprueban, aun con un único OWNER', async () => {
    const { db, service, head, notifications } = setup();
    const edited = await service.edit('org', actor, head.id, { amount: 1 }, 1);
    expect(edited).toMatchObject({ status: 'PENDING', version: 2, from: { amount: 1 } });
    const rejected = await service.reject('org', other, head.id, 'Falta el recibo', 2, true);
    expect(rejected).toMatchObject({ status: 'REJECTED', version: 3, correctionRequested: true });
    const pending = await service.resubmit('org', actor, head.id, 3);
    expect(pending).toMatchObject({ status: 'PENDING', version: 4, correctionRequested: false, reviewer: null });
    expect(db.telegramOutbox.create).toHaveBeenCalledTimes(3);
    expect(db.auditLog.create).toHaveBeenCalledTimes(3);
    expect(notifications.notify).not.toHaveBeenCalled();
    expect(notifications.notifyPending).not.toHaveBeenCalled();
  });

  it('el autor necesita una segunda acción manual y un revisor distinto si existe', async () => {
    const { db, service, head } = setup();
    db.orgMember.findFirst.mockResolvedValueOnce({ id: 'otro' });
    await expect(service.approve('org', actor, head.id, undefined, 1)).rejects.toBeInstanceOf(ForbiddenException);
    expect(db.transaction.updateMany).not.toHaveBeenCalled();
    await expect(service.approve('org', actor, head.id, undefined, 1)).resolves.toMatchObject({ status: 'APPROVED', version: 2 });
    await expect(service.approve('org', other, head.id, undefined, 1)).rejects.toBeInstanceOf(ConflictException);
    expect(db.transaction.updateMany).toHaveBeenCalledTimes(1);
  });

  it('no confía en el rol del caller, ni acepta una identidad desvinculada', async () => {
    const { service, member, head, db } = setup();
    member.role = Role.ACCOUNTANT;
    await expect(service.approve('org', actor, head.id, undefined, 1)).rejects.toBeInstanceOf(ForbiddenException);
    member.telegramId = 222n;
    await expect(service.withdraw('org', actor, head.id, 1)).rejects.toBeInstanceOf(ForbiddenException);
    expect(db.transaction.updateMany).not.toHaveBeenCalled();
  });

  it('exige versión para IA y comprueba que la solicitud sigue activa tras el bloqueo', async () => {
    const { service, db, head } = setup();
    await expect(service.reject('org', other, head.id, 'Motivo')).rejects.toBeInstanceOf(ConflictException);
    await expect(service.edit('org', actor, head.id, { amount: 10 }, 2)).rejects.toBeInstanceOf(ConflictException);
    db.transaction.findFirst.mockResolvedValueOnce(head).mockResolvedValueOnce(null);
    await expect(service.approve('org', other, head.id, undefined, 1)).rejects.toBeInstanceOf(ConflictException);
    expect(db.transaction.updateMany).not.toHaveBeenCalled();
  });

  it('rechaza un mes cerrado y una cuenta archivada incluso sin correcciones', async () => {
    const { service, db, head } = setup();
    db.organization.findUnique.mockResolvedValueOnce({ closedThrough: '2026-12' });
    await expect(service.approve('org', other, head.id, undefined, 1)).rejects.toBeInstanceOf(ConflictException);
    db.account.findMany.mockResolvedValueOnce([{ ...account, isActive: false }]);
    await expect(service.approve('org', other, head.id, undefined, 1)).rejects.toBeInstanceOf(BadRequestException);
    expect(db.transaction.updateMany).not.toHaveBeenCalled();
  });

  it('mantiene la autoaprobación tradicional en el reenvío aunque la fuente sea Telegram', async () => {
    const { head, service, db } = setup();
    Object.assign(head, { aiAssisted: false, aiOperationId: null, status: 'REJECTED' });
    await expect(service.resubmit('org', actor, head.id)).resolves.toMatchObject({ status: 'APPROVED' });
    expect(db.telegramOutbox.create).not.toHaveBeenCalled();
  });

  it('solicita confirmación real del lote y valida cada solicitud por separado', async () => {
    const { service, db } = setup();
    const items = [{ id: 'obsoleta', version: 9 }, { id: 'tx', version: 1 }];
    await expect(service.batchApprove('org', other, { confirmed: false, items })).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.batchApprove('org', other, { confirmed: true, items: [items[0], items[0]] })).rejects.toBeInstanceOf(BadRequestException);
    const pipe = new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } });
    await expect(pipe.transform({ items, confirmed: 'false' }, { metatype: BatchApproveDto, type: 'body' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(pipe.transform({ items: [items], confirmed: true }, { metatype: BatchApproveDto, type: 'body' })).rejects.toBeInstanceOf(BadRequestException);
    const batch = await service.batchApprove('org', other, { confirmed: true, items });
    expect(batch.results).toMatchObject([{ id: 'obsoleta', ok: false }, { id: 'tx', ok: true }]);
    expect(db.transaction.updateMany).toHaveBeenCalledTimes(1);
  });
});
