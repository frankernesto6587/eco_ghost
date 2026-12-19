import { forgetReceipts } from '../telegram/telegram-routes';
import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import * as bcrypt from 'bcryptjs';
import { newTelegramToken } from '../telegram/telegram-crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { UpdateProfileDto, ChangePasswordDto } from './dto';

@Injectable()
export class UsersService {
  constructor(private prisma: PrismaService) {}

  /** Get user by ID with their organization memberships */
  async findById(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        name: true,
        avatarUrl: true,
        provider: true,
        isVerified: true,
        createdAt: true,
        memberships: {
          include: {
            org: {
              select: {
                id: true,
                name: true,
                slug: true,
                plan: true,
                baseCurrency: true,
              },
            },
          },
        },
      },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    return user;
  }

  /** Update user profile fields */
  async updateProfile(userId: string, dto: UpdateProfileDto) {
    return this.prisma.user.update({
      where: { id: userId },
      data: dto,
      select: {
        id: true,
        email: true,
        name: true,
        avatarUrl: true,
        provider: true,
        isVerified: true,
        createdAt: true,
      },
    });
  }

  /** Change password (only for LOCAL provider users) */
  async changePassword(userId: string, dto: ChangePasswordDto) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      throw new NotFoundException('User not found');
    }

    if (!user.passwordHash) {
      throw new BadRequestException(
        'No se puede cambiar la contrasena de una cuenta OAuth',
      );
    }

    const isValid = await bcrypt.compare(dto.currentPassword, user.passwordHash);
    if (!isValid) {
      throw new BadRequestException('Contrasena actual incorrecta');
    }

    const newHash = await bcrypt.hash(dto.newPassword, 10);

    await this.prisma.user.update({
      where: { id: userId },
      data: { passwordHash: newHash },
    });

    return { message: 'Contrasena actualizada' };
  }

  /** El código privado se muestra una vez y en la base solo se conserva su huella. */
  async generateTelegramLinkToken(userId: string) {
    const { code, digest, expiresAt } = newTelegramToken();
    await this.prisma.$transaction(async (db) => {
      const [user] = await db.$queryRaw<{telegramId: bigint | null}[]>`
        SELECT "telegramId" FROM users WHERE id = ${userId} FOR UPDATE`;
      if (!user || user.telegramId !== null) throw new BadRequestException('Telegram ya está vinculado');
      await db.telegramLinkToken.deleteMany({ where: { userId } });
      await db.telegramLinkToken.create({ data: { code: digest, expiresAt, userId } });
    });

    return { code, expiresAt };
  }

  /** Get current Telegram link status */
  async getTelegramStatus(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { telegramId: true },
    });
    return { linked: !!user?.telegramId };
  }

  /** Unlink Telegram account */
  async unlinkTelegram(userId: string) {
    await this.prisma.$transaction([
      this.prisma.user.update({ where: { id: userId }, data: { telegramId: null } }),
      this.prisma.telegramLinkToken.deleteMany({ where: { userId } }),
      this.prisma.telegramPairingToken.deleteMany({ where: { userId } }),
      this.prisma.telegramExpenseDraft.deleteMany({ where: { userId } }),
      this.prisma.assistantRoute.deleteMany({ where: { privateUserId: userId } }),
      forgetReceipts(this.prisma, { userId }),
      this.prisma.assistantContext.deleteMany({ where: { userId, chatId: { gt: 0n } } }),
      this.prisma.assistantBatch.updateMany({
        where: { userId, chatId: { gt: 0n }, state: { in: ['ACTIVE', 'PAUSED', 'REVIEW'] } },
        data: { state: 'CANCELLED', expiresAt: new Date(), screen: {}, version: { increment: 1 } },
      }),
      this.prisma.assistantPreference.updateMany({ where: { userId }, data: { consentAt: null, consentScope: null } }),
    ]);
    return { message: 'Telegram desvinculado' };
  }
}
