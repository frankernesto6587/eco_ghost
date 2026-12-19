import { randomInt, randomUUID } from 'node:crypto';
import { dayKey } from '../../common/date-range.util';
import { PrismaService } from '../../prisma/prisma.service';
import { AnalyticsService } from '../analytics/analytics.service';
import { ApprovalsService } from '../approvals/approvals.service';
import { AlertsController } from '../assistant/alerts/alerts.controller';
import { AlertsService } from '../assistant/alerts/alerts.service';
import { AlertsWorker } from '../assistant/alerts/alerts.worker';
import { nextOccurrence, parseAlert } from '../assistant/alerts/definition';
import { AlertEvaluator } from '../assistant/alerts/evaluate';
import { Access, Configuration } from '../assistant/configuration';
import { InspectionService } from '../assistant/inspection/inspection.service';
import { QueryService } from '../assistant/queries/query.service';
import { AuditService } from '../audit/audit.service';
import { BudgetsService } from '../budgets/budgets.service';
import { DebtsService } from '../debts/debts.service';
import { NotificationsController } from '../notifications/notifications.controller';
import { TransactionsService } from '../transactions/transactions.service';
import { ValuationService } from '../valuation/valuation.service';
import { TelegramClient, TelegramError } from './telegram.client';
import { TelegramNotificationsService } from './telegram-notifications.service';

const url = process.env.ECO_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
const env = process.env;

describe('Horarios e intención de alertas', () => {
  it('resuelve viernes, domingo, cierre del mes y hora válida en APP_TZ', () => {
    const now = new Date('2026-02-03T14:00:00Z');
    const reminder = parseAlert('Recuérdame cobrarle a Carlos el viernes', now);
    expect(reminder).toMatchObject({ kind: 'collect', target: 'carlos', schedule: { frequency: 'once', day: 5 } });
    expect(dayKey(nextOccurrence(reminder.schedule, now)!)).toBe('2026-02-06');
    expect(nextOccurrence(reminder.schedule, new Date('2026-02-07T14:00:00Z'))).toBeNull();
    const week = parseAlert('Cada domingo a las 6:05 pm envíame un resumen de mis gastos');
    expect(week).toMatchObject({ kind: 'report', query: 'mis gastos', schedule: { day: 0, time: '18:05' } });
    expect(dayKey(nextOccurrence(week.schedule, now)!)).toBe('2026-02-08');
    const monthly = parseAlert('Cada mes el día 31 envíame un resumen');
    expect(dayKey(nextOccurrence(monthly.schedule, now)!)).toBe('2026-02-28');
    expect(() => parseAlert('Cada domingo a las 33:11 envíame un resumen')).toThrow();
  });

  it('diferencia condiciones sin inventar importes o monedas', () => {
    expect(parseAlert('Avísame cuando mis gastos de ocio superen 50000 pesos')).toMatchObject({
      kind: 'spending', target: 'ocio', personal: true, amount: 5000000, currency: 'MN',
    });
    expect(parseAlert('Avísame cuando el saldo de Caja baje de 10,50 USD')).toMatchObject({
      kind: 'balance', target: 'caja', amount: 1050, currency: 'USD',
    });
    expect(parseAlert('Avísame si consumo el 80% del presupuesto')).toMatchObject({ kind: 'budget', percent: 80 });
    expect(() => parseAlert('Avísame cuando mis gastos superen 100')).toThrow();
    expect(() => parseAlert('Avísame al 110% del presupuesto')).toThrow();
  });
});

