import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { AssistantPreference, AssistantSettings, Prisma, Role } from '@prisma/client';
import { createHash } from 'node:crypto';
import { APP_TZ } from '../../common/date-range.util';
import * as dayjs from 'dayjs';
import { PrismaService } from '../../prisma/prisma.service';
import { telegramDataKeyReady } from '../telegram/telegram-crypto';
import { groupRoutes } from '../telegram/telegram-routes';
import { credentialReady } from './openai-credentials';
import { openAIModels, reservedId, usesOpenAI } from './openai-models';

export type Stage = 'speech' | 'interpret';
export interface Model {
  id: string;
  stage: Stage;
  model: string;
  url: string;
  key?: string;
  // Solo para el catálogo interno. Nunca incluye el valor de la clave.
  credentialVersion?: string;
  // Tarifas por segundo y millón de tokens en millonésimas de USD.
  secondMicros?: number;
  inputMicros?: number;
  outputMicros?: number;
  minimumSeconds?: number;
  timeoutMs?: number;
  retries?: number;
  documentTokenLimit?: number;
  documents?: ('jpeg' | 'png' | 'pdf' | 'xlsx')[];
}
export type Selection = Record<Stage | 'speechFallback' | 'interpretFallback', string>;
export type Settings = Omit<AssistantSettings, 'updatedAt' | 'orgId' | 'providers'> & { providers: Selection };
export type Access = {
  userId: string;
  orgId: string;
  chatId: bigint;
  threadId: number;
  dedicated?: boolean;
  activatedAt?: Date;
  telegramId: bigint;
  role: Role;
  settings: AssistantSettings;
  preference: AssistantPreference | null;
  consent: boolean;
};
export function object(input: unknown): input is Record<string, unknown> {
  return !!input && typeof input === 'object' && !Array.isArray(input);
}
export function valid(condition: unknown, message = 'Configuración no válida'): asserts condition {
  if (!condition) throw new BadRequestException(message);
}
export function json(v: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(v));
}
export const scope = ({ orgId, userId, chatId, threadId }: Access) => ({ orgId, userId, chatId, threadId });
export const defaults: Settings = {
  enabled: false,
  providers: { speech: '', interpret: '', speechFallback: '', interpretFallback: '' },
  monthlyLimitMicros: 2_000_000,
  dailyLimit: 100,
  expiryHours: 48,
  retentionHours: 24,
  allowedUsers: [],
};
export function periods() {
  const now = dayjs().tz(APP_TZ);
  return { day: now.startOf('day').toDate(), month: now.startOf('month').toDate() };
}
export function aliases(value: unknown): Record<string, string> {
  valid(object(value) && Object.keys(value).length <= 100);
  const entries = Object.entries(value).map(([key, val]) => {
    valid(
      typeof val === 'string' &&
        val.trim().length > 0 &&
        val.length <= 100 &&
        key.trim() &&
        key.length <= 80 &&
        !/[\x00-\x1f]/.test(key + val) &&
        !Object.hasOwn(Object.prototype, key),
    );
    return [key.trim(), val.trim()];
  });
  return Object.fromEntries(entries);
}

// Sólo el operador del servidor puede definir URLs y nombres de secretos.
export function catalog(): Model[] {
  const entries: unknown = JSON.parse(process.env.ASSISTANT_MODELS ?? '[]');
  valid(Array.isArray(entries));
  const seen = new Set<string>();
  return entries
    .map((m: Model) => {
      valid(
        m &&
          /^[a-zA-Z0-9_.:/-]{1,70}$/.test(m.id) &&
          !seen.has(m.id) &&
          ['speech', 'interpret'].includes(m.stage) &&
          typeof m.model === 'string' &&
          !!m.model,
      );
      seen.add(m.id);
      valid(!reservedId(m.id) && !Object.hasOwn(m, 'credentialVersion'));
      const url = new URL(m.url);
      valid(url.hostname.toLowerCase().replace(/\.+$/, '') !== 'api.openai.com');
      valid(['https:', 'http:'].includes(url.protocol) && !url.password && !url.username && !url.search && !url.hash);
      if (url.protocol === 'http:') valid(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
      valid(
        !m.key ||
          (typeof m.key === 'string' &&
            m.key !== 'ASSISTANT_CREDENTIAL_KEY' &&
            /^ASSISTANT_[A-Z0-9_]+_KEY$/.test(m.key)),
      );
      if (m.documents)
        valid(
          m.stage === 'interpret' &&
            typeof m.documentTokenLimit === 'number' &&
            Number.isSafeInteger(m.documentTokenLimit) &&
            m.documentTokenLimit >= 1 &&
            m.documentTokenLimit <= 1000000 &&
            Array.isArray(m.documents) &&
            m.documents.every((d) => ['jpeg', 'png', 'pdf', 'xlsx'].includes(d)),
        );
      const rates = m.stage === 'speech' ? [m.secondMicros] : [m.inputMicros, m.outputMicros];
      valid(rates.every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1e9));
      valid(
        [m.timeoutMs ?? 1, m.retries ?? 0, m.minimumSeconds ?? 0].every(Number.isSafeInteger) &&
          (m.timeoutMs ?? 1) > 0 &&
          (m.timeoutMs ?? 1) <= 60000 &&
          (m.retries ?? 0) >= 0 &&
          (m.retries ?? 0) <= 2 &&
          (m.minimumSeconds ?? 0) >= 0 &&
          (m.minimumSeconds ?? 0) <= 600,
      );
      return m;
    })
    .filter((m) => !m.key || !!process.env[m.key]);
}

