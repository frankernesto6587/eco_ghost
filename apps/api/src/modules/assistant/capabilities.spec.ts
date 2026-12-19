import { BadRequestException, ConflictException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { TransactionsService } from '../transactions/transactions.service';
import { DebtsService } from '../debts/debts.service';
import { Access } from './configuration';
import { FinancialCapabilities, capabilities, currency } from './capabilities';
import { Field, Values, emptyOperation } from './operations';

const at = new Date('2026-03-22T16:00:00Z');
const access = {
  orgId: 'org', userId: 'user', telegramId: 9n, preference: { aliases: { gym: 'Gimnasio', caja: 'Efectivo' }, consentScope: 'ok' },
} as unknown as Access;
const base = { amount: '3000', account: 'Efectivo', description: 'Cuota' };
const expense = { ...base, kind: 'EXPENSE', category: 'Gimnasio' };
const unassigned = { kind: 'EXPENSE', description: 'Cuota', amount: '3000', category: 'Gimnasio' };
const find = (data: unknown[]) => ({ findMany: jest.fn().mockResolvedValue(data) });

async function fixture(defaultAccountId: string | null = null, actor = access) {
  const db = {
    organization: { findUnique: jest.fn().mockResolvedValue({ defaultAccountId }) },
    account: find([
      { id: 'a', name: 'Efectivo', currency: 'MN' }, { id: 'b', name: 'Tarjeta', currency: 'MN' },
      { id: 'c', name: 'Dólares', currency: 'USD' },
    ]),
    category: find([
      { id: 'gym', name: 'Gimnasio', kind: 'EXPENSE', parent: { name: 'Salud' } },
      { id: 'salary', name: 'Salario', kind: 'INCOME' },
    ]),
    debt: find([{ id: 'd', personName: 'Carlos', description: 'Gym', type: 'PAYABLE', currency: 'MN' }]),
    project: find([{ id: 'p', name: 'Casa' }]), tag: find([{ id: 't', name: 'Urgente' }]),
    transaction: find([{ accountId: 'a', amount: 300000, categoryId: 'gym', type: 'EXPENSE', description: 'cuota', date: at }]),
  };
  const tx = { create: jest.fn(), validateDraft: jest.fn() };
  const debts = { create: jest.fn(), validateDraft: jest.fn(), addPayment: jest.fn(), validatePaymentDraft: jest.fn() };
  const service = new FinancialCapabilities(db as unknown as PrismaService,
    tx as unknown as TransactionsService, debts as unknown as DebtsService);
  const entities = await service.entities(actor);
  const resolve = (fields: Values, confirmed: Field[] = [], ambiguous: Field[] = []) =>
    service.resolve({ ...emptyOperation(), fields, confirmed, ambiguous }, entities, at);
  return { db, tx, debts, service, entities, resolve };
}

describe('Moneda de los gastos del asistente', () => {
  it.each([-100n, access.telegramId])('aplica solo la moneda de /cuenta en el chat %s sin alterar la evidencia', async (chatId) => {
    const { resolve, service, tx } = await fixture('c', { ...access, chatId });
    const r = resolve(unassigned);
    expect(r).toMatchObject({
      defaultCurrency: 'USD', values: { currency: 'USD' }, display: { currency: 'USD' },
      origin: { currency: 'inferido', account: 'faltante' }, problems: ['account'],
    });
    expect(r.values.account).toBeUndefined();
    expect(r.suggestions.account).toBeUndefined();
    expect(r.suggestions.currency).toBeUndefined();
    expect(r.op.fields.currency).toBeUndefined();
    expect(r.op.confirmed).toEqual([]);
    expect(r.options.account?.map((a) => a.id)).toEqual(['c', 'a', 'b']);
    await expect(service.execute(access, r, 'draft')).rejects.toBeInstanceOf(BadRequestException);
    expect(tx.create).not.toHaveBeenCalled();
  });

  it.each([null, 'inactiva', 'otra-organización'])('sin cuenta activa propia (%s) no presupone una moneda', async (id) => {
    const { resolve } = await fixture(id);
    const r = resolve(unassigned);
    expect(r.defaultCurrency).toBeUndefined();
    expect(r.values.currency).toBeUndefined();
    expect(r.values.account).toBeUndefined();
  });

  it('excluye documentos, otros tipos y pistas ambiguas del valor predeterminado', async () => {
    const { resolve, entities, service } = await fixture('c');
    const document = service.resolve({ ...emptyOperation(), fields: unassigned, document: true }, entities, at);
    const others = ['INCOME', 'TRANSFER', 'EXCHANGE', 'DEBT_PAYMENT', 'DEBT_CREATE'];
    const disputed = resolve({ ...unassigned, currency: 'pesos' }, [], ['currency']);
    expect(disputed.display.currency).toBe('pesos');
    expect(disputed.origin.currency).toBe('ambiguo');
    for (const r of [
      document, ...others.map((kind) => resolve({ kind })),
      resolve(unassigned, [], ['account']), resolve(unassigned, [], ['currency']),
      disputed,
      resolve({ ...unassigned, currency: 'pesos mexicanos' }), resolve({ ...unassigned, currency: '$' }),
      resolve({ ...unassigned, account: 'no existe' }), resolve({ ...unassigned, account: 'vieja' }, ['account']),
    ]) {
      expect(r.defaultCurrency).toBeUndefined();
      expect(r.values.currency).toBeUndefined();
      expect(r.suggestions.currency).toBeUndefined();
    }
  });

  it('recalcula un borrador abierto al cambiar /cuenta y conserva toda elección posterior', async () => {
    const { resolve, service, entities } = await fixture('c');
    const before = resolve(unassigned);
    expect(before.defaultCurrency).toBe('USD');
    entities.defaultAccountId = 'a';
    const after = service.resolve(before.op, entities, at);
    expect(after.defaultCurrency).toBe('MN');
    const confirmed = resolve({ ...unassigned, account: 'c' }, ['account']);
    expect(confirmed.defaultCurrency).toBeUndefined();
    expect(confirmed.values).toMatchObject({ currency: 'USD', account: 'c' });
    expect(confirmed.problems).toEqual([]);
  });

  it('prioriza la cuenta escrita, el alias y la elección por botón sobre el valor predeterminado', async () => {
    const { resolve } = await fixture('c');
    for (const r of [
      resolve(expense), resolve({ ...expense, account: 'caja' }), resolve({ ...expense, account: 'b' }, ['account']),
    ]) {
      expect(r.values.currency).toBe('MN');
      expect(r.defaultCurrency).toBeUndefined();
      expect(r.suggestions.currency).toBeUndefined();
      expect(r.problems).toEqual([]);
    }
    const conflict = resolve({ ...expense, account: 'Dólares', currency: 'pesos' });
    expect(conflict.problems).toContain('currency');
    expect(conflict.values).toMatchObject({ account: 'c', currency: 'MN' });
    expect(conflict.origin.currency).toBe('ambiguo');
    expect(conflict.defaultCurrency).toBeUndefined();
  });

  it('mantiene los pesos explícitos aunque /cuenta sea USD y ofrece únicamente cuentas compatibles', async () => {
    const { resolve } = await fixture('c');
    for (const currency of ['peso', 'pesos', 'PESO CUBANO', 'CUP', 'MN']) {
      const r = resolve({ ...unassigned, currency });
      expect(r.values.currency).toBe('MN');
      expect(r.origin.currency).toBe('explícito');
      expect(r.op.fields.currency).toBe(currency);
      expect(r.defaultCurrency).toBeUndefined();
      expect(r.options.account?.map((a) => a.id)).toEqual(['a', 'b']);
      expect(r.suggestions.account).toBe('Efectivo · MN');
    }
  });

  it('sugiere otra moneda tras tres gastos coincidentes y conserva la cuenta histórica compatible', async () => {
    const { resolve, entities } = await fixture('c');
    const [previous] = entities.history;
    entities.history = [
      previous, { ...previous, description: 'Otro', accountId: 'c' },
      { ...previous, accountId: 'b', description: 'CUÓTA' },
      { ...previous, type: 'INCOME', accountId: 'c' }, previous,
      { ...previous, accountId: 'c' },
    ];
    const r = resolve(unassigned);
    expect(r.suggestions).toMatchObject({ currency: 'MN', account: 'Dólares · USD' });
    expect(r.defaultCurrency).toBe('USD');
    expect(r.values.currency).toBe('USD');
    expect(r.values.account).toBeUndefined();
    for (const explicit of [
      resolve({ ...unassigned, currency: 'USD' }), resolve({ ...unassigned, currency: 'USD' }, ['currency']),
      resolve({ ...unassigned, account: 'Dólares' }), resolve({ ...unassigned, account: 'c' }, ['account']),
      resolve(unassigned, [], ['description']),
    ]) expect(explicit.suggestions.currency).toBeUndefined();
  });

  it('no salta contradicciones o cuentas desactivadas para formar un patrón', async () => {
    const { resolve, entities } = await fixture('c');
    const [previous] = entities.history;
    for (const ids of [['a', 'b'], ['a', 'c', 'b', 'a', 'a'], ['a', 'inactiva', 'b', 'a'], ['c', 'c', 'c']]) {
      entities.history = ids.map((accountId) => ({ ...previous, accountId }));
      expect(resolve(unassigned).suggestions.currency).toBeUndefined();
    }
  });
});

describe('Capacidades del asistente', () => {
  it('solo consulta entidades activas de la organización e historial aprobado del autor', async () => {
    const { db } = await fixture();
    for (const table of [db.account, db.category, db.debt, db.project, db.tag, db.transaction]) {
      expect(table.findMany.mock.calls[0][0].where.orgId).toBe('org');
    }
    expect(db.organization.findUnique).toHaveBeenCalledWith({ where: { id: 'org' }, select: { defaultAccountId: true } });
    expect(db.account.findMany.mock.calls[0][0].where.isActive).toBe(true);
    expect(db.category.findMany.mock.calls[0][0].where.isAdjustment).toBe(false);
    expect(db.transaction.findMany.mock.calls[0][0].where).toMatchObject({ status: 'APPROVED', deletedAt: null, createdBy: 'user' });
    expect(db.transaction.findMany.mock.calls[0][0].orderBy).toEqual([{ date: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }]);
    expect(db.debt.findMany.mock.calls[0][0].where).toMatchObject({ approvalStatus: 'APPROVED', status: { not: 'PAID' } });
  });

  it('reconoce alias confirmados, categorías jerárquicas, etiquetas, proyectos y posibles duplicados', async () => {
    const { resolve } = await fixture();
    const r = resolve({ ...expense, account: 'caja', category: 'GYM', tag: 'urgente', project: 'Casa' });
    expect(r.values).toMatchObject({ account: 'a', category: 'gym', currency: 'MN', tag: 't', project: 'p' });
    expect(r.origin).toMatchObject({ amount: 'explícito', account: 'inferido', category: 'inferido', currency: 'inferido' });
    expect(r.problems).toEqual([]);
    expect(r.duplicate).toBe(true);
    expect(resolve({ ...expense, category: 'Salud / Gimnasio' }).values.category).toBe('gym');
  });

  it('mantiene separadas las sugerencias y las elecciones confirmadas', async () => {
    const { resolve } = await fixture();
    const r = resolve({ kind: 'EXPENSE', description: 'Cuota' });
    expect(r.origin).toMatchObject({ amount: 'faltante', account: 'sugerido', category: 'sugerido' });
    expect(r.suggestions).toEqual({ account: 'Efectivo · MN', category: 'Salud / Gimnasio' });
    expect(r.values.account).toBeUndefined();
    expect(r.values.category).toBeUndefined();
    const confirmed = resolve({ ...expense, account: 'b' }, ['account']);
    expect(confirmed.origin.account).toBe('confirmado');
    expect(confirmed.values.account).toBe('b');
    expect(resolve({ ...expense, account: 'vieja' }, ['account']).problems).toContain('account');
  });

  it('solicita aclaración de referencias ambiguas y no sustituye una fecha dudosa por hoy', async () => {
    const { resolve, entities } = await fixture();
    entities.accounts.push({ ...entities.accounts[0], id: 'otra' });
    const r = resolve(expense, [], ['date']);
    expect(r.problems).toEqual(expect.arrayContaining(['account', 'date']));
    expect(r.values.date).toBeUndefined();
    expect(r.values.account).toBeUndefined();
  });

  it.each([
    [{ ...expense, currency: 'USD' }, 'currency'], [{ ...expense, category: 'Salario' }, 'category'],
    [{ ...expense, amount: '1.250' }, 'amount'], [{ ...expense, toAccount: 'Dólares' }, 'toAccount'],
    [{ ...base, kind: 'TRANSFER', toAccount: 'Dólares' }, 'toAccount'],
    [{ ...base, kind: 'EXCHANGE', toAccount: 'Tarjeta', toAmount: '10' }, 'toAccount'],
    [{ ...base, kind: 'EXCHANGE', toAccount: 'Dólares' }, 'toAmount'],
    [{ ...base, kind: 'DEBT_PAYMENT', account: 'Dólares', debt: 'Carlos' }, 'account'],
    [{ ...base, kind: 'DEBT_CREATE', person: 'Ana', debtType: 'RECEIVABLE', dueDate: 'ayer' }, 'dueDate'],
  ] as const)('detecta errores sin ejecutar operación (%#)', async (fields, problem) => {
    const { service, resolve, tx, debts } = await fixture();
    const r = resolve(fields);
    expect(r.problems).toContain(problem);
    await expect(service.execute(access, r, 'op')).rejects.toBeInstanceOf(BadRequestException);
    expect(tx.create).not.toHaveBeenCalled();
    expect(debts.create).not.toHaveBeenCalled();
    expect(debts.addPayment).not.toHaveBeenCalled();
  });

  it.each([['fulas', 'USD'], ['DÓLARES', 'USD'], ['CUP', 'MN'], ['moneda nacional', 'MN'], ['euros', 'EUR']])(
    'normaliza la moneda %s', (raw, expected) => expect(currency(raw)).toBe(expected),
  );

  it.each([
    [expense, { categoryId: 'gym', type: 'EXPENSE', amount: 300000 }],
    [{ ...base, kind: 'INCOME', category: 'Salario' }, { categoryId: 'salary', type: 'INCOME' }],
    [{ ...base, kind: 'TRANSFER', toAccount: 'Tarjeta' }, { type: 'TRANSFER', toAccountId: 'b' }],
    [{ ...base, kind: 'EXCHANGE', toAccount: 'Dólares', toAmount: '10' }, { type: 'EXCHANGE', toAmount: 1000, toAccountId: 'c' }],
    [{ ...base, kind: 'DEBT_CREATE', person: 'Carlos', debtType: 'RECEIVABLE' }, { personName: 'Carlos', type: 'RECEIVABLE', totalAmount: 300000 }],
    [{ ...base, kind: 'DEBT_PAYMENT', debt: 'Carlos' }, { amount: 300000 }],
  ] as const)('prevalida y envía exclusivamente por el servicio financiero existente (%#)', async (fields, expected) => {
    const { service, resolve, tx, debts } = await fixture();
    const r = resolve(fields);
    expect(r.problems).toEqual([]);
    const { service: target } = capabilities[fields.kind as keyof typeof capabilities];
    const payment = target === 'payments';
    const write = target === 'transactions' ? tx.create : payment ? debts.addPayment : debts.create;
    const validate = target === 'transactions' ? tx.validateDraft : payment ? debts.validatePaymentDraft : debts.validateDraft;
    await service.check(access, r);
    expect(validate).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
    await service.execute(access, r, 'op');
    expect(write).toHaveBeenCalledWith('org', 'user', ...(payment ? ['d'] : []), expect.objectContaining({ ...expected, accountId: 'a' }),
      { source: 'telegram', aiOperationId: 'op', telegramId: 9n, consentScope: 'ok' });
  });

  it('no difunde detalles de la base de datos en los avisos de prevalidación', async () => {
    const { service, resolve, tx } = await fixture();
    tx.validateDraft.mockRejectedValueOnce(new ConflictException('Error de prueba con información privada'));
    const checked = await service.check(access, resolve(expense));
    expect(checked.warning).toBeTruthy();
    expect(checked.warning).not.toContain('privada');
    expect(tx.create).not.toHaveBeenCalled();
  });
});
