import { graphics, type Quality } from './config';

export interface Camera {
  x: number;
  y: number;
  focus: number;
  scroll: number;
}

type Point = { x: number; y: number };

function anchor(x: number, y: number, depth: number) {
  return { x, y, originX: x, originY: y, depth, light: 0 };
}

type Anchor = ReturnType<typeof anchor>;

// Coordenadas en reposo. Los cruces superiores acompañan el espacio entre título y acciones.
// En móvil la cabecera de navegación ocupa los primeros 56 px.
function anchors(w: number, h: number) {
  const mobile = w < 768;
  const edge = Math.min(12 / w, 0.021);
  const top = (x: number, y: number, z: number, mx: number, my: number) =>
    anchor((mobile ? mx : x) * w, mobile ? my : y, z);
  const at = (x: number, y: number, z: number) => anchor(x * w, y * h, z);
  return [
    at(-0.09, 0.43, 1.8), at(mobile ? 0.095 : 0.18, 0.31, 1.3),
    top(0.35, 135, 1.5, 0.055, 144), top(0.48, 57, 1, 0.43 - 43 / w, 104),
    top(0.66, 70, 1.15, 0.6, 113), top(0.82, 19, 1.55, 0.89, 52),
    at(1.08, -0.07, 2), at(-0.03, -0.14, 2.1),
    top(0.33, 10, 1.7, 0.09, 39), top(0.615, 31, 1.25, 0.57, 46),
    at(0.82, 0.23, 1.64), at(mobile ? 1 - edge : 0.98, 0.36, 1.08), at(1.12, 0.42, 1.45),
    at(mobile ? edge : 0.195, 0.58, 1.15), at(0.45, 0.39, 2.1),
    at(0.76, 0.56, 1.56), at(0.935, 0.73, 1.28), at(1.09, 0.84, 1.75),
    at(-0.07, 0.77, 1.5), at(0.28, 0.91, 1.2), at(0.61, 0.79, 1.85),
    at(0.76, 1.1, 1.4), at(mobile ? 1.05 : 0.963, 0.14, 1.25), at(-0.09, 1.08, 2.2),
    at(0.71, -0.1, 1.85), at(0.99, 0.96, 1.06),
  ];
}

// Cada corriente comparte sus nudos con otras. Los tramos se preparan solo al redimensionar.
function stream(nodes: Anchor[], indices: number[], spread: number, depth: number, speed: number) {
  let length = 0;
  const segments = indices.slice(1).map((index, i) => {
    const start = nodes[indices[i]];
    const end = nodes[index];
    const distance = Math.hypot(end.originX - start.originX, end.originY - start.originY);
    const from = length;
    length += distance;
    return {
      start, end, from, distance,
      before: nodes[indices[i - 1]] ?? start, after: nodes[indices[i + 2]] ?? end,
      a: { x: 0, y: 0 }, b: { x: 0, y: 0 },
    };
  });
  return { segments, length, spread, depth, speed };
}

type Stream = ReturnType<typeof stream>;
type Segment = Stream['segments'][number];

function project(nodes: Anchor[], w: number, h: number, time: number, camera: Camera) {
  const compact = w < 768;
  const radius = graphics.pointerRadius * (compact ? 0.6 : 1);
  const pointerX = (camera.x + 1) * w / 2;
  const pointerY = (camera.y + 1) * h / 2;
  for (let i = 0; i < nodes.length; i++) {
    const p = nodes[i];
    const phase = i * 2.4;
    const wave = time * 0.25 + phase;
    const scale = 1 / (p.depth + 0.024 * Math.sin(wave * 0.73));
    const distance = ((p.originX - pointerX) ** 2 + (p.originY - pointerY) ** 2) / (radius * radius);
    p.light = camera.focus * Math.max(0, 1 - distance) ** 2;
    // Proyección en perspectiva con la cámara centrada en el punto de fuga.
    const dx = (17 * Math.sin(wave) - graphics.parallax * camera.x) * (compact ? 0.53 : 1);
    const dy = (10 * Math.cos(wave * 1.31) - graphics.parallax * 0.54 * camera.y)
      * (compact ? 0.65 : 1) - graphics.scrollTravel * camera.scroll;
    const edge = Math.min(p.originX, w - p.originX);
    const motion = compact && edge > 0 && edge < 16 ? 0.15 : 1;
    p.x = p.originX + (dx * scale + (p.originX - w / 2) * (p.depth * scale - 1)) * motion;
    p.y = h / 2 + ((p.originY - h / 2) * p.depth + dy) * scale;
  }
}

// Muestrea la misma curva cúbica que se dibuja. La estela puede cruzar un nudo
// sin cortarse ni saltar a otra conexión.
function pointAt(flow: Stream, distance: number, point: Point) {
  const { segments } = flow;
  let index = 0;
  while (index + 1 < segments.length && segments[index + 1].from <= distance) index++;
  const segment = segments[index];
  const t = (distance - segment.from) / segment.distance;
  const { start, a, b, end } = segment;
  const s = 1 - t;
  const u = s * s * s;
  const v = 3 * s * s * t;
  const w = 3 * s * t * t;
  const z = t * t * t;
  point.x = u * start.x + v * a.x + w * b.x + z * end.x;
  point.y = u * start.y + v * a.y + w * b.y + z * end.y;
}

function curve(ctx: CanvasRenderingContext2D, s: Segment, offset: number) {
  const { start, a, b, end } = s;
  const dx = (end.y - start.y) / s.distance * offset;
  const dy = (start.x - end.x) / s.distance * offset;
  ctx.moveTo(start.x, start.y);
  ctx.bezierCurveTo(a.x + dx, a.y + dy, b.x + dx * 0.68, b.y + dy * 0.68, end.x, end.y);
}

