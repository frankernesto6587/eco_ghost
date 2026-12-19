import { createHmac } from 'node:crypto';
import { AssistantBatch, AssistantDraft } from '@prisma/client';
import { activeFields, promptFor, Resolved } from './capabilities';
import { Access } from './configuration';
import { Field, fields, labels, money, Operation } from './operations';
import { TelegramButton } from '../telegram/telegram.client';

export type Batch = AssistantBatch & { drafts: AssistantDraft[] };
export type Candidate = { id: string; version: number; label: string };
export type Change = { id: string; patch: Operation };
export interface Screen {
  name?:
    'summary' | 'edit' | 'field' | 'preview' | 'confirm' | 'add' | 'cancel' | 'remove' | 'merge' | 'route' | 'alias';
  field?: Field;
  index?: number;
  page?: number;
  candidates?: Candidate[];
  destination?: { id: string; choices: { index: number; label: string }[] };
  changes?: Change[];
  inputId?: string;
  notice?: string;
  alias?: [string, string];
}
export type Row = { draft: AssistantDraft; r: Resolved; status?: string };
export type Action = {
  op:
    | 'home'
    | 'page'
    | 'toggle'
    | 'edit'
    | 'field'
    | 'pick'
    | 'confirmConcept'
    | 'clear'
    | 'add'
    | 'confirm'
    | 'send'
    | 'pause'
    | 'resume'
    | 'remove'
    | 'delete'
    | 'cancel'
    | 'stop'
    | 'merge'
    | 'combine'
    | 'split'
    | 'route'
    | 'routes'
    | 'new'
    | 'apply'
    | 'discard'
    | 'alias';
  index?: number;
  field?: Field;
  value?: string;
};
export type View = { text: string; buttons: TelegramButton[][]; actions: Map<string, Action> };
export const isDraft = (row: Row) => row.draft.state === 'DRAFT';
export const isSelected = (row: Row) => isDraft(row) && row.draft.selected;
export const visible = (d: AssistantDraft) => d.state !== 'REMOVED';
const short = (s: string, n = 55) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const heading = (r: Resolved) => [r.display.kind ?? 'Operación', r.display.description].filter(Boolean).join(' · ');
const partLimit = 150;
const doubtfulConcept = (r: Resolved) =>
  r.op.fields.kind === 'EXPENSE' && r.op.ambiguous.includes('description');

export const conceptPrefix = 'a:c:';
export function canConfirmConcept(r: Resolved) {
  // El extractor solo conserva citas presentes en la fuente. No usar sugerencias,
  // marcadores de campo vacío ni un título que Telegram mostrará recortado.
  const quote = r.op.fields.description;
  return doubtfulConcept(r) && r.values.kind === 'EXPENSE' &&
    !r.op.confirmed.includes('description') && typeof quote === 'string' &&
    quote === quote.trim() && /\p{L}/u.test(quote) && !/[\p{C}\p{Zl}\p{Zp}]/u.test(quote) &&
    quote === r.display.description && heading(r).length <= partLimit;
}

