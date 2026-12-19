import { Injectable } from '@nestjs/common';
import { Prisma, Role } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { TelegramClient } from './telegram.client';
import { tokenDigest } from './telegram-crypto';
import { disconnectOrganization, resetConsent } from './telegram-routes';

export interface TelegramActor {
  chatId: bigint;
  threadId: number;
  telegramId: bigint;
}

export interface TelegramContext extends TelegramActor {
  userId: string;
  orgId: string;
  role: Role;
  defaultAccountId: string | null;
  joinedAt?: Date;
}

const serializable = { isolationLevel: Prisma.TransactionIsolationLevel.Serializable };

@Injectable()
export class TelegramAccessService {
  constructor(private readonly prisma: PrismaService, private readonly client: TelegramClient) {}

  async authorize(actor: TelegramActor, db: Prisma.TransactionClient = this.prisma): Promise<TelegramContext | null> {
    const { telegramId, chatId, threadId } = actor;
    if (chatId >= 0n) return null;
    const orgs = await db.organization.findMany({
      where: {
        OR: [
          { assistantRoutes: { some: { chatId, threadId } } },
          // Solo el grupo heredado sin temas configurados conserva el canal general.
          ...(threadId === 0 ? [{ telegramChatId: chatId, assistantRoutes: { none: { chatId } } }] : []),
        ],
      },
      select: {
        id: true, defaultAccountId: true,
        members: {
          where: { user: { telegramId } },
          select: { userId: true, role: true, joinedAt: true }, take: 2,
        },
      },
      take: 2,
    });
    if (orgs.length !== 1 || orgs[0].members.length !== 1) return null;
    const { id: orgId, defaultAccountId, members } = orgs[0];
    return { chatId, threadId, telegramId, orgId, defaultAccountId, ...members[0] };
  }

  async isLinked(telegramId: bigint): Promise<boolean> {
    const user = await this.prisma.user.findUnique({ where: { telegramId }, select: { id: true } });
    return user !== null;
  }

  async linkPrivate(telegramId: bigint, code: string) {
    if (!/^[A-Za-z0-9_-]{32}$/.test(code)) return false;
    return this.prisma.$transaction(async (db) => {
      const token = await db.telegramLinkToken.findUnique({ where: { code: tokenDigest(code) } });
      if (!token || token.expiresAt <= new Date()) return false;
      // Mismo orden de bloqueo que al crear un código o desvincular al usuario.
      const [user] = await db.$queryRaw<{telegramId: bigint | null}[]>`
        SELECT "telegramId" FROM users WHERE id = ${token.userId} FOR UPDATE`;
      if (!user || user.telegramId !== null) return false;
      if (await db.user.findUnique({ where: { telegramId }, select: { id: true } })) return false;
      const used = await db.telegramLinkToken.deleteMany({
        where: { id: token.id, expiresAt: { gt: new Date() } },
      });
      if (used.count !== 1) return false;
      await db.user.update({ where: { id: token.userId }, data: { telegramId } });
      return true;
    }, serializable);
  }

  async revokeExposedCode(code: string) {
    if (!/^[A-Za-z0-9_-]{32}$/.test(code)) return false;
    const result = await this.prisma.telegramLinkToken.deleteMany({ where: { code: tokenDigest(code) } });
    return result.count > 0;
  }

  async connect(actor: TelegramActor, code: string) {
    if (actor.chatId >= 0n || !/^[A-Za-z0-9_-]{32}$/.test(code)) return false;
    const { chatId, threadId, telegramId } = actor;
    const digest = tokenDigest(code);
    const pairing = await this.prisma.telegramPairingToken.findUnique({ where: { digest } });
    if (!pairing || pairing.expiresAt <= new Date()) return false;
    const { userId, orgId } = pairing;
    const owner = await this.prisma.orgMember.findFirst({
      where: { orgId, userId, role: Role.OWNER, user: { telegramId } }, select: { id: true },
    });
    if (!owner || !await this.client.isAdmin(chatId, telegramId)) return false;

    return this.prisma.$transaction(async (db) => {
      const current = await db.orgMember.findFirst({
        where: { orgId, userId, role: Role.OWNER, user: { telegramId } },
        select: { org: { select: { telegramChatId: true } } },
      });
      if (!current) return false;
      // Un grupo pertenece a una única organización, incluso con varios temas.
      if (await db.organization.findFirst({
        where: { id: { not: orgId }, OR: [{ telegramChatId: chatId }, { assistantRoutes: { some: { chatId } } }] },
        select: { id: true },
      })) return false;
      const used = await db.telegramPairingToken.deleteMany({
        where: { id: pairing.id, digest, expiresAt: { gt: new Date() } },
      });
      if (used.count !== 1) return false;
      if (!current.org.telegramChatId) {
        await db.organization.update({ where: { id: orgId }, data: { telegramChatId: chatId } });
      }
      const route = await db.assistantRoute.findUnique({ where: { chatId_threadId: { chatId, threadId } } });
      if (!route) {
        await db.assistantRoute.create({ data: { orgId, chatId, threadId } });
        await resetConsent(db, orgId);
      }
      return true;
    }, serializable);
  }

  async disconnect(ctx: TelegramContext) {
    if (ctx.chatId >= 0n || ctx.role !== Role.OWNER || !await this.client.isAdmin(ctx.chatId, ctx.telegramId)) return false;
    return this.prisma.$transaction(async (db) => {
      const current = await this.authorize(ctx, db);
      if (!current || current.role !== Role.OWNER || current.orgId !== ctx.orgId || current.userId !== ctx.userId) return false;
      const { orgId, chatId, threadId } = current;
      const primary = await db.organization.findFirst({ where: { id: orgId, telegramChatId: chatId } });
      if (primary) {
        await disconnectOrganization(db, orgId);
      } else {
        await db.assistantRoute.deleteMany({ where: { orgId, chatId, threadId } });
        await db.telegramExpenseDraft.deleteMany({ where: { orgId, chatId, threadId } });
        await resetConsent(db, orgId);
      }
      return true;
    }, serializable);
  }

  async botRemoved(chatId: bigint) {
    if (chatId >= 0n) return;
    await this.prisma.$transaction(async (db) => {
      const orgs = await db.organization.findMany({
        where: { OR: [{ telegramChatId: chatId }, { assistantRoutes: { some: { chatId } } }] },
        select: { id: true, telegramChatId: true },
      });
      for (const org of orgs) {
        if (org.telegramChatId === chatId) await disconnectOrganization(db, org.id);
        else {
          await db.assistantRoute.deleteMany({ where: { orgId: org.id, chatId } });
          await db.telegramExpenseDraft.deleteMany({ where: { orgId: org.id, chatId } });
          await resetConsent(db, org.id);
        }
      }
    }, serializable);
  }
}
