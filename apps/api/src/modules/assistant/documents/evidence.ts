import type { CurrencyCode } from '@ecoghost/shared';
import { cents, money, normalize } from '../operations';

type Item = {
  page: number;
  concept: string;
  quantity?: number;
  measure?: string;
  unitCents?: number;
  amountCents?: number;
};

export type DocumentEvidence = {
  summary: string;
  detail: string;
  totalCents?: number;
  totalPage?: number;
  currency?: CurrencyCode;
  ocr: boolean;
  pages: number;
  lines: Item[];
  warnings: string[];
  verified: boolean;
};

const limits = { pages: 20, chars: 120_000, rows: 2000, row: 400, items: 60, summary: 145, detail: 850 };
const incomplete = 'Lectura limitada. Revisa el PDF completo.';
const ambiguous = 'Hay un importe ambiguo o no válido. Comprueba los separadores de miles y decimales.';
const missing = 'No encontré un total explícito e inequívoco.';
const multiple = 'Hay varias monedas. Separa los importes por moneda antes de compararlos.';
const unknown = 'No identifico una moneda inequívoca. El signo $ por sí solo no basta.';
const mismatch = 'Los importes no cuadran. Revisa cantidades, precios, impuestos y descuentos.';
const noConcept = 'No identifiqué conceptos seguros. Indica la descripción con tus palabras.';
const omitted = 'Hay posibles partidas que no pude verificar. Revisa el desglose en el original.';
const corroborated = 'Interpreté el separador del total como miles porque coincide con la suma exacta de las partidas.';

// Solo se emiten palabras del vocabulario local. Una fila desconocida no se convierte
// en una nota libre, aunque contenga una palabra de compra y una cifra válida.
const products = `
  cabilla acero hierro varilla tubo malla chapa perfil aluminio cemento arena piedra gravilla
  bloque ladrillo losa teja hormigón mortero yeso madera tabla puerta ventana vidrio pintura
  esmalte barniz brocha rodillo impermeabilizante cerámica azulejo piso baldosa plomería
  llave grifo válvula codo unión conexión manguera tubería bomba sanitario inodoro lavabo
  tornillo tuerca clavo alambre disco herramienta taladro pegamento silicona cable interruptor
  tomacorriente enchufe bombillo lámpara luz batería panel inversor motor equipo refrigerador
  ventilador aire acondicionado repuesto pieza filtro neumático aceite gasolina diésel combustible
  transporte flete envío entrega acarreo carga descarga montaje instalación reparación mantenimiento
  limpieza construcción albañilería carpintería electricidad soldadura mano obra servicio material
  alquiler arrendamiento hospedaje alojamiento comida alimento almuerzo cena desayuno pan café leche
  refresco cerveza bebida fruta arroz frijol azúcar pollo carne pescado cerdo huevo queso agua gas
  detergente jabón ropa calzado medicina medicamento consulta tratamiento gimnasio matrícula internet
  teléfono recarga computadora monitor teclado ratón impresora cargador software licencia suscripción
  publicidad impresión papel tinta caja bolsa saco paquete botella galón litro metro kilo kilogramo
`.trim().split(/\s+/);
const terms = new Map<string, string>();
const roots = new Map<string, string>();
for (const word of products) {
  const plural = word + (/[aeioué]$/.test(word) ? 's' : 'es');
  for (const variant of [word, plural]) {
    terms.set(normalize(variant), variant);
    roots.set(normalize(variant), normalize(word));
  }
}
for (const word of 'de del el la los las y con para por en a compra venta suministro entrega local general eléctrico eléctrica negro blanco gris roja rojo fino fina grueso gruesa corrugado corrugada galvanizado galvanizada PVC LED'.split(' ')) {
  terms.set(normalize(word), word);
}
function concept(raw: string) {
  const words = raw.replace(/^de /, '').split(' ');
  if (raw.length > 90 || words.length > 9 || !words.some(w => roots.has(w)) || words.some(w => !terms.has(w))) return;
  const label = words.map(w => terms.get(w)).join(' ');
  return label[0].toUpperCase() + label.slice(1);
}

