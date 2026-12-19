import { purchaseBreakdown } from './purchase-breakdown';

const labels = '4 tejas + transporte + 44m cable + limpieza';
const note = 'Importe · 1250*4+3000+44*180+2500 = 18420.00';
const total = 1_842_000;

describe('desglose de compras con cálculo de importe', () => {
  it('elige un único concepto por posición y admite los factores en ambos órdenes', () => {
    expect(purchaseBreakdown(labels, note, total, 'tejas'))
      .toEqual({ quantity: 4, unit: 125_000, subtotal: 500_000 });
    expect(purchaseBreakdown(labels, note, total, 'cable'))
      .toEqual({ quantity: 44, unit: 18_000, subtotal: 792_000 });
    expect(purchaseBreakdown(labels, note, total, 'transporte')).toBeUndefined();
    expect(purchaseBreakdown(labels, note, total, 'cables')).toBeUndefined();
  });

  it.each([
    ['1 teja + 4 tejas', 'teja'],
    ['1 teja + 4 tejas', 'tejas'],
    ['1 teja roja + 4 tejas rojas', 'tejas rojas'],
    ['1 teja + 4 teja', 'teja'],
    ['1 té + 4 tés', 'te'],
    ['1 panel + 4 paneles', 'paneles'],
    ['1 lápiz + 4 lápices', 'lapiz'],
    ['1 teja + 4 cajas de tejas', 'teja'],
  ])('rechaza varias menciones de %s al buscar %s', (description, subject) => {
    expect(purchaseBreakdown(description, 'Importe · 1*10+4*20 = 90.00', 9000, subject)).toBeUndefined();
  });

  it('distingue la palabra completa de otros nombres con los mismos caracteres', () => {
    expect(purchaseBreakdown('1 lenteja + 4 tejas', 'Importe · 1*10+4*20 = 90.00', 9000, 'tejas'))
      .toEqual({ quantity: 4, unit: 2000, subtotal: 8000 });
  });

  it.each([null, '', '  '])('marca como promedio la división exacta de una compra única sin nota %#', notes => {
    expect(purchaseBreakdown('4 tejas', notes, 500_000, 'tejas'))
      .toEqual({ quantity: 4, unit: 125_000, subtotal: 500_000, average: true });
    expect(purchaseBreakdown('2 LÁMPARAS de mesa', notes, 2002, 'lamparas de mesa'))
      .toEqual({ quantity: 2, unit: 1001, subtotal: 2002, average: true });
  });

  it.each([
    'Envío incluido', 'Importe · 4*10 = 40.01', 'Importe · 40 = 40.00', '4*10', 'Importe · 1/0 = 40.00',
  ])('una nota no verificable nunca se sustituye por un promedio %#', notes => {
    expect(purchaseBreakdown('4 tejas', notes, 4000, 'tejas')).toBeUndefined();
  });

  it.each([
    ['tejas', 'tejas'], ['tejas 4', 'tejas'], ['4 tejas rojas', 'tejas'], ['4 cajas de tejas', 'tejas'],
    ['4 tejas + envío', 'tejas'], ['4 tejas y clavos', 'tejas y clavos'], ['4 tejas con envío', 'tejas con envio'],
    ['4 kg de café', 'kg de cafe'], ['4m cable', 'cable'], ['4,5 tejas', 'tejas'], ['0 tejas', 'tejas'],
    ['Modelo 4', 'modelo'], ['4 modelo de prueba', 'modelo de prueba'], ['4 iphone 13', 'iphone'],
    ['004 lámparas', 'lamparas'], ['2020 coches', 'coches'], ['1234567 tejas', 'tejas'],
  ])('evita deducir un promedio ambiguo de %s', (description, subject) => {
    expect(purchaseBreakdown(description, null, 4000, subject)).toBeUndefined();
  });

  it('no redondea promedios con fracciones de centavo', () => {
    expect(purchaseBreakdown('3 tejas', null, 1000, 'tejas')).toBeUndefined();
  });

  it('preserva los centavos y separa la línea de cálculo de la nota libre', () => {
    const notes = 'Referencia 123\r\nImporte · 1,5 × 12,30 + 5 = 23.45\r\nEntrega 7';
    expect(purchaseBreakdown('Compra de 1,5 kg de CAFÉ molido + envío', notes, 2345, 'cafe molido'))
      .toEqual({ quantity: 1.5, unit: 1230, subtotal: 1845 });
  });

  it.each(['1,250.20 x 2', '2X1.250,20', '1 250,20 * 2'])('lee %s con los separadores válidos de Eco', expression => {
    expect(purchaseBreakdown('2 lámparas', 'Importe · ' + expression + ' = 2500.40', 250040, 'lamparas'))
      .toEqual({ quantity: 2, unit: 125020, subtotal: 250040 });
  });

  it('un único separador siempre es decimal', () => {
    expect(purchaseBreakdown('2 lámparas', 'Importe · 1.250*2 = 2.50', 250, 'lamparas'))
      .toEqual({ quantity: 2, unit: 125, subtotal: 250 });
    expect(purchaseBreakdown('2 lámparas', 'Importe · 1.250*2 = 2500.00', 250000, 'lamparas')).toBeUndefined();
  });

  it.each([
    null, '', '1250*4+3000+44*180+2500 = 18420.00', note + '1', note + '\n' + note,
    note + '\nImporte · 1*2 = 2.00', note.replace('18420.00', '18420.01'),
    note.replace('3000', '3100'), note.replace('3000', '3000/1'),
    note.replace('1250*4', '1250*2*2'), note.replace('1250*4', '(1250*4)'),
    note.replace('+3000+', '-3000+'), note.replace('3000', '3e3'), note.replace('3000', 'alert(1)'),
    note.replace('3000', '0'.repeat(160) + '3000'), 'x'.repeat(4096) + '\n' + note,
  ])('rechaza cálculos ausentes, erróneos, repetidos o fuera de la gramática %#', notes => {
    expect(purchaseBreakdown(labels, notes, total, 'tejas')).toBeUndefined();
  });

  it.each([1, total - 1, total + 1, total + 0.5, 0, -total, NaN, Infinity, 2_147_483_648])(
    'exige el importe real en centavos enteros para %s', amount => {
      expect(purchaseBreakdown(labels, note, amount, 'tejas')).toBeUndefined();
    });

  it.each([
    '4 tejas + transporte + 44m cable', '4 tejas + transporte + 44m cable + limpieza + seguro',
    'transporte + 4 tejas + 44m cable + limpieza', '4 tejas + transporte + 43m cable + limpieza',
    '4 tejas + transporte + cable + limpieza', '4 tejas + transporte + 44m cable + traslado de tejas',
    '4 tejas + transporte + 44 tejas + limpieza', '4 tejas + + 44m cable + limpieza',
    'tejas', '3 tejas', '4 tejas 2 grandes', '4 tejas y clavos', '4 cajas de tejas',
    '4 lentejas', '4 tejas tejas', '-4 tejas', '4-5 tejas', '4 tejas' + ' '.repeat(1024),
  ])('rechaza descripciones ambiguas o desalineadas %#', description => {
    const single = !description.includes('+');
    expect(purchaseBreakdown(description, single ? 'Importe · 4*1250 = 5000.00' : note,
      single ? 500_000 : total, 'tejas')).toBeUndefined();
  });

  it.each([
    ['4 tejas', '4*4', '16.00'], ['4 tejas', '16', '16.00'],
    ['4 tejas + clavos', '4*4.5+0', '18.00'],
    ['4 tejas + 4 clavos', '4*5+4*6', '44.00'],
    ['4 tejas + 3 clavos', '4*5+3*4', '32.00'],
    ['4 tejas + 3 clavos', '3*5+4*6', '39.00'],
    ['4 tejas', '4*1.235', '4.94'],
    ['1,5 tejas', '1.5*1.01', '1.52'],
  ])('evita asignaciones múltiples, importes nulos y redondeos en %s, %s', (description, expression, total) => {
    expect(purchaseBreakdown(description, 'Importe · ' + expression + ' = ' + total,
      Number(total.replace('.', '')), 'tejas')).toBeUndefined();
  });
});
