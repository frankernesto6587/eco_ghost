import { useRef, useState } from 'react';
import { App, Button, Checkbox, DatePicker, Drawer, Form, Input, Modal, Select, TreeSelect } from 'antd';
import { CanceledError, isAxiosError, isCancel } from 'axios';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import dayjs, { type Dayjs } from 'dayjs';
import type { DashboardTransaction } from '@ecoghost/shared';
import { useIsMobile } from '@/hooks/useIsMobile';
import { usePermissions } from '@/hooks/usePermissions';
import { useAuthStore } from '@/store';
import { assertRecipient } from '@/services/api';
import { approvalsService, type ApprovalEdits } from '@/services/approvals.service';
import { accountsService } from '@/services/accounts.service';
import { categoriesService } from '@/services/categories.service';
import { transactionsService, type CreateTransactionDto } from '@/services/transactions.service';
import { categoriesFor, flattenCategories } from '@/lib/categoryTree';
import { amountInCents, type NumberDraft } from '@/lib/calculation';
import { transactionAmount } from '@/lib/amountNote';
import { correctionTarget, transactionChanges } from '@/lib/approvals';
import { AmountField } from '@/components/common/CalculationInput';
import { invalidateMoneyQueries } from '@/lib/invalidateMoney';
import { editedDate, isPair, legs, movementDay, typeOptions } from '@/lib/movements';
import { DeferApproval } from './DeferApproval';
import { ExchangeRateHint } from './ExchangeRateHint';
import { TransactionAmountField } from './TransactionAmountField';
import css from './TransactionDrawer.module.css';

interface Values extends Omit<CreateTransactionDto, 'date' | 'amount' | 'toAmount'> {
  date: Dayjs;
  amount: NumberDraft;
  toAmount?: NumberDraft;
}

const changeLabels: Record<keyof ApprovalEdits, string> = {
  date: 'Fecha', description: 'Descripción', amount: 'Importe', accountId: 'Cuenta',
  categoryId: 'Categoría', notes: 'Notas', toAccountId: 'Cuenta de destino', toAmount: 'Importe recibido',
};

function transactionDto(v: Values, tx?: DashboardTransaction): CreateTransactionDto {
  return {
    date: tx ? editedDate(tx, v.date.format('YYYY-MM-DD')) : v.date.toISOString(), type: v.type,
    description: v.description.trim(), amount: amountInCents(v.amount),
    notes: v.notes?.trim() || (tx ? '' : undefined),
    accountId: v.accountId,
    ...(isPair(v.type) ? { toAccountId: v.toAccountId } : { categoryId: v.categoryId ?? (tx ? null : undefined) }),
    ...(v.type === 'EXCHANGE' && v.toAmount != null && { toAmount: amountInCents(v.toAmount) }),
  };
}

function initialValues(tx?: DashboardTransaction): Partial<Values> {
  if (!tx) return { date: dayjs(), type: 'EXPENSE' };
  const { origin, destination } = legs(tx);
  return {
    type: tx.type, description: tx.description, date: movementDay(tx), notes: tx.notes ?? undefined,
    accountId: origin.accountId, amount: transactionAmount(origin.amount, tx.notes), categoryId: tx.categoryId ?? undefined,
    toAccountId: destination?.accountId, toAmount: destination ? destination.amount / 100 : undefined,
  };
}

