import { useId, useRef, useState, type AriaAttributes } from 'react';
import { ConfigProvider, Form } from 'antd';
import { Calculator } from 'lucide-react';
import { useIsMobile } from '@/hooks/useIsMobile';
import { calculate, formatScaled, hasOperation, type NumberDraft, type NumberLimits } from '@/lib/calculation';
import { CalculatorPad } from './CalculatorPad';
import css from './CalculationInput.module.css';

interface Props extends AriaAttributes {
  id?: string;
  label: string;
  value?: NumberDraft | null;
  onChange?: (value: string) => void;
  onDraftChange?: (previous: NumberDraft | null | undefined, next: string) => void;
  placeholder?: string;
  prefix?: string;
  suffix?: string;
  disabled?: boolean;
  limits?: NumberLimits;
  optional?: boolean;
  inForm?: boolean;
}

/** Mantiene el borrador incluso cuando es inválido para impedir que se envíe un valor anterior. */
export function CalculationInput({
  label, value, onChange, onDraftChange, placeholder = '0.00', prefix, suffix,
  disabled, limits, optional, inForm, ...attributes
}: Props) {
  const [open, setOpen] = useState(false);
  const [focused, setFocused] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const { componentDisabled } = ConfigProvider.useConfig();
  const inactive = disabled || componentDisabled;
  const mobile = useIsMobile() || window.matchMedia('(pointer: coarse)').matches;
  const id = useId();
  const raw = typeof value === 'number' && limits?.precision !== 6 ? value.toFixed(2) : String(value ?? '');
  const result = calculate(value, limits);
  const operation = hasOperation(value);
  const showResult = result.status === 'valid' && (operation || (focused && /[.,]/.test(raw)));
  const showError = !inForm && result.status !== 'valid' && result.status !== 'empty';

  function change(text: string) {
    onChange?.(text);
    onDraftChange?.(value, text);
  }

  function openPad() {
    // Devolver el foco al botón evita reabrir el teclado del campo de texto anterior.
    trigger.current?.focus({ preventScroll: true });
    setOpen(true);
  }

  // Formatear solo al terminar. Cambiar el texto al recibir foco rompe la selección al pegar.
  function commit(text: string) {
    const calculated = calculate(text, limits);
    const next = calculated.status !== 'valid' || hasOperation(text) ? text :
      formatScaled(calculated.scaled, limits?.precision, false);
    if (next !== raw) change(next);
  }

  return (
    <div className={css.field} data-in-form={inForm}>
      <div className={css.control} data-disabled={inactive || undefined}>
        {prefix && <span>{prefix}</span>}
        <input {...attributes} type="text" autoComplete="off" spellCheck={false} autoCapitalize="off"
          aria-label={label} aria-invalid={attributes['aria-invalid'] || showError}
          aria-describedby={[attributes['aria-describedby'], (showResult || showError) && id].filter(Boolean).join(' ') || undefined}
          placeholder={placeholder} disabled={inactive} title={operation ? raw : undefined}
          inputMode={mobile ? 'none' : 'text'} value={raw}
          onFocus={() => setFocused(true)} onBlur={(e) => { setFocused(false); commit(e.target.value); }}
          onChange={(e) => change(e.target.value)}
          onPointerDown={(event) => { if (mobile || event.pointerType === 'touch') event.preventDefault(); }}
          onClick={(event) => {
            if (mobile || (event.nativeEvent as PointerEvent).pointerType === 'touch') openPad();
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === '=') {
              event.preventDefault();
              event.currentTarget.blur();
            }
          }} />
        {suffix && <span>{suffix}</span>}
        <button ref={trigger} type="button" aria-label={`Abrir calculadora para ${label}`} aria-haspopup="dialog"
          disabled={inactive} onClick={openPad}><Calculator size={18} /></button>
      </div>
      {showResult && <output id={id} className={css.preview} aria-live="polite">= {formatScaled(result.scaled, limits?.precision)}</output>}
      {showError && <span id={id} className={css.error} role="alert">{result.error}</span>}
      {open && !inactive && <CalculatorPad label={label} initial={raw} limits={limits} optional={optional}
        onCancel={() => setOpen(false)} onApply={(text) => { commit(text); setOpen(false); }} />}
    </div>
  );
}

interface AmountFieldProps extends Pick<Props, 'label' | 'prefix' | 'disabled' | 'limits' | 'onDraftChange'> {
  name: string;
  requiredMessage?: string;
}

export function AmountField({ name, requiredMessage, ...props }: AmountFieldProps) {
  return (
    <Form.Item name={name} label={props.label} required validateDebounce={350}
      rules={[{
        validator: async (_, value: NumberDraft | undefined) => {
          const result = calculate(value, props.limits);
          if (result.status !== 'valid') {
            throw new Error(result.status === 'empty' && requiredMessage ? requiredMessage : result.error);
          }
        },
      }]}>
      <CalculationInput {...props} inForm aria-required />
    </Form.Item>
  );
}
