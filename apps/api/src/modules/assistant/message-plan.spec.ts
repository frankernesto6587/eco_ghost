import { BadRequestException } from '@nestjs/common';
import { Access, Configuration } from './configuration';
import { AssistantInput } from '@prisma/client';
import { TelegramClient } from '../telegram/telegram.client';
import { Insights } from './insights';
import { AlertsService } from './alerts/alerts.service';
import { InspectionService } from './inspection/inspection.service';
import { QueryService } from './queries/query.service';
import { Orchestrator, mixedInstruction, readFallback } from './orchestrator';
import { parseMessagePlan } from './message-plan';

const fact = (field:string, quote:string, ambiguous = false) => ({field,quote,ambiguous});
const expense = (...facts:ReturnType<typeof fact>[]) => ({target:0, kind:'EXPENSE', debtType:'', facts});
const read = (quote:string) => ({intent:'READ',reads:[quote],operations:[]});

describe('Plan del mensaje completo', () => {
  it('acepta contexto antes de la orden y comprueba la incertidumbre incluso si el modelo la omite', () => {
    const source = 'Tengo un descuadre de 450 pesos. Creo que di una propina. Anótala en Varios.';
    const plan = parseMessagePlan({intent:'NEW', reads:[], operations:[
      expense(fact('amount','450'), fact('currency','pesos'), fact('description','una propina'), fact('category','Varios')),
    ]},source);
    expect(plan.reads).toEqual([]);
    expect(plan.operations[0].operation).toMatchObject({
      fields:{kind:'EXPENSE', amount:'450', currency:'pesos', description:'una propina', category:'Varios'},
      ambiguous:['description'],
    });
  });

  it('mantiene el tema si la lectura contiene solo el cierre de la pregunta', () => {
    const text='El gasto del alquiler de ayer, ¿cuánto fue?';
    expect(parseMessagePlan(read('¿cuánto fue?'),text)).toEqual(read(text));
  });

  it('un importe, moneda o concepto de un escenario hipotético no sirven de evidencia para registrar', () => {
    const simulation='si gasto 400 USD en zapatos, ¿cuánto me quedaría?';
    const text='Apunta el pan, 70 pesos. Y '+simulation;
    const plan=parseMessagePlan({intent:'NEW', reads:[simulation], operations:[
      expense(fact('description','pan'),fact('amount','70'),fact('currency','pesos')),
      expense(fact('description','zapatos'),fact('amount','400'),fact('currency','USD')),
    ]},text);
    expect(plan.reads).toEqual([simulation]);
    expect(plan.operations[0].operation.ambiguous).toEqual([]);
    expect(plan.operations[1].operation.fields).toEqual({kind:'EXPENSE'});
    expect(plan.operations[1].operation.ambiguous).toEqual(expect.arrayContaining(['description','amount','currency']));
  });

  it.each([
    {...read('consulta'), tool:'approve'},
    {...read('consulta'), operations:[expense()]},
    read('una pregunta inventada'), read('consul'), read(''), read('consulta 10'),
    {intent:'READ', reads:['consulta','consulta'],operations:[]},
    {intent:'READ', reads:['100','consulta'],operations:[]},
    {intent:'READ', reads:[],operations:[]},
    {intent:'NEW', reads:['consulta 100'],operations:[expense()]},
    {intent:'NEW', operations:[]},
    {intent:'APPROVE', reads:[], operations:[]},
  ])('rechaza lecturas, acciones y esquemas no autorizados %#', raw => {
    expect(()=>parseMessagePlan(raw,'consulta 100')).toThrow(BadRequestException);
  });

  it('el respaldo local nunca intenta un registro ni una configuración', () => {
    expect(readFallback('¿Cuánto gasté ayer?')).toEqual(['¿Cuánto gasté ayer?']);
    for (const text of ['Registra 45 de pan y dime el saldo','Tengo una diferencia de 80. Repórtalo en varios.',
      'Avísame de vencimientos','cada domingo informe','450 taxi']) expect(readFallback(text)).toBeUndefined();
  });

  it('separa las órdenes locales sin confundir un informe programado con dos órdenes', () => {
    expect(mixedInstruction('Avísame de vencimientos y registra 500 pan')).toBe(true);
    expect(mixedInstruction('Apunta 500 pan. Avísame de vencimientos')).toBe(true);
    expect(mixedInstruction('Avísame de anomalías y posibles duplicados')).toBe(false);
    expect(mixedInstruction('Cada domingo a las 18:00 envíame un resumen de ingresos y gastos')).toBe(false);
    expect(mixedInstruction('Compré dos piezas. ¿Y cada una?')).toBe(false);
  });
});

it('una lectura propuesta por el modelo no puede modificar alertas ni enviar opiniones', async () => {
  const actor = { userId:'yo',orgId:'org',chatId:7n,telegramId:7n } as Access;
  const record=jest.fn();
  const alerts=jest.fn().mockResolvedValue('Alerta creada');
  const service=new Orchestrator(
    {recheck:async()=>actor} as unknown as Configuration,
    {answer:async()=>null} as unknown as QueryService,
    {answer:async()=>null} as unknown as InspectionService,
    {handle:alerts} as unknown as AlertsService,
    {} as TelegramClient,
    {record} as unknown as Insights,
  );
  jest.spyOn(service,'privateReply').mockResolvedValue();
  const input = { id:'id' } as AssistantInput;
  await service.answer(actor,input,['/opinion util','/alertas eliminar 12345678','avísame cuando gaste 50']);
  expect(alerts).not.toHaveBeenCalled();
  expect(record.mock.calls.every(args=>args[2] !== 'feedback')).toBe(true);
  await service.answer(actor,input,['/alerta avísame de vencimientos'],true);
  expect(alerts).toHaveBeenCalledTimes(1);
});
