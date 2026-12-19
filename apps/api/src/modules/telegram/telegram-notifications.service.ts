import { Injectable, Logger } from '@nestjs/common';
import { Debt, Prisma } from '@prisma/client';
import { debtInitialType } from '../../common/debt-balance.util';
import { ENTRY_HEAD, PENDING_LIVE } from '../../common/tx-filters';
import { PrismaService } from '../../prisma/prisma.service';
import { TelegramClient } from './telegram.client';

/** Un pago ingresado por web puede heredar la descripción de una deuda privada.
 * Consultar el origen de la apertura, incluso después de desconectar Telegram o
 * de borrar la deuda. Un fallo del aviso nunca invalida el movimiento confirmado. */
export async function canAnnounceDebt(
  db: Prisma.TransactionClient,
  orgId: string,
  debt: Pick<Debt, 'id' | 'orgId' | 'createdBy' | 'type' | 'aiAssisted'> | null,
): Promise<boolean> {
  if (!debt) return true;
  if (debt.orgId !== orgId) return false;
  if (!debt.aiAssisted) return true;
  if (!debt.createdBy) return false;
  try {
    const entries = await db.transaction.findMany({
      where: {
        orgId, debtId: debt.id, type: debtInitialType(debt.type), createdBy: debt.createdBy,
        aiAssisted: true, source: 'telegram',
      },
      select: { id: true, aiOperationId: true }, take: 2,
    });
    if (entries.length !== 1 || !entries[0].aiOperationId) return false;
    const author = { orgId, userId: debt.createdBy };
    const route = { select: { chatId: true, threadId: true } };
    const draft = await db.assistantDraft.findFirst({
      where: {
        id: entries[0].aiOperationId, entryId: entries[0].id, state: 'SUBMITTED', input: author, batch: author,
      },
      select: { input: route, batch: route },
    });
    return !!draft && draft.input.chatId < 0n &&
      draft.input.chatId === draft.batch.chatId && draft.input.threadId === draft.batch.threadId;
  } catch {
    Logger.warn({ event: 'telegram_debt_origin_unavailable' }, 'TelegramNotificationsService');
    return false;
  }
}

@Injectable()
export class TelegramNotificationsService {
  private readonly logger = new Logger(TelegramNotificationsService.name);
  constructor(private readonly prisma: PrismaService, private readonly client: TelegramClient) {}

  async notify(orgId: string, message: string) {
    try {
      const org = await this.prisma.organization.findUnique({
        where: { id: orgId }, select: { telegramChatId: true },
      });
      const chatId = org?.telegramChatId;
      if (!chatId) return;
      const route = await this.prisma.assistantRoute.findFirst({
        where: { orgId, chatId }, orderBy: { id: 'asc' }, select: { threadId: true },
      });
      // Los avisos heredados resaltaban el título con Markdown. Nombres, notas y
      // descripciones son datos de usuarios, así que se envían en texto plano.
      const plain = message.replace(/^([^\n*]*)\*([^*\n]+)\*/, '$1$2');
      await this.client.send(chatId, plain, { threadId: route?.threadId });
    } catch {
      this.logger.warn({ event: 'telegram_notification_failed', orgId });
    }
  }

  pendingQueue(orgId: string) {
    return this.prisma.transaction.count({ where: { orgId, ...PENDING_LIVE, ...ENTRY_HEAD } });
  }

  async notifyPending(
    orgId: string,
    authorId: string,
    tx: {
      type: string;
      description: string;
      amount: number;
      account: { name: string; currency: string };
      linkedTransaction?: { amount: number; account: { name: string; currency: string } } | null;
      debtId?: string | null;
    },
  ) {
    try {
      const [author, queue] = await Promise.all([
        this.prisma.user.findUnique({ where: { id: authorId }, select: { name: true } }),
        this.pendingQueue(orgId),
      ]);
      const types: Record<string, string> = {
        INCOME: 'Ingreso', EXPENSE: 'Gasto', TRANSFER: 'Transferencia', EXCHANGE: 'Cambio',
      };
      const kind = tx.debtId ? 'Deuda' : types[tx.type];
      const other = tx.linkedTransaction;
      await this.notify(orgId, [
        `⏳ Por aprobar — ${author?.name ?? '?'}`,
        `${kind} · ${tx.description}`,
        `${tx.account.name} · ${(tx.amount / 100).toFixed(2)} ${tx.account.currency}`,
        other ? `Destino · ${other.account.name} · ${(other.amount / 100).toFixed(2)} ${other.account.currency}` : '',
        `${queue} en cola`,
      ].filter(Boolean).join('\n'));
    } catch {
      this.logger.warn({ event: 'telegram_pending_notification_failed', orgId });
    }
  }
}
