import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const vite = await createServer({
  configFile: false,
  resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
  server: { middlewareMode: true, watch: null, ws: false, hmr: false },
  optimizeDeps: { noDiscovery: true },
});
after(() => vite.close());

const {
  alertDestinations, aliasesRecord, assistantAccess, assistantConfig, assistantNumber, canManageRoutes, routeMode, routeName,
  assistantMetric, proposalTexts,
} = await vite.ssrLoadModule('/src/lib/assistantSettings.ts');
const { assistantService } = await vite.ssrLoadModule('/src/services/assistant.service.ts');
const { api } = await vite.ssrLoadModule('/src/services/api.ts');

const draft = {
  enabled: true, providers: { speech: 'voz', interpret: 'texto' },
  budget: '1 + 0,125', dailyLimit: '25 * 4', expiryHours: 24, retentionHours: 0, allowedUsers: ['u1'],
};

const general = { id: 'general', chatId: '-10020', threadId: 0 };
const topic = { id: 'tema', chatId: '-10020', threadId: 9, dedicated: true };
const settings = {
  ready: true, consentVersion: 'v1', config: assistantConfig(draft), routes: [],
  personal: { consent: false, compact: false, aliases: {} },
  models: [{ id: 'voz', stage: 'speech' }, { id: 'texto', stage: 'interpret' }],
};

test('las métricas distinguen dudas, respuestas parciales, resultados y reutilización de consultas', () => {
  for (const [event, label] of [
    ['CLARIFY', 'Requiere aclaración'], ['PARTIAL', 'Respuesta parcial'], ['RESOLVED', 'Resuelta'],
    ['UNRESOLVED', 'Sin resolver'], ['REUSED', 'Consulta reutilizada'],
  ]) {
    assert.deepEqual(assistantMetric('query', event), { kind: 'Consulta', event: label });
  }
  assert.deepEqual(assistantMetric('memory', 'REUSED'), { kind: 'Memoria', event: 'Consulta reutilizada' });
  assert.deepEqual(assistantMetric('market_spend', 'PARTIAL'), { kind: 'Gasto convertido', event: 'Respuesta parcial' });
  assert.deepEqual(assistantMetric('nuevo', 'OTRO'), { kind: 'nuevo', event: 'OTRO' });
});

test('preparar borradores conserva el texto y admite propuestas previas sin especificación de herramienta', () => {
  const proposal = { prompt: 'Preparar una revisión', skillDraft: '# Prueba\nVerificar límites' };
  const prior = [
    { label: 'Borrador de skill', value: proposal.skillDraft },
    { label: 'Instrucciones para Codex', value: proposal.prompt },
  ];
  assert.deepEqual(proposalTexts(proposal), prior);
  assert.deepEqual(proposalTexts({ ...proposal, toolDraft: '  ' }), prior);
  const toolDraft = 'Consulta de saldos\nSolo lectura\nEntrada <período>';
  assert.deepEqual(proposalTexts({ ...proposal, toolDraft }), [
    { label: 'Especificación de herramienta de solo lectura', value: toolDraft }, ...prior,
  ]);
});

test('solo el propietario con autorización actual puede cambiar el modo de un grupo o tema', () => {
  assert.ok(canManageRoutes('OWNER', true));
  assert.ok(!canManageRoutes('OWNER', false));
  for (const role of ['ADMIN', 'ACCOUNTANT', 'VIEWER']) assert.ok(!canManageRoutes(role, true));
  assert.equal(routeName(general), 'Grupo -10020 · General');
  assert.equal(routeName(topic), 'Grupo -10020 · Tema 9');
  for (const route of [general, { ...topic, dedicated: false }, { ...topic, dedicated: 'false' }]) {
    assert.equal(routeMode(route).label, 'Modo normal');
    assert.match(routeMode(route).description, /mencionas.*\/ia.*respondes/);
  }
  assert.equal(routeMode({ ...general, dedicated: true }).label, 'Modo dedicado');
  assert.match(routeMode(topic).description, /todos los textos y audios.*consentimiento vigente/);
});

