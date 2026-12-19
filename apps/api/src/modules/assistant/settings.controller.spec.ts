import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Role } from '@prisma/client';
import { ROLES_KEY } from '../../common/decorators';
import { PrismaService } from '../../prisma/prisma.service';
import { Configuration, defaults } from './configuration';
import { SettingsController } from './settings.controller';

const env = process.env;
const selected = { ...defaults, enabled: true, providers: { ...defaults.providers, speech: 'voz', interpret: 'texto' } };
const personal = { compact: true, aliases: { gym: 'Gimnasio' }, consent: true };
const topic = { id: 'route', chatId: -101n, threadId: 3, dedicated: false };
const groupScope = { orgId: 'o', chatId: { lt: 0n }, privateUserId: null };

beforeEach(() => {
  process.env = {
    ...env, ASSISTANT_ENABLED: 'true', TELEGRAM_BOT_TOKEN: 'bot_test', TELEGRAM_DATA_KEY: 'x'.repeat(32),
    ASSISTANT_TEST_KEY: 'credencial-privada',
    ASSISTANT_MODELS: JSON.stringify([
      { id: 'voz', stage: 'speech', model: 'speech-1', url: 'https://voz.example.invalid/v1/private', secondMicros: 20, key: 'ASSISTANT_TEST_KEY' },
      { id: 'texto', stage: 'interpret', model: 'text-1', url: 'https://texto.example.invalid/chat', inputMicros: 1, outputMicros: 2 },
      { id: 'respaldo', stage: 'speech', model: 'speech-2', url: 'http://localhost:8080/audio', secondMicros: 0 },
    ]),
  };
});
afterEach(() => { process.env = env; });

function setup(role: Role = Role.OWNER) {
  const mock = {
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(mock),
    $queryRaw: jest.fn().mockResolvedValue([{ role, telegramId: 2n }]),
    $executeRaw: jest.fn(),
    orgMember: {
      findUnique: jest.fn().mockResolvedValue({ role, user: { telegramId: 2n }, joinedAt: new Date(1) }),
      findFirst: jest.fn().mockResolvedValue({ role, userId: 'u', joinedAt: new Date(1) }),
      findMany: jest.fn().mockResolvedValue([{ user: { id: 'u', name: 'Ana' } }]),
      count: jest.fn().mockResolvedValue(0),
    },
    assistantRoute: {
      findMany: jest.fn().mockResolvedValue([{ ...topic, chatId: topic.chatId.toString() }]),
      findFirst: jest.fn(), findUnique: jest.fn(), update: jest.fn(), delete: jest.fn(),
    },
    assistantSettings: { findUnique: jest.fn().mockResolvedValue({ ...selected, updatedAt: new Date(0) }), upsert: jest.fn() },
    assistantPreference: { findUnique: jest.fn(), upsert: jest.fn().mockResolvedValue({ id: 'p' }), updateMany: jest.fn() },
    assistantBatch: { updateMany: jest.fn() },
    assistantInput: { updateMany: jest.fn() },
    assistantUsage: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { costMicros: 1 } }),
      count: jest.fn().mockResolvedValue(1),
      findMany: jest.fn().mockResolvedValue([{ stage: 'speech', model: 'voz', error: 'Bearer credencial-privada' }]),
    },
    auditLog: { create: jest.fn() },
  };
  const config = new Configuration(mock as unknown as PrismaService);
  const controller = new SettingsController(config);
  return { mock, controller, config };
}

