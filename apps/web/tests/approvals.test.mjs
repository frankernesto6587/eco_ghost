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

const { approvalChanges, approvedDebts, canDecide, canRejectCorrection, correctionTarget, currentSelection, batchErrors,
  deniedApprovalAccess, documentProposal, requiresApprovalScreen, transactionChanges } =
  await vite.ssrLoadModule('/src/lib/approvals.ts');
const { approvalsService } = await vite.ssrLoadModule('/src/services/approvals.service.ts');
const { dashboardService } = await vite.ssrLoadModule('/src/services/dashboard.service.ts');
const { movementDay, movementTime, editedDate } = await vite.ssrLoadModule('/src/lib/movements.ts');
const { api } = await vite.ssrLoadModule('/src/services/api.ts');

const a = { id: 'a', version: 4, aiAssisted: true, status: 'PENDING', canApprove: true, description: 'Gym' };
const b = { ...a, id: 'b', version: 2, description: 'Agua' };

test('solo ofrece una sugerencia de PDF para el gasto pendiente y la versión que el revisor puede decidir', () => {
  const item = { ...a, kind: 'EXPENSE' };
  const now = Date.parse('2026-12-19T14:00:00Z');
  const row = {
    entryId: a.id, version: a.version, description: 'Gimnasio',
    notes: 'Pago del mes\nCuota mensual', expiresAt: new Date(now + 1000).toISOString(),
  };
  assert.equal(documentProposal([null, { ...row, version: 2 }, row], item, now), row);
  assert.equal(documentProposal([row], item, now + 1000), undefined);
  for (const overrides of [
    { id: b.id }, { kind: 'INCOME' }, { status: 'REJECTED' }, { status: 'APPROVED' },
    { version: 5 }, { canApprove: false },
  ]) {
    assert.equal(documentProposal([row], { ...item, ...overrides }, now), undefined);
  }
  for (const rows of [
    null, {}, [], [row, row], [{ ...row, notes: 0 }], [{ ...row, description: ' ' }],
    [{ ...row, expiresAt: 'ayer' }], [{ ...row, version: '4' }],
  ]) {
    assert.equal(documentProposal(rows, item, now), undefined);
  }
});

test('la consulta de PDF carga todas las propuestas sin enviar datos del formulario y se puede cancelar', async () => {
  const controller = new AbortController();
  const original = api.defaults.adapter;
  let calls = 0;
  try {
    api.defaults.adapter = async (config) => {
      calls++;
      assert.equal(config.url, '/assistant/document-proposals');
      assert.equal(config.method, 'get');
      assert.equal(config.signal, controller.signal);
      assert.equal(config.params, undefined);
      assert.equal(config.data, undefined);
      return { data: [], status: 200, headers: {}, statusText: 'OK', config };
    };
    assert.deepEqual(await approvalsService.documentProposals(controller.signal), []);
    controller.abort();
    await assert.rejects(approvalsService.documentProposals(controller.signal), { code: 'ERR_CANCELED' });
    assert.equal(calls, 1);
  } finally {
    api.defaults.adapter = original;
  }
});

test('guardar un envío intacto no genera un PATCH ni reenvía un rechazo', () => {
  const day = '2026-12-19';
  const original = { ...a, kind: 'EXPENSE', category: { id: 'gym' }, notes: null, from: { accountId: 'mn', amount: 2400 } };
  const form = { description: ' Gym ', date: day, amount: 2400, accountId: 'mn', categoryId: 'gym', notes: '' };
  for (const status of ['PENDING', 'REJECTED']) {
    assert.equal(approvalChanges({ ...original, status }, form, day), undefined);
  }
  assert.equal(approvalChanges(original, { ...form, categoryId: undefined }, day), undefined);
  assert.deepEqual(approvalChanges(original, { ...form, categoryId: null }, day), { categoryId: null });
  assert.deepEqual(approvalChanges({ ...original, notes: 'Aviso' }, form, day), { notes: '' });
  assert.deepEqual(approvalChanges(original, { ...form, amount: 2500, date: '2026-12-18' }, day),
    { amount: 2500, date: '2026-12-18' });
  const exchange = { ...original, kind: 'EXCHANGE', to: { amount: 350, accountId: 'usd' } };
  assert.equal(approvalChanges(exchange, { ...form, toAmount: 350, toAccountId: 'usd' }, day), undefined);
  assert.deepEqual(approvalChanges(exchange, { ...form, toAmount: 450, toAccountId: 'otra' }, day),
    { toAmount: 450, toAccountId: 'otra' });
});

