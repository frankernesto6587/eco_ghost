import { currency } from '../capabilities';
import { normalize } from '../operations';
import { Clarify, removePeriod } from './period';

export const coin = /\b(usd|dolar(?:es)?|fulas?|eur|euros?|cup|mn|pesos cubanos|pesos?|moneda nacional|mlc|usdt)\b/g;

export function validateCurrencies(s: string) {
  if (/\b(?:pesos?|fulas?|dolares?|euros?) (?:mexicanos|dominicanos|canadienses|argentinos|chilenos|colombianos)\b/.test(s) ||
      /\b(?:cad|mxn|brl|gbp|btc|cny|rub|cop|ars)\b/.test(s)) {
    throw new Clarify('Indica una moneda de Eco, por ejemplo MN, USD o EUR.');
  }
}

export const spending = /\b(?:gast[oe]s?|gastamos|gastado|gastar|egresos?)\b/;
const conversion = /\b(?:convertid[oa]s?|convirtiendo|convertir(?:lo|los)?|convierte(?:lo|los|me)?|consolidad[oa]s?|unificad[oa]s?|expresad[oa]s?|equivalente|(?<!mes )pasad[oa]s?(?= a )|pasando)\b/;
const rates = /\b(?:con |usando |segun |aplicando |a |al )?(?:las? |el |los )?(?:tasas?(?: de cambio)?|tipos? de cambio)(?: del dia| de cada dia| diarias?| historicas?| de mercado)?\b/;
export const allCurrencies = /\b(?:en |de )?(?:todas las|distintas|varias|otras) (?:monedas|divisas)\b/;
export const nativeOnly = /\b(?:sin convertir|sin conversion|nativ[oa]s?)\b/;
const include = /\b(?:teniendo en cuenta|tomando en cuenta|ten en cuenta|incluyendo|incluid[oa]s?|incluye|sumando|contando|considerando|convirtiendo|pasando|junto con)\b(?: tambien)?(?: (?:todo )?(?:lo (?:que (?:he )?(?:gast(?:e|amos|ado)|pague)|gastado|pagado|de)|(?:los |mis )?(?:otros )?gastos(?: realizados)?))?\b/;
const explicitRate = /\b(?:tasas?(?: de cambio)?|tipo de cambio) (?:de |a )?(?:\d+|actual\w*|promedio|fij[ao]s?|hoy|ayer)\b|\b(?:a|por) \d+(?:[.,]\d+)? (?:pesos|mn|cup) por\b/;
const unclear = 'Indica una sola moneda de destino, por ejemplo «gastos convertidos a USD».';
const historical = 'Para consolidar gastos uso las tasas históricas de Eco. Para una tasa fija pide una simulación.';

// En «ese mismo informe» ya conocemos el conjunto de gastos. Una explicación
// de cómo valorar algunos de ellos no debe convertirse en un filtro de origen.
const aggregate = /\b(?:todo|todos los gastos|todas las (?:monedas|divisas))\b/;
const daily = /\b(?:tasas?(?: de cambio)?|tipos? de cambio|relacion del? cambio|cambio) (?:del dia|de (?:ese|esa|cada) (?:dia|gasto|fecha|operacion|compra)|diarias?|historicas?)\b/;
const translated = /\b(?:conviertelo|conviertemelo|pasalo|pasamelo|pasar(?:lo)?|consolida(?:do|lo|me)?|unifica(?:do|lo|me)?|expresalo|todo (?:en|a))\b/;
const spent = /\blo (?:que (?:(?:haya|he|habia|hayamos|hemos) )?(?:gastado|gaste|gastamos|pagado|pague)|gastado|pagado)\b/g;
const inclusion = /\b(?:incluye|incluyendo|sumando|contando|incluso|tambien)(?: (?:lo|los gastos))?/;
const example = new RegExp('(?:' + spent.source + '|' + inclusion.source + ') (?:en |de )?$');
const scopeChange = 'Para conservar el informe, indica solo la moneda de destino y el período. Pide otros filtros por separado.';

/** El texto recibido es lo que sigue a la referencia a un informe. Solo se
 * admite una conversión inequívoca. El resto se valida antes de conservar el
 * alcance original, sin descartar instrucciones, filtros o importes extra. */
