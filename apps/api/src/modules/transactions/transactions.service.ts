import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, Role, Transaction, TransactionStatus, TransactionType } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { computeAccountBalance } from '../../common/account-balance.util';
import { dayKey, parseEntryDate } from '../../common/date-range.util';
import { assertOrgRefs } from '../../common/org-refs.util';
import { assertCategoryFits } from '../../common/category-kind.util';
import { assertDebtCapacity, debtInitialType, getDebt, recomputeDebt } from '../../common/debt-balance.util';
import { Actor, canApprove, entryWhere, flowWhere, visibleWhere } from '../../common/tx-filters';
import { assertOpenPeriod, lockLedger } from '../../common/period-lock.util';
import { TelegramOrigin, assertFinancialDto, decideStatusFor, enqueueApprovalChange, lockWriter, originFields, recordSubmission, statusFields } from '../../common/approval-policy';
import { canAnnounceDebt, TelegramNotificationsService } from '../telegram/telegram-notifications.service';
import { AuditService } from '../audit/audit.service';
import { ValuationService } from '../valuation/valuation.service';
import { HistoryEntry, describeChanges, referencedIds, snapsOf } from './transaction-history';
import { searchSql } from './transaction-search';
import {
  CreateTransactionDto,
  UpdateTransactionDto,
  TransactionQueryDto,
  BulkUpdateDto,
  BulkDeleteDto,
} from './dto';

const TRANSACTION_INCLUDE = {
  category: true,
  account: true,
  project: true,
  debt: true,
  tags: { include: { tag: true } },
  // La otra pierna de un traspaso o cambio: sin ella el cliente no puede
  // mostrar ni editar el destino.
  linkedTransaction: { include: { account: true } },
  linkedBy: { include: { account: true } },
} satisfies Prisma.TransactionInclude;

const ALLOWED_SORT_FIELDS = ['date', 'description', 'createdAt', 'amount'];

const PAIR_TYPES: TransactionType[] = ['TRANSFER', 'EXCHANGE'];
export const isPair = (type: TransactionType) => PAIR_TYPES.includes(type);

/**
 * Las dos piernas de un traspaso o cambio. La que sale tiene
 * `linkedTransactionId` apuntando a la que entra.
 */
export interface Pair {
  out: Transaction;
  inc: Transaction;
}

export type TransactionWithRelations = Prisma.TransactionGetPayload<{ include: typeof TRANSACTION_INCLUDE }>;
export { TRANSACTION_INCLUDE };

