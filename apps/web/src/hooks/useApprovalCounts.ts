import { useEffect, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { approvalsService } from '@/services/approvals.service';
import { assertRecipient } from '@/services/api';
import { useAuthStore } from '@/store/auth.store';
import { approvalRefreshMs } from '@/lib/approvals';
import { invalidateMoneyQueries } from '@/lib/invalidateMoney';
import { usePermissions } from './usePermissions';

/** Actualiza saldos e insignias al recibir cambios desde Telegram u otro cliente. */
export function useApprovalCounts() {
  const orgId = useAuthStore((s) => s.currentOrg?.id);
  const userId = useAuthStore((s) => s.user?.id);
  const { canWrite, canApprove } = usePermissions();
  const client = useQueryClient();
  const previous = useRef<string | undefined>(undefined);
  const query = useQuery({
    queryKey: ['approvals', 'counts', orgId, userId, canApprove],
    queryFn: ({ signal }) => {
      if (!orgId || !userId || !canWrite) throw new Error('Falta autorización para revisar solicitudes.');
      assertRecipient(orgId, userId);
      return approvalsService.counts(signal);
    },
    gcTime: 0,
    retry: false,
    enabled: !!orgId && !!userId && canWrite,
    refetchInterval: approvalRefreshMs,
    refetchOnWindowFocus: 'always',
    staleTime: approvalRefreshMs,
  });

  useEffect(() => {
    const counts = query.data;
    if (!counts) {
      previous.current = undefined;
      return;
    }
    const key = [orgId, userId, counts.toReview, counts.mine.pending, counts.mine.rejected, counts.unreadNotifications].join('/');
    if (previous.current && previous.current !== key) invalidateMoneyQueries(client, false);
    previous.current = key;
  }, [query.data, client, orgId, userId]);
  return query;
}
