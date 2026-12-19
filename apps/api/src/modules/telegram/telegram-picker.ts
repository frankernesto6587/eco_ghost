import { signedButton, verifiedButton } from './telegram-crypto';
import { TelegramExpenseDraft } from '@prisma/client';
import { COUNTED } from '../../common/tx-filters';
import { PrismaService } from '../../prisma/prisma.service';
import { TelegramButton } from './telegram.client';

export interface TelegramForm {
  text: string;
  buttons: TelegramButton[][];
}

export function expenseSummary(draft: TelegramExpenseDraft) {
  return `${draft.description}\n${(draft.amount / 100).toFixed(2)} ${draft.currency} · ${draft.accountName}`;
}

function button(draft: TelegramExpenseDraft, text: string, action: string, arg = '') {
  const body = `e:${draft.version}:${action}:${arg}`;
  return { text, callback_data: signedButton('expense:' + draft.id, body) };
}

export function parseButton(id: string, data: string) {
  const parts = verifiedButton('expense:' + id, data)?.match(/^e:(\d+):([a-z]):([\w-]*)$/);
  if (!parts) return null;
  return { version: Number(parts[1]), action: parts[2], arg: parts[3] };
}

type Choice = { id: string; name: string; action: string };

async function categories(db: PrismaService, draft: TelegramExpenseDraft): Promise<Choice[]> {
  const { orgId, categoryId } = draft;
  const [all, counts] = await Promise.all([
    db.category.findMany({
      where: { orgId, kind: { not: 'INCOME' } },
      select: { id: true, name: true, parentId: true },
    }),
    db.transaction.groupBy({
      by: ['categoryId'],
      where: { orgId, type: 'EXPENSE', ...COUNTED, categoryId: { not: null } },
      _count: { id: true },
    }),
  ]);
  const usage = new Map(counts.map((c) => [c.categoryId, c._count.id]));
  const parents = new Set<string>();
  for (const row of all) {
    if (row.parentId) {
      parents.add(row.parentId);
      usage.set(row.parentId, (usage.get(row.parentId) ?? 0) + (usage.get(row.id) ?? 0));
    }
  }
  return all.filter((c) => c.parentId === categoryId)
    .sort((a, b) => (usage.get(b.id) ?? 0) - (usage.get(a.id) ?? 0) || a.name.localeCompare(b.name))
    .map((c) => parents.has(c.id) && !categoryId
      ? { id: c.id, name: c.name + ' →', action: 'p' }
      : { id: c.id, name: c.name, action: 'c' });
}

async function accounts(db: PrismaService, orgId: string): Promise<Choice[]> {
  const rows = await db.account.findMany({
    where: { orgId, isActive: true },
    select: { id: true, name: true, currency: true },
    orderBy: { name: 'asc' },
  });
  return rows.map((a) => ({ id: a.id, name: `${a.name} (${a.currency})`, action: 'a' }));
}

export async function form(db: PrismaService, draft: TelegramExpenseDraft): Promise<TelegramForm> {
  const cancel = button(draft, 'Cancelar', 'x');
  if (draft.state === 'CONFIRM') {
    return {
      text: '¿Registrar este gasto?\n' + expenseSummary(draft),
      buttons: [[button(draft, 'Elegir categoría', 'y'), cancel]],
    };
  }
  const [stage, index] = draft.state.split(':');
  const account = stage === 'ACCOUNT';
  const choices = account ? await accounts(db, draft.orgId) : await categories(db, draft);
  const page = Number(index);
  const start = page * 12;
  const buttons: TelegramButton[][] = [];
  const visible = choices.slice(start, start + 12);
  for (let i = 0; i < visible.length; i += 2) {
    buttons.push(visible.slice(i, i + 2).map((choice) => button(draft, choice.name, choice.action, choice.id)));
  }
  const nav: TelegramButton[] = [];
  if (page > 0) nav.push(button(draft, '← Anterior', 'n', String(page - 1)));
  if (start + 12 < choices.length) nav.push(button(draft, 'Más →', 'n', String(page + 1)));
  if (nav.length) buttons.push(nav);
  buttons.push(draft.categoryId ? [button(draft, '← Volver', 'b'), cancel] : [cancel]);
  const prompt = draft.categoryId ? 'Elige una subcategoría para guardar' : 'Elige una categoría para guardar';
  const text = account ? 'Elige la cuenta de gastos predeterminada' : prompt + '\n' + expenseSummary(draft);
  return { text: visible.length ? text : 'No hay opciones disponibles. Revisa los ajustes de Eco.', buttons };
}
