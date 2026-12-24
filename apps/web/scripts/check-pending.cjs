// Tras compilar la web, ejecutar con Playwright y Chromium. Todo el tráfico se resuelve en memoria o en dist.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { resolve, sep } = require('node:path');

const dist = resolve(__dirname, '../dist');
const output = mkdtempSync(resolve(tmpdir(), 'eco-pending-'));
console.log('Capturas en', output);
const user = { id: 'u', name: 'Isabel', email: 'test@example.test' };
const account = { id: 'mn', name: 'Efectivo', currency: 'MN', type: 'CASH', isActive: true };
const date = '2026-10-20T16:00:00.000Z';
const original = {
  id: 'approved', version: 3, type: 'EXPENSE', status: 'APPROVED', createdBy: user.id, createdAt: date,
  description: 'Agua', amount: 70000, notes: null, account, accountId: account.id,
  date, calendarDate: '2026-10-20', category: null, categoryId: null,
};
const pending = {
  id: 'mine', version: 1, kind: 'EXPENSE', status: 'PENDING', manualPending: true, aiAssisted: false,
  description: 'Cuota por confirmar', notes: null, author: user, canApprove: true, submittedAt: date, date,
  from: { accountId: account.id, accountName: account.name, currency: account.currency, amount: 300050 },
  category: null, to: null, debt: null, source: null,
};
const other = { ...pending, id: 'other', description: 'Compra de Luis', author: { id: 'u2', name: 'Luis' }, canApprove: false };
const discard = { ...pending, id: 'discard', description: 'Reserva cancelada' };

