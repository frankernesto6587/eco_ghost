import { ChevronDown } from 'lucide-react';
import type { DashboardReport } from '@ecoghost/shared';
import { formatAmount } from '@/lib/formatters';
import w from '@/components/common/Workspace.module.css';
import s from './ReportDetails.module.css';

function Figure({ label, value, signed = false }: { label: string; value: number | null; signed?: boolean }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{value === null ? '—' : formatAmount(value, signed)}</dd>
    </div>
  );
}

/** Los importes convertidos de todas las cuentas se presentan separados de los saldos nativos. */
export function ReportDetails({ report, period }: { report: DashboardReport; period: string }) {
  const { patrimony } = report;
  return (
    <details className={w.card + ' ' + s.report}>
      <summary>
        <span>Valoración en {report.currency}</span>
        <span>Patrimonio y diferencias de cambio</span>
        <ChevronDown size={18} />
      </summary>
      <div className={s.columns}>
        <section>
          <h3>Resultado del período · {period}</h3>
          <dl>
            <Figure label="Ingresos a mercado" value={report.monthIncome} />
            <Figure label="Gastos a mercado" value={report.monthExpense} />
            <Figure label="Diferencias de cambio" value={report.fxResult} signed />
            <Figure label="Por cambiar moneda" value={report.fxExchange} signed />
            <Figure label="Por mantener moneda" value={report.fxHolding} signed />
            <Figure label="Neto con diferencias" value={report.net} signed />
          </dl>
          {report.estimates > 0 && <p>{report.estimates === 1 ? '1 valor estimado.' : report.estimates + ' valores estimados.'}</p>}
          {report.incomplete > 0 && <p>Se excluyen los movimientos sin tasa.</p>}
        </section>
        <section>
          <h3>Patrimonio actual</h3>
          <dl>
            <Figure label="Al costo" value={patrimony.atCost} />
            <Figure label="A la tasa de hoy" value={patrimony.atToday} />
            <Figure label="Por cambiar moneda" value={patrimony.unrealizedExchange} signed />
            <Figure label="Por mantener moneda" value={patrimony.unrealizedHolding} signed />
            <Figure label="Diferencia sin realizar" value={patrimony.unrealized} signed />
          </dl>
          {patrimony.atToday === null && <p>Falta la tasa de hoy para valorar el patrimonio.</p>}
        </section>
      </div>
    </details>
  );
}
