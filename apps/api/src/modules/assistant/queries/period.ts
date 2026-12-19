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
const named = new RegExp('\\b(' + months.join('|') + ')(?: (?:de )?(20\\d{2}))?\\b', 'g');
const numericDate = /\b(?:\d{4}-\d{1,2}-\d{1,2}|\d{1,2}\/\d{1,2}\/\d{4})\b/g;
const invalid = 'Indica fechas válidas, por ejemplo del 01/02/2026 al 28/02/2026. Máximo 366 días.';

export function validPeriod(p: Period): boolean {
  return !!calendar(p.from, new Date()) && !!calendar(p.to, new Date()) &&
    p.to >= p.from && dayjs.utc(p.to).diff(dayjs.utc(p.from), 'day') < 366;
}

/** Opera con etiquetas de calendario. resolveRange aplica APP_TZ a los límites de SQL. */
export function parsePeriod(s: string, now: Date, base?: Period) {
  const d = dayjs.utc(dayKey(now));
  let span: Period | undefined;
  let against: Period | undefined;
  const compare = /\b(?:compara\w*|frente a|vs|versus|respecto|diferencia|variacion)\b/.test(s);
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
  const period = /\b(hoy|ayer|anteayer|antier|(?:esta|la) semana|semana (?:pasada|anterior)|este ano|ano (?:pasado|anterior)|este mes|mes (?:actual|anterior|pasado)|periodo anterior|el anterior)\b/.exec(s)?.[1];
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
      p = /pasado|anterior/.test(period) ? (compare ? base ?? month(d) : month(d.subtract(1, 'month'))) : month(d);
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
  return s.replace(numericDate, ' ').replace(named, ' ')
    .replace(/\b(20\d\d-\d\d|hoy|ayer|anteayer|antier|(?:esta|la) semana|semana (?:pasada|anterior)|este ano|ano (?:pasado|anterior)|este mes|mes (?:actual|anterior|pasado)|periodo anterior|el anterior|ultimos? \d+ (?:dias?|mes(?:es)?))\b/g, ' ');
}
