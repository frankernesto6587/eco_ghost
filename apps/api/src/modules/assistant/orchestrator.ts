import { ForbiddenException, Injectable } from '@nestjs/common';
import { AssistantInput } from '@prisma/client';
import { QueryService } from './queries/query.service';
import { InspectionService } from './inspection/inspection.service';
import { AlertsService } from './alerts/alerts.service';
import { Access, Configuration, json, object, scope } from './configuration';
import { Insights, Signal } from './insights';
import { potential, cleaned } from './queries/intent';
import { singleContinuation } from './queries/follow-up';
import { purchaseQuestion } from './queries/purchase-question';
import { normalize, ReadEvidence } from './operations';
import { TelegramClient, TelegramError } from '../telegram/telegram.client';
import type { Reading, ReadTool } from './read-catalog';

const request =
  /^(?:[¿¡]?\s*)?(?:(?:y |tambien )?(?:amanec|tabla del? |al empezar el dia|a que tasa|en |por |con |del |desglos|gastos |ingresos |movimientos |mis |ver |alertame|programa |me falta|me sobra|conte |cuadra|auditoria|descuadre|detecta|dime|cuant[oa]s?|como|quien|que|cual|cuando|excluye|solo |compara|revisa|muestra|analiza|busca|simula|proyecta|si |tengo |hay |el mes|ayer$|hoy$|este mes|la semana|resumen|consulta|audita|me faltan|me sobran|saldo|mi saldo|concili|que pasa|recuerda|recuerdame|avisame|cada |alerta|pausa |elimina la alerta|desactiva|activa la alerta|informe|recordatorio|cancela la alerta))/;
const blocked =
  /(?:^|\s)(?:aprueba|rechaza|borra|elimina|modifica|ajusta|anula)\b(?!.*(?:alerta|recordatorio|informe))/;
const register = /^(?:registra(?:me)?|anota(?:me)?|apunta(?:me)?|agrega(?:me)?|guarda(?:me)?)\b/;
const compound =
  /^\d+(?:[.,]\d+)?[ \t]+[^\n]+?(?:\s+y\s+|[,;\n]\s*)(?:\d+(?:[.,]\d+)?|cien(?:to)?|(?:dos|tres|cuatro|seis|sete|ocho|nove)cientos|quinientos|mil)\s+\S/iu;
/** El formato clásico «700 agua» conserva su propio canal. Una orden o un lote lo dejan fuera. */
export function registrationRequest(text: string) {
  const t = normalize(text);
  if (compound.test(text.trim())) return true;
  if (/^\d+(?:[.,]\d+)?\s/.test(t)) {
    const { reads, writes } = splitIntents(text);
    return !!writes && reads.length > 0;
  }
  return (
    register.test(t) &&
    /\d|\b(?:gasto|ingreso|pago|prestamo|deuda|cambio|transferencia|pesos?|dolares?|mn|cup|usd|euros?)\b/.test(t)
  );
}
// Un valor corto en respuesta a un formulario no hereda los filtros de una consulta anterior.
export function formValue(text: string) {
  return (
    !/[¿?\n;]/.test(text) &&
    !purchaseQuestion(cleaned(text)) &&
    !blocked.test(normalize(text)) &&
    /^(?:en |con |por |ayer$|hoy$|anteayer$|manana$|el segundo |la segunda |de la cuenta )/.test(normalize(text)) &&
    !/\b(?:cuant[oa]s?|quien|que|cual|gaste|ingrese|saldo|dime|revisa|compara|analiza|gastos|ingresos|simula)\b/.test(
      normalize(text),
    )
  );
}
export function looksLikeRequest(text: string) {
  const t = normalize(text);
  return (
    potential(cleaned(t)) ||
    request.test(t) ||
    t.startsWith('¿') ||
    t.endsWith('?') ||
    /^\/(?:alertas?|informe|recordatorio|opinion|mejoras)\b/.test(t)
  );
}

// Solo se admiten instrucciones locales a partir del mensaje original. Un fragmento
// seleccionado por el proveedor no puede crear alertas, dar opiniones ni aprobar.
export function localInstruction(text: string) {
  return /^(?:\/(?:alertas?|opinion|informe|recordatorio)\b|avisame\b|alertame\b|recuerdame\b|cada (?:lunes|martes|miercoles|jueves|viernes|sabado|domingo|dia|semana|mes)\b|programa (?:un |una )?(?:alerta|informe|resumen)\b|(?:pausa|desactiva|activa|reanuda|elimina|cancela|edita) (?:la )?alerta\b|(?:mis |ver )?alertas$)/.test(normalize(text));
}

