import { PrismaService } from '../../prisma/prisma.service';
import { ApprovalsService } from '../approvals/approvals.service';
import { UpdateTransactionDto } from '../transactions/dto';
import { valid } from './configuration';
import { calendar, cents, money, normalize } from './operations';

export type ReviewItem = Awaited<ReturnType<ApprovalsService['list']>>['data'][number];
export interface ReviewCorrection { edits: UpdateTransactionDto; preview: string[] }

function one<T>(rows: T[], name: string) {
  valid(rows.length === 1, rows.length ? `${name} ambiguo. Indica un nombre único.` : `No encuentro ese valor de ${name}.`);
  return rows[0];
}

/** Las correcciones que pueden terminar en una aprobación son literales y no invocan un modelo. */
export async function reviewCorrection(db: PrismaService, orgId: string, item: ReviewItem, text: string, at: Date): Promise<ReviewCorrection> {
  const edits: UpdateTransactionDto = {};
  const preview: string[] = [];
  const lines = text.trim().split(/\r?\n/);
  valid(text.length <= 850 && lines.length <= 8, 'Escribe hasta ocho cambios breves, uno por línea.');
  const used = new Set<string>();
  for (const line of lines) {
    const pair = /^([^\s:=]+)(?:\s*[:=]\s*|\s+)(.+)$/u.exec(line.trim());
    valid(pair && pair[2].trim(), 'Indica el campo y su valor en la misma línea.');
    const key = normalize(pair[1]);
    const field = key === 'monto' ? 'importe' : key === 'descripcion' ? 'concepto' : key === 'origen' ? 'cuenta' : key;
    valid(!used.has(field), 'Hay un campo repetido. Envía un único valor por campo.');
    used.add(field);
    const value = pair[2].trim();
    if (field === 'importe' || field === 'recibes') {
      const amount = cents(value);
      valid(amount, 'Usa un importe positivo con un máximo de dos decimales.');
      if (field === 'recibes') {
        valid(item.kind === 'EXCHANGE' && item.to, 'Recibes solo corresponde a cambios de moneda.');
        edits.toAmount = amount;
        preview.push(`Recibes · ${money(amount)} ${item.to.currency}`);
      } else {
        edits.amount = amount;
        preview.push(`Importe · ${money(amount)} ${item.from.currency}`);
      }
    } else if (field === 'fecha') {
      const date = calendar(value, at);
      valid(date, 'Usa una fecha válida en formato AAAA-MM-DD.');
      edits.date = date;
      preview.push('Fecha · ' + date);
    } else if (field === 'concepto' || field === 'nota') {
      if (field === 'concepto') edits.description = value;
      else edits.notes = value;
      preview.push((field === 'concepto' ? 'Concepto' : 'Nota') + ' · ' + value);
    } else if (field === 'cuenta' || field === 'destino') {
      const leg = field === 'destino' ? item.to : item.from;
      valid(leg, 'El destino solo corresponde a transferencias y cambios.');
      const accounts = await db.account.findMany({
        where: { orgId, isActive: true, currency: leg.currency }, select: { id: true, name: true },
      });
      const account = one(accounts.filter((a) => normalize(a.name) === normalize(value)), 'cuenta en ' + leg.currency);
      if (field === 'cuenta') edits.accountId = account.id;
      else edits.toAccountId = account.id;
      preview.push((field === 'cuenta' ? 'Cuenta' : 'Destino') + ` · ${account.name} (${leg.currency})`);
    } else if (field === 'categoria') {
      const categories = await db.category.findMany({
        where: { orgId }, select: { id: true, parentId: true, name: true },
      });
      const names = new Map(categories.map((c) => [c.id, c.name]));
      const choices = categories.map((c) => ({
        ...c, label: c.parentId ? names.get(c.parentId) + ' / ' + c.name : c.name,
      }));
      const category = one(choices.filter((c) => [c.name, c.label].some((n) => normalize(n) === normalize(value))), 'categoría');
      edits.categoryId = category.id;
      preview.push('Categoría · ' + category.label);
    } else valid(false, 'Campo desconocido. Usa los nombres que aparecen en el formulario.');
  }
  valid(preview.length > 0 && preview.join('\n').length <= 1200, 'Revisa la longitud de los cambios.');
  return { edits, preview };
}
