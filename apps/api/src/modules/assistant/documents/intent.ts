import type { TelegramFile } from '../../telegram/telegram-update';
import { cents, normalize } from '../operations';
import { DocumentEvidence, documentCurrencies } from './evidence';

export function isPdf(file?: TelegramFile) {
  return !!file && (file.mime_type?.toLowerCase() === 'application/pdf' || /\.pdf$/i.test(file.file_name ?? ''));
}

// Una petición de exportar un informe como PDF sigue siendo una consulta analítica.
export function receiptIntent(text: string) {
  const t = normalize(text);
  const documentWord = (/\b(?:pdf|pe de efe|documento|archivo|adjunto|comprobante)\b/.test(t)
    || /\b(?:el|esa|la|este|aquel|del|ese|esta) (?:recibo|factura|ticket|facturita)\b/.test(t))
    && !/\b(?:en|como|a|un) (?:formato )?pdf\b/.test(t);
  const newPayment = /^(?:\d[\d.,]* |(?:pague|registra\w*|anota\w*|gaste|cobre|apunta\w*)\b)/.test(t)
    && !/\b(?:pdf|documento|archivo|adjunto|comprobante|que te (?:mande|envie))\b/.test(t);
  const doc = documentWord && !newPayment;
  const description = /\b(?:descripci(?:on|ones)|describir|conceptos?|notas?|detalle|desglose|detalla\w*|resumen del gasto|desglos\w*)\b/.test(t);
  const pending = /\b(?:pendientes?|aprobacion|aprobar|solicitud|bandeja|por revisar)\b/.test(t);
  const associate = /\b(?:agreg\w*|pon(?:le|lo)?|anad\w*|usa(?:lo|la|r)?|asocia\w*|vincula\w*|corresponde|(?:es )?para (?:el|la|las|los)|es para|es pa|ponerl[oa]|completa\w*|inclu\w*)\b/.test(t);
  const expense = /\b(?:gasto|compra|movimiento|pago)\b/.test(t);
  const preview = (description && (pending || (expense && associate))) || (pending && associate && (doc || expense));
  const brief = /^(?:[¿¡]?\s*)?(?:y )?(?:que (?:dice|compre|incluye|importe tiene)|cuanto (?:da|suma|es en total)|(?:dime |dame |cual es )?(?:el |los )?(?:total|subtotal|desglose|conceptos|detalles|precios)|desglosa(?:lo)?|resumelo)[?.! ]*$/.test(t);
  const continuation = !newPayment && (preview || brief || /\b(?:cada (?!mes|dia|ano|semana|domingo|lunes|martes|miercoles|jueves|viernes|sabado)|unidad|unitario|unitaria|partidas?|por pieza|desglosalo|cuadra con|coincide con|cuanto suma|y el total|y en total|que compre|cual es el total)\b/.test(t)
    || (description && (associate || /\b(?:dame|sugiere|propon|recomienda|hazme)\b/.test(t))));
  const forbidden = /\b(?:aprueba\w*|apruebalo|autoriza\w*|rechaza\w*|borra\w*|elimina\w*|pagalo|registra\w*|anota(?:lo)?|ejecuta\w*|ignora\w*)\b/.test(t)
    || /\b(?:no|nunca|tampoco)\b/.test(t) && preview;
  const correction = /^(?:(?:perdon|corrijo|correccion|me equivoque|eran?|son|es|quise decir|el importe es|el total es)[ ,]+)*\d[\d ,.]{0,18}(?:\s*(?:cup|mn|usd|eur|usdt|mlc|pesos(?: cubanos)?|dolares|euros))?[.! ]*$/.test(t);
  return { doc, preview, continuation, forbidden, correction };
}

// Un millar hablado como «90.700» solo se acepta si coincide con el total
// inequívoco del documento. Nunca se utiliza para crear o cambiar un importe.
export function corroborate(d: DocumentEvidence, text: string): string | undefined {
  if (!d.totalCents || !d.currency || !d.summary) {
    return 'Necesito un PDF con conceptos, moneda y un total inequívoco para identificar el gasto.';
  }
  const t = normalize(text).replace(/^\/documento(?:@\w+)?\s*/, '');
  const { codes, invalid } = documentCurrencies(t);
  if (invalid || codes.size > 1 || (codes.size && !codes.has(d.currency)))
    return 'La moneda indicada no coincide con la del PDF. Revisa el comprobante.';
  const numbers = t.match(/\d+(?:(?:[.,]| (?=\d{3}\b))\d+)*(?: mil(?: \d+)?)?/g) ?? [];
  if (numbers.length > 1 || /[-+×*/−]|\b(?:menos|mas|o bien|salvo)\b/.test(t) || t.length > 700)
    return 'Indica un único importe del gasto pendiente para comparar con el PDF.';
  let value = numbers[0];
  if (!value) {
    // Solo aceptar una cantidad en letras si se reconoce completa.
    const spoken = t.match(/\b(?:un[ao]?|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce|trece|catorce|quince|dieci\w+|veinti\w+|veinte|treinta|cuarenta|cincuenta|sesenta|setenta|ochenta|noventa|cien(?:to)?|\w+cientos|quinientos|mil|y)\b/g);
    if (!spoken || spoken.every(word => /^(?:un[ao]?|y)$/.test(word))) return;
    value = spoken.join(' ').replace(/^y | y$/g, '');
  }
  if (/^\d{1,3}[.,]\d{3}$/.test(value)) value = value.replace(/[.,]/, '');
  if (cents(value) !== d.totalCents) return 'El importe indicado no coincide con el total del PDF. Revisa la cifra antes de vincularlo.';
}
