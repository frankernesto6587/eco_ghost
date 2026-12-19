import { ConflictException, ForbiddenException, HttpException, Injectable, NotFoundException } from '@nestjs/common';
import { AssistantAlert, Prisma } from '@prisma/client';
import { lockWriter } from '../../../common/approval-policy';
import { APP_TZ } from '../../../common/date-range.util';
import { PrismaService } from '../../../prisma/prisma.service';
import { Access, Configuration, valid } from '../configuration';
import { normalize } from '../operations';
import { alertTitles, loadAlert, nextOccurrence, parseAlert, storeAlert } from './definition';
import { AlertEvaluator } from './evaluate';

export type Change = 'pause' | 'resume' | 'remove';
const time = (date: Date) => date.toLocaleString('es', { dateStyle: 'short', timeStyle: 'short', timeZone: APP_TZ });
const code = (id: string) => id.slice(-8);
const format = (row: AssistantAlert) => {
  const d = loadAlert(row.definition);
  return {
    id: row.id, code: code(row.id), routeId: row.routeId, version: row.version,
    title: alertTitles[d.kind], text: d.source, enabled: row.enabled,
    next: row.enabled ? time(row.nextAt) : null, lastSent: row.lastSentAt ? time(row.lastSentAt) : null,
    warning: row.lastError === 'PRIVATE' ? 'Abre el chat privado con Eco para recibir mensajes.' :
      row.lastError ? 'Revisa la configuración y el consentimiento.' : undefined,
  };
};
const help = [
  'Usa /alerta seguido de una instrucción. Ejemplos',
  'Avísame cuando mis gastos de ocio superen 50000 MN',
  'Cada domingo envíame un resumen de mis gastos',
  'Recuérdame cobrarle a Carlos el viernes',
  '/alertas pausar CODIGO · /alertas reanudar CODIGO',
  '/alertas editar CODIGO nueva instrucción · /alertas eliminar CODIGO',
].join('\n');

@Injectable()
export class AlertsService {
  constructor(
    private readonly db: PrismaService, private readonly config: Configuration,
    private readonly evaluator: AlertEvaluator,
  ) {}

  async access(orgId: string, userId: string, routeId: string) {
    const route = await this.db.assistantRoute.findFirst({
      where: { id: routeId, orgId }, select: { chatId: true, threadId: true },
    });
    const user = await this.db.user.findUnique({ where: { id: userId }, select: { telegramId: true } });
    if (!route || !user?.telegramId) throw new ForbiddenException('Vincula Telegram y selecciona un tema autorizado.');
    const a = await this.config.access({ ...route, telegramId: user.telegramId });
    if (!a?.consent || a.orgId !== orgId || a.userId !== userId) throw new ForbiddenException('Actualiza el consentimiento en Ajustes.');
    return a;
  }

  async list(orgId: string, userId: string, routeId?: string) {
    const rows = await this.db.assistantAlert.findMany({
      where: { orgId, userId, routeId }, orderBy: { createdAt: 'asc' },
    });
    const allowed = new Map<string, bigint>();
    for (const route of new Set(rows.map((r) => r.routeId))) {
      const access = await this.access(orgId, userId, route);
      allowed.set(route, access.telegramId);
    }
    return { zone: APP_TZ, alerts: rows.filter((r) => r.telegramId === allowed.get(r.routeId)).map(format) };
  }

