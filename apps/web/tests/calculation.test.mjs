import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createServer } from 'vite';

const vite = await createServer({
  configFile: false,
  server: { middlewareMode: true, watch: null, ws: false, hmr: false },
  optimizeDeps: { noDiscovery: true },
});
after(() => vite.close());

const { calculate, amountInCents, rateLimits, maxExpressionLength, formatScaled } =
  await vite.ssrLoadModule('/src/lib/calculation.ts');
const { updateAmountNote, transactionAmount } = await vite.ssrLoadModule('/src/lib/amountNote.ts');

test('respeta paréntesis, precedencia y asociatividad al convertir a centavos', () => {
  for (const [expression, cents] of [
    ['10*(4+60)+5', 64500], ['10*(4+(6*10))+5', 64500], ['4 + 5 * 3', 1900],
    ['24/4/2', 300], ['20-8-2', 1000], ['(2-5)*-2', 600], ['-(-1.25)', 125],
    ['10 × (4 + 60) + 5', 64500], ['12 ÷ 4 − 2', 100], ['1,5 x 4', 600], ['+2', 200],
  ]) assert.equal(amountInCents(expression), cents, expression);
});

test('admite ambos separadores decimales, pegado con miles y valores del formulario', () => {
  for (const [expression, cents] of [
    ['1.250', 125], ['1,250', 125], ['1250', 125000], ['1,250.00', 125000],
    ['1.250,00', 125000], ['1.250,50 + 1,250.25', 250075], ['11,000.90', 1100090],
    ['1 234,56+1\u202f234.56', 246912], ['.5 + ,5', 100], ['1,000,000', 100000000],
    ['1.234.567', 123456700], [48.62, 4862], ['25,99', 2599], ['0.01', 1],
  ]) assert.equal(amountInCents(expression), cents, String(expression));
});

test('redondea solo al final y resuelve los medios centavos sin coma flotante', () => {
  assert.equal(amountInCents('0.1+0.2'), 30);
  assert.equal(amountInCents('1.005'), 101);
  assert.equal(amountInCents('0.005'), 1);
  assert.equal(amountInCents('10/3*3'), 1000);
  assert.equal(amountInCents('0.004+0.004'), 1);
  assert.equal(amountInCents('1 / 6'), 17);
  assert.equal(amountInCents('9999999999999999999999 - 9999999999999999999998'), 100);
});

test('distingue las entradas vacías, incompletas y erróneas sin devolver el último valor válido', () => {
  for (const v of ['', null, undefined, '  ']) assert.equal(calculate(v).status, 'empty');
  for (const v of ['2+', '3*', '(', '2*(4+6', '1,', '-']) assert.equal(calculate(v).status, 'incomplete', v);
  for (const v of ['()', '2)', '3+)', '4/**3', '2+(3*4))', '3.1.2', '1 2', '1,23,456', '1.00,25',
    '1e8', 'Infinity', 'NaN', 'abc(50)', 'alert(1)', '1%2', '1;2', '2(3)', '1++2', '2**3', '9'.repeat(maxExpressionLength + 1)]) {
    assert.equal(calculate(v).status, 'error', v);
    assert.throws(() => amountInCents(v), Error, v);
  }
  for (const v of ['5/0', '10/(3-3)', '7÷0,00']) assert.match(calculate(v).error, /entre cero/);
});

test('mantiene el rango de importes, los límites de deudas y el mínimo del presupuesto', () => {
  for (const v of ['0', '5-7', '0.004', '21,474,836.47+0.01', '9'.repeat(maxExpressionLength)]) {
    assert.equal(calculate(v).value, null, v);
  }
  assert.equal(amountInCents('21,474,836.47'), 2147483647);
  assert.equal(calculate('1/2', { min: 1 }).status, 'error');
  assert.equal(calculate('1+2', { max: 2.99 }).status, 'error');
  assert.equal(calculate('1+1,99', { max: 2.99 }).value, 2.99);
});

