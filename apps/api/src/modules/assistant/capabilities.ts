import { HttpException, Injectable } from '@nestjs/common';
import { ApprovalKind, categoryFits } from '@ecoghost/shared';
import { DebtType, TransactionType } from '@prisma/client';
import { dayKey } from '../../common/date-range.util';
import { COUNTED, ENTRY_HEAD } from '../../common/tx-filters';
import { PrismaService } from '../../prisma/prisma.service';
import { AddPaymentDto, CreateDebtDto } from '../debts/dto';
import { DebtsService } from '../debts/debts.service';
import { CreateTransactionDto } from '../transactions/dto';
import { TransactionsService } from '../transactions/transactions.service';
import { Access, aliases, valid } from './configuration';
import {
  calendar,
  cents,
  Field,
  fields,
  isKind,
  kinds,
  labels,
  normalize,
  Operation,
  Origin,
  Values,
} from './operations';

export interface Choice {
  id: string;
  name: string;
  label: string;
  currency?: string;
}
interface Capability {
  required: Field[];
  optional: Field[];
  version: 1;
  dto: (v: Values, amount: number) => CreateTransactionDto | CreateDebtDto | AddPaymentDto;
  service: 'transactions' | 'debts' | 'payments';
}
const base: Field[] = ['kind', 'amount', 'account', 'date'];
function movement(type: TransactionType, required: Field[], optional: Field[]): Capability {
  return {
    version: 1,
    service: 'transactions',
    required: [...base, 'description', ...required],
    optional: ['currency', 'notes', 'project', 'tag', ...optional],
    dto: (v, amount): CreateTransactionDto => ({
      amount,
      date: v.date!,
      accountId: v.account!,
      description: v.description!,
      type,
      ...(v.notes && { notes: v.notes }),
      ...(v.category && { categoryId: v.category }),
      ...(v.project && { projectId: v.project }),
      ...(v.tag && { tagIds: [v.tag] }),
      ...(v.toAccount && { toAccountId: v.toAccount }),
      ...(v.toAmount && { toAmount: cents(v.toAmount) }),
    }),
  };
}
export const capabilities: Record<ApprovalKind, Capability> = {
  EXPENSE: movement('EXPENSE', ['category'], []),
  INCOME: movement('INCOME', ['category'], []),
  TRANSFER: movement('TRANSFER', ['toAccount'], ['toCurrency']),
  EXCHANGE: movement('EXCHANGE', ['toAccount', 'toAmount'], ['toCurrency']),
  DEBT_CREATE: {
    version: 1,
    service: 'debts',
    required: [...base, 'person', 'description', 'debtType'],
    optional: ['currency', 'dueDate'],
    dto: (v, totalAmount): CreateDebtDto => ({
      accountId: v.account!,
      personName: v.person!,
      description: v.description!,
      totalAmount,
      type: v.debtType as DebtType,
      date: v.date!,
      ...(v.dueDate && { dueDate: v.dueDate }),
    }),
  },
  DEBT_PAYMENT: {
    version: 1,
    service: 'payments',
    required: [...base, 'debt'],
    optional: ['currency', 'description'],
    dto: (v, amount): AddPaymentDto => ({
      accountId: v.account!,
      date: v.date!,
      amount,
      ...(v.description && { description: v.description }),
    }),
  },
};
export function currency(raw: string) {
  const s = normalize(raw);
  if (['cup', 'mn', 'pesos cubanos', 'moneda nacional'].includes(s)) return 'MN';
  if (['usd', 'dolar', 'dolares', 'fula', 'fulas'].includes(s)) return 'USD';
  if (['eur', 'euro', 'euros'].includes(s)) return 'EUR';
  return s.toUpperCase();
}
export type Resolved = {
  op: Operation;
  values: Values;
  display: Values;
  origin: Partial<Record<Field, Origin>>;
  options: Partial<Record<Field, Choice[]>>;
  problems: Field[];
  suggestions: Values;
  warning?: string;
  amount?: number;
  toAmount?: number;
  duplicate: boolean;
};
const optionsOf = <T extends { id: string; name: string }>(list: T[]): Choice[] =>
  list.map((o) => ({ id: o.id, name: o.name, label: o.name }));
export const pickFields: Field[] = [
  'kind',
  'debtType',
  'currency',
  'toCurrency',
  'account',
  'category',
  'toAccount',
  'tag',
  'project',
  'debt',
];
export const activeFields = (kind?: string): Field[] =>
  isKind(kind) ? [...capabilities[kind].required, ...capabilities[kind].optional] : ['kind'];
