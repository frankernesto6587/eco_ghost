import { BadRequestException, ConflictException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { HEADERS_METADATA } from '@nestjs/common/constants';
import { Role } from '@prisma/client';
import { randomBytes, randomUUID } from 'node:crypto';
import { ROLES_KEY } from '../../common/decorators';
import { PrismaService } from '../../prisma/prisma.service';
import { Configuration } from './configuration';
import { credentialReady, decryptCredential, encryptCredential } from './openai-credentials';
import { OpenAIController } from './openai.controller';

const env = process.env;
const secret = () => randomBytes(32).toString('base64');
const suffix = 'valor_de_prueba-'.repeat(3);
const project = 'sk-proj-' + suffix;
const service = 'sk-svcacct-' + suffix;
const orgId = 'org-a';
const userId = 'owner';
const version = randomUUID();
const previous = { version, updatedAt: new Date(10), ciphertext: 'sobre-privado' };
const providers = { speech: 'voz-local', interpret: 'eco.openai.luna', speechFallback: '', interpretFallback: '' };

beforeEach(() => { process.env = { ASSISTANT_CREDENTIAL_KEY: secret() }; });
afterEach(() => { process.env = env; });

describe('Protección de las claves de OpenAI', () => {
  it('exige base64 canónica de 32 bytes sin recortes ni valores alternativos', () => {
    expect(credentialReady()).toBe(true);
    const canonical = Buffer.alloc(32, 255).toString('base64');
    for (const key of [
      '', 'a'.repeat(32), ' ' + canonical, canonical.slice(0, -1), canonical + '\n',
      canonical.slice(0, -2) + '9=', canonical.replaceAll('/', '_'),
      randomBytes(31).toString('base64'), randomBytes(33).toString('base64'),
    ]) {
      process.env.ASSISTANT_CREDENTIAL_KEY = key;
      expect(credentialReady()).toBe(false);
      expect(() => encryptCredential(orgId, version, project)).toThrow('Credencial de OpenAI no disponible');
    }
    delete process.env.ASSISTANT_CREDENTIAL_KEY;
    expect(credentialReady()).toBe(false);
  });

  it.each([project, service])('cifra sin reutilizar el nonce y solo descifra con el contexto correcto', (key) => {
    const record = encryptCredential(orgId, version, key);
    expect(record).not.toContain(key);
    expect(record).not.toBe(encryptCredential(orgId, version, key));
    expect(decryptCredential(orgId, version, record)).toBe(key);
    const bytes = Buffer.from(record.slice(3), 'base64url');
    bytes[bytes.length - 1] ^= 1;
    for (const value of ['v2.' + record.slice(3), record + '=', record.slice(0, 15), 'v1.' + bytes.toString('base64url')]) {
      expect(() => decryptCredential(orgId, version, value)).toThrow('Credencial de OpenAI no disponible');
    }
    expect(() => decryptCredential('otra', version, record)).toThrow('Credencial de OpenAI no disponible');
    expect(() => decryptCredential(orgId, randomUUID(), record)).toThrow('Credencial de OpenAI no disponible');
    process.env.ASSISTANT_CREDENTIAL_KEY = secret();
    expect(() => decryptCredential(orgId, version, record)).toThrow('Credencial de OpenAI no disponible');
  });
});

function setup(role: Role = Role.OWNER) {
  const mock = {
    $transaction: async <T>(fn: (db: unknown) => Promise<T>) => fn(mock),
    $queryRaw: jest.fn().mockResolvedValue([{ role }]),
    $executeRaw: jest.fn(),
    assistantSettings: {
      findUnique: jest.fn().mockResolvedValue({ enabled: true, providers, updatedAt: new Date(1) }),
      update: jest.fn(),
    },
    assistantCredential: {
      findUnique: jest.fn().mockResolvedValue(previous),
      create: jest.fn().mockImplementation(({ data }) => ({ ...data, updatedAt: new Date(100) })),
      update: jest.fn().mockImplementation(({ data }) => ({ ...data, updatedAt: new Date(200) })),
      delete: jest.fn(),
    },
    assistantPreference: { updateMany: jest.fn() },
    assistantBatch: { updateMany: jest.fn() },
    assistantInput: { updateMany: jest.fn() },
    auditLog: { create: jest.fn() },
  };
  const controller = new OpenAIController(new Configuration(mock as unknown as PrismaService));
  return { mock, controller };
}

describe('Credencial por organización', () => {
  it.each(['status', 'change'] as const)('protege %s con OWNER y prohíbe el almacenamiento en caché', (name) => {
    const method = OpenAIController.prototype[name];
    expect(Reflect.getMetadata(ROLES_KEY, method)).toEqual([Role.OWNER]);
    expect(Reflect.getMetadata(HEADERS_METADATA, method)).toContainEqual({ name: 'Cache-Control', value: 'private, no-store' });
  });

  it.each([Role.ADMIN, Role.ACCOUNTANT, Role.VIEWER])('revalida la membresía y deniega a %s', async (role) => {
    const { controller, mock } = setup(role);
    await expect(controller.status(orgId, userId)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(controller.change(orgId, userId, { version, key: null })).rejects.toBeInstanceOf(ForbiddenException);
    expect(mock.assistantCredential.findUnique).not.toHaveBeenCalled();
  });

  it('solo admite la clave de proyecto o de servicio y una versión explícita', async () => {
    const { controller, mock } = setup();
    for (const body of [
      null, {}, { version }, { key: project }, { version, key: project, orgId: 'otra' },
      { version: '1', key: project }, { version: undefined, key: project },
      ...[1, false, {}, 'sk-admin-' + suffix, 'sk-' + suffix, 'sk-proj-abc', project + '\n', ' ' + project,
        project + '/otro', project + 'a'.repeat(500)].map(key => ({ version, key })),
    ]) await expect(controller.change(orgId, userId, body)).rejects.toBeInstanceOf(BadRequestException);
    expect(mock.assistantCredential.findUnique).not.toHaveBeenCalled();
  });

  it('nunca carga el cifrado al consultar el estado', async () => {
    const { controller, mock } = setup();
    await expect(controller.status(orgId, userId)).resolves.toEqual({
      version, configured: true, ready: true, updatedAt: previous.updatedAt.toISOString(), active: true,
    });
    expect(mock.assistantCredential.findUnique).toHaveBeenCalledWith({
      where: { orgId }, select: { version: true, updatedAt: true },
    });
    expect(mock.auditLog.create).not.toHaveBeenCalled();
  });

  it('crea la credencial aun sin ajustes y no activa el asistente al guardarla', async () => {
    const { controller, mock } = setup();
    mock.assistantSettings.findUnique.mockResolvedValue(null);
    mock.assistantCredential.findUnique.mockResolvedValue(null);
    const result = await controller.change(orgId, userId, { version: null, key: project });
    const { data } = mock.assistantCredential.create.mock.calls[0][0];
    expect(data.orgId).toBe(orgId);
    expect(decryptCredential(orgId, data.version, data.ciphertext)).toBe(project);
    expect(result).toEqual({
      configured: true, active: false, ready: true, version: data.version, updatedAt: new Date(100).toISOString(),
    });
    expect(mock.assistantSettings.update).not.toHaveBeenCalled();
    expect(mock.assistantPreference.updateMany).not.toHaveBeenCalled();
  });

  it('reemplaza solo la versión vigente e invalida el consentimiento de la organización afectada', async () => {
    const { controller, mock } = setup();
    for (const stale of [null, randomUUID()]) {
      await expect(controller.change(orgId, userId, { version: stale, key: service })).rejects.toBeInstanceOf(ConflictException);
      await expect(controller.change(orgId, userId, { version: stale, key: null })).rejects.toBeInstanceOf(ConflictException);
    }
    expect(mock.assistantCredential.update).not.toHaveBeenCalled();
    expect(mock.assistantCredential.delete).not.toHaveBeenCalled();
    const result = await controller.change(orgId, userId, { version, key: service });
    const { data, where } = mock.assistantCredential.update.mock.calls[0][0];
    expect(where).toEqual({ orgId, version });
    expect(data.version).not.toBe(version);
    expect(decryptCredential(orgId, data.version, data.ciphertext)).toBe(service);
    expect(result).toEqual({
      configured: true, active: true, ready: true, version: data.version, updatedAt: new Date(200).toISOString(),
    });
    expect(mock.assistantSettings.update).toHaveBeenCalledWith({ where: { orgId }, data: { updatedAt: expect.any(Date) } });
    expect(mock.assistantInput.updateMany).toHaveBeenCalledWith({
      where: { orgId, documentContext: { not: null } },
      data: { documentContext: null, documentExpiresAt: null, documentVersion: { increment: 1 } },
    });
    expect(mock.assistantPreference.updateMany).toHaveBeenCalledWith({
      where: { orgId }, data: { consentAt: null, consentScope: null },
    });
    expect(mock.auditLog.create).toHaveBeenCalledWith({ data: {
      orgId, userId, entity: 'AssistantCredential', entityId: orgId, action: 'ASSISTANT_OPENAI_REPLACE',
      metadata: { configured: true, active: true },
    } });
  });

  it('permite revocar aun sin clave maestra, conserva otros modelos y deshabilita la selección afectada', async () => {
    const { controller, mock } = setup();
    delete process.env.ASSISTANT_CREDENTIAL_KEY;
    await expect(controller.change(orgId, userId, { version, key: project })).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(mock.assistantCredential.update).not.toHaveBeenCalled();
    await expect(controller.change(orgId, userId, { version, key: null })).resolves.toEqual({
      configured: false, active: false, ready: false, version: null, updatedAt: null,
    });
    expect(mock.assistantCredential.delete).toHaveBeenCalledWith({ where: { orgId, version }, select: { orgId: true } });
    expect(mock.assistantSettings.update).toHaveBeenCalledWith({
      where: { orgId }, data: { enabled: false, updatedAt: expect.any(Date), providers: { ...providers, interpret: '' } },
    });
    expect(mock.assistantPreference.updateMany).toHaveBeenCalledTimes(1);
  });

  it('mantiene intactos los ajustes cuando todos los modelos son locales', async () => {
    const { controller, mock } = setup();
    mock.assistantSettings.findUnique.mockResolvedValue({ enabled: true, providers: { ...providers, interpret: 'local' } });
    await controller.change(orgId, userId, { version, key: null });
    expect(mock.assistantSettings.update).not.toHaveBeenCalled();
    expect(mock.assistantPreference.updateMany).not.toHaveBeenCalled();
  });

  it('no reenvía los detalles de errores internos al filtro HTTP', async () => {
    const { controller, mock } = setup();
    mock.assistantCredential.update.mockRejectedValue(new Error(project + previous.ciphertext));
    await expect(controller.change(orgId, userId, { version, key: project }))
      .rejects.toThrow('No se pudo gestionar la credencial de OpenAI');
    expect(mock.auditLog.create).not.toHaveBeenCalled();
  });
});
