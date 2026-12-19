import { api } from './api';

export interface AssistantAlert {
  id: string;
  routeId: string;
  version: number;
  title: string;
  text: string;
  enabled: boolean;
  next: string | null;
  lastSent: string | null;
  warning?: string;
}
export type AlertAction =
  | { kind: 'save'; routeId: string; text: string; row?: AssistantAlert }
  | { kind: 'toggle' | 'remove'; row: AssistantAlert };

const url = '/assistant/alerts';
export const assistantAlerts = {
  async list(signal?: AbortSignal) {
    const { data } = await api.get<{ zone: string; alerts: AssistantAlert[] }>(url, { signal });
    return data;
  },
  async change(action: AlertAction) {
    const row = action.row;
    const path = row ? url + '/' + encodeURIComponent(row.id) : url;
    if (action.kind === 'save') {
      const body = { routeId: action.routeId, text: action.text.trim() };
      if (row) await api.patch(path, { ...body, version: row.version });
      else await api.post(path, body);
    } else if (action.kind === 'toggle') {
      await api.patch(path, { enabled: !action.row.enabled, version: action.row.version });
    } else {
      await api.delete(path, { data: { version: action.row.version } });
    }
  },
};
