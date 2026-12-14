import { memo, useLayoutEffect, useRef } from 'react';
import { useLocation } from 'react-router-dom';
import { useUIStore } from '@/store/ui.store';
import { palette } from '@/theme/palette';
import { effectiveMode, graphics, sectionStrength, type BackgroundMode } from './config';
import { FlowEngine } from './engine';
import { useBackground, useForcedColors, useReducedMotion } from './preferences';
import css from './EcoBackground.module.css';

const Surface = memo(function Surface({ mode, accent }: { mode: Exclude<BackgroundMode, 'off'>; accent: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const engine = useRef<FlowEngine | null>(null);

  useLayoutEffect(() => {
    if (!canvas.current) return;
    const instance = new FlowEngine(canvas.current);
    engine.current = instance;
    return () => {
      instance.destroy();
      engine.current = null;
    };
  }, []);

  useLayoutEffect(() => engine.current?.configure(mode, accent), [mode, accent]);

  return <canvas ref={canvas} />;
});

export function EcoBackground() {
  const { pathname } = useLocation();
  const isDark = useUIStore((state) => state.isDark);
  const compact = useUIStore((state) => state.sidebarCollapsed);
  const { mode, intensity } = useBackground();
  const active = effectiveMode(mode, intensity, useReducedMotion(), useForcedColors());
  if (active === 'off') return null;

  const strength = intensity / 100 * sectionStrength(pathname) * (isDark ? 1 : graphics.lightStrength);
  return (
    <div className={css.stage} data-eco-background={active} data-panel={pathname.startsWith('/dashboard')}
      data-compact={compact} aria-hidden="true">
      <div className={css.art}>
        <Surface mode={active} accent={palette(isDark).accent} />
        <div className={css.fallback} />
      </div>
      <div className={css.veil} style={{ opacity: `calc(1 - ${strength} * var(--exposure, 1))` }} />
    </div>
  );
}
