import { Form } from 'antd';
import { AmountField } from '@/components/common/CalculationInput';
import { updateAmountNote } from '@/lib/amountNote';

/** Solo el importe de origen de la transacción deja constancia de la operación. */
export function TransactionAmountField({ label }: { label: string }) {
  const form = Form.useFormInstance<{ notes?: string }>();
  return (
    <AmountField name="amount" label={label} onDraftChange={(previous, next) => {
      const notes = form.getFieldValue('notes') ?? '';
      const updated = updateAmountNote(notes, previous, next);
      if (updated !== notes) form.setFieldValue('notes', updated);
    }} />
  );
}
