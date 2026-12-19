import type { Kind, Query } from './queries/intent';

// Única superficie que conoce el intérprete. Nunca nombres dinámicos de métodos,
// rutas de disco, identificadores de negocio ni parámetros de transporte.
export const catalog = {
  spend: 'gasto nativo', market_spend: 'gasto convertido con tasas diarias, incluso combinando MN y USD',
  income: 'ingreso', summary: 'flujo y neto', largest: 'mayor movimiento', breakdown: 'desglose',
  trend: 'tendencia', recurring: 'recurrencias', quality: 'sin categoría', budget: 'presupuesto',
  habits: 'proyección por hábitos', saving: 'ahorro', accounts: 'saldos', opening: 'amanecer',
  negative: 'saldos negativos', wealth: 'patrimonio', debts: 'deudas', owed: 'por cobrar', owing: 'por pagar',
  exchange: 'cambios', transfer: 'transferencias', rate: 'tasa media de cambios realizados',
  queue: 'ver solicitudes', movements: 'movimientos', purchase: 'precio de compra o unidad',
  simSpend: 'simular gasto', simPay: 'simular pagos', simReduce: 'simular reducción', simFx: 'simular cambio',
  inspection: 'auditoría, duplicados o conciliación', auto: 'continuación o herramienta incierta',
} as const satisfies Record<Kind | 'market_spend' | 'inspection' | 'auto', string>;
export type ReadTool = keyof typeof catalog;
export const toolIds = Object.keys(catalog) as ReadTool[];
export type Reading = { text: string; status: 'RESOLVED' | 'CLARIFY' | 'PARTIAL' | 'DECLINED'; tool?: ReadTool };
export const toolIndex = toolIds.map(k => k + '=' + catalog[k]).join(', ');

// Extractos literales revisados. El test de contrato comprueba que siguen siendo
// parte del código/documentación. El proceso desplegado no necesita el repositorio.
export const references = {
  flows: {
    file: 'common/tx-filters.ts',
    excerpt: '{ debtId: null, type: { in: FLOW_TYPES } }',
    rule: 'Los gastos son flujos aprobados sin ajustes, pagos de deuda ni movimientos internos.',
  },
  daily: {
    file: 'modules/valuation/fifo-engine.ts',
    excerpt: 'roundDiv(BigInt(qty) * MICROS_PER_CENT * rc.mn, rr.mn)',
    rule: 'El destino de una conversión difiere del filtro nativo. Usa market_spend, no rate.',
  },
  price: {
    file: 'modules/assistant/queries/README.md',
    excerpt: 'No se divide el importe de una compra mixta entre las unidades de un solo artículo.',
    rule: 'Una pregunta sobre una compra pasada es una lectura.',
  },
  review: {
    file: 'modules/assistant/queries/README.md',
    excerpt: 'Las consultas no escriben solicitudes ni ejecutan comandos de aprobación.',
    rule: 'Proponer, confirmar y aprobar son acciones separadas.',
  },
} as const;

export function readGuide(text: string) {
  const s = text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  const facts: (typeof references[keyof typeof references])[] = [references.review];
  if (/gast|egreso|ingres|saldo/.test(s)) facts.push(references.flows);
  if (/moneda|dolar|peso|cambio|tasa|convert|\b(mn|usd|cup|eur|mlc|usdt)\b/.test(s)) facts.push(references.daily);
  if (/compre|cost|precio|unidad/.test(s)) facts.push(references.price);
  return facts.map(f => f.rule + ' ' + f.excerpt).join('\n');
}

export const help = [
  'Consultas y herramientas de Eco',
  '• Flujo, categorías y comparaciones. «Total de gastos y mayor gasto este mes».',
  '• Conversión diaria. «Gastos del mes pasado convertidos a USD». «Gastos en USD» solo suma gastos en esa moneda.',
  '• Saldos y apertura, deudas y presupuestos, patrimonio, cambios, precios y solicitudes visibles.',
  '• Auditoría, conciliación y simulaciones según tus permisos. Los cálculos no alteran tus saldos.',
  '• Tras una consulta compatible usa /guardar mensual. Para repetirla usa /consulta mensual o di «repite mi consulta mensual».',
  '/memoria lista los atajos de este chat o tema. /olvidar mensual borra uno.',
].join('\n');

export function reportTool(query: Query): ReadTool {
  return query.filters.reportCurrency ? 'market_spend' : query.kind;
}
