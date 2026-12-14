import { useState } from 'react';
import { App, Button, Input, Modal } from 'antd';
import { Trash2 } from 'lucide-react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { invalidateMoneyQueries } from '@/lib/invalidateMoney';
import { transactionsService } from '@/services/transactions.service';

interface Props {
  ids: string[];
  onDeleted: () => void;
  description?: string;
}

export function DeleteTransactionsButton({ ids, onDeleted, description }: Props) {
  const { message } = App.useApp();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const singular = ids.length === 1;
  const remove = useMutation({
    mutationFn: () => singular
      ? transactionsService.remove(ids[0], reason.trim())
      : transactionsService.bulkDelete(ids, reason.trim()),
    onSuccess: () => {
      message.success(singular ? 'Transacción eliminada' : 'Transacciones eliminadas');
      invalidateMoneyQueries(queryClient);
      setOpen(false);
      onDeleted();
    },
    onError: () => message.error('No se pudo completar la eliminación'),
  });

  return (
    <>
      <Button danger aria-label={description ? 'Eliminar' : 'Eliminar selección'} icon={<Trash2 size={16} />}
        onClick={() => { setReason(''); setOpen(true); }}>
        {description ? 'Eliminar' : null}
      </Button>
      <Modal open={open} title={singular ? 'Eliminar transacción' : 'Eliminar ' + ids.length + ' transacciones'}
        width={420} onCancel={() => setOpen(false)} cancelText="Cancelar" okText="Eliminar"
        onOk={() => remove.mutate()} okButtonProps={{ danger: true, disabled: !reason.trim() }}
        confirmLoading={remove.isPending} cancelButtonProps={{ disabled: remove.isPending }}
        closable={!remove.isPending} maskClosable={!remove.isPending} keyboard={!remove.isPending}>
        {description && <p style={{ overflowWrap: 'anywhere' }}>{description}</p>}
        <label>
          Motivo de eliminación (obligatorio)
          <Input.TextArea aria-label="Motivo de eliminación" rows={3} maxLength={500} disabled={remove.isPending}
            value={reason} onChange={(e) => setReason(e.target.value)} style={{ marginTop: 8 }} />
        </label>
      </Modal>
    </>
  );
}
