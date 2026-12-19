import { forgetReceipts } from '../telegram/telegram-routes';
import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { Prisma, TelegramOutbox } from '@prisma/client';
import { Configuration, ready } from './configuration';
import { Batches } from './batches';
import { ReviewService } from './review.service';
import { TelegramError } from '../telegram/telegram.client';

@Injectable()
export class Delivery {
  private readonly logger = new Logger(Delivery.name);
  private polling = false;
  constructor(
    private readonly config: Configuration,
    private readonly batches: Batches,
    private readonly reviews: ReviewService,
  ) {}
  private async actor(userId: string, chatId: bigint, threadId: number, orgId: string) {
    const user = await this.config.db.user.findUnique({ where: { id: userId }, select: { telegramId: true } });
    if (!user?.telegramId) return null;
    const a = await this.config.access({ telegramId: user.telegramId, chatId, threadId });
    return a?.consent && a.orgId === orgId && a.userId === userId ? a : null;
  }
  @Interval(3000)
  async poll() {
    return this.dispatch();
  }

  async dispatch(orgIdFilter?: string) {
    if (this.polling || !ready()) return;
    this.polling = true;
    const db = this.config.db;
    try {
      const rows = await db.$queryRaw<TelegramOutbox[]>`
        UPDATE telegram_outbox SET "availableAt"=NOW()+interval '2 minutes', attempts=attempts+1
        WHERE id IN (SELECT id FROM telegram_outbox WHERE "availableAt"<=NOW() AND attempts<8
          ${orgIdFilter ? Prisma.sql`AND "orgId"=${orgIdFilter}` : Prisma.empty}
          ORDER BY "createdAt" LIMIT 4 FOR UPDATE SKIP LOCKED) RETURNING *`;
      const refreshed = new Set<string>();
      for (const row of rows) {
        const { id, entryId, orgId } = row;
        try {
          const draft = await db.assistantDraft.findFirst({
            where: { entryId, batch: { orgId } },
            include: { batch: true },
          });
          if (draft && !refreshed.has(draft.batchId)) {
            const b = draft.batch;
            const a = await this.actor(b.userId, b.chatId, b.threadId, orgId);
            if (a && b.messageId && b.expiresAt > new Date()) await this.batches.refresh(a, b.id);
            refreshed.add(b.id);
          }
          await this.reviews.refresh(orgId, entryId);
          await db.telegramOutbox.deleteMany({ where: { id } });
        } catch (e) {
          const wait = Math.max(e instanceof TelegramError ? e.retryAfter : 0, 2 ** row.attempts);
          this.logger.warn({ event: 'telegram_outbox_retry', id, attempt: row.attempts });
          await db.telegramOutbox.updateMany({
            where: { id },
            data: { availableAt: new Date(Date.now() + wait * 1000) },
          });
        }
      }
    } catch {
      this.logger.error({ event: 'telegram_outbox_failed' });
    } finally {
      this.polling = false;
    }
  }

  @Interval(60000)
  async recover() {
    const db = this.config.db;
    const now = new Date();
    await db.assistantInput.updateMany({
      where: { expiresAt: { lte: now }, OR: [{ transcript: { not: null } }, { extraction: { not: null } }] },
      data: { transcript: null, extraction: null },
    });
    await forgetReceipts(db, { documentExpiresAt: { lte: now } });
    await db.assistantContext.deleteMany({ where: { expiresAt: { lte: now } } });
    await db.assistantBatch.updateMany({
      where: { state: { in: ['ACTIVE', 'PAUSED', 'REVIEW'] }, expiresAt: { lte: now } },
      data: { state: 'EXPIRED', screen: {}, version: { increment: 1 } },
    });
    if (!ready()) return;
    const batches = await db.assistantBatch.findMany({
      where: {
        state: 'ACTIVE',
        expiresAt: { gt: now },
        drafts: { some: { state: 'SENDING', updatedAt: { lt: new Date(+now - 60000) } } },
      },
      take: 8,
    });
    for (const b of batches) {
      const a = await this.actor(b.userId, b.chatId, b.threadId, b.orgId);
      if (a) {
        await this.batches.deliver(a, b.id);
        await this.batches.refresh(a, b.id);
      }
    }
  }
}
