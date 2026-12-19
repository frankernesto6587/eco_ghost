import { dayKey, resolveRange } from '../../../common/date-range.util';
import { currency } from '../capabilities';
import { coin, reportConversion, validateCurrencies } from './consolidation';
import type { Context, Query } from './intent';
import { Clarify, current, monthToDate, Period, removePeriod } from './period';

const correction = /^(?:y )?(?:no[, ]+)?(?:o sea|es decir|me (?:refiero|referia) (?:a|al)|quise decir|queria decir|digo|mas bien|hablo de|te decia|te digo|no(?=[, ]+(?:de |en |este |el mes|los gastos)))\b[,:. ]*/;
const ask = /(?:dime|dame|muestrame|pasame|haz(?:me)?|manda(?:me)?|envia(?:me)?|reenviame|repite(?:me)?|quiero|quisiera|(?:(?:me )?puedes|vuelve a) (?:mandar|enviar|dar|mostrar|hacer)(?:me)?)/;
const reference = /(?:lo mismo|igual|(?:el mismo|(?:ese|este)(?: mismo)?) (?:informe|reporte|resumen)|(?:la misma|(?:esa|esta)(?: misma)?) (?:consulta|pregunta))\b[,.: ]*/;
const repeating = new RegExp('^(?:y |ahora )?(?:por favor[, ]+)?(?:' + ask.source + ' )?(?:exactamente )?' + reference.source);
const conversionReference = /^(?:y |ahora )?(?:conviertelo|conviertemelo|pasalo|pasamelo|expresalo|convierte(?:me)? todo(?= (?:a|en) ))\b/;
const progress = /\b(?:(?:por |en )?cuanto (?:voy|vamos|llevo|llevamos|va)(?: gastad[oa]s?)?|como (?:voy|vamos)|por donde (?:voy|vamos)|hasta ahora|hasta la fecha)\b/;
const abbreviated = /^(?:y |pero |ahora )?(?:en |para )?(este|esta)(?: tambien)?$/;
const lead = /^(?:a ver|esta vez|entonces|bueno)[, ]+(?=(?:y |para |en |este |lo mismo|lo que va |dime |por cuanto|cuanto ))/;
const differentAction = /\b(?:(?:registra|paga)(?!d[oa]s?\b)\w*|reporta\w*|anota\w*|apunta\w*|agrega\w*|guarda\w*|elimina\w*|borra\w*|aprueba\w*|rechaza\w*|corrige\w*|modifica\w*|edita\w*|avisa\w*|recuerda\w*|transfiere\w*|compre|gaste \d+|ingrese \d+)\b/;
const repeatReport = /^(?:y )?(?:retoma|repite|vuelve a|muestra(?:me)?|dame) (?:el |la |al )?(?:informe|consulta|reporte|pregunta) (anterior|previo|previa|penultim[oa]|antepenultim[oa])$/;
const needContext = 'Indica la consulta completa para recuperar el contexto. Por ejemplo, «gastos de este mes convertidos a USD».';
const needPeriod = '¿De qué período hablamos? Indica el día, la semana, el mes o el año.';

export function calendarUnit(range: Period, now: Date) {
  const day = dayKey(now);
  if (range.from.endsWith('-01-01') && range.to.endsWith('-12-31') && range.from.slice(0,4) === range.to.slice(0,4)) return 'year';
  const r = resolveRange(range.from, range.to);
  if (r.isFullMonth || range.from === current(now).from && range.to === day && r.days > 1) return 'month';
  if (r.days === 7 && new Date(range.from).getUTCDay() === 1) return 'week';
  if (r.days === 1) return 'day';
  return 'range';
}

// Una referencia a un informe es distinta de «el anterior» (período anterior).
export function reportIndex(s: string) {
  const found = repeatReport.exec(s);
  return found ? (found[1].startsWith('antepenultim') ? 2 : 1) : 0;
}

