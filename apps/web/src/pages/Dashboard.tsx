import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Spin } from 'antd';
import { ArrowRight, ChevronDown, CircleAlert, Info, Plus, Wallet } from 'lucide-react';
import dayjs from 'dayjs';
import type { DashboardOverview } from '@ecoghost/shared';
import { useAuthStore, useUIStore } from '@/store';
import { dashboardService } from '@/services/dashboard.service';
import { usePermissions } from '@/hooks/usePermissions';
import { formatAmount, formatPercent, formatRangeLabel } from '@/lib/formatters';
import { currencyOrder } from '@/lib/movements';
import { resolveAnalyticsRange } from '@/lib/dateRanges';
import { QueryError } from '@/components/feedback';
import { FlowSummary } from '@/components/common/FlowSummary';
import { PeriodPicker } from '@/components/common/PeriodPicker';
import { BalanceChart } from '@/components/dashboard/BalanceChart';
import { TopExpensesCard } from '@/components/dashboard/TopExpensesCard';
import { ReportDetails } from '@/components/dashboard/ReportDetails';
import { MovementRow } from '@/components/transactions/MovementRow';
import TransactionDrawer, { type TransactionDialog } from '@/components/transactions/TransactionDrawer';
import w from '@/components/common/Workspace.module.css';
import r from '@/components/transactions/MovementRow.module.css';
import s from './Dashboard.module.css';

function Notices({ overview }: { overview: DashboardOverview }) {
  const { pending, report } = overview;
  const { canWrite, canApprove } = usePermissions();
  const review = canApprove ? pending.toReview : 0;
  const rejected = canWrite ? pending.mine.rejected : 0;
  const missing = report?.incomplete ?? 0;
  if (!review && !rejected && !missing) return null;
  return (
    <section className={s.notices} aria-label="Avisos">
      {(review > 0 || rejected > 0) && (
        <div>
          <Info size={17} />
          <span>{[
            review && (review === 1 ? '1 movimiento por aprobar' : review + ' movimientos por aprobar'),
            rejected && (rejected === 1 ? '1 envío por revisar' : rejected + ' envíos por revisar'),
          ].filter(Boolean).join(' · ')}. Solo se incluyen movimientos aprobados en los saldos.</span>
          <Link to={rejected && !review ? '/approvals?scope=mine' : '/approvals'} className={w.link}>Revisar <ArrowRight size={14} /></Link>
        </div>
      )}
      {missing > 0 && (
        <div>
          <CircleAlert size={17} />
          <span>{missing === 1 ? 'Falta la tasa de 1 movimiento' : 'Faltan tasas de ' + missing + ' movimientos'}.
            {' '}La valoración en {report?.currency} está incompleta.</span>
          {canApprove && <Link to="/rates" className={w.link}>Ver tasas <ArrowRight size={14} /></Link>}
        </div>
      )}
    </section>
  );
}

interface AccountProps {
  overview: DashboardOverview;
  currencies: string[];
  active: string;
  onSelect: (currency: string) => void;
}

function AccountBalances({ overview, currencies, active, onSelect }: AccountProps) {
  const [collapsed, setCollapsed] = useState(false);
  return (
    <article className={w.card}>
      <header className={w.cardHead}>
        <h2>Mis cuentas</h2>
        <Link to="/accounts" className={w.link}>Ver cuentas <ArrowRight size={15} /></Link>
      </header>
      <div className={s.accounts}>
        {currencies.map((currency) => {
          const accounts = overview.accountBalances.filter((a) => a.currency === currency);
          const expanded = active === currency && !collapsed;
          return (
            <section key={currency} className={s.group}>
              <button type="button" className={s.groupButton} aria-expanded={expanded}
                onClick={() => { setCollapsed(expanded); onSelect(currency); }}>
                <span className={s.badge}>{currency}</span>
                <span className={s.count}>{accounts.length === 1 ? '1 cuenta' : accounts.length + ' cuentas'}</span>
                <strong>{formatAmount(overview.totalBalance[currency] ?? 0)}</strong>
                <ChevronDown size={16} />
              </button>
              {expanded && (
                <div className={s.accountList}>
                  {accounts.map((account) => (
                    <Link key={account.id} to={'/transactions?accountId=' + encodeURIComponent(account.id)}
                      title={'Ver movimientos de ' + account.name}>
                      <Wallet size={15} />
                      <span>{account.name}</span>
                      <strong>{formatAmount(account.balance)}</strong>
                    </Link>
                  ))}
                  {!accounts.length && <p>Sin cuentas activas en {currency}.</p>}
                </div>
              )}
            </section>
          );
        })}
      </div>
    </article>
  );
}

function Debts({ overview }: { overview: DashboardOverview }) {
  const { pendingDebtsPayable: payable, pendingDebtsReceivable: receivable } = overview;
  const currencies = currencyOrder([...Object.keys(payable), ...Object.keys(receivable)]);
  const setFilters = useUIStore((state) => state.setDebtFilters);
  if (!currencies.length) return null;
  return (
    <article className={w.card}>
      <header className={w.cardHead}>
        <h2>Deudas pendientes</h2>
        <Link to="/debts" onClick={() => setFilters({ status: 'PENDING' })} className={w.link}>
          Ver deudas <ArrowRight size={15} />
        </Link>
      </header>
      <div className={s.debts}>
        <div><span>Moneda</span><span>Por cobrar</span><span>Por pagar</span></div>
        {currencies.map((currency) => (
          <div key={currency}>
            <strong>{currency}</strong>
            <span>{receivable[currency] ? formatAmount(receivable[currency]) : '—'}</span>
            <span>{payable[currency] ? formatAmount(payable[currency]) : '—'}</span>
          </div>
        ))}
      </div>
    </article>
  );
}