export function details(r: Resolved, compact = false, full = false) {
  const { display: v } = r;
  const doubtful = doubtfulConcept(r);
  const parts = [
    heading(r),
    [doubtful && 'Importe ·', r.amount ? money(r.amount) : (v.amount ?? '¿Importe?'), v.currency, r.defaultCurrency && '(según /cuenta)', v.account].filter(Boolean).join(' '),
  ];
  if (v.toAccount || v.toAmount)
    parts.push(
      '→ ' + [r.toAmount ? money(r.toAmount) : v.toAmount, v.toCurrency, v.toAccount].filter(Boolean).join(' '),
    );
  if (v.debt) parts.push(v.debt);
  if (v.date) parts.push(v.date);
  const more = [
    v.category,
    v.debtType,
    v.person,
    v.dueDate && 'Vence ' + v.dueDate,
    v.tag,
    v.project,
    v.notes,
  ].filter(Boolean);
  if (more.length) parts.push(more.join(' · '));
  const inferred = fields.filter((f) => r.origin[f] === 'inferido' && !['currency', 'toCurrency'].includes(f));
  if (inferred.length && !compact) parts.push('Inferido · ' + inferred.map((f) => labels[f]).join(', '));
  if (doubtful) parts.push(canConfirmConcept(r)
    ? '⚠ Concepto dudoso. Confírmalo o edítalo en el borrador.'
    : '⚠ Concepto dudoso. Edita el concepto para continuar.');
  const problems = r.problems.filter((f) => !doubtful || f !== 'description');
  if (problems.length)
    parts.push('⚠ ' + problems.map((f) => labels[f] + (r.origin[f] === 'ambiguo' ? ' (?)' : '')).join(', '));
  if (r.duplicate) parts.push('⚠ Posible duplicado');
  if (r.warning) parts.push('⚠ ' + r.warning);
  return parts.map((p) => (full ? p : short(p, partLimit))).join(compact && !doubtful ? ' · ' : '\n');
}
export function totals(rows: Row[]) {
  const totals = new Map<string, number>();
  for (const { r } of rows) {
    const add = (label: string, code?: string, n?: number) => {
      if (code && n) {
        const key = label + ' ' + code;
        totals.set(key, (totals.get(key) ?? 0) + n);
      }
    };
    add(r.display.kind ?? 'Operación', r.values.currency, r.amount);
    if (r.values.kind === 'EXCHANGE') add('Recibes', r.values.toCurrency, r.toAmount);
  }
  return Array.from(totals, ([k, v]) => k + ' ' + money(v)).join(' · ');
}