export function TransactionEditor({ tx, onClose }: { tx?: DashboardTransaction; onClose: () => void }) {
  const mobile = useIsMobile();
  const { message } = App.useApp();
  const orgId = useAuthStore((state) => state.currentOrg?.id);
  const userId = useAuthStore((state) => state.user?.id);
  const { canEditTx, canApprove, role } = usePermissions();
  const target = canEditTx && orgId && userId ? correctionTarget(tx) : undefined;
  const [proposal, setProposal] = useState<ApprovalEdits>();
  const submitting = useRef(false);
  const queryClient = useQueryClient();
  const [form] = Form.useForm<Values>();
  const [another, setAnother] = useState(false);
  const [deferApproval, setDeferApproval] = useState(false);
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
    mutationFn: (v: Values & { deferApproval: boolean }) => {
      if (!orgId || !userId || useAuthStore.getState().currentOrg?.role !== role ||
          (v.deferApproval && (!canApprove || tx))) throw new CanceledError('Revisa la sesión y los permisos');
      assertRecipient(orgId, userId);
      const dto = transactionDto(v, tx);
      if (tx) return transactionsService.update(legs(tx).origin.id, dto);
      return transactionsService.create(v.deferApproval ? { ...dto, deferApproval: true } : dto);
    },
    onSuccess: (saved, values) => {
      message.success(saved.status === 'PENDING' ? 'Pendiente de aprobación' : tx ? 'Transacción actualizada' : 'Transacción creada');
      invalidateMoneyQueries(queryClient);
      if (!tx && another) {
        setDeferApproval(false);
        form.resetFields();
        form.setFieldsValue({ type: values.type, date: dayjs(), accountId: values.accountId });
      } else onClose();
    },
    onError: (error) => {
      if (isCancel(error)) return;
      message.error(tx ? 'No se pudo actualizar la transacción' : 'No se pudo crear la transacción');
    },
    onSettled: () => { submitting.current = false; },
  });

  const propose = useMutation({
    mutationFn: (edits: ApprovalEdits) => {
      if (!target || !orgId || !userId) throw new Error('Movimiento no disponible');
      assertRecipient(orgId, userId);
      return approvalsService.proposeCorrection(target, edits);
    },
    onSuccess: () => {
      message.success('Corrección pendiente de aprobación. El original sigue vigente.');
      invalidateMoneyQueries(queryClient);
      onClose();
    },
    onError: (error) => {
      submitting.current = false;
      if (isCancel(error)) return;
      const response = isAxiosError(error) ? error.response : undefined;
      const status = response?.status;
      setProposal(undefined);
      if (status === 409 || status === 404 || status === 403) {
        invalidateMoneyQueries(queryClient);
        onClose();
      }
      const reason = response?.data?.message;
      message.error(typeof reason === 'string' && status && status < 500 ? reason :
        status === 409 ? 'La transacción cambió. Vuelve a abrirla para revisar los datos.' :
        'No se pudo confirmar el envío. Comprueba Aprobaciones antes de reintentar.');
    },
  });

  const busy = save.isPending || propose.isPending;
  const saveLabel = tx ? 'Guardar cambios' : deferApproval ? 'Guardar pendiente' : 'Crear transacción';
  const review = async () => {
    if (!tx || !target || busy || proposal) return;
    const v = await form.validateFields().catch(() => undefined);
    if (!v) return;
    // Solo se envía el día si el usuario lo cambió, sin convertirlo a la zona del navegador.
    const edits = transactionChanges(tx, {
      ...transactionDto(v, tx), date: v.date.format('YYYY-MM-DD'), notes: v.notes ?? '',
    }, movementDay(tx).format('YYYY-MM-DD'));
    if (edits) setProposal(edits);
    else message.info('No hay cambios para enviar a revisión.');
  };

  return (
    <Drawer
      open onClose={() => { if (!proposal && !submitting.current) onClose(); }} title={tx ? 'Editar transacción' : 'Nueva transacción'}
      placement={mobile ? 'bottom' : 'right'} width={480} height="95dvh"
      footer={(
        <>
          {!tx && canApprove && (
            <DeferApproval checked={deferApproval} onChange={setDeferApproval} disabled={busy} />
          )}
          <div className={`${css.footer} ${target ? css.reviewFooter : !tx ? css.createFooter : ''}`}>
            <Button disabled={busy || !!proposal} onClick={onClose}>Cancelar</Button>
            {target && <Button className={css.review} disabled={busy || !!proposal} onClick={review}>Enviar a revisión</Button>}
            <Button type="primary" aria-label={saveLabel} aria-busy={save.isPending}
              loading={save.isPending} disabled={!!proposal} onClick={() => form.submit()}>
              {saveLabel}
            </Button>
          </div>
        </>
      )}
    >
      {!tx && (
        <div className={css.tabs} role="group" aria-label="Tipo de transacción">
          {typeOptions.map(({ value, label }) => (
            <button key={value} type="button" aria-pressed={type === value} disabled={busy}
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
        onFinish={(values) => {
          if (busy || submitting.current || proposal) return;
          submitting.current = true;
          save.mutate({ ...values, deferApproval });
        }} disabled={busy || !!proposal}>
        <Form.Item name="type" hidden><Input /></Form.Item>
        <div className={css.split}>
          <TransactionAmountField label={currency ? `Importe (${currency})` : 'Importe'} />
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
            <AmountField name="toAmount" label={destinationCurrency ? `Recibes (${destinationCurrency})` : 'Recibes'} />
            <ExchangeRateHint form={form} accounts={accounts} />
          </>
        )}
        <Form.Item name="notes" label="Notas" rules={[{ max: 500, message: 'Acorta la nota a 500 caracteres, incluido el cálculo' }]}>
          <Input.TextArea placeholder="Opcional" rows={2} maxLength={500} showCount />
        </Form.Item>
        {!tx && <Checkbox checked={another} onChange={(e) => setAnother(e.target.checked)}>Guardar y crear otra</Checkbox>}
      </Form>
      {target && proposal && (
        <Modal open title="¿Enviar la corrección?" okText="Enviar propuesta" cancelText="Volver"
          className={css.reviewDialog} confirmLoading={propose.isPending}
          onCancel={() => { if (!submitting.current) setProposal(undefined); }}
          onOk={() => {
            // Dos toques pueden llegar antes de que React muestre el botón ocupado.
            if (busy || submitting.current) return;
            submitting.current = true;
            propose.mutate(proposal);
          }}>
          <strong>{tx?.description}</strong>
          <p>{(Object.keys(proposal) as (keyof ApprovalEdits)[]).map((key) => changeLabels[key]).join(' · ')}</p>
          El original sigue aprobado y cuenta en los saldos. Los cambios se aplicarán cuando se aprueben en Aprobaciones.
        </Modal>
      )}
    </Drawer>
  );
}
