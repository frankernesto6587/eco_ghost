import {
  Injectable,
  NotFoundException,
  ConflictException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { Organization, Prisma, Role } from '@prisma/client';
import slugify from 'slugify';
import { v4 as uuidv4 } from 'uuid';
import { CURRENCY_CODES, DEFAULT_CATEGORIES } from '@ecoghost/shared';
import { PrismaService } from '../../prisma/prisma.service';
import { TelegramNotificationsService } from '../telegram/telegram-notifications.service';
import { newTelegramToken } from '../telegram/telegram-crypto';
import { disconnectOrganization } from '../telegram/telegram-routes';
import { CreateOrgDto, UpdateMemberApprovalDto, UpdateOrgDto, UpdateRoleDto } from './dto';
import { lockAdministrator, lockMember, lockMembers, revokeMemberAccess } from './member-access';

/**
 * Shape an organization for API responses:
 * - `telegramChatId` is a BigInt (JSON.stringify throws on it) and internal,
 *   so it becomes `telegramConnected`.
 * - `inviteToken` lets anyone join, so only the OWNER gets it.
 */
export function toPublicOrg(org: Organization, role?: Role | null) {
  const { telegramChatId, inviteToken, ...rest } = org;
  const telegramConnected = telegramChatId !== null;
  return role === Role.OWNER
    ? { ...rest, inviteToken, telegramConnected }
    : { ...rest, telegramConnected };
}

@Injectable()
export class OrganizationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly telegram: TelegramNotificationsService,
  ) {}

  /**
   * Create a new organization, add the creating user as OWNER,
   * and seed default categories.
   */
  async create(userId: string, dto: CreateOrgDto) {
    const slug = slugify(dto.name, { lower: true, strict: true });

    // Check for slug uniqueness
    const existing = await this.prisma.organization.findUnique({
      where: { slug },
    });
    if (existing) {
      throw new ConflictException(
        `Organization with slug "${slug}" already exists`,
      );
    }

    const org = await this.prisma.organization.create({
      data: {
        name: dto.name,
        slug,
        baseCurrency: dto.baseCurrency,
        members: {
          create: {
            userId,
            role: Role.OWNER,
          },
        },
      },
    });

    // Seed default categories
    await this.seedDefaultCategories(org.id);

    return toPublicOrg(org, Role.OWNER);
  }

  /**
   * List all organizations the user belongs to, including their role.
   */
  async findAllForUser(userId: string) {
    const memberships = await this.prisma.orgMember.findMany({
      where: { userId },
      include: {
        org: true,
      },
    });

    return memberships.map((m) => ({
      ...toPublicOrg(m.org, m.role),
      role: m.role,
    }));
  }

  /**
   * Get a single organization by ID.
   * Includes inviteToken only if the requesting user is OWNER.
   */
  async findOne(orgId: string, userId?: string) {
    const org = await this.prisma.organization.findUnique({
      where: { id: orgId },
    });

    if (!org) {
      throw new NotFoundException(`Organization with ID "${orgId}" not found`);
    }

    let role: Role | null = null;
    if (userId) {
      const membership = await this.prisma.orgMember.findUnique({
        where: { userId_orgId: { userId, orgId } },
      });
      role = membership?.role ?? null;
    }

    return toPublicOrg(org, role);
  }

  /**
   * Update organization name and/or baseCurrency.
   */
  async update(orgId: string, dto: UpdateOrgDto) {
    await this.findOne(orgId);

    const data: Record<string, unknown> = {};

    if (dto.name !== undefined) {
      const newSlug = slugify(dto.name, { lower: true, strict: true });
      const existing = await this.prisma.organization.findFirst({
        where: { slug: newSlug, id: { not: orgId } },
      });
      if (existing) {
        throw new ConflictException(`Organization with slug "${newSlug}" already exists`);
      }
      data.name = dto.name;
      data.slug = newSlug;
    }

    if (dto.baseCurrency !== undefined) {
      data.baseCurrency = dto.baseCurrency;
    }

    const updated = await this.prisma.organization.update({
      where: { id: orgId },
      data,
    });
    // Only the OWNER can reach this endpoint
    return toPublicOrg(updated, Role.OWNER);
  }

  /**
   * Delete an organization (cascades to all related data).
   */
  async remove(orgId: string) {
    await this.findOne(orgId);

    return this.prisma.organization.delete({
      where: { id: orgId },
    });
  }

  /**
   * Join an organization using its invite token.
   * User is added as VIEWER.
   */
  async join(token: string, userId: string) {
    const { org, user } = await this.prisma.$transaction(async (tx) => {
      // Una invitación rotada durante un alta no puede servir para volver tras una expulsión.
      const [org] = await tx.$queryRaw<Pick<Organization, 'id' | 'name' | 'slug' | 'plan' | 'baseCurrency'>[]>`
        SELECT id, name, slug, plan, "baseCurrency" FROM organizations
        WHERE "inviteToken" = ${token} FOR SHARE`;
      if (!org) throw new NotFoundException('Token de invitacion invalido');
      const existing = await tx.orgMember.findUnique({ where: { userId_orgId: { userId, orgId: org.id } } });
      if (existing) throw new ConflictException('Ya eres miembro de esta organizacion');
      const { user } = await tx.orgMember.create({
        data: { userId, orgId: org.id, role: Role.VIEWER },
        select: { user: { select: { name: true, email: true } } },
      });
      return { org, user };
    });

    this.telegram.notify(org.id, `👋 *Nuevo miembro*\n${user?.name ?? user?.email ?? 'Usuario'} se unio a la organizacion`);

    return { id: org.id, name: org.name, slug: org.slug, plan: org.plan, baseCurrency: org.baseCurrency };
  }

  /**
   * Regenerate the invite token for an organization.
   * Optionally expel specified members.
   */
  async regenerateToken(orgId: string, actorId: string, expelMemberIds?: string[]) {
    const newToken = uuidv4();

    await this.prisma.$transaction(async (tx) => {
      await lockAdministrator(tx, orgId, actorId, true);
      await tx.organization.update({
        where: { id: orgId },
        data: { inviteToken: newToken },
      });
      const members = (await lockMembers(tx, orgId, expelMemberIds ?? [])).filter((m) => m.role !== Role.OWNER);
      if (members.length) {
        await revokeMemberAccess(tx, orgId, actorId, members);
        await tx.orgMember.deleteMany({ where: { orgId, id: { in: members.map((m) => m.id) }, role: { not: Role.OWNER } } });
      }
    });

    return { inviteToken: newToken };
  }

  /**
   * List all members of an organization with user info.
   */
  async getMembers(orgId: string) {
    await this.findOne(orgId);

    return this.prisma.orgMember.findMany({
      where: { orgId },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            name: true,
            avatarUrl: true,
          },
        },
      },
      orderBy: { joinedAt: 'asc' },
    });
  }

  /**
   * Update a member's role. Cannot change the OWNER role.
   */
  async updateMemberRole(
    orgId: string,
    memberId: string,
    actorId: string,
    dto: UpdateRoleDto,
  ) {
    if (dto.role === Role.OWNER) {
      throw new ForbiddenException('Cannot assign the OWNER role');
    }
    const updated = await this.prisma.$transaction(async (tx) => {
      await lockAdministrator(tx, orgId, actorId);
      const member = await lockMember(tx, orgId, memberId);
      if (member.role !== dto.role && dto.role === Role.VIEWER) {
        await revokeMemberAccess(tx, orgId, actorId, [member]);
      } else if (member.role === Role.ADMIN && dto.role === Role.ACCOUNTANT) {
        await tx.assistantBatch.updateMany({
          where: { orgId, userId: member.userId, state: 'REVIEW' },
          data: { state: 'REVIEW_CLOSED', screen: {}, version: { increment: 1 } },
        });
      }
      return tx.orgMember.update({
        where: { id: memberId },
        data: { role: dto.role },
        include: { user: { select: { id: true, email: true, name: true, avatarUrl: true } } },
      });
    });

    this.telegram.notify(orgId, `🔄 *Rol actualizado*\n${updated.user.name ?? updated.user.email}: ${dto.role}`);

    return updated;
  }

  /**
   * Autoconfirmar de un contador: si lo que anota entra aprobado y hasta que
   * tope por moneda. Solo aplica a contadores (propietario y admin entran
   * siempre directo; el visualizador no anota). Queda en el historial.
   */
  async updateMemberApproval(orgId: string, memberId: string, actorId: string, dto: UpdateMemberApprovalDto) {
    const member = await this.prisma.orgMember.findFirst({ where: { id: memberId, orgId } });
    if (!member) {
      throw new NotFoundException(`Member with ID "${memberId}" not found in this organization`);
    }
    if (member.role !== Role.ACCOUNTANT) {
      throw new BadRequestException('Auto-approval only applies to accountants');
    }

    const limits = dto.autoApproveLimits ?? null;
    for (const [currency, cap] of Object.entries(limits ?? {})) {
      if (!CURRENCY_CODES.includes(currency)) throw new BadRequestException(`Unknown currency ${currency}`);
      if (!Number.isInteger(cap) || cap <= 0) throw new BadRequestException(`The cap for ${currency} must be a positive amount in cents`);
    }

    const updated = await this.prisma.orgMember.update({
      where: { id: memberId },
      data: { autoApprove: dto.autoApprove, autoApproveLimits: limits && Object.keys(limits).length ? limits : Prisma.DbNull },
      include: { user: { select: { id: true, email: true, name: true, avatarUrl: true } } },
    });

    await this.prisma.auditLog.create({
      data: {
        action: 'UPDATE_APPROVAL',
        entity: 'OrgMember',
        entityId: memberId,
        changes: {
          before: { autoApprove: member.autoApprove, autoApproveLimits: member.autoApproveLimits },
          after: { autoApprove: updated.autoApprove, autoApproveLimits: updated.autoApproveLimits },
        } as Prisma.InputJsonValue,
        userId: actorId,
        orgId,
      },
    });

    return updated;
  }

  /**
   * Remove a member from an organization. Cannot remove the OWNER.
   */
  async removeMember(orgId: string, memberId: string, actorId: string) {
    const deleted = await this.prisma.$transaction(async (tx) => {
      await lockAdministrator(tx, orgId, actorId);
      const member = await lockMember(tx, orgId, memberId);
      await revokeMemberAccess(tx, orgId, actorId, [member]);
      return tx.orgMember.delete({
        where: { id: memberId },
        include: { user: { select: { name: true, email: true } } },
      });
    });

    this.telegram.notify(orgId, `❌ *Miembro eliminado*\n${deleted.user.name ?? deleted.user.email}`);

    return deleted;
  }

  async generateTelegramPairing(orgId: string, userId: string) {
    const { code, digest, expiresAt } = newTelegramToken();
    await this.prisma.$transaction(async (db) => {
      const [owner] = await db.$queryRaw<{id: string}[]>`
        SELECT u.id FROM users u JOIN org_members m ON u.id = m."userId"
        WHERE m."orgId" = ${orgId} AND m."userId" = ${userId}
          AND m.role = 'OWNER' AND u."telegramId" IS NOT NULL FOR UPDATE OF u, m`;
      if (!owner) throw new ForbiddenException('Vincula primero tu Telegram desde Ajustes');
      await db.telegramPairingToken.deleteMany({ where: { orgId, userId } });
      await db.telegramPairingToken.create({ data: { orgId, userId, digest, expiresAt } });
    });
    return { code, expiresAt };
  }

  async disconnectTelegram(orgId: string) {
    await this.prisma.$transaction((db) => disconnectOrganization(db, orgId));
    return { ok: true };
  }

  /**
   * Seed default categories for a new organization.
   * Creates parent categories first, then their children with parentId.
   */
  private async seedDefaultCategories(orgId: string) {
    for (const category of DEFAULT_CATEGORIES) {
      const parent = await this.prisma.category.create({
        data: {
          name: category.name,
          icon: category.icon,
          color: category.color,
          kind: category.kind,
          orgId,
        },
      });

      if (category.children && category.children.length > 0) {
        await this.prisma.category.createMany({
          data: category.children.map((child) => ({
            name: child.name,
            icon: child.icon,
            color: child.color,
            kind: category.kind,
            parentId: parent.id,
            orgId,
          })),
        });
      }
    }
  }
}
