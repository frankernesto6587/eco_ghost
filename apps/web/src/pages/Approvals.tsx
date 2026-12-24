import { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, App, Button, Checkbox, DatePicker, Form, Input, Modal, Segmented, Select, Spin, Tag, TreeSelect } from 'antd';
import { FileText, Undo2 } from 'lucide-react';
import { isCancel } from 'axios';
import { useSearchParams } from 'react-router-dom';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import dayjs from 'dayjs';
import type { ApprovalItem, ApprovalKind } from '@ecoghost/shared';
import { approvalsService, type ApprovalEdits } from '@/services/approvals.service';
import { assertRecipient } from '@/services/api';
import { accountsService } from '@/services/accounts.service';
import { categoriesService } from '@/services/categories.service';
import { usePermissions } from '@/hooks/usePermissions';
import { useAuthStore } from '@/store/auth.store';
import { invalidateMoneyQueries } from '@/lib/invalidateMoney';
import {
  approvalChanges, approvalRefreshMs, batchErrors, canDecide, changedApproval, currentSelection, deniedApprovalAccess, maxApprovals,
  canRejectCorrection, documentProposal, type DocumentProposal,
} from '@/lib/approvals';
import { QueryError } from '@/components/feedback';
import { categoriesFor, flattenCategories } from '@/lib/categoryTree';
import { ExchangeRateHint } from '@/components/transactions/ExchangeRateHint';
import { TransactionAmountField } from '@/components/transactions/TransactionAmountField';
import { AmountField } from '@/components/common/CalculationInput';
import { amountInCents, type NumberDraft } from '@/lib/calculation';
import { transactionAmount } from '@/lib/amountNote';
import { formatRelativeDate } from '@/lib/formatters';
import css from './Approvals.module.css';

const KIND_LABEL: Record<ApprovalKind, string> = {
  INCOME: 'Ingreso',
  EXPENSE: 'Gasto',
  TRANSFER: 'Transferencia',
  EXCHANGE: 'Cambio',
  DEBT_CREATE: 'Deuda nueva',
  DEBT_PAYMENT: 'Pago de deuda',
};

/** Importe con centavos solo si los hay y la moneda al lado: "6 400 MN". */
const money = (cents: number, currency: string) =>
  `${new Intl.NumberFormat('es-ES', { maximumFractionDigits: 2 }).format(cents / 100)} ${currency}`;

type Scope = 'review' | 'mine';
const editColumns = 'repeat(auto-fit, minmax(min(100%, 142px), 1fr))';

/** Formulario de correccion (importes en unidades, no centavos). */
interface EditForm {
  date: dayjs.Dayjs;
  description: string;
  amount: NumberDraft;
  accountId: string;
  categoryId?: string | null;
  notes?: string;
  toAccountId?: string;
  toAmount?: NumberDraft;
}

type SuggestedFields = Pick<EditForm, 'description' | 'notes'>;

function CorrectionSummary({ item }: { item: ApprovalItem }) {
  if (!item.correction) return null;
  const { original, stale } = item.correction;
  const rows: [string, string, string][] = [];
  const add = (label: string, before: string, after: string, changed = before !== after) => {
    if (changed) rows.push([label, before || '—', after || '—']);
  };
  add('Descripción', original.description, item.description);
  add('Fecha', dayjs(original.calendarDate ?? original.date).format('DD/MM/YYYY'), dayjs(item.calendarDate ?? item.date).format('DD/MM/YYYY'));
  add(item.to ? 'Origen' : 'Cuenta', original.from.accountName, item.from.accountName, original.from.accountId !== item.from.accountId);
  add('Importe', money(original.from.amount, original.from.currency), money(item.from.amount, item.from.currency));
  if (original.to && item.to) {
    add('Destino', original.to.accountName, item.to.accountName, original.to.accountId !== item.to.accountId);
    if (item.kind === 'EXCHANGE') add('Recibido', money(original.to.amount, original.to.currency), money(item.to.amount, item.to.currency));
  }
  add('Categoría', original.category?.name ?? 'Sin categoría', item.category?.name ?? 'Sin categoría',
    original.category?.id !== item.category?.id);
  add('Notas', original.notes ?? '', item.notes ?? '');

  return (
    <section className={css.changes} aria-label="Cambios propuestos">
      {stale ? (
        <div className={css.reason}>El original cambió o ya no está disponible. Esta propuesta ya no se puede aprobar.</div>
      ) : <div>El original sigue aprobado y cuenta en los saldos hasta que se apruebe la corrección.</div>}
      {rows.length > 0 && (
        <table>
          <thead><tr><th>Campo</th><th>{stale ? 'Al enviar' : 'Original'}</th><th>Propuesta</th></tr></thead>
          <tbody>{rows.map(([label, before, after]) => (
            <tr key={label}><th scope="row">{label}</th><td>{before}</td><td>{after}</td></tr>
          ))}</tbody>
        </table>
      )}
    </section>
  );
}

