import { Injectable } from '@nestjs/common';
import { Role, TransactionStatus } from '@prisma/client';
import { computeAccountBalances } from '../../common/account-balance.util';
import { APP_TZ, resolveRange } from '../../common/date-range.util';
import { ENTRY_HEAD, PENDING_LIVE, flowWhere, pendingScope } from '../../common/tx-filters';
import { PrismaService } from '../../prisma/prisma.service';
import { TelegramAccessService, TelegramContext } from './telegram-access.service';
import { TelegramClient, TelegramError } from './telegram.client';
import { TelegramExpensesService } from './telegram-expenses.service';
import { telegramAddressing, telegramCommand } from './telegram-addressing';
import { parseTelegramUpdate, telegramReplyId, updateActor } from './telegram-update';

const format = (amount: number, currency: string) => `${(amount / 100).toFixed(2)} ${currency}`;
const personalCode = /^[\w-]{32}$/;

export function parseClassicExpense(text: string) {
  const match = /^(\d+)[ \t]+(.{1,1024})$/u.exec(text);
  if (!match) return null;
  const amount = Number(match[1]) * 100;
  const description = match[2].trim();
  if (!description || !Number.isSafeInteger(amount) || amount <= 0 || amount > 2147483647) return null;
  return { amount, description };
}

