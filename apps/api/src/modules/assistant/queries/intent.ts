import * as dayjs from 'dayjs';
import { CURRENCY_CODES } from '@ecoghost/shared';
import { dayKey } from '../../../common/date-range.util';
import { object } from '../configuration';
import { cents, normalize } from '../operations';
import { currency } from '../capabilities';
import { Clarify, current, parsePeriod, Period, previous, removePeriod, validPeriod } from './period';
import { perUnit, purchaseQuestion, purchaseSubject } from './purchase-question';
import { allCurrencies, coin, consolidation, nativeOnly, spending, validateCurrencies } from './consolidation';
import { followUpCue, resolveTurn, verifyTurn } from './follow-up';

export const kinds = [
  'spend', 'income', 'summary', 'largest', 'breakdown', 'trend', 'recurring', 'quality',
  'budget', 'habits', 'saving', 'accounts', 'opening', 'negative', 'wealth', 'debts', 'owed', 'owing',
  'exchange', 'transfer', 'rate', 'queue', 'movements', 'purchase', 'simSpend', 'simPay', 'simReduce', 'simFx',
] as const;
export type Kind = typeof kinds[number];
const keys = ['category', 'except', 'account', 'tag', 'project', 'author', 'person'] as const;
export type Key = typeof keys[number];
export type Entity = { id: string; name: string };
export type Catalog = Record<Exclude<Key, 'category' | 'account'>, Entity[]> & {
  account: Array<Entity & { currency: string; isActive: boolean }>;
  category: Array<Entity & { parentId: string | null }>;
};
export type Filters = Partial<Record<Key, string>> & {
  currency?: string; reportCurrency?: string; side?: 'INCOME' | 'EXPENSE' | 'TRANSFER' | 'EXCHANGE';
  state?: 'PENDING' | 'REJECTED' | 'APPROVED'; mine?: boolean;
  group?: 'account' | 'author' | 'project';
  dailyExpenses?: boolean;
};
export type Query = {
  kind: Kind; range: Period; dated: boolean; filters: Filters;
  compare?: Period; amount?: number; percent?: number; rate?: string; target?: string; subject?: string;
  purchaseRef?: { id: string; version: number; offset: number; length: number };
};
export type Context = Pick<Query, 'kind' | 'range' | 'dated' | 'filters' | 'purchaseRef'>;

export const cleaned = (raw: string) => normalize(raw).replace(/^\/ia(?:@\w+)?\s+/, '')
  .replace(/[¿?¡!;]/g, '').replace(/\.$/, '').trim()
  // Algunos transcriptores unen «gasté en». Restringir a la pregunta directa de lectura.
  .replace(/^(dime )?cuanto gasten (?=\S)/, '$1cuanto gaste en ');
const follow = /^(?:y |solo |en |del |por |sin |exclu\w+|omite |con |ahora |compara\w*|desglos\w*|el anterior|el mes |este mes|la semana |ayer$|hoy$|(?:cual fue )?el mayor)/;
const read = /^(?:cuant\w*|cual\w*|como |quien\w*|que |donde |a (?:que|quien)|en que |por que |dame |consulta |muestra\w* |lista |ver |dime |analiza |explica\w* |informe |simula\w* |proyecta\w* |si (?:gasto|pago|cambio|reduzco) )/;
const short = /^(?:mis? |los |las )?(?:saldos?|balances?|disponible|resumen|patrimonio|cuentas negativas|deudas|por cobrar|por pagar|presupuestos?|tendencia|proyeccion|recurrentes|calidad|pendientes|aprobaciones|gastos|ingresos|movimientos|transferencias|cambios|ahorro)\b/;
const opening = /\b(?:amanec(?:i|imos|er|io)|(?:inicio|empezar|comenzar|principio|abrir) (?:del|el) dia|saldo (?:de )?(?:apertura|inicial)|(?:sin contar|no (?:me )?cuentes) (?:las? |los? )?(?:operaciones|movimientos|gastos) .*hoy|registrad[oa]s? hoy .*no (?:los? |las? )?cuentes)\b/;
export function potential(s: string) {
  return !!s && !/^(?:aprueba|rechaza|registra|anota|agrega|corrige|paga|edita|guarda|borra)\b/.test(s) &&
    (read.test(s) || short.test(s) || follow.test(s) || opening.test(s) || purchaseQuestion(s) || followUpCue(s) ||
      (/^(?:(?:el )?total de|convierte(?:me)?|convertir) /.test(s) && spending.test(s)));
}

