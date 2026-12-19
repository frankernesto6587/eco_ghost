// Ejecutar tras compilar la web con Playwright y Chromium. Solo datos sintéticos y rutas locales.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { resolve, sep } = require('node:path');
const dist = resolve(__dirname, '../dist');
const output = mkdtempSync(resolve(tmpdir(), 'eco-corrections-'));
console.log('Capturas en', output);
const user = { id: 'u', name: 'Isabel', email: 'test@example.test' };
const account = { id: 'mn', name: 'Efectivo', currency: 'MN', type: 'CASH', isActive: true };
const usd = { ...account, id: 'usd', name: 'Wallet', currency: 'USD' };
const category = { id: 'gym', name: 'Gimnasio', kind: 'EXPENSE', children: [] };
const original = {
  id: 'expense', version: 7, type: 'EXPENSE', status: 'APPROVED', createdBy: user.id,
  description: 'Cuota del gimnasio', amount: 300000, notes: 'Recibo de octubre', account, accountId: account.id,
  category, categoryId: category.id, date: '2026-10-21T02:00:00.000Z', calendarDate: '2026-10-20',
  createdAt: '2026-10-21T03:00:00.000Z',
};
const exchange = {
  ...original, id: 'destination', version: 5, type: 'EXCHANGE', description: 'Cambio de moneda', categoryId: null, category: null,
  account: usd, accountId: usd.id, amount: 10000, notes: null,
  linkedBy: { id: 'source', version: 4, account, accountId: account.id, amount: 4200000 },
};
const transactions = [original, exchange, { ...original, id: 'pending', description: 'Pago pendiente', status: 'PENDING' }];
const previous = {
  description: original.description, notes: original.notes, category, date: original.date, calendarDate: '2026-10-20',
  from: { accountId: account.id, accountName: account.name, currency: account.currency, amount: original.amount }, to: null,
};
const proposal = {
  ...previous, id: 'proposal', version: 2, description: 'Cuota mensual', notes: 'Nuevo recibo', kind: original.type, status: 'PENDING',
  correction: { transactionId: original.id, baseVersion: original.version, stale: false, original: previous },
  from: { ...previous.from, amount: 350000 }, author: { id: 'u2', name: 'Luis' }, canApprove: true, submittedAt: original.createdAt,
};
const counts = { toReview: 3, mine: { pending: 1, rejected: 0 } };
const stale = { ...proposal, id: 'old', canApprove: false, description: 'Propuesta anterior',
  correction: { ...proposal.correction, stale: true } };
const own = { ...proposal, id: 'mine', canApprove: false, author: user, description: 'Propuesta propia' };

