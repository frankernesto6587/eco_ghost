import { App, Button, TreeSelect } from 'antd';
import { X } from 'lucide-react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { DeleteTransactionsButton } from './DeleteTransactionsButton';
import { usePermissions } from '@/hooks/usePermissions';
import { invalidateMoneyQueries } from '@/lib/invalidateMoney';
import { isFlow, isPair } from '@/lib/movements';
import { formatAmount } from '@/lib/formatters';
import { categoriesFor, flattenCategories } from '@/lib/categoryTree';
import { transactionsService, type Transaction } from '@/services/transactions.service';
import type { Category } from '@/services/categories.service';
import s from './BulkActions.module.css';

interface Props {
  selected: Transaction[];
  categories: Category[];
  onClear: () => void;
}

export function BulkActions({ selected, categories, onClear }: Props) {
  const queryClient = useQueryClient();
  const { message } = App.useApp();
  const { canEditTx } = usePermissions();
  const ids = selected.map((t) => t.id);
  const types = [...new Set(selected.map((t) => t.type))];
  const options = flattenCategories(categories.filter((c) => types.every((type) => categoriesFor([c], type).length)));
  const assign = useMutation({
    mutationFn: (categoryId: string) => transactionsService.bulkUpdate(ids, { categoryId }),
    onSuccess: () => {
      message.success('Categoría asignada');
      invalidateMoneyQueries(queryClient);
      onClear();
    },
    onError: () => message.error('No se pudo asignar la categoría'),
  });
  const totals: Record<string, { income: number; expense: number }> = {};
  for (const tx of selected.filter(isFlow)) {
    const values = totals[tx.account.currency] ??= { income: 0, expense: 0 };
    if (tx.type === 'INCOME') values.income += tx.amount;
    else values.expense += tx.amount;
  }

  return (
    <div className={s.bar}>
      <strong>{selected.length} {selected.length === 1 ? 'seleccionada' : 'seleccionadas'}</strong>
      <div className={s.totals}>
        {Object.entries(totals).map(([currency, { income, expense }]) => (
          <span key={currency} title="Ingresos menos gastos aprobados de la selección">
            {currency} &nbsp;+{formatAmount(income)} − {formatAmount(expense)} = <b>{formatAmount(income - expense, true)}</b>
          </span>
        ))}
      </div>
      <div className={s.actions}>
        {!types.some(isPair) && (
          <TreeSelect style={{ minWidth: 0, width: 190 }} value={undefined}
            showSearch treeNodeFilterProp="name" placeholder="Asignar categoría" allowClear={false}
            disabled={assign.isPending} loading={assign.isPending} treeData={options}
            onChange={(categoryId?: string) => { if (categoryId) assign.mutate(categoryId); }} />
        )}
        {canEditTx && <DeleteTransactionsButton ids={ids} onDeleted={onClear} />}
        <Button aria-label="Deseleccionar" icon={<X size={16} />} onClick={onClear} />
      </div>
    </div>
  );
}
