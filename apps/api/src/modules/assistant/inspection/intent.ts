import { dayKey, resolveRange } from '../../../common/date-range.util';
import { cents, normalize } from '../operations';
import { Clarify, parsePeriod } from '../queries/period';
import { clean } from './evidence';

export type Mode = 'reconcile' | 'audit' | 'duplicates' | 'missing' | 'all';
export interface Query {
  mode: Mode;
  from: Date;
  to: Date;
  datesSpecified: boolean;
  gap?: number;
  counted?: number;
  omitted?: ExpenseRange;
  problem?: string;
}

/** Límites inclusivos en centavos. La ausencia de máximo indica un intervalo abierto por arriba. */
export interface ExpenseRange { min: number; max?: number }

const deficit = /\b(?:me |nos )?faltan?\b|\bfaltante\b|\bde menos\b/;
const surplus = /\b(?:me |nos )?sobran?\b|\bsobrante\b|\bde mas\b/;
const count = /\b(?:conte|contamos|saldo real|dinero contado|tengo fisicamente|efectivo contado|tengo(?= \$?\s*\d[\d., ]* (?:mil )?(?:(?:pesos?(?: cubanos)?|cup|mn|usd|dolares?|eur|euros?) )?(?:entre|en|sumando)\b))\b/;
const omitted = /\b(?:(?:me |nos )?(?:faltan?|quedan?)|hay) (.{1,100}?) (?:por|sin|pendientes? de) (?:anotar|apuntar|registrar)\b/;
const unrecorded = /\b(?:por|sin|pendientes? de) (?:anotar|apuntar|registrar)\b/;

function expenseRange(raw: string): ExpenseRange | undefined {
  const amount = (v: string) => {
    const text = v.trim().replace(/^\$\s*/, '').replace(/ (?:pesos?(?: cubanos)?|cup|mn|usd|dolares?|eur|euros?)$/, '');
    return /^0+(?:[.,]0{1,2})?$/.test(text) ? 0 : cents(text);
  };
  const value = raw.replace(/^gastos? (?:de |por )?/, '').replace(/ (?:de )?gastos?$/, '');
  const interval = /^entre (.+?) y (.+)$/.exec(value);
  if (interval) {
    const min = amount(interval[1]), max = amount(interval[2]);
    return min !== undefined && max !== undefined && max >= min ? { min, max } : undefined;
  }
  const bound = /^(mas de|al menos|como minimo|menos de|hasta|como maximo) (.+)$/.exec(value);
  const n = amount(bound?.[2] ?? value);
  if (n === undefined) return;
  switch (bound?.[1]) {
    case 'mas de': return { min: n + 1 };
    case 'al menos': case 'como minimo': return { min: n };
    case 'menos de': return n ? { min: 0, max: n - 1 } : undefined;
    case 'hasta': case 'como maximo': return { min: 0, max: n };
    default: return { min: n, max: n };
  }
}

function parseAmount(s: string, trigger: RegExp) {
  const match = trigger.exec(s);
  if (!match) return;
  const rest = s.slice(match.index + match[0].length).trim()
    .replace(/^(?:en caja |en efectivo |de |es |son |es de |: *)+/g, '').replace(/^\$\s*/, '');
  const num = /^(\d{1,3}(?: \d{3})+(?:[.,]\d+)?|\d+(?:[.,]\d+)*)(?![\da-z])/.exec(rest);
  if (num) {
    const raw = num[1] + (/^\s+mil\b/.test(rest.slice(num[1].length)) ? ' mil' : '');
    return /^0+(?:[.,]0{1,2})?$/.test(raw) ? 0 : cents(raw);
  }
  const words = rest.split(/\s+(?:pesos?|cup|mn|usd|dolares?|euros?|en|de|por)\b|[,.!?]/)[0].trim();
  return cents(words);
}

export function parseQuery(text: string, now: Date): Query | null {
  const original = normalize(text.slice(0, 1200));
  // «Faltan X por anotar» describe los gastos que el usuario cree omitidos.
  // Separarlos evita tratarlos como un segundo conteo o como un descuadre de caja.
  const missingEntry = omitted.exec(original);
  const s = original.replace(omitted, ' ');
  if (/\b(?:presupuesto\w*|deuda\w*|topes?)\b/.test(s) && /\bcuanto\w*\b/.test(s)) return null;
  const duplicates = /\b(?:duplicad[oa]s?|duplicidad|repetid[oa]s?|dos veces|doble registro)\b/.test(s);
  const missing = /\bsin (?:categorizar|clasificar|categoria)\b/.test(s);
  const audit = /\b(?:audit\w*|historial de cambios|modificacion\w*|modificad[oa]s?|eliminad[oa]s?|borrad[oa]s?|quien (?:edito|borro|elimino|modifico))\b/.test(s);
  const suspicious = /\b(?:anomali\w*|anomal[oa]s?|inusual\w*|sospechos\w*|anormal\w*|inconsisten\w*|mal (?:clasificad\w*|categorizad\w*)|atipic\w*|problema\w* con los movimientos)\b/.test(s);
  const reconcile = /\b(?:reconcili\w*|concili\w*|descuadr\w*|cuadrar|cuadre|no (?:me )?cuadra|diferencia de caja)\b/.test(s)
    || count.test(s) || deficit.test(s) || surplus.test(s) || !!missingEntry;
  if (!reconcile && !audit && !duplicates && !suspicious && !missing) return null;
  const mode: Mode = reconcile ? 'reconcile' : audit ? 'audit' : suspicious ? 'all' : missing ? 'missing' : 'duplicates';
  const last = dayKey(now);
  const start = new Date(last + 'T12:00:00Z');
  start.setUTCDate(start.getUTCDate() - 29);
  const query: Query = { mode, ...resolveRange(start.toISOString().slice(0, 10), last), datesSpecified: false };
  if (missingEntry) query.omitted = expenseRange(missingEntry[1]);
  if ((missingEntry && !query.omitted) || (reconcile && unrecorded.test(s))) {
    query.problem = 'Indica los gastos sin registrar por separado, por ejemplo «faltan más de 40000 MN por anotar».';
    return query;
  }
  if (reconcile && text.length > 1200) {
    query.problem = 'Acorta el mensaje para poder identificar todas las cuentas y los importes.';
    return query;
  }
  try {
    // Evitar confundir una diferencia de 2000 pesos con un año de calendario.
    const temporal = reconcile ? s.replace(/\b20\d{2}\b(?!-)(?=\s*(?:pesos?|cup|usd|mn|en|entre|sumando|$))/g, '') : s;
    const { span, against } = parsePeriod(temporal, now);
    if (against) query.problem = 'Revisa un solo período por vez.';
    if (span) {
      const range = resolveRange(span.from, span.to);
      query.from = range.from;
      query.to = range.to;
      query.datesSpecified = true;
    }
  } catch (e) {
    if (!(e instanceof Clarify)) throw e;
    query.problem = e.message;
  }
  const minus = deficit.test(s);
  const plus = surplus.test(s);
  if (minus || plus) {
    const n = parseAmount(s, minus ? deficit : surplus);
    if ((minus && plus) || n === undefined) query.problem = 'Indica una sola diferencia sin separadores de miles, por ejemplo «me faltan 7000 MN».';
    else query.gap = minus ? -n : n;
  }
  if (count.test(s)) {
    query.counted = parseAmount(s, count);
    if (query.counted === undefined) query.problem = 'Indica cuánto contaste, por ejemplo «conté 1500,50 MN en efectivo».';
    if (count.test(s.replace(count, ''))) query.problem = 'Indica un único importe físico para el conjunto de cuentas.';
  }
  return query;
}