  async save(a: Access, routeId: string, text: string, previous?: { id: string; version: number }) {
    const { orgId, userId, telegramId } = a;
    const route = await this.db.assistantRoute.findFirst({ where: { id: routeId, orgId, chatId: a.chatId, threadId: a.threadId } });
    if (!route) throw new ForbiddenException();
    const input = await this.evaluator.resolve(await this.config.recheck(a), parseAlert(text.trim()));
    const nextAt = nextOccurrence(input.schedule, new Date(), true);
    valid(nextAt, 'Indica una fecha y hora futuras.');
    const data = {
      ...storeAlert(input), routeId, enabled: true, nextAt, lastMatch: null,
      lastError: null, lastCheckedAt: null, leaseId: null, leaseUntil: null,
    };
    await this.config.recheck(a);
    try {
      const row = await this.db.$transaction(async (tx) => {
        await lockWriter(tx, orgId, userId, telegramId);
        const scope = { orgId, userId, telegramId };
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'alerts:' + orgId + ':' + userId}))`;
        if (!previous) valid(await tx.assistantAlert.count({ where: scope }) < 20, 'Puedes mantener hasta 20 alertas.');
        const saved = previous
          ? await tx.assistantAlert.update({
              where: { ...scope, id: previous.id, version: previous.version }, data: { ...data, version: { increment: 1 } },
            })
          : await tx.assistantAlert.create({ data: { ...scope, ...data } });
        await tx.auditLog.create({ data: {
          orgId, userId, entity: 'AssistantAlert', entityId: saved.id,
          action: previous ? 'ALERT_EDIT' : 'ALERT_CREATE', metadata: { kind: input.kind, version: saved.version },
        } });
        return saved;
      });
      return format(row);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('Ya existe una alerta equivalente. Usa /alertas para consultarla.');
      }
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
        throw new ConflictException('La alerta cambió. Actualiza la lista.');
      }
      throw error;
    }
  }

  async change(orgId: string, userId: string, id: string, version: number, action: Change) {
    const where = { id, orgId, userId, version };
    const row = await this.db.assistantAlert.findFirst({ where });
    if (!row) throw new NotFoundException('Alerta no disponible. Actualiza la lista.');
    let nextAt: Date | undefined;
    if (action === 'resume') {
      const a = await this.access(orgId, userId, row.routeId);
      if (a.telegramId !== row.telegramId) throw new ForbiddenException();
      nextAt = nextOccurrence(loadAlert(row.definition).schedule, new Date(), true) ?? undefined;
      valid(nextAt, 'El recordatorio caducó. Edita la fecha antes de reanudarlo.');
    }
    await this.db.$transaction(async (tx) => {
      await lockWriter(tx, orgId, userId);
      const result = action === 'remove'
        ? await tx.assistantAlert.deleteMany({ where })
        : await tx.assistantAlert.updateMany({ where, data: {
          enabled: action === 'resume', nextAt, leaseId: null, leaseUntil: null,
          version: { increment: 1 }, lastError: null,
        } });
      if (!result.count) throw new ConflictException('La alerta cambió. Actualiza la lista.');
      await tx.auditLog.create({ data: { orgId, userId, entity: 'AssistantAlert', entityId: id, action: 'ALERT_' + action.toUpperCase() } });
    });
    return { saved: true };
  }

  async handle(a: Access, text: string): Promise<string | null> {
    const raw = text.trim().replace(/^\/(alertas?|informe|recordatorio)@\w+/i, '/$1')
      .replace(/^\/recordatorio\s+/i, '/alerta recuérdame ')
      .replace(/^\/informe\s+/i, '/alerta ')
      .replace(/^(?:pausa|desactiva) (?:la )?alerta /i, '/alertas pausar ')
      .replace(/^(?:activa|reanuda) (?:la )?alerta /i, '/alertas reanudar ')
      .replace(/^(?:elimina|cancela) (?:la )?alerta /i, '/alertas eliminar ')
      .replace(/^edita (?:la )?alerta /i, '/alertas editar ')
      .replace(/^programa (?:una )?alerta /i, '/alerta ');
    const input = normalize(raw);
    if (!/^(?:\/alertas?\b|avisame\b|alertame\b|recuerdame\b|cada\b|programa (?:un |una )?(?:alerta|informe|resumen)\b|(?:mis |ver )?alertas$)/.test(input)) return null;
    const current = await this.config.recheck(a);
    const { orgId, userId, chatId, threadId } = current;
    const route = await this.db.assistantRoute.findUnique({ where: { chatId_threadId: { chatId, threadId } } });
    if (!route || route.orgId !== orgId) throw new ForbiddenException();
    try {
      if (/^(?:\/?alertas?|mis alertas|ver alertas)$/.test(input)) {
        const { alerts } = await this.list(orgId, userId, route.id);
        const lines = alerts.map((r) => `${r.code} · ${r.enabled ? r.next : 'En pausa'}\n${r.text.slice(0, 110)}`);
        return [`Alertas privadas · ${APP_TZ}`, ...lines, help].join('\n\n');
      }
      const command = /^\/alertas?\s+(pausar|reanudar|editar|eliminar)\s+([a-z0-9]{8})(?:\s+(.+))?$/i.exec(raw);
      if (command) {
        const action = command[1].toLowerCase();
        const matches = await this.db.assistantAlert.findMany({
          where: { orgId, userId, telegramId: current.telegramId, routeId: route.id, id: { endsWith: command[2].toLowerCase() } },
        });
        valid(matches.length === 1, 'No encuentro esa alerta. Consulta /alertas.');
        const target = matches[0];
        if (action === 'editar') {
          valid(command[3], 'Añade la nueva instrucción tras el código.');
          const updated = await this.save(current, route.id, command[3], target);
          return `Alerta actualizada · ${updated.code}\nPróxima revisión · ${updated.next} (${APP_TZ})`;
        }
        valid(!command[3], 'Usa solo el código de la alerta.');
        const task = action === 'eliminar' ? 'remove' : action === 'pausar' ? 'pause' : 'resume';
        await this.change(orgId, userId, target.id, target.version, task);
        return task === 'remove' ? 'Alerta eliminada.' : task === 'pause' ? 'Alerta pausada.' : 'Alerta reanudada.';
      }
      if (/^\/alertas\b|^\/alerta (?:pausar|reanudar|eliminar|editar)\b/.test(input)) return help;
      const saved = await this.save(current, route.id, raw.replace(/^\/alerta\s+/i, ''));
      return `${saved.title} · ${saved.code}\n${saved.text}\nPróxima revisión · ${saved.next} (${APP_TZ})\nAvisos privados en Telegram y Eco. Gestiona con /alertas.`;
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() < 500 && !(error instanceof ForbiddenException)) return error.message;
      throw error;
    }
  }
}