function classify(s: string, prior?: Context): Kind | undefined {
  const hypothesis = /\b(si |simula\w*|hipotetic\w*|que efecto tendria |que pasaria |como quedari\w* )/.test(s);
  if (hypothesis) {
    if (/\b(pago|pagar|liquido)\b/.test(s) && /deudas?/.test(s)) return 'simPay';
    if (/reduzco|reducir|recorto|recortar/.test(s)) return 'simReduce';
    if (/cambio|cambiar|tasa|convierto/.test(s)) return 'simFx';
    if (/\b(gasto|gastar|gastara)\b/.test(s)) return 'simSpend';
    throw new Clarify('Indica si quieres simular un gasto, pagar deudas, reducir gastos o cambiar moneda.');
  }
  if (opening.test(s)) return 'opening';
  if (/\b(pendientes?|rechazad\w*|aprobaciones)\b/.test(s) && (!/deudas?/.test(s) || /aproba|rechazad/.test(s))) return 'queue';
  if (/\b(quien me debe|me deben|por cobrar|me debe|me adeudan)\b/.test(s)) return 'owed';
  if (/\b(debo|por pagar|les? debo|adeudo)\b/.test(s)) return 'owing';
  if (/\b(deudas?|prestamos?)\b/.test(s)) return 'debts';
  if (/patrimonio/.test(s)) return 'wealth';
  if (/negativ[oa]s?/.test(s)) return 'negative';
  if (/habitos|podria gastar|proyec(?:cion\w*|ta\w*)|ritmo de gasto|cierre del mes/.test(s) && !/presupuesto/.test(s)) return 'habits';
  if (/presupuestos?|topes?\b/.test(s)) return 'budget';
  if (/recurrentes?|suscripciones/.test(s)) return 'recurring';
  if (/calidad|sin categorizar|sin categoria/.test(s)) return 'quality';
  if (/ahorrar|recortar|reducir|reduccion|oportunidades/.test(s)) return 'saving';
  if (/tasa|compre (?:dolares|usd|euros|eur|mlc|usdt|pesos|mn)/.test(s)) return 'rate';
  if (purchaseQuestion(s)) return 'purchase';
  if (/\b(cambios?|cambie|cambiado|divisas?)\b/.test(s)) return 'exchange';
  if (/transfer\w+|traspasos?/.test(s)) return 'transfer';
  if (/tendencia|evolu\w*|grafico/.test(s)) return 'trend';
  if (/mayor|mas (?:alto|grande|caro)|maximo/.test(s)) return 'largest';
  if (/desglos\w*|por (?:(?:sub)?categorias?|cuentas?|usuarios?|autor(?:es)?|proyectos?)(?:$| (?:este|el mes|hoy|ayer|en |mes |ultimos |de |del |desde ))|en que (?:gasto|gaste)|donde (?:gasto|gaste)/.test(s)) return 'breakdown';
  if (/\b(resumen|neto|flujo|ahorro|ingresos y gastos|gastos e ingresos)\b/.test(s) && !/resumen de (?:gastos|ingresos)/.test(s)) return 'summary';
  if (/\b(movimientos?|operaciones?|transacciones?)\b/.test(s)) return 'movements';
  if (spending.test(s)) return 'spend';
  if (/\b(ingres\w*|gan[eo]|ganado|cobre)\b/.test(s)) return 'income';
  if (/\b(disponible|disponibilidad|balances?|saldos?|tengo|me queda)\b/.test(s)) return 'accounts';
  if (/^cuentas\b/.test(s)) return 'accounts';
  return prior?.kind;
}