suite('Alertas privadas de Eco en PostgreSQL', () => {
  const orgId = randomUUID();
  const userId = randomUUID();
  const telegramId = BigInt(randomInt(100_000_000, 2_000_000_000));
  const chatId = -telegramId;
  const threadId = 19;
  const send = jest.fn().mockResolvedValue({ message_id: 1 });
  let routeId: string;
  let db: PrismaService;
  let config: Configuration;
  let access: Access;
  let ledger: TransactionsService;
  let approvals: ApprovalsService;
  let debts: DebtsService;
  let service: AlertsService;
  let worker: AlertsWorker;
  let controller: AlertsController;
  let accountId: string;
  let categoryId: string;

  beforeAll(async () => {
    const parsed = new URL(url!);
    if (!['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) || !/test|prueba/.test(parsed.pathname)) {
      throw new Error('Usa una base PostgreSQL local de pruebas.');
    }
    process.env = {
      ...env, TELEGRAM_BOT_TOKEN: 'test', TELEGRAM_DATA_KEY: 'q'.repeat(32),
      ASSISTANT_ENABLED: 'true', ASSISTANT_MODELS: '[]',
    };
    db = new PrismaService({ datasourceUrl: url });
    config = new Configuration(db);
    const notifications = { notify: jest.fn(), notifyPending: jest.fn() } as unknown as TelegramNotificationsService;
    const audit = new AuditService(db);
    const valuation = new ValuationService(db);
    const budgets = new BudgetsService(db, audit, valuation);
    ledger = new TransactionsService(db, notifications, audit, valuation);
    debts = new DebtsService(db, notifications);
    approvals = new ApprovalsService(db, ledger, notifications);
    const queries = new QueryService(config, new AnalyticsService(db, valuation), budgets, debts, approvals);
    const evaluator = new AlertEvaluator(db, budgets, queries, new InspectionService(config));
    service = new AlertsService(db, config, evaluator);
    controller = new AlertsController(service);
    worker = new AlertsWorker(db, config, service, evaluator, { send } as unknown as TelegramClient);
    await db.organization.create({ data: { id: orgId, name: 'QA', slug: randomUUID() } });
    await db.user.create({ data: {
      telegramId, id: userId, name: 'QA', email: userId + '@example.invalid', memberships: { create: { orgId, role: 'OWNER' } },
    } });
    routeId = (await db.assistantRoute.create({ data: { orgId, chatId, threadId } })).id;
    const settings = await db.assistantSettings.create({ data: {
      orgId, enabled: true, providers: {}, allowedUsers: [], expiryHours: 1, retentionHours: 1,
      monthlyLimitMicros: 100, dailyLimit: 10,
    } });
    const consentScope = await config.consentScope(orgId, settings);
    await db.assistantPreference.create({ data: { orgId, userId, consentAt: new Date(), consentScope } });
    access = (await config.access({ chatId, threadId, telegramId }))!;
    accountId = (await db.account.create({ data: { orgId, name: 'Caja', currency: 'MN', type: 'CASH' } })).id;
    categoryId = (await db.category.create({ data: { orgId, name: 'Ocio' } })).id;
  }, 20_000);

  afterAll(async () => {
    process.env = env;
    if (!db) return;
    await db.telegramOutbox.deleteMany({ where: { orgId } });
    await db.organization.deleteMany({ where: { id: orgId } });
    await db.user.deleteMany({ where: { id: userId } });
    await db.$disconnect();
  });

  const due = (id: string) => db.assistantAlert.update({
    where: { id }, data: { nextAt: new Date(Date.now() - randomInt(100_000, 200_000)) },
  });

  it('alerta una sola vez al superar un tope con datos aprobados y resiste ejecuciones concurrentes', async () => {
    const text = 'Avísame cuando mis gastos de ocio superen 50000 pesos';
    const alert = await controller.create(orgId, userId, { routeId, text });
    expect((await db.assistantAlert.findUniqueOrThrow({ where: { id: alert.id } })).definition).not.toContain('ocio');
    await expect(controller.create(orgId, userId, { routeId, text: text.replace('pesos', 'MN') })).rejects.toThrow('equivalente');
    const common = { orgId, userId, chatId, threadId, expiresAt: new Date(Date.now() + 3600_000) };
    const draft = await db.assistantDraft.create({ data: {
      position: 0, state: 'SENDING', batch: { create: common }, input: { create: { ...common, messageId: 66 } },
      data: { fields: { currency: 'MN' } },
    } });
    const dto = { accountId, categoryId, amount: 5200000, date: new Date().toISOString(), type: 'EXPENSE' as const, description: 'Viaje' };
    await ledger.create(orgId, userId, dto, {
      source: 'telegram', telegramId, aiOperationId: draft.id, consentScope: access.preference?.consentScope,
    });
    await worker.check(await due(alert.id));
    expect(send).not.toHaveBeenCalled();
    await ledger.create(orgId, userId, dto);
    const row = await due(alert.id);
    await Promise.all([worker.check(row), worker.check(row)]);
    await worker.check(await due(alert.id));
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(telegramId, expect.stringContaining('52000.00 MN'));
    expect(await db.notification.count({ where: { orgId, userId, type: 'ASSISTANT_ALERT' } })).toBe(1);
    expect(await db.assistantAlertDelivery.count({ where: { alertId: alert.id } })).toBe(1);
    expect(await service.handle(access, '/alertas pausar ' + alert.code)).toContain('pausada');
    await expect(controller.update(orgId, userId, alert.id, { version: 1, enabled: true })).rejects.toThrow();
    expect(await service.handle(access, '/alertas reanudar ' + alert.code)).toContain('reanudada');
    expect(await service.handle(access, '/alertas editar ' + alert.code + ' Avísame de vencimientos')).toContain('actualizada');
    expect(await service.handle(access, '/alertas eliminar ' + alert.code)).toContain('eliminada');
  }, 20_000);

  it('un recordatorio de cobro consulta la deuda real y no se repite el viernes siguiente', async () => {
    send.mockClear();
    await db.category.create({ data: { orgId, name: 'Préstamos', kind: 'BOTH' } });
    await debts.create(orgId, userId, {
      accountId, personName: 'Carlos', description: 'Prueba', totalAmount: 15600, type: 'RECEIVABLE',
    });
    const alert = await controller.create(orgId, userId, { routeId, text: 'Recuérdame cobrarle a Carlos el viernes' });
    const row = await due(alert.id);
    await worker.check(row);
    await worker.check(row);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(telegramId, expect.stringContaining('Carlos · 156.00 MN'));
    expect(await db.assistantAlert.findUnique({ where: { id: alert.id } })).toMatchObject({ enabled: false });
  }, 20_000);

  it('lista, cuenta y marca solo avisos autorizados tras revocar, degradar y volver a incorporar al usuario', async () => {
    const inbox = new NotificationsController(db);
    const actor = { userId: randomUUID(), role: 'ADMIN' as const };
    const identity = BigInt(randomInt(100_000_000, 2_000_000_000));
    const key = { orgId, userId: actor.userId };
    const where = { userId_orgId: key };
    await db.user.create({ data: {
      id: actor.userId, name: 'QA', telegramId: identity, email: actor.userId + '@example.invalid',
      memberships: { create: { orgId, role: actor.role } },
    } });
    try {
      await db.assistantPreference.create({ data: {
        ...key, consentAt: new Date(), consentScope: access.preference!.consentScope,
      } });
      const alert = await controller.create(orgId, actor.userId, {
        routeId, text: 'Avísame cuando el saldo de Caja baje de 100000 MN',
      });
      await worker.check(await due(alert.id));
      const privateNote = await db.notification.findFirstOrThrow({ where: { ...key, type: 'ASSISTANT_ALERT' } });
      const member = await db.orgMember.findUniqueOrThrow({ where });
      expect(privateNote.metadata).toMatchObject({ membershipId: member.id, role: 'ADMIN', routeId, alertId: alert.id });
      const normal = await db.notification.create({ data: {
        ...key, title: 'Aviso', message: 'Aprobado', type: 'APPROVED',
      } });
      const verify = async (ids: string[], count: number) => {
        const visible = await inbox.list(orgId, actor.userId);
        expect(visible.map((r) => r.id).sort()).toEqual([...ids].sort());
        expect((await approvals.counts(orgId, actor)).unreadNotifications).toBe(count);
      };
      await verify([normal.id, privateNote.id], 2);
      const direct = await db.assistantRoute.create({ data: { orgId, chatId: identity, privateUserId: actor.userId } });
      const request = { routeId: direct.id, text: 'Avísame cuando el saldo de Caja baje de 200000 MN' };
      await expect(controller.create(orgId, userId, request)).rejects.toThrow();
      const mine = await controller.create(orgId, actor.userId, request);
      await worker.check(await due(mine.id));
      expect(send).toHaveBeenCalledWith(identity, expect.stringContaining('Caja'));
      const directNote = await db.notification.findFirstOrThrow({
        where: { ...key, type: 'ASSISTANT_ALERT', id: { not: privateNote.id } },
      });
      await verify([normal.id, privateNote.id, directNote.id], 3);
      await db.assistantRoute.delete({ where: { id: direct.id } });
      await verify([normal.id, privateNote.id], 2);
      await db.assistantPreference.update({ where: { orgId_userId: key }, data: { consentAt: null } });
      await verify([normal.id], 1);
      await db.assistantPreference.update({ where: { orgId_userId: key }, data: { consentAt: new Date() } });
      await db.assistantSettings.update({ where: { orgId }, data: { allowedUsers: [userId] } });
      await verify([normal.id], 1);
      await db.assistantSettings.update({ where: { orgId }, data: { allowedUsers: [] } });
      await verify([normal.id, privateNote.id], 2);
      await db.orgMember.update({ where, data: { role: 'ACCOUNTANT' } });
      await verify([normal.id], 1);
      await db.orgMember.delete({ where });
      expect(await inbox.list(orgId, actor.userId)).toEqual([]);
      await expect(approvals.counts(orgId, actor)).rejects.toThrow();
      await db.orgMember.create({ data: { ...key, role: 'VIEWER' } });
      await verify([normal.id], 1);
      await inbox.markRead(orgId, actor.userId, { ids: [privateNote.id] });
      await inbox.markRead(orgId, actor.userId, {});
      await verify([normal.id], 0);
      expect((await db.notification.findUniqueOrThrow({ where: { id: privateNote.id } })).isRead).toBe(false);
      await db.orgMember.update({ where, data: { role: 'ADMIN' } });
      await verify([normal.id], 0);
    } finally {
      await db.assistantSettings.update({ where: { orgId }, data: { allowedUsers: [] } });
      await db.user.delete({ where: { id: actor.userId } });
      access = (await config.access({ chatId, threadId, telegramId }))!;
    }
  }, 20_000);

  it('consulta informes sin contexto, conserva el aviso web si falla el privado y respeta una revocación', async () => {
    send.mockClear();
    const result = await service.handle(access, 'Cada domingo envíame un resumen de mis gastos');
    expect(result).toContain('Informe personalizado');
    const { alerts } = await controller.list(orgId, userId);
    const alert = alerts.find((row) => row.title === 'Informe personalizado')!;
    send.mockRejectedValueOnce(new TelegramError(403));
    await worker.check(await due(alert.id));
    expect(send).toHaveBeenCalledWith(telegramId, expect.stringContaining('Informe personalizado'));
    expect(await db.assistantAlertDelivery.findFirst({ where: { alertId: alert.id } })).toMatchObject({ state: 'WEB_ONLY' });
    expect(await db.assistantContext.count({ where: { orgId } })).toBe(0);
    await db.assistantPreference.updateMany({ where: { orgId, userId }, data: { consentAt: null } });
    await worker.check(await due(alert.id));
    expect(send).toHaveBeenCalledTimes(1);
    expect(await db.assistantAlert.findUnique({ where: { id: alert.id } })).toMatchObject({ enabled: false, lastError: 'ACCESS' });
  }, 20_000);
});
