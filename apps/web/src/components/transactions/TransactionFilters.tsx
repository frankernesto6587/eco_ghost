import { useState } from 'react';
import { Button, Checkbox, Drawer, Select, TreeSelect } from 'antd';
import { Check, X } from 'lucide-react';
import dayjs from 'dayjs';
import { PeriodPicker } from '@/components/common/PeriodPicker';
import { useIsMobile } from '@/hooks/useIsMobile';
import { flattenCategories } from '@/lib/categoryTree';
import type { ResolvedAnalyticsRange } from '@/lib/dateRanges';
import { formatRangeLabel } from '@/lib/formatters';
import { typeOptions } from '@/lib/movements';
import type { Account } from '@/services/accounts.service';
import type { Category } from '@/services/categories.service';
import type { StoredFilters } from '@/store/ui.store';
import css from './TransactionFilters.module.css';

interface Props {
  filters: StoredFilters;
  accounts: Account[];
  categories: Category[];
  onChange: (value: Partial<StoredFilters>) => void;
}

export const emptyFilters = {
  types: [], accountIds: [], categoryIds: [], uncategorized: false,
  currency: undefined, dateFrom: null, dateTo: null,
};

export function periodOf(filters: StoredFilters): ResolvedAnalyticsRange | null {
  if (!filters.dateFrom || !filters.dateTo) return null;
  return { from: dayjs(filters.dateFrom).format('YYYY-MM-DD'), to: dayjs(filters.dateTo).format('YYYY-MM-DD') };
}

export function filterCount(filters: StoredFilters) {
  return [filters.dateFrom, filters.types.length, filters.currency, filters.accountIds.length,
    filters.uncategorized || filters.categoryIds.length].filter(Boolean).length;
}

export function filterFromUrl(search: string): Partial<StoredFilters> {
  const params = new URLSearchParams(search);
  const ids = (key: string) => params.get(key)?.split(',').filter(Boolean) ?? [];
  const uncategorized = params.get('uncategorized') === 'true';
  const from = params.get('from');
  const to = params.get('to');
  const hasRange = from && to && dayjs(from).isValid() && dayjs(to).isValid();
  return {
    types: ids('type').filter((type) => typeOptions.some((o) => o.value === type)),
    accountIds: ids('accountId'),
    currency: params.get('currency') || undefined,
    categoryIds: uncategorized ? [] : ids('categoryId'),
    uncategorized,
    dateFrom: hasRange ? from : null,
    dateTo: hasRange ? to : null,
  };
}

export function FilterDrawer({ filters, accounts, categories, onChange, onClose }: Props & { onClose: () => void }) {
  const [draft, setDraft] = useState(filters);
  const mobile = useIsMobile();
  const currencies = [...new Set(accounts.map((a) => a.currency))].sort();
  const change = (patch: Partial<StoredFilters>) => setDraft((prev) => ({ ...prev, ...patch }));

  return (
    <Drawer title="Filtros" open onClose={onClose} width={410} placement={mobile ? 'bottom' : 'right'} height="90dvh"
      footer={(
        <div className={css.footer}>
          <Button onClick={() => change(emptyFilters)}>Limpiar</Button>
          <Button type="primary" onClick={() => { onChange(draft); onClose(); }}>Aplicar filtros</Button>
        </div>
      )}>
      <div className={css.body}>
        <div className={css.field}>
          Período
          <PeriodPicker allowAll value={periodOf(draft)} onChange={(value) => change({ dateFrom: value?.from ?? null, dateTo: value?.to ?? null })} />
        </div>
        <div className={css.field}>
          Tipo de transacción
          <div className={css.types}>
            {typeOptions.map(({ label, value }) => {
              const active = draft.types.includes(value);
              return (
                <button key={value} type="button" aria-pressed={active} onClick={() => change({
                  types: active ? draft.types.filter((v) => v !== value) : [...draft.types, value],
                })}>
                  {active && <Check size={14} />}{label}
                </button>
              );
            })}
          </div>
        </div>
        <div className={css.field}>
          <label htmlFor="filter-account">Cuenta</label>
          <Select id="filter-account" mode="multiple" allowClear showSearch optionFilterProp="label"
            placeholder="Todas las cuentas" value={draft.accountIds} onChange={(accountIds) => change({ accountIds })}
            options={accounts.map((a) => ({ value: a.id, label: `${a.name} (${a.currency})` }))} />
        </div>
        <div className={css.field}>
          <label htmlFor="filter-currency">Moneda</label>
          <Select id="filter-currency" allowClear placeholder="Todas las monedas"
            value={draft.currency} onChange={(currency) => change({ currency })}
            options={currencies.map((value) => ({ value, label: value }))} />
        </div>
        <div className={css.field}>
          <label htmlFor="filter-category">Categoría</label>
          <TreeSelect id="filter-category" treeData={flattenCategories(categories)} treeCheckable
            showSearch treeNodeFilterProp="name" allowClear treeDefaultExpandAll showCheckedStrategy={TreeSelect.SHOW_ALL}
            placeholder="Todas las categorías" value={draft.categoryIds} disabled={draft.uncategorized}
            onChange={(categoryIds: string[]) => change({ categoryIds, uncategorized: false })} />
          <Checkbox checked={draft.uncategorized} onChange={(e) => change({ uncategorized: e.target.checked, categoryIds: [] })}>
            Solo sin categoría
          </Checkbox>
        </div>
      </div>
    </Drawer>
  );
}

function findCategory(categories: Category[], id: string): string | undefined {
  for (const category of categories) {
    if (category.id === id) return category.name;
    const child = category.children?.length && findCategory(category.children, id);
    if (child) return child;
  }
}

export function FilterTags({ filters, accounts, categories, onChange }: Props) {
  const range = periodOf(filters);
  const tags: { name: string; remove: Partial<StoredFilters> }[] = [];
  if (range) tags.push({ name: formatRangeLabel(range.from, range.to), remove: { dateFrom: null, dateTo: null } });
  if (filters.currency) tags.push({ name: filters.currency, remove: { currency: undefined } });
  for (const type of filters.types) {
    tags.push({ name: typeOptions.find((o) => o.value === type)?.label ?? type, remove: { types: filters.types.filter((v) => v !== type) } });
  }
  if (filters.accountIds.length) tags.push({
    name: filters.accountIds.length > 1 ? `${filters.accountIds.length} cuentas` :
      accounts.find((a) => a.id === filters.accountIds[0])?.name ?? 'Una cuenta',
    remove: { accountIds: [] },
  });
  if (filters.uncategorized) tags.push({ name: 'Sin categoría', remove: { uncategorized: false } });
  else if (filters.categoryIds.length) tags.push({
    name: filters.categoryIds.length > 1 ? `${filters.categoryIds.length} categorías` :
      findCategory(categories, filters.categoryIds[0]) ?? 'Una categoría',
    remove: { categoryIds: [] },
  });

  if (!tags.length) return null;
  return (
    <div className={css.tags}>
      {tags.map(({ name, remove }) => (
        <button key={JSON.stringify(Object.keys(remove)) + name} type="button" aria-label={'Quitar filtro ' + name} onClick={() => onChange(remove)}>
          <span>{name}</span><X size={14} />
        </button>
      ))}
      {tags.length > 1 && <button type="button" className={css.clear} onClick={() => onChange(emptyFilters)}>Limpiar filtros</button>}
    </div>
  );
}
