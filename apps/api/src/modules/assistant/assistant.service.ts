import { forgetReceipts } from '../telegram/telegram-routes';
import { BadRequestException, ForbiddenException, HttpException, Injectable } from '@nestjs/common';
import { AssistantInput } from '@prisma/client';
import { createHash } from 'node:crypto';
import { TelegramClient, TelegramError } from '../telegram/telegram.client';
import { seal, unseal } from '../telegram/telegram-crypto';
import { TelegramMessage, TelegramUpdate, telegramReplyId, updateActor } from '../telegram/telegram-update';
import { telegramAddressing, telegramCommand } from '../telegram/telegram-addressing';
import { Batches, changesFor, noLongerAvailable } from './batches';
import { Access, Configuration, ready, scope, valid } from './configuration';
import { Batch, Screen, visible } from './forms';
import { ReviewService } from './review.service';
import { Interactions } from './interactions';
import { AssistantAI, ProviderFailure } from './providers';
import { Interpretation, Operation, calendar, cents, emptyOperation, mergeFields } from './operations';
import { Orchestrator, localInstruction, looksLikeRequest, mixedInstruction, readFallback, registrationRequest } from './orchestrator';
import { Documents } from './documents';
import { DocumentConversation } from './documents/conversation';
import { isPdf } from './documents/intent';
import { Insights } from './insights';
import { memoryCommands, memoryRequest } from './queries/memory';
import { activeFilters, analyticHint } from './queries/conversation';
import { singleContinuation } from './queries/follow-up';
import { cleaned } from './queries/intent';

const commandPattern = /^\/(\w+)(?:@(\w+))?(?:\s+|$)/;
const classic = ['start', 'conectar', 'desconectar', 'cuenta', 'balance', 'deudas', 'resumen', 'clasico'];
const secrets = /(?<![\w-])(?:[a-zA-Z0-9_-]{32}(?![\w-])|\d{6,18}:[\w-]{20,}|sk-[\w-]{16,})/;
const generic = 'Revisa los datos o responde al formulario adecuado. No se ha registrado ningún movimiento.';

type SavedPlan = Interpretation & { form?: { id: string; version: number } };

function exactFieldValue(screen: Screen, text: string, at: Date) {
  if (screen.name !== 'field' || !screen.field || text.length > 180) return false;
  if (screen.field === 'amount' || screen.field === 'toAmount') return !!cents(text);
  if (screen.field === 'date' || screen.field === 'dueDate') return !!calendar(text, at);
  return false;
}

function fieldChanges(b: Batch, screen: Screen, patch: Operation) {
  const changes = b.drafts.filter(visible).flatMap((draft, n) =>
    draft.state === 'DRAFT' && (screen.index === -1 ? draft.selected : screen.index === n)
      ? [{ id: draft.id, patch }]
      : [],
  );
  valid(changes.length);
  return changes;
}

@Injectable()
export class AssistantService {
  constructor(
    private readonly config: Configuration,
    private readonly client: TelegramClient,
    private readonly batches: Batches,
    private readonly interactions: Interactions,
    private readonly review: ReviewService,
    private readonly ai: AssistantAI,
    private readonly orchestrator: Orchestrator,
    private readonly documents: Documents,
    private readonly receipts: DocumentConversation,
    private readonly insights: Insights,
  ) {}

  // Solo se llama en un chat privado con remitente y chat verificados.
  // El vínculo personal puede existir antes de elegir una organización para el chat.
  private async directHelp(telegramId: bigint, access: Access | null) {
    if (access?.consent) {
      return 'Tu chat directo está activo. Envía un texto, audio o PDF de un comprobante, o consulta con /balance, /resumen o /deudas.';
    }
    const path = 'Ajustes → Asistente de Telegram → Mis preferencias y privacidad';
    if (access) {
      return ready()
        ? 'Tu Telegram ya está vinculado. Revisa y guarda tu consentimiento en ' + path + '.'
        : 'Tu Telegram ya está vinculado. El asistente no está disponible en este momento.';
    }
    const user = await this.config.db.user.findUnique({
      where: { telegramId },
      select: { assistantPrivateRoute: { select: { id: true } } },
    });
    if (!user) return 'Vincula tu Telegram desde Ajustes de Eco. Abre el enlace o envíame el código por privado.';
    if (user.assistantPrivateRoute) {
      return 'Tu Telegram ya está vinculado. Revisa si el asistente está habilitado y tienes permiso en la organización de tu chat directo.';
    }
    return 'Tu Telegram ya está vinculado. En Eco abre ' + path + ' y pulsa «Activar chat directo».';
  }

