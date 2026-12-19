import { api } from './api';

export type AssistantStage = 'speech' | 'interpret';

export interface AssistantConfig {
  enabled: boolean;
  providers: Record<AssistantStage | 'speechFallback' | 'interpretFallback', string>;
  monthlyLimitMicros: number;
  dailyLimit: number;
  expiryHours: number;
  retentionHours: number;
  allowedUsers: string[];
}

export interface AssistantPreferences {
  consent: boolean;
  compact: boolean;
  aliases: Record<string, string>;
}

export interface AssistantRoute {
  id: string;
  chatId: string;
  threadId: number;
  /** Las rutas anteriores a la incorporación del modo dedicado son normales. */
  dedicated?: boolean;
}

export interface AssistantSettingsData {
  admin: boolean;
  ready: boolean;
  consentVersion: string;
  models: { id: string; stage: AssistantStage; model: string; host: string }[];
  routes: AssistantRoute[];
  members: { id: string; name: string }[];
  config: AssistantConfig;
  personal: AssistantPreferences & { direct?: boolean; directRouteId?: string | null };
  usage: {
    monthMicros: number;
    today: number;
    recent: {
      stage: string;
      model: string;
      elapsedMs: number | null;
      costMicros: number;
      error: string | null;
      createdAt: string;
    }[];
  };
}

export const assistantService = {
  async telegramLink(signal: AbortSignal): Promise<boolean> {
    const { data } = await api.get<{ linked?: unknown }>('/users/telegram-link', { signal, timeout: 10_000 });
    if (typeof data?.linked !== 'boolean') throw new Error('Estado de Telegram no disponible');
    return data.linked;
  },
  async settings(signal?: AbortSignal) {
    const { data } = await api.get<AssistantSettingsData>('/assistant/settings', { signal });
    return data;
  },
  async configure(config: AssistantConfig) {
    await api.patch('/assistant/settings', config);
  },
  async preferences(personal: AssistantPreferences & { consentVersion: string }) {
    await api.patch('/assistant/preferences', personal);
  },
  async setRouteMode(id: string, dedicated: boolean) {
    const { data } = await api.patch<{ dedicated: boolean }>(`/assistant/routes/${encodeURIComponent(id)}`, { dedicated });
    return data;
  },
  async setDirect(enabled: boolean, consentVersion: string) {
    const { data } = await api.patch<{ enabled: boolean }>('/assistant/direct', { enabled, consentVersion });
    return data;
  },
  async revoke(id: string) {
    await api.delete(`/assistant/routes/${encodeURIComponent(id)}`);
  },
};
