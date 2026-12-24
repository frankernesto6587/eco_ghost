import { ForbiddenException } from '@nestjs/common';
import { Prisma, Role } from '@prisma/client';
import { decideStatus, lockWriter, originFields } from './approval-policy';

const member = (role: Role, autoApprove = false, autoApproveLimits: Record<string, number> | null = null) => ({
  role,
  autoApprove,
  autoApproveLimits,
});
const mn = (amount: number) => ({ currency: 'MN', amount });
const usd = (amount: number) => ({ currency: 'USD', amount });

describe('decideStatus', () => {
  it.each([Role.OWNER, Role.ADMIN])('el aplazamiento de %s tiene prioridad sobre la aprobación por rol', (role) => {
    expect(decideStatus(member(role, true), [mn(1)], false, true)).toBe('PENDING');
    expect(decideStatus(member(role), [mn(400), usd(1)], false, true)).toBe('PENDING');
    expect(decideStatus(member(role), [mn(400), usd(1)])).toBe('APPROVED');
  });

  it.each([Role.OWNER, Role.ADMIN, Role.ACCOUNTANT])('IA siempre espera aprobación manual para %s', (role) => {
    expect(decideStatus(member(role, true), [mn(1)], true)).toBe('PENDING');
    expect(decideStatus(member(role, true, { MN: 1000, USD: 200 }), [mn(900), usd(100)], true)).toBe('PENDING');
  });

  it('el par conserva el origen en ambas piernas y la clave única en la cabecera', () => {
    const origin = { source: 'telegram' as const, telegramId: 1n, aiOperationId: 'a' };
    expect(originFields(origin)).toMatchObject({ source: 'telegram', aiAssisted: true, aiOperationId: 'a' });
    expect(originFields(origin, false)).toEqual({ source: 'telegram', aiAssisted: true });
    expect(originFields({ ...origin, aiOperationId: undefined }).aiAssisted).toBe(false);
  });

  it.each([[], [{ role: Role.VIEWER, telegramId: 1n }], [{ role: Role.ADMIN, telegramId: 2n }]])(
    'deniega escrituras sin permiso o vinculación actual (%#)', async (...rows) => {
      const db = { $queryRaw: jest.fn().mockResolvedValue(rows) } as unknown as Prisma.TransactionClient;
      await expect(lockWriter(db, 'o', 'u', 1n)).rejects.toBeInstanceOf(ForbiddenException);
    },
  );

  it('propietario y admin entran aprobados siempre', () => {
    expect(decideStatus(member(Role.OWNER), [mn(99_999_999)])).toBe('APPROVED');
    expect(decideStatus(member(Role.ADMIN), [usd(1)])).toBe('APPROVED');
  });

  it('contador sin autoconfirmar espera', () => {
    expect(decideStatus(member(Role.ACCOUNTANT), [mn(100)])).toBe('PENDING');
  });

  it('autoconfirmar sin topes: todo entra', () => {
    expect(decideStatus(member(Role.ACCOUNTANT, true), [mn(99_999_999)])).toBe('APPROVED');
    expect(decideStatus(member(Role.ACCOUNTANT, true, {}), [usd(99_999)])).toBe('APPROVED');
  });

  it('con topes: dentro del tope entra, por encima espera', () => {
    const carlos = member(Role.ACCOUNTANT, true, { USD: 5000, MN: 2_000_000 });
    expect(decideStatus(carlos, [mn(2_000_000)])).toBe('APPROVED');
    expect(decideStatus(carlos, [mn(2_000_001)])).toBe('PENDING');
    expect(decideStatus(carlos, [usd(4999)])).toBe('APPROVED');
  });

  it('una moneda sin tope espera aunque otras lo tengan', () => {
    const carlos = member(Role.ACCOUNTANT, true, { MN: 2_000_000 });
    expect(decideStatus(carlos, [usd(1)])).toBe('PENDING');
  });

  it('en un par, las dos piernas tienen que estar dentro de su tope', () => {
    const carlos = member(Role.ACCOUNTANT, true, { USD: 5000, MN: 2_000_000 });
    expect(decideStatus(carlos, [usd(5000), mn(1_950_000)])).toBe('APPROVED');
    expect(decideStatus(carlos, [usd(5000), mn(2_100_000)])).toBe('PENDING');
  });
});
