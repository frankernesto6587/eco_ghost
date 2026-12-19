import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma, TransactionType } from '@prisma/client';
import * as dayjs from 'dayjs';
import { PrismaService } from '../../prisma/prisma.service';
import { computeAccountBalances } from '../../common/account-balance.util';
import { currentMonth, dayKey, monthKey, resolveMonth } from '../../common/date-range.util';
import { lockLedger } from '../../common/period-lock.util';
import { COUNTED, PENDING_LIVE, countedSql } from '../../common/tx-filters';
import { EngineEvent, RateFn, microsToCents, roundDiv, valuate } from './fifo-engine';
import { rateMicros } from './rates.service';

const MN = 'MN';
const PAIR: TransactionType[] = ['TRANSFER', 'EXCHANGE'];
/** Sube cuando cambian las reglas del motor: entra en la huella y fuerza el recalculo. */
const ENGINE_VERSION = 2;

/** Cuantas unidades (centavos) por 1 de la moneda de estadisticas, con 6 decimales. */
const perUnit = (qty: number, micros: bigint | null) => (micros ? Number(roundDiv(BigInt(qty) * 10_000n * 1_000_000n, micros)) / 1e6 : null);

/** Lo que el motor deja pendiente, guardado en la organizacion. */
interface Issues {
  missingRates: { day: string; currency: string }[];
  openDeficits: Record<string, { qty: number; estMicros: string | null }>;
  mismatch: Record<string, number>;
}

/**
 * Mantiene la valoracion FIFO de cada organizacion al dia.
 *
 * En vez de avisar desde cada sitio que cambia movimientos, se guarda una
 * huella (cuantos movimientos, ultimo cambio, tasas) y quien lee la compara:
 * si cambio algo, se recalcula entero. Con cientos de movimientos cuesta
 * milisegundos, y asi no hay forma de olvidarse de un camino de escritura.
 */
