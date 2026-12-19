import { object, valid } from './configuration';
import { Interpretation, normalize, parseInterpretation, ReadEvidence, readFields } from './operations';
import { ReadTool, toolIds } from './read-catalog';
import { cleaned } from './queries/intent';
import { singleContinuation } from './queries/follow-up';
import { groundRead } from './queries/semantic-plan';
import { Clarify } from './queries/period';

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

function readSlots(value: unknown, question: string): ReadEvidence {
  valid(object(value) && Object.keys(value).length === readFields.length);
  const result: ReadEvidence = { subject:'', reference:'', period:'', currency:'' };
  const source = question.normalize('NFC');
  for (const key of readFields) {
    const raw = value[key];
    valid(typeof raw === 'string' && raw.length <= 180 && !/[\x00-\x1f]/.test(raw));
    if (!raw) continue;
    const phrase = raw.trim().normalize('NFC');
    valid(phrase.length > 0);
    // No aceptar «USD» por «USDT», «mes» por «meses» ni una cita de otra pregunta.
    let at = source.indexOf(phrase);
    while (at >= 0 && (/[\p{L}\p{N}_]/u.test(source[at-1] ?? '') ||
        /[\p{L}\p{N}_]/u.test(source[at+phrase.length] ?? ''))) at = source.indexOf(phrase,at+1);
    valid(at >= 0);
    result[key] = phrase;
  }
  return result;
}

// Reunir modificadores separados por una pausa únicamente cuando todas las
// citas forman una referencia con un solo período o destino comprobable.
function joinReading(text: string, hints: ReadEvidence[], tools: ReadTool[][]): Interpretation | undefined {
  if (text.length > 700 || hints.length < 2) return;
  const s = cleaned(text);
  if (singleContinuation(s)) return {intent:'READ',reads:[text],operations:[]};
  const merged: ReadEvidence = {subject:'',reference:'',period:'',currency:''};
  for (const key of readFields) {
    const parts = hints.map(h => h[key]).filter(Boolean);
    if (parts.length > 1) return;
    merged[key] = parts[0] ?? '';
  }
  if (!merged.reference || !(merged.period || merged.currency)) return;
  const selected = [...new Set(tools.flat().filter(t => t !== 'auto'))];
  if (selected.some(t => !['market_spend','summary','spend'].includes(t))) return;
  const plan: ReadTool[] = selected.length ? selected : ['auto'];
  try {
    const candidate = groundRead(s,plan,merged);
    if (candidate?.reference !== undefined && (candidate.target || candidate.period)) {
      return {intent:'READ',reads:[text],toolPlans:[plan],readEvidence:[merged],operations:[]};
    }
  } catch (e) {
    if (!(e instanceof Clarify)) throw e;
    // Mantener la consulta completa para aclarar un posible conflicto.
    return {intent:'READ',reads:[text],toolPlans:[plan],readEvidence:[merged],operations:[]};
  }
}

export function parseMessagePlan(input: unknown, text: string, version: 2 | 3 | 4 = 2): Interpretation {
  valid(object(input) && Object.keys(input).length === 3 && Array.isArray(input.reads) &&
    input.reads.length <= 6 && Array.isArray(input.operations));
  const toolPlans: ReadTool[][] = [];
  const readEvidence: ReadEvidence[] = [];
  const quotes = input.reads.map((read: unknown) => {
    if (version === 2) return read;
    valid(object(read) && Object.keys(read).length === (version === 4 ? 3 : 2) &&
      typeof read.quote === 'string' && read.quote.length <= 700 && Array.isArray(read.tools) &&
      read.tools.length >= 1 && read.tools.length <= 3 &&
      read.tools.every((k: unknown) => typeof k === 'string' && toolIds.some(id => k === id)) &&
      new Set(read.tools).size === read.tools.length &&
      (read.tools.length === 1 || !read.tools.includes('auto')));
    toolPlans.push(read.tools);
    if (version === 4) readEvidence.push(readSlots(read.evidence,read.quote));
    return read.quote;
  });
  valid(toolPlans.flat().length <= 6);
  const tools = toolPlans.length ? { toolPlans, ...(readEvidence.length && {readEvidence}) } : {};
  const { reads, evidence } = separate(text, quotes);
  if (input.intent === 'READ') {
    valid(!input.operations.length && reads.length > 0);
    const joined = joinReading(text,readEvidence,toolPlans);
    if (joined) return joined;
    // Con una pregunta se conserva todo el contexto, incluso si el modelo omitió el tema al citarla.
    return { intent: 'READ', operations: [], reads: reads.length === 1 ? [text] : reads, ...tools };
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
  return { ...plan, reads, ...tools };
}
