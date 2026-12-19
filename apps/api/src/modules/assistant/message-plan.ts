import { object, valid } from './configuration';
import { Interpretation, normalize, parseInterpretation } from './operations';

// Las lecturas son citas del usuario. El proveedor no elige métodos, identificadores ni argumentos de servicios.
function separate(text: string, raw: unknown[]) {
  const source = text.normalize('NFC');
  const reads: string[] = [];
  const remainder: string[] = [];
  let cursor = 0;
  for (const item of raw) {
    valid(typeof item === 'string' && !!item.trim() && item.length <= 700);
    const quote = item.normalize('NFC').trim();
    const start = source.indexOf(quote, cursor);
    const end = start + quote.length;
    valid(start >= cursor && !/[\p{L}\p{N}_]/u.test(source[start - 1] ?? '') &&
      !/[\p{L}\p{N}_]/u.test(source[end] ?? ''));
    remainder.push(source.slice(cursor, start));
    reads.push(quote);
    cursor = end;
  }
  remainder.push(source.slice(cursor));
  // Evitar unir cifras o frases que estaban separadas por una consulta.
  return { reads, evidence: remainder.join(' ; ').trim() };
}

const uncertain = /\b(?:creo que|no (?:estoy|estamos) segur[oa]s?|tal vez|quizas?|posiblemente|puede que|me parece que)\b/;

export function parseMessagePlan(input: unknown, text: string): Interpretation {
  valid(object(input) && Object.keys(input).length === 3 && Array.isArray(input.reads) &&
    input.reads.length <= 6 && Array.isArray(input.operations));
  const { reads, evidence } = separate(text, input.reads);
  if (input.intent === 'READ') {
    valid(!input.operations.length && reads.length > 0);
    // Con una pregunta se conserva todo el contexto, incluso si el modelo omitió el tema al citarla.
    return { intent: 'READ', operations: [], reads: reads.length === 1 ? [text] : reads };
  }
  valid(!reads.length || (input.operations.length && /[\p{L}\p{N}]/u.test(evidence)));
  const plan = parseInterpretation({ intent: input.intent, operations: input.operations }, evidence);
  if (plan.intent === 'NEW' && plan.operations.length === 1 && uncertain.test(normalize(evidence))) {
    // Si se omitió la señal de duda, pedir verificación del motivo antes de enviarlo.
    const op = plan.operations[0].operation;
    if (op.fields.kind === 'EXPENSE' && op.fields.description && !op.ambiguous.length) {
      op.ambiguous.push('description');
    }
  }
  return { ...plan, reads };
}
