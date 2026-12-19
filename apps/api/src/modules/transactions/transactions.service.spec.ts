import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma, TransactionType } from '@prisma/client';
import { parseEntryDate } from '../../common/date-range.util';
import { UpdateTransactionDto } from './dto';
import { TransactionsService, TransactionWithRelations } from './transactions.service';

const cash = { id: 'cash', name: 'Efectivo', currency: 'MN', orgId: 'org', isActive: true };
const bank = { ...cash, id: 'bank', name: 'Banco' };
const usd = { ...cash, id: 'usd', name: 'Dólares', currency: 'USD' };
const category = { id: 'gym', name: 'Gimnasio', kind: 'EXPENSE', orgId: 'org' };

function setup(type: TransactionType = 'EXPENSE') {
  const dest = type === 'TRANSFER' ? bank : type === 'EXCHANGE' ? usd : null;
  const row = {
    orgId: 'org', type, version: 3, status: 'APPROVED', date: parseEntryDate('2026-11-02'),
    account: cash, accountId: cash.id, amount: 300000, description: 'Original', notes: null,
    categoryId: null, category: null, tags: [], projectId: null, debtId: null, deletedAt: null,
  };
  const head = {
    ...row, id: 'tx', linkedBy: null, linkedTransactionId: dest ? 'inc' : null,
    linkedTransaction: dest ? {
      ...row, id: 'inc', account: dest, accountId: dest.id, amount: dest === usd ? 600 : row.amount,
    } : null,
  } as unknown as TransactionWithRelations;
  const accounts = [cash, bank, usd];
  const write = jest.fn();
  const db = {
    organization: { findUnique: jest.fn().mockResolvedValue({ closedThrough: '2026-10' }) },
    account: {
      findMany: jest.fn(({ where }) => accounts.filter((a) => where.id.in.includes(a.id) && a.orgId === where.orgId)),
      findFirstOrThrow: jest.fn(({ where }) => accounts.find((a) => a.id === where.id)),
    },
    category: { findFirst: jest.fn().mockResolvedValue(category), findFirstOrThrow: jest.fn().mockResolvedValue(category) },
    transaction: {
      findFirst: jest.fn().mockResolvedValue(head),
      findUniqueOrThrow: jest.fn().mockResolvedValue(head),
      aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 70000 } }),
      update: write, updateMany: write,
    },
    debt: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'debt', orgId: 'org', currency: 'MN', type: 'PAYABLE', approvalStatus: 'APPROVED', totalAmount: 100000,
      }),
      update: write,
    },
    $queryRaw: write, $executeRaw: write,
  };
  const tx = db as unknown as Prisma.TransactionClient;
  const service = new TransactionsService({} as never, {} as never, {} as never, {} as never);
  const preview = (dto: UpdateTransactionDto) => service.previewEdits(tx, head.orgId, head, dto);
  return { head, db, tx, write, preview, service };
}

