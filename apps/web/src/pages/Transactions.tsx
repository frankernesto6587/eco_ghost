import { Fragment, useEffect, useRef, useState } from 'react';
import { App, Checkbox, Dropdown, Grid, Pagination, Spin, type MenuProps } from 'antd';
import {
  ArrowDown, ArrowUp, ArrowUpDown, CheckCheck, ChevronDown, Download, Ellipsis,
  ListChecks, Plus, ReceiptText, RotateCcw, Search, SlidersHorizontal, Trash2, X,
} from 'lucide-react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import dayjs from 'dayjs';

import { transactionsService, type Transaction, type TransactionFilters } from '@/services/transactions.service';
import { accountsService } from '@/services/accounts.service';
import { categoriesService } from '@/services/categories.service';
import { invalidateMoneyQueries } from '@/lib/invalidateMoney';
import { movementDay } from '@/lib/movements';
import { requiresApprovalScreen } from '@/lib/approvals';
import { normalizeAmountInput } from '@/lib/formatters';
import { exportTransactionPage } from '@/lib/transactionCsv';
import { usePermissions } from '@/hooks/usePermissions';
import { useAuthStore, useUIStore } from '@/store';
import type { StoredFilters } from '@/store/ui.store';
import { QueryError } from '@/components/feedback';
import { PeriodPicker } from '@/components/common/PeriodPicker';
import { MovementRow } from '@/components/transactions/MovementRow';
import {
  emptyFilters, filterCount, filterFromUrl, FilterDrawer, FilterTags, periodOf,
} from '@/components/transactions/TransactionFilters';
import { Summary } from '@/components/transactions/TransactionSummary';
import { BulkActions } from '@/components/transactions/BulkActions';
import TransactionDrawer, { type TransactionDialog } from '@/components/transactions/TransactionDrawer';
import w from '@/components/common/Workspace.module.css';
import r from '@/components/transactions/MovementRow.module.css';
import s from './Transactions.module.css';

const sortLabels: Record<string, string> = {
  date: 'Fecha', createdAt: 'Registro', description: 'Descripción', amount: 'Importe',
};

function paramsFor(filters: StoredFilters, search: string): TransactionFilters {
  const range = periodOf(filters);
  const params: TransactionFilters = {};
  if (filters.types.length) params.type = filters.types.join(',');
  if (filters.accountIds.length) params.accountId = filters.accountIds.join(',');
  if (filters.uncategorized) params.uncategorized = true;
  else if (filters.categoryIds.length) params.categoryId = filters.categoryIds.join(',');
  if (filters.currency) params.currency = filters.currency;
  if (range) {
    params.from = dayjs(range.from).startOf('day').toISOString();
    params.to = dayjs(range.to).endOf('day').toISOString();
  }
  // También permite pegar los importes tal como aparecen en la tabla (1,250.00).
  if (search) {
    const amount = normalizeAmountInput(search.replace(/^[+−-]/, ''));
    params.search = /^\d+(\.\d{1,2})?$/.test(amount) ? amount : search;
  }
  return params;
}

function dayLabel(date: string) {
  const day = dayjs(date);
  if (day.isSame(dayjs(), 'day')) return 'Hoy · ' + day.format('D MMM');
  if (day.isSame(dayjs().subtract(1, 'day'), 'day')) return 'Ayer · ' + day.format('D MMM');
  return day.format(day.isSame(dayjs(), 'year') ? 'dddd D MMM' : 'D MMM YYYY');
}

