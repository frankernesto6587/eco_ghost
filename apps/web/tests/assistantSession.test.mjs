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
const { api, assertRecipient } = await vite.ssrLoadModule('/src/services/api.ts');
const { useAuthStore: store } = await vite.ssrLoadModule('/src/store/auth.store.ts');
const { assistantService } = await vite.ssrLoadModule('/src/services/assistant.service.ts');
const { approvalsService } = await vite.ssrLoadModule('/src/services/approvals.service.ts');
const original = axios.defaults.adapter;
const previousStorage = globalThis.localStorage;
const org = { id: 'uno', role: 'OWNER' };
const anotherOrg = { id: 'dos', role: 'OWNER' };
const initial = { accessToken: 'original', refreshToken: 'primera' };
const rotated = { accessToken: 'rotado', refreshToken: 'segunda' };
const ok = (config, data = {}) => ({ config, status: 200, headers: {}, statusText: 'OK', data });
const expired = (config) => Promise.reject(new axios.AxiosError('expirado', '401', config, null, { status: 401 }));
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
};
beforeEach(() => {
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  store.setState({ currentOrg: org, user: { id: 'persona' }, tokens: initial });
  axios.defaults.adapter = async () => {
    throw new Error('No se esperaba una renovación');
  };
});
after(async () => {
  axios.defaults.adapter = original;
  if (previousStorage) globalThis.localStorage = previousStorage;
  else delete globalThis.localStorage;
  await vite.close();
});

test('cambiar de organización en plena renovación cancela el guardado y nunca lo reenvía a la nueva', async () => {
  const started = deferred(),
    finish = deferred();
  const requests = [];
  axios.defaults.adapter = async (config) => {
    started.resolve();
    await finish.promise;
    return ok(config, rotated);
  };
  api.defaults.adapter = async (config) => {
    requests.push([config.method, config.headers['X-Organization-Id']]);
    return expired(config);
  };
  const save = assistantService.configure({ enabled: false });
  await started.promise;
  store.getState().setCurrentOrg(anotherOrg);
  finish.resolve();
  await assert.rejects(save, axios.isCancel);
  assert.deepEqual(requests, [['patch', 'uno']]);
  assert.equal(store.getState().currentOrg.id, 'dos');
  assert.equal(store.getState().tokens.accessToken, 'rotado');
  assert.throws(() => assertRecipient('uno', 'persona'), axios.isCancel);
});

test('una lectura en vuelo no se muestra al cambiar de rol ni tras salir y volver a la misma organización', async () => {
  for (const change of [{ ...org, role: 'ACCOUNTANT' }, anotherOrg]) {
    const pending = deferred();
    api.defaults.adapter = async (config) => {
      await pending.promise;
      return ok(config, { admin: true });
    };
    const request = assistantService.settings();
    store.getState().setCurrentOrg(change);
    store.getState().setCurrentOrg(org);
    pending.resolve();
    await assert.rejects(request, axios.isCancel);
  }
});

test('una propuesta de PDF nunca se entrega a la sesión de otro revisor', async () => {
  for (const change of [{ user: { id: 'otra' } }, { currentOrg: anotherOrg }, { currentOrg: { ...org, role: 'ADMIN' } }]) {
    const pending = deferred();
    api.defaults.adapter = async (config) => {
      await pending.promise;
      return ok(config, [{ entryId: 'privado' }]);
    };
    const request = approvalsService.documentProposals(new AbortController().signal);
    store.setState(change);
    store.setState({ currentOrg: org, user: { id: 'persona' } });
    pending.resolve();
    await assert.rejects(request, axios.isCancel);
  }
});

test('la corrección de un aprobado no se reintenta si cambian el usuario, rol u organización al renovar sesión', async () => {
  const ref = { id: 'x', version: 2 };
  for (const [change, send] of [
    [{ user: { id: 'otra' } }, () => approvalsService.proposeCorrection(ref, { amount: 850 })],
    [{ currentOrg: anotherOrg }, () => approvalsService.approveCorrection(ref)],
    [{ currentOrg: { ...org, role: 'ACCOUNTANT' } }, () => approvalsService.rejectCorrection(ref, 'Revisar fecha')],
    [{ currentOrg: anotherOrg }, () => approvalsService.withdrawCorrection(ref)],
  ]) {
    store.setState({ currentOrg: org, user: { id: 'persona' }, tokens: initial });
    const started = deferred();
    const finish = deferred();
    const requests = [];
    axios.defaults.adapter = async (config) => {
      started.resolve();
      await finish.promise;
      return ok(config, rotated);
    };
    api.defaults.adapter = async (config) => {
      requests.push(config.headers['X-Organization-Id']);
      return expired(config);
    };
    const request = send();
    await started.promise;
    store.setState(change);
    store.setState({ currentOrg: org, user: { id: 'persona' } });
    finish.resolve();
    await assert.rejects(request, axios.isCancel);
    assert.deepEqual(requests, ['uno']);
  }
});

test('una sesión sustituida no recibe tokens de la sesión anterior', async () => {
  const started = deferred(),
    finish = deferred();
  api.defaults.adapter = expired;
  axios.defaults.adapter = async (config) => {
    started.resolve();
    await finish.promise;
    return ok(config, rotated);
  };
  const req = assistantService.settings();
  await started.promise;
  const other = { accessToken: 'de-otra-persona', refreshToken: 'tercera' };
  store.setState({ user: { id: 'otra' }, tokens: other });
  finish.resolve();
  await assert.rejects(req, axios.isCancel);
  assert.deepEqual(store.getState().tokens, other);
});

test('dos solicitudes válidas comparten renovación y conservan sus destinos y métodos', async () => {
  let renewals = 0;
  const retries = [];
  axios.defaults.adapter = async (config) => {
    renewals++;
    return ok(config, { data: rotated });
  };
  api.defaults.adapter = async (config) => {
    if (config.headers.Authorization === 'Bearer original') return expired(config);
    retries.push([config.url, config.method, config.headers['X-Organization-Id'], config.headers.Authorization]);
    return ok(config);
  };
  await Promise.all([assistantService.settings(), assistantService.preferences({ consent: false })]);
  assert.equal(renewals, 1);
  assert.deepEqual(retries.sort(), [
    ['/assistant/preferences', 'patch', 'uno', 'Bearer rotado'],
    ['/assistant/settings', 'get', 'uno', 'Bearer rotado'],
  ]);
});
