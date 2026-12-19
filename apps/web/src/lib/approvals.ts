import type { ApprovalItem, ApprovalRef, BatchApprovalResult, DashboardTransaction } from '@ecoghost/shared';
import type { ApprovalEdits } from '@/services/approvals.service';

export const maxApprovals = 50;
export const approvalRefreshMs = 30_000;
export const changedApproval = 'La solicitud cambió. Vuelve a revisar sus datos antes de continuar.';

export function deniedApprovalAccess(...errors: unknown[]) {
  return errors.some((error) => {
    const status = (error as { response?: { status?: number } } | null)?.response?.status;
    return status === 401 || status === 403;
  });
}

/** Centavos y día contable ya validados. Una corrección vacía no debe reenviar el envío del autor. */
export function approvalChanges(item: ApprovalItem, values: ApprovalEdits, originalDay: string): ApprovalEdits | undefined {
  const edits: ApprovalEdits = {};
  if (values.date !== undefined && values.date !== originalDay) edits.date = values.date;
  if (values.description !== undefined && values.description.trim() !== item.description.trim()) {
    edits.description = values.description.trim();
  }
  if (values.amount !== undefined && values.amount !== item.from.amount) edits.amount = values.amount;
  if (values.accountId !== undefined && values.accountId !== item.from.accountId) edits.accountId = values.accountId;
  if (values.categoryId !== undefined && values.categoryId !== (item.category?.id ?? null)) edits.categoryId = values.categoryId;
  if (values.notes !== undefined && values.notes !== (item.notes ?? '')) edits.notes = values.notes;
  if (item.to) {
    if (values.toAccountId !== undefined && values.toAccountId !== item.to.accountId) edits.toAccountId = values.toAccountId;
    if (item.kind === 'EXCHANGE' && values.toAmount !== undefined && values.toAmount !== item.to.amount) {
      edits.toAmount = values.toAmount;
    }
  }
  return Object.keys(edits).length ? edits : undefined;
}

export function requiresApprovalScreen(tx: Pick<DashboardTransaction, 'aiAssisted' | 'status'>) {
  return tx.aiAssisted && tx.status !== 'APPROVED';
}

export function canDecide(item: ApprovalItem) {
  return item.status === 'PENDING' && item.canApprove === true && Number.isSafeInteger(item.version) && item.version > 0;
}

export interface DocumentProposal {
  entryId: string;
  version: number;
  description: string;
  notes: string;
  expiresAt: string;
}

/** Una vista antigua o ambigua del PDF nunca sustituye el texto de otra solicitud. */
export function documentProposal(rows: unknown, item: ApprovalItem, now: number): DocumentProposal | undefined {
  if (!Array.isArray(rows) || item.kind !== 'EXPENSE' || !canDecide(item)) return;
  const matches = rows.filter((row): row is DocumentProposal => (
    row?.entryId === item.id && row.version === item.version &&
    typeof row.description === 'string' && !!row.description.trim() &&
    typeof row.notes === 'string' && typeof row.expiresAt === 'string' && Date.parse(row.expiresAt) > now
  ));
  return matches.length === 1 ? matches[0] : undefined;
}

/** Conserva exactamente las versiones revisadas. Nunca toma una versión nueva al confirmar. */
export function currentSelection(selected: ApprovalRef[], items: ApprovalItem[]) {
  if (!selected.length || selected.length > maxApprovals || new Set(selected.map((r) => r.id)).size !== selected.length) {
    return false;
  }
  return selected.every((ref) => items.some((i) => i.id === ref.id && i.version === ref.version && canDecide(i)));
}

export function approvalRefs(items: ApprovalRef[]): ApprovalRef[] {
  return items.map(({ id, version }) => ({ id, version }));
}

export function batchErrors(items: ApprovalItem[], { results }: BatchApprovalResult) {
  return items.flatMap((item) => {
    const result = results.find((r) => r.id === item.id);
    return result?.ok ? [] : [{ id: item.id, description: item.description, error: result?.error ?? changedApproval }];
  });
}

/** «Pendiente de cobro» solo existe para deudas cuya apertura ya fue aprobada. */
export function approvedDebts<T extends { approvalStatus: string }>(debts: T[]) {
  return debts.filter((d) => d.approvalStatus === 'APPROVED');
}
