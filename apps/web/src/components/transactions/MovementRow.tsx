import { ArrowDownLeft, ArrowLeftRight, ArrowUpRight, ArrowRightLeft, ChevronRight, Clock3, Undo2, XCircle } from 'lucide-react';
import { Checkbox } from 'antd';
import dayjs from 'dayjs';
import type { DashboardTransaction } from '@ecoghost/shared';
import { formatAmount, formatDate } from '@/lib/formatters';
import { accountLabel, isFlow, isPair, legs, movementDay, movementLabel, movementTime, typeLabels } from '@/lib/movements';
import CategoryIcon from '@/components/common/CategoryIcon';
import s from './MovementRow.module.css';

interface Props {
  tx: DashboardTransaction;
  onOpen: () => void;
  reportCurrency?: string;
  compact?: boolean;
  checked?: boolean;
  onSelect?: () => void;
  onRestore?: () => void;
  deleteReason?: string | null;
  deletedAt?: string | null;
  groupedByDate?: boolean;
}

export function MovementIcon({ tx }: { tx: DashboardTransaction }) {
  const icon = tx.type === 'INCOME' ? <ArrowDownLeft /> :
    tx.type === 'EXCHANGE' ? <ArrowRightLeft /> :
      tx.type === 'TRANSFER' ? <ArrowLeftRight /> :
        tx.category?.icon ? <CategoryIcon name={tx.category.icon} /> : <ArrowUpRight />;
  return (
    <span aria-hidden="true" className={s.icon} data-income={tx.type === 'INCOME' && isFlow(tx)}>
      {icon}
    </span>
  );
}

export function MovementStatus({ tx }: { tx: DashboardTransaction }) {
  if (tx.status === 'APPROVED') return null;
  return tx.status === 'PENDING' ? (
    <span className={s.status} title="Fuera de los saldos hasta su aprobación">
      <Clock3 size={12} />Pendiente
    </span>
  ) : (
    <span className={s.status} title={tx.rejectionReason ?? undefined}>
      <XCircle size={12} />{tx.correctionRequested ? 'Por corregir' : 'Rechazado'}
    </span>
  );
}

export function MovementAmounts({ tx, reportCurrency }: Pick<Props, 'tx' | 'reportCurrency'>) {
  const { origin, destination } = legs(tx);
  const currency = origin.account.currency;
  const pair = isPair(tx.type);
  const incoming = tx.type === 'INCOME';
  const sign = pair && destination ? (tx.type === 'TRANSFER' ? '' : '−') :
    incoming || (pair && !tx.linkedTransactionId) ? '+' : '−';
  const approximate = reportCurrency && currency !== reportCurrency && !pair && tx.status === 'APPROVED';
  return (
    <span className={s.amounts}>
      <span className={s.amount} data-income={incoming && isFlow(tx)}>
        {sign}{formatAmount(Math.abs(origin.amount))} <span>{currency}</span>
      </span>
      {tx.type === 'EXCHANGE' && destination && (
        <span className={s.destination}>+{formatAmount(destination.amount)} <span>{destination.account.currency}</span></span>
      )}
      {approximate && tx.marketAmount != null && (
        <span className={s.equivalent} title={tx.valuationStatus === 'ESTIMATE' ? 'Valor estimado' : 'A mercado del día'}>
          ≈ {formatAmount(Math.abs(tx.marketAmount))} {reportCurrency}{tx.valuationStatus === 'ESTIMATE' && ' *'}
        </span>
      )}
      {approximate && tx.marketAmount == null && tx.valuationStatus === 'MISSING_RATE' && <span className={s.equivalent}>Falta tasa</span>}
    </span>
  );
}

export function MovementRow({ tx, compact, reportCurrency, onOpen, checked, onSelect, onRestore, deletedAt, deleteReason, groupedByDate }: Props) {
  const date = movementDay(tx);
  const time = movementTime(tx);
  const dateTime = tx.calendarDate ?? tx.date;
  const day = date.format(date.isSame(dayjs(), 'year') ? 'D MMM' : 'D MMM YY');
  const account = accountLabel(tx);
  const { origin, destination } = legs(tx);
  const category = movementLabel(tx);
  const contents = (
    <>
      <span className={s.subject}>
        <MovementIcon tx={tx} />
        <span className={s.description}>
          <span className={s.titleLine}>
            <span className={s.title} title={tx.description}>{tx.description}</span>
            {!deletedAt && <MovementStatus tx={tx} />}
          </span>
          <span className={s.secondary} data-pair={!!destination}>
            <span className={s.category} title={category}>{category}</span>
            <span className={s.mobileAccount} title={account}>
              {destination ? (
                <><span>{origin.account.name}</span> → <span>{destination.account.name}</span></>
              ) : account}
            </span>
          </span>
          {deletedAt && <span className={s.reason}>Eliminada el {formatDate(deletedAt)}{deleteReason && ' · ' + deleteReason}</span>}
        </span>
      </span>
      <span className={s.account} title={account}>{account}</span>
      <time className={s.date} dateTime={dateTime} title={formatDate(dateTime)}>
        {!groupedByDate && day}{time && <span>{time}</span>}
      </time>
      <span className={s.value}>
        <MovementAmounts tx={tx} reportCurrency={reportCurrency} />
        {!groupedByDate && <time className={s.mobileDate} dateTime={dateTime}>{day}</time>}
      </span>
      {!deletedAt && <ChevronRight className={s.arrow} aria-hidden="true" size={16} />}
    </>
  );
  return (
    <li className={s.row} data-selected={checked} data-compact={compact} data-selectable={!!onSelect}>
      {onSelect && (
        <Checkbox className={s.check} checked={checked} onChange={onSelect} aria-label={'Seleccionar ' + tx.description} />
      )}
      {checked !== undefined && !onSelect && <span className={s.checkSpace} aria-hidden="true" />}
      {deletedAt ? (
        <div className={s.grid}>{contents}</div>
      ) : (
        <button className={s.grid} type="button" onClick={onOpen} title={typeLabels[tx.type]}>
          <span className={s.srOnly}>{typeLabels[tx.type]}</span>
          {contents}
        </button>
      )}
      {onRestore && (
        <button className={s.restore} onClick={onRestore} aria-label={'Restaurar ' + tx.description} title="Restaurar">
          <Undo2 size={17} />
        </button>
      )}
    </li>
  );
}
