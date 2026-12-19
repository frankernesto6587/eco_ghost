import { CURRENCY_CODES } from '@ecoghost/shared';
import { Prisma } from '@prisma/client';
import * as dayjs from 'dayjs';
import { computeAccountBalances } from '../../../common/account-balance.util';
import { APP_TZ, dayKey, dayLabels, resolveRange } from '../../../common/date-range.util';
import { canApprove, COUNTED, entryWhere, flowWhere } from '../../../common/tx-filters';
import { PrismaService } from '../../../prisma/prisma.service';
import { AnalyticsService } from '../../analytics/analytics.service';
import { ApprovalsService } from '../../approvals/approvals.service';
import { BudgetsService } from '../../budgets/budgets.service';
import { DebtsService } from '../../debts/debts.service';
import { Access } from '../configuration';
import { kinds, money } from '../operations';
import { Catalog, Kind, Key, Query } from './intent';
import { marketSpend } from './market-spend';
import { Clarify, current, Period } from './period';
import { matchPurchase, purchaseWords } from './purchase-question';
import { purchaseBreakdown } from './purchase-breakdown';

const safe = (s: string) => s.replace(/[\x00-\x1f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, 65);
const period = (r: Period) => r.from === r.to ? r.from : r.from + ' a ' + r.to;
const change = (n: number, p: number) => (n > p ? '+' : '') + money(n - p) +
  (p > 0 ? ' (' + ((n - p) * 100 / p).toFixed(1) + '%)' : ' (sin base positiva para %)');
const add = (m: Map<string, number>, k: string, n: number) => m.set(k, (m.get(k) ?? 0) + n);
const labels: Record<Key, string> = {
  account: 'Cuenta', category: 'Categoría', except: 'Sin', tag: 'Etiqueta',
  project: 'Proyecto', author: 'Autor', person: 'Persona',
};
const limited = (rows: string[], max = 8) => rows.length > max ?
  [...rows.slice(0, max), 'Hay más resultados. Precisa el filtro.'] : rows;
const unsupported = 'Ese filtro o período no se aplica a esta consulta. Quita el filtro o haz una consulta de movimientos.';
const tooMany = 'Hay demasiados resultados. Acota las fechas o especifica una cuenta y moneda.';

export function descendants(cats: Catalog['category'], id: string) {
  const ids = new Set([id]);
  // También admite categorías anidadas o desordenadas. El Set corta ciclos.
  for (const parent of ids) for (const c of cats) if (c.parentId === parent) ids.add(c.id);
  return [...ids];
}

/** Cantidad de origen en centavos × tasa decimal exacta. Un redondeo al centavo de destino. */
export function convert(amount: number, rate: string) {
  const [units, fraction = ''] = rate.split('.');
  const base = 10n ** BigInt(fraction.length);
  const result = (BigInt(amount) * BigInt(units + fraction) + base / 2n) / base;
  if (result <= 0n || result > 2147483647n) throw new Clarify('El importe de destino queda fuera del rango de Eco.');
  return Number(result);
}

export type Readers = {
  db: PrismaService; analytics: AnalyticsService; budgets: BudgetsService;
  debts: DebtsService; approvals: ApprovalsService;
};

const flowKeys: Key[] = ['account','category','except','tag','project','author'];
type Registered = { run: () => Promise<string[]>; filters: Key[]; compare?: boolean; date?: 'now'|'month'|'closing'|'optional' };
/** Instancia exclusivamente local a una pregunta. Nunca comparte filtros entre actores. */
export class Reports {
  partial = false;
  // Solo se conserva una referencia al concepto de una compra inequívoca. Sin texto ni importes.
  purchaseRef?: Query['purchaseRef'];
  constructor(
    private readonly readers: Readers,
    private readonly a: Access,
    private readonly q: Query,
    private readonly data: Catalog,
    private readonly now: Date,
  ) {}
  private get f() { return this.q.filters; }
  private get orgId() { return this.a.orgId; }
  private get db() { return this.readers.db; }
  private get currencies() {
    return this.f.currency ? [this.f.currency] : [...new Set(this.data.account
      .filter(x => !this.f.account || this.f.account === x.id).map(x => x.currency))].sort();
  }
  private accounts(c?: string, active = false) {
    return this.data.account.filter(x => (!this.f.account || this.f.account === x.id) &&
      (!c || x.currency === c) && (!active || x.isActive));
  }
  private get registry(): Record<Kind, Registered> {
    const flows: Registered = {run: () => this.flow(), filters: flowKeys, compare: true};
    const balance: Registered = {run: () => this.balance(), filters: ['account'], date:'closing'};
    const debt: Registered = {run: () => this.debts(), filters: ['person'], date:'now'};
    const fx: Registered = {run: () => this.pairs(), filters: ['account', 'author', 'tag', 'project']};
    const budget: Registered = {run: () => this.budget(), filters: ['category'], date:'month'};
    return {
      spend: flows, income: flows, summary: flows,
      quality: { ...flows, compare: false }, breakdown: { ...flows, compare: false }, saving: { ...flows, compare: false },
      largest: {run: () => this.largest(), filters: flowKeys},
      trend: {run: () => this.trend(), filters: flowKeys},
      recurring: {run: () => this.recurring(), filters: ['account']},
      habits: {run: () => this.habits(), filters: flowKeys, date:'month'},
      negative: balance, accounts: balance, wealth: {run: () => this.wealth(), filters: []},
      opening: {run: () => this.opening(), filters:['account']},
      debts: debt, owed: debt, owing: debt, simPay: debt,
      exchange: fx, transfer: fx, rate: fx,
      queue: {run: () => this.queue(), filters: ['account','category','author'], date:'optional'},
      movements: {run: () => this.movements(), filters: flowKeys},
      purchase: {run: () => this.purchase(), filters: flowKeys},
      simSpend: { ...balance, date:'now' }, simFx: { ...balance, date:'now' },
      budget, simReduce: budget,
    };
  }

  validate() {
    const spec = this.registry[this.q.kind];
    if (this.f.reportCurrency !== undefined && (this.q.kind !== 'spend' || !CURRENCY_CODES.includes(this.f.reportCurrency))) {
      throw new Clarify('Para consolidar gastos, indica una moneda de destino de Eco.');
    }
    for (const key of ['account', 'category', 'except', 'project', 'tag'] as const) {
      if (this.f[key] && !this.data[key].some(x => x.id === this.f[key])) {
        throw new Clarify('Cambió un filtro de la consulta. Repítela con el nombre actual.');
      }
    }
    if (this.q.compare && !spec.compare) throw new Clarify('Puedo comparar gastos, ingresos o flujo neto entre dos períodos.');
    if ((Object.keys(labels) as Key[]).some(k => this.f[k] && !spec.filters.includes(k))) throw new Clarify(unsupported);
    if (spec.date === 'now' && this.q.dated && this.q.range.from !== dayKey(this.now)) throw new Clarify(unsupported);
    if (spec.date === 'month' && !resolveRange(this.q.range.from, this.q.range.to).isFullMonth) {
      throw new Clarify('Indica un mes natural completo.');
    }
    if (this.q.kind === 'trend') {
      const { from, to } = this.q.range;
      const months = dayjs.utc(to).startOf('month').diff(dayjs.utc(from).startOf('month'), 'month') + 1;
      if (to !== current(this.now).to || !from.endsWith('-01') || months < 3 || months > 12) {
        throw new Clarify('Para una tendencia, pide los últimos 3 a 12 meses.');
      }
    }
    if (this.f.account && this.f.currency && !['rate','exchange'].includes(this.q.kind) &&
        !this.accounts(this.f.currency).length) throw new Clarify('La moneda indicada no coincide con la de la cuenta.');
    if (this.f.category && this.f.except && descendants(this.data.category, this.f.except).includes(this.f.category)) {
      throw new Clarify('La exclusión eliminaría toda la categoría elegida. Precisa el filtro.');
    }
  }

  async render() {
    this.validate();
    const {kind, range, dated} = this.q;
    const spec = this.registry[kind];
    const stamp = spec.date === 'now' ? dayKey(this.now) : spec.date === 'closing' ?
      'hasta ' + (dated ? range.to : dayKey(this.now)) : spec.date === 'optional' && !dated ?
      'todas las fechas' : period(range);
    const title = kind === 'queue' ? 'Solicitudes del tema' : kind.startsWith('sim') ?
      'Hipótesis sobre datos aprobados · sin registrar' : 'Datos aprobados';
    const header = [title + ' · ' + stamp];
    const filters: string[] = [];
    for (const k of Object.keys(labels) as Key[]) {
      const v = this.data[k].find(x => x.id === this.f[k]);
      if (v) filters.push(labels[k] + ' ' + safe(v.name));
    }
    if (this.f.currency) filters.push((this.f.reportCurrency ? 'Moneda de origen ' : '') + this.f.currency);
    if (filters.length) header.push(filters.join(' · '));
    const rows = await spec.run();
    const lines = [...header, ...(rows.length ? rows : ['Sin resultados con estos filtros.'])];
    let result = '';
    for (const line of lines) {
      if (result.length + line.length > 3450) {
        this.partial = true;
        return result + '\nHay más resultados. Acota la consulta.';
      }
      result += (result ? '\n' : '') + line;
    }
    return result;
  }

  private base(r: Period): Prisma.TransactionWhereInput {
    const { from, to } = resolveRange(r.from, r.to);
    const f = this.f;
    const all = (id: string) => descendants(this.data.category, id);
    return {
      orgId: this.orgId, date: {gte: from, lt: to},
      ...(f.author && {createdBy: f.author}), ...(f.project && {projectId: f.project}),
      ...(f.tag && {tags:{some:{tagId:f.tag}}}),
      ...(f.category && {categoryId:{in:all(f.category)}}),
      ...(f.except && {OR:[{categoryId:null}, {categoryId:{notIn:all(f.except)}}]}),
    };
  }

  private async purchase() {
    const {purchaseRef:ref, range} = this.q;
    let subject = this.q.subject;
    if (ref) {
      const original = await this.db.transaction.findFirst({
        where: flowWhere({orgId:this.orgId, type:'EXPENSE', id:ref.id, version:ref.version}),
        select: {description:true},
      });
      if (!original) throw new Clarify('Cambió la compra anterior. Vuelve a indicar el producto y la fecha.');
      subject = purchaseWords(original.description).slice(ref.offset,ref.offset + ref.length);
    }
    if (!subject) throw new Clarify('Indica el producto que quieres buscar.');
    const rows = await this.db.transaction.findMany({
      where: flowWhere({...this.base(range), type:'EXPENSE', accountId:{in:this.accounts(this.f.currency).map(x=>x.id)}}),
      select: {id:true, version:true, description:true, date:true, amount:true, account:{select:{currency:true}}},
      orderBy:[{date:'desc'},{id:'asc'}], take:2001,
    });
    if (rows.length > 2000) throw new Clarify(tooMany);
    const hits = rows.flatMap(tx => {
      const match = matchPurchase(tx.description, subject);
      return match ? [{tx,match}] : [];
    });
    if (!hits.length) return ['No encontré gastos aprobados con «' + safe(subject) + '» en la descripción. Prueba otra fecha o concepto.'];
    const describe = ({tx}:typeof hits[number]) =>
      dayKey(tx.date) + ' · ' + safe(tx.description) + ' · ' + money(tx.amount) + ' ' + safe(tx.account.currency);
    if (hits.length > 1) return [
      'Encontré varias compras. Estos son los totales de cada gasto.',
      ...limited(hits.map(describe),5), 'Repite el producto con la fecha o la cuenta para distinguirlas.',
    ];
    const [{tx,match}] = hits;
    const original = await this.db.transaction.findFirst({
      where:flowWhere({orgId:this.orgId, type:'EXPENSE', id:tx.id, version:tx.version, amount:tx.amount}),
      select:{notes:true},
    });
    if (!original) throw new Clarify('La compra cambió durante la consulta. Repite la pregunta.');
    this.purchaseRef = {id:tx.id, version:tx.version, offset:match.offset, length:match.name.length};
    const detail = purchaseBreakdown(tx.description, original.notes, tx.amount, match.name);
    const currency = ' ' + safe(tx.account.currency);
    if (!detail) return [
      describe(hits[0]),
      'Es el total del gasto. Sin desglose verificable, no puedo asegurar el precio por unidad.',
    ];
    return [
      (detail.average ? 'Promedio por unidad según la cantidad registrada' : 'Precio por unidad deducido de la nota') +
        ' · ' + money(detail.unit) + currency,
      '«' + safe(match.name) + '» · ' + detail.quantity + ' × ' + money(detail.unit) + ' = ' + money(detail.subtotal) + currency,
      'Total de la compra · ' + money(tx.amount) + currency,
      dayKey(tx.date) + ' · ' + safe(tx.description),
    ];
  }
  private async totals(currency: string, r: Period) {
    const rows = await this.db.transaction.groupBy({
      by: ['type', 'categoryId'],
      where: flowWhere({...this.base(r), accountId:{in:this.accounts(currency).map(x => x.id)}}),
      _sum: {amount:true}, _count:{_all:true},
    });
    const sum = (type: 'EXPENSE'|'INCOME') => rows.filter(x => x.type===type).reduce((n,x) => n+(x._sum.amount ?? 0),0);
    return {income: sum('INCOME'), spend: sum('EXPENSE'), rows};
  }

  private async flow() {
    const { kind, range, compare } = this.q;
    const target = this.f.reportCurrency;
    if (kind === 'spend' && target) {
      const filter = (r: Period): Prisma.TransactionWhereInput => ({
        ...this.base(r),
        ...(this.f.account && { accountId: this.f.account }),
        account: { orgId: this.orgId, ...(this.f.currency && { currency: this.f.currency }) },
      });
      const { current, previous } = await marketSpend(this.db, this.orgId, target, this.now,
        filter(range), compare && filter(compare));
      this.partial = current.total === null || previous?.total === null;
      const scope = !this.f.author ? 'Organización' : this.f.author === this.a.userId ? 'Registrados por ti' : 'Autor seleccionado';
      const rows = [scope + ' · valor de mercado de cada gasto en ' + target, ...current.lines];
      if (previous && compare) {
        rows.push('Comparación · ' + period(compare), ...previous.lines);
        if (current.total !== null && previous.total !== null) {
          rows.push('Variación en ' + target + ' · ' + change(current.total, previous.total));
        }
      }
      return rows;
    }
    const income = this.f.side === 'INCOME';
    const rows: string[] = [];
    if (compare) rows.push('Comparado con ' + period(compare) + ' · variación del período consultado');
    if (kind === 'saving') rows.push('Sugerencia · revisa primero las categorías de mayor gasto. Ahorro hipotético al reducir cada una un 10%.');
    for (const c of this.currencies) {
      const group = this.f.group;
      if (kind === 'breakdown' && group) {
        const field = ({account:'accountId', project:'projectId', author:'createdBy'} as const)[group];
        const groups = await this.db.transaction.groupBy({
          by:[field], where:flowWhere({...this.base(range),type:income?'INCOME':'EXPENSE',
            accountId:{in:this.accounts(c).map(a=>a.id)}}),
          _sum:{amount:true}, orderBy:{_sum:{amount:'desc'}},take:9,
        });
        rows.push(c + ' · ' + (income ? 'Ingresos' : 'Gastos') + ' por ' + labels[group].toLowerCase());
        if (!groups.length) rows.push('Sin movimientos.');
        rows.push(...limited(groups.map(x => {
          const entity = this.data[group].find(o=>o.id===x[field]);
          const name = entity ? safe(entity.name) : group==='project' ? 'Sin proyecto' : 'Sin nombre disponible';
          return '• ' + name + ' · ' + money(x._sum.amount??0);
        })));
        continue;
      }
      const cur = await this.totals(c, range);
      const prev = compare && await this.totals(c, compare);
      const relevant = cur.rows.filter(x => x.type === (income ? 'INCOME' : 'EXPENSE'));
      if (kind === 'quality') {
        const missing = relevant.filter(x => x.categoryId===null);
        rows.push(c + ' · Sin categoría en ' + (income ? 'ingresos' : 'gastos') + ' ' +
          missing.reduce((n,x) => n+x._count._all,0) + ' de ' + relevant.reduce((n,x) => n+x._count._all,0) +
          ' · importe ' + money(missing.reduce((n,x) => n+(x._sum.amount ?? 0),0)));
      } else if (kind === 'breakdown' || kind === 'saving') {
        rows.push(c + ' · ' + (income ? 'Ingresos' : 'Gastos') + ' por categoría directa');
        const items = relevant.sort((x,y) => (y._sum.amount ?? 0)-(x._sum.amount ?? 0));
        if (!items.length) rows.push('Sin movimientos.');
        rows.push(...limited(items.map(x => {
          const amount = x._sum.amount ?? 0;
          const name = this.data.category.find(o => o.id===x.categoryId)?.name ?? 'Sin categoría';
          return '• ' + safe(name) + ' · ' + money(amount) + (kind==='saving' ? ' → ahorro ' + money(Math.round(amount / 10)) : '');
        })));
      } else {
        const show = (title: string, n: number, p?: number) => rows.push(c + ' · ' + title + ' ' + money(n) +
          (p !== undefined ? ' frente a ' + money(p) + ' · ' + change(n,p) : ''));
        if (kind !== 'spend') show('Ingresos', cur.income, prev?.income);
        if (kind !== 'income') show('Gastos', cur.spend, prev?.spend);
        if (kind === 'summary') show('Flujo neto', cur.income - cur.spend, prev && prev.income - prev.spend);
      }
    }
    return rows;
  }

  private async largest() {
    const rows: string[] = [];
    const income = this.f.side==='INCOME';
    for (const c of this.currencies) {
      const tx = await this.db.transaction.findFirst({
        where: flowWhere({...this.base(this.q.range), type:income?'INCOME':'EXPENSE',
          accountId:{in:this.accounts(c).map(x=>x.id)}}),
        select:{amount:true,date:true,description:true}, orderBy:[{amount:'desc'},{date:'desc'},{id:'asc'}],
      });
      if (tx) rows.push((income?'Mayor ingreso ':'Mayor gasto ') + money(tx.amount) + ' ' + c +
        ' · ' + safe(tx.description) + ' · ' + dayKey(tx.date));
    }
    return rows;
  }

  private async movements() {
    const f = this.f;
    const rows = await this.db.transaction.findMany({
      where:entryWhere({...this.base(this.q.range), ...COUNTED, ...(f.side && {type:f.side}),
        accountId:{in:this.accounts(f.currency).map(x=>x.id)}}),
      orderBy:[{date:'desc'},{id:'asc'}], take:9,
      select:{date:true,type:true,description:true,accountId:true,amount:true, linkedTransactionId:true},
    });
    return limited(rows.map(x => dayKey(x.date) + ' · ' + safe(x.description) + ' · ' +
      kinds[x.type] + (['TRANSFER','EXCHANGE'].includes(x.type) ? (x.linkedTransactionId ? ' sale' : ' entra') : '') +
      ' ' + money(x.amount) + ' ' + this.data.account.find(o => o.id===x.accountId)?.currency));
  }

  private async recurring() {
    const rows: string[] = ['Estimación por descripción similar y al menos 3 apariciones.'];
    for (const currency of this.currencies) {
      const r = await this.readers.analytics.getRecurring(this.orgId, {currency, ...this.q.range,
        accountId:this.f.account?[this.f.account]:undefined, minCount:3, basis:'NATIVE'});
      if (!r.items.length) rows.push(currency + ' · Sin coincidencias.');
      rows.push(...limited(r.items.map(x => safe(x.sample) + ' ×' + x.occurrences + ' · ' + money(x.total) + ' ' + currency),5));
    }
    return rows;
  }

  private async trend() {
    const r = this.q.range;
    const count = dayjs.utc(r.to).startOf('month').diff(dayjs.utc(r.from).startOf('month'), 'month') + 1;
    const rows: string[] = ['Tendencia mensual · el mes actual puede estar incompleto.'];
    const key = this.f.side==='INCOME'?'income':'expense';
    for (const currency of this.currencies) {
      const points: Array<{month:string; income:number; expense:number}> = [];
      if (this.f.author || this.f.category || this.f.except || this.f.project || this.f.tag) {
        // getTrend no admite estas dimensiones. Se conserva la misma definición de flujo.
        for (let i=0;i<count;i++) {
          const d=dayjs.utc(r.from).add(i,'month');
          const totals=await this.totals(currency,{from:d.format('YYYY-MM-DD'),to:d.endOf('month').format('YYYY-MM-DD')});
          points.push({month:d.format('YYYY-MM'),income:totals.income,expense:totals.spend});
        }
      } else {
        const t = await this.readers.analytics.getTrend(this.orgId, {currency,months:count,basis:'NATIVE',
          accountId:this.f.account?[this.f.account]:undefined});
        points.push(...t.points);
      }
      const max = Math.max(1,...points.map(x=>x[key]));
      rows.push(currency + (key==='income'?' · Ingresos':' · Gastos'));
      rows.push(...points.map(x=>x.month+' '+'▮'.repeat(Math.round(10*x[key]/max))+' '+money(x[key])));
    }
    return rows;
  }

  private async habits() {
    if (this.q.range.from!==current(this.now).from) throw new Clarify('Pide una proyección para el mes en curso.');
    const d = dayjs.utc(dayKey(this.now));
    const rows = ['Proyección de gastos según la media de los 3 meses completos anteriores, incluidos los meses sin gastos. No es saldo disponible.'];
    for (const c of this.currencies) {
      const hist = await this.totals(c, {from:d.date(1).subtract(3,'month').format('YYYY-MM-DD'),
        to:d.date(1).subtract(1,'day').format('YYYY-MM-DD')});
      const spent = (await this.totals(c,{from:this.q.range.from,to:dayKey(this.now)})).spend;
      if (!hist.spend) { rows.push(c + ' · Sin historial de gasto.'); continue; }
      const mean = Math.round(hist.spend / 3);
      rows.push(c + ' · Media ' + money(mean) + ' · gastado ' + money(spent) +
        ' · margen frente a la media ' + money(mean-spent) + ' · cierre al ritmo actual ' +
        money(Math.round(spent * d.daysInMonth() / d.date())));
    }
    return rows;
  }

  private async budget() {
    const month = this.q.range.from.slice(0,7);
    const rows: string[] = [];
    const percent = this.q.percent;
    if (percent) rows.push('Escenario retrospectivo · reducir en ' + percent + '% el gasto aprobado de ese mes. Los límites se mantienen.');
    for (const currency of this.currencies) {
      const p = await this.readers.budgets.getProgress(this.orgId,{currency,month,basis:'NATIVE'});
      const category = this.f.category;
      const items = p.items.filter(x => !category || !x.categoryId ||
        descendants(this.data.category, x.categoryId).includes(category) ||
        descendants(this.data.category, category).includes(x.categoryId));
      const targeted = percent && category ? (await this.totals(currency,this.q.range)).spend : 0;
      const saving = (n: number) => Math.round(n * Math.round(percent! * 100) / 10000);
      if (!items.length) {
        rows.push(currency + ' · Sin presupuesto aplicable.' +
          (percent ? ' Ahorro hipotético ' + money(saving(category ? targeted : (await this.totals(currency,this.q.range)).spend)) : ''));
      }
      rows.push(...limited(items.map(x => {
        const line = safe(x.categoryName) + ' · ' + money(x.spent) + ' de ' + money(x.limit) + ' ' + currency;
        if (percent) {
          const reduction = saving(category && (!x.categoryId || descendants(this.data.category,x.categoryId).includes(category))
            ? targeted : x.spent);
          return line + ' · ahorro ' + money(reduction) + ' · nuevo margen ' + money(x.remaining + reduction);
        }
        return line + ' · margen ' + money(x.remaining) + (x.projectedSpend === null ? '' :
          ' · cierre estimado al ritmo actual ' + money(x.projectedSpend));
      })));
    }
    return rows;
  }

  private async balances(on: string, historical = false) {
    const accounts = this.accounts(undefined, !historical);
    const amounts = await computeAccountBalances(this.db, this.orgId, {
      accountIds: accounts.map(x=>x.id), extraWhere:{date:{lt:resolveRange(on,on).to}},
    });
    const sums = new Map<string,number>();
    const details = accounts.map(x => {
      const amount = amounts.get(x.id) ?? 0;
      add(sums,x.currency,amount);
      return {...x,amount};
    });
    return {sums,details};
  }

  private async opening() {
    const accounts = this.accounts(this.f.currency,true);
    if (!accounts.length) return ['Sin cuentas activas para estos filtros.'];
    const accountIds = accounts.map(x=>x.id);
    const range=resolveRange(this.q.range.from,this.q.range.to);
    const days=dayLabels(range.from,range.days).reverse();
    const table=days.length>1 || this.f.dailyExpenses;
    // Todos los cortes y los gastos comparten instantánea. Para las filas
    // históricas sin reviewedAt solo disponemos del instante de registro.
    const {openings,expenses} = await this.db.$transaction(async tx => {
      const openings=new Map<string,Map<string,number>>();
      for (const day of days) {
        const cutoff=resolveRange(day,day).from;
        openings.set(day,await computeAccountBalances(tx,this.orgId,{
          accountIds,extraWhere:{date:{lt:cutoff},createdAt:{lt:cutoff},OR:[{reviewedAt:null},{reviewedAt:{lt:cutoff}}]},
        }));
      }
      const expenses=table ? await tx.transaction.findMany({
        where:flowWhere({orgId:this.orgId,type:'EXPENSE',accountId:{in:accountIds},createdAt:{gte:range.from,lt:range.to}}),
        select:{accountId:true,amount:true,createdAt:true,reviewedAt:true},take:10001,
      }) : [];
      if (expenses.length>10000) throw new Clarify(tooMany);
      return {openings,expenses};
    },{isolationLevel:Prisma.TransactionIsolationLevel.RepeatableRead});
    const rows = ['Saldo de apertura estimado a las 00:00 ('+APP_TZ+') · cuentas activas.',
      'Excluí lo registrado o aprobado desde el corte, incluso con fecha retroactiva.',
      'No reconstruye ediciones ni borrados históricos y no verifica el efectivo físico.'];
    const show = (ids:string[],day=days[0]) => money(ids.reduce((n,id)=>n+(openings.get(day)?.get(id)??0),0));
    if (table) {
      const currency=new Map(accounts.map(x=>[x.id,x.currency]));
      const spent=new Map<string,number>();
      const approved=new Map<string,number>();
      for (const e of expenses) {
        const day=dayKey(e.createdAt);
        const c=currency.get(e.accountId)!;
        add(spent,c+day,e.amount);
        const reviewed=e.reviewedAt && dayKey(e.reviewedAt);
        if (reviewed && day!==reviewed) add(approved,day+' · '+c+' · aprobación '+reviewed,e.amount);
      }
      rows.push('Gastos aprobados por día de registro, sin ajustes ni deudas. Se muestran aparte de la apertura.');
      for (const c of [...new Set(currency.values())].sort()) {
        const ids=accounts.filter(a=>a.currency===c).map(a=>a.id);
        rows.push(c+' · Fecha | Amanecer | Gastos');
        for (const day of days) rows.push(day+' | '+show(ids,day)+' | '+money(spent.get(c+day)??0));
      }
      if (approved.size) {
        rows.push('Incluidos en gastos, con aprobación en otra fecha');
        for (const [label,amount] of [...approved].sort()) rows.push(label+' · '+money(amount));
      }
      if (rows.join('\n').length>3100) throw new Clarify('Hay muchas fechas de aprobación distintas. Elige menos días o una sola cuenta.');
      return rows;
    }
    const details: string[]=[];
    for (const c of new Set(accounts.map(x=>x.currency))) {
      const group=accounts.filter(x=>x.currency===c);
      rows.push(c+' · total '+show(group.map(x=>x.id)));
      for (const x of group) details.push('• '+safe(x.name)+' · '+c+' '+show([x.id]));
    }
    return [...rows,...limited(details,20)];
  }

  private async balance() {
    const {kind,amount,target,rate} = this.q;
    const {sums,details} = await this.balances(this.q.dated?this.q.range.to:dayKey(this.now));
    const c = this.f.currency;
    if (kind==='simSpend' || kind==='simFx') {
      if (!c || !amount || !sums.has(c)) throw new Clarify('Indica una cuenta activa en la moneda del gasto o cambio.');
      const initial = sums.get(c)!;
      const rows = [this.f.account?'Saldo de la cuenta activa':'Saldo conjunto de cuentas activas, sin elegir una cuenta.',
        c + ' · ' + money(initial) + ' − ' + money(amount) + ' → ' + money(initial-amount)];
      if (target && rate) {
        if (this.f.account || !sums.has(target)) throw new Clarify('Simula el cambio sin filtro de cuenta y entre monedas con cuentas activas.');
        const received = convert(amount, rate);
        const before = sums.get(target)!;
        rows.push('Tasa indicada ' + rate + ' ' + target + ' por ' + c + ', sin comisiones.',
          target + ' · ' + money(before) + ' + ' + money(received) + ' → ' + money(before+received));
      }
      return rows;
    }
    const rows = details.filter(x => (!c || x.currency===c) && (kind!=='negative' || x.amount<0))
      .map(x => safe(x.name) + ' · ' + money(x.amount) + ' ' + x.currency);
    const totals = [...sums].filter(([code])=>!c||code===c).map(([code,n])=>money(n)+' '+code);
    if (!rows.length) return [kind==='negative'?'Sin cuentas activas con saldo negativo.':'Sin cuentas activas para estos filtros.'];
    return [kind==='negative'?'Cuentas activas en negativo':'Saldo de cuentas activas · '+totals.join(' · '), ...limited(rows)];
  }

  private async debts() {
    const {kind}=this.q;
    const list = await this.readers.debts.findAll(this.orgId,{},this.a);
    const due = list.filter(d => d.approvalStatus==='APPROVED' && d.totalAmount>d.paidAmount &&
      (!this.f.currency || this.f.currency===d.currency) &&
      (!this.f.person || this.data.person.find(x=>x.id===this.f.person)?.name===d.personName) &&
      (kind==='debts' || (kind==='owed'?d.type==='RECEIVABLE':d.type==='PAYABLE')));
    const details = new Map<string,number>();
    const totals = new Map<string,number>();
    if (kind==='simPay') {
      for (const d of due) add(totals,d.currency,d.totalAmount-d.paidAmount);
      if (!due.length) return ['No hay deudas aprobadas por pagar con estos filtros.'];
      const {sums}=await this.balances(dayKey(this.now));
      return ['Pago total con saldos de cuentas activas. Sin contar cobros futuros ni pagos sin aprobar.',
        ...[...totals].map(([c,n])=>c+' · '+money(sums.get(c)??0)+' − '+money(n)+' → '+money((sums.get(c)??0)-n))];
    }
    for (const d of due) {
      const type = d.type==='PAYABLE'?'Por pagar':'Por cobrar';
      add(totals,type+' '+d.currency,d.totalAmount-d.paidAmount);
      add(details,type+' · '+safe(d.personName)+' · '+d.currency,d.totalAmount-d.paidAmount);
    }
    return [...[...totals].map(([k,v])=>k+' '+money(v)),...limited([...details].map(([k,v])=>'• '+k+' '+money(v)))];
  }

  private async wealth() {
    const {from,to}=this.q.range;
    const before = dayjs.utc(from).subtract(1,'day').format('YYYY-MM-DD');
    const dates = [before, to > dayKey(this.now) ? dayKey(this.now) : to];
    if (dates[1] <= before) throw new Clarify('Consulta el patrimonio en un período ya iniciado.');
    const rows = ['Patrimonio financiero estimado por moneda · todas las cuentas, más derechos de cobro, menos obligaciones. Sin conversión ni bienes externos.'];
    for (const date of dates) {
      const {sums} = await this.balances(date,true);
      // El préstamo inicial y sus pagos tienen signos opuestos. Cancelar el flujo
      // de la deuda en cada corte recupera su valor neto en esa fecha.
      const debtFlows = await this.db.transaction.groupBy({
        by:['accountId','type'],
        where:{...COUNTED,orgId:this.orgId,debtId:{not:null},debt:{orgId:this.orgId,approvalStatus:'APPROVED'},
          type:{in:['EXPENSE','INCOME']},date:{lt:resolveRange(date,date).to}},
        _sum:{amount:true},
      });
      for (const x of debtFlows) {
        const code=this.data.account.find(a=>a.id===x.accountId)?.currency;
        if (code) add(sums,code,(x.type==='EXPENSE'?1:-1)*(x._sum.amount??0));
      }
      rows.push(date+' · '+this.currencies.map(c=>money(sums.get(c)??0)+' '+c).join(' · '));
    }
    return rows;
  }

  private async pairs() {
    const transfer=this.q.kind==='transfer';
    const type=transfer?'TRANSFER':'EXCHANGE';
    const filter=this.f;
    const leg = {orgId:this.orgId, type, ...COUNTED} satisfies Prisma.TransactionWhereInput;
    const pairs = await this.db.transaction.findMany({
      where:{...this.base(this.q.range),...leg,linkedTransaction:{is:leg},
        ...(filter.account && {AND:[{OR:[{accountId:filter.account},{linkedTransaction:{accountId:filter.account}}]}]})},
      select:{accountId:true,amount:true,linkedTransaction:{select:{accountId:true,amount:true}}},take:2001,
    });
    if (pairs.length>2000) throw new Clarify(tooMany);
    const totals = new Map<string,{n:number;out:number;income:number;origin:string;destination:string}>();
    const codes = new Map(this.data.account.map(a=>[a.id,a.currency]));
    for (const pair of pairs) {
      const other=pair.linkedTransaction;
      if (!other) continue;
      const origin=codes.get(pair.accountId), destination=codes.get(other.accountId);
      if (!origin || !destination || (filter.currency && (this.q.kind==='rate'?destination!==filter.currency:
          (origin!==filter.currency && destination!==filter.currency)))) continue;
      const key=origin+' → '+destination;
      const row=totals.get(key)??{n:0,out:0,income:0,origin,destination};
      row.out+=pair.amount; row.income+=other.amount; row.n++;
      totals.set(key,row);
    }
    return [...totals.values()].map(x=>x.n+(transfer?' transferencias · ':' cambios · ')+money(x.out)+' '+x.origin+
      (transfer?'':' → '+money(x.income)+' '+x.destination+(x.income>0?
        ' · tasa media ponderada '+(x.out/x.income).toFixed(4)+' '+x.origin+' por '+x.destination:'')));
  }

  private async queue() {
    const {orgId,chatId,threadId,userId}=this.a;
    const mine = this.f.mine || !canApprove(this.a.role);
    const route={orgId,chatId,threadId,...(mine && {userId})};
    const drafts=await this.db.assistantDraft.findMany({
      where:{input:route,batch:route,entryId:{not:null}},select:{entryId:true},
    });
    const status=this.f.state??'PENDING';
    const rows=[(mine?'Propias':'Visibles')+' · '+(status==='PENDING'?'pendientes':'rechazadas')+' · sin efecto en saldos'];
    if (!drafts.length) return [...rows,'No hay solicitudes.'];
    const list=await this.readers.approvals.list(orgId,this.a,{scope:mine?'mine':'review',status:[status]},drafts.map(x=>x.entryId!));
    const ids=this.f.category && descendants(this.data.category,this.f.category);
    const items=list.data.filter(x=>{
      const date=x.calendarDate??dayKey(new Date(x.date));
      return (!this.q.dated || date>=this.q.range.from && date<=this.q.range.to) &&
        (!this.f.side || this.f.side===x.kind) && (!this.f.author || this.f.author===x.author.id) &&
        (!ids || x.category && ids.includes(x.category.id)) &&
        [x.from,x.to].some(leg=>leg && (!this.f.currency||leg.currency===this.f.currency) && (!this.f.account||leg.accountId===this.f.account));
    });
    if (!items.length) rows.push('Sin coincidencias en esta página.');
    rows.push(...limited(items.map(x=>safe(x.description)+' · '+money(x.from.amount)+' '+x.from.currency+
      (x.to?' → '+money(x.to.amount)+' '+x.to.currency:'')+(x.canApprove?' · puedes revisar':'') )));
    if (list.nextCursor) rows.push('Mostradas coincidencias entre las primeras 200 solicitudes. Abre Aprobaciones para consultar el resto.');
    return rows;
  }
}