export async function organizationCatalog(db: Prisma.TransactionClient, orgId: string, providers?: unknown) {
  const models = catalog();
  if (!credentialReady() || (providers !== undefined && !usesOpenAI(providers))) return models;
  const credential = await db.assistantCredential.findUnique({ where: { orgId }, select: { version: true } });
  if (credential) models.push(...openAIModels(credential.version));
  return models;
}

export function ready() {
  return process.env.ASSISTANT_ENABLED === 'true' && telegramDataKeyReady() && !!process.env.TELEGRAM_BOT_TOKEN;
}
export function parseSettings(body: unknown, models = catalog()): Settings {
  valid(object(body) && typeof body.enabled === 'boolean' && object(body.providers));
  const providers = { ...defaults.providers };
  for (const k of Object.keys(providers) as (keyof Selection)[]) {
    const id = body.providers[k];
    valid(
      typeof id === 'string' &&
        ((!id && (!body.enabled || k.endsWith('Fallback'))) ||
          models.some((m) => m.id === id && k.startsWith(m.stage))),
      'Elige proveedores disponibles',
    );
    providers[k] = id;
  }
  const number = (n: unknown, min: number, max: number) => {
    valid(typeof n === 'number' && Number.isSafeInteger(n) && n >= min && n <= max);
    return n;
  };
  valid(Array.isArray(body.allowedUsers) && body.allowedUsers.every((v: unknown) => typeof v === 'string'));
  return {
    enabled: body.enabled,
    providers,
    monthlyLimitMicros: number(body.monthlyLimitMicros, 0, 1e9),
    dailyLimit: number(body.dailyLimit, 1, 10000),
    expiryHours: number(body.expiryHours, 1, 720),
    retentionHours: number(body.retentionHours, 0, 720),
    allowedUsers: [...new Set<string>(body.allowedUsers)],
  };
}

@Injectable()
export class Configuration {
  constructor(readonly db: PrismaService) {}
  async consentScope(orgId: string, settings: AssistantSettings, db: Prisma.TransactionClient = this.db) {
    const routes = await db.assistantRoute.findMany({
      where: groupRoutes(orgId),
      orderBy: { id: 'asc' },
      select: { id: true, dedicated: true },
    });
    const choices = Object.values(settings.providers as Selection);
    const models = (await organizationCatalog(db, orgId, settings.providers)).filter((m) => choices.includes(m.id));
    // La política incluye mensajes directos. Activar el chat propio no cambia el
    // consentimiento de los demás ni revela quiénes lo usan.
    return createHash('sha256')
      .update(JSON.stringify(['telegram-direct-v1', routes, models, settings.providers, settings.retentionHours]))
      .digest('hex');
  }
  async access(who: Pick<Access, 'chatId' | 'telegramId' | 'threadId'>): Promise<Access | null> {
    const { chatId, threadId, telegramId } = who;
    if (telegramId <= 0n || chatId === 0n || (chatId > 0n && (chatId !== telegramId || threadId !== 0))) return null;
    const route = await this.db.assistantRoute.findUnique({ where: { chatId_threadId: { chatId, threadId } } });
    if (!route || (chatId < 0n && route.privateUserId !== null)) return null;
    const { orgId } = route;
    const [settings, member] = await Promise.all([
      this.db.assistantSettings.findUnique({ where: { orgId } }),
      this.db.orgMember.findFirst({
        where: { orgId, user: { telegramId } },
        select: { role: true, userId: true, joinedAt: true },
      }),
    ]);
    if (
      !settings?.enabled ||
      !member ||
      (chatId > 0n && route.privateUserId !== member.userId) ||
      member.role === 'VIEWER' ||
      (settings.allowedUsers.length && !settings.allowedUsers.includes(member.userId))
    )
      return null;
    const { userId, role } = member;
    const preference = await this.db.assistantPreference.findUnique({ where: { orgId_userId: { orgId, userId } } });
    const consent =
      !!preference?.consentAt &&
      preference.consentAt >= member.joinedAt &&
      ready() &&
      preference.consentScope === (await this.consentScope(orgId, settings));
    return {
      chatId,
      threadId,
      telegramId,
      orgId,
      userId,
      role,
      settings,
      preference,
      consent,
      dedicated: route.dedicated,
      activatedAt: route.activatedAt,
    };
  }
  async recheck(access: Access) {
    const fresh = await this.access(access);
    if (
      !fresh?.consent ||
      fresh.userId !== access.userId ||
      (fresh.dedicated ?? false) !== (access.dedicated ?? false) ||
      (access.activatedAt && fresh.activatedAt?.getTime() !== access.activatedAt.getTime()) ||
      fresh.preference?.consentScope !== access.preference?.consentScope ||
      fresh.preference?.consentAt?.getTime() !== access.preference?.consentAt?.getTime() ||
      fresh.orgId !== access.orgId ||
      fresh.settings.updatedAt.getTime() !== access.settings.updatedAt.getTime() ||
      fresh.role !== access.role
    )
      throw new ForbiddenException();
    return fresh;
  }
}
