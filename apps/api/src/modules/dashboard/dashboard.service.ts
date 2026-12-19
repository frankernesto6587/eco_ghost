import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { resolveRange, dayKey, dayLabels, toDayLabel } from '../../common/date-range.util';
import { computeAccountBalances } from '../../common/account-balance.util';
import { Role, TransactionStatus } from '@prisma/client';
import { Actor, COUNTED, ENTRY_HEAD, canApprove, flowWhere, visibleWhere } from '../../common/tx-filters';
import { correctionCounts } from '../approvals/corrections';
import { ValuationService } from '../valuation/valuation.service';

@Injectable()
export class DashboardService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly valuation: ValuationService,
  ) {}

  /**
   * El mismo resumen en la moneda de estadisticas (USD por defecto), como la
   * NIC 21: los gastos en MN a la tasa de mercado de su dia y, aparte, la
   * diferencia de cambio contra lo que costaron por FIFO (por cambio y por
   * retener). El neto incluye esa diferencia, asi que cuadra con el coste real.
   * null si la organizacion no lo tiene activo.
   */
  private async report(orgId: string, from: Date, to: Date) {
    const cfg = await this.valuation.ensureFresh(orgId);
    if (!cfg.valuationEnabled) return null;
    const inRange = { orgId, date: { gte: from, lt: to } };
    const [flows, fx, incomplete, estimates, patrimony] = await Promise.all([
      this.prisma.transaction.groupBy({ by: ['type'], where: flowWhere(inRange), _sum: { marketAmount: true } }),
      this.prisma.transaction.aggregate({
        where: { ...inRange, ...COUNTED, fxResult: { not: 0 } },
        _sum: { fxResult: true, fxExchange: true, fxHolding: true },
      }),
      this.prisma.transaction.count({ where: flowWhere({ ...inRange, marketAmount: null }) }),
      this.prisma.transaction.count({ where: flowWhere({ ...inRange, valuationStatus: 'ESTIMATE' }) }),
      this.valuation.patrimony(orgId),
    ]);
    const sum = (t: string) => flows.find((f) => f.type === t)?._sum.marketAmount ?? 0;
    const fxResult = fx._sum.fxResult ?? 0;
    return {
      currency: cfg.reportCurrency,
      monthIncome: sum('INCOME'),
      monthExpense: sum('EXPENSE'),
      fxResult,
      fxExchange: fx._sum.fxExchange ?? 0,
      fxHolding: fx._sum.fxHolding ?? 0,
      net: sum('INCOME') - sum('EXPENSE') + fxResult,
      /** Movimientos del rango sin valorar (falta una tasa): los totales no los incluyen */
      incomplete,
      estimates,
      patrimony: patrimony.totals,
    };
  }

  async getOverview(
    orgId: string, actor: Actor, from?: string, to?: string, view: 'entries' | 'legs' = 'legs', includeCorrections = false,
  ) {
    const now = new Date();
    // Fronteras del rango en APP_TZ. `rangeEnd` es EXCLUSIVO: se compara con `lt`.
    const range = resolveRange(toDayLabel(from), toDayLabel(to));
    const startOfMonth = range.from;
    const rangeEnd = range.to;

    // Get all active accounts
    const accounts = await this.prisma.account.findMany({
      where: { orgId, isActive: true },
      select: { id: true, name: true, currency: true },
      orderBy: { name: 'asc' },
    });

    const accountIds = accounts.map((a) => a.id);

    // Build currency map for accounts
    const currencyMap = new Map(accounts.map((a) => [a.id, a.currency]));

    // Month income grouped by currency.
    // `debtId: null`: prestar no es gastar ni cobrar una deuda es ingresar. Los
    // movimientos de deuda SI cuentan para los saldos y la curva diaria de mas
    // abajo, que es donde el dinero se mueve de verdad.
    const monthTransactions = await this.prisma.transaction.findMany({
      where: flowWhere({ orgId, date: { gte: startOfMonth, lt: rangeEnd } }),
      include: { account: { select: { currency: true } } },
    });

    const monthIncome: Record<string, number> = {};
    const monthExpense: Record<string, number> = {};

    for (const tx of monthTransactions) {
      const currency = tx.account.currency;
      if (tx.type === 'INCOME') {
        monthIncome[currency] = (monthIncome[currency] ?? 0) + tx.amount;
      } else {
        monthExpense[currency] = (monthExpense[currency] ?? 0) + tx.amount;
      }
    }

    // Pending debts grouped by currency
    const pendingDebts = await this.prisma.debt.findMany({
      where: {
        orgId,
        deletedAt: null,
        approvalStatus: TransactionStatus.APPROVED,
        status: { in: ['PENDING', 'PARTIAL'] },
      },
    });

    const pendingDebtsReceivable: Record<string, number> = {};
    const pendingDebtsPayable: Record<string, number> = {};

    for (const debt of pendingDebts) {
      const currency = debt.currency;
      const remaining = debt.totalAmount - debt.paidAmount;
      if (debt.type === 'RECEIVABLE') {
        pendingDebtsReceivable[currency] = (pendingDebtsReceivable[currency] ?? 0) + remaining;
      } else {
        pendingDebtsPayable[currency] = (pendingDebtsPayable[currency] ?? 0) + remaining;
      }
    }

    const computeBalanceMap = (extraWhere = {}) =>
      computeAccountBalances(this.prisma, orgId, { accountIds, extraWhere });

    // Current account balances
    const accountBalanceMap = await computeBalanceMap();

    // Balance 30 days ago
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const balanceMap30d = await computeBalanceMap({ date: { lte: thirtyDaysAgo } });

    const balance30dAgo: Record<string, number> = {};
    for (const [accId, bal] of balanceMap30d) {
      const currency = currencyMap.get(accId) ?? 'USD';
      balance30dAgo[currency] = (balance30dAgo[currency] ?? 0) + bal;
    }

    const accountBalances = accounts
      .map((a) => ({
        id: a.id,
        name: a.name,
        currency: a.currency,
        balance: accountBalanceMap.get(a.id) ?? 0,
      }))
      .filter((a) => view === 'entries' || a.balance !== 0);

    // Total balance by currency (derived from correct per-account balances)
    const totalBalance: Record<string, number> = {};
    for (const [accId, bal] of accountBalanceMap) {
      const currency = currencyMap.get(accId) ?? 'USD';
      totalBalance[currency] = (totalBalance[currency] ?? 0) + bal;
    }

    // Range balance: net of transactions within the selected range
    const rangeBalance: Record<string, number> = {};
    for (const cur of Object.keys({ ...monthIncome, ...monthExpense })) {
      rangeBalance[cur] = (monthIncome[cur] ?? 0) - (monthExpense[cur] ?? 0);
    }

    // Active projects count
    const activeProjects = await this.prisma.project.count({
      where: { orgId, status: 'ACTIVE' },
    });

    // Recent transactions (last 10)
    const recentTransactions = await this.prisma.transaction.findMany({
      // Lo pendiente que el usuario puede ver sale tambien, marcado por su estado.
      where: { orgId, deletedAt: null, AND: [visibleWhere(actor)], ...(view === 'entries' && ENTRY_HEAD) },
      orderBy: { createdAt: 'desc' },
      take: 10,
      include: {
        category: true,
        account: true,
        ...(view === 'entries' && {
          linkedTransaction: {
            select: { id: true, version: true, amount: true, accountId: true, account: { select: { id: true, name: true, currency: true } } },
          },
        }),
      },
    });

    // Daily balance trend per currency for the selected range
    // 1. Starting balance per currency (all tx before range start)
    const startBalanceMap = await computeBalanceMap({ date: { lt: startOfMonth } });

    const startBalanceByCur: Record<string, number> = {};
    for (const [accId, bal] of startBalanceMap) {
      const cur = currencyMap.get(accId) ?? 'USD';
      startBalanceByCur[cur] = (startBalanceByCur[cur] ?? 0) + bal;
    }

    // 2. All transactions in the range to compute daily deltas
    const rangeTxs = await this.prisma.transaction.findMany({
      where: {
        orgId,
        accountId: { in: accountIds },
        deletedAt: null,
        status: TransactionStatus.APPROVED,
        date: { gte: startOfMonth, lt: rangeEnd },
      },
      select: { date: true, amount: true, type: true, accountId: true, linkedTransactionId: true },
      orderBy: { date: 'asc' },
    });

    // Build daily deltas per currency
    const dailyDeltas = new Map<string, Map<string, number>>(); // date -> currency -> delta
    for (const tx of rangeTxs) {
      const key = dayKey(tx.date);
      const cur = currencyMap.get(tx.accountId) ?? 'USD';
      if (!dailyDeltas.has(key)) dailyDeltas.set(key, new Map());
      const dayMap = dailyDeltas.get(key)!;

      let sign: number;
      if (tx.type === 'INCOME') sign = 1;
      else if (tx.type === 'EXPENSE') sign = -1;
      else if (tx.linkedTransactionId) sign = -1; // outgoing transfer
      else sign = 1; // incoming transfer

      dayMap.set(cur, (dayMap.get(cur) ?? 0) + sign * tx.amount);
    }

    // 3. Build daily balance array
    const allCurrencies = new Set<string>([
      ...Object.keys(startBalanceByCur),
      ...Object.keys(totalBalance),
    ]);

    const dailyBalance: { date: string; balances: Record<string, number> }[] = [];
    const running: Record<string, number> = {};
    for (const cur of allCurrencies) {
      running[cur] = startBalanceByCur[cur] ?? 0;
    }

    // Un item por dia del rango, recorriendo etiquetas de calendario en APP_TZ.
    // Avanzar el cursor en UTC repetiria el dia del cambio de horario y dejaria
    // fuera el ultimo del rango.
    for (const key of dayLabels(range.from, range.days)) {
      const dayMap = dailyDeltas.get(key);
      if (dayMap) {
        for (const [cur, delta] of dayMap) {
          running[cur] = (running[cur] ?? 0) + delta;
        }
      }
      dailyBalance.push({ date: key, balances: { ...running } });
    }

    // Aprobaciones: cuantas esperan revision (para quien aprueba) y como van
    // las propias (para quien anota).
    const entries = (status: TransactionStatus, extra = {}) =>
      this.prisma.transaction.count({ where: { orgId, deletedAt: null, status, ...ENTRY_HEAD, ...extra } });
    const [toReview, minePending, mineRejected, edits] = await Promise.all([
      canApprove(actor.role) ? entries(TransactionStatus.PENDING) : 0,
      actor.role === Role.VIEWER ? 0 : entries(TransactionStatus.PENDING, { createdBy: actor.userId }),
      actor.role === Role.VIEWER ? 0 : entries(TransactionStatus.REJECTED, { createdBy: actor.userId }),
      includeCorrections ? correctionCounts(this.prisma, orgId, actor) : { total: 0, mine: 0 },
    ]);

    return {
      report: await this.report(orgId, startOfMonth, rangeEnd),
      pending: { toReview: toReview + edits.total, mine: { pending: minePending + edits.mine, rejected: mineRejected } },
      totalBalance,
      rangeBalance,
      balance30dAgo,
      accountBalances,
      monthIncome,
      monthExpense,
      pendingDebtsReceivable,
      pendingDebtsPayable,
      activeProjects,
      recentTransactions: view === 'entries'
        ? recentTransactions.map(t => ({ ...t, calendarDate: dayKey(t.date) }))
        : recentTransactions,
      dailyBalance,
    };
  }
}
