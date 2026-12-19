import * as dayjs from 'dayjs';
import { dayKey, resolveRange } from '../../../common/date-range.util';
import { calendar } from '../operations';

export class Clarify extends Error {}
export type Period = { from: string; to: string };
const day = (d: dayjs.Dayjs) => d.format('YYYY-MM-DD');
const month = (d: dayjs.Dayjs) => ({ from: day(d.startOf('month')), to: day(d.endOf('month')) });
export const current = (now: Date) => month(dayjs.utc(dayKey(now)));
export function previous(p: Period): Period {
  const r = resolveRange(p.from, p.to);
  return { from: r.prevFromLabel, to: r.prevToLabel };
}

const months = 'enero febrero marzo abril mayo junio julio agosto septiembre octubre noviembre diciembre'.split(' ');
const named = new RegExp('\\b(' + months.join('|') + ')(?: (?:del? )?(20\\d{2}))?\\b', 'g');
const reminder = new RegExp('(?:[,.]\\s*)?\\b(?:ya )?estamos en (?:el mes de )?' + named.source + '(?: ya)?\\b', 'g');
const monthLabel = new RegExp('(?:[,.]\\s*)?' + named.source + '[,.]?', 'g');
export const monthToDate = /\b(?:(?:lo que va (?:del|de(?: este)?) mes(?: en curso)?|(?:este )?mes en curso)(?: hasta hoy)?|(?:este mes|mes actual) hasta hoy)\b/;
const relative = /\b(?:hoy|ayer|anteayer|antier|(?:esta|la) semana|semana (?:pasada|anterior)|este ano|ano (?:pasado|anterior)|este mes|mes (?:actual|anterior|pasado)|periodo anterior|el anterior)\b/g;
const numericDate = /\b(?:\d{4}-\d{1,2}-\d{1,2}|\d{1,2}\/\d{1,2}\/\d{4})\b/g;
const invalid = 'Indica fechas válidas, por ejemplo del 01/02/2026 al 28/02/2026. Máximo 366 días.';
const inconsistent = 'Las fechas no coinciden. Indica un solo mes con su año o pide una comparación.';

export function validPeriod(p: Period): boolean {
  return !!calendar(p.from, new Date()) && !!calendar(p.to, new Date()) &&
    p.to >= p.from && dayjs.utc(p.to).diff(dayjs.utc(p.from), 'day') < 366;
}

function checkMonth(s: string, pattern: RegExp, expected: dayjs.Dayjs) {
  for (const m of s.matchAll(pattern)) {
    if (months.indexOf(m[1]) !== expected.month() || (m[2] && +m[2] !== expected.year())) throw new Clarify(inconsistent);
  }
}

