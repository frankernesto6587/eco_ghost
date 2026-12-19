import { ApprovalKind } from '@ecoghost/shared';
import { money, normalize } from '../operations';

export type Confidence = 'alta' | 'media' | 'baja';
export type Direction = 'entrada' | 'salida';

export interface Candidate {
  id: string;
  date: string;
  amount: number;
  accountId: string;
  currency: string;
  description: string;
  kind: ApprovalKind;
  author: string;
  source: string;
  category?: string;
  direction: Direction;
  destination?: string;
  otherCurrency?: string;
}

export interface Entry extends Candidate {
  // Ambas piernas de una transferencia comparten esta clave.
  operation: string;
  account: string;
  pending: boolean;
  deleted: boolean;
  adjustment: boolean;
  signed: number;
  problem?: string;
}

export interface Finding {
  row: Entry;
  confidence: Confidence;
  evidence: string[];
  score: number;
  duplicateOf?: Entry;
  previousAmount?: number;
}

export const clean = (text: string, max = 48) =>
  text
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
export const signed = (n: number) => (n > 0 ? '+' : '') + money(n);
export const line = (e: Entry) =>
  [
    e.date,
    clean(e.description),
    signed(e.signed),
    e.currency,
    clean(e.account, 24),
    e.deleted ? 'eliminado' : e.pending ? 'pendiente' : 'aprobado',
  ].join(' · ');

const synonyms = new Map([
  ['gym', 'gimnasio'],
  ['gasolina', 'combustible'],
  ['petroleo', 'combustible'],
  ['almuerzo', 'comida'],
  ['almorzar', 'comida'],
  ['comer', 'comida'],
  ['botero', 'taxi'],
  ['almendron', 'taxi'],
  ['corriente', 'electricidad'],
  ['luz', 'electricidad'],
  ['medicinas', 'medicamento'],
  ['medicamentos', 'medicamento'],
]);
const stop = new Set([
  'de',
  'la',
  'el',
  'un',
  'una',
  'al',
  'en',
  'para',
  'por',
  'del',
  'pago',
  'gasto',
  'compra',
  'pague',
  'dinero',
]);

function concept(text: string) {
  return normalize(text.slice(0, 140))
    .split(/[^a-z0-9]+/g)
    .filter((t) => t && !stop.has(t) && !/^\d+$/.test(t))
    .map((t) => synonyms.get(t) ?? t)
    .sort()
    .join(' ');
}

function grams(s: string) {
  const out = new Set<string>();
  for (let i = 0; i + 2 < s.length; i++) out.add(s.slice(i, i + 3));
  return out;
}

/** Índice de Dice sobre trigramas. No aprende equivalencias ni llama a proveedores. */
export function similarity(a: string, b: string): number {
  const left = concept(a);
  const right = concept(b);
  if (!left || !right) return 0;
  if (left === right) return 1;
  const x = grams(left);
  const y = grams(right);
  if (!x.size || !y.size) return 0;
  let common = 0;
  for (const gram of x) if (y.has(gram)) common++;
  const tokens = new Set(left.split(' '));
  const words = right.split(' ');
  const overlap = words.filter((t) => tokens.has(t)).length / Math.max(tokens.size, words.length);
  return Math.max((2 * common) / (x.size + y.size), overlap);
}

function dayDistance(a: string, b: string) {
  return Math.round(Math.abs(Date.parse(a) - Date.parse(b)) / 86400000);
}

function confidence(score: number): Confidence {
  return score >= 88 ? 'alta' : score >= 70 ? 'media' : 'baja';
}

// Una compra de divisa puede haberse anotado, por separado, como un gasto.
// Para evitar confundir una comisión con un segundo registro, exigimos moneda
// mencionada y un término distintivo compartido además de cuenta, plazo y cuantía.
function fxPayment(text: string) {
  const words = concept(text)
    .split(' ')
    .map((t) => t.replace(/y$/, 'i'));
  const currency = words.some((w) => /^(usd|dolares?|fulas?)$/.test(w))
    ? 'USD'
    : words.some((w) => /^(eur|euros?)$/.test(w))
      ? 'EUR'
      : null;
  if (!currency || words.some((w) => /^(comision|tarifa|cargo|fee|impuesto)/.test(w))) return;
  const references = words.filter(
    (t) => t.length >= 4 && !/^(dolares?|euros?|fulas?|cambio|efectivo|venta|moneda|dineros|casa|divisas?)$/.test(t),
  );
  return { currency, references };
}

