import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Debt, DebtStatus, DebtType, Prisma, TransactionType } from '@prisma/client';
import { COUNTED, PENDING_LIVE } from './tx-filters';

/** El movimiento que abre la deuda y el de sus pagos van en sentidos opuestos. */
export const debtInitialType = (t: DebtType): TransactionType => (t === 'RECEIVABLE' ? 'EXPENSE' : 'INCOME');
export const debtPaymentType = (t: DebtType): TransactionType => (t === 'RECEIVABLE' ? 'INCOME' : 'EXPENSE');

/** Todas las escrituras de una deuda bloquean primero la deuda y luego sus movimientos. */
export async function getDebt(db: Prisma.TransactionClient, orgId: string, id: string, lock: boolean) {
  if (lock) await db.$queryRaw`SELECT id FROM debts WHERE id = ${id} AND "orgId" = ${orgId} FOR UPDATE`;
  const debt = await db.debt.findFirst({ where: { id, orgId, deletedAt: null } });
  if (!debt) throw new NotFoundException('No se encontró la deuda en esta organización');
  return debt;
}

/** El cupo reservado solo limita nuevos pagos. Los balances siguen usando COUNTED. */
export async function assertDebtCapacity(
  db: Prisma.TransactionClient, debt: Debt, amount: number, type: TransactionType, excludeId?: string,
) {
  if (debt.approvalStatus !== 'APPROVED') throw new BadRequestException('La deuda debe estar aprobada');
  const payments = await db.transaction.aggregate({
    where: {
      orgId: debt.orgId, debtId: debt.id, type: debtPaymentType(debt.type),
      OR: [COUNTED, PENDING_LIVE],
      ...(excludeId && { id: { not: excludeId } }),
    },
    _sum: { amount: true },
  });
  const reserved = payments._sum.amount ?? 0;
  if (type === debtPaymentType(debt.type)) {
    if (amount > debt.totalAmount - reserved) {
      throw new BadRequestException('El pago supera lo pendiente tras descontar los pagos aprobados y en revisión');
    }
  } else if (type !== debtInitialType(debt.type) || !excludeId || reserved > amount) {
    throw new BadRequestException('El importe inicial debe cubrir los pagos aprobados y en revisión');
  }
}

/**
 * Recalcula total, pagado y estado de una deuda a partir de sus movimientos.
 *
 * Antes `paidAmount` era un contador que solo subia al registrar un pago:
 * borrar o editar ese pago no lo corregia y la deuda quedaba "pagada" con el
 * dinero de vuelta en la cuenta. Ahora se deriva siempre de lo que cuenta.
 */
export async function recomputeDebt(db: Prisma.TransactionClient, debtId: string) {
  const debt = await db.debt.findUnique({ where: { id: debtId } });
  if (!debt) return;

  const sums = await db.transaction.groupBy({
    by: ['type'],
    where: { debtId, ...COUNTED },
    _sum: { amount: true },
  });
  const sum = (t: TransactionType) => sums.find((s) => s.type === t)?._sum.amount ?? 0;

  // Si se edito el importe del movimiento inicial, el total de la deuda lo sigue.
  const total = sum(debtInitialType(debt.type)) || debt.totalAmount;
  const paid = sum(debtPaymentType(debt.type));
  const status: DebtStatus = paid >= total ? 'PAID' : paid > 0 ? 'PARTIAL' : 'PENDING';

  if (total !== debt.totalAmount || paid !== debt.paidAmount || status !== debt.status) {
    await db.debt.update({ where: { id: debtId }, data: { totalAmount: total, paidAmount: paid, status } });
  }
}
