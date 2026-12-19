import { useState, useMemo } from 'react';
import { Link } from 'react-router-dom';
import { Modal, Form, Input, Select, DatePicker, App } from 'antd';
import { AmountField } from '@/components/common/CalculationInput';
import { amountInCents, formatScaled, type NumberDraft } from '@/lib/calculation';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import dayjs from 'dayjs';
import { debtsService, type CreateDebtDto, type UpdateDebtDto, type AddPaymentDto } from '@/services/debts.service';
import { accountsService } from '@/services/accounts.service';
import type { Account } from '@/services/accounts.service';
import { usePermissions } from '@/hooks/usePermissions';
import { useAuthStore } from '@/store/auth.store';
import { approvedDebts, approvalRefreshMs } from '@/lib/approvals';
import { useUIStore, type DebtStatusFilter } from '@/store/ui.store';
import { invalidateMoneyQueries } from '@/lib/invalidateMoney';
import { formatCurrency, formatDate, formatRelativeDate } from '@/lib/formatters';
import { DebtType, DebtStatus } from '@ecoghost/shared';
import css from './Debts.module.css';

const { TextArea } = Input;

interface Debt {
  id: string;
  personName: string;
  description?: string;
  totalAmount: number;
  paidAmount: number;
  type: DebtType;
  status: DebtStatus;
  approvalStatus: 'PENDING' | 'REJECTED' | 'APPROVED';
  dueDate?: string;
  createdAt: string;
  updatedAt: string;
  orgId: string;
  currency: string;
}

interface DebtDetail extends Debt {
  transactions: DebtTransaction[];
}

interface DebtTransaction {
  id: string;
  status: 'PENDING' | 'REJECTED' | 'APPROVED';
  date: string;
  description?: string;
  amount: number;
  type: string;
  accountId: string;
  account?: {
    id: string;
    name: string;
    currency: string;
  };
}

type FilterTab = 'ALL' | DebtType.RECEIVABLE | DebtType.PAYABLE;

const PERSON_COLORS = [
  'var(--eco-cat-3)',
  'var(--eco-cat-4)',
  'var(--eco-cat-2)',
  'var(--eco-cat-1)',
  'var(--eco-cat-5)',
  'var(--eco-cat-6)',
  'var(--eco-cat-8)',
];

function getPersonColor(name: string): string {
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = ((hash << 5) - hash + name.charCodeAt(i)) | 0;
  }
  return PERSON_COLORS[Math.abs(hash) % PERSON_COLORS.length];
}