const currencyPattern = /[€₮]|(?<![a-z])(?:cup|mn|m\.n\.?|pesos? cubanos?|moneda nacional|usd|dolar(?:es)?(?: estadounidenses?)?|usdt|mlc|eur|euros?|us\$)(?![a-z])/g;
const unsupported = /[£¥]|(?<![a-z])(?:mxn|cop|ars|cad|dop|brl|btc|clp|gbp|cny|rub|(?:pesos?|dolares?) (?:mexicanos?|dominicanos?|argentinos?|chilenos?|canadienses?|colombianos?))(?![a-z])/;
function currencies(text: string, found: Set<CurrencyCode>) {
  return text.replace(currencyPattern, token => {
    found.add(/^(?:cup|mn|m\.n|peso|moneda)/.test(token) ? 'MN'
      : /^eur|€/.test(token) ? 'EUR' : /^(?:usdt|₮)$/.test(token) ? 'USDT' : token === 'mlc' ? 'MLC' : 'USD');
    return ' ';
  }).replace(/[$|:]/g, ' ').replace(/\s+/g, ' ').trim();
}
export function documentCurrencies(text: string) {
  const normalized = normalize(text);
  const codes = new Set<CurrencyCode>();
  currencies(normalized, codes);
  return { codes, invalid: unsupported.test(normalized) };
}

function amount(raw: string) {
  // cents reconoce 90,700.00 y 90.700,00. Una sola puntuación con tres
  // cifras a su derecha se deja sin resolver, incluso si parece un millar.
  if (/^\d[\d,. ]{0,18}$/.test(raw)) return cents(raw);
}

