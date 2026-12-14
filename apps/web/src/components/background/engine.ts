import { graphics, pixelRatio, type BackgroundMode } from './config';
import { createScene, type Camera } from './scene';

type ActiveMode = Exclude<BackgroundMode, 'off'>;
const neutral = (): Camera => ({ x: 0, y: 0, focus: 0, scroll: 0 });

export class FlowEngine {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly observer?: ResizeObserver;
  private lost = false;
  private scene?: ReturnType<typeof createScene>;
  private halo?: CanvasGradient;
  private accent = '';
  private mode: ActiveMode = 'static';
  private width = 0;
  private height = 0;
  private camera = neutral();
  private target = neutral();
  private time = 0;
  private frame: number | null = null;
  private lastTick = 0;
  private lastDraw = 0;
  private nextDraw = 0;
  private level = 0;
  private sample = { duration: 0, ticks: 0, cost: 0, draws: 0 };

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    try {
      this.ctx = canvas.getContext('2d');
    } catch {
      this.ctx = null;
    }
    if (!this.ctx) return;
    canvas.addEventListener('contextlost', this.onLost);
    canvas.addEventListener('contextrestored', this.onRestored);
    document.addEventListener('visibilitychange', this.sync);
    window.addEventListener('pagehide', this.stop);
    window.addEventListener('pageshow', this.sync);
    window.addEventListener('resize', this.resize);
    if (typeof ResizeObserver !== 'undefined') {
      this.observer = new ResizeObserver(this.resize);
      this.observer.observe(canvas);
    }
  }

  configure(mode: ActiveMode, accent: string) {
    this.mode = mode;
    this.accent = accent;
    if (!this.ctx || this.lost) return;
    this.halo = this.ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
    this.halo.addColorStop(0, accent);
    // Conserva el tono sRGB de la paleta incluso en el extremo transparente del halo.
    this.halo.addColorStop(0.42, `${accent}48`);
    this.halo.addColorStop(1, `${accent}00`);
    this.sync();
  }

  private onLost = () => {
    this.stop();
    this.lost = true;
    this.halo = undefined;
    delete this.canvas.dataset.ready;
  };

  private onRestored = () => {
    this.lost = false;
    // El navegador descarta la transformación al restaurar el contexto.
    this.width = this.height = 0;
    this.configure(this.mode, this.accent);
  };

  private resize = () => {
    if (!this.halo || document.hidden) return;
    const { clientWidth: width, clientHeight: height } = this.canvas;
    if (!width || !height) return;
    const sizeChanged = this.width !== width || this.height !== height;
    if (sizeChanged) {
      this.scene = createScene(width, height);
      this.width = width;
      this.height = height;
    }
    const ratio = pixelRatio(width, height, window.devicePixelRatio || 1, graphics.quality[this.level]);
    const w = Math.max(1, Math.round(width * ratio));
    const h = Math.max(1, Math.round(height * ratio));
    if (w !== this.canvas.width || h !== this.canvas.height || sizeChanged) {
      this.canvas.width = w;
      this.canvas.height = h;
      this.ctx?.setTransform(w / width, 0, 0, h / height, 0, 0);
      this.draw();
      return true;
    }
  };

  private draw() {
    if (!this.ctx || !this.scene || !this.halo) return;
    this.ctx.fillStyle = this.accent;
    this.ctx.strokeStyle = this.accent;
    this.scene(this.ctx, this.halo, this.time, this.camera, graphics.quality[this.level]);
    if (!this.canvas.dataset.ready) this.canvas.dataset.ready = 'true';
  }

  private pointer = (event: PointerEvent) => {
    if (event.pointerType === 'touch' || !event.isPrimary || !this.width || !this.height) return;
    this.target.x = 2 * event.clientX / this.width - 1;
    this.target.y = 2 * event.clientY / this.height - 1;
    this.target.focus = 1;
  };

  private leave = () => {
    this.target.x = this.target.y = this.target.focus = 0;
  };

  private scroll = () => {
    this.target.scroll = Math.tanh(Math.max(0, window.scrollY) / Math.max(1, this.height));
  };

  private stop = () => {
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.frame = null;
    this.lastTick = this.lastDraw = this.nextDraw = 0;
    window.removeEventListener('pointermove', this.pointer);
    document.removeEventListener('pointerleave', this.leave);
    window.removeEventListener('blur', this.leave);
    window.removeEventListener('scroll', this.scroll);
  };

  private sync = () => {
    this.stop();
    if (document.hidden || !this.halo) return;
    this.target = neutral();
    if (this.mode !== 'interactive') this.camera = neutral();
    if (!this.resize()) this.draw();
    if (this.mode === 'static' || typeof requestAnimationFrame !== 'function') return;
    if (this.mode === 'interactive') {
      this.scroll();
      window.addEventListener('pointermove', this.pointer, { passive: true });
      document.addEventListener('pointerleave', this.leave);
      window.addEventListener('blur', this.leave);
      window.addEventListener('scroll', this.scroll, { passive: true });
    }
    this.frame = requestAnimationFrame(this.tick);
  };

  // Mide también el ritmo real del navegador al saltar fotogramas. Una pausa aislada
  // al abrir otra vista no basta para bajar la resolución.
  private adapt() {
    const sample = this.sample;
    if (sample.duration < 1600 || !sample.draws) return;
    const interval = sample.duration / sample.ticks;
    const cost = sample.cost / sample.draws;
    if (interval > 22 || cost > 8) {
      if (this.level < graphics.quality.length - 1) {
        this.level++;
        this.resize();
      }
    } else if (interval < 18 && cost < 4 && this.level > 0) {
      if (sample.duration < 6000) return;
      this.level--;
      this.resize();
    }
    this.sample = { duration: 0, ticks: 0, cost: 0, draws: 0 };
  }

  private tick = (now: number) => {
    if (this.lastTick) {
      this.sample.duration += Math.min(100, now - this.lastTick);
      this.sample.ticks++;
    }
    this.lastTick = now;
    if (now >= this.nextDraw - 0.8) {
      const interval = 1000 / graphics.quality[this.level].fps;
      this.nextDraw = (now - this.nextDraw >= interval ? now : this.nextDraw) + interval;
      const dt = this.lastDraw ? Math.min(graphics.maxDelta, (now - this.lastDraw) / 1000) : 0;
      this.lastDraw = now;
      const ease = 1 - Math.exp(-dt * graphics.easing);
      const { camera, target } = this;
      camera.x += (target.x - camera.x) * ease;
      camera.y += (target.y - camera.y) * ease;
      camera.focus += (target.focus - camera.focus) * ease;
      camera.scroll += (target.scroll - camera.scroll) * ease;
      this.time += dt * graphics.speed;
      const start = performance.now();
      this.draw();
      this.sample.cost += performance.now() - start;
      this.sample.draws++;
      this.adapt();
    }
    this.frame = requestAnimationFrame(this.tick);
  };

  destroy() {
    this.stop();
    this.observer?.disconnect();
    this.canvas.removeEventListener('contextlost', this.onLost);
    this.canvas.removeEventListener('contextrestored', this.onRestored);
    document.removeEventListener('visibilitychange', this.sync);
    window.removeEventListener('pagehide', this.stop);
    window.removeEventListener('pageshow', this.sync);
    window.removeEventListener('resize', this.resize);
    this.canvas.width = this.canvas.height = 1;
    delete this.canvas.dataset.ready;
  }
}
