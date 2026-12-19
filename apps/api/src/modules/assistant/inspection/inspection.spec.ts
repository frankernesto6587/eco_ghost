import { ForbiddenException } from '@nestjs/common';
import { Access, Configuration } from '../configuration';
import { compare, Entry, explanations, findings, frequent, hypotheses, similarity } from './evidence';
import { parseQuery, selectAccount } from './intent';
import { InspectionService } from './inspection.service';
import { omittedExpenseScenarios } from './omissions';

const at = new Date('2026-07-13T16:00:00.000Z');
const cash = { id: 'cash', name: 'Efectivo MN', type: 'CASH', currency: 'MN' };
const bank = { id: 'bank', name: 'Tarjeta', type: 'BANK', currency: 'MN' };
function expense(id: string, changes: Partial<Entry> = {}): Entry {
  return {
    id, operation: id, amount: 700000, signed: -700000, account: cash.name, accountId: cash.id, currency: cash.currency,
    description: 'Gimnasio', category: 'Salud', kind: 'EXPENSE', date: '2026-07-13', direction: 'salida', author: 'a',
    source: 'eco', pending: false, deleted: false, adjustment: false, ...changes,
  };
}

describe('Detección privada de anomalías', () => {
  it('avisa sobre un pago por divisas registrado como gasto y como cambio con redondeo', () => {
    const first = expense('a',{description:'Pago de dólares a Mari',date:'2026-07-11'});
    const second = expense('b',{kind:'EXCHANGE',amount:700200,signed:-700200,description:'Compra USD Mary'});
    const hits = findings([second],[first,second],'duplicates');
    expect(hits).toHaveLength(1);
    expect(hits[0].confidence).toBe('media');
    const causes=hypotheses([first,second],cash.id,hits,[]);
    expect(explanations(causes,700000)).toHaveLength(1);
    expect(explanations(causes,-700000)).toHaveLength(0);
    expect(compare(first,{...second,description:'Compra USD Pepe'})).toBeNull();
    expect(compare(first,{...second,description:'Comisión USD Mary'})).toBeNull();
    expect(compare(first,{...second,description:'Compra EUR Mary'})).toBeNull();
    expect(compare(first,{...second,direction:'entrada'})).toBeNull();
    expect(compare(first,{...second,accountId:bank.id})).toBeNull();
  });

  it('considera equivalencias, errores tipográficos y orígenes distintos incluso con descripciones diferentes', () => {
    expect(similarity('Pago del gym', 'Gimnasio')).toBe(1);
    expect(similarity('Gasolina del carro', 'combustible carro')).toBe(1);
    expect(similarity('Gimnasio', 'Gimnacio')).toBeGreaterThan(0.45);
    const exact = compare(expense('a'), expense('b', { description: 'Cuota', source: 'telegram', pending: true }));
    expect(exact?.evidence).toEqual(expect.arrayContaining(['mismo importe', 'descripciones distintas', 'canales distintos']));
    expect(compare(expense('a'), expense('b', { amount: 699000, date: '2026-07-11' }))).toBeTruthy();
  });

  it('descarta monedas, tipos, fechas y piernas incompatibles', () => {
    for (const attrs of [{ currency: 'USD' }, { kind: 'INCOME' as const }, { date: '2026-07-09' },
      { direction: 'entrada' as const }, { deleted: true }, { adjustment: true }, { amount: 200000 }]) {
      expect(compare(expense('a'), expense('b', attrs))).toBeNull();
    }
    const pair = [expense('out'), expense('in', { operation: 'out' })];
    expect(findings(pair, pair, 'duplicates')).toEqual([]);
  });

  it('no equipara pagos recurrentes a duplicados seguros', () => {
    const rows = [1, 2, 3].map((n) => expense(String(n), { date: '2026-06-0' + n }));
    expect(frequent(expense('a'), rows)).toBe(true);
    expect(compare(expense('a'), expense('b'), true)!.score).toBeLessThan(compare(expense('a'), expense('b'))!.score);
  });

  it('compara con gastos anteriores aprobados para detectar categorías raras, posibles ceros de más y atípicos', () => {
    const prior = [1, 2, 3, 4, 5].map((n) => expense(String(n), { amount: 70000, date: '2026-06-0' + n }));
    const issue = findings([expense('a')], prior)[0];
    expect(issue.previousAmount).toBe(70000);
    expect(issue.evidence.join(' ')).toMatch(/mediana/);
    expect(findings([expense('b', { category: 'Viaje' })], prior)[0].evidence.join(' ')).toContain('5/5');
    expect(findings([expense('c', { category: undefined })], prior, 'missing')[0].evidence).toContain('sin categorizar');
    expect(findings([expense('a')], prior.map((p) => ({ ...p, pending: true })))).toEqual([]);
  });
});

