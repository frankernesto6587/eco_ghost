import { ConflictException, ForbiddenException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { DebtsService } from '../debts/debts.service';
import { TelegramClient } from '../telegram/telegram.client';
import { TelegramCallback } from '../telegram/telegram-update';
import { TransactionsService } from '../transactions/transactions.service';
import { Batches } from './batches';
import { FinancialCapabilities } from './capabilities';
import { Access, Configuration } from './configuration';
import { Batch, render, Row, Screen } from './forms';
import { Insights } from './insights';
import { InspectionService } from './inspection/inspection.service';
import { Interactions } from './interactions';
import { emptyOperation, Operation } from './operations';

const env = process.env;
beforeEach(() => { process.env = { TELEGRAM_DATA_KEY: 't'.repeat(32) }; });
afterEach(() => { process.env = env; });

const actor = {
  orgId: 'org', userId: 'autor', chatId: -17n, threadId: 23, telegramId: 29n,
  consent: true, preference: { compact: true },
} as Access;
const amount = '350';
const concept = 'un almuerzo';
const at = new Date('2026-01-20T17:00:00Z');
const financial = new FinancialCapabilities({} as PrismaService, {} as TransactionsService, {} as DebtsService);

function draft(description = concept, kind = 'EXPENSE', id = 'd1'): Row {
  const op: Operation = {
    ...emptyOperation(), fields: { kind, description, amount, date: '2026-01-20' },
    confirmed: ['date'], ambiguous: ['description', 'category'],
  };
  if (!description) delete op.fields.description;
  const r = financial.resolve(op, {
    accounts: [], categories: [], debts: [], projects: [], tags: [], history: [], aliases: {}, defaultAccountId: null,
  }, at);
  return { r, draft: {
    id, inputId: 'entrada', batchId: 'lote', entryId: null, selected: true, state: 'DRAFT', position: 0,
    data: JSON.parse(JSON.stringify(op)), createdAt: at, updatedAt: at,
  } };
}

function setup(rows = [draft()]) {
  const batch: Batch = {
    id: 'lote', state: 'ACTIVE', version: 3, screen: {}, messageId: 45,
    orgId: actor.orgId, userId: actor.userId, chatId: actor.chatId, threadId: actor.threadId,
    createdAt: at, updatedAt: at, expiresAt: new Date(Date.now() + 300_000), drafts: rows.map((r) => r.draft),
  };
  const db = {
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(db),
    assistantBatch: { findFirst: jest.fn().mockResolvedValue(batch), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    assistantDraft: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    auditLog: { create: jest.fn() },
  };
  const config = { db, recheck: jest.fn().mockResolvedValue(actor) };
  const client = { answerCallback: jest.fn() };
  const store = new Batches(config as unknown as Configuration, financial, client as unknown as TelegramClient, {} as InspectionService);
  const view = (screen: Screen = {}, a = actor) => render(a, batch, rows, screen, false);
  jest.spyOn(store, 'context').mockImplementation(async (a, b) => {
    const screen = b.screen as Screen;
    return { rows, screen, view: view(screen, a) };
  });
  jest.spyOn(store, 'refresh').mockResolvedValue(undefined);
  const submit = jest.spyOn(store, 'submit').mockResolvedValue(undefined);
  const deliver = jest.spyOn(store, 'deliver').mockResolvedValue(undefined);
  const record = jest.fn();
  const interactions = new Interactions(store, client as unknown as TelegramClient, { record } as unknown as Insights);
  const click = (data: string, changes: Partial<TelegramCallback> = {}) => interactions.click(actor, {
    id: 'callback', data, from: { id: 29 },
    message: { message_id: 45, chat: { id: -17, type: 'supergroup' }, message_thread_id: 23 },
    ...changes,
  });
  const button = (label = 'Confirmar concepto', screen?: Screen) =>
    view(screen).buttons.flat().find((btn) => btn.text === label)?.callback_data;
  return { db, config, batch, view, button, click, submit, deliver, record };
}

describe('Ratificación del concepto de un gasto', () => {
  it('separa el importe y resuelve solo el concepto del borrador con auditoría', async () => {
    const { view, button, click, db, submit, deliver, record } = setup();
    expect(view().text).toContain('un almuerzo\nImporte · 350.00');
    expect(view().text).toContain('⚠ Concepto dudoso');
    expect(button('Editar 1')).toBeDefined();
    const data = button()!;
    expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64);
    expect(data).not.toContain(concept);
    await click(data);
    expect(db.assistantBatch.findFirst.mock.calls[0][0].where).toMatchObject({
      orgId: 'org', userId: 'autor', chatId: -17n, threadId: 23, messageId: 45,
    });
    expect(db.assistantBatch.updateMany.mock.calls[0][0].where).toMatchObject({ version: 3, state: 'ACTIVE', id: 'lote' });
    expect(db.assistantDraft.updateMany).toHaveBeenCalledTimes(1);
    expect(db.assistantDraft.updateMany).toHaveBeenCalledWith({
      where: { id: 'd1', batchId: 'lote', state: 'DRAFT' },
      data: { data: {
        version: 1, fields: { kind: 'EXPENSE', description: concept, amount, date: '2026-01-20' },
        ambiguous: ['category'], confirmed: ['date', 'description'],
      } },
    });
    expect(db.auditLog.create.mock.calls.map(([item]) => item.data.action)).toEqual(['ASSISTANT_CONFIRM_CONCEPT', 'ASSISTANT_EDIT']);
    expect(JSON.stringify(db.auditLog.create.mock.calls)).not.toContain(concept);
    expect(submit).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it.each(['', '350', '   ', 'No entero'.repeat(18), 'texto\u202Einvertido'])('exige editar una cita sin evidencia legible %#', (text) => {
    const { button } = setup([draft(text)]);
    expect(button()).toBeUndefined();
    expect(button('Editar concepto')).toBeDefined();
  });

  it('excluye el texto fuera de la pantalla, otros tipos y las operaciones ya enviadas', () => {
    const { button, batch } = setup();
    const notice = 'x'.repeat(4096);
    expect(button('Confirmar concepto', { notice })).toBeUndefined();
    expect(button('Confirmar concepto', { name: 'confirm' })).toBeUndefined();
    expect(button('Confirmar concepto', { name: 'preview' })).toBeUndefined();
    expect(setup([draft(concept, 'INCOME')]).button()).toBeUndefined();
    batch.drafts[0].state = 'SUBMITTED';
    expect(button()).toBeUndefined();
  });

  it('vincula el botón al texto visible y a una sola operación del lote', async () => {
    const rows = [draft(), draft('transporte', 'EXPENSE', 'd2')];
    const { button, click, db } = setup(rows);
    const data = button('Confirmar concepto 2')!;
    await click(data);
    expect(db.assistantDraft.updateMany).toHaveBeenCalledTimes(1);
    expect(db.assistantDraft.updateMany.mock.calls[0][0].where.id).toBe('d2');
    rows[1] = draft('otro concepto', 'EXPENSE', 'd2');
    await click(data);
    expect(db.assistantDraft.updateMany).toHaveBeenCalledTimes(1);
  });

  it('rechaza al tercero, la firma alterada, el botón obsoleto y la entrega en curso', async () => {
    const { batch, button, click, db, deliver } = setup();
    const data = button()!;
    await click(data, { from: { id: 37 } });
    expect(db.assistantBatch.findFirst).not.toHaveBeenCalled();
    await click(data + 'a');
    batch.version++;
    await click(data);
    batch.drafts[0].state = 'SENDING';
    await click(data);
    expect(deliver).not.toHaveBeenCalled();
    expect(db.assistantBatch.updateMany).not.toHaveBeenCalled();
    expect(db.assistantDraft.updateMany).not.toHaveBeenCalled();
  });

  it('frena una revocación o una carrera de versión antes de escribir el borrador', async () => {
    const { button, click, db, config } = setup();
    const data = button()!;
    config.recheck.mockRejectedValueOnce(new ForbiddenException());
    await expect(click(data)).rejects.toBeInstanceOf(ForbiddenException);
    db.assistantBatch.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(click(data)).rejects.toBeInstanceOf(ConflictException);
    expect(db.assistantDraft.updateMany).not.toHaveBeenCalled();
    expect(db.auditLog.create).not.toHaveBeenCalled();
  });
});
