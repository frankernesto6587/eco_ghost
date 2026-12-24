import { useId } from 'react';
import { Checkbox } from 'antd';
import css from './TransactionDrawer.module.css';

interface DeferApprovalProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
}

export function DeferApproval({ checked, onChange, disabled }: DeferApprovalProps) {
  const hint = useId();
  return (
    <div className={css.defer}>
      <Checkbox checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)}
        aria-describedby={checked ? hint : undefined}>
        Guardar como pendiente
      </Checkbox>
      {checked && (
        <p id={hint} role="status">
          Solo tú puedes aprobarla. Hasta entonces, puedes editarla o retirarla en Aprobaciones sin cambiar el saldo.
        </p>
      )}
    </div>
  );
}