test('las tasas conservan hasta seis decimales y su máximo propio', () => {
  assert.equal(calculate('1/3', rateLimits).value, 0.333333);
  assert.equal(calculate('2÷3', rateLimits).value, 0.666667);
  assert.equal(calculate('1,250.123456', rateLimits).value, 1250.123456);
  assert.equal(calculate('0.01', rateLimits).value, 0.01);
  assert.equal(calculate('999999+1', rateLimits).value, 1000000);
  assert.equal(calculate('1000000+0.000001', rateLimits).value, null);
});

test('la vista previa y el texto editable representan los mismos centavos, incluso en topes grandes', () => {
  const limits = { max: Number.MAX_SAFE_INTEGER / 100 };
  for (const cents of [1, 125, 64500, 2147483647, Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER]) {
    assert.equal(calculate(formatScaled(cents), limits).scaled, cents);
    assert.equal(calculate(formatScaled(cents, 2, false), limits).scaled, cents);
  }
  assert.equal(formatScaled(64500), '645.00');
  assert.equal(formatScaled(125000), '1,250.00');
  assert.equal(formatScaled(333333, 6), '0.333333');
  assert.equal(calculate('90071992547409.92', limits).status, 'error');
});

test('solo el importe calculado genera una línea en Notas y conserva el texto manual', () => {
  const note = 'Compra del viernes\nPagado en efectivo';
  const formula = '10*(4+60)+5';
  const withFormula = `${note}\nImporte · 10*(4+60)+5 = 645.00`;
  for (const v of [25, '1,250', '1,250.00', '+15', '(15)', '5/0', '3+', '']) {
    assert.equal(updateAmountNote(note, undefined, v), note);
  }
  assert.equal(updateAmountNote(note, 25, formula), withFormula);
  assert.equal(updateAmountNote(withFormula, formula, formula), withFormula);
  assert.equal(updateAmountNote(withFormula, formula, '645'), note);
  assert.equal(updateAmountNote(withFormula, formula, '10*'), note);
  assert.equal(updateAmountNote(`${withFormula}\nDespués`, formula, '1,5 × 3'), `${note}\nImporte · 1,5 × 3 = 4.50\nDespués`);
  assert.equal(updateAmountNote(`${withFormula} (incluye café)`, formula, '1/3'), `${note}\nImporte · 1/3 = 0.33 (incluye café)`);
  assert.equal(updateAmountNote('Detalle manual', formula, '5'), 'Detalle manual');
  assert.equal(updateAmountNote(`${withFormula}9`, formula, '5'), `${withFormula}9`);
  assert.equal(updateAmountNote(`${withFormula}9`, formula, '4+1'), `${withFormula}9\nImporte · 4+1 = 5.00`);
  assert.equal(updateAmountNote('', undefined, '5-1'), 'Importe · 5-1 = 4.00');
});

test('al reabrir se recupera solo una fórmula que coincida con los centavos guardados', () => {
  const line = 'Importe · 10*(4+60)+5 = 645.00';
  assert.equal(transactionAmount(64500, `Compra\n${line}\nEntregado`), '10*(4+60)+5');
  assert.equal(transactionAmount(64500, `Compra, ${line} (entregado)`), '10*(4+60)+5');
  assert.equal(transactionAmount(64500, `${line}1`), 645);
  assert.equal(updateAmountNote(`Compra, ${line} (entregado)`, '10*(4+60)+5', '4*15'),
    'Compra, Importe · 4*15 = 60.00 (entregado)');
  assert.equal(transactionAmount(64501, line), 645.01);
  assert.equal(transactionAmount(64500, 'Importe · 5+4 = 645.00'), 645);
  assert.equal(transactionAmount(64500, 'Importe · 1/0 = 645.00'), 645);
  assert.equal(transactionAmount(64500, '10*(4+60)+5 = 645.00'), 645);
  assert.equal(transactionAmount(123), 1.23);
});