export function context(value: unknown): Context | undefined {
  if (!object(value) || !object(value.filters) || !object(value.range) ||
    typeof value.range.from !== 'string' || typeof value.range.to !== 'string' ||
    typeof value.dated !== 'boolean' || !kinds.some(k => k === value.kind && !k.startsWith('sim'))) return;
  const range = { from: value.range.from, to: value.range.to };
  if (!validPeriod(range)) return;
  const filters: Filters = {};
  for (const [k, v] of Object.entries(value.filters)) {
    if (keys.some(key => key === k) && typeof v === 'string' && v.length <= 160) filters[k as Key] = v;
    else if (k === 'currency' && typeof v === 'string' && CURRENCY_CODES.includes(v)) filters.currency = v;
    else if (k === 'reportCurrency' && value.kind === 'spend' &&
      typeof v === 'string' && CURRENCY_CODES.includes(v)) filters.reportCurrency = v;
    else if (k === 'side' && (v === 'INCOME' || v === 'EXPENSE' || v === 'TRANSFER' || v === 'EXCHANGE')) filters.side = v;
    else if (k === 'state' && (v === 'PENDING' || v === 'REJECTED' || v === 'APPROVED')) filters.state = v;
    else if (k === 'mine' && typeof v === 'boolean') filters.mine = v;
    else if (k === 'dailyExpenses' && typeof v === 'boolean') filters.dailyExpenses = v;
    else if (k === 'group' && (v === 'account' || v === 'author' || v === 'project')) filters.group = v;
    else return;
  }
  if (filters.reportCurrency && (filters.currency === filters.reportCurrency ||
      (filters.side && filters.side !== 'EXPENSE'))) return;
  const result: Context = { range, filters, kind: value.kind as Kind, dated: value.dated };
  const ref = value.purchaseRef;
  if (result.kind === 'purchase' && object(ref) && typeof ref.id === 'string' && ref.id.length <= 128 &&
      typeof ref.version === 'number' && Number.isSafeInteger(ref.version) && ref.version > 0 &&
      typeof ref.offset === 'number' && Number.isSafeInteger(ref.offset) && ref.offset >= 0 &&
      typeof ref.length === 'number' && Number.isSafeInteger(ref.length) && ref.length > 0 && ref.length <= 101) {
    result.purchaseRef = {id:ref.id,version:ref.version,offset:ref.offset,length:ref.length};
  }
  return result;
}

