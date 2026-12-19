import { Prisma } from '@prisma/client';
import { parseEntryDate } from '../../../common/date-range.util';
import { PrismaService } from '../../../prisma/prisma.service';
import { Access } from '../configuration';
import { Catalog, Query } from './intent';
import { Clarify } from './period';
import { Readers, Reports } from './reports';

const now = parseEntryDate('2026-12-19');
const range = { from: '2026-12-01', to: '2026-12-31' };
const compare = { from: '2026-11-01', to: '2026-11-30' };
const account = [{ id: 'c', currency: 'MN', isActive: false, name: 'Caja' }];
const catalog: Catalog = { account, category: [], except: [], project: [], tag: [], author: [], person: [] };
const expense = (id: string, amount: number, currency = 'MN', day = '2026-12-19') => ({
  type: 'EXPENSE', date: parseEntryDate(day), createdAt: now, linkedTransactionId: null, id, amount, account: { currency },
});
const rate = (day: string, mnPerUnit: number, currency = 'USD') => ({ day, currency, mnPerUnit });

/** No se simulan ni el orden del motor ni la resolución y el redondeo de tasas. */
function fixture(
  expenses: ReturnType<typeof expense>[], rates: ReturnType<typeof rate>[],
  options: { income?: ReturnType<typeof expense>[]; overrides?: ReturnType<typeof rate>[];
    past?: ReturnType<typeof expense>[]; count?: number } = {},
) {
  const ledger = [...expenses, ...(options.past ?? []), ...(options.income ?? []).map(t => ({ ...t, type: 'INCOME' }))];
  const findMany = jest.fn().mockResolvedValueOnce(expenses);
  if (options.past) findMany.mockResolvedValueOnce(options.past);
  findMany.mockResolvedValueOnce(ledger);
  const tx = {
    transaction: { findMany, count: jest.fn().mockResolvedValue(options.count ?? ledger.length) },
    organization: { findUniqueOrThrow: jest.fn().mockResolvedValue({ closedThrough: null }) },
    referenceRate: { findMany: jest.fn().mockResolvedValue(rates) },
    rateOverride: { findMany: jest.fn().mockResolvedValue(options.overrides ?? []) },
  };
  const run = jest.fn().mockImplementation(fn => fn(tx));
  const db = { $transaction: run } as unknown as PrismaService;
  const query: Query = {
    kind: 'spend', range, filters: { reportCurrency: 'USD' }, dated: true,
    ...(options.past && { compare }),
  };
  const report = new Reports({ db } as Readers, { orgId: 'eco', userId: 'u' } as Access, query, catalog, now);
  return { run, report, tx, query };
}

describe('gastos a mercado en un único corte del libro', () => {
  it('prioriza la tasa manual y redondea cada gasto, aunque el coste FIFO sea otro', async () => {
    const { report, tx, run } = fixture([expense('a', 200), expense('b', 200), expense('c', 100, 'EUR')],
      [rate('2026-12-01', 150), rate('2026-12-19', 900), rate('2026-12-19', 500, 'EUR')],
      { income: [expense('i', 500, 'MN', '2026-12-01')], overrides: [rate('2026-12-19', 400)] });
    const text = await report.render();
    expect(text).toContain('Gastos · 1.27 USD');
    expect(text).toContain('4.00 MN → 0.02 USD');
    expect(text).toContain('1.00 EUR → 1.25 USD');
    expect(text).toContain('Cobertura 3 de 3');
    expect(report.partial).toBe(false);
    expect(tx.rateOverride.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ orgId: 'eco' }) }));
    expect(run).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  });

  it('distingue la tasa anterior del déficit FIFO y no usa cotizaciones futuras', async () => {
    const { report } = fixture([expense('a', 40000), expense('b', 100, 'EUR')],
      [rate('2026-12-16', 900), rate('2026-12-18', 400), rate('2026-12-20', 800),
        rate('2026-12-19', 500, 'EUR')]);
    const text = await report.render();
    expect(text).toContain('Gastos · 2.25 USD');
    expect(text).toContain('con tasa anterior 2');
    expect(text).toContain('con valoración estimada 2');
    const exact = fixture([expense('a', 40000)], [rate('2026-12-19', 400)]);
    expect(await exact.report.render()).toContain('con valoración estimada 1 · con tasa anterior 0');
  });

  it('mantiene el total ausente cuando faltan tasas en una parte, sin calcular variación', async () => {
    const { report } = fixture([expense('ok', 150, 'USD'), expense('sin', 100, 'MLC')],
      [rate('2026-12-19', 400), rate('2026-12-20', 500, 'MLC')], { past: [expense('p', 20, 'USD', '2026-11-01')] });
    const text = await report.render();
    expect(report.partial).toBe(true);
    expect(text).toContain('Cobertura 1 de 2');
    expect(text).toContain('1.00 MLC → sin equivalencia completa');
    expect(text).toContain('Total en USD no disponible');
    expect(text).toContain('Gastos · 0.20 USD');
    expect(text).not.toMatch(/Gastos · 1.50|Variación/);
  });

  it('tampoco inventa equivalencias si falta el coste del lote de origen', async () => {
    const { report } = fixture([expense('a', 40000)], [rate('2026-12-19', 400)],
      { income: [expense('i', 50000, 'MN', '2026-12-01')] });
    const text = await report.render();
    expect(report.partial).toBe(true);
    expect(text).toContain('Cobertura 0 de 1');
    expect(text).not.toMatch(/Gastos ·|→ 1.00 USD/);
  });

  it('omite el FIFO si no hay gastos a convertir, incluso con el libro por encima del límite', async () => {
    const { report, tx } = fixture([], [], { count: 20000, past: [expense('usd', 100, 'USD', '2026-11-01')] });
    const text = await report.render();
    expect(text).toContain('Gastos · 0.00 USD');
    expect(text).toContain('Variación en USD · -1.00');
    expect(tx.transaction.count).not.toHaveBeenCalled();
    expect(tx.referenceRate.findMany).not.toHaveBeenCalled();
  });

  it('no trunca el libro ni usa tasas inválidas para producir un total', async () => {
    const huge = fixture([expense('a', 100)], [], { count: 10001 });
    await expect(huge.report.render()).rejects.toThrow(Clarify);
    expect(huge.tx.transaction.findMany).toHaveBeenCalledTimes(1);
    const invalid = fixture([expense('a', 100)], [rate('2026-12-19', 0)]);
    await expect(invalid.report.render()).rejects.toThrow(Clarify);
  });

  it.each(['account', 'category', 'except'] as const)('rechaza el filtro guardado obsoleto %s', key => {
    const { report, query, run } = fixture([], []);
    query.filters[key] = 'eliminada';
    expect(() => report.validate()).toThrow(Clarify);
    expect(run).not.toHaveBeenCalled();
  });
});
