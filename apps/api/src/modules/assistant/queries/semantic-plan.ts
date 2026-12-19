import type { ReadEvidence } from '../operations';
import { ReadTool, reportTool } from '../read-catalog';
import { coin, reportConversion } from './consolidation';
import { singleContinuation } from './follow-up';
import { cleaned, Context, Query } from './intent';
import { Clarify, parsePeriod, removePeriod } from './period';

// El modelo señala las funciones de las palabras. Eco acepta solo fragmentos
// completos, con un significado financiero comprobable y sin texto descartado.
// Estos términos cubren paráfrasis que no reconoce el analizador de consultas.
const subjects: Partial<Record<ReadTool, [string, string]>> = {
  spend: ['gastos', 'gasto gastos gaste gastado gastamos desembolse desembolsamos desembolsado desembolsos solte soltamos egresos pague pagamos'],
  income: ['ingresos', 'ingresos ingresado ingrese entradas entro entraron entrado cobrado cobre cobramos recibi recibimos recibido'],
  accounts: ['saldo', 'saldo saldos disponible disponibles tengo queda quedan cuento fondos'],
  budget: ['presupuestos', 'presupuestos presupuesto topes limites'],
  debts: ['deudas', 'deuda deudas prestamos'],
  owed: ['por cobrar', 'deben cobrar'],
  owing: ['por pagar', 'debo pagar'],
};
const forms = new Set(('me nos yo el la los las de del a un una por para favor porfa favorcito ' +
  'en con y pero ahora sobre dime dame sacame calcula calculame ver quiero necesito saber conocer cuanto ' +
  'cuantos cuanta cuantas que cual como es son fue ha he se han hemos lo lleva dinero plata total monto ' +
  'podrias puedes pudiera muestra muestrame envia enviame manda mandame hazme quisiera seria posible ' +
  'darias darme gustaria pudieras dar decirme indicar indicame pasarme mostrarme nuevo vez otra').split(' '));
const terms = (s:string) => s.split(/[.,: ]+/).filter(Boolean);
const neutral = (s:string) => terms(s).every(w => forms.has(w));

function subjectOf(s: string, tool: ReadTool) {
  const spec = subjects[tool === 'market_spend' ? 'spend' : tool];
  if (!spec) return;
  const tokens = terms(s);
  const anchors = spec[1].split(' ');
  if (tokens.some(w => anchors.includes(w)) && tokens.every(w => anchors.includes(w) || forms.has(w))) return spec[0];
}

// La posición se deduce de la cita, nunca de un índice ni id suministrado
// por el proveedor. «Mes anterior» no es una referencia al informe anterior.
const reportWords = new Set(('eso ese esa este esta mismo misma igual informe reporte consulta resumen resultado ' +
  'cifra calculo mostraste diste sacaste calculaste enviaste mandaste acabas acabaste anterior ' +
  'reciente ultimo ultima penultimo penultima antepenultimo antepenultima').split(' '));
const referent = /\b(?:eso|ese|esa|mism[oa]|igual|mostraste|diste|sacaste|calculaste|enviaste|mandaste|acabas|acabaste|anterior|reciente|(?:ante)?penultim[oa]|ultim[oa])\b/;
export function mentionsReport(s: string) {
  return /\b(?:eso|ese|esa|mism[oa]|igual|reciente|(?:ante)?penultim[oa]|ultim[oa]) (?:mism[oa] )?(?:reporte|informe|consulta|resumen|resultado)\b/.test(s) ||
    /\b(?:reporte|informe|consulta|resumen|resultado) (?:anterior|previo|previa|(?:ante)?penultim[oa])\b/.test(s) ||
    /\b(?:mostraste|diste|sacaste|calculaste|enviaste|mandaste|acabas de (?:darme|mostrarme|pasarme))\b/.test(s);
}
function referenceOf(s: string) {
  if (!referent.test(s) || !terms(s).every(w => reportWords.has(w) || forms.has(w))) return;
  const positions = terms(s).filter(w => /^(?:anterior|reciente|(?:ante)?penultim[oa]|ultim[oa])$/.test(w));
  if (positions.length > 1 || (positions.length && !mentionsReport(s))) return;
  if (positions[0]?.startsWith('antepenultim')) return 2;
  if (positions[0]?.startsWith('penultim') || positions[0] === 'anterior') return 1;
  return 0;
}

const dates = new Map([
  ['el mes que paso','mes pasado'], ['el mes que termino','mes pasado'], ['mes previo','mes pasado'],
  ['el mes previo','mes pasado'], ['el mes que corre','este mes hasta hoy'],
  ['lo corrido del mes','este mes hasta hoy'], ['en lo corrido del mes','este mes hasta hoy'],
  ['el ano que paso','ano pasado'], ['el ano que termino','ano pasado'], ['ano previo','ano pasado'],
]);

// Reemplazar exclusivamente una expresión temporal completa ya acreditada.
// Conserva el resto para detectar una segunda fecha, una negación o un filtro.
export function alignPeriod(s: string, evidence?: ReadEvidence) {
  const phrase = evidence?.period && cleaned(evidence.period);
  const canonical = phrase && dates.get(phrase);
  return canonical ? s.replace(phrase,canonical) : s;
}

