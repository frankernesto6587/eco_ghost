import type { Model, Selection } from './configuration';

// Tarifas estándar en millonésimas de USD. El catálogo del operador no puede
// cambiar el destino, el modelo ni los precios de una clave de organización.
const models: readonly Model[] = [
  {
    id: 'eco.openai.transcribe',
    stage: 'speech',
    model: 'gpt-transcribe',
    url: 'https://api.openai.com/v1/audio/transcriptions',
    secondMicros: 75,
    timeoutMs: 60000,
    retries: 0,
  },
  {
    id: 'eco.openai.luna',
    stage: 'interpret',
    model: 'gpt-6-luna',
    url: 'https://api.openai.com/v1/chat/completions',
    inputMicros: 100000,
    outputMicros: 500000,
    timeoutMs: 45000,
    retries: 0,
  },
];

export const openAIModels = (credentialVersion: string): Model[] =>
  models.map((model) => ({ ...model, credentialVersion }));

export const reservedId = (id: string) => id.startsWith('eco.openai.');

export function isOpenAI(model: Model) {
  return (
    !!model.credentialVersion &&
    !model.key &&
    models.some(
      (expected) =>
        expected.id === model.id &&
        expected.stage === model.stage &&
        expected.url === model.url &&
        expected.model === model.model,
    )
  );
}

export function usesOpenAI(providers: unknown): boolean {
  return (
    !!providers &&
    typeof providers === 'object' &&
    Object.values(providers).some((id) => typeof id === 'string' && reservedId(id))
  );
}

export function withoutOpenAI(providers: unknown): Selection {
  const result: Selection = { speech: '', interpret: '', speechFallback: '', interpretFallback: '' };
  if (!providers || typeof providers !== 'object') return result;
  for (const stage of Object.keys(result) as (keyof Selection)[]) {
    const id: unknown = (providers as Record<string, unknown>)[stage];
    if (typeof id === 'string' && !reservedId(id)) result[stage] = id;
  }
  return result;
}