test('una revocación en cualquiera de las lecturas o acciones bloquea el contenido privado', () => {
  const error = (status) => ({ response: { status } });
  assert.ok(deniedApprovalAccess(null, error(403), false));
  assert.ok(deniedApprovalAccess(error(401)));
  assert.ok(!deniedApprovalAccess(undefined, null, error(409), error(500), new Error('red')));
});

test('la consulta paginada transmite el cursor y la señal de cancelación', async () => {
  const controller = new AbortController();
  const original = api.defaults.adapter;
  let calls = 0;
  try {
    api.defaults.adapter = async (config) => {
      calls++;
      assert.equal(config.url, '/approvals');
      assert.equal(config.signal, controller.signal);
      assert.deepEqual(config.params, { scope: 'review', cursor: 'b', includeCorrections: true });
      return { data: { data: [b], nextCursor: null }, status: 200, headers: {}, statusText: 'OK', config };
    };
    const next = () => approvalsService.list('review', undefined, 'b', controller.signal);
    assert.deepEqual((await next()).data, [b]);
    controller.abort();
    await assert.rejects(next(), { code: 'ERR_CANCELED' });
    assert.equal(calls, 1);
  } finally {
    api.defaults.adapter = original;
  }
});

test('panel e insignias cuentan las mismas correcciones que la bandeja web', async () => {
  const original = api.defaults.adapter;
  const requests = [];
  try {
    api.defaults.adapter = async (config) => {
      requests.push([config.url, config.params]);
      return { data: {}, status: 200, headers: {}, statusText: 'OK', config };
    };
    await approvalsService.counts();
    await dashboardService.getOverview({ from: '2026-10-01' });
    assert.deepEqual(requests, [
      ['/approvals/counts', { includeCorrections: true }],
      ['/dashboard/overview', { from: '2026-10-01', view: 'entries', includeCorrections: true }],
    ]);
  } finally {
    api.defaults.adapter = original;
  }
});

test('los avisos de otra organización o usuario no entran en la caché de la bandeja activa', async () => {
  let result = [{ id: 'n1', orgId: 'org', userId: 'u', message: 'Aviso privado' }];
  const signal = new AbortController().signal;
  const original = api.defaults.adapter;
  try {
    api.defaults.adapter = async (config) => {
      assert.equal(config.url, '/notifications');
      assert.equal(config.signal, signal);
      return { data: result, status: 200, headers: {}, statusText: 'OK', config };
    };
    assert.deepEqual(await approvalsService.notifications('org', 'u', signal), result);
    await assert.rejects(approvalsService.notifications('otra', 'u', signal), /destinatario/);
    await assert.rejects(approvalsService.notifications('org', 'otro', signal), /destinatario/);
    result = [...result, { id: 'n2', orgId: 'otra', userId: 'u' }];
    await assert.rejects(approvalsService.notifications('org', 'u', signal), /destinatario/);
  } finally {
    api.defaults.adapter = original;
  }
});

test('una solicitud de IA solo se modifica desde Aprobaciones mientras está en revisión', () => {
  assert.ok(requiresApprovalScreen(a));
  assert.ok(requiresApprovalScreen({ ...a, status: 'REJECTED' }));
  assert.ok(!requiresApprovalScreen({ ...a, status: 'APPROVED' }));
  assert.ok(!requiresApprovalScreen({ ...a, aiAssisted: false }));
});