@Injectable()
export class TelegramService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly client: TelegramClient,
    private readonly access: TelegramAccessService,
    private readonly expenses: TelegramExpensesService,
  ) {}

  async handleUpdate(input: unknown, receivedAt?: Date) {
    const update = parseTelegramUpdate(input);
    if (!update) return;
    const actor = updateActor(update);
    const { chatId, telegramId, threadId } = actor;
    if (update.my_chat_member) return this.access.botRemoved(chatId);
    const callback = update.callback_query;
    if (callback) {
      const ctx = await this.access.authorize(actor);
      if (!ctx || (receivedAt && ctx.joinedAt && receivedAt < ctx.joinedAt) || !callback.data.startsWith('e:')) {
        return this.client.answerCallback(callback.id, 'Acceso denegado o formulario caducado.');
      }
      return this.expenses.callback(ctx, callback);
    }
    const msg = update.message;
    if (!msg) return;
    const username = process.env.TELEGRAM_BOT_USERNAME;
    const { text, mentioned } = telegramAddressing(msg, username);
    if (!text) return;
    const parsed = telegramCommand(text, username);
    if (parsed && !parsed.own) return;
    const command = parsed ? '/' + parsed.name : '';
    const rest = parsed ? text.replace(/^\S+\s*/, '') : '';
    const send = (value: string) => this.client.send(chatId, value, { threadId });
    if (msg.chat.type === 'private') {
      if (!msg.text || (command !== '/start' && !personalCode.test(text))) return;
      const code = command === '/start' ? rest : text;
      if (code && await this.access.linkPrivate(telegramId, code)) return send('✅ Tu Telegram está vinculado a Eco.');
      // El enlace de inicio se puede volver a abrir tras consumir el código.
      if (await this.access.isLinked(telegramId)) {
        return send('Tu Telegram ya está vinculado a Eco. Revisa el chat directo en Ajustes → Asistente de Telegram.');
      }
      return send(code
        ? 'Código no válido o caducado. Genera otro en Ajustes de Eco.'
        : 'Abre Ajustes en Eco y genera un código de vinculación personal.');
    }

    const connect = command === '/conectar' || command === '/start';
    const candidate = connect ? rest : text;
    if (personalCode.test(candidate) && await this.access.revokeExposedCode(candidate)) {
      if (msg.text) await this.client.delete(chatId, msg.message_id).catch(() => undefined);
      return send('Código personal anulado por seguridad. Genera otro en Eco y envíalo al bot en privado.');
    }
    // Un pie de audio o documento solo permite anular un código personal expuesto.
    if (!msg.text) return;
    if (connect) {
      if (command === '/start' && !rest) {
        return send('Usa /balance, /resumen o /deudas para recibir consultas por privado. Para conectar el grupo, usa /conectar con un código de grupo.');
      }
      if (!rest) return send('Genera un código de grupo en Organización → Telegram de Eco.');
      const connected = await this.access.connect(actor, rest);
      // Solo se intenta retirar el comando de emparejamiento, nunca conversaciones ni audios.
      if (connected) await this.client.delete(chatId, msg.message_id).catch(() => undefined);
      return send(connected
        ? '✅ Grupo o tema conectado. Aquí se aplican los ajustes del asistente de la organización.'
        : 'No se pudo conectar este grupo o tema. Revisa los permisos y el código en Organización → Telegram.');
    }

    // Una respuesta pertenece a su diálogo. Nunca la reinterpretamos como alta tradicional.
    if (telegramReplyId(msg) && (command === '/clasico' || !command)) {
      if (command === '/clasico') await send('Envía /clasico como mensaje nuevo, fuera del formulario.');
      return;
    }
    // Quitar la mención permite reconocer comandos, nunca convertir una invocación de IA en un gasto clásico.
    if (mentioned && !command) return;
    const expense = parseClassicExpense(command === '/clasico' ? rest : text);
    if (!expense && !['/balance', '/resumen', '/deudas', '/cuenta', '/desconectar', '/clasico'].includes(command)) return;
    const ctx = await this.access.authorize(actor);
    if (receivedAt && ctx?.joinedAt && receivedAt < ctx.joinedAt) return;
    if (!ctx) return send('No hay acceso a esta función en este grupo o tema. Revisa los permisos en Eco.');
    switch (command) {
      case '/balance': return this.balance(ctx);
      case '/resumen': return this.summary(ctx);
      case '/deudas': return this.debts(ctx);
      case '/desconectar':
        return send(await this.access.disconnect(ctx)
          ? 'Grupo o tema desconectado de Eco.'
          : 'El propietario debe administrar también este grupo.');
      case '/cuenta': return this.expenses.start(ctx, msg.message_id);
      default: {
        if (!expense) return send('Ejemplo de gasto clásico en unidades enteras · /clasico 3000 gym');
        if (ctx.role === Role.VIEWER) return send('No tienes permiso para registrar gastos.');
        return this.expenses.start(ctx, msg.message_id, expense);
      }
    }
  }

  private async report(ctx: TelegramContext, lines: string[]) {
    let page = '';
    const pages: string[] = [];
    for (const line of lines) {
      if (page && page.length + line.length > 3900) {
        pages.push(page);
        page = '';
      }
      page += line.slice(0, 3900) + '\n';
    }
    if (page) pages.push(page);
    const notice = (text: string) => this.client.send(ctx.chatId, text, { threadId: ctx.threadId });
    for (const part of pages) {
      const fresh = await this.access.authorize(ctx);
      if (!fresh || fresh.userId !== ctx.userId || fresh.orgId !== ctx.orgId || fresh.role !== ctx.role) return;
      try {
        await this.client.send(fresh.telegramId, part);
      } catch (err) {
        if (err instanceof TelegramError && (err.code === 403 || err.code === 400)) {
          await notice('Abre el chat privado con el bot y pulsa Iniciar antes de volver a consultar.');
          return;
        }
        throw err;
      }
    }
    await notice('Consulta enviada por privado.');
  }

  private queue(ctx: TelegramContext) {
    const scope = pendingScope(ctx);
    return scope ? this.prisma.transaction.count({
      where: { orgId: ctx.orgId, ...PENDING_LIVE, ...ENTRY_HEAD, ...scope },
    }) : 0;
  }

  private async balance(ctx: TelegramContext) {
    const { orgId } = ctx;
    const accounts = await this.prisma.account.findMany({
      where: { orgId, isActive: true }, select: { id: true, name: true, currency: true },
    });
    if (!accounts.length) return this.report(ctx, ['No hay cuentas activas.']);
    const accountIds = accounts.map((a) => a.id);
    const scope = pendingScope(ctx);
    const [balances, pending, queue] = await Promise.all([
      computeAccountBalances(this.prisma, orgId, { accountIds }),
      scope ? computeAccountBalances(this.prisma, orgId, {
        accountIds, statuses: [TransactionStatus.PENDING], extraWhere: scope,
      }) : new Map<string, number>(),
      this.queue(ctx),
    ]);
    const lines = ['💰 Saldos'];
    for (const a of accounts) {
      lines.push(`${a.name} · ${format(balances.get(a.id) ?? 0, a.currency)}`);
      const amount = pending.get(a.id);
      if (amount) lines.push(`    ⏳ Pendiente · ${format(amount, a.currency)}`);
    }
    if (queue) lines.push(`${queue} por aprobar, sin efecto sobre el saldo.`);
    await this.report(ctx, lines);
  }

  private async summary(ctx: TelegramContext) {
    const range = resolveRange();
    const rows = await this.prisma.transaction.findMany({
      where: flowWhere({ orgId: ctx.orgId, date: { gte: range.from, lt: range.to } }),
      select: { amount: true, type: true, account: { select: { currency: true } } },
    });
    const totals = new Map<string, { income: number; expense: number }>();
    for (const tx of rows) {
      const currency = tx.account.currency;
      const bucket = totals.get(currency) ?? { income: 0, expense: 0 };
      if (tx.type === 'INCOME') bucket.income += tx.amount;
      else bucket.expense += tx.amount;
      totals.set(currency, bucket);
    }
    const month = range.from.toLocaleString('es', { month: 'long', timeZone: APP_TZ });
    const lines = [`📈 Resumen de ${month}`];
    if (!totals.size) lines.push('Sin movimientos este mes.');
    for (const [currency, { income, expense }] of totals) {
      lines.push(`Ingresos · ${format(income, currency)}`, `Gastos · ${format(expense, currency)}`,
        `Balance · ${format(income - expense, currency)}`);
    }
    const queue = await this.queue(ctx);
    if (queue) lines.push(`⏳ ${queue} por aprobar, sin incluir en los totales.`);
    await this.report(ctx, lines);
  }

  private async debts(ctx: TelegramContext) {
    const debts = await this.prisma.debt.findMany({
      where: {
        orgId: ctx.orgId, deletedAt: null, approvalStatus: TransactionStatus.APPROVED,
        status: { in: ['PENDING', 'PARTIAL'] },
      },
      orderBy: { createdAt: 'desc' },
      select: { type: true, personName: true, totalAmount: true, paidAmount: true, currency: true },
    });
    if (!debts.length) return this.report(ctx, ['✅ No hay deudas pendientes.']);
    const lines = ['Deudas pendientes'];
    for (const type of ['RECEIVABLE', 'PAYABLE']) {
      const rows = debts.filter((d) => d.type === type);
      if (!rows.length) continue;
      lines.push(type === 'RECEIVABLE' ? '📥 Por cobrar' : '📤 Por pagar');
      for (const row of rows) lines.push(`${row.personName} · ${format(row.totalAmount - row.paidAmount, row.currency)}`);
    }
    await this.report(ctx, lines);
  }
}