function PdfSuggestion({ proposal, busy }: { proposal?: DocumentProposal; busy: boolean }) {
  const form = Form.useFormInstance<EditForm>();
  const [undo, setUndo] = useState<{ before: SuggestedFields; applied: SuggestedFields }>();
  const [expired, setExpired] = useState<string>();
  const until = proposal?.expiresAt;
  useEffect(() => {
    if (!until) return;
    const timer = window.setTimeout(() => setExpired(until), Date.parse(until) - Date.now());
    return () => window.clearTimeout(timer);
  }, [until]);

  function apply(withNotes: boolean) {
    if (busy || !proposal || Date.parse(proposal.expiresAt) <= Date.now()) return;
    const before = { description: form.getFieldValue('description'), notes: form.getFieldValue('notes') ?? '' };
    const applied = { description: proposal.description, ...(withNotes && { notes: proposal.notes }) };
    setUndo({ before, applied });
    form.setFieldsValue(applied);
  }
  function restore() {
    if (busy || !undo) return;
    // Respetar las ediciones posteriores, incluida la nota generada por la calculadora.
    for (const name of ['description', 'notes'] as const) {
      if (undo.applied[name] !== undefined && form.getFieldValue(name) === undo.applied[name]) {
        form.setFieldValue(name, undo.before[name]);
      }
    }
    setUndo(undefined);
  }

  if (undo) return (
    <div className={css.pdfApplied}>
      <span role="status">{undo.applied.notes !== undefined ? 'Descripción y notas' : 'Descripción'} del PDF en el formulario.</span>
      <Button htmlType="button" icon={<Undo2 size={15} />} disabled={busy} onClick={restore}>Deshacer</Button>
    </div>
  );
  if (!proposal || expired === until) return null;
  return (
    <section className={css.pdfSuggestion} aria-label="Sugerencia del PDF">
      <div className={css.pdfHeading}><FileText size={16} aria-hidden /> Sugerencia del PDF</div>
      <strong>{proposal.description}</strong>
      <div className={css.pdfNotes}>{proposal.notes}</div>
      <div className={css.pdfActions}>
        <Button htmlType="button" disabled={busy} onClick={() => apply(true)}>Usar descripción y notas</Button>
        <Button htmlType="button" disabled={busy} onClick={() => apply(false)}>Solo descripción</Button>
      </div>
      <span>Revisa los cambios antes de pulsar Aprobar.</span>
    </section>
  );
}

export default function ApprovalsPage() {
  const orgId = useAuthStore((s) => s.currentOrg?.id);
  const userId = useAuthStore((s) => s.user?.id);
  const { canWrite, canApprove, role } = usePermissions();
  const session = `${orgId}:${userId}:${role}`;
  const [denied, setDenied] = useState<string>();
  const onDenied = useCallback(() => setDenied(session), [session]);
  if (!canWrite || !orgId || !userId) return null;
  // Desmontar la bandeja también destruye los portales de los diálogos y los campos del formulario.
  if (denied === session) {
    return <QueryError message="Cambió tu acceso a Aprobaciones. Comprueba tus permisos." onRetry={() => setDenied(undefined)} />;
  }
  return <Inbox key={session} {...{ orgId, userId, canApprove, role, onDenied }} />;
}