async function verify(browser, width) {
  const page = await browser.newPage({ viewport: { width, height: 850 }, timezoneId: 'Asia/Tokyo', serviceWorkers: 'block' });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (e) => { errors.push(e); console.log(e); });
  const calls = [];
  const org = { id: 'org', name: 'Organización', role: width === 390 ? 'ADMIN' : 'OWNER', baseCurrency: 'MN' };
  let entries = [proposal, stale, own];
  let reads = 0;
  await page.addInitScript((light) => {
    localStorage.setItem('ecoghost_tokens', JSON.stringify({ accessToken: 'simulado' }));
    if (light) localStorage.setItem('ecoghost_theme', 'light');
  }, width === 320);
  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const key = url.pathname.split('/api/v1/')[1];
    if (!key) {
      if (url.host !== 'local.test') return route.abort();
      const file = resolve(dist, /^\/(assets|fonts)\//.test(url.pathname) ? url.pathname.slice(1) : 'index.html');
      if (!file.startsWith(dist + sep)) return route.abort();
      return route.fulfill({ path: file });
    }
    if (request.method() === 'GET') {
      if (['approvals', 'approvals/counts', 'dashboard/overview'].includes(key)) {
        assert.equal(url.searchParams.get('includeCorrections'), 'true');
      }
      if (key === 'transactions') reads++;
      const json = {
        'auth/me': { user, organizations: [org] }, accounts: [account, usd], categories: [category],
        'valuation/status': { enabled: false }, 'rates/suggest': { rates: {} },
        'dashboard/overview': { recentTransactions: [original], pending: counts, accountBalances: [], totalBalance: {},
          monthIncome: {}, monthExpense: {}, balance30dAgo: {}, pendingDebtsPayable: {}, pendingDebtsReceivable: {} },
        transactions: { data: transactions, meta: { page: 1, limit: 15, total: transactions.length, totalPages: 1 } },
        'transactions/summary': { income: {}, expense: {}, balance: {}, count: transactions.length, report: null },
        approvals: { data: url.searchParams.get('scope') === 'mine' ? entries.filter((e) => e.author === user) : entries,
          counts, nextCursor: null },
        'approvals/counts': counts, notifications: [],
      }[key] ?? {};
      return route.fulfill({ json });
    }
    assert.equal(request.headers()['x-organization-id'], org.id);
    calls.push([request.method(), key, request.postDataJSON()]);
    if (key === 'approvals/source/corrections') return route.fulfill({ status: 409, json: { message: 'Versión antigua' } });
    if (key === 'transactions/expense') return route.fulfill({ json: original });
    if (key === 'approvals/expense/corrections') return route.fulfill({ json: proposal });
    entries = entries.filter((e) => e.id !== key.split('/')[2]);
    return route.fulfill({ json: {} });
  });
  const goto = (path) => page.goto('https://local.test/' + path);
  const button = (name, parent = page) => parent.getByRole('button', { name, exact: true });
  const shot = (name) => page.screenshot({ path: resolve(output, name + '-' + width + '.png'), animations: 'disabled' });
  const edit = async (tx) => {
    await page.locator('time[datetime="2026-10-20"]').first().waitFor({ state: 'attached' });
    await page.getByText(tx.description, { exact: true }).first().click();
    await page.getByText('20 oct 2026', { exact: true }).waitFor();
    await button('Editar').click();
    await page.getByText('Editar transacción', { exact: true }).waitFor();
    assert.equal(await page.locator('input#date').inputValue(), '20/10/2026');
  };
  const review = button('Enviar a revisión');
  const confirm = button('Enviar propuesta');
  const description = page.getByLabel('Descripción', { exact: true });
  await goto(width === 1366 ? 'dashboard' : 'transactions');
  await edit(original);
  await review.click();
  await page.getByText('No hay cambios para enviar a revisión.').waitFor();
  await description.fill('');
  await review.click();
  await page.getByText('Escribe una descripción').waitFor();
  await description.fill(proposal.description);
  await page.locator('input#amount').fill('3500');
  await page.locator('textarea#notes').fill(proposal.notes);
  const footer = page.locator('.ant-drawer-footer');
  assert.ok(await footer.evaluate((el) => el.scrollWidth <= el.clientWidth));
  await page.getByText('No hay cambios para enviar a revisión.').waitFor({ state: 'hidden' });
  await shot('editor');
  await review.click();
  await page.getByText(/El original sigue aprobado/).waitFor();
  await confirm.hover();
  const title = await page.getByText('¿Enviar la corrección?', { exact: true }).evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return range.getBoundingClientRect().right;
  });
  const close = await page.locator('.ant-modal-close').boundingBox();
  assert.ok(title < close.x);
  await shot('confirmar');
  await button('Volver').click();
  await confirm.waitFor({ state: 'hidden' });
  assert.equal(await description.inputValue(), proposal.description);
  assert.deepEqual(calls, []);
  await review.click();
  await confirm.dblclick();
  await page.getByText(/Corrección pendiente de aprobación/).waitFor();
  assert.deepEqual(calls, [['POST', 'approvals/expense/corrections', {
    version: 7, edits: { description: proposal.description, amount: 350000, notes: proposal.notes },
  }]]);
  await goto('transactions');
  await edit(exchange);
  await page.locator('input#toAmount').fill('101.25');
  const before = reads;
  await review.click();
  await confirm.click();
  await page.getByText('Versión antigua').waitFor();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  assert.ok(reads > before);
  assert.deepEqual(calls[1], ['POST', 'approvals/source/corrections', { version: 4, edits: { toAmount: 10125 } }]);

  await edit(transactions[2]);
  assert.equal(await review.count(), 0);
  await button('Cancelar').click();
  await edit(original);
  await description.fill('Editar directamente');
  if (width === 1366) {
    await page.locator('input#date').click();
    await page.locator('.ant-picker-cell[title="2026-10-18"]').click();
  }
  await button('Guardar cambios').click();
  await page.getByText('Transacción actualizada').waitFor();
  assert.equal(calls[2][0], 'PATCH');
  assert.equal(calls[2][1], 'transactions/expense');
  assert.equal(calls[2][2].description, 'Editar directamente');
  assert.equal(calls[2][2].date, width === 1366 ? '2026-10-18' : original.date);

  await goto('approvals');
  const cards = page.locator('article');
  const first = cards.filter({ hasText: proposal.description });
  await first.getByRole('table').waitFor();
  assert.ok(await first.getByText('20/10/2026', { exact: true }).isVisible());
  assert.ok(await first.getByText(previous.description, { exact: true }).isVisible());
  assert.ok(await first.getByRole('rowheader', { name: 'Descripción' }).evaluate((el) =>
    el.scrollWidth <= el.clientWidth));
  assert.ok(await first.getByText(previous.notes, { exact: true }).isVisible());
  assert.ok(await first.getByText(proposal.notes, { exact: true }).isVisible());
  assert.equal(await page.getByRole('checkbox').count(), 0);
  assert.equal(await button('Corregir y aprobar').count(), 0);
  assert.equal(await button('Pedir corrección').count(), 0);
  assert.equal(await button('Aprobar corrección').count(), 1);
  assert.equal(await button('Rechazar').count(), 3);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await shot('bandeja');
  await button('Aprobar corrección', first).click();
  await first.waitFor({ state: 'hidden' });
  await button('Rechazar', cards.filter({ hasText: stale.description })).click();
  const dialog = page.getByRole('dialog');
  assert.ok(await button('Rechazar', dialog).isDisabled());
  await dialog.getByRole('textbox').fill('Cambió el movimiento');
  await button('Rechazar', dialog).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.getByText(/Mis envíos/).first().click();
  await button('Retirar corrección').waitFor();
  assert.equal(await button('Editar').count(), 0);
  assert.equal(await button('Reenviar igual').count(), 0);
  await button('Retirar corrección').click();
  await button('Retirar', dialog).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(calls.slice(3), [
    ['POST', 'approvals/corrections/proposal/approve', { version: 2 }],
    ['POST', 'approvals/corrections/old/reject', { version: 2, reason: 'Cambió el movimiento' }],
    ['POST', 'approvals/corrections/mine/withdraw', { version: 2 }],
  ]);
  for (const role of ['ACCOUNTANT', 'VIEWER']) {
    org.role = role;
    await goto('transactions');
    await page.getByText(original.description, { exact: true }).first().click();
    await page.getByText('Detalle de la transacción', { exact: true }).waitFor();
    assert.equal(await button('Editar').count(), 0);
    assert.equal(await review.count(), 0);
  }
  assert.equal(calls.length, 6);
  assert.deepEqual(errors, []);
  await page.close();
  console.log('OK', width);
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  try {
    for (const width of [320, 390, 1366]) await verify(browser, width);
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
