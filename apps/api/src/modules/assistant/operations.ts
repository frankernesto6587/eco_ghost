import { ApprovalKind } from '@ecoghost/shared';
import { dayKey } from '../../common/date-range.util';
import { object, valid } from './configuration';
import { reviewExpenseConcept } from './expense-concept';
import { checkCurrencyEvidence } from './currency-evidence';
import { ReadTool, toolIds } from './read-catalog';

export const labels = {
  kind: 'Operación',
  description: 'Concepto',
  amount: 'Importe',
  currency: 'Moneda',
  account: 'Cuenta',
  category: 'Categoría',
  toAccount: 'Destino',
  toAmount: 'Recibes',
  toCurrency: 'Moneda destino',
  date: 'Fecha',
  dueDate: 'Vencimiento',
  person: 'Persona',
  debtType: 'Sentido',
  debt: 'Deuda',
  project: 'Proyecto',
  tag: 'Etiqueta',
  notes: 'Nota',
};
export type Field = keyof typeof labels;
export const fields = Object.keys(labels) as Field[];
export const kinds = {
  INCOME: 'Ingreso',
  EXPENSE: 'Gasto',
  TRANSFER: 'Transferencia',
  EXCHANGE: 'Cambio',
  DEBT_CREATE: 'Nueva deuda',
  DEBT_PAYMENT: 'Pago de deuda',
} satisfies Record<ApprovalKind, string>;
export type Values = Partial<Record<Field, string>>;
export type Origin = 'explícito' | 'inferido' | 'sugerido' | 'ambiguo' | 'confirmado' | 'faltante';
export interface Operation {
  fields: Values;
  confirmed: Field[];
  ambiguous: Field[];
  document?: boolean;
  version: 1;
}
export function emptyOperation(): Operation {
  return { fields: {}, confirmed: [], ambiguous: [], version: 1 };
}
// Cada valor es un fragmento literal de su propia lectura o la cadena vacía.
// No contiene parámetros generados, referencias a objetos de Eco ni resultados.
export const readFields = ['subject', 'reference', 'period', 'currency'] as const;
export type ReadEvidence = Record<(typeof readFields)[number], string>;
export type Interpretation = {
  intent: 'NEW' | 'CHANGE' | 'ANSWER' | 'AMBIGUOUS' | 'READ';
  reads?: string[];
  toolPlans?: ReadTool[][];
  readEvidence?: ReadEvidence[];
  operations: { target: number; operation: Operation }[];
};
export const normalize = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .replace(/\s+/g, ' ');
export const money = (cents: number) => (cents / 100).toFixed(2);
export const isKind = (v?: string): v is ApprovalKind => !!v && Object.hasOwn(kinds, v);

