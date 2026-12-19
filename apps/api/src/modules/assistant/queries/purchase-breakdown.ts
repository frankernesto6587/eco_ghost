import { cents, money, normalize } from '../operations';

type Breakdown = { quantity: number; unit: number; subtotal: number; average?: true };
const prefix = 'Importe · ';

/** Solo la línea generada por amountNote.ts. No interpretar otras cifras de la nota. */
function terms(notes: string, amount: number) {
  const lines = notes.split(/\r?\n/).filter(line => line.includes(prefix));
  if (lines.length !== 1) return;
  const line = lines[0].trim();
  const ending = ' = ' + money(amount);
  if (!line.startsWith(prefix) || !line.endsWith(ending)) return;
  const expression = line.slice(prefix.length, -ending.length);
  if (!expression || expression.length > 160) return;
  return expression.split('+');
}

// Los dos factores se representan en centésimas. No redondear un precio ni un subtotal.
function factor(raw: string) {
  let token = raw.trim();
  if (!/^[\d., \u00a0\u202f]+$/.test(token)) return;
  if (/^[.,]/.test(token)) token = '0' + token;
  // Un único separador es decimal para la calculadora de Eco, incluso en «1.250».
  token = token.replace(/^(\d+[.,]\d{2})0+$/, '$1');
  return cents(token);
}

function concept(raw: string) {
  const text = normalize(raw).replace(/^compra de /, '');
  const match = /^(\d+(?:[.,]\d{1,2})?)(?:\s*(?:kg|g|m|cm|mm|l|ml|uds?|unidades?|metros?|kilos?)\.?)? (?:de )?(.+)$/.exec(text);
  const name = match?.[2] ?? text;
  // Evitar modelos, medidas adicionales, fechas y varios bienes bajo una única cantidad.
  if (!/^[a-z]+(?:[ -][a-z]+)*$/.test(name) || /\b(?:y|o)\b/.test(name)) return;
  const quantity = match && cents(match[1]);
  if (match && !quantity) return;
  return { name, quantity };
}

// Las variantes solo pueden descartar una asignación. Nunca se usan para deducir un precio.
function sameWord(a: string, b: string) {
  if (a === b) return true;
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  return long === short + 's' || long === short + 'es' ||
    (short.endsWith('z') && long === short.slice(0, -1) + 'ces');
}

function singleMention(description: string, subject: string) {
  const words = normalize(description).split(/[^a-z0-9]+/);
  const target = subject.split(/[ -]/);
  let found = false;
  for (let i = 0; i <= words.length - target.length; i++) {
    if (!target.every((word, j) => sameWord(words[i + j], word))) continue;
    if (found) return false;
    found = true;
  }
  return found;
}

/** Sin nota, solo «4 tejas» permite dividir el total. No completar nombres ni interpretar referencias. */
function average(description: string, subject: string, amount: number): Breakdown | undefined {
  const match = /^([1-9]\d{0,5}) ([a-z]+(?: [a-z]+)*)$/.exec(normalize(description));
  if (!match || match[2] !== subject || /^(?:19|20)\d\d$/.test(match[1])) return;
  if (/\b(?:y|o|con|mas|inclu\w*|modelo|serie|serial|codigo|ref|referencia|talla|numero|version)\b/.test(subject) ||
    /^(?:kg|g|m|cm|mm|l|ml|uds?|unidades?|metros?|kilos?)\b/.test(subject)) return;
  const quantity = Number(match[1]);
  if (amount % quantity) return;
  return { quantity, unit: amount / quantity, subtotal: amount, average: true };
}

/** Devuelve solo una asignación inequívoca de un concepto. Los importes están en centavos. */
export function purchaseBreakdown(
  description: string, notes: string | null, amount: number, subject: string,
): Breakdown | undefined {
  if ((notes?.length ?? 0) > 4096 || description.length > 1024 || subject.length > 120 ||
    !/^[a-z]+(?:[ -][a-z]+)*$/.test(subject) ||
    !Number.isSafeInteger(amount) || amount <= 0 || amount > 2_147_483_647) return;
  if (!singleMention(description, subject)) return;
  if (!notes?.trim()) return average(description, subject, amount);
  const parts = terms(notes, amount);
  const labels = description.split('+');
  if (!parts || parts.length !== labels.length) return;

  let total = 0;
  let result: Breakdown | undefined;
  const quantities = new Set<number>();
  const prices = new Set<number>();
  for (let i = 0; i < parts.length; i++) {
    const item = concept(labels[i]);
    if (!item) return;
    const { name, quantity } = item;
    const text = ' ' + name + ' ';
    const needle = ' ' + subject + ' ';
    const hit = text.includes(needle);
    if (hit && (result || !quantity || !text.startsWith(needle) || text.lastIndexOf(needle) !== 0)) return;

    const operands = parts[i].split(/[*×xX]/);
    const left = factor(operands[0]);
    if (!left) return;
    if (!quantity) {
      if (operands.length !== 1) return;
      total += left;
      continue;
    }
    if (operands.length !== 2) return;
    const right = factor(operands[1]);
    if (!right || (quantity === left) === (quantity === right)) return;
    const price = quantity === left ? right : left;
    // Si la misma cantidad aparece en otro producto, el orden no basta para asignarle un precio.
    if (quantities.has(quantity) || prices.has(quantity) || quantities.has(price)) return;
    quantities.add(quantity);
    prices.add(price);
    const product = quantity * price;
    if (!Number.isSafeInteger(product) || product % 100 !== 0) return;
    const subtotal = product / 100;
    total += subtotal;
    if (hit) result = { quantity: quantity / 100, unit: price, subtotal };
  }
  return total === amount ? result : undefined;
}
