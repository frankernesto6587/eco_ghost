import { dayKey } from '../../common/date-range.util';
import { ConflictException, HttpException, Injectable } from '@nestjs/common';
import { AssistantInput, Prisma } from '@prisma/client';
import { TelegramClient } from '../telegram/telegram.client';
import { InspectionService } from './inspection/inspection.service';
import { seal } from '../telegram/telegram-crypto';
import { Access, Configuration, json, scope, valid } from './configuration';
import { FinancialCapabilities, operationOf } from './capabilities';
import { Batch, Candidate, Change, isDraft, isSelected, render, Row, Screen, visible } from './forms';
import { Interpretation, mergeFields, Operation } from './operations';

type Tx = Prisma.TransactionClient;
const drafts = { orderBy: [{ createdAt: 'asc' as const }, { position: 'asc' as const }, { id: 'asc' as const }] };
const expires = (a: Access) => new Date(Date.now() + a.settings.expiryHours * 3_600_000);
const active = { state: { in: ['ACTIVE', 'PAUSED'] } };
export const noLongerAvailable = () => new ConflictException('El formulario ha cambiado o ha caducado.');

@Injectable()
export class Batches {
  constructor(
    readonly config: Configuration,
    private readonly financial: FinancialCapabilities,
    private readonly client: TelegramClient,
    private readonly inspections: InspectionService,
  ) {}
  get db() {
    return this.config.db;
  }
  async load(a: Access, by: { id: string } | { messageId: number }): Promise<Batch | null> {
    return this.db.assistantBatch.findFirst({
      where: { ...scope(a), ...by, ...active, expiresAt: { gt: new Date() } },
      include: { drafts },
    });
  }
  async candidates(a: Access, skip?: string): Promise<Candidate[]> {
    const batches = await this.db.assistantBatch.findMany({
      where: {
        ...scope(a),
        ...active,
        expiresAt: { gt: new Date() },
        ...(skip && { id: { not: skip } }),
        drafts: { some: { state: 'DRAFT' } },
      },
      include: { drafts },
      orderBy: { updatedAt: 'desc' },
    });
    return batches
      .filter((b) => canCombine(b))
      .map((b) => {
        const list = b.drafts.filter((d) => d.state === 'DRAFT');
        const first = operationOf(list[0].data).fields;
        return {
          id: b.id,
          version: b.version,
          label: [
            b.id.slice(-5).toUpperCase(),
            b.state === 'PAUSED' ? 'En pausa' : '',
            first.description ?? first.amount ?? 'Borrador',
            list.length + ' op.',
          ]
            .filter(Boolean)
            .join(' · '),
        };
      });
  }
  async context(a: Access, b: Batch) {
    const screen = b.screen as Screen;
    const entities = await this.financial.entities(a);
    const entries = await this.db.transaction.findMany({
      where: {
        orgId: a.orgId,
        createdBy: a.userId,
        id: { in: b.drafts.flatMap((d) => (d.entryId ? [d.entryId] : [])) },
      },
      select: {
        id: true,
        status: true,
        correctionRequested: true,
        deletedAt: true,
        version: true,
        amount: true,
        description: true,
        date: true,
        account: { select: { currency: true, name: true } },
        linkedTransaction: { select: { amount: true, account: { select: { currency: true, name: true } } } },
      },
    });
    const rows: Row[] = [];
    const signatures = new Set<string>();
    for (const draft of b.drafts.filter(visible)) {
      const change = screen.changes?.find((p) => p.id === draft.id);
      const data = operationOf(draft.data);
      const op = change ? mergeFields(data, change.patch, draft.createdAt) : data;
      const r = this.financial.resolve(op, entities, draft.createdAt);
      const signature = JSON.stringify(r.values);
      if (signatures.has(signature)) r.duplicate = true;
      signatures.add(signature);
      const entry = entries.find((x) => x.id === draft.entryId);
      let status: string | undefined;
      if (entry) {
        const state = entry.deletedAt
          ? 'Retirada'
          : entry.correctionRequested
            ? 'Corrección solicitada'
            : { PENDING: 'Pendiente', APPROVED: 'Aprobada', REJECTED: 'Rechazada' }[entry.status];
        const other = entry.linkedTransaction;
        status =
          state +
          ' · ' +
          dayKey(entry.date) +
          ' · ' +
          entry.description.slice(0, 100) +
          '\n' +
          (entry.amount / 100).toFixed(2) +
          ' ' +
          entry.account.currency +
          ' · ' +
          entry.account.name +
          (other
            ? ' → ' + (other.amount / 100).toFixed(2) + ' ' + other.account.currency + ' · ' + other.account.name
            : '');
      } else if (draft.state === 'SENDING') status = 'Enviando…';
      if (draft.state === 'DRAFT' && draft.selected && screen.name === 'confirm') {
        await this.financial.check(a, r);
        const v = r.values;
        if (v.account && v.kind && v.date && r.amount && !r.duplicate) {
          const matches = await this.inspections.matches(a, v.account, r.amount, v.description ?? '', v.date, v.kind);
          r.duplicate = matches.some((m) => m.confidence !== 'baja');
        }
      }
      rows.push({ draft, r, status });
    }
    // No incluimos la transcripción en la vista del grupo. Solo hace falta saber si se dictó el importe.
    const sources =
      screen.name === 'preview' && screen.inputId
        ? [screen.inputId]
        : screen.name === 'confirm'
          ? rows.filter(isSelected).map(({ draft }) => draft.inputId)
          : [];
    const voice =
      sources.length > 0 &&
      !!(await this.db.assistantInput.findFirst({
        where: { ...scope(a), id: { in: sources }, audioRef: { not: null } },
        select: { id: true },
      }));
    return { screen, rows, view: render(a, b, rows, screen, voice) };
  }
  async refresh(a: Access, id: string, replyTo?: number) {
    const b = await this.db.assistantBatch.findFirst({ where: { id, ...scope(a) }, include: { drafts } });
    if (!b || b.expiresAt <= new Date()) return;
    const { view } = await this.context(a, b);
    await this.config.recheck(a);
    if (b.messageId) await this.client.edit(a.chatId, b.messageId, view.text, { buttons: view.buttons });
    else {
      const sent = await this.client.send(a.chatId, view.text, {
        threadId: a.threadId,
        replyTo,
        buttons: view.buttons,
      });
      await this.db.assistantBatch.updateMany({
        where: { id, messageId: null },
        data: { messageId: sent.message_id },
      });
    }
    // Una salida de Telegram más lenta no puede dejar el formulario con una versión antigua.
    const current = await this.db.assistantBatch.findUnique({ where: { id }, select: { version: true } });
    if (current && current.version !== b.version) await this.refresh(a, id);
  }
  async audit(tx: Tx, a: Access, batchId: string, action: string, metadata: object = {}) {
    await tx.auditLog.create({
      data: {
        orgId: a.orgId,
        userId: a.userId,
        entity: 'AssistantBatch',
        entityId: batchId,
        action: 'ASSISTANT_' + action.toUpperCase(),
        metadata: json(metadata),
      },
    });
  }
  async advance(tx: Tx, a: Access, b: Batch, screen: Screen, action: string, state = b.state) {
    const changed = await tx.assistantBatch.updateMany({
      where: { id: b.id, ...scope(a), version: b.version, state: b.state, expiresAt: { gt: new Date() } },
      data: { version: { increment: 1 }, screen: json(screen), state },
    });
    if (!changed.count) throw noLongerAvailable();
    await this.audit(tx, a, b.id, action, { version: b.version + 1, inputId: screen.inputId });
  }
  async create(tx: Tx, a: Access, screen: Screen = {}) {
    const result = await tx.assistantBatch.create({
      data: { ...scope(a), expiresAt: expires(a), screen: json(screen) },
    });
    await this.audit(tx, a, result.id, 'OPEN', { inputId: screen.inputId });
    return result.id;
  }
  async finishInput(tx: Tx, a: Access, input: AssistantInput, batchId: string) {
    const changed = await tx.assistantInput.updateMany({
      where: { id: input.id, ...scope(a), state: { not: 'DONE' } },
      data: { state: 'DONE', extraction: null, ...(!a.settings.retentionHours && { transcript: null }) },
    });
    if (changed.count !== 1) throw noLongerAvailable();
    await this.audit(tx, a, batchId, 'INPUT', { inputId: input.id, messageId: input.messageId });
  }
  async attach(a: Access, input: AssistantInput, data: Interpretation, at: Date, b?: Batch, route = false) {
    const candidates = route ? await this.candidates(a) : [];
    const screen: Screen = route ? { name: 'route', candidates, inputId: input.id } : {};
    valid(
      !b || b.drafts.filter(visible).length + data.operations.length <= 25,
      'Divide el lote en grupos de hasta 25.',
    );
    const id = await this.db.$transaction(async (tx) => {
      const batchId = b?.id ?? (await this.create(tx, a, screen));
      if (b) await this.advance(tx, a, b, screen, 'ADD');
      for (const [position, { operation, target }] of data.operations.entries()) {
        const op = mergeFields({ fields: {}, confirmed: [], ambiguous: [], version: 1 }, operation, at);
        await tx.assistantDraft.create({
          data: { batchId, inputId: input.id, position, createdAt: at, data: json({ ...op, target }) },
        });
      }
      await this.finishInput(tx, a, input, batchId);
      return batchId;
    });
    return id;
  }
  async preview(a: Access, b: Batch, changes: Change[], input: AssistantInput) {
    await this.db.$transaction(async (tx) => {
      await this.advance(tx, a, b, { name: 'preview', changes, inputId: input.id }, 'PROPOSE');
      await this.finishInput(tx, a, input, b.id);
    });
  }
  async setData(tx: Tx, a: Access, b: Batch, id: string, op: Operation, inputId?: string) {
    const old = b.drafts.find((d) => d.id === id && d.state === 'DRAFT');
    if (!old) throw noLongerAvailable();
    const changed = await tx.assistantDraft.updateMany({
      where: { id, batchId: b.id, state: 'DRAFT' },
      data: { data: json(op) },
    });
    if (!changed.count) throw noLongerAvailable();
    await this.audit(tx, a, b.id, 'EDIT', { id, inputId, revision: seal({ before: old.data, after: op }) });
  }