export function render(a: Access, b: Batch, rows: Row[], screen: Screen, voice: boolean) {
  const actions = new Map<string, Action>();
  const buttons: TelegramButton[][] = [];
  const lines = ['Eco · Lote ' + b.id.slice(-5).toUpperCase()];
  const selected = rows.filter(isSelected);
  const editable = rows.filter(isDraft);
  const index = screen.index ?? -1;
  const current = rows[index]?.r;
  const field = screen.field;
  const page = screen.page ?? 0;
  const name = screen.name ?? 'summary';
  const direct = a.chatId === a.telegramId;
  // Vincula la acción a la versión, identidad, valores y opciones que se vieron.
  const snapshot = JSON.stringify([
    a.userId,
    a.orgId,
    b.state,
    screen,
    voice,
    rows.map(({ draft, r }) => [
      draft.id,
      draft.state,
      draft.selected,
      r.values,
      r.display,
      r.problems,
      r.warning,
      r.duplicate,
      ...(r.defaultCurrency ? [r.defaultCurrency] : []),
      ...(direct && Object.keys(r.suggestions).length ? [r.suggestions] : []),
    ]),
  ]);
  const key = process.env.TELEGRAM_DATA_KEY!;
  function button(text: string, action: Action) {
    const route = action.op === 'confirmConcept' ? conceptPrefix : 'a:';
    const prefix = route + [b.id, b.version.toString(36), actions.size.toString(36)].join(':');
    const mac = createHmac('sha256', key)
      .update(snapshot)
      .update(JSON.stringify([prefix, action, text]))
      .digest('base64url')
      .slice(0, 16);
    const data = prefix + ':' + mac;
    actions.set(data, action);
    return { text: short(text, 48), callback_data: data };
  }
  const one = (text: string, action: Action) => buttons.push([button(text, action)]);
  const back = () => one('Volver al lote', { op: 'home' });
  const nav = (size: number, count: number) => {
    const controls = [];
    if (page > 0) controls.push(button('‹ Anterior', { op: 'page', index: page - 1 }));
    if ((page + 1) * size < count) controls.push(button('Siguiente ›', { op: 'page', index: page + 1 }));
    if (controls.length) buttons.push(controls);
  };
  if (screen.notice) lines.push(screen.notice);
  if (voice)
    lines.push('🎙 Compara los importes y las monedas con el audio. La transcripción puede confundir cifras.');
  if (b.state === 'CANCELLED') lines.push('Lote cancelado. Las solicitudes ya enviadas se gestionan en /mias.');
  else if (b.state === 'MERGED') lines.push('Borradores agrupados en otro lote.');
  else if (b.state === 'PAUSED') {
    lines.push('En pausa');
    one('Reanudar', { op: 'resume' });
  } else if (name === 'route' && screen.destination) {
    const { id, choices } = screen.destination;
    lines.push('¿Qué operación del lote ' + id.slice(-5).toUpperCase() + ' quieres corregir?');
    for (const item of choices.slice(page * 5, page * 5 + 5))
      one(item.label, { op: 'route', value: id, index: item.index });
    nav(5, choices.length);
    one('Volver a los lotes', { op: 'routes' });
  } else if (name === 'route' || name === 'merge') {
    lines.push(
      name === 'route'
        ? '¿Es una operación nueva o una corrección?'
        : 'Elige otro lote para añadir sus borradores aquí.',
    );
    const candidates = screen.candidates ?? [];
    for (const c of candidates.slice(page * 5, page * 5 + 5))
      one(c.label, { op: name === 'route' ? 'route' : 'combine', value: c.id });
    nav(5, candidates.length);
    if (name === 'route') {
      one('Es un lote nuevo', { op: 'new' });
      one('Cancelar', { op: 'cancel' });
    } else back();
  } else if (name === 'preview') {
    lines.push('Revisa la propuesta de corrección antes de aplicarla.');
    for (const item of screen.changes ?? []) {
      const idx = rows.findIndex((x) => x.draft.id === item.id);
      if (idx !== -1) lines.push(idx + 1 + '. ' + details(rows[idx].r, false, true));
    }
    buttons.push([button('Aplicar corrección', { op: 'apply' }), button('Descartar', { op: 'discard' })]);
  } else if (name === 'alias' && screen.alias) {
    lines.push('¿Recordar «' + screen.alias[0] + '» como «' + screen.alias[1] + '» solo para ti?');
    buttons.push([button('Recordar', { op: 'alias' }), button('Solo esta vez', { op: 'home' })]);
  } else if (name === 'add') {
    lines.push('Responde a este mensaje con el texto o audio de las nuevas operaciones.');
    back();
  } else if (name === 'cancel' || name === 'remove') {
    lines.push(
      name === 'remove' ? '¿Eliminar el borrador ' + (index + 1) + '?' : '¿Cancelar los borradores no enviados?',
    );
    one('Sí, confirmar', { op: name === 'remove' ? 'delete' : 'stop', index });
    if (screen.inputId) one('Volver a los lotes', { op: 'routes' });
    else back();
  } else if (name === 'confirm') {
    lines.push(
      'Enviar ' + selected.length + ' a Aprobaciones · PENDING',
      'Los saldos no cambiarán hasta la revisión manual.',
    );
    for (const row of selected) lines.push(rows.indexOf(row) + 1 + '. ' + details(row.r, false, true));
    lines.push(totals(selected));
    if (selected.length && selected.every((x) => !x.r.problems.length && !x.r.warning))
      one(selected.some((x) => x.r.duplicate) ? 'Confirmar incluso posibles duplicados' : 'Confirmar envío', {
        op: 'send',
      });
    back();
  } else if (name === 'field' && field) {
    lines.push(promptFor(field) + ' · ' + (index < 0 ? 'selección' : 'operación ' + (index + 1)));
    const info = current ?? selected[0]?.r;
    let choices = info?.options[field] ?? [];
    if (index < 0 && field === 'account') {
      choices = choices.filter(c => selected.every(({ r }) => r.options.account?.some(v => v.id === c.id)));
    }
    if (direct && current?.suggestions[field]) lines.push('Sugerencia según historial · ' + current.suggestions[field]);
    if (!choices.length) lines.push(index < 0 && field === 'account'
      ? 'No hay una cuenta compatible con toda la selección. Elige la cuenta de cada gasto por separado.'
      : 'Responde a este formulario con texto o audio.');
    for (const c of choices.slice(page * 6, page * 6 + 6)) one(c.label, { op: 'pick', field, index, value: c.id });
    nav(6, choices.length);
    if (current && (current.op.fields[field] || current.op.ambiguous.includes(field)))
      one('Quitar este dato', { op: 'clear', index, field });
    back();
  } else if (name === 'edit' && current) {
    lines.push('Operación ' + (index + 1), details(current));
    const options = [...new Set([...current.problems, ...activeFields(current.values.kind)])];
    for (let j = 0; j < options.length; j += 2)
      buttons.push(
        options
          .slice(j, j + 2)
          .map((f) =>
            button((current.problems.includes(f) ? '⚠ ' : '') + labels[f], { op: 'field', field: f, index }),
          ),
      );
    one('Eliminar operación', { op: 'remove', index });
    back();
  } else {
    const count = (n: number, singular: string, plural: string) => n + ' ' + (n === 1 ? singular : plural);
    lines.push(count(rows.length,'operación','operaciones') + ' · ' + count(selected.length,'seleccionada','seleccionadas'));
    const start = page * 4;
    for (const [n, row] of rows.entries()) {
      if (n < start || n >= start + 4) continue;
      lines.push(
        n +
          1 +
          '. ' +
          (row.draft.entryId
            ? (row.status ?? 'Consulta el estado en /mias')
            : details(row.r, !!a.preference?.compact) + (row.status ? '\n' + row.status : '')),
      );
      if (isDraft(row)) {
        buttons.push([
          button((row.draft.selected ? '✓ ' : '○ ') + (n + 1), { op: 'toggle', index: n }),
          button('Editar ' + (n + 1), { op: 'edit', index: n }),
        ]);
        if (name === 'summary' && b.state === 'ACTIVE' && !row.draft.entryId && doubtfulConcept(row.r)) {
          const suffix = rows.length === 1 ? '' : ' ' + (n + 1);
          if (canConfirmConcept(row.r) && lines.join('\n\n').length <= 4096) {
            one('Confirmar concepto' + suffix, { op: 'confirmConcept', index: n, value: row.draft.id });
          } else {
            one('Editar concepto' + suffix, { op: 'field', index: n, field: 'description' });
          }
        }
        const alternative = direct && row.r.suggestions.currency;
        const quick = [];
        if (row.r.values.kind === 'EXPENSE' && row.r.problems.includes('account')) {
          quick.push(button(rows.length === 1 ? 'Elegir cuenta' : 'Cuenta ' + (n + 1), {op:'field', field:'account', index:n}));
        }
        if (alternative) {
          lines.push('Tus últimos 3 gastos con este concepto fueron en ' + alternative + '.');
          quick.push(button('Usar ' + alternative + (rows.length === 1 ? '' : ' en ' + (n + 1)), {
            op:'pick', field:'currency', value:alternative, index:n,
          }));
        }
        if (quick.length) buttons.push(quick);
      }
    }
    nav(4, rows.length);
    if (selected.length) lines.push(totals(selected));
    if (rows.some((x) => x.draft.entryId)) lines.push('Mis solicitudes /mias · Revisar /revisar');
    if (editable.length) {
      if (selected.length > 1)
        buttons.push([
          button('Cuenta común', { op: 'field', index: -1, field: 'account' }),
          button('Fecha común', { op: 'field', index: -1, field: 'date' }),
        ]);
      buttons.push([button('Añadir', { op: 'add' }), button('Agrupar', { op: 'merge' })]);
      if (selected.length && selected.length < editable.length) one('Separar selección', { op: 'split' });
      if (selected.length) one('Enviar selección a aprobación', { op: 'confirm' });
      buttons.push([button('Pausar', { op: 'pause' }), button('Cancelar', { op: 'cancel' })]);
    }
  }
  // Nunca ofrecer confirmar una selección cuyo resumen no se puede leer completo.
  let text = lines.filter(Boolean).join('\n\n');
  if (text.length > 4050 && (name === 'confirm' || name === 'preview')) {
    buttons.length = 0;
    actions.clear();
    text = 'El resumen es demasiado largo. Divide el lote o corrige menos operaciones a la vez.';
    if (name === 'preview') one('Descartar corrección', { op: 'discard' });
    else back();
  }
  return { text: text.slice(0, 4096), buttons, actions };
}
