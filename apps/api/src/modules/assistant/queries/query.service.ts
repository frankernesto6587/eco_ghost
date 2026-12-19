import { Injectable } from '@nestjs/common';
import { AssistantContext, AssistantInput, Prisma } from '@prisma/client';
import { AnalyticsService } from '../../analytics/analytics.service';
import { ApprovalsService } from '../../approvals/approvals.service';
import { BudgetsService } from '../../budgets/budgets.service';
import { DebtsService } from '../../debts/debts.service';
import { Access, Configuration, json, scope } from '../configuration';
import type { ReadEvidence } from '../operations';
import { Catalog, cleaned, plan, potential, Query } from './intent';
import { activeFilters, lifespan, priorReports, recentReports } from './conversation';
import { reportIndex, sameReport } from './follow-up';
import { alignPeriod, groundRead, mentionsReport, verifyRead } from './semantic-plan';
import { combine, guidedQuestion, verifyGuidance } from './compose';
import { Reading, ReadTool, reportTool } from '../read-catalog';
import { QueryMemory } from './memory';
import { recipe, Recipe, materialize, validateRecipe } from './recipe';
import { Clarify } from './period';
import { Readers, Reports } from './reports';

type Options = { stateless?: boolean; directInput?: string; tools?: ReadTool[]; saveable?: boolean; evidence?: ReadEvidence };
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

  private async persist(a: Access, q: Query, row: AssistantContext | null, composite: boolean, directInput?: string, candidate?: Recipe) {
    const {db} = this.readers;
    const {kind,filters,range,dated} = q;
    const now = new Date();
    const history = priorReports(a,row,now);
    // Sin mensajes, nombres, importes, resultados ni hipótesis. El identificador
    // del actor nunca se toma del JSON que guardamos.
    const payload = json({kind,filters,range,dated,role:a.role,consent:a.preference?.consentScope,
      ...(composite && {composite:true}),
      ...(history.length && kind !== 'purchase' && {history}),
      ...(kind==='purchase' && q.purchaseRef && {purchaseRef:q.purchaseRef}),
      consentAt:a.preference?.consentAt?.getTime(), activatedAt:a.activatedAt?.getTime(),
      ...(candidate && directInput && {recipe: candidate, recipeInput:directInput}),
      ...(directInput && a.chatId === a.telegramId && { directInput })});
    const data = {filters:payload, expiresAt:new Date(+now+lifespan)};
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

  private async prepare(a: Access, text: string, stateless: boolean, tools: ReadTool[] = [], evidence?: ReadEvidence) {
    const fresh = await this.config.recheck(a);
    if (text.length > 700) throw new Clarify('Acorta la consulta a un máximo de 700 caracteres.');
    const original = cleaned(text);
    const aligned = alignPeriod(original,evidence);
    const s = guidedQuestion(aligned, tools, potential(aligned));
    const recognized = potential(s);
    if (!recognized && !evidence) return null;
    const row = stateless ? null : await this.readers.db.assistantContext.findUnique({
      where:{orgId_userId_chatId_threadId:scope(fresh)},
    });
    const now = new Date();
    const recent = recentReports(fresh,row,now);
    const last = recent[reportIndex(s)]?.report;
    const explicit = mentionsReport(original) && !sameReport(original) && !reportIndex(original);
    if ((sameReport(original) || explicit) && activeFilters(fresh,row,now)?.composite) {
      throw new Clarify('El informe tenía varias partes. Indica qué total y qué período quieres retomar.');
    }
    const data = await this.catalog(fresh, !!last?.filters.person || /deb[eo]|deudas?|persona|cobrar|por pagar|prestamo/.test(s));
    let query: Query | null = null;
    let failure: Clarify | undefined;
    if (recognized) {
      try {
        query = plan(s,now,data,fresh.preference?.aliases,last);
        if (query) verifyGuidance(query,tools,aligned,s);
      } catch (e) {
        if (!(e instanceof Clarify)) throw e;
        query = null;
        failure = e;
      }
    }
    // Hasta un segundo plan local, antes de leer importes o guardar contexto.
    // El modelo nunca puede reemplazar una consulta inequívoca por otra.
    let replanned = false;
    if (evidence && (!query || explicit || (!query.dated && evidence.period))) {
      const next = groundRead(original,tools,evidence);
      if (next && (!explicit || next.reference !== undefined)) {
        const prior = next.reference === undefined ? undefined : recent[next.reference]?.report;
        query = plan(next.text,now,data,fresh.preference?.aliases,prior);
        if (query) verifyRead(next,query,prior,now);
        replanned = !!query;
      }
    }
    const period = evidence?.period && cleaned(evidence.period);
    if (period && (/\b(?:quincenas?|trimestres?|semestres?)\b/.test(period) ||
        (!query?.dated && !failure && /\b(?:dias?|semanas?|mes(?:es)?|anos?|20\d\d)\b/.test(period)))) {
      throw new Clarify('¿Qué fechas abarca ese período? Indica el inicio y el fin, por ejemplo del 01/02/2026 al 15/02/2026.');
    }
    if (!query && failure) throw failure;
    if (explicit && !replanned) throw new Clarify('¿Qué informe quieres retomar? Indica el último, el penúltimo o la consulta completa.');
    if (!query) return null;
    if (/\b(mis (?:gastos|ingresos|transferencias|cambios|movimientos)|registrad[oa]s? por mi)\b/.test(s)) {
      if (query.filters.author && query.filters.author !== fresh.userId) throw new Clarify('Indica un solo autor.');
      query.filters.author = fresh.userId;
    }
    return {fresh,query,row,data,now,s,replanned,aligned};
  }

  /** Valida informes programables sin ejecutar informes ni consultar el contexto. */
  async supports(a: Access, text: string): Promise<boolean> {
    try {
      const prepared = await this.prepare(a,text,true);
      if (!prepared || prepared.query.kind.startsWith('sim')) return false;
      new Reports(this.readers,prepared.fresh,prepared.query,prepared.data,prepared.now).validate();
      return true;
    } catch (e) {
      if (e instanceof Clarify) return false;
      throw e;
    }
  }

  private async execute(
    a: Access, queries: Query[], data: Catalog, now: Date, row: AssistantContext | null,
    options: Options, candidate?: Recipe,
  ): Promise<Reading> {
    const primary = queries[0];
    const reports = queries.map(q => new Reports(this.readers,a,q,data,now));
    // Validar el plan completo antes de consumir recursos y reautorizar cada paso.
    for (const report of reports) report.validate();
    const answers: string[] = [];
    for (const report of reports) {
      await this.config.recheck(a);
      answers.push(await report.render());
    }
    await this.config.recheck(a);
    const partial = reports.some(report => report.partial);
    const active = activeFilters(a,row,now);
    const previous = validateRecipe(active?.recipe);
    if (!options.stateless && !primary.kind.startsWith('sim')) {
      await this.persist(a,{...primary,purchaseRef:reports[0].purchaseRef},row,queries.length > 1 || !!primary.compare,options.directInput,
        partial ? undefined : candidate);
      if (!partial && candidate?.signature && previous?.signature === candidate.signature &&
          active && active.recipeInput !== options.directInput) {
        answers.push('Puedes guardar esta consulta con /guardar mensual y repetirla con /consulta mensual.');
      }
    }
    return { text:answers.join('\n\n'), status:partial ? 'PARTIAL' : 'RESOLVED', tool:reportTool(primary) };
  }

  async answer(a: Access, text: string, options: Options = {}): Promise<Reading | null> {
    try {
      const prepared = await this.prepare(a,text,!!options.stateless,options.tools,options.evidence);
      if (!prepared) return null;
      const {fresh,query,row,data,now,s} = prepared;
      const queries = combine(query, prepared.replanned ? [] : options.tools ?? [], s);
      const candidate = options.directInput && options.saveable !== false ? recipe(a,queries,text,now,prepared.aligned) : undefined;
      return await this.execute(fresh,queries,data,now,row,options,candidate);
    } catch (e) {
      if (!(e instanceof Clarify)) throw e;
      await this.config.recheck(a);
      return {text:e.message,status:'CLARIFY'};
    }
  }

  async recall(a: Access, input: AssistantInput, text: string): Promise<(Reading & {reused?:boolean}) | null> {
    try {
      const saved = await new QueryMemory(this.config).resolve(a,input,text);
      if (!saved || 'text' in saved) return saved;
      const fresh = await this.config.recheck(a);
      const now = new Date();
      const queries = materialize(saved.recipe,now);
      const data = await this.catalog(fresh,queries.some(q => !!q.filters.person));
      for (const q of queries) {
        for (const key of ['author','person'] as const) {
          const id = q.filters[key];
          if (id && !data[key].some(item => item.id === id) && !(key === 'author' && id === fresh.userId))
            throw new Clarify('Cambió un filtro guardado. Vuelve a indicar la persona o autor.');
        }
      }
      const row = await this.readers.db.assistantContext.findUnique({where:{orgId_userId_chatId_threadId:scope(fresh)}});
      const answer = await this.execute(fresh,queries,data,now,row,{directInput:input.id});
      return {...answer, text:'Consulta guardada · ' + saved.name + '\n' + answer.text, reused:true};
    } catch (e) {
      if (!(e instanceof Clarify)) throw e;
      await this.config.recheck(a);
      return {text:e.message,status:'CLARIFY'};
    }
  }

  async ask(a: Access, text: string, options?: Options): Promise<string|null> {
    return (await this.answer(a,text,options))?.text ?? null;
  }
}
