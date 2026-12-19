import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import axios from 'axios';

const vite = await createServer({
  configFile: false,
  resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
  server: { middlewareMode: true, watch: null, ws: false, hmr: false },
  optimizeDeps: { noDiscovery: true },
});
const { api } = await vite.ssrLoadModule('/src/services/api.ts');
const { useAuthStore: auth } = await vite.ssrLoadModule('/src/store/auth.store.ts');
const {
  changeOpenAIKey, onOpenAIContextChange, openAIEndpoint, readOpenAIStatus, takeOpenAIKey,
} = await vite.ssrLoadModule('/src/services/assistantOpenAI.service.ts');
const { fetch: originalFetch, window: originalWindow } = globalThis;
const originalAdapter = axios.defaults.adapter;
const owner = { id: 'org', role: 'OWNER' };
const user = { id: 'u1' };
const tokens = { accessToken: 'local', refreshToken: 'local-refresh' };
const placeholder = 'sk-proj-' + 'X'.repeat(20);
const status = {
  configured: true, ready: true, active: true, version: 'v1', updatedAt: '2026-12-19T05:00:00.000Z',
};
const signal = () => new AbortController().signal;
const change = (key = placeholder, version = null, abortSignal = signal()) =>
  changeOpenAIKey(owner.id, user.id, version, key, abortSignal);
const read = () => readOpenAIStatus(owner.id, user.id, signal());
let fetchCalls, axiosCalls;

beforeEach(() => {
  auth.setState({ currentOrg: owner, user, tokens });
  globalThis.window = { location: { href: 'https://eco.example.test/settings' } };
  api.defaults.baseURL = '/api/v1';
  fetchCalls = axiosCalls = 0;
  api.defaults.adapter = axios.defaults.adapter = async () => {
    axiosCalls++;
    throw new Error('Solicitud de Axios inesperada');
  };
  globalThis.fetch = async () => {
    fetchCalls++;
    throw new Error('Solicitud inesperada');
  };
});
after(async () => {
  globalThis.fetch = originalFetch;
  if (originalWindow === undefined) delete globalThis.window;
  else globalThis.window = originalWindow;
  axios.defaults.adapter = originalAdapter;
  await vite.close();
});

test('solo permite HTTPS o bucle local tanto en la página como en la API', async () => {
  assert.equal(openAIEndpoint(), 'https://eco.example.test/api/v1/assistant/openai');
  for (const host of ['localhost', '127.0.0.1', '[::1]']) {
    globalThis.window.location.href = 'http://' + host + ':4123/settings';
    assert.equal(openAIEndpoint(), 'http://' + host + ':4123/api/v1/assistant/openai');
  }
  for (const [page, base] of [
    ['http://red.test', 'https://api.test/api/v1'],
    ['https://red.test', 'http://api.test/api/v1'],
    ['http://localhost.inseguro.test', '/api/v1'],
    ['https://red.test', 'http://localhost@destino.test/api/v1'],
    ['https://red.test', 'https://name@api.test/api/v1'],
  ]) {
    globalThis.window.location.href = page;
    api.defaults.baseURL = base;
    assert.equal(openAIEndpoint(), null);
    assert.equal(await change(), 'cancelled');
    await assert.rejects(read);
  }
  assert.equal(fetchCalls + axiosCalls, 0);
});

test('vacía el campo antes de enviar y admite solo claves de proyecto o cuenta de servicio completas', async () => {
  const service = 'sk-svcacct-' + 'A_2-'.repeat(125);
  for (const value of [placeholder, service]) {
    const input = { value };
    assert.equal(takeOpenAIKey(input), value);
    assert.equal(input.value, '');
  }
  for (const value of ['', placeholder.slice(1), placeholder.slice(0, -1), placeholder + ' ', service + '1', placeholder + '\n']) {
    const input = { value };
    assert.equal(takeOpenAIKey(input), undefined);
    assert.equal(input.value, '');
    assert.equal(await change(value), 'invalid');
  }
  assert.equal(await change(null, null), 'invalid');
  assert.equal(fetchCalls + axiosCalls, 0);
});

test('un cambio de organización, rol o usuario impide consultar o enviar una clave', async () => {
  for (const context of [
    { currentOrg: { ...owner, role: 'ADMIN' } }, { currentOrg: { ...owner, id: 'otro' } },
    { user: { id: 'otra' } }, { tokens: null },
  ]) {
    auth.setState({ currentOrg: owner, user, tokens, ...context });
    await assert.rejects(read);
    assert.equal(await change(), 'cancelled');
  }
  assert.equal(fetchCalls + axiosCalls, 0);
});