describe('Conciliación por signo y movimientos independientes', () => {
  it('uno de dos gastos duplicados explica un sobrante, no un faltante', () => {
    const rows = [expense('x'), expense('y')];
    const signals = findings(rows, rows);
    const parts = hypotheses(rows, cash.id, signals, []);
    expect(explanations(parts, -700000)).toEqual([]);
    expect(explanations(parts, 700000)).toHaveLength(1);
  });

  it('encuentra abonos pendientes o borrados y evita combinar dos veces el mismo movimiento', () => {
    const rows = [
      expense('a', { deleted: true, amount: 200000, signed: -200000 }),
      expense('b', { pending: true, amount: 300000, signed: -300000 }),
      expense('c', { pending: true, amount: 200000, signed: -200000 }),
    ];
    const options = hypotheses(rows, cash.id, [], []);
    expect(explanations(options, -700000)[0].parts).toHaveLength(3);
    expect(explanations(options, -500000)[0].parts).toHaveLength(2);
    expect(explanations(options, -1000000)).toEqual([]);
    expect(explanations(options, 0)).toEqual([]);
    options[1].operations = ['a'];
    expect(explanations(options, -700000)).toEqual([]);
  });

  it('no fuerza combinaciones de signo opuesto ni hipótesis de cuentas sin evidencia', () => {
    const options = [
      { delta: 5000, text: 'A', weight: 80, operations: ['a'] },
      { delta: -1000, text: 'B', weight: 70, operations: ['b'] },
      { delta: 2000, text: 'C', weight: 20, operations: ['c'] },
    ];
    expect(explanations(options, 4000)).toEqual([]);
    expect(explanations(options, 7000)).toEqual([]);
  });

  it('distingue un conteo de una diferencia declarada y conserva la dirección', () => {
    const s = 'Me faltan 7000 pesos en efectivo. Revisa si tengo gastos duplicados o algún problema con los movimientos.';
    expect(parseQuery(s, at)).toMatchObject({ mode: 'reconcile', gap: -700000 });
    expect(selectAccount(s, [cash, bank], true)).toEqual({ account: cash, currency: 'MN' });
    expect(parseQuery('me sobran 17,25 MN', at)?.gap).toBe(1725);
    expect(parseQuery('conté 0 en caja', at)?.counted).toBe(0);
    expect(parseQuery('me faltan dos mil pesos', at)?.gap).toBe(-200000);
    expect(parseQuery('me faltan 1.000 MN', at)?.problem).toBeTruthy();
    expect(parseQuery('Auditoría de este mes', at)?.mode).toBe('audit');
    expect(parseQuery('Pagué 100 de agua', at)).toBeNull();
    expect(parseQuery('¿Cuánto me falta del presupuesto?', at)).toBeNull();
    expect(parseQuery('me faltan 2000 pesos en caja', at)?.problem).toBeUndefined();
    expect(parseQuery('revisa los duplicados de febrero de 2026', at)?.datesSpecified).toBe(true);
    expect(parseQuery('busca duplicados desde 31/02/2025', at)?.problem).toBeTruthy();
  });

  it('pide aclaración ante varias cuentas o monedas', () => {
    const extra = { ...cash, name: 'Caja chica', id: 'c' };
    expect(selectAccount('Me sobran 10', [cash, extra], true).problem).toBeTruthy();
    expect(selectAccount('Revisa USD y MN', [cash, bank], false).problem).toBeTruthy();
    expect(selectAccount('Me faltan 10 en Tarjeta', [cash, bank], true).account).toEqual(bank);
  });
});

