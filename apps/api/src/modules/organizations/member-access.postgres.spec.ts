import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { randomInt, randomUUID } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { TelegramNotificationsService } from '../telegram/telegram-notifications.service';
import { OrganizationsService } from './organizations.service';

const url = process.env.ECO_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;

suite('Retirada de una membresía y asistentes de la organización', () => {
  let db: PrismaService;
  let organizations: OrganizationsService;
  const owner = randomUUID();
  const writer = randomUUID();
  const telegramId = BigInt(randomInt(100_000_000, 200_000_000));
  const users = [owner, writer];
  const orgs: string[] = [];
  const notify = jest.fn();

  beforeAll(async () => {
    const target = new URL(url!);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) || !/test|prueba/.test(target.pathname)) {
      throw new Error('Se requiere una base local de pruebas.');
    }
    db = new PrismaService({ datasourceUrl: url });
    organizations = new OrganizationsService(db, { notify } as unknown as TelegramNotificationsService);
    await db.user.createMany({
      data: users.map((id) => ({ id, name: 'Pruebas', email: id + '@example.invalid', telegramId: id === writer ? telegramId : null })),
    });
  });

  afterAll(async () => {
    if (!db) return;
    await db.telegramExpenseDraft.deleteMany({ where: { orgId: { in: orgs } } });
    await db.organization.deleteMany({ where: { id: { in: orgs } } });
    await db.user.deleteMany({ where: { id: { in: users } } });
    await db.$disconnect();
  });

  async function fixture(allowedUsers: string[] = []) {
    const orgId = randomUUID();
    orgs.push(orgId);
    const org = await db.organization.create({
      data: {
        id: orgId, slug: randomUUID(), name: 'Pruebas de baja',
        members: { create: [{ userId: owner, role: 'OWNER' }, { userId: writer, role: 'ADMIN' }] },
        assistantSettings: { create: {
          providers: {}, enabled: true, allowedUsers, expiryHours: 24, retentionHours: 1,
          monthlyLimitMicros: 5000, dailyLimit: 20,
        } },
        assistantPreferences: { create: users.map((userId) => ({
          userId, consentAt: new Date(), consentScope: 'scope', aliases: { gimnasio: 'Gym' },
        })) },
      },
      include: { members: true },
    });
    const memberId = org.members.find((m) => m.userId === writer)!.id;
    const ownerId = org.members.find((m) => m.userId === owner)!.id;
    const scope = { orgId, userId: writer };
    const chatId = -telegramId - BigInt(orgs.length);
    const route = await db.assistantRoute.create({ data: { chatId, threadId: 7, orgId } });
    const active = { ...scope, chatId, threadId: 7, expiresAt: new Date(Date.now() + 3_600_000) };
    const alert = await db.assistantAlert.create({ data: {
      ...scope, routeId: route.id, definition: 'test', fingerprint: 'test', telegramId,
      nextAt: new Date(), leaseId: 'worker', leaseUntil: active.expiresAt,
      deliveries: { create: { scheduledAt: new Date(), state: 'SENT' } },
    } });
    await db.assistantContext.create({ data: { ...active, filters: { filter: 'mes' } } });
    const batch = await db.assistantBatch.create({ data: { ...active, messageId: 20 } });
    await db.assistantBatch.createMany({ data: ['PAUSED', 'REVIEW'].map((state) => ({ ...active, state })) });
    const input = await db.assistantInput.create({ data: { ...active, messageId: 1, state: 'DONE' } });
    const source = { batchId: batch.id, inputId: input.id, data: { fields: { currency: 'MN' } } };
    await db.assistantDraft.createMany({
      data: ['DRAFT', 'SENDING'].map((state, position) => ({ ...source, state, position })),
    });
    const submitted = await db.assistantDraft.create({ data: { ...source, state: 'SUBMITTED', position: 2 } });
    const account = await db.account.create({ data: { orgId, name: 'Caja', currency: 'MN', type: 'CASH' } });
    const tx = await db.transaction.create({ data: {
      orgId, createdBy: writer, accountId: account.id, amount: 700, date: new Date(), type: 'EXPENSE',
      description: 'Agua', status: 'PENDING', aiAssisted: true, aiOperationId: submitted.id, source: 'telegram',
    } });
    await db.assistantDraft.update({ where: { id: submitted.id }, data: { entryId: tx.id } });
    await db.auditLog.create({ data: { ...scope, action: 'CREATE', entity: 'Transaction', entityId: tx.id } });
    await db.telegramExpenseDraft.create({ data: {
      ...active, telegramId, messageId: 4, accountId: account.id, accountName: 'Caja',
      currency: 'MN', amount: 200, description: 'Gasto clásico',
    } });
    return { org, orgId, scope, memberId, ownerId, alert, tx };
  }

  const pref = (orgId: string, userId = writer) => db.assistantPreference.findUniqueOrThrow({
    where: { orgId_userId: { orgId, userId } },
  });

  it('ni un reingreso ni un consentimiento nuevo reactivan formularios, avisos o envíos anteriores', async () => {
    const { orgId, scope, memberId, org, tx, alert } = await fixture();
    await organizations.removeMember(orgId, memberId, owner);
    await organizations.join(org.inviteToken, writer);
    const rejoined = await db.orgMember.findFirstOrThrow({ where: scope });
    expect(rejoined.id).not.toBe(memberId);
    expect(rejoined.role).toBe('VIEWER');
    await organizations.updateMemberRole(orgId, rejoined.id, owner, { role: 'ADMIN' });
    expect(await pref(orgId)).toMatchObject({ consentAt: null, consentScope: null, aliases: {} });
    await db.assistantPreference.updateMany({ where: scope, data: { consentAt: new Date(), consentScope: 'scope' } });
    expect(await db.assistantBatch.count({ where: { ...scope, state: 'EXPIRED', version: 2 } })).toBe(3);
    expect(await db.assistantDraft.count({ where: { batch: scope, state: 'REMOVED', selected: false } })).toBe(2);
    expect(await db.telegramExpenseDraft.findFirst({ where: scope })).toMatchObject({ state: 'CANCELLED', version: 1 });
    expect(await db.assistantContext.count({ where: scope })).toBe(0);
    expect(await db.assistantAlert.findUnique({ where: { id: alert.id }, include: { deliveries: true } })).toMatchObject({
      enabled: false, version: 2, leaseId: null, leaseUntil: null, deliveries: [{ state: 'SENT' }],
    });
    expect(await db.transaction.findUnique({ where: { id: tx.id } })).toEqual(tx);
    expect(await db.assistantDraft.findUnique({ where: { entryId: tx.id } })).toMatchObject({ state: 'SUBMITTED' });
    expect(await db.auditLog.count({ where: { orgId, entityId: tx.id, action: 'CREATE' } })).toBe(1);
    expect(await db.auditLog.count({ where: { orgId, userId: owner, entityId: memberId, action: 'ASSISTANT_ACCESS_REVOKE' } })).toBe(1);
  }, 20_000);

  it('la rotación con expulsión excluye al propietario y a otras organizaciones y cierra una lista vacía', async () => {
    const a = await fixture([writer]);
    const b = await fixture([owner, writer]);
    await expect(organizations.regenerateToken(a.orgId, writer, [a.ownerId])).rejects.toThrow(ForbiddenException);
    await organizations.regenerateToken(a.orgId, owner, [a.memberId, a.memberId, b.memberId, a.ownerId]);
    await expect(organizations.join(a.org.inviteToken, writer)).rejects.toThrow(NotFoundException);
    expect(await db.orgMember.count({ where: { orgId: a.orgId } })).toBe(1);
    expect(await pref(a.orgId, owner)).toMatchObject({ consentScope: 'scope' });
    expect(await pref(a.orgId)).toMatchObject({ consentScope: null });
    expect(await pref(b.orgId)).toMatchObject({ consentScope: 'scope' });
    expect(await db.assistantSettings.findUnique({ where: { orgId: a.orgId } })).toMatchObject({ enabled: false, allowedUsers: [] });
    expect(await db.assistantAlert.findUnique({ where: { id: b.alert.id } })).toMatchObject({ enabled: true, version: 1 });
  }, 20_000);

  it('al perder revisión cierra solo esa vista y al perder escritura revoca el acceso completo', async () => {
    const { orgId, scope, memberId, ownerId } = await fixture([owner, writer]);
    await expect(organizations.removeMember(orgId, ownerId, writer)).rejects.toThrow(ForbiddenException);
    await organizations.updateMemberRole(orgId, memberId, owner, { role: 'ACCOUNTANT' });
    await expect(organizations.removeMember(orgId, memberId, writer)).rejects.toThrow(ForbiddenException);
    expect(await db.assistantBatch.count({ where: { ...scope, state: 'REVIEW_CLOSED' } })).toBe(1);
    expect(await pref(orgId)).toMatchObject({ consentScope: 'scope' });
    await organizations.updateMemberRole(orgId, memberId, owner, { role: 'VIEWER' });
    expect(await pref(orgId)).toMatchObject({ consentScope: null });
    expect(await db.assistantSettings.findUnique({ where: { orgId } })).toMatchObject({ enabled: true, allowedUsers: [owner] });
    expect(await db.assistantAlert.count({ where: { ...scope, enabled: true } })).toBe(0);
  }, 20_000);
});
