import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { requiresApprovalScreen } from '@/lib/approvals';
import { Button, Drawer } from 'antd';
import { Pencil } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import type { DashboardTransaction } from '@ecoghost/shared';
import { formatAmount } from '@/lib/formatters';
import { isPair, legs, movementDay, movementTime, typeLabels } from '@/lib/movements';
import { useValuationStatus } from '@/hooks/useValuation';
import { usePermissions } from '@/hooks/usePermissions';
import { useAuthStore } from '@/store';
import { useIsMobile } from '@/hooks/useIsMobile';
import { valuationService } from '@/services/valuation.service';
import { MovementAmounts, MovementIcon, MovementStatus } from './MovementRow';
import { TransactionEditor } from './TransactionEditor';
import { DeleteTransactionsButton } from './DeleteTransactionsButton';
import dayjs from 'dayjs';
import css from './TransactionDrawer.module.css';

export type TransactionDialog = DashboardTransaction | 'create';

export default function TransactionDrawer({ value, onClose }: { value: TransactionDialog; onClose: () => void }) {
  const [editing, setEditing] = useState(false);
  const { canWrite, canEditTx, role } = usePermissions();
  const orgId = useAuthStore((state) => state.currentOrg?.id);
  const userId = useAuthStore((state) => state.user?.id);
  const [openedBy] = useState({ orgId, userId, role });
  const changed = orgId !== openedBy.orgId || userId !== openedBy.userId || role !== openedBy.role;
  useEffect(() => {
    if (changed) onClose();
  }, [changed, onClose]);
  const mobile = useIsMobile();
  if (changed) return null;
  if (value === 'create') return canWrite ? <TransactionEditor onClose={onClose} /> : null;
  const tx = value;
  const time = movementTime(tx);
  const { origin, destination } = legs(tx);
  const reviewOnly = requiresApprovalScreen(tx);
  if (editing && canEditTx && !reviewOnly) return <TransactionEditor tx={tx} onClose={onClose} />;
  return (
    <Drawer
      open onClose={onClose} title="Detalle de la transacción"
      placement={mobile ? 'bottom' : 'right'} width={440} height="85dvh"
      footer={reviewOnly ? canWrite && (
        <Link to={tx.status === 'REJECTED' ? '/approvals?scope=mine' : '/approvals'} onClick={onClose}>
          {tx.manualPending ? 'Ver en Aprobaciones' : 'Gestionar en Aprobaciones'}
        </Link>
      ) : canEditTx && (
        <div className={css.footer}>
          <DeleteTransactionsButton ids={[origin.id]} onDeleted={onClose} description={tx.description} />
          <Button type="primary" icon={<Pencil size={16} />} onClick={() => setEditing(true)}>
            Editar
          </Button>
        </div>
      )}
    >
      <div className={css.detail}>
        <div className={css.kind}>
          <MovementIcon tx={tx} />{typeLabels[tx.type]}<MovementStatus tx={tx} />
        </div>
        <h2>{tx.description}</h2>
        {tx.aiAssisted && <div className={css.dimmed}>Asistente IA · Telegram</div>}
        {tx.manualPending && <div className={css.dimmed}>Solo puede aprobarla quien la guardó.</div>}
        <div className={css.amount}><MovementAmounts tx={tx} /></div>
        {tx.status === 'PENDING' && <p>Este movimiento no cuenta en los saldos hasta que se apruebe.</p>}
        {tx.status === 'REJECTED' && <p>{tx.rejectionReason ?? 'Este movimiento no cuenta en los saldos.'}</p>}
        <dl className={css.meta}>
          <dt>Fecha</dt><dd>{movementDay(tx).format('D MMM YYYY')}{time && ` · ${time}`}</dd>
          <dt>{destination ? 'Origen' : 'Cuenta'}</dt><dd>{origin.account.name} · {origin.account.currency}</dd>
          {destination && <><dt>Destino</dt><dd>{destination.account.name} · {destination.account.currency}</dd></>}
          {!isPair(tx.type) && <><dt>Categoría</dt><dd>{tx.category?.name ?? 'Sin categoría'}</dd></>}
          {tx.notes && <><dt>Notas</dt><dd className={css.notes}>{tx.notes}</dd></>}
          {tx.createdAt && <><dt>Registro</dt><dd>{dayjs(tx.createdAt).format('D MMM YYYY · HH:mm')}</dd></>}
          <dt>ID</dt><dd className={css.id}>{origin.id}</dd>
        </dl>
        {(tx.type === 'EXPENSE' || tx.type === 'EXCHANGE') && tx.status === 'APPROVED' &&
          <FxDetail txId={origin.id} currency={origin.account.currency} />}
      </div>
    </Drawer>
  );
}