@Injectable()
export class ValuationService {
  private readonly logger = new Logger(ValuationService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** Recalcula si cambio algo. Devuelve la configuracion de la organizacion. */
  async ensureFresh(orgId: string) {
    const org = await this.prisma.organization.findUnique({
      where: { id: orgId },
      select: { reportCurrency: true, valuationEnabled: true, valuationFingerprint: true, closedThrough: true },
    });
    if (!org) throw new NotFoundException('Organization not found');
    if (!org.valuationEnabled) return org;
    const fp = await this.fingerprint(orgId, org.reportCurrency, org.closedThrough);
    if (fp !== org.valuationFingerprint) await this.recompute(orgId, org.reportCurrency, fp);
    return org;
  }

  /** Cambia si cambia un movimiento aprobado, tasa o la moneda de estadisticas (y una vez al dia). */
  private async fingerprint(orgId: string, reportCurrency: string, closedThrough: string | null, db: Prisma.TransactionClient = this.prisma): Promise<string> {
    const [[tx], [rates], [overrides]] = await Promise.all([
      db.$queryRaw<{ n: bigint; m: Date | null }[]>`SELECT count(*) AS n, max("updatedAt") AS m FROM "transactions" t WHERE t."orgId" = ${orgId} AND ${countedSql()}`,
      db.$queryRaw<{ n: bigint; m: Date | null }[]>`SELECT count(*) AS n, max("fetchedAt") AS m FROM "reference_rates"`,
      db.$queryRaw<{ n: bigint; m: Date | null }[]>`SELECT count(*) AS n, max("updatedAt") AS m FROM "rate_overrides" WHERE "orgId" = ${orgId}`,
    ]);
    // El dia de hoy entra porque "hoy" y "ayer" usan la ultima tasa como estimada.
    return [ENGINE_VERSION, reportCurrency, closedThrough ?? '', tx.n, tx.m?.getTime(), rates.n, rates.m?.getTime(), overrides.n, overrides.m?.getTime(), dayKey(new Date())].join('|');
  }

  /** Recalculo completo de una organizacion, con un bloqueo para que no corran dos a la vez. */
  async recompute(orgId: string, _reportCurrency: string, fingerprint?: string) {
    const started = Date.now();
    await this.prisma.$transaction(async (db) => {
      await lockLedger(db, orgId, true);
      const current = await db.organization.findUniqueOrThrow({ where: { id: orgId } });
      await this.recomputeLocked(db, current, !fingerprint);
    }, { timeout: 60_000 });
    this.logger.log(`Valoracion ${orgId} recalculada en ${Date.now() - started} ms`);
  }

  /** La huella y los eventos deben corresponder al mismo corte del libro. */
  private async recomputeLocked(
    db: Prisma.TransactionClient,
    current: { id: string; closedThrough: string | null; reportCurrency: string; valuationFingerprint: string | null },
    force = false,
  ) {
    const { id: orgId, reportCurrency } = current;
    const fp = await this.fingerprint(orgId, reportCurrency, current.closedThrough, db);
    if (!force && current.valuationFingerprint === fp) return;
    const events = await ValuationService.loadEvents(db, orgId);
    const rate = await ValuationService.rateFn(db, orgId);
    const r = valuate(events, rate, reportCurrency, current.closedThrough);

    // Lo que no esta aprobado o se borro deja de tener valor.
    await db.$executeRaw`UPDATE "transactions"
      SET "reportAmount" = NULL, "marketAmount" = NULL, "valuationStatus" = NULL, "fxResult" = NULL, "fxExchange" = NULL, "fxHolding" = NULL
      WHERE "orgId" = ${orgId} AND ("reportAmount" IS NOT NULL OR "marketAmount" IS NOT NULL OR "valuationStatus" IS NOT NULL OR "fxResult" IS NOT NULL)`;
    const rows = [...r.tx.entries()];
    for (let i = 0; i < rows.length; i += 500) {
      const chunk = rows.slice(i, i + 500);
      // SQL a mano para no tocar updatedAt (si no, la huella cambiaria sola).
      await db.$executeRaw`UPDATE "transactions" AS t SET
          "reportAmount" = v.ra, "marketAmount" = v.ma, "valuationStatus" = v.vs::"ValuationStatus",
          "fxResult" = v.fx, "fxExchange" = v.fe, "fxHolding" = v.fh
        FROM (VALUES ${Prisma.join(
          chunk.map(([id, v]) => Prisma.sql`(${id}, ${v.reportAmount}::int, ${v.marketAmount}::int, ${v.status}, ${v.fxResult}::int, ${v.fxExchange}::int, ${v.fxHolding}::int)`),
        )}) AS v(id, ra, ma, vs, fx, fe, fh)
        WHERE t."id" = v.id`;
    }

    await db.fxAllocation.deleteMany({ where: { orgId } });
    await db.fxLot.deleteMany({ where: { orgId } });
    if (r.lots.length) await db.fxLot.createMany({ data: r.lots.map((l) => ({ ...l, orgId })) });
    if (r.allocations.length) await db.fxAllocation.createMany({ data: r.allocations.map((a) => ({ ...a, orgId })) });

    const issues: Issues = {
      missingRates: r.missingRates,
      openDeficits: Object.fromEntries([...r.openDeficits].map(([c, d]) => [c, { qty: d.qty, estMicros: d.estMicros?.toString() ?? null }])),
      mismatch: Object.fromEntries(r.mismatch),
    };
    if (r.mismatch.size) this.logger.error(`Valoracion ${orgId}: la bolsa no cuadra con los saldos ${JSON.stringify(issues.mismatch)}`);
    await db.organization.update({
      where: { id: orgId },
      data: { valuationFingerprint: fp, valuedAt: new Date(), valuationIssues: issues as unknown as Prisma.InputJsonValue },
    });
  }

  /**
   * Entradas del motor para un informe en memoria, dentro de la misma instantánea
   * que los gastos consultados. El FIFO depende también de entradas anteriores y
   * de lotes posteriores que cubren déficits. Nunca truncar el libro para valorarlo.
   */
  static async readSnapshot(db: Prisma.TransactionClient, orgId: string, currency: string, now: Date) {
    const limit = 10_000;
    if (await db.transaction.count({ where: { orgId, ...COUNTED }, take: limit + 1 }) > limit) return null;
    const { closedThrough } = await db.organization.findUniqueOrThrow({ where: { id: orgId }, select: { closedThrough: true } });
    const events = await ValuationService.loadEvents(db, orgId);
    const currencies = new Set([currency]);
    let lastDay = '';
    for (const e of events) {
      currencies.add(e.currency);
      if (e.toCurrency) currencies.add(e.toCurrency);
      if (e.day > lastDay) lastDay = e.day;
    }
    const rate = await ValuationService.rateFn(db, orgId, now, { day: { lte: lastDay }, currency: { in: [...currencies] } });
    return { events, rate, closedThrough };
  }

  /** Movimientos que cuentan, como entradas del motor (un par = una entrada). */
  private static async loadEvents(db: Prisma.TransactionClient, orgId: string): Promise<EngineEvent[]> {
    const txs = await db.transaction.findMany({
      where: { orgId, ...COUNTED },
      select: { id: true, type: true, date: true, createdAt: true, amount: true, linkedTransactionId: true, account: { select: { currency: true } } },
    });
    const byId = new Map(txs.map((t) => [t.id, t]));
    const linked = new Set(txs.map((t) => t.linkedTransactionId).filter((x): x is string => !!x));
    const events: EngineEvent[] = [];
    for (const t of txs) {
      const base = {
        id: t.id,
        day: dayKey(t.date),
        sortKey: [t.date.getTime(), t.createdAt.getTime(), t.id] as [number, number, string],
        currency: t.account.currency,
        amount: t.amount,
      };
      if (!PAIR.includes(t.type)) {
        events.push({ ...base, type: t.type as 'INCOME' | 'EXPENSE' });
        continue;
      }
      if (t.linkedTransactionId) {
        const inc = byId.get(t.linkedTransactionId);
        if (inc) events.push({ ...base, type: t.type as 'TRANSFER' | 'EXCHANGE', incId: inc.id, toCurrency: inc.account.currency, toAmount: inc.amount });
        else events.push({ ...base, type: t.type as 'TRANSFER' | 'EXCHANGE', orphanIncoming: false });
      } else if (!linked.has(t.id)) {
        // Pierna que entra sin pareja (datos viejos): cuenta como entrada.
        events.push({ ...base, type: t.type as 'TRANSFER' | 'EXCHANGE', orphanIncoming: true });
      }
    }
    return events;
  }

  /**
   * Tasa de un dia: la corregida a mano, si no la de elTOQUE. Si falta, solo
   * hoy y ayer usan la ultima conocida (marcada como estimada: elTOQUE publica
   * a las 7:00); para dias anteriores queda "falta tasa" y la tiene que poner un
   * admin. `lenient` (valor a mercado de un gasto): la ultima conocida, sea del dia que sea.
   */
  private static async rateFn(db: Prisma.TransactionClient, orgId: string, now = new Date(),
    where?: { day: { lte: string }; currency: { in: string[] } }): Promise<RateFn> {
    const [reference, overrides] = await Promise.all([
      db.referenceRate.findMany({ where, select: { day: true, currency: true, mnPerUnit: true } }),
      db.rateOverride.findMany({ where: { orgId, ...where }, select: { day: true, currency: true, mnPerUnit: true } }),
    ]);
    const table = new Map<string, bigint>();
    for (const r of reference) table.set(`${r.day}|${r.currency}`, rateMicros(r.mnPerUnit));
    for (const r of overrides) table.set(`${r.day}|${r.currency}`, rateMicros(r.mnPerUnit));
    const daysByCurrency = new Map<string, string[]>();
    for (const k of table.keys()) {
      const [day, c] = k.split('|');
      (daysByCurrency.get(c) ?? daysByCurrency.set(c, []).get(c)!).push(day);
    }
    for (const list of daysByCurrency.values()) list.sort();
    const yesterday = dayjs(dayKey(now)).subtract(1, 'day').format('YYYY-MM-DD');

    return (day, currency, lenient) => {
      if (currency === MN) return { mn: 1_000_000n, estimated: false };
      const exact = table.get(`${day}|${currency}`);
      if (exact !== undefined) return { mn: exact, estimated: false };
      if (day < yesterday && !lenient) return null;
      const days = daysByCurrency.get(currency) ?? [];
      // Un libro con muchos días sin tasa consulta a menudo la última anterior.
      let lo = 0;
      let hi = days.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (days[mid] < day) lo = mid + 1;
        else hi = mid;
      }
      const last = days[lo - 1];
      return last ? { mn: table.get(`${last}|${currency}`)!, estimated: true } : null;
    };
  }

