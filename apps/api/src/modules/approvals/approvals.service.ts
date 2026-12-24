import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Debt, Prisma, TransactionCorrection, TransactionStatus } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  assertReviewedValues, checkDecision, checkedEdits, correctionCounts, correctionInclude,
  correctionItem, correctionPrefix, CorrectionReview, correctionValues, pendingCorrection, reviewDebt, webActor,
} from './corrections';
import { PrismaService } from '../../prisma/prisma.service';
import { computeAccountBalance } from '../../common/account-balance.util';
import { assertDebtCapacity, debtInitialType, getDebt, recomputeDebt } from '../../common/debt-balance.util';
import { assertFinancialDto, authorizedTelegramRoute, decideStatus, enqueueApprovalChange, lockWriter, statusFields } from '../../common/approval-policy';
import { Actor, ENTRY_HEAD, PENDING_LIVE, canApprove, pendingScope } from '../../common/tx-filters';
import { canAnnounceDebt, TelegramNotificationsService } from '../telegram/telegram-notifications.service';
import { unreadNotifications as countUnread } from '../notifications/notification-access';
import { dayKey } from '../../common/date-range.util';
import { assertOrgRefs } from '../../common/org-refs.util';
import { assertCategoryFits } from '../../common/category-kind.util';
import { assertOpenPeriod, lockLedger } from '../../common/period-lock.util';
import { TransactionsService, isPair, snapshot } from '../transactions/transactions.service';
import { UpdateTransactionDto } from '../transactions/dto';
import { ApprovalQueryDto, BatchApproveDto } from './dto';

const ENTRY_INCLUDE = {
  account: true,
  category: true,
  debt: true,
  tags: { select: { tagId: true } },
  linkedTransaction: { include: { account: true } },
} satisfies Prisma.TransactionInclude;

type Head = Prisma.TransactionGetPayload<{ include: typeof ENTRY_INCLUDE }>;

export type EntryKind = 'INCOME' | 'EXPENSE' | 'TRANSFER' | 'EXCHANGE' | 'DEBT_CREATE' | 'DEBT_PAYMENT';

/** Una entrada de la bandeja: un gasto, un par completo, una deuda o un pago. */
interface Entry {
  head: Head;
  debt: Debt | null;
  kind: EntryKind;
  legIds: string[];
  member: Awaited<ReturnType<typeof lockWriter>>;
}

const KIND_LABEL: Record<EntryKind, string> = {
  INCOME: 'Ingreso',
  EXPENSE: 'Gasto',
  TRANSFER: 'Transferencia',
  EXCHANGE: 'Cambio',
  DEBT_CREATE: 'Deuda nueva',
  DEBT_PAYMENT: 'Pago de deuda',
};

function kindOf(head: { type: Head['type'] }, debt: Debt | null): EntryKind {
  if (debt) return head.type === debtInitialType(debt.type) ? 'DEBT_CREATE' : 'DEBT_PAYMENT';
  return head.type;
}

const hasEdits = (e?: UpdateTransactionDto) => !!e && Object.values(e).some((v) => v !== undefined);

/**
 * Aprobacion de movimientos (maker-checker).
 *
 * Lo que anota un contador sin autoconfirmar queda PENDING y no cuenta en
 * ningun numero hasta que un propietario o admin lo aprueba (pudiendo
 * corregirlo antes) o lo rechaza con un motivo. El autor puede editar, reenviar
 * o retirar lo suyo mientras no este aprobado.
 */
