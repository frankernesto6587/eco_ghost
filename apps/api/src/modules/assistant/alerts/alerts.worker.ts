import { randomUUID } from 'node:crypto';
import { AssistantAlert } from '@prisma/client';
import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { authorizedTelegramRoute, lockWriter } from '../../../common/approval-policy';
import { dayKey } from '../../../common/date-range.util';
import { PrismaService } from '../../../prisma/prisma.service';
import { tokenDigest } from '../../telegram/telegram-crypto';
import { TelegramClient } from '../../telegram/telegram.client';
import { Access, Configuration, periods } from '../configuration';
import { AlertsService } from './alerts.service';
import { alertTitles, loadAlert, nextOccurrence } from './definition';
import { AlertEvaluator } from './evaluate';

@Injectable()
export class AlertsWorker {
  private readonly logger = new Logger(AlertsWorker.name);
  private running = false;
  constructor(
    private readonly db: PrismaService, private readonly config: Configuration, private readonly alerts: AlertsService,
    private readonly evaluator: AlertEvaluator, private readonly client: TelegramClient,
  ) {}

  @Interval(60_000)
  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const now = new Date();
      const rows = await this.db.assistantAlert.findMany({
        where: { enabled: true, nextAt: { lte: now }, OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }] },
        orderBy: { nextAt: 'asc' }, take: 40,
      });
      for (let i = 0; i < rows.length; i += 4) {
        await Promise.all(rows.slice(i, i + 4).map((row) => this.check(row)));
      }
    } catch {
      this.logger.warn({ event: 'assistant_alerts_worker_failed' });
    } finally {
      this.running = false;
    }
  }

  async check(row: AssistantAlert) {
    const now = new Date();
    if (row.nextAt > now || !row.enabled) return;
    const leaseId = randomUUID();
    const expected = { id: row.id, enabled: true, version: row.version, nextAt: row.nextAt };
    const claim = await this.db.assistantAlert.updateMany({
      where: { ...expected, OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }] },
      data: { leaseId, leaseUntil: new Date(+now + 180_000) },
    });
    if (!claim.count) return;
    const where = { ...expected, leaseId };
    try {
      const a = await this.alerts.access(row.orgId, row.userId, row.routeId);
      if (a.telegramId !== row.telegramId) throw new ForbiddenException();
      const definition = loadAlert(row.definition);
      const next = definition.schedule.frequency === 'once' ? null : nextOccurrence(definition.schedule, now);
      const match = await this.evaluator.evaluate(a, definition, row.lastCheckedAt ?? row.createdAt);
      const hash = match?.condition ? tokenDigest(match.condition) : null;
      const repeated = hash && (row.lastMatch === hash || (row.lastSentAt && dayKey(row.lastSentAt) === dayKey(now)));
      const title = alertTitles[definition.kind];
      const message = match ? match.message.slice(0, 3750) + (match.message.length > 3750 ? '\n… Ver más en Eco.' : '') : '';
      const { orgId, userId } = await this.config.recheck(a);
      const delivery = await this.db.$transaction(async (tx) => {
        const writer = await lockWriter(tx, orgId, userId, row.telegramId);
        if (writer.role !== a.role) throw new ForbiddenException();
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'alerts:' + orgId + ':' + userId}))`;
        const [authorized] = await tx.$queryRaw<{ id: string }[]>`
          SELECT m.id FROM assistant_routes r
          JOIN assistant_preferences p ON p."orgId" = r."orgId"
          JOIN org_members m ON m."orgId" = p."orgId" AND m."userId" = p."userId"
          JOIN assistant_settings s ON s."orgId" = r."orgId" AND s.enabled
          WHERE r.id = ${row.routeId} AND r."orgId" = ${orgId}
            AND r."chatId" = ${a.chatId} AND r."threadId" = ${a.threadId}
            AND ${authorizedTelegramRoute(row.telegramId)}
            AND (cardinality(s."allowedUsers") = 0 OR ${userId} = ANY(s."allowedUsers"))
            AND p."userId" = ${userId} AND p."consentAt" IS NOT NULL
            AND p."consentScope" = ${a.preference?.consentScope}
          FOR SHARE OF r, p, s`;
        if (!authorized) throw new ForbiddenException();
        const notify = !!message && !repeated;
        const result = await tx.assistantAlert.updateMany({
          where, data: {
            leaseId: null, leaseUntil: null, enabled: !!next, nextAt: next ?? row.nextAt,
            lastCheckedAt: now, lastMatch: hash, lastError: null, ...(notify && { lastSentAt: now }),
          },
        });
        if (!result.count || !notify) return null;
        const count = await tx.assistantAlertDelivery.count({
          where: { alert: { orgId, userId }, createdAt: { gte: periods().day }, state: { in: ['RESERVED', 'SENT'] } },
        });
        const reservation = await tx.assistantAlertDelivery.create({ data: {
          alertId: row.id, scheduledAt: row.nextAt, state: count >= 12 ? 'WEB_ONLY' : 'RESERVED',
        } });
        await tx.notification.create({ data: {
          orgId, userId, type: 'ASSISTANT_ALERT', title, message,
          metadata: { alertId: row.id, deliveryId: reservation.id, routeId: row.routeId, membershipId: authorized.id, role: writer.role },
        } });
        return reservation;
      });
      if (delivery?.state === 'RESERVED') await this.deliver(a, row, delivery.id, title + '\n' + message);
    } catch (err) {
      const denied = err instanceof ForbiddenException;
      await this.db.assistantAlert.updateMany({
        where, data: {
          leaseId: null, leaseUntil: denied ? null : new Date(+now + 900_000),
          enabled: !denied, lastError: denied ? 'ACCESS' : 'PROCESSING',
        },
      });
      if (!denied) this.logger.warn({ event: 'assistant_alert_failed', id: row.id });
    }
  }

  /** La notificación web ya está confirmada. No reenviar si Telegram pudo aceptar un mensaje antes de perder la conexión. */
  private async deliver(a: Access, row: AssistantAlert, id: string, message: string) {
    let state = 'WEB_ONLY';
    try {
      const current = await this.config.recheck(a);
      const live = await this.db.assistantAlert.findFirst({
        where: { id: row.id, version: row.version, telegramId: current.telegramId, routeId: row.routeId }, select: { id: true },
      });
      if (live) {
        await this.client.send(current.telegramId, message);
        state = 'SENT';
      }
    } catch {
      await this.db.assistantAlert.updateMany({ where: { id: row.id, version: row.version }, data: { lastError: 'PRIVATE' } });
    }
    await this.db.assistantAlertDelivery.updateMany({ where: { id }, data: { state } });
  }
}