  // ─── Cierre de mes ───────────────────────────────────────────────

  /**
   * Cierra todo hasta `month` ('YYYY-MM', anterior al actual). Exige que en
   * esos meses no quede nada pendiente de aprobar ni sin valorar por falta de
   * tasa: lo que se cierra tiene que estar completo.
   */
  async closeMonth(orgId: string, userId: string, month: string) {
    if (month >= currentMonth()) throw new BadRequestException('Solo se cierran meses ya terminados');
    const end = resolveMonth(month).to;
    return this.prisma.$transaction(async (tx) => {
      await lockLedger(tx, orgId, true);
      const cfg = await tx.organization.findUniqueOrThrow({ where: { id: orgId } });
      if (cfg.closedThrough && month <= cfg.closedThrough) return { closedThrough: cfg.closedThrough };
      const pending = await tx.transaction.count({ where: { orgId, ...PENDING_LIVE, date: { lt: end } } });
      if (pending) throw new ConflictException(`Hay ${pending} movimientos por aprobar hasta ${month}: apruébalos o recházalos antes de cerrar`);
      if (cfg.valuationEnabled) {
        await this.recomputeLocked(tx, cfg);
        const missing = await tx.transaction.count({
          where: { orgId, ...COUNTED, valuationStatus: 'MISSING_RATE', date: { lt: end } },
        });
        if (missing) throw new ConflictException(`Hay ${missing} movimientos sin valorar por falta de tasa hasta ${month}: pon esas tasas antes de cerrar`);
      }
      await tx.organization.update({ where: { id: orgId }, data: { closedThrough: month } });
      await tx.auditLog.create({
        data: { action: 'CLOSE_MONTH', entity: 'Organization', entityId: orgId, metadata: { month, previous: cfg.closedThrough }, userId, orgId },
      });
      return { closedThrough: month };
    }, { timeout: 60_000 });
  }

