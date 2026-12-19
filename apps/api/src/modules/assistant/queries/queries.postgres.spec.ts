import { ForbiddenException } from '@nestjs/common';
import { randomInt, randomUUID } from 'node:crypto';
import { APP_TZ, dayKey, parseEntryDate, resolveRange } from '../../../common/date-range.util';
import { PrismaService } from '../../../prisma/prisma.service';
import { AnalyticsService } from '../../analytics/analytics.service';
import { ApprovalsService } from '../../approvals/approvals.service';
import { AuditService } from '../../audit/audit.service';
import { BudgetsService } from '../../budgets/budgets.service';
import { DebtsService } from '../../debts/debts.service';
import { TelegramNotificationsService } from '../../telegram/telegram-notifications.service';
import { TransactionsService } from '../../transactions/transactions.service';
import { ValuationService } from '../../valuation/valuation.service';
import { Access, Configuration, defaults, scope } from '../configuration';
import { current, previous } from './period';
import { QueryService } from './query.service';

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
  it('impide reutilizar una autorización revocada',async()=>{
    await db.assistantPreference.updateMany({where:{orgId,userId},data:{consentAt:null}});
    await expect(run('resumen')).rejects.toThrow(ForbiddenException);
  });
});
