import { ForbiddenException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { computeAccountBalances } from '../../../common/account-balance.util';
import { dayKey, resolveRange } from '../../../common/date-range.util';
import { debtInitialType } from '../../../common/debt-balance.util';
import { canApprove, COUNTED, ENTRY_HEAD, PENDING_LIVE, visibleWhere } from '../../../common/tx-filters';
import { Access, Configuration, object } from '../configuration';
import { isKind, money } from '../operations';
import { Account, parseQuery, Query, selectAccount } from './intent';
import type { Reading } from '../read-catalog';
import { omittedExpenseScenarios } from './omissions';
import {
  Candidate, clean, compare, Confidence, Entry, explanations, Finding, findings, frequent, hypotheses,
  Hypothesis, internalTransfer, line, signed,
} from './evidence';

export interface InspectionMatch {
  id: string;
  date: string;
  description: string;
  amount: number;
  currency: string;
  confidence: Confidence;
  evidence: string[];
  status: 'PENDING' | 'APPROVED';
  summary: string;
}

const side = {
  select: {
    id: true, orgId: true, accountId: true, status: true, type: true, deletedAt: true,
    amount: true, date: true, account: { select: { currency: true } },
  },
};
const select = {
  id: true, orgId: true, createdBy: true, date: true, description: true, source: true, aiAssisted: true,
  status: true, deletedAt: true, amount: true, accountId: true, type: true,
  account: { select: { name: true, currency: true } },
  category: { select: { name: true, isAdjustment: true } },
  debt: { select: { type: true } }, linkedBy: side, linkedTransaction: side,
} satisfies Prisma.TransactionSelect;
type Row = Prisma.TransactionGetPayload<{ select: typeof select }>;
type DB = Prisma.TransactionClient;
const DAY = 86400000;
const MAX_ROWS = 600;
const MAX_RECENT = 200;

function entry(t: Row): Entry {
  const pair = t.type === 'TRANSFER' || t.type === 'EXCHANGE';
  const other = t.linkedTransaction ?? t.linkedBy;
  const direction = t.type === 'INCOME' || (pair && !t.linkedTransaction) ? 'entrada' : 'salida';
  let problem: string | undefined;
  if (pair) {
    if (!other || other.orgId !== t.orgId || other.status !== t.status || !!other.deletedAt !== !!t.deletedAt ||
        other.type !== t.type || +other.date !== +t.date || other.accountId === t.accountId) {
      problem = 'par incompleto o inconsistente, verifica ambas cuentas';
    } else if (t.type === 'TRANSFER' && (other.amount !== t.amount || other.account.currency !== t.account.currency)) {
      problem = 'transferencia con importes o monedas que no coinciden';
    } else if (t.type === 'EXCHANGE' && other.account.currency === t.account.currency) {
      problem = 'cambio entre cuentas de la misma moneda';
    }
  }
  return {
    id: t.id, operation: t.linkedBy?.id ?? t.id, accountId: t.accountId, account: t.account.name,
    date: dayKey(t.date), currency: t.account.currency, amount: t.amount, description: t.description,
    kind: t.debt ? t.type === debtInitialType(t.debt.type) ? 'DEBT_CREATE' : 'DEBT_PAYMENT' : t.type,
    author: t.createdBy, source: t.aiAssisted ? 'telegram_ia' : t.source ?? 'eco',
    category: t.category?.name, adjustment: !!t.category?.isAdjustment,
    signed: direction === 'entrada' ? t.amount : -t.amount, direction, problem,
    destination: other?.orgId === t.orgId ? other.accountId : undefined,
    otherCurrency: other?.orgId === t.orgId ? other.account.currency : undefined,
    pending: t.status === 'PENDING', deleted: !!t.deletedAt,
  };
}

function visible(a: Access, deleted = false): Prisma.TransactionWhereInput {
  const statuses: Prisma.TransactionWhereInput[] = [COUNTED, PENDING_LIVE];
  if (deleted && canApprove(a.role)) statuses.push({ deletedAt: { not: null }, status: 'APPROVED' });
  return { orgId: a.orgId, AND: [visibleWhere(a), { OR: statuses }] };
}

function evidence(f: Finding) {
  const pair = f.duplicateOf ? 'Posible duplicado' : 'Revisar';
  return pair + ' · confianza ' + f.confidence + '\n' + line(f.row) +
    (f.duplicateOf ? '\n' + line(f.duplicateOf) : '') + '\n' + f.evidence.join(', ') + '.';
}

function report(lines: string[], limited: boolean): Reading {
  const text = lines.join('\n');
  const cropped = text.length > 3450;
  return {status:limited || cropped ? 'PARTIAL' : 'RESOLVED', text:[
    cropped ? text.slice(0, 3449) + '…' : text,
    limited || cropped ? 'Revisión parcial por volumen. Acota la cuenta o el período.' : '',
    'Son indicios. Verifica los comprobantes. No se modificó ningún saldo.',
  ].filter(Boolean).join('\n')};
}

function auditDelta(snapshot: unknown, accountIds: ReadonlySet<string>) {
  if (!object(snapshot) || typeof snapshot.accountId !== 'string' ||
    typeof snapshot.amount !== 'number' || !Number.isSafeInteger(snapshot.amount)) return;
  let delta = accountIds.has(snapshot.accountId) ? snapshot.type === 'INCOME' ? snapshot.amount : -snapshot.amount : 0;
  if (typeof snapshot.toAccountId === 'string' && accountIds.has(snapshot.toAccountId)) {
    if (typeof snapshot.toAmount !== 'number' || !Number.isSafeInteger(snapshot.toAmount)) return;
    delta += snapshot.toAmount;
  }
  return delta;
}

const actions: Record<string, string> = {
  UPDATE: 'Editado', BULK_UPDATE: 'Editado en lote', DELETE: 'Eliminado', BULK_DELETE: 'Eliminado en lote',
  RESTORE: 'Restaurado', APPROVE: 'Aprobado', EDIT_PENDING: 'Solicitud corregida',
  APPROVE_CORRECTION: 'Corrección aprobada',
};

@Injectable()
export class InspectionService {
  constructor(private readonly config: Configuration) {}

  private async read<T>(a: Access, fn: (db: DB, fresh: Access) => Promise<T>) {
    const current = await this.config.recheck(a);
    if (current.role === 'VIEWER' || !current.consent) throw new ForbiddenException();
    const result = await this.config.db.$transaction((db) => fn(db, current), { isolationLevel: 'RepeatableRead' });
    await this.config.recheck(current);
    return result;
  }

  async matches(a: Access, accountId: string, amount: number, description: string, date: string, type: string): Promise<InspectionMatch[]> {
    if (!isKind(type) || !Number.isSafeInteger(amount) || amount <= 0 || !/^\d{4}-\d\d-\d\d$/.test(date)) return [];
    const when = new Date(date + 'T12:00:00Z');
    if (!Number.isFinite(+when) || !when.toISOString().startsWith(date)) return [];
    return this.read(a, async (db, current) => {
      const account = await db.account.findFirst({
        where: { id: accountId, orgId: current.orgId, isActive: true }, select: { currency: true },
      });
      if (!account) return [];
      const { from, to } = resolveRange(dayKey(new Date(+when - 93 * DAY)), dayKey(new Date(+when + 3 * DAY)));
      const rows = await db.transaction.findMany({
        where: {
          ...visible(current), ...ENTRY_HEAD, date: { gte: from, lt: to }, account: { currency: account.currency },
          amount: { gte: Math.ceil(amount * 0.95), lte: Math.min(2147483647, Math.floor(amount / 0.95)) },
        },
        orderBy: [{ date: 'desc' }, { id: 'desc' }], select, take: MAX_ROWS,
      });
      const history = rows.map(entry);
      const needle: Candidate = {
        kind: type, id: '', accountId, amount, description, date, author: current.userId, source: 'telegram_ia',
        currency: account.currency, direction: type === 'INCOME' ? 'entrada' : 'salida',
      };
      const recurring = frequent(needle, history);
      const ranked: Finding[] = [];
      for (const e of history) {
        const match = compare(type.startsWith('DEBT_') ? { ...needle, direction: e.direction } : needle, e, recurring);
        if (match) ranked.push(match);
      }
      return ranked.sort((x, y) => y.score - x.score).slice(0, 3).map(({ row, confidence, evidence }) => ({
        id: row.id, date: row.date, description: clean(row.description), amount: row.amount, currency: row.currency,
        confidence, evidence, status: row.pending ? 'PENDING' : 'APPROVED',
        summary: line(row) + ' · confianza ' + confidence + ' · ' + evidence.join(', '),
      }));
    });
  }

  async inspect(a: Access, text: string): Promise<string | null> {
    return (await this.answer(a,text))?.text ?? null;
  }

  async answer(a: Access, text: string): Promise<Reading | null> {
    const query = parseQuery(text, new Date());
    if (!query) return null;
    return this.read<Reading | null>(a, async (db, fresh) => {
      if (query.problem) return {text:query.problem, status:'CLARIFY'};
      if (query.mode === 'audit' && !canApprove(fresh.role)) return {
        text:'La auditoría requiere rol de propietario o administrador.', status:'DECLINED',
      };
      const accounts = await db.account.findMany({
        where: { orgId: fresh.orgId, isActive: true }, orderBy: { name: 'asc' },
        select: { id: true, name: true, currency: true, type: true },
      });
      const selection = selectAccount(text, accounts, query.mode === 'reconcile');
      if (selection.problem) return {text:selection.problem, status:'CLARIFY'};
      const selected = selection.group ?? (selection.account ? [selection.account] : []);
      return this.review(db, fresh, query, selected, selection.currency, false);
    });
  }

  async alerts(a: Access, since: Date): Promise<string | null> {
    const to = new Date();
    const from = new Date(Math.max(+since, +to - 30 * DAY));
    if (!Number.isFinite(+from) || from >= to) return null;
    const result = await this.read(a, (db, fresh) => this.review(db, fresh,
      { mode: 'all', from, to, datesSpecified: true }, [], undefined, true));
    return result?.text ?? null;
  }

  private async review(db: DB, a: Access, q: Query, accounts: Account[], currency: string | undefined, alerts: boolean): Promise<Reading | null> {
    const account = accounts[0];
    const accountIds = accounts.map((item) => item.id);
    const scope = new Set(accountIds);
    const group = scope.size > 1;
    const reconcile = q.mode === 'reconcile' && !!account;
    if (group && accounts.some((item) => item.currency !== currency))
      return {text:'Elige cuentas de una sola moneda.', status:'CLARIFY'};
    const audit = q.mode === 'audit';
    const counts = reconcile ? await Promise.all(accountIds.map((accountId) => db.cashCount.findFirst({
      where: { orgId: a.orgId, accountId, date: { lte: new Date(Math.min(Date.now(), +q.to - 1)) } },
      orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
      select: { countedTotal: true, systemBalance: true, date: true },
    }))) : [];
    // Los conteos individuales no constituyen un arqueo conjunto.
    const cashCount = group ? null : counts[0];
    const from = cashCount && !q.datesSpecified && cashCount.date < q.to
      ? new Date(Math.max(+cashCount.date, +q.to - 90 * DAY)) : q.from;
    const date = { gte: from, lt: q.to };
    const where: Prisma.TransactionWhereInput = {
      ...visible(a, reconcile || audit), ...(currency && { account: { currency } }),
      ...(account && { accountId: { in: accountIds } }),
    };
    const rows = await db.transaction.findMany({
      where: { ...where, ...(alerts ? { createdAt: date } : reconcile || audit ? { OR: [{ date }, { updatedAt: date }] } : { date }) },
      orderBy: [{ [alerts ? 'createdAt' : reconcile || audit ? 'updatedAt' : 'date']: 'desc' }, { id: 'desc' }],
      select, take: MAX_RECENT + 1,
    });
    const inScope = (e: Entry) => !group || !internalTransfer(e, scope);
    const sample = rows.slice(0, MAX_RECENT).map(entry);
    const internalProblem = group && sample.some((e) => e.problem && internalTransfer(e, scope));
    const recent = sample.filter(inScope);
    const prior = await db.transaction.findMany({
      where: { ...where, date: { gte: new Date(+from - 90 * DAY), lt: alerts ? q.to : from } },
      orderBy: [{ date: 'desc' }, { id: 'desc' }], select, take: MAX_ROWS + 1,
    });
    const history = [...new Map([...recent, ...prior.slice(0, MAX_ROWS).map(entry).filter(inScope)].map((e) => [e.id, e])).values()];
    const issues = findings(recent, history, q.mode === 'duplicates' || q.mode === 'missing' ? q.mode : 'all');
    let partial = rows.length > MAX_RECENT || prior.length > MAX_ROWS;
    const label = dayKey(from) + ' a ' + dayKey(new Date(+q.to - 1));
    if (!reconcile && !audit) {
      if (alerts && !issues.length) return null;
      const header = (alerts ? 'Alertas de Eco' : 'Revisión de movimientos') + ' · ' + label;
      return report([
        header, recent.length + ' movimientos visibles' + (account ? ' en ' + clean(account.name) : '') + '.',
        ...(issues.length ? issues.slice(0, 6).map(evidence) : ['Sin indicios suficientes en la muestra.']),
      ], partial || issues.length > 6);
    }

    const references = new Map(recent.flatMap((e) => [[e.id, e] as const, [e.operation, e] as const]));
    const logs = canApprove(a.role) && references.size ? await db.auditLog.findMany({
      where: { orgId: a.orgId, entity: 'Transaction', entityId: { in: [...references.keys()] },
        action: { in: Object.keys(actions) }, createdAt: date },
      orderBy: { createdAt: 'desc' }, take: 101,
      select: { action: true, changes: true, entityId: true, createdAt: true, userId: true },
    }) : [];
    partial ||= logs.length > 100;
    const edits: Hypothesis[] = [];
    const changes: string[] = [];
    for (const log of logs.slice(0, 100)) {
      const row = references.get(log.entityId)!;
      const who = log.userId === a.userId ? 'tú' : 'otro miembro';
      changes.push(dayKey(log.createdAt) + ' · ' + actions[log.action] + ' · ' + who + ' · ' + line(row));
      if (!['UPDATE', 'APPROVE_CORRECTION'].includes(log.action) ||
          !account || !object(log.changes) || row.deleted || row.pending) continue;
      const before = auditDelta(log.changes.before, scope);
      const after = auditDelta(log.changes.after, scope);
      if (before === undefined || after !== row.signed || before === after) continue;
      edits.push({ delta: before - after, operations: [row.operation], weight: 72,
        text: 'si era correcto el importe previo ' + signed(before) + ' de ' + line(row) });
    }
    if (audit) return report([
      'Auditoría · ' + label, ...(changes.length ? changes.slice(0, 10) : ['Sin cambios documentados en la muestra.']),
    ], partial || changes.length > 10);

    const previous = q.to < new Date();
    const balances = await computeAccountBalances(db, a.orgId, {
      accountIds, ...(previous && { extraWhere: { date: { lt: q.to } } }),
    });
    const registered = accountIds.reduce((sum, id) => sum + (balances.get(id) ?? 0), 0);
    if (!Number.isSafeInteger(registered))
      return {text:'El saldo conjunto excede la precisión admitida. Revisa las cuentas por separado.',status:'CLARIFY'};
    const fmt = (n: number) => money(n) + ' ' + account.currency;
    const lines = [
      'Conciliación · ' + accounts.map((item) => clean(item.name)).join(' + ') + ' · ' + account.currency,
      (previous ? 'Registrado hasta ' + dayKey(new Date(+q.to - 1)) : 'Saldo registrado actual') + ' · ' + fmt(registered),
    ];
    if (group) {
      for (const [i, item] of accounts.entries()) {
        const last = counts[i];
        const count = last ? 'último conteo ' + dayKey(last.date) + ' · ' + fmt(last.countedTotal) : 'sin conteo previo';
        lines.push(clean(item.name) + ' · ' + fmt(balances.get(item.id) ?? 0) + ' · ' + count);
      }
      lines.push(internalProblem
        ? 'Hay una transferencia interna inconsistente. Comprueba ambas piernas antes de interpretar la diferencia.'
        : 'Las transferencias internas se compensan. Los conteos históricos no se suman.');
    } else {
      lines.push(cashCount ? 'Último conteo · ' + dayKey(cashCount.date) + ' · físico ' + fmt(cashCount.countedTotal) +
        ' · registrado entonces ' + fmt(cashCount.systemBalance) + ' · diferencia ' + signed(cashCount.countedTotal - cashCount.systemBalance)
        : 'Sin conteo previo registrado.');
    }
    lines.push('Movimientos revisados · ' + label + ' · ' + recent.length);
    const difference = q.counted !== undefined ? q.counted - registered : q.gap;
    if (difference === undefined) lines.push('Indica el saldo físico contado ahora o cuánto falta o sobra. El último conteo es histórico.');
    else if (q.gap !== undefined && q.gap !== difference) {
      lines.push('La diferencia indicada no coincide con el efectivo contado. Revisa las dos cifras antes de conciliar.');
    } else {
      lines.push(q.counted === undefined ? 'Físico implícito según tu diferencia · ' + fmt(registered + difference)
        : 'Físico indicado · ' + fmt(q.counted));
      lines.push('Físico menos registrado · ' + signed(difference) + ' ' + account.currency);
      lines.push('Libro menos físico · ' + signed(-difference) + ' ' + account.currency);
      const candidates = hypotheses(recent, scope, issues, edits);
      lines.push(...omittedExpenseScenarios(registered, registered + difference, account.currency, candidates, q.omitted));
      if (difference === 0) lines.push('Los importes coinciden.');
      else {
        const other = Math.abs(difference) > 2147483647 ? [] : await db.transaction.findMany({
          where: { ...COUNTED, orgId: a.orgId, accountId: { notIn: accountIds }, account: { currency: account.currency },
            type: { in: ['INCOME', 'EXPENSE'] }, debtId: null, amount: Math.abs(difference), date },
          orderBy: { date: 'desc' }, select, take: 6,
        });
        candidates.push(...hypotheses(other.map(entry), scope, [], []));
        const matches = explanations(candidates, difference);
        if (matches.length) {
          lines.push('Hipótesis que coinciden en importe y signo. La coincidencia sola no prueba el error.');
          for (const result of matches) lines.push('• ' + result.parts.map((p) => signed(p.delta) + ' ' + p.text).join(' + '));
        } else lines.push('No encuentro evidencia que explique exactamente la diferencia.');
        lines.push(difference < 0
          ? 'Revisa salidas omitidas o entradas duplicadas. Un gasto duplicado reduciría el saldo registrado y no explica por sí solo este faltante.'
          : 'Revisa ingresos omitidos o gastos duplicados. Una entrada duplicada no explica por sí sola este sobrante.');
        const pending = recent.filter((r) => !r.deleted && r.pending);
        if (pending.length) lines.push('Pendientes sin contabilizar · ' + pending.length + ' · neto hipotético ' +
          signed(pending.reduce((sum, row) => sum + row.signed, 0)) + ' ' + account.currency);
      }
    }
    if (issues.length) lines.push('Otros indicios por verificar', ...issues.slice(0, 3).map(evidence));
    if (changes.length) lines.push('Cambios documentados', ...changes.slice(0, 3));
    if (!canApprove(a.role)) lines.push('Tu rol no incluye el historial de eliminaciones ni pendientes ajenos.');
    return report(lines, partial || changes.length > 3 || issues.length > 3);
  }
}