  async reopenMonth(orgId: string, userId: string, month: string) {
    return this.prisma.$transaction(async (tx) => {
      await lockLedger(tx, orgId, true);
      const org = await tx.organization.findUniqueOrThrow({ where: { id: orgId }, select: { closedThrough: true } });
      if (!org.closedThrough || month > org.closedThrough) return { closedThrough: org.closedThrough };
      const previous = dayjs(`${month}-01`).subtract(1, 'month').format('YYYY-MM');
      const first = await tx.transaction.findFirst({ where: { orgId, ...COUNTED }, orderBy: { date: 'asc' }, select: { date: true } });
      const closedThrough = first && previous < monthKey(first.date) ? null : previous;
      await tx.organization.update({ where: { id: orgId }, data: { closedThrough } });
      await tx.auditLog.create({
        data: { action: 'REOPEN_MONTH', entity: 'Organization', entityId: orgId, metadata: { month, previous: org.closedThrough }, userId, orgId },
      });
      return { closedThrough };
    });
  }

  async closures(orgId: string) {
    const org = await this.prisma.organization.findUniqueOrThrow({ where: { id: orgId }, select: { closedThrough: true } });
    return { closedThrough: org.closedThrough };
  }

  // ─── Lectura ─────────────────────────────────────────────────────

  async status(orgId: string) {
    const cfg = await this.ensureFresh(orgId);
    const org = await this.prisma.organization.findUniqueOrThrow({
      where: { id: orgId },
      select: { reportCurrency: true, valuationEnabled: true, valuedAt: true, valuationIssues: true, closedThrough: true },
    });
    const issues = (org.valuationIssues ?? { missingRates: [], openDeficits: {}, mismatch: {} }) as unknown as Issues;
    const [estimates, missing] = cfg.valuationEnabled
      ? await Promise.all([
          this.prisma.transaction.count({ where: { orgId, ...COUNTED, valuationStatus: 'ESTIMATE' } }),
          this.prisma.transaction.count({ where: { orgId, ...COUNTED, valuationStatus: 'MISSING_RATE' } }),
        ])
      : [0, 0];
    return {
      enabled: org.valuationEnabled,
      reportCurrency: org.reportCurrency,
      closedThrough: org.closedThrough,
      valuedAt: org.valuedAt,
      missingRates: issues.missingRates,
      openDeficits: issues.openDeficits,
      mismatch: issues.mismatch,
      counts: { estimates, missingRate: missing },
    };
  }

