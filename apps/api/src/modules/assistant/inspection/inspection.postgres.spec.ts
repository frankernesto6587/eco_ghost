import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditService } from '../../audit/audit.service';
import { TelegramNotificationsService } from '../../telegram/telegram-notifications.service';
import { TransactionsService } from '../../transactions/transactions.service';
import { ValuationService } from '../../valuation/valuation.service';
import { Access, Configuration } from '../configuration';
import { InspectionService } from './inspection.service';

const url = process.env.ECO_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;

suite('Conciliación conjunta sobre PostgreSQL', () => {
  it('suma solo los saldos elegidos y analiza un pago de divisa con un gasto omitido, sin escrituras', async () => {
    const endpoint = new URL(url!);
    if (!['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname) || !endpoint.pathname.endsWith('_test')) {
      throw new Error('Se requiere una base PostgreSQL local de pruebas.');
    }
    const db = new PrismaService({ datasourceUrl: url });
    const orgId = randomUUID();
    const userId = randomUUID();
    const actor = { orgId, userId, role: 'OWNER', consent: true } as Access;
    const config = new Configuration(db);
    jest.spyOn(config, 'recheck').mockResolvedValue(actor);
    const service = new InspectionService(config);
    const notifications = { notify: jest.fn(), notifyPending: jest.fn() } as unknown as TelegramNotificationsService;
    const ledger = new TransactionsService(db, notifications, new AuditService(db), new ValuationService(db));
    const date = new Date(Date.now() - 86400000).toISOString();
    const account = (name: string, currency = 'MN') => db.account.create({ data: { orgId, name, type: 'CASH', currency } });
    try {
      await db.organization.create({ data: { id: orgId, slug: orgId, name: 'Prueba de arqueo' } });
      await db.user.create({ data: { id: userId, name: 'QA', email: userId + '@example.invalid',
        memberships: { create: { orgId, role: 'OWNER' } } } });
      const [box, pocket, usd, other] = await Promise.all([
        account('Caja'), account('Bolsillo'), account('Divisas', 'USD'), account('Ajena al conteo'),
      ]);
      const seed = { accountId: box.id, type: 'INCOME' as const, date, description: 'Fondo' };
      await ledger.create(orgId, userId, { ...seed, amount: 8_500_000 });
      await ledger.create(orgId, userId, { ...seed, accountId: pocket.id, amount: 410_000 });
      await ledger.create(orgId, userId, { ...seed, accountId: other.id, amount: 9_999_900 });
      await ledger.create(orgId, userId, {
        ...seed, type: 'EXPENSE', amount: 4_200_000, description: 'Pago de dólares a Mari',
      });
      await ledger.create(orgId, userId, {
        ...seed, type: 'EXCHANGE', amount: 4_210_000, description: 'Compra USD Mary', toAccountId: usd.id, toAmount: 10000,
      });
      await ledger.create(orgId, userId, {
        ...seed, type: 'TRANSFER', amount: 60000, description: 'Transferencia interna', toAccountId: pocket.id,
      });
      await db.transaction.create({ data: {
        ...seed, orgId, createdBy: userId, status: 'PENDING', type: 'EXPENSE', amount: 90000, description: 'Por revisar',
      } });
      await db.cashCount.create({ data: {
        accountId: box.id, orgId, denominations: {}, countedTotal: 1000, systemBalance: 1000, difference: 0, date: new Date(),
      } });
      const state = async () => ({
        movements: await db.transaction.findMany({ where: { orgId }, orderBy: { id: 'asc' } }),
        logs: await db.auditLog.count({ where: { orgId } }),
        counts: await db.cashCount.count({ where: { orgId } }),
      });
      const before = await state();
      const report = await service.inspect(actor, 'Tengo 6000 MN entre Caja y Bolsillo y faltan más de 40000 MN por anotar, revisa duplicados');
      expect(report).toContain('Caja · 300.00 MN');
      expect(report).toContain('Bolsillo · 4700.00 MN');
      expect(report).toContain('Saldo registrado actual · 5000.00 MN');
      expect(report).toContain('Físico indicado · 6000.00 MN');
      expect(report).toContain('Libro menos físico · -1000.00 MN');
      expect(report).toContain('Gasto por justificar · 41000.00 MN');
      expect(report).toContain('Compatible con tu estimación');
      expect(report).toContain('Pendientes sin contabilizar · 1');
      expect(report).not.toMatch(/Transferencia interna|Ajena al conteo|100\.00 USD/);
      expect(await service.inspect(actor, 'Conté 6000 MN entre Caja y Divisas')).toContain('una sola moneda');
      expect(await state()).toEqual(before);
    } finally {
      await db.organization.deleteMany({ where: { id: orgId } });
      await db.user.deleteMany({ where: { id: userId } });
      await db.$disconnect();
    }
  }, 20000);
});
