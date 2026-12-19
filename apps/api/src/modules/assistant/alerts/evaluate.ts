import { Injectable } from '@nestjs/common';
import { computeAccountBalances } from '../../../common/account-balance.util';
import { currentMonth, dayKey, resolveRange } from '../../../common/date-range.util';
import { ENTRY_HEAD, PENDING_LIVE, flowWhere, pendingScope } from '../../../common/tx-filters';
import { PrismaService } from '../../../prisma/prisma.service';
import { BudgetsService } from '../../budgets/budgets.service';
import { Access, valid } from '../configuration';
import { InspectionService } from '../inspection/inspection.service';
import { money, normalize } from '../operations';
import { QueryService } from '../queries/query.service';
import { AlertDefinition } from './definition';

function only<T>(rows: T[], label: string) {
  valid(rows.length === 1, rows.length ? `Hay varias coincidencias de ${label}. Usa un nombre único.` : `No existe ${label} con esos datos.`);
  return rows[0];
}
const openDebt = {
  deletedAt: null, approvalStatus: 'APPROVED' as const, status: { in: ['PENDING' as const, 'PARTIAL' as const] },
};
export interface Match {
  message: string;
  // Dos comprobaciones consecutivas con la misma condición no generan dos alarmas.
  condition?: string;
}

@Injectable()
export class AlertEvaluator {
  constructor(
    private readonly db: PrismaService,
    private readonly budgets: BudgetsService,
    private readonly queries: QueryService,
    private readonly inspection: InspectionService,
  ) {}

  async resolve(a: Access, d: AlertDefinition) {
    const { orgId } = a;
    if (d.kind === 'spending' || d.kind === 'balance') {
      const accounts = await this.db.account.findMany({
        where: { orgId, isActive: true, currency: d.currency }, select: { id: true, name: true },
      });
      valid(accounts.length, 'No hay cuentas activas en esa moneda. Indica un código como MN o USD.');
      if (d.kind === 'balance' && d.target) {
        d.entityId = only(accounts.filter((x) => normalize(x.name) === d.target), 'cuenta').id;
      }
    }
    if ((d.kind === 'spending' || d.kind === 'budget') && d.target) {
      const categories = await this.db.category.findMany({
        where: { orgId, kind: { not: 'INCOME' }, isAdjustment: false }, select: { name: true, id: true, parentId: true },
      });
      const names = new Map(categories.map((c) => [c.id, normalize(c.name)]));
      d.entityId = only(categories.filter((c) => normalize(c.name) === d.target ||
        (c.parentId && names.get(c.parentId) + ' / ' + normalize(c.name) === d.target)), 'categoría de gasto').id;
    } else if (d.kind === 'collect') {
      const rows = await this.db.debt.findMany({
        where: { ...openDebt, orgId, type: 'RECEIVABLE' }, select: { id: true, personName: true },
      });
      d.entityId = only(rows.filter((r) => normalize(r.personName) === d.target), 'deuda por cobrar').id;
    } else if (d.kind === 'report') {
      const period = d.schedule.frequency === 'weekly' ? 'ultimos 7 dias' : d.schedule.frequency === 'monthly' ? 'mes pasado' : 'ayer';
      if (!/\b(hoy|ayer|dias?|semana|mes|ano|ultimos?|20\d\d)\b/.test(d.query!) && /gastos|ingresos|resumen|movimientos/.test(d.query!)) {
        d.query += ' ' + period;
      }
      valid(await this.queries.supports(a, d.query!), 'No reconozco el informe. Prueba con «Cada domingo envíame un resumen de gastos».');
    }
    return d;
  }

