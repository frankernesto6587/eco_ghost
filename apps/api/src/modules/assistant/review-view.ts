import { AssistantBatch } from '@prisma/client';
import { signedButton } from '../telegram/telegram-crypto';
import { TelegramButton } from '../telegram/telegram.client';
import { kinds, money } from './operations';
import { ReviewCorrection, ReviewItem } from './review-edits';

export const PAGE = 4;
export const MAX_SELECTED = 8;
export type Ref = { id: string; version: number };
export type Intent = 'approve' | 'correct' | 'reject' | 'request' | 'edit' | 'resubmit' | 'withdraw' | 'batch';
export interface ReviewScreen {
  owner: string;
  authorization: string;
  mode: 'mine' | 'review';
  page: number;
  visible: Ref[];
  selected: Ref[];
  detail?: Ref;
  intent?: Intent;
  correction?: ReviewCorrection;
  reason?: string;
  note?: string;
  executing?: number;
}

export const ref = ({ id, version }: Ref): Ref => ({ id, version });
export const same = (a: Ref, b: Ref) => a.id === b.id && a.version === b.version;
export const findItem = (items: ReviewItem[], target: Ref) => items.find((i) => same(i, target));
const clean = (s?: string | null, max = 65) => {
  const value = (s ?? '').replace(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/g, ' ').trim();
  return value.length > max ? value.slice(0, max) + '…' : value;
};

function describe(item: ReviewItem, full = false) {
  const { from, to, debt } = item;
  const leg = (account: typeof from) => `${clean(account.accountName, full ? 120 : 36)} · ${money(account.amount)} ${account.currency}`;
  const lines = [
    `${kinds[item.kind]} · ${clean(item.description, full ? 260 : 65)}`,
    leg(from) + (to ? ' → ' + leg(to) : ''),
    debt ? (debt.type === 'RECEIVABLE' ? 'Por cobrar' : 'Por pagar') + ' · ' + clean(debt.personName, 36) : '',
    [item.calendarDate, clean(item.category?.name, 32), clean(item.author.name, 28)].filter(Boolean).join(' · '),
  ];
  if (full && item.notes) lines.push('Nota · ' + clean(item.notes, 360));
  if (item.status === 'REJECTED') {
    lines.push((item.correctionRequested ? 'Corrección solicitada' : 'Rechazada') + ' · ' + clean(item.rejectionReason, full ? 400 : 60));
  } else if (full) lines.push('Pendiente de aprobación');
  return lines.filter(Boolean).join('\n');
}

export function needsReply(s: ReviewScreen) {
  return ((s.intent === 'reject' || s.intent === 'request') && !s.reason) ||
    ((s.intent === 'correct' || s.intent === 'edit') && !s.correction);
}

export function available(item: ReviewItem, mode: ReviewScreen['mode']): Intent[] {
  if (mode === 'mine') return item.status === 'REJECTED' ? ['edit', 'resubmit', 'withdraw'] : ['edit', 'withdraw'];
  return item.canApprove ? ['approve', 'correct', 'reject', 'request'] : ['reject', 'request'];
}

const confirmations: Record<Intent, string> = {
  approve: 'Aprobar movimiento', correct: 'Corregir y aprobar', reject: 'Rechazar con motivo',
  request: 'Pedir corrección', edit: 'Guardar y enviar a revisión', resubmit: 'Reenviar a revisión',
  withdraw: 'Retirar solicitud', batch: 'Aprobar selección',
};

export function reviewView(batch: AssistantBatch, s: ReviewScreen, items: ReviewItem[]) {
  const button = (text: string, action: string, index = 0): TelegramButton => ({
    text, callback_data: signedButton('review:' + batch.id, `a:r:${batch.version}:${action}:${index}`),
  });
  const buttons: TelegramButton[][] = [];
  const mine = s.mode === 'mine';
  const lines = [mine ? 'Mis solicitudes de IA · Este tema' : 'Revisión de IA · Este tema'];
  if (s.note) lines.push(s.note);
  const detail = s.detail && findItem(items, s.detail);
  if (s.intent === 'batch') {
    lines.push('Al confirmar se registrará cada solicitud que siga siendo válida.');
    s.selected.forEach((selected, i) => {
      const item = findItem(items, selected);
      lines.push(`${i + 1}. ${item ? describe(item) : 'Cambió desde la selección'}`);
    });
    buttons.push([button(`Aprobar ${s.selected.length} solicitudes`, 'confirm')], [button('Volver', 'back')]);
  } else if (detail) {
    lines.push(describe(detail, true));
    if (s.intent) {
      lines.push(confirmations[s.intent]);
      if (needsReply(s)) {
        if (s.intent === 'reject' || s.intent === 'request') {
          lines.push('Responde a este mensaje con el motivo por escrito, de 3 a 1000 caracteres.');
        } else {
          const fields = ['importe', 'cuenta', 'categoría', 'concepto', 'fecha', 'nota'];
          if (detail.to) fields.push('destino');
          if (detail.kind === 'EXCHANGE') fields.push('recibes');
          lines.push('Responde a este mensaje con un cambio por línea. Ejemplo\nimporte 75,50\nfecha 2026-01-20\n\nCampos · ' + fields.join(', '));
        }
      } else {
        if (s.reason) lines.push('Motivo · ' + clean(s.reason, 1000));
        if (s.correction) lines.push('Cambios propuestos\n' + s.correction.preview.map((t) => clean(t, 1200)).join('\n'));
        if (['approve', 'correct'].includes(s.intent)) lines.push('Al confirmar se registrará el movimiento.');
        if (['edit', 'resubmit'].includes(s.intent)) lines.push('La solicitud quedará pendiente de aprobación manual.');
        buttons.push([button(confirmations[s.intent], 'confirm')]);
      }
      buttons.push([button('Cancelar acción', 'cancel')]);
    } else {
      if (mine) {
        buttons.push([button('Editar', 'edit'), button('Retirar', 'withdraw')]);
        if (detail.status === 'REJECTED') buttons.push([button('Reenviar', 'resubmit')]);
      } else {
        if (detail.canApprove) buttons.push([button('Aprobar', 'approve'), button('Corregir y aprobar', 'correct')]);
        else lines.push('Debe aprobarla otro propietario o administrador.');
        buttons.push([button('Pedir corrección', 'request'), button('Rechazar', 'reject')]);
      }
      buttons.push([button('Volver a la lista', 'back')]);
    }
  } else {
    if (!items.length) lines.push('Sin solicitudes por revisar.');
    if (items.length > PAGE) lines.push(`Página ${s.page + 1} de ${Math.ceil(items.length / PAGE)}`);
    for (const [index, item] of items.slice(s.page * PAGE, s.page * PAGE + PAGE).entries()) {
      const number = index + 1;
      const chosen = s.selected.some((v) => same(v, item));
      lines.push(`${number}. ${describe(item)}`);
      const row = [button(`Ver ${number}`, 'view', index)];
      if (!mine && item.canApprove) row.push(button(chosen ? `✓ Quitar ${number}` : `Seleccionar ${number}`, 'select', index));
      buttons.push(row);
    }
    const nav: TelegramButton[] = [];
    if (s.page > 0) nav.push(button('← Anterior', 'prev'));
    if ((s.page + 1) * PAGE < items.length) nav.push(button('Más →', 'next'));
    if (nav.length) buttons.push(nav);
    if (!mine && s.selected.length) buttons.push([button(`Revisar selección (${s.selected.length})`, 'batch')]);
    buttons.push([button('Actualizar', 'refresh'), button('Cerrar', 'close')]);
  }
  return { text: lines.join('\n\n'), buttons };
}
