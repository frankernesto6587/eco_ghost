import axios from 'axios';
import type { AxiosError, InternalAxiosRequestConfig } from 'axios';
import type { AuthTokens } from '@ecoghost/shared';
import { useAuthStore } from '@/store/auth.store';

const API_BASE = import.meta.env.VITE_API_URL
  ? `${import.meta.env.VITE_API_URL}/api/v1`
  : '/api/v1';

export const api = axios.create({
  baseURL: API_BASE,
  headers: { 'Content-Type': 'application/json' },
});

type ScopedRequest = InternalAxiosRequestConfig & { _ecoScope?: number; _retry?: boolean };
let scope = 0;

// Un cambio A → B → A también invalida las peticiones antiguas. Renovar tokens no cambia el ámbito.
useAuthStore.subscribe((next, prev) => {
  if (next.user?.id !== prev.user?.id || next.currentOrg?.id !== prev.currentOrg?.id ||
      next.currentOrg?.role !== prev.currentOrg?.role || !!next.tokens !== !!prev.tokens) scope++;
});

function assertCurrent(request: ScopedRequest) {
  if (request.signal?.aborted || (request._ecoScope !== undefined && request._ecoScope !== scope)) {
    throw new axios.CanceledError('La sesión, los permisos o la organización cambiaron.');
  }
}

// Una consulta de React Query puede arrancar tras invalidar la caché de una vista desmontada.
export function assertRecipient(orgId: string, userId: string) {
  const { currentOrg, user } = useAuthStore.getState();
  if (currentOrg?.id !== orgId || user?.id !== userId) {
    throw new axios.CanceledError('La vista pertenece a otra cuenta.');
  }
}

api.interceptors.request.use((config: ScopedRequest) => {
  assertCurrent(config);
  config._ecoScope = scope;
  const { tokens, currentOrg } = useAuthStore.getState();
  if (tokens?.accessToken) config.headers.Authorization = `Bearer ${tokens.accessToken}`;
  if (currentOrg?.id) config.headers['X-Organization-Id'] = currentOrg.id;
  return config;
}, (error) => { throw error; }, { synchronous: true });

function endSession() {
  useAuthStore.getState().logout();
  window.location.href = '/login';
}

// Compartir la renovación solo entre peticiones de la misma sesión, aunque cambie la organización.
let refresh: { token: string; done: Promise<void> } | undefined;
async function renew(refreshToken: string) {
  try {
    const { data } = await axios.post(`${API_BASE}/auth/refresh`, { refreshToken });
    const current = useAuthStore.getState();
    if (current.tokens?.refreshToken !== refreshToken) throw new axios.CanceledError('Sesión sustituida.');
    const next: AuthTokens = data.data ?? data;
    current.setTokens(next);
  } catch (error) {
    if (useAuthStore.getState().tokens?.refreshToken === refreshToken) endSession();
    throw error;
  } finally {
    if (refresh?.token === refreshToken) refresh = undefined;
  }
}

api.interceptors.response.use(
  (response) => {
    assertCurrent(response.config);
    return response;
  },
  async (error: AxiosError) => {
    const request: ScopedRequest | undefined = error.config;
    if (!request) throw error;
    assertCurrent(request);
    if (error.response?.status !== 401 || request._retry) throw error;
    const { tokens } = useAuthStore.getState();
    if (!tokens?.refreshToken || request.url === '/auth/refresh') {
      endSession();
      throw error;
    }

    request._retry = true;
    // Una segunda respuesta 401 puede llegar después de haber rotado ya el token.
    if (request.headers.Authorization === `Bearer ${tokens.accessToken}`) {
      if (refresh?.token !== tokens.refreshToken) {
        refresh = { token: tokens.refreshToken, done: renew(tokens.refreshToken) };
      }
      await refresh.done;
    }
    assertCurrent(request);
    return api(request);
  },
);
