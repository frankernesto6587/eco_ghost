import { emptyOperation, mergeFields, parseInterpretation } from './operations';

const fact = (field: string, quote: string, ambiguous = false) => ({ field, quote, ambiguous });
const row = (amount: string, description: string, currency?: string) => ({
  target: 0,
  kind: 'EXPENSE',
  debtType: '',
  facts: [fact('amount', amount), fact('description', description), ...(currency ? [fact('currency', currency)] : [])],
});
const read = (text: string, ...operations: ReturnType<typeof row>[]) =>
  parseInterpretation({ intent: 'NEW', operations }, text).operations.map((r) => r.operation);

describe('Evidencia de moneda en el mensaje original', () => {
  it.each([
    ['100 pesos café', 'pesos'], ['100 DÓLARES café', 'DÓLARES'], ['100 USDT café', 'USDT'],
    ['100 moneda nacional café', 'moneda nacional'], ['USD 100 café', 'USD'], ['100 euros café', 'euros'],
  ])('recupera la cita contigua omitida en «%s»', (text, literal) => {
    const [op] = read(text, row('100', 'café'));
    expect(op.fields.currency).toBe(literal);
    expect(op.ambiguous).toEqual([]);
    expect(op.confirmed).toEqual([]);
  });

  it.each([
    ['10 USDT café', 'USD'], ['10 pesos mexicanos café', 'pesos'], ['10 dólares canadienses café', 'dólares'],
    ['10 superUSD café', 'USD'], ['10 contrapesos café', 'pesos'], ['10 pesos café', 'peso'],
    ['10 USD o EUR café', 'USD'], ['10 CAD café', undefined], ['10 pesos argentinos café', undefined],
    ['$10 café', undefined], ['10 € café', undefined], ['10 café en USD', undefined],
  ])('bloquea recortes, conflictos y símbolos sin atribución fiable en «%s»', (text, quote) => {
    const [op] = read(text, row('10', 'café', quote));
    expect(op.ambiguous).toContain('currency');
    expect(op.fields.currency).toBeUndefined();
  });

  it('no pone una moneda en otros pagos aunque el extractor altere el orden de las filas', () => {
    const ops = read('10 café, 100 USD agua y 5 gym\nEUR 70 fruta',
      row('70', 'fruta'), row('5', 'gym'), row('10', 'café'), row('100', 'agua'));
    expect(ops.map((o) => o.fields.currency)).toEqual(['EUR', undefined, undefined, 'USD']);
    expect(ops.every((o) => !o.ambiguous.length)).toBe(true);
  });

  it('permite aclaraciones equivalentes pero no ignora otra divisa después de una pausa', () => {
    const [valid] = read('10 dólares USD café', row('10', 'café', 'USD'));
    expect(valid.fields.currency).toBe('USD');
    expect(valid.ambiguous).toEqual([]);
    const [conflict] = read('10 dólares café, o tal vez euros', row('10', 'café', 'dólares'));
    expect(conflict.ambiguous).toContain('currency');
  });

  it('separa las monedas de importes iguales si el concepto identifica cada pago', () => {
    const ops = read('10 USD café, 10 pesos agua y 10 gym', row('10', 'gym'), row('10', 'agua'), row('10', 'café'));
    expect(ops.map((o) => o.fields.currency)).toEqual([undefined, 'pesos', 'USD']);
    expect(ops.every((o) => !o.ambiguous.length)).toBe(true);
  });

  it('no presta una cita de otra fila ni completa una moneda dudosa a partir de la posición', () => {
    const ops = read('10 USDT café, 30 USD agua y 40 taxi', row('10', 'café', 'USD'), row('30', 'agua', 'USD'), row('40', 'taxi', 'USD'));
    expect(ops.map((o) => o.ambiguous)).toEqual([['currency'], [], ['currency']]);
    const repeated = read('10 USD café, 10 pesos café', row('10', 'café'), row('10', 'café'));
    expect(repeated.every((op) => op.ambiguous.includes('currency'))).toBe(true);
  });

  it('conserva datos comunes explícitos y separa las dos divisas de un cambio', () => {
    const both = read('10 café y 20 agua, ambos en USD', row('10', 'café', 'USD'), row('20', 'agua', 'USD'));
    expect(both.every((op) => op.fields.currency === 'USD' && !op.ambiguous.length)).toBe(true);
    const [expense, exchange] = read('400 comida y cambié 500 dólares por 200000 pesos', row('400', 'comida'), {
      ...row('500', 'cambié'), kind: 'EXCHANGE', facts: [fact('amount', '500'), fact('toAmount', '200000')],
    });
    expect(expense.fields.currency).toBeUndefined();
    expect(expense.ambiguous).toEqual([]);
    expect(exchange.fields).toMatchObject({ currency: 'dólares', toCurrency: 'pesos' });
  });

  it('una cuenta con moneda en el nombre y un campo declarado ambiguo conservan su significado', () => {
    const expense = row('10', 'agua');
    expense.facts.push(fact('account', 'Caja USD'));
    const [op] = read('10 agua en Caja USD', expense);
    expect(op.fields.currency).toBeUndefined();
    expect(op.ambiguous).toEqual([]);
    const disputed = row('10', 'agua');
    disputed.facts.push(fact('currency', 'pesos', true));
    expect(read('10 pesos agua', disputed)[0].ambiguous).toContain('currency');
  });

  it('la corrección con una cita recortada no sustituye la moneda confirmada', () => {
    const base = emptyOperation();
    base.fields = { kind: 'EXPENSE', currency: 'MN' };
    base.confirmed.push('currency');
    const correction = parseInterpretation({
      intent: 'CHANGE', operations: [{ ...row('30', 'café', 'USD'), target: 1 }],
    }, 'el café eran 30 USDT');
    const result = mergeFields(base, correction.operations[0].operation, new Date());
    expect(result.fields.currency).toBe('MN');
    expect(result.confirmed).toContain('currency');
    expect(result.ambiguous).toContain('currency');
    const amountOnly = parseInterpretation({
      intent: 'CHANGE', operations: [{ ...row('40', 'café'), target: 1 }],
    }, 'el café eran 40');
    const changed = mergeFields(base, amountOnly.operations[0].operation, new Date());
    expect(changed.fields).toMatchObject({ amount: '40', currency: 'MN' });
    expect(changed.confirmed).toContain('currency');
    expect(changed.ambiguous).toEqual([]);
  });
});
