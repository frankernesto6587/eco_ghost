import { useSyncExternalStore } from 'react';
import { create } from 'zustand';
import { defaults, readPreferences, type BackgroundPreferences } from './config';

const key = 'ecoghost_background';

function load() {
  try {
    return readPreferences(JSON.parse(localStorage.getItem(key) ?? 'null'));
  } catch {
    return defaults;
  }
}

// El deslizador solo notifica a la capa y a su propio control.
export const useBackground = create<BackgroundPreferences & {
  update: (change: Partial<BackgroundPreferences>) => void;
}>((set, get) => ({
  ...load(),
  update(change) {
    const next = readPreferences({ ...get(), ...change });
    try {
      localStorage.setItem(key, JSON.stringify(next));
    } catch {
      // La preferencia sigue disponible en memoria si el navegador deniega el almacenamiento.
    }
    set(next);
  },
}));

function mediaPreference(query: string) {
  const media = window.matchMedia(query);
  const subscribe = (notify: () => void) => {
    media.addEventListener('change', notify);
    return () => media.removeEventListener('change', notify);
  };
  return { subscribe, matches: () => media.matches };
}

const reduced = mediaPreference('(prefers-reduced-motion: reduce)');
const forced = mediaPreference('(forced-colors: active)');

export const useReducedMotion = () => useSyncExternalStore(reduced.subscribe, reduced.matches);
export const useForcedColors = () => useSyncExternalStore(forced.subscribe, forced.matches);
