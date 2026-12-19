import { Role, TelegramExpenseDraft } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { TransactionsService } from '../transactions/transactions.service';
import { TelegramAccessService, TelegramContext } from './telegram-access.service';
import { TelegramExpensesService } from './telegram-expenses.service';
import { form, parseButton } from './telegram-picker';
import { TelegramCallback, TelegramUpdate } from './telegram-update';
import { TelegramClient, TelegramError } from './telegram.client';
import { parseClassicExpense, TelegramService } from './telegram.service';

const ctx: TelegramContext = {
  orgId: 'org', userId: 'author', role: Role.ACCOUNTANT, telegramId: 42n,
  chatId: -100n, threadId: 7, defaultAccountId: 'cash',
};
const reference = { message_id: 8, message_thread_id: 7, chat: { id: -100, type: 'supergroup' as const } };
const callback = (data: string): TelegramCallback => ({
  id: 'cq', from: { id: 42 }, message: reference, data,
});
const update = (text: string): TelegramUpdate => ({
  update_id: 1, message: { ...reference, from: { id: 42 }, text },
});
const privateUpdate = (text: string, from = 42): TelegramUpdate => ({
  update_id: 2, message: { message_id: 5, from: { id: from }, chat: { id: 42, type: 'private' }, text },
});
const env = process.env;
beforeEach(() => {
  process.env = { ...env, TELEGRAM_WEBHOOK_SECRET: 'testing', TELEGRAM_BOT_USERNAME: '@Eco_bot' };
});
afterEach(() => { process.env = env; });

function fixture(state = 'CONFIRM') {
  let draft: TelegramExpenseDraft = {
    id: 'draft', orgId: ctx.orgId, userId: ctx.userId, telegramId: ctx.telegramId,
    chatId: ctx.chatId, threadId: ctx.threadId, accountId: 'cash', accountName: 'Caja',
    amount: 15000, description: 'Agua', categoryId: null, currency: 'MN', messageId: 6, botMessageId: 8,
    version: 0, state, expiresAt: new Date(Date.now() + 60_000), createdAt: new Date(), updatedAt: new Date(),
  };
  const access = {
    authorize: jest.fn().mockResolvedValue(ctx), revokeExposedCode: jest.fn().mockResolvedValue(false),
    linkPrivate: jest.fn().mockResolvedValue(true), connect: jest.fn().mockResolvedValue(true),
    isLinked: jest.fn().mockResolvedValue(false),
  };
  const client = { send: jest.fn(), answerCallback: jest.fn(), edit: jest.fn(), delete: jest.fn().mockResolvedValue(true) };
  const db = {
    telegramExpenseDraft: {
      findUnique: jest.fn(async () => draft),
      updateMany: jest.fn(async ({ where, data }) => {
        if (where.version !== draft.version || where.state !== draft.state) return { count: 0 };
        draft = { ...draft, ...data, version: draft.version + 1 };
        return { count: 1 };
      }),
    },
    transaction: { groupBy: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null) },
    category: {
      findMany: jest.fn().mockResolvedValue([{ id: 'water', name: 'Agua', parentId: null }]),
      findFirst: jest.fn().mockResolvedValue({ id: 'water' }),
    },
    user: { findUnique: jest.fn().mockResolvedValue({ name: 'Ana' }) },
    debt: { findMany: jest.fn().mockResolvedValue([
      { type: 'PAYABLE', personName: 'Ana', totalAmount: 15500, paidAmount: 500, currency: 'MN' },
    ]) },
  };
  const tx = {
    orgId: ctx.orgId, createdBy: ctx.userId, amount: draft.amount, description: draft.description,
    account: { name: 'Caja', currency: 'MN' }, status: 'PENDING', category: { name: 'Agua' },
  };
  const transactions = { create: jest.fn().mockResolvedValue(tx) };
  const prisma = db as unknown as PrismaService;
  const expenses = new TelegramExpensesService(
    prisma, client as unknown as TelegramClient, access as unknown as TelegramAccessService,
    transactions as unknown as TransactionsService,
  );
  const service = new TelegramService(
    prisma, client as unknown as TelegramClient, access as unknown as TelegramAccessService, expenses,
  );
  return { client, db, expenses, service, transactions, access, tx, draft: () => draft, view: () => form(prisma, draft) };
}

