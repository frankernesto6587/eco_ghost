import { currency } from '../capabilities';
import { normalize } from '../operations';
import { Clarify } from './period';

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
    throw new Clarify('Para consolidar gastos uso las tasas históricas de Eco. Para una tasa fija pide una simulación.');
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