export default function TransactionsPage() {
  const { message, modal } = App.useApp();
  const queryClient = useQueryClient();
  const { canWrite, canEditTx, canManageMembers } = usePermissions();
  const orgId = useAuthStore((state) => state.currentOrg?.id);
  const userId = useAuthStore((state) => state.user?.id);
  const { pageSize, setPageSize, txFilters: filters, setTxFilters } = useUIStore();
  const { sortBy, sortOrder } = filters;
  const location = useLocation();
  const navigate = useNavigate();
  const wide = !!Grid.useBreakpoint().lg;
  const [viewDeleted, setDeleted] = useState(false);
  const [dialog, setDialog] = useState<TransactionDialog | null>(null);
  const [page, setPage] = useState(1);
  const [searchText, setSearchText] = useState('');
  const [search, setSearch] = useState('');
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const searchRef = useRef<HTMLInputElement>(null);
  const ledgerRef = useRef<HTMLElement>(null);
  const { data: accounts, isError: accountsError } = useQuery({ queryKey: ['accounts', orgId], queryFn: accountsService.getAll });
  const canCreate = canWrite && !viewDeleted && !!accounts?.length;

  function clearSelection() {
    setSelected([]);
    setSelecting(false);
  }

  function applyFilters(patch: Partial<StoredFilters>) {
    setPage(1);
    clearSelection();
    setTxFilters(patch);
  }

  // Los enlaces desde Panel y Análisis describen el conjunto completo a revisar.
  useEffect(() => {
    if (!location.search) return;
    setTxFilters(filterFromUrl(location.search));
    setPage(1);
    setSearch('');
    setSearchText('');
    clearSelection();
    setDeleted(false);
    navigate('/transactions', { replace: true });
  }, [location.search, navigate, setTxFilters]);

  useEffect(() => {
    if (searchText.trim() === search) return;
    const timer = window.setTimeout(() => {
      setPage(1);
      setSearch(searchText.trim());
      clearSelection();
    }, searchText.trim() ? 280 : 0);
    return () => window.clearTimeout(timer);
  }, [searchText, search]);

  useEffect(() => {
    function shortcut(e: KeyboardEvent) {
      if (dialog || filtersOpen || e.ctrlKey || e.metaKey || e.altKey || document.querySelector('[role="dialog"]')) return;
      const target = e.target as HTMLElement;
      if (target.closest('input,textarea,select,[contenteditable]')) {
        if (e.key === 'Escape' && target === searchRef.current) target.blur();
        return;
      }
      if (e.key === 'n' && canCreate) {
        e.preventDefault();
        setDialog('create');
      } else if (e.key === '/') {
        e.preventDefault();
        searchRef.current?.focus();
      } else if (e.key === 'Escape') clearSelection();
    }
    document.addEventListener('keydown', shortcut);
    return () => document.removeEventListener('keydown', shortcut);
  }, [canCreate, dialog, filtersOpen]);

  const params = paramsFor(filters, search);
  const listParams = { ...params, page, limit: pageSize, sortBy, sortOrder, deleted: viewDeleted || undefined };
  const list = useQuery({
    queryKey: ['transactions', orgId, listParams],
    queryFn: () => transactionsService.getAll(listParams),
    enabled: !location.search,
  });
  const summary = useQuery({
    queryKey: ['transactions-summary', orgId, params],
    queryFn: () => transactionsService.getSummary(params),
    enabled: !viewDeleted && !location.search,
  });
  const { data: categories = [] } = useQuery({ queryKey: ['categories', orgId], queryFn: categoriesService.getAll });
  const rows = list.data?.data ?? [];
  const total = list.data?.meta.total ?? 0;
  const pages = list.data?.meta.totalPages;
  const active = filterCount(filters);
  const hasSearch = !!search || !!searchText.trim();
  const groupDays = !wide && sortBy === 'date';

  // Volver a una página existente al eliminar o reclasificar su última fila.
  useEffect(() => {
    if (pages !== undefined && page > Math.max(1, pages)) {
      setPage(Math.max(1, pages));
      clearSelection();
    }
  }, [page, pages]);

  const restore = useMutation({
    mutationFn: (id: string) => transactionsService.restore(id),
    onSuccess: () => {
      message.success('Transacción restaurada');
      invalidateMoneyQueries(queryClient);
    },
    onError: () => message.error('No se pudo restaurar la transacción'),
  });

  function confirmRestore(tx: Transaction) {
    modal.confirm({
      title: 'Restaurar transacción', content: tx.description,
      okText: 'Restaurar', cancelText: 'Cancelar', onOk: () => restore.mutate(tx.id),
    });
  }

  const selectable = (tx: Transaction) => !viewDeleted && !requiresApprovalScreen(tx) && (
    canEditTx || (canWrite && tx.createdBy === userId && tx.status !== 'APPROVED')
  );
  const eligible = rows.filter(selectable);
  const selection = eligible.filter((tx) => selected.includes(tx.id));
  const showChecks = eligible.length > 0 && (wide || selecting || selection.length > 0);
  const allSelected = eligible.length > 0 && selection.length === eligible.length;
  const selectAll = (
    <Checkbox aria-label="Seleccionar esta página" className={r.check} checked={allSelected}
      indeterminate={selection.length > 0 && !allSelected}
      onChange={() => setSelected(allSelected ? [] : eligible.map((tx) => tx.id))} />
  );

  const changeSort = (field: string) => applyFilters({
    sortBy: field, sortOrder: field === sortBy && sortOrder === 'desc' ? 'asc' : 'desc',
  });

  function sortHeading(field: string, label: string) {
    return (
      <button type="button" onClick={() => changeSort(field)} aria-pressed={sortBy === field}
        aria-label={'Ordenar por ' + sortLabels[field].toLowerCase()}>
        {label}
        {sortBy === field && (sortOrder === 'asc' ? <ArrowUp size={13} /> : <ArrowDown size={13} />)}
      </button>
    );
  }

  function toggleDeleted() {
    setDeleted(!viewDeleted);
    clearSelection();
    setPage(1);
  }

  const moreItems: MenuProps['items'] = [
    ...(!viewDeleted && !wide && eligible.length ? [{
      key: 'select', icon: <ListChecks size={16} />, label: 'Seleccionar varias', onClick: () => setSelecting(true),
    }] : []),
    ...(!viewDeleted && !wide ? [{
      key: 'csv', icon: <Download size={16} />, label: 'Exportar página en CSV', disabled: !rows.length,
      onClick: () => exportTransactionPage(rows),
    }] : []),
    ...(canEditTx && !viewDeleted ? [{
      key: 'trash', icon: <Trash2 size={16} />,
      label: 'Ver eliminadas', onClick: toggleDeleted,
    }] : []),
  ];
  const orderMenu: MenuProps = {
    selectedKeys: [sortBy],
    items: Object.entries(sortLabels).map(([key, label]) => ({
      key, label: key === 'createdAt' ? 'Fecha de registro' : label,
      icon: key !== sortBy ? <ArrowUpDown size={14} /> : sortOrder === 'asc' ? <ArrowUp size={14} /> : <ArrowDown size={14} />,
    })),
    onClick: ({ key }) => changeSort(key),
  };

  function goToPage(next: number, limit = pageSize) {
    if (limit !== pageSize) setPageSize(limit);
    setPage(next);
    clearSelection();
    ledgerRef.current?.scrollIntoView({ block: 'start' });
  }

  return (
    <div className={w.page}>
      <header className={w.head + ' ' + s.head}>
        <div>
          <h1 className={w.title}>{viewDeleted ? 'Eliminadas' : 'Transacciones'}</h1>
          <p className={w.subtitle} aria-live="polite">
            {list.data ? `${total.toLocaleString('es-CU')} ${total === 1 ? 'movimiento' : 'movimientos'}` : ' '}
            {list.data && (active > 0 || hasSearch) && ' con estos filtros'}
          </p>
        </div>
        <div className={w.actions}>
          {wide && !viewDeleted && (
            <button className={w.control} onClick={() => exportTransactionPage(rows)} disabled={!rows.length} title="Exportar esta página en CSV">
              <Download size={16} />CSV
            </button>
          )}
          {!!moreItems.length && (
            <Dropdown menu={{ items: moreItems }} trigger={['click']} placement="bottomRight">
              <button className={`${w.control} ${s.square}`} aria-label="Más opciones"><Ellipsis size={18} /></button>
            </Dropdown>
          )}
          {canCreate && (
            <button className={w.primary} aria-label="Nueva transacción" title="Nueva transacción (N)" onClick={() => setDialog('create')}>
              <Plus size={18} />{wide ? 'Nueva transacción' : 'Nueva'}
            </button>
          )}
          {viewDeleted && <button className={w.control} onClick={toggleDeleted}><RotateCcw size={16} />Activas</button>}
        </div>
      </header>

      {accountsError && <QueryError message="No se pudieron cargar las cuentas" onRetry={() => queryClient.invalidateQueries({ queryKey: ['accounts', orgId] })} />}
      {canManageMembers && !viewDeleted && accounts?.length === 0 && (
        <Link to="/accounts?new=1" className={w.link}><Plus size={16} />Crear primera cuenta</Link>
      )}
      {!viewDeleted && !list.isError && summary.data && <Summary data={summary.data} />}
      {!viewDeleted && !list.isError && summary.isError &&
        <QueryError message="No se pudo cargar el resumen" onRetry={() => summary.refetch()} />}

      <section ref={ledgerRef} className={`${w.card} ${s.ledger} ${r.ledger}`} aria-label="Historial de transacciones">
        <div className={s.toolbar}>
          <div className={s.search}>
            <Search size={17} />
            <input ref={searchRef} aria-label="Buscar en todo el historial" placeholder={wide ? 'Buscar por descripción, cuenta o importe' : 'Buscar movimientos'}
              value={searchText} onChange={(e) => setSearchText(e.target.value)} maxLength={100} />
            {searchText ? (
              <button onClick={() => { setSearchText(''); searchRef.current?.focus(); }} aria-label="Limpiar búsqueda"><X size={16} /></button>
            ) : wide && <kbd>/</kbd>}
          </div>
          {wide && (
            <PeriodPicker allowAll value={periodOf(filters)}
              onChange={(range) => applyFilters({ dateFrom: range?.from ?? null, dateTo: range?.to ?? null })} />
          )}
          <button className={w.control} onClick={() => setFiltersOpen(true)} aria-label="Filtros" aria-pressed={active > 0}>
            <SlidersHorizontal size={16} /><span className={s.filterText}>Filtros</span>{active > 0 && <span>{active}</span>}
          </button>
          <Dropdown trigger={['click']} menu={orderMenu} placement="bottomRight">
            <button className={w.control} aria-label={`Ordenar por ${sortLabels[sortBy]}, ${sortOrder === 'asc' ? 'ascendente' : 'descendente'}`}>
              {sortOrder === 'asc' ? <ArrowUp size={16} /> : <ArrowDown size={16} />}
              {wide && <>{sortLabels[sortBy]}<ChevronDown size={14} /></>}
            </button>
          </Dropdown>
        </div>
        <FilterTags filters={filters} accounts={accounts ?? []} categories={categories} onChange={applyFilters} />
        {!wide && showChecks && (
          <div className={s.selectBar}>
            {selectAll} Esta página
            <button className={w.link} onClick={clearSelection}><CheckCheck size={16} />Listo</button>
          </div>
        )}
        {selection.length > 0 && <BulkActions selected={selection} categories={categories} onClear={clearSelection} />}

        {list.isError ? (
          <QueryError message="No se pudieron cargar las transacciones" onRetry={() => list.refetch()} />
        ) : list.isLoading || location.search ? (
          <div className={w.empty}><Spin /></div>
        ) : !rows.length ? (
          <div className={`${w.empty} ${s.empty}`}>
            <ReceiptText size={30} strokeWidth={1.4} />
            {active || hasSearch ? 'No hay resultados con estos filtros' : viewDeleted ? 'No hay transacciones eliminadas' : 'Aún no hay transacciones'}
            {(active > 0 || hasSearch) && (
              <button className={w.link} onClick={() => { applyFilters(emptyFilters); setSearchText(''); setSearch(''); }}>
                Limpiar búsqueda y filtros
              </button>
            )}
          </div>
        ) : (
          <>
            {wide && (
              <div className={r.heading}>
                {showChecks && selectAll}
                <div className={r.grid}>
                  {sortHeading('description', 'Movimiento')}
                  <span>Cuenta</span>
                  {sortHeading('date', 'Fecha')}
                  {sortHeading('amount', 'Importe')}
                </div>
                {viewDeleted && <span className={s.restoreSpace} />}
              </div>
            )}
            <ul className={r.list} aria-busy={list.isFetching}>
              {rows.map((tx, index) => (
                <Fragment key={tx.id}>
                  {groupDays && (index === 0 || !movementDay(tx).isSame(movementDay(rows[index - 1]), 'day')) && (
                    <li className={s.day}>{dayLabel(tx.calendarDate ?? tx.date)}</li>
                  )}
                  <MovementRow tx={tx} onOpen={() => setDialog(tx)}
                    reportCurrency={!viewDeleted ? summary.data?.report?.currency : undefined}
                    deletedAt={viewDeleted ? tx.deletedAt : null} deleteReason={tx.deleteReason}
                    onRestore={viewDeleted && canEditTx && !requiresApprovalScreen(tx) ? () => confirmRestore(tx) : undefined}
                    groupedByDate={groupDays}
                    checked={showChecks ? selected.includes(tx.id) : undefined}
                    onSelect={showChecks && selectable(tx) ? () => {
                      setSelected((ids) => ids.includes(tx.id) ? ids.filter((id) => id !== tx.id) : [...ids, tx.id]);
                    } : undefined}
                  />
                </Fragment>
              ))}
            </ul>
            <footer className={s.pagination}>
              <label>
                <select aria-label="Filas por página" value={pageSize} onChange={(e) => goToPage(1, Number(e.target.value))}>
                  {[15, 20, 25].map((n) => <option key={n} value={n}>{n} por página</option>)}
                </select>
              </label>
              <Pagination current={page} pageSize={pageSize} total={total} onChange={goToPage}
                showSizeChanger={false} simple={wide ? false : { readOnly: true }} showLessItems />
            </footer>
          </>
        )}
      </section>
      {filtersOpen && <FilterDrawer filters={filters} accounts={accounts ?? []} categories={categories}
        onChange={applyFilters} onClose={() => setFiltersOpen(false)} />}
      {dialog && <TransactionDrawer value={dialog} onClose={() => setDialog(null)} />}
    </div>
  );
}