export interface Account { id: string; name: string; currency: string; type: string }
interface Selection { account?: Account; group?: Account[]; currency?: string; problem?: string }

/** Una lista incompleta o ambigua nunca se reduce a la primera cuenta que exista. */
function accountGroup(text: string, accounts: Account[], currency?: string): Selection | undefined {
  const s = normalize(text).replace(omitted, 'faltan');
  const marker = /\b(entre|sumando)(?: las cuentas)? (.+)/.exec(s) ?? /\b(en)(?: las cuentas)? (.+)/.exec(s);
  if (!marker) return;
  const list = marker[2]
    .split(/[.;!?]|(?:,\s*|\s+(?:y )?)(?=(?:(?:me |nos )?(?:faltan?|sobran?)|revisa|busca|analiza|hoy|ayer|esta semana|este mes|desde|el mes|en total|tengo|conte|contamos)\b)/)[0]
    .trim();
  const names = list.split(/\s+y\s+|\s*[,+]\s*/).map((name) => name.trim());
  if (marker[1] === 'en' && names.length === 1) return;
  const problem = 'Indica entre 2 y 6 cuentas distintas con sus nombres exactos y una sola moneda, por ejemplo «entre Caja y Bolsillo».';
  if (names.length < 2 || names.length > 6) return { problem };
  const group: Account[] = [];
  for (const name of names) {
    const candidates = accounts.filter((a) => {
      if (currency && a.currency !== currency) return false;
      const label = normalize(a.name);
      const suffix = ' ' + normalize(a.currency);
      return label === name || label + suffix === name || label === name + suffix;
    });
    if (candidates.length !== 1 || group.some((a) => a.id === candidates[0].id)) return { problem };
    group.push(candidates[0]);
  }
  if (group.some((a) => a.currency !== group[0].currency)) return { problem };
  return { group, currency: group[0].currency };
}

export function selectAccount(text: string, accounts: Account[], required: boolean): Selection {
  const s = ' ' + normalize(text).replace(/[^a-z0-9]+/g, ' ') + ' ';
  const currencies = [
    /\b(?:pesos?|cup|mn|moneda nacional)\b/.test(s) ? 'MN' : '',
    /\b(?:usd|dolar(?:es)?|fulas?)\b/.test(s) ? 'USD' : '',
    /\b(?:eur|euros?)\b/.test(s) ? 'EUR' : '',
    ...accounts.map((a) => a.currency).filter((c) => s.includes(' ' + normalize(c) + ' ')),
  ].filter(Boolean);
  const unique = [...new Set(currencies)];
  if (unique.length > 1) return { problem: 'Indica una sola moneda para revisar los movimientos sin hacer conversiones.' };
  const currency = unique[0];
  if (required) {
    const group = accountGroup(text, accounts, currency);
    if (group) return group;
  }
  const named = accounts.filter((a) => {
    const name = normalize(a.name).replace(/[^a-z0-9]+/g, ' ').trim();
    return name && s.includes(' ' + name + ' ');
  });
  const cash = /\b(?:efectivo|cash|caja)\b/.test(s);
  if (!required && !named.length && !cash) return { currency };
  let choices = named.length ? named.filter((a) => !named.some((b) =>
    a.id !== b.id && b.name.length > a.name.length && normalize(b.name).includes(normalize(a.name))))
    : cash ? accounts.filter((a) => a.type === 'CASH') : accounts;
  if (currency) choices = choices.filter((a) => a.currency === currency);
  if (choices.length === 1) return { account: choices[0], currency: choices[0].currency };
  const labels = (choices.length ? choices : accounts).slice(0, 6).map((a) => clean(a.name, 30) + ' ' + a.currency);
  return { problem: labels.length ? '¿Qué cuenta quieres revisar? Indica el nombre y la moneda. ' + labels.join(' · ') : 'No hay cuentas activas disponibles.' };
}
