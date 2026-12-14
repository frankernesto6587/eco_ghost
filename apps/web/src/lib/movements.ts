import type { DashboardTransaction, TransactionLeg } from '@ecoghost/shared';

export const typeLabels = {
  INCOME: 'Ingreso',
  EXPENSE: 'Gasto',
  TRANSFER: 'Transferencia',
  EXCHANGE: 'Cambio',
} as const;

export const typeOptions = Object.entries(typeLabels).map(([value, label]) => ({ value, label }));

export function isPair(type: string) {
  return type === 'TRANSFER' || type === 'EXCHANGE';
}

/** La API puede devolver la entrada cuando se filtra solo por la cuenta destino. */
export function legs(tx: DashboardTransaction): { origin: TransactionLeg; destination: TransactionLeg | null } {
  if (tx.linkedBy) return { origin: tx.linkedBy, destination: tx };
  return { origin: tx, destination: tx.linkedTransaction ?? null };
}

export function movementLabel(tx: DashboardTransaction) {
  if (tx.debtId) return 'Deuda';
  if (tx.category?.isAdjustment) return 'Ajuste';
  if (isPair(tx.type)) return typeLabels[tx.type];
  return tx.category?.name ?? 'Sin categoría';
}

export function accountLabel(tx: DashboardTransaction) {
  const { origin, destination } = legs(tx);
  return destination ? origin.account.name + ' → ' + destination.account.name : origin.account.name;
}

/** El flujo excluye pares, deudas, ajustes y pendientes, igual que el resumen de la API. */
export function isFlow(tx: DashboardTransaction) {
  return tx.status === 'APPROVED' && !tx.debtId && !tx.category?.isAdjustment && !isPair(tx.type);
}

export function currencyOrder(currencies: string[], preferred?: string) {
  return [...new Set(currencies)].sort((a, b) => a === preferred ? -1 : b === preferred ? 1 : a.localeCompare(b));
}