async function verify(browser, width) {
  const page = await browser.newPage({ viewport: { width, height: 850 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(10000);
  const errors = [];
  const calls = [];
  const org = { id: 'org', name: 'Organización', role: width === 390 ? 'ADMIN' : 'OWNER', baseCurrency: 'MN' };
  let entries = [other, discard];
  page.on('pageerror', error => errors.push(error));
  await page.addInitScript(light => {
    localStorage.setItem('ecoghost_tokens', JSON.stringify({ accessToken: 'simulado' }));
    if (light) localStorage.setItem('ecoghost_theme', 'light');
  }, width === 320);
  await page.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const key = url.pathname.split('/api/v1/')[1];
    if (!key) {
      if (url.host !== 'local.test') return route.abort();
      const file = resolve(dist, /^\/(assets|fonts)\//.test(url.pathname) ? url.pathname.slice(1) : 'index.html');
      return file.startsWith(dist + sep) ? route.fulfill({ path: file }) : route.abort();
    }
    if (request.method() === 'GET') {
      const mine = entries.filter(entry => entry.author.id === user.id);
      const counts = { toReview: entries.length, mine: { pending: mine.length, rejected: 0 } };
      return route.fulfill({ json: {
        'auth/me': { user, organizations: [org] }, accounts: [account], categories: [],
        'valuation/status': { enabled: false }, notifications: [], 'approvals/counts': counts,
        transactions: { data: [original], meta: { page: 1, limit: 15, total: 1, totalPages: 1 } },
        'transactions/summary': { income: {}, expense: {}, balance: {}, count: 1, report: null },
        approvals: { data: url.searchParams.get('scope') === 'mine' ? mine : entries, counts, nextCursor: null },
      }[key] ?? {} });
    }
    assert.equal(request.headers()['x-organization-id'], org.id);
    const body = request.postDataJSON();
    calls.push([request.method(), key, body]);
    if (key === 'transactions' && body.deferApproval === true) {
      entries.unshift(pending);
      return route.fulfill({ json: { ...original, ...body, id: pending.id, status: 'PENDING', manualPending: true } });
    }
    if (key.startsWith('transactions')) return route.fulfill({ json: { ...original, ...body } });
    if (key === 'approvals/mine') {
      const edited = { ...pending, description: body.description, version: pending.version + 1 };
      entries = entries.map(item => item.id === pending.id ? edited : item);
      return route.fulfill({ json: edited });
    }
    entries = entries.filter(item => item.id !== key.split('/')[1]);
    return route.fulfill({ json: { status: 'APPROVED' } });
  });

  const goto = path => page.goto('https://local.test/' + path);
  const button = (name, parent = page) => parent.getByRole('button', { name, exact: true });
  const card = description => page.locator('article').filter({ hasText: description });
  const shot = async name => {
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: resolve(output, name + '-' + width + '.png'), animations: 'disabled' });
  };
  const option = page.getByRole('checkbox', { name: /Guardar como pendiente/ });
  const another = page.getByRole('checkbox', { name: 'Guardar y crear otra' });
  const description = page.getByLabel('Descripción', { exact: true });
  const amount = page.locator('input#amount');
  await goto('transactions');
  await button('Nueva transacción').click();
  assert.equal(await option.isChecked(), false);
  await amount.fill('3000.50');
  await description.fill(pending.description);
  await page.locator('.ant-select:has(input#accountId)').click();
  await page.locator('.ant-select-item-option-content').filter({ hasText: 'Efectivo (MN)' }).click();
  await another.check();
  await option.check();
  const save = button('Guardar pendiente');
  await save.waitFor();
  const footer = page.locator('.ant-drawer-footer');
  assert.ok(await footer.evaluate(el => el.scrollWidth <= el.clientWidth));
  await shot('alta');
  await save.dblclick();
  await button('Crear transacción').waitFor();
  assert.equal(await option.isChecked(), false);
  assert.equal(await description.inputValue(), '');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], ['POST', 'transactions', {
    date: calls[0][2].date, amount: 300050, description: pending.description, accountId: account.id, type: 'EXPENSE', deferApproval: true,
  }]);
  assert.ok(Number.isFinite(Date.parse(calls[0][2].date)));
  await another.uncheck();
  await amount.fill('100');
  await description.fill('Gasto confirmado');
  await button('Crear transacción').click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  assert.deepEqual(calls[1].slice(0, 2), ['POST', 'transactions']);
  assert.equal(calls[1][2].amount, 10000);
  assert.ok(!('deferApproval' in calls[1][2]));

  await page.getByText(original.description, { exact: true }).first().click();
  await button('Editar').click();
  await button('Enviar a revisión').waitFor();
  assert.equal(await option.count(), 0);
  await description.fill('Agua potable');
  await button('Guardar cambios').click();
  await page.getByText('Transacción actualizada').waitFor();
  assert.deepEqual(calls[2].slice(0, 2), ['PATCH', 'transactions/approved']);
  assert.ok(!('deferApproval' in calls[2][2]));

  await goto('approvals');
  await card(other.description).waitFor();
  assert.equal(await card(other.description).getByRole('button', { name: /aprobar/i }).count(), 0);
  assert.equal(await card(other.description).getByRole('checkbox').count(), 0);
  await button('Aprobar', card(pending.description)).waitFor();
  await shot('bandeja');
  await page.getByText(/Mis envíos/).first().click();
  await card(other.description).waitFor({ state: 'hidden' });
  await button('Editar', card(pending.description)).click();
  const dialog = page.getByRole('dialog');
  const finalText = 'Cuota de diciembre';
  await dialog.getByLabel('Descripción', { exact: true }).fill(finalText);
  await button('Guardar', dialog).click();
  await dialog.waitFor({ state: 'hidden' });
  await card(finalText).waitFor();
  await button('Retirar', card(discard.description)).click();
  await button('Retirar', dialog).click();
  await card(discard.description).waitFor({ state: 'hidden' });
  await page.getByText(/Por revisar \(/).first().click();
  await button('Aprobar', card(finalText)).click();
  await card(finalText).waitFor({ state: 'hidden' });
  assert.deepEqual(calls.slice(3), [
    ['PATCH', 'approvals/mine', { version: 1, description: finalText }],
    ['POST', 'approvals/discard/withdraw', { version: 1 }],
    ['POST', 'approvals/mine/approve', { version: 2 }],
  ]);

  org.role = 'ACCOUNTANT';
  await goto('transactions');
  await button('Nueva transacción').click();
  await button('Crear transacción').waitFor();
  assert.equal(await option.count(), 0);
  assert.equal(await button('Guardar pendiente').count(), 0);
  assert.deepEqual(errors, []);
  await page.close();
  console.log('OK', width);
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
  try {
    for (const width of [390, 1366, 320]) await verify(browser, width);
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