function fragment(s: string) {
  return s.replace(lead,'').replace(correction,'').replace(repeating,'').replace(progress,' ')
    .replace(/[,.]+/g,' ').replace(/\s+/g,' ').trim().replace(/^y$/,'');
}

export function sameReport(s: string) {
  const text = s.replace(lead,'').replace(correction,'');
  return !differentAction.test(s) && (repeating.test(text) || conversionReference.test(text));
}

export function convertedReport(s: string) {
  if (sameReport(s)) return reportConversion(s.replace(lead,'').replace(correction,'').replace(repeating,''));
}

export function followUpCue(s: string) {
  return !differentAction.test(s) && (correction.test(s) || repeating.test(s) || conversionReference.test(s) || progress.test(s) || lead.test(s) ||
    abbreviated.test(fragment(s)) || repeatReport.test(s) || /^(?:y |ahora |el anterior|el mes |este mes|lo que va |mes en curso|solo |excluye |sin |en |por |cual fue el mayor)/.test(s));
}

// Solo en frases inequívocas se puede recuperar una lectura aunque el proveedor
// separe la pregunta por las pausas del audio o la confunda con un formulario.
export function singleContinuation(s: string) {
  if (!followUpCue(s) || s.length > 700 || /[;/\n]|\d/.test(s.replace(/\b20\d\d\b/g,''))) return false;
  try {
    if (convertedReport(s)) return true;
  } catch (e) {
    if (e instanceof Clarify) return false;
    throw e;
  }
  if (s.length > 240) return false;
  if (repeatReport.test(s) || abbreviated.test(fragment(s)) || (progress.test(s) && !fragment(s))) return true;
  const words = s.replace(lead,'').replace(correction,'').replace(repeating,'').replace(progress,' ').replace(coin,' ')
    .replace(/[.,]/g,' ').trim().split(/\s+/);
  if (!words[0]) return repeating.test(s);
  return words.every(w => /^(?:y|los|las|el|la|de|del|a|en|por|para|este|esta|ese|esa|mes|semana|ano|pasad[oa]|anterior|actual|curso|ya|estamos|que|va|lo|ahora|hasta|hoy|ayer|gastos|ingresos|total|enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre|20\d\d)$/.test(w))
    && !/\by\b/.test(words.slice(1).join(' '));
}

export function runningMonth(s: string) {
  return monthToDate.test(s) || progress.test(s) &&
    (abbreviated.test(fragment(s)) || !fragment(s) || /\b(?:este mes|mes actual)\b/.test(s));
}

type Turn = { text: string; inherit: boolean; target?: string; monthSoFar?: boolean; periodText?: string };
/** Replantear la lectura con las referencias del usuario antes de resolver filtros.
 * Los identificadores y los importes nunca proceden del modelo. */
