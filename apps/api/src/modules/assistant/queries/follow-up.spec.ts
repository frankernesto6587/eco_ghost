import { parseEntryDate } from '../../../common/date-range.util';
import type { Access } from '../configuration';
import { readFallback, splitIntents } from '../orchestrator';
import { Catalog, cleaned, context, Context, plan } from './intent';
import { reportIndex, singleContinuation } from './follow-up';
import { Clarify } from './period';
import { materialize, recipe, validateRecipe } from './recipe';

const now = parseEntryDate('2026-12-19');
const today = { from:'2026-12-01', to:'2026-12-19' };
const categories = [{id:'gym',name:'Gimnasio',parentId:null}];
const catalog: Catalog = {
  account:[{id:'bank',name:'Banco',currency:'MN',isActive:true}],
  category:categories, except:categories, author:[{id:'ana',name:'Ana'}], project:[], person:[], tag:[],
};
const parse = (s:string, last?: Context, at=now) => plan(cleaned(s),at,catalog,{},last)!;
const initial = parse('Gastos de gimnasio en cuenta Banco usuario Ana convertidos a USD el mes pasado');
const prior = context(initial)!;
const first = 'Y este, ¿por cuánto voy?';
const second = 'O sea, los gastos de este mes en curso. Estamos en diciembre ya.';

describe('conversación sobre los informes recientes', () => {
  it.each([first, second, 'Y en este, ¿cómo vamos?', '¿Y por cuánto voy este mes?',
    'Me refiero a los gastos en lo que va del mes', '¿Cuánto llevo este mes?', '¿Y este mes, hasta ahora?',
    'Me refería al mes en curso', 'A ver, y para el mes en curso, ¿cuánto sería?', 'Esta vez dime lo que va del mes'])(
    'cambia el período y mantiene el alcance en «%s»', text => {
      const report = parse(text,prior);
      expect(report).toMatchObject({range:today,kind:'spend',filters:{
        side:'EXPENSE',reportCurrency:'USD',category:'gym',account:'bank',author:'ana',
      }});
      expect(report.filters).toEqual(initial.filters);
    });
  it('recupera cada pregunta completa incluso sin intérprete, sin absorber órdenes mixtas',()=>{
    for (const line of [first,second]) {
      expect(singleContinuation(cleaned(line))).toBe(true);
      expect(readFallback(line)).toEqual([line]);
      expect(parse(line,context(parse(first,prior))).range).toEqual(today);
    }
    for (const line of ['Y este, ¿por cuánto voy? Registra 400 agua', 'O sea, los gastos de este mes y anota un pago',
      'Lo mismo en pesos y registra 100 dólares', 'Y este, ¿por cuánto voy? Y dime mi saldo', '¿Y este? 700 agua']) {
      expect(singleContinuation(cleaned(line))).toBe(false);
    }
    expect(splitIntents(first+' Registra 400 agua').writes).toContain('Registra 400 agua');
  });
  it('al cambiar la moneda mantiene la conversión y respeta el filtro de origen',()=>{
    expect(parse('Lo mismo en pesos',prior).filters).toEqual({...initial.filters,reportCurrency:'MN'});
    expect(parse('Lo mismo en pesos, pero de este mes',prior)).toMatchObject({
      filters:{...initial.filters,reportCurrency:'MN'}, range:{from:today.from,to:'2026-12-31'},
    });
    expect(()=>parse('Lo mismo en pesos pero de otra cuenta',prior)).toThrow(Clarify);
    const partial = parse('Gastos en MN convertidos a USD el mes pasado');
    expect(parse('Lo mismo en euros',partial).filters).toEqual({side:'EXPENSE',currency:'MN',reportCurrency:'EUR'});
    expect(parse('Lo mismo en MN',partial).filters).toEqual({side:'EXPENSE',currency:'MN'});
    expect(parse('¿Y solo en MN?',prior).filters).not.toHaveProperty('reportCurrency');
    expect(()=>parse('¿Y en pesos?',prior)).toThrow(Clarify);
    expect(()=>parse('Lo mismo en pesos',parse('Gastos en USD'))).toThrow(Clarify);
    expect(()=>parse('Lo mismo en pesos mexicanos',prior)).toThrow(Clarify);
  });
  it('distingue el período anterior de una referencia a otro informe',()=>{
    expect(reportIndex('el anterior')).toBe(0);
    expect(reportIndex('retoma el informe anterior')).toBe(1);
    expect(reportIndex('repite la consulta antepenultima')).toBe(2);
    expect(parse('No, de este mes',prior)).toMatchObject({range:{from:today.from},filters:prior.filters});
    const income = parse('ingresos del mes pasado');
    expect(parse('¿Cuánto llevo gastado este mes?',income)).toMatchObject({kind:'spend',range:today});
    expect(parse('¿Cuánto llevo gastado?')).toMatchObject({kind:'spend',range:today});
  });
  it('no inventa un mes, omite filtros ajenos al nuevo asunto y falla ante contradicciones',()=>{
    expect(()=>parse(first)).toThrow(/consulta completa/);
    expect(()=>parse('Y este, ¿por cuánto voy?',parse('gastos de ayer'))).toThrow(Clarify);
    expect(()=>parse(second.replace('diciembre','noviembre'),prior)).toThrow(/no coinciden/);
    expect(parse('O sea, los ingresos de este mes en curso',prior)).toMatchObject({kind:'income',range:today});
    expect(parse('O sea, los ingresos de este mes en curso',prior).filters).toEqual({side:'INCOME'});
    expect(parse('Gastos en USD',prior).filters).toEqual({side:'EXPENSE',currency:'USD'});
    expect(parse('¿Y el anterior?',parse(first,prior)).range).toEqual(initial.range);
    expect(parse('¿Y este mes?',prior).range.to).toBe('2026-12-31');
    expect(parse('¿Y este?',prior).range.to).toBe('2026-12-31');
  });
  it('no guarda una continuación como firma autónoma y actualiza el corte en enero',()=>{
    for (const date of ['2026-12-01','2026-12-19','2026-12-31']) {
      for (const text of [first,second]) {
        const at = parseEntryDate(date);
        const q = parse(text,prior,at);
        const r = validateRecipe(recipe({} as Access,[q],text,at));
        expect(r?.relative).toBe('este mes hasta hoy');
        expect(r?.signature).toBeUndefined();
        expect(materialize(r!,parseEntryDate('2027-01-05'))[0]).toMatchObject({
          range:{from:'2027-01-01',to:'2027-01-05'},filters:initial.filters,
        });
      }
    }
  });
});
