/** Authentication provider types */
export enum AuthProvider {
  LOCAL = 'LOCAL',
  GOOGLE = 'GOOGLE',
  GITHUB = 'GITHUB',
}

/** Organization member roles - ordered by permission level */
export enum Role {
  OWNER = 'OWNER',
  ADMIN = 'ADMIN',
  ACCOUNTANT = 'ACCOUNTANT',
  VIEWER = 'VIEWER',
}

/** Subscription plan tiers */
export enum Plan {
  FREE = 'FREE',
  PRO = 'PRO',
  BUSINESS = 'BUSINESS',
}

/** Account types representing where money is held */
export enum AccountType {
  CASH = 'CASH',
  BANK = 'BANK',
  DIGITAL = 'DIGITAL',
  OTHER = 'OTHER',
}

/** Transaction types */
export enum TransactionType {
  INCOME = 'INCOME',
  EXPENSE = 'EXPENSE',
  TRANSFER = 'TRANSFER',
  EXCHANGE = 'EXCHANGE',
}

/**
 * En que movimientos sale una categoria. Lo decide el grupo (la raiz) y lo
 * heredan sus subcategorias. Transferencias y cambios no llevan categoria.
 */
export enum CategoryKind {
  EXPENSE = 'EXPENSE',
  INCOME = 'INCOME',
  BOTH = 'BOTH',
}

/** Si una categoria de ese tipo vale para un movimiento de ese tipo. */
export function categoryFits(kind: `${CategoryKind}`, type: `${TransactionType}`): boolean {
  if (type !== TransactionType.INCOME && type !== TransactionType.EXPENSE) return false;
  return kind === CategoryKind.BOTH || kind === type;
}

/** Debt direction: RECEIVABLE = they owe me, PAYABLE = I owe them */
/** Aprobacion: solo APPROVED cuenta en saldos y estadisticas. */
export enum TransactionStatus {
  PENDING = 'PENDING',
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED',
}

export enum DebtType {
  RECEIVABLE = 'RECEIVABLE',
  PAYABLE = 'PAYABLE',
}

/** Debt payment status */
export enum DebtStatus {
  PENDING = 'PENDING',
  PARTIAL = 'PARTIAL',
  PAID = 'PAID',
}

/** Project lifecycle status */
export enum ProjectStatus {
  ACTIVE = 'ACTIVE',
  COMPLETED = 'COMPLETED',
  CANCELLED = 'CANCELLED',
}

/** Standard API response wrapper */
export interface ApiResponse<T> {
  data: T;
  meta?: {
    cursor?: string;
    hasMore?: boolean;
    total?: number;
  };
}

/** Standard API error response */
export interface ApiError {
  statusCode: number;
  message: string;
  error: string;
}

/** User profile (safe to expose to frontend) */
export interface UserProfile {
  id: string;
  email: string;
  name: string;
  avatarUrl: string | null;
  provider: AuthProvider;
  isVerified: boolean;
  createdAt: string;
}

/** Organization summary */
export interface OrganizationSummary {
  id: string;
  name: string;
  slug: string;
  plan: Plan;
  baseCurrency: string;
  role: Role;
}

/** Auth tokens response */
export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
}

/** Login/Register response */
export interface AuthResponse {
  user: UserProfile;
  tokens: AuthTokens;
  organizations: OrganizationSummary[];
}

/** GET /auth/me response (no tokens) */
export interface ProfileResponse {
  user: UserProfile;
  organizations: OrganizationSummary[];
}

/** Cash count denomination entry */
export interface Denomination {
  value: number;
  quantity: number;
}

/** Saldo de una cuenta concreta, tal como lo devuelve el dashboard */
export interface DashboardAccountBalance {
  id: string;
  name: string;
  currency: string;
  balance: number;
}

/** Punto de la serie diaria de saldo acumulado, por moneda */
export interface DashboardDailyBalance {
  date: string;
  balances: Record<string, number>;
}

/** Cuenta e importe de un lado de una transferencia o cambio. */
export interface TransactionLeg {
  id: string;
  /** Obligatoria al proponer cambios en una operación ya contabilizada. */
  version?: number;
  amount: number;
  accountId: string;
  account: { id: string; name: string; currency: string };
}

/** Datos comunes a los movimientos del panel y del historial. */
export interface DashboardTransaction extends TransactionLeg {
  aiAssisted?: boolean;
  manualPending?: boolean;
  correctionRequested?: boolean;
  /** Día contable de la operación en APP_TZ, independiente del navegador. */
  calendarDate?: string;
  date: string;
  description: string;
  type: `${TransactionType}`;
  notes: string | null;
  categoryId: string | null;
  createdAt: string;
  debtId: string | null;
  linkedTransactionId: string | null;
  linkedTransaction?: TransactionLeg | null;
  linkedBy?: TransactionLeg | null;
  marketAmount?: number | null;
  valuationStatus?: 'EXACT' | 'ESTIMATE' | 'MISSING_RATE' | null;
  rejectionReason?: string | null;
  status: `${TransactionStatus}`;
  category: { id: string; name: string; icon: string | null; color: string | null; isAdjustment?: boolean } | null;
  account: { id: string; name: string; type: string; currency: string; icon: string | null };
}