test('un pendiente manual se gestiona en Aprobaciones y respeta la autoría al seleccionar por lote', () => {
  const pending = { ...a, manualPending: true, aiAssisted: false, canApprove: true };
  assert.ok(requiresApprovalScreen(pending));
  assert.ok(requiresApprovalScreen({ ...pending, status: 'REJECTED' }));
  assert.ok(!requiresApprovalScreen({ ...pending, manualPending: false, status: 'APPROVED' }));
  assert.ok(currentSelection([pending], [pending]));
  assert.ok(!currentSelection([pending], [{ ...pending, canApprove: false, canDismiss: true }]));
  assert.ok(!correctionTarget(pending));
});

test('el día contable manda sobre el reloj local y editar otros campos conserva la hora exacta registrada', () => {
  const tx = { date: '2026-10-21T02:00:00.000Z', calendarDate: '2026-10-20' };
  assert.equal(movementDay(tx).format('DD/MM/YYYY'), '20/10/2026');
  assert.equal(editedDate(tx, '2026-10-20'), tx.date);
  assert.equal(editedDate(tx, '2026-10-22'), '2026-10-22');
  const local = { date: '2026-10-21T02:00:00' };
  assert.equal(movementTime(local), '02:00');
  assert.equal(movementTime({ ...local, calendarDate: tx.calendarDate }), '');
  assert.equal(editedDate(local, '2026-10-21'), local.date);
});

test('solo propone cambios de un aprobado vigente y usa la versión del origen aunque se abra el destino', () => {
  const tx = { ...a, type: 'EXPENSE', status: 'APPROVED', categoryId: 'gym', accountId: 'mn', amount: 1250 };
  assert.deepEqual(correctionTarget(tx), { id: 'a', version: 4 });
  for (const invalid of [
    undefined, a, { ...tx, status: 'REJECTED' }, { ...tx, deletedAt: 'ayer' }, { ...tx, type: 'TRANSFER' },
    ...[undefined, 0, -1, 1.5, '2'].map((version) => ({ ...tx, version })),
  ]) assert.equal(correctionTarget(invalid), undefined);

  const day = '2026-12-20';
  const original = { description: 'Gym', date: day, amount: 1250, accountId: 'mn', categoryId: 'gym', notes: '' };
  assert.equal(transactionChanges(tx, original, day), undefined);
  assert.deepEqual(transactionChanges(tx, { ...original, type: 'INCOME', categoryId: null, description: '  Cuota  ', notes: 'Nota' }, day),
    { categoryId: null, description: 'Cuota', notes: 'Nota' });
  const pair = { ...tx, id: 'dest', version: 9, amount: 200, accountId: 'usd', type: 'EXCHANGE',
    categoryId: null, linkedBy: { id: 'origin', version: 7, amount: 1250, accountId: 'mn' } };
  assert.deepEqual(correctionTarget(pair), { id: 'origin', version: 7 });
  assert.deepEqual(correctionTarget({ ...pair, linkedBy: { ...pair.linkedBy, version: undefined } }),
    { id: 'origin', version: 9 });
  const values = { accountId: 'mn', amount: 1250, toAccountId: 'usd', toAmount: 200 };
  assert.equal(transactionChanges(pair, values, day), undefined);
  assert.deepEqual(transactionChanges(pair, { ...values, amount: 1000, toAmount: 500, toAccountId: 'eur' }, day),
    { amount: 1000, toAmount: 500, toAccountId: 'eur' });
  assert.deepEqual(transactionChanges({ ...pair, type: 'TRANSFER' }, { ...values, amount: 1000, toAmount: 500 }, day),
    { amount: 1000 });
});

test('una corrección siempre se decide sola y una obsoleta solo admite descarte', () => {
  const correction = { ...a, kind: 'EXPENSE', correction: { stale: false } };
  assert.ok(canDecide(correction));
  assert.ok(!currentSelection([a], [correction]));
  assert.ok(!currentSelection([a, b], [correction, b]));
  const pdf = { entryId: a.id, version: a.version, description: 'Propuesta', notes: '', expiresAt: '2030-01-01T00:00:00Z' };
  assert.equal(documentProposal([pdf], correction, 0), undefined);
  for (const item of [
    { ...correction, canApprove: false }, { ...correction, correction: { stale: true } },
  ]) {
    assert.ok(!canDecide(item));
    assert.ok(canRejectCorrection(item));
  }
  assert.ok(!canRejectCorrection(a));
  assert.ok(!canRejectCorrection({ ...correction, status: 'APPROVED' }));
  assert.ok(!canRejectCorrection({ ...correction, version: 0 }));
});