describe('Control de acceso de la inspección', () => {
  it('ignora mensajes de alta y rechaza cambios de permiso antes de consultar', async () => {
    const config = { recheck: jest.fn().mockRejectedValue(new ForbiddenException()) };
    const service = new InspectionService(config as unknown as Configuration);
    await expect(service.inspect({} as Access, '3000 gym')).resolves.toBeNull();
    expect(config.recheck).not.toHaveBeenCalled();
    await expect(service.inspect({} as Access, 'Busca duplicados')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.alerts({} as Access, at)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('acota la búsqueda de coincidencias a la organización y comprueba acceso de nuevo antes de revelar datos', async () => {
    const account = { findFirst: jest.fn().mockResolvedValue(null) };
    const tx = { account };
    const db = { $transaction: async <T>(run: (arg: unknown) => Promise<T>) => run(tx) };
    const actor = { orgId: 'o', role: 'ADMIN', consent: true } as Access;
    const config = { db, recheck: jest.fn().mockResolvedValueOnce(actor).mockRejectedValueOnce(new ForbiddenException()) };
    const service = new InspectionService(config as unknown as Configuration);
    await expect(service.matches(actor, 'ajena', 100, 'Prueba', '2026-01-01', 'EXPENSE')).rejects.toBeInstanceOf(ForbiddenException);
    expect(account.findFirst.mock.calls[0][0].where).toMatchObject({ orgId: 'o', id: 'ajena', isActive: true });
    expect(config.recheck).toHaveBeenCalledTimes(2);
  });
});

describe('Conciliación del total de cuentas explícitas', () => {
  const box = { ...cash, id: 'box', name: 'Caja' };
  const pocket = { ...cash, id: 'pocket', name: 'Bolsillo' };
  const usd = { ...cash, id: 'usd', name: 'Dólares', currency: 'USD' };
  const accounts = [box, pocket, bank, usd];
  const query = 'Tengo 6000 MN entre Caja y Bolsillo y faltan más de 40000 MN por anotar, revisa duplicados';
  const group = new Set([cash.id, bank.id]);
  const payment = expense('e', { description: 'Pago de dólares a Mari', amount: 4_200_000, signed: -4_200_000 });
  const exchange = expense('x', { description: 'Compra USD Mary', amount: 4_210_000, signed: -4_210_000,
    kind: 'EXCHANGE', destination: usd.id, otherCurrency: 'USD' });
  const scenarios = (a: Entry, b: Entry) => hypotheses([a, b], group, findings([a, b], [a, b]), []);

  it('distingue el conteo de los gastos por anotar y conserva los centavos del límite estricto', () => {
    const parsed = parseQuery(query, at);
    expect(parsed).toMatchObject({ mode: 'reconcile', counted: 600000, omitted: { min: 4000001 } });
    expect(parsed?.gap).toBeUndefined();
    expect(parsed?.problem).toBeUndefined();
    expect(selectAccount(query, accounts, true)).toEqual({ group: [box, pocket], currency: 'MN' });
    expect(selectAccount('Conté 77 MN entre Caja, Bolsillo y Tarjeta', accounts, true).group).toEqual([box, pocket, bank]);
    expect(selectAccount('Conté 77 MN en Caja y Bolsillo', accounts, true).group).toEqual([box, pocket]);
    expect(parseQuery('Conté 0 MN entre Caja y Bolsillo y quedan entre 80,50 y 92 MN por registrar', at))
      .toMatchObject({ counted: 0, omitted: { min: 8050, max: 9200 } });
    expect(parseQuery('Faltan 7000 MN por anotar', at)?.gap).toBeUndefined();
    expect(parseQuery('Faltan entre 90 y 70 MN por anotar', at)?.problem).toBeTruthy();
    expect(parseQuery('Faltan casi 90 MN por anotar', at)?.problem).toBeTruthy();
    expect(parseQuery('Tengo 2000 entre Caja y Bolsillo', at)?.problem).toBeUndefined();
    expect(parseQuery('Conté 50 en Caja y conté 45 en Bolsillo', at)?.problem).toBeTruthy();
    expect(parseQuery('Tengo 2 deudas en Caja', at)).toBeNull();
  });

  it.each(['Caja y Desconocida', 'Caja y Caja', 'Bolsillo y Dólares', 'Caja, Tarjeta y Desconocida',
    'Caja y Bolsillo USD', 'Caja y Bolsillo y Caja'])('no reduce una lista inválida a una sola cuenta · %s', (list) => {
    const result = selectAccount('Conté 12 MN entre ' + list, accounts, true);
    expect(result.problem).toBeTruthy();
    expect(result.group).toBeUndefined();
    expect(result.account).toBeUndefined();
  });

  it('evita agrupar monedas distintas aunque no se especifique la moneda en el texto', () => {
    const other = { ...bank, currency: 'USD' };
    expect(selectAccount('Conté 7 entre Caja y Tarjeta', [box, other], true).problem).toBeTruthy();
    expect(selectAccount(query, [...accounts, { ...pocket, id: 'otro' }], true).problem).toBeTruthy();
  });

  it('un gasto y cambio duplicados solo elevan el libro hipotético por el importe del gasto', () => {
    const cases = scenarios(payment, exchange);
    const text = omittedExpenseScenarios(500000, 600000, 'MN', cases, { min: 4000001 }).join('\n');
    expect(text).toContain('El físico supera al libro en 1000.00 MN');
    expect(text).toContain('otra entrada neta de 41000.01 MN');
    expect(text).toContain('el libro sería 47000.00 MN');
    expect(text).toContain('Gasto por justificar · 41000.00 MN');
    expect(text).toContain('Compatible con tu estimación');
    expect(text).not.toContain('41100.00 MN');
    const boundary = omittedExpenseScenarios(400000, 600000, 'MN', cases, { min: 4000001 }).join('\n');
    expect(boundary).toContain('otra entrada neta de 0.01 MN');
    expect(boundary).not.toContain('Compatible con tu estimación');
    const more = omittedExpenseScenarios(500000, 600000, 'MN', cases, { min: 3000000, max: 4000000 }).join('\n');
    expect(more).toContain('faltarían salidas por 1000.00 MN');
  });

  it('no inventa un pago duplicado con datos pendientes, borrados, inconsistentes o de otra moneda', () => {
    for (const change of [{ pending: true }, { deleted: true }, { problem: 'sin par' }, { otherCurrency: 'EUR' }]) {
      const cases = scenarios({ ...exchange, ...change }, payment);
      expect(cases.some((h) => h.fxPayment)).toBe(false);
      expect(omittedExpenseScenarios(1, 0, 'MN', cases)).toEqual([]);
    }
    expect(omittedExpenseScenarios(1, 0, 'MN', [], { min: 1 }).join(' ')).toContain('Sin un par gasto/cambio');
  });

  it('no incluye una transferencia interna ni una sola de sus piernas como justificación del faltante', () => {
    const out = expense('out', { kind: 'TRANSFER', destination: bank.id, pending: true });
    const inc = expense('in', { operation: 'out', kind: 'TRANSFER', accountId: bank.id, destination: cash.id,
      direction: 'entrada', signed: out.amount, pending: true });
    expect(hypotheses([out, inc], group, [], [])).toEqual([]);
    expect(hypotheses([out], group, [], [])).toEqual([]);
    expect(hypotheses([out], cash.id, [], [])[0].delta).toBe(-700000);
  });
});
