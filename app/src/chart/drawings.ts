// Drawing tools. Anchors are (time, price) so drawings survive timeframe changes.

import type { IconName } from "../icons";

export type DType =
  | "trend" | "ray" | "extended" | "hline" | "hray" | "vline" | "rect"
  | "channel" | "fib" | "long" | "short" | "text" | "measure";

export type Pt = { t: number; p: number };
export type Drawing = { id: string; type: DType; pts: Pt[]; color: string; width: number; locked?: boolean; text?: string;
  /** Sub-pane key (indicator def id + "#" + index among same-def sub-panes); absent = main pane. */
  pane?: string };

export const TOOLS: { type: DType; icon: IconName; title: string }[] = [
  { type: "trend", icon: "line-segment", title: "Trend line" },
  { type: "ray", icon: "arrow-line-up-right", title: "Ray" },
  { type: "extended", icon: "arrows-out-simple", title: "Extended line" },
  { type: "hline", icon: "minus", title: "Horizontal line" },
  { type: "hray", icon: "arrow-line-right", title: "Horizontal ray" },
  { type: "vline", icon: "line-vertical", title: "Vertical line" },
  { type: "rect", icon: "rectangle", title: "Rectangle" },
  { type: "channel", icon: "parallelogram", title: "Parallel channel" },
  { type: "fib", icon: "rows", title: "Fib retracement" },
  { type: "long", icon: "trend-up", title: "Long position" },
  { type: "short", icon: "trend-down", title: "Short position" },
  { type: "text", icon: "text-t", title: "Text" },
  { type: "measure", icon: "ruler", title: "Measure (price / time range)" },
];

/** Clicks needed to create each type. */
export const CLICKS: Record<DType, number> = {
  trend: 2, ray: 2, extended: 2, hline: 1, hray: 1, vline: 1, rect: 2,
  channel: 3, fib: 2, long: 2, short: 2, text: 1, measure: 2,
};

const FIB = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1, 1.618];
const UP = "#26a69a", DOWN = "#ef5350";

export interface Coords {
  x(t: number): number;
  y(p: number): number;
  /** Plot width, and top/height of the drawing's pane. */
  w: number; top: number; h: number;
  fmt(p: number): string;
  bars(t0: number, t1: number): number;
}

/** Fill in derived points once creation clicks are done (long/short get a 1:1 stop). */
export function finish(d: Drawing) {
  if ((d.type === "long" || d.type === "short") && d.pts.length === 2) {
    const [e, t] = d.pts;
    d.pts.push({ t: t.t, p: e.p - (t.p - e.p) });
  }
}

/** Screen positions of the draggable handles. */
export function handles(d: Drawing, c: Coords): [number, number][] {
  return d.pts.map((p, i) =>
    (d.type === "long" || d.type === "short") && i === 2 ? [c.x(d.pts[1].t), c.y(p.p)] : [c.x(p.t), c.y(p.p)]);
}

/** Move handle i to point q, keeping type-specific constraints. */
export function moveHandle(d: Drawing, i: number, q: Pt) {
  d.pts[i] = { ...q };
  if (d.type === "long" || d.type === "short") {
    if (i > 0) { d.pts[1].t = q.t; if (d.pts[2]) d.pts[2].t = q.t; }
  }
}

function extend(x0: number, y0: number, x1: number, y1: number, w: number, back: boolean, fwd: boolean): [number, number, number, number] {
  if (x1 === x0) return [x0, y0, x1, y1];
  const k = (y1 - y0) / (x1 - x0);
  const dirRight = x1 > x0;
  let [ax, ay, bx, by] = [x0, y0, x1, y1];
  if (fwd) { bx = dirRight ? w : 0; by = y0 + k * (bx - x0); }
  if (back) { ax = dirRight ? 0 : w; ay = y0 + k * (ax - x0); }
  return [ax, ay, bx, by];
}

