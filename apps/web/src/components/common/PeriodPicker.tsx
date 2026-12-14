import { useState } from 'react';
import { DatePicker, Dropdown, Modal } from 'antd';
import { CalendarDays, ChevronDown } from 'lucide-react';
import dayjs from 'dayjs';
import { formatRangeLabel } from '@/lib/formatters';
import { resolveAnalyticsRange, type ResolvedAnalyticsRange } from '@/lib/dateRanges';
import s from './Workspace.module.css';

interface Props {
  value: ResolvedAnalyticsRange | null;
  onChange: (range: ResolvedAnalyticsRange | null) => void;
  allowAll?: boolean;
}

export function PeriodPicker({ value, onChange, allowAll = false }: Props) {
  const [custom, setCustom] = useState(false);
  const [draft, setDraft] = useState({ from: '', to: '' });
  const today = dayjs().format('YYYY-MM-DD');
  const month = resolveAnalyticsRange('thisMonth');
  const options = [
    ...(allowAll ? [{ key: 'all', label: 'Todo el historial', range: null }] : []),
    { key: 'today', label: 'Hoy', range: { from: today, to: today } },
    { key: 'month', label: 'Este mes', range: month },
    { key: 'lastMonth', label: 'Mes anterior', range: resolveAnalyticsRange('lastMonth') },
    { key: 'last30', label: 'Últimos 30 días', range: { from: dayjs().subtract(29, 'day').format('YYYY-MM-DD'), to: today } },
    { key: 'year', label: 'Este año', range: resolveAnalyticsRange('thisYear') },
  ];
  const selected = options.find(({ range }) => range?.from === value?.from && range?.to === value?.to);
  const label = selected?.label ?? (value ? formatRangeLabel(value.from, value.to) : 'Período');
  const inverted = draft.from > draft.to;

  return (
    <>
      <Dropdown trigger={['click']} menu={{
        items: [...options.map(({ key, label }) => ({ key, label })), { key: 'custom', label: 'Elegir fechas…' }],
        selectedKeys: [selected?.key ?? 'custom'],
        onClick: ({ key }) => {
          if (key === 'custom') {
            setDraft(value ?? month);
            setCustom(true);
          } else onChange(options.find((o) => o.key === key)?.range ?? null);
        },
      }}>
        <button className={s.control} type="button" aria-label={'Período, ' + label} title={label}>
          <CalendarDays size={16} />
          <span>{label}</span>
          <ChevronDown size={14} />
        </button>
      </Dropdown>
      <Modal title="Elegir fechas" width={360} open={custom} okText="Aplicar" cancelText="Cancelar"
        onCancel={() => setCustom(false)} onOk={() => { onChange(draft); setCustom(false); }}
        okButtonProps={{ disabled: !draft.from || !draft.to || inverted }}>
        <div className={s.customDates}>
          {(['from', 'to'] as const).map((key) => (
            <label key={key}>{key === 'from' ? 'Desde' : 'Hasta'}
              <DatePicker value={draft[key] ? dayjs(draft[key]) : null} format="DD/MM/YYYY"
                onChange={(date) => setDraft((prev) => ({ ...prev, [key]: date?.format('YYYY-MM-DD') ?? '' }))} />
            </label>
          ))}
          {inverted && <span role="alert">La fecha final debe ser igual o posterior a la inicial.</span>}
        </div>
      </Modal>
    </>
  );
}