function getInitials(name: string): string {
  return name
    .split(/[\s·\-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? '')
    .join('');
}

export default function DebtsPage() {
  const orgId = useAuthStore((s) => s.currentOrg?.id);
  const userId = useAuthStore((s) => s.user?.id);
  if (!orgId || !userId) return null;
  return <DebtList key={`${orgId}:${userId}`} orgId={orgId} userId={userId} />;
}

function DebtList({ orgId, userId }: { orgId: string; userId: string }) {
  const { message } = App.useApp();
  // Borrar una deuda (y sus movimientos) es de propietario o admin, como borrar movimientos
  const { canWrite, canEditTx } = usePermissions();
  const queryClient = useQueryClient();

  const [activeFilter, setActiveFilter] = useState<FilterTab>('ALL');
  // El filtro de estado se recuerda entre sesiones; el de tipo es efimero.
  const debtStatusFilter = useUIStore((st) => st.debtFilters.status);
  const setDebtFilters = useUIStore((st) => st.setDebtFilters);
  const [modalOpen, setModalOpen] = useState(false);
  const [editingDebt, setEditingDebt] = useState<Debt | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [paymentModalOpen, setPaymentModalOpen] = useState(false);
  const [paymentDebtId, setPaymentDebtId] = useState<string | null>(null);

  const [debtForm] = Form.useForm();
  const [paymentForm] = Form.useForm();

  // --- Queries ---
  const { data: allDebts = [], isLoading } = useQuery<Debt[]>({
    queryKey: ['debts', orgId, userId],
    queryFn: () => debtsService.getAll(),
    refetchOnWindowFocus: 'always',
  });
  const debts = useMemo(() => approvedDebts(allDebts), [allDebts]);
  const waiting = allDebts.filter((d) => d.approvalStatus === 'PENDING').length;

  const { data: accounts = [] } = useQuery<Account[]>({
    queryKey: ['accounts', orgId],
    queryFn: () => accountsService.getAll(),
  });

  const { data: debtDetail } = useQuery<DebtDetail>({
    queryKey: ['debts', orgId, userId, expandedId],
    queryFn: () => debtsService.getOne(expandedId!),
    enabled: !!expandedId && debts.some((d) => d.id === expandedId),
    refetchInterval: approvalRefreshMs,
    refetchOnWindowFocus: 'always',
  });
  const payments = debtDetail?.transactions.filter((t) =>
    t.type === (debtDetail.type === DebtType.RECEIVABLE ? 'INCOME' : 'EXPENSE'));
  const awaitingPayment = payments?.filter((t) => t.status === 'PENDING')
    .reduce((sum, t) => sum + t.amount, 0) ?? 0;

  // --- Filtered data ---
  // Primero el tipo, despues el estado. Los contadores se calculan en medio para
  // que se lean dentro de lo que estas viendo: en "Te deben", "Liquidadas 3" son
  // tres cobros liquidados, no tres deudas cualesquiera.
  const typeFiltered = useMemo(() => {
    if (activeFilter === 'ALL') return debts;
    return debts.filter((d) => d.type === activeFilter);
  }, [debts, activeFilter]);

  const statusCounts = useMemo(
    () => ({
      pending: typeFiltered.filter((d) => d.status !== DebtStatus.PAID).length,
      paid: typeFiltered.filter((d) => d.status === DebtStatus.PAID).length,
    }),
    [typeFiltered],
  );

  const filteredDebts = useMemo(() => {
    if (debtStatusFilter === 'ALL') return typeFiltered;
    if (debtStatusFilter === 'PAID') {
      return typeFiltered.filter((d) => d.status === DebtStatus.PAID);
    }
    return typeFiltered.filter((d) => d.status !== DebtStatus.PAID);
  }, [typeFiltered, debtStatusFilter]);

  // --- Summary stats (grouped by currency) ---
  const stats = useMemo(() => {
    const receivable: Record<string, number> = {};
    const payable: Record<string, number> = {};
    let receivableCount = 0;
    let payableCount = 0;

    for (const d of debts) {
      const remaining = d.totalAmount - d.paidAmount;
      const cur = d.currency ?? 'USD';
      if (d.type === DebtType.RECEIVABLE) {
        receivable[cur] = (receivable[cur] ?? 0) + remaining;
        if (d.status !== DebtStatus.PAID) receivableCount++;
      } else {
        payable[cur] = (payable[cur] ?? 0) + remaining;
        if (d.status !== DebtStatus.PAID) payableCount++;
      }
    }

    // Net per currency
    const allCurs = new Set([...Object.keys(receivable), ...Object.keys(payable)]);
    const net: Record<string, number> = {};
    for (const cur of allCurs) {
      net[cur] = (receivable[cur] ?? 0) - (payable[cur] ?? 0);
    }

    return {
      net,
      receivable,
      payable,
      receivableCount,
      payableCount,
      total: debts.filter((d) => d.status !== DebtStatus.PAID).length,
    };
  }, [debts]);

  // --- Mutations ---
  const createMutation = useMutation({
    mutationFn: (payload: CreateDebtDto) => debtsService.create(payload),
    onSuccess: (d) => {
      message.success(d.approvalStatus === 'PENDING' ? 'Deuda enviada a aprobación' : 'Deuda creada correctamente');
      invalidateMoneyQueries(queryClient);
      closeDebtModal();
    },
    onError: () => message.error('Error al crear la deuda'),
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, payload }: { id: string; payload: UpdateDebtDto }) =>
      debtsService.update(id, payload),
    onSuccess: () => {
      message.success('Deuda actualizada correctamente');
      invalidateMoneyQueries(queryClient);
      closeDebtModal();
    },
    onError: () => message.error('Error al actualizar la deuda'),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => debtsService.remove(id),
    onSuccess: (_data, deletedId) => {
      message.success('Deuda eliminada correctamente');
      invalidateMoneyQueries(queryClient);
      if (expandedId === deletedId) setExpandedId(null);
    },
    onError: () => message.error('Error al eliminar la deuda'),
  });

  const addPaymentMutation = useMutation({
    mutationFn: ({ id, payload }: { id: string; payload: AddPaymentDto }) =>
      debtsService.addPayment(id, payload),
    onSuccess: (t) => {
      message.success(t.status === 'PENDING' ? 'Pago enviado a aprobación' : 'Pago registrado correctamente');
      invalidateMoneyQueries(queryClient);
      paymentForm.resetFields();
      setPaymentModalOpen(false);
      setPaymentDebtId(null);
    },
    onError: () => {
      message.error('Revisa el saldo y los pagos en espera. No se pudo registrar el pago.');
      invalidateMoneyQueries(queryClient);
    },
  });

  // --- Handlers ---
  function openCreateModal() {
    setEditingDebt(null);
    debtForm.resetFields();
    debtForm.setFieldsValue({ type: DebtType.RECEIVABLE });
    setModalOpen(true);
  }

  function openEditModal(debt: Debt) {
    setEditingDebt(debt);
    debtForm.setFieldsValue({
      personName: debt.personName,
      description: debt.description,
      totalAmount: debt.totalAmount / 100,
      type: debt.type,
      dueDate: debt.dueDate ? dayjs(debt.dueDate) : undefined,
    });
    setModalOpen(true);
  }

  function closeDebtModal() {
    setModalOpen(false);
    setEditingDebt(null);
    debtForm.resetFields();
  }

  function openPaymentModal(debtId: string) {
    setPaymentDebtId(debtId);
    paymentForm.resetFields();
    paymentForm.setFieldsValue({ date: dayjs() });
    setPaymentModalOpen(true);
  }

  function handleDebtSubmit(values: {
    personName: string;
    description: string;
    totalAmount: NumberDraft;
    type: string;
    accountId: string;
    dueDate?: dayjs.Dayjs;
  }) {
    const personName = values.personName.trim();
    const description = values.description?.trim() ?? '';
    const dueDate = values.dueDate ? values.dueDate.toISOString() : undefined;

    if (editingDebt) {
      // The API only lets you edit these three fields: amount, type and
      // account were recorded as a transaction when the debt was created.
      updateMutation.mutate({
        id: editingDebt.id,
        payload: { personName, description, dueDate },
      });
      return;
    }

    createMutation.mutate({
      personName,
      description,
      totalAmount: amountInCents(values.totalAmount),
      type: values.type,
      accountId: values.accountId,
      dueDate,
    });
  }

  function handlePaymentSubmit(values: {
    amount: NumberDraft;
    date: dayjs.Dayjs;
    accountId: string;
    description?: string;
  }) {
    if (!paymentDebtId || !paymentDebt || !paymentAvailable) return;
    const payload: AddPaymentDto = {
      amount: amountInCents(values.amount),
      date: values.date.toISOString(),
      accountId: values.accountId,
      description: values.description?.trim(),
    };
    addPaymentMutation.mutate({ id: paymentDebtId, payload });
  }

  function handleDelete(id: string) {
    Modal.confirm({
      title: 'Eliminar deuda',
      content: 'Esta accion no se puede deshacer.',
      okText: 'Eliminar',
      cancelText: 'Cancelar',
      okButtonProps: { danger: true },
      onOk: () => deleteMutation.mutate(id),
    });
  }

  function toggleExpand(debtId: string) {
    setExpandedId((prev) => (prev === debtId ? null : debtId));
  }

  // --- Render helpers ---
  const isSaving = createMutation.isPending || updateMutation.isPending;
  const activeDebts = debts.filter((d) => d.status !== DebtStatus.PAID);
  const paymentDebt = debts.find((d) => d.id === paymentDebtId);
  const paymentRemaining = paymentDebt ? paymentDebt.totalAmount - paymentDebt.paidAmount : 0;
  const paymentAvailable = Math.max(0, paymentRemaining - awaitingPayment);
  const paymentCurrency = paymentDebt?.currency ?? 'USD';

  // Con el filtro por defecto, "No hay deudas registradas" mentiria a quien lo
  // tiene todo liquidado y ademas le ocultaria que si tiene deudas.
  let emptyText = 'No hay deudas registradas';
  if (debts.length > 0) {
    if (debtStatusFilter === 'PAID') emptyText = 'No hay deudas liquidadas';
    else if (debtStatusFilter === 'PENDING') {
      emptyText =
        statusCounts.paid > 0
          ? 'Todo liquidado — no hay deudas pendientes'
          : 'No hay deudas pendientes';
    } else emptyText = 'No hay deudas para este filtro';
  }
  const showPaidHint = debtStatusFilter === 'PENDING' && statusCounts.paid > 0;


  if (isLoading) {
    return (
      <div className={css.page}>
        <div className={css.loading}>
          <div style={{ color: 'var(--eco-fg3)', fontFamily: "'Geist Mono', monospace", fontSize: 13 }}>
            cargando deudas...
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={css.page}>
      {/* Page header */}
      <header className={css.pageHead}>
        <div>
          <h1 className={css.pageTitle}>Deudas</h1>
          <div className={css.pageSub}>
            {activeDebts.length} deuda{activeDebts.length !== 1 ? 's' : ''} activa{activeDebts.length !== 1 ? 's' : ''}
            {canWrite && waiting > 0 && <> · <Link to="/approvals">{waiting} por aprobar</Link></>}
          </div>
        </div>
        <div className={css.pageActions}>
          {canWrite && (
            <button
              onClick={openCreateModal}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                padding: '8px 14px',
                borderRadius: 8,
                border: 'none',
                background: 'var(--eco-accent)',
                color: 'var(--eco-accent-ink)',
                fontSize: 13,
                fontWeight: 500,
                cursor: 'pointer',
                fontFamily: 'inherit',
              }}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                <path d="M12 5v14M5 12h14" />
              </svg>
              Nueva deuda
            </button>
          )}
        </div>
      </header>

      {/* Hero stats */}
      {debts.length > 0 && (
        <section className={css.heroGrid}>
          {/* Net balance */}
          <article className={css.card}>
            <div className={css.cardLabel}>
              <span className={css.cardDot} />
              balance neto · deudas
            </div>
            <div className={css.bigNum}>
              {Object.entries(stats.net).map(([cur, amt]) => (
                <div key={cur} className={amt > 0 ? css.bigNumPos : ''}>
                  {amt > 0 ? '+' : amt < 0 ? '−' : ''}{formatCurrency(Math.abs(amt), cur)}
                  <span className={css.bigNumCur}> {cur.toLowerCase()}</span>
                </div>
              ))}
            </div>
            <div className={css.flowRow}>
              <div className={css.flowItem}>
                <span className={css.flowLabel}>te deben</span>
                {Object.entries(stats.receivable).map(([cur, amt]) => (
                  <span key={cur} className={`${css.flowVal} ${css.flowValPos}`}>
                    +{formatCurrency(amt, cur)} {cur.toLowerCase()}
                  </span>
                ))}
              </div>
              <div className={css.flowItem}>
                <span className={css.flowLabel}>debes</span>
                {Object.entries(stats.payable).map(([cur, amt]) => (
                  <span key={cur} className={`${css.flowVal} ${css.flowValNeg}`}>
                    −{formatCurrency(amt, cur)} {cur.toLowerCase()}
                  </span>
                ))}
              </div>
            </div>
          </article>

          {/* Receivable */}
          <article className={css.card}>
            <div className={css.cardLabel}>
              <span className={css.cardDotPos} />
              por cobrar
            </div>
            <div className={css.bigNum}>
              {Object.entries(stats.receivable).map(([cur, amt]) => (
                <div key={cur}>
                  {formatCurrency(amt, cur)}
                  <span className={css.bigNumCur}> {cur.toLowerCase()}</span>
                </div>
              ))}
              {Object.keys(stats.receivable).length === 0 && (
                <span style={{ color: 'var(--eco-fg3)' }}>—</span>
              )}
            </div>
            <div className={css.flowRow}>
              <div className={css.flowItem}>
                <span className={css.flowLabel}>personas</span>
                <span className={css.flowVal} style={{ fontSize: 13 }}>{stats.receivableCount}</span>
              </div>
            </div>
          </article>

          {/* Payable */}
          <article className={css.card}>
            <div className={css.cardLabel}>
              <span className={css.cardDotNeg} />
              por pagar
            </div>
            <div className={css.bigNum}>
              {Object.entries(stats.payable).map(([cur, amt]) => (
                <div key={cur}>
                  {formatCurrency(amt, cur)}
                  <span className={css.bigNumCur}> {cur.toLowerCase()}</span>
                </div>
              ))}
              {Object.keys(stats.payable).length === 0 && (
                <span style={{ color: 'var(--eco-fg3)' }}>—</span>
              )}
            </div>
            <div className={css.flowRow}>
              <div className={css.flowItem}>
                <span className={css.flowLabel}>personas</span>
                <span className={css.flowVal} style={{ fontSize: 13 }}>{stats.payableCount}</span>
              </div>
            </div>
          </article>
        </section>
      )}

      {/* People list */}
      <div className={css.peopleList}>
        <header className={css.plHead}>
          <h3 className={css.plTitle}>Deudas</h3>
          <span className={css.plCount}>
            {filteredDebts.length} {debtStatusFilter === 'ALL' ? 'total' : 'en vista'}
          </span>

          <div className={css.seg}>
            {([
              { label: 'Todas', value: 'ALL' as FilterTab },
              { label: 'Te deben', value: DebtType.RECEIVABLE as FilterTab },
              { label: 'Debes', value: DebtType.PAYABLE as FilterTab },
            ]).map((opt) => (
              <button
                key={opt.value}
                className={activeFilter === opt.value ? css.segBtnOn : css.segBtn}
                onClick={() => setActiveFilter(opt.value)}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <div className={css.segStatus}>
            {([
              { label: 'Pendientes', value: 'PENDING' as DebtStatusFilter, count: statusCounts.pending },
              { label: 'Liquidadas', value: 'PAID' as DebtStatusFilter, count: statusCounts.paid },
              { label: 'Todas', value: 'ALL' as DebtStatusFilter, count: null },
            ]).map((opt) => (
              <button
                key={opt.value}
                className={debtStatusFilter === opt.value ? css.segBtnOn : css.segBtn}
                onClick={() => {
                  // La fila abierta puede salir del filtro
                  setExpandedId(null);
                  setDebtFilters({ status: opt.value });
                }}
              >
                {opt.label}
                {opt.count !== null && <span className={css.segCount}>{opt.count}</span>}
              </button>
            ))}
          </div>
        </header>

        {filteredDebts.length === 0 ? (
          <div className={css.emptyState}>
            {emptyText}
            {showPaidHint && (
              <button
                className={css.emptyLink}
                onClick={() => setDebtFilters({ status: 'PAID' })}
              >
                Ver {statusCounts.paid} liquidada{statusCounts.paid !== 1 ? 's' : ''}
              </button>
            )}
          </div>
        ) : (
          filteredDebts.map((debt) => {
            const remaining = debt.totalAmount - debt.paidAmount;
            const isPaid = debt.status === DebtStatus.PAID;
            const isReceivable = debt.type === DebtType.RECEIVABLE;
            const isExpanded = expandedId === debt.id;
            const color = getPersonColor(debt.personName);
            const initials = getInitials(debt.personName);
            const isOverdue = debt.dueDate && dayjs(debt.dueDate).isBefore(dayjs(), 'day');
            const isDueSoon = debt.dueDate && !isOverdue && dayjs(debt.dueDate).diff(dayjs(), 'day') <= 7;
            const daysLabel = debt.dueDate
              ? isOverdue
                ? `vencida ${dayjs().diff(dayjs(debt.dueDate), 'day')}d`
                : isDueSoon
                  ? `vence en ${dayjs(debt.dueDate).diff(dayjs(), 'day')}d`
                  : null
              : null;

            return (
              <div key={debt.id}>
                <div
                  className={isExpanded ? css.personOpen : css.person}
                  style={{ '--person-color': color } as React.CSSProperties}
                  onClick={() => toggleExpand(debt.id)}
                >
                  <div className={css.avatar}>{initials}</div>
                  <div>
                    <div className={css.personName}>
                      {debt.personName}
                      {debt.status === DebtStatus.PARTIAL && (
                        <span className={css.statusPartial}>parcial</span>
                      )}
                      {isPaid && <span className={css.statusPaid}>liquidada</span>}
                      {isOverdue && debt.status !== DebtStatus.PAID && (
                        <span className={css.statusOverdue}>{daysLabel}</span>
                      )}
                      {isDueSoon && debt.status !== DebtStatus.PAID && (
                        <span className={css.statusDue}>{daysLabel}</span>
                      )}
                    </div>
                    <div className={css.personSub}>
                      <span>{formatRelativeDate(debt.updatedAt)}</span>
                      <span className={css.personSubDot} />
                      <span>{debt.description || (isReceivable ? 'te debe' : 'le debes')}</span>
                    </div>
                  </div>
                  <div className={css.personAmt}>
                    {/* Liquidada: `remaining` es 0, mostrar "+$0.00" no dice nada.
                        El dato util es cuanto se salda. */}
                    <span
                      className={`${css.personAmtNum} ${
                        isPaid ? css.personAmtPaid : isReceivable ? css.personAmtPos : css.personAmtNeg
                      }`}
                    >
                      {isPaid ? '' : isReceivable ? '+' : '−'}
                      {formatCurrency(isPaid ? debt.totalAmount : remaining, debt.currency)}
                    </span>
                    <span className={css.personAmtSub}>
                      {isPaid ? 'liquidada' : isReceivable ? 'te debe' : 'le debes'} ·{' '}
                      {debt.currency.toLowerCase()}
                    </span>
                  </div>
                </div>

                {/* Expanded detail */}
                {isExpanded && (
                  <div className={css.personDetail}>
                    <div className={css.timeline}>
                      {/* Original debt */}
                      <div className={`${css.tlEntry} ${debt.status === DebtStatus.PAID ? css.tlEntryPaid : css.tlEntryPending}`}>
                        <div className={css.tlRow}>
                          <div>
                            <div className={css.tlTitle}>
                              {debt.description || 'Deuda original'} · {debt.status === DebtStatus.PAID ? 'pagada' : 'pendiente'}
                            </div>
                            <div className={css.tlSub}>
                              creada {formatDate(debt.createdAt)}
                              {debt.dueDate && ` · vence ${formatDate(debt.dueDate)}`}
                            </div>
                          </div>
                          <div className={css.tlAmt}>
                            {formatCurrency(debt.totalAmount, debt.currency)} {debt.currency.toLowerCase()}
                          </div>
                        </div>
                      </div>

                      {/* Payment history */}
                      {payments?.filter((t) => t.status === 'APPROVED').map((tx) => (
                        <div key={tx.id} className={`${css.tlEntry} ${css.tlEntryPaid}`}>
                          <div className={css.tlRow}>
                            <div>
                              <div className={css.tlTitle}>
                                Pago {tx.description ? `— ${tx.description}` : ''}
                              </div>
                              <div className={css.tlSub}>
                                {formatDate(tx.date)}
                                {tx.account && ` · via ${tx.account.name}`}
                              </div>
                            </div>
                            <div className={`${css.tlAmt} ${css.tlAmtPos}`}>
                              +{formatCurrency(tx.amount, tx.account?.currency ?? debt.currency)}
                            </div>
                          </div>
                        </div>
                      ))}
                      {awaitingPayment > 0 && <div className={css.tlSub}>
                        Pagos en revisión · {formatCurrency(awaitingPayment, debt.currency)} {debt.currency}. El saldo se actualizará al aprobarlos.
                      </div>}
                    </div>

                    {/* Actions */}
                    <div className={css.pdActions}>
                      {canWrite && debtDetail && debt.status !== DebtStatus.PAID && remaining > awaitingPayment && (
                        <button
                          onClick={(e) => { e.stopPropagation(); openPaymentModal(debt.id); }}
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 6,
                            padding: '7px 12px',
                            borderRadius: 8,
                            border: 'none',
                            background: 'var(--eco-accent)',
                            color: 'var(--eco-accent-ink)',
                            fontSize: 12,
                            fontWeight: 500,
                            cursor: 'pointer',
                            fontFamily: 'inherit',
                          }}
                        >
                          Registrar pago
                        </button>
                      )}
                      {canWrite && (
                        <button
                          onClick={(e) => { e.stopPropagation(); openEditModal(debt); }}
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 6,
                            padding: '7px 12px',
                            borderRadius: 8,
                            border: '1px solid var(--eco-line)',
                            background: 'var(--eco-surface)',
                            color: 'var(--eco-fg2)',
                            fontSize: 12,
                            cursor: 'pointer',
                            fontFamily: 'inherit',
                          }}
                        >
                          Editar
                        </button>
                      )}
                      {canEditTx && debtDetail && !awaitingPayment && (
                        <button
                          onClick={(e) => { e.stopPropagation(); handleDelete(debt.id); }}
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 6,
                            padding: '7px 12px',
                            borderRadius: 8,
                            border: '1px solid var(--eco-neg-soft)',
                            background: 'transparent',
                            color: 'var(--eco-neg)',
                            fontSize: 12,
                            cursor: 'pointer',
                            fontFamily: 'inherit',
                            marginLeft: 'auto',
                          }}
                        >
                          Eliminar
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Create / Edit Debt Modal */}
      <Modal
        title={editingDebt ? 'Editar Deuda' : 'Nueva Deuda'}
        open={modalOpen}
        onCancel={closeDebtModal}
        footer={null}
        destroyOnClose
      >
        <Form
          form={debtForm}
          layout="vertical"
          onFinish={handleDebtSubmit}
          initialValues={{ type: DebtType.RECEIVABLE }}
        >
          <Form.Item
            name="personName"
            label="Nombre de la persona"
            rules={[{ required: true, message: 'El nombre es obligatorio' }]}
          >
            <Input placeholder="Ej: Juan Perez" maxLength={100} />
          </Form.Item>

          <Form.Item
            name="description"
            label="Descripcion"
            rules={[{ required: true, whitespace: true, message: 'La descripcion es obligatoria' }]}
          >
            <TextArea placeholder="Descripcion o motivo de la deuda" rows={3} maxLength={500} />
          </Form.Item>

          <AmountField name="totalAmount" label="Monto total" prefix="$" disabled={!!editingDebt}
            requiredMessage="El monto es obligatorio" />

          <Form.Item
            name="type"
            label="Tipo"
            rules={[{ required: true, message: 'Seleccione un tipo' }]}
          >
            <Select disabled={!!editingDebt}>
              <Select.Option value={DebtType.RECEIVABLE}>Me deben (a cobrar)</Select.Option>
              <Select.Option value={DebtType.PAYABLE}>Debo (a pagar)</Select.Option>
            </Select>
          </Form.Item>

          <Form.Item
            name="accountId"
            label="Cuenta"
            rules={[{ required: true, message: 'Seleccione una cuenta' }]}
          >
            <Select placeholder="Seleccione una cuenta" disabled={!!editingDebt}>
              {accounts.map((acc) => (
                <Select.Option key={acc.id} value={acc.id}>
                  {acc.name} ({acc.currency})
                </Select.Option>
              ))}
            </Select>
          </Form.Item>

          <Form.Item name="dueDate" label="Fecha de vencimiento (opcional)">
            <DatePicker style={{ width: '100%' }} format="DD/MM/YYYY" placeholder="Seleccione una fecha" />
          </Form.Item>

          <Form.Item style={{ marginBottom: 0, textAlign: 'right' }}>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <button
                type="button"
                onClick={closeDebtModal}
                style={{
                  padding: '7px 14px',
                  borderRadius: 8,
                  border: '1px solid var(--eco-line)',
                  background: 'var(--eco-surface2)',
                  color: 'var(--eco-fg2)',
                  fontSize: 13,
                  cursor: 'pointer',
                  fontFamily: 'inherit',
                }}
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={isSaving}
                style={{
                  padding: '7px 14px',
                  borderRadius: 8,
                  border: 'none',
                  background: 'var(--eco-accent)',
                  color: 'var(--eco-accent-ink)',
                  fontSize: 13,
                  fontWeight: 500,
                  cursor: isSaving ? 'wait' : 'pointer',
                  opacity: isSaving ? 0.7 : 1,
                  fontFamily: 'inherit',
                }}
              >
                {isSaving ? 'Guardando...' : editingDebt ? 'Guardar cambios' : 'Crear deuda'}
              </button>
            </div>
          </Form.Item>
        </Form>
      </Modal>

      {/* Payment Modal */}
      <Modal
        title="Registrar pago"
        open={paymentModalOpen}
        onCancel={() => { setPaymentModalOpen(false); setPaymentDebtId(null); }}
        footer={null}
        destroyOnClose
      >
        {paymentDebt && (
          <div style={{
            marginBottom: 16,
            padding: '10px 14px',
            background: 'var(--eco-surface2)',
            borderRadius: 8,
            fontFamily: "'Geist Mono', monospace",
            fontSize: 12,
            color: 'var(--eco-fg3)',
          }}>
            {paymentDebt.personName} · Restante {formatScaled(paymentRemaining)} {paymentCurrency}
            {awaitingPayment > 0 && <div>Disponible para registrar tras los pagos en revisión · {formatScaled(paymentAvailable)} {paymentCurrency}</div>}
          </div>
        )}
        <Form
          form={paymentForm}
          layout="vertical"
          onFinish={handlePaymentSubmit}
          initialValues={{ date: dayjs() }}
        >
          <AmountField name="amount" label="Monto" prefix="$" limits={{ max: paymentAvailable / 100 }}
            requiredMessage="El monto es obligatorio" />

          <Form.Item
            name="date"
            label="Fecha"
            rules={[{ required: true, message: 'La fecha es obligatoria' }]}
          >
            <DatePicker style={{ width: '100%' }} format="DD/MM/YYYY" />
          </Form.Item>

          <Form.Item
            name="accountId"
            label="Cuenta"
            rules={[{ required: true, message: 'Seleccione una cuenta' }]}
          >
            <Select placeholder="Seleccione la cuenta">
              {/* Los pagos van en la moneda de la deuda */}
              {accounts.filter((acc) => !paymentDebt || acc.currency === paymentDebt.currency).map((acc) => (
                <Select.Option key={acc.id} value={acc.id}>
                  {acc.name} ({acc.currency})
                </Select.Option>
              ))}
            </Select>
          </Form.Item>

          <Form.Item name="description" label="Notas (opcional)">
            <TextArea rows={2} placeholder="Notas adicionales" maxLength={250} />
          </Form.Item>

          <Form.Item style={{ marginBottom: 0 }}>
            <button
              type="submit"
              disabled={addPaymentMutation.isPending}
              style={{
                width: '100%',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 6,
                padding: '9px 14px',
                borderRadius: 8,
                border: 'none',
                background: 'var(--eco-accent)',
                color: 'var(--eco-accent-ink)',
                fontSize: 13,
                fontWeight: 500,
                cursor: addPaymentMutation.isPending ? 'wait' : 'pointer',
                opacity: addPaymentMutation.isPending ? 0.7 : 1,
                fontFamily: 'inherit',
              }}
            >
              {addPaymentMutation.isPending ? 'Registrando...' : 'Registrar pago'}
            </button>
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