test('se puede consentir sin grupos y solo activar el chat tras guardar el consentimiento', () => {
  const before = assistantAccess(settings, 'u1', true);
  assert.ok(before.canConsent);
  assert.ok(!before.canToggleDirect);
  assert.equal(before.status, 'Falta tu consentimiento');
  const granted = { ...settings, personal: { ...settings.personal, consent: true } };
  const waiting = assistantAccess(granted, 'u1', true);
  assert.equal(waiting.status, 'Activa el chat directo o conecta un grupo o tema');
  assert.ok(waiting.canToggleDirect && !waiting.active);
  const direct = { ...granted, personal: { ...granted.personal, direct: true, directRouteId: 'privado' } };
  assert.equal(assistantAccess(direct, 'u1', true).status, 'Activo para ti');
  assert.ok(assistantAccess({ ...granted, routes: [general] }, 'u1', true).active);
  assert.ok(!assistantAccess(granted, 'u1', false).canToggleDirect);
  assert.ok(!assistantAccess(granted, 'u2', true).canToggleDirect);
  assert.ok(!assistantAccess({ ...granted, models: settings.models.slice(0, 1) }, 'u1', true).canToggleDirect);
  assert.ok(!assistantAccess({ ...granted, ready: false }, 'u1', true).canToggleDirect);
  const paused = assistantAccess({ ...direct, personal: { ...direct.personal, consent: false } }, 'u1', false);
  assert.ok(paused.direct && !paused.active && paused.canToggleDirect);
});

test('solo una respuesta booleana de Telegram confirma el estado del vínculo', async () => {
  const original = api.defaults.adapter;
  const signal = new AbortController().signal;
  try {
    for (const data of [{ linked: true }, { linked: false }, null, {}, { linked: 'false' }, { linked: 1 }]) {
      api.defaults.adapter = async (config) => {
        assert.equal(config.url, '/users/telegram-link');
        assert.equal(config.method, 'get');
        assert.equal(config.signal, signal);
        return { data, status: 200, headers: {}, statusText: 'OK', config };
      };
      if (typeof data?.linked === 'boolean') {
        assert.equal(await assistantService.telegramLink(signal), data.linked);
      } else {
        await assert.rejects(assistantService.telegramLink(signal), /Estado de Telegram no disponible/);
      }
    }
    api.defaults.adapter = async () => { throw new Error('Error temporal'); };
    await assert.rejects(assistantService.telegramLink(signal), /Error temporal/);
  } finally {
    api.defaults.adapter = original;
  }
});

test('la carga y los errores del vínculo impiden activar el chat sin pedir una nueva vinculación', () => {
  const granted = { ...settings, personal: { ...settings.personal, consent: true } };
  for (const [link, status] of [['loading', 'Comprobando Telegram'], ['error', 'No se pudo comprobar Telegram']]) {
    const access = assistantAccess(granted, 'u1', link);
    assert.equal(access.status, status);
    assert.equal(access.canConsent, false);
    assert.equal(access.canToggleDirect, false);
    assert.doesNotMatch(access.directHint, /vincula/i);
    const paused = assistantAccess({ ...granted, personal: { ...granted.personal, direct: true } }, 'u1', link);
    assert.ok(!paused.active && paused.canToggleDirect);
  }
  const unlinked = assistantAccess(granted, 'u1', false);
  assert.equal(unlinked.status, 'Falta vincular Telegram');
  assert.match(unlinked.directHint, /Vincula tu cuenta/);
  const restored = assistantAccess(granted, 'u1', true);
  assert.equal(restored.directHint, null);
  assert.ok(restored.canToggleDirect);
});

test('una cuenta ya vinculada muestra el requisito pendiente de consentimiento, modelos, permisos o configuración', () => {
  for (const [change, status, hint] of [
    [{}, 'Falta tu consentimiento', /guarda tu consentimiento/],
    [{ models: [] }, 'Revisa los modelos', /transcripción e interpretación/],
    [{ ready: false }, 'Servidor sin configurar', /servidor/],
    [{ config: { ...settings.config, enabled: false } }, 'Desactivado', /desactivado/],
    [{ config: { ...settings.config, allowedUsers: ['u2'] } }, 'Tu usuario no está autorizado', /autorizar/],
    [{ consentVersion: '' }, 'Actualiza los ajustes', /Actualiza/],
  ]) {
    const access = assistantAccess({ ...settings, ...change }, 'u1', true);
    assert.equal(access.status, status);
    assert.match(access.directHint, hint);
    assert.doesNotMatch(access.directHint, /vincula/i);
    assert.equal(access.canToggleDirect, false);
  }
});