@Injectable()
export class TransactionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly telegram: TelegramNotificationsService,
    private readonly audit: AuditService,
    private readonly valuation: ValuationService,
  ) {}

  /**
   * Un TRANSFER mueve dinero entre cuentas de la misma moneda; un EXCHANGE,
   * entre monedas distintas. Mezclarlos rompe los saldos por moneda y, mas
   * adelante, la valoracion de los cambios.
   */
  assertPairCurrencies(type: TransactionType, from: { currency: string }, to: { currency: string }) {
    if (type === 'TRANSFER' && from.currency !== to.currency) {
      throw new BadRequestException('A transfer must be between accounts of the same currency; use an exchange');
    }
    if (type === 'EXCHANGE' && from.currency === to.currency) {
      throw new BadRequestException('An exchange must be between accounts of different currencies; use a transfer');
    }
  }

  private async prepare(
    db: Prisma.TransactionClient, orgId: string, dto: CreateTransactionDto, lock: boolean,
  ) {
    assertFinancialDto(CreateTransactionDto, dto);
    const date = parseEntryDate(dto.date);
    await assertOpenPeriod(db, orgId, [date]);
    const accounts = await assertOrgRefs(db, orgId, {
      accountIds: [dto.accountId, dto.toAccountId], categoryId: dto.categoryId,
      projectId: dto.projectId, debtId: dto.debtId, tagIds: dto.tagIds,
    });
    await assertCategoryFits(db, orgId, dto.categoryId, dto.type);
    const from = accounts.get(dto.accountId)!;
    const legs = [{ currency: from.currency, amount: dto.amount }];
    if (isPair(dto.type)) {
      if (!dto.toAccountId) throw new BadRequestException('Indica la cuenta de destino');
      if (dto.type === 'EXCHANGE' && !dto.toAmount) throw new BadRequestException('Indica el importe que recibes');
      if (dto.toAccountId === dto.accountId) throw new BadRequestException('Las cuentas deben ser diferentes');
      if (dto.debtId) throw new BadRequestException('Las transferencias y cambios no admiten deudas');
      const to = accounts.get(dto.toAccountId)!;
      this.assertPairCurrencies(dto.type, from, to);
      legs.push({ currency: to.currency, amount: dto.type === 'EXCHANGE' ? dto.toAmount! : dto.amount });
    } else {
      if (dto.toAccountId || dto.toAmount) throw new BadRequestException('Solo transferencias y cambios tienen destino');
      if (dto.debtId) {
        const debt = await getDebt(db, orgId, dto.debtId, lock);
        if (from.currency !== debt.currency) throw new BadRequestException('La cuenta debe usar la moneda de la deuda');
        await assertDebtCapacity(db, debt, dto.amount, dto.type);
      }
    }
    return { date, legs };
  }

  async validateDraft(orgId: string, dto: CreateTransactionDto): Promise<void> {
    await this.prepare(this.prisma, orgId, dto, false);
  }

  async create(orgId: string, userId: string, dto: CreateTransactionDto, origin?: TelegramOrigin, deferApproval = false) {
    if (deferApproval && dto?.debtId != null) {
      throw new BadRequestException('Esta opción no se aplica a deudas ni pagos');
    }
    const tx = await this.prisma.$transaction(async (db) => {
      await lockLedger(db, orgId);
      const { date, legs } = await this.prepare(db, orgId, dto, true);
      const status = await decideStatusFor(db, orgId, userId, legs, origin, deferApproval);
      if (origin?.telegramExpenseId) {
        // Desvincular el grupo borra estos borradores. Debe serializarse con el alta.
        const [draft] = await db.$queryRaw<{ id: string }[]>`
          SELECT id FROM telegram_expense_drafts
          WHERE id = ${origin.telegramExpenseId} AND "orgId" = ${orgId} AND "userId" = ${userId}
            AND "telegramId" = ${origin.telegramId} AND state = 'SAVING'
            AND "accountId" = ${dto.accountId} AND amount = ${dto.amount} AND "categoryId" = ${dto.categoryId ?? null}
            AND description = ${dto.description} AND currency = ${legs[0].currency} AND "createdAt" = ${date}
          FOR SHARE`;
        if (!draft || dto.type !== 'EXPENSE' || dto.debtId) throw new ConflictException('Este gasto ya no está disponible');
      }
      const shared = {
        ...statusFields(status, userId),
        manualPending: deferApproval,
        date, description: dto.description, type: dto.type, notes: dto.notes, projectId: dto.projectId,
        orgId, createdBy: userId,
        ...(dto.tagIds?.length && { tags: { create: [...new Set(dto.tagIds)].map((tagId) => ({ tagId })) } }),
      };
      const inc = isPair(dto.type) ? await db.transaction.create({
        data: { ...shared, ...originFields(origin, false), accountId: dto.toAccountId!, amount: legs[1].amount },
      }) : null;
      const head = await db.transaction.create({
        data: {
          ...shared, ...originFields(origin), accountId: dto.accountId, amount: dto.amount,
          categoryId: dto.categoryId, debtId: dto.debtId, linkedTransactionId: inc?.id,
        },
        include: TRANSACTION_INCLUDE,
      });
      if (dto.debtId && status === TransactionStatus.APPROVED) await recomputeDebt(db, dto.debtId);
      await recordSubmission(db, head);
      return head;
    });

    // Telegram clásico edita su formulario. Para IA la transacción dejó un aviso persistente.
    if (origin || tx.manualPending || !await canAnnounceDebt(this.prisma, orgId, tx.debt)) return tx;
    if (tx.status !== TransactionStatus.APPROVED) {
      this.telegram.notifyPending(orgId, userId, tx);
      return tx;
    }
    if (isPair(dto.type)) {
      await this.notifyPair(orgId, dto, tx);
      return tx;
    }

    const icon = dto.type === 'INCOME' ? '💵' : '💸';
    const label = dto.type === 'INCOME' ? 'Ingreso' : 'Gasto';
    const balance = await computeAccountBalance(this.prisma, dto.accountId, orgId);
    const fmt = (n: number) => (n / 100).toFixed(2);
    const catLine = tx.category ? `\n📂 Categoria   : ${tx.category.name}` : '';
    const noteLine = dto.notes ? `\n📝 Nota          : ${dto.notes}` : '';
    this.telegram.notify(orgId, `${icon} *Nuevo ${label}*\n━━━━━━━━━━━━━━━━━━\n📋 Descripcion : ${dto.description}\n💰 Monto          : ${fmt(dto.amount)} ${tx.account.currency}${catLine}\n🏦 Cuenta        : ${tx.account.name}\n💵 Saldo           : ${fmt(balance)} ${tx.account.currency}${noteLine}\n━━━━━━━━━━━━━━━━━━`);

    return tx;
  }

  private async notifyPair(
    orgId: string,
    dto: CreateTransactionDto,
    result: Prisma.TransactionGetPayload<{ include: typeof TRANSACTION_INCLUDE }>,
  ) {
    const [srcBalance, dstBalance] = await Promise.all([
      computeAccountBalance(this.prisma, dto.accountId, orgId),
      computeAccountBalance(this.prisma, dto.toAccountId!, orgId),
    ]);
    const src = result.account;
    const dst = result.linkedTransaction?.account;
    const fmt = (n: number) => (n / 100).toFixed(2);
    const noteLine = dto.notes ? `\n📝 Nota          : ${dto.notes}` : '';
    if (dto.type === 'TRANSFER') {
      this.telegram.notify(orgId, `🔄 *Transferencia*\n━━━━━━━━━━━━━━━━━━\n📋 Descripcion : ${dto.description}\n💰 Monto          : ${fmt(dto.amount)} ${src.currency}\n🏦 Origen         : ${src.name}\n💵 Saldo           : ${fmt(srcBalance)} ${src.currency}\n🏦 Destino       : ${dst?.name ?? '?'}\n💵 Saldo           : ${fmt(dstBalance)} ${dst?.currency ?? ''}${noteLine}\n━━━━━━━━━━━━━━━━━━`);
    } else {
      this.telegram.notify(orgId, `💱 *Cambio de divisa*\n━━━━━━━━━━━━━━━━━━\n📋 Descripcion : ${dto.description}\n🏦 Origen         : ${src.name}\n💰 Monto          : ${fmt(dto.amount)} ${src.currency}\n💵 Saldo           : ${fmt(srcBalance)} ${src.currency}\n🏦 Destino       : ${dst?.name ?? '?'}\n💰 Monto          : ${fmt(dto.toAmount!)} ${dst?.currency ?? ''}\n💵 Saldo           : ${fmt(dstBalance)} ${dst?.currency ?? ''}${noteLine}\n━━━━━━━━━━━━━━━━━━`);
    }
  }

  /**
   * Traduce el query a un `where` de Prisma.
   *
   * Lo usan `findAll` y `getSummary`: antes `getSummary` solo miraba from/to e
   * ignoraba en silencio el resto de filtros, asi que el resumen no cuadraba con
   * la lista que el usuario tenia delante.
   */
  private async buildWhere(orgId: string, query: TransactionQueryDto, actor: Actor): Promise<Prisma.TransactionWhereInput> {
    const { from, to, type, categoryId, accountId, projectId, currency, deleted, uncategorized, search } = query;

    // Pendientes y rechazados solo los ven quien los anoto y quien aprueba.
    const and: Prisma.TransactionWhereInput[] = [visibleWhere(actor, query.status)];
    const where: Prisma.TransactionWhereInput = {
      orgId,
      deletedAt: deleted ? { not: null } : null,
      AND: and,
    };

    if (from || to) {
      where.date = {};
      if (from) where.date.gte = new Date(from);
      if (to) where.date.lte = new Date(to);
    }

    if (type?.length) {
      where.type = type.length === 1 ? (type[0] as any) : { in: type as any };
    }
    // `uncategorized` gana sobre `categoryId`: pedir ambos es contradictorio.
    // Transferencias y cambios no llevan categoria: no son "sin categorizar".
    if (uncategorized) {
      where.categoryId = null;
      const flows = (type?.length ? type : ['INCOME', 'EXPENSE']).filter((t) => t === 'INCOME' || t === 'EXPENSE');
      where.type = { in: flows as TransactionType[] };
    } else if (categoryId?.length) {
      where.categoryId = categoryId.length === 1 ? categoryId[0] : { in: categoryId };
    }
    if (accountId?.length) {
      where.accountId = accountId.length === 1 ? accountId[0] : { in: accountId };
    }
    if (projectId) where.projectId = projectId;
    if (currency) where.account = { currency };

    // Sin tildes no se puede con un `contains` de Prisma: los ids salen de SQL a mano
    const sql = search?.trim() ? searchSql(orgId, search) : null;
    if (sql) {
      const rows = await this.prisma.$queryRaw<{ id: string }[]>(sql);
      and.push({ id: { in: rows.map((r) => r.id) } });
    }

    return where;
  }

  async findAll(orgId: string, query: TransactionQueryDto, actor: Actor) {
    const { page = 1, limit = 15, sortBy, sortOrder } = query;

    const filters = await this.buildWhere(orgId, query, actor);
    const where = query.view === 'entries' ? entryWhere(filters) : filters;
    // reportAmount/valuationStatus al dia (recalcula solo si cambio algo)
    await this.valuation.ensureFresh(orgId);

    // Build orderBy from sortBy/sortOrder, default to createdAt desc
    const dir = sortOrder ?? 'desc';

    let orderBy: Prisma.TransactionOrderByWithRelationInput = { createdAt: 'desc' };
    if (sortBy && ALLOWED_SORT_FIELDS.includes(sortBy)) {
      orderBy = { [sortBy]: dir };
    }

    const [transactions, total] = await Promise.all([
      this.prisma.transaction.findMany({
        where,
        // Desempate estable incluso al ordenar por fecha, importe o descripción.
        orderBy: query.view === 'entries' ? [orderBy, { id: dir }] : orderBy,
        skip: (page - 1) * limit,
        take: limit,
        include: TRANSACTION_INCLUDE,
      }),
      this.prisma.transaction.count({ where }),
    ]);

    return {
      data: query.view === 'entries'
        ? transactions.map(t => ({ ...t, calendarDate: dayKey(t.date) }))
        : transactions,
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async findOne(orgId: string, id: string, actor: Actor) {
    await this.valuation.ensureFresh(orgId);
    const transaction = await this.prisma.transaction.findFirst({
      where: {
        id,
        orgId,
        deletedAt: null,
        AND: [visibleWhere(actor, [TransactionStatus.APPROVED, TransactionStatus.PENDING, TransactionStatus.REJECTED])],
      },
      include: TRANSACTION_INCLUDE,
    });

    if (!transaction) {
      throw new NotFoundException(`Transaction with id ${id} not found`);
    }

    return { ...transaction, calendarDate: dayKey(transaction.date) };
  }

  /**
   * Quien lo anoto y todo lo que le paso despues (aprobar, corregir, editar,
   * borrar y restaurar), con nombres. Lo ve quien puede ver el movimiento.
   */
  async history(orgId: string, id: string, actor: Actor): Promise<HistoryEntry[]> {
    const t = await this.findOne(orgId, id, actor);
    const legIds = [t.id, t.linkedTransactionId, t.linkedBy?.id].filter((x): x is string => !!x);
    const logs = await this.prisma.auditLog.findMany({
      where: { orgId, entity: 'Transaction', entityId: { in: legIds } },
      orderBy: { createdAt: 'asc' },
    });

    const snaps = logs.map((l) => snapsOf(l.action, l.changes));
    const refs = referencedIds(snaps.flatMap((s) => [s.before, s.after]));
    const [users, accounts, categories] = await Promise.all([
      this.prisma.user.findMany({ where: { id: { in: [t.createdBy, ...logs.map((l) => l.userId)] } }, select: { id: true, name: true } }),
      this.prisma.account.findMany({ where: { orgId, id: { in: refs.accounts } }, select: { id: true, name: true, currency: true } }),
      this.prisma.category.findMany({ where: { orgId, id: { in: refs.categories } }, select: { id: true, name: true } }),
    ]);
    const names = {
      accounts: new Map(accounts.map((a) => [a.id, { name: a.name, currency: a.currency }])),
      categories: new Map(categories.map((c) => [c.id, c.name])),
    };
    const user = (userId: string) => users.find((u) => u.id === userId) ?? null;

    // El alta sale del movimiento para incluir también registros históricos sin auditoría.
    const created: HistoryEntry = { action: 'CREATE', at: t.createdAt, user: user(t.createdBy), source: t.source, changes: [] };
    const rest = logs.flatMap((l, i): HistoryEntry[] => {
      if (l.action === 'CREATE') return [];
      const changes = describeChanges(snaps[i].before, snaps[i].after, names);
      // Una edicion sin nada que mostrar (p. ej. solo etiquetas) no aporta
      if (changes.length === 0 && (l.action === 'UPDATE' || l.action === 'EDIT_PENDING')) return [];
      const reason = (l.metadata as { reason?: string } | null)?.reason ?? null;
      return [{ action: l.action, at: l.createdAt, user: user(l.userId), reason, changes }];
    });
    return [created, ...rest];
  }

  /** Las dos piernas de un par a partir de cualquiera de ellas. */
  async findPair(db: Prisma.TransactionClient, t: Transaction, where: Prisma.TransactionWhereInput = {}): Promise<Pair | null> {
    if (t.linkedTransactionId) {
      const inc = await db.transaction.findFirst({ where: { ...where, id: t.linkedTransactionId, orgId: t.orgId } });
      return inc ? { out: t, inc } : null;
    }
    const out = await db.transaction.findFirst({ where: { ...where, linkedTransactionId: t.id, orgId: t.orgId } });
    return out ? { out, inc: t } : null;
  }

  /**
   * Las rutas generales no deben saltarse autoría, versión o registro de
   * correcciones. Bloquear deudas y movimientos en orden estable, volver a
   * leer y comprobar el estado que realmente se va a modificar.
   */
  private async lockForChange(
    tx: Prisma.TransactionClient, orgId: string, ids: string[], userId: string, action: 'update' | 'bulk' | 'delete' | 'restore',
  ) {
    await lockLedger(tx, orgId);
    const member = await lockWriter(tx, orgId, userId);
    if (!canApprove(member.role) && action !== 'bulk') throw new ForbiddenException('Se requiere propietario o administrador');
    const deletedAt = action === 'restore' ? { not: null } : null;
    const requested = await tx.transaction.findMany({
      where: { orgId, id: { in: ids }, deletedAt },
      select: { id: true, debtId: true, version: true, linkedTransactionId: true, linkedBy: { select: { id: true } } },
    });
    if (!requested.length || requested.length !== new Set(ids).size) throw new NotFoundException('Movimiento no encontrado');
    const debtIds = [...new Set(requested.map((r) => r.debtId).filter((id): id is string => !!id))].sort();
    for (const debtId of debtIds) await getDebt(tx, orgId, debtId, true);
    const all = new Set(ids);
    for (const row of requested) {
      if (row.linkedTransactionId) all.add(row.linkedTransactionId);
      if (row.linkedBy) all.add(row.linkedBy.id);
    }
    await tx.$queryRaw`SELECT id FROM transactions WHERE "orgId" = ${orgId} AND id IN (${Prisma.join([...all])}) ORDER BY id FOR UPDATE`;
    const rows = await tx.transaction.findMany({
      where: { orgId, id: { in: [...all] }, deletedAt },
      include: { category: true, account: true, debt: true },
    });
    const versions = new Map(rows.map((r) => [r.id, r.version]));
    if (all.size !== rows.length || requested.some((r) => versions.get(r.id) !== r.version)) {
      throw new ConflictException('La selección ha cambiado. Actualiza los movimientos');
    }
    if (rows.some((r) => r.aiAssisted && r.status !== 'APPROVED')) {
      throw new ConflictException('Gestiona las solicitudes de IA pendientes o rechazadas desde Aprobaciones');
    }
    if (rows.some((r) => r.manualPending)) {
      throw new ConflictException('Gestiona este pendiente desde Aprobaciones');
    }
    if (member.role === Role.ACCOUNTANT && rows.some((r) => r.createdBy !== userId || r.status === 'APPROVED')) {
      throw new ForbiddenException('Solo puedes modificar tus propios movimientos sin aprobar');
    }
    await assertOpenPeriod(tx, orgId, rows.map((r) => r.date));
    return rows;
  }

  async update(orgId: string, id: string, userId: string, dto: UpdateTransactionDto) {
    return this.prisma.$transaction(async (tx) => {
      const rows = await this.lockForChange(tx, orgId, [id], userId, 'update');
      const transaction = rows.find((r) => r.id === id)!;
      await tx.transaction.updateMany({
        where: { orgId, id: { in: rows.map((r) => r.id) } }, data: { version: { increment: 1 } },
      });
      const { before, after } = await this.applyEdits(tx, orgId, transaction, dto);
      await this.audit.log({
        action: 'UPDATE', entity: 'Transaction', entityId: after.id,
        changes: { before, after: snapshot(after, after.linkedTransaction ?? undefined), tagIds: dto.tagIds } as Prisma.InputJsonValue,
        userId, orgId,
      }, tx);
      await enqueueApprovalChange(tx, after);
      return after;
    });
  }

  /**
   * Aplica una edicion dentro de una transaccion de base de datos abierta. La
   * usan editar un movimiento y "corregir y aprobar". Devuelve como estaba
   * (para el historial) y como queda (siempre la pierna que sale, si es par).
   */
  async applyEdits(tx: Prisma.TransactionClient, orgId: string, transaction: Transaction, dto: UpdateTransactionDto) {
    const { out, pair, data, incData } = await this.planEdits(tx, orgId, dto, { transaction });
    const tags = dto.tagIds === undefined ? {} : {
      tags: {
        deleteMany: {},
        ...(dto.tagIds.length && { create: dto.tagIds.map((tagId) => ({ tagId })) }),
      },
    };
    await tx.transaction.update({ where: { id: out.id }, data: { ...data, ...tags } });
    if (pair && incData) {
      await tx.transaction.update({ where: { id: pair.inc.id }, data: { ...incData, ...tags } });
    } else if (out.debtId && out.status === 'APPROVED') {
      await recomputeDebt(tx, out.debtId);
    }
    const after = await tx.transaction.findUniqueOrThrow({ where: { id: out.id }, include: TRANSACTION_INCLUDE });
    return { before: snapshot(out, pair?.inc), after, pair };
  }

  /**
   * Proyecta una corrección sobre la cabecera aprobada y bloqueada por Aprobaciones.
   * Ni la propuesta ni su revisión escriben aquí movimientos, deudas o valoración.
   */
  async previewEdits(
    tx: Prisma.TransactionClient, orgId: string, transaction: Transaction, dto: UpdateTransactionDto,
  ): Promise<TransactionWithRelations> {
    const head = await tx.transaction.findFirst({
      where: { orgId, id: transaction.id, version: transaction.version, deletedAt: null, status: 'APPROVED' },
      include: TRANSACTION_INCLUDE,
    });
    const inc = head?.linkedTransaction;
    if (!head || head.linkedBy || isPair(head.type) !== !!inc ||
        (inc && (inc.orgId !== orgId || inc.deletedAt || inc.type !== head.type ||
          inc.status !== head.status || inc.version !== head.version))) {
      throw new ConflictException('El movimiento ha cambiado. Vuelve a revisar sus datos.');
    }
    const { data, incData } = await this.planEdits(tx, orgId, dto, { review: head });
    const from = { ...head, ...data };
    const to = head.linkedTransaction && incData ? { ...head.linkedTransaction, ...incData } : null;
    const account = (leg: Pick<TransactionWithRelations, 'accountId' | 'account'>) =>
      leg.accountId === leg.account.id ? leg.account :
        tx.account.findFirstOrThrow({ where: { id: leg.accountId, orgId, isActive: true } });
    const category = from.categoryId === head.categoryId ? head.category :
      from.categoryId ? await tx.category.findFirstOrThrow({ where: { id: from.categoryId, orgId } }) : null;
    return {
      ...from, category, account: await account(from),
      linkedTransaction: to ? { ...to, account: await account(to) } : null,
    };
  }

  /** Las dos rutas comparten la validación y las mismas modificaciones escalares. */
  private async planEdits(
    tx: Prisma.TransactionClient, orgId: string, dto: UpdateTransactionDto,
    target: { transaction: Transaction } | { review: TransactionWithRelations },
  ) {
    const review = 'review' in target ? target.review : undefined;
    const transaction = 'transaction' in target ? target.transaction : target.review;
    assertFinancialDto(UpdateTransactionDto, dto);
    // El DTO parcial de edición directa admite null incluso en columnas obligatorias.
    // Una vista previa no debe proyectar algo que luego Prisma no pueda guardar.
    if (review && (dto.type !== undefined || dto.projectId !== undefined || dto.tagIds !== undefined ||
        dto.debtId !== undefined || Object.entries(dto).some(([k, v]) =>
          (k !== 'categoryId' && v === null) || (k !== 'notes' && typeof v === 'string' && !v.trim())))) {
      throw new BadRequestException('Campos no válidos para una corrección');
    }
    const shared = {
      ...(dto.date !== undefined && { date: parseEntryDate(dto.date) }),
      ...(dto.description !== undefined && { description: dto.description }),
      ...(dto.notes !== undefined && { notes: dto.notes }),
      ...(dto.categoryId !== undefined && { categoryId: dto.categoryId }),
      ...(dto.projectId !== undefined && { projectId: dto.projectId }),
    };
    await assertOpenPeriod(tx, orgId, [transaction.date, review?.linkedTransaction?.date, shared.date]);
    if (isPair(transaction.type)) {
      const pair = review?.linkedTransaction ? { out: review, inc: review.linkedTransaction } :
        await this.findPair(tx, transaction, { deletedAt: null });
      if (!pair) throw new BadRequestException('This transfer has lost its other side; delete it and enter it again');
      const { from, to } = await this.planPair(tx, orgId, pair, dto, review);
      return { out: pair.out, pair, data: { ...shared, ...from }, incData: { ...shared, ...to } };
    }
    const single = await this.planSingle(tx, orgId, transaction, dto, review);
    return { out: transaction, pair: null, data: { ...shared, ...single }, incData: null };
  }

  private async planPair(
    tx: Prisma.TransactionClient, orgId: string, { out, inc }: Pair, dto: UpdateTransactionDto,
    review?: TransactionWithRelations,
  ) {
    if (dto.type !== undefined && dto.type !== out.type) {
      throw new BadRequestException('The type of a transfer or exchange cannot be changed; delete it and enter it again');
    }
    if (dto.debtId) {
      throw new BadRequestException('Transfers and exchanges cannot be linked to a debt');
    }
    const categoryId = dto.categoryId !== undefined ? dto.categoryId : review?.categoryId;
    await assertCategoryFits(tx, orgId, categoryId, out.type);

    const outAccountId = dto.accountId ?? out.accountId;
    const incAccountId = dto.toAccountId ?? inc.accountId;
    if (outAccountId === incAccountId) {
      throw new BadRequestException('Source and destination accounts must be different');
    }
    // La edición directa admite cuentas históricas. Una propuesta exige referencias activas.
    const changed = [outAccountId, incAccountId].filter((a, i) => a !== [out.accountId, inc.accountId][i]);
    const active = await assertOrgRefs(tx, orgId, {
      accountIds: review ? [outAccountId, incAccountId] : changed, categoryId,
      projectId: review ? review.projectId : dto.projectId, tagIds: review ? review.tags.map((t) => t.tagId) : dto.tagIds,
    });
    const byId = active.size === 2 ? active : new Map((await tx.account.findMany({
      where: { orgId, id: { in: [outAccountId, incAccountId] } },
    })).map((a) => [a.id, a]));
    if (byId.size !== 2) throw new BadRequestException('Cuenta no válida para el par');
    this.assertPairCurrencies(out.type, byId.get(outAccountId)!, byId.get(incAccountId)!);

    const outAmount = dto.amount ?? out.amount;
    const incAmount = out.type === 'TRANSFER' ? outAmount : (dto.toAmount ?? inc.amount);

    if (review && ((dto.toAmount !== undefined && out.type !== 'EXCHANGE') ||
        (!dto.date && out.date.getTime() !== inc.date.getTime()))) {
      throw new BadRequestException('Revisa los importes y la fecha del par');
    }
    return {
      from: { accountId: outAccountId, amount: outAmount },
      to: { accountId: incAccountId, amount: incAmount },
    };
  }

  private async planSingle(
    tx: Prisma.TransactionClient, orgId: string, t: Transaction, dto: UpdateTransactionDto,
    review?: TransactionWithRelations,
  ) {
    if (dto.type !== undefined && dto.type !== t.type && !(['INCOME', 'EXPENSE'] as TransactionType[]).includes(dto.type)) {
      throw new BadRequestException('An income or expense cannot become a transfer or exchange; delete it and enter it again');
    }
    if (dto.toAccountId || dto.toAmount) {
      throw new BadRequestException('toAccountId and toAmount are only for TRANSFER and EXCHANGE');
    }
    if (dto.debtId !== undefined && dto.debtId !== t.debtId) {
      throw new BadRequestException('Registra un nuevo pago para cambiar la deuda vinculada');
    }
    const debtId = t.debtId;
    if (t.debtId && dto.type !== undefined && dto.type !== t.type) {
      throw new BadRequestException('The type of a debt movement cannot be changed');
    }

    const accountChanged = dto.accountId !== undefined && dto.accountId !== t.accountId;
    const accounts = await assertOrgRefs(tx, orgId, {
      accountIds: review ? [dto.accountId ?? t.accountId] : accountChanged ? [dto.accountId] : [],
      categoryId: dto.categoryId !== undefined ? dto.categoryId : review?.categoryId,
      projectId: review ? review.projectId : dto.projectId,
      debtId: dto.debtId,
      tagIds: review ? review.tags.map((tag) => tag.tagId) : dto.tagIds,
    });
    // Al pasar de gasto a ingreso, la categoria que ya tenia tambien tiene que valer.
    if (review || dto.type !== undefined || dto.categoryId !== undefined) {
      await assertCategoryFits(tx, orgId, dto.categoryId !== undefined ? dto.categoryId : t.categoryId, dto.type ?? t.type);
    }
    // Un movimiento de deuda va siempre en la moneda de la deuda.
    if (debtId) {
      const debt = await getDebt(tx, orgId, debtId, !review);
      if (t.status === 'APPROVED') await assertDebtCapacity(tx, debt, dto.amount ?? t.amount, t.type, t.id);
      const account = accounts.get(dto.accountId ?? t.accountId) ?? (await tx.account.findUniqueOrThrow({ where: { id: t.accountId } }));
      if (account.currency !== debt.currency) {
        throw new BadRequestException(`This debt is in ${debt.currency}; the account must be in the same currency`);
      }
    }

    return {
      ...(dto.amount !== undefined && { amount: dto.amount }),
      ...(dto.type !== undefined && { type: dto.type }),
      ...(dto.accountId !== undefined && { accountId: dto.accountId }),
      ...(dto.debtId !== undefined && { debtId: dto.debtId }),
    };
  }

  private async changeDeletion(
    orgId: string, ids: string[], userId: string, reason: string | null, bulk = false,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const rows = await this.lockForChange(tx, orgId, ids, userId, reason === null ? 'restore' : 'delete');
      const debtIds = new Set<string>();
      for (const row of rows) {
        if (!row.debt) continue;
        if (row.type === debtInitialType(row.debt.type)) {
          throw new ConflictException('Gestiona el movimiento inicial desde la deuda para mantenerla íntegra');
        }
        if (reason === null && row.status !== 'REJECTED') {
          await assertDebtCapacity(tx, row.debt, row.amount, row.type, row.id);
        }
        if (row.status === 'APPROVED') debtIds.add(row.debt.id);
      }
      const deletedAt = reason === null ? null : new Date();
      await tx.transaction.updateMany({
        where: { orgId, id: { in: rows.map((r) => r.id) } },
        data: { deletedAt, deleteReason: reason, version: { increment: 1 } },
      });
      for (const debtId of debtIds) await recomputeDebt(tx, debtId);
      const heads = rows.filter((r) => !isPair(r.type) || r.linkedTransactionId);
      await tx.auditLog.createMany({
        data: heads.map((r) => ({
          action: reason === null ? 'RESTORE' : bulk ? 'BULK_DELETE' : 'DELETE',
          entity: 'Transaction', entityId: r.id, metadata: { reason, pairedId: r.linkedTransactionId }, userId, orgId,
        })),
      });
      const changes = heads.filter((r) => r.aiAssisted).map((r) => ({ orgId, entryId: r.id }));
      if (changes.length) await tx.telegramOutbox.createMany({ data: changes });
      return { count: rows.length, row: rows.find((r) => r.id === ids[0])! };
    });
  }

  async remove(orgId: string, id: string, userId: string, reason: string) {
    const { row: transaction } = await this.changeDeletion(orgId, [id], userId, reason);
    if (isPair(transaction.type) || transaction.aiAssisted ||
        !await canAnnounceDebt(this.prisma, orgId, transaction.debt)) return transaction;

    const balance = await computeAccountBalance(this.prisma, transaction.accountId, orgId);
    const fmt = (n: number) => (n / 100).toFixed(2);
    const catLine = transaction.category ? `\n📂 Categoria   : ${transaction.category.name}` : '';
    this.telegram.notify(orgId, `🗑 *Transaccion eliminada*\n━━━━━━━━━━━━━━━━━━\n📋 Descripcion : ${transaction.description}\n💰 Monto          : ${fmt(transaction.amount)} ${transaction.account.currency}${catLine}\n🏦 Cuenta        : ${transaction.account.name}\n💵 Saldo           : ${fmt(balance)} ${transaction.account.currency}\n⚠️ Motivo        : ${reason}\n━━━━━━━━━━━━━━━━━━`);

    return transaction;
  }

  async restore(orgId: string, id: string, userId: string) {
    const { row } = await this.changeDeletion(orgId, [id], userId, null);
    return { ...row, deletedAt: null, deleteReason: null, version: row.version + 1 };
  }

  async bulkUpdate(orgId: string, userId: string, _role: Role, dto: BulkUpdateDto) {
    return this.prisma.$transaction(async (tx) => {
      const rows = await this.lockForChange(tx, orgId, dto.ids, userId, 'bulk');
      const accounts = await assertOrgRefs(tx, orgId, {
        accountIds: dto.accountId !== undefined ? [dto.accountId] : [],
        categoryId: dto.categoryId,
      });
      if (dto.categoryId !== undefined) {
        for (const type of new Set(rows.map((r) => r.type))) await assertCategoryFits(tx, orgId, dto.categoryId, type);
      }
      if (dto.accountId !== undefined) {
        const target = accounts.get(dto.accountId);
        if (!target || rows.some((r) => isPair(r.type) || r.account.currency !== target.currency)) {
          throw new BadRequestException('El cambio de cuenta en lote requiere movimientos simples de la misma moneda');
        }
      }
      if (dto.accountId === undefined && dto.categoryId === undefined) return { count: 0 };
      const result = await tx.transaction.updateMany({
        where: { orgId, id: { in: rows.map((r) => r.id) } },
        data: { accountId: dto.accountId, categoryId: dto.categoryId, version: { increment: 1 } },
      });
      await tx.auditLog.createMany({
        data: rows.map((r) => ({
          action: 'BULK_UPDATE', entity: 'Transaction', entityId: r.id,
          changes: { categoryId: dto.categoryId, accountId: dto.accountId }, userId, orgId,
        })),
      });
      const changes = rows.filter((r) => r.aiAssisted && (!isPair(r.type) || r.linkedTransactionId))
        .map((r) => ({ orgId, entryId: r.id }));
      if (changes.length) await tx.telegramOutbox.createMany({ data: changes });
      return result;
    });
  }

  async bulkDelete(orgId: string, userId: string, dto: BulkDeleteDto) {
    const { count } = await this.changeDeletion(orgId, dto.ids, userId, dto.reason, true);
    return { count };
  }

  async getSummary(orgId: string, query: TransactionQueryDto, actor: Actor) {
    const where = await this.buildWhere(orgId, query, actor);
    // marketAmount al dia antes de sumarlo
    const cfg = await this.valuation.ensureFresh(orgId);

    // Solo INCOME/EXPENSE son flujo, pero hay que INTERSECAR con el filtro de tipo
    // del usuario en vez de pisarlo: si filtro a INCOME, el resumen no debe
    // devolverle tambien los gastos. Mismas reglas que el panel y Analisis
    // (sin deudas ni ajustes), salvo en la papelera, donde no hay flujo que filtrar.
    const flowTypes: TransactionType[] = [TransactionType.INCOME, TransactionType.EXPENSE];
    const selected = query.type?.length
      ? flowTypes.filter((t) => query.type!.includes(t))
      : flowTypes;
    const filter = { ...where, type: { in: selected } };

    const transactions = selected.length
      ? await this.prisma.transaction.findMany({
          where: query.deleted ? filter : flowWhere(filter),
          select: { type: true, amount: true, marketAmount: true, account: { select: { currency: true } } },
        })
      : [];

    const income: Record<string, number> = {};
    const expense: Record<string, number> = {};
    const balance: Record<string, number> = {};

    for (const tx of transactions) {
      const currency = tx.account.currency;
      if (tx.type === 'INCOME') {
        income[currency] = (income[currency] ?? 0) + tx.amount;
      } else {
        expense[currency] = (expense[currency] ?? 0) + tx.amount;
      }
    }

    const allCurrencies = new Set([...Object.keys(income), ...Object.keys(expense)]);
    for (const currency of allCurrencies) {
      balance[currency] = (income[currency] ?? 0) - (expense[currency] ?? 0);
    }

    const count = await this.prisma.transaction.count({ where: entryWhere(where) });

    // En la moneda de estadisticas, a mercado como el panel. Sin tasa no suma: va en `incomplete`.
    let report: { currency: string; income: number; expense: number; incomplete: number } | null = null;
    if (cfg.valuationEnabled && !query.deleted) {
      report = { currency: cfg.reportCurrency, income: 0, expense: 0, incomplete: 0 };
      for (const tx of transactions) {
        if (tx.marketAmount == null) report.incomplete++;
        else if (tx.type === 'INCOME') report.income += tx.marketAmount;
        else report.expense += tx.marketAmount;
      }
    }

    return { income, expense, balance, count, report };
  }
}

/** Lo que se guarda en el historial antes y despues de editar. */
export function snapshot(out: Transaction, inc?: Transaction) {
  return {
    date: out.date,
    description: out.description,
    amount: out.amount,
    type: out.type,
    accountId: out.accountId,
    categoryId: out.categoryId,
    projectId: out.projectId,
    debtId: out.debtId,
    notes: out.notes,
    ...(inc && { toAccountId: inc.accountId, toAmount: inc.amount }),
  };
}