describe('Ajustes del asistente', () => {
  it.each(['configure', 'revoke', 'setDedicated'] as const)('%s solo admite OWNER', (method) => {
    expect(Reflect.getMetadata(ROLES_KEY, SettingsController.prototype[method])).toEqual([Role.OWNER]);
  });

  it('arranca sin configuración ni consentimientos y oculta credenciales y rutas HTTP', async () => {
    const { mock, controller } = setup();
    mock.assistantSettings.findUnique.mockResolvedValue(null);
    const data = await controller.settings('o', 'u');
    expect(data.config).toEqual(defaults);
    expect(data.personal).toEqual({ consent: false, compact: false, aliases: {}, direct: false, directRouteId: null });
    expect(data.models[0]).toEqual({ id: 'voz', stage: 'speech', model: 'speech-1', host: 'voz.example.invalid' });
    expect(JSON.stringify(data)).not.toMatch(/credencial-privada|ASSISTANT_TEST_KEY|private|bot_test/);
  });

  it('muestra el modo antes de consentir y solo la ruta directa del usuario vinculado', async () => {
    const { controller, mock } = setup(Role.ACCOUNTANT);
    mock.assistantRoute.findFirst.mockResolvedValue({ id: 'mine' });
    mock.assistantRoute.findMany.mockResolvedValue([{ ...topic, chatId: '-101', dedicated: true }]);
    const data = await controller.settings('o', 'u');
    expect(data.routes).toEqual([{ id: 'route', chatId: '-101', threadId: 3, dedicated: true }]);
    expect(data.personal).toMatchObject({ consent: false, direct: true, directRouteId: 'mine' });
    expect(mock.assistantRoute.findFirst).toHaveBeenCalledWith({
      where: { orgId: 'o', privateUserId: 'u', chatId: { gt: 0n, equals: 2n }, threadId: 0 }, select: { id: true },
    });
    expect(mock.assistantRoute.findMany).toHaveBeenCalledTimes(2);
    for (const [args] of mock.assistantRoute.findMany.mock.calls) {
      expect(args.where).toEqual(groupScope);
      expect(args.select.dedicated).toBe(true);
    }
  });

  it('permite consentir sin grupo y el chat privado no cambia el consentimiento del resto', async () => {
    const { controller, mock } = setup();
    mock.assistantRoute.findMany.mockResolvedValue([]);
    const { consentVersion } = await controller.settings('o', 'u');
    mock.$queryRaw.mockResolvedValueOnce([{ role: Role.OWNER, telegramId: 2n }]).mockResolvedValue([]);
    await controller.preferences('o', 'u', { ...personal, consentVersion });
    mock.assistantPreference.findUnique.mockResolvedValue(mock.assistantPreference.upsert.mock.calls[0][0].create);
    mock.assistantRoute.findFirst.mockResolvedValue({ id: 'mine' });
    await expect(controller.settings('o', 'u')).resolves.toMatchObject({
      consentVersion, routes: [], personal: { consent: true, direct: true },
    });
  });

  it('revalida el rol, restringe el alcance al grupo y rechaza datos no válidos', async () => {
    const { controller, mock } = setup();
    for (const body of [null, {}, true, { dedicated: 1 }, { dedicated: 'true' }, { dedicated: true, orgId: 'otro' }]) {
      await expect(controller.setDedicated('o', 'u', topic.id, body)).rejects.toBeInstanceOf(BadRequestException);
    }
    await expect(setup(Role.ADMIN).controller.setDedicated('o', 'u', topic.id, { dedicated: true }))
      .rejects.toBeInstanceOf(ForbiddenException);
    mock.$queryRaw.mockResolvedValueOnce([{ role: Role.OWNER }]).mockResolvedValueOnce([]);
    await expect(controller.setDedicated('o', 'u', 'otra', { dedicated: true })).rejects.toBeInstanceOf(NotFoundException);
    const [sql, id, orgId] = mock.$queryRaw.mock.calls[1];
    expect([id, orgId]).toEqual(['otra', 'o']);
    expect(sql.join('')).toContain('"chatId" < 0 AND "privateUserId" IS NULL FOR UPDATE');
    await expect(controller.revoke('o', 'u', 'otra')).rejects.toBeInstanceOf(NotFoundException);
    expect(mock.assistantRoute.findFirst).toHaveBeenCalledWith({ where: { id: 'otra', ...groupScope } });
    expect(mock.assistantRoute.delete).not.toHaveBeenCalled();
    expect(mock.assistantRoute.update).not.toHaveBeenCalled();
    expect(mock.assistantPreference.updateMany).not.toHaveBeenCalled();
  });

  it.each([true, false])('cambiar a escucha dedicada %s revoca una sola vez y exige un consentimiento nuevo', async (dedicated) => {
    const { controller, mock } = setup();
    const previous = { ...topic, chatId: '-101', dedicated: !dedicated };
    mock.assistantRoute.findMany.mockResolvedValue([previous]);
    const { consentVersion } = await controller.settings('o', 'u');
    for (const old of [!dedicated, dedicated]) {
      mock.$queryRaw.mockResolvedValueOnce([{ role: Role.OWNER }]).mockResolvedValueOnce([{ dedicated: old }]);
      await expect(controller.setDedicated('o', 'u', topic.id, { dedicated })).resolves.toEqual({ dedicated });
    }
    expect(mock.assistantRoute.update).toHaveBeenCalledTimes(1);
    expect(mock.assistantRoute.update).toHaveBeenCalledWith({
      where: { id: topic.id, AND: groupScope }, data: { dedicated, activatedAt: expect.any(Date) },
    });
    expect(mock.assistantPreference.updateMany).toHaveBeenCalledTimes(1);
    expect(mock.assistantBatch.updateMany).toHaveBeenCalledWith({
      where: { orgId: 'o', state: 'REVIEW' }, data: { state: 'REVIEW_CLOSED', screen: {}, version: { increment: 1 } },
    });
    expect(mock.auditLog.create).toHaveBeenCalledTimes(1);
    expect(mock.auditLog.create).toHaveBeenCalledWith({ data: {
      orgId: 'o', userId: 'u', action: 'ASSISTANT_ROUTE_MODE', entity: 'AssistantRoute', entityId: topic.id,
      changes: { before: { dedicated: !dedicated }, after: { dedicated } },
    } });
    mock.assistantRoute.findMany.mockResolvedValue([{ ...previous, dedicated }]);
    await expect(controller.preferences('o', 'u', { ...personal, consentVersion })).rejects.toBeInstanceOf(ConflictException);
    expect(mock.assistantPreference.upsert).not.toHaveBeenCalled();
  });

  it('acepta únicamente chats personales con identidad exacta y temas sin titular privado', async () => {
    const { config, mock, controller } = setup();
    const identity = { chatId: 2n, telegramId: 2n, threadId: 0 };
    const { consentVersion } = await controller.settings('o', 'u');
    mock.assistantPreference.findUnique.mockResolvedValue({ consentAt: new Date(3), consentScope: consentVersion });
    const route = { orgId: 'o', dedicated: false, privateUserId: 'u', activatedAt: new Date(4) };
    mock.assistantRoute.findUnique.mockResolvedValue(route);
    const access = await config.access(identity);
    expect(access).toMatchObject({ ...identity, userId: 'u', consent: true, dedicated: false, activatedAt: new Date(4) });
    await expect(config.access({ ...identity, telegramId: 3n })).resolves.toBeNull();
    await expect(config.access({ ...identity, threadId: 1 })).resolves.toBeNull();
    await expect(config.access({ ...identity, chatId: 0n })).resolves.toBeNull();
    await expect(config.access({ ...identity, chatId: -2n })).resolves.toBeNull();
    mock.assistantRoute.findUnique.mockResolvedValue({ ...route, privateUserId: 'otro' });
    await expect(config.access(identity)).resolves.toBeNull();
    mock.assistantRoute.findUnique.mockResolvedValue({ ...route, privateUserId: null, dedicated: true });
    await expect(config.access(identity)).resolves.toBeNull();
    await expect(config.access({ ...identity, chatId: -2n })).resolves.toMatchObject({ dedicated: true, consent: true });
    mock.assistantRoute.findUnique.mockResolvedValue({ ...route, activatedAt: new Date(5) });
    await expect(config.recheck(access!)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('los administradores no pueden cambiar proveedores ni consultar consumo o nombres ajenos', async () => {
    const { mock, controller } = setup(Role.ADMIN);
    const data = await controller.settings('o', 'u');
    expect(data).toMatchObject({ admin: false, members: [] });
    expect(data.models.map((m) => m.id)).toEqual(['voz', 'texto']);
    expect(mock.assistantUsage.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { orgId: 'o', userId: 'u' } }));
    await expect(controller.configure('o', 'u', selected)).rejects.toBeInstanceOf(ForbiddenException);
    expect(mock.assistantSettings.upsert).not.toHaveBeenCalled();
  });

  it('rechaza selecciones de miembros ajenos, URLs no autorizadas, límites y alias inválidos', async () => {
    const { controller } = setup();
    for (const cfg of [
      { ...selected, allowedUsers: ['ajeno'] },
      { ...selected, url: 'https://otro.example.invalid' },
      { ...selected, providers: { ...selected.providers, speech: 'texto' } },
      { ...selected, monthlyLimitMicros: -1 }, { ...selected, dailyLimit: 1.5 },
    ]) await expect(controller.configure('o', 'u', cfg)).rejects.toBeInstanceOf(BadRequestException);
    const v = { ...personal, consentVersion: 'alguna', consent: false };
    for (const aliases of [{ Gym: 'Gym', gym: 'Otro' }, { ' __proto__ ': 'privado' }, { gym: '' }]) {
      await expect(controller.preferences('o', 'u', { ...v, aliases })).rejects.toBeInstanceOf(BadRequestException);
    }
  });

  it('cambiar la retención invalida el consentimiento y siempre se permite revocarlo', async () => {
    const { controller, mock } = setup();
    const { consentVersion } = await controller.settings('o', 'u');
    await controller.preferences('o', 'u', { ...personal, consentVersion });
    expect(mock.assistantPreference.upsert.mock.calls[0][0].create.consentScope).toBe(consentVersion);
    const config = { ...selected, retentionHours: 72 };
    await controller.configure('o', 'u', config);
    expect(mock.assistantInput.updateMany).toHaveBeenCalledWith({
      where: { orgId: 'o', documentContext: { not: null } },
      data: { documentContext: null, documentExpiresAt: null, documentVersion: { increment: 1 } },
    });
    expect(mock.assistantPreference.updateMany).toHaveBeenCalledWith({
      where: { orgId: 'o' }, data: { consentAt: null, consentScope: null },
    });
    mock.assistantSettings.findUnique.mockResolvedValue(config);
    await expect(controller.preferences('o', 'u', { ...personal, consentVersion })).rejects.toBeInstanceOf(ConflictException);
    delete process.env.TELEGRAM_DATA_KEY;
    await controller.preferences('o', 'u', { ...personal, consent: false, consentVersion });
    expect(mock.assistantPreference.upsert.mock.calls[1][0].update).toMatchObject({ consentScope: null, consentAt: null });
    expect(JSON.stringify(mock.auditLog.create.mock.calls)).not.toContain('Gimnasio');
  });
});