test('la selección conserva las versiones y permisos revisados, sin seleccionar importes nuevos', () => {
  assert.ok(currentSelection([a, b], [b, a]));
  assert.ok(!currentSelection([a], []));
  assert.ok(!currentSelection([a], [{ ...a, version: 5 }]));
  assert.ok(!currentSelection([a], [{ ...a, canApprove: false }]));
  assert.ok(!currentSelection([a, a], [a]));
  assert.ok(!currentSelection([], [a]));
  for (const patch of [{ status: 'APPROVED' }, { status: 'REJECTED' }, { version: 0 }, { version: undefined }]) {
    assert.ok(!canDecide({ ...a, ...patch }));
  }
  const all = Array.from({ length: 51 }, (_, id) => ({ ...a, id: String(id) }));
  assert.ok(!currentSelection(all, all));
  assert.ok(currentSelection(all.slice(0, 50), all));
});

test('un resultado parcial conserva cada error e identifica resultados sin confirmar', () => {
  const errors = batchErrors([a, b], { results: [{ id: 'b', ok: false, error: 'Versión antigua' }, { id: 'a', ok: true }] });
  assert.deepEqual(errors, [{ id: 'b', description: 'Agua', error: 'Versión antigua' }]);
  assert.equal(batchErrors([a, b], { results: [{ id: 'b', ok: true }] })[0].id, 'a');
});

test('la apertura de deuda pendiente o rechazada queda fuera de saldos y pagos', () => {
  const debts = ['PENDING', 'APPROVED', 'REJECTED'].map((approvalStatus) => ({ approvalStatus, status: 'PENDING' }));
  assert.deepEqual(approvedDebts(debts), [debts[1]]);
});

test('el cliente envía versiones en todas las decisiones y solo referencias al confirmar un lote', async () => {
  const requests = [];
  api.defaults.adapter = async (config) => {
    requests.push([config.method, config.url, JSON.parse(config.data)]);
    return { data: {}, status: 200, headers: {}, statusText: 'OK', config };
  };
  const edits = { amount: 1250, notes: 'Corrección', date: '2026-10-20', categoryId: null };
  await approvalsService.approve(a);
  await approvalsService.approve(a, edits);
  await approvalsService.reject(b, 'Revisar la fecha', true);
  await approvalsService.reject(b, 'Duplicado', false);
  await approvalsService.edit(a, edits);
  await approvalsService.resubmit(a);
  await approvalsService.withdraw(a);
  await approvalsService.approveBatch([a, b]);
  await approvalsService.proposeCorrection(a, edits);
  await approvalsService.approveCorrection(b);
  await approvalsService.rejectCorrection(b, 'Importe incorrecto');
  await approvalsService.withdrawCorrection(b);
  assert.deepEqual(requests, [
    ['post', '/approvals/a/approve', { version: 4 }],
    ['post', '/approvals/a/approve', { version: 4, edits }],
    ['post', '/approvals/b/request-correction', { version: 2, reason: 'Revisar la fecha' }],
    ['post', '/approvals/b/reject', { version: 2, reason: 'Duplicado' }],
    ['patch', '/approvals/a', { version: 4, ...edits }],
    ['post', '/approvals/a/resubmit', { version: 4 }],
    ['post', '/approvals/a/withdraw', { version: 4 }],
    ['post', '/approvals/batch-approve', { confirmed: true, items: [{ id: 'a', version: 4 }, { id: 'b', version: 2 }] }],
    ['post', '/approvals/a/corrections', { version: 4, edits }],
    ['post', '/approvals/corrections/b/approve', { version: 2 }],
    ['post', '/approvals/corrections/b/reject', { version: 2, reason: 'Importe incorrecto' }],
    ['post', '/approvals/corrections/b/withdraw', { version: 2 }],
  ]);
});