export default function DashboardPage() {
  const org = useAuthStore((state) => state.currentOrg);
  const clearFilters = useUIStore((state) => state.clearTxFilters);
  const { canWrite, canManageMembers } = usePermissions();
  const [range, setRange] = useState(() => resolveAnalyticsRange('thisMonth'));
  const [choice, setChoice] = useState<string>();
  const [dialog, setDialog] = useState<TransactionDialog | null>(null);
  const { data: overview, isLoading, isError, refetch } = useQuery({
    queryKey: ['dashboard', 'overview', org?.id, range],
    queryFn: () => dashboardService.getOverview(range),
  });
  const currencies = overview ? currencyOrder([
    ...overview.accountBalances.map((account) => account.currency),
    ...Object.keys(overview.totalBalance),
    ...Object.keys(overview.monthIncome),
    ...Object.keys(overview.monthExpense),
  ], org?.baseCurrency) : [];
  const currency = choice && currencies.includes(choice) ? choice : currencies[0];
  const amount = overview?.totalBalance[currency] ?? 0;
  const previous = overview?.balance30dAgo[currency];
  const change = previous ? (amount - previous) / Math.abs(previous) * 100 : null;
  const expense = overview?.monthExpense[currency] ?? 0;
  const period = formatRangeLabel(range.from, range.to);

  return (
    <div className={w.page + ' ' + s.dashboard}>
      <header className={w.head}>
        <div>
          <h1 className={w.title}>Panel</h1>
          <p className={w.subtitle}>{dayjs().format('dddd, D [de] MMMM [de] YYYY')}</p>
        </div>
        <div className={w.actions}>
          <PeriodPicker value={range} onChange={(value) => setRange(value ?? resolveAnalyticsRange('thisMonth'))} />
          {canWrite && !!overview?.accountBalances.length && <button className={w.primary} aria-label="Nueva transacción" onClick={() => setDialog('create')}>
            <Plus size={18} /><span>Nueva<span className={s.fullLabel}> transacción</span></span>
          </button>}
        </div>
      </header>

      {isLoading ? (
        <div className={w.loading}><Spin size="large" /></div>
      ) : isError || !overview ? (
        <QueryError message="No se pudo cargar el panel." onRetry={() => refetch()} />
      ) : (
        <>
          <Notices overview={overview} />
          {currency ? (
            <div className={s.grid}>
              <article className={w.card + ' ' + s.balance}>
                <div className={s.balanceHead}>
                  <h2>Saldo actual</h2>
                  {currencies.length > 1 && (
                    <div className={s.switcher} role="group" aria-label="Moneda del panel">
                      {currencies.map((cur) => (
                        <button type="button" key={cur} aria-pressed={currency === cur} onClick={() => setChoice(cur)}>
                          {cur}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                <div className={s.amount} data-long={formatAmount(amount).length > 12}>
                  <strong>{formatAmount(amount)}</strong>
                  <span>{currency}</span>
                </div>
                {change !== null && (
                  <div className={s.change}>
                    <strong data-up={change > 0}>{formatPercent(change)}</strong> en los últimos 30 días
                  </div>
                )}
                <BalanceChart key={currency + range.from + range.to} daily={overview.dailyBalance} currency={currency} />
                <div className={s.flows}>
                  <h3>Flujo del período · {period} · {currency}</h3>
                  <FlowSummary income={overview.monthIncome[currency] ?? 0} expense={expense} currency={currency} />
                </div>
              </article>
              <AccountBalances key={currency} overview={overview} currencies={currencies} active={currency} onSelect={setChoice} />
            </div>
          ) : (
            <article className={w.card + ' ' + s.first}>
              <Wallet size={28} />
              <h2>Sin cuentas activas</h2>
              <p>{canManageMembers ? 'Añade una cuenta para empezar a registrar movimientos.' : 'Aquí aparecerán los saldos de tus cuentas.'}</p>
              {canManageMembers && <Link to="/accounts?new=1" className={w.link}>Crear primera cuenta <ArrowRight size={15} /></Link>}
            </article>
          )}

          <div className={s.grid}>
            <article className={w.card + ' ' + r.ledger + ' ' + s.recent}>
              <header className={w.cardHead}>
                <h2>Últimas transacciones</h2>
                <Link to="/transactions" onClick={clearFilters} className={w.link}>Ver todas <ArrowRight size={15} /></Link>
              </header>
              {overview.recentTransactions.length ? (
                <ul className={r.list}>
                  {overview.recentTransactions.slice(0, 5).map((tx) => (
                    <MovementRow key={tx.id} tx={tx} compact onOpen={() => setDialog(tx)} reportCurrency={overview.report?.currency} />
                  ))}
                </ul>
              ) : <div className={w.empty}>Todavía no hay transacciones.</div>}
            </article>
            {currency && <TopExpensesCard range={range} currency={currency} expense={expense} />}
          </div>
          <Debts overview={overview} />
          {overview.report && <ReportDetails report={overview.report} period={period} />}
        </>
      )}
      {dialog && <TransactionDrawer value={dialog} onClose={() => setDialog(null)} />}
    </div>
  );
}