export type GroundedRead = {
  text: string;
  reference?: number;
  period?: string;
  target?: string;
  tool?: ReadTool;
};

// La segunda interpretación se arma una sola vez en memoria. Las citas se
// pueden presentar en cualquier orden. Las restricciones no reconocidas se
// dejan al analizador original, nunca se quitan del alcance para que encaje.
export function groundRead(s: string, tools: ReadTool[], evidence?: ReadEvidence): GroundedRead | undefined {
  if (!evidence || !tools.length || s.length > 700 || s.startsWith('/') || singleContinuation(s)) return;
  const subject = cleaned(evidence.subject);
  const reference = cleaned(evidence.reference);
  const period = cleaned(evidence.period);
  const currency = cleaned(evidence.currency);
  if (!reference && !subject) return;
  let rest = s;
  for (const part of [subject, reference, period, currency]) {
    if (!part) continue;
    const pos = rest.indexOf(part);
    if (pos < 0 || /[\p{L}\p{N}_]/u.test(rest[pos-1] ?? '') ||
        /[\p{L}\p{N}_]/u.test(rest[pos+part.length] ?? '')) return;
    rest = rest.slice(0,pos) + ' ' + rest.slice(pos+part.length);
  }
  const index = reference ? referenceOf(reference) : undefined;
  if (reference && (index === undefined || !neutral(rest))) return;
  const time = dates.get(period) ?? period;
  if (time && (removePeriod(time) === time || !neutral(removePeriod(time)))) return;
  const tool = tools.includes('market_spend') ? 'market_spend' : tools[0];
  const noun = subject ? subjectOf(subject,tool) : undefined;
  if (subject && !noun) return;
  if (currency && !currency.match(coin)) return;
  let target: string | undefined;
  if (currency) {
    const conversion = reportConversion(currency);
    target = conversion?.target;
    if (!conversion && (!neutral(currency.replace(coin,' ')) || [...currency.matchAll(coin)].length !== 1)) return;
  }
  if (reference) {
    if (noun && noun !== 'gastos') return;
    if (tools.length > 1 && !(target && tools.every(k => k === 'market_spend' || k === 'summary'))) return;
    let denomination = currency;
    // El proveedor puede citar solo «pesos» de «en pesos». Conservar la
    // preposición evita transformar la pregunta por el destino en un filtro.
    if (currency && !target && !/^(?:en|a) /.test(currency)) {
      const marker = /\b(en|a) $/.exec(s.slice(0,s.indexOf(currency)));
      if (!marker) throw new Clarify('¿Quieres convertir todos los gastos o filtrar una sola moneda?');
      denomination = marker[1] + ' ' + currency;
    }
    return {text:['lo mismo',time,denomination].filter(Boolean).join(' '), reference:index, period:time, target,
      tool:noun ? 'spend' : undefined};
  }
  if (!noun || tools.length !== 1 || (target && noun !== 'gastos')) return;
  // Mantener íntegro el filtro. El resolutor de entidades comprobará en la
  // organización incluso los nombres que parezcan palabras comunes.
  const tail = rest.replace(/\s+/g,' ').trim();
  const names = /\b(?:en|cuenta|categoria|subcategoria|etiqueta|proyecto|usuario|autor|excluye)\b/.exec(tail);
  const filter = names ? tail.slice(names.index) : '';
  if (!neutral(names ? tail.slice(0,names.index) : tail)) return;
  if (filter && /\b(?:no|ni|o|solo|sin|excepto|registra|aprueba|paga|anota|borra)\b/.test(filter)) return;
  const denomination = target ? currency.replace(/^todo (?:en|a) /,'convertido a ') : currency;
  return {text:[noun,filter,time,denomination].filter(Boolean).join(' '),period:time,target,tool};
}

export function verifyRead(proposal: GroundedRead, q: Query, last: Context | undefined, now: Date) {
  if (proposal.reference !== undefined) {
    if (!last) throw new Clarify('¿Qué informe quieres repetir? Indica el período y la consulta completa.');
    if (last.kind !== q.kind || (proposal.tool && proposal.tool !== last.kind)) {
      throw new Clarify('El informe anterior era de otro tipo. Indica qué quieres consultar y de qué período.');
    }
  } else if (proposal.tool !== reportTool(q)) {
    throw new Clarify('¿Qué informe quieres consultar? Precisa el tipo de movimiento y la moneda.');
  }
  if (proposal.target && q.filters.reportCurrency !== proposal.target &&
      !(last?.filters.currency === proposal.target && q.filters.currency === proposal.target)) {
    throw new Clarify('¿Quieres convertir todos los gastos o filtrar una sola moneda?');
  }
  if (proposal.period) {
    const expected = parsePeriod(proposal.period,now,last?.range).span;
    if (!expected || q.range.from !== expected.from || q.range.to !== expected.to) {
      throw new Clarify('Indica un único período para el informe.');
    }
  }
}
