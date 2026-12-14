import { useId, useState } from 'react';
import dayjs from 'dayjs';
import type { DashboardDailyBalance } from '@ecoghost/shared';
import { formatAmount, formatCompact } from '@/lib/formatters';
import s from './BalanceChart.module.css';

interface Props {
  daily: DashboardDailyBalance[];
  currency: string;
}

/** Una moneda por escala. La API completa el mes, pero los días futuros no son observaciones. */
export function BalanceChart({ daily, currency }: Props) {
  const id = useId();
  const [index, setIndex] = useState<number | null>(null);
  const today = dayjs().format('YYYY-MM-DD');
  const series = daily.filter((point) => point.date <= today && point.balances[currency] !== undefined);
  if (!series.length) return <div className={s.empty}>Sin saldos diarios en este período</div>;
  const values = series.map((point) => point.balances[currency]);
  const last = series.length - 1;
  if (last === 0) return (
    <div className={s.empty}>
      Saldo del {dayjs(series[0].date).format('D MMM YYYY')} · {formatAmount(values[0])} {currency}
    </div>
  );
  const min = Math.min(...values);
  const max = Math.max(...values);
  const x = (i: number) => (100 * i) / last;
  const y = (i: number) => max === min ? 50 : 8 + (84 * (max - values[i])) / (max - min);
  const path = values.map((_, i) => `${i ? 'L' : 'M'}${x(i) * 10} ${y(i)}`).join(' ');
  const ticks = Math.min(series.length, 5);
  const active = index === null ? last : Math.min(last, index);
  const current = dayjs(series[active].date).format('D MMM YYYY') + ' · ' + formatAmount(values[active]) + ' ' + currency;
  const axisLabel = (amount: number) => {
    const middle = Math.round((max + min) / 2);
    const distinct = new Set([min, middle, max].map((value) => formatCompact(value))).size === 3;
    if (distinct && Math.abs(amount) >= 10_000_000) return formatCompact(amount);
    return formatAmount(amount).replace(/\.00$/, '');
  };
  return (
    <div className={s.chart}>
      <div className={s.axis} aria-hidden="true">
        {max !== min && <span>{axisLabel(max)}</span>}
        {max - min !== 1 && <span>{axisLabel(Math.round((max + min) / 2))}</span>}
        {max !== min && <span>{axisLabel(min)}</span>}
      </div>
      <div className={s.plot}>
        <svg aria-hidden="true" viewBox="0 0 1000 100" preserveAspectRatio="none">
          <defs>
            <linearGradient id={id} x1="0" x2="0" y1="0%" y2="100%">
              <stop stopColor="var(--eco-accent)" stopOpacity=".21" />
              <stop offset="100%" stopColor="var(--eco-accent)" stopOpacity="0" />
            </linearGradient>
          </defs>
          {[8, 50, 92].map((n) => (
            <line key={n} x1="0" x2="1000" y1={n} y2={n} stroke="var(--eco-line)" strokeDasharray="3 5"
              vectorEffect="non-scaling-stroke" />
          ))}
          <path d={path + ' L1000 100 L0 100 Z'} fill={`url(#${id})`} />
          <path d={path} fill="none" stroke="var(--eco-accent)" strokeWidth="2.25" strokeLinecap="round"
            strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
        </svg>
        {Array.from({ length: ticks }, (_, n) => {
          const i = Math.round((n * last) / (ticks - 1));
          return (
            <span key={i} className={s.tick} style={{ left: x(i) + '%' }} data-edge={i === 0 ? 'start' : i === last ? 'end' : undefined}>
              {dayjs(series[i].date).format('D MMM')}
            </span>
          );
        })}
        <span className={s.point} style={{ left: x(active) + '%', top: y(active) + '%' }} />
        {index !== null && (
          <>
            <div className={s.cursor} style={{ left: x(active) + '%' }} />
            <div className={s.tooltip} style={{ left: x(active) + '%', transform: `translateX(-${x(active)}%)` }}>
              {current}
            </div>
          </>
        )}
        <input
          type="range" min={0} max={last} value={active} step={1} aria-label={'Saldo diario en ' + currency}
          aria-valuetext={current} onFocus={() => setIndex(active)} onBlur={() => setIndex(null)}
          onKeyDown={(event) => { if (event.key === 'Escape') event.currentTarget.blur(); }}
          onPointerMove={(event) => {
            if (event.pointerType === 'mouse') {
              const rect = event.currentTarget.getBoundingClientRect();
              setIndex(Math.min(last, Math.max(0, Math.round((event.clientX - rect.left) / rect.width * last))));
            }
          }}
          onChange={(event) => setIndex(Number(event.target.value))}
          onPointerLeave={(event) => { if (event.pointerType === 'mouse') setIndex(null); }}
        />
      </div>
    </div>
  );
}
