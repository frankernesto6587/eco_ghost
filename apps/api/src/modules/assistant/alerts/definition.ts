import { createHmac } from 'node:crypto';
import * as dayjs from 'dayjs';
import { APP_TZ, dayKey } from '../../../common/date-range.util';
import { seal, unseal } from '../../telegram/telegram-crypto';
import { object, valid } from '../configuration';
import { calendar, cents, normalize } from '../operations';
import { currency } from '../capabilities';

export const alertTitles = {
  spending: 'Tope mensual de gastos', balance: 'Saldo bajo', budget: 'Consumo de presupuesto',
  debt: 'Vencimientos', collect: 'Cobro pendiente', pending: 'Solicitudes sin aprobar',
  cash: 'Diferencias de conciliación', anomaly: 'Posibles duplicados y anomalías', report: 'Informe personalizado',
};
export type AlertKind = keyof typeof alertTitles;
const weekdays = ['domingo', 'lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado'];
export type Schedule = { frequency: 'hourly'|'daily'|'weekly'|'monthly'|'once'; time: string; day?: number; date?: string };
export type AlertDefinition = {
  source: string; kind: AlertKind; schedule: Schedule; target?: string; entityId?: string;
  query?: string; amount?: number; currency?: string; personal?: boolean; percent?: number;
};

export function storeAlert(d: AlertDefinition) {
  const { source: _source, ...logical } = d;
  const definition = seal(d);
  const fingerprint = createHmac('sha256', process.env.TELEGRAM_DATA_KEY!).update('alert:' + JSON.stringify(logical)).digest('hex');
  return { definition, fingerprint };
}
export function loadAlert(value: string): AlertDefinition {
  const raw = unseal(value);
  valid(object(raw) && typeof raw.source === 'string' && typeof raw.kind === 'string' && Object.hasOwn(alertTitles, raw.kind) &&
    object(raw.schedule) && ['hourly','daily','weekly','monthly','once'].includes(String(raw.schedule.frequency)));
  return raw as unknown as AlertDefinition;
}

/** Iterar fechas civiles, no intervalos de 24 horas, evita desplazar la hora al cambiar APP_TZ de horario. */
export function nextOccurrence(s: Schedule, after: Date, first = false): Date | null {
  if (s.frequency === 'hourly') return new Date(after.getTime() + (first ? 0 : 3600_000));
  const today = dayKey(after);
  if (s.frequency === 'once' && s.date) {
    const when = dayjs.tz(s.date + ' ' + s.time, APP_TZ).toDate();
    return when > after ? when : null;
  }
  for (let i = 0; i < 63; i++) {
    const day = new Date(today + 'T12:00:00Z');
    day.setUTCDate(day.getUTCDate() + i);
    if ((s.frequency === 'weekly' || s.frequency === 'once') && day.getUTCDay() !== s.day) continue;
    if (s.frequency === 'monthly') {
      const last = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + 1, 0)).getUTCDate();
      if (day.getUTCDate() !== Math.min(s.day ?? 1, last)) continue;
    }
    const next = dayjs.tz(day.toISOString().slice(0, 10) + ' ' + s.time, APP_TZ).toDate();
    if (next > after) return next;
  }
  return null;
}

function scheduleOf(text: string, at: Date) {
  let value = text;
  const clock = /\b(?:a las?|a la)\s+(\d{1,2})(?::(\d{2}))?(?:\s*(am|pm))?\b/.exec(value);
  let hour = Number(clock?.[1] ?? 8);
  const minute = Number(clock?.[2] ?? 0);
  if (clock?.[3]) {
    valid(hour >= 1 && hour <= 12, 'Revisa la hora.');
    hour = hour % 12 + (clock[3] === 'pm' ? 12 : 0);
  }
  valid(hour < 24 && minute < 60 && !/a las?.*\d\d?:\d{1}(?:\D|$)/.test(value), 'Usa una hora válida en formato HH:mm.');
  if (clock) value = value.replace(clock[0], ' ');
  const schedule: Schedule = { frequency: clock ? 'daily' : 'hourly', time: String(hour).padStart(2, '0') + ':' + String(minute).padStart(2, '0') };
  const weekday = /\b(cada|los|el)\s+(domingo|lunes|martes|miercoles|jueves|viernes|sabado)s?\b/.exec(value);
  const date = /\b(?:el\s+)?(\d{4}-\d\d-\d\d|hoy|manana)\b/.exec(value);
  const monthly = /\b(?:el dia (\d{1,2}) de cada mes|cada mes(?: el dia (\d{1,2}))?|mensual(?:mente)?)\b/.exec(value);
  const weekly = /\b(?:cada semana|semanal(?:mente)?)\b/.exec(value);
  const daily = /\b(?:cada dia|todos los dias|diari[oa](?:mente)?)\b/.exec(value);
  if (weekday) {
    schedule.frequency = weekday[1] === 'el' ? 'once' : 'weekly';
    schedule.day = weekdays.indexOf(weekday[2]);
    value = value.replace(weekday[0], ' ');
  } else if (monthly) {
    schedule.frequency = 'monthly';
    schedule.day = Number(monthly[1] ?? monthly[2] ?? 1);
    valid(schedule.day >= 1 && schedule.day <= 31, 'Día de mes no válido.');
    value = value.replace(monthly[0], ' ');
  } else if (weekly) {
    schedule.frequency = 'weekly';
    schedule.day = 1;
    value = value.replace(weekly[0], ' ');
  } else if (daily) {
    schedule.frequency = 'daily';
    value = value.replace(daily[0], ' ');
  } else if (date && text.startsWith('recuerdame ')) {
    schedule.frequency = 'once';
    schedule.date = calendar(date[1], at);
    valid(schedule.date, 'Fecha de recordatorio no válida.');
    value = value.replace(date[0], ' ');
  }
  return { schedule, value: normalize(value) };
}

