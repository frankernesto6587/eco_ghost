import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import type { ApprovalItem, CorrectionValues } from '@ecoghost/shared';
import type { Debt, Prisma, TransactionCorrection } from '@prisma/client';
import { isDeepStrictEqual } from 'node:util';
import { assertFinancialDto } from '../../common/approval-policy';
import { dayKey } from '../../common/date-range.util';
import { Actor, canApprove } from '../../common/tx-filters';
import type { TransactionWithRelations } from '../transactions/transactions.service';
import { CorrectionEditsDto } from './dto';

type Editable = Pick<TransactionWithRelations,
  'date' | 'description' | 'notes' | 'amount' | 'account' | 'linkedTransaction' | 'category'>;

export type CorrectionReview = Pick<ApprovalItem, 'kind' | 'debt' | 'aiAssisted' | 'source'> & {
  original: CorrectionValues;
  proposed: CorrectionValues;
};

export const pendingCorrection = { status: 'PENDING', withdrawnAt: null } as const;
export const correctionPrefix = 'edit-';

export function webActor(actor: Actor) {
  return actor.telegramId === undefined && actor.threadId === undefined && actor.chatId === undefined;
}

export function checkDecision(actor: Actor, version: number) {
  if (!webActor(actor)) throw new ForbiddenException('Revisa esta corrección en la web de Eco');
  if (!Number.isSafeInteger(version) || version < 1) throw new BadRequestException('Falta la versión revisada');
}

export function checkedEdits(input: unknown, type: string) {
  assertFinancialDto(CorrectionEditsDto, input as CorrectionEditsDto);
  const edits = Object.fromEntries(Object.entries(input as CorrectionEditsDto)
    .filter(([, value]) => value !== undefined)) as CorrectionEditsDto;
  if (Object.entries(edits).some(([key, value]) => value === null && key !== 'categoryId')) {
    throw new BadRequestException('Solo se puede quitar la categoría');
  }
  for (const field of ['accountId', 'toAccountId', 'categoryId', 'description'] as const) {
    if (typeof edits[field] === 'string' && !edits[field].trim()) throw new BadRequestException('Revisa los campos vacíos');
  }
  if (edits.description) edits.description = edits.description.trim();
  if (edits.date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(edits.date)) {
    throw new BadRequestException('Indica el día contable con formato AAAA-MM-DD');
  }
  if (edits.toAmount !== undefined && type !== 'EXCHANGE') {
    throw new BadRequestException('Solo un cambio de moneda admite un segundo importe');
  }
  if (edits.toAccountId !== undefined && type !== 'TRANSFER' && type !== 'EXCHANGE') {
    throw new BadRequestException('El movimiento no tiene cuenta de destino');
  }
  return edits;
}

// Congelar solo lo que se muestra al revisor. Ningún DTO del cliente aporta
// la moneda, el importe de una transferencia en destino ni nombres de entidades.
export function correctionValues(t: Editable) {
  const leg = ({ account, amount }: Pick<Editable, 'account' | 'amount'>) =>
    ({ accountId: account.id, accountName: account.name, currency: account.currency, amount });
  const c = t.category;
  return {
    date: t.date.toISOString(), calendarDate: dayKey(t.date), description: t.description,
    notes: t.notes, from: leg(t), to: t.linkedTransaction ? leg(t.linkedTransaction) : null,
    category: c ? { id: c.id, name: c.name, color: c.color, icon: c.icon } : null,
  } satisfies CorrectionValues;
}

export function reviewDebt(debt: Debt | null) {
  return debt ? {
    id: debt.id, personName: debt.personName, description: debt.description, type: debt.type, currency: debt.currency,
  } : null;
}

export function assertReviewedValues(
  row: TransactionCorrection, original: Editable, updated: Editable, debt: Debt | null,
) {
  const stored = row.review as unknown as CorrectionReview;
  if (!isDeepStrictEqual(reviewDebt(debt), stored.debt) ||
      !isDeepStrictEqual(correctionValues(original), stored.original) ||
      !isDeepStrictEqual(correctionValues(updated), stored.proposed)) {
    throw new ConflictException('Los datos de la corrección cambiaron. Prepara una propuesta nueva.');
  }
}

export const correctionInclude = {
  transaction: { select: { orgId: true, version: true, status: true, deletedAt: true } },
} satisfies Prisma.TransactionCorrectionInclude;

export function correctionItem(
  row: Prisma.TransactionCorrectionGetPayload<{ include: typeof correctionInclude }>,
  names: Map<string, string>, actor: Actor, another: boolean,
) {
  const { transaction: original } = row;
  const review = row.review as unknown as CorrectionReview;
  const stale = original.orgId !== row.orgId || !!original.deletedAt || original.status !== 'APPROVED' ||
    original.version !== row.baseVersion;
  return {
    ...review.proposed, date: new Date(review.proposed.date), calendarDate: review.proposed.calendarDate!,
    id: row.id, version: row.version, kind: review.kind, status: row.status, correctionRequested: false,
    author: { id: row.createdBy, name: names.get(row.createdBy) ?? null },
    canApprove: !stale && row.status === 'PENDING' && canApprove(actor.role) && !(another && row.createdBy === actor.userId),
    submittedAt: row.createdAt, reviewer: null, reviewedAt: null, rejectionReason: null,
    originalSnapshot: null, source: review.source, aiAssisted: review.aiAssisted, debt: review.debt,
    correction: { transactionId: row.transactionId, baseVersion: row.baseVersion, original: review.original, stale },
  };
}

export async function correctionCounts(db: Prisma.TransactionClient, orgId: string, actor: Actor) {
  if (!canApprove(actor.role) || !webActor(actor)) return { total: 0, mine: 0 };
  const where = { orgId, ...pendingCorrection };
  const [total, mine] = await Promise.all([
    db.transactionCorrection.count({ where }),
    db.transactionCorrection.count({ where: { ...where, createdBy: actor.userId } }),
  ]);
  return { total, mine };
}
