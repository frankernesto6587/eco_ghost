import { ForbiddenException } from '@nestjs/common';
import { randomInt, randomUUID } from 'node:crypto';
import { APP_TZ, dayKey, parseEntryDate, resolveRange } from '../../../common/date-range.util';
import { PrismaService } from '../../../prisma/prisma.service';
import { AnalyticsService } from '../../analytics/analytics.service';
import { ApprovalsService } from '../../approvals/approvals.service';
import { AuditService } from '../../audit/audit.service';
import { BudgetsService } from '../../budgets/budgets.service';
import { DebtsService } from '../../debts/debts.service';
import { unseal } from '../../telegram/telegram-crypto';
import { TelegramNotificationsService } from '../../telegram/telegram-notifications.service';
import { TransactionsService } from '../../transactions/transactions.service';
import { ValuationService } from '../../valuation/valuation.service';
import { Access, Configuration, defaults, scope } from '../configuration';
import { current, previous } from './period';
import { QueryService } from './query.service';
import { analyticHint } from './conversation';

const url = process.env.ECO_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
suite('Consultas privadas con PostgreSQL',()=>{
  jest.setTimeout(30000);
  const env=process.env;
  const telegramId=BigInt(randomInt(1_000_000,1_000_000_000));
  const chatId=-telegramId;
  const threadId=36;
  let db:PrismaService;
  let service:QueryService;
  let config:Configuration;
  let a:Access;
  let orgId:string,userId:string;
  let writes:jest.SpyInstance;
  // El reloj de PostgreSQL sigue avanzando aunque congelemos Date en Jest.
  // Fijamos también las fechas de alta y de registro que intervienen en los cortes.
  const reference=new Date('2026-12-19T17:00:00Z');
  const now=current(reference), last=previous(now);
  const run=(text:string)=>service.ask(a,text);
  beforeAll(async()=>{
    if (!url || !['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname) ||
      !/(?:test|prueba)/.test(new URL(url).pathname)) throw new Error('Base de prueba local obligatoria');
    jest.useFakeTimers({now:reference,doNotFake:[
      'nextTick','queueMicrotask','setTimeout','clearTimeout','setInterval','clearInterval',
      'setImmediate','clearImmediate','hrtime','performance',
    ]});
    process.env={...env,TELEGRAM_DATA_KEY:randomUUID(),TELEGRAM_BOT_TOKEN:'test',ASSISTANT_ENABLED:'true',ASSISTANT_MODELS:'[]'};
    db=new PrismaService({datasourceUrl:url});
    await db.$connect();
    config=new Configuration(db);
    const v=new ValuationService(db);
    writes=jest.spyOn(v,'ensureFresh');
    const audit=new AuditService(db);
    const bot={notify:jest.fn(),notifyPending:jest.fn()} as unknown as TelegramNotificationsService;
    const tx=new TransactionsService(db,bot,audit,v);
    service=new QueryService(config,new AnalyticsService(db,v),new BudgetsService(db,audit,v),
      new DebtsService(db,bot),new ApprovalsService(db,tx,bot));
    userId=(await db.user.create({data:{name:'Ana',email:randomUUID()+'@example.invalid',telegramId}})).id;
    orgId=(await db.organization.create({data:{name:'Consulta QA',slug:randomUUID(),
      members:{create:{userId,role:'OWNER',joinedAt:reference}},
      assistantRoutes:{create:[{chatId,threadId},{chatId,threadId:37}]},
      assistantSettings:{create:{...defaults,enabled:true}},
    }})).id;
    const settings=await db.assistantSettings.findUniqueOrThrow({where:{orgId}});
    const consentScope=await config.consentScope(orgId,settings);
    await db.assistantPreference.create({data:{orgId,userId,consentScope,consentAt:new Date(),aliases:{gym:'Gimnasio'}}});
    a=(await config.access({chatId,threadId,telegramId}))!;
    expect(a.consent).toBe(true);
    const accountId=(await db.account.create({data:{orgId,name:'Caja',currency:'MN',type:'CASH'}})).id;
    const usd=(await db.account.create({data:{orgId,name:'Banco',currency:'USD',type:'CASH'}})).id;
    const ocio=(await db.category.create({data:{name:'Ocio',orgId}})).id;
    const gym=(await db.category.create({data:{name:'Gimnasio',orgId,parentId:ocio}})).id;
    const adjustment=(await db.category.create({data:{name:'Apertura',orgId,isAdjustment:true}})).id;
    const project=await db.project.create({data:{orgId,name:'Casa',budget:25000,startDate:new Date()}});
    const tag=await db.tag.create({data:{orgId,name:'Viaje'}});
    const base={orgId,createdBy:userId,accountId,date:parseEntryDate(now.from),createdAt:reference,status:'APPROVED' as const};
    const expense={...base,type:'EXPENSE' as const};
    const old={...expense,date:parseEntryDate(last.from)};
    const debt=await db.debt.create({data:{orgId,personName:'Pedro',type:'RECEIVABLE',description:'Prueba',currency:'MN',totalAmount:5000}});
    await db.transaction.createMany({data:[
      {...base,amount:500000,type:'INCOME',categoryId:adjustment,description:'Apertura'},
      {...base,amount:80000,type:'INCOME',description:'Sueldo'},
      {...expense,amount:5000,description:'Préstamo',debtId:debt.id},
      {...expense,amount:2500,categoryId:gym,description:'Entreno'},
      {...expense,amount:90000,categoryId:gym,description:'Pendiente',status:'PENDING'},
      {...expense,amount:10000,categoryId:gym,description:'No',status:'REJECTED'},
      {...expense,amount:40000,categoryId:gym,description:'Eliminado',deletedAt:new Date()},
      {...old,amount:5000,categoryId:gym,description:'Curso'},
      {...old,amount:3000,categoryId:ocio,description:'Parque'},
      {...old,amount:1000,description:'Agua'},
    ]});
    await db.transaction.create({data:{...expense,amount:1000,categoryId:ocio,description:'Cine',projectId:project.id,
      tags:{create:{tagId:tag.id}}}});
    for (const [amount,received] of [[40000,100],[90000,200]]) {
      const fx={...base,type:'EXCHANGE' as const,description:'Cambio'};
      const incoming=await db.transaction.create({data:{...fx,accountId:usd,amount:received}});
      await db.transaction.create({data:{...fx,amount,linkedTransactionId:incoming.id}});
    }
    await db.budget.create({data:{orgId,categoryId:ocio,currency:'MN',amount:10000,startMonth:now.from.slice(0,7),createdBy:userId}});
  });
  afterAll(async()=>{
    jest.useRealTimers();
    if (orgId) await db.organization.delete({where:{id:orgId}});
    if (userId) await db.user.delete({where:{id:userId}});
    await db?.$disconnect();
    process.env=env;
  });

  it('continúa la consulta por usuario y tema con subcategorías, sin resultados pendientes',async()=>{
    expect(await run('¿Cuánto gasté en ocio este mes?')).toContain('MN · Gastos 35.00');
    const other=(await config.access({chatId,threadId:37,telegramId}))!;
    expect(await service.ask(other,'¿Y el mes pasado?')).toContain('consulta completa');
    expect(await run('¿Y el mes pasado?')).toContain('MN · Gastos 80.00');
    expect(await run('¿Cuál fue el mayor gasto?')).toContain('Curso');
    expect(await run('Excluye el gimnasio')).toContain('Parque');
    const saved=await db.assistantContext.findFirstOrThrow({where:scope(a)});
    expect(JSON.stringify(saved.filters)).not.toMatch(/gimnasio|Curso|Parque|80\.00/i);
    expect(saved.version).toBe(4);
    expect(await service.ask(a,'resumen ayer',{stateless:true})).toContain('Flujo neto');
    expect(await service.supports(a,'gastos últimos 7 días')).toBe(true);
    expect(await service.supports(a,'si gasto 4 MN')).toBe(false);
    expect(await service.supports(a,'gastos en categoría inexistente')).toBe(false);
    expect((await db.assistantContext.findFirstOrThrow({where:scope(a)})).version).toBe(4);
    await db.assistantContext.updateMany({where:scope(a),data:{expiresAt:new Date(0)}});
    expect(await run('¿Y el mes pasado?')).toContain('consulta completa');
  });
  it('un segundo miembro del mismo tema no hereda filtros ni permisos de revisión',async()=>{
    await run('gastos de gym');
    const peer=await db.user.create({data:{name:'Bruno',email:randomUUID()+'@example.invalid',telegramId:telegramId+1n,
      memberships:{create:{orgId,role:'ACCOUNTANT',joinedAt:reference}}}});
    try {
      await db.assistantPreference.create({data:{orgId,userId:peer.id,consentScope:a.preference!.consentScope,consentAt:new Date()}});
      const other=(await config.access({chatId,threadId,telegramId:peer.telegramId!}))!;
      expect(await service.ask(other,'¿Y el mes pasado?')).toContain('consulta completa');
      expect(await service.ask(other,'¿Qué operaciones tengo pendientes de aprobar?')).toContain('Propias');
      expect(await run('¿Y el mes pasado?')).toContain('50.00');
    } finally {
      await db.assistantPreference.deleteMany({where:{orgId,userId:peer.id}});
      await db.user.delete({where:{id:peer.id}});
    }
  });
  it('compara, combina filtros y reconoce alias con exactitud',async()=>{
    expect(await run('¿Cuánto gasté comparado con el mes anterior?')).toContain('35.00 frente a 90.00');
    expect(await run('gastos de gym')).toContain('25.00');
    expect(await run('gastos en la cuenta Caja, proyecto Casa, etiqueta Viaje, usuario Ana')).toContain('10.00');
    expect(await run('gastos por proyecto')).toContain('Casa · 10.00');
    expect(await run('gastos por cuenta')).toContain('Caja · 35.00');
    expect(await run('gastos por usuario')).toContain('Ana · 35.00');
    expect(await run('compara gastos en ocio este mes con el mes anterior')).toContain('35.00 frente a 80.00');
    expect(await run('resumen')).toContain('Flujo neto 765.00');
    expect(await run('¿Quién me debe dinero?')).toContain('Pedro · MN 50.00');
    expect(await run('¿A qué tasa promedio compré dólares?')).toContain('433.3333 MN por USD');
    expect(await run('¿Cuánto he cambiado este mes?')).toContain('1300.00 MN → 3.00 USD');
    expect(await run('¿Qué operaciones tengo pendientes de aprobar?')).toContain('No hay solicitudes');
    expect(await run('¿Cuál fue el mayor gasto?')).not.toContain('Pendiente');
  });
  it('proyecta sin registrar operaciones, revalorar ni mutar las preferencias',async()=>{
    const transactions=await db.transaction.findMany({where:{orgId},orderBy:{id:'asc'}});
    expect(await run('¿Cómo quedaría mi presupuesto si reduzco los gastos de ocio un 10%?')).toContain('nuevo margen 68.50');
    expect(await run('¿Cómo quedarían mis cuentas si gasto 500 dólares?')).toContain('3.00 − 500.00 → -497.00');
    expect(await run('¿Qué pasa si cambio 2 USD a MN a tasa 400?')).toContain('800.00');
    expect(await run('¿Cómo ha evolucionado mi patrimonio?')).toContain('Patrimonio financiero');
    expect(await run('¿Cómo evolucionan mis gastos?')).toContain('Tendencia mensual');
    expect(await run('¿Qué gastos son recurrentes?')).toContain('descripción similar');
    expect(await run('¿Cuánto podría gastar este mes según mis hábitos?')).toContain('Media 30.00');
    expect(await run('¿Qué gastos están sin categoría?')).toContain('0 de 2');
    expect(await db.transaction.findMany({where:{orgId},orderBy:{id:'asc'}})).toEqual(transactions);
    expect(writes).not.toHaveBeenCalled();
  });
  it('reconstruye la apertura sin gastos retroactivos creados o aprobados hoy, ni movimientos del día',async()=>{
    const day=dayKey(new Date());
    const cutoff=resolveRange(day,day).from;
    const prior=new Date(+cutoff-1);
    const accountId=(await db.account.create({data:{orgId,name:'Billetera',currency:'MN',type:'CASH'}})).id;
    const usd=(await db.account.create({data:{orgId,name:'Ahorro',currency:'USD',type:'CASH'}})).id;
    const base={orgId,accountId,createdBy:userId,date:prior,createdAt:prior,reviewedAt:prior,
      status:'APPROVED' as const,description:'Apertura'};
    const cost={...base,type:'EXPENSE' as const,amount:10000};
    await db.transaction.createMany({data:[
      {...base,type:'INCOME',amount:100000},
      {...base,accountId:usd,type:'INCOME',amount:5000,reviewedAt:null},
      {...cost,amount:2500},
      {...cost,createdAt:cutoff,reviewedAt:null},
      {...cost,reviewedAt:cutoff},
      {...cost,date:cutoff},
      {...cost,status:'PENDING',reviewedAt:null},
      {...cost,status:'REJECTED'},
      {...cost,deletedAt:prior},
    ]});
    for (const question of ['¿Con cuánto dinero amanecí hoy?', 'Saldo al amanecer',
      'Cuánto tenía al empezar el día sin contar operaciones registradas hoy',
      'Los gastos que haya registrado hoy aunque sean de otra fecha para atrás no los cuentes']) {
      const answer=await run(question);
      expect(answer).toContain('00:00 ('+APP_TZ+')');
      expect(answer).toContain('MN · total 975.00');
      expect(answer).toContain('Billetera · MN 975.00');
      expect(answer).toContain('Ahorro · USD 50.00');
      expect(answer).toContain('fecha retroactiva');
      expect(answer).toContain('efectivo físico');
      expect(answer).not.toMatch(/775\.00|875\.00|contable/);
    }
    const one=await run('¿Con cuánto amanecí en la cuenta Billetera hoy?');
    expect(one).toContain('Billetera · MN 975.00');
    expect(one).not.toContain('USD');
    expect(one).not.toContain(' | Gastos');
    const debt=await db.debt.findFirstOrThrow({where:{orgId,personName:'Pedro'}});
    const adjustment=await db.category.findFirstOrThrow({where:{orgId,isAdjustment:true}});
    const today={...cost,createdAt:cutoff,reviewedAt:cutoff};
    await db.transaction.createMany({data:[
      {...today,debtId:debt.id}, {...today,categoryId:adjustment.id},
      {...today,status:'REJECTED'}, {...today,status:'PENDING',reviewedAt:null},
      {...today,deletedAt:cutoff},
    ]});
    const six=await run('Amanecer y gastos de hoy y 5 días atrás en cuenta Billetera');
    expect(six?.match(/^[0-9-]+ \| /gm)).toHaveLength(6);
    expect(six).toContain(day+' | 975.00 | 100.00');
    expect(six).toContain(dayKey(prior)+' | 0.00 | 225.00');
    expect(six).toContain(dayKey(prior)+' · MN · aprobación '+day+' · 100.00');
    expect(six).not.toContain('USD');
    const five=await run('¿Con cuánto amanecí los últimos 5 días?');
    expect(five?.match(/^[0-9-]+ \| /gm)).toHaveLength(10);
    expect(five).toContain('MN · Fecha | Amanecer | Gastos');
    expect(five).toContain('USD · Fecha | Amanecer | Gastos');
    expect(five).toContain(day+' | 50.00 | 0.00');
    expect((await run('Amanecer y gastos de hoy en cuenta Billetera'))?.match(/^[0-9-]+ \| /gm)).toHaveLength(1);
  });
  it('deduce el precio unitario únicamente de un cálculo comprobado, con seguimiento privado y acotado', async()=>{
    const account=await db.account.findFirstOrThrow({where:{orgId,name:'Caja'}});
    const base={orgId,createdBy:userId,accountId:account.id,type:'EXPENSE' as const,status:'APPROVED' as const,
      date:new Date(+resolveRange(dayKey(reference),dayKey(reference)).from-1),
      description:'4 tejas + transporte + 44m cable + limpieza',amount:1842000,
      notes:'No divulgar esta nota\nImporte · 1250*4+3000+44*180+2500 = 18420.00'};
    const tx=await db.transaction.create({data:base});
    const question='Las tejas que compré ayer, ¿cuánto me costaron?';
    for(const text of [question, '¿Y cada una?', '¿Cuánto costó cada teja ayer?', 'El costo de las tejas que compré ayer, ¿cuánto fue?']) {
      const response=await run(text);
      expect(response).toContain('Precio por unidad deducido de la nota · 1250.00 MN');
      expect(response).toContain('4 × 1250.00 = 5000.00 MN');
      expect(response).toContain('Total de la compra · 18420.00 MN');
      expect(response).not.toContain('No divulgar');
    }
    const stored=await db.assistantContext.findFirstOrThrow({where:scope(a)});
    expect(JSON.stringify(stored.filters)).not.toMatch(/teja|cable|1250|18420|No divulgar/);
    const other=(await config.access({chatId,threadId:37,telegramId}))!;
    expect(await service.ask(other,'¿Y cada una?')).not.toContain('1250.00');
    expect(await service.ask(a,'¿Y cada una?',{stateless:true})).not.toContain('1250.00');
    await db.transaction.update({where:{id:tx.id},data:{version:{increment:1},notes:null}});
    expect(await run('¿Y cada una?')).toContain('Cambió la compra');
    expect(await run(question)).toContain('Sin desglose');
    await db.transaction.create({data:{...base,description:'Tejas adicionales',amount:16000,notes:null}});
    const many=await run(question);
    expect(many).toContain('varias compras');
    expect(many).not.toContain('1250.00');
    expect(await run('¿Y cada una?')).toContain('Repite el nombre');
  });
  it('consolida a mercado como Analítica, con tasas propias, filtros, meses completos y sin escribir la valoración',async()=>{
    const peer=await db.user.create({data:{name:'Carlos',email:randomUUID()+'@example.invalid'}});
    const org=await db.organization.create({data:{
      name:'Mercado QA',slug:randomUUID(),reportCurrency:'EUR',valuationEnabled:false,
      members:{create:[{userId,role:'OWNER',joinedAt:reference},{userId:peer.id,role:'ACCOUNTANT',joinedAt:reference}]},
      assistantRoutes:{create:{chatId,threadId:42}}, assistantSettings:{create:{...defaults,enabled:true}},
    }});
    try {
      const where={orgId:org.id};
      const settings=await db.assistantSettings.findUniqueOrThrow({where});
      await db.assistantPreference.create({data:{...where,userId,consentAt:reference,
        consentScope:await config.consentScope(org.id,settings)}});
      const actor=(await config.access({chatId,threadId:42,telegramId}))!;
      const ask=(s:string)=>service.ask(actor,s,{stateless:true});
      const caja=await db.account.create({data:{...where,name:'Caja',currency:'MN',type:'CASH',isActive:false}});
      const bank=await db.account.create({data:{...where,name:'Banco',currency:'USD',type:'CASH'}});
      const eur=await db.account.create({data:{...where,name:'Euros',currency:'EUR',type:'CASH'}});
      const gym=await db.category.create({data:{...where,name:'Gimnasio'}});
      const adjustment=await db.category.create({data:{...where,name:'Corrección',isAdjustment:true}});
      const debt=await db.debt.create({data:{...where,type:'PAYABLE',personName:'Lucía',description:'Prueba',currency:'USD',totalAmount:5000}});
      const {from,to}=resolveRange(last.from,last.to);
      await db.rateOverride.createMany({data:[
        {...where,day:last.from,currency:'USD',mnPerUnit:400},
        {...where,day:last.from,currency:'EUR',mnPerUnit:500},
        {...where,day:last.to,currency:'USD',mnPerUnit:500},
        {orgId,day:last.from,currency:'USD',mnPerUnit:250},
      ]});
      const base={...where,createdBy:userId,accountId:caja.id,type:'EXPENSE' as const,
        description:'Prueba',date:parseEntryDate(last.from),status:'APPROVED' as const};
      const dollar={...base,accountId:bank.id,amount:100};
      await db.transaction.createMany({data:[
        {...base,date:from,type:'INCOME',amount:100000},
        {...base,amount:40000,categoryId:gym.id},
        {...base,amount:200},{...base,amount:200}, // 0,005 USD en cada gasto se redondea a 0,01.
        {...base,date:new Date(+to-1),amount:50000},
        {...base,accountId:eur.id,amount:100},
        {...dollar,createdBy:peer.id,date:from},
        {...dollar,amount:200,date:to},
        {...dollar,date:new Date(+from-1)},
        {...dollar,status:'PENDING'},{...dollar,status:'REJECTED'},{...dollar,deletedAt:reference},
        {...dollar,categoryId:adjustment.id},{...dollar,debtId:debt.id},
      ]});
      const ledger=()=>Promise.all([
        db.organization.findUniqueOrThrow({where:{id:org.id}}),
        db.transaction.findMany({where,orderBy:{id:'asc'}}),
        db.fxLot.findMany({where,orderBy:{id:'asc'}}),
        db.fxAllocation.findMany({where,orderBy:{id:'asc'}}),
      ]);
      const initial=await ledger();
      const question='¿Cuánto gasté el mes pasado en total en dólares, teniendo en cuenta lo que gasté en moneda nacional con las tasas de cambio?';
      const text=await ask(question);
      expect(text).toContain('Organización');
      expect(text).toContain('Gastos · 4.27 USD');
      expect(text).toContain('904.00 MN → 2.02 USD');
      expect(text).toContain('1.00 EUR → 1.25 USD');
      expect(text).toContain('1.00 USD (directo)');
      expect(text).toContain('Cobertura 6 de 6');
      expect(await ask('gastos en la cuenta Caja convertidos a USD el mes pasado')).toContain('Gastos · 2.02 USD');
      expect(await ask('gastos de gimnasio convertidos a USD el mes pasado')).toContain('Gastos · 1.00 USD');
      expect(await ask('¿Cuánto gasté en MN convertido a USD el mes pasado?')).toContain('Gastos · 2.02 USD');
      const own=await ask('mis gastos convertidos a USD el mes pasado');
      expect(own).toContain('Registrados por ti');
      expect(own).toContain('Gastos · 3.27 USD');
      expect(await ask('¿Cuánto gasté el mes pasado en dólares?')).toContain('USD · Gastos 1.00');
      expect(await ask('Compara los gastos convertidos a USD este mes con el mes pasado')).toContain('Variación en USD · -2.27');
      expect(await ledger()).toEqual(initial);
      expect(writes).not.toHaveBeenCalled();

      // Solo la consulta de referencia de Analítica crea lotes en la base de prueba.
      await db.organization.update({where:{id:org.id},data:{valuationEnabled:true,reportCurrency:'USD'}});
      const analytics=new AnalyticsService(db,new ValuationService(db));
      const result=await analytics.getSummary(org.id,{currency:'USD',basis:'REPORT',...last});
      expect(result.totals.expense).toBe(427);
      const valued=await ledger();
      expect(await ask(question)).toEqual(text);
      expect(await ledger()).toEqual(valued);
      await db.orgMember.updateMany({where:{...where,userId},data:{role:'VIEWER'}});
      await expect(ask(question)).rejects.toThrow(ForbiddenException);
    } finally {
      await db.rateOverride.deleteMany({where:{orgId,day:last.from,currency:'USD'}});
      await db.organization.delete({where:{id:org.id}});
      await db.user.delete({where:{id:peer.id}});
    }
  });
  describe('memoria voluntaria de consultas',()=>{
    const question='¿Cuánto gasté en ocio este mes?';
    const ids:string[]=[];
    let owner:Access;
    let routeId:string;
    let messageId=7000;
    const input=async(actor:Access=owner)=>{
      const row=await db.assistantInput.create({data:{
        ...scope(actor),messageId:++messageId,expiresAt:new Date(Date.now()+3600000),state:'DONE',
      }});
      ids.push(row.id);
      return row;
    };
    const answer=async(text=question,actor:Access=owner)=>
      service.answer(actor,text,{directInput:(await input(actor)).id});
    const recall=async(text:string,actor:Access=owner)=>service.recall(actor,await input(actor),text);
    beforeEach(async()=>{
      jest.setSystemTime(reference);
      owner=(await config.access({chatId,threadId:37,telegramId}))!;
      routeId=(await db.assistantRoute.findUniqueOrThrow({where:{chatId_threadId:{chatId,threadId:37}}})).id;
    });
    afterEach(async()=>{
      jest.setSystemTime(reference);
      await db.assistantQueryMemory.deleteMany({where:{orgId,routeId}});
      await db.assistantContext.deleteMany({where:{orgId,chatId,threadId:37}});
      await db.assistantInput.deleteMany({where:{id:{in:ids.splice(0)}}});
    });
    it('retoma informes del mismo tema sin prolongar su vigencia ni transmitir datos privados',async()=>{
      await answer('Gastos de ocio el mes pasado');
      jest.setSystemTime(+reference + 8*60000);
      await answer('Ingresos este mes');
      const resume = 'Retoma el informe anterior';
      const safe = await analyticHint(config,owner,resume);
      expect(JSON.parse(safe!)).toEqual({mode:'analytics',reports:[
        {tool:'income',period:'month',filtered:false},
        {tool:'spend',period:'month',filtered:true},
      ]});
      expect(await analyticHint(config,owner,'Registra 400 pesos')).toBeUndefined();
      expect(await answer(resume)).toMatchObject({status:'RESOLVED',text:expect.stringContaining('MN · Gastos 80.00')});
      expect(await answer('Repite el informe anterior')).toMatchObject({status:'RESOLVED',tool:'income'});
      const recent = JSON.parse((await analyticHint(config,owner,resume))!);
      expect(recent.reports.map((r:{tool:string})=>r.tool)).toEqual(['income','spend','income']);
      expect(await service.ask(owner,resume,{stateless:true})).toContain('No encuentro');
      jest.setSystemTime(+reference + 24*60000);
      expect(await analyticHint(config,owner,resume)).toBeUndefined();
      expect(await answer(resume)).toMatchObject({status:'CLARIFY'});
    });
    it('resuelve citas semánticas con filtros reales y el antecedente vigente del mismo tema',async()=>{
      const first = 'Necesito conocer cuánto desembolsé en ocio el mes previo';
      const initial = await service.answer(owner,first,{
        tools:['spend'], evidence:{subject:'cuánto desembolsé',reference:'',period:'el mes previo',currency:''},
      });
      expect(initial).toMatchObject({status:'RESOLVED',text:expect.stringContaining('MN · Gastos 80.00')});
      await answer('Ingresos este mes');
      const follow = 'Del penúltimo reporte, en lo corrido del mes';
      const options = {tools:['auto'] as ['auto'],evidence:{
        subject:'',reference:'penúltimo reporte',period:'en lo corrido del mes',currency:'',
      }};
      const hint = await analyticHint(config,owner,follow);
      expect(hint).toBeDefined();
      expect(hint).not.toMatch(/ocio|desembolse|desembolsé|80\.00|2026/);
      const result = await service.answer(owner,follow,options);
      expect(result?.text).toContain('MN · Gastos 35.00');
      expect(result?.text).toContain('2026-12-01 a 2026-12-19');
      expect(result?.text).toContain('Ocio');
      expect(JSON.stringify((await db.assistantContext.findFirstOrThrow({where:scope(owner)})).filters))
        .not.toMatch(/desembolsé|penúltimo|80\.00|35\.00/);
      jest.setSystemTime(+reference + 16*60000);
      expect(await service.answer(owner,follow,options)).toMatchObject({status:'CLARIFY'});
    });
    it('descarta solo el informe vencido y rechaza un contexto con otra activación del destino',async()=>{
      await answer('Gastos de ocio el mes pasado');
      jest.setSystemTime(+reference + 8*60000);
      await answer('Ingresos este mes');
      jest.setSystemTime(+reference + 16*60000);
      expect(await answer('Retoma el informe anterior')).toMatchObject({status:'CLARIFY'});
      const text = 'Y este, ¿por cuánto voy?';
      expect(JSON.parse((await analyticHint(config,owner,text))!).reports).toHaveLength(1);
      const row = await db.assistantContext.findFirstOrThrow({where:scope(owner)});
      await db.assistantContext.update({where:{id:row.id},data:{filters:{...row.filters as object,activatedAt:-1}}});
      expect(await analyticHint(config,owner,text)).toBeUndefined();
      expect(await answer(text)).toMatchObject({status:'CLARIFY'});
    });
    it('conserva el acumulado mensual dinámico al guardar un seguimiento y nunca lo aplica a otra pregunta',async()=>{
      await answer('Gastos de ocio el mes pasado');
      const follow = 'Y este, ¿por cuánto voy?';
      expect(await answer(follow)).toMatchObject({status:'RESOLVED',text:expect.stringContaining('MN · Gastos 35.00')});
      expect(await recall('/guardar acumulado')).toMatchObject({status:'RESOLVED'});
      jest.setSystemTime(parseEntryDate('2027-01-05'));
      expect(await recall(follow)).toBeNull();
      expect(await answer(follow)).toMatchObject({status:'CLARIFY'});
      const recalled = await recall('/consulta acumulado');
      expect(recalled?.text).toContain('2027-01-01 a 2027-01-05');
      expect(recalled?.text).toContain('Ocio');
    });
    it('guarda solo la receta cifrada, vuelve a consultar y cambia de mes incluso al expirar el contexto',async()=>{
      const key={orgId,userId,routeId};
      const original=await answer();
      expect(original).toMatchObject({status:'RESOLVED',text:expect.stringContaining('MN · Gastos 35.00')});
      expect(await db.assistantQueryMemory.count({where:key})).toBe(0);
      expect(await recall('/guardar mensual')).toMatchObject({status:'RESOLVED'});
      const row=await db.assistantQueryMemory.findUniqueOrThrow({where:{orgId_userId_routeId:key}});
      expect(row.definitions).toMatch(/^v1\.data\./);
      expect(row.definitions).not.toMatch(/mensual|gastos de ocio/i);
      const contents=unseal(row.definitions);
      expect(contents).toMatchObject({saved:[{name:'mensual',recipe:{relative:'este mes',reports:[{kind:'spend'}]}}]});
      expect(JSON.stringify(contents)).not.toMatch(/cuánto gasté|35\.00|"(?:ocio|Cine|Entreno|amount|description|text)"/i);
      expect(await recall('/guardar mensual')).toMatchObject({status:'CLARIFY'});
      expect((await recall('/memoria'))?.text).toContain('/consulta mensual');
      expect((await recall('/consulta mensual'))?.text).toContain('MN · Gastos 35.00');
      expect(await recall('¿Cuánto gasté en ocio ayer?')).toBeNull();

      const account=await db.account.findFirstOrThrow({where:{orgId,name:'Caja'}});
      const category=await db.category.findFirstOrThrow({where:{orgId,name:'Ocio'}});
      const next=new Date('2027-01-03T17:00:00Z');
      const base={orgId,createdBy:userId,accountId:account.id,categoryId:category.id,
        type:'EXPENSE' as const,status:'APPROVED' as const,description:randomUUID()};
      await db.transaction.createMany({data:[
        {...base,amount:735,date:reference},{...base,amount:890,date:next},
        {...base,amount:10000,date:next,status:'PENDING'},
      ]});
      try {
        const literal=await recall(question);
        expect(literal).toMatchObject({status:'RESOLVED',reused:true,text:expect.stringContaining('MN · Gastos 42.35')});
        jest.setSystemTime(next);
        const spoken=await recall('repite mi consulta mensual');
        expect(spoken).toMatchObject({status:'RESOLVED',reused:true,text:expect.stringContaining('MN · Gastos 8.90')});
        expect(spoken?.text).toContain('2027-01-01');
        expect(spoken?.text).not.toMatch(/35\.00|42\.35/);
        expect(await recall('/olvidar mensual')).toMatchObject({status:'RESOLVED'});
        expect(await db.assistantQueryMemory.count({where:key})).toBe(0);
        expect(await recall('/consulta mensual')).toMatchObject({status:'CLARIFY'});
        expect(await recall(question)).toBeNull();
      } finally {
        await db.transaction.deleteMany({where:{orgId,description:base.description}});
      }
    });
    it('aísla temas y miembros incluso si reciben el mismo texto y el nombre del atajo',async()=>{
      const peer=await db.user.create({data:{name:'Mario',email:randomUUID()+'@example.invalid',telegramId:telegramId+2n,
        memberships:{create:{orgId,role:'ACCOUNTANT',joinedAt:reference}}}});
      try {
        await db.assistantPreference.create({data:{orgId,userId:peer.id,consentScope:owner.preference!.consentScope,consentAt:reference}});
        const other=(await config.access({chatId,threadId:37,telegramId:peer.telegramId!}))!;
        await answer();
        expect(await recall('/guardar mensual')).toMatchObject({status:'RESOLVED'});
        for(const actor of [a,other]){
          expect(await recall('/consulta mensual',actor)).toMatchObject({status:'CLARIFY'});
          expect(await recall(question,actor)).toBeNull();
          expect((await recall('/memoria',actor))?.text).not.toContain('/consulta mensual');
          expect(await recall('/olvidar mensual',actor)).toMatchObject({status:'CLARIFY'});
          await expect(service.recall(actor,await input(owner),'/consulta mensual')).rejects.toThrow(ForbiddenException);
        }
        expect((await recall('/consulta mensual'))?.text).toContain('MN · Gastos 35.00');
        await answer('gastos de gimnasio este mes',other);
        expect(await recall('/guardar mensual',other)).toMatchObject({status:'RESOLVED'});
        expect((await recall('/consulta mensual',other))?.text).toContain('MN · Gastos 25.00');
        await db.orgMember.deleteMany({where:{orgId,userId:peer.id}});
        expect(await db.assistantQueryMemory.count({where:{orgId,userId:peer.id,routeId}})).toBe(0);
        await expect(recall('/consulta mensual',other)).rejects.toThrow(ForbiddenException);
        expect((await recall('/consulta mensual'))?.text).toContain('MN · Gastos 35.00');
      } finally {
        await db.assistantPreference.deleteMany({where:{orgId,userId:peer.id}});
        await db.user.delete({where:{id:peer.id}});
      }
    });
    it('no guarda una consulta caducada o separada por otro mensaje, ni sustituye categorías eliminadas',async()=>{
      await answer();
      await input();
      expect(await recall('/guardar anterior')).toMatchObject({status:'CLARIFY'});
      await answer();
      jest.setSystemTime(new Date(+reference+16*60_000));
      expect(await recall('/guardar caducada')).toMatchObject({status:'CLARIFY'});
      expect(await db.assistantQueryMemory.count({where:{orgId,userId,routeId}})).toBe(0);
      const category=await db.category.create({data:{orgId,name:'Actividades privadas'}});
      try {
        expect(await answer('gastos de actividades privadas este mes')).toMatchObject({status:'RESOLVED'});
        expect(await recall('/guardar actividades')).toMatchObject({status:'RESOLVED'});
        await db.category.delete({where:{id:category.id}});
        await db.category.create({data:{orgId,name:category.name}});
        expect(await recall('/consulta actividades')).toMatchObject({status:'CLARIFY'});
      } finally {
        await db.category.deleteMany({where:{orgId,name:category.name}});
      }
    });
  });
  it('selecciona herramientas sobre el texto literal, sin aceptar una herramienta incompatible',async()=>{
    const read = (text:string, tools:Parameters<QueryService['answer']>[2]) => service.answer(a,text,{stateless:true,...tools});
    expect(await read('Quisiera saber cuánto gasté en ocio este mes',{tools:['spend']}))
      .toMatchObject({tool:'spend',status:'RESOLVED',text:expect.stringContaining('MN · Gastos 35.00')});
    expect(await read('¿Cuánto dinero se me fue en ocio este mes?',{tools:['spend']}))
      .toMatchObject({tool:'spend',status:'RESOLVED',text:expect.stringContaining('MN · Gastos 35.00')});
    expect(await read('Quisiera saber cuánto gasté en ocio este mes',{tools:['queue']}))
      .toMatchObject({status:'CLARIFY'});
    expect(await read('Quisiera saber cuánto gasté en categoría inexistente',{tools:['spend']}))
      .toMatchObject({status:'CLARIFY'});
    expect(await read('Registra 500 y dime el saldo',{tools:['accounts']})).toBeNull();
    expect(await read('Dime los gastos de la primera quincena',{tools:['spend'],evidence:{
      subject:'gastos',reference:'',period:'primera quincena',currency:'',
    }})).toMatchObject({status:'CLARIFY',text:expect.stringContaining('fechas')});
  });
  it('impide reutilizar una autorización revocada',async()=>{
    await db.assistantPreference.updateMany({where:{orgId,userId},data:{consentAt:null}});
    await expect(run('resumen')).rejects.toThrow(ForbiddenException);
  });
});