export function reportConversion(text: string) {
  const s = normalize(text).replace(/[¿?¡!]/g,'').replace(/[,.]/g,' ').replace(/\bo sea\b/g,' ')
    .replace(/\bdolar(?:es)? estadounidenses?\b/g,'usd').replace(/\bpeso cubano\b/g,'mn')
    .replace(/\s+/g,' ').trim();
  if (!conversion.test(s) && !translated.test(s) && !daily.test(s) && !rates.test(s)) return;
  validateCurrencies(s);
  if (explicitRate.test(s) || /\b(?:cambio|tasa) (?:de |a )?(?:hoy|ayer|actual\w*|promedio|fij[ao]s?|\d+)\b/.test(s)) {
    throw new Clarify(historical);
  }
  if (nativeOnly.test(s) || /\b(?:o|u|no|ni|sin|solo|unicamente|excepto|excluy\w*)\b/.test(s)) throw new Clarify(unclear);
  const destinations = new Set<string>();
  const included = new Set<string>();
  for (const mention of s.matchAll(coin)) {
    const prefix = s.slice(0,mention.index);
    const code = currency(mention[0]);
    // «Todo lo que gasté en MN convertido a USD» sí puede restringir el
    // origen. No ampliar su alcance como si MN fuera una mera explicación.
    if (example.test(prefix)) {
      if (!destinations.size || (!aggregate.test(s) && !include.test(prefix))) throw new Clarify(scopeChange);
      included.add(code);
    } else if (/\bgastos? en $/.test(prefix)) throw new Clarify(scopeChange);
    else if (/\b(?:a|en) $/.test(prefix)) destinations.add(code);
    else throw new Clarify(unclear);
  }
  if (destinations.size !== 1) throw new Clarify(unclear);

  if (/\by (?:los )?gastos?\b/.test(s)) throw new Clarify(scopeChange);
  const remaining = removePeriod(s).replace(coin,' ').replace(daily,' ').replace(rates,' ').replace(spent,' ')
    .replace(conversion,' ').replace(translated,' ')
    .replace(/\b(?:de|del|a|al|en|con|para|por|que|pero|y|un|una|el|la|los|las|lo|ese|esa|cada|tambien|favor)\b/g,' ')
    .replace(/\b(?:todo|todos|todas|monedas|divisas|gastos?|resumen|total|suma|tener|obtener|ver|saber|tenga|incluye|incluyendo|sumando|contando|incluso|usando|segun|aplicando)\b/g,' ')
    .trim();
  if (remaining) throw new Clarify(scopeChange);
  return {target:[...destinations][0], included:[...included]};
}

/** «En USD» es un filtro nativo. Para cambiar la unidad del informe debe haber
 * una petición de conversión, una tasa o una inclusión explícita de otras monedas. */
export function consolidation(text: string, followSpend = false) {
  const s = normalize(text).replace(/[¿?¡!]/g, '').replace(/[,.]\s+/g, ' ').trim();
  if ((!spending.test(s) && !(followSpend && conversion.test(s))) ||
      /^(?:registra|anota|agrega|corrige|paga|edita|guarda|borra|a que tasa)\b/.test(s) ||
      /\b(?:si|simula\w*|hipotetic\w*)\b/.test(s)) return;
  if (nativeOnly.test(s)) {
    const rest = s.replace(nativeOnly, '');
    if (rates.test(rest) || conversion.test(rest)) throw new Clarify(unclear);
    return;
  }
  const converts = conversion.test(s);
  const mentions = [...s.matchAll(coin)].map(m => ({
    code: currency(m[0]), at: m.index!, prefix: s.slice(0, m.index),
  }));
  const inclusion = s.search(include);
  const expands = inclusion >= 0 && mentions.some(m => m.at < inclusion) &&
    mentions.some(m => m.at > inclusion);
  const all = allCurrencies.test(s);
  const directional = mentions.filter(m => /\ba $/.test(m.prefix) ||
    conversion.test(/\b(\w+) en $/.exec(m.prefix)?.[1] ?? ''));
  if (!converts && !rates.test(s) && !expands && !(all && mentions.length) &&
      !directional.length) return;
  validateCurrencies(s);
  if (explicitRate.test(s)) {
    throw new Clarify(historical);
  }
  if (/\b(?:no convertir|o)\b/.test(s)) throw new Clarify(unclear);

  // Con «incluyendo lo gastado en MN» el primer importe abarca todas las
  // monedas. En «los gastos en MN convertidos a USD», MN sí limita el origen.
  const candidates = expands ? mentions.filter(m => m.at < inclusion) : mentions;
  const directed = directional.filter(m => candidates.includes(m));
  const destinations = directed.length ? directed : candidates.filter(m =>
    /\b(?:en|equivalente|total) $/.test(m.prefix));
  if (destinations.length !== 1 || directional.some(m => m.code !== destinations[0].code) ||
      (inclusion >= 0 && !directional.length && destinations[0].at > inclusion) ||
      (converts && !conversion.test(destinations[0].prefix) && !expands && !all)) throw new Clarify(unclear);
  const target = destinations[0];
  const sources = candidates.filter(m => m !== target);
  if (sources.some(m => m.at > target.at && !/\bgastos? en $/.test(m.prefix)) || (all && sources.length > 0) ||
      new Set(sources.map(m => m.code)).size > 1) {
    throw new Clarify('Precisa una moneda de origen o indica que quieres convertir todas las monedas.');
  }
  if (sources.some(m => m.code === target.code)) throw new Clarify(unclear);

  // Dejar los nombres y fechas para los resolutores existentes. La locución
  // «teniendo en cuenta» no identifica una cuenta del catálogo.
  const filterText = s
    // Conservar la moneda del origen si forma parte de un nombre como «Caja MN».
    .replace(coin, (value, _name, at) => sources.some(m => m.at === at) ? value : ' ')
    .replace(include, ' ')
    .replace(rates, ' ')
    .replace(allCurrencies, ' ')
    .replace(conversion, ' ')
    .replace(/\b(?:todo|en total)\b/g, ' ')
    .replace(/\s+/g, ' ').trim();
  return { reportCurrency: target.code, currency: sources[0]?.code, filterText };
}

/** También valida el destino citado por el modelo antes de planificar una lectura. */
export function consolidationCurrency(text: string): string | undefined {
  return consolidation(text)?.reportCurrency;
}
