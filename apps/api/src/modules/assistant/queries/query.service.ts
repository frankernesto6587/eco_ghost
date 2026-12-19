import { Injectable } from '@nestjs/common';
import { AssistantContext, Prisma } from '@prisma/client';
import { AnalyticsService } from '../../analytics/analytics.service';
import { ApprovalsService } from '../../approvals/approvals.service';
import { BudgetsService } from '../../budgets/budgets.service';
import { DebtsService } from '../../debts/debts.service';
import { Access, Configuration, json, object, scope } from '../configuration';
import { Catalog, cleaned, context, plan, potential, Query } from './intent';
import { Clarify } from './period';
import { Readers, Reports } from './reports';

const conflict = 'Recibí otra consulta a la vez. Repite la pregunta completa para evitar mezclar filtros.';

@Injectable()
export class QueryService {
  private readonly readers: Readers;
  constructor(
    private readonly config: Configuration,
    analytics: AnalyticsService, budgets: BudgetsService, debts: DebtsService, approvals: ApprovalsService,
  ) {
    this.readers = { db:config.db, analytics, budgets, debts, approvals };
  }

  private async catalog(a: Access, people: boolean): Promise<Catalog> {
    const {db} = this.readers;
    const where = {orgId:a.orgId};
    const select = {id:true,name:true};
    const [account,category,project,tag,members,debts] = await Promise.all([
      db.account.findMany({where,select:{...select,currency:true,isActive:true}}),
      db.category.findMany({where,select:{...select,parentId:true}}),
      db.project.findMany({where,select}),
      db.tag.findMany({where,select}),
      db.orgMember.findMany({where,select:{user:{select}}}),
      people ? this.readers.debts.findAll(a.orgId,{},a) : [],
    ]);
    const persons = new Map<string,string>();
    for (const d of debts) if (d.approvalStatus==='APPROVED' && !persons.has(d.personName)) persons.set(d.personName,d.id);
    return {
      account,category,except:category,project,tag,
      author:members.flatMap(({user})=>user.name?[{id:user.id,name:user.name}]:[]),
      person:[...persons].map(([name,id])=>({name,id})),
    };
  }

  private async persist(a: Access, q: Query, row: AssistantContext | null, directInput?: string) {
    const {db} = this.readers;
    const {kind,filters,range,dated} = q;
    // Sin mensajes, nombres, importes, resultados ni hipótesis. El identificador
    // del actor nunca se toma del JSON que guardamos.
    const payload = json({kind,filters,range,dated,role:a.role,consent:a.preference?.consentScope,
      ...(kind==='purchase' && q.purchaseRef && {purchaseRef:q.purchaseRef}),
      ...(directInput && a.chatId === a.telegramId ? { directInput, consentAt: a.preference?.consentAt?.getTime() } : {})});
    const data = {filters:payload, expiresAt:new Date(Date.now()+15*60_000)};
    if (row) {
      const result = await db.assistantContext.updateMany({
        where:{...scope(a),id:row.id,version:row.version},data:{...data,version:{increment:1}},
      });
      if (!result.count) throw new Clarify(conflict);
    } else {
      try { await db.assistantContext.create({data:{...scope(a),...data}}); }
      catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code==='P2002') throw new Clarify(conflict);
        throw err;
      }
    }
  }

  private async prepare(a: Access, text: string, stateless: boolean) {
    const fresh = await this.config.recheck(a);
    if (text.length > 700) throw new Clarify('Acorta la consulta a un máximo de 700 caracteres.');
    const s = cleaned(text);
    if (!potential(s)) return null;
    const row = stateless ? null : await this.readers.db.assistantContext.findUnique({
      where:{orgId_userId_chatId_threadId:scope(fresh)},
    });
    const now = new Date();
    const last = row && row.expiresAt>now && object(row.filters) && row.filters.role===fresh.role &&
      row.filters.consent===fresh.preference?.consentScope ? context(row.filters) : undefined;
    const data = await this.catalog(fresh, !!last?.filters.person || /deb[eo]|deudas?|persona|cobrar|por pagar|prestamo/.test(s));
    const query = plan(s, now, data, fresh.preference?.aliases, last);
    if (!query) return null;
    if (/\b(mis (?:gastos|ingresos|transferencias|cambios|movimientos)|registrad[oa]s? por mi)\b/.test(s)) {
      if (query.filters.author && query.filters.author !== fresh.userId) throw new Clarify('Indica un solo autor.');
      query.filters.author = fresh.userId;
    }
    return {fresh,query,row,report:new Reports(this.readers,fresh,query,data,now)};
  }

  /** Valida informes programables sin ejecutar informes ni consultar el contexto. */
  async supports(a: Access, text: string): Promise<boolean> {
    try {
      const prepared = await this.prepare(a,text,true);
      if (!prepared || prepared.query.kind.startsWith('sim')) return false;
      prepared.report.validate();
      return true;
    } catch (e) {
      if (e instanceof Clarify) return false;
      throw e;
    }
  }

  async ask(a: Access, text: string, options?: {stateless?:boolean; directInput?:string}): Promise<string|null> {
    try {
      const prepared = await this.prepare(a,text,!!options?.stateless);
      if (!prepared) return null;
      const {fresh,query,row,report} = prepared;
      const result = await report.render();
      await this.config.recheck(fresh);
      if (!options?.stateless && !query.kind.startsWith('sim')) {
        await this.persist(fresh,{...query,purchaseRef:report.purchaseRef},row,options?.directInput);
      }
      return result;
    } catch (e) {
      if (e instanceof Clarify) return e.message;
      throw e;
    }
  }
}
