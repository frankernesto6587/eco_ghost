import { useState } from 'react';
import { Dropdown, Tooltip } from 'antd';
import { ChevronDown, Info } from 'lucide-react';
import { FlowSummary } from '@/components/common/FlowSummary';
import type { TransactionSummary } from '@/services/transactions.service';
import { currencyOrder } from '@/lib/movements';
import { useAuthStore } from '@/store';
import w from '@/components/common/Workspace.module.css';
import s from './TransactionSummary.module.css';

export function Summary({ data }: { data: TransactionSummary }) {
  const base = useAuthStore((state) => state.currentOrg?.baseCurrency);
  const [choice, setChoice] = useState<string>();
  const currencies = currencyOrder(Object.keys(data.balance), base);
  if (!currencies.length) return null;

  const items = currencies.map((key) => ({ key, label: key }));
  if (data.report && (currencies.length > 1 || currencies[0] !== data.report.currency)) {
    const combined = currencies.length > 1;
    const item = { key: 'report', label: (combined ? 'Todo en ' : 'Equiv. en ') + data.report.currency };
    if (combined) items.unshift(item);
    else items.push(item);
  }
  const current = items.find((item) => item.key === choice) ?? items[0];
  const report = current.key === 'report' ? data.report : null;
  const currency = report?.currency ?? current.key;

  return (
    <section className={`${w.card} ${s.summary}`} aria-label="Resumen de resultados">
      <div className={s.top}>
        <div className={s.label}>
          Resumen
          <Tooltip trigger={['hover', 'click', 'focus']} title={`Ingresos y gastos aprobados según los filtros. Se excluyen deudas, ajustes, transferencias y cambios.${report ? ' Importes a mercado del día, sin diferencias de cambio.' : ''}`}>
            <button aria-label="Qué incluye el resumen"><Info size={14} /></button>
          </Tooltip>
        </div>
        {items.length > 1 ? (
          <Dropdown menu={{ items, selectedKeys: [current.key], onClick: ({ key }) => setChoice(key) }} trigger={['click']}>
            <button className={s.choice} aria-label={'Moneda del resumen, ' + current.label}>
              {current.label}<ChevronDown size={14} />
            </button>
          </Dropdown>
        ) : <span className={s.choice}>{currency}</span>}
      </div>
      <FlowSummary income={report?.income ?? data.income[currency] ?? 0}
        expense={report?.expense ?? data.expense[currency] ?? 0} currency={currency} />
      {!!report?.incomplete && (
        <span className={s.notice}>
          {report.incomplete === 1 ? '1 movimiento excluido' : `${report.incomplete} movimientos excluidos`} por falta de tasa
        </span>
      )}
    </section>
  );
}