export function operationOf(data: unknown): Operation {
  const op = data as Operation;
  valid(op?.version === 1 && op.fields && Array.isArray(op.confirmed) && Array.isArray(op.ambiguous));
  return op;
}

@Injectable()
export class FinancialCapabilities {
  constructor(
    private readonly db: PrismaService,
    private readonly transactions: TransactionsService,
    private readonly debts: DebtsService,
  ) {}

  async entities(a: Access) {
    const { orgId, userId } = a;
    const [accounts, categories, debts, projects, tags, history] = await Promise.all([
      this.db.account.findMany({ where: { orgId, isActive: true }, orderBy: [{ name: 'asc' }, { id: 'asc' }] }),
      this.db.category.findMany({
        where: { orgId, isAdjustment: false },
        include: { parent: { select: { name: true } } },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
      }),
      this.db.debt.findMany({
        where: { orgId, deletedAt: null, approvalStatus: 'APPROVED', status: { not: 'PAID' } },
        orderBy: [{ personName: 'asc' }, { id: 'asc' }],
      }),
      this.db.project.findMany({ where: { orgId, status: 'ACTIVE' }, orderBy: { name: 'asc' } }),
      this.db.tag.findMany({ where: { orgId }, orderBy: { name: 'asc' } }),
      this.db.transaction.findMany({
        where: { orgId, createdBy: userId, ...COUNTED, ...ENTRY_HEAD },
        orderBy: { date: 'desc' },
        take: 250,
        select: { amount: true, accountId: true, date: true, type: true, categoryId: true, description: true },
      }),
    ]);
    return { accounts, categories, debts, projects, tags, history, aliases: aliases(a.preference?.aliases ?? {}) };
  }

  resolve(op: Operation, e: Awaited<ReturnType<FinancialCapabilities['entities']>>, at: Date): Resolved {
    const { kind } = op.fields;
    const result: Resolved = {
      op,
      values: {},
      display: {},
      origin: {},
      options: {},
      problems: [],
      suggestions: {},
      duplicate: false,
    };
    const { options, values, display, origin, problems, suggestions } = result;
    const available = activeFields(kind);
    const accounts = e.accounts.map((x) => ({ ...x, label: x.name + ' · ' + x.currency }));
    const currencies = [...new Set(accounts.map((x) => x.currency))].map((c) => ({ id: c, name: c, label: c }));
    options.kind = Object.entries(kinds).map(([id, name]) => ({ id, name, label: name }));
    options.currency = currencies;
    options.toCurrency = currencies;
    options.account = accounts;
    options.toAccount = accounts;
    options.debtType = [
      { id: 'PAYABLE', name: 'Debo', label: 'Debo' },
      { id: 'RECEIVABLE', name: 'Me deben', label: 'Me deben' },
    ];
    options.category = e.categories
      .filter((c) => (kind === 'INCOME' || kind === 'EXPENSE') && categoryFits(c.kind, kind))
      .map((c) => ({ id: c.id, name: c.name, label: c.parent ? c.parent.name + ' / ' + c.name : c.name }));
    options.debt = e.debts.map((d) => ({
      id: d.id,
      name: d.personName,
      currency: d.currency,
      label: [
        '#' + d.id.slice(-7),
        d.type === 'PAYABLE' ? 'Debo' : 'Me debe',
        d.currency,
        d.personName,
        d.description,
      ].join(' · '),
    }));
    options.tag = optionsOf(e.tags);
    options.project = optionsOf(e.projects);
    const history = op.fields.description
      ? e.history.filter((h) => h.type === kind && normalize(h.description) === normalize(op.fields.description!))
      : [];
    const missing = (f: Field, o: Origin) => {
      if (!problems.includes(f)) problems.push(f);
      origin[f] = o;
    };
    for (const field of fields) {
      const raw = op.fields[field];
      if (!available.includes(field)) {
        if (raw) {
          display[field] = raw;
          missing(field, 'ambiguo');
        }
        continue;
      }
      const confirmed = op.confirmed.includes(field);
      const required = !isKind(kind) || capabilities[kind].required.includes(field);
      if (!raw) {
        if (field === 'date' && !op.ambiguous.includes(field)) {
          values.date = display.date = dayKey(at);
          origin.date = 'inferido';
        } else if (required || op.ambiguous.includes(field)) {
          missing(field, op.ambiguous.includes(field) ? 'ambiguo' : 'faltante');
          const previous =
            field === 'account' ? history[0]?.accountId : field === 'category' ? history[0]?.categoryId : null;
          const suggested = previous && options[field]?.find((c) => c.id === previous);
          if (suggested) {
            suggestions[field] = suggested.label;
            origin[field] = 'sugerido';
          }
        }
        continue;
      }
      origin[field] = confirmed ? 'confirmado' : 'explícito';
      display[field] = raw;
      let value: string | undefined = raw;
      const choices = options[field];
      if (choices) {
        const isCurrency = field === 'currency' || field === 'toCurrency';
        const alias =
          !confirmed && ['account', 'category', 'toAccount', 'debt', 'tag', 'project'].includes(field)
            ? Object.entries(e.aliases).find(([k]) => normalize(k) === normalize(raw))?.[1]
            : undefined;
        const term = normalize(isCurrency ? currency(raw) : (alias ?? raw));
        const matches = choices.filter((c) =>
          confirmed || field === 'kind' || field === 'debtType'
            ? c.id === raw
            : normalize(c.name) === term || normalize(c.label) === term,
        );
        const single = matches.length === 1 ? matches[0] : undefined;
        value = single?.id;
        if (single) display[field] = single.label;
        if (!confirmed && (alias || field === 'kind' || field === 'debtType')) origin[field] = 'inferido';
        if (!single && confirmed) display[field] = 'Ya no disponible';
      } else if (field === 'date' || field === 'dueDate') {
        value = calendar(raw, at);
        if (value) display[field] = value;
      } else if (field === 'amount' || field === 'toAmount') {
        const n = cents(raw);
        if (!n) value = undefined;
        else result[field] = n;
      }
      if (!value || op.ambiguous.includes(field)) missing(field, 'ambiguo');
      else values[field] = value;
    }
    for (const [account, code] of [
      ['account', 'currency'],
      ['toAccount', 'toCurrency'],
    ] as const) {
      const c = accounts.find((ac) => ac.id === values[account])?.currency;
      if (c && values[code] && values[code] !== c) missing(code, 'ambiguo');
      if (c && !op.fields[code] && !problems.includes(code)) {
        values[code] = c;
        display[code] = c;
        origin[code] = 'inferido';
      }
    }
    if (values.debt && options.debt.find((d) => d.id === values.debt)?.currency !== values.currency && values.account)
      missing('account', 'ambiguo');
    if (values.account && values.toAccount) {
      if (values.account === values.toAccount || (kind === 'TRANSFER') !== (values.currency === values.toCurrency))
        missing('toAccount', 'ambiguo');
    }
    if (values.dueDate && values.date && values.dueDate < values.date) missing('dueDate', 'ambiguo');
    result.duplicate = history.some(
      (h) => h.amount === result.amount && h.accountId === values.account && dayKey(h.date) === values.date,
    );
    return result;
  }

