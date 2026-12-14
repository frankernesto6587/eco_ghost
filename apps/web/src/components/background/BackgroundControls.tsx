import { useId } from 'react';
import { CircleOff, MousePointer2, Waves, Waypoints } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { modes } from './config';
import { useBackground, useForcedColors, useReducedMotion } from './preferences';
import css from './BackgroundControls.module.css';

const icons = { off: CircleOff, static: Waypoints, animated: Waves, interactive: MousePointer2 };

export function BackgroundControls() {
  const { t } = useTranslation();
  const id = useId();
  const { mode, intensity, update } = useBackground();
  const reduce = useReducedMotion();
  const forced = useForcedColors();
  const hint = forced && mode !== 'off' ? 'forced'
    : reduce && (mode === 'interactive' || mode === 'animated') ? 'reduced' : mode;
  const percentage = `${intensity}%`;
  const hintId = `${id}-hint`;

  return (
    <fieldset className={css.controls} aria-describedby={hintId}>
      <legend>{t('settings.background.title')}</legend>
      <div className={css.modes}>
        {modes.map((value) => {
          const Icon = icons[value];
          return (
            <label key={value}>
              <input type="radio" name={id} value={value} checked={value === mode}
                onChange={() => update({ mode: value })} />
              <span><Icon aria-hidden="true" size={16} />{t(`settings.background.${value}`)}</span>
            </label>
          );
        })}
      </div>
      <p id={hintId} aria-live="polite">{t(`settings.background.hints.${hint}`)}</p>
      <div className={css.intensity}>
        <label htmlFor={id}>{t('settings.background.intensity')}</label>
        <input type="range" name="backgroundIntensity" id={id} min="0" max="100"
          value={intensity} disabled={mode === 'off' || forced} aria-valuetext={percentage}
          onChange={(event) => update({ intensity: event.currentTarget.valueAsNumber })} />
        <span className={css.value} aria-hidden="true">{percentage}</span>
      </div>
    </fieldset>
  );
}
