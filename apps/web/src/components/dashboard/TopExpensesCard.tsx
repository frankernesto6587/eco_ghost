import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ArrowUpRight } from 'lucide-react';
import { Spin } from 'antd';
import { analyticsService } from '@/services/analytics.service';
import { useAuthStore, useUIStore } from '@/store';
import { formatAmount, formatPercent, formatShare } from '@/lib/formatters';
import { PRESET_ORDER, resolveAnalyticsRange, type ResolvedAnalyticsRange } from '@/lib/dateRanges';
import { QueryError } from '@/components/feedback';
import w from '@/components/common/Workspace.module.css';
import s from './TopExpensesCard.module.css';

interface Props {
  range: ResolvedAnalyticsRange;
  currency: string;
  expense: number;
}

export function TopExpensesCard({ range, currency, expense }: Props) {
  const orgId = useAuthStore((state) => state.currentOrg?.id);
  const setFilters = useUIStore((state) => state.setAnalyticsFilters);
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['analytics', 'top-categories', orgId, currency, range],
    queryFn: () => analyticsService.getTopCategories({ currency, ...range, limit: 5 }),
    enabled: expense > 0,
  });

  function openAnalysis() {
    const preset = PRESET_ORDER.find((key) => {
      const { from, to } = resolveAnalyticsRange(key);
      return range.from === from && range.to === to;
    });
    setFilters({
      currency, accountIds: [], preset: preset ?? 'custom',
      dateFrom: preset ? null : range.from, dateTo: preset ? null : range.to,
    });
  }

  return (
    <article className={w.card}>
      <header className={w.cardHead}>
        <h2>Gastos por categoría</h2>
        <Link to="/analysis" onClick={openAnalysis} className={w.link}>
          Análisis <ArrowUpRight size={15} />
        </Link>
      </header>
      {expense <= 0 ? (
        <div className={w.empty}>Sin gastos en {currency} en este período.</div>
      ) : isLoading ? (
        <div className={w.empty}><Spin /></div>
      ) : isError || !data ? (
        <QueryError onRetry={() => refetch()} />
      ) : (
        <div className={s.body}>
          <div className={s.total}>
            <span>Total del período</span>
            <strong>{formatAmount(data.totalExpense)} {currency}</strong>
          </div>
          <ol className={s.list}>
            {data.items.map(({ categoryId, name, share, amount, deltaPct }) => (
              <li key={categoryId ?? 'none'} title={deltaPct === null ? undefined : formatPercent(deltaPct) + ' respecto al período anterior'}>
                <div className={s.line}>
                  <span className={s.name}>{categoryId === null ? 'Sin categoría' : name}</span>
                  <span className={s.percent}>{formatShare(share)}</span>
                  <strong>{formatAmount(amount)}</strong>
                </div>
                <div className={s.track} aria-hidden="true">
                  <span style={{ width: Math.min(share * 100, 100) + '%' }} />
                </div>
              </li>
            ))}
          </ol>
          {data.uncategorizedShare > .15 && (
            <Link className={w.link} to={'/transactions?' + new URLSearchParams({
              ...range, currency, type: 'EXPENSE', uncategorized: 'true',
            })}>{formatShare(data.uncategorizedShare)} sin categoría <ArrowUpRight size={14} /></Link>
          )}
        </div>
      )}
    </article>
  );
}