/** Las coincidencias se comparan solo dentro de una moneda y en la misma dirección. */
export function compare(a: Candidate, b: Entry, frequent = false): Finding | null {
  if (
    a.id === b.id ||
    b.deleted ||
    b.adjustment ||
    a.currency !== b.currency ||
    a.direction !== b.direction ||
    (a.destination && b.destination && a.destination !== b.destination)
  )
    return null;
  const gap = dayDistance(a.date, b.date);
  if (gap > 3) return null;
  const diff = Math.abs(a.amount - b.amount);
  if (diff > Math.max(a.amount, b.amount) * 0.05) return null;
  const sameAccount = a.accountId === b.accountId;
  if (a.kind !== b.kind) {
    if (
      a.direction !== 'salida' ||
      !sameAccount ||
      frequent ||
      !((a.kind === 'EXPENSE' && b.kind === 'EXCHANGE') || (a.kind === 'EXCHANGE' && b.kind === 'EXPENSE')) ||
      diff * 200 > Math.max(a.amount, b.amount)
    )
      return null;
    const left = fxPayment(a.description);
    const right = fxPayment(b.description);
    if (
      !left ||
      !right ||
      left.currency !== right.currency ||
      (a.kind === 'EXCHANGE' && a.otherCurrency && a.otherCurrency !== left.currency) ||
      (b.kind === 'EXCHANGE' && b.otherCurrency && b.otherCurrency !== left.currency) ||
      !left.references.some((t) => right.references.includes(t))
    )
      return null;
    return {
      row: b,
      confidence: 'media',
      score: 82,
      evidence: [
        'gasto y salida de cambio en la misma cuenta',
        'misma divisa y referencia parecida',
        'diferencia de ' + money(diff) + ' ' + a.currency + ' en ' + gap + ' día(s)',
        'comprueba si se pagó una o dos veces',
      ],
    };
  }
  const similar = similarity(a.description, b.description);
  const sameCategory = a.category && a.category === b.category;
  // Importes redondos repetidos no bastan en cuentas distintas o con fechas alejadas.
  if (!sameAccount && (diff || similar < 0.7 || gap > 1)) return null;
  if (diff && similar < 0.55 && !(sameCategory && !gap)) return null;
  if (gap > 1 && similar < 0.6) return null;
  let score = (diff ? 18 : 34) + (sameAccount ? 18 : 0) + (gap === 0 ? 17 : gap === 1 ? 10 : 5);
  const evidence = [
    diff ? 'importes a ' + money(diff) + ' ' + a.currency : 'mismo importe',
    sameAccount ? 'misma cuenta' : 'cuentas distintas',
    gap ? gap + ' día(s) de diferencia' : 'mismo día',
  ];
  if (similar >= 0.55) {
    score += Math.round(similar * 21);
    evidence.push(similar === 1 ? 'conceptos equivalentes' : 'conceptos parecidos');
  } else evidence.push('descripciones distintas');
  if (sameCategory) {
    score += 5;
    evidence.push('misma categoría');
  }
  if (a.author === b.author) {
    score += 3;
    evidence.push('mismo autor');
  }
  if (a.source && b.source && a.source !== b.source) {
    score += 3;
    evidence.push('canales distintos');
  }
  if (frequent) {
    score -= 18;
    evidence.push('también se repite en fechas anteriores');
  }
  if (score < 56) return null;
  return { row: b, score, confidence: confidence(score), evidence };
}

export function frequent(a: Candidate, history: Entry[]) {
  const days = new Set<string>();
  for (const b of history) {
    if (
      b.date >= a.date ||
      b.accountId !== a.accountId ||
      b.amount !== a.amount ||
      b.kind !== a.kind ||
      b.direction !== a.direction ||
      b.deleted ||
      b.pending ||
      b.adjustment
    )
      continue;
    if (dayDistance(a.date, b.date) > 3 && similarity(a.description, b.description) >= 0.7) days.add(b.date);
    if (days.size >= 3) return true;
  }
  return false;
}