  /**
   * Patrimonio en la moneda de estadisticas: lo de esa moneda tal cual, y cada
   * otra moneda a lo que costo (los lotes que quedan, que son los cambios mas
   * nuevos) y a la tasa de hoy. La diferencia es la diferencia de cambio aun no
   * realizada, partida como la de los gastos: por cambio (lo que costaron los
   * lotes contra su mercado del dia en que entraron) y por retener (ese mercado
   * contra el de hoy).
   */
  async patrimony(orgId: string) {
    const cfg = await this.ensureFresh(orgId);
    const R = cfg.reportCurrency;
    const [accounts, balances, lots, org, rate] = await Promise.all([
      this.prisma.account.findMany({ where: { orgId }, select: { id: true, currency: true } }),
      computeAccountBalances(this.prisma, orgId),
      this.prisma.fxLot.findMany({ where: { orgId, remainingQty: { gt: 0 } } }),
      this.prisma.organization.findUniqueOrThrow({ where: { id: orgId }, select: { valuationIssues: true } }),
      ValuationService.rateFn(this.prisma, orgId),
    ]);
    const issues = (org.valuationIssues ?? { openDeficits: {} }) as unknown as Issues;
    const byCurrency = new Map<string, number>();
    for (const a of accounts) byCurrency.set(a.currency, (byCurrency.get(a.currency) ?? 0) + (balances.get(a.id) ?? 0));

    const today = dayKey(new Date());
    const mnR = rate(today, R)?.mn ?? null;
    const rows = [...byCurrency.entries()].filter(([, q]) => q !== 0).map(([currency, qty]) => {
      if (currency === R) return { currency, qty, atCost: qty, atEntry: qty, atToday: qty, todayRate: null as number | null, estimated: false };
      const own = lots.filter((l) => l.currency === currency);
      const deficit = issues.openDeficits?.[currency];
      const deficitUnknown = !!deficit && deficit.estMicros === null;
      // Lo que falta (deficit) resta, valorado a mercado del dia del gasto.
      const total = (k: 'remainingCostMicros' | 'remainingMarketMicros') =>
        deficitUnknown || own.some((l) => l[k] === null)
          ? null
          : microsToCents(own.reduce((s, l) => s + (l[k] ?? 0n), 0n) - BigInt(deficit?.estMicros ?? 0));
      const rc = rate(today, currency);
      const atToday = rc && mnR ? microsToCents(roundDiv(BigInt(qty) * 10_000n * rc.mn, mnR)) : null;
      return {
        currency,
        qty,
        atCost: total('remainingCostMicros'),
        atEntry: total('remainingMarketMicros'),
        atToday,
        todayRate: rc ? Number(rc.mn) / 1e6 : null,
        estimated: !!deficit || own.some((l) => l.estimated) || !!rc?.estimated,
      };
    });
    const sum = (k: 'atCost' | 'atEntry' | 'atToday') => (rows.some((r) => r[k] === null) ? null : rows.reduce((s, r) => s + (r[k] as number), 0));
    const atCost = sum('atCost');
    const atEntry = sum('atEntry');
    const atToday = sum('atToday');
    const unrealized = atCost !== null && atToday !== null ? atToday - atCost : null;
    const unrealizedExchange = atCost !== null && atEntry !== null ? atEntry - atCost : null;
    return {
      reportCurrency: R,
      currencies: rows.map(({ atEntry: _, ...r }) => r),
      totals: {
        atCost,
        atToday,
        unrealized,
        unrealizedExchange,
        unrealizedHolding: unrealized !== null && unrealizedExchange !== null ? unrealized - unrealizedExchange : null,
      },
    };
  }

  /** De que lotes salio el valor de un movimiento (para explicar una cifra). */
  async breakdown(orgId: string, txId: string) {
    await this.ensureFresh(orgId);
    const tx = await this.prisma.transaction.findFirst({
      where: { id: txId, orgId, ...COUNTED },
      select: { id: true, linkedTransactionId: true, reportAmount: true, marketAmount: true, valuationStatus: true, fxResult: true, fxExchange: true, fxHolding: true },
    });
    if (!tx) throw new NotFoundException('Transaction not found');
    // Las asignaciones van a la pierna que sale; si piden la que entra, buscar la otra.
    const head = tx.linkedTransactionId ? tx.id : (await this.prisma.transaction.findFirst({ where: { linkedTransactionId: tx.id, orgId, ...COUNTED }, select: { id: true } }))?.id ?? tx.id;
    const allocations = await this.prisma.fxAllocation.findMany({ where: { orgId, consumerTxId: head } });
    const lots = await this.prisma.fxLot.findMany({ where: { orgId, seq: { in: allocations.map((a) => a.lotSeq).filter((x): x is number => x !== null) } } });
    const sources = await this.prisma.transaction.findMany({
      where: { orgId, ...COUNTED, id: { in: lots.map((l) => l.sourceTxId) } },
      select: { id: true, description: true, date: true },
    });
    return {
      id: tx.id,
      reportAmount: tx.reportAmount,
      marketAmount: tx.marketAmount,
      status: tx.valuationStatus,
      fxResult: tx.fxResult,
      fxExchange: tx.fxExchange,
      fxHolding: tx.fxHolding,
      parts: allocations.map((a) => {
        const lot = lots.find((l) => l.seq === a.lotSeq);
        const src = lot && sources.find((s) => s.id === lot.sourceTxId);
        return {
          kind: a.kind,
          currency: a.currency,
          qty: a.qty,
          cost: a.costMicros === null ? null : microsToCents(a.costMicros),
          market: a.marketMicros === null ? null : microsToCents(a.marketMicros),
          lot: lot
            ? {
                origin: lot.origin,
                day: lot.day,
                description: src?.description ?? null,
                /** Unidades por 1 de la moneda de estadisticas: la del cambio y la del mercado ese dia */
                rate: perUnit(lot.qty, lot.costMicros),
                marketRate: perUnit(lot.qty, lot.marketMicros),
              }
            : null,
        };
      }),
    };
  }
}
