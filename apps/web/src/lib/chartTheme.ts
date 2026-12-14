import type { palette } from '@/theme/palette';

export type EcoChartTokens = ReturnType<typeof palette>;
export const MONO_FONT = 'ui-monospace, monospace';

/** Los colores personalizados de categoría se mantienen en el editor. */
export function categoryColor(index: number, tokens: EcoChartTokens): string {
  return tokens.categorical[index % tokens.categorical.length];
}