describe('Correcciones de movimientos aprobados', () => {
  it('proyecta campos y relaciones sin tocar el gasto original ni escribir en la base', async () => {
    const { head, db, preview, write } = setup();
    const original = structuredClone(head);
    const dto = {
      amount: 350000, accountId: bank.id, categoryId: category.id, description: 'Gym',
      notes: 'Dos cuotas', date: '2026-11-03',
    };
    const result = await preview(dto);
    expect(result).toMatchObject({
      ...dto, date: parseEntryDate(dto.date), account: bank, category, version: 3, status: 'APPROVED',
    });
    expect(db.transaction.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { orgId: 'org', id: 'tx', version: 3, deletedAt: null, status: 'APPROVED' },
    }));
    expect(head).toEqual(original);
    expect(write).not.toHaveBeenCalled();
  });

  it('distingue quitar la categoría de conservarla y valida también la categoría anterior', async () => {
    const { head, db, preview } = setup();
    Object.assign(head, { category, categoryId: category.id });
    await expect(preview({ categoryId: null } as unknown as UpdateTransactionDto))
      .resolves.toMatchObject({ category: null, categoryId: null });
    db.category.findFirst.mockResolvedValue({ ...category, kind: 'INCOME' });
    await expect(preview({ notes: 'Cambio' })).rejects.toThrow('categoría de ingreso');
  });

  it('comparte importes y campos comunes con la escritura de ambas partes de una transferencia', async () => {
    const { head, db, tx, preview, write, service } = setup('TRANSFER');
    const dto = { amount: 1234, notes: 'Banco', date: '2026-11-05' };
    const result = await preview(dto);
    const data = { ...dto, date: parseEntryDate(dto.date) };
    expect(result).toMatchObject({ ...data, linkedTransaction: { ...data, account: bank } });
    expect(write).not.toHaveBeenCalled();
    db.transaction.findFirst.mockResolvedValueOnce(head.linkedTransaction);
    await service.applyEdits(tx, 'org', head, dto);
    expect(write.mock.calls).toEqual([
      [{ where: { id: 'tx' }, data: { ...data, accountId: cash.id } }],
      [{ where: { id: 'inc' }, data: { ...data, accountId: bank.id } }],
    ]);
  });

  it('conserva la edición directa de etiquetas y proyectos sobre una cuenta histórica', async () => {
    const { head, db, tx, write, service } = setup();
    Object.assign(db, {
      project: { findFirst: jest.fn().mockResolvedValue({ id: 'p' }) },
      tag: { count: jest.fn().mockResolvedValue(1) },
    });
    head.account = { ...head.account, isActive: false };
    await service.applyEdits(tx, 'org', head, { projectId: 'p', tagIds: ['gym'], description: 'Cuota' });
    expect(db.account.findMany).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledWith({
      where: { id: 'tx' },
      data: { projectId: 'p', description: 'Cuota', tags: { deleteMany: {}, create: [{ tagId: 'gym' }] } },
    });
  });

  it('proyecta el cambio con las dos cuentas y los dos importes, sin intercambiar monedas', async () => {
    const { preview, write } = setup('EXCHANGE');
    await expect(preview({ accountId: usd.id, toAccountId: bank.id, amount: 1500, toAmount: 750000 }))
      .resolves.toMatchObject({
        account: usd, amount: 1500, linkedTransaction: { account: bank, accountId: bank.id, amount: 750000 },
      });
    await expect(preview({ toAccountId: bank.id })).rejects.toThrow('different currencies');
    expect(write).not.toHaveBeenCalled();
  });

  it('rechaza pares incompatibles, cuentas ajenas y cuentas archivadas aunque no cambien', async () => {
    const { preview, db, write } = setup('TRANSFER');
    await expect(preview({ toAmount: 5 })).rejects.toBeInstanceOf(BadRequestException);
    await expect(preview({ toAccountId: usd.id })).rejects.toThrow('same currency');
    await expect(preview({ toAccountId: 'otra-org' })).rejects.toThrow('organization');
    db.account.findMany.mockReturnValueOnce([cash, { ...bank, isActive: false }]);
    await expect(preview({ notes: 'Cambio' })).rejects.toThrow('archived');
    expect(write).not.toHaveBeenCalled();
  });

  it('comprueba la fecha propuesta, las originales del par y la versión aprobada', async () => {
    const { preview, head, db, write } = setup('TRANSFER');
    await expect(preview({ date: '2026-10-31' })).rejects.toBeInstanceOf(ConflictException);
    head.linkedTransaction!.date = parseEntryDate('2026-10-31');
    await expect(preview({ date: '2026-11-15' })).rejects.toThrow('cerrado');
    db.transaction.findFirst.mockResolvedValueOnce(null);
    await expect(preview({ amount: 123 })).rejects.toThrow('cambiado');
    expect(write).not.toHaveBeenCalled();
  });

  it('comprueba el cupo de pago y el mínimo de la apertura sin recalcular la deuda', async () => {
    const { head, preview, db, write } = setup();
    head.debtId = 'debt';
    await expect(preview({ amount: 30000 })).resolves.toMatchObject({ amount: 30000 });
    expect(db.transaction.aggregate.mock.calls[0][0].where).toMatchObject({
      orgId: 'org', debtId: 'debt', id: { not: 'tx' },
      OR: [{ status: 'APPROVED' }, { status: 'PENDING' }],
    });
    await expect(preview({ amount: 30001 })).rejects.toThrow('supera');
    await expect(preview({ amount: 30000, accountId: usd.id })).rejects.toThrow('in MN');
    head.type = 'INCOME';
    await expect(preview({ amount: 69999 })).rejects.toThrow('importe inicial');
    await expect(preview({ amount: 70000 })).resolves.toMatchObject({ amount: 70000 });
    expect(write).not.toHaveBeenCalled();
  });

  it.each([
    { amount: 0 }, { amount: null }, { amount: 0.5 }, { categoryId: '' }, { toAccountId: '' },
    { type: 'INCOME' }, { tagIds: ['a'] }, { status: 'PENDING' },
  ])(
    'rechaza una propuesta fuera del contrato %o', async (dto) => {
      const { preview, write } = setup();
      await expect(preview(dto as UpdateTransactionDto)).rejects.toBeInstanceOf(BadRequestException);
      expect(write).not.toHaveBeenCalled();
    },
  );
});
