import { useAuthStore } from '@/store/auth.store';
import { api } from './api';

const path = '/assistant/openai';
const keyFormat = /^sk-(?:proj|svcacct)-[A-Za-z0-9_-]{20,500}$/;

export type OpenAIStatus = {
  ready: boolean;
  configured: boolean;
  active: boolean;
  version: string | null;
  updatedAt: string | null;
};

const trusted = (url: URL) => url.protocol === 'https:' ||
  (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));

export function openAIEndpoint(): string | null {
  try {
    const page = new URL(window.location.href);
    const endpoint = new URL(api.getUri({ url: path }), page.origin);
    if (trusted(page) && trusted(endpoint) && !endpoint.username && !endpoint.password &&
      !endpoint.search && !endpoint.hash) return endpoint.href;
  } catch {
    // Si falta la URL segura del cliente o de la API, el editor permanece deshabilitado.
  }
  return null;
}

function ownerToken(orgId: string, userId: string) {
  const { currentOrg, user, tokens } = useAuthStore.getState();
  if (currentOrg?.id === orgId && currentOrg.role === 'OWNER' && user?.id === userId) return tokens?.accessToken;
}

/** Se notifica también si se vuelve a la organización inicial antes del siguiente render. */
export function onOpenAIContextChange(clear: () => void) {
  return useAuthStore.subscribe((next, prev) => {
    if (next.currentOrg?.id !== prev.currentOrg?.id || next.currentOrg?.role !== prev.currentOrg?.role ||
      next.user?.id !== prev.user?.id || next.tokens?.accessToken !== prev.tokens?.accessToken) clear();
  });
}

/** Solo este subconjunto de la lectura puede llegar a la caché. */
function statusOf(response: unknown): OpenAIStatus {
  const data = response && typeof response === 'object' && 'data' in response ? response.data : response;
  if (data && typeof data === 'object') {
    const { ready, configured, active, version, updatedAt } = data as Partial<OpenAIStatus>;
    if (typeof ready === 'boolean' && typeof configured === 'boolean' && typeof active === 'boolean' &&
      (version === null || (typeof version === 'string' && !!version && !version.startsWith('sk-'))) &&
      (!configured || version !== null) &&
      (updatedAt === null || (typeof updatedAt === 'string' && Number.isFinite(Date.parse(updatedAt))))) {
      return { ready, configured, active, version, updatedAt };
    }
  }
  throw new Error('Estado de OpenAI no disponible');
}

export async function readOpenAIStatus(orgId: string, userId: string, signal: AbortSignal) {
  if (!openAIEndpoint() || !ownerToken(orgId, userId)) throw new Error('Acceso no disponible');
  try {
    const { data } = await api.get<unknown>(path, { signal });
    return statusOf(data);
  } catch {
    throw new Error('No se pudo consultar el estado de OpenAI');
  }
}

export function takeOpenAIKey(input: Pick<HTMLInputElement, 'value'>) {
  const value = input.value;
  input.value = '';
  return keyFormat.test(value) ? value : undefined;
}

export type OpenAIResult = 'saved' | 'conflict' | 'invalid' | 'denied' | 'cancelled' | 'unknown';

/**
 * Un único envío. Axios puede guardar el cuerpo en un error y reenviarlo tras un 401.
 * Nunca se pasa esta operación como variable de una mutación de React Query.
 */
export async function changeOpenAIKey(
  orgId: string, userId: string, version: string | null, key: string | null, signal: AbortSignal,
): Promise<OpenAIResult> {
  const endpoint = openAIEndpoint();
  const token = ownerToken(orgId, userId);
  if (!endpoint || !token || signal.aborted) return 'cancelled';
  if (key === null ? !version : !keyFormat.test(key)) return 'invalid';
  const request = new AbortController();
  const stop = () => request.abort();
  const unsubscribe = onOpenAIContextChange(stop);
  signal.addEventListener('abort', stop, { once: true });
  const timeout = setTimeout(stop, 20_000);
  try {
    const configured = key !== null;
    const sending = fetch(endpoint, {
      method: 'PATCH', signal: request.signal, cache: 'no-store', redirect: 'error',
      credentials: 'omit', referrerPolicy: 'no-referrer',
      headers: {
        'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'X-Organization-Id': orgId,
      },
      body: JSON.stringify({ version, key }),
    });
    key = null;
    const result = await sending;
    if (request.signal.aborted) return 'unknown';
    if (result.status === 409) return 'conflict';
    if (result.status === 401 || result.status === 403) return 'denied';
    if (result.status === 400 || result.status === 422) return 'invalid';
    if (!result.ok) return 'unknown';
    const status = statusOf(await result.json());
    if (request.signal.aborted || status.configured !== configured) return 'unknown';
    return 'saved';
  } catch {
    // No exponer cuerpos, errores de red ni excepciones de JSON al estado de la aplicación.
    return 'unknown';
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', stop);
    unsubscribe();
  }
}