// Una instrucción de configuración debe llegar sola. No autorizarla desde una
// cita del modelo ni consumir como parte de la alerta el registro que la sigue.
export function mixedInstruction(text: string) {
  const parts = normalize(text).split(/(?:[.!?;]\s*|,\s+|\s+(?:y|ademas|tambien)\s+)/).filter(Boolean);
  if (parts.length < 2) return false;
  const local = localInstruction(text);
  return parts.slice(1).some((part) =>
    localInstruction(part) || (local && /^(?:¿|(?:registra|reporta|anota|agrega|apunta|guarda)(?:lo|la|me)?\b|(?:dime|consulta|simula|compara|analiza|revisa)\b)/.test(part)),
  );
}

export function readFallback(text: string) {
  const { reads, writes } = splitIntents(text);
  if (writes || !reads.length || reads.length > 6 || reads.some(localInstruction)) return;
  if (/\b(?:reporta|anota|registra|agrega|apunta|guarda)(?:lo|la|me)?\b/.test(normalize(text))) return;
  return reads;
}
const boundary = /(?:[,.!]\s*(?:y\s+)?|\s+(?:y|adem[aá]s|tambi[eé]n)\s+)(?:tambi[eé]n\s+)?(?=¿?(?:dime|cu[aá]nt[oa]s?|c[oó]mo|registra(?:me)?|an[oó]ta(?:me)?|ap[uú]nta(?:me)?|agrega|av[ií]same|recu[eé]rdame|compara|muestra|simula|consulta)\b|¿)|\s+y\s+(?=(?:revisa|analiza)\b)|[;\n]+|\s+(?=¿)|(?<=\?)\s+(?:y\s+)?/giu;

function purchaseTopic(prefix: string, next: string) {
  const topic = cleaned(prefix);
  if (!topic || register.test(topic) || blocked.test(topic) || /\b(?:cuanto|dime|gaste|pague)\b/.test(topic)) return false;
  if (!/^(?:dime )?(?:(?:a |en )?cuanto|cual)\b/.test(next)) return false;
  if (!purchaseQuestion(topic + ' ' + next)) return false;
  if (/\bque (?:compre|compramos|adquiri)\b/.test(topic)) return true;
  return !/^\d|^(?:compre|compramos|anade|pago)\b|\b\d+ (?:pesos?|mn|cup|usd|dolares?|eur)\b/.test(topic);
}

export function splitIntents(text: string) {
  if (singleContinuation(cleaned(text))) return {reads:[text],writes:''};
  // Una pausa antes de la pregunta puede separar el producto de su precio.
  // No mover una orden de registro ni el importe de otra operación a la consulta.
  const clauses: string[] = [];
  const breaks = [...text.matchAll(boundary)];
  let start = 0;
  for (const [i, separator] of breaks.entries()) {
    const prefix = text.slice(start, separator.index).trim();
    const end = separator.index! + separator[0].length;
    const next = cleaned(text.slice(end, breaks[i + 1]?.index));
    if (!/[;\n]/.test(separator[0]) && purchaseTopic(prefix, next)) continue;
    clauses.push(prefix);
    start = end;
  }
  clauses.push(text.slice(start));
  const reads: string[] = [],
    writes: string[] = [];
  for (const c of clauses.map((v) => v.trim()).filter(Boolean)) {
    if (blocked.test(normalize(c)) || (!register.test(normalize(c)) && looksLikeRequest(c))) reads.push(c);
    else writes.push(c);
  }
  return { reads, writes: writes.join('\n') };
}

type Tool = {
  kind: 'alert' | 'inspection' | 'query' | 'simulation';
  run: (a: Access, text: string) => Promise<Reading | null>;
};
@Injectable()
export class Orchestrator {
  constructor(
    private readonly config: Configuration,
    private readonly queries: QueryService,
    private readonly inspections: InspectionService,
    private readonly alerts: AlertsService,
    private readonly client: TelegramClient,
    private readonly insights: Insights,
  ) {}

