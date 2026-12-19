import type { ApprovalCounts, ApprovalItem, ApprovalRef, BatchApprovalResult } from '@ecoghost/shared';
import { approvalRefs } from '@/lib/approvals';
import { api } from './api';

/** Correcciones: mismo formato que editar un movimiento. Importes en centavos. */
export interface ApprovalEdits {
  date?: string;
  description?: string;
  amount?: number;
  accountId?: string;
  categoryId?: string | null;
  notes?: string;
  toAccountId?: string;
  toAmount?: number;
}

export interface AppNotification {
  id: string;
  orgId: string;
  userId: string;
  title: string;
  message: string;
  type: string;
  isRead: boolean;
  createdAt: string;
  metadata: { transactionId?: string } | null;
}

export const approvalsService = {
  async list(scope: 'review' | 'mine', status?: string[], cursor?: string, signal?: AbortSignal): Promise<{
    data: ApprovalItem[]; counts: ApprovalCounts; nextCursor: string | null;
  }> {
    const { data } = await api.get('/approvals', {
      signal, params: { scope, cursor, includeCorrections: true, ...(status?.length && { status: status.join(',') }) },
    });
    return data;
  },

  async counts(signal?: AbortSignal): Promise<ApprovalCounts> {
    const { data } = await api.get('/approvals/counts', { signal, params: { includeCorrections: true } });
    return data;
  },

  async documentProposals(signal: AbortSignal): Promise<unknown> {
    const { data } = await api.get<unknown>('/assistant/document-proposals', { signal, timeout: 8_000 });
    return data;
  },

  // Al proponer se referencia el movimiento. Al decidir se usa el id y la versión de la propuesta.
  async proposeCorrection({ id, version }: ApprovalRef, edits: ApprovalEdits): Promise<ApprovalItem> {
    const { data } = await api.post(`/approvals/${id}/corrections`, { version, edits });
    return data;
  },

  async approveCorrection({ id, version }: ApprovalRef): Promise<void> {
    await api.post(`/approvals/corrections/${id}/approve`, { version });
  },

  async rejectCorrection({ id, version }: ApprovalRef, reason: string): Promise<void> {
    await api.post(`/approvals/corrections/${id}/reject`, { version, reason });
  },

  async withdrawCorrection({ id, version }: ApprovalRef): Promise<void> {
    await api.post(`/approvals/corrections/${id}/withdraw`, { version });
  },

  async approve({ id, version }: ApprovalRef, edits?: ApprovalEdits): Promise<ApprovalItem> {
    const { data } = await api.post(`/approvals/${id}/approve`, { version, edits });
    return data;
  },

  async approveBatch(items: ApprovalRef[]): Promise<BatchApprovalResult> {
    const { data } = await api.post('/approvals/batch-approve', { confirmed: true, items: approvalRefs(items) });
    return data;
  },

  async reject({ id, version }: ApprovalRef, reason: string, requestCorrection: boolean): Promise<ApprovalItem> {
    const action = requestCorrection ? 'request-correction' : 'reject';
    const { data } = await api.post(`/approvals/${id}/${action}`, { version, reason });
    return data;
  },

  /** El autor corrige lo suyo pendiente o rechazado (un rechazado se reenvia). */
  async edit({ id, version }: ApprovalRef, edits: ApprovalEdits): Promise<ApprovalItem> {
    const { data } = await api.patch(`/approvals/${id}`, { ...edits, version });
    return data;
  },

  async resubmit({ id, version }: ApprovalRef): Promise<ApprovalItem> {
    const { data } = await api.post(`/approvals/${id}/resubmit`, { version });
    return data;
  },

  async withdraw({ id, version }: ApprovalRef): Promise<void> {
    await api.post(`/approvals/${id}/withdraw`, { version });
  },

  async notifications(orgId: string, userId: string, signal?: AbortSignal): Promise<AppNotification[]> {
    const { data } = await api.get<AppNotification[]>('/notifications', { signal });
    // Un reintento tras renovar la sesión puede llevar la cabecera de otra organización.
    if (data.some((row) => row.orgId !== orgId || row.userId !== userId)) {
      throw new Error('El destinatario de los avisos ha cambiado.');
    }
    return data;
  },

  async markRead(ids?: string[]): Promise<void> {
    await api.post('/notifications/read', ids ? { ids } : {});
  },
};
