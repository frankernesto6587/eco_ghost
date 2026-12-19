import { Injectable } from '@nestjs/common';
import { TelegramCallback } from '../telegram/telegram-update';
import { TelegramClient } from '../telegram/telegram.client';
import { Access, aliases, valid } from './configuration';
import { Batches, canCombine, changesFor } from './batches';
import { canConfirmConcept, conceptPrefix, isDraft, isSelected, Screen, visible } from './forms';
import { emptyOperation, mergeFields, normalize } from './operations';
import { Insights } from './insights';
import { operationOf } from './capabilities';

@Injectable()
export class Interactions {
  constructor(
    private readonly batches: Batches,
    private readonly client: TelegramClient,
    private readonly insights: Insights,
  ) {}
  async click(a: Access, cq: TelegramCallback) {
    const store = this.batches;
    if (!a.consent || BigInt(cq.from.id) !== a.telegramId || BigInt(cq.message.chat.id) !== a.chatId ||
        (cq.message.message_thread_id ?? 0) !== a.threadId) {
      return this.client.answerCallback(cq.id, 'Este formulario no está disponible.');
    }
    const b = await store.load(a, { messageId: cq.message.message_id });
    if (!b) return this.client.answerCallback(cq.id, 'Formulario ajeno, cerrado o caducado.');
    if (b.drafts.some((d) => d.state === 'SENDING')) {
      // Un botón antiguo de concepto nunca reanuda la entrega de otro movimiento.
      if (cq.data.startsWith(conceptPrefix)) return this.client.answerCallback(cq.id, 'El lote ya está en envío.');
      await this.client.answerCallback(cq.id, 'Recuperando el envío.');
      await store.deliver(a, b.id);
      return store.refresh(a, b.id);
    }
    const { view, rows, screen } = await store.context(a, b);
    const action = view.actions.get(cq.data);
    if (!action) {
      await this.client.answerCallback(cq.id, 'El formulario ha cambiado. Revisa de nuevo.');
      return store.refresh(a, b.id);
    }
    await this.client.answerCallback(cq.id);
    await store.config.recheck(a);
    const { op, index, field, value } = action;
    const row = rows[index ?? -1];
    const targets = row ? [row] : rows.filter(isSelected);
    const change = async (next: Screen, state = b.state) => {
      await store.db.$transaction((tx) => store.advance(tx, a, b, next, op, state));
    };
    switch (op) {
      case 'home':
      case 'discard':
      case 'new':
        await change({});
        break;
      case 'routes':
        valid(screen.inputId);
        await change({ name: 'route', inputId: screen.inputId, candidates: await store.candidates(a, b.id) });
        break;
      case 'cancel':
        await change({ name: op, inputId: screen.name === 'route' ? screen.inputId : undefined });
        break;
      case 'edit':
      case 'add':
      case 'field':
      case 'remove':
      case 'confirm':
        await change({ name: op, index, field });
        break;
      case 'page':
        await change({ ...screen, page: index });
        break;
      case 'pause':
        await change({}, 'PAUSED');
        break;
      case 'resume':
        await change({}, 'ACTIVE');
        break;
      case 'stop':
      case 'delete':
      case 'toggle':
        await store.db.$transaction(async (tx) => {
          const last = op === 'delete' && rows.length === 1;
          await store.advance(tx, a, b, {}, op, op === 'stop' || last ? 'CANCELLED' : b.state);
          await tx.assistantDraft.updateMany({
            where: { batchId: b.id, state: 'DRAFT', ...(op !== 'stop' && { id: row.draft.id }) },
            data: op === 'toggle' ? { selected: !row.draft.selected } : { state: 'REMOVED', selected: false },
          });
        });
        break;
      case 'confirmConcept': {
        valid(b.state === 'ACTIVE' && (!screen.name || screen.name === 'summary') && !screen.changes?.length);
        valid(row && isDraft(row) && !row.draft.entryId && row.draft.id === value && canConfirmConcept(row.r));
        const next = structuredClone(operationOf(row.draft.data));
        valid(next.fields.description === row.r.display.description && next.ambiguous.includes('description'));
        next.ambiguous = next.ambiguous.filter((f) => f !== 'description');
        next.confirmed.push('description');
        await store.db.$transaction(async (tx) => {
          await store.advance(tx, a, b, {
            name: 'summary', page: screen.page, notice: 'Concepto confirmado en el borrador. Importe sin cambios.',
          }, 'CONFIRM_CONCEPT');
          await store.setData(tx, a, b, row.draft.id, next);
        });
        break;
      }
      case 'pick':
      case 'clear': {
        valid(field && targets.length && targets.every(isDraft));
        let alias: [string, string] | undefined;
        await store.db.$transaction(async (tx) => {
          const original = row?.r.op.fields[field];
          const match = row?.r.options[field]?.find((c) => c.id === value);
          if (
            original &&
            match &&
            ['account', 'category', 'toAccount', 'debt'].includes(field) &&
            !row.r.op.confirmed.includes(field) &&
            original.length <= 80 &&
            match.name.length <= 100 &&
            normalize(original) !== normalize(match.name) &&
            !Object.hasOwn(Object.prototype, original)
          )
            alias = [original, match.name];
          await store.advance(tx, a, b, alias ? { name: 'alias', alias } : {}, op);
          for (const { draft, r } of targets) {
            const patch = emptyOperation();
            if (value) {
              patch.fields[field] = value;
              patch.confirmed.push(field);
              // No reemplazar silenciosamente una moneda que contradice la cuenta.
              valid(r.options[field]?.some((x) => x.id === value));
            }
            const next = mergeFields(r.op, patch, draft.createdAt);
            if (!value) {
              delete next.fields[field];
              next.confirmed = next.confirmed.filter((f) => f !== field);
              next.ambiguous = next.ambiguous.filter((f) => f !== field);
            }
            await store.setData(tx, a, b, draft.id, next);
          }
        });
        break;
      }
      case 'alias': {
        valid(screen.alias);
        const [key, val] = screen.alias;
        await store.db.$transaction(async (tx) => {
          await store.advance(tx, a, b, {}, op);
          const preference = await tx.assistantPreference.findUniqueOrThrow({
            where: { orgId_userId: { orgId: a.orgId, userId: a.userId } },
          });
          const list = aliases(preference.aliases);
          for (const k of Object.keys(list)) if (normalize(k) === normalize(key)) delete list[k];
          await tx.assistantPreference.update({
            where: { id: preference.id },
            data: { aliases: aliases({ ...list, [key]: val }) },
          });
        });
        break;
      }
      case 'apply':
        await store.db.$transaction(async (tx) => {
          await store.advance(tx, a, b, {}, op);
          for (const c of screen.changes ?? []) {
            const target = rows.find((x) => x.draft.id === c.id);
            valid(target);
            await store.setData(tx, a, b, c.id, target.r.op, screen.inputId);
          }
        });
        break;
      case 'send':
        await store.submit(a, b, rows);
        break;
      case 'split': {
        const id = await store.db.$transaction(async (tx) => {
          await store.advance(tx, a, b, {}, op);
          const dest = await store.create(tx, a);
          await tx.assistantDraft.updateMany({
            where: { batchId: b.id, state: 'DRAFT', selected: true },
            data: { batchId: dest },
          });
          await store.audit(tx, a, dest, 'SPLIT', { source: b.id });
          return dest;
        });
        await store.refresh(a, id);
        break;
      }
      case 'merge': {
        const candidates = await store.candidates(a, b.id);
        await change(
          candidates.length ? { name: 'merge', candidates } : { notice: 'No hay otros lotes activos para agrupar.' },
        );
        break;
      }
      case 'route':
      case 'combine': {
        const candidate = screen.candidates?.find((c) => c.id === value);
        valid(candidate);
        const other = await store.load(a, { id: candidate.id });
        if (!other || other.version !== candidate.version || !canCombine(other)) {
          await change(
            op === 'route'
              ? {
                  name: 'route',
                  inputId: screen.inputId,
                  notice: 'El destino ha cambiado. Elígelo de nuevo.',
                  candidates: await store.candidates(a, b.id),
                }
              : { notice: 'Reanuda y revisa el otro lote antes de agrupar.' },
          );
          break;
        }
        if (op === 'route') {
          const patches = rows.map((x) => ({
            target: (x.draft.data as { target?: number }).target ?? 0,
            operation: operationOf(x.draft.data),
          }));
          const changes = changesFor(other, patches, index);
          if (!changes && patches.length === 1 && !patches[0].target && index === undefined) {
            const choices = other.drafts.filter(visible).flatMap((draft, index) => {
              if (draft.state !== 'DRAFT') return [];
              const { description, amount, currency } = operationOf(draft.data).fields;
              const label = [index + 1 + '.', description ?? 'Operación', amount, currency].filter(Boolean).join(' ');
              return [{ index, label }];
            });
            if (choices.length) {
              await change({ ...screen, page: 0, notice: undefined, destination: { id: other.id, choices } });
              break;
            }
          }
          if (!changes) {
            await change({
              ...screen,
              notice: 'Indica el número de la operación respondiendo al formulario original.',
            });
            break;
          }
          await store.db.$transaction(async (tx) => {
            await store.advance(tx, a, b, {}, op, 'MERGED');
            await store.advance(tx, a, other, { name: 'preview', changes, inputId: screen.inputId }, op);
          });
        } else {
          if (rows.length + other.drafts.filter(visible).length > 25 || other.drafts.some((d) => d.entryId)) {
            await change({ notice: 'Agrupa solo lotes sin enviar de hasta 25 operaciones en total.' });
            break;
          }
          await store.db.$transaction(async (tx) => {
            await store.advance(tx, a, b, {}, op);
            await store.advance(tx, a, other, {}, op, 'MERGED');
            await tx.assistantDraft.updateMany({
              where: { batchId: other.id, state: 'DRAFT' },
              data: { batchId: b.id },
            });
            await store.audit(tx, a, b.id, 'MERGE', { source: other.id });
          });
        }
        await store.refresh(a, other.id);
        break;
      }
    }
    if (op === 'apply' || op === 'discard' || op === 'alias') {
      await this.insights.record(
        a,
        screen.inputId ?? b.id + ':' + b.version,
        'feedback',
        op === 'apply' ? 'CORRECTED' : op === 'discard' ? 'DECLINED' : 'ACCEPTED',
      );
    }
    await store.refresh(a, b.id);
  }
}
