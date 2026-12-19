import { HttpException, Injectable } from '@nestjs/common';
import { Prisma, Role, TelegramExpenseDraft } from '@prisma/client';
import { computeAccountBalance } from '../../common/account-balance.util';
import { canApprove } from '../../common/tx-filters';
import { PrismaService } from '../../prisma/prisma.service';
import { TransactionsService } from '../transactions/transactions.service';
import { TelegramAccessService, TelegramContext } from './telegram-access.service';
import { TelegramClient } from './telegram.client';
import { form, parseButton } from './telegram-picker';
import { TelegramCallback } from './telegram-update';

type Draft = TelegramExpenseDraft;
const TTL_MS = 15 * 60_000;
const EXPIRED = 'Esta opción ya no está disponible.';

@Injectable()
export class TelegramExpensesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly client: TelegramClient,
    private readonly access: TelegramAccessService,
    private readonly transactions: TransactionsService,
  ) {}

  async start(ctx: TelegramContext, messageId: number, expense?: { amount: number; description: string }) {
    const { chatId, threadId, orgId, userId, telegramId, defaultAccountId } = ctx;
    if (ctx.role === Role.VIEWER) return;
    const account = expense && defaultAccountId ? await this.prisma.account.findFirst({
      where: { id: defaultAccountId, orgId, isActive: true },
      select: { id: true, name: true, currency: true },
    }) : null;
    if (!account && !canApprove(ctx.role)) {
      await this.client.send(chatId, 'Pide al administrador que configure la cuenta con /cuenta.', { threadId });
      return;
    }
    const draft = await this.prisma.telegramExpenseDraft.upsert({
      where: { chatId_messageId: { chatId, messageId } },
      update: {},
      create: {
        orgId, userId, telegramId, chatId, threadId, messageId,
        accountId: account?.id ?? '', accountName: account?.name ?? '', currency: account?.currency ?? '',
        amount: expense?.amount ?? 0, description: expense?.description ?? '',
        state: account ? 'CONFIRM' : 'ACCOUNT:0', expiresAt: new Date(Date.now() + TTL_MS),
      },
    });
    if (draft.botMessageId || !this.owns(ctx, draft)) return;
    const { text, buttons } = await form(this.prisma, draft);
    if (!await this.stillOwned(draft)) return;
    const sent = await this.client.send(chatId, text, { threadId, replyTo: messageId, buttons });
    const assigned = await this.prisma.telegramExpenseDraft.updateMany({
      where: { id: draft.id, botMessageId: null }, data: { botMessageId: sent.message_id },
    });
    if (assigned.count !== 1) await this.client.delete(chatId, sent.message_id);
  }

  private owns(ctx: TelegramContext, draft: Draft) {
    return ctx.orgId === draft.orgId && ctx.userId === draft.userId && ctx.telegramId === draft.telegramId &&
      ctx.chatId === draft.chatId && ctx.threadId === draft.threadId && ctx.role !== Role.VIEWER &&
      (!ctx.joinedAt || ctx.joinedAt <= draft.createdAt) &&
      draft.expiresAt > new Date() && (!draft.state.startsWith('ACCOUNT') || canApprove(ctx.role));
  }

  private async stillOwned(draft: Draft) {
    const { chatId, telegramId, threadId } = draft;
    const current = await this.access.authorize({ chatId, telegramId, threadId: threadId ?? 0 });
    return !!current && this.owns(current, draft);
  }

  private async transition(draft: Draft, state: string, data: Partial<Pick<Draft, 'categoryId' | 'accountId' | 'currency' | 'accountName'>> = {},
    db: Prisma.TransactionClient = this.prisma) {
    const where = { id: draft.id, state: draft.state, version: draft.version, expiresAt: { gt: new Date() } };
    const result = await db.telegramExpenseDraft.updateMany({
      where, data: { ...data, state, version: { increment: 1 } },
    });
    return result.count === 1 ? { ...draft, ...data, state, version: draft.version + 1 } : null;
  }

  async callback(ctx: TelegramContext, callback: TelegramCallback) {
    const { chatId } = ctx;
    const botMessageId = callback.message.message_id;
    if (callback.from.is_bot || callback.from.id !== Number(ctx.telegramId) ||
        callback.message.chat.id !== Number(chatId) || (callback.message.message_thread_id ?? 0) !== ctx.threadId) {
      return this.client.answerCallback(callback.id, EXPIRED);
    }
    const draft = await this.prisma.telegramExpenseDraft.findUnique({
      where: { chatId_botMessageId: { chatId, botMessageId } },
    });
    if (!draft || draft.botMessageId !== botMessageId || !this.owns(ctx, draft)) {
      return this.client.answerCallback(callback.id, EXPIRED);
    }
    const command = parseButton(draft.id, callback.data);
    if (!command || command.version > draft.version || !await this.stillOwned(draft)) {
      return this.client.answerCallback(callback.id, EXPIRED);
    }
    if (command.version < draft.version) {
      // El worker puede haber persistido la transición antes de perder la red.
      // Recuperar la vista jamás vuelve a aplicar el comando anterior.
      await this.client.answerCallback(callback.id, EXPIRED);
      const sameSave = command.action === 'c' && command.arg === draft.categoryId;
      if (command.version + 1 === draft.version && (draft.state !== 'SAVING' || sameSave)) await this.render(draft);
      return;
    }
    const { action, arg } = command;
    const stage = draft.state.split(':')[0];
    let next: Draft | null = null;
    if (action === 'x' && ['CONFIRM', 'CATEGORIES', 'ACCOUNT'].includes(stage)) {
      next = await this.transition(draft, 'CANCELLED');
    } else if (action === 'y' && stage === 'CONFIRM') {
      next = await this.transition(draft, 'CATEGORIES:0');
    } else if (action === 'n' && ['CATEGORIES', 'ACCOUNT'].includes(stage)) {
      next = await this.transition(draft, stage + ':' + arg);
    } else if (action === 'b' && stage === 'CATEGORIES') {
      next = await this.transition(draft, 'CATEGORIES:0', { categoryId: null });
    } else if (action === 'a' && stage === 'ACCOUNT' && canApprove(ctx.role)) {
      next = await this.chooseAccount(ctx, draft, arg);
    } else if ((action === 'p' || action === 'c') && stage === 'CATEGORIES') {
      const category = await this.prisma.category.findFirst({
        where: { id: arg, orgId: ctx.orgId, kind: { not: 'INCOME' }, parentId: draft.categoryId },
        select: { id: true },
      });
      if (category) {
        next = await this.transition(draft, action === 'p' ? 'CATEGORIES:0' : 'SAVING', { categoryId: category.id });
      }
    }
    await this.client.answerCallback(callback.id, next ? undefined : EXPIRED);
    if (next) await this.render(next);
  }

  private chooseAccount(ctx: TelegramContext, draft: Draft, accountId: string) {
    return this.prisma.$transaction(async (db) => {
      const current = await this.access.authorize(ctx, db);
      if (!current || !this.owns(current, draft) || !canApprove(current.role)) return null;
      const account = await db.account.findFirst({
        where: { id: accountId, orgId: ctx.orgId, isActive: true },
        select: { name: true, currency: true },
      });
      if (!account) return null;
      const next = await this.transition(draft, 'ACCOUNT_SET', {
        accountId, accountName: account.name, currency: account.currency,
      }, db);
      if (!next) return null;
      await db.organization.update({ where: { id: ctx.orgId }, data: { defaultAccountId: accountId } });
      return next;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  }

  private async render(draft: Draft) {
    const { chatId, botMessageId, state } = draft;
    if (!botMessageId || state === 'SAVED' || state === 'FAILED') return;
    if (state === 'SAVING') return this.saveExpense(draft, botMessageId);
    if (state === 'CANCELLED') return this.client.edit(chatId, botMessageId, 'Cancelado.');
    if (state === 'ACCOUNT_SET') {
      if (!await this.stillOwned(draft)) return;
      const info = `Cuenta predeterminada · ${draft.accountName} (${draft.currency})`;
      return this.client.edit(chatId, botMessageId, info + (draft.amount ? '\nEnvía el gasto de nuevo.' : ''));
    }
    const { text, buttons } = await form(this.prisma, draft);
    if (!await this.stillOwned(draft)) return;
    return this.client.edit(chatId, botMessageId, text, { buttons });
  }

  private async saveExpense(draft: Draft, messageId: number) {
    const { id, orgId, userId, telegramId, chatId, accountId, categoryId, description, amount } = draft;
    if (!categoryId) return;
    const find = () => this.prisma.transaction.findUnique({
      where: { telegramExpenseId: id }, include: { category: true, account: true },
    });
    let tx = await find();
    if (!tx) {
      if (!await this.stillOwned(draft)) return;
      try {
        tx = await this.transactions.create(orgId, userId, {
          date: draft.createdAt.toISOString(), type: 'EXPENSE', description, amount, categoryId, accountId,
        }, { source: 'telegram', telegramId, telegramExpenseId: id });
      } catch (err) {
        if (err instanceof HttpException && err.getStatus() < 500) {
          await this.client.edit(chatId, messageId, 'No se pudo registrar el gasto. Revisa los permisos, la cuenta, la categoría y el período contable.');
          await this.transition(draft, 'FAILED');
          return;
        }
        if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== 'P2002') throw err;
        tx = await find();
        if (!tx) throw err;
      }
    }
    if (tx.orgId !== orgId || tx.createdBy !== userId) return;
    const applied = tx.status === 'APPROVED' && !tx.deletedAt;
    const title = tx.deletedAt ? 'Gasto retirado' : tx.status === 'REJECTED' ? 'Gasto rechazado'
      : applied ? '✅ Gasto registrado' : '⏳ Gasto pendiente de aprobación';
    const author = await this.prisma.user.findUnique({ where: { id: userId }, select: { name: true } });
    const lines = [
      title, tx.description, `${(tx.amount / 100).toFixed(2)} ${tx.account.currency} · ${tx.account.name}`,
      tx.category?.name, author?.name,
    ];
    if (applied) {
      const balance = await computeAccountBalance(this.prisma, tx.accountId, orgId);
      lines.push(`Saldo · ${(balance / 100).toFixed(2)} ${tx.account.currency}`);
    }
    if (!await this.stillOwned(draft)) return;
    await this.client.edit(chatId, messageId, lines.filter(Boolean).join('\n'));
    await this.transition(draft, 'SAVED');
  }
}
