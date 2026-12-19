import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { canAnnounceDebt } from '../telegram/telegram-notifications.service';

const debt = { id: 'debt', orgId: 'org', createdBy: 'author', type: 'RECEIVABLE' as const, aiAssisted: true };
const opening = { id: 'opening', aiOperationId: 'draft' };
const group = { chatId: -42n, threadId: 3 };
const privateChat = { chatId: 42n, threadId: 0 };

function fixture() {
  const findMany = jest.fn().mockResolvedValue([opening]);
  const findFirst = jest.fn().mockResolvedValue({ input: group, batch: group });
  const db = { transaction: { findMany }, assistantDraft: { findFirst } } as unknown as Prisma.TransactionClient;
  return { db, findFirst, findMany };
}

describe('Privacidad de avisos de deuda', () => {
  it('permite los avisos tradicionales sin buscar formularios de IA', async () => {
    const { db, findMany } = fixture();
    await expect(canAnnounceDebt(db, 'org', null)).resolves.toBe(true);
    await expect(canAnnounceDebt(db, 'org', { ...debt, aiAssisted: false })).resolves.toBe(true);
    await expect(canAnnounceDebt(db, 'org', { ...debt, aiAssisted: false, createdBy: null })).resolves.toBe(true);
    await expect(canAnnounceDebt(db, 'org', { ...debt, createdBy: null })).resolves.toBe(false);
    await expect(canAnnounceDebt(db, 'otra', debt)).resolves.toBe(false);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('comprueba al autor y la organización de la apertura, incluso cuando el pago lo registra otra persona', async () => {
    const { db, findFirst, findMany } = fixture();
    await expect(canAnnounceDebt(db, 'org', debt)).resolves.toBe(true);
    expect(findMany.mock.calls[0][0].where).toMatchObject({
      orgId: 'org', debtId: 'debt', createdBy: 'author', type: 'EXPENSE', aiAssisted: true, source: 'telegram',
    });
    const author = { orgId: 'org', userId: 'author' };
    expect(findFirst.mock.calls[0][0].where).toMatchObject({
      id: 'draft', entryId: 'opening', state: 'SUBMITTED', input: author, batch: author,
    });
    await expect(canAnnounceDebt(db, 'org', { ...debt, type: 'PAYABLE' })).resolves.toBe(true);
    expect(findMany.mock.calls[1][0].where.type).toBe('INCOME');
  });

  it('no publica en grupos una deuda privada, ambigua o con referencias divergentes', async () => {
    const { db, findFirst, findMany } = fixture();
    for (const source of [
      null, { input: privateChat, batch: privateChat }, { input: group, batch: privateChat },
      { input: group, batch: { ...group, threadId: 4 } },
    ]) {
      findFirst.mockResolvedValueOnce(source);
      await expect(canAnnounceDebt(db, 'org', debt)).resolves.toBe(false);
    }
    for (const entries of [[], [opening, opening], [{ id: 'opening', aiOperationId: null }]]) {
      findMany.mockResolvedValueOnce(entries);
      await expect(canAnnounceDebt(db, 'org', debt)).resolves.toBe(false);
    }
  });

  it('un fallo de lectura posterior al commit omite el envío y mantiene el resultado financiero', async () => {
    const { db, findFirst } = fixture();
    const warning = jest.spyOn(Logger, 'warn').mockImplementation(() => undefined);
    try {
      findFirst.mockRejectedValueOnce(new Error('datos privados'));
      await expect(canAnnounceDebt(db, 'org', debt)).resolves.toBe(false);
      expect(JSON.stringify(warning.mock.calls)).not.toContain('datos privados');
    } finally {
      warning.mockRestore();
    }
  });
});
