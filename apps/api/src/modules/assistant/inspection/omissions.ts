import { money } from '../operations';
import { Hypothesis, line } from './evidence';
import type { ExpenseRange } from './intent';

/**
 * B es el libro aprobado y F el físico. Si el gasto E duplicó el pago de
 * un cambio, el libro hipotético es B + E. Solo si la única otra diferencia
 * son gastos omitidos se cumple G = B + E − F. Nunca se suma la otra divisa.
 */
export function omittedExpenseScenarios(
  registered: number, physical: number, currency: string, candidates: Hypothesis[], stated?: ExpenseRange,
) {
  const payments = candidates.filter((h) => h.fxPayment);
  if (!payments.length && !stated) return [];
  const fmt = (n: number) => money(n) + ' ' + currency;
  const lines = ['Escenarios si el resto del descuadre se debe solo a gastos sin anotar.'];
  if (stated) {
    const range = stated.max === undefined ? 'desde ' + fmt(stated.min)
      : stated.min === stated.max ? fmt(stated.min) : 'entre ' + fmt(stated.min) + ' y ' + fmt(stated.max);
    lines.push('Gastos sin anotar según tu estimación · ' + range + '.');
  }
  function scenario(book: number) {
    const needed = book - physical;
    lines.push(needed < 0
      ? 'El físico supera al libro en ' + fmt(-needed) + '. Gastos omitidos por sí solos no encajan.'
      : 'Gasto por justificar · ' + fmt(needed) + '.');
    if (!stated) return;
    if (needed < stated.min) {
      lines.push('Con el mínimo declarado haría falta otra entrada neta de ' + fmt(stated.min - needed) + ' como mínimo.');
    } else if (stated.max !== undefined && needed > stated.max) {
      lines.push('Aun con el máximo declarado faltarían salidas por ' + fmt(needed - stated.max) + ' como mínimo.');
    } else lines.push('Compatible con tu estimación. Falta verificar los comprobantes.');
  }
  lines.push('Sin suponer duplicados');
  scenario(registered);
  for (const h of payments.slice(0, 3)) {
    const { expense, exchange } = h.fxPayment!;
    lines.push(
      'Si fue un solo pago · posible duplicado de confianza media',
      'Gasto · ' + line(expense),
      'Cambio · ' + line(exchange),
      'Si el cambio es correcto y sobra el gasto, el libro sería ' + fmt(registered + h.delta) + '.',
    );
    scenario(registered + h.delta);
  }
  if (payments.length > 1) lines.push('Se evalúa cada par por separado, hasta tres pares. No se suman supuestos.');
  if (!payments.length) lines.push('Sin un par gasto/cambio aprobado con evidencia suficiente en la muestra.');
  return lines;
}