  async privateReply(a: Access, text: string, inputId?: string) {
    const org = await this.config.db.organization.findUnique({ where: { id: a.orgId }, select: { name: true } });
    if (!org) throw new ForbiddenException();
    const heading = 'Eco · ' + org.name.replace(/[\r\n]/g, ' ').slice(0, 80) + '\n';
    const sent: number[] = [];
    const lines: string[] = [];
    while (text) {
      let end = Math.min(text.length, 3900);
      if (text.length > end) {
        const newline = text.lastIndexOf('\n', end);
        if (newline > 2000) end = newline + 1;
        else if (/[\ud800-\udbff]/.test(text[end - 1])) end--;
      }
      lines.push(text.slice(0, end));
      text = text.slice(end);
    }
    let notice = 'Te envié el resultado por privado.';
    try {
      for (const page of lines.slice(0, 3)) {
        await this.config.recheck(a);
        const msg = await this.client.send(
          a.telegramId,
          heading + page + (lines.length > 3 ? '\nAcota la consulta para ver más.' : ''),
        );
        sent.push(msg.message_id);
      }
    } catch (error) {
      if (!(error instanceof TelegramError) || ![400, 403].includes(error.code)) throw error;
      notice = 'Abre el chat privado del bot, pulsa Iniciar y vuelve a pedir el informe.';
    }
    if (a.chatId === a.telegramId) {
      // Los informes pedidos en distintos grupos llegan al mismo chat privado.
      // Solo vincular una respuesta al último informe consultado directamente en este chat.
      if (inputId && sent.length) {
        const row = await this.config.db.assistantContext.findFirst({ where: scope(a) });
        if (row && object(row.filters) && row.filters.directInput === inputId) {
          await this.config.db.assistantContext.updateMany({
            where: { ...scope(a), id: row.id, version: row.version },
            data: { filters: json({ ...row.filters, sent }) },
          });
        }
      }
      return;
    }
    await this.config.recheck(a);
    await this.client.send(a.chatId, notice, { threadId: a.threadId });
  }

  async remember(a: Access, input: AssistantInput, text: string) {
    const begin = Date.now();
    const result = await this.queries.recall(a,input,text);
    if (!result) return false;
    const actor = await this.config.recheck(a);
    const key = input.id + ':0';
    const kind = result.tool === 'market_spend' ? result.tool : result.reused ? 'query' : 'memory';
    await this.insights.record(actor,key,kind,result.status,Date.now()-begin);
    if (result.reused) await this.insights.record(actor,key,'memory','REUSED');
    await this.privateReply(actor,result.text,input.id);
    return true;
  }

  async answer(a: Access, input: AssistantInput, reads: string[], local = false,
    plans?: ReadTool[][], saveable = false, evidence?: ReadEvidence[]) {
    if (!reads.length) return;
    const answers: string[] = [];
    if (reads.length > 6) {
      await this.privateReply(a, 'Divide tu consulta en grupos de hasta seis preguntas.');
      return;
    }
    for (const [n, question] of reads.entries()) {
      const text = normalize(question);
      const inputId = input.id + ':' + n;
      const begin = Date.now();
      const access = await this.config.recheck(a);
      if (blocked.test(text)) {
        answers.push(
          'No se ha cambiado ningún movimiento. Revisa la solicitud en /mias o /revisar. Las rectificaciones de asientos contabilizados requieren el flujo de Eco.',
        );
        continue;
      }
      const feedback: Record<string, Signal> = {
        '/opinion util': 'POSITIVE',
        '/opinion incorrecto': 'NEGATIVE',
        '/opinion falso positivo': 'FALSE_POSITIVE',
      };
      if (local && Object.hasOwn(feedback, text)) {
        await this.insights.record(access, inputId, 'feedback', feedback[text]);
        answers.push('Gracias. Registré la valoración sin guardar el texto del informe.');
        continue;
      }
      const selected = plans?.[n] ?? [];
      const tools: Tool[] = [
        { kind: 'inspection', run: (ctx, q) => this.inspections.answer(ctx, q) },
        {
          kind: /simula|si |pasaria|quedaria|podria/.test(text) ? 'simulation' : 'query',
          run: (ctx, q) => this.queries.answer(ctx, q, {
            directInput: input.id, tools:selected, saveable:saveable && reads.length === 1,
            ...(evidence?.[n] && !local && {evidence:evidence[n]}),
          }),
        },
      ];
      if (local) tools.unshift({ kind: 'alert', run: async (ctx, q) => {
        const result = await this.alerts.handle(ctx, q);
        return result ? {text:result,status:'RESOLVED'} : null;
      } });
      let response: string | null = null;
      for (const tool of tools) {
        try {
          const ctx = await this.config.recheck(access);
          const result = await tool.run(ctx, question);
          if (!result) continue;
          response = result.text;
          const kind = result.tool === 'market_spend' ? result.tool : tool.kind;
          await this.insights.record(ctx, inputId, kind, result.status, Date.now() - begin);
          break;
        } catch (e) {
          if (e instanceof ForbiddenException) throw e;
          await this.insights.record(a, inputId, tool.kind, 'FAILED', Date.now() - begin);
          response = 'No pude completar esta consulta. Revisa los filtros y vuelve a intentarlo.';
          break;
        }
      }
      if (!response) {
        await this.insights.record(access, inputId, 'query', 'UNRESOLVED', Date.now() - begin);
        response = 'No pude identificar el informe. Prueba «gastos del mes pasado convertidos a USD» o revisa /herramientas.';
      }
      if (Date.now() - begin > 5000) await this.insights.record(a, inputId, 'query', 'SLOW', Date.now() - begin);
      answers.push(response);
    }
    await this.privateReply(a, answers.join('\n\n'), input.id);
  }
}
