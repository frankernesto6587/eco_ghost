import { execFile } from 'node:child_process';
import { performance } from 'node:perf_hooks';

const limits = {
  bytes: 4 * 1024 * 1024,
  pages: 20,
  ocrPages: 4,
  textBytes: 128 * 1024,
  edge: 1800,
  concurrent: 2,
  durationMs: 35_000,
};

const messages = {
  INVALID: 'Necesito un PDF válido, sin cifrar y con el texto accesible.',
  LIMIT: 'El PDF supera los límites de lectura. Prueba con menos páginas o un archivo más pequeño.',
  BUSY: 'Estoy leyendo otros documentos. Vuelve a intentarlo en unos segundos.',
  UNAVAILABLE: 'El lector local de PDF no está disponible. Prueba más tarde.',
  UNREADABLE: 'No pude leer todas las páginas del PDF. Envía una copia más clara o con texto seleccionable.',
};

export class PdfReadError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code]);
  }
}

type Reader = 'pdfinfo' | 'pdftotext' | 'pdftoppm' | 'tesseract';
let active = 0;

// Las herramientas leen stdin y escriben stdout. No heredan secretos, nombres
// de archivo ni rutas controladas por el remitente. enosys deniega los sockets.
function run(tool: Reader, args: string[], input: Buffer, maxBuffer: number, deadline: number): Promise<Buffer> {
  const remaining = Math.floor(deadline - performance.now());
  if (remaining <= 0) throw new PdfReadError('LIMIT');
  const processes = [
    '--as=402653184', '--cpu=8', '--fsize=0', '--core=0', '--nofile=64', '--',
    'enosys', '-s', 'socket', '-s', 'connect', '-s', 'io_uring_setup', '--',
    tool, ...args,
  ];
  return new Promise((resolve, reject) => {
    const child = execFile('prlimit', processes, {
      encoding: 'buffer', shell: false, cwd: '/', maxBuffer,
      timeout: Math.min(remaining, 10_000), killSignal: 'SIGKILL',
      env: { PATH: '/usr/bin:/bin', LANG: 'C', HOME: '/nonexistent', OMP_THREAD_LIMIT: '1' },
      ...(process.getuid?.() === 0 && { uid: 65534, gid: 65534 }),
    }, (err, out, stderr) => {
      // Nunca registrar ni propagar texto, errores del archivo o argumentos del proceso.
      const malformed = /Syntax Error|Internal Error/i.test(stderr.toString('utf8'));
      stderr.fill(0);
      if (!err && !malformed) return resolve(out);
      out.fill(0);
      if (err?.killed || err?.signal || err?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        return reject(new PdfReadError('LIMIT'));
      }
      if (err?.code === 'ENOENT' || err?.code === 'EACCES' || err?.code === 126 || err?.code === 127) {
        return reject(new PdfReadError('UNAVAILABLE'));
      }
      reject(new PdfReadError(tool === 'tesseract' ? 'UNREADABLE' : 'INVALID'));
    });
    // Poppler puede cerrar stdin antes de consumir toda una entrada inválida.
    child.stdin?.on('error', () => undefined).end(input);
  });
}

function decode(buffer: Buffer) {
  try {
    return new TextDecoder('utf-8', {fatal: true}).decode(buffer);
  } catch {
    throw new PdfReadError('UNREADABLE');
  } finally {
    buffer.fill(0);
  }
}

async function scan(data: Buffer, page: number, deadline: number) {
  // Una sola página gris en memoria. El tope de bytes también cubre páginas
  // de proporciones extremas, independientemente de sus dimensiones declaradas.
  const image = await run('pdftoppm', [
    '-f', String(page), '-l', String(page), '-singlefile', '-gray', '-scale-to', String(limits.edge), '-',
  ], data, (limits.edge + 1) ** 2 + 128, deadline);
  try {
    if (!image.length) throw new PdfReadError('UNREADABLE');
    return decode(await run('tesseract', [
      'stdin', 'stdout', '-l', 'spa', '--dpi', '200', '--psm', '6', '-c', 'preserve_interword_spaces=1',
    ], image, limits.textBytes, deadline)).trim();
  } finally {
    image.fill(0);
  }
}

export async function readPdf(data: Buffer): Promise<{pages: string[]; ocr: boolean}> {
  if (data.length > limits.bytes) throw new PdfReadError('LIMIT');
  if (!data.subarray(0, 5).equals(Buffer.from('%PDF-')) ||
      !/%%EOF\s*$/.test(data.subarray(-1024).toString('latin1'))) throw new PdfReadError('INVALID');
  if (active >= limits.concurrent) throw new PdfReadError('BUSY');
  active++;
  try {
    const deadline = performance.now() + limits.durationMs;
    const info = decode(await run('pdfinfo', ['-'], data, 32 * 1024, deadline));
    const counts = [...info.matchAll(/^Pages:[ \t]+(\d+)[ \t]*$/gm)];
    const encryption = [...info.matchAll(/^Encrypted:[ \t]+(.+)$/gm)];
    if (counts.length !== 1 || encryption.length !== 1 || encryption[0][1].trim() !== 'no') {
      throw new PdfReadError('INVALID');
    }
    const count = Number(counts[0][1]);
    if (!count) throw new PdfReadError('INVALID');
    if (count > limits.pages) throw new PdfReadError('LIMIT');
    const text = decode(await run('pdftotext', [
      '-layout', '-enc', 'UTF-8', '-eol', 'unix', '-f', '1', '-l', String(count), '-', '-',
    ], data, limits.textBytes, deadline));
    const pages = text.split('\f');
    if (pages.length === count + 1 && !pages[count].trim()) pages.pop();
    if (pages.length !== count) throw new PdfReadError('UNREADABLE');
    const empty = pages.flatMap((p, i) => /[\p{L}\p{N}]/u.test(p) ? [] : [i]);
    if (empty.length > limits.ocrPages) throw new PdfReadError('LIMIT');
    let size = 0;
    for (const i of empty) pages[i] = await scan(data, i + 1, deadline);
    for (let i = 0; i < pages.length; i++) {
      pages[i] = pages[i].trim();
      if (!/[\p{L}\p{N}]/u.test(pages[i])) throw new PdfReadError('UNREADABLE');
      size += Buffer.byteLength(pages[i]);
      if (size > limits.textBytes) throw new PdfReadError('LIMIT');
    }
    return { pages, ocr: empty.length > 0 };
  } catch (error) {
    if (error instanceof PdfReadError) throw error;
    throw new PdfReadError('UNAVAILABLE');
  } finally {
    active--;
  }
}
