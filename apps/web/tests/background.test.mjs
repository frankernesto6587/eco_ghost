import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createServer } from 'vite';

// Usa la misma resolución de TypeScript que la app, sin servidor HTTP, sockets ni vigilancia.
const vite = await createServer({
  configFile: false,
  server: { middlewareMode: true, watch: null, ws: false, hmr: false },
  optimizeDeps: { noDiscovery: true },
});
after(() => vite.close());

const { defaults, readPreferences, effectiveMode, sectionStrength, graphics, pixelRatio } =
  await vite.ssrLoadModule('/src/components/background/config.ts');
const { FlowEngine } = await vite.ssrLoadModule('/src/components/background/engine.ts');
const { palette } = await vite.ssrLoadModule('/src/theme/palette.ts');

test('las preferencias corruptas no bloquean la carga y el porcentaje queda entre 0 y 100', () => {
  for (const invalid of [null, 'off', [], { mode: 'otro', intensity: '80' }, { intensity: Number.NaN }]) {
    assert.deepEqual(readPreferences(invalid), defaults);
  }
  assert.deepEqual(readPreferences({ mode: 'animated', intensity: -1 }), { mode: 'animated', intensity: 0 });
  assert.deepEqual(readPreferences({ mode: 'static', intensity: 130 }), { mode: 'static', intensity: 100 });
});

test('el movimiento reducido fija el fondo y los colores forzados o la intensidad nula lo ocultan', () => {
  for (const mode of ['interactive', 'animated', 'static']) {
    assert.equal(effectiveMode(mode, 100, false, false), mode);
    assert.equal(effectiveMode(mode, 100, true, false), 'static');
    assert.equal(effectiveMode(mode, 100, false, true), 'off');
    assert.equal(effectiveMode(mode, 0, false, false), 'off');
  }
  assert.equal(effectiveMode('off', 100, true, false), 'off');
});

test('el velo es más tenue en el panel que en tablas, análisis y formularios', () => {
  for (const path of ['/transactions', '/analysis', '/settings', '/login', '/onboarding', '/other']) {
    assert.ok(sectionStrength(path) < sectionStrength('/dashboard'));
  }
});

test('el presupuesto de píxeles limita todas las calidades incluso en un monitor 4K', () => {
  for (const level of graphics.quality) {
    for (const [w, h, dpr] of [[390, 844, 3], [1440, 900, 1], [3840, 2160, 2]]) {
      const ratio = pixelRatio(w, h, dpr, level);
      assert.ok(ratio > 0 && ratio <= Math.min(dpr, level.dpr));
      assert.ok(w * h * ratio ** 2 <= level.pixels + 1);
    }
  }
});

// Un reloj manual permite simular pausas largas y cambios de frecuencia sin temporizadores.
function environment(t, supported = true) {
  const pending = new Map();
  let time = 1000;
  let id = 0;
  let draws = 0;
  const noop = () => {};
  const ctx = {
    createRadialGradient: () => ({ addColorStop: noop }),
    clearRect: () => { draws++; },
    setTransform: (scale) => { ctx.scaleX = scale; },
    beginPath: noop, moveTo: noop, bezierCurveTo: noop, stroke: noop,
    lineTo: noop, arc: noop, fill: noop, save: noop, restore: noop, translate: noop, scale: noop, fillRect: noop,
  };
  const canvas = Object.assign(new EventTarget(), {
    clientWidth: 390, clientHeight: 844, dataset: {}, getContext: () => supported ? ctx : null,
  });
  globalThis.window = Object.assign(new EventTarget(), { devicePixelRatio: 3, scrollY: 0 });
  globalThis.document = Object.assign(new EventTarget(), { hidden: false });
  globalThis.requestAnimationFrame = (callback) => {
    pending.set(++id, callback);
    return id;
  };
  globalThis.cancelAnimationFrame = (frame) => pending.delete(frame);
  const engine = new FlowEngine(canvas);
  t.after(() => {
    engine.destroy();
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.requestAnimationFrame;
    delete globalThis.cancelAnimationFrame;
  });
  const tick = (interval, frames) => {
    for (let i = 0; i < frames; i++) {
      time += interval;
      assert.equal(pending.size, 1);
      const callback = pending.values().next().value;
      pending.clear();
      callback(time);
    }
  };
  return { canvas, ctx, engine, pending, tick, draws: () => draws };
}

