import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { AssistantInput } from '@prisma/client';
import { TelegramClient } from '../telegram/telegram.client';
import { TelegramFile } from '../telegram/telegram-update';
import { Access, Configuration, valid } from './configuration';
import { emptyOperation, Field, Interpretation, isKind, normalize } from './operations';
import { AssistantAI } from './providers';

const columns: Record<string, Field> = {
  tipo: 'kind',
  importe: 'amount',
  concepto: 'description',
  descripcion: 'description',
  cuenta: 'account',
  moneda: 'currency',
  fecha: 'date',
  categoria: 'category',
  destino: 'toAccount',
  recibes: 'toAmount',
  moneda_destino: 'toCurrency',
  persona: 'person',
  sentido: 'debtType',
  deuda: 'debt',
  vencimiento: 'dueDate',
  nota: 'notes',
  proyecto: 'project',
  etiqueta: 'tag',
};
const kinds: Record<string, string> = {
  gasto: 'EXPENSE',
  ingreso: 'INCOME',
  cambio: 'EXCHANGE',
  transferencia: 'TRANSFER',
  deuda: 'DEBT_CREATE',
  pago: 'DEBT_PAYMENT',
};
function values(line: string, delimiter: string): string[] {
  const list: string[] = [];
  let value = '',
    quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"' && quoted && line[i + 1] === c) {
      value += '"';
      i++;
    } else if (c === '"') quoted = !quoted;
    else if (c === delimiter && !quoted) {
      list.push(value.trim());
      value = '';
    } else value += c;
  }
  valid(!quoted);
  return [...list, value.trim()];
}
export function parseDocument(csv: string): Interpretation {
  const [header, ...lines] = csv
    .replace(/^\uFEFF/, '')
    .trim()
    .split(/\r?\n/);
  valid(lines.length && lines.length <= 25);
  const delimiter = header.includes(';') ? ';' : ',';
  const keys = values(header, delimiter).map((k) => {
    valid(Object.hasOwn(columns, normalize(k)));
    return columns[normalize(k)];
  });
  valid(keys.includes('amount') && keys.includes('description') && new Set(keys).size === keys.length);
  return {
    intent: 'NEW',
    operations: lines.map((line) => {
      const cells = values(line, delimiter);
      valid(cells.length === keys.length);
      const operation = emptyOperation();
      operation.document = true;
      for (const [i, field] of keys.entries()) {
        let value = cells[i];
        if (!value) continue;
        valid(value.length <= 180 && !/^[=+@-]|[\x00-\x1f]/.test(value));
        if (field === 'kind') {
          value = Object.hasOwn(kinds, normalize(value)) ? kinds[normalize(value)] : value.toUpperCase();
          valid(isKind(value));
        }
        if (field === 'debtType') valid(value === 'RECEIVABLE' || value === 'PAYABLE');
        operation.fields[field] = value;
      }
      return { operation, target: 0 };
    }),
  };
}

export type Media = 'jpeg' | 'png' | 'pdf' | 'xlsx' | 'csv';
export function mediaType(file: TelegramFile, b: Buffer): Media {
  if (b.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return 'jpeg';
  if (b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'png';
  if (b.subarray(0, 5).toString() === '%PDF-') return 'pdf';
  if (b.subarray(0, 4).toString() === 'PK\x03\x04' && file.file_name?.toLowerCase().endsWith('.xlsx')) return 'xlsx';
  valid(file.file_name?.toLowerCase().endsWith('.csv') && b.length <= 128 * 1024 && !b.includes(0));
  return 'csv';
}

@Injectable()
export class Documents {
  constructor(
    private readonly config: Configuration,
    private readonly client: TelegramClient,
    private readonly ai: AssistantAI,
  ) {}
  async extract(a: Access, input: AssistantInput, file: TelegramFile) {
    await this.config.recheck(a);
    const data = await this.client.download(file.file_id, 4 * 1024 * 1024);
    try {
      const type = mediaType(file, data);
      const hash = createHash('sha256').update(data).digest('hex');
      await this.config.db.assistantInput.update({
        where: { id: input.id },
        data: { documentRef: type + ':' + hash },
      });
      const text =
        type === 'csv'
          ? new TextDecoder('utf-8', { fatal: true }).decode(data)
          : await this.ai.document(a, input, data, type);
      return parseDocument(text);
    } finally {
      data.fill(0);
    }
  }
}
