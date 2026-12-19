import { calculate, formatScaled, hasOperation, type NumberDraft } from './calculation';

const prefix = 'Importe · ';

function calculationLine(input: NumberDraft | null | undefined) {
  if (!hasOperation(input)) return '';
  const result = calculate(input);
  if (result.status !== 'valid') return '';
  const expression = input.trim().replace(/[\r\n]+/g, ' ');
  return `${prefix}${expression} = ${formatScaled(result.scaled, 2, false)}`;
}

function containsLine(text: string, calculation: string) {
  const index = text.indexOf(calculation);
  return index !== -1 && !/\d/.test(text.charAt(index + calculation.length));
}

/** Solo se sustituye el cálculo anterior. El resto de la nota se puede editar libremente. */
export function updateAmountNote(notes: string, previous: NumberDraft | null | undefined, next: NumberDraft) {
  const before = calculationLine(previous);
  const after = calculationLine(next);
  if (before === after) return notes;

  const lines = notes.split('\n');
  const index = before ? lines.findIndex((line) => containsLine(line, before)) : -1;
  if (index !== -1) {
    lines[index] = lines[index].replace(before, after);
    if (!lines[index]) lines.splice(index, 1);
    return lines.join('\n');
  }
  if (!after || lines.some((line) => containsLine(line, after))) return notes;
  return notes ? `${notes}\n${after}` : after;
}

/** Al reeditar, la referencia sigue siendo el importe guardado, incluso si se cambió la nota. */
export function transactionAmount(cents: number, notes?: string | null): NumberDraft {
  const value = cents / 100;
  const ending = ` = ${formatScaled(cents, 2, false)}`;
  for (const line of notes?.split('\n') ?? []) {
    const start = line.indexOf(prefix);
    if (start === -1) continue;
    const end = line.indexOf(ending, start + prefix.length);
    if (end === -1 || /\d/.test(line.charAt(end + ending.length))) continue;
    const expression = line.slice(start + prefix.length, end);
    if (calculationLine(expression) === line.slice(start, end + ending.length)) return expression;
  }
  return value;
}