  // Ambos pasos usan las mismas comprobaciones de los servicios contables.
  async execute(a: Access, r: Resolved, submitId?: string) {
    const { values: v, amount } = r;
    valid(isKind(v.kind) && amount && !r.problems.length, 'Faltan datos confirmados');
    const handler = capabilities[v.kind];
    const dto = handler.dto(v, amount);
    const origin = {
      source: 'telegram' as const,
      telegramId: a.telegramId,
      aiOperationId: submitId,
      consentScope: a.preference?.consentScope ?? undefined,
    };
    const { orgId, userId } = a;
    switch (handler.service) {
      case 'transactions':
        if (submitId) await this.transactions.create(orgId, userId, dto as CreateTransactionDto, origin);
        else await this.transactions.validateDraft(orgId, dto as CreateTransactionDto);
        break;
      case 'debts':
        if (submitId) await this.debts.create(orgId, userId, dto as CreateDebtDto, origin);
        else await this.debts.validateDraft(orgId, dto as CreateDebtDto);
        break;
      case 'payments':
        if (submitId) await this.debts.addPayment(orgId, userId, v.debt!, dto as AddPaymentDto, origin);
        else await this.debts.validatePaymentDraft(orgId, v.debt!, dto as AddPaymentDto);
    }
  }

  async check(a: Access, r: Resolved) {
    if (r.problems.length) return r;
    try {
      await this.execute(a, r);
    } catch (e) {
      if (!(e instanceof HttpException)) throw e;
      r.warning = e.message.includes('Préstamos')
        ? 'Configura Préstamos para ingresos y gastos en Eco'
        : 'Revisa el período, las referencias y el saldo pendiente en Eco';
    }
    return r;
  }
}
export function promptFor(field: Field) {
  const hints: Partial<Record<Field, string>> = {
    amount: 'Importe sin moneda, por ejemplo 1250,50',
    toAmount: 'Importe recibido sin moneda',
    date: 'Fecha AAAA-MM-DD, hoy o ayer',
    dueDate: 'Vencimiento AAAA-MM-DD',
  };
  return hints[field] ?? labels[field];
}
