import { parseEntryDate } from '../../../common/date-range.util';
import { readFallback } from '../orchestrator';
import { reportTool } from '../read-catalog';
import { convertedReport, followUpCue, sameReport, singleContinuation } from './follow-up';
import { Catalog, cleaned, context, Context, plan } from './intent';
import { Clarify } from './period';

const at = parseEntryDate('2026-12-19');
const categories = [{id:'gym',name:'Gimnasio',parentId:null}];
const data: Catalog = {
  account:[{id:'cash',name:'Efectivo',currency:'MN',isActive:true}],
  category:categories, except:categories, author:[{id:'ana',name:'Ana'}],
  project:[{id:'home',name:'Casa'}], tag:[{id:'trip',name:'Viaje'}], person:[],
};
const parse = (s:string, last?: Context) => plan(cleaned(s),at,data,{},last)!;
const prior = context(parse('Gastos de este año'))!;
const request = 'Mándame ese mismo informe, pero con un resumen de todo convertido a dólar. ' +
  'Lo que tenga, o sea, lo que haya gastado en moneda nacional con la relación del cambio de ese día para tener un total en dólar.';

describe('conversión de un mismo informe de gastos', () => {
  it('mantiene la pregunta completa y agrega el gasto anual sin limitar el origen a MN', () => {
    expect(followUpCue(cleaned(request))).toBe(true);
    expect(convertedReport(cleaned(request))).toEqual({target:'USD',included:['MN']});
    expect(singleContinuation(cleaned(request))).toBe(true);
    expect(readFallback(request)).toEqual([request]);
    const report = parse(request,prior);
    expect(reportTool(report)).toBe('market_spend');
    expect(report).toEqual({
      kind:'spend', dated:true, range:{from:'2026-01-01',to:'2026-12-31'},
      filters:{side:'EXPENSE',reportCurrency:'USD'},
    });
  });

  it.each([
    ['Hazme ese reporte pero todo convertido a dólares usando la tasa de cada día', 'USD'],
    ['El mismo informe en euros con el cambio del día', 'EUR'],
    ['Envíame esa misma consulta en USD con las tasas de cambio de cada operación', 'USD'],
    ['Dame lo mismo pero todo convertido a pesos cubanos al tipo de cambio de ese día', 'MN'],
    ['Pásame ese mismo resumen en dólares con la tasa del día para tener un total en USD', 'USD'],
    ['Lo mismo convertido a USD incluyendo los gastos en moneda nacional', 'USD'],
    ['¿Me puedes mandar el mismo reporte con todo en MLC?', 'MLC'],
    ['Vuelve a darme ese mismo informe en dólares con la tasa de cambio del día', 'USD'],
    ['Y lo mismo pero todo en euros', 'EUR'],
    ['Conviértemelo a dólares estadounidenses', 'USD'],
    ['Pásalo todo a USDT', 'USDT'],
  ])('conserva los filtros de «%s»', (text,target) => {
    const filtered = parse('Gastos en cuenta Efectivo excluye Gimnasio usuario Ana proyecto Casa etiqueta Viaje el mes pasado');
    expect(sameReport(cleaned(text))).toBe(true);
    expect(singleContinuation(cleaned(text))).toBe(true);
    expect(parse(text,filtered)).toEqual({...filtered,filters:{...filtered.filters,reportCurrency:target}});
    expect(filtered.filters).toEqual({side:'EXPENSE',account:'cash',except:'gym',author:'ana',project:'home',tag:'trip'});
  });

  it('conserva un origen explícito y admite un período nuevo inequívoco', () => {
    const filtered = context(parse('Gastos de gimnasio este año en MN'))!;
    const result = parse('Dame ese mismo informe del mes pasado convertido a euros',filtered);
    expect(result).toEqual({
      kind:'spend', dated:true, range:{from:'2026-11-01',to:'2026-11-30'},
      filters:{category:'gym',currency:'MN',side:'EXPENSE',reportCurrency:'EUR'},
    });
    expect(parse('Lo mismo, pero todo convertido a dólares',result).filters)
      .toEqual({...result.filters,reportCurrency:'USD'});
    expect(parse('Lo mismo convertido a pesos',result).filters).toEqual(filtered.filters);
    expect(() => parse('Lo mismo convertido a dólares incluyendo lo pagado en euros',filtered)).toThrow(Clarify);
  });

  it('exige un informe previo compatible y filtros vigentes', () => {
    expect(() => parse(request)).toThrow(/consulta completa/);
    expect(() => parse(request,parse('ingresos de este año'))).toThrow(Clarify);
    expect(() => parse(request,{...prior,filters:{category:'missing'}})).toThrow(/Cambió un filtro/);
    expect(() => parse('Dame ese informe en USD',prior)).toThrow(/filtrar/);
    expect(parse('Gastos en USD',prior).filters).toEqual({side:'EXPENSE',currency:'USD'});
    expect(parse('Gastos de este año en MN convertidos a USD',prior).filters)
      .toEqual({side:'EXPENSE',currency:'MN',reportCurrency:'USD'});
  });

  it.each([
    'todo convertido a USD o EUR',
    'todo convertido a USD con un total en euros',
    'todo convertido a dólares canadienses',
    'todo convertido a USD con el cambio de hoy',
    'todo en EUR con la tasa fija de 500',
    'todo en MN a la tasa promedio',
    'todo en dólares sin convertir',
    'todo convertido a USD, solo en MN',
    'todo lo que gasté en MN convertido a USD',
    'todo convertido en dólares excepto Gimnasio',
    'todo a USD en la cuenta Efectivo',
    'todo en USD el mes pasado y este mes',
  ])('evita inventar el alcance en «%s»', suffix => {
    expect(() => parse('Mándame ese mismo informe, pero '+suffix,prior)).toThrow(Clarify);
  });

  it.each(['registra 400 agua','anota un gasto','dime mi saldo','aprueba el pago','elimina todo','crea una alerta',
    'pagué en dólares','los gastos de ayer'])(
    'no absorbe la segunda intención «%s»', other => {
      expect(singleContinuation(cleaned(request+' Y '+other))).toBe(false);
    });
});
