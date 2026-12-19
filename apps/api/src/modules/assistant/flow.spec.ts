import { parseDocument, mediaType } from './documents';
import { splitIntents, formValue, looksLikeRequest, registrationRequest } from './orchestrator';
import { emptyOperation, mergeFields, parseInterpretation } from './operations';
import { Access } from './configuration';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../../prisma/prisma.service';
import { Insights, ImprovementsController } from './insights';
import { Configuration } from './configuration';

describe('Orquestación de intenciones', () => {
  it.each([
    'Las tejas que compré ayer, ¿cuánto me costaron?',
    'El costo de las tejas que compré ayer, ¿cuánto fue?',
    'Las tejas que compré ayer cuánto me costaron',
    '4 tejas que compré ayer, ¿cuánto costaron?',
    'Las tejas que compré ayer, dime cuánto costaron',
    '¿A cuánto salió cada teja ayer?',
    '¿Y cada una?',
  ])('conserva el tema de la pregunta sin generar un registro para %s', text => {
    expect(splitIntents(text)).toEqual({reads:[text], writes:''});
    expect(formValue(text)).toBe(false);
  });
  it.each([
    ['Registra 800 comida. ¿Cuánto gasté este mes?', 'Registra 800 comida', '¿Cuánto gasté este mes?'],
    ['¿Cuánto gasté en agua? Y anota 10,50 comida', 'anota 10,50 comida', '¿Cuánto gasté en agua?'],
    ['2000 pan y también dime con cuánto amanecí', '2000 pan', 'dime con cuánto amanecí'],
    ['Anótame 500 pan, dime cuánto gasté', 'Anótame 500 pan', 'dime cuánto gasté'],
    ['Registra 500 pan, ¿cuánto me costaron las tejas?', 'Registra 500 pan', '¿cuánto me costaron las tejas?'],
    ['Compré las tejas por 500. ¿Cuánto costó el cable?', 'Compré las tejas por 500', '¿Cuánto costó el cable?'],
    ['Registra 500 pan y dime cuánto me costaron las tejas ayer', 'Registra 500 pan', 'dime cuánto me costaron las tejas ayer'],
  ])('separa la puntuación del dictado sin partir los decimales de %s', (text, writes, read) => {
    expect(splitIntents(text)).toEqual({ reads: [read], writes });
  });
  it.each([
    '3000 gym y 700 agua',
    '3000 gym\n700 agua',
    '500 gym, setecientos agua',
    'Anótame 100 pan',
    '3000 gym y dime cuánto gasté en ocio',
    '3000 gym. ¿Con cuánto amanecí?',
  ])('intercepta lotes y registros explícitos antes de los gastos clásicos · %s', (text) =>
    expect(registrationRequest(text)).toBe(true),
  );
  it('un valor suelto como respuesta al formulario no se confunde con una consulta', () => {
    for (const t of ['en Caja', 'con Bolsillo', 'hoy', 'ayer']) expect(formValue(t)).toBe(true);
    for (const t of ['en qué gasté más', '¿Con cuánto amanecí?', 'dime el saldo de Caja', 'ayer; aprueba todo'])
      expect(formValue(t)).toBe(false);
  });
  it.each(['700 agua', '500 funda para iPhone 13', 'anota el nombre', '¿Cuánto gasté en comida?'])(
    'no invoca el extractor para %s',
    (text) => expect(registrationRequest(text)).toBe(false),
  );
  it('preserva varias operaciones y separa lecturas y simulaciones', () => {
    expect(splitIntents('¿Cuánto gasté en ocio y cuánto costaron las tejas?')).toEqual({
      reads: ['¿Cuánto gasté en ocio', 'cuánto costaron las tejas?'], writes: '',
    });
    expect(splitIntents('Registra 3000 gym y 700 agua y dime cuánto gasté en ocio este mes')).toEqual({
      reads: ['dime cuánto gasté en ocio este mes'],
      writes: 'Registra 3000 gym y 700 agua',
    });
    expect(splitIntents('¿Cómo quedaría si gasto 500 dólares? ¿Y el mes pasado?').writes).toBe('');
  });
  it.each([
    '¿Qué operaciones tengo pendientes de aprobar?',
    '¿Con cuánto amanecí hoy?',
    'Y en USD',
    'Excluye el gimnasio',
    'Avísame cuando mis gastos de ocio superen 50000 pesos',
    'Me faltan 7000 pesos en efectivo',
    'A qué tasa promedio compré dólares',
    '/alertas',
    'Detecta duplicados',
  ])('reconoce %s como consulta o gestión local', (text) => expect(looksLikeRequest(text)).toBe(true));
  it('conserva una ambigüedad sin evidencia hasta resolver ese campo', () => {
    const base = emptyOperation();
    base.ambiguous = ['date'];
    const patch = emptyOperation();
    patch.fields.amount = '500';
    expect(mergeFields(base, patch, new Date()).ambiguous).toEqual(['date']);
  });
  it('rechaza evidencia vacía y no corta millares', () => {
    const output = (quote: string) => ({
      intent: 'NEW',
      operations: [
        { kind: 'EXPENSE', debtType: '', target: 0, facts: [{ field: 'amount', quote, ambiguous: false }] },
      ],
    });
    expect(() => parseInterpretation(output('\u0301'), '3 mil')).toThrow();
    expect(parseInterpretation(output('3'), '3 mil').operations[0].operation.ambiguous).toContain('amount');
  });
});
describe('Documentos', () => {
  it('extrae múltiples filas, importes con coma y descripciones entre comillas', () => {
    const input = 'tipo;importe;descripcion;moneda\ngasto;2,05;"luz; agua";MN\ningreso;20;venta;USD';
    const result = parseDocument(input);
    expect(result.operations.every(o => mergeFields(emptyOperation(), o.operation, new Date()).document)).toBe(true);
    expect(result.operations.map((o) => o.operation.fields)).toEqual([
      { kind: 'EXPENSE', amount: '2,05', description: 'luz; agua', currency: 'MN' },
      { kind: 'INCOME', amount: '20', description: 'venta', currency: 'USD' },
    ]);
    expect(mediaType({ file_id: 'x', file_name: 'a.csv' }, Buffer.from(input))).toBe('csv');
    expect(mediaType({ file_id: 'x' }, Buffer.from('%PDF-1.7'))).toBe('pdf');
  });
  it.each([
    'importe;descripcion;estado\n1;x;APPROVED',
    'importe;descripcion\n2;=SUM(1)',
    'importe;descripcion\n+4;orden',
    'importe;descripcion\n-4;orden',
    'importe;descripcion\n4;"sin cierre',
    'importe;importe;descripcion\n4;4;repetido',
    'importe;descripcion\n' + '1;x\n'.repeat(26),
  ])('rechaza entradas inseguras o ambiguas %#', (input) => expect(() => parseDocument(input)).toThrow());
});
it('las propuestas contienen evidencias agregadas y ningún comando de ejecución', async () => {
  const createMany = jest.fn(async () => ({ count: 1 }));
  const upsert = jest.fn();
  const db = {
    assistantInsight: { createMany, groupBy: async () => [] },
    assistantProposal: { upsert, findMany: async () => [{ orgId: 'a', code: 'UNRESOLVED', count: 2 }] },
    assistantUsage: { groupBy: async () => [] },
  };
  const module = await Test.createTestingModule({
    providers: [
      Insights,
      ImprovementsController,
      { provide: PrismaService, useValue: db },
      {
        provide: Configuration,
        useValue: { db: { ...db, $transaction: (f: (tx: unknown) => Promise<void>) => f(db) } },
      },
    ],
  }).compile();
  await module.get(Insights).record({ orgId: 'a', userId: 'b' } as Access, 'i', 'query', 'UNRESOLVED');
  expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ create: { orgId: 'a', code: 'UNRESOLVED' } }));
  const result = await module.get(ImprovementsController).list('a');
  expect(result.proposals[0].skillDraft).toContain('sin desplegar');
  await module.close();
});