const markers: Record<string, Key> = {
  cuenta: 'account', categoria: 'category', subcategoria: 'category', proyecto: 'project',
  etiqueta: 'tag', usuario: 'author', autor: 'author', persona: 'person',
  excluye: 'except', excluyendo: 'except', omite: 'except', sin: 'except',
};
const articles = /^(?:el |la |los |las |de |del |al |a |en |un |una |por |con |para )+/;
const end = /(?: (?:de|el|al|la|los|las|en|desde|del|con|por|y|a|hasta|entre))+$/;
const marker = /\b(cuenta|categoria|subcategoria|proyecto|etiqueta|usuario|autor|persona|excluye|excluyendo|omite|sin)\s+/g;
function entities(text: string, catalog: Catalog, aliases: unknown, kind: Kind, f: Filters) {
  const terms = object(aliases) ? Object.entries(aliases) : [];
  const specified = new Set<Key>();
  const set = (key: Key | 'any', raw: string) => {
    const name = normalize(raw).replace(articles, '').trim().replace(end, '').trim();
    if (!name) throw new Clarify('Indica el nombre completo del filtro.');
    const matches = terms.filter(([k]) => normalize(k) === name);
    if (matches.length > 1) throw new Clarify('Hay varios alias con ese nombre. Precisa la entidad.');
    const alias = matches[0]?.[1];
    const term = typeof alias === 'string' ? normalize(alias) : name;
    const fields: Key[] = key === 'any' ? ['category', 'account', 'project', 'tag'] : [key];
    const found = fields.flatMap(k => catalog[k]
      .filter(o => normalize(o.name) === term || normalize(o.name).replace(articles, '') === term)
      .map(o => ({ key: k, id: o.id })));
    if (found.length !== 1) throw new Clarify(found.length
      ? 'Coincide más de una entidad. Precisa la cuenta, categoría, etiqueta o proyecto.'
      : 'No identifico ese filtro. Usa el nombre exacto de la cuenta, categoría, etiqueta, proyecto o persona.');
    const entity = found[0];
    if (specified.has(entity.key) && f[entity.key] !== entity.id) throw new Clarify('Elige un solo valor por filtro.');
    specified.add(entity.key);
    f[entity.key] = entity.id;
  };
  let s = removePeriod(text)
    .replace(/\b(?:compar\w*|frente a|vs|versus|respecto|diferencia|variacion)\b/g, ' ')
    .replace(/\b(sin categoria|sin categorizar|moneda nacional)\b/g, ' ')
    .replace(/\b(?:un |el )?\d+(?:[,.]\d+)?\s*(?:%|por ciento)/g, ' ').replace(/\s+/g, ' ').trim();
  if (kind === 'opening') s = s.replace(/(?:sin(?: contar)?|no (?:me )?cuentes) (?:las? |los? )?(?:operaciones|movimientos|gastos)(?: registrad[oa]s)?/g,'')
    .replace(opening,'').replace(/\s+/g,' ').trim();
  if (kind === 'breakdown') s = s.replace(/\bpor (?:(?:sub)?categorias?|cuentas?|usuarios?|autor(?:es)?|proyectos?)\b/g, ' ');
  if (kind === 'accounts') s = s.replace(/\b(?:de |por )?cada cuenta\b/g,' ').trim();
  s = s.replace(/,\s+/g,' ');
  const parts = [...s.matchAll(marker)];
  for (let i = 0; i < parts.length; i++) {
    const m = parts[i];
    const key = markers[m[1]];
    const raw = s.slice(m.index! + m[0].length, parts[i + 1]?.index).trim().replace(end, '').trim();
    const exact = catalog[key].some(o => normalize(o.name) === raw);
    set(key, exact ? raw : raw.replace(coin, ' '));
  }
  s = s.slice(0, parts[0]?.index).replace(coin, ' ').replace(/\s+/g, ' ').trim().replace(end, '').trim();
  if (kind === 'opening') {
    const name = /\ben (.+)$/.exec(s)?.[1];
    if (name && !/^(?:todas (?:las |mis )?cuentas|mis cuentas|total)$/.test(name)) set('account', name);
  } else if (['debts','owed','owing'].includes(kind)) {
    const name = /(?:me debe |deudas? (?:con|de) |le debo a )(.+)$/.exec(s)?.[1];
    if (name && !/^(?:dinero|pendientes?|por cobrar|por pagar)$/.test(name)) set('person', name);
  } else if (['spend','income','summary','largest','breakdown','trend','recurring','quality','habits','budget','simReduce','saving','movements','accounts'].includes(kind)) {
    const name = /(?:^(?:y |solo |ahora )?en (?!que )|\b(?:gaste|gastado|gastos?|presupuestos?|ingresos?|movimientos?|saldo|disponible) (?:en |de |del ))(.+)$/.exec(s)?.[1];
    if (name && !/^(?:dinero|mis cuentas|este|mis habitos|el mes|gastos|ingresos|la organizacion|total|cuentas)$/.test(name)) set('any', name);
  }
  for (const key of keys) {
    if (f[key] && !catalog[key].some(o => o.id === f[key])) throw new Clarify('Cambió un filtro de la consulta. Repítela con el nombre actual.');
  }
}

// «Hoy y cinco días atrás» añade el día actual. «Últimos cinco días» ya lo incluye.
function openingDates(s: string, now: Date) {
  const limit='Elige entre 1 y 7 días de apertura, hasta hoy.';
  const words=/\b(uno|un|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez) (dias?)\b/g;
  const input=s.replace(words,(_,word:string,days:string)=>String((cents(word)??0)/100)+' '+days);
  const normalized=input.replace(/\bhoy (?:y|mas) (?:los )?(?:ultimos )?(\d+) dias?(?: (?:para )?(?:atras|anteriores?|previos?))?\b/,
    (_,n:string)=>{
      if (+n>6) throw new Clarify(limit);
      return 'ultimos '+(+n+1)+' dias';
    }).replace(/\b(?:hace )?(\d+) dias? (?:para )?atras\b/,(_,n:string)=>{
      if (+n>3650) throw new Clarify(limit);
      return dayjs.utc(dayKey(now)).subtract(+n,'day').format('YYYY-MM-DD');
    });
  if (/\bultimos? \d+ dias?\b/.test(normalized) && !/\bultimos? [1-7] dias?\b/.test(normalized)) {
    throw new Clarify(limit);
  }
  return normalized;
}