/** Line segments (screen coords) used for both drawing and hit testing. */
function segments(d: Drawing, c: Coords): [number, number, number, number][] {
  const P = d.pts.map((p) => [c.x(p.t), c.y(p.p)] as [number, number]);
  const [a, b] = P;
  switch (d.type) {
    case "trend": return b ? [[a[0], a[1], b[0], b[1]]] : [];
    case "ray": return b ? [extend(a[0], a[1], b[0], b[1], c.w, false, true)] : [];
    case "extended": return b ? [extend(a[0], a[1], b[0], b[1], c.w, true, true)] : [];
    case "hline": return [[0, a[1], c.w, a[1]]];
    case "hray": return [[a[0], a[1], c.w, a[1]]];
    case "vline": return [[a[0], c.top, a[0], c.top + c.h]];
    case "channel": {
      if (!b) return [];
      const segs: [number, number, number, number][] = [[a[0], a[1], b[0], b[1]]];
      if (P[2]) {
        const k = b[0] === a[0] ? 0 : (b[1] - a[1]) / (b[0] - a[0]);
        const off = P[2][1] - (a[1] + k * (P[2][0] - a[0]));
        segs.push([a[0], a[1] + off, b[0], b[1] + off]);
      }
      return segs;
    }
    default: return [];
  }
}

/** Bounding box for area-like drawings. */
function box(d: Drawing, c: Coords): [number, number, number, number] | null {
  if (d.pts.length < 2) return null;
  const xs = d.pts.map((p) => c.x(p.t)), ys = d.pts.map((p) => c.y(p.p));
  if (d.type === "fib") return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  if (d.type === "rect" || d.type === "measure" || d.type === "long" || d.type === "short")
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  return null;
}

function distToSeg(px: number, py: number, [x0, y0, x1, y1]: [number, number, number, number]) {
  const dx = x1 - x0, dy = y1 - y0;
  const l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((px - x0) * dx + (py - y0) * dy) / l2)) : 0;
  return Math.hypot(px - (x0 + t * dx), py - (y0 + t * dy));
}

/** Returns a handle index, "body", or null. */
export function hit(d: Drawing, c: Coords, mx: number, my: number): number | "body" | null {
  const hs = handles(d, c);
  for (let i = 0; i < hs.length; i++) if (Math.hypot(hs[i][0] - mx, hs[i][1] - my) < 7) return i;
  if (segments(d, c).some((s) => distToSeg(mx, my, s) < 6)) return "body";
  const b = box(d, c);
  if (b && mx >= b[0] - 3 && mx <= b[2] + 3 && my >= b[1] - 3 && my <= b[3] + 3) return "body";
  if (d.type === "text") {
    const [x, y] = hs[0];
    if (mx >= x - 4 && mx <= x + 8 * (d.text?.length || 4) + 4 && my >= y - 16 && my <= y + 4) return "body";
  }
  return null;
}

function label(ctx: CanvasRenderingContext2D, s: string, x: number, y: number, bg: string, align: CanvasTextAlign = "center") {
  ctx.font = "11px system-ui, sans-serif";
  const lines = s.split("\n");
  const w = Math.max(...lines.map((l) => ctx.measureText(l).width)) + 10, h = lines.length * 14 + 6;
  const x0 = align === "center" ? x - w / 2 : align === "left" ? x : x - w;
  ctx.fillStyle = bg;
  ctx.fillRect(x0, y - h / 2, w, h);
  ctx.fillStyle = "#fff";
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  lines.forEach((l, i) => ctx.fillText(l, x0 + 5, y - h / 2 + 10 + i * 14));
}

