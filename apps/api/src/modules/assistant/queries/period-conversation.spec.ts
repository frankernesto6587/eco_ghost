import * as dayjs from 'dayjs';
import { APP_TZ, parseEntryDate } from '../../../common/date-range.util';
import { Catalog, cleaned, plan } from './intent';
import { Clarify, parsePeriod, removePeriod } from './period';

const now = parseEntryDate('2026-12-19');
const elapsed = { from: '2026-12-01', to: '2026-12-19' };
const full = { from: '2026-12-01', to: '2026-12-31' };
const data: Catalog = {
  account: [], category: [{ id: 'gym', name: 'Gimnasio', parentId: null }],
  author: [], except: [], person: [], project: [], tag: [],
};

describe('períodos conversacionales de Eco', () => {
  it.each([
    'Y este mes hasta hoy',
    'este mes en curso. Estamos en diciembre ya.',
    'mes en curso, ya estamos en diciembre de 2026',
    'mes actual hasta hoy',
    'en lo que va del mes',
    'en lo que va de mes',
    'lo que va de este mes',
    'este mes en curso hasta hoy',
    'lo que va de este mes en curso hasta hoy',
  ])('acota hasta hoy «%s» aunque la consulta anterior fuera de noviembre', (text) => {
    expect(parsePeriod(cleaned(text), now, { from: '2026-11-01', to: '2026-11-30' }))
      .toEqual({ span: elapsed, compare: false, against: undefined });
  });

  it.each([
    'este mes en curso. Estamos en diciembre ya.',
    'este mes en curso, diciembre del 2026',
  ])('conserva el filtro cuando el dictado vuelve a mencionar el mes en «%s»', (dates) => {
    const text = cleaned('Los gastos de gimnasio de ' + dates);
    expect(removePeriod(text).trim()).toBe('los gastos de gimnasio de');
    expect(plan(text, now, data, {})).toMatchObject({
      kind: 'spend', range: elapsed, filters: { category: 'gym' },
    });
  });

  it.each(['este mes', 'este mes, diciembre', 'mes actual, diciembre del 2026'])(
    'conserva el mes natural completo para «%s»', (text) => {
      expect(parsePeriod(text, now).span).toEqual(full);
    },
  );

  it('usa el calendario local al cambiar de año y valida un mes previo sin año explícito', () => {
    const midnight = dayjs.tz('2027-01-01 00:00', APP_TZ);
    expect(parsePeriod('lo que va del mes', midnight.subtract(1, 'second').toDate()).span).toEqual(full);
    expect(parsePeriod('lo que va del mes', midnight.toDate()).span)
      .toEqual({ from: '2027-01-01', to: '2027-01-01' });
    expect(parsePeriod('el mes pasado, diciembre', midnight.toDate()).span).toEqual(full);
    expect(() => parsePeriod('este mes en curso. estamos en diciembre ya', midnight.toDate())).toThrow(Clarify);
  });

  it('respeta la comparación solicitada aun cuando uno de los períodos sea parcial', () => {
    expect(parsePeriod('compara lo que va del mes con el mes pasado', now)).toEqual({
      span: elapsed, compare: true, against: { from: '2026-11-01', to: '2026-11-30' },
    });
    expect(parsePeriod('compara este mes con noviembre', now)).toEqual({
      span: full, compare: true, against: { from: '2026-11-01', to: '2026-11-30' },
    });
  });

  it.each([
    'este mes en curso. estamos en noviembre ya',
    'este mes en curso, diciembre de 2025',
    'este mes del 2025',
    'el mes pasado, diciembre',
    'este mes o el mes pasado',
    'lo que va del mes y ayer',
    'este mes hasta hoy y los ultimos 3 dias',
    'este mes en curso, del 01/11/2026 al 30/11/2026',
  ])('pide aclarar períodos incompatibles en «%s»', (text) => {
    expect(() => parsePeriod(text, now)).toThrow(Clarify);
  });
});
