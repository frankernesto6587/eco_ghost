import { useState } from 'react';
import { App, Button, Checkbox, DatePicker, Drawer, Form, Input, InputNumber, Select, TreeSelect } from 'antd';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import dayjs, { type Dayjs } from 'dayjs';
import type { DashboardTransaction } from '@ecoghost/shared';
import { useIsMobile } from '@/hooks/useIsMobile';
import { useAuthStore } from '@/store';
import { accountsService } from '@/services/accounts.service';
import { categoriesService } from '@/services/categories.service';
import { transactionsService, type CreateTransactionDto } from '@/services/transactions.service';
import { categoriesFor, flattenCategories } from '@/lib/categoryTree';
import { normalizeAmountInput } from '@/lib/formatters';
import { invalidateMoneyQueries } from '@/lib/invalidateMoney';
import { isPair, legs, typeOptions } from '@/lib/movements';
import { ExchangeRateHint } from './ExchangeRateHint';
import css from './TransactionDrawer.module.css';

interface Values extends Omit<CreateTransactionDto, 'date'> { date: Dayjs }

function initialValues(tx?: DashboardTransaction): Partial<Values> {
  if (!tx) return { date: dayjs(), type: 'EXPENSE' };
  const { origin, destination } = legs(tx);
  return {
    type: tx.type, description: tx.description, date: dayjs(tx.date), notes: tx.notes ?? undefined,
    accountId: origin.accountId, amount: origin.amount / 100, categoryId: tx.categoryId ?? undefined,
    toAccountId: destination?.accountId, toAmount: destination ? destination.amount / 100 : undefined,
  };
}

const requiredAmount = [
  { required: true, message: 'Indica el importe' },
  { type: 'number' as const, min: 0.01, message: 'El importe debe ser mayor que cero' },
  { type: 'number' as const, max: 21_474_836.47, message: 'El importe máximo es 21,474,836.47' },
];

const moneyInput = {
  style: { width: '100%' }, inputMode: 'decimal', placeholder: '0.00',
  step: 0.01, precision: 2, parser: normalizeAmountInput,
} as const;