const totalLabel = /^(?:(?:gran |importe |monto |valor )?total(?: (?:general|final|neto|facturado|pagado|a pagar|de la factura|de la compra|a cobrar))?|a pagar|importe(?: pagado)?|monto(?: pagado)?|amount due)\b/;
const label = /^(?:concepto|descripcion|detalle|articulo|producto|servicio facturado)\b[ .-]*/;
const control = /[\p{Cf}\u0000-\u0008\u000b-\u001f\u007f]/u;
const skip = /(?:https?:|www\.|@|[<>]|\b(?:iban|swift|pin|tarjeta|cliente|titular|beneficiario|vendedor|cajer[oa]|telefono de|cuenta|banco|direccion|correo|firma|identidad|contacto|clave|token|password|ignora\w*|aprueba\w*|instrucc\w*|prompt|sistema|system|ignore|assistant|ejecuta\w*|paga\w* a)\b)/;
const contact = /^(?:tel(?:efono)?s?|movil|celular|fax|nif|nit|ci|c\.i\.?|nombre|direccion|ref(?:erencia)? de pago)\b[\s.:#-]*(?:\+|\(|\d)/;
const metadata = /^(?:serie|folio|factura|comprobante|proforma|ticket|recibo|fecha|hora|pagina|pag|pedido|orden|subtotal|sub total|vuelto|cambio|efectivo recibido)\b|^(?:n[º°]|nro\.?|no\.)\s*#?\s*\d+$|^\d+ (?:de|\/) \d+$/;
const possiblePrice = /\d[.,\d]*$/;
const itemUnits = /\b(?:uds?|unid|unidades?|pza?s?|u|kg|g|ml|l|m|m2|m3)\b\.?/g;
const unclearRow = 'Una fila no distingue precio unitario de importe.';
type Columns = { numbered: boolean; layout: 'priceFirst' | 'quantityFirst' | 'quantityTotal' | 'totalOnly' | 'unclear' };

function header(row: string): Columns | undefined {
  if (/\d/.test(row)) return;
  const count = row.search(/\b(?:cantidad|cant|qty)\b/);
  const price = row.search(/\b(?:precio|unitario|p\.? ?(?:u|unit))\b/);
  const total = row.search(/\b(?:importe|total|subtotal)\b/);
  if ((price < 0 && total < 0) || (count < 0 && !/\b(?:producto|descripcion|articulo|concepto|detalle)\b/.test(row))) return;
  const numbered = /^(?:codigo|cod|n[º°]|no\b|nro|ref\b|sku|#)/.test(row);
  // No confundir el precio de catálogo ni columnas intermedias con subtotales.
  if (total < 0 || total < count || total < price || /\b(?:iva|dto|descuento|impuesto)\b/.test(row))
    return { numbered, layout: 'unclear' };
  if (count < 0) return { numbered, layout: price < 0 ? 'totalOnly' : 'unclear' };
  return { numbered, layout: price < 0 ? 'quantityTotal' : price < count ? 'priceFirst' : 'quantityFirst' };
}

// Solo juntar miles separados por espacios dentro de una celda delimitada.
// En texto corrido «4 500» también puede ser cantidad y precio.
function rowText(source: string) {
  return source.split(/\||\t+| {2,}/).map(cell => {
    const value = normalize(cell);
    return /^\d{1,3}(?: \d{3})+[.,]\d{1,2}$/.test(value) ? value.replace(/ /g, '') : value;
  }).join(' ').trim().replace(/\s+/g, ' ');
}

// Se admiten filas «concepto importe», «cantidad concepto precio importe»
// y «concepto cantidad × precio = importe». No se divide el total de la factura.
function parseItem(raw: string, page: number, warn: Set<string>, columns?: Columns): Item | undefined {
  if (columns?.numbered) raw = raw.replace(/^(?:\d{1,8}|[a-z]{1,6}-?\d{1,8})[.)]? +/, '');
  else raw = raw.replace(/^\d{1,3}[.)] +/, '');
  const labeled = label.test(raw);
  const body = raw.replace(label, '').replace(/\bu\.?m\.?\b/g, ' ').replace(/\b(\d+(?:[.,]\d+)?)(?=kg\b|uds?\b|m\b|ml\b)/g, '$1 ');
  const measures = body.match(itemUnits) ?? [];
  const s = body.replace(/\b\d+(?:[.,]\d+)?\s*(?:mm|cm)\b/g, ' ')
    .replace(itemUnits, ' ').replace(/(\d)\s*[x×*]\s*(?=\d)/g, '$1 x ')
    .replace(/[=×*]/g, ' ').replace(/\s+/g, ' ').trim();
  const parts = s.split(' ');
  const figures = parts.filter(p => /^\d/.test(p));
  const name = concept(parts.filter(w => !/^\d/.test(w) && w !== 'x' && w !== '-').join(' '));
  if (!name || (!figures.length && !labeled)) return;
  const row: Item = { page, concept: name };
  if (!figures.length) return row;
  const multiplication = /[×*]|\bx\b|\d\s*x\s*\d/.test(raw);
  if (columns?.layout === 'unclear' || (columns && !multiplication &&
      figures.length !== ({ totalOnly: 1, quantityTotal: 2, priceFirst: 3, quantityFirst: 3 })[columns.layout])) {
    warn.add(unclearRow);
    return row;
  }
  if (columns?.layout === 'priceFirst' && figures.length === 3) [figures[0], figures[1]] = [figures[1], figures[0]];
  const [first, second, third] = figures.map(amount);
  if (!first || figures.length > 3 || parts.includes('-') || measures.length > 1) {
    warn.add(ambiguous);
    return row;
  }
  const measured = measures[0] && measures[0].replace(/\.$/, '');
  if (figures.length === 1) {
    if (parts.at(-1) === figures[0] && !measured) row.amountCents = first;
    else if ((parts[0] === figures[0] || measured) && first <= 1_000_000) {
      row.quantity = first / 100;
      if (measured) row.measure = measured;
    }
    return row;
  }
  if (!second || (figures.length === 3 && !third) || first > 1_000_000 || parts.at(-1) !== figures.at(-1)) {
    warn.add(ambiguous);
    return row;
  }
  if (figures.length === 2 && !multiplication) {
    if (columns?.layout === 'quantityTotal') {
      if (measured) row.measure = measured;
      return { ...row, quantity: first / 100, amountCents: second };
    }
    warn.add(unclearRow);
    return row;
  }
  const subtotal = first * second / 100;
  if (!Number.isInteger(subtotal) || subtotal > 2147483647 || (third && subtotal !== third)) {
    warn.add(mismatch);
    return row;
  }
  if (measured) row.measure = measured;
  return { ...row, quantity: first / 100, unitCents: second, amountCents: subtotal };
}

