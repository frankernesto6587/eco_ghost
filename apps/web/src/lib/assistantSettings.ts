import { calculate, type NumberDraft } from './calculation';
import type { AssistantConfig, AssistantPreferences, AssistantRoute, AssistantSettingsData } from '@/services/assistant.service';

export function routeName(route: AssistantRoute) {
  return `Grupo ${route.chatId} · ${route.threadId === 0 ? 'General' : 'Tema ' + route.threadId}`;
}

export function routeMode(route: Pick<AssistantRoute, 'dedicated'>) {
  return route.dedicated === true ? {
    label: 'Modo dedicado',
    description: 'El asistente procesa todos los textos y audios que recibe de usuarios autorizados con consentimiento vigente, incluso sin mención.',
    action: 'Volver al modo normal',
  } : {
    label: 'Modo normal',
    description: 'El asistente solo interviene cuando lo mencionas, escribes /ia o respondes al bot.',
    action: 'Activar modo dedicado',
  };
}

export function canManageRoutes(role: string, admin: boolean) {
  return role === 'OWNER' && admin === true;
}

/** El consentimiento personal también es posible sin vincular ningún grupo. */
export function assistantAccess(data: AssistantSettingsData, userId: string, linked: boolean) {
  const { config, personal, models } = data;
  const allowed = !config.allowedUsers.length || config.allowedUsers.includes(userId);
  const providersReady = (['speech', 'interpret'] as const).every((stage) =>
    models.some((model) => model.stage === stage && model.id === config.providers[stage]));
  const canConsent = data.ready && config.enabled && allowed && linked && providersReady && !!data.consentVersion;
  const direct = personal.direct === true;
  const consented = canConsent && personal.consent === true;
  const active = consented && (direct || data.routes.length > 0);
  const status = !data.ready ? 'Servidor sin configurar' : !config.enabled ? 'Desactivado' :
    !allowed ? 'Tu usuario no está autorizado' : !linked ? 'Falta vincular Telegram' :
      !canConsent ? 'Revisa los modelos' : !consented ? 'Falta tu consentimiento' :
        !active ? 'Activa el chat directo o conecta un grupo o tema' : 'Activo para ti';
  return { canConsent, consented, direct, canToggleDirect: direct || consented, active, status };
}

export function alertDestinations({ routes, personal }: Pick<AssistantSettingsData, 'routes' | 'personal'>) {
  const options = routes.map((route) => ({ value: route.id, label: routeName(route) }));
  if (personal.direct === true && personal.directRouteId) {
    options.push({ value: personal.directRouteId, label: 'Chat directo' });
  }
  return options;
}

export const assistantLimits = {
  budget: { precision: 6, min: 0, max: 1000 },
  dailyLimit: { precision: 6, min: 1, max: 10_000 },
  expiryHours: { precision: 6, min: 1, max: 720 },
  retentionHours: { precision: 6, min: 0, max: 720 },
} as const;

export type AssistantLimit = keyof typeof assistantLimits;
export type ConfigDraft = Pick<AssistantConfig, 'providers' | 'enabled' | 'allowedUsers'> & Record<AssistantLimit, NumberDraft>;
export type PreferencesDraft = Omit<AssistantPreferences, 'aliases'> & { aliases: { alias: string; target: string }[] };

export function assistantNumber(field: AssistantLimit, raw: NumberDraft) {
  const result = calculate(raw, assistantLimits[field]);
  if (result.status !== 'valid') throw new Error(result.error);
  if (field === 'budget') return result.scaled;
  if (!Number.isInteger(result.value)) throw new Error('Usa un número entero.');
  return result.value;
}

export function assistantConfig(values: ConfigDraft): AssistantConfig {
  const { providers, enabled, allowedUsers } = values;
  return {
    enabled, allowedUsers,
    providers: {
      speech: providers.speech ?? '', interpret: providers.interpret ?? '',
      speechFallback: providers.speechFallback ?? '', interpretFallback: providers.interpretFallback ?? '',
    },
    monthlyLimitMicros: assistantNumber('budget', values.budget),
    dailyLimit: assistantNumber('dailyLimit', values.dailyLimit),
    expiryHours: assistantNumber('expiryHours', values.expiryHours),
    retentionHours: assistantNumber('retentionHours', values.retentionHours),
  };
}

export function aliasesRecord(rows: PreferencesDraft['aliases']) {
  if (rows.length > 100) throw new Error('Puedes guardar hasta 100 alias.');
  const entries = rows.map((row) => [row?.alias?.trim(), row?.target?.trim()] as const);
  const used = new Set<string>();
  for (const [alias, target] of entries) {
    if (!alias || !target) throw new Error('Completa el alias y el nombre de referencia.');
    if (alias.length > 80 || target.length > 100) throw new Error('El alias admite 80 caracteres y el nombre hasta 100.');
    const normalized = alias.normalize('NFC').toLowerCase();
    if (used.has(normalized)) throw new Error('Cada alias debe ser único.');
    if (normalized === 'prototype' || Object.hasOwn(Object.prototype, normalized) ||
      Object.hasOwn(Object.prototype, alias) || /[\x00-\x1f]/.test(alias + target)) throw new Error('Elige otro alias.');
    used.add(normalized);
  }
  return Object.fromEntries(entries);
}
