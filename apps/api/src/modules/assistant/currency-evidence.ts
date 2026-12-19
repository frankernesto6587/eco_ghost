import type { Interpretation, Operation } from './operations';

type Currency = 'currency' | 'toCurrency';
type Leg = { op: Operation; field: Currency; amount?: string };
type Anchor = { amount: string; start: number; end: number; context: string; hints: Hint[] };
type Hint = { token: string; literal: string; adjacent: boolean };

// El código completo es indivisible. Una cita «USD» no prueba USD si lo dictado fue USDT.
const marker = /(?<![\p{L}\p{N}_])(?:usdt|usd|eur|mlc|cup|mn|moneda nacional|fulas?|euros?|(?:pesos?|dolar(?:es)?)(?: (?:cubanos?|mexicanos?|dominicanos?|argentinos?|uruguayos?|chilenos?|colombianos?|filipinos?|canadienses?|australianos?|neozelandeses?))?|mxn|cad|ars|dop|clp|cop|brl|gbp|cny|rub|btc)(?![\p{L}\p{N}_])|[$€£₮]/gu;
const names = [
  /^(?:cup|mn|moneda nacional|pesos?(?: cubanos?)?)$/,
  /^(?:usd|fulas?|dolar(?:es)?)$/,
  /^(?:eur|euros?)$/,
  /^usdt$/,
  /^mlc$/,
];
const separator = /[,;.!?\n]|\b(?:y|tambien|ademas|luego)\b/;
const shared = /\b(?:todos?|todas?|ambos|ambas|los dos|las dos) (?:en )?$/;

// «10 dólares USD» refuerza una sola moneda, pero «10 USD o USDT» requiere revisión.
function consistent(tokens: Set<string>, quote: string) {
  return tokens.has(quote) && names.some((pattern) =>
    pattern.test(quote) && Array.from(tokens).every((token) => pattern.test(token)),
  );
}

function anchors(text: string, amounts: Set<string>) {
  const found: Anchor[] = [];
  for (const amount of amounts) {
    for (let pos = text.indexOf(amount); pos !== -1; pos = text.indexOf(amount, pos + amount.length)) {
      const end = pos + amount.length;
      if (/[\p{L}\p{N}]/u.test(text[pos - 1] ?? '') || /[\p{L}\p{N}]/u.test(text[end] ?? '')) continue;
      if (/\d[., ]$/.test(text.slice(Math.max(0, pos - 2), pos)) || /^[., ]\d/.test(text.slice(end, end + 2))) continue;
      found.push({ amount, start: pos, end, hints: [], context: '' });
    }
  }
  found.sort((a, b) => a.start - b.start || b.end - a.end);
  return found.filter((item, i) => !i || item.start >= found[i - 1].end);
}

function dispute(op: Operation, field: Currency) {
  // Un parche sin un dato fiable no puede reemplazar el que ya se había confirmado.
  delete op.fields[field];
  if (!op.ambiguous.includes(field)) op.ambiguous.push(field);
}

/** Contrasta las citas con el texto del mensaje. Nunca se deduce un código a partir del historial. */
export function checkCurrencyEvidence(
  rows: Interpretation['operations'],
  source: string,
  normalize: (text: string) => string,
) {
  const original = source.normalize('NFC').trim().replace(/\s+/g, (gap) => gap.includes('\n') ? ';' : ' ');
  const text = normalize(original);
  const legs: Leg[] = [];
  for (const { operation: op } of rows) {
    legs.push({ op, field: 'currency', amount: op.fields.amount && normalize(op.fields.amount) });
    if (op.fields.toAmount || op.fields.toCurrency) {
      legs.push({ op, field: 'toCurrency', amount: op.fields.toAmount && normalize(op.fields.toAmount) });
    }
  }
  const markers = [...text.matchAll(marker)];
  if (!markers.length && !legs.some(({ op, field }) => op.fields[field])) return;
  const points = anchors(text, new Set(legs.flatMap(({ amount }) => amount ? [amount] : [])));
  const common = new Set<string>();
  // Acotar cada importe entre el vecino y la separación de cláusulas. Importa
  // el orden en el texto, no el orden de filas que devuelva el modelo.
  for (const [i, point] of points.entries()) {
    const left = text.slice(points[i - 1]?.end ?? 0, point.start).split(separator);
    const prefix = i && left.length === 1 ? '' : left.at(-1)!;
    const suffix = text.slice(point.end, points[i + 1]?.start).split(separator)[0];
    point.context = prefix + point.amount + suffix;
    const start = point.start - prefix.length;
    for (const match of markers) {
      const token = match[0];
      const pos = match.index!;
      if (pos < start || pos >= point.end + suffix.length) continue;
      const literal = original.slice(pos, pos + token.length);
      const gap = pos < point.start ? text.slice(pos + token.length, point.start) : text.slice(point.end, pos);
      point.hints.push({ token, literal, adjacent: !gap.trim() });
    }
  }
  for (const m of markers) {
    if (shared.test(text.slice(0, m.index))) common.add(m[0]);
  }
  for (const { op, field, amount } of legs) {
    if (op.ambiguous.includes(field)) continue;
    const quote = normalize(op.fields[field] ?? '');
    const account = normalize(op.fields[field === 'currency' ? 'account' : 'toAccount'] ?? '');
    let candidates = points.filter((p) => p.amount === amount);
    if (candidates.length > 1 && op.fields.description) {
      const concept = normalize(op.fields.description);
      const named = candidates.filter((p) => p.context.includes(concept));
      if (named.length === 1) candidates = named;
    }
    if (!candidates.length) {
      if (quote && !(markers.some((m) => m[0] === quote) && names.some((pattern) => pattern.test(quote)))) dispute(op, field);
      else if (!quote && legs.length === 1 && markers.some((m) => !account.includes(m[0]))) dispute(op, field);
      continue;
    }
    const evidence = candidates.flatMap((p) => p.hints).filter((h) =>
      h.adjacent || h.token === quote || !account.includes(h.token),
    );
    const tokens = new Set([...common, ...evidence.map((h) => h.token)]);
    if (legs.length === 1) {
      for (const m of markers) if (m[0] === quote || !account.includes(m[0])) tokens.add(m[0]);
    }
    if (quote) {
      if (!consistent(tokens, quote)) dispute(op, field);
      continue;
    }
    if (!tokens.size) continue;
    const first = evidence.find((h) => h.adjacent);
    // Si el modelo omitió la moneda, solo recuperar una cita literal contigua e inequívoca.
    if (candidates.length === 1 && first && consistent(tokens, first.token) && normalize(first.literal) === first.token) {
      op.fields[field] = first.literal;
    } else dispute(op, field);
  }
}
