import { ForbiddenException, HttpException, Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { AssistantBatch } from '@prisma/client';
import { Actor, canApprove } from '../../common/tx-filters';
import { PrismaService } from '../../prisma/prisma.service';
import { ApprovalsService } from '../approvals/approvals.service';
import { seal, tokenDigest, unseal, verifiedButton } from '../telegram/telegram-crypto';
import { TelegramUpdate, telegramReplyId, updateActor } from '../telegram/telegram-update';
import { TelegramClient, TelegramError } from '../telegram/telegram.client';
import { Access, Configuration, json, object, ready, scope } from './configuration';
import { ReviewItem, reviewCorrection } from './review-edits';
import {
  MAX_SELECTED, PAGE, ReviewScreen, available, findItem, needsReply, ref, reviewView, same,
} from './review-view';

type Mode = ReviewScreen['mode'];
const denied = 'Revisión vencida, ajena o sin acceso.';
const changed = 'La solicitud cambió. Vuelve a revisar los datos.';
const actor = (a: Access): Actor => ({
  userId: a.userId, role: a.role, telegramId: a.telegramId, threadId: a.threadId,
  chatId: a.chatId, consentScope: a.preference?.consentScope,
});

// Una renovación de consentimiento, una ruta nueva o un cambio de rol
// exigen abrir otra revisión aunque se conserve el identificador del usuario.
const authorization = (a: Access) => tokenDigest(JSON.stringify([
  a.orgId, a.userId, String(a.telegramId), String(a.chatId), a.threadId,
  a.role, a.preference?.consentAt?.getTime(), a.preference?.consentScope,
]));
function matches(a: Access, s: ReviewScreen) {
  return a.consent && s.owner === String(a.telegramId) && s.authorization === authorization(a) &&
    (s.mode === 'mine' || canApprove(a.role));
}

function read(batch: AssistantBatch) {
  if (!object(batch.screen) || typeof batch.screen.review !== 'string') return null;
  let s: unknown;
  try {
    s = unseal(batch.screen.review);
  } catch {
    // Una vista anterior o ilegible no debe impedir la entrega en las demás.
    return null;
  }
  if (!object(s) || !['mine', 'review'].includes(String(s.mode)) || typeof s.owner !== 'string' || typeof s.authorization !== 'string' ||
      !/^\d+$/.test(s.owner) || !Array.isArray(s.visible) || !Array.isArray(s.selected)) return null;
  return s as unknown as ReviewScreen;
}

function back(s: ReviewScreen, note?: string): ReviewScreen {
  return { mode: s.mode, owner: s.owner, authorization: s.authorization, page: s.page, visible: s.visible, selected: s.selected, note };
}

@Injectable()
export class ReviewService {
  private readonly logger = new Logger(ReviewService.name);
  private recovering = false;
  constructor(
    private readonly db: PrismaService,
    private readonly config: Configuration,
    private readonly approvals: ApprovalsService,
    private readonly client: TelegramClient,
  ) {}

  async handle(a: Access, update: TelegramUpdate): Promise<boolean> {
    try {
      return await this.dispatch(a, update);
    } catch (error) {
      if (!(error instanceof ForbiddenException)) throw error;
      if (update.callback_query) await this.client.answerCallback(update.callback_query.id, denied);
      return true;
    }
  }

  private async currentMember(a: Access, batch: AssistantBatch) {
    // Si salió y volvió con el mismo rol, los botones de la membresía anterior caducaron.
    return this.db.orgMember.findFirst({
      where: {
        orgId: batch.orgId, userId: batch.userId, role: a.role, user: { telegramId: a.telegramId },
        joinedAt: { lte: batch.createdAt },
      },
      select: { id: true },
    });
  }

  private async live(a: Access, screen: ReviewScreen, batch: AssistantBatch) {
    const fresh = await this.config.recheck(a);
    if (!matches(fresh, screen) || batch.expiresAt <= new Date() || !await this.currentMember(fresh, batch)) {
      throw new ForbiddenException();
    }
    return fresh;
  }

  private async dispatch(a: Access, update: TelegramUpdate): Promise<boolean> {
    const msg = update.message;
    const cq = update.callback_query;
    const raw = msg?.text?.trim() ?? '';
    const cmd = /^\/(mias|revisar)(?:@([\w]+))?$/i.exec(raw);
    if (cmd?.[2] && process.env.TELEGRAM_BOT_USERNAME &&
        cmd[2].toLowerCase() !== process.env.TELEGRAM_BOT_USERNAME.toLowerCase()) return false;
    if (cq && !cq.data.startsWith('a:r:')) return false;
    const messageId = cq?.message.message_id ?? telegramReplyId(msg);
    if (!cmd && !messageId) return false;
    const who = updateActor(update);
    if (who.chatId !== a.chatId || who.threadId !== a.threadId || who.telegramId !== a.telegramId || !a.consent) {
      if (cq) await this.client.answerCallback(cq.id, denied);
      return true;
    }
    if (cmd) {
      const mode = cmd[1].toLowerCase() === 'mias' ? 'mine' : 'review';
      const current = await this.config.recheck(a);
      if (mode === 'review' && !canApprove(current.role)) {
        await this.client.send(a.chatId, 'Solo propietarios y administradores revisan. Usa /mias para ver tus solicitudes.', { threadId: a.threadId });
      } else await this.open(current, mode, update.update_id);
      return true;
    }

    const batch = await this.db.assistantBatch.findUnique({
      where: { chatId_messageId: { chatId: a.chatId, messageId: messageId! } },
    });
    if (!batch?.state.startsWith('REVIEW')) {
      if (cq) await this.client.answerCallback(cq.id, denied);
      return !!cq;
    }
    const screen = batch.state === 'REVIEW' && batch.userId === a.userId && batch.orgId === a.orgId &&
      batch.threadId === a.threadId && batch.expiresAt > new Date() ? read(batch) : null;
    if (!screen || !matches(a, screen)) {
      if (cq) await this.client.answerCallback(cq.id, denied);
      return true;
    }
    const current = await this.live(a, screen, batch);
    if (cq) {
      const data = verifiedButton('review:' + batch.id, cq.data)?.match(/^a:r:(\d+):([a-z]+):(\d+)$/);
      const resumed = screen.executing === update.update_id && data?.[2] === 'confirm' && Number(data[1]) + 1 === batch.version;
      if (!data || (!resumed && (Number(data[1]) !== batch.version || screen.executing !== undefined))) {
        await this.client.answerCallback(cq.id, 'Usa los botones actuales.');
        // Una edición de mensaje puede haber fallado después del commit.
        if (data && screen.executing === undefined && object(batch.screen) && batch.screen.renderPending === true) {
          await this.show(current, batch, screen, await this.list(current, screen.mode));
        }
        return true;
      }
      await this.client.answerCallback(cq.id);
      const items = await this.list(current, screen.mode);
      await this.press(current, batch, screen, items, data[2], Number(data[3]), update.update_id, resumed);
    } else if (needsReply(screen) && screen.executing === undefined) {
      await this.reply(current, batch, screen, await this.list(current, screen.mode), raw, msg?.date);
    }
    return true;
  }

  private async list(a: Access, mode: Mode) {
    const { orgId, chatId, threadId } = a;
    const route = { orgId, chatId, threadId, ...(mode === 'mine' && { userId: a.userId }) };
    const rows = await this.db.assistantDraft.findMany({
      where: { input: route, batch: route, entryId: { not: null } }, select: { entryId: true },
    });
    if (!rows.length) return [];
    const ids = rows.map((r) => r.entryId!);
    // Filtrar ANTES del límite y del mapeo de nombres del servicio de Aprobaciones.
    return (await this.approvals.list(orgId, actor(a), { scope: mode }, ids)).data;
  }

  private async open(a: Access, mode: Mode, updateId: number) {
    const items = await this.list(a, mode);
    const screen: ReviewScreen = {
      owner: String(a.telegramId), authorization: authorization(a), mode, page: 0, visible: items.slice(0, PAGE).map(ref), selected: [],
    };
    const existing = await this.db.assistantBatch.findFirst({
      where: { ...scope(a), state: 'REVIEW', screen: { path: ['opening'], equals: updateId } },
    });
    if (existing?.messageId) return;
    const batch = existing ?? await this.db.assistantBatch.create({ data: {
      ...scope(a), state: 'REVIEW', screen: json({ opening: updateId, review: seal(screen) }),
      expiresAt: new Date(Date.now() + a.settings.expiryHours * 3600_000),
    } });
    await this.live(a, screen, batch);
    const { text, buttons } = reviewView(batch, screen, items);
    const sent = await this.client.send(a.chatId, text, { threadId: a.threadId, buttons });
    const assigned = await this.db.assistantBatch.updateMany({
      where: { ...scope(a), id: batch.id, state: 'REVIEW', messageId: null, version: batch.version },
      data: { messageId: sent.message_id, screen: json({ opening: updateId, review: seal(screen) }) },
    });
    if (!assigned.count) await this.client.delete(a.chatId, sent.message_id);
  }

  private async persist(batch: AssistantBatch, s: ReviewScreen, closed = false) {
    const result = await this.db.assistantBatch.updateMany({
      where: { id: batch.id, version: batch.version, state: 'REVIEW', expiresAt: { gt: new Date() } },
      data: {
        version: { increment: 1 }, state: closed ? 'REVIEW_CLOSED' : 'REVIEW',
        screen: closed ? {} : json({ review: seal(s), renderPending: true }),
      },
    });
    return result.count === 1 ? { ...batch, version: batch.version + 1 } : null;
  }

  private async draw(a: Access, batch: AssistantBatch, s: ReviewScreen, items: ReviewItem[], repair = true) {
    await this.live(a, s, batch);
    const { text, buttons } = reviewView(batch, s, items);
    try {
      if (text.length > 4050) {
        await this.client.edit(batch.chatId, batch.messageId!, 'Demasiados detalles para Telegram. Revisa la solicitud en la web o Android.');
      } else await this.client.edit(batch.chatId, batch.messageId!, text, { buttons });
    } catch (err) {
      if (!(err instanceof TelegramError) || err.retryable) throw err;
      await this.persist(batch, s, true);
      return;
    }
    const acknowledged = await this.db.assistantBatch.updateMany({
      where: { ...scope(a), id: batch.id, version: batch.version, state: 'REVIEW' },
      data: { screen: json({ review: seal(s) }) },
    });
    if (!acknowledged.count && repair) {
      // Una edición lenta nunca debe dejar botones antiguos tras una actualización de otro canal.
      const latest = await this.db.assistantBatch.findFirst({ where: { ...scope(a), id: batch.id } });
      if (!latest || latest.state !== 'REVIEW') {
        await this.client.edit(batch.chatId, batch.messageId!, 'Revisión cerrada.');
      } else {
        const screen = read(latest);
        if (screen && screen.executing === undefined && matches(a, screen)) {
          await this.draw(a, latest, screen, await this.list(a, screen.mode), false);
        }
      }
    }
  }

  private async show(a: Access, batch: AssistantBatch, s: ReviewScreen, items: ReviewItem[]) {
    const selected = s.selected.filter((v) => findItem(items, v)?.canApprove);
    if ((s.detail && !findItem(items, s.detail)) || (s.intent === 'batch' && selected.length !== s.selected.length)) {
      s = back(s, changed);
    }
    s.selected = selected;
    s.page = Math.min(Math.max(0, s.page), Math.max(0, Math.ceil(items.length / PAGE) - 1));
    s.visible = items.slice(s.page * PAGE, s.page * PAGE + PAGE).map(ref);
    const updated = await this.persist(batch, s);
    if (updated) await this.draw(a, updated, s, items);
  }

  private async reply(a: Access, batch: AssistantBatch, s: ReviewScreen, items: ReviewItem[], text: string, date?: number) {
    const item = s.detail && findItem(items, s.detail);
    if (!item) return this.show(a, batch, back(s, changed), items);
    s.note = undefined;
    if (!text || text.startsWith('/')) s.note = 'Esta acción requiere una respuesta de texto.';
    else if (s.intent === 'reject' || s.intent === 'request') {
      if (text.length < 3 || text.length > 1000) s.note = 'El motivo debe tener de 3 a 1000 caracteres.';
      else s.reason = text;
    } else {
      try {
        s.correction = await reviewCorrection(this.db, a.orgId, item, text, date ? new Date(date * 1000) : new Date());
      } catch (err) {
        if (!(err instanceof HttpException) || err.getStatus() >= 500) throw err;
        s.note = err.message;
      }
    }
    await this.show(a, batch, s, items);
  }

  private async press(a: Access, batch: AssistantBatch, s: ReviewScreen, items: ReviewItem[], action: string, index: number, updateId: number, resumed: boolean) {
    s.note = undefined;
    if (action === 'close') {
      if (await this.persist(batch, s, true)) await this.client.edit(a.chatId, batch.messageId!, 'Revisión cerrada.');
      return;
    }
    if (action === 'confirm' && s.intent && !needsReply(s)) {
      const locked = resumed ? batch : await this.persist(batch, { ...s, executing: updateId });
      if (!locked) return;
      const current = await this.live(a, s, locked);
      let note: string;
      try {
        note = await this.execute(current, s, items);
      } catch (err) {
        if (!(err instanceof HttpException) || err.getStatus() >= 500) throw err;
        note = err instanceof ForbiddenException ? 'No tienes permiso para esta acción.' : err.message;
      }
      const fresh = await this.live(a, s, locked);
      return this.show(fresh, locked, { ...back(s, note), selected: [] }, await this.list(fresh, s.mode));
    }
    if (action === 'back') s = back(s);
    else if (action === 'cancel') s = { ...back(s), detail: s.detail };
    else if (action === 'next') s.page++;
    else if (action === 'prev') s.page--;
    else if (action === 'batch' && s.mode === 'review' && s.selected.length) s.intent = 'batch';
    else if (action === 'select' || action === 'view') {
      const item = s.visible[index] && findItem(items, s.visible[index]);
      if (!item) s.note = changed;
      else if (action === 'view') s.detail = ref(item);
      else if (s.mode === 'review' && item.canApprove) {
        if (s.selected.some((v) => same(v, item))) s.selected = s.selected.filter((v) => !same(v, item));
        else if (s.selected.length < MAX_SELECTED) s.selected.push(ref(item));
        else s.note = `Selecciona hasta ${MAX_SELECTED} por revisión.`;
      }
    } else if (s.detail) {
      const item = findItem(items, s.detail);
      if (item) s.intent = available(item, s.mode).find((v) => v === action);
    }
    await this.show(a, batch, s, items);
  }

  private async execute(a: Access, s: ReviewScreen, items: ReviewItem[]): Promise<string> {
    const { orgId } = a;
    const user = actor(a);
    if (s.intent === 'batch' && s.mode === 'review' && canApprove(a.role) && s.selected.length) {
      const { results } = await this.approvals.batchApprove(orgId, user, { confirmed: true, items: s.selected });
      return results.map((r, index) => {
        const label = r.ok ? 'Aprobada' : 'Sin aprobar · ' + (r.error ?? 'Actualiza la revisión').slice(0, 120);
        return `${index + 1}. ${label}`;
      }).join('\n');
    }
    const item = s.detail && findItem(items, s.detail);
    if (!item || !s.intent || !available(item, s.mode).includes(s.intent)) return changed;
    const { id, version } = item;
    switch (s.intent) {
      case 'approve':
      case 'correct':
        await this.approvals.approve(orgId, user, id, s.correction?.edits, version);
        return '✅ Movimiento aprobado.';
      case 'request':
      case 'reject':
        await this.approvals.reject(orgId, user, id, s.reason!, version, s.intent === 'request');
        return s.intent === 'request' ? 'Corrección solicitada al autor.' : 'Solicitud rechazada.';
      case 'edit':
        await this.approvals.edit(orgId, user, id, s.correction!.edits, version);
        return 'Solicitud editada. Sigue pendiente de aprobación.';
      case 'resubmit':
        await this.approvals.resubmit(orgId, user, id, version);
        return 'Solicitud reenviada. Sigue pendiente de aprobación.';
      case 'withdraw':
        await this.approvals.withdraw(orgId, user, id, version);
        return 'Solicitud retirada.';
      default: return changed;
    }
  }

  private async recipient(batch: AssistantBatch, screen: ReviewScreen) {
    const { chatId, threadId } = batch;
    const a = await this.config.access({ chatId, threadId, telegramId: BigInt(screen.owner) });
    if (a && a.userId === batch.userId && a.orgId === batch.orgId && matches(a, screen) &&
        await this.currentMember(a, batch)) return a;
    await this.persist(batch, screen, true);
    return null;
  }

  /** Recupera ediciones de Telegram sin repetir acciones financieras. Solo el
   * inbox original puede reanudar una confirmación con su update_id y firma. */
  @Interval(60_000)
  async recover() {
    if (this.recovering || !ready()) return;
    this.recovering = true;
    try {
      const rows = await this.db.assistantBatch.findMany({
        where: {
          state: 'REVIEW', messageId: { not: null }, expiresAt: { gt: new Date() },
          updatedAt: { lt: new Date(Date.now() - 120_000) }, screen: { path: ['renderPending'], equals: true },
        },
        orderBy: { updatedAt: 'asc' }, take: 10,
      });
      for (const batch of rows) {
        try {
          const screen = read(batch);
          if (!screen) continue;
          const recipient = await this.recipient(batch, screen);
          if (!recipient) continue;
          let next = screen;
          if (screen.executing !== undefined) {
            const active = await this.db.telegramInbox.findFirst({
              where: {
                updateId: BigInt(screen.executing), state: { in: ['PROCESSING', 'QUEUED'] },
                chatId: batch.chatId, threadId: batch.threadId, telegramId: recipient.telegramId,
              },
              select: { id: true },
            });
            if (active) continue;
            next = {
              ...back(screen, 'La revisión se interrumpió. Comprueba el estado actual antes de volver a confirmar.'),
              selected: [],
            };
          }
          // El cambio de versión en show permite que un solo proceso edite esta vista.
          await this.show(recipient, batch, next, await this.list(recipient, next.mode));
        } catch {
          this.logger.warn({ event: 'telegram_review_recovery_failed', id: batch.id });
        }
      }
    } catch {
      this.logger.warn({ event: 'telegram_review_recovery_unavailable' });
    } finally {
      this.recovering = false;
    }
  }

  /** El outbox llama también tras cambios desde web y Android. No interrumpir otras conversaciones. */
  async refresh(orgId: string, entryId: string) {
    const source = await this.db.assistantDraft.findUnique({
      where: { entryId }, select: { input: { select: { orgId: true, chatId: true, threadId: true } } },
    });
    if (source?.input.orgId !== orgId) return;
    const { chatId, threadId } = source.input;
    const batches = await this.db.assistantBatch.findMany({
      where: { orgId, chatId, threadId, state: 'REVIEW', messageId: { not: null }, expiresAt: { gt: new Date() } },
    });
    for (const batch of batches) {
      const screen = read(batch);
      if (!screen || screen.executing !== undefined) continue;
      const a = await this.recipient(batch, screen);
      if (!a) continue;
      const affected = [...screen.visible, ...screen.selected].find((v) => v.id === entryId);
      const retry = object(batch.screen) && batch.screen.renderPending === true;
      if (!retry && !affected && (screen.intent || screen.detail)) continue;
      const items = await this.list(a, screen.mode);
      if (retry) {
        await this.show(a, batch, screen, items);
        continue;
      }
      if (affected ? findItem(items, affected) : !items.some((i) => i.id === entryId)) continue;
      await this.show(a, batch, { ...screen, note: 'Lista actualizada.' }, items);
    }
  }
}
