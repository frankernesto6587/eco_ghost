import dayjs from 'dayjs';
import { legs, typeLabels } from '@/lib/movements';
import type { Transaction } from '@/services/transactions.service';

function cell(value: string) {
  // Los textos los introducen usuarios. Evita fórmulas al abrir el CSV en una hoja de cálculo.
  const plain = /^[\s]*[=+@-]/.test(value) ? "'" + value : value;
  return '"' + plain.replace(/"/g, '""') + '"';
}

export function exportTransactionPage(rows: Transaction[]) {
  const headers = ['Fecha', 'Tipo', 'Descripción', 'Importe', 'Moneda', 'Cuenta', 'Categoría', 'Notas', 'Cuenta destino', 'Importe destino', 'Moneda destino', 'Estado'];
  const data = rows.map((tx) => {
    const { origin, destination } = legs(tx);
    return [
      dayjs(tx.date).format('YYYY-MM-DD HH:mm'), typeLabels[tx.type], tx.description,
      (origin.amount / 100).toFixed(2), origin.account.currency, origin.account.name,
      tx.category?.name ?? '', tx.notes ?? '', destination?.account.name ?? '',
      destination ? (destination.amount / 100).toFixed(2) : '', destination?.account.currency ?? '', tx.status,
    ];
  });
  const csv = [headers, ...data].map((row) => row.map(cell).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `transacciones-${dayjs().format('YYYY-MM-DD')}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}