const numbers: Record<string, number> = {
  cero: 0,
  un: 1,
  uno: 1,
  una: 1,
  dos: 2,
  tres: 3,
  cuatro: 4,
  cinco: 5,
  seis: 6,
  siete: 7,
  ocho: 8,
  nueve: 9,
  diez: 10,
  once: 11,
  doce: 12,
  trece: 13,
  catorce: 14,
  quince: 15,
  dieciseis: 16,
  diecisiete: 17,
  dieciocho: 18,
  diecinueve: 19,
  veinte: 20,
  treinta: 30,
  cuarenta: 40,
  cincuenta: 50,
  sesenta: 60,
  setenta: 70,
  ochenta: 80,
  noventa: 90,
  cien: 100,
  ciento: 100,
  doscientos: 200,
  trescientos: 300,
  cuatrocientos: 400,
  quinientos: 500,
  seiscientos: 600,
  setecientos: 700,
  ochocientos: 800,
  novecientos: 900,
};
function underThousand(text: string): number | null {
  if (!text) return 0;
  if (/^\d{1,3}$/.test(text)) return Number(text);
  const words = text
    .replace(/^veinti/, 'veinte y ')
    .replace(' veinti', ' veinte y ')
    .split(' ');
  let sum = 0;
  const take = () => (Object.hasOwn(numbers, words[0]) ? numbers[words[0]] : -1);
  if (take() >= 100) {
    sum += take();
    words.shift();
  }
  if (take() >= 0 && take() < 100) {
    const tens = take();
    sum += tens;
    words.shift();
    if (tens >= 20 && tens % 10 === 0 && words[0] === 'y') {
      words.shift();
      if (take() < 1 || take() > 9) return null;
      sum += take();
      words.shift();
    }
  }
  return words.length ? null : sum;
}
export function cents(raw?: string): number | undefined {
  if (!raw) return;
  let s = normalize(raw);
  if (/^\d{1,3}(,\d{3})+\.\d{1,2}$/.test(s)) s = s.replace(/,/g, '');
  if (/^\d{1,3}(\.\d{3})+,\d{1,2}$/.test(s)) s = s.replace(/\./g, '');
  if (/^\d{1,3}( \d{3})+([,.]\d{1,2})?$/.test(s)) s = s.replace(/ /g, '');
  let amount: number;
  if (/^\d+([,.]\d{1,2})?$/.test(s)) {
    const [unit, frac = ''] = s.split(/[,.]/);
    amount = Number(unit) * 100 + Number(frac.padEnd(2, '0'));
  } else {
    const pieces = s.split(/\bmil\b/).map((t) => t.trim());
    if (pieces.length > 2) return;
    const hundreds = underThousand(pieces.pop()!);
    const thousands = pieces.length ? underThousand(pieces[0] || 'un') : 0;
    if (hundreds === null || thousands === null) return;
    amount = (thousands * 1000 + hundreds) * 100;
  }
  return Number.isSafeInteger(amount) && amount > 0 && amount <= 2147483647 ? amount : undefined;
}
export function calendar(raw: string, at: Date): string | undefined {
  const s = normalize(raw);
  const relative: Record<string, number> = { hoy: 0, ayer: -1, anteayer: -2, antier: -2, manana: 1 };
  if (Object.hasOwn(relative, s)) {
    const d = new Date(dayKey(at) + 'T12:00:00Z');
    d.setUTCDate(d.getUTCDate() + relative[s]);
    return d.toISOString().slice(0, 10);
  }
  const slash = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  const day = slash ? [slash[3], slash[2].padStart(2, '0'), slash[1].padStart(2, '0')].join('-') : s;
  if (!/^\d{4}-\d\d-\d\d$/.test(day)) return;
  const d = new Date(day + 'T12:00:00Z');
  return Number.isFinite(+d) && d.toISOString().startsWith(day) ? day : undefined;
}

