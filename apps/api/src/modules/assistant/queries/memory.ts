import { ForbiddenException } from '@nestjs/common';
import { AssistantInput, Prisma } from '@prisma/client';
import { seal, unseal } from '../../telegram/telegram-crypto';
import { Access, Configuration, object, scope } from '../configuration';
import { help, Reading } from '../read-catalog';
import { Clarify } from './period';
import { canMatch, describe, Recipe, signature, validateRecipe } from './recipe';

export const memoryCommands = ['guardar', 'consulta', 'memoria', 'herramientas'];
const namePattern = /^[a-záéíóúüñ][a-záéíóúüñ0-9_-]{0,23}$/;
const max = 16;
const conflict = 'La memoria cambió mientras trabajaba. Revisa /memoria e inténtalo otra vez.';
const corrupt = 'No pude verificar tus consultas guardadas. Revisa la configuración de Eco.';
const usage = 'Usa un nombre de hasta 24 caracteres sin espacios. Ejemplo /guardar mensual.';
type Saved = { name: string; recipe: Recipe };
type Recall = { name: string; recipe: Recipe };
const reply = (text: string, status: Reading['status'] = 'RESOLVED'): Reading => ({ text, status });

function instruction(text: string) {
  const literal = text.trim().toLowerCase().normalize('NFC');
  const voice = /^(?:rep[ií]te|ejecuta|muestra)(?:me)? (?:mi |la )?consulta (?:guardada )?([a-záéíóúüñ][a-záéíóúüñ0-9_-]{0,23})[.?!]?$/.exec(literal);
  if (voice) return { command: 'consulta', name: voice[1] };
  const match = /^\/(guardar|consulta|memoria|olvidar|herramientas)(?:@\w+)?(?:\s+([\s\S]+))?$/.exec(literal);
  if (match) return { command: match[1], name: match[2]?.trim() ?? '' };
}

export function memoryRequest(text: string) {
  return !!instruction(text) || canMatch(text);
}

function binding(a: Access, routeId: string) {
  return JSON.stringify([1, routeId, a.orgId, a.userId, String(a.telegramId), String(a.chatId), a.threadId]);
}

function unpack(raw: string, key: string): Saved[] {
  try {
    const data = unseal(raw);
    if (object(data) && data.binding === key && Array.isArray(data.saved) && data.saved.length <= max) {
      return data.saved.map((value: unknown) => {
        if (object(value) && typeof value.name === 'string' && namePattern.test(value.name)) {
          const recipe = validateRecipe(value.recipe);
          if (recipe) return { name: value.name, recipe };
        }
        throw new Clarify(corrupt);
      });
    }
  } catch { /* no exponer el sobre ni el error de descifrado */ }
  throw new Clarify(corrupt);
}

export class QueryMemory {
  constructor(private readonly config: Configuration) {}

  private async candidate(a: Access, input: AssistantInput) {
    const [row, prior] = await Promise.all([
      this.config.db.assistantContext.findUnique({ where: { orgId_userId_chatId_threadId: scope(a) } }),
      this.config.db.assistantInput.findFirst({
        where: { ...scope(a), messageId: {lt: input.messageId} },
        orderBy: {messageId:'desc'}, select: {id:true, state:true},
      }),
    ]);
    if (!row || !prior || prior.state !== 'DONE' || row.expiresAt <= new Date() || !object(row.filters)) return;
    const data = row.filters;
    if (data.role !== a.role || data.consent !== a.preference?.consentScope ||
        data.consentAt !== a.preference?.consentAt?.getTime() || data.recipeInput !== prior.id ||
        data.activatedAt !== a.activatedAt?.getTime()) return;
    return validateRecipe(data.recipe);
  }

  // Solo el mensaje original llega aquí. Ni los fragmentos del intérprete ni una
  // consulta guardada pueden elegir una acción de configuración.
  async resolve(a: Access, input: AssistantInput, text: string): Promise<Reading | Recall | null> {
    const intent = instruction(text);
    if (!intent && !canMatch(text)) return null;
    const {userId, orgId, chatId, threadId} = await this.config.recheck(a);
    if (input.orgId !== orgId || input.userId !== userId || input.chatId !== chatId || input.threadId !== threadId)
      throw new ForbiddenException();
    const { command, name } = intent ?? {};
    if (command === 'herramientas') return reply(help);
    if (intent && command !== 'memoria' && (!name || !namePattern.test(name))) return reply(usage, 'CLARIFY');
    const db = this.config.db;
    const route = await db.assistantRoute.findUnique({
      where: {chatId_threadId:{chatId,threadId}}, select:{id:true,orgId:true,activatedAt:true},
    });
    if (!route || route.orgId !== orgId || +route.activatedAt !== a.activatedAt?.getTime()) throw new ForbiddenException();
    const key = {orgId, userId, routeId:route.id};
    const bound = binding(a,route.id);
    const row = await db.assistantQueryMemory.findUnique({where:{orgId_userId_routeId:key}});
    if (!row && !intent) return null;
    let items: Saved[];
    try { items = row ? unpack(row.definitions,bound) : []; }
    catch (e) { if (!intent) return null; throw e; }
    if (!intent) {
      const hash = signature(a,text);
      return (hash && items.find(item => item.recipe.signature === hash)) || null;
    }
    if (command === 'memoria') return reply([
      'Tus consultas guardadas en este chat o tema',
      ...items.map(item => '/consulta ' + item.name + ' · ' + describe(item.recipe)),
      items.length ? 'Para borrar una usa /olvidar nombre.' : 'Aún no hay consultas guardadas. Tras un informe usa /guardar mensual.',
    ].join('\n'));
    const existing = items.find(i => i.name === name);
    if (command === 'consulta') return existing ?? reply('No encuentro esa consulta en este destino. Revisa /memoria.', 'CLARIFY');
    let message: string;
    if (command === 'guardar' && name) {
      if (existing) return reply('El nombre ya está guardado. Usa /consulta ' + name + ' o elige otro nombre.', 'CLARIFY');
      if (items.length >= max) return reply('Has guardado 16 consultas. Elimina alguna con /olvidar nombre.', 'CLARIFY');
      const recipe = await this.candidate(a,input);
      if (!recipe) return reply('Pide un informe completo y usa /guardar nombre justo después, en los siguientes 15 minutos.', 'CLARIFY');
      items.push({name,recipe});
      message = 'Guardada · ' + describe(recipe) + '\nRepite con /consulta ' + name + '. Se recalculará con los datos vigentes.';
    } else if (command === 'olvidar' && name) {
      if (!existing) return reply('Esa consulta no está en tu memoria de este destino.', 'CLARIFY');
      items = items.filter(i => i.name !== name);
      message = 'Consulta eliminada de tu memoria.';
    } else return reply(usage,'CLARIFY');

    await this.config.recheck(a);
    try {
      const definitions = seal({binding:bound,saved:items});
      if (row) {
        const where = {...key, version:row.version, definitions:row.definitions};
        const result = items.length
          ? await db.assistantQueryMemory.updateMany({where, data:{definitions,version:{increment:1}}})
          : await db.assistantQueryMemory.deleteMany({where});
        if (result.count !== 1) throw new Clarify(conflict);
      } else await db.assistantQueryMemory.create({data:{...key,definitions}});
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && ['P2002','P2003'].includes(e.code)) throw new Clarify(conflict);
      throw e;
    }
    return reply(message);
  }
}
