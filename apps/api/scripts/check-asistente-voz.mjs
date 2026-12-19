// Prueba opcional contra un ASR local compatible. Solo se usan seis notas sintéticas en español.
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { CompatibleProvider } from '../dist/modules/assistant/providers.js';
import { splitIntents } from '../dist/modules/assistant/orchestrator.js';
import { normalize } from '../dist/modules/assistant/operations.js';

const [folder, port, model] = process.argv.slice(2);
if (!folder || !/^\d{1,5}$/.test(port) || Number(port) > 65535 || !model) {
  throw new Error('Uso · node scripts/check-asistente-voz.mjs carpeta puerto modelo');
}

const cases = [
  ['¿Cuánto dinero tengo disponible?', 'consulta', [/\bdinero\b/, /\bdisponible\b/]],
  ['¿Cuánto gasté en comida este mes?', 'consulta', [/\bgaste\b/, /\bcomida\b/, /\beste mes\b/]],
  [
    'Tres mil de gimnasio y setecientos de agua.',
    'registro',
    [/\b(?:tres mil|3[. ,]?000)\b/, /\bgimnasio\b/, /\b(?:setecientos|700)\b/, /\bagua\b/],
  ],
  [
    'Registra ochocientos de comida y dime cuánto gasté este mes.',
    'mixta',
    [/\b(?:ochocientos|800)\b/, /\bcomida\b/, /\bgaste\b/, /\beste mes\b/],
  ],
  ['¿Con cuánto dinero amanecí hoy?', 'consulta', [/\bdinero\b/, /\bamaneci\b/, /\bhoy\b/]],
  [
    'Cambié cien dólares por cuarenta mil pesos.',
    'registro',
    [/\bcambie\b/, /\b(?:cien|100) dolares\b/, /\b(?:cuarenta mil|40[. ,]?000) pesos\b/],
  ],
];
const client = new CompatibleProvider();
const endpoint = { model, url: 'http://127.0.0.1:' + port + '/v1/audio/transcriptions', timeoutMs: 60000 };
for (const [i, [reference, expected, facts]] of cases.entries()) {
  const file = join(folder, 'p' + i + '.ogg');
  if ((await stat(file)).size > 1024 * 1024) throw new Error('Muestra demasiado grande');
  const bytes = await readFile(file);
  const start = performance.now();
  try {
    const text = await client.transcribe(endpoint, bytes);
    const { reads, writes } = splitIntents(text);
    const route = reads.length ? (writes ? 'mixta' : 'consulta') : 'registro';
    const matches = facts.every((pattern) => pattern.test(normalize(text)));
    const ok = matches && route === expected;
    if (!ok) process.exitCode = 1;
    console.log(JSON.stringify({ i, reference, route, matches, ok, ms: Math.round(performance.now() - start) }));
  } finally {
    bytes.fill(0);
  }
}