  async handleUpdate(update: TelegramUpdate, receivedAt?: Date): Promise<boolean> {
    const msg = update.message,
      cq = update.callback_query;
    if (!msg && !cq) return false;
    const ref = msg ?? cq?.message;
    const direct = ref?.chat.type === 'private';
    if (direct && (ref?.chat.id !== (msg?.from ?? cq?.from)?.id || ref?.message_thread_id !== undefined)) return true;
    if (cq && !cq.data.startsWith('a:')) return direct;
    const username = process.env.TELEGRAM_BOT_USERNAME;
    const botId = /^(\d{1,18}):/.exec(process.env.TELEGRAM_BOT_TOKEN ?? '')?.[1];
    const address = msg ? telegramAddressing(msg, username, botId ? BigInt(botId) : undefined) : null;
    const addressed = !!address && (address.mentioned || address.repliedToBot);
    let raw = address?.text ?? '';
    const parsed = telegramCommand(raw, username);
    if (parsed && !parsed.own) return true;
    const command = parsed?.name ?? '';
    // La vinculación por código nunca pasa por un proveedor ni por la memoria de conversación.
    if (/^[\w-]{32}$/.test(raw) || (command === 'start' && (!direct || raw.replace(commandPattern, ''))))
      return false;
    if (!direct && classic.includes(command)) return false;
    const aliases: Record<string, string> = { balance: 'saldo', resumen: 'resumen', deudas: 'deudas' };
    const directCommand = direct && classic.includes(command);
    if (directCommand && aliases[command]) raw = aliases[command];
    if (secrets.test(raw)) return true;
    const doc = msg?.document ?? msg?.photo?.at(-1);
    const audio = msg?.voice ?? msg?.audio;
    const reply = telegramReplyId(msg);
    const explicit = [
      'ia',
      'revisar',
      'mias',
      'borradores',
      'importar',
      'documento',
      'privacidad',
      'alerta',
      'alertas',
      'opinion',
      'informe',
      'recordatorio',
      'olvidar',
      ...memoryCommands,
    ].includes(command);
    // Un adjunto en un grupo nunca dispara una lectura implícita ni un envío al modelo.
    const receipt = direct && isPdf(msg?.document) && (!command || command === 'documento' || command === 'ia');
    if (doc && command !== 'importar' && !receipt) return true;
    if (command && !explicit && !(direct && classic.includes(command))) return direct;
    const actor = updateActor(update);
    const { chatId, threadId } = actor;
    const send = (text: string) => this.client.send(chatId, text, { threadId });
    const a = await this.config.access(actor);
    const form = reply
      ? await this.config.db.assistantBatch.findUnique({
          where: { chatId_messageId: { chatId, messageId: reply } },
          select: { id: true, orgId: true, threadId: true, userId: true },
        })
      : null;
    const registration = registrationRequest(raw);
    // Telegram puede reentregar mensajes enviados antes de habilitar el destino.
    // En un callback, la fecha del formulario original no es la fecha del toque.
    const predates = (since?: Date | null) =>
      !!since &&
      ((!!receivedAt && receivedAt < since) ||
        (msg?.date !== undefined && msg.date < Math.floor(since.getTime() / 1000)));
    if (predates(a?.activatedAt)) {
      if (cq) await this.client.answerCallback(cq.id, 'El destino de esta conversación ha cambiado.');
      return true;
    }
    if (directCommand && !aliases[command]) {
      await send(await this.directHelp(actor.telegramId, a));
      return true;
    }
    // En un tema compartido no se descarga ni interpreta contenido ambiental. Solo el
    // atajo de un único gasto puede llegar al canal tradicional fuera de una respuesta.
    if (!direct && !a?.dedicated && !explicit && !addressed && !form && !cq) {
      if (!a && /^\d+[ \t]/.test(raw)) {
        // access() también devuelve null al estar excluido. Nunca degradar un mensaje
        // de un tema dedicado al atajo clásico con su política de autoaprobación.
        const route = await this.config.db.assistantRoute.findUnique({
          where: { chatId_threadId: { chatId, threadId } },
          select: { dedicated: true, activatedAt: true },
        });
        if (route && (route.dedicated || predates(route.activatedAt))) return true;
      }
      return !!audio || !!reply || registration || (/^\d+\s/.test(raw) && looksLikeRequest(raw));
    }
    if (!direct && reply && !form && !explicit && !addressed && !cq && !msg?.reply_to_message?.from?.id) return true;
    if (!a?.consent) {
      if (cq) {
        await this.client.answerCallback(cq.id, 'Acceso no autorizado o consentimiento pendiente.');
      } else if (direct || explicit || addressed || form) {
        await send(
          direct
            ? await this.directHelp(actor.telegramId, a)
            : 'Revisa en Eco los permisos y el consentimiento del asistente. Si este grupo o tema aún no está autorizado, el propietario puede hacerlo en Organización → Telegram.',
        );
      }
      return true;
    }
    if (form && (form.userId !== a.userId || form.orgId !== a.orgId || form.threadId !== a.threadId)) return true;
    const replyToDocument = !!(direct && reply && !form && !cq && await this.receipts.hasReply(a, reply));
    if (direct && reply && !form && !cq && !replyToDocument && !receipt) {
      const row = await this.config.db.assistantContext.findFirst({
        where: { ...scope(a), expiresAt: { gt: new Date() } },
      });
      const data = activeFilters(a,row,new Date());
      if (!Array.isArray(data?.sent) || !data.sent.includes(reply)) {
        await send(
          'No puedo asociar esa respuesta al informe activo. Reenvía el PDF o responde a un formulario vigente.',
        );
        return true;
      }
    }
    // Un consentimiento nuevo no autoriza audios ni acciones encolados antes de otorgarlo.
    if (predates(a.preference?.consentAt)) {
      if (cq) await this.client.answerCallback(cq.id, 'Acción anterior al consentimiento actual.');
      return true;
    }
    const reviewUpdate = msg?.text && address?.mentioned ? { ...update, message: { ...msg, text: raw } } : update;
    if (await this.review.handle(a, reviewUpdate)) return true;
    try {
      if (cq) {
        if (cq.data.startsWith('a:pdf:')) await this.receipts.click(a, cq);
        else await this.interactions.click(a, cq);
        return true;
      }
      if (!msg) return true;
      if (command === 'documento' && !direct) {
        await send('Envía el PDF al chat privado de Eco para consultarlo.');
        return true;
      }
      if (receipt && form) {
        await send('Envía el PDF como mensaje independiente. El formulario sigue sin cambios.');
        return true;
      }
      if (command === 'privacidad') {
        await send(
          direct
            ? 'Chat directo de tu organización activa. Tus consultas y formularios se muestran aquí. Las solicitudes enviadas a Aprobaciones son visibles para quienes tengan permiso en Eco.'
            : 'Solo usuarios vinculados y autorizados. Los formularios son visibles en el grupo. Consultas por privado. Revisa proveedores, retención y consentimiento en Ajustes de Eco.',
        );
        return true;
      }
      if (command === 'olvidar' && !raw.replace(commandPattern, '').trim()) {
        await this.config.db.$transaction([
          this.config.db.assistantContext.deleteMany({ where: scope(a) }),
          forgetReceipts(this.config.db, scope(a)),
        ]);
        await send('Contexto de consultas eliminado. Los alias personales se gestionan en Ajustes.');
        return true;
      }
      if (command === 'borradores') {
        const list = await this.config.db.assistantBatch.findMany({
          where: {
            ...scope(a),
            state: { in: ['PAUSED', 'ACTIVE'] },
            expiresAt: { gt: new Date() },
            drafts: { some: { state: { in: ['SENDING', 'DRAFT'] } } },
          },
          orderBy: { updatedAt: 'desc' },
        });
        const code = raw.replace(commandPattern, '').trim().toLowerCase();
        const found = list.filter((x) => x.id.slice(-5) === code);
        if (found.length === 1) {
          const b = found[0];
          await this.batches.deliver(a, b.id);
          await this.config.db.assistantBatch.updateMany({
            where: { id: b.id, version: b.version },
            data: { messageId: null, version: { increment: 1 } },
          });
          await this.batches.refresh(a, b.id, msg.message_id);
        } else
          await send(
            list.length
              ? 'Usa /borradores seguido del código · ' +
                  list
                    .map((b) => b.id.slice(-5))
                    .join(', ')
                    .slice(0, 3900)
              : 'No hay borradores activos.',
          );
        return true;
      }
      const batch = form ? await this.batches.load(a, { id: form.id }) : null;
      // Un fallo al editar Telegram puede ocurrir después de confirmar la transacción de la vista previa.
      // En el reintento solo repintamos la misma propuesta, sin procesar el audio ni modificar el lote.
      if (batch && msg && (batch.screen as Screen).name === 'preview' && (batch.screen as Screen).inputId) {
        const saved = await this.config.db.assistantInput.findFirst({
          where: { ...scope(a), id: (batch.screen as Screen).inputId, messageId: msg.message_id, state: 'DONE' },
          select: { id: true },
        });
        if (saved) {
          await this.batches.refresh(a, batch.id);
          return true;
        }
      }
      if (
        form &&
        (!batch ||
          batch.state !== 'ACTIVE' ||
          batch.drafts.some((d) => d.state === 'SENDING') ||
          ['route', 'preview', 'confirm', 'cancel', 'remove'].includes((batch.screen as Screen).name ?? ''))
      ) {
        await send('Resuelve primero el formulario con los botones vigentes o usa /borradores.');
        return true;
      }
      const text = command === 'ia' ? raw.replace(commandPattern, '').trim() : raw;
      if (!audio && !doc && (!text || command === 'importar')) {
        await send('Envía un audio o /ia seguido de tu mensaje. Para importar un archivo usa el pie /importar.');
        return true;
      }
      await this.process(a, msg, text, command, batch ?? undefined, replyToDocument);
    } catch (error) {
      if (error instanceof ForbiddenException) return true;
      if (!(error instanceof HttpException)) throw error;
      await send(error.getStatus() === 409 ? 'Este formulario cambió. Revisa la versión actual.' : generic);
    }
    return true;
  }

