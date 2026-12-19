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

const events = new Map<string, string>([
  ['CLARIFY', 'Requiere aclaración'], ['PARTIAL', 'Respuesta parcial'], ['RESOLVED', 'Resuelta'],
  ['UNRESOLVED', 'Sin resolver'], ['REUSED', 'Consulta reutilizada'], ['FAILED', 'Error'],
  ['EXTRACTED', 'Datos extraídos'], ['CORRECTED', 'Corrección'], ['ACCEPTED', 'Aceptada'],
  ['DECLINED', 'Rechazada'], ['SLOW', 'Respuesta lenta'], ['LIMIT', 'Límite alcanzado'],
  ['INVALID', 'Respuesta inválida'], ['UNAVAILABLE', 'Servicio no disponible'],
  ['FALSE_POSITIVE', 'Falso positivo'], ['POSITIVE', 'Valoración positiva'], ['NEGATIVE', 'Valoración negativa'],
]);
const kinds = new Map<string, string>([
  ['query', 'Consulta'], ['simulation', 'Simulación'], ['inspection', 'Análisis'], ['feedback', 'Valoración'],
  ['alert', 'Alerta'], ['extract', 'Interpretación'], ['memory', 'Memoria'], ['market_spend', 'Gasto convertido'],
]);

export function assistantMetric(kind: string, event: string) {
  return { kind: kinds.get(kind) ?? kind, event: events.get(event) ?? event };
}

export interface CodexDrafts {
  prompt: string;
  skillDraft: string;
  toolDraft?: string;
}

export function proposalTexts({ prompt, skillDraft, toolDraft }: CodexDrafts) {
  return [
    { label: 'Especificación de herramienta de solo lectura', value: toolDraft },
    { label: 'Borrador de skill', value: skillDraft },
    { label: 'Instrucciones para Codex', value: prompt },
  ].filter((part): part is { label: string; value: string } =>
    typeof part.value === 'string' && !!part.value.trim());
}

export type TelegramLink = boolean | 'loading' | 'error';

function accessBarrier(data: AssistantSettingsData, userId: string, linked: TelegramLink) {
  const { config, models } = data;
  if (!data.ready) return {
    status: 'Servidor sin configurar', hint: 'Antes de usar el chat directo hay que configurar el asistente en el servidor.',
  };
  if (!config.enabled) return {
    status: 'Desactivado', hint: 'El asistente está desactivado para esta organización.',
  };
  if (config.allowedUsers.length && !config.allowedUsers.includes(userId)) return {
    status: 'Tu usuario no está autorizado', hint: 'El propietario debe autorizar tu usuario para usar el asistente.',
  };
  if (linked === false) return {
    status: 'Falta vincular Telegram', hint: 'Vincula tu cuenta en la sección «Vincular Telegram» de esta página.',
  };
  if (linked === 'error') return {
    status: 'No se pudo comprobar Telegram', hint: 'Pulsa Reintentar en Cuenta de Telegram para comprobar tu acceso.',
  };
  if (linked !== true) return {
    status: 'Comprobando Telegram', hint: 'Espera a que termine la comprobación de tu cuenta.',
  };
  const providersReady = (['speech', 'interpret'] as const).every((stage) =>
    models.some((model) => model.stage === stage && model.id === config.providers[stage]));
  if (!providersReady) return {
    status: 'Revisa los modelos', hint: 'La organización necesita modelos disponibles para transcripción e interpretación.',
  };
  if (!data.consentVersion) return {
    status: 'Actualiza los ajustes', hint: 'Actualiza los ajustes para revisar las condiciones de uso del asistente.',
  };
}

/** El consentimiento personal también es posible sin vincular ningún grupo. */
export function assistantAccess(data: AssistantSettingsData, userId: string, linked: TelegramLink) {
  const { personal } = data;
  const barrier = accessBarrier(data, userId, linked);
  const canConsent = !barrier;
  const direct = personal.direct === true;
  const consented = canConsent && personal.consent === true;
  const active = consented && (direct || data.routes.length > 0);
  const status = barrier?.status ?? (!consented ? 'Falta tu consentimiento' :
    !active ? 'Activa el chat directo o conecta un grupo o tema' : 'Activo para ti');
  const directHint = barrier?.hint ?? (consented ? null : 'Revisa los datos y guarda tu consentimiento para usar el chat directo.');
  return { canConsent, consented, direct, canToggleDirect: direct || consented, active, status, directHint };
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
