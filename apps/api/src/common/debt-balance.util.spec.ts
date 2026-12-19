import { BadRequestException } from '@nestjs/common';
import { Debt, Prisma } from '@prisma/client';
import { assertDebtCapacity } from './debt-balance.util';
import { COUNTED, PENDING_LIVE } from './tx-filters';

describe('Reserva de pagos de deuda', () => {
  const debt = { id: 'd', orgId: 'o', type: 'RECEIVABLE', totalAmount: 100, approvalStatus: 'APPROVED' } as Debt;
  const aggregate = jest.fn().mockResolvedValue({ _sum: { amount: 60 } });
  const db = { transaction: { aggregate } } as unknown as Prisma.TransactionClient;

  it('revalida pagos pendientes y aprobados excluyendo la propia solicitud', async () => {
    await expect(assertDebtCapacity(db, debt, 40, 'INCOME', 'p')).resolves.toBeUndefined();
    expect(aggregate).toHaveBeenCalledWith({
      where: { orgId: 'o', debtId: 'd', type: 'INCOME', id: { not: 'p' }, OR: [COUNTED, PENDING_LIVE] },
      _sum: { amount: true },
    });
    await expect(assertDebtCapacity(db, debt, 41, 'INCOME', 'p')).rejects.toBeInstanceOf(BadRequestException);
    await expect(assertDebtCapacity(db, { ...debt, type: 'PAYABLE' }, 41, 'EXPENSE')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('impide pagar una deuda sin aprobar o reducir el principal por debajo de los pagos', async () => {
    await expect(assertDebtCapacity(db, { ...debt, approvalStatus: 'PENDING' }, 1, 'INCOME')).rejects.toBeInstanceOf(BadRequestException);
    await expect(assertDebtCapacity(db, debt, 59, 'EXPENSE', 'initial')).rejects.toBeInstanceOf(BadRequestException);
    await expect(assertDebtCapacity(db, debt, 60, 'EXPENSE', 'initial')).resolves.toBeUndefined();
  });
});