function describe(line: Item, currency?: string) {
  const { page, concept, quantity, unitCents, amountCents } = line;
  const factor = quantity ? ' · ' + quantity + (line.measure ? ' ' + line.measure : '') +
    (unitCents ? ' × ' + money(unitCents) : '') : '';
  const total = amountCents ? (unitCents ? ' = ' : ' · ') + money(amountCents) + (currency ? ' ' + currency : '') : '';
  return 'Pág. ' + page + ' · ' + concept + factor + total;
}

function bounded(parts: string[], separator: string, limit: number) {
  let result = '';
  for (const part of parts) {
    const next = result ? result + separator + part : part;
    if (next.length > limit - 2) return result + ' …';
    result = next;
  }
  return result;
}

export function evidence(pages: string[], ocr: boolean): DocumentEvidence {
  const warnings = new Set<string>();
  if (ocr) warnings.add('Texto leído por OCR. Comprueba cifras y conceptos en el original.');
  if (pages.length > limits.pages) warnings.add(incomplete);
  const codes = new Set<CurrencyCode>();
  const lines: Item[] = [];
  const totals = new Map<number, number>();
  const possibleThousands = new Map<number, number>();
  let rows = 0, budget = limits.chars, invalidCurrency = false;
  read: for (let i = 0; i < Math.min(pages.length, limits.pages); i++) {
    const page = pages[i];
    if (page.length > budget) { warnings.add(incomplete); break; }
    budget -= page.length;
    let columns: Columns | undefined;
    let nextTotal = false;
    for (const source of page.split(/\r\n?|\n/)) {
      if (++rows > limits.rows) { warnings.add(incomplete); break read; }
      const afterLabel = nextTotal;
      nextTotal = false;
      if (source.length > limits.row) { warnings.add(incomplete); continue; }
      if (control.test(source)) { warnings.add(incomplete); continue; }
      if (!source.trim()) continue;
      const raw = rowText(source);
      if (skip.test(raw) || contact.test(raw)) continue;
      invalidCurrency ||= unsupported.test(raw);
      const row = currencies(raw, codes);
      const layout = header(row);
      if (layout) { columns = layout; continue; }
      const labelMatch = totalLabel.exec(row);
      if (labelMatch || (afterLabel && /^[\d., ]+$/.test(row))) {
        const tail = row.slice(labelMatch?.[0].length ?? 0).replace(/^[ …=]+/, '').replace(/^\.{2,}\s*/, '');
        if (!tail) { nextTotal = labelMatch?.[0].includes('total') ?? false; continue; }
        const value = amount(tail);
        if (value) {
          totals.set(value, i + 1);
        } else {
          const candidate = /^[1-9]\d{0,2}([.,])\d{3}(?:\1\d{3})?$/.test(tail)
            ? amount(tail.replace(/[.,]/g, '')) : undefined;
          if (candidate) possibleThousands.set(candidate, i + 1);
          else warnings.add(ambiguous);
        }
        continue;
      }
      const item = parseItem(row, i + 1, warnings, columns);
      if (item) {
        if (lines.length === limits.items) { warnings.add(incomplete); break read; }
        lines.push(item);
      } else if (!metadata.test(row) && possiblePrice.test(row)) warnings.add(omitted);
    }
  }

  if (codes.size > 1) warnings.add(multiple);
  if (!codes.size || invalidCurrency) warnings.add(unknown);
  const currency = codes.size === 1 && !invalidCurrency ? [...codes][0] : undefined;
  if (!lines.length) warnings.add(noConcept);
  const canSum = !!currency && lines.length > 0 && !warnings.has(omitted) && !warnings.has(incomplete) &&
    lines.every(l => l.amountCents !== undefined);
  const sum = canSum ? lines.reduce((n, l) => n + l.amountCents!, 0) : undefined;
  // El único dato que se puede desambiguar es el total. Nunca se usa otra
  // cifra ambigua ni el importe comunicado por el usuario para justificarlo.
  if (possibleThousands.size) {
    if (sum && possibleThousands.size === 1 && possibleThousands.has(sum) &&
        (!totals.size || (totals.size === 1 && totals.has(sum))) &&
        !warnings.has(mismatch) && !warnings.has(ambiguous)) {
      totals.set(sum, possibleThousands.get(sum)!);
      warnings.add(corroborated);
    } else warnings.add(ambiguous);
  }
  if (!totals.size) warnings.add(missing);
  if (totals.size > 1) warnings.add('Hay totales distintos en el documento. Indica cuál corresponde.');
  const explicit = totals.size === 1 && !warnings.has(ambiguous) && !warnings.has(incomplete) &&
    !invalidCurrency && codes.size <= 1 ? [...totals.keys()][0] : undefined;
  if (sum !== undefined && explicit && sum !== explicit) warnings.add(mismatch);
  const totalCents = warnings.has(mismatch) ? undefined : explicit;
  const verified = !!totalCents && sum === totalCents;
  if (totalCents && !verified) warnings.add('No pude verificar el total con el desglose.');
  if (codes.size > 1 || invalidCurrency) for (const line of lines) {
    delete line.amountCents;
    delete line.unitCents;
  }
  const summary = bounded([...new Set(lines.map(l => l.concept))], ', ', limits.summary);
  const detail = bounded(lines.map(line => describe(line, currency)), '\n', limits.detail);
  return {
    summary, detail, ocr, pages: pages.length, lines, verified, warnings: [...warnings],
    ...(currency && { currency }),
    ...(totalCents && { totalCents, totalPage: totals.get(totalCents) }),
  };
}

