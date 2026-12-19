import { useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Clipboard, Delete, X } from 'lucide-react';
import { calculate, formatScaled, type NumberLimits } from '@/lib/calculation';
import css from './CalculationInput.module.css';

interface Props {
  label: string;
  initial: string;
  limits?: NumberLimits;
  optional?: boolean;
  onApply: (expression: string) => void;
  onCancel: () => void;
}

const keys = [
  'C', '(', ')', '/',
  '7', '8', '9', '*',
  '4', '5', '6', '-',
  '1', '2', '3', '+',
  '.', '0', 'delete', 'apply',
];
const symbols: Record<string, string> = { '*': '×', '/': '÷', '-': '−', apply: 'Listo' };
const labels: Record<string, string> = {
  C: 'Borrar todo', delete: 'Borrar un carácter', '(': 'Abrir paréntesis', ')': 'Cerrar paréntesis',
  '/': 'Dividir', '*': 'Multiplicar', '-': 'Restar', '+': 'Sumar', '.': 'Decimal',
};

export function CalculatorPad({ label, initial, limits, optional, onApply, onCancel }: Props) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState(initial);
  const [pasteError, setPasteError] = useState(false);
  const result = calculate(draft, limits);
  const valid = result.status === 'valid';
  const canApply = valid || (optional && result.status === 'empty');

  // El diálogo nativo queda encima de cualquier Drawer o Modal y devuelve el foco al cerrarse.
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    input.current?.focus({ preventScroll: true });
    input.current?.select();
    return () => element.close();
  }, []);

  // setRangeText mueve el cursor pero algunos navegadores dejan visible solo el inicio.
  useLayoutEffect(() => {
    const field = input.current;
    if (field && field.selectionEnd === draft.length) field.scrollLeft = field.scrollWidth;
  }, [draft]);

  function edit(key: string, pasted = false) {
    const field = input.current;
    if (!field) return;
    setPasteError(false);
    field.focus({ preventScroll: true });
    let start = field.selectionStart ?? field.value.length;
    let end = field.selectionEnd ?? start;
    if (!pasted && key === 'C') {
      start = 0;
      end = field.value.length;
      key = '';
    } else if (!pasted && key === 'delete') {
      if (start === end) start = Math.max(start - 1, 0);
      key = '';
    } else if (valid && start === 0 && end === field.value.length && /^[+\-*/]$/.test(key)) {
      // Un dígito sustituye la selección inicial. Un operador continúa el cálculo.
      start = end;
    }
    field.setRangeText(key, start, end, 'end');
    setDraft(field.value);
  }

  async function paste() {
    try {
      const text = await navigator.clipboard.readText();
      if (text.trim()) edit(text.trim(), true);
      else setPasteError(true);
    } catch {
      setPasteError(true);
    }
  }

  function apply() {
    if (canApply) onApply(draft.trim());
  }

  return createPortal(
    <dialog ref={dialog} className={css.dialog} aria-labelledby={id}
      onCancel={(event) => { event.preventDefault(); onCancel(); }}
      onClick={(event) => { if (event.target === event.currentTarget) onCancel(); }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === 'Escape') {
          event.preventDefault();
          onCancel();
        } else if (event.target === input.current && (event.key === 'Enter' || event.key === '=')) {
          event.preventDefault();
          apply();
        }
      }}>
      <div className={css.panel}>
        <header className={css.header}>
          <h2 id={id}>{label}</h2>
          <button type="button" onClick={paste}><Clipboard size={16} />Pegar</button>
          <button type="button" onClick={onCancel} aria-label="Cerrar sin aplicar"><X size={21} /></button>
        </header>
        <div className={css.screen}>
          <input ref={input} aria-label="Operación" aria-describedby={`${id}-result`} data-long={draft.length > 17 || undefined}
            type="text" inputMode="none" autoComplete="off" autoCapitalize="off" spellCheck={false}
            placeholder="0.00" value={draft} onChange={(e) => { setPasteError(false); setDraft(e.target.value); }} />
          <output id={`${id}-result`} aria-live="polite" className={valid && !pasteError ? css.result : css.hint}>
            {pasteError ? 'No se pudo leer el portapapeles' :
              valid ? `= ${formatScaled(result.scaled, limits?.precision)}` :
              result.status === 'empty' ? (optional ? 'Sin tope' : 'Escribe un número o una operación') : result.error}
          </output>
        </div>
        <div className={css.keys}>
          {keys.map((key) => (
            <button key={key} type="button" aria-label={labels[key]}
              className={key === 'apply' ? css.confirm : /^[+\-*/]$/.test(key) ? css.operator :
                /^[0-9.]$/.test(key) ? css.digit : css.action}
              disabled={key === 'apply' && !canApply}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => key === 'apply' ? apply() : edit(key)}>
              {key === 'delete' ? <Delete size={23} /> : symbols[key] ?? key}
            </button>
          ))}
        </div>
      </div>
    </dialog>,
    document.body,
  );
}