const reportMoney = (cents: number, currency: string) => formatAmount(cents) + ' ' + currency;
const signedMoney = (cents: number, currency: string) => formatAmount(cents, true) + ' ' + currency;
const num = (v: number) => new Intl.NumberFormat('es-ES', { maximumFractionDigits: 2 }).format(v);

/**
 * El gasto (o la venta) en la moneda de estadisticas, como la NIC 21: a
 * mercado del dia, lo que costo por FIFO y, entre los dos, la diferencia de
 * cambio partida en "por cambio" y "por retener". Debajo, de que cambios salio.
 */
function FxDetail({ txId, currency }: { txId: string; currency: string }) {
  const valuation = useValuationStatus().data;
  const R = valuation?.reportCurrency;
  const enabled = !!valuation?.enabled && !!R && currency !== R;
  const { data } = useQuery({
    queryKey: ['analytics', 'breakdown', txId],
    queryFn: () => valuationService.breakdown(txId),
    enabled,
  });
  if (!enabled || !data || !R) return null;
  if (data.marketAmount === null || data.reportAmount === null) {
    return data.status === 'MISSING_RATE' ? <div className={css.fx}><div className={css.fxTitle}>En {R}</div><span className={css.dimmed}>falta una tasa para valorarlo</span></div> : null;
  }
  const tone = (c: number | null) => (c === null || c === 0 ? undefined : c < 0 ? css.amtNeg : css.amtPos);
  const rows: [string, number | null, boolean?][] = [
    ['A mercado del día', data.marketAmount],
    ['Costo real (FIFO)', data.reportAmount],
    ['Diferencia de cambio', data.fxResult, true],
  ];
  return (
    <div className={css.fx}>
      <div className={css.fxTitle}>
        En {R}
        {data.status === 'ESTIMATE' && <span className={css.dimmed}> · estimado</span>}
      </div>
      <dl className={css.fxRows}>
        {rows.map(([label, cents, signed]) => (
          <div key={label} className={css.fxRow}>
            <dt>{label}</dt>
            <dd className={signed ? tone(cents) : undefined}>{cents === null ? '—' : signed ? signedMoney(cents, R) : reportMoney(cents, R)}</dd>
          </div>
        ))}
        <div className={`${css.fxRow} ${css.fxSub}`}>
          <dt>por cambio</dt>
          <dd className={tone(data.fxExchange)}>{signedMoney(data.fxExchange ?? 0, R)}</dd>
        </div>
        <div className={`${css.fxRow} ${css.fxSub}`}>
          <dt>por retener</dt>
          <dd className={tone(data.fxHolding)}>{signedMoney(data.fxHolding ?? 0, R)}</dd>
        </div>
      </dl>
      {data.parts.length > 0 && (
        <ul className={css.fxParts}>
          {data.parts.map((p, i) => (
            <li key={i}>
              {formatAmount(p.qty)} {p.currency} ·{' '}
              {p.lot
                ? `${p.lot.origin === 'EXCHANGE' ? 'cambio' : p.lot.origin === 'CARRY' ? 'cambio entre monedas' : 'entrada'} del ${dayjs(p.lot.day).format('DD/MM')}` +
                  (p.lot.origin === 'EXCHANGE' && p.lot.rate ? ` a ${num(p.lot.rate)}` : '') +
                  (p.lot.marketRate ? ` (mercado ${num(p.lot.marketRate)})` : '')
                : 'sin bolsa: estimado a la tasa del día'}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