function Inbox({ orgId, userId, canApprove, role, onDenied }: {
  orgId: string; userId: string; canApprove: boolean; role: string; onDenied: () => void;
}) {
  const { message } = App.useApp();
  const queryClient = useQueryClient();
  const [params] = useSearchParams();
  const [scope, setScope] = useState<Scope>(canApprove && params.get('scope') !== 'mine' ? 'review' : 'mine');
  const [editing, setEditing] = useState<{ item: ApprovalItem; mode: 'approve' | 'author' } | null>(null);
  const [rejecting, setRejecting] = useState<ApprovalItem | null>(null);
  const [requestCorrection, setRequestCorrection] = useState(false);
  const [withdrawing, setWithdrawing] = useState<ApprovalItem | null>(null);
  const [selected, setSelected] = useState<ApprovalItem[]>([]);
  const [confirming, setConfirming] = useState(false);
  const [errors, setErrors] = useState<ReturnType<typeof batchErrors>>([]);
  const [reason, setReason] = useState('');
  const [form] = Form.useForm<EditForm>();

  const listQuery = useInfiniteQuery({
    queryKey: ['approvals', 'list', scope, orgId, userId, canApprove],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => {
      assertRecipient(orgId, userId);
      return approvalsService.list(scope, undefined, pageParam, signal);
    },
    getNextPageParam: (page) => page.nextCursor,
    gcTime: 0,
    retry: false,
    refetchOnMount: 'always',
    refetchInterval: approvalRefreshMs,
    refetchOnWindowFocus: 'always',
    staleTime: 0,
  });
  const notesQuery = useQuery({
    queryKey: ['approvals', 'notifications', orgId, userId, canApprove],
    queryFn: ({ signal }) => {
      assertRecipient(orgId, userId);
      return approvalsService.notifications(orgId, userId, signal);
    },
    gcTime: 0,
    staleTime: 0,
    retry: false,
    refetchOnMount: 'always',
    refetchInterval: approvalRefreshMs,
    refetchOnWindowFocus: 'always',
  });
  const accountQuery = useQuery({
    queryKey: ['accounts', orgId], retry: false, refetchOnMount: 'always',
    queryFn: () => { assertRecipient(orgId, userId); return accountsService.getAll(); },
  });
  const categoryQuery = useQuery({
    queryKey: ['categories', orgId], retry: false, refetchOnMount: 'always',
    queryFn: () => { assertRecipient(orgId, userId); return categoriesService.getAll(); },
  });
  const accounts = accountQuery.isSuccess && accountQuery.isFetchedAfterMount ? accountQuery.data : [];
  const categories = categoryQuery.isSuccess && categoryQuery.isFetchedAfterMount ? categoryQuery.data : undefined;
  const denied = deniedApprovalAccess(
    listQuery.isFetchedAfterMount && listQuery.error,
    notesQuery.isFetchedAfterMount && notesQuery.error,
    accountQuery.isFetchedAfterMount && accountQuery.error,
    categoryQuery.isFetchedAfterMount && categoryQuery.error,
  );
  useEffect(() => {
    if (denied) onDenied();
  }, [denied, onDenied]);

  const resetActions = () => {
    setEditing(null);
    setRejecting(null);
    setWithdrawing(null);
    setConfirming(false);
    setSelected([]);
  };

  const done = (msg: string) => {
    message.success(msg);
    invalidateMoneyQueries(queryClient);
  };
  const failed = (e: unknown) => {
    if (isCancel(e)) return;
    const err = e as { response?: { status?: number; data?: { message?: string | string[] } } };
    const m = err.response?.data?.message;
    const status = err.response?.status;
    if (deniedApprovalAccess(e)) {
      onDenied();
      return;
    }
    if (status === 409 || status === 404) resetActions();
    message.error(status === 409 ? changedApproval : Array.isArray(m) ? m.join('. ') : m ?? 'Comprueba el estado de la solicitud antes de reintentar.');
    invalidateMoneyQueries(queryClient);
  };

  const approve = useMutation({
    mutationFn: ({ item, edits }: { item: ApprovalItem; edits?: ApprovalEdits }) => {
      assertRecipient(orgId, userId);
      return approvalsService.approve(item, edits);
    },
    onSuccess: (r) => {
      setEditing(null);
      done(r.originalSnapshot ? 'Aprobado con correcciones' : 'Aprobado');
    },
    onError: failed,
  });
  const approveCorrection = useMutation({
    mutationFn: (item: ApprovalItem) => {
      assertRecipient(orgId, userId);
      return approvalsService.approveCorrection(item);
    },
    onSuccess: () => done('Corrección aprobada. Se actualizó el movimiento original.'),
    onError: failed,
  });
  const batch = useMutation({
    mutationFn: (submitted: ApprovalItem[]) => {
      assertRecipient(orgId, userId);
      return approvalsService.approveBatch(submitted);
    },
    onSuccess: (result, submitted) => {
      const failures = batchErrors(submitted, result);
      setErrors(failures);
      resetActions();
      const summary = `${submitted.length - failures.length} de ${submitted.length} aprobadas`;
      if (failures.length) message.warning(summary);
      else message.success(summary);
      invalidateMoneyQueries(queryClient);
    },
    onError: failed,
  });
  const reject = useMutation({
    mutationFn: async (item: ApprovalItem) => {
      assertRecipient(orgId, userId);
      if (item.correction) await approvalsService.rejectCorrection(item, reason.trim());
      else await approvalsService.reject(item, reason.trim(), requestCorrection);
    },
    onSuccess: (_, item) => {
      setRejecting(null);
      done(item.correction ? 'Corrección rechazada. El movimiento no se modificó.' : requestCorrection ? 'Corrección solicitada' : 'Rechazado');
    },
    onError: failed,
  });
  const authorEdit = useMutation({
    mutationFn: ({ item, edits }: { item: ApprovalItem; edits: ApprovalEdits }) => {
      assertRecipient(orgId, userId);
      return approvalsService.edit(item, edits);
    },
    onSuccess: (r) => {
      setEditing(null);
      done(r.manualPending ? 'Cambios guardados. Sigue pendiente de tu aprobación.' :
        r.status === 'APPROVED' ? 'Guardado y aprobado' : 'Enviado otra vez a revisión');
    },
    onError: failed,
  });
  const resubmit = useMutation({
    mutationFn: (item: ApprovalItem) => {
      assertRecipient(orgId, userId);
      return approvalsService.resubmit(item);
    },
    onSuccess: (r) => done(r.status === 'APPROVED' ? 'Reenviado y aprobado' : 'Reenviado a revisión'),
    onError: failed,
  });
  const withdraw = useMutation({
    mutationFn: (item: ApprovalItem) => {
      assertRecipient(orgId, userId);
      return item.correction ? approvalsService.withdrawCorrection(item) : approvalsService.withdraw(item);
    },
    onSuccess: (_, item) => { setWithdrawing(null); done(item.correction ? 'Corrección retirada' : 'Retirado'); },
    onError: failed,
  });
  const markRead = useMutation({
    mutationFn: (ids: string[]) => approvalsService.markRead(ids),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['approvals'] }),
    onError: failed,
  });

  const openEdit = (item: ApprovalItem, mode: 'approve' | 'author') => {
    setEditing({ item, mode });
    form.setFieldsValue({
      date: dayjs(item.calendarDate ?? item.date),
      description: item.description,
      amount: transactionAmount(item.from.amount, item.notes),
      accountId: item.from.accountId,
      categoryId: item.category?.id ?? null,
      notes: item.notes ?? '',
      toAccountId: item.to?.accountId,
      toAmount: item.to ? item.to.amount / 100 : undefined,
    });
  };

  const openReason = (item: ApprovalItem, correction: boolean) => {
    setRequestCorrection(correction);
    setRejecting(item);
    setReason('');
  };

  /** Solo se manda lo que cambio: asi el historial guarda correcciones reales. */
  const submitEdit = (v: EditForm) => {
    if (!editing || busy || stale || !readable) return;
    const { item } = editing;
    const edits = approvalChanges(item, {
      date: v.date.format('YYYY-MM-DD'),
      description: v.description,
      amount: amountInCents(v.amount),
      accountId: v.accountId,
      categoryId: categoryTree.length ? v.categoryId ?? null : undefined,
      notes: v.notes ?? '',
      toAccountId: v.toAccountId,
      toAmount: item.kind === 'EXCHANGE' && v.toAmount !== undefined ? amountInCents(v.toAmount) : undefined,
    }, dayjs(item.calendarDate ?? item.date).format('YYYY-MM-DD'));
    if (editing.mode === 'approve') approve.mutate({ item, edits });
    else if (edits) authorEdit.mutate({ item, edits });
    else message.info(item.status === 'REJECTED'
      ? 'No hay cambios. Para enviarla sin corregir, usa «Reenviar igual».'
      : 'No hay cambios para guardar.');
  };

  const readable = !denied && listQuery.isSuccess && listQuery.isFetchedAfterMount;
  const pages = readable ? listQuery.data?.pages : undefined;
  const items = pages?.flatMap((page) => page.data) ?? [];
  const counts = pages?.[0]?.counts;
  const notes = notesQuery.isSuccess && notesQuery.isFetchedAfterMount && readable ? notesQuery.data : [];
  const unreadIds = notes.filter((n) => !n.isRead).map((n) => n.id);
  const unread = unreadIds.length;
  const busy = approve.isPending || approveCorrection.isPending || batch.isPending || reject.isPending ||
    authorEdit.isPending || resubmit.isPending || withdraw.isPending;
  const validSelection = currentSelection(selected, items);
  const openItem = editing?.item ?? rejecting ?? withdrawing;
  const stale = !!openItem && !items.some((i) => i.id === openItem.id && i.version === openItem.version &&
    i.status === openItem.status && i.correction?.transactionId === openItem.correction?.transactionId &&
    (scope !== 'review' || canDecide(i) || (rejecting && (canRejectCorrection(i) || i.canDismiss))));
  useEffect(() => {
    if (busy || listQuery.isLoading) return;
    if (stale || (selected.length > 0 && !validSelection) || listQuery.isError) {
      if (!listQuery.isError) message.warning(changedApproval);
      resetActions();
    }
  }, [busy, stale, selected.length, validSelection, listQuery.isLoading, listQuery.isError, message]);

  const editingItem = editing?.item;
  const expense = readable && !stale && canApprove && scope === 'review' && editing?.mode === 'approve' &&
    editingItem?.kind === 'EXPENSE' && canDecide(editingItem) ? editingItem : undefined;
  // Una sola lectura personal para toda la bandeja. Si falla, el formulario sigue disponible.
  const suggestions = useQuery({
    queryKey: ['approvals', 'document-proposals', orgId, userId, role],
    enabled: !!expense,
    queryFn: ({ signal }) => {
      assertRecipient(orgId, userId);
      return approvalsService.documentProposals(signal);
    },
    retry: false,
    gcTime: 0,
    staleTime: 10_000,
    refetchOnWindowFocus: 'always',
    refetchInterval: approvalRefreshMs,
  });
  const watchedAccountId = Form.useWatch('accountId', form);
  const fromAccount = accounts.find((a) => a.id === watchedAccountId);
  const isDebt = editingItem?.kind === 'DEBT_CREATE' || editingItem?.kind === 'DEBT_PAYMENT';
  // Solo gastos e ingresos llevan categoria, y solo las de su tipo.
  const categoryTree = useMemo(
    () => flattenCategories(categoriesFor(categories ?? [], editingItem?.kind)),
    [categories, editingItem?.kind],
  );
  // Las cuentas que tienen sentido: en deudas, la misma moneda; en un traspaso,
  // misma moneda; en un cambio, el destino en otra.
  const fromOptions = accounts.filter((a) => !isDebt || a.currency === editingItem?.from.currency);
  const toOptions = accounts.filter(
    (a) =>
      a.id !== fromAccount?.id &&
      (editingItem?.kind === 'TRANSFER' ? a.currency === fromAccount?.currency : a.currency !== fromAccount?.currency),
  );

  if (denied) return null;
  return (
    <div className={css.page}>
      <header className={css.pageHead}>
        <div>
          <h1 className={css.pageTitle}>Aprobaciones</h1>
          <div className={css.pageSub}>
            {canApprove
              ? `${counts?.toReview ?? 0} por revisar · solo cuenta lo aprobado`
              : `${counts?.mine.pending ?? 0} esperando · ${counts?.mine.rejected ?? 0} para revisar`}
          </div>
        </div>
        <Segmented<Scope>
          value={scope}
          disabled={busy}
          onChange={(v) => { resetActions(); setErrors([]); setScope(v); }}
          options={[
            ...(canApprove ? [{ label: `Por revisar (${counts?.toReview ?? 0})`, value: 'review' as const }] : []),
            { label: `Mis envíos (${(counts?.mine.pending ?? 0) + (counts?.mine.rejected ?? 0)})`, value: 'mine' as const },
          ]}
        />
      </header>

      {readable && errors.length > 0 && (
        <Alert type="warning" closable onClose={() => setErrors([])} message="Solicitudes que requieren revisión"
          description={errors.map((e) => <div key={e.id}>{e.description} · {e.error}</div>)} />
      )}
      {readable && scope === 'review' && selected.length > 0 && (
        <div className={css.batch}>
          <span aria-live="polite">{selected.length} de {maxApprovals}</span>
          <Button type="text" disabled={busy} onClick={() => setSelected([])}>Limpiar</Button>
          <Button type="primary" disabled={busy || !validSelection} onClick={() => setConfirming(true)}>
            Revisar selección
          </Button>
        </div>
      )}
      {listQuery.isError ? (
        <QueryError message="No se pudo actualizar la bandeja." onRetry={() => listQuery.refetch()} />
      ) : !readable ? (
        <div className={css.empty}><Spin /></div>
      ) : items.length === 0 ? (
        <div className={css.empty}>
          {scope === 'review' ? 'Nada por revisar.' : 'No tienes envíos pendientes ni rechazados.'}
        </div>
      ) : (
        <div className={css.list}>
          {items.map((item) => {
            const rejected = item.status === 'REJECTED';
            const checked = selected.some((ref) => ref.id === item.id && ref.version === item.version);
            const deciding = busy || selected.length > 0;
            const incoming = item.kind === 'INCOME' || (item.kind === 'DEBT_PAYMENT' && item.debt?.type === 'RECEIVABLE') || (item.kind === 'DEBT_CREATE' && item.debt?.type === 'PAYABLE');
            return (
              <article key={item.id} className={`${css.card} ${rejected ? css.cardRejected : ''}`}>
                <div className={css.top}>
                  {scope === 'review' && !item.correction && canDecide(item) && (
                    <Checkbox checked={checked} aria-label={`Seleccionar ${item.description}`}
                      disabled={busy || (!checked && selected.length >= maxApprovals)}
                      onChange={() => setSelected((prev) => checked ? prev.filter((r) => r.id !== item.id) : [...prev, item])} />
                  )}
                  <Tag>{KIND_LABEL[item.kind]}</Tag>
                  {item.correction && <span className={css.correction}>Corrección</span>}
                  <Tag style={{ background: rejected ? 'var(--eco-surface3)' : 'var(--eco-surface2)' }}>
                    {item.correction?.stale ? 'Desactualizada' : item.correctionRequested ? 'Corrección solicitada' :
                      rejected ? 'Rechazado' : item.manualPending ? 'Pendiente manual' : 'Por aprobar'}
                  </Tag>
                  {item.aiAssisted && <Tag>Asistente IA</Tag>}
                  <span className={css.desc}>{item.description}</span>
                </div>
                <div className={`${css.amount} ${incoming ? css.amountIn : ''}`}>
                  {incoming ? '+' : item.to ? '' : '−'}
                  {money(item.from.amount, item.from.currency)}
                  {item.to && (
                    <span className={css.amountTo}>→ {money(item.to.amount, item.to.currency)}</span>
                  )}
                </div>
                <div className={css.meta}>
                  <span>{dayjs(item.calendarDate ?? item.date).format('DD/MM/YYYY')}</span>
                  <span>{item.from.accountName}{item.to ? ` → ${item.to.accountName}` : ''}</span>
                  {item.category && <span>{item.category.name}</span>}
                  {item.debt && <span>Deuda: {item.debt.personName}</span>}
                  <span>
                    {scope === 'review' ? `${item.correction ? 'Propuso' : 'Anotó'} ${item.author.name ?? '?'}` : 'Enviado'} {formatRelativeDate(item.submittedAt)}
                    {item.source === 'telegram' ? ' · por Telegram' : ''}
                  </span>
                </div>
                {item.notes && (!item.correction || item.correction.original.notes === item.notes) &&
                  <div className={css.comment}>{item.notes}</div>}
                {item.correction && <CorrectionSummary item={item} />}
                {rejected && (
                  <div className={css.reason}>
                    {item.reviewer?.name ?? 'Revisor'} · {item.rejectionReason}
                  </div>
                )}
                <div className={css.actions}>
                  {item.correction ? (
                    scope === 'review' ? (
                      <>
                        {canDecide(item) ? (
                          <Button type="primary" disabled={deciding} onClick={() => approveCorrection.mutate(item)}>
                            Aprobar corrección
                          </Button>
                        ) : !item.correction.stale && <span className={css.comment}>Otra persona con permisos debe aprobar esta corrección.</span>}
                        {canRejectCorrection(item) && (
                          <Button danger disabled={deciding} onClick={() => openReason(item, false)}>Rechazar</Button>
                        )}
                      </>
                    ) : item.status === 'PENDING' && (
                      <Button danger disabled={busy} onClick={() => setWithdrawing(item)}>Retirar corrección</Button>
                    )
                  ) : item.manualPending && item.author.id !== userId ? (
                    item.canDismiss ? (
                      <>
                        <span className={css.comment}>El autor ya no tiene permiso para aprobar.</span>
                        <Button danger disabled={deciding} onClick={() => openReason(item, false)}>Rechazar</Button>
                      </>
                    ) : <span className={css.comment}>Solo puede aprobarlo quien lo guardó.</span>
                  ) : item.manualPending && !rejected ? (
                    <>
                      {canDecide(item) && (
                        <Button type="primary" disabled={deciding} onClick={() => approve.mutate({ item })}>Aprobar</Button>
                      )}
                      {canApprove && (
                        <Button disabled={deciding} onClick={() => openEdit(item, 'author')}>Editar</Button>
                      )}
                      <Button danger disabled={deciding} onClick={() => setWithdrawing(item)}>Retirar</Button>
                    </>
                  ) : scope === 'review' && !canDecide(item) ? (
                    <span className={css.comment}>Se necesita la revisión de otra persona con permiso para aprobar.</span>
                  ) : scope === 'review' ? (
                    <>
                      <Button type="primary" disabled={deciding} onClick={() => approve.mutate({ item })}>
                        Aprobar
                      </Button>
                      <Button disabled={deciding} onClick={() => openEdit(item, 'approve')}>Corregir y aprobar</Button>
                      <Button disabled={deciding} onClick={() => openReason(item, true)}>Pedir corrección</Button>
                      <Button danger disabled={deciding} onClick={() => openReason(item, false)}>
                        Rechazar
                      </Button>
                    </>
                  ) : (
                    <>
                      {(!item.manualPending || canApprove) && <>
                        <Button type={rejected ? 'primary' : 'default'} disabled={busy} onClick={() => openEdit(item, 'author')}>
                          {rejected ? 'Corregir y reenviar' : 'Editar'}
                        </Button>
                        {rejected && <Button disabled={busy} onClick={() => resubmit.mutate(item)}>Reenviar igual</Button>}
                      </>}
                      <Button danger type="text" disabled={busy} onClick={() => setWithdrawing(item)}>
                        Retirar
                      </Button>
                    </>
                  )}
                </div>
              </article>
            );
          })}
          {listQuery.hasNextPage && (
            <Button loading={listQuery.isFetchingNextPage} disabled={busy || listQuery.isFetching}
              onClick={() => listQuery.fetchNextPage()}>Ver más solicitudes</Button>
          )}
        </div>
      )}

      {notes.length > 0 && (
        <section className={css.notes}>
          <div className={css.notesTitle}>
            <span>Avisos {unread ? `(${unread} sin leer)` : ''}</span>
            {unread > 0 && (
              <Button type="link" size="small" disabled={markRead.isPending} onClick={() => markRead.mutate(unreadIds)}>Marcar visibles como leídos</Button>
            )}
          </div>
          {notes.map((n) => (
            <div key={n.id} className={`${css.note} ${n.isRead ? '' : css.noteUnread}`}>
              <span>{n.title}</span>
              <span style={{ color: 'var(--eco-fg3)' }}>{n.message}</span>
              <span className={css.noteDate}>{formatRelativeDate(n.createdAt)}</span>
            </div>
          ))}
        </section>
      )}

      <Modal className={css.dialog} open={readable && confirming && validSelection} title="Confirmar aprobación" okText={`Aprobar ${selected.length}`}
        cancelText="Volver" confirmLoading={batch.isPending} okButtonProps={{ disabled: !validSelection }}
        onCancel={() => { if (!busy) setConfirming(false); }}
        onOk={() => { if (validSelection && !busy) batch.mutate(selected); }}>
        <p>Cada operación válida afectará los saldos aunque otra falle.</p>
        <ul className={css.summary}>
          {selected.map((item) => (
            <li key={item.id}>
              <strong>{KIND_LABEL[item.kind]} · {item.description}{item.aiAssisted && ' · IA'}</strong>
              <div>{item.from.accountName} · {money(item.from.amount, item.from.currency)}
                {item.to && ` → ${item.to.accountName} · ${money(item.to.amount, item.to.currency)}`}</div>
              <small>{dayjs(item.calendarDate ?? item.date).format('DD/MM/YYYY')} · {item.author.name}
                {item.category && ` · ${item.category.name}`}{item.debt && ` · ${item.debt.personName}`}</small>
            </li>
          ))}
        </ul>
      </Modal>

      <Modal className={css.dialog} open={readable && !!withdrawing && !stale}
        title={withdrawing?.correction ? 'Retirar corrección' : 'Retirar envío'} okText="Retirar" cancelText="Cancelar"
        confirmLoading={withdraw.isPending} okButtonProps={{ danger: true, disabled: stale }}
        onCancel={() => setWithdrawing(null)}
        onOk={() => { if (withdrawing && !stale && !busy) withdraw.mutate(withdrawing); }}>
        {withdrawing?.correction
          ? `Se retirará la propuesta para «${withdrawing.description}». El movimiento original no se modificará.`
          : `«${withdrawing?.description}» se quitará de la bandeja sin afectar los saldos.`}
      </Modal>

      <Modal
        className={expense ? `${css.dialog} ${css.expenseDialog}` : css.dialog}
        open={readable && !!editing && !stale}
        title={editing?.mode === 'approve' ? 'Corregir y aprobar' : editing?.item.status === 'REJECTED' ? 'Corregir y reenviar' : 'Editar envío'}
        okText={editing?.mode === 'approve' ? 'Aprobar' : 'Guardar'}
        cancelText="Cancelar"
        onCancel={() => setEditing(null)}
        onOk={() => { if (!busy && !stale) form.submit(); }}
        confirmLoading={approve.isPending || authorEdit.isPending}
        destroyOnClose
      >
        <Form form={form} layout="vertical" requiredMark={false} onFinish={submitEdit}>
          {expense && <PdfSuggestion key={`${expense.id}:${expense.version}`} busy={busy}
            proposal={suggestions.isSuccess && suggestions.isFetchedAfterMount
              ? documentProposal(suggestions.data, expense, Date.now()) : undefined} />}
          <Form.Item name="description" label="Descripción" rules={[{ required: true, whitespace: true, message: 'Falta la descripción' }]}>
            <Input />
          </Form.Item>
          <div style={{ display: 'grid', gridTemplateColumns: editColumns, gap: 12 }}>
            <TransactionAmountField label={`Importe (${fromAccount?.currency ?? editingItem?.from.currency ?? ''})`} />
            <Form.Item name="date" label="Fecha" rules={[{ required: true }]}>
              <DatePicker style={{ width: '100%' }} format="DD/MM/YYYY" />
            </Form.Item>
          </div>
          <Form.Item name="accountId" label={editingItem?.to ? 'Cuenta origen' : 'Cuenta'} rules={[{ required: true }]}>
            <Select options={fromOptions.map((a) => ({ label: `${a.name} (${a.currency})`, value: a.id }))} />
          </Form.Item>
          {editingItem?.to && (
            <div style={{ display: 'grid', gridTemplateColumns: editColumns, gap: 12 }}>
              <Form.Item name="toAccountId" label="Cuenta destino" dependencies={['accountId']}
                rules={[{ required: true }, { validator: (_, id) => toOptions.some((a) => a.id === id)
                  ? Promise.resolve() : Promise.reject(new Error('Selecciona una cuenta destino compatible')) }]}>
                <Select options={toOptions.map((a) => ({ label: `${a.name} (${a.currency})`, value: a.id }))} />
              </Form.Item>
              {editingItem.kind === 'EXCHANGE' && (
                <AmountField name="toAmount" label="Recibe" />
              )}
            </div>
          )}
          {editingItem?.kind === 'EXCHANGE' && <ExchangeRateHint form={form} accounts={accounts} />}
          {categoryTree.length > 0 && (
            <Form.Item name="categoryId" label="Categoría">
              <TreeSelect allowClear showSearch treeData={categoryTree} treeNodeFilterProp="name" treeDefaultExpandAll placeholder="Sin categoría" />
            </Form.Item>
          )}
          <Form.Item name="notes" label="Notas">
            <Input.TextArea rows={2} />
          </Form.Item>
          {editingItem?.manualPending && (
            <div className={css.comment}>Al guardar, seguirá pendiente hasta que la apruebes.</div>
          )}
          {editing?.mode === 'approve' && (
            <div style={{ color: 'var(--eco-fg3)', fontSize: 12 }}>
              Se guarda lo que envió {editingItem?.author.name ?? 'el autor'} y se le avisa de las correcciones.
            </div>
          )}
        </Form>
      </Modal>

      <Modal
        className={css.dialog}
        open={readable && !!rejecting && !stale}
        title={`${rejecting?.correction ? 'Rechazar corrección' : requestCorrection ? 'Pedir corrección' : 'Rechazar'} · ${rejecting?.description ?? ''}`}
        okText={requestCorrection ? 'Pedir corrección' : 'Rechazar'}
        okButtonProps={{ danger: !requestCorrection, disabled: stale || reason.trim().length < 3 }}
        cancelText="Cancelar"
        confirmLoading={reject.isPending}
        onCancel={() => setRejecting(null)}
        onOk={() => { if (rejecting && !busy && !stale) reject.mutate(rejecting); }}
        destroyOnClose
      >
        <p style={{ color: 'var(--eco-fg3)' }}>
          {rejecting?.manualPending ? 'Este pendiente se descartará sin modificar los saldos. Indica el motivo.' :
            <>{rejecting?.author.name ?? 'El autor'} verá el motivo{rejecting?.correction ?
              '. El movimiento original no se modificará.' : ' y podrá corregirlo y reenviarlo.'}</>}
        </p>
        <Input.TextArea
          autoFocus
          rows={3}
          maxLength={300}
          showCount
          placeholder="Motivo (p. ej. fue por BANDEC, no en efectivo)"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
      </Modal>
    </div>
  );
}