test('el modo estático se redibuja al cambiar de tema o tamaño sin mantener un bucle', (t) => {
  const { canvas, ctx, engine, pending, draws } = environment(t);
  engine.configure('static', palette(true).accent);
  assert.equal(draws(), 1);
  assert.equal(canvas.width, 780);
  engine.configure('static', palette(false).accent);
  assert.equal(ctx.strokeStyle, palette(false).accent);
  canvas.clientWidth = 360;
  window.dispatchEvent(new Event('resize'));
  assert.equal(canvas.width, 720);
  assert.equal(draws(), 3);
  assert.equal(pending.size, 0);
});

test('el reloj se suspende y vuelve exactamente una vez al recuperar visibilidad o contexto', (t) => {
  const { canvas, engine, pending, tick } = environment(t);
  engine.configure('interactive', palette(true).accent);
  tick(16.7, 5);
  document.hidden = true;
  document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(pending.size, 0);
  document.hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  window.dispatchEvent(new Event('pageshow'));
  tick(16.7, 5);
  canvas.dispatchEvent(new Event('contextlost'));
  assert.equal(pending.size, 0);
  assert.equal(canvas.dataset.ready, undefined);
  canvas.dispatchEvent(new Event('contextrestored'));
  tick(16.7, 5);
  engine.configure('static', palette(true).accent);
  assert.equal(pending.size, 0);
  engine.configure('animated', palette(false).accent);
  engine.destroy();
  window.dispatchEvent(new Event('pageshow'));
  assert.equal(pending.size, 0);
  assert.equal(canvas.width, 1);
});

test('la calidad baja con carga sostenida y se recupera al estabilizarse el navegador', (t) => {
  const { canvas, engine, tick } = environment(t);
  engine.configure('animated', palette(true).accent);
  const initial = canvas.width;
  tick(40, 95);
  assert.ok(canvas.width < initial);
  tick(16.67, 900);
  assert.equal(canvas.width, initial);
});

test('en una pantalla de 144 Hz el motor limita el dibujo a 60 FPS', (t) => {
  const { engine, tick, draws } = environment(t);
  engine.configure('interactive', palette(true).accent);
  const initial = draws();
  tick(1000 / 144, 144);
  assert.ok(Math.abs(draws() - initial - 60) <= 1);
});

test('solo el modo interactivo aplica la posición del puntero y el desplazamiento', (t) => {
  const { canvas, engine, ctx, tick } = environment(t);
  engine.destroy();
  function sample(mode, pointerType, scroll) {
    const instance = new FlowEngine(canvas);
    let point;
    ctx.bezierCurveTo = (...curve) => { point = curve.slice(-2); };
    window.scrollY = 0;
    instance.configure(mode, palette(true).accent);
    if (pointerType) {
      window.dispatchEvent(Object.assign(new Event('pointermove'), {
        isPrimary: true, clientX: 350, clientY: 100, pointerType,
      }));
    }
    window.scrollY = scroll;
    window.dispatchEvent(new Event('scroll'));
    tick(1000 / 60, 20);
    instance.destroy();
    return point;
  }
  const baseline = sample('animated', null, 0);
  assert.deepEqual(sample('animated', 'mouse', 480), baseline);
  assert.deepEqual(sample('interactive', 'touch', 0), baseline);
  assert.notDeepEqual(sample('interactive', 'mouse', 0), baseline);
  assert.notDeepEqual(sample('interactive', null, 480), baseline);
});

test('si el tema cambia con el contexto perdido, solo se reanuda al recuperar la escala y el color', (t) => {
  const { canvas, engine, ctx, pending } = environment(t);
  engine.configure('interactive', palette(true).accent);
  canvas.dispatchEvent(new Event('contextlost'));
  ctx.scaleX = 1;
  engine.configure('animated', palette(false).accent);
  assert.equal(pending.size, 0);
  assert.equal(canvas.dataset.ready, undefined);
  canvas.dispatchEvent(new Event('contextrestored'));
  assert.equal(ctx.scaleX, 2);
  assert.equal(ctx.strokeStyle, palette(false).accent);
  assert.equal(pending.size, 1);
});

test('sin Canvas 2D se conserva la alternativa CSS y no se programa ningún fotograma', (t) => {
  const { canvas, engine, pending } = environment(t, false);
  engine.configure('interactive', palette(true).accent);
  assert.equal(canvas.dataset.ready, undefined);
  assert.equal(pending.size, 0);
});
