import { randomUUID } from 'node:crypto';
import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { TelegramInbox } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AssistantService } from '../assistant/assistant.service';
import { TelegramService } from './telegram.service';
import { TelegramError } from './telegram.client';
import { unseal } from './telegram-crypto';
import { parseTelegramUpdate, updateActor } from './telegram-update';

const WORKERS = 4;
const LEASE_MS = 90_000;
const MAX_ATTEMPTS = 5;

@Injectable()
export class TelegramInboxWorker implements OnModuleDestroy {
  private readonly logger = new Logger(TelegramInboxWorker.name);
  private readonly running = new Set<Promise<void>>();
  private polling = false;
  private stopping = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly assistant: AssistantService,
    private readonly classic: TelegramService,
  ) {}

  async onModuleDestroy() {
    this.stopping = true;
    await Promise.allSettled(this.running);
  }

  @Interval(500)
  async tick() {
    if (this.polling || this.stopping || this.running.size >= WORKERS) return;
    this.polling = true;
    try {
      const rows = await this.claim(WORKERS - this.running.size);
      for (const row of rows) {
        const task = this.process(row)
          .catch(() => this.logger.error({ event: 'telegram_inbox_lease_lost', id: row.id }))
          .finally(() => this.running.delete(task));
        this.running.add(task);
      }
    } catch {
      this.logger.error({ event: 'telegram_inbox_claim_failed' });
    } finally {
      this.polling = false;
    }
  }

  private claim(limit: number) {
    const leaseId = randomUUID();
    // Los reintentos con backoff conservan su lugar. Un actor no adelanta sus
    // propias respuestas, mientras otros usuarios y temas progresan en paralelo.
    return this.prisma.$queryRaw<TelegramInbox[]>`
      WITH candidates AS (
        SELECT q.id FROM telegram_inbox q
        WHERE (q.state = 'PROCESSING' AND q."leaseUntil" <= NOW())
          OR (q.state = 'QUEUED' AND q."availableAt" <= NOW()
              AND NOT EXISTS (
                SELECT 1 FROM telegram_inbox prior
                WHERE prior."chatId" = q."chatId" AND prior."threadId" = q."threadId"
                  AND prior."telegramId" = q."telegramId"
                  AND (prior.state = 'PROCESSING'
                       OR (prior.state = 'QUEUED' AND prior."updateId" < q."updateId"))
              ))
        ORDER BY q."createdAt", q."updateId"
        LIMIT ${limit} FOR UPDATE SKIP LOCKED
      )
      UPDATE telegram_inbox q
        SET state = 'PROCESSING', "leaseId" = ${leaseId}, attempts = attempts + 1,
            "leaseUntil" = NOW() + ${LEASE_MS} * interval '1 millisecond', "updatedAt" = NOW()
        FROM candidates WHERE q.id = candidates.id RETURNING q.*`;
  }

  private async process(row: TelegramInbox) {
    const where = { id: row.id, leaseId: row.leaseId, state: 'PROCESSING' };
    const heartbeat = setInterval(() => {
      void this.prisma.telegramInbox.updateMany({
        where, data: { leaseUntil: new Date(Date.now() + LEASE_MS) },
      }).catch(() => this.logger.warn({ event: 'telegram_inbox_lease_renewal_failed', id: row.id }));
    }, LEASE_MS / 3);
    try {
      const update = typeof row.payload === 'string' ? parseTelegramUpdate(unseal(row.payload)) : null;
      if (!update || row.updateId !== BigInt(update.update_id)) throw new Error('Invalid update');
      const actor = updateActor(update);
      if (actor.chatId !== row.chatId || actor.threadId !== row.threadId || actor.telegramId !== row.telegramId) {
        throw new Error('Invalid actor');
      }
      if (!await this.assistant.handleUpdate(update, row.createdAt)) await this.classic.handleUpdate(update, row.createdAt);
      await this.prisma.telegramInbox.updateMany({
        where, data: { state: 'DONE', payload: {}, leaseId: null, leaseUntil: null, lastError: null },
      });
    } catch (err) {
      const request = err instanceof TelegramError ? err : undefined;
      const retry = row.attempts < MAX_ATTEMPTS && (request?.retryable ?? true);
      const lastError = request ? 'TELEGRAM_' + request.code : 'PROCESSING_ERROR';
      const wait = Math.max(request?.retryAfter ?? 0, 2 ** row.attempts);
      await this.prisma.telegramInbox.updateMany({
        where,
        data: {
          leaseId: null, leaseUntil: null, lastError,
          ...(retry ? { state: 'QUEUED', availableAt: new Date(Date.now() + wait * 1000) }
                    : { state: 'FAILED', payload: {} }),
        },
      });
      this.logger.warn({ event: 'telegram_inbox_processing_failed', id: row.id, lastError, retry });
    } finally {
      clearInterval(heartbeat);
    }
  }

  @Interval(300_000)
  async cleanup() {
    const now = new Date();
    const expired = { expiresAt: { lt: now } };
    try {
      await this.prisma.$transaction([
        this.prisma.telegramExpenseDraft.deleteMany({ where: expired }),
        this.prisma.telegramPairingToken.deleteMany({ where: expired }),
        this.prisma.telegramLinkToken.deleteMany({ where: expired }),
        this.prisma.telegramInbox.deleteMany({
          where: { state: { in: ['DONE', 'FAILED'] }, updatedAt: { lt: new Date(Date.now() - 7 * 86400_000) } },
        }),
      ]);
    } catch {
      this.logger.warn({ event: 'telegram_inbox_cleanup_failed' });
    }
  }
}
