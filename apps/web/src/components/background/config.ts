export const modes = ['off', 'static', 'animated', 'interactive'] as const;
export type BackgroundMode = typeof modes[number];
export interface BackgroundPreferences {
  mode: BackgroundMode;
  intensity: number;
}

export const defaults: BackgroundPreferences = { mode: 'interactive', intensity: 65 };

export function readPreferences(value: unknown): BackgroundPreferences {
  if (!value || typeof value !== 'object') return defaults;
  const { mode, intensity } = value as Partial<BackgroundPreferences>;
  return {
    mode: mode && modes.includes(mode) ? mode : defaults.mode,
    intensity: typeof intensity === 'number' && Number.isFinite(intensity)
      ? Math.min(100, Math.max(0, Math.round(intensity))) : defaults.intensity,
  };
}

export function effectiveMode(mode: BackgroundMode, intensity: number, reduceMotion: boolean, forcedColors: boolean) {
  if (!intensity || mode === 'off' || forcedColors) return 'off';
  return reduceMotion ? 'static' : mode;
}

// La ruta modifica solo el velo. Las curvas mantienen su posición y su reloj.
export function sectionStrength(path: string) {
  switch (path.split('/')[1]) {
    case 'dashboard': return 1;
    case 'accounts': return 0.64;
    case 'settings': return 0.55;
    case 'login': return 0.52;
    case 'transactions': return 0.36;
    case 'analysis': return 0.26;
    default: return 0.32;
  }
}

export const graphics = {
  speed: 1,
  lightStrength: 0.78,
  brightness: { strand: 0.23, current: 0.53, node: 0.95, halo: 0.44 },
  pointerRadius: 190,
  parallax: 17,
  scrollTravel: 26,
  easing: 4.4,
  maxDelta: 0.05,
  quality: [
    { fps: 60, dpr: 2, pixels: 2_400_000, strands: 9, sparks: 2 },
    { fps: 60, dpr: 1.35, pixels: 1_450_000, strands: 5, sparks: 1 },
    { fps: 30, dpr: 1, pixels: 900_000, strands: 3, sparks: 1 },
  ],
} as const;

export type Quality = typeof graphics.quality[number];

export function pixelRatio(width: number, height: number, dpr: number, quality: Quality) {
  return Math.min(dpr, quality.dpr, Math.sqrt(quality.pixels / (width * height)));
}