/** Dashboard overview data — GET /dashboard/overview */
export interface DashboardOverview {
  /** Saldo acumulado actual, por moneda */
  totalBalance: Record<string, number>;
  /** Neto del rango seleccionado (ingresos - gastos), por moneda */
  rangeBalance: Record<string, number>;
  /** Saldo acumulado a hace 30 dias (no respeta from/to) */
  balance30dAgo: Record<string, number>;
  accountBalances: DashboardAccountBalance[];
  monthIncome: Record<string, number>;
  monthExpense: Record<string, number>;
  pendingDebtsReceivable: Record<string, number>;
  pendingDebtsPayable: Record<string, number>;
  activeProjects: number;
  recentTransactions: DashboardTransaction[];
  dailyBalance: DashboardDailyBalance[];
  /** Aprobaciones: lo que espera revision (para quien aprueba) y lo propio */
  pending: ApprovalCounts;
  /** El rango en la moneda de estadisticas (FIFO); null si no esta activa */
  report: DashboardReport | null;
}

/**
 * Resumen del rango en la moneda de estadisticas (centavos), como la NIC 21:
 * ingresos y gastos a la tasa de mercado de su dia, y aparte la diferencia de
 * cambio contra su coste FIFO. `net` = ingresos - gastos + diferencia.
 */
export interface DashboardReport {
  currency: string;
  monthIncome: number;
  monthExpense: number;
  net: number;
  /** Diferencias de cambio del rango (a favor > 0) = fxExchange + fxHolding */
  fxResult: number;
  /** Por cambiar a una tasa distinta del mercado de ese dia */
  fxExchange: number;
  /** Por retener la moneda mientras el mercado se movia */
  fxHolding: number;
  /** Movimientos del rango sin valorar (falta una tasa): no estan en los totales */
  incomplete: number;
  estimates: number;
  /** `unrealized` (a tasa de hoy - a costo) = por cambio + por retener, de lo que aun se tiene */
  patrimony: {
    atCost: number | null;
    atToday: number | null;
    unrealized: number | null;
    unrealizedExchange: number | null;
    unrealizedHolding: number | null;
  };
}

// ─── Aprobaciones ────────────────────────────────────────────────────

export interface ApprovalCounts {
  toReview: number;
  mine: { pending: number; rejected: number };
  unreadNotifications?: number;
}

export type ApprovalKind = 'INCOME' | 'EXPENSE' | 'TRANSFER' | 'EXCHANGE' | 'DEBT_CREATE' | 'DEBT_PAYMENT';

export interface ApprovalLeg {
  accountId: string;
  accountName: string;
  currency: string;
  amount: number;
}

/** La versión consultada acompaña a cada decisión, también dentro de un lote. */
export interface ApprovalRef {
  id: string;
  version: number;
}

export interface BatchApprovalResult {
  results: { id: string; ok: boolean; error?: string }[];
}

/** Una entrada de la bandeja (un par o una deuda cuentan como una) — GET /approvals */
export interface ApprovalItem extends ApprovalRef {
  /** Pendiente voluntario que solo puede aprobar su autor. */
  manualPending?: boolean;
  /** Permite descartar un pendiente si su autor ya no tiene permiso para aprobar. */
  canDismiss?: boolean;
  /** La solicitud usa su propio id y versión. El movimiento original sigue contabilizado. */
  correction?: { transactionId: string; baseVersion: number; stale: boolean; original: CorrectionValues };
  aiAssisted: boolean;
  correctionRequested: boolean;
  /** Permiso calculado para el actor actual. El servidor lo comprueba otra vez al decidir. */
  canApprove: boolean;
  /** Día contable en APP_TZ. */
  calendarDate?: string;
  kind: ApprovalKind;
  status: `${TransactionStatus}`;
  date: string;
  description: string;
  notes: string | null;
  source: string | null;
  author: { id: string; name: string | null };
  submittedAt: string;
  reviewer: { id: string; name: string | null } | null;
  reviewedAt: string | null;
  rejectionReason: string | null;
  /** Lo que envio el autor, si quien aprobo lo corrigio */
  originalSnapshot: Record<string, unknown> | null;
  from: ApprovalLeg;
  to: ApprovalLeg | null;
  category: { id: string; name: string; icon: string | null; color: string | null } | null;
  debt: { id: string; personName: string; description: string; type: `${DebtType}`; currency: string } | null;
}

export type CorrectionValues = Pick<ApprovalItem, 'calendarDate' | 'date' | 'description' | 'notes' | 'from' | 'to' | 'category'>;

// ─── Analitica ───────────────────────────────────────────────────────

/** Rango de fechas de calendario, inclusivo, 'YYYY-MM-DD' */
export interface AnalyticsRange {
  from: string;
  to: string;
}

/**
 * Nodo del ranking por categoria.
 * `amount` es el rollup (propio + descendientes); `ownAmount` solo lo directo.
 * Invariante: amount === ownAmount + suma de children[].amount
 */
