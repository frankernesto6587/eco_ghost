import type { Operation } from './operations';

const label = /(?:^|\s)(?:(?:pon|escribe|ponle|usa|deja) (?:en |como )?(?:la |el )?)?(?:descripci[oó]n|concepto)(?: (?:pon|escribe|ser[aá]|es))?[:\s]+$/iu;
const reporting = /^(?:(?:ayer|hoy|anteayer)[, ]+)?(?:(?:se me olvid[oó]|olvid[eé]|me falt[oó]) )?(?:registra(?:r|me)?|an[oó]ta(?:r|me)?|apunta(?:r|me)?|reporta(?:r|me)?|agrega(?:r|me)?)\s+(?:(?:el|un) gasto (?:de|por) )?/iu;
const instruction = /(?:^|[.,; ]+)(?:y )?(?:(?:eso|esto) (?:es|va) (?:por |en )?)?(?:(?:en |con )(?:la |el )?|la )?(?:sub)?categor[ií]a\b/iu;
const fieldLabel = /(?:^|[.,; ]+)(?:y )?(?:la |el )?(?:cuenta|fecha|moneda|nota|etiqueta|proyecto)\s*(?::|es\b)/iu;
const instructionVerb = /(?:^|[.,; ]+)(?:y )?(?:ponlo|ponla|clasif[ií]calo|c[aá]rgalo|an[oó]talo|agr[eé]galo|reg[ií]stralo|pon (?:en|como)|usa la cuenta)\b/iu;

/** Solo recorta la cita comprobada. Las instrucciones nunca se ejecutan ni completan otros campos. */
export function reviewExpenseConcept(op: Operation, source: string) {
  const { fields, ambiguous } = op;
  const quote = fields.description;
  if (fields.kind !== 'EXPENSE' || !quote || ambiguous.includes('description')) return;
  const pos = source.toLowerCase().indexOf(quote.toLowerCase());
  const prefix = pos < 0 ? '' : source.slice(Math.max(0, pos - 70), pos).replace(/[«"“]$/, '');
  // Un título elegido expresamente tiene prioridad sobre la limpieza del dictado.
  if (label.test(prefix)) return;
  let concept = quote.replace(reporting, '');
  const spoken = concept !== quote || /\bque (?:compr[eé]|compramos|pagu[eé]) para\b/iu.test(concept);
  for (const boundary of [instruction, instructionVerb, fieldLabel]) {
    const index = concept.search(boundary);
    if (index >= 0) concept = concept.slice(0, index);
  }
  if (fields.amount) {
    const index = concept.search(/(?:^|[.,; ]+)(?:y )?(?:(?:me |nos )?(?:cost[oó]|costaron|sali[oó] en)|por un importe de)\s+/iu);
    if (index >= 0) concept = concept.slice(0, index);
    // Conservar cantidades de artículos («4 tejas») salvo que también conste la divisa
    // o una instrucción explícita de registro delimite el importe.
    if (concept.startsWith(fields.amount + ' ') &&
        (spoken || (fields.currency && concept.startsWith(fields.amount + ' ' + fields.currency + ' ')))) {
      concept = concept.slice(fields.amount.length).trim();
      if (fields.currency && concept.startsWith(fields.currency + ' ')) concept = concept.slice(fields.currency.length).trim();
      concept = concept.replace(/^(?:de|en|por) /iu, '');
    }
  }
  if (spoken) concept = concept.replace(/^(?:un|una) /iu, '').replace(/ que (?:compr[eé]|compramos|pagu[eé]) para /iu, ' para ');
  if (concept === quote) return;
  concept = concept.replace(/[.,;\s]+$/u, '').trim();
  if (!concept || !/\p{L}/u.test(concept)) {
    delete fields.description;
    ambiguous.push('description');
    return;
  }
  fields.description = concept.charAt(0).toUpperCase() + concept.slice(1);
}