/** Opera con etiquetas de calendario. resolveRange aplica APP_TZ a los límites de SQL. */
export function parsePeriod(s: string, now: Date, base?: Period) {
  const d = dayjs.utc(dayKey(now));
  let span: Period | undefined;
  let against: Period | undefined;
  const compare = /\b(?:compara\w*|frente a|vs|versus|respecto|diferencia|variacion)\b/.test(s);
  // «Estamos en diciembre ya» confirma el calendario local. Solo se puede
  // retirar del texto cuando coincide con el mes y el año de la organización.
  checkMonth(s, reminder, d);
  const throughToday = monthToDate.test(s);
  s = s.replace(reminder, ' este mes ').replace(monthToDate, 'este mes');
  const periods = [...new Set(s.match(relative) ?? [])];
  const period = periods[0];
  const thisMonth = periods.some(p => p === 'este mes' || p === 'mes actual');
  const lastMonth = periods.some(p => p === 'mes pasado' || p === 'mes anterior');
  if (thisMonth || lastMonth) {
    if ((!compare && thisMonth && lastMonth) ||
        periods.some(p => !p.includes('mes') && !(compare && (p === 'el anterior' || p === 'periodo anterior'))) ||
        /\bultimos? \d+\b/.test(s)) throw new Clarify(inconsistent);
    // «El mes pasado, diciembre» en enero se refiere al año anterior.
    if (!compare) {
      checkMonth(s, named, thisMonth ? d : d.subtract(1, 'month'));
      s = s.replace(named, ' ');
      if (/\b(?:este mes|mes actual|mes pasado|mes anterior) del? 20\d\d\b/.test(s)) throw new Clarify(inconsistent);
    }
  }
  const dates = [...s.matchAll(numericDate)].map(m => calendar(m[0], now));
  if (dates.length > 2 || dates.some(x => !x)) throw new Clarify(invalid);
  if (dates[0]) span = {
    from: dates[0], to: dates[1] ?? (/\bdesde\b/.test(s) ? day(d) : dates[0]),
  };
  const matches = [...s.matchAll(named)];
  if (matches.length > (compare ? 2 : 1) || matches.length && span) throw new Clarify(invalid);
  for (const m of matches) {
    const date = d.date(1).year(Number(m[2] ?? d.year())).month(months.indexOf(m[1]));
    if (span) against = month(date);
    else span = month(date);
  }
  const iso = /\b(20\d\d-\d\d)\b(?!-)/.exec(s);
  if (iso && !span) {
    if (!calendar(iso[1] + '-01', now)) throw new Clarify(invalid);
    span = month(dayjs.utc(iso[1] + '-01'));
  }
  const last = /\bultimos? (\d{1,4}) (dias?|mes(?:es)?)\b/.exec(s);
  const days = [...new Set(s.match(/\b(hoy|ayer|anteayer|antier)\b/g) ?? [])];
  if (days.length>2 || days.length>1 && (!compare || span || last)) throw new Clarify(invalid);
  if (last) {
    if (+last[1] < 1 || span) throw new Clarify(invalid);
    if (last[2].startsWith('dia')) span = { from: day(d.subtract(+last[1] - 1, 'day')), to: day(d) };
    else span = { from: day(d.subtract(+last[1] - 1, 'month').startOf('month')), to: day(d.endOf('month')) };
  } else if (period) {
    let p: Period;
    if (period.includes('semana')) {
      const monday = d.subtract((d.day() + 6) % 7 + (/pasada|anterior/.test(s) && !compare ? 7 : 0), 'day');
      p = { from: day(monday), to: day(monday.add(6, 'day')) };
    } else if (period.includes('ano')) {
      const year = period === 'este ano' || compare ? d : d.subtract(1, 'year');
      p = { from: day(year.startOf('year')), to: day(year.endOf('year')) };
    } else if (period.includes('mes')) {
      p = thisMonth ? month(d) : compare ? base ?? month(d) : month(d.subtract(1, 'month'));
      if (throughToday) p.to = day(d);
      if (compare && thisMonth && lastMonth) against = month(d.subtract(1, 'month'));
    } else if (period.endsWith('anterior')) {
      p = compare ? base ?? month(d) : previous(base ?? month(d));
    } else {
      p = { from: calendar(period, now)!, to: calendar(period, now)! };
    }
    if (days.length===2) against = {from:calendar(days[1],now)!,to:calendar(days[1],now)!};
    if (span) {
      if (!compare || against) throw new Clarify(invalid);
      against = span;
    }
    span = p;
  } else if (!span && /\b(?:desde|hasta|semana|trimestre|ano|ultimos?|meses|20\d\d)\b/.test(s)) {
    throw new Clarify(invalid);
  }
  if ((span && !validPeriod(span)) || (against && !validPeriod(against))) throw new Clarify(invalid);
  return { span, compare, against };
}

export function removePeriod(s: string) {
  return s.replace(reminder, ' ').replace(monthToDate, ' ').replace(numericDate, ' ').replace(monthLabel, ' ')
    .replace(relative, ' ').replace(/\b(20\d\d-\d\d|ultimos? \d+ (?:dias?|mes(?:es)?))\b/g, ' ');
}