export interface CategoryRollupNode {
  /** null = bucket sintetico "Sin categorizar" */
  categoryId: string | null;
  name: string;
  icon: string | null;
  color: string | null;
  amount: number;
  ownAmount: number;
  count: number;
  /** amount / total del tipo, 0..1 */
  share: number;
  previousAmount: number;
  delta: number;
  /** null cuando previousAmount === 0 (no hay porcentaje que calcular) */
  deltaPct: number | null;
  children: CategoryRollupNode[];
}

/** Movimiento individual destacado */
export interface TopTransaction {
  id: string;
  date: string;
  description: string;
  amount: number;
  type: `${TransactionType}`;
  category: { id: string; name: string; color: string | null } | null;
  account: { id: string; name: string; currency: string };
}

export interface AnalyticsTotals {
  income: number;
  expense: number;
  net: number;
  previousIncome: number;
  previousExpense: number;
  previousNet: number;
  expenseDelta: number;
  expenseDeltaPct: number | null;
  incomeDelta: number;
  incomeDeltaPct: number | null;
  transactionCount: number;
  /** Solo en la moneda de estadisticas: diferencias de cambio del rango (ya sumadas en `net`). */
  fx?: AnalyticsFx;
}

/**
 * Diferencia de cambio (a favor > 0) entre lo que costaron los gastos por FIFO
 * y su valor a mercado del dia: por cambiar a otra tasa que el mercado y por
 * retener la moneda mientras se movia.
 */
export interface AnalyticsFx {
  total: number;
  exchange: number;
  holding: number;
  previousTotal: number;
}

export interface AnalyticsDataQuality {
  uncategorizedExpense: number;
  uncategorizedExpenseCount: number;
  /** 0..1 */
  uncategorizedExpenseShare: number;
}

/**
 * GET /analytics/summary
 *
 * Todos los importes estan en `currency` y en centavos. En fase 2, `convertTo`
 * hara de `currency` la moneda DESTINO y se anadiran campos nuevos
 * (converted, sourceCurrencies, rates) sin cambiar ninguno de los actuales.
 */
export interface AnalyticsSummary {
  currency: string;
  range: AnalyticsRange;
  previousRange: AnalyticsRange;
  totals: AnalyticsTotals;
  expenseByCategory: CategoryRollupNode[];
  incomeByCategory: CategoryRollupNode[];
  dataQuality: AnalyticsDataQuality;
  topTransactions: TopTransaction[];
}

/** GET /analytics/top-categories — version ligera para el widget del dashboard */
export interface TopCategoriesWidget {
  currency: string;
  range: AnalyticsRange;
  totalExpense: number;
  items: {
    categoryId: string | null;
    name: string;
    icon: string | null;
    color: string | null;
    amount: number;
    share: number;
    deltaPct: number | null;
  }[];
  uncategorizedShare: number;
}

/** GET /analytics/trend */
export interface AnalyticsTrend {
  currency: string;
  /** month = 'YYYY-MM'; incluye los meses sin movimiento, en cero */
  /** En la moneda de estadisticas, `fx` es la diferencia de cambio del mes (ya sumada en `net`). */
  points: { month: string; income: number; expense: number; net: number; fx?: number }[];
  averages: { income: number; expense: number; net: number };
}

/**
 * GET /analytics/recurring
 *
 * Heuristica: agrupa por descripcion normalizada, no hay campo de comercio.
 * La agrupacion es difusa a proposito — la senal fiable es el delta por categoria.
 */
export interface AnalyticsRecurring {
  currency: string;
  items: {
    key: string;
    sample: string;
    occurrences: number;
    total: number;
    average: number;
    firstDate: string;
    lastDate: string;
    categoryId: string | null;
    categoryName: string | null;
  }[];
}

// ─── Presupuestos ────────────────────────────────────────────────────

export type BudgetStatus = 'OK' | 'WARN' | 'OVER';

/**
 * Un presupuesto es una REGLA con ventana de meses, no una fila por mes.
 * `endMonth: null` = abierto, aplica todos los meses desde `startMonth`.
 */
export interface Budget {
  id: string;
  /** null = presupuesto total de la moneda (todos los gastos) */
  categoryId: string | null;
  category: { id: string; name: string; icon: string | null; color: string | null } | null;
  currency: string;
  amount: number;
  period: string;
  /** 'YYYY-MM' */
  startMonth: string;
  /** 'YYYY-MM' inclusive; null = abierto */
  endMonth: string | null;
  rollover: boolean;
  notes: string | null;
  isActive: boolean;
  orgId: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface BudgetProgressItem {
  budgetId: string;
  categoryId: string | null;
  categoryName: string;
  icon: string | null;
  color: string | null;
  limit: number;
  spent: number;
  /** Puede ser negativo si se paso del tope */
  remaining: number;
  ratio: number;
  status: BudgetStatus;
  /** Extrapolacion lineal a fin de mes; null si el mes ya termino */
  projectedSpend: number | null;
}

/** GET /budgets/progress */
export interface BudgetProgress {
  month: string;
  currency: string;
  items: BudgetProgressItem[];
  totals: { limit: number; spent: number; overCount: number };
}