export function parseAlert(source: string, at = new Date()): AlertDefinition {
  valid(source.trim().length >= 4 && source.length <= 350 && !/[\x00-\x1f]/.test(source), 'Usa una frase de hasta 350 caracteres.');
  const { schedule, value } = scheduleOf(normalize(source).replace(/[.!?]+$/, ''), at);
  if (schedule.frequency === 'once' && !schedule.date) {
    const first = nextOccurrence(schedule, at);
    valid(first, 'Fecha de recordatorio no válida.');
    schedule.date = dayKey(first);
  }
  const body = value.replace(/^(avisame|alertame|recuerdame|enviame|mandame|programa)( cuando| si)?\s+/, '');
  const base = { source, schedule };
  const spend = /^(mis |los )?gastos(?: de (.+?))? (?:superan|superen|pasan de|pasen de|exceden|excedan|mayores a) (.+)$/.exec(body);
  const balance = /^(?:el )?saldo(?: de (.+?))? (?:baje de|baja de|menor a|por debajo de|inferior a) (.+)$/.exec(body);
  if (spend || balance) {
    const raw = (spend?.[3] ?? balance![2]).match(/^([\d,. ]+)\s+([a-z ]+)$/);
    const amount = cents(raw?.[1]);
    valid(raw && amount, 'Indica un importe y una moneda. Ejemplo · 50000 MN.');
    const code = /^pesos?$/.test(raw[2]) ? 'MN' : currency(raw[2]);
    return {
      ...base, kind: spend ? 'spending' : 'balance', target: spend?.[2] ?? balance?.[1],
      amount, currency: code, personal: spend?.[1] === 'mis ',
    };
  }
  if (schedule.frequency === 'hourly') schedule.frequency = 'daily';
  const person = /^cobrar(?:le)? a (.+)$/.exec(body);
  if (person) {
    valid(/(viernes|lunes|martes|miercoles|jueves|sabado|domingo|manana|hoy|\d{4}-\d\d-\d\d|cada|diario|semanal|mensual)/.test(normalize(source)),
      'Indica cuándo. Ejemplo · Recuérdame cobrarle a Carlos el viernes.');
    return { ...base, kind: 'collect', target: person[1] };
  }
  if (/\bpresupuestos?\b/.test(body)) {
    const percent = Number(/(\d+)\s*%/.exec(body)?.[1] ?? 80);
    valid(percent >= 1 && percent <= 100, 'Usa un porcentaje entre 1 y 100.');
    const target = /\bpresupuesto de (.+?)(?=\s+(?:lleg|alcanz|super|pas|se agote|al \d)|$)/.exec(body)?.[1];
    return { ...base, kind: 'budget', percent, target };
  }
  if (/anomali|duplicad|inusual/.test(body)) return { ...base, kind: 'anomaly' };
  if (/conciliaci|descuadre|diferencia.*caja/.test(body)) return { ...base, kind: 'cash' };
  if (/solicitudes|sin aprobar|aprobaciones/.test(body)) return { ...base, kind: 'pending' };
  if (/vencimiento|deudas.*venc|cobros pendientes/.test(body)) return { ...base, kind: 'debt' };
  valid(!/superen|superan|por debajo|baje de|importe|^cobrar/.test(body), 'No entiendo el umbral. Indica la cuenta o categoría, el importe y la moneda.');
  const query = body.replace(/^(?:un |el )?(?:resumen|informe)(?: de )?/, '').trim() || 'resumen';
  return { ...base, kind: 'report', query };
}