  async submit(a: Access, b: Batch, rows: Row[]) {
    const selected = rows.filter(isSelected);
    valid(selected.length && selected.every((x) => !x.r.problems.length && !x.r.warning));
    await this.db.$transaction(async (tx) => {
      await this.advance(tx, a, b, {}, 'CONFIRM');
      for (const { draft, r } of selected) {
        // Congela las referencias revisadas para que un alias posterior no pueda cambiar el destino.
        const op = structuredClone(r.op);
        for (const [key] of Object.entries(r.options)) {
          const f = key as keyof typeof r.options;
          if (r.values[f]) {
            op.fields[f] = r.values[f];
            if (!op.confirmed.includes(f)) op.confirmed.push(f);
          }
        }
        const sending = await tx.assistantDraft.updateMany({
          where: { id: draft.id, state: 'DRAFT', selected: true },
          data: { state: 'SENDING', data: json(op) },
        });
        if (!sending.count) throw noLongerAvailable();
      }
    });
    await this.deliver(a, b.id);
  }

  async deliver(a: Access, id: string) {
    const b = await this.load(a, { id });
    if (!b || b.state !== 'ACTIVE') return;
    const sending = b.drafts.filter((d) => d.state === 'SENDING');
    if (!sending.length) return;
    const entities = await this.financial.entities(a);
    let failures = 0;
    for (const draft of sending) {
      const r = this.financial.resolve(operationOf(draft.data), entities, draft.createdAt);
      try {
        await this.config.recheck(a);
        await this.financial.execute(a, r, draft.id);
      } catch (err) {
        if (!(err instanceof HttpException)) throw err;
        const changed = await this.db.assistantDraft.updateMany({
          where: { id: draft.id, state: 'SENDING', entryId: null },
          data: { state: 'DRAFT' },
        });
        failures += changed.count;
      }
    }
    if (failures)
      await this.db.assistantBatch.updateMany({
        where: { id, version: b.version },
        data: {
          screen: json({ notice: failures + ' sin enviar. Revisa permisos, fechas, saldos y referencias.' }),
          version: { increment: 1 },
        },
      });
  }
}
export function canCombine(b: Batch) {
  return (
    b.state === 'ACTIVE' &&
    !b.drafts.some((d) => d.state === 'SENDING') &&
    !['route', 'preview', 'confirm', 'remove', 'cancel'].includes((b.screen as Screen).name ?? '')
  );
}
export function changesFor(b: Batch, patches: Interpretation['operations'], index?: number): Change[] | undefined {
  const list = b.drafts.filter(visible);
  const editable = list.filter((d) => d.state === 'DRAFT');
  const out: Change[] = [];
  for (const { target, operation } of patches) {
    const draft = target
      ? list[target - 1]
      : index !== undefined
        ? list[index]
        : editable.length === 1
          ? editable[0]
          : undefined;
    if (!draft || draft.state !== 'DRAFT' || out.some((x) => x.id === draft.id)) return;
    out.push({ id: draft.id, patch: operation });
  }
  return out.length ? out : undefined;
}
