import { createHmac } from 'node:crypto';
import { Access, object } from '../configuration';
import { normalize } from '../operations';
import { catalog, reportTool } from '../read-catalog';
import { context, Query } from './intent';
import { current, monthToDate, parsePeriod, Period, previous } from './period';
import { followUpCue, runningMonth } from './follow-up';
import { mentionsReport } from './semantic-plan';

export type Recipe = {
  reports: Query[];
  relative?: string;
  compare: boolean;
  signature?: string;
};

const windows = /\b(?:hoy|ayer|anteayer|antier|esta semana|semana pasada|semana anterior|este ano|ano pasado|ano anterior|este mes|mes actual|mes anterior|mes pasado|ultimos? \d{1,3} (?:dias?|meses))\b/;
const same = (a: Period, b?: Period) => a.from === b?.from && a.to === b.to;
const standalone = /^(?:cuanto|cuanta|cual|dime|(?:mis )?(?:gastos?|ingresos?)|resumen|saldo|deudas?|presupuesto|muestra)\b/;

export function canMatch(text: string) {
  const s = normalize(text).replace(/[¿?]/g, '').trim();
  return text.length <= 700 && standalone.test(s) && !followUpCue(s) && !mentionsReport(s) &&
    !/^(?:cual fue el mayor|cual fue la mayor)\b/.test(s) &&
    !/\b(?:anterior al|mismo|otra vez|tambien|solo|registra|anota|apunta|reporta|avisa|guarda|elimina)\b/.test(s);
}

// Solo sirve para reconocer la misma pregunta ya confirmada en el mismo destino.
// No se conserva el texto, ni se reutiliza una coincidencia aproximada.
export function signature(a: Access, text: string) {
  const key = process.env.TELEGRAM_DATA_KEY?.trim();
  if (!key) return;
  return createHmac('sha256', key).update(JSON.stringify([
    'eco-query-1', a.orgId, a.userId, String(a.chatId), a.threadId, a.role,
    a.preference?.aliases, normalize(text.normalize('NFC')).replace(/[¿?]/g, '').trim(),
  ])).digest('hex');
}

export function recipe(a: Access, reports: Query[], original: string, now: Date, datedText = original): Recipe | undefined {
  if (!reports.length || reports.some(q =>
    q.kind.startsWith('sim') || ['purchase','trend','habits','opening'].includes(q.kind) ||
    q.subject || q.purchaseRef || q.amount || q.rate || q.percent || q.target)) return;
  const q = reports[0];
  if (q.compare && !same(q.compare, previous(q.range))) return;
  const text = normalize(datedText).replace(/[¿?]/g, '').trim();
  const window = runningMonth(text) ? 'este mes hasta hoy' : windows.exec(text)?.[0];
  const relative = window && same(q.range, parsePeriod(window, now).span) ? window
    : !q.dated && same(q.range, current(now)) ? 'este mes' : undefined;
  const identity = canMatch(original) ? signature(a, original) : undefined;
  return {
    reports: reports.map(({kind, filters, range, dated}) => ({kind, filters, range, dated})),
    compare: !!q.compare,
    ...(relative && {relative}), ...(identity && {signature:identity}),
  };
}

export function validateRecipe(value: unknown): Recipe | undefined {
  if (!object(value) || !Array.isArray(value.reports) || !value.reports.length || value.reports.length > 3 ||
      typeof value.compare !== 'boolean') return;
  const reports: Query[] = [];
  for (const raw of value.reports) {
    const q = context(raw);
    if (!q || q.kind === 'purchase' || q.purchaseRef || !Object.hasOwn(catalog, q.kind)) return;
    reports.push(q);
  }
  const {relative, signature} = value;
  if (relative !== undefined && (typeof relative !== 'string' ||
      (monthToDate.exec(relative)?.[0] ?? windows.exec(relative)?.[0]) !== relative)) return;
  if (signature !== undefined && (typeof signature !== 'string' || !/^[a-f0-9]{64}$/.test(signature))) return;
  return { reports, compare:value.compare, relative, signature };
}

export function materialize(saved: Recipe, now: Date): Query[] {
  const span = saved.relative ? parsePeriod(saved.relative, now).span : undefined;
  return saved.reports.map(q => {
    const range = span ?? q.range;
    return {...q, range, ...(saved.compare && {compare:previous(range)})};
  });
}

export function describe(saved: Recipe) {
  const q = saved.reports[0];
  const dates = saved.relative ?? (q.range.from + ' a ' + q.range.to);
  const currency = q.filters.reportCurrency ?? q.filters.currency;
  const titles = saved.reports.map(r => catalog[reportTool(r)]).join(' + ');
  return [titles, currency, dates, saved.compare && 'comparación'].filter(Boolean).join(' · ');
}