  async evaluate(a: Access, d: AlertDefinition, since: Date): Promise<Match | null> {
    const { orgId } = a;
    if (d.kind === 'report') {
      const result = await this.queries.ask(a, d.query!, { stateless: true });
      valid(result, 'Informe no disponible.');
      return { message: result };
    }
    if (d.kind === 'spending') {
      const month = resolveRange();
      const tx = await this.db.transaction.aggregate({
        where: flowWhere({
          orgId, type: 'EXPENSE', date: { gte: month.from, lt: month.to }, account: { currency: d.currency },
          ...(d.personal && { createdBy: a.userId }),
          ...(d.entityId && { OR: [{ categoryId: d.entityId }, { category: { parentId: d.entityId } }] }),
        }),
        _sum: { amount: true },
      });
      const total = tx._sum.amount ?? 0;
      if (total <= d.amount!) return null;
      const label = d.personal ? 'Tus gastos' : 'Gastos de la organización';
      return {
        condition: month.fromLabel,
        message: `${label}${d.target ? ' de ' + d.target : ''} este mes · ${money(total)} ${d.currency}\nTope · ${money(d.amount!)} ${d.currency}`,
      };
    }
    if (d.kind === 'balance') {
      const accounts = await this.db.account.findMany({
        where: { orgId, isActive: true, currency: d.currency, ...(d.entityId && { id: d.entityId }) },
        select: { id: true, name: true }, orderBy: { id: 'asc' },
      });
      if (!accounts.length) return null;
      const balances = await computeAccountBalances(this.db, orgId, { accountIds: accounts.map((r) => r.id) });
      const low = accounts.filter((r) => (balances.get(r.id) ?? 0) < d.amount!);
      if (!low.length) return null;
      return { condition: low.map((r) => r.id).join(','),
        message: low.map((r) => `${r.name} · ${money(balances.get(r.id) ?? 0)} ${d.currency}`).join('\n') };
    }
    if (d.kind === 'budget') {
      const currencies = await this.db.budget.findMany({
        where: { orgId, isActive: true }, distinct: ['currency', 'basis'], select: { currency: true, basis: true },
      });
      const rows: string[] = [];
      const ids: string[] = [];
      for (const { currency, basis } of currencies) {
        if (basis !== 'NATIVE' && basis !== 'REPORT') continue;
        const progress = await this.budgets.getProgress(orgId, { currency, basis });
        for (const item of progress.items.filter((v) => (!d.entityId || d.entityId === v.categoryId) && v.ratio >= d.percent! / 100)) {
          ids.push(item.budgetId);
          rows.push(`${item.categoryName} · ${money(item.spent)} de ${money(item.limit)} ${currency} (${Math.round(item.ratio * 100)} %)`);
        }
      }
      return rows.length ? { condition: currentMonth() + ids.sort().join(','), message: rows.join('\n') } : null;
    }
    if (d.kind === 'pending') {
      const scope = pendingScope(a);
      if (!scope) return null;
      const rows = await this.db.transaction.findMany({
        where: { orgId, ...scope, ...PENDING_LIVE, ...ENTRY_HEAD }, select: { id: true }, orderBy: { id: 'asc' },
      });
      return rows.length ? { condition: rows.map((r) => r.id).join(','), message: `${rows.length} solicitudes por revisar en Aprobaciones.` } : null;
    }
    if (d.kind === 'debt' || d.kind === 'collect') {
      const due = new Date();
      due.setUTCDate(due.getUTCDate() + 7);
      const rows = await this.db.debt.findMany({
        where: {
          ...openDebt, orgId, ...(d.kind === 'collect'
            ? { id: d.entityId, type: 'RECEIVABLE' }
            : { dueDate: { lt: resolveRange(dayKey(due), dayKey(due)).to } }),
        },
        select: { id: true, type: true, personName: true, totalAmount: true, paidAmount: true, currency: true, dueDate: true },
        orderBy: { id: 'asc' },
      });
      if (!rows.length) return null;
      return {
        condition: d.kind === 'collect' ? undefined : rows.map((r) => r.id + (r.dueDate && dayKey(r.dueDate) <= dayKey(new Date()) ? ':due' : '')).join(','),
        message: rows.map((r) => [
          r.type === 'RECEIVABLE' ? 'Por cobrar' : 'Por pagar',
          r.personName, money(r.totalAmount - r.paidAmount) + ' ' + r.currency, r.dueDate && dayKey(r.dueDate),
        ].filter(Boolean).join(' · ')).join('\n'),
      };
    }
    if (d.kind === 'cash') {
      const rows = await this.db.cashCount.findMany({
        where: { orgId, difference: { not: 0 }, createdAt: { gt: since } },
        select: { account: { select: { name: true, currency: true } }, difference: true },
        orderBy: { createdAt: 'desc' }, take: 30,
      });
      return rows.length ? { message: rows.map((r) => `${r.account.name} · ${money(r.difference)} ${r.account.currency}`).join('\n') } : null;
    }
    if (d.kind === 'anomaly') {
      const message = await this.inspection.alerts(a, since);
      return message ? { message } : null;
    }
    return null;
  }
}