function strands(ctx: CanvasRenderingContext2D, flow: Stream, time: number, density: number, size: number) {
  const { depth, spread, segments } = flow;
  const sideCount = Math.max(1, Math.floor((density - 1) * depth * 0.5));
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    const { before, start, end, after, a, b } = s;
    const phase = time * 0.28 + i * 1.37 + spread;
    const wave = Math.sin(phase);
    // Los tramos adyacentes comparten la tangente en cada unión.
    const flex = 22 * size;
    a.x = start.x + (end.x - before.x) * 0.195;
    a.y = start.y + (end.y - before.y) * 0.195 + flex * wave;
    b.x = end.x - (after.x - start.x) * 0.195;
    b.y = end.y - (after.y - start.y) * 0.195 - flex * Math.sin(phase + 1.37);
    const light = depth + (start.light + end.light) * 0.32;
    const width = Math.min(spread * size, s.distance * 0.28) * (1 + 0.27 * wave);
    ctx.beginPath();
    for (let j = 1; j <= sideCount; j++) {
      const offset = j * width / sideCount;
      curve(ctx, s, offset);
      curve(ctx, s, -offset);
    }
    ctx.lineWidth = 0.72;
    ctx.globalAlpha = graphics.brightness.strand * light;
    ctx.stroke();
    ctx.beginPath();
    curve(ctx, s, 0);
    ctx.lineWidth = 0.7 + 0.36 * depth;
    ctx.globalAlpha = Math.min(1, graphics.brightness.current * light);
    ctx.stroke();
  }
}

function circle(ctx: CanvasRenderingContext2D, x: number, y: number, radius: number, ring = false) {
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, 2 * Math.PI);
  if (ring) ctx.stroke();
  else ctx.fill();
}

function glow(ctx: CanvasRenderingContext2D, gradient: CanvasGradient, x: number, y: number, radius: number) {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(radius, radius);
  ctx.fillStyle = gradient;
  ctx.fillRect(-1, -1, 2, 2);
  ctx.restore();
}

function sparks(ctx: CanvasRenderingContext2D, flow: Stream, time: number, count: number, point: Point, halo: CanvasGradient) {
  const { length, speed, depth } = flow;
  const step = length / count;
  const tailStep = speed * 0.16;
  ctx.lineWidth = 1.2;
  for (let i = 0; i < count; i++) {
    const progress = (time * Math.abs(speed) + (i + 0.37) * step) % length;
    const distance = speed > 0 ? progress : length - progress;
    pointAt(flow, distance, point);
    const { x, y } = point;
    for (let j = 1; j <= 4; j++) {
      const next = distance - tailStep * j;
      if (next < 0 || next > length) break;
      ctx.beginPath();
      ctx.moveTo(point.x, point.y);
      pointAt(flow, next, point);
      ctx.lineTo(point.x, point.y);
      ctx.globalAlpha = depth * (5 - j) * 0.15;
      ctx.stroke();
    }
    ctx.globalAlpha = graphics.brightness.halo * depth;
    glow(ctx, halo, x, y, 8);
    ctx.globalAlpha = depth;
    circle(ctx, x, y, 0.7 + 0.86 * depth);
  }
}

export function createScene(width: number, height: number) {
  const nodes = anchors(width, height);
  const size = Math.min(1, Math.max(0.48, width / 1100));
  const flows = [
    stream(nodes, [7, 8, 3, 9, 24], 54, 0.48, -27),
    stream(nodes, [18, 13, 14, 10, 22, 6], 78, 0.42, 21),
    stream(nodes, [23, 19, 20, 15, 11, 12], 62, 0.54, -31),
    stream(nodes, [0, 13, 19, 21], 78, 0.56, 32),
    stream(nodes, [24, 4, 10, 11, 16, 25, 17], 57, 0.72, 42),
    stream(nodes, [18, 1, 2, 14, 15, 16, 17], 42, 0.62, -40),
    stream(nodes, [0, 1, 2, 3, 4, 5, 6], 42, 1, 52),
  ];
  const point = { x: 0, y: 0 };

  return (ctx: CanvasRenderingContext2D, halo: CanvasGradient, time: number, camera: Camera, quality: Quality) => {
    project(nodes, width, height, time, camera);
    ctx.clearRect(0, 0, width, height);
    for (const flow of flows) {
      strands(ctx, flow, time, quality.strands, size);
      const count = Math.ceil(flow.length / (450 * size) * quality.sparks * flow.depth);
      sparks(ctx, flow, time * size, count, point, halo);
    }
    ctx.lineWidth = 0.85;
    for (let i = 0; i < nodes.length; i++) {
      const { x, y, depth, light } = nodes[i];
      if (x < -30 || x > width + 30 || y < -30 || y > height + 30) continue;
      const pulse = 0.5 + 0.5 * Math.sin(time * 1.3 + i * 2.4);
      const radius = (2.65 + light + pulse * 0.4) / depth * (0.7 + 0.3 * size);
      ctx.globalAlpha = graphics.brightness.halo * (0.62 + pulse * 0.38 + light * 0.6) / depth;
      glow(ctx, halo, x, y, radius * 7);
      ctx.globalAlpha = Math.min(1, (graphics.brightness.node + light * 0.3) / depth);
      circle(ctx, x, y, radius);
      if (depth < 1.5) {
        ctx.globalAlpha = 0.21 + pulse * 0.24 + light * 0.38;
        circle(ctx, x, y, radius + (3.5 + pulse * 1.7) * (0.46 + 0.54 * size), true);
      }
    }
  };
}
