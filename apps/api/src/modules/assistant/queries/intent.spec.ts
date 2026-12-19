import { Catalog, cleaned, context, Context, plan } from './intent';
import { consolidationCurrency } from './consolidation';
import { Clarify, parsePeriod } from './period';
import { convert, descendants } from './reports';

const now = new Date('2026-03-21T16:00:00Z');
const categories = [
  {id:'a',name:'Ocio',parentId:null},
  {id:'b',name:'Gimnasio',parentId:'a'},
  {id:'c',name:'Tenis',parentId:'b'},
];
const data: Catalog = {
  account:[{id:'x',name:'Caja',currency:'MN',isActive:true}],
  category:categories, except:categories, project:[{id:'p',name:'Casa'}],
  tag:[{id:'t',name:'Vacaciones'}],author:[{id:'u',name:'Ana'}],person:[{id:'z',name:'Pedro'}],
};
const parse = (s:string, prior?:Context) => plan(cleaned(s),now,data,{gym:'Gimnasio'},prior);

describe('gastos consolidados en una moneda de informe', () => {
  const question = '¿Cuánto gasté el mes pasado en total en dólares, teniendo en cuenta lo que gasté en moneda nacional con las tasas de cambio?';
  const report = { side: 'EXPENSE', reportCurrency: 'USD' };
  it('usa todo el mes anterior y separa destino de filtro nativo', () => {
    expect(parse(question)).toEqual({
      kind: 'spend', dated: true, range: { from: '2026-02-01', to: '2026-02-28' }, filters: report,
    });
    expect(consolidationCurrency(question)).toBe('USD');
    expect(consolidationCurrency(cleaned(question))).toBe('USD');
  });
  it.each([
    '¿Cuánto gasté en dólares incluyendo los gastos en pesos cubanos?',
    'Cuánto gastamos en USD contando lo pagado en moneda nacional',
    'Mis gastos de enero en todas las monedas convertidos a USD',
    'Mis gastos convertidos a USD',
    'Gastos en USD con las tasas de cambio',
    'Dime cuánto gasté en dólares tomando en cuenta lo que pagué en pesos y euros',
    'Conviérteme los gastos del mes pasado a dólares',
    '¿Cuánto gasté en total en dólares, convirtiendo también lo que gasté en pesos?',
    'Gastos del mes pasado a dólares',
    '¿Cuánto gasté en total en dólares, teniendo en cuenta las tasas de cambio?',
  ])('no usa la moneda de presentación como origen en %s', (text) => {
    expect(consolidationCurrency(text)).toBe('USD');
    expect(parse(text)?.filters).toEqual(report);
  });
  it.each([
    ['¿Cuánto gasté el mes pasado en MN convertido a USD?', 'MN', 'USD'],
    ['Gastos de CUP a dólares', 'MN', 'USD'],
    ['Convierte a USD mis gastos en MN del mes pasado', 'MN', 'USD'],
    ['Gastos en moneda nacional convertidos en euros', 'MN', 'EUR'],
    ['Gastos en USD expresados en moneda nacional', 'USD', 'MN'],
    ['Gastos en MLC pasados a USDT', 'MLC', 'USDT'],
  ])('conserva la moneda original si se especifica en %s', (text, source, target) => {
    expect(consolidationCurrency(text)).toBe(target);
    expect(parse(text)?.filters).toEqual({ side: 'EXPENSE', reportCurrency: target, currency: source });
  });
  it('conserva los filtros por cuenta, categoría, usuario y período de comparación', () => {
    expect(parse('Gastos en la cuenta Caja, categoría Ocio, usuario Ana convertidos a USD')?.filters)
      .toEqual({ ...report, account:'x', category:'a', author:'u' });
    expect(parse('Gastos de gimnasio convertidos a USD')?.filters).toEqual({ ...report, category:'b' });
    expect(parse('Compara los gastos convertidos a USD este mes con el mes pasado')).toMatchObject({
      kind:'spend', filters:report, range:{ from:'2026-03-01', to:'2026-03-31' },
      compare:{ from:'2026-02-01', to:'2026-02-28' },
    });
    const account = { id:'caja-mn', name:'Caja MN', currency:'MN', isActive:false };
    const q = plan(cleaned('Gastos en la cuenta Caja MN convertidos a USD'), now,
      { ...data, account:[...data.account, account] }, {});
    expect(q?.filters).toEqual({ ...report, account:account.id, currency:'MN' });
  });
  it.each([
    '¿Cuánto gasté el mes pasado en dólares?',
    'Gastos en USD',
    'Gastos solo en dólares',
    '¿Cuánto gasté en total en USD?',
    'Gastos en dólares sin convertir',
    'Mis gastos en USD nativos',
  ])('mantiene importes nativos en %s', (text) => {
    expect(consolidationCurrency(text)).toBeUndefined();
    expect(parse(text)?.filters).toEqual({ side:'EXPENSE', currency:'USD' });
  });
  it('solo hereda la conversión en el seguimiento del mismo gasto', () => {
    const last = context(parse(question));
    expect(last?.filters).toEqual(report);
    expect(parse('¿Y este mes?', last)).toMatchObject({
      kind:'spend', filters:report, range:{ from:'2026-03-01', to:'2026-03-31' },
    });
    const filtered = context(parse('Gastos en pesos convertidos a USD'));
    expect(parse('¿Y este mes?', filtered)?.filters).toEqual({ ...report, currency: 'MN' });
    expect(parse('¿Cuánto gasté en USD?', last)?.filters).toEqual({ side:'EXPENSE', currency:'USD' });
    expect(parse('¿Y solo en MN?', last)?.filters).toEqual({ side:'EXPENSE', currency:'MN' });
    expect(() => parse('¿Y en euros?', last)).toThrow(Clarify);
    expect(parse('¿Cuánto ingresé?', last)?.filters).not.toHaveProperty('reportCurrency');
    expect(parse('¿A qué tasa compré dólares?', last)?.kind).toBe('rate');
    expect(context({ ...last, kind:'rate' })).toBeUndefined();
    expect(context({ ...last, filters:{ reportCurrency:'XXX' } })).toBeUndefined();
    expect(context({ ...last, filters:{ ...report, side:'INCOME' } })).toBeUndefined();
  });
  it.each([
    'Gastos convertidos',
    'Gastos en MN convertidos',
    'Gastos en dólares y pesos con las tasas de cambio',
    'Gastos convertidos a USD o EUR',
    'Gastos en euros y pesos convertidos a USD',
    'Gastos en MN convertidos a dólares canadienses',
    'Gastos convertidos a CAD',
    'Gastos convertidos a USD a tasa 500',
    'Gastos convertidos a USD con una tasa de cambio de 400',
    'Gastos del mes pasado en USD con la tasa de hoy',
    'Gastos en total teniendo en cuenta lo que gasté en moneda nacional con las tasas de cambio',
  ])('pide precisar un destino o alcance dudoso en %s', (text) => {
    expect(() => consolidationCurrency(text)).toThrow(Clarify);
    expect(() => parse(text)).toThrow(Clarify);
  });
  it('no acepta cuentas ni autores inexistentes ni inventa conversiones para otras herramientas', () => {
    expect(() => parse('Gastos de la cuenta Oculta convertidos a USD')).toThrow(Clarify);
    expect(() => parse('Gastos de usuario Desconocido convertidos a USD')).toThrow(Clarify);
    expect(() => parse('Gastos en dólares y en moneda nacional')).toThrow(/una moneda por vez/);
    expect(consolidationCurrency('¿A qué tasa compré USD?')).toBeUndefined();
    expect(consolidationCurrency('Si cambio 500 USD a MN a tasa 400')).toBeUndefined();
    expect(consolidationCurrency('Registra gastos convertidos a USD')).toBeUndefined();
  });
});

