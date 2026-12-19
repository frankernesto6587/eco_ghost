import { normalize } from '../operations';
import { Clarify, removePeriod } from './period';

// Una pausa antes de «¿cuánto fue?» no separa el nombre de la compra de su pregunta.
const price = /\b(?:costos?|costes?|precios?|importe|valor)(?: unitario)? (?:de|del)\b/;
const purchased = /\b(?:compre|compramos|adquiri|adquirimos)\b/;
const paid = /\b(?:a |en )?cuanto (?:(?:me |nos )?(?:costo|costaron|salio|salieron|valio|valieron)|pague por|pagamos por)\b/;
const ask = /\b(?:(?:cuanto|cual) (?:fue|era|es|seria)|cuanto pague|dime (?:el |la )?(?:costo|coste|precio|importe|valor))\b/;
export const perUnit = /\b(?:cada (?:un[ao]|unidad)|por unidad|precio unitario|cada \w+)\b/;
export function purchaseQuestion(s: string) {
  if (/\b(?:ingresos?|transferencias?|deudas?|presupuestos?|cambios de moneda|tasas de cambio)\b/.test(s)) return false;
  return paid.test(s) || (ask.test(s) && (price.test(s) || purchased.test(s) || /\bprecio unitario\b/.test(s))) ||
    /^(?:y )?(?:cada (?:un[ao]|unidad)|por unidad|(?:el )?precio unitario)$/.test(s);
}

/** Texto efímero para buscar en descripciones. Nunca interpretarlo como patrón SQL. */
export function purchaseSubject(s: string) {
  const subject = removePeriod(s)
    .replace(/[,.¿?¡!]/g, ' ')
    .replace(/\s+/g, ' ').trim()
    .replace(/^(?:y |por favor |dame |recuerdame )+/, '')
    .replace(/\bdime (?=(?:(?:a |en )?cuanto|cual)\b)/, '')
    .replace(paid, ' ').replace(ask, ' ')
    .replace(price, ' ')
    .replace(/\b(?:que )?(?:compre|compramos|adquiri|adquirimos)\b/, ' ')
    .replace(/\s+/g, ' ').trim()
    .replace(/\b(?:cada (?:un[ao]|unidad)|por unidad|precio unitario)\b/g, ' ')
    .replace(/\s+/g, ' ').trim()
    .replace(/^(?:(?:de|del|por|el|la|los|las|un|una|unos|unas|cada) )+/, '')
    .replace(/ (?:en la|de la|el|del|de|en|por favor)$/, '').trim();
  if (!subject || subject === 'el') return undefined;
  if (subject.length < 2 || subject.length > 100 || !/^[a-z0-9]+(?:[ -][a-z0-9]+)*$/.test(subject) ||
      !/[a-z]/.test(subject) || /^(?:el|la|los|las|esto|eso|esa compra|mi compra|compra)$/.test(subject))
    throw new Clarify('Dime qué compraste y cuándo. Por ejemplo, «¿Cuánto costaron las tejas ayer?»');
  return subject;
}

export const purchaseWords = (description: string) => normalize(description).replace(/[^a-z0-9]+/g, ' ').trim();
export function matchPurchase(description: string, subject: string) {
  const words = ' ' + purchaseWords(description) + ' ';
  const term = subject.replace(/-/g, ' ');
  const forms = [term];
  if (/[aeiou]$/.test(term)) forms.push(term + 's');
  if (/[aeiou]s$/.test(term)) forms.push(term.slice(0, -1));
  for (const name of forms) {
    const offset = words.indexOf(' ' + name + ' ');
    if (offset >= 0) {
      const quantity = /^\d+ /.exec(name)?.[0] ?? '';
      return { name: name.slice(quantity.length), offset: offset + quantity.length };
    }
  }
}
