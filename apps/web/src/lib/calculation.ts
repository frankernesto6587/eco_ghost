/** El campo admite texto mientras se edita. Los importes guardados siguen siendo numéricos. */
export type NumberDraft = number | string;

export interface NumberLimits {
  precision?: 2 | 6;
  min?: number;
  max?: number;
}

export const rateLimits = { precision: 6, min: 0.01, max: 1_000_000 } as const;
export const maxExpressionLength = 160;

/** Distingue una operación de un número con separadores o signo. */
export function hasOperation(input: NumberDraft | null | undefined): input is string {
  return typeof input === 'string' && /[\d)]\s*[-+*/×xX÷−]/.test(input);
}

type Calculation =
  | { status: 'valid'; value: number; scaled: number; error?: never }
  | { status: 'empty' | 'incomplete' | 'error'; value: null; error: string };

type Fraction = { n: bigint; d: bigint };

class InvalidExpression extends Error {
  constructor(message: string, readonly incomplete = false) {
    super(message);
  }
}

const incomplete = () => new InvalidExpression('Completa la operación', true);
const invalidNumber = () => new InvalidExpression('Revisa los separadores del número');

// Un separador único siempre es decimal. Los miles deben agruparse de tres en tres.
function literal(token: string): Fraction {
  if (/[.,]$/.test(token)) throw incomplete();
  let text = token;
  if (/\s/.test(text)) {
    if (!/^\d{1,3}([ \u00a0\u202f]\d{3})+([.,]\d+)?$/.test(text)) throw invalidNumber();
    text = text.replace(/\s/g, '');
  }
  if (/^\d{1,3}(,\d{3})+\.\d+$/.test(text) || /^\d{1,3}(,\d{3}){2,}$/.test(text)) {
    text = text.replace(/,/g, '');
  } else if (/^\d{1,3}(\.\d{3})+,\d+$/.test(text) || /^\d{1,3}(\.\d{3}){2,}$/.test(text)) {
    text = text.replace(/\./g, '');
  }
  if (!/^(?:\d+|\d*[.,]\d+)$/.test(text)) throw invalidNumber();
  const [whole, decimal = ''] = text.split(/[.,]/);
  return { n: BigInt(whole + decimal), d: 10n ** BigInt(decimal.length) };
}

// Gramática cerrada. El límite de caracteres también acota la profundidad y el tamaño de los enteros.
function parse(text: string): Fraction {
  let i = 0;
  function peek() {
    while (/\s/.test(text.charAt(i))) i++;
    return text.charAt(i);
  }

  function factor(): Fraction {
    const sign = peek();
    if (sign === '-' || (sign === '+' && i === 0)) i++;
    const first = peek();
    if (!first) throw incomplete();
    let value: Fraction;
    if (first === '(') {
      i++;
      value = sum();
      if (!peek()) throw new InvalidExpression('Falta cerrar un paréntesis', true);
      if (peek() !== ')') throw new InvalidExpression('Revisa los paréntesis');
      i++;
    } else {
      const token = text.slice(i).match(/^[\d.,]+(?:[ \u00a0\u202f]+[\d.,]+)*/)?.[0];
      if (!token) throw new InvalidExpression('Se esperaba un número o un paréntesis');
      i += token.length;
      value = literal(token);
    }
    return sign === '-' ? { n: -value.n, d: value.d } : value;
  }

  function product(): Fraction {
    let { n, d } = factor();
    while (peek() === '*' || peek() === '/') {
      const operator = text[i++];
      const right = factor();
      if (operator === '*') {
        n *= right.n;
        d *= right.d;
      } else {
        if (right.n === 0n) throw new InvalidExpression('No se puede dividir entre cero');
        n *= right.n < 0n ? -right.d : right.d;
        d *= right.n < 0n ? -right.n : right.n;
      }
    }
    return { n, d };
  }

  function sum(): Fraction {
    let { n, d } = product();
    while (peek() === '+' || peek() === '-') {
      const operator = text[i++];
      const right = product();
      n = n * right.d + (operator === '+' ? right.n : -right.n) * d;
      d *= right.d;
    }
    return { n, d };
  }

  const result = sum();
  if (peek()) throw new InvalidExpression(peek() === ')' ? 'Sobra un paréntesis' : 'Falta un operador');
  return result;
}

const integerFormat = new Intl.NumberFormat('es-CU');
const rateFormat = new Intl.NumberFormat('es-CU', { minimumFractionDigits: 2, maximumFractionDigits: 6 });

/** Conserva cada centavo incluso en topes grandes que perderían precisión al dividir por 100. */
export function formatScaled(scaled: number, precision: 2 | 6 = 2, grouped = true) {
  if (precision === 6) return grouped ? rateFormat.format(scaled / 1_000_000) : String(scaled / 1_000_000);
  const units = Math.trunc(scaled / 100);
  const cents = String(scaled % 100).padStart(2, '0');
  return `${grouped ? integerFormat.format(units) : units}.${cents}`;
}

export function calculate(input: NumberDraft | null | undefined, limits: NumberLimits = {}): Calculation {
  const { min = 0.01, max = 21_474_836.47, precision = 2 } = limits;
  const raw = String(input ?? '');
  const fail = (error: string): Calculation => ({ status: 'error', value: null, error });
  if (raw.length > maxExpressionLength) return fail('La operación es demasiado larga');
  const text = raw.trim().replace(/[×xX]/g, '*').replace(/÷/g, '/').replace(/−/g, '-');
  if (!text) return { status: 'empty', value: null, error: 'Indica el importe' };
  if (/[^\d.,+\-*/()\s]/.test(text)) return fail('Usa números, operadores y paréntesis');
  try {
    const { n, d } = parse(text);
    const scale = 10 ** precision;
    const lower = Math.round(min * scale);
    const upper = Math.min(Math.round(max * scale), Number.MAX_SAFE_INTEGER);
    // Redondear una vez, al centavo o al millonésimo de la tasa. No se redondean los operandos.
    const scaled = (n * BigInt(scale) + d / 2n) / d;
    if (n < 0n || scaled < BigInt(lower)) {
      return fail(min === 0.01 && precision === 2 ? 'El importe debe ser mayor que cero' :
        `Mínimo ${formatScaled(lower, precision)}`);
    }
    if (scaled > BigInt(upper)) return fail(`Máximo ${formatScaled(upper, precision)}`);
    return { status: 'valid', value: Number(scaled) / scale, scaled: Number(scaled) };
  } catch (error) {
    if (!(error instanceof InvalidExpression)) throw error;
    return { status: error.incomplete ? 'incomplete' : 'error', value: null, error: error.message };
  }
}

/** Para los envíos de formularios ya validados. Nunca enviar texto ni recuperar un valor anterior. */
export function amountInCents(input: NumberDraft): number {
  const result = calculate(input);
  if (result.status !== 'valid') throw new Error(result.error);
  return result.scaled;
}