function unusual(row: Entry, history: Entry[], concepts: Map<string, string>): Finding | null {
  if (row.problem) return { row, confidence: 'alta', score: 99, evidence: [row.problem] };
  if (row.kind !== 'EXPENSE' || row.adjustment) return null;
  const references = history.filter(
    (b) =>
      !b.pending &&
      !b.deleted &&
      !b.adjustment &&
      b.kind === row.kind &&
      row.date > b.date &&
      b.currency === row.currency,
  );
  const evidence: string[] = [];
  let score = 0;
  if (!row.category) {
    evidence.push('sin categorizar');
    score = 65;
  }
  const peers = references.filter((b) => row.category && b.category === row.category);
  if (peers.length >= 5) {
    const amounts = peers.map((p) => p.amount).sort((a, b) => a - b);
    const middle = Math.floor(amounts.length / 2);
    const median = Math.round((amounts[middle] + amounts[Math.floor((amounts.length - 1) / 2)]) / 2);
    if (median > 0 && row.amount >= 3 * median) {
      score = 81;
      evidence.push(
        'importe inusual, mediana ' +
          money(median) +
          ' ' +
          row.currency +
          ' en ' +
          peers.length +
          ' gastos de la categoría',
      );
    }
  }
  const key = concepts.get(row.id);
  const prior = key ? references.filter((r) => r.category && concepts.get(r.id) === key) : [];
  if (prior.length >= 4) {
    const counts = new Map<string, number>();
    for (const b of prior) counts.set(b.category!, (counts.get(b.category!) ?? 0) + 1);
    for (const [category, times] of counts) {
      if (category === row.category || times < prior.length * 0.8) continue;
      score = Math.max(score, 75);
      evidence.push('revisar categoría, ' + times + '/' + prior.length + ' anteriores en ' + clean(category));
    }
  }
  // Solo se considera un posible cero de más o de menos cuando el importe
  // alternativo ya está acreditado por varias anotaciones del mismo concepto.
  const previousAmount = [row.amount * 10, row.amount / 10].find(
    (amount) => prior.filter((r) => r.amount === amount).length >= 3,
  );
  if (previousAmount) {
    score = Math.max(score, 80);
    evidence.push(
      'revisa un posible cero, al menos tres importes anteriores de ' + money(previousAmount) + ' ' + row.currency,
    );
  }
  return score ? { row, score, confidence: confidence(score), evidence, previousAmount } : null;
}

export function findings(recent: Entry[], history: Entry[], mode: 'all' | 'duplicates' | 'missing' = 'all') {
  const result: Finding[] = [];
  const seen = new Set<string>();
  const concepts = new Map<string, string>();
  if (mode !== 'duplicates') {
    for (const row of [...recent, ...history]) {
      if (!concepts.has(row.id)) concepts.set(row.id, concept(row.description));
    }
  }
  for (const row of recent) {
    if (row.deleted || row.adjustment) continue;
    if (mode !== 'duplicates') {
      const issue = unusual(row, history, concepts);
      if (issue && (mode !== 'missing' || issue.evidence.includes('sin categorizar'))) result.push(issue);
    }
    if (mode === 'missing') continue;
    const recurrent = frequent(row, history);
    // Un segundo gasto parecido no debe ocultar la coincidencia con un cambio.
    const best = new Map<'same' | 'fx', Finding>();
    for (const prior of history) {
      if (prior.operation === row.operation || prior.date > row.date) continue;
      const match = compare(row, prior, recurrent);
      const channel = prior.kind === row.kind ? 'same' : 'fx';
      if (!match || (best.get(channel)?.score ?? -1) >= match.score) continue;
      const key = [prior.operation, row.operation].sort().join(':');
      if (!seen.has(key)) best.set(channel, { ...match, row, duplicateOf: prior });
    }
    for (const hit of best.values()) {
      seen.add([hit.duplicateOf!.operation, row.operation].sort().join(':'));
      result.push(hit);
    }
  }
  return result.sort((a, b) => b.score - a.score || b.row.date.localeCompare(a.row.date));
}

export interface Hypothesis {
  /** Efecto hipotético sobre la cuenta, en centavos y con signo. */
  delta: number;
  text: string;
  weight: number;
  operations: string[];
  fxPayment?: { expense: Entry; exchange: Entry };
}

export function internalTransfer(e: Entry, scope: ReadonlySet<string>) {
  return e.kind === 'TRANSFER' && !!e.destination && scope.has(e.accountId) && scope.has(e.destination);
}

