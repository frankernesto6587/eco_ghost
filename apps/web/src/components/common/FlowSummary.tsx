import { ArrowDownLeft, ArrowUpRight, Equal } from 'lucide-react';
import { formatAmount } from '@/lib/formatters';
import s from './Workspace.module.css';

interface Props {
  income: number;
  expense: number;
  currency: string;
}

/** Flujo en una sola moneda y para el período que se muestra al lado. */
export function FlowSummary({ income, expense, currency }: Props) {
  const net = income - expense;
  const items = [
    { label: 'Ingresos', value: income, Icon: ArrowDownLeft, positive: true },
    { label: 'Gastos', value: expense, Icon: ArrowUpRight, positive: false },
    { label: 'Neto', value: net, Icon: Equal, positive: net > 0 },
  ];
  const large = items.some((item) => formatAmount(item.value, item.label === 'Neto').length > 10);
  return (
    <dl className={s.flows} aria-label={'Flujo en ' + currency} data-large={large}>
      {items.map(({label, value, Icon, positive}) => (
        <div key={label}>
          <dt><Icon size={15} aria-hidden="true" data-positive={positive} />{label}</dt>
          <dd data-positive={label === 'Neto' && positive}>
            {formatAmount(value, label === 'Neto')}
          </dd>
        </div>
      ))}
    </dl>
  );
}