describe('Telegram clásico', () => {
  it('una orden o un botón encolados antes de la membresía actual no tienen efecto', async () => {
    const { service, access, client, transactions } = fixture();
    access.authorize.mockResolvedValue({ ...ctx, joinedAt: new Date() });
    await service.handleUpdate(update('/balance'), new Date(0));
    await service.handleUpdate({ update_id: 2, callback_query: callback('e:0:x::tamper') }, new Date(0));
    expect(client.send).not.toHaveBeenCalled();
    expect(client.answerCallback).toHaveBeenCalledWith('cq', expect.stringContaining('denegado'));
    expect(transactions.create).not.toHaveBeenCalled();
  });
  it('convierte unidades a centavos sin aceptar desbordes, fórmulas o decimales ambiguos', () => {
    expect(parseClassicExpense('3000 gimnasio')).toEqual({ amount: 300000, description: 'gimnasio' });
    for (const text of ['1.500 café', '1.50 dulces', '0 leche', '21474837 agua', '3000', '1+2 compra']) {
      expect(parseClassicExpense(text)).toBeNull();
    }
  });

  it('respeta /clasico y conserva el mensaje original', async () => {
    const { expenses, service, client } = fixture();
    const start = jest.spyOn(expenses, 'start').mockResolvedValue();
    await service.handleUpdate(update('/clasico 500 agua'));
    expect(start).toHaveBeenCalledWith(ctx, 8, { amount: 50000, description: 'agua' });
    expect(client.delete).not.toHaveBeenCalled();
  });

  it('reconoce menciones iniciales y sufijos propios en consultas tradicionales', async () => {
    const { service, client, access } = fixture();
    const request = update('@ECO_bot /deudas');
    request.message!.entities = [{ type: 'mention', offset: 0, length: '@ECO_bot'.length }];
    await service.handleUpdate(request);
    await service.handleUpdate(update('/deudas@Eco_bot'));
    expect(client.send).toHaveBeenCalledTimes(4);
    expect(client.send).toHaveBeenNthCalledWith(1, ctx.telegramId, expect.stringContaining('150.00 MN'));
    expect(client.send).toHaveBeenNthCalledWith(3, ctx.telegramId, expect.stringContaining('150.00 MN'));
    access.authorize.mockClear();
    await service.handleUpdate(update('@Eco_bot /deudas@Otro_bot'));
    await service.handleUpdate(update('/deudas@Eco_bot@Otro_bot'));
    delete process.env.TELEGRAM_BOT_USERNAME;
    await service.handleUpdate(update('/deudas@Eco_bot'));
    expect(access.authorize).not.toHaveBeenCalled();
  });

  it('una mención de IA o una respuesta nunca activa el atajo implícito de gasto', async () => {
    const { service, expenses } = fixture();
    const start = jest.spyOn(expenses, 'start').mockResolvedValue();
    for (const text of [
      '@Eco_bot 700 agua', '700 agua @Eco_bot', '700 @Eco_bot agua', '/ia@Eco_bot 700 agua',
      '@Eco_bot /ia 700 agua', '@Eco_bot /clasico@Otro_bot 700 agua',
    ]) await service.handleUpdate(update(text));
    for (const text of ['@Eco_bot /clasico 700 agua', '/clasico@Eco_bot 700 agua', '@Eco_bot 700 agua']) {
      await service.handleUpdate({ update_id: 2, message: {
        ...update(text).message, is_topic_message: true, reply_to_message: { message_id: 6 },
      } });
    }
    expect(start).not.toHaveBeenCalled();
    await service.handleUpdate(update('@Eco_bot /clasico 700 agua'));
    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith(ctx, 8, { amount: 70000, description: 'agua' });
  });

  it('anula el código personal expuesto tras una mención sin vincular, revelar el valor ni borrar audios', async () => {
    const { service, client, access } = fixture();
    const code = 'Ab_C'.repeat(8);
    access.revokeExposedCode.mockResolvedValue(true);
    for (const text of ['@Eco_bot ' + code, '@Eco_bot /start ' + code, '/conectar@Eco_bot ' + code]) {
      await service.handleUpdate(update(text));
    }
    await service.handleUpdate({ update_id: 3, message: {
      ...reference, from: { id: 42 }, caption: '@Eco_bot ' + code, voice: { file_id: 'test' },
    } });
    expect(access.revokeExposedCode.mock.calls).toEqual([[code], [code], [code], [code]]);
    expect(access.linkPrivate).not.toHaveBeenCalled();
    expect(access.connect).not.toHaveBeenCalled();
    expect(client.delete).toHaveBeenCalledTimes(3);
    expect(client.send).toHaveBeenCalledTimes(4);
    expect(client.send.mock.calls.every(([, text]) => !text.includes(code))).toBe(true);
  });

  it('admite la vinculación privada y de grupo sin mezclar destinos', async () => {
    const { service, access } = fixture();
    const code = 'Tx_1'.repeat(8);
    await service.handleUpdate(privateUpdate('@Eco_bot /start ' + code));
    expect(access.linkPrivate).toHaveBeenCalledWith(ctx.telegramId, code);
    expect(access.isLinked).not.toHaveBeenCalled();
    expect(access.connect).not.toHaveBeenCalled();
    await service.handleUpdate(update('@Eco_bot /conectar ' + code));
    expect(access.connect).toHaveBeenCalledWith({ chatId: -100n, threadId: 7, telegramId: 42n }, code);
    expect(access.linkPrivate).toHaveBeenCalledTimes(1);
  });

  it('consulta únicamente el vínculo personal del remitente, sin cargar datos de su cuenta', async () => {
    const { db, client } = fixture();
    const access = new TelegramAccessService(db as unknown as PrismaService, client as unknown as TelegramClient);
    db.user.findUnique.mockResolvedValueOnce({ id: 'author' }).mockResolvedValueOnce(null);
    await expect(access.isLinked(42n)).resolves.toBe(true);
    await expect(access.isLinked(43n)).resolves.toBe(false);
    expect(db.user.findUnique).toHaveBeenCalledWith({ where: { telegramId: 42n }, select: { id: true } });
    expect(db.user.findUnique).toHaveBeenCalledWith({ where: { telegramId: 43n }, select: { id: true } });
  });

  it('al abrir de nuevo el enlace o usar /start en privado reconoce el vínculo actual sin pedir otro código', async () => {
    const { service, access, client } = fixture();
    const code = 'Tx_1'.repeat(8);
    access.linkPrivate.mockResolvedValue(false);
    access.isLinked.mockResolvedValue(true);
    for (const text of ['/start', '/start@Eco_bot ' + code, code]) {
      await service.handleUpdate(privateUpdate(text));
    }
    expect(access.linkPrivate.mock.calls).toEqual([[42n, code], [42n, code]]);
    expect(access.isLinked.mock.calls).toEqual([[42n], [42n], [42n]]);
    expect(client.send).toHaveBeenCalledTimes(3);
    for (const [chat, text] of client.send.mock.calls) {
      expect(chat).toBe(42n);
      expect(text).toContain('ya está vinculado');
      expect(text).not.toMatch(/código|genera/i);
      expect(text).not.toContain(code);
    }
  });

  it('solo solicita el código cuando falta el vínculo y descarta mensajes privados de otro remitente', async () => {
    const { service, access, client } = fixture();
    access.linkPrivate.mockResolvedValue(false);
    await service.handleUpdate(privateUpdate('/start', 99));
    expect(access.isLinked).not.toHaveBeenCalled();
    await service.handleUpdate(privateUpdate('/start'));
    await service.handleUpdate(privateUpdate('/start ' + 'Tx_1'.repeat(8)));
    expect(client.send).toHaveBeenCalledTimes(2);
    expect(client.send.mock.calls[0][1]).toContain('vinculación personal');
    expect(client.send.mock.calls[1][1]).toContain('no válido o caducado');
  });

  it('la ayuda y los avisos de acceso en el grupo no informan del vínculo personal', async () => {
    const { service, access, client } = fixture();
    access.authorize.mockResolvedValue(null);
    access.connect.mockResolvedValue(false);
    for (const text of ['/start', '/conectar ' + 'Tx_1'.repeat(8), '/balance']) {
      await service.handleUpdate(update(text));
    }
    expect(access.isLinked).not.toHaveBeenCalled();
    expect(client.send).toHaveBeenCalledTimes(3);
    expect(client.send.mock.calls[0][1]).toContain('/balance');
    for (const [chat, text, options] of client.send.mock.calls) {
      expect(chat).toBe(-100n);
      expect(options).toEqual({ threadId: 7 });
      expect(text).not.toMatch(/vincul|cuenta|Tx_1/i);
    }
  });

  it('responder a un formulario no crea un gasto clásico, pero un mensaje nuevo en el tema sí', async () => {
    const { expenses, service } = fixture();
    const start = jest.spyOn(expenses, 'start').mockResolvedValue();
    const reply = (text: string, root: number) => ({
      update_id: 3, message: {
        ...update(text).message, is_topic_message: true, reply_to_message: { message_id: root },
      },
    });
    await service.handleUpdate(reply('/clasico 700 agua', 3));
    await service.handleUpdate(reply('700 agua', 3));
    await service.handleUpdate({ update_id: 4, message: { ...reference, from: { id: 42 }, voice: { file_id: 'audio' } } });
    expect(start).not.toHaveBeenCalled();
    await service.handleUpdate(reply('700 agua', 7));
    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith(ctx, 8, { amount: 70000, description: 'agua' });
  });

  it('entrega consultas en privado tras revalidar, incluso si falla el envío el grupo nunca recibe detalles', async () => {
    const { service, client, access } = fixture();
    await service.handleUpdate(update('/deudas'));
    expect(client.send).toHaveBeenNthCalledWith(1, 42n, expect.stringContaining('150.00 MN'));
    expect(client.send).toHaveBeenNthCalledWith(2, -100n, 'Consulta enviada por privado.', { threadId: 7 });
    client.send.mockClear().mockRejectedValueOnce(new TelegramError(403));
    await service.handleUpdate(update('/deudas'));
    expect(client.send).toHaveBeenLastCalledWith(-100n, expect.stringContaining('Abre el chat privado'), { threadId: 7 });
    client.send.mockClear();
    access.authorize.mockResolvedValueOnce(ctx).mockResolvedValueOnce(null);
    await service.handleUpdate(update('/deudas'));
    expect(client.send).not.toHaveBeenCalled();
  });

  it('las consultas y los callbacks requieren una cuenta vigente autorizada en el tema', async () => {
    const { service, access, db, client } = fixture();
    access.authorize.mockResolvedValue(null);
    for (const command of ['/balance', '/deudas', '/resumen', '/cuenta', '/desconectar']) {
      await service.handleUpdate(update(command));
    }
    await service.handleUpdate({ update_id: 2, callback_query: callback('e:0:x::tamper') });
    expect(access.authorize).toHaveBeenCalledWith({ chatId: -100n, threadId: 7, telegramId: 42n });
    expect(db.telegramExpenseDraft.findUnique).not.toHaveBeenCalled();
    expect(client.send).toHaveBeenCalledTimes(5);
    expect(client.answerCallback).toHaveBeenCalledTimes(1);
  });

  it('elegir categoría y un doble toque crean un único gasto mediante el servicio financiero', async () => {
    const { view, draft, expenses, transactions, client } = fixture();
    const choose = (await view()).buttons[0][0].callback_data;
    await expenses.callback(ctx, callback(choose));
    expect(draft().state).toBe('CATEGORIES:0');
    const save = (await view()).buttons[0][0].callback_data;
    await Promise.all([expenses.callback(ctx, callback(save)), expenses.callback(ctx, callback(save))]);
    expect(draft().state).toBe('SAVED');
    expect(transactions.create).toHaveBeenCalledTimes(1);
    expect(transactions.create).toHaveBeenCalledWith('org', 'author', expect.objectContaining({
      categoryId: 'water', amount: 15000, accountId: 'cash', type: 'EXPENSE',
    }), { source: 'telegram', telegramId: 42n, telegramExpenseId: 'draft' });
    expect(client.edit).toHaveBeenLastCalledWith(-100n, 8, expect.stringContaining('pendiente de aprobación'));
  });

  it('rechaza manipular, reutilizar o robar botones y respeta la expiración', async () => {
    const { view, draft, expenses, db } = fixture('CATEGORIES:0');
    const save = (await view()).buttons[0][0].callback_data;
    expect(parseButton('other', save)).toBeNull();
    await expenses.callback(ctx, callback(save.replace('water', 'other')));
    await expenses.callback(ctx, { ...callback(save), from: { id: 44 } });
    await expenses.callback(ctx, { ...callback(save), message: { ...reference, message_id: 99 } });
    await expenses.callback(ctx, { ...callback(save), message: { ...reference, message_thread_id: 8 } });
    for (const override of [
      { chatId: -10n }, { orgId: 'other' }, { threadId: 5 }, { telegramId: 2n },
      { userId: 'other' }, { role: Role.VIEWER },
    ]) await expenses.callback({ ...ctx, ...override }, callback(save));
    draft().expiresAt = new Date(0);
    await expenses.callback(ctx, callback(save));
    expect(db.telegramExpenseDraft.updateMany).not.toHaveBeenCalled();
  });

  it('no reutiliza una autorización anterior al reingreso o revocada durante el guardado', async () => {
    const { view, draft, access, expenses, transactions } = fixture('CATEGORIES:0');
    const save = callback((await view()).buttons[0][0].callback_data);
    await expenses.callback({ ...ctx, joinedAt: new Date(draft().createdAt.getTime() + 1000) }, save);
    expect(draft().state).toBe('CATEGORIES:0');
    access.authorize.mockResolvedValueOnce(ctx).mockResolvedValueOnce(null);
    await expenses.callback(ctx, save);
    expect(transactions.create).not.toHaveBeenCalled();
  });

  it('recupera el recibo tras un fallo entre el commit y la edición de Telegram', async () => {
    const { view, draft, expenses, db, transactions, tx, client } = fixture('CATEGORIES:0');
    const save = callback((await view()).buttons[0][0].callback_data);
    client.edit.mockRejectedValueOnce(new Error('offline'));
    await expect(expenses.callback(ctx, save)).rejects.toThrow('offline');
    expect(draft().state).toBe('SAVING');
    db.transaction.findUnique.mockResolvedValue(tx);
    await expenses.callback(ctx, save);
    expect(transactions.create).toHaveBeenCalledTimes(1);
    expect(draft().state).toBe('SAVED');
  });
});