export function render(ctx: CanvasRenderingContext2D, d: Drawing, c: Coords, selected: boolean) {
  ctx.save();
  ctx.strokeStyle = d.color;
  ctx.fillStyle = d.color;
  ctx.lineWidth = d.width;
  ctx.setLineDash([]);
  const line = (s: [number, number, number, number]) => { ctx.beginPath(); ctx.moveTo(s[0], s[1]); ctx.lineTo(s[2], s[3]); ctx.stroke(); };
  segments(d, c).forEach(line);

  const P = d.pts.map((p) => [c.x(p.t), c.y(p.p)] as [number, number]);
  switch (d.type) {
    case "hline": case "hray":
      label(ctx, c.fmt(d.pts[0].p), c.w - 2, P[0][1], d.color, "right");
      break;
    case "channel":
      if (P.length === 3) {
        const [s0, s1] = segments(d, c);
        ctx.globalAlpha = 0.1;
        ctx.beginPath(); ctx.moveTo(s0[0], s0[1]); ctx.lineTo(s0[2], s0[3]); ctx.lineTo(s1[2], s1[3]); ctx.lineTo(s1[0], s1[1]); ctx.fill();
        ctx.globalAlpha = 1;
        ctx.setLineDash([4, 4]);
        line([(s0[0] + s1[0]) / 2, (s0[1] + s1[1]) / 2, (s0[2] + s1[2]) / 2, (s0[3] + s1[3]) / 2]);
      }
      break;
    case "rect": {
      const b = box(d, c);
      if (!b) break;
      ctx.globalAlpha = 0.15; ctx.fillRect(b[0], b[1], b[2] - b[0], b[3] - b[1]);
      ctx.globalAlpha = 1; ctx.strokeRect(b[0], b[1], b[2] - b[0], b[3] - b[1]);
      break;
    }
    case "fib": {
      if (d.pts.length < 2) break;
      const [p0, p1] = d.pts;
      const x0 = Math.min(P[0][0], P[1][0]), x1 = Math.max(P[0][0], P[1][0]);
      ctx.font = "11px system-ui, sans-serif";
      ctx.textBaseline = "bottom";
      ctx.textAlign = "left";
      for (const lv of FIB) {
        const price = p1.p + (p0.p - p1.p) * lv, y = c.y(price);
        ctx.globalAlpha = 1;
        line([x0, y, x1, y]);
        ctx.fillText(`${lv} (${c.fmt(price)})`, x0 + 2, y - 1);
      }
      break;
    }
    case "long": case "short": {
      if (d.pts.length < 3) break;
      const [e, t, s] = d.pts;
      const x0 = P[0][0], x1 = c.x(t.t), ye = c.y(e.p), yt = c.y(t.p), ys = c.y(s.p);
      ctx.globalAlpha = 0.2;
      ctx.fillStyle = UP; ctx.fillRect(x0, Math.min(ye, yt), x1 - x0, Math.abs(yt - ye));
      ctx.fillStyle = DOWN; ctx.fillRect(x0, Math.min(ye, ys), x1 - x0, Math.abs(ys - ye));
      ctx.globalAlpha = 1;
      ctx.strokeStyle = "#787b86"; ctx.lineWidth = 1;
      line([x0, ye, x1, ye]);
      const reward = Math.abs(t.p - e.p), risk = Math.abs(s.p - e.p);
      const pct = (v: number) => ((v / e.p) * 100).toFixed(2);
      const mid = (x0 + x1) / 2;
      label(ctx, `Target: ${c.fmt(t.p)} (${pct(reward)}%)`, mid, yt + (yt < ye ? -12 : 12), UP);
      label(ctx, `Stop: ${c.fmt(s.p)} (${pct(risk)}%)`, mid, ys + (ys < ye ? -12 : 12), DOWN);
      label(ctx, `${d.type === "long" ? "Long" : "Short"}  R:R ${risk ? (reward / risk).toFixed(2) : "∞"}`, mid, ye, "#2a2e39");
      break;
    }
    case "measure": {
      if (d.pts.length < 2) break;
      const [p0, p1] = d.pts;
      const b = box(d, c)!;
      const col = p1.p >= p0.p ? "#2962ff" : DOWN;
      ctx.fillStyle = col; ctx.globalAlpha = 0.15; ctx.fillRect(b[0], b[1], b[2] - b[0], b[3] - b[1]);
      ctx.globalAlpha = 1;
      const dp = p1.p - p0.p, secs = Math.abs(p1.t - p0.t);
      const dur = secs >= 86400 ? `${(secs / 86400).toFixed(1)}d` : `${Math.floor(secs / 3600)}h ${Math.round((secs % 3600) / 60)}m`;
      label(ctx, `${c.fmt(dp)} (${((dp / p0.p) * 100).toFixed(2)}%)\n${c.bars(p0.t, p1.t)} bars, ${dur}`, (b[0] + b[2]) / 2, p1.p >= p0.p ? b[1] - 22 : b[3] + 22, col);
      break;
    }
    case "text":
      ctx.font = "14px system-ui, sans-serif";
      ctx.textBaseline = "bottom";
      ctx.textAlign = "left";
      ctx.fillText(d.text || "Text", P[0][0], P[0][1]);
      break;
  }

  if (selected) {
    ctx.setLineDash([]);
    ctx.lineWidth = 1.5;
    for (const [x, y] of handles(d, c)) {
      ctx.fillStyle = "#131722";
      ctx.strokeStyle = d.locked ? "#787b86" : "#2962ff";
      ctx.beginPath(); ctx.arc(x, y, 5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    }
  }
  ctx.restore();
}