export function plan(s: string, now: Date, catalog: Catalog, aliases: unknown, last?: Context): Query | null {
  if (!potential(s)) return null;
  const turn = resolveTurn(s, last, now);
  s = turn.text;
  let prior = purchaseQuestion(s)
    ? (last?.kind === 'purchase' && (perUnit.test(s) || /^y /.test(s)) ? last : undefined)
    : follow.test(s) && !/^con cuanto/.test(s) ? last : undefined;
  const converted = consolidation(s, prior?.kind === 'spend');
  const kind = classify(converted?.filterText ?? s, prior);
  // Una corrección del período mantiene el alcance. Un cambio de informe
  // explícito no hereda los filtros de otra clase de operación.
  if (turn.inherit && kind !== prior?.kind) prior = undefined;
  if (converted && kind !== 'spend') throw new Clarify('Pide la conversión para un total de gastos.');
  if (!kind) {
    if (follow.test(s) && !last && !/\d/.test(s)) throw new Clarify('Indica la consulta completa para iniciar o recuperar el contexto.');
    return null;
  }
  if (kind === 'opening') s = openingDates(s,now);
  // Una conversión del mismo informe hereda sus filtros. Solo una referencia
  // temporal explícita puede reemplazar el período.
  const { span, compare, against } = parsePeriod(turn.periodText ?? s, now, prior?.range);
  const range = span ?? prior?.range ?? (kind==='opening'?{from:dayKey(now),to:dayKey(now)}:current(now));
  if (kind === 'opening' && (dayjs.utc(range.to).diff(dayjs.utc(range.from),'day')>=7 || range.to>dayKey(now))) {
    throw new Clarify('Elige entre 1 y 7 días de apertura, hasta hoy.');
  }
  if (!span && !prior?.dated && ['trend','wealth','recurring'].includes(kind)) {
    range.from = dayjs.utc(current(now).from).subtract(kind==='recurring'?2:5, 'month').format('YYYY-MM-DD');
  }
  const filters: Filters = { ...prior?.filters };
  if (kind==='opening' && /\b(?:y|mas|con) (?:los )?gastos\b/.test(s)) filters.dailyExpenses=true;
  else if (kind!=='opening') delete filters.dailyExpenses;
  if (kind==='breakdown') {
    if (/por cuentas?\b/.test(s)) filters.group='account';
    else if (/por (?:usuarios?|autor(?:es)?)\b/.test(s)) filters.group='author';
    else if (/por proyectos?\b/.test(s)) filters.group='project';
    else if (/por (?:sub)?categorias?\b/.test(s)) delete filters.group;
  } else delete filters.group;
  const q: Query = { kind, range, dated: !!span || !!prior?.dated, filters };
  if (compare) q.compare = against ?? previous(range);
  const coins = converted ? (converted.currency ? [converted.currency] : []) : [...s.matchAll(coin)].map(m => currency(m[0]));
  const [first, target] = [...new Set(coins)];
  validateCurrencies(s);
  if (turn.target) {
    if (turn.target === filters.currency) delete filters.reportCurrency;
    else filters.reportCurrency = turn.target;
  } else if (converted) {
    filters.reportCurrency = converted.reportCurrency;
    delete filters.currency;
  } else if (filters.reportCurrency && kind === 'spend' && first && !spending.test(s) &&
      !nativeOnly.test(s) && !/\b(?:solo|unicamente)\b/.test(s)) {
    throw new Clarify('¿Quieres filtrar los gastos de esa moneda o convertir todo el gasto a ella?');
  } else if (kind !== 'spend' || first || (!turn.inherit && spending.test(s)) || nativeOnly.test(s)) {
    delete filters.reportCurrency;
  }
  if (first) filters.currency = first;
  if (target && kind !== 'simFx') throw new Clarify('Consulta una moneda por vez o quita el filtro para verlas separadas.');
  if (kind === 'purchase') {
    if (purchaseQuestion(s)) q.subject = purchaseSubject(s.replace(coin, ' ').split(marker)[0]);
    if (!q.subject) {
      if (!prior?.purchaseRef) throw new Clarify('Repite el nombre de la compra y el período que quieres consultar.');
      q.purchaseRef = prior.purchaseRef;
    }
    filters.side = 'EXPENSE';
  }
  if (kind === 'queue') {
    if ((/rechaz/.test(s) && /pendient/.test(s)) || /\baprobadas?\b/.test(s)) {
      throw new Clarify('Elige un solo estado, pendiente, rechazado o aprobado.');
    }
    filters.state = /rechaz/.test(s) ? 'REJECTED' : /pendient|aprobaciones/.test(s) ? 'PENDING' : filters.state ?? 'PENDING';
    filters.mine = !!filters.mine || /\b(mis|mias|envie|enviadas por mi)\b/.test(s);
  } else { delete filters.state; delete filters.mine; }
  if (filters.reportCurrency) filters.side = 'EXPENSE';
  else if (/\bingres\w*/.test(s)) filters.side = 'INCOME';
  else if (/\bgast\w+/.test(s)) filters.side = 'EXPENSE';
  else if (/transfer|traspaso/.test(s)) filters.side = 'TRANSFER';
  else if (/\bcambios?\b/.test(s)) filters.side = 'EXCHANGE';
  if (kind === 'summary') delete filters.side;
  if (!kind.startsWith('sim') && /\b(?:mayor(?:es)? (?:que|a|de)|menor(?:es)? (?:que|a|de)|mas de|menos de|superior(?:es)? a|inferior(?:es)? a) \d/.test(s)) {
    throw new Clarify('No aplico umbrales de importe en esta consulta. Prueba con fechas, moneda o categoría.');
  }
  const filterText = converted?.filterText ?? (kind === 'spend' ? s.replace(nativeOnly, ' ').replace(allCurrencies, ' ') : s);
  entities(filterText, catalog, aliases, kind, filters);
  if (kind === 'simSpend' || kind === 'simFx') {
    const value = /\b(?:gasto|gastar|gastara|cambio|cambiar|convierto) (?:de )?([\d.,]+)\b/.exec(s)?.[1];
    q.amount = cents(value);
    const figures=s.match(/\b\d+(?:[.,]\d+)*\b/g)??[];
    if (!q.amount || !first || (kind === 'simSpend' && (coins.length!==1 || figures.length!==1))) {
      throw new Clarify('Indica un solo importe y moneda, por ejemplo «si gasto 500 USD».');
    }
    if (kind === 'simFx') {
      q.target = target;
      q.rate = /\b(?:tasa (?:de )?|a )(\d+(?:[.,]\d{1,6})?)\b/.exec(s)?.[1]?.replace(',', '.');
      const rateExplicit = /\btasa\b/.test(s) || /\ba \d+(?:[.,]\d+)?$/.test(s);
      if (!q.target || !q.rate || !rateExplicit || figures.length!==2 || q.rate!==figures[1].replace(',', '.') ||
          Number(q.rate) <= 0 || Number(q.rate) > 1e6 || coins.length !== 2) {
        throw new Clarify('Indica cantidad, origen, destino y tasa de destino por unidad. Ejemplo «si cambio 10 USD a MN a tasa 400».');
      }
    }
  }
  if (kind === 'simReduce') {
    const p = /\b(\d{1,3}(?:[.,]\d{1,2})?)\s*(?:%|por ciento)/.exec(s);
    q.percent = Number(p?.[1].replace(',', '.'));
    if (!(q.percent > 0 && q.percent <= 100) || /[-−]\s*\d/.test(removePeriod(s)) ||
      (s.match(/%|por ciento/g)??[]).length!==1) throw new Clarify('¿Qué porcentaje quieres reducir? Ejemplo «si reduzco gastos de ocio un 10%».');
  }
  if (kind === 'simPay' && (!/todas/.test(s) || /\d/.test(s))) throw new Clarify('La simulación admite el pago total de todas las deudas por pagar.');
  verifyTurn(turn, q, prior, now);
  return q;
}
