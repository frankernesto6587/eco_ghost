import { useEffect, useState } from 'react';
import { App, Button, Form, Input, Popconfirm, Select, Space, Spin } from 'antd';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { isAxiosError, isCancel } from 'axios';
import { assertRecipient } from '@/services/api';
import { QueryError } from '@/components/feedback';
import { assistantAlerts, type AssistantAlert } from '@/services/assistantAlerts.service';
import css from './AssistantSettings.module.css';

const examples = [
  'Cada domingo a las 18:00 envíame un resumen de mis gastos',
  'Cada día a las 08:00 envíame un resumen de ingresos',
  'Cada mes envíame un resumen de gastos',
  'Avísame cuando mis gastos de ocio superen 50000 MN',
  'Avísame cuando el saldo de Caja baje de 100 MN',
  'Avísame si consumo el 80% del presupuesto',
  'Recuérdame cobrarle a Carlos el viernes',
  'Avísame de vencimientos de deudas',
  'Avísame de solicitudes sin aprobar',
  'Avísame de diferencias de conciliación',
  'Avísame de anomalías y posibles duplicados',
];
type Props = { destinations: { value: string; label: string }[]; orgId: string; userId: string };
type Draft = { text: string; routeId: string };

export function AssistantAlerts({ destinations, orgId, userId }: Props) {
  const key = ['assistant-alerts', orgId, userId];
  const client = useQueryClient();
  const { message } = App.useApp();
  const [form] = Form.useForm<Draft>();
  const [editing, setEditing] = useState<AssistantAlert>();
  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => {
      assertRecipient(orgId, userId);
      return assistantAlerts.list(signal);
    },
    retry: false, staleTime: 0, gcTime: 0, refetchOnWindowFocus: 'always',
  });
  const reset = () => { setEditing(undefined); form.resetFields(); };
  useEffect(() => {
    if (query.isError) {
      setEditing(undefined);
      form.resetFields();
    }
  }, [form, query.isError]);
  const save = useMutation({
    mutationFn: (action: Parameters<typeof assistantAlerts.change>[0]) => {
      assertRecipient(orgId, userId);
      return assistantAlerts.change(action);
    },
    onSuccess: async (_, action) => {
      if (action.kind === 'save' || action.row?.id === editing?.id) reset();
      message.success(action.kind === 'remove' ? 'Alerta eliminada' : 'Alerta guardada');
      await client.invalidateQueries({ queryKey: key });
    },
    onError: (error) => {
      if (isCancel(error)) return;
      const reason: unknown = isAxiosError(error) && error.response?.data?.message;
      message.error(typeof reason === 'string' ? reason : 'No se pudo guardar la alerta.');
      void client.invalidateQueries({ queryKey: key });
    },
  });
  const busy = save.isPending;
  const current = query.isSuccess && query.isFetchedAfterMount ? query.data : undefined;
  const items = current?.alerts.filter((row) => destinations.some((option) => option.value === row.routeId)) ?? [];
  return (
    <details className={css.fold}>
      <summary>Alertas e informes privados · {items.length}</summary>
      <p className={css.help}>
        Recibirás los avisos en Eco y en tu chat privado con el bot. El destino elegido determina el acceso.
        Las horas corresponden a {current?.zone ?? 'la zona de Eco'}. Los topes se comprueban cada hora.
      </p>
      <Form form={form} layout="vertical" initialValues={{ routeId: destinations[0]?.value }} className={css.form}
        disabled={!current || busy} hidden={!current}
        onFinish={({ text, routeId }: Draft) => save.mutate({ kind: 'save', routeId, text, row: editing })}>
        <div className={css.grid}>
          <Form.Item label="Destino autorizado" name="routeId" rules={[{ required: true, message: 'Elige dónde vincular la alerta.' }]}>
            <Select options={destinations} />
          </Form.Item>
          <Form.Item label="Ejemplos para adaptar">
            <Select placeholder="Elegir ejemplo" value={null} onChange={(value) => form.setFieldValue('text', value)}
              options={examples.map((value) => ({ label: value, value }))} />
          </Form.Item>
        </div>
        <Form.Item name="text" label={editing ? 'Editar instrucción' : 'Nueva instrucción'}
          rules={[{ required: true, whitespace: true, message: 'Escribe una instrucción.' }]}>
          <Input.TextArea autoSize={{ minRows: 2, maxRows: 5 }} maxLength={350} placeholder={examples[0]} />
        </Form.Item>
        <Space wrap>
          <Button type="primary" htmlType="submit" loading={busy}>{editing ? 'Guardar y activar' : 'Crear alerta'}</Button>
          {editing && <Button onClick={reset} disabled={busy}>Cancelar edición</Button>}
        </Space>
      </Form>
      {query.isLoading && <Spin />}
      {query.isError && <QueryError message="No se pudieron cargar tus alertas." onRetry={() => query.refetch()} />}
      {items.map((row) => (
        <div key={row.id} className={css.row}>
          <div>
            <strong>{row.title}</strong>
            <div>{row.text}</div>
            <div>{row.enabled ? 'Próxima revisión · ' + row.next : 'En pausa'}
              {row.lastSent && ' · Último aviso ' + row.lastSent}</div>
            {row.warning && <div role="status">{row.warning}</div>}
          </div>
          <Space wrap>
            <Button disabled={busy} size="small" onClick={() => {
              setEditing(row);
              form.setFieldsValue({ routeId: row.routeId, text: row.text });
              form.scrollToField('text', { block: 'center' });
            }}>Editar</Button>
            <Button disabled={busy} size="small" onClick={() => save.mutate({ kind: 'toggle', row })}>
              {row.enabled ? 'Pausar' : 'Reanudar'}
            </Button>
            <Popconfirm title="¿Eliminar la alerta?" description={row.text} okText="Eliminar" cancelText="Cancelar"
              onConfirm={() => save.mutate({ kind: 'remove', row })}>
              <Button danger size="small" disabled={busy}>Eliminar</Button>
            </Popconfirm>
          </Space>
        </div>
      ))}
    </details>
  );
}
