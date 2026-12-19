import { CURRENCY_CODES } from '@ecoghost/shared';
import { Prisma } from '@prisma/client';
import { dayKey } from '../../../common/date-range.util';
import { flowWhere } from '../../../common/tx-filters';
import { PrismaService } from '../../../prisma/prisma.service';
import { RateFn, TxValuation, valuate } from '../../valuation/fifo-engine';
import { ValuationService } from '../../valuation/valuation.service';
import { money } from '../operations';
import { Clarify } from './period';

type Expense = { id: string; amount: number; date: Date; account: { currency: string } };
type Quote = { values: Map<string, TxValuation>; rate: RateFn };
const invalid = 'No puedo valorar estos gastos de forma fiable. Revisa las monedas y las tasas de la organización.';

// El motor redondea cada movimiento al centavo. Sumar sin redondear otra vez
// y sin presentar cifras fuera de la precisión que puede representar Eco.
function plus(a: number, b: number) {
  const total = a + b;
  if (!Number.isSafeInteger(total) || b < 0) throw new Clarify(invalid);
  return total;
}

function summary(expenses: Expense[], target: string, quote?: Quote) {
  const groups = new Map<string, { original: number; equivalent: number; missing: number }>();
  let total = 0, estimated = 0, prior = 0, missing = 0;
  const days = new Set<string>();
  for (const { id, amount, date, account: { currency } } of expenses) {
    if (!CURRENCY_CODES.includes(currency)) throw new Clarify(invalid);
    const group = groups.get(currency) ?? { original: 0, equivalent: 0, missing: 0 };
    groups.set(currency, group);
    group.original = plus(group.original, amount);
    let cents = amount;
    if (currency !== target) {
      if (!quote) throw new Clarify(invalid);
      const v = quote.values.get(id);
      if (!v || v.marketAmount === null || v.status === 'MISSING_RATE') {
        missing++;
        group.missing++;
        days.add(dayKey(date));
        continue;
      }
      cents = v.marketAmount;
      // El estado también puede ser estimado por un déficit FIFO aunque la
      // tasa de mercado del día sea exacta. Distinguir ambas cosas al informar.
      if (v.status === 'ESTIMATE') {
        estimated++;
        const day = dayKey(date);
        if (quote.rate(day, currency, true)?.estimated || quote.rate(day, target, true)?.estimated) prior++;
      }
    }
    group.equivalent = plus(group.equivalent, cents);
    total = plus(total, cents);
  }
  const lines = [
    missing ? 'Total en ' + target + ' no disponible. Faltan valoraciones.' : 'Gastos · ' + money(total) + ' ' + target,
    'Cobertura ' + (expenses.length - missing) + ' de ' + expenses.length + (expenses.length === 1 ? ' gasto' : ' gastos') +
      (estimated ? ' · con valoración estimada ' + estimated + ' · con tasa anterior ' + prior : ''),
  ];
  for (const c of [...groups.keys()].sort()) {
    const g = groups.get(c)!;
    const value = g.missing ? 'sin equivalencia completa' : money(g.equivalent) + ' ' + target;
    lines.push('• ' + money(g.original) + ' ' + c + (c === target ? ' (directo)' : ' → ' + value));
  }
  if (missing) {
    lines.push('Falta tasa de mercado o de origen FIFO para ' + missing + (missing === 1 ? ' gasto.' : ' gastos.') +
      ' Fechas de gasto afectadas ' +
      [...days].sort().slice(0, 3).join(', ') + (days.size > 3 ? '…' : '') + '.');
  }
  return { total: missing ? null : total, lines };
}

/** Lectura acotada y coherente, sin depender de la moneda configurada ni de la caché de valoración. */
export async function marketSpend(
  db: PrismaService, orgId: string, target: string, now: Date,
  current: Prisma.TransactionWhereInput, comparison?: Prisma.TransactionWhereInput,
) {
  const { expenses, previous, inputs } = await db.$transaction(async tx => {
    const select = async (filter: Prisma.TransactionWhereInput) => {
      const rows = await tx.transaction.findMany({
        where: flowWhere({ orgId, type: 'EXPENSE', AND: [filter] }),
        select: { id: true, amount: true, date: true, account: { select: { currency: true } } },
        take: 10_001,
      });
      if (rows.length > 10_000) throw new Clarify('Hay demasiados gastos. Acota el período o los filtros.');
      return rows;
    };
    const expenses = await select(current);
    const previous = comparison && await select(comparison);
    const foreign = (e: Expense) => e.account.currency !== target;
    if (!expenses.some(foreign) && !previous?.some(foreign)) return { expenses, previous };
    const inputs = await ValuationService.readSnapshot(tx, orgId, target, now);
    if (!inputs) throw new Clarify('El historial supera el límite de valoración por chat. Consulta Analítica en Eco.');
    return { expenses, previous, inputs };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });

  // Calcular fuera de la transacción, sobre las entradas de ese único corte.
  let quote: Quote | undefined;
  if (inputs) {
    const rate: RateFn = (...args) => {
      const result = inputs.rate(...args);
      if (result && result.mn <= 0n) throw new Clarify(invalid);
      return result;
    };
    const { tx, mismatch } = valuate(inputs.events, rate, target, inputs.closedThrough);
    if (mismatch.size) throw new Clarify(invalid);
    quote = { values: tx, rate };
  }
  return {
    current: summary(expenses, target, quote),
    previous: previous && summary(previous, target, quote),
  };
}
