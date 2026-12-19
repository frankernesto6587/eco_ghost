import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { GlobalExceptionFilter } from '../../common/filters/http-exception.filter';
import { PrismaService } from '../../prisma/prisma.service';
import { Configuration, defaults, scope } from './configuration';
import { OpenAIController } from './openai.controller';
import { SettingsController } from './settings.controller';
import { AssistantAI, CompatibleProvider } from './providers';

const url = process.env.ECO_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
const fakeKey = () => 'sk-proj-' + randomUUID().replace(/-/g, '');
const selection = {
  ...defaults,
  enabled: true,
  providers: { ...defaults.providers, speech: 'eco.openai.transcribe', interpret: 'eco.openai.luna' },
};

suite('OpenAI por organización con PostgreSQL y proveedor simulado', () => {
  const original = process.env;
  const telegramId = BigInt(randomInt(1000000, 200000000));
  const orgs: string[] = [];
  let db: PrismaService;
  let keys: OpenAIController;
  let config: Configuration;
  let settings: SettingsController;
  let ai: AssistantAI;
  let userId: string, adminId: string;
  beforeAll(async () => {
    if (
      !url ||
      !['localhost', '127.0.0.1'].includes(new URL(url).hostname) ||
      !new URL(url).pathname.endsWith('_test')
    )
      throw new Error('BD local de prueba requerida');
    process.env = {
      ...original,
      ASSISTANT_CREDENTIAL_KEY: randomBytes(32).toString('base64'),
      ASSISTANT_MODELS: '[]',
      TELEGRAM_DATA_KEY: randomUUID(),
      ASSISTANT_ENABLED: 'true',
      TELEGRAM_BOT_TOKEN: 'prueba',
    };
    db = new PrismaService({ datasourceUrl: url });
    config = new Configuration(db);
    settings = new SettingsController(config);
    keys = new OpenAIController(config);
    ai = new AssistantAI(config, new CompatibleProvider());
    userId = (await db.user.create({ data: { telegramId, name: 'Dueño', email: randomUUID() + '@example.invalid' } }))
      .id;
    adminId = (await db.user.create({ data: { name: 'Administrador', email: randomUUID() + '@example.invalid' } }))
      .id;
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    if (db) {
      await db.organization.deleteMany({ where: { id: { in: orgs } } });
      if (userId && adminId) await db.user.deleteMany({ where: { id: { in: [userId, adminId] } } });
      await db.$disconnect();
    }
    process.env = original;
  });
  async function organization() {
    const chatId = -telegramId - BigInt(orgs.length);
    const { id } = await db.organization.create({
      data: {
        name: 'Prueba',
        slug: randomUUID(),
        members: {
          create: [
            { userId, role: 'OWNER' },
            { userId: adminId, role: 'ADMIN' },
          ],
        },
        assistantRoutes: { create: { chatId, threadId: 0 } },
      },
    });
    orgs.push(id);
    return { orgId: id, chatId, threadId: 0, telegramId };
  }
  async function configured() {
    const org = await organization();
    const key = fakeKey();
    const { version } = await keys.change(org.orgId, userId, { key, version: null });
    await settings.configure(org.orgId, userId, selection);
    const { consentVersion } = await settings.settings(org.orgId, userId);
    await settings.preferences(org.orgId, userId, { consent: true, consentVersion, compact: false, aliases: {} });
    const a = (await config.access(org))!;
    expect(a.consent).toBe(true);
    const input = await db.assistantInput.create({
      data: { ...scope(a), messageId: 71, expiresAt: new Date(Date.now() + 10000) },
    });
    return { a, org, input, key, version };
  }
  it('aplica permisos y oculta el secreto en HTTP incluso al fallar un cambio por versión antigua', async () => {
    const { orgId } = await organization();
    const key = fakeKey();
    const mod = await Test.createTestingModule({
      controllers: [OpenAIController],
      providers: [Configuration, { provide: PrismaService, useValue: db }],
    }).compile();
    const adapter = new FastifyAdapter();
    // Solo se simula la identidad de la sesión. RolesGuard consulta la membresía real en PostgreSQL.
    let actor = adminId;
    adapter.getInstance().addHook('onRequest', async (req) => {
      Object.assign(req, { user: { id: actor } });
    });
    const app = mod.createNestApplication<NestFastifyApplication>(adapter, { logger: false });
    app.useGlobalFilters(new GlobalExceptionFilter());
    try {
      await app.init();
      await adapter.getInstance().ready();
      const request = { url: '/assistant/openai', headers: { 'x-organization-id': orgId } };
      const save = () => app.inject({ ...request, method: 'PATCH', payload: { version: null, key } });
      expect((await save()).statusCode).toBe(403);
      expect((await app.inject({ ...request, method: 'GET' })).statusCode).toBe(403);
      actor = userId;
      const stored = await save();
      expect(stored.statusCode).toBe(200);
      expect(stored.json()).toMatchObject({ configured: true, active: false, ready: true });
      const conflict = await save();
      expect(conflict.statusCode).toBe(409);
      const status = await app.inject({ ...request, method: 'GET' });
      expect(status.json()).toEqual(stored.json());
      for (const res of [stored, conflict, status]) {
        expect(res.headers['cache-control']).toContain('no-store');
        expect(res.body).not.toContain(key);
        expect(res.body).not.toContain('ciphertext');
      }
    } finally {
      await app.close();
    }
  });
  it('exige propietario vigente, no permite elegir modelos sin clave ni comparte el secreto con la auditoría', async () => {
    const { orgId } = await organization();
    const key = fakeKey();
    await expect(keys.status(orgId, adminId)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(keys.change(orgId, adminId, { key, version: null })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(settings.configure(orgId, userId, selection)).rejects.toBeInstanceOf(BadRequestException);
    const state = await keys.change(orgId, userId, { key, version: null });
    expect(state).toMatchObject({ configured: true, active: false, ready: true });
    const row = await db.assistantCredential.findUniqueOrThrow({ where: { orgId } });
    expect(row.ciphertext).not.toContain(key);
    const exposed = JSON.stringify([
      state,
      await keys.status(orgId, userId),
      await settings.settings(orgId, userId),
      await db.auditLog.findMany({ where: { orgId } }),
    ]);
    expect(exposed).not.toContain(key);
    expect(exposed).not.toContain(row.ciphertext);
    expect(exposed).not.toContain(process.env.ASSISTANT_CREDENTIAL_KEY);
    await expect(keys.change(orgId, userId, { version: null, key: fakeKey() })).rejects.toBeInstanceOf(
      ConflictException,
    );
    await db.orgMember.update({ where: { userId_orgId: { orgId, userId } }, data: { role: 'ADMIN' } });
    await expect(keys.change(orgId, userId, { version: state.version, key: null })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });
  it('aísla dos organizaciones en llamadas concurrentes de voz y texto y evita mezclar los mensajes', async () => {
    const first = await configured();
    const second = await configured();
    const request = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) =>
      String(url).includes('/audio/')
        ? Response.json({ text: 'agua' })
        : Response.json({
            choices: [
              {
                finish_reason: 'stop',
                message: { content: JSON.stringify({ intent: 'AMBIGUOUS', operations: [], reads: [] }) },
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 20 },
          }),
    );
    await Promise.all([
      ai.speech(first.a, first.input, Buffer.from('OggSsynthetic'), 10),
      ai.interpret(second.a, second.input, 'agua', ''),
    ]);
    await expect(ai.interpret(first.a, second.input, 'agua', '')).rejects.toMatchObject({ code: 'DENIED' });
    expect(request).toHaveBeenCalledTimes(2);
    for (const [url, options] of request.mock.calls) {
      const speech = String(url).includes('/audio/');
      expect(url).toBe('https://api.openai.com/v1/' + (speech ? 'audio/transcriptions' : 'chat/completions'));
      expect(options?.redirect).toBe('error');
      expect(new Headers(options?.headers).get('authorization')).toBe('Bearer ' + (speech ? first : second).key);
      if (speech) {
        expect((options!.body as FormData).get('languages[]')).toBe('es');
        expect((options!.body as FormData).get('model')).toBe('gpt-transcribe');
      } else
        expect(JSON.parse(String(options!.body))).toMatchObject({
          model: 'gpt-6-luna',
          store: false,
          reasoning_effort: 'none',
        });
    }
    const cost = async (orgId: string) => (await db.assistantUsage.findFirstOrThrow({ where: { orgId } })).costMicros;
    expect(await cost(first.org.orgId)).toBe(750);
    expect(await cost(second.org.orgId)).toBe(20);
    expect(await db.transaction.count({ where: { orgId: { in: orgs } } })).toBe(0);
  });
  it('solo permite una sustitución concurrente, caduca el acceso anterior y revoca sin afectar otra organización', async () => {
    const { a, org, input, version } = await configured();
    const other = await configured();
    const request = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Sin red'));
    const { orgId } = org;
    const changes = await Promise.allSettled(
      [fakeKey(), fakeKey()].map((key) => keys.change(orgId, userId, { version, key })),
    );
    expect(changes.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(changes.find((r) => r.status === 'rejected')).toMatchObject({ reason: expect.any(ConflictException) });
    expect((await config.access(org))?.consent).toBe(false);
    await expect(ai.interpret(a, input, 'agua', '')).rejects.toBeInstanceOf(ForbiddenException);
    const current = await keys.status(orgId, userId);
    expect(current.active).toBe(true);
    expect(current.version).not.toBe(version);
    await keys.change(orgId, userId, { version: current.version, key: null });
    const state = await settings.settings(orgId, userId);
    expect(state.config.enabled).toBe(false);
    expect(state.models).toEqual([]);
    expect(await db.assistantCredential.count({ where: { orgId } })).toBe(0);
    expect((await config.access(other.org))?.consent).toBe(true);
    expect(request).not.toHaveBeenCalled();
  });
});