@Injectable()
export class ApprovalsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly transactions: TransactionsService,
    private readonly telegram: TelegramNotificationsService,
  ) {}

  // ─── Lectura ─────────────────────────────────────────────────────

  private async currentActor(orgId: string, actor: Actor): Promise<Actor> {
    const member = await this.prisma.orgMember.findFirst({
      where: {
        userId: actor.userId, orgId,
        ...(actor.telegramId !== undefined && { user: { telegramId: actor.telegramId } }),
      },
      select: { role: true },
    });
    if (!member) throw new ForbiddenException('Membresía no válida');
    return { ...actor, role: member.role };
  }

  private async anotherReviewer(db: Prisma.TransactionClient, orgId: string, userId: string) {
    return !!(await db.orgMember.findFirst({
      where: { orgId, userId: { not: userId }, role: { in: ['OWNER', 'ADMIN'] } },
      select: { id: true },
    }));
  }

  /** Coincidencia para una vista previa privada, sin abrir permisos de escritura en Telegram. */
  async matchReceipt(orgId: string, actor: Actor, amount: number, currency: string) {
    const current = await this.currentActor(orgId, actor);
    const visible = pendingScope(current);
    if (!visible || current.chatId === undefined || current.chatId !== current.telegramId ||
        current.chatId <= 0n || current.threadId !== 0) throw new ForbiddenException();
    const matches = await this.prisma.transaction.findMany({
      where: {
        ...PENDING_LIVE, ...visible, orgId, amount, type: 'EXPENSE', manualPending: false,
        account: { orgId, currency }, linkedTransactionId: null, linkedBy: null, debtId: null,
        OR: [{ categoryId: null }, { category: { isAdjustment: false } }],
      },
      select: { id: true, version: true, date: true, notes: true, createdBy: true, aiAssisted: true },
      take: 2,
    });
    if (matches.length !== 1) return matches.length ? 'multiple' as const : null;
    const h = matches[0];
    const another = h.aiAssisted && h.createdBy === current.userId &&
      await this.anotherReviewer(this.prisma, orgId, current.userId);
    return { id: h.id, version: h.version, day: dayKey(h.date), notes: h.notes, reviewer: canApprove(current.role) && !another };
  }

  async list(orgId: string, actor: Actor, q: ApprovalQueryDto, telegramIds?: string[]) {
    actor = await this.currentActor(orgId, actor);
    if (actor.role === 'VIEWER') throw new ForbiddenException('No puedes consultar solicitudes');
    if (actor.chatId !== undefined && !telegramIds) throw new ForbiddenException('Se requiere filtrar por tema de Telegram');
    const review = (q.scope ?? 'review') === 'review';
    if (review && !canApprove(actor.role)) {
      throw new ForbiddenException('Only owners and admins review entries');
    }
    const statuses = q.status?.length
      ? q.status
      : review
        ? [TransactionStatus.PENDING]
        : [TransactionStatus.PENDING, TransactionStatus.REJECTED];

    // Los clientes que entienden propuestas de modificación las solicitan
    // explícitamente. Los botones del bot solo pueden referirse a sus propias altas.
    const includeCorrections = q.includeCorrections === true && !telegramIds && webActor(actor) && canApprove(actor.role);
    const corrections = includeCorrections && statuses.includes(TransactionStatus.PENDING);
    const owner = review ? {} : { createdBy: actor.userId };
    // El cursor sigue siendo válido si la solicitud se decidió entre páginas.
    const cursorQuery = { where: { id: q.cursor, orgId, ...owner }, select: { createdAt: true, id: true } };
    const cursor = !q.cursor ? null : corrections && q.cursor.startsWith(correctionPrefix)
      ? await this.prisma.transactionCorrection.findFirst(cursorQuery)
      : await this.prisma.transaction.findFirst({ ...cursorQuery, where: { ...cursorQuery.where, ...ENTRY_HEAD } });
    if (q.cursor && (!cursor || (telegramIds && !telegramIds.includes(cursor.id)))) {
      throw new BadRequestException('Página de solicitudes no válida');
    }
    const direction = review ? 'asc' : 'desc';
    const next = review ? 'gt' : 'lt';
    const limit = 200;
    const page = {
      orderBy: [{ createdAt: direction }, { id: direction }] as Prisma.TransactionOrderByWithRelationInput[],
      take: limit + 1,
    };
    const position = cursor ? { OR: [
      { createdAt: { [next]: cursor.createdAt } },
      { createdAt: cursor.createdAt, id: { [next]: cursor.id } },
    ] } : {};
    const [heads, proposals] = await Promise.all([
      this.prisma.transaction.findMany({
        where: {
          orgId, deletedAt: null, ...ENTRY_HEAD, ...owner, status: { in: statuses },
          ...(telegramIds && { id: { in: telegramIds }, aiAssisted: true, source: 'telegram' }),
          ...(cursor && { AND: [position] }),
        },
        include: ENTRY_INCLUDE, ...page,
      }),
      corrections ? this.prisma.transactionCorrection.findMany({
        where: { orgId, ...pendingCorrection, ...owner, ...position }, include: correctionInclude,
        orderBy: [{ createdAt: direction }, { id: direction }], take: page.take,
      }) : [],
    ]);

    const all = [...heads, ...proposals].sort((a, b) => (review ? 1 : -1) *
      (+a.createdAt - +b.createdAt || (a.id < b.id ? -1 : a.id === b.id ? 0 : 1)));
    const nextCursor = all.length > limit ? all[limit - 1].id : null;
    const rows = all.slice(0, limit);
    const names = await this.userNames(rows.flatMap((h) => [h.createdBy, h.reviewedBy]));
    const another = canApprove(actor.role) && await this.anotherReviewer(this.prisma, orgId, actor.userId);
    // Una baja o pérdida de permisos no debe impedir el cierre del mes.
    // Solo se permite descartar con motivo, nunca aprobar en lugar del autor.
    const authors = review ? rows.flatMap(row =>
      'manualPending' in row && row.manualPending && row.createdBy !== actor.userId ? [row.createdBy] : []) : [];
    const active = new Set(authors.length ? (await this.prisma.orgMember.findMany({
      where: { orgId, userId: { in: authors }, role: { in: ['OWNER', 'ADMIN'] } }, select: { userId: true },
    })).map(m => m.userId) : []);
    const data = rows.map(row => 'transactionId' in row
      ? correctionItem(row, names, actor, another)
      : this.toItem(row, names, actor, another, review && !active.has(row.createdBy)));
    return { data, counts: await this.readCounts(orgId, actor, includeCorrections), nextCursor };
  }

  async counts(orgId: string, actor: Actor, includeCorrections = false) {
    return this.readCounts(orgId, await this.currentActor(orgId, actor), includeCorrections);
  }

  private async readCounts(orgId: string, actor: Actor, includeCorrections = false) {
    const entries = (status: TransactionStatus, extra: Prisma.TransactionWhereInput = {}) =>
      this.prisma.transaction.count({ where: { orgId, deletedAt: null, status, ...ENTRY_HEAD, ...extra } });
    const writer = actor.role !== 'VIEWER';
    const [toReview, pending, rejected, unreadNotifications, edits] = await Promise.all([
      canApprove(actor.role) ? entries(TransactionStatus.PENDING) : 0,
      writer ? entries(TransactionStatus.PENDING, { createdBy: actor.userId }) : 0,
      writer ? entries(TransactionStatus.REJECTED, { createdBy: actor.userId }) : 0,
      countUnread(this.prisma, orgId, actor.userId),
      includeCorrections ? correctionCounts(this.prisma, orgId, actor) : { total: 0, mine: 0 },
    ]);
    return { toReview: toReview + edits.total, mine: { pending: pending + edits.mine, rejected }, unreadNotifications };
  }

  // Una corrección pendiente describe un cambio. Solo al aprobarla se
  // modifica la entrada contable, conservando sus identificadores.
  async proposeCorrection(orgId: string, actor: Actor, id: string, edits: UpdateTransactionDto, version: number) {
    checkDecision(actor, version);
    return this.prisma.$transaction(async (tx) => {
      const entry = await this.lockEntry(tx, orgId, actor, id, version);
      const { head, member, debt } = entry;
      if (!canApprove(member.role)) throw new ForbiddenException('Se requiere propietario o administrador');
      if (head.status !== 'APPROVED') throw new ConflictException('El movimiento debe estar aprobado');
      const existing = await tx.transactionCorrection.findFirst({
        where: { orgId, transactionId: head.id, ...pendingCorrection }, select: { id: true },
      });
      if (existing) throw new ConflictException('Ya hay una corrección pendiente. Revísala en Aprobaciones.');
      const patch = checkedEdits(edits, head.type);
      // La web compara días. Conservar la hora y el orden FIFO si el día no cambió.
      if (patch.date === dayKey(head.date)) delete patch.date;
      if (patch.notes === '' && head.notes === null) delete patch.notes;
      const next = await this.transactions.previewEdits(tx, orgId, head, patch);
      const review = {
        kind: entry.kind, aiAssisted: head.aiAssisted, source: head.source,
        debt: reviewDebt(debt),
        original: correctionValues(head), proposed: correctionValues(next),
      } satisfies CorrectionReview;
      if (isDeepStrictEqual(review.original, review.proposed)) {
        throw new BadRequestException('Modifica algún dato antes de enviar la corrección');
      }
      const row = await tx.transactionCorrection.create({
        data: {
          id: correctionPrefix + randomUUID(), orgId, transactionId: head.id, baseVersion: head.version,
          createdBy: actor.userId, status: 'PENDING', edits: { ...patch }, review,
        },
        include: correctionInclude,
      });
      await tx.auditLog.create({
        data: {
          orgId, userId: actor.userId, action: 'PROPOSE_CORRECTION', entity: 'Transaction', entityId: head.id,
          metadata: { correctionId: row.id, baseVersion: row.baseVersion, version: row.version },
        },
      });
      const names = await this.userNames([actor.userId], tx);
      return correctionItem(row, names, { ...actor, role: member.role }, await this.anotherReviewer(tx, orgId, actor.userId));
    });
  }

  approveCorrection(orgId: string, actor: Actor, id: string, version: number) {
    return this.decideCorrection(orgId, actor, id, version, 'APPROVE');
  }

  async rejectCorrection(orgId: string, actor: Actor, id: string, reason: string, version: number) {
    if (typeof reason !== 'string' || reason.trim().length < 3 || reason.length > 1000) {
      throw new BadRequestException('Indica un motivo de 3 a 1000 caracteres');
    }
    return this.decideCorrection(orgId, actor, id, version, 'REJECT', reason.trim());
  }

  withdrawCorrection(orgId: string, actor: Actor, id: string, version: number) {
    return this.decideCorrection(orgId, actor, id, version, 'WITHDRAW');
  }

  private async decideCorrection(
    orgId: string, actor: Actor, id: string, version: number, action: 'APPROVE' | 'REJECT' | 'WITHDRAW', reason?: string,
  ) {
    checkDecision(actor, version);
    if (typeof id !== 'string' || !id.trim()) throw new BadRequestException('Identificador de corrección obligatorio');
    return this.prisma.$transaction(async (tx) => {
      await lockLedger(tx, orgId);
      const member = await lockWriter(tx, orgId, actor.userId);
      if (!canApprove(member.role)) throw new ForbiddenException('Se requiere propietario o administrador');
      const row = await tx.transactionCorrection.findFirst({ where: { id, orgId } });
      if (!row) throw new NotFoundException('Corrección no encontrada');
      const withdraw = action === 'WITHDRAW';
      const approve = action === 'APPROVE';
      if (withdraw && row.createdBy !== actor.userId) throw new ForbiddenException('Solo el autor puede retirarla');
      if (approve && row.createdBy === actor.userId && await this.anotherReviewer(tx, orgId, actor.userId)) {
        throw new ForbiddenException('Otro propietario o administrador debe aprobar tu corrección');
      }
      const status = approve ? TransactionStatus.APPROVED : TransactionStatus.REJECTED;
      const now = new Date();
      // Reclamar esta versión una sola vez. Un conflicto posterior revierte también la decisión.
      const claimed = await tx.transactionCorrection.updateMany({
        where: { id, orgId, version, ...pendingCorrection },
        data: {
          status, version: { increment: 1 },
          ...(withdraw ? { withdrawnAt: now } : { reviewedBy: actor.userId, reviewedAt: now, rejectionReason: reason ?? null }),
        },
      });
      if (!claimed.count) throw new ConflictException('La corrección ya cambió o fue revisada');
      const changes = approve ? await this.applyCorrection(tx, orgId, actor, row) : undefined;
      await tx.auditLog.create({
        data: {
          orgId, userId: actor.userId, action: action + '_CORRECTION', entity: 'Transaction', entityId: row.transactionId,
          changes, metadata: { correctionId: id, baseVersion: row.baseVersion, version, ...(reason && { reason }) },
        },
      });
      if (!withdraw) {
        await this.notifyAuthor(tx, orgId, actor, { id: row.transactionId, createdBy: row.createdBy },
          approve ? 'APPROVAL_APPROVED' : 'APPROVAL_REJECTED', approve ? 'Corrección aprobada' : 'Corrección rechazada',
          reason ?? (row.review as unknown as CorrectionReview).proposed.description);
      }
      return { id, status, version: version + 1, withdrawn: withdraw };
    });
  }

  private async applyCorrection(tx: Prisma.TransactionClient, orgId: string, actor: Actor, row: TransactionCorrection) {
    const entry = await this.lockEntry(tx, orgId, actor, row.transactionId, row.baseVersion);
    const { head } = entry;
    if (head.id !== row.transactionId || head.status !== 'APPROVED') {
      throw new ConflictException('El movimiento original cambió');
    }
    await assertOpenPeriod(tx, orgId, [head.date, head.linkedTransaction?.date]);
    const current = await this.prepareReview(tx, entry, checkedEdits(row.edits, head.type));
    assertReviewedValues(row, head, current, entry.debt);
    const updated = await tx.transaction.updateMany({
      where: { orgId, id: { in: entry.legIds }, version: row.baseVersion, status: 'APPROVED', deletedAt: null },
      data: { version: { increment: 1 } },
    });
    if (updated.count !== entry.legIds.length) throw new ConflictException('El movimiento original cambió');
    await enqueueApprovalChange(tx, current);
    return {
      before: snapshot(head, head.linkedTransaction ?? undefined),
      after: snapshot(current, current.linkedTransaction ?? undefined),
    } as Prisma.InputJsonValue;
  }

  // ─── Quien aprueba ───────────────────────────────────────────────

  async batchApprove(orgId: string, actor: Actor, dto: BatchApproveDto) {
    assertFinancialDto(BatchApproveDto, dto);
    if (dto.confirmed !== true) throw new BadRequestException('Confirma la selección');
    const results: { id: string; ok: boolean; error?: string }[] = [];
    // Un commit por entrada. Cada una vuelve a validar permisos, versión y cupo.
    for (const { id, version } of dto.items) {
      try {
        await this.approve(orgId, actor, id, undefined, version);
        results.push({ id, ok: true });
      } catch (err) {
        const error = err instanceof HttpException && err.getStatus() < 500
          ? err.message : 'No se pudo verificar el resultado. Actualiza la bandeja.';
        results.push({ id, ok: false, error });
      }
    }
    return { results };
  }

  async approve(orgId: string, actor: Actor, id: string, edits?: UpdateTransactionDto, version?: number) {
    const result = await this.prisma.$transaction(async (tx) => {
      const entry = await this.lockEntry(tx, orgId, actor, id, version);
      this.assertReviewer(entry);
      const { head } = entry;
      if (head.manualPending && head.createdBy !== actor.userId) {
        throw new ForbiddenException('Solo quien guardó este pendiente puede aprobarlo');
      }
      if (head.aiAssisted && head.createdBy === actor.userId && await this.anotherReviewer(tx, orgId, actor.userId)) {
        throw new ForbiddenException('Otro propietario o administrador debe aprobar tu solicitud de IA');
      }
      const before = snapshot(head, head.linkedTransaction ?? undefined);
      const current = await this.prepareReview(tx, entry, edits);
      const afterSnapshot = snapshot(current, current.linkedTransaction ?? undefined);
      const edited = JSON.stringify(before) !== JSON.stringify(afterSnapshot);
      await tx.transaction.updateMany({
        where: { orgId, id: { in: entry.legIds } },
        data: {
          status: 'APPROVED', reviewedBy: actor.userId, reviewedAt: new Date(), rejectionReason: null,
          manualPending: false,
          correctionRequested: false, version: { increment: 1 },
        },
      });
      if (edited) await tx.transaction.update({
        where: { id: head.id }, data: { originalSnapshot: before as Prisma.InputJsonValue },
      });
      if (entry.debt) {
        if (entry.kind === 'DEBT_CREATE') {
          await tx.debt.update({ where: { id: entry.debt.id }, data: { approvalStatus: 'APPROVED' } });
        }
        await recomputeDebt(tx, entry.debt.id);
      }
      const after = await tx.transaction.findUniqueOrThrow({ where: { id: head.id }, include: ENTRY_INCLUDE });
      await tx.auditLog.create({
        data: {
          action: 'APPROVE', entity: 'Transaction', entityId: head.id,
          changes: edited ? ({ before, after: afterSnapshot } as Prisma.InputJsonValue) : undefined,
          metadata: { version: head.version, aiOperationId: head.aiOperationId, channel: actor.telegramId ? 'telegram' : 'api',
            ...(head.manualPending && { manualPending: true }) },
          userId: actor.userId, orgId,
        },
      });
      await enqueueApprovalChange(tx, after);
      await this.notifyAuthor(tx, orgId, actor, after, 'APPROVAL_APPROVED', edited ? 'Aprobado con correcciones' : 'Aprobado', after.description);
      const names = await this.userNames([after.createdBy, actor.userId], tx);
      return { after, kind: entry.kind, before, edited, item: this.toItem(after, names, actor, false) };
    });
    if (!result.after.aiAssisted && await canAnnounceDebt(this.prisma, orgId, result.after.debt)) {
      void this.announceApproved(orgId, actor, result.kind, result.before, result.after, result.edited);
    }
    return result.item;
  }

  async reject(orgId: string, actor: Actor, id: string, reason: string, version?: number, correctionRequested = false) {
    if (typeof reason !== 'string' || reason.trim().length < 3 || reason.length > 1000) {
      throw new BadRequestException('Indica un motivo de 3 a 1000 caracteres');
    }
    reason = reason.trim();
    const { after, names } = await this.prisma.$transaction(async (tx) => {
      const entry = await this.lockEntry(tx, orgId, actor, id, version);
      this.assertReviewer(entry);
      if (entry.head.manualPending && entry.head.createdBy !== actor.userId) {
        const [author] = await tx.$queryRaw<{ role: Actor['role'] }[]>`SELECT role FROM org_members
          WHERE "orgId" = ${orgId} AND "userId" = ${entry.head.createdBy} FOR SHARE`;
        if (correctionRequested || (author && canApprove(author.role))) {
          throw new ForbiddenException('El autor gestiona este pendiente');
        }
      }
      await tx.transaction.updateMany({
        where: { orgId, id: { in: entry.legIds } },
        data: {
          status: 'REJECTED', reviewedBy: actor.userId, reviewedAt: new Date(), rejectionReason: reason,
          correctionRequested, version: { increment: 1 },
        },
      });
      if (entry.kind === 'DEBT_CREATE') {
        await tx.debt.update({ where: { id: entry.debt!.id }, data: { approvalStatus: 'REJECTED' } });
      }
      await tx.auditLog.create({
        data: {
          action: correctionRequested ? 'REQUEST_CORRECTION' : 'REJECT',
          entity: 'Transaction', entityId: entry.head.id, metadata: { reason, version: entry.head.version },
          userId: actor.userId, orgId,
        },
      });
      const after = await tx.transaction.findUniqueOrThrow({ where: { id: entry.head.id }, include: ENTRY_INCLUDE });
      await enqueueApprovalChange(tx, after);
      const title = correctionRequested ? 'Corrección solicitada' : 'Rechazado';
      await this.notifyAuthor(tx, orgId, actor, after, 'APPROVAL_REJECTED', title, `${after.description}: ${reason}`);
      return { after, names: await this.userNames([after.createdBy, actor.userId], tx) };
    });

    if (!after.aiAssisted && !after.manualPending && await canAnnounceDebt(this.prisma, orgId, after.debt)) {
      const title = correctionRequested ? 'Corrección solicitada' : 'Rechazado';
      const fmt = (n: number) => (n / 100).toFixed(2);
      this.telegram.notify(orgId, `❌ *${title}* por ${names.get(actor.userId) ?? '?'}\n📋 ${after.description} — ${fmt(after.amount)} ${after.account.currency}\n👤 Lo anotó: ${names.get(after.createdBy) ?? '?'}\n⚠️ Motivo: ${reason}`);
    }
    return this.toItem(after, names, actor, false);
  }

  // ─── Quien lo anoto ──────────────────────────────────────────────

  async edit(orgId: string, actor: Actor, id: string, edits: UpdateTransactionDto, version?: number) {
    return this.resubmitWith(orgId, actor, id, edits, false, version);
  }

  async resubmit(orgId: string, actor: Actor, id: string, version?: number) {
    return this.resubmitWith(orgId, actor, id, undefined, true, version);
  }

  private async resubmitWith(
    orgId: string, actor: Actor, id: string, edits: UpdateTransactionDto | undefined, mustBeRejected: boolean, version?: number,
  ) {
    const result = await this.prisma.$transaction(async (tx) => {
      const entry = await this.lockEntry(tx, orgId, actor, id, version);
      this.assertAuthorCanChange(entry, actor);
      const { head, member } = entry;
      const wasRejected = head.status === 'REJECTED';
      if (head.manualPending && !canApprove(member.role)) {
        throw new ForbiddenException('Ya no puedes modificar el pendiente. Puedes retirarlo desde Mis envíos.');
      }
      if (mustBeRejected && !wasRejected) throw new ConflictException('Solo se reenvían solicitudes rechazadas');
      const before = snapshot(head, head.linkedTransaction ?? undefined);
      const current = await this.prepareReview(tx, entry, edits);
      const legs = [{ currency: current.account.currency, amount: current.amount }];
      if (current.linkedTransaction) legs.push({ currency: current.linkedTransaction.account.currency, amount: current.linkedTransaction.amount });
      // Ambas marcas proceden de la fila bloqueada. Una edición o reenvío conserva la espera.
      const status = decideStatus(member, legs, head.aiAssisted, head.manualPending);
      await tx.transaction.updateMany({
        where: { orgId, id: { in: entry.legIds } },
        data: {
          ...statusFields(status, actor.userId), rejectionReason: null, correctionRequested: false,
          version: { increment: 1 },
          ...(status === 'PENDING' && { reviewedBy: null, reviewedAt: null }),
        },
      });
      if (entry.debt) {
        if (entry.kind === 'DEBT_CREATE') await tx.debt.update({ where: { id: entry.debt.id }, data: { approvalStatus: status } });
        if (status === 'APPROVED') await recomputeDebt(tx, entry.debt.id);
      }
      await tx.auditLog.create({
        data: {
          action: wasRejected ? 'RESUBMIT' : 'EDIT_PENDING', entity: 'Transaction', entityId: head.id,
          changes: hasEdits(edits) ? ({ before, after: snapshot(current, current.linkedTransaction ?? undefined) } as Prisma.InputJsonValue) : undefined,
          metadata: { status, version: head.version, aiOperationId: head.aiOperationId }, userId: actor.userId, orgId,
        },
      });
      const after = await tx.transaction.findUniqueOrThrow({ where: { id: head.id }, include: ENTRY_INCLUDE });
      await enqueueApprovalChange(tx, after);
      const names = await this.userNames([after.createdBy, after.reviewedBy], tx);
      const another = canApprove(member.role) && await this.anotherReviewer(tx, orgId, actor.userId);
      const item = this.toItem(after, names, { ...actor, role: member.role }, another);
      return { after, item, wasRejected };
    });

    if (!result.after.aiAssisted && !result.after.manualPending && result.after.status === 'PENDING' && result.wasRejected &&
        await canAnnounceDebt(this.prisma, orgId, result.after.debt)) {
      this.telegram.notifyPending(orgId, actor.userId, result.after);
    }
    return result.item;
  }

  async withdraw(orgId: string, actor: Actor, id: string, version?: number) {
    return this.prisma.$transaction(async (tx) => {
      const entry = await this.lockEntry(tx, orgId, actor, id, version);
      this.assertAuthorCanChange(entry, actor);
      const now = new Date();
      await tx.transaction.updateMany({
        where: { orgId, id: { in: entry.legIds } },
        data: { deletedAt: now, deleteReason: 'Retirado por el autor', version: { increment: 1 } },
      });
      if (entry.kind === 'DEBT_CREATE') await tx.debt.update({ where: { id: entry.debt!.id }, data: { deletedAt: now } });
      await tx.auditLog.create({
        data: { action: 'WITHDRAW', entity: 'Transaction', entityId: entry.head.id, userId: actor.userId, orgId },
      });
      await enqueueApprovalChange(tx, entry.head);
      return { id: entry.head.id, withdrawn: true };
    });
  }

  private async lockEntry(tx: Prisma.TransactionClient, orgId: string, actor: Actor, id: string, version?: number): Promise<Entry> {
    if (typeof id !== 'string' || !id.trim()) throw new BadRequestException('Identificador de solicitud obligatorio');
    await lockLedger(tx, orgId);
    const member = await lockWriter(tx, orgId, actor.userId, actor.telegramId);
    const row = await tx.transaction.findFirst({ where: { id, orgId, deletedAt: null } });
    if (!row) throw new NotFoundException('Solicitud no encontrada');
    const debt = row.debtId ? await getDebt(tx, orgId, row.debtId, true) : null;
    const pair = isPair(row.type) ? await this.transactions.findPair(tx, row, { deletedAt: null }) : null;
    if (isPair(row.type) && !pair) throw new ConflictException('Falta una parte de la transferencia');
    const headId = pair?.out.id ?? id;
    const legIds = pair ? [pair.out.id, pair.inc.id] : [id];
    await tx.$queryRaw`SELECT id FROM transactions WHERE "orgId" = ${orgId} AND id IN (${Prisma.join(legIds)}) ORDER BY id FOR UPDATE`;

    // Volver a leer tras la espera. Otro cliente pudo retirar, revisar o modificar esta entrada.
    const head = await tx.transaction.findFirst({ where: { id: headId, orgId, deletedAt: null }, include: ENTRY_INCLUDE });
    if (!head || head.debtId !== row.debtId) throw new ConflictException('La solicitud ha cambiado');
    if (!canApprove(member.role) && head.createdBy !== actor.userId) throw new ForbiddenException('No puedes acceder a esta solicitud');
    const inc = head.linkedTransaction;
    if (pair ? (!inc || inc.id !== pair.inc.id || inc.orgId !== orgId || inc.deletedAt || inc.type !== head.type ||
        inc.status !== head.status || inc.createdBy !== head.createdBy || inc.aiAssisted !== head.aiAssisted ||
        inc.manualPending !== head.manualPending || inc.version !== head.version ||
        inc.linkedTransactionId || inc.debtId || head.debtId || inc.id === head.id) : !!inc) {
      throw new ConflictException('Transferencia inconsistente');
    }
    if ((head.aiAssisted || head.manualPending || version !== undefined) && version !== head.version) {
      throw new ConflictException('Versión desactualizada. Vuelve a revisar los datos antes de continuar.');
    }
    if (actor.chatId !== undefined || actor.threadId !== undefined) {
      if (actor.telegramId === undefined || actor.chatId === undefined || actor.threadId === undefined ||
        !actor.consentScope || !head.aiAssisted || head.source !== 'telegram') throw new ForbiddenException();
      const [route] = await tx.$queryRaw<{ id: string }[]>`
        SELECT d.id FROM assistant_drafts d
        JOIN assistant_batches b ON b.id = d."batchId"
        JOIN assistant_routes r ON r."orgId" = b."orgId" AND r."chatId" = b."chatId" AND r."threadId" = b."threadId"
        JOIN assistant_settings s ON s."orgId" = b."orgId" AND s.enabled
        JOIN assistant_preferences p ON p."orgId" = b."orgId" AND p."userId" = ${actor.userId}
        WHERE d."entryId" = ${head.id} AND d.id = ${head.aiOperationId}
          AND b."orgId" = ${orgId} AND b."chatId" = ${actor.chatId} AND b."threadId" = ${actor.threadId}
          AND ${authorizedTelegramRoute(actor.telegramId)}
          AND (r."chatId" < 0 OR b."userId" = p."userId")
          AND p."consentAt" IS NOT NULL AND p."consentScope" = ${actor.consentScope}
          AND (cardinality(s."allowedUsers") = 0 OR p."userId" = ANY(s."allowedUsers"))
        FOR SHARE OF d, b, r, s, p`;
      if (!route) throw new ForbiddenException('La solicitud no está autorizada en este grupo o tema');
    }
    return { head, debt, kind: kindOf(head, debt), legIds, member };
  }

  private assertReviewer(entry: Entry) {
    if (!canApprove(entry.member.role)) throw new ForbiddenException('Se requiere propietario o administrador');
    if (entry.head.status !== 'PENDING') throw new ConflictException('La solicitud ya fue revisada');
  }

  private assertAuthorCanChange(entry: Entry, actor: Actor) {
    if (entry.head.createdBy !== actor.userId) throw new ForbiddenException('Solo el autor puede modificar esta solicitud');
    if (entry.head.status === 'APPROVED') throw new ConflictException('La solicitud ya está aprobada');
  }

  private async prepareReview(tx: Prisma.TransactionClient, entry: Entry, edits?: UpdateTransactionDto) {
    const { head, debt } = entry;
    await assertOpenPeriod(tx, head.orgId, [head.date]);
    if (hasEdits(edits)) await this.transactions.applyEdits(tx, head.orgId, head, edits!);
    const current = hasEdits(edits)
      ? await tx.transaction.findUniqueOrThrow({ where: { id: head.id }, include: ENTRY_INCLUDE }) : head;
    const inc = current.linkedTransaction;
    await assertOpenPeriod(tx, head.orgId, [current.date, inc?.date]);
    await assertOrgRefs(tx, head.orgId, {
      accountIds: [current.accountId, inc?.accountId], categoryId: current.categoryId,
      projectId: current.projectId, tagIds: current.tags.map((t) => t.tagId),
    });
    await assertCategoryFits(tx, head.orgId, current.categoryId, current.type);
    if (inc) {
      this.transactions.assertPairCurrencies(current.type, current.account, inc.account);
      if (inc.accountId === current.accountId || inc.date.getTime() !== current.date.getTime() ||
        (current.type === 'TRANSFER' && inc.amount !== current.amount)) {
        throw new BadRequestException('Revisa los importes, cuentas y fecha del par');
      }
    }
    if (debt) {
      if (current.account.currency !== debt.currency) throw new BadRequestException('La moneda no coincide con la deuda');
      if (entry.kind === 'DEBT_PAYMENT') await assertDebtCapacity(tx, debt, current.amount, current.type, current.id);
      else if (debt.approvalStatus !== head.status || debt.aiAssisted !== head.aiAssisted) {
        throw new ConflictException('Estado de deuda incompatible con su movimiento inicial');
      }
    }
    return current;
  }

  private async notifyAuthor(
    tx: Prisma.TransactionClient,
    orgId: string,
    actor: Actor,
    t: Pick<Head, 'id' | 'createdBy'>,
    type: string,
    title: string,
    message: string,
  ) {
    if (t.createdBy === actor.userId) return;
    await tx.notification.create({
      data: { title, message, type, userId: t.createdBy, orgId, metadata: { transactionId: t.id } },
    });
  }

  /** Aviso al grupo: aprobado, que se corrigio y el saldo que queda (ahora si cuenta). */
  private async announceApproved(orgId: string, actor: Actor, kind: EntryKind, before: ReturnType<typeof snapshot>, after: Head, edited: boolean) {
    try {
      const names = await this.userNames([actor.userId, after.createdBy]);
      const fmt = (n: number) => (n / 100).toFixed(2);
      const changes: string[] = [];
      if (edited) {
        const accountNames = await this.prisma.account.findMany({
          where: { id: { in: [before.accountId, after.accountId] } },
          select: { id: true, name: true },
        });
        const acc = (id: string) => accountNames.find((a) => a.id === id)?.name ?? '?';
        if (before.amount !== after.amount) changes.push(`Monto: ${fmt(before.amount)} → ${fmt(after.amount)} ${after.account.currency}`);
        if (before.accountId !== after.accountId) changes.push(`Cuenta: ${acc(before.accountId)} → ${after.account.name}`);
        if (before.description !== after.description) changes.push(`Descripción: ${before.description} → ${after.description}`);
        if (before.categoryId !== after.categoryId) changes.push(`Categoría: → ${after.category?.name ?? 'sin categoría'}`);
        if (+new Date(before.date) !== +after.date) changes.push('Fecha corregida');
        if ('toAmount' in before && after.linkedTransaction && before.toAmount !== after.linkedTransaction.amount) {
          changes.push(`Recibe: ${fmt(before.toAmount!)} → ${fmt(after.linkedTransaction.amount)} ${after.linkedTransaction.account.currency}`);
        }
      }
      const balance = await computeAccountBalance(this.prisma, after.accountId, orgId);
      const fixes = changes.length ? `\n✏️ Correcciones:\n${changes.map((c) => `   • ${c}`).join('\n')}` : '';
      this.telegram.notify(orgId, `✅ *Aprobado* por ${names.get(actor.userId) ?? '?'}\n━━━━━━━━━━━━━━━━━━\n🔖 ${KIND_LABEL[kind]}: ${after.description}\n💰 Monto          : ${fmt(after.amount)} ${after.account.currency}\n🏦 Cuenta        : ${after.account.name}\n👤 Lo anotó      : ${names.get(after.createdBy) ?? '?'}${fixes}\n💵 Saldo           : ${fmt(balance)} ${after.account.currency}\n━━━━━━━━━━━━━━━━━━`);
    } catch {
      // El aviso es opcional: la aprobacion ya esta hecha.
    }
  }

  private async userNames(ids: (string | null)[], db: Prisma.TransactionClient = this.prisma) {
    const unique = [...new Set(ids.filter((x): x is string => !!x))];
    const users = unique.length ? await db.user.findMany({ where: { id: { in: unique } }, select: { id: true, name: true } }) : [];
    return new Map(users.map((u) => [u.id, u.name]));
  }

  private toItem(h: Head, names: Map<string, string>, actor: Actor, another: boolean, authorUnavailable = false) {
    const debt = h.debt;
    return {
      id: h.id,
      kind: kindOf(h, debt),
      status: h.status,
      aiAssisted: h.aiAssisted,
      version: h.version,
      correctionRequested: h.correctionRequested,
      calendarDate: dayKey(h.date),
      manualPending: h.manualPending,
      canDismiss: h.manualPending && h.status === 'PENDING' && authorUnavailable &&
        canApprove(actor.role) && h.createdBy !== actor.userId,
      canApprove: h.status === 'PENDING' && canApprove(actor.role) &&
        (!h.manualPending || h.createdBy === actor.userId) && !(h.aiAssisted && h.createdBy === actor.userId && another),
      date: h.date,
      description: h.description,
      notes: h.notes,
      source: h.source,
      author: { id: h.createdBy, name: names.get(h.createdBy) ?? null },
      submittedAt: h.submittedAt ?? h.createdAt,
      reviewer: h.reviewedBy ? { id: h.reviewedBy, name: names.get(h.reviewedBy) ?? null } : null,
      reviewedAt: h.reviewedAt,
      rejectionReason: h.rejectionReason,
      originalSnapshot: h.originalSnapshot,
      from: { accountId: h.accountId, accountName: h.account.name, currency: h.account.currency, amount: h.amount },
      to: h.linkedTransaction
        ? {
            accountId: h.linkedTransaction.accountId,
            accountName: h.linkedTransaction.account.name,
            currency: h.linkedTransaction.account.currency,
            amount: h.linkedTransaction.amount,
          }
        : null,
      category: h.category ? { id: h.category.id, name: h.category.name, icon: h.category.icon, color: h.category.color } : null,
      debt: reviewDebt(debt),
    };
  }
}