const questionWords = new Set((
  'el la los las un una unas unos uno de del en a al por para con y o que cual cuales cuanto cuanta cuantos cuantas ' +
  'costo costaron cuesta cuestan vale valen valio valieron importe precio precios valor pago pague pagamos sale salen ' +
  'salio salieron tiene tienen tenia tenian hay habia es son fue fueron era eran compro compre compramos figura figuran ' +
  'cada x por unidad unidades unitario unitaria unitarios unitarias articulo articulos producto productos partida partidas ' +
  'mi mis me nos ese esa este esta todos todas esos esas estas estos ahi segun dentro documento pdf adjunto factura archivo ' +
  'ticket recibo comprobante dame dime muestra muestrame indica indicame puedes favor saber quiero necesito ver'
).split(' '));
const measures: Record<string, string> = {
  kg: 'kilo', kilogramo: 'kilo', kilogramos: 'kilo', g: 'gramo', gramos: 'gramo',
  m: 'metro', l: 'litro', ml: 'mililitro', mililitros: 'mililitro',
};
function token(word: string) {
  return Object.hasOwn(measures, word) ? measures[word] : roots.get(word) ?? word;
}

function priceDetails(d: DocumentEvidence, question: string): string[] {
  // Un nombre o calificativo desconocido debe impedir la selección, no
  // desaparecer y convertir la pregunta en una consulta sobre todos los productos.
  const cleaned = question.replace(/\bpor pieza\b/g, ' ');
  const targets = cleaned.split(/[^a-z0-9]+/).filter(w => w && !questionWords.has(w)).map(token);
  const matches = d.lines.filter(line => {
    const words = normalize(line.concept).split(' ').map(token);
    if (line.measure) words.push(token(line.measure));
    return targets.every(w => words.includes(w));
  });
  if (!matches.length) return ['No identifiqué esa partida en el PDF. Indica el concepto tal como aparece.'];
  if (!targets.length && matches.length > 1 && !/\b(?:partidas|articulos|productos|precios|cada (?:partida|articulo|producto))\b/.test(question)) {
    return ['Hay varias partidas en el PDF. Indica de cuál necesitas el precio.'];
  }
  let unavailable = false;
  const details = matches.map(line => {
    const item = describe(line, d.currency);
    if (line.unitCents) return item;
    if (line.amountCents && line.quantity) {
      const avg = line.amountCents * 100 / Math.round(line.quantity * 100);
      if (Number.isInteger(avg)) return item + ' · Promedio por unidad ' + money(avg) + (d.currency ? ' ' + d.currency : '');
    }
    unavailable = true;
    return item;
  });
  const result = [bounded(details, '\n', 2200)];
  if (unavailable) result.push('Faltan cantidades o precios para verificar el coste unitario.');
  return result;
}