  private async process(a: Access, msg: TelegramMessage, raw: string, command: string, b?: Batch, replyToDocument = false) {
    const db = this.config.db;
    const audio = msg.voice ?? msg.audio;
    const doc = msg.document ?? msg.photo?.at(-1);
    const at =
      typeof msg.date === 'number' &&
      Number.isSafeInteger(msg.date) &&
      msg.date > 0 &&
      msg.date < Date.now() / 1000 + 60
        ? new Date(msg.date * 1000)
        : new Date();
    const messageId = msg.message_id;
    const input = await db.assistantInput.upsert({
      where: { chatId_messageId: { chatId: a.chatId, messageId } },
      create: {
        ...scope(a),
        messageId,
        replyTo: telegramReplyId(msg),
        audioRef: audio
          ? createHash('sha256')
              .update(String(audio.file_unique_id ?? audio.file_id))
              .digest('hex')
          : null,
        expiresAt: new Date(Date.now() + a.settings.retentionHours * 3600000),
      },
      update: {},
    });
    if (input.userId !== a.userId || input.threadId !== a.threadId || input.orgId !== a.orgId) return;
    if (input.state === 'DONE') {
      const prior = await db.assistantDraft.findFirst({ where: { inputId: input.id }, select: { batchId: true } });
      if (prior) await this.batches.refresh(a, prior.batchId);
      return;
    }
    const start = Date.now();
    const notify = async (text: string) => {
      await this.config.recheck(a);
      await this.client.send(a.chatId, text, { threadId: a.threadId, replyTo: messageId });
    };
    try {
      let text = raw;
      let data = input.extraction ? (unseal(input.extraction) as SavedPlan) : undefined;
      if (data?.form && (data.form.id !== b?.id || data.form.version !== b?.version)) throw noLongerAvailable();
      if (!data) {
        if (doc && command !== 'importar') {
          await this.receipts.receive(a, input, doc, raw.replace(commandPattern, '').trim());
          return;
        }
        if (doc) data = await this.documents.extract(a, input, doc);
        else {
          if (audio) {
            if (input.transcript) text = String(unseal(input.transcript));
            else {
              if (!audio.duration || audio.duration > 300 || (audio.file_size ?? 0) > 20 * 1024 * 1024)
                throw new ProviderFailure('AUDIO');
              await this.config.recheck(a);
              const buf = await this.client.download(audio.file_id);
              try {
                text = await this.ai.speech(a, input, buf, audio.duration);
              } finally {
                buf.fill(0);
              }
              await this.config.recheck(a);
              if (secrets.test(text)) throw new BadRequestException();
              if (a.settings.retentionHours)
                await db.assistantInput.update({
                  where: { id: input.id },
                  data: { transcript: seal(text), state: 'TRANSCRIBED' },
                });
            }
          }
          const screen = (b?.screen ?? {}) as Screen;
          if (secrets.test(text)) throw new BadRequestException();
          if (b && screen.field && command !== 'ia' && exactFieldValue(screen, text, at)) {
            valid(text.trim() && text.length <= 180 && !/[\x00-\x1f]/.test(text));
            const op = emptyOperation();
            const f = screen.field;
            op.fields[f] = f === 'date' || f === 'dueDate' ? (calendar(text, at) ?? text) : text;
            const changes = fieldChanges(b, screen, op);
            await this.config.recheck(a);
            await this.batches.preview(a, b, changes, input);
            return this.batches.refresh(a, b.id);
          }
          valid(text.trim() && text.length <= 6000);
          if (!b && (!command || command === 'ia' || command === 'documento') &&
              await this.receipts.follow(a, input, text, replyToDocument)) return;
          const manage = memoryCommands.includes(command) || command === 'olvidar';
          const recall = !b && !command && !text.trim().startsWith('/') && memoryRequest(text);
          if ((manage || recall) && await this.orchestrator.remember(a, input, manage ? raw : text)) {
            await db.assistantInput.update({ where: { id:input.id }, data: { state:'DONE', extraction:null } });
            return;
          }
          if (mixedInstruction(text)) {
            await notify('Envía la alerta, el recordatorio o la valoración en un mensaje separado. No hice cambios.');
            await db.assistantInput.update({ where: { id: input.id }, data: { state: 'DONE', extraction: null } });
            return;
          }
          if ((command && command !== 'ia') || localInstruction(text)) {
            await this.orchestrator.answer(a, input, [text], true);
            await db.assistantInput.update({ where: { id: input.id }, data: { state: 'DONE', extraction: null } });
            return;
          }
          // El contexto de una consulta nunca se mezcla con el de un formulario.
          const context = b
            ? JSON.stringify({
                mode: screen.name ?? 'summary',
                operations: b.drafts.filter(visible).length,
                field: screen.field,
                target: screen.index === undefined ? undefined : screen.index + 1,
              })
            : (await analyticHint(this.config,a,text)) ?? 'Sin formulario';
          try {
            data = await this.ai.interpret(a, input, text, context);
          } catch (error) {
            if (!(error instanceof ProviderFailure) || error.code === 'DENIED') throw error;
            const reads = readFallback(text);
            if (!reads) throw error;
            data = { intent: 'READ', reads, operations: [] };
          }
          // Reunir una aclaración interrumpida por pausas y descartar altas o
          // herramientas incompatibles propuestas para una continuación inequívoca.
          if (!b && singleContinuation(cleaned(text)) &&
              (data.intent !== 'READ' || data.reads?.length !== 1 || data.operations.length ||
                (data.toolPlans?.[0]?.length ?? 0) > 1)) {
            data = { intent:'READ', reads:[text], operations:[] };
          }
        }
        await this.config.recheck(a);
        if (b) data.form = { id: b.id, version: b.version };
        // Los envíos mixtos de la versión anterior ya entregaron sus consultas.
        if (input.state === 'ANSWERED') {
          data.reads = [];
          delete data.readEvidence;
        }
        await db.assistantInput.update({
          where: { id: input.id },
          data: { extraction: seal(data), state: 'EXTRACTED' },
        });
      }
      await this.config.recheck(a);
      if (data.reads?.length) {
        await this.orchestrator.answer(a, input, data.reads, false, data.toolPlans, !b && !data.operations.length, data.readEvidence);
        const done = !data.operations.length;
        data.reads = [];
        delete data.readEvidence;
        await db.assistantInput.update({
          where: { id: input.id },
          data: { state: done ? 'DONE' : 'ANSWERED', extraction: done ? null : seal(data) },
        });
        if (done) return;
        await this.config.recheck(a);
      }
      if (!data.operations.length) {
        await db.assistantInput.update({ where: { id: input.id }, data: { state: 'DONE', extraction: null } });
        await this.insights.record(a, input.id, 'extract', 'UNRESOLVED');
        return notify('¿Quieres consultar un movimiento o proponer un gasto? Indica el concepto y, si vas a registrarlo, el importe.');
      }
      await this.insights.record(a, input.id, 'extract', 'EXTRACTED', Date.now() - start);
      const screen = b?.screen as Screen | undefined;
      const editing = b && screen?.name !== 'add';
      let batchId: string;
      if (editing && data.intent !== 'AMBIGUOUS') {
        const patches = data.operations.map((p) => ({
          ...p,
          operation: mergeFields(emptyOperation(), p.operation, at),
        }));
        // Solo extender a la selección una respuesta inequívoca al campo común solicitado.
        const first = patches[0];
        const fieldAnswer = screen?.name === 'field' && screen.field && data.intent === 'ANSWER' &&
          patches.length === 1 && !first.target && !first.operation.ambiguous.length &&
          Object.keys(first.operation.fields).length === 1 && first.operation.fields[screen.field];
        const changes = fieldAnswer
          ? fieldChanges(b, screen, first.operation)
          : changesFor(b, patches, screen?.name === 'edit' || screen?.name === 'field' ? screen.index : undefined);
        if (changes) {
          await this.batches.preview(a, b, changes, input);
          batchId = b.id;
        } else batchId = await this.batches.attach(a, input, data, at, undefined, true);
      } else {
        const ambiguous = data.intent !== 'NEW' && (!b || screen?.name !== 'add');
        batchId = await this.batches.attach(a, input, data, at, ambiguous ? undefined : b, ambiguous);
      }
      await this.batches.refresh(a, batchId, messageId);
    } catch (err) {
      if ((err instanceof TelegramError && err.retryable) || err instanceof ForbiddenException) throw err;
      if (!(
        err instanceof ProviderFailure ||
        err instanceof HttpException ||
        err instanceof TelegramError ||
        err instanceof TypeError
      ))
        throw err;
      const code = err instanceof ProviderFailure ? err.code : 'INVALID';
      await db.assistantInput.updateMany({
        where: { id: input.id, state: { not: 'DONE' } },
        data: { state: 'FAILED', extraction: null },
      });
      await this.insights.record(
        a,
        input.id,
        'extract',
        ['AUDIO', 'DENIED'].includes(code) ? 'FAILED' : (code as 'INVALID' | 'LIMIT' | 'UNAVAILABLE'),
      );
      await notify(
        code === 'LIMIT'
          ? 'Se alcanzó el límite configurado para IA.'
          : code === 'AUDIO'
            ? 'Revisa el formato del audio. Máximo 5 minutos y 20 MB.'
            : doc
              ? 'No se pudo importar. Revisa el CSV o la configuración del modelo de documentos.'
              : err instanceof ProviderFailure
                ? 'No pude interpretar el mensaje. Puedes volver a intentarlo.'
                : generic,
      );
    }
  }
}