describe('consultas locales en español',()=>{
  it.each([
    ['Las tejas que compré ayer, ¿cuánto me costaron?', 'tejas'],
    ['El costo de las tejas que compré ayer, ¿cuánto fue?', 'tejas'],
    ['Dime cuánto me costaron las tejas ayer', 'tejas'],
    ['¿A cuánto salió cada teja ayer?', 'teja'],
    ['¿Cuánto costó cada teja que compré ayer?', 'teja'],
    ['¿Cuánto pagué por las tejas ayer?', 'tejas'],
    ['Las tejas que compré ayer, dime cuánto costaron', 'tejas'],
    ['¿Cuánto costaron las 12 tejas ayer?', '12 tejas'],
  ])('identifica la compra y fecha de %s', (text,subject)=>{
    expect(parse(text)).toMatchObject({kind:'purchase',subject,range:{from:'2026-03-20',to:'2026-03-20'}});
  });
  it('resuelve el dictado «cuánto gasten» solo como consulta y comprueba el catálogo',()=>{
    expect(parse('¿Cuánto gasten ocio este mes?')).toEqual(parse('¿Cuánto gasté en ocio este mes?'));
    expect(cleaned('Registra cuánto gasten mañana')).toBe('registra cuanto gasten manana');
    expect(() => parse('¿Cuánto gasten Superdesconocido este mes?')).toThrow(Clarify);
  });
  it('mantiene solo contexto tipado en la secuencia y el alias',()=>{
    const first=parse('¿Cuánto gasté en ocio este mes?')!;
    expect(first).toMatchObject({kind:'spend',filters:{category:'a'},range:{from:'2026-03-01',to:'2026-03-31'}});
    const last=parse('¿Y el mes pasado?',context(first))!;
    expect(last).toMatchObject({kind:'spend',filters:{category:'a'},range:{from:'2026-02-01',to:'2026-02-28'}});
    const largest=parse('¿Cuál fue el mayor gasto?',context(last))!;
    expect(largest).toMatchObject({kind:'largest',filters:{category:'a'},range:last.range});
    expect(parse('Excluye el gimnasio',context(largest))).toMatchObject({kind:'largest',filters:{category:'a',except:'b'}});
    expect(parse('gastos de gym ayer')).toMatchObject({kind:'spend',filters:{category:'b'},range:{from:'2026-03-20'}});
    expect(context({...first,filters:{sql:'select'}})).toBeUndefined();
    expect(context({...first,filters:{currency:'XXX'}})).toBeUndefined();
    expect(parse('¿Cuánto tengo disponible?',context(last))).toMatchObject({kind:'accounts',dated:false,filters:{}});
  });
  it.each([
    ['amanecer y gastos de hoy y 5 días atrás','2026-03-16'],
    ['con cuánto amanecí los últimos 5 días','2026-03-17'],
    ['¿Con cuánto amanecí los últimos cinco días?','2026-03-17'],
    ['tabla del amanecer de hoy y seis días atrás','2026-03-15'],
    ['amanecer y gastos de hoy','2026-03-21'],
  ])('cuenta días de apertura sin repetir hoy en %s',(text,from)=>{
    expect(parse(text)).toMatchObject({kind:'opening',range:{from,to:'2026-03-21'}});
  });
  it.each([
    ['¿Cuál fue el importe de los ingresos ayer?', 'income'],
    ['¿Cuánto fue el valor de mis transferencias?', 'transfer'],
    ['¿Cuál fue el saldo de cada cuenta ayer?', 'accounts'],
    ['¿Quién me debe dinero?', 'owed'],['¿Cuánto he cambiado este mes?','exchange'],
    ['¿A qué tasa promedio compré dólares?', 'rate'],['¿Qué cuentas tienen saldo negativo?','negative'],
    ['¿Cómo ha evolucionado mi patrimonio?', 'wealth'],['¿Qué operaciones tengo pendientes de aprobar?','queue'],
    ['¿Cómo quedarían mis cuentas si gasto 500 dólares?', 'simSpend'],
    ['¿Qué pasa si pago todas mis deudas pendientes?', 'simPay'],
    ['¿Cuánto podría gastar este mes según mis hábitos?', 'habits'],
    ['¿Cómo quedaría mi presupuesto si reduzco los gastos de ocio un 10%?', 'simReduce'],
    ['¿Qué efecto tendría si cambio 500 USD a MN a tasa 400?', 'simFx'],
    ['¿Con cuánto dinero amanecí hoy sin contar los gastos registrados hoy?', 'opening'],
    ['¿Con cuánto dinero amanecí hoy?', 'opening'],['saldo al amanecer','opening'],
    ['cuánto tenía al empezar el día sin contar operaciones registradas hoy','opening'],
    ['¿Cómo van mis presupuestos?', 'budget'],['¿Qué gastos son recurrentes?', 'recurring'],
    ['¿Dónde puedo ahorrar?', 'saving'],['¿Qué gastos están sin categoría?', 'quality'],
    ['¿Cómo evolucionan mis gastos?', 'trend'], ['¿Cuánto le debo a Pedro?', 'owing'],
    ['gastos últimos 7 días','spend'], ['resumen ayer','summary'],['ingresos mes pasado','income'],
  ])('identifica %s',(s,kind)=>expect(parse(s)?.kind).toBe(kind));
  it('resuelve campos reales, fechas, moneda y subárboles',()=>{
    expect(parse('gastos en la cuenta Caja, categoría Ocio, etiqueta Vacaciones, proyecto Casa, usuario Ana en MN')).toMatchObject({
      filters:{currency:'MN',account:'x',category:'a',tag:'t',project:'p',author:'u'},
    });
    expect(parse('¿Cuánto gasté comparado con el mes anterior?')).toMatchObject({
      range:{from:'2026-03-01'},compare:{from:'2026-02-01',to:'2026-02-28'},
    });
    expect(parsePeriod('del 01/02/2026 al 14/02/2026', now).span).toEqual({from:'2026-02-01',to:'2026-02-14'});
    expect(parsePeriod('compara febrero de 2026 vs enero de 2026',now).against).toEqual({from:'2026-01-01',to:'2026-01-31'});
    expect(parsePeriod('compara ayer vs hoy',now).against).toEqual({from:'2026-03-21',to:'2026-03-21'});
    expect(descendants(data.category,'a')).toEqual(['a','b','c']);
  });
  it.each(['gastos en cine','gastos en cuenta oculta','gastos del 30/02/2026','gastos últimos 500 días',
    'gastos MN y USD','¿Cómo quedaría mi presupuesto si reduzco los gastos de ocio?',
    '¿Qué efecto tendría un cambio de moneda a determinada tasa?', 'si cambio 500 USD a 300 MN',
    'si gasto 1 USD y 2 USD','gastos pendientes y rechazados','gastos de más de 100 USD',
    'amanecer y gastos de hoy y 7 días atrás','amanecí los últimos 8 días','saldo al amanecer este mes',
    'si gasto 500','si cambio 500 MN a USD','si cambio 50 USD a MN a tasa 0',
    '¿Y el mes pasado?', 'si pago 100 de todas mis deudas pendientes'])('solicita aclaración para %s',s=>{
    expect(()=>parse(s)).toThrow(Clarify);
  });
  it('no inventa reglas ni acepta texto de escritura como consulta',()=>{
    for(const s of ['3000 gym','gasté 3000','aprueba todo','anota gasto 200 MN','SELECT * FROM transactions']) expect(parse(s)).toBeNull();
    expect(convert(1001,'2.5')).toBe(2503);
    expect(convert(50000,'400')).toBe(20000000);
    expect(()=>convert(2147483647,'2')).toThrow(Clarify);
  });
});
