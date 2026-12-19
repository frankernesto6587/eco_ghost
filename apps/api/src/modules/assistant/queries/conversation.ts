import type { AssistantContext } from '@prisma/client';
import { Access, Configuration, object, scope } from '../configuration';
import { reportTool } from '../read-catalog';
import { calendarUnit, followUpCue } from './follow-up';
import { cleaned, context, Context } from './intent';
import { mentionsReport } from './semantic-plan';

type Recent = { report: Context; until: number };
export const lifespan = 15 * 60_000;

export function activeFilters(a: Access, row: AssistantContext | null, now: Date) {
  if (!row || row.expiresAt <= now || !a.consent || row.userId !== a.userId || row.orgId !== a.orgId ||
      row.chatId !== a.chatId || row.threadId !== a.threadId) return;
  const f = row.filters;
  if (object(f) && f.role === a.role && f.consent === a.preference?.consentScope &&
      f.consentAt === a.preference?.consentAt?.getTime() && f.activatedAt === a.activatedAt?.getTime()) return f;
}

// Retener solo planes de lectura tipados. Al avanzar no renovar la vigencia de
// los informes previos ni arrastrar sus mensajes, recetas o referencias de compras.
export function recentReports(a: Access, row: AssistantContext | null, now: Date): Recent[] {
  const f = activeFilters(a,row,now);
  const latest = context(f);
  if (!latest || !f || !row) return [];
  const result: Recent[] = [{report:latest,until:+row.expiresAt}];
  if (!Array.isArray(f.history)) return result;
  for (const item of f.history.slice(0,2)) {
    if (!object(item) || typeof item.until !== 'number' || item.until <= +now ||
        item.until > +row.expiresAt || !Number.isSafeInteger(item.until)) break;
    const report = context(item.report);
    if (!report || report.kind === 'purchase') break;
    result.push({report,until:item.until});
  }
  return result;
}

export function priorReports(a: Access, row: AssistantContext | null, now: Date) {
  // El informe principal permite continuar una comparación, pero no basta
  // para reproducir todas sus partes como si fuese la consulta anterior.
  if (activeFilters(a,row,now)?.composite) return [];
  const recent = recentReports(a,row,now);
  return recent[0]?.report.kind === 'purchase' ? [] : recent.slice(0,2);
}

// Solo se suministra al intérprete la forma de la conversación. Los valores
// de los filtros, el calendario y las cifras se resuelven siempre dentro de Eco.
export async function analyticHint(config: Configuration, a: Access, text: string) {
  if (text.length > 700 || !(followUpCue(cleaned(text)) || mentionsReport(cleaned(text)))) return;
  const actor = await config.recheck(a);
  const row = await config.db.assistantContext.findUnique({
    where:{orgId_userId_chatId_threadId:scope(actor)},
  });
  const now = new Date();
  const reports = recentReports(actor,row,now).map(({report:q}) => ({
    tool:reportTool(q), period:calendarUnit(q.range,now),
    filtered:!!(q.filters.account || q.filters.category || q.filters.project || q.filters.tag ||
      q.filters.author || q.filters.person || q.filters.except || q.filters.currency),
  }));
  if (reports.length) return JSON.stringify({mode:'analytics',reports});
}
