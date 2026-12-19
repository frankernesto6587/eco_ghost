import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, TransactionStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { canAnnounceDebt, TelegramNotificationsService } from '../telegram/telegram-notifications.service';
import { CreateDebtDto, UpdateDebtDto, AddPaymentDto, DebtQueryDto } from './dto';
import { computeAccountBalance } from '../../common/account-balance.util';
import { parseEntryDate } from '../../common/date-range.util';
import { assertOrgRefs } from '../../common/org-refs.util';
import { assertDebtCapacity, debtInitialType, debtPaymentType, getDebt, recomputeDebt } from '../../common/debt-balance.util';
import { Actor, canApprove, visibleWhere } from '../../common/tx-filters';
import { TelegramOrigin, assertFinancialDto, decideStatusFor, originFields, recordSubmission, statusFields } from '../../common/approval-policy';
import { assertOpenPeriod, lockLedger } from '../../common/period-lock.util';

/** Nombre de la categoria de los movimientos de deudas. */
const LOAN_CATEGORY = 'Prestamos';

@Injectable()
export class DebtsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly telegram: TelegramNotificationsService,
  ) {}

  /**
   * Categoria a la que se cuelgan los movimientos que genera este modulo.
   *
   * Sin ella, cada deuda y cada pago nacian con `categoryId` null y el aviso de
   * "% sin categorizar" de Analisis los contaba como descuido del usuario,
   * cuando no hay forma de categorizarlos desde la UI: los crea el backend.
   *
   * Se resuelve dentro de la transaccion en curso para no dejar la categoria
   * creada si el resto falla.
   */
  private async loanCategoryId(tx: Prisma.TransactionClient, orgId: string, aiAssisted: boolean): Promise<string> {
    if (aiAssisted) {
      // Una propuesta nunca crea ni elige por azar una categoría inexistente o ambigua.
      const choices = await tx.category.findMany({
        where: { orgId, name: { in: [LOAN_CATEGORY, 'Préstamos'], mode: 'insensitive' }, kind: 'BOTH' },
        select: { id: true }, take: 2,
      });
      if (choices.length !== 1) throw new BadRequestException('Configura una categoría única Préstamos para gastos e ingresos');
      return choices[0].id;
    }
    const existing = await tx.category.findFirst({
      where: { orgId, name: LOAN_CATEGORY },
      select: { id: true },
    });
    if (existing) return existing.id;

    const created = await tx.category.create({
      // Prestar y pedir prestado: la usan gastos e ingresos.
      data: { name: LOAN_CATEGORY, icon: 'transaction', kind: 'BOTH', orgId },
      select: { id: true },
    });
    return created.id;
  }

  private async prepareDebt(db: Prisma.TransactionClient, orgId: string, dto: CreateDebtDto, aiAssisted: boolean) {
    assertFinancialDto(CreateDebtDto, dto);
    const accounts = await assertOrgRefs(db, orgId, { accountIds: [dto.accountId] });
    const date = dto.date ? parseEntryDate(dto.date) : new Date();
    await assertOpenPeriod(db, orgId, [date]);
    return { date, account: accounts.get(dto.accountId)!, categoryId: await this.loanCategoryId(db, orgId, aiAssisted) };
  }

  async validateDraft(orgId: string, dto: CreateDebtDto): Promise<void> {
    await this.prepareDebt(this.prisma, orgId, dto, true);
  }

  async create(orgId: string, userId: string, dto: CreateDebtDto, origin?: TelegramOrigin) {
    const { debt, initial, status, account } = await this.prisma.$transaction(async (tx) => {
      await lockLedger(tx, orgId);
      const aiAssisted = origin?.aiOperationId !== undefined;
      const { account, date, categoryId } = await this.prepareDebt(tx, orgId, dto, aiAssisted);
      const { currency } = account;
      const status = await decideStatusFor(tx, orgId, userId, [{ currency, amount: dto.totalAmount }], origin);

      const debt = await tx.debt.create({
        data: {
          approvalStatus: status,
          aiAssisted,
          personName: dto.personName,
          description: dto.description,
          totalAmount: dto.totalAmount,
          type: dto.type,
          currency,
          dueDate: dto.dueDate ? parseEntryDate(dto.dueDate) : null,
          createdBy: userId,
          orgId,
        },
      });

      // Create initial transaction linked to the debt.
      // RECEIVABLE = we lent money, so money goes OUT (EXPENSE).
      // PAYABLE = we borrowed money, so money comes IN (INCOME).
      const initial = await tx.transaction.create({
        include: { account: true },
        data: {
          ...statusFields(status, userId),
          ...originFields(origin),
          date,
          description: `Debt: ${dto.description}`,
          amount: dto.totalAmount,
          type: debtInitialType(dto.type),
          accountId: dto.accountId,
          categoryId,
          debtId: debt.id,
          orgId,
          createdBy: userId,
        },
      });

      await recordSubmission(tx, initial);
      return { debt: { ...debt, entryId: initial.id }, initial, status, account };
    });

    if (origin) return debt;
    // Avisos despues de confirmar: dentro de la transaccion podian salir aunque luego fallara.
    if (status !== TransactionStatus.APPROVED) {
      this.telegram.notifyPending(orgId, userId, initial);
      return debt;
    }
    const balance = await computeAccountBalance(this.prisma, dto.accountId, orgId);
    const fmt = (n: number) => (n / 100).toFixed(2);
    const cur = debt.currency;
    this.telegram.notify(orgId, `📋 *Nueva deuda*\n━━━━━━━━━━━━━━━━━━\n👤 Persona       : ${debt.personName}\n📋 Descripcion : ${dto.description}\n💰 Monto          : ${fmt(dto.totalAmount)} ${cur}\n🔖 Tipo              : ${dto.type === 'RECEIVABLE' ? 'Por cobrar' : 'Por pagar'}\n🏦 Cuenta        : ${account.name}\n💵 Saldo           : ${fmt(balance)} ${cur}\n━━━━━━━━━━━━━━━━━━`);
    return debt;
  }

  /** Deudas que ve alguien: pendientes y rechazadas solo las de su autor y quien aprueba. */
  private visibleDebts(actor: Actor): Prisma.DebtWhereInput {
    if (canApprove(actor.role)) return { approvalStatus: { in: [TransactionStatus.APPROVED, TransactionStatus.PENDING] } };
    if (actor.role === 'VIEWER') return { approvalStatus: TransactionStatus.APPROVED };
    return {
      OR: [
        { approvalStatus: TransactionStatus.APPROVED },
        { approvalStatus: TransactionStatus.PENDING, createdBy: actor.userId },
      ],
    };
  }

  async findAll(orgId: string, query: DebtQueryDto, actor: Actor) {
    const where: Prisma.DebtWhereInput = { orgId, deletedAt: null, AND: [this.visibleDebts(actor)] };

    if (query.status) where.status = query.status;
    if (query.type) where.type = query.type;

    return this.prisma.debt.findMany({
      where,
      orderBy: { createdAt: 'desc' },
    });
  }

  async findOne(orgId: string, id: string, actor: Actor) {
    const debt = await this.prisma.debt.findFirst({
      where: { id, orgId, deletedAt: null, AND: [this.visibleDebts(actor)] },
      include: {
        transactions: {
          // Los pagos que esperan aprobacion se ven (marcados), pero no cuentan.
          where: { orgId, deletedAt: null, AND: [visibleWhere(actor)] },
          orderBy: { createdAt: 'desc' },
          include: { account: true },
        },
      },
    });

    if (!debt) {
      throw new NotFoundException(`Debt with id ${id} not found`);
    }

    return debt;
  }

  async update(orgId: string, id: string, dto: UpdateDebtDto) {
    return this.prisma.$transaction(async (tx) => {
      await lockLedger(tx, orgId);
      const debt = await getDebt(tx, orgId, id, true);
      if (debt.aiAssisted && debt.approvalStatus !== 'APPROVED') {
        throw new ConflictException('Corrige la solicitud en Aprobaciones');
      }
      return tx.debt.update({
        where: { id },
        data: {
          ...(dto.personName !== undefined && { personName: dto.personName }),
          ...(dto.description !== undefined && { description: dto.description }),
          ...(dto.dueDate !== undefined && { dueDate: parseEntryDate(dto.dueDate) }),
        },
      });
    });
  }

  /**
   * Borrado suave de la deuda y de sus movimientos a la vez.
   *
   * Antes se borraba la deuda de verdad y sus movimientos se quedaban con
   * `debtId` a null: el prestamo y los pagos pasaban a contar como gasto e
   * ingreso normales en el panel, Analisis y presupuestos.
   */
  async remove(orgId: string, id: string) {
    const debt = await this.prisma.$transaction(async (tx) => {
      await lockLedger(tx, orgId);
      await getDebt(tx, orgId, id, true);
      const where = { orgId, debtId: id, deletedAt: null };
      const entries = await tx.transaction.findMany({
        where, select: { date: true, status: true, aiAssisted: true, id: true },
      });
      if (entries.some((e) => e.aiAssisted && e.status !== 'APPROVED')) {
        throw new ConflictException('Retira antes las solicitudes de IA que siguen en Aprobaciones');
      }
      await assertOpenPeriod(tx, orgId, entries.map((e) => e.date));
      const now = new Date();
      await tx.transaction.updateMany({
        where, data: { deletedAt: now, deleteReason: 'Deuda eliminada', version: { increment: 1 } },
      });
      const changes = entries.filter((e) => e.aiAssisted).map((e) => ({ orgId, entryId: e.id }));
      if (changes.length) await tx.telegramOutbox.createMany({ data: changes });
      return tx.debt.update({ where: { id }, data: { deletedAt: now } });
    });

    if (!await canAnnounceDebt(this.prisma, orgId, debt)) return debt;
    this.telegram.notify(orgId, `🗑 *Deuda eliminada*\n━━━━━━━━━━━━━━━━━━\n👤 Persona       : ${debt.personName}\n📋 Descripcion : ${debt.description}\n━━━━━━━━━━━━━━━━━━`);

    return debt;
  }

  private async preparePayment(
    db: Prisma.TransactionClient, orgId: string, debtId: string, dto: AddPaymentDto, aiAssisted: boolean, lock: boolean,
  ) {
    assertFinancialDto(AddPaymentDto, dto);
    const debt = await getDebt(db, orgId, debtId, lock);
    await assertDebtCapacity(db, debt, dto.amount, debtPaymentType(debt.type));
    const accounts = await assertOrgRefs(db, orgId, { accountIds: [dto.accountId] });
    const account = accounts.get(dto.accountId)!;
    if (account.currency !== debt.currency) {
      throw new BadRequestException(`This debt is in ${debt.currency}; pay it from an account in ${debt.currency}`);
    }

    const date = parseEntryDate(dto.date);
    await assertOpenPeriod(db, orgId, [date]);
    return { debt, account, date, categoryId: await this.loanCategoryId(db, orgId, aiAssisted) };
  }

  async validatePaymentDraft(orgId: string, debtId: string, dto: AddPaymentDto): Promise<void> {
    await this.preparePayment(this.prisma, orgId, debtId, dto, true, false);
  }

  async addPayment(
    orgId: string,
    userId: string,
    debtId: string,
    dto: AddPaymentDto,
    origin?: TelegramOrigin,
  ) {
    const { transaction, status, account, debt } = await this.prisma.$transaction(async (tx) => {
      await lockLedger(tx, orgId);
      const { debt, account, date, categoryId } = await this.preparePayment(tx, orgId, debtId, dto, origin?.aiOperationId !== undefined, true);
      const status = await decideStatusFor(tx, orgId, userId, [{ currency: debt.currency, amount: dto.amount }], origin);

      // RECEIVABLE debts: payments are INCOME (money coming in).
      // PAYABLE debts: payments are EXPENSE (money going out).
      const transaction = await tx.transaction.create({
        include: { account: true },
        data: {
          ...statusFields(status, userId),
          ...originFields(origin),
          date,
          description: dto.description || `Payment for debt: ${debt.description}`,
          amount: dto.amount,
          type: debtPaymentType(debt.type),
          accountId: dto.accountId,
          categoryId,
          debtId,
          orgId,
          createdBy: userId,
        },
      });

      if (status === TransactionStatus.APPROVED) await recomputeDebt(tx, debtId);
      await recordSubmission(tx, transaction);
      return { transaction, status, account, debt };
    });

    if (origin || !await canAnnounceDebt(this.prisma, orgId, debt)) return transaction;
    if (status !== TransactionStatus.APPROVED) {
      this.telegram.notifyPending(orgId, userId, transaction);
      return transaction;
    }
    const { paidAmount: newPaidAmount, status: newStatus } = await this.prisma.debt.findUniqueOrThrow({ where: { id: debtId } });
    const balance = await computeAccountBalance(this.prisma, dto.accountId, orgId);
    const fmt = (n: number) => (n / 100).toFixed(2);
    const cur = debt.currency;
    const statusLabel = newStatus === 'PAID' ? '\n✅ Estado         : Pagada completa' : '';
    this.telegram.notify(orgId, `💰 *Pago registrado*\n━━━━━━━━━━━━━━━━━━\n👤 Persona       : ${debt.personName}\n📋 Descripcion : ${debt.description}\n💰 Monto          : ${fmt(dto.amount)} ${cur}\n📊 Pagado        : ${fmt(newPaidAmount)} / ${fmt(debt.totalAmount)} ${cur}${statusLabel}\n🏦 Cuenta        : ${account.name}\n💵 Saldo           : ${fmt(balance)} ${cur}\n━━━━━━━━━━━━━━━━━━`);
    return transaction;
  }

}