test('la entrada se descarta al girar el token o cambiar de organización incluso si se vuelve de inmediato', () => {
  const input = { value: placeholder };
  const unsubscribe = onOpenAIContextChange(() => { input.value = ''; });
  auth.setState({ tokens: { ...tokens, accessToken: 'actualizado' } });
  assert.equal(input.value, '');
  input.value = placeholder;
  auth.setState({ currentOrg: { ...owner, id: 'otra' } });
  auth.setState({ currentOrg: owner });
  assert.equal(input.value, '');
  unsubscribe();
  input.value = placeholder;
  auth.setState({ currentOrg: null });
  assert.equal(input.value, placeholder);
});

test('la lectura devuelve únicamente metadatos y nunca propaga credenciales ni errores del servidor', async () => {
  for (const response of [
    { ...status, key: placeholder }, { data: { ...status, key: placeholder } },
    { ready: false, configured: false, active: false, version: null, updatedAt: null },
  ]) {
    api.defaults.adapter = async (config) => ({
      config, status: 200, statusText: 'OK', headers: {}, data: response,
    });
    assert.deepEqual(await read(), response.configured === false ? response : status);
  }
  for (const value of [null, { ...status, version: null }, { ...status, version: placeholder }]) {
    api.defaults.adapter = async (config) => ({ config, status: 200, statusText: 'OK', headers: {}, data: value });
    await assert.rejects(read, /No se pudo consultar/);
  }
  api.defaults.adapter = async () => { throw new Error(placeholder); };
  await assert.rejects(read, (error) => error.message === 'No se pudo consultar el estado de OpenAI' &&
    !error.config && !error.cause && !JSON.stringify(error).includes(placeholder));
});

test('guardar, sustituir y quitar envía la versión revisada en un PATCH sin redirecciones, cookies ni caché', async () => {
  for (const [key, version] of [[placeholder, null], [placeholder, 'v1'], [null, 'v2']]) {
    globalThis.fetch = async (url, config) => {
      fetchCalls++;
      assert.equal(url, 'https://eco.example.test/api/v1/assistant/openai');
      assert.equal(config.method, 'PATCH');
      assert.equal(config.cache, 'no-store');
      assert.equal(config.redirect, 'error');
      assert.equal(config.credentials, 'omit');
      assert.equal(config.referrerPolicy, 'no-referrer');
      assert.equal(config.headers.Authorization, 'Bearer local');
      assert.equal(config.headers['X-Organization-Id'], owner.id);
      assert.deepEqual(JSON.parse(config.body), { key, version });
      return Response.json({ data: { ...status, active: !!key, configured: !!key } });
    };
    assert.equal(await change(key, version), 'saved');
  }
  assert.equal(fetchCalls, 3);
  assert.equal(axiosCalls, 0);
});

test('un 401, conflicto, error de red o respuesta inconsistente no reenvía el secreto ni lo incluye en el error', async () => {
  const cases = [
    [401, 'denied'], [403, 'denied'], [409, 'conflict'], [422, 'invalid'], [500, 'unknown'], [200, 'unknown'], [0, 'unknown'],
  ];
  for (const [code, expected] of cases) {
    globalThis.fetch = async () => {
      fetchCalls++;
      if (!code) throw new Error(placeholder);
      return Response.json({ key: placeholder }, { status: code });
    };
    assert.equal(await change(), expected);
  }
  assert.equal(fetchCalls, cases.length);
  assert.equal(axiosCalls, 0);
});

test('cambiar de organización y volver, renovar la sesión o cerrar el editor invalida un envío en curso', async () => {
  for (const context of [
    { currentOrg: { ...owner, id: 'otra' } }, { currentOrg: { ...owner, role: 'ADMIN' } },
    { tokens: { accessToken: 'rotado' } }, { user: null }, null,
  ]) {
    let request;
    globalThis.fetch = async (_, options) => {
      fetchCalls++;
      request = options.signal;
      return Response.json(status);
    };
    const controller = new AbortController();
    const pending = change(placeholder, 'v1', controller.signal);
    if (context) auth.setState(context);
    else controller.abort();
    auth.setState({ currentOrg: owner, user, tokens });
    assert.ok(request.aborted);
    assert.equal(await pending, 'unknown');
  }
  assert.equal(fetchCalls, 5);
  assert.equal(axiosCalls, 0);
});