test('el selector de alertas distingue el chat directo sin mostrar el identificador privado', () => {
  const personal = { ...settings.personal, consent: true, direct: true, directRouteId: 'privado' };
  assert.deepEqual(alertDestinations({ routes: [general], personal }), [
    { value: 'general', label: 'Grupo -10020 · General' }, { value: 'privado', label: 'Chat directo' },
  ]);
  assert.deepEqual(alertDestinations({ routes: [], personal: { ...personal, direct: false } }), []);
  assert.deepEqual(alertDestinations({ routes: [], personal: { ...personal, directRouteId: null } }), []);
});

test('cambiar el modo y el chat directo envía solo los campos del contrato confirmado', async () => {
  const requests = [];
  const original = api.defaults.adapter;
  try {
    api.defaults.adapter = async (config) => {
      const body = JSON.parse(config.data);
      requests.push([config.method, config.url, body]);
      const data = config.url === '/assistant/direct' ? { enabled: body.enabled } : { dedicated: body.dedicated };
      return { data, status: 200, headers: {}, statusText: 'OK', config };
    };
    assert.deepEqual(await assistantService.setRouteMode('grupo/0', true), { dedicated: true });
    assert.deepEqual(await assistantService.setRouteMode('tema', false), { dedicated: false });
    assert.deepEqual(await assistantService.setDirect(true, 'v1'), { enabled: true });
    assert.deepEqual(await assistantService.setDirect(false, 'v2'), { enabled: false });
    assert.deepEqual(requests, [
      ['patch', '/assistant/routes/grupo%2F0', { dedicated: true }],
      ['patch', '/assistant/routes/tema', { dedicated: false }],
      ['patch', '/assistant/direct', { enabled: true, consentVersion: 'v1' }],
      ['patch', '/assistant/direct', { enabled: false, consentVersion: 'v2' }],
    ]);
  } finally {
    api.defaults.adapter = original;
  }
});

test('el presupuesto se calcula en millonésimas de USD y respeta los modelos gratuitos', () => {
  assert.equal(assistantNumber('budget', '0,000001'), 1);
  assert.equal(assistantNumber('budget', 0), 0);
  assert.equal(assistantNumber('budget', '1000'), 1_000_000_000);
  assert.throws(() => assistantNumber('budget', '1000,000001'));
  assert.deepEqual(assistantConfig(draft), {
    enabled: true, providers: { speech: 'voz', interpret: 'texto', speechFallback: '', interpretFallback: '' },
    monthlyLimitMicros: 1_125_000, dailyLimit: 100, expiryHours: 24, retentionHours: 0, allowedUsers: ['u1'],
  });
});

test('las horas y consultas requieren enteros dentro del límite', () => {
  for (const [key, value] of [['dailyLimit', 0], ['dailyLimit', 10001], ['dailyLimit', '1/2'],
    ['retentionHours', 721], ['expiryHours', 0], ['expiryHours', '1,5'], ['budget', '1/0']]) {
    assert.throws(() => assistantNumber(key, value));
  }
});

test('las preferencias distinguen alias repetidos, vacíos o reservados sin sobrescribirlos', () => {
  const a = { alias: ' gym  ', target: ' Gimnasio' };
  assert.deepEqual(aliasesRecord([a]), { gym: 'Gimnasio' });
  for (const alias of ['GYM', '', 'constructor', 'toString', '__proto__', 'prototype', 'a'.repeat(81)]) {
    assert.throws(() => aliasesRecord([a, { ...a, alias }]));
  }
  assert.throws(() => aliasesRecord([{ ...a, target: ' ' }]));
  assert.throws(() => aliasesRecord(Array.from({ length: 101 }, (_, i) => ({ ...a, alias: String(i) }))));
});

test('el permiso personal se vincula a los destinos revisados, separado de la configuración de organización', async () => {
  const requests = [];
  api.defaults.adapter = async (config) => {
    requests.push([config.method, config.url, config.data && JSON.parse(config.data)]);
    return { data: {}, status: 200, headers: {}, statusText: 'OK', config };
  };
  const config = assistantConfig(draft);
  const personal = { consent: true, compact: false, aliases: { gym: 'Gimnasio' }, consentVersion: 'v1' };
  await assistantService.settings();
  await assistantService.configure(config);
  await assistantService.preferences(personal);
  await assistantService.revoke('tema/6');
  assert.deepEqual(requests, [
    ['get', '/assistant/settings', undefined],
    ['patch', '/assistant/settings', config],
    ['patch', '/assistant/preferences', personal],
    ['delete', '/assistant/routes/tema%2F6', undefined],
  ]);
});
