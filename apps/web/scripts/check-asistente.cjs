// Uso opcional desde apps/web después de compilar. Requiere Playwright y Chromium.
// Todas las respuestas de red se simulan con datos sintéticos.
const { chromium } = require('playwright');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const assert = require('node:assert/strict');
const { resolve } = require('node:path');
const dist = resolve(__dirname, '../dist');
const output = mkdtempSync(resolve(tmpdir(), 'eco-web-'));
console.log('Capturas en', output);
const user = { id: 'me', name: 'Isabel', email: 'test@example.test' };
const org = { id: 'org-test', name: 'Caja de prueba', role: 'OWNER', baseCurrency: 'MN' };
const account = { id: 'acc', name: 'Efectivo MN', currency: 'MN', type: 'CASH', isActive: true };
const base = {
  id: 'a',
  version: 3,
  kind: 'EXPENSE',
  status: 'PENDING',
  canApprove: true,
  aiAssisted: true,
  correctionRequested: false,
  description: 'Gym',
  calendarDate: '2026-10-20',
  date: '2026-10-21T02:00:00.000Z',
  notes: 'Pago del mes',
  source: 'telegram',
  author: { id: 'them', name: 'Luis' },
  submittedAt: '2026-10-20T10:00:00.000Z',
  from: { accountId: 'acc', accountName: 'Efectivo MN', currency: 'MN', amount: 300000 },
  category: { id: 'gym', name: 'Gimnasio' },
};
const data = [
  base,
  {
    ...base,
    id: 'b',
    version: 7,
    description: 'Agua',
    category: { id: 'services', name: 'Servicios' },
    from: { ...base.from, amount: 70000 },
  },
  {
    ...base,
    id: 'own',
    version: 1,
    description: 'Préstamo',
    canApprove: false,
    author: user,
    kind: 'DEBT_CREATE',
    debt: { id: 'debt', personName: 'Laura', type: 'RECEIVABLE' },
    category: null,
  },
];
const counts = { toReview: 3, mine: { pending: 1, rejected: 1 } };
const toolDraft = [
  '# Gastos con conversión de moneda · borrador de solo lectura',
  'Versión eco-es-3 · market_spend · revisión humana obligatoria',
  'Evidencia agregada de 3 consultas distintas con aclaración o respuesta parcial.',
  'Fuentes · apps/api/src/modules/assistant/queries/market-spend.ts',
  'Verificar los permisos, la moneda de destino y las tasas del período antes de devolver un total.',
].join('\n');
const outcomes = [
  ['CLARIFY', 'Requiere aclaración'],
  ['PARTIAL', 'Respuesta parcial'],
  ['RESOLVED', 'Resuelta'],
  ['UNRESOLVED', 'Sin resolver'],
  ['REUSED', 'Consulta reutilizada'],
];
const errors = [];
(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    args: ['--disable-dev-shm-usage'],
  });
  try {
    for (const width of [390, 1366, 320, 768]) {
      const page = await browser.newPage({
        viewport: { width, height: 850 },
        timezoneId: 'Asia/Tokyo',
        serviceWorkers: 'block',
      });
      page.setDefaultTimeout(10000);
      const posts = [];
      let delayLink;
      const linkGate = new Promise((resolveLink) => {
        delayLink = resolveLink;
      });
      let linkUnavailable = width === 390;
      const keyState = { ready: true, configured: false, active: false, version: null, updatedAt: null };
      const synthetic = 'sk-proj-' + 'ficticia'.repeat(5);
      let keyWrites = 0;
      let denied = false;
      let pdfReads = 0;
      let pdfOffline = false;
      const pdf = {
        entryId: base.id, version: base.version, description: 'Cuota de gimnasio',
        notes: base.notes + '\nGimnasio · 1 × 3.000 MN', expiresAt: new Date(Date.now() + 900_000).toISOString(),
      };
      const settings = {
        admin: true,
        ready: true,
        consentVersion: 'v1',
        models: [
          { id: 'voice', stage: 'speech', model: 'Voz', host: 'voz.example.test' },
          { id: 'interpret', stage: 'interpret', model: 'Texto', host: 'texto.example.test' },
        ],
        routes: [{ id: 'tema', chatId: '-1000123456789', threadId: 25, dedicated: false }],
        members: [{ id: 'me', name: 'Isabel' }],
        config: {
          enabled: true,
          providers: { speech: 'voice', interpret: 'interpret', speechFallback: '', interpretFallback: '' },
          monthlyLimitMicros: 2000000,
          dailyLimit: 50,
          expiryHours: 24,
          retentionHours: width === 320 ? 0 : 24,
          allowedUsers: [],
        },
        personal: { consent: false, compact: false, aliases: {}, direct: false, directRouteId: null },
        usage: {
          monthMicros: 13250,
          today: 5,
          recent: [
            {
              stage: 'speech',
              model: 'Voz',
              costMicros: 7500,
              elapsedMs: 741,
              error: null,
              createdAt: '2026-10-20T10:00:00.000Z',
            },
          ],
        },
      };
      page.on('pageerror', (e) => {
        errors.push(String(e));
        console.log(e);
      });
      await page.addInitScript(() =>
        localStorage.setItem('ecoghost_tokens', JSON.stringify({ accessToken: 'fixture-only' })),
      );
      if (width === 320 || width === 768)
        await page.addInitScript(() => localStorage.setItem('ecoghost_theme', 'light'));
      await page.route('**/*', async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        const endpoint = url.pathname.split('/api/v1/')[1];
        if (!endpoint) {
          if (url.host !== 'local.test') return route.abort();
          const target = resolve(
            dist,
            url.pathname.startsWith('/assets/') || url.pathname.startsWith('/fonts/')
              ? url.pathname.slice(1)
              : 'index.html',
          );
          if (!target.startsWith(dist + require('node:path').sep)) return route.abort();
          return route.fulfill({ path: target });
        }
        if (denied && ['assistant/alerts', 'assistant/improvements', 'approvals', 'notifications'].includes(endpoint))
          return route.fulfill({ status: 403, json: { message: 'Retirado' } });
        if (endpoint === 'users/telegram-link' && linkUnavailable) {
          await linkGate;
          return route.fulfill({ status: 503, json: { message: 'Error simulado' } });
        }
        if (request.method() === 'GET') {
          if (endpoint === 'assistant/document-proposals') {
            pdfReads++;
            assert.equal(request.headers()['x-organization-id'], org.id);
            if (pdfOffline) return route.fulfill({ status: 503, json: {} });
            return route.fulfill({ json: [
              pdf,
              { ...pdf, entryId: 'b', version: 6, description: 'Versión vieja del PDF' },
              { ...pdf, entryId: 'b', version: 7, expiresAt: '2000-01-01T00:00:00Z' },
            ] });
          }
          const json =
            {
              'auth/me': { user, organizations: [org] },
              'users/profile': user,
              'users/telegram-link': { linked: true },
              'assistant/settings': settings,
              'assistant/openai': keyState,
              'assistant/alerts': {
                zone: 'America/Havana',
                alerts: [
                  {
                    id: 'a1',
                    routeId: 'tema',
                    title: 'Resumen semanal',
                    text: 'Cada domingo envíame un resumen de mis gastos',
                    enabled: true,
                    next: '20 dic 2026 08:00',
                    version: 1,
                  },
                ],
              },
              'assistant/improvements': {
                proposals: [
                  {
                    id: 'idea',
                    title: 'Gastos con conversión de moneda',
                    count: 3,
                    status: 'OPEN',
                    risk: 'Permisos y contexto',
                    effort: 'Medio',
                    task: 'Revisar la moneda de destino y la cobertura de las tasas diarias.',
                    prompt: 'Probar en local',
                    skillDraft: '---\nname: prueba\n---',
                    toolDraft,
                  },
                ],
                metrics: outcomes.map(([event]) => ({
                  kind: event === 'REUSED' ? 'memory' : 'market_spend',
                  version: 'eco-es-3',
                  event,
                  _count: event === 'CLARIFY' ? 2 : 1,
                  _avg: { durationMs: 117 },
                })),
              },
              approvals:
                url.searchParams.get('cursor') === 'own'
                  ? { data: [{ ...base, id: 'last', description: 'Última página' }], nextCursor: null, counts }
                  : {
                      nextCursor: url.searchParams.get('scope') === 'mine' ? null : 'own',
                      data:
                        url.searchParams.get('scope') === 'mine'
                          ? [
                              {
                                ...base,
                                author: user,
                                status: 'REJECTED',
                                canApprove: false,
                                correctionRequested: true,
                                rejectionReason: 'Cambiar la fecha',
                              },
                            ]
                          : data,
                      counts,
                    },
              'approvals/counts': counts,
              notifications: [
                {
                  orgId: org.id,
                  userId: user.id,
                  id: 'msg',
                  title: 'Informe privado',
                  message: 'Referencia' + 'X'.repeat(240),
                  createdAt: '2026-10-30T00:00:00.000Z',
                  isRead: false,
                },
              ],
              accounts: [account],
              categories: [{ id: 'gym', name: 'Gimnasio', kind: 'EXPENSE', children: [] }],
              debts: [
                {
                  id: 'p',
                  approvalStatus: 'PENDING',
                  status: 'PENDING',
                  personName: 'Debe ocultarse',
                  type: 'RECEIVABLE',
                  currency: 'MN',
                  totalAmount: 70000,
                  paidAmount: 0,
                },
                {
                  id: 'ok',
                  approvalStatus: 'APPROVED',
                  status: 'PENDING',
                  personName: 'Visible',
                  type: 'RECEIVABLE',
                  currency: 'MN',
                  totalAmount: 300000,
                  paidAmount: 0,
                  createdAt: base.date,
                  updatedAt: base.date,
                },
              ],
            }[endpoint] ?? {};
          return route.fulfill({ json });
        }
        const body = request.postDataJSON();
        if (endpoint === 'assistant/openai') {
          assert.equal(request.method(), 'PATCH');
          assert.equal(request.headers()['x-organization-id'], org.id);
          assert.deepEqual(Object.keys(body).sort(), ['key', 'version']);
          assert.equal(body.version, keyState.version);
          assert.ok(body.key === [synthetic, synthetic + '2', null][keyWrites]);
          keyWrites++;
          Object.assign(keyState, {
            configured: body.key !== null,
            version: body.key === null ? null : '3cc00000-0000-4000-8000-00000000000' + keyWrites,
            updatedAt: body.key === null ? null : new Date().toISOString(),
          });
          return route.fulfill({ json: keyState });
        }
        posts.push({ endpoint, body });
        if (endpoint === 'assistant/preferences') {
          Object.assign(settings.personal, { consent: body.consent, compact: body.compact, aliases: body.aliases });
          return route.fulfill({ json: { saved: true } });
        }
        if (endpoint === 'assistant/settings') {
          settings.config = body;
          return route.fulfill({ json: { saved: true } });
        }
        if (endpoint === 'assistant/direct' && request.method() === 'PATCH') {
          settings.personal.direct = body.enabled;
          settings.personal.directRouteId = body.enabled ? 'directo' : null;
          return route.fulfill({ json: { enabled: body.enabled } });
        }
        if (endpoint === 'assistant/routes/tema' && request.method() === 'PATCH') {
          settings.routes[0].dedicated = body.dedicated;
          settings.personal.consent = false;
          settings.consentVersion = 'v2';
          return route.fulfill({ json: { dedicated: body.dedicated } });
        }
        if (endpoint === 'assistant/routes/tema') {
          settings.routes = [];
          settings.personal.consent = false;
          settings.consentVersion = 'v3';
          return route.fulfill({ json: { revoked: true } });
        }
        if (endpoint === 'approvals/batch-approve')
          return route.fulfill({
            json: {
              results: [
                { id: 'a', ok: true },
                { id: 'b', ok: false, error: 'Versión antigua' },
              ],
            },
          });
        if (endpoint === 'approvals/a/approve') return route.fulfill({ status: 409, json: { message: 'Obsoleta' } });
        return route.fulfill({ json: base });
      });
      await page.goto('https://local.test/approvals');
      await page.getByText('Gym', { exact: true }).waitFor();
      assert.equal(await page.getByText('20/10/2026', { exact: true }).count(), 3);
      assert.equal(await page.getByRole('checkbox').count(), 2);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.screenshot({ path: resolve(output, 'eco-approval-' + width + '.png') });
      await page.getByRole('button', { name: 'Ver más solicitudes' }).click();
      await page.getByText('Última página', { exact: true }).waitFor();
      await page.getByRole('checkbox', { name: 'Seleccionar Gym' }).check();
      await page.getByRole('checkbox', { name: 'Seleccionar Agua' }).check();
      await page.getByRole('button', { name: 'Revisar selección' }).click();
      assert.equal(posts.length, 0);
      await page.getByRole('dialog').waitFor();
      await page.getByRole('button', { name: 'Aprobar 2' }).waitFor();
      await page.screenshot({ path: resolve(output, 'eco-approval-confirm-' + width + '.png') });
      await page.getByRole('button', { name: 'Aprobar 2' }).click();
      await page.getByText('Agua · Versión antigua').waitFor();
      assert.deepEqual(posts[0], {
        endpoint: 'approvals/batch-approve',
        body: {
          confirmed: true,
          items: [
            { id: 'a', version: 3 },
            { id: 'b', version: 7 },
          ],
        },
      });
      await page.getByRole('button', { name: 'Aprobar', exact: true }).first().click();
      await page
        .getByText(/La solicitud cambió/)
        .first()
        .waitFor();
      await page.getByRole('button', { name: 'Pedir corrección' }).first().click();
      await page.getByPlaceholder(/Motivo/).fill('Cambiar la fecha');
      await page.getByRole('dialog').getByRole('button', { name: 'Pedir corrección' }).click();
      await page.getByText('Corrección solicitada').first().waitFor();
      assert.deepEqual(posts[2], {
        endpoint: 'approvals/a/request-correction',
        body: { version: 3, reason: 'Cambiar la fecha' },
      });
      await page
        .getByText(/Mis envíos/)
        .first()
        .click();
      await page.getByRole('button', { name: 'Corregir y reenviar' }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByRole('button', { name: 'Guardar' }).click();
      await page
        .getByText(/No hay cambios/)
        .first()
        .waitFor();
      assert.equal(posts.length, 3);
      await dialog.getByLabel('Descripción').fill('Gimnasio');
      await dialog.getByRole('button', { name: 'Guardar' }).click();
      await page.getByText('Enviado otra vez a revisión').waitFor();
      assert.deepEqual(posts[3], { endpoint: 'approvals/a', body: { version: 3, description: 'Gimnasio' } });
      await page.goto('https://local.test/debts');
      await page.getByText('Visible', { exact: true }).waitFor();
      assert.equal(await page.getByText('Debe ocultarse').count(), 0);
      await page.getByText('1 por aprobar').waitFor();
      await page.goto('https://local.test/settings');
      const panel = page.getByRole('region', { name: 'Asistente de Telegram' });
      const verifyNoLinkPrompt = async () => {
        assert.equal(await page.getByText('Generar código de vinculación', { exact: true }).count(), 0);
        assert.equal(await page.getByText('Falta vincular Telegram', { exact: true }).count(), 0);
        assert.equal(await panel.getByText(/vincula Telegram/i).count(), 0);
      };
      if (linkUnavailable) {
        await page
          .getByText(/Comprobando el vínculo con Telegram/)
          .first()
          .waitFor();
        await verifyNoLinkPrompt();
        delayLink();
        await page
          .getByText(/No se pudo comprobar el vínculo con Telegram/)
          .first()
          .waitFor();
        await verifyNoLinkPrompt();
        linkUnavailable = false;
        await page.getByRole('button', { name: 'Reintentar', exact: true }).first().click();
      }
      await page.getByText('Tu cuenta está vinculada a Telegram', { exact: true }).waitFor();
      await panel.getByText('Falta tu consentimiento').waitFor();
      await panel.getByText('PDF en el chat privado.', { exact: true }).waitFor();
      await panel.getByText(settings.config.retentionHours
        ? /durante los siguientes 15 minutos/ : /La retención está desactivada/).waitFor();
      await verifyNoLinkPrompt();
      await panel.getByRole('checkbox', { name: /Autorizo que el asistente/ }).check();
      await panel.getByRole('button', { name: 'Añadir alias' }).click();
      await panel.getByLabel('Alias 1', { exact: true }).fill('gym');
      await panel.getByLabel('Nombre en Eco 1', { exact: true }).fill('Gimnasio');
      assert.equal(await panel.getByText(/Completa el alias/).count(), 0);
      const screenshotStyle =
        '[class*="mobileHead"], [class*="tabBar"], .ant-message { visibility: hidden !important; }';
      await panel.screenshot({ path: resolve(output, 'eco-settings-' + width + '.png'), style: screenshotStyle });
      await panel.getByRole('button', { name: 'Guardar preferencias' }).click();
      await panel.getByText('Activo para ti').waitFor();
      assert.deepEqual(posts[4].body, {
        consent: true,
        compact: false,
        aliases: { gym: 'Gimnasio' },
        consentVersion: 'v1',
      });
      const savedHelp = panel.getByText('Consultas guardadas en Telegram', { exact: true });
      await savedHelp.click();
      for (const command of ['/guardar mensual', '/consulta mensual', '/memoria', '/olvidar mensual', '/herramientas'])
        await panel.getByText(command, { exact: true }).waitFor();
      await panel.getByText(/se borran las consultas guardadas allí/).waitFor();
      await panel.getByText('Calidad y mejoras').click();
      await panel.getByText('Preparar para Codex').click();
      const specLabel = 'Especificación de herramienta de solo lectura';
      for (const [label, value] of [
        [specLabel, toolDraft],
        ['Borrador de skill', '---\nname: prueba\n---'],
        ['Instrucciones para Codex', 'Probar en local'],
      ]) {
        const field = panel.getByRole('textbox', { name: label, exact: true });
        await field.waitFor();
        assert.equal(await field.inputValue(), value);
        assert.equal(await field.isEditable(), false);
        const bounds = await field.boundingBox();
        assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width + 1, label + ' debe caber en pantalla');
      }
      // La copia solo toca el portapapeles simulado de esta página.
      await page.evaluate(() => {
        Object.defineProperty(navigator, 'clipboard', {
          value: { writeText: async (value) => { window.testCopy = value; } },
        });
      });
      const copy = panel.getByRole('button', { name: 'Copiar ' + specLabel, exact: true });
      if (width <= 390) {
        const tap = await copy.boundingBox();
        assert.ok(tap.width >= 44 && tap.height >= 44);
      }
      await copy.click();
      assert.equal(await page.evaluate(() => window.testCopy), toolDraft);
      await panel.getByText('Métricas por versión', { exact: true }).click();
      for (const [, label] of outcomes) await panel.getByText(label, { exact: true }).waitFor();
      assert.equal(posts.length, 5, 'Consultar y copiar borradores no modifica propuestas');
      await panel.getByText(/Alertas e informes privados/).click();
      await panel
        .getByText(/Cada domingo envíame un resumen de mis gastos/)
        .first()
        .waitFor();
      await panel.screenshot({
        path: resolve(output, 'eco-settings-plus-' + width + '.png'),
        style: screenshotStyle,
      });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await panel.getByRole('button', { name: 'Editar', exact: true }).first().click();
      assert.equal(
        await panel.getByLabel('Editar instrucción').inputValue(),
        'Cada domingo envíame un resumen de mis gastos',
      );
      if (width <= 390) {
        const tap = await panel.getByRole('button', { name: 'Pausar', exact: true }).boundingBox();
        assert.ok(tap.height >= 44);
      }
      denied = true;
      await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
      await panel.getByText(/No se pudieron cargar tus alertas/).waitFor();
      await panel.getByText('Volver a cargar', { exact: true }).first().waitFor();
      assert.equal(await panel.getByText('Resumen semanal', { exact: true }).count(), 0);
      assert.equal(await panel.getByText('Preparar para Codex', { exact: true }).count(), 0);
      assert.equal(await panel.getByLabel('Editar instrucción').count(), 0);
      denied = false;
      await panel.getByText('Calidad y mejoras').click();
      await savedHelp.click();
      await panel.getByText(/Alertas e informes privados/).click();
      await panel.getByText('Ajustes de la organización', { exact: true }).click();
      await panel.getByLabel('Presupuesto mensual (USD)', { exact: true }).fill('2*3');
      await panel.getByText('Consumo y actividad').click();
      await panel.screenshot({
        path: resolve(output, 'eco-settings-admin-' + width + '.png'),
        style: screenshotStyle,
      });
      await panel.getByRole('button', { name: 'Guardar organización' }).click();
      await panel
        .getByText(/6.00 USD/)
        .first()
        .waitFor();
      assert.equal(posts[5].body.monthlyLimitMicros, 6000000);
      assert.deepEqual(posts[5].body.providers, {
        speech: 'voice',
        interpret: 'interpret',
        speechFallback: '',
        interpretFallback: '',
      });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await panel.getByText(/Grupos y temas autorizados/).click();
      await panel.getByRole('button', { name: /Activar modo dedicado en Grupo/ }).click();
      await page.getByRole('button', { name: 'Confirmar cambio' }).click();
      await panel.getByRole('button', { name: /Volver al modo normal en Grupo/ }).waitFor();
      await panel.getByText('Falta tu consentimiento').waitFor();
      assert.deepEqual(posts[6], { endpoint: 'assistant/routes/tema', body: { dedicated: true } });
      await panel.screenshot({
        path: resolve(output, 'eco-modo-dedicado-' + width + '.png'),
        style: screenshotStyle,
      });
      await panel.getByRole('button', { name: /Revocar Grupo/ }).click();
      await page.getByText(/Se borrarán las consultas guardadas en este destino/).waitFor();
      await page.getByRole('button', { name: 'Revocar', exact: true }).click();
      await panel.getByText('No hay temas autorizados para tu cuenta.').waitFor();
      assert.equal(posts[7].endpoint, 'assistant/routes/tema');
      await panel.getByRole('checkbox', { name: /Autorizo que el asistente/ }).check();
      await panel.getByRole('button', { name: 'Guardar preferencias' }).click();
      await panel.getByText('Activa el chat directo o conecta un grupo o tema').waitFor();
      await panel.getByRole('button', { name: 'Activar chat directo', exact: true }).click();
      await page.getByRole('button', { name: 'Confirmar activación' }).click();
      await panel.getByText('Activo para ti').waitFor();
      assert.deepEqual(posts[9], { endpoint: 'assistant/direct', body: { enabled: true, consentVersion: 'v3' } });
      const stop = panel.getByRole('button', { name: 'Desactivar chat directo' });
      if (!(await stop.isVisible())) await panel.getByText('Mis preferencias y privacidad').click();
      await stop.waitFor();
      await panel.screenshot({ path: resolve(output, 'eco-directo-' + width + '.png'), style: screenshotStyle });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await stop.click();
      await page.getByText(/Se eliminarán las alertas y consultas guardadas en el chat directo/).waitFor();
      await page.getByRole('button', { name: 'Confirmar desactivación' }).click();
      await panel.getByText('Activa el chat directo o conecta un grupo o tema').waitFor();
      assert.deepEqual(posts[10], { endpoint: 'assistant/direct', body: { enabled: false, consentVersion: 'v3' } });
      await panel.getByText('Clave de OpenAI', { exact: true }).click();
      const keyDialog = page.getByRole('dialog');
      await panel.getByRole('button', { name: 'Guardar clave' }).click();
      const keyInput = keyDialog.getByLabel('Nueva clave de OpenAI');
      await keyInput.waitFor();
      assert.equal(await keyInput.getAttribute('type'), 'password');
      await page.screenshot({
        path: resolve(output, 'eco-clave-' + width + '.png'),
        animations: 'disabled',
        style: '.ant-message { visibility: hidden !important; }',
      });
      await keyInput.fill('entrada incorrecta');
      await keyDialog.getByRole('button', { name: 'Confirmar guardado' }).click();
      await keyDialog.getByText(/Pega la clave completa/).waitFor();
      assert.equal(await keyInput.inputValue(), '');
      assert.equal(keyWrites, 0);
      await keyInput.fill(synthetic);
      await keyDialog.getByRole('button', { name: 'Confirmar guardado' }).click();
      await panel.getByRole('button', { name: 'Reemplazar clave' }).click();
      await keyInput.waitFor();
      assert.equal(await keyInput.inputValue(), '');
      await keyInput.fill(synthetic + '2');
      await keyDialog.getByRole('button', { name: 'Confirmar reemplazo' }).click();
      await keyDialog.waitFor({ state: 'hidden' });
      await panel.getByRole('button', { name: 'Quitar clave' }).click();
      assert.equal(await keyDialog.locator('input').count(), 0);
      await keyDialog.getByRole('button', { name: 'Confirmar eliminación' }).click();
      await panel.getByRole('button', { name: 'Guardar clave' }).waitFor();
      assert.equal(keyWrites, 3);
      assert.ok(
        await page.evaluate(
          (marker) =>
            ![document.body.innerText, JSON.stringify(localStorage), JSON.stringify(sessionStorage)].some((value) =>
              value.includes(marker),
            ),
          synthetic,
        ),
      );
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.goto('https://local.test/approvals');
      await page.getByText('Informe privado', { exact: true }).waitFor();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      const review = page.getByRole('button', { name: 'Corregir y aprobar' });
      const suggestion = dialog.getByRole('region', { name: 'Sugerencia del PDF' });
      const description = dialog.getByLabel('Descripción');
      const notes = dialog.getByLabel('Notas');
      const before = posts.length;
      assert.equal(pdfReads, 0, 'Las filas y los formularios del autor no descargan sugerencias');
      await review.first().click();
      await suggestion.waitFor();
      assert.equal(pdfReads, 1);
      assert.equal(await description.inputValue(), base.description);
      assert.equal(await notes.inputValue(), base.notes);
      assert.equal(await dialog.getByText(/Versión vieja del PDF/).count(), 0);
      assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth));
      await page.screenshot({ path: resolve(output, 'eco-approval-pdf-' + width + '.png'), animations: 'disabled' });
      await description.fill('Edición manual');
      await suggestion.getByRole('button', { name: 'Solo descripción' }).click();
      assert.equal(await description.inputValue(), pdf.description);
      assert.equal(await notes.inputValue(), base.notes);
      await dialog.getByRole('button', { name: 'Deshacer' }).click();
      assert.equal(await description.inputValue(), 'Edición manual');
      const useBoth = suggestion.getByRole('button', { name: 'Usar descripción y notas' });
      await useBoth.click();
      assert.equal(await description.inputValue(), pdf.description);
      assert.equal(await notes.inputValue(), pdf.notes);
      await notes.fill('Anotación posterior');
      await dialog.getByRole('button', { name: 'Deshacer' }).click();
      assert.equal(await notes.inputValue(), 'Anotación posterior');
      assert.equal(await description.inputValue(), 'Edición manual');
      await dialog.getByRole('button', { name: 'Cancelar' }).click();
      await dialog.waitFor({ state: 'hidden' });
      await review.nth(1).click();
      await dialog.waitFor();
      assert.equal(await suggestion.count(), 0);
      assert.equal(await description.inputValue(), 'Agua');
      assert.equal(pdfReads, 1);
      await dialog.getByRole('button', { name: 'Cancelar' }).click();
      await dialog.waitFor({ state: 'hidden' });
      await review.first().click();
      await suggestion.waitFor();
      assert.equal(await description.inputValue(), base.description);
      assert.equal(await notes.inputValue(), base.notes);
      await useBoth.click();
      assert.equal(posts.length, before);
      await dialog.getByRole('button', { name: 'Aprobar', exact: true }).click();
      await dialog.waitFor({ state: 'hidden' });
      assert.deepEqual(posts[before], { endpoint: 'approvals/a/approve',
        body: { version: base.version, edits: { description: pdf.description, notes: pdf.notes } } });
      assert.ok(await page.evaluate((value) =>
        !JSON.stringify([localStorage,sessionStorage]).includes(value), pdf.description));
      pdfOffline = width === 320;
      await page.reload();
      const pdfResponse = page.waitForResponse((res) => res.url().endsWith('/assistant/document-proposals'));
      await review.first().click();
      await pdfResponse;
      if (pdfOffline) {
        assert.equal(await suggestion.count(), 0);
        assert.ok(await description.isEditable());
        assert.ok(await dialog.getByRole('button', { name: 'Aprobar', exact: true }).isEnabled());
      } else {
        await suggestion.waitFor();
      }
      denied = true;
      await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
      await page.getByText(/Cambió tu acceso a Aprobaciones/).waitFor();
      assert.equal(await page.getByRole('dialog').count(), 0);
      assert.equal(await page.getByText('Informe privado', { exact: true }).count(), 0);
      assert.equal(await page.getByText(pdf.description, { exact: true }).count(), 0);
      await page.close();
      console.log(
        'OK',
        width,
        posts.map((p) => p.endpoint),
      );
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