export function answerDocument(d: DocumentEvidence, text: string): string {
  if (text.length > 700) return 'Acorta la pregunta e indica el dato del PDF que necesitas.';
  const question = normalize(text);
  if (/\b(?:cuantas paginas|numero de paginas)\b/.test(question)) return 'Páginas del PDF · ' + d.pages;
  const result: string[] = [];
  const description = /\b(?:descripcion|conceptos?|motivo)\b/.test(question);
  const specific = question.split(/[^a-z]+/).some(w => roots.has(w));
  const unit = /\b(?:unidad|unitari[oa]s?|cada|cuantos|cuantas|por pieza)\b/.test(question) ||
    (specific && /\b(?:cuanto|importe|valor|precio|costo|pague|por|y)\b/.test(question)) ||
    (!/\b(?:total|todo|toda|recibo completo)\b/.test(question) &&
      /\b(?:precios?|costo|costaron|cuestan?|valen?|salio|salieron|pague por|a cuanto)\b/.test(question));
  const compare = /\b(?:compara\w*|coincid\w*|cuadr\w*|diferencia|igual a)\b/.test(question)
    || /\b(?:son|suma)\s*\d/.test(question);
  if (description && !unit && d.summary) result.push('Descripción sugerida · ' + d.summary);
  const total = d.totalCents ? money(d.totalCents) + (d.currency ? ' ' + d.currency : '') : undefined;
  if (!unit && total) {
    result.push('Total del PDF · ' + total + (d.totalPage ? ' · pág. ' + d.totalPage : ''));
    if (d.verified) result.push('La suma de las partidas coincide con el total.');
  }
  if (compare && unit) {
    result.push('Para comparar, indica el importe del comprobante completo. Los precios se consultan por concepto.');
  } else if (compare) {
    const codes = new Set<CurrencyCode>();
    const raw = currencies(question.replace(/[?¿!¡]/g, ''), codes);
    const amounts = raw.replace(/\.$/, '').split(/\s+/).filter(part => /\d/.test(part));
    const value = amounts.length === 1 && amount(amounts[0]);
    if (!value || !d.totalCents || !d.currency || unsupported.test(question) ||
        /[+−\-/(]/.test(raw) ||
        codes.size > 1 || (codes.size === 1 && !codes.has(d.currency))) {
      result.push('Para comparar necesito un importe y un total claros en la misma moneda.');
    } else {
      const delta = d.totalCents - value;
      result.push(delta === 0 ? 'El importe coincide.' :
        'Diferencia (PDF menos importe indicado) · ' + money(delta) + ' ' + d.currency);
    }
  } else if (unit) {
    result.push(...priceDetails(d, question));
  } else if (d.detail) {
    result.push(d.detail);
  }
  result.push(...d.warnings);
  return result.join('\n') || 'Necesito un comprobante con conceptos e importes legibles.';
}