export function resolveTurn(s: string, last: Context | undefined, now: Date): Turn {
  const plain = {text:s,inherit:false};
  if (!followUpCue(s)) return plain;
  if (reportIndex(s)) {
    if (!last) throw new Clarify('No encuentro ese informe reciente. Indica la consulta completa.');
    return {text:'y el mismo informe',inherit:true};
  }
  const fix = correction.test(s);
  let text = s.replace(lead,'').replace(correction,'');
  const repeat = repeating.test(text);
  if (sameReport(s)) {
    if (!last) throw new Clarify(needContext);
    text = text.replace(repeating,'');
    const converted = reportConversion(text);
    if (converted) {
      if (last.kind !== 'spend' || (last.filters.side && last.filters.side !== 'EXPENSE')) {
        throw new Clarify('Para convertir gastos, indica el informe de gastos y su período.');
      }
      if (last.filters.currency && converted.included.some(code => code !== last.filters.currency)) {
        throw new Clarify('El informe anterior filtra otra moneda de origen. Indica qué gastos quieres convertir.');
      }
      return {text:'y el mismo informe',inherit:true,target:converted.target,periodText:text,monthSoFar:monthToDate.test(text)};
    }
    validateCurrencies(text);
    const currencies = [...text.matchAll(coin)];
    if (currencies.length === 1 && /\b(?:en|a) $/.test(text.slice(0,currencies[0].index))) {
      if (!last.filters.reportCurrency || last.kind !== 'spend') {
        throw new Clarify('¿Quieres filtrar los gastos de esa moneda o convertir todo el gasto a ella?');
      }
      const dates = text.replace(coin,' ').replace(/[, ]+/g,' ').trim();
      const rest = removePeriod(dates).replace(/\b(?:de|del|el|en|a|pero|para)\b/g,'').trim();
      if (rest) throw new Clarify('Indica la moneda de destino y el período. Para otro filtro, envía una consulta aparte.');
      return {text:'y el mismo informe '+dates,inherit:true,target:currency(currencies[0][0]),monthSoFar:monthToDate.test(dates)};
    }
    if (currencies.length > 1) throw new Clarify('Indica una sola moneda de destino para repetir el informe.');
    if (!text) text = 'el mismo informe';
  }
  const rest = fragment(s);
  const short = abbreviated.exec(rest);
  const running = progress.test(s);
  const explicitSpend = /\bgastad[oa]s?\b/.test(s);
  if (short || (running && !rest)) {
    if (explicitSpend && !short && (!last || last.kind !== 'spend')) {
      return {text:'gastos este mes hasta hoy',inherit:false,monthSoFar:true};
    }
    if (!last) throw new Clarify(needContext);
    const unit = calendarUnit(last.range,now);
    if (unit === 'month' && short?.[1] !== 'esta') {
      const subject = explicitSpend ? 'y gastos' : 'y';
      return {text:subject+(running ? ' este mes hasta hoy' : ' este mes'),inherit:true,monthSoFar:running};
    }
    if (unit === 'week' && short?.[1] !== 'este') return {text:'y esta semana',inherit:true};
    if (unit === 'year' && short?.[1] !== 'esta' && !running) return {text:'y este ano',inherit:true};
    throw new Clarify(needPeriod);
  }
  if (/^(?:y )?el (anterior|pasado)$/.test(text) && last && calendarUnit(last.range,now) === 'month' &&
      last.range.from === current(now).from) {
    return {text:'y el mes pasado',inherit:true};
  }
  if (/^(?:y )?(?:el pasado|ahora|ese|eso)$/.test(text)) throw new Clarify(needPeriod);
  const monthSoFar = runningMonth(s);
  if (running && monthSoFar && !monthToDate.test(s)) {
    text = text.replace(progress,explicitSpend ? ' gastos ' : ' ').replace(/\b(?:este mes|mes actual)\b/,'este mes hasta hoy');
  }
  text = text.replace(/\b(?:en )?lo que va de(?:l| este)? mes(?: en curso)?\b/,'este mes hasta hoy')
    .replace(/[, ]+$/,'').replace(/\s+/g,' ').trim();
  if (!text) throw new Clarify(needContext);
  const inherit = repeat || fix || monthSoFar || lead.test(s);
  return {text:inherit && !text.startsWith('y ') ? 'y '+text : text,inherit,monthSoFar};
}

// La fecha y la divisa se comprueban antes de acceder al libro. Una interpretación
// insuficiente nunca debe repetir silenciosamente el importe anterior.
export function verifyTurn(turn: Turn, q: Query, last: Context | undefined, now: Date) {
  if (turn.monthSoFar && (q.range.from !== current(now).from || q.range.to !== dayKey(now))) throw new Clarify(needPeriod);
  if (turn.target && (q.kind !== 'spend' || (q.filters.reportCurrency ?? q.filters.currency) !== turn.target ||
      q.filters.currency !== last?.filters.currency)) throw new Clarify('Precisa la moneda del informe.');
}