export function hypotheses(entries: Entry[], scope: ReadonlySet<string> | string, issues: Finding[], edits: Hypothesis[]) {
  const selected = typeof scope === 'string' ? new Set([scope]) : scope;
  const result: Hypothesis[] = [...edits];
  for (const e of entries) {
    if (!e.signed || e.adjustment || internalTransfer(e, selected)) continue;
    const here = selected.has(e.accountId);
    const operations = [e.operation];
    if (here && (e.pending || e.deleted)) {
      result.push({
        operations,
        delta: e.signed,
        weight: e.pending ? 80 : 65,
        text: (e.pending ? 'si ya ocurrió el pendiente ' : 'si se eliminó por error ') + line(e),
      });
    } else if (!here && !e.pending && !e.deleted && (e.kind === 'EXPENSE' || e.kind === 'INCOME')) {
      result.push({ operations, delta: e.signed, weight: 26, text: 'si se usó la cuenta equivocada en ' + line(e) });
    } else if (here && !e.pending && !e.deleted && e.problem) {
      result.push({
        operations,
        delta: -e.signed,
        weight: 45,
        text: 'si sobra la anotación inconsistente ' + line(e),
      });
    }
  }
  for (const issue of issues) {
    const e = issue.row;
    if (issue.previousAmount && selected.has(e.accountId) && !e.pending && !e.deleted) {
      result.push({
        operations: [e.operation],
        delta: -issue.previousAmount - e.signed,
        weight: 62,
        text: 'si se repitió el importe histórico de ' + money(issue.previousAmount) + ' en ' + line(e),
      });
    }
    const other = issue.duplicateOf;
    if (
      !other ||
      other.pending ||
      e.pending ||
      other.deleted ||
      e.deleted ||
      e.problem || other.problem || e.currency !== other.currency ||
      !selected.has(e.accountId) || !selected.has(other.accountId) ||
      internalTransfer(e, selected) || internalTransfer(other, selected)
    )
      continue;
    if (e.kind !== other.kind) {
      const expense = e.kind === 'EXPENSE' ? e : other;
      const exchange = e === expense ? other : e;
      if (expense.kind === 'EXPENSE' && exchange.kind === 'EXCHANGE' && expense.signed < 0 && exchange.signed < 0)
        result.push({
          operations: [e.operation, other.operation],
          fxPayment: { expense, exchange },
          delta: -expense.signed,
          weight: issue.score,
          text: 'si el gasto ya está reflejado en la compra de divisa · ' + line(expense),
        });
      continue;
    }
    if (e.signed !== other.signed) continue;
    result.push({
      operations: [e.operation, other.operation],
      delta: -e.signed,
      weight: issue.score,
      text: 'si sobra una de dos anotaciones ' + line(e) + ' / ' + clean(other.description) + ' (' + other.date + ')',
    });
  }
  return result;
}

/** Hasta 3 evidencias independientes. Evitar sumar dos hipótesis de un mismo movimiento. */
export function explanations(items: Hypothesis[], difference: number) {
  if (!difference) return [];
  const ranked = [...items].sort((x, y) => y.weight - x.weight);
  const results: { parts: Hypothesis[]; score: number }[] = [];
  const top = ranked.filter((h) => h.weight >= 40).slice(0, 32);
  const independent = (a: Hypothesis, b: Hypothesis) => a.operations.every((id) => !b.operations.includes(id));
  const add = (parts: Hypothesis[]) => {
    if (parts.reduce((n, p) => n + p.delta, 0) !== difference) return;
    if (parts.some((p) => Math.sign(p.delta) !== Math.sign(difference))) return;
    const score = parts.reduce((n, p) => n + p.weight, 0) / parts.length - 14 * (parts.length - 1);
    results.push({ parts, score });
  };
  for (const item of ranked) add([item]);
  for (let i = 0; i < top.length; i++) {
    const a = top[i];
    for (let j = i + 1; j < top.length; j++) {
      const b = top[j];
      if (!independent(a, b)) continue;
      add([a, b]);
      for (let k = j + 1; k < top.length; k++) {
        const c = top[k];
        if (independent(a, c) && independent(b, c)) add([a, b, c]);
      }
    }
  }
  return results.sort((a, b) => b.score - a.score).slice(0, 3);
}