const strict = (properties: Record<string, unknown>) => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
const intents = ['NEW', 'CHANGE', 'ANSWER', 'AMBIGUOUS'] as const;
export const schema = strict({
  intent: { type: 'string', enum: [...intents, 'READ'] },
  reads: {
    type: 'array',
    items: strict({
      quote: { type: 'string' },
      tools: { type: 'array', items: { type: 'string', enum: toolIds } },
      evidence: strict(Object.fromEntries(readFields.map(key => [key, { type: 'string' }]))),
    }),
  },
  operations: {
    type: 'array',
    items: strict({
      target: { type: 'integer' },
      kind: { type: 'string', enum: ['', ...Object.keys(kinds)] },
      debtType: { type: 'string', enum: ['', 'PAYABLE', 'RECEIVABLE'] },
      facts: {
        type: 'array',
        items: strict({
          field: { type: 'string', enum: fields.filter((f) => !['debtType', 'kind'].includes(f)) },
          quote: { type: 'string' },
          ambiguous: { type: 'boolean' },
        }),
      },
    }),
  },
});
export function parseInterpretation(input: unknown, text: string): Interpretation {
  valid(
    object(input) &&
      Object.keys(input).length === 2 &&
      intents.some((i) => i === input.intent) &&
      Array.isArray(input.operations) &&
      input.operations.length <= 25,
  );
  const operations = input.operations.map((row: unknown) => {
    valid(
      object(row) &&
        Object.keys(row).length === 4 &&
        typeof row.target === 'number' &&
        Number.isSafeInteger(row.target) &&
        row.target >= 0 &&
        row.target <= 25 &&
        typeof row.kind === 'string' &&
        (!row.kind || isKind(row.kind)) &&
        (row.debtType === '' || row.debtType === 'PAYABLE' || row.debtType === 'RECEIVABLE') &&
        Array.isArray(row.facts) &&
        row.facts.length <= fields.length,
    );
    const operation = emptyOperation();
    if (row.kind) operation.fields.kind = row.kind;
    if (row.debtType) operation.fields.debtType = row.debtType;
    for (const fact of row.facts as unknown[]) {
      valid(
        object(fact) &&
          Object.keys(fact).length === 3 &&
          typeof fact.field === 'string' &&
          typeof fact.ambiguous === 'boolean' &&
          typeof fact.quote === 'string' &&
          fact.quote.trim() &&
          fact.quote.length <= 180 &&
          !/[\x00-\x1f]/.test(fact.quote),
      );
      const f = fact.field as Field;
      valid(fields.includes(f) && !['kind', 'debtType'].includes(f));
      const q = normalize(fact.quote);
      valid(q.length > 0);
      // Evita cantidades inventadas y fragmentos de otros números.
      const source = normalize(text);
      let present = source.includes(q);
      if (['amount', 'toAmount'].includes(f)) {
        present = false;
        for (let pos = source.indexOf(q); pos >= 0; pos = source.indexOf(q, pos + q.length)) {
          const before = source.slice(0, pos);
          const after = source.slice(pos + q.length);
          if (/^\s+(?:mil(?:lones)?|millon|k)\b/.test(after) || /\b(?:mil|millon|millones)\s+$/.test(before))
            continue;
          if (!/(?:[a-z0-9]|[-+−]\s*|\d[., ]+)$/.test(before) && !/^(?:[a-z0-9]|[., ]\d)/.test(after)) {
            present = true;
            break;
          }
        }
      }
      if (!present || fact.ambiguous || operation.fields[f]) {
        if (!operation.ambiguous.includes(f)) operation.ambiguous.push(f);
      }
      if (present) operation.fields[f] = fact.quote.trim();
    }
    if (input.intent === 'NEW') reviewExpenseConcept(operation, text);
    return { target: row.target, operation };
  });
  checkCurrencyEvidence(operations, text, normalize);
  return { intent: input.intent as Interpretation['intent'], operations };
}

export function mergeFields(base: Operation, patch: Operation, at: Date): Operation {
  const out = structuredClone(base);
  if (patch.document) out.document = true;
  if (patch.fields.kind && base.fields.kind && patch.fields.kind !== base.fields.kind) {
    for (const key of [
      'category',
      'debtType',
      'debt',
      'person',
      'toAccount',
      'toCurrency',
      'toAmount',
      'dueDate',
    ] as Field[]) {
      delete out.fields[key];
      out.ambiguous = out.ambiguous.filter((f) => f !== key);
    }
  }
  out.confirmed = out.confirmed.filter((f) => out.fields[f]);

  for (const f of fields) {
    const v = patch.fields[f];
    if (v) {
      out.fields[f] = f === 'date' || f === 'dueDate' ? (calendar(v, at) ?? v) : v;
      out.confirmed = out.confirmed.filter((c) => c !== f);
      out.ambiguous = out.ambiguous.filter((c) => c !== f);
      if (patch.confirmed.includes(f)) out.confirmed.push(f);
    }
    if (patch.ambiguous.includes(f) && !out.ambiguous.includes(f)) out.ambiguous.push(f);
  }
  return out;
}
