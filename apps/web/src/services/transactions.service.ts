import type { DashboardTransaction } from '@ecoghost/shared';
import { api } from './api';

export interface TransactionFilters {
  search?: string;
  type?: string;         // comma-separated for multi
  accountId?: string;    // comma-separated for multi
  categoryId?: string;   // comma-separated for multi
  uncategorized?: boolean;  // solo sin categoria; tiene prioridad sobre categoryId
  currency?: string;
  from?: string;
  to?: string;
  page?: number;
  limit?: number;
  deleted?: boolean;
  sortBy?: string;
  sortOrder?: 'asc' | 'desc';
}

export interface CreateTransactionDto {
  date: string;
  description: string;
  amount: number;
  type: string;
  accountId: string;
  categoryId?: string | null;
  toAccountId?: string;
  toAmount?: number;
  notes?: string;
}

export interface Transaction extends DashboardTransaction {
  projectId: string | null;
  reportAmount?: number | null;
  fxResult?: number | null;
  fxExchange?: number | null;
  fxHolding?: number | null;
  orgId: string;
  createdBy: string;
  updatedAt: string;
  deletedAt: string | null;
  deleteReason: string | null;
  project: unknown;
  debt: unknown;
}

export interface TransactionListResponse {
  data: Transaction[];
  meta: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

export interface TransactionSummary {
  income: Record<string, number>;
  expense: Record<string, number>;
  balance: Record<string, number>;
  count: number;
  report: { currency: string; income: number; expense: number; incomplete: number } | null;
}

export const transactionsService = {
  async getAll(params?: TransactionFilters): Promise<TransactionListResponse> {
    const { data } = await api.get('/transactions', { params: { ...params, view: 'entries' } });
    return data; // returns { data: [...], meta: { page, limit, total, totalPages } }
  },

  async getOne(id: string): Promise<Transaction> {
    const { data } = await api.get(`/transactions/${id}`);
    return data;
  },

  async create(payload: CreateTransactionDto & { deferApproval?: true }): Promise<Transaction> {
    const { data } = await api.post('/transactions', payload);
    return data;
  },

  async update(id: string, payload: Partial<CreateTransactionDto>): Promise<Transaction> {
    const { data } = await api.patch(`/transactions/${id}`, payload);
    return data;
  },

  async remove(id: string, reason: string): Promise<void> {
    await api.delete(`/transactions/${id}`, { data: { reason } });
  },

  async restore(id: string): Promise<Transaction> {
    const { data } = await api.patch(`/transactions/${id}/restore`);
    return data;
  },

  async bulkUpdate(ids: string[], updates: { categoryId?: string; accountId?: string }): Promise<void> {
    await api.patch('/transactions/bulk', { ids, ...updates });
  },

  async bulkDelete(ids: string[], reason: string): Promise<void> {
    await api.post('/transactions/bulk/delete', { ids, reason });
  },

  async getSummary(params?: TransactionFilters): Promise<TransactionSummary> {
    const { data } = await api.get('/transactions/summary', { params });
    return data;
  },
};