export function TransactionEditor({ tx, onClose }: { tx?: DashboardTransaction; onClose: () => void }) {
  const mobile = useIsMobile();
  const { message } = App.useApp();
  const orgId = useAuthStore((state) => state.currentOrg?.id);
  const queryClient = useQueryClient();
  const [form] = Form.useForm<Values>();
  const [another, setAnother] = useState(false);
  const type = Form.useWatch('type', form) ?? tx?.type ?? 'EXPENSE';
  const accountId = Form.useWatch('accountId', form);
  const toAccountId = Form.useWatch('toAccountId', form);
  const pair = isPair(type);
  const { data: accounts = [], isLoading: loadingAccounts } = useQuery({
    queryKey: ['accounts', orgId], queryFn: accountsService.getAll,
  });
  const { data: categories = [], isLoading: loadingCategories } = useQuery({
    queryKey: ['categories', orgId], queryFn: categoriesService.getAll,
  });
  const currency = accounts.find((a) => a.id === accountId)?.currency;
  const destinationCurrency = accounts.find((a) => a.id === toAccountId)?.currency;
  const options = accounts.map((a) => ({ value: a.id, label: `${a.name} (${a.currency})`, currency: a.currency }));

  const save = useMutation({
    mutationFn: (v: Values) => {
      const dto: CreateTransactionDto = {
        date: v.date.toISOString(), type: v.type,
        description: v.description.trim(), amount: Math.round(v.amount * 100),
        notes: v.notes?.trim() || (tx ? '' : undefined),
        accountId: v.accountId,
        ...(pair ? { toAccountId: v.toAccountId } : { categoryId: v.categoryId ?? (tx ? null : undefined) }),
        ...(v.type === 'EXCHANGE' && v.toAmount && { toAmount: Math.round(v.toAmount * 100) }),
      };
      return tx ? transactionsService.update(legs(tx).origin.id, dto) : transactionsService.create(dto);
    },
    onSuccess: (saved, values) => {
      message.success(saved.status === 'PENDING' ? 'Pendiente de aprobación' : tx ? 'Transacción actualizada' : 'Transacción creada');
      invalidateMoneyQueries(queryClient);
      if (!tx && another) {
        form.resetFields();
        form.setFieldsValue({ type: values.type, date: dayjs(), accountId: values.accountId });
      } else onClose();
    },
    onError: () => message.error(tx ? 'No se pudo actualizar la transacción' : 'No se pudo crear la transacción'),
  });

  return (
    <Drawer
      open onClose={onClose} title={tx ? 'Editar transacción' : 'Nueva transacción'}
      placement={mobile ? 'bottom' : 'right'} width={480} height="95dvh"
      footer={(
        <div className={css.footer}>
          <Button onClick={onClose}>Cancelar</Button>
          <Button type="primary" loading={save.isPending} onClick={() => form.submit()}>
            {tx ? 'Guardar cambios' : 'Crear transacción'}
          </Button>
        </div>
      )}
    >
      {!tx && (
        <div className={css.tabs} role="group" aria-label="Tipo de transacción">
          {typeOptions.map(({ value, label }) => (
            <button key={value} type="button" aria-pressed={type === value}
              onClick={() => {
                if (value === type) return;
                form.setFieldsValue({ type: value, categoryId: undefined, toAccountId: undefined, toAmount: undefined });
              }}>
              {label}
            </button>
          ))}
        </div>
      )}
      <Form form={form} layout="vertical" requiredMark={false} initialValues={initialValues(tx)}
        onFinish={(values) => save.mutate(values)} disabled={save.isPending}>
        <Form.Item name="type" hidden><Input /></Form.Item>
        <div className={css.split}>
          <Form.Item name="amount" label={currency ? `Importe (${currency})` : 'Importe'} rules={requiredAmount}>
            <InputNumber<string | number> {...moneyInput} />
          </Form.Item>
          <Form.Item name="date" label="Fecha" rules={[{ required: true, message: 'Elige la fecha' }]}>
            <DatePicker style={{ width: '100%' }} format="DD/MM/YYYY" inputReadOnly={mobile} />
          </Form.Item>
        </div>
        <Form.Item name="description" label="Descripción" rules={[
          { required: true, whitespace: true, message: 'Escribe una descripción' },
          { max: 255, message: 'Máximo 255 caracteres' },
        ]}>
          <Input placeholder="Compra en el supermercado" />
        </Form.Item>
        <Form.Item name="accountId" label={type === 'INCOME' ? 'Cuenta de destino' : 'Cuenta de origen'}
          rules={[{ required: true, message: 'Elige una cuenta' }]}>
          <Select placeholder="Seleccionar cuenta" loading={loadingAccounts}
            onChange={() => form.setFieldValue('toAccountId', undefined)} options={options} />
        </Form.Item>
        {pair ? (
          <Form.Item name="toAccountId" label="Cuenta de destino"
            rules={[{ required: true, message: 'Elige la cuenta de destino' }]}>
            <Select placeholder="Seleccionar destino" loading={loadingAccounts}
              options={options.filter((a) => a.value !== accountId &&
                (!currency || (type === 'TRANSFER' ? a.currency === currency : a.currency !== currency)))} />
          </Form.Item>
        ) : (
          <Form.Item name="categoryId" label="Categoría">
            <TreeSelect placeholder="Sin categoría" allowClear showSearch treeNodeFilterProp="name"
              treeData={flattenCategories(categoriesFor(categories, type))}
              loading={loadingCategories} treeDefaultExpandAll />
          </Form.Item>
        )}
        {type === 'EXCHANGE' && (
          <>
            <Form.Item name="toAmount" label={destinationCurrency ? `Recibes (${destinationCurrency})` : 'Recibes'} rules={requiredAmount}>
              <InputNumber<string | number> {...moneyInput} />
            </Form.Item>
            <ExchangeRateHint form={form} accounts={accounts} />
          </>
        )}
        <Form.Item name="notes" label="Notas">
          <Input.TextArea placeholder="Opcional" rows={2} maxLength={500} showCount />
        </Form.Item>
        {!tx && <Checkbox checked={another} onChange={(e) => setAnother(e.target.checked)}>Guardar y crear otra</Checkbox>}
      </Form>
    </Drawer>
  );
}
