import { ReadTool, reportTool } from '../read-catalog';
import type { Query } from './intent';
import { Clarify } from './period';

// El modelo reconoce peticiones con fórmulas coloquiales. Los operandos, nombres
// y las fechas siguen saliendo del mensaje, nunca de un argumento del proveedor.
export function guidedQuestion(s: string, tools: ReadTool[], recognized: boolean) {
  if (!tools.length || tools.includes('auto') || tools.includes('inspection') || s.startsWith('/') ||
      /\b(?:aprueba|registra|apunta|anota|paga|edita|borra|elimina|rechaza|guarda|modifica|ignora)\b/.test(s)) return s;
  let question = s;
  if (tools.includes('spend') || tools.includes('market_spend')) {
    question = question.replace(/^cuanto (?:dinero )?se (?:me|nos) fue\b/, 'cuanto gaste');
  } else if (tools.includes('accounts')) {
    question = question.replace(/^con cuanto (?:dinero )?cuento\b/, 'cuanto tengo');
  } else if (tools.includes('breakdown')) {
    question = question.replace(/^en que se (?:me|nos) fue (?:el dinero|la plata)\b/, 'en que gaste');
  }
  if (!recognized && /\b(?:cuant\w*|dime|muestra\w*|revisa|consultar|saber|ver|puedes|calcula\w*|sacame|quisiera|necesito|informe)\b/.test(question)) {
    return 'dime ' + question;
  }
  return question;
}

export function verifyGuidance(query: Query, tools: ReadTool[], original: string, guided: string) {
  if (original !== guided && !tools.includes(reportTool(query))) {
    throw new Clarify('Hay más de una interpretación. Indica qué informe quieres y de qué período.');
  }
}

// Distintos informes sobre el mismo conjunto de gastos. El modelo puede proponer
// una combinación, pero cada paso necesita evidencia en la pregunta original.
const combinations = {
  spend: /\b(total|suma|cuanto|gastado)\b/,
  largest: /\b(mayor|mas (car[oa]|grande|alt[oa])|maximo)\b/,
  breakdown: /\b(desglose|desglosa\w*|por (categorias?|cuentas?|usuarios?|proyectos?))\b/,
  quality: /\b(sin (categoria|clasificar|categorizar)|calidad)\b/,
};
export function combine(q: Query, selected: ReadTool[], s: string): Query[] {
  if (selected.length < 2) return [q];
  if (q.filters.reportCurrency || q.compare || q.filters.side === 'INCOME' ||
      !Object.hasOwn(combinations, q.kind) || !/\b(gast[oe]s?|gastado|egresos?)\b/.test(s) ||
      !selected.includes(q.kind) || /\b(ingresos?|excepto|omite|pero|sin incluir)\b/.test(s) ||
      selected.some(k => !Object.hasOwn(combinations, k) || !combinations[k as keyof typeof combinations].test(s))) {
    throw new Clarify('Necesito separar esos informes. Pide cada uno con sus filtros y período.');
  }
  return selected.map(tool => {
    const filters = { ...q.filters, side: 'EXPENSE' as const };
    if (tool !== 'breakdown') delete filters.group;
    else if (/\bpor cuentas?\b/.test(s)) filters.group = 'account';
    else if (/\bpor proyectos?\b/.test(s)) filters.group = 'project';
    else if (/\bpor usuarios?\b/.test(s)) filters.group = 'author';
    return { ...q, kind: tool as keyof typeof combinations, filters };
  });
}
