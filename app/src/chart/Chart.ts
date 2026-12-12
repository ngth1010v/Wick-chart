// Chart: data window, view transform, panes, interaction. WebGL draws series; 2D canvases draw grid and overlay.
import { api, IndInfo, IndMeta, Shape, SymbolMeta, View, Win } from "../api";
import * as D from "./drawings";
import { GAP, parseColor, RectBatch, Renderer, RGBA } from "./gl";

const AXIS_W = 72, TIME_H = 26;

/** User settings (persisted by the UI). Theme colors also drive the CSS variables. */
export const DEFAULTS = {
  bg: "#131722", panel: "#1e222d", border: "#2a2e39", text: "#d1d4dc", accent: "#2962ff",
  up: "#26a69a", down: "#ef5350", wickUp: "#26a69a", wickDown: "#ef5350",
  vertGrid: true, horzGrid: true, grid: "#1e222d", crosshair: "#9598a1", crossStyle: "dashed" as "dashed" | "dotted" | "solid",
  scale: "linear" as "linear" | "log" | "percent", uiZoom: 1,
  priceLine: true, ohlcLegend: true, indLegend: true,
  tz: 0, // display offset from data time, hours
};
export type Settings = typeof DEFAULTS;
const DASH = { dashed: [4, 4], dotted: [1, 3], solid: [] };
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export type Ind = { info: IndInfo; def: IndMeta; col: number };
/** key: "main", or a sub-pane's indicator def id + "#" + index among sub-panes of that def. */
type Pane = { key: string; y: number; h: number; ind: Ind | null; min: number; max: number; log: boolean };
type Range = { min: number; max: number };
type Drag =
  | { kind: "pan"; x0: number; y0: number; right0: number; key: string; manual0: Range | null }
  | { kind: "pscale"; key: string; y0: number; min: number; max: number }
  | { kind: "tscale"; x0: number; barW0: number }
  | { kind: "resize"; y0: number; above: string; below: string; ha0: number; hb0: number }
  | { kind: "handle"; d: D.Drawing; i: number }
  | { kind: "move"; d: D.Drawing; x0: number; y0: number; orig: D.Pt[] };
const MIN_MAIN = 60, MIN_SUB = 30;

const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));

function niceStep(raw: number) {
  const p = Math.pow(10, Math.floor(Math.log10(raw)));
  const n = raw / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * p;
}

export function fmtAuto(v: number) {
  const a = Math.abs(v);
  if (!isFinite(v)) return "—";
  if (Number.isInteger(v) && a < 1e4) return String(v);
  if (a >= 1e9) return (v / 1e9).toFixed(2) + "B";
  if (a >= 1e6) return (v / 1e6).toFixed(2) + "M";
  if (a >= 1e4) return (v / 1e3).toFixed(1) + "K";
  return v.toFixed(a < 1 ? 4 : 2);
}

export class Chart {
  private bg: HTMLCanvasElement;
  private glc: HTMLCanvasElement;
  private ov: HTMLCanvasElement;
  private bgx: CanvasRenderingContext2D;
  private ovx: CanvasRenderingContext2D;
  private r: Renderer;
  private rects = new RectBatch();
  private w = 0;
  private h = 0;
  private dpr = 1;
  private raf = 0;
  private ro: ResizeObserver;

  meta: SymbolMeta | null = null;
  tf = "H1";
  tfSec = 3600;
  len = 0;
  times: Uint32Array = new Uint32Array(0);
  inds: Ind[] = [];
  view: View | null = null;

  private win: Win | null = null;
  /** Indicator shapes for the loaded window, by indicator id. */
  private shapes = new Map<number, Shape[]>();
  private fetching = false;
  private stale = true;
  private gen = 0;

  right = 0;
  barW = 8;
  /** Manual y ranges by pane key; a pane without one autoscales. */
  manual: Record<string, Range> = {};
  /** Sub-pane heights in px by pane key (persisted by the UI); a pane without one gets the default height. */
  heights: Record<string, number> = {};

  drawings: D.Drawing[] = [];
  tool: D.DType | null = null;
  magnet = true;
  hidden = false;
  selected: D.Drawing | null = null;
  /** Last style the user set per drawing type; new drawings of that type start with it (persisted by the UI). */
  styles: Partial<Record<D.DType, { color: string; width: number }>> = {};
  private draft: D.Drawing | null = null;
  pickMode = false;

  private mouse: { x: number; y: number } | null = null;
  /** Crosshair position while creating/editing a drawing (magnet and Shift applied); null = follow the mouse. */
  private snap: { x: number; y: number } | null = null;
  private shift = false;
  private drag: Drag | null = null;
  private panes: Pane[] = [];
  private dirty = true;
  private base = 0; // first visible close, for the percent scale

  s: Settings = DEFAULTS;
  private UP = parseColor(DEFAULTS.up);
  private DOWN = parseColor(DEFAULTS.down);
  private WUP = parseColor(DEFAULTS.wickUp);
  private WDOWN = parseColor(DEFAULTS.wickDown);

  setSettings(s: Settings) {
    if (s.scale !== this.s.scale) delete this.manual.main;
    this.s = s;
    [this.UP, this.DOWN, this.WUP, this.WDOWN] = [s.up, s.down, s.wickUp, s.wickDown].map((c) => parseColor(c));
    this.dirty = true;
  }

  onPick?: (index: number) => void;
  onSelect?: (d: D.Drawing | null) => void;
  onDrawingsChange?: () => void;
  onHeightsChange?: () => void;
  onToolDone?: () => void;
  onError?: (e: unknown) => void;

  constructor(private root: HTMLElement) {
    const mk = () => {
      const c = document.createElement("canvas");
      c.style.cssText = "position:absolute;inset:0;width:100%;height:100%";
      root.appendChild(c);
      return c;
    };
    this.bg = mk();
    this.glc = mk();
    this.ov = mk();
    this.bgx = this.bg.getContext("2d")!;
    this.ovx = this.ov.getContext("2d")!;
    this.r = new Renderer(this.glc);
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(root);
    this.resize();

    const ov = this.ov;
    ov.addEventListener("pointerdown", this.down);
    ov.addEventListener("pointermove", this.move);
    ov.addEventListener("pointerup", this.up);
    ov.addEventListener("pointerleave", () => { this.mouse = null; this.dirty = true; });
    ov.addEventListener("wheel", this.wheel, { passive: false });
    ov.addEventListener("dblclick", (e) => {
      const p = this.paneAt(e.offsetY);
      if (e.offsetX >= this.plotW && p) { delete this.manual[p.key]; this.dirty = true; }
    });
    const loop = () => {
      this.ensureData();
      if (this.dirty) { this.dirty = false; this.render(); }
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  destroy() {
    cancelAnimationFrame(this.raf);
    this.ro.disconnect();
    this.root.replaceChildren();
  }

  private resize() {
    const r = this.root.getBoundingClientRect();
    this.w = r.width;
    this.h = r.height;
    this.dpr = window.devicePixelRatio || 1;
    for (const c of [this.bg, this.glc, this.ov]) {
      c.width = Math.round(this.w * this.dpr);
      c.height = Math.round(this.h * this.dpr);
    }
    this.dirty = true;
  }

  get plotW() { return this.w - AXIS_W; }
  get plotH() { return this.h - TIME_H; }

  // ------------------------------------------------------------------ data

  setData(meta: SymbolMeta, tf: string, tfSec: number, len: number, times: Uint32Array, view: View, keepView = false) {
    this.meta = meta;
    this.tf = tf;
    this.tfSec = tfSec;
    this.len = len;
    this.times = times;
    this.view = view;
    this.win = null;
    if (!keepView) {
      this.right = len - 1 + 8;
      this.manual = {};
    }
    this.invalidate();
  }

  setInds(infos: IndInfo[], defs: IndMeta[]) {
    let col = 6;
    this.inds = infos.flatMap((info) => {
      const def = defs.find((d) => d.id === info.def);
      if (!def) return [];
      const ind = { info, def, col };
      col += def.outputs.length;
      return [ind];
    });
    this.win = null;
    this.invalidate();
  }

  /** New view from replay / trading. Keeps following the last bar if it was in view. */
  setView(v: View) {
    const following = this.right >= this.len - 2;
    if (following) this.right += v.len - this.len;
    this.len = v.len;
    this.view = v;
    this.invalidate();
  }

  invalidate() { this.stale = true; this.dirty = true; }
  redraw() { this.dirty = true; }

  private visibleRange(): [number, number] {
    const n = this.plotW / this.barW;
    return [Math.max(0, Math.floor(this.right - n) - 1), Math.min(this.len, Math.ceil(this.right) + 2)];
  }

  private ncols() { return 6 + this.inds.reduce((s, i) => s + i.def.outputs.length, 0); }

  private ensureData() {
    if (!this.meta || this.fetching || !this.len) return;
    const [a, b] = this.visibleRange();
    const w = this.win;
    const covered = w && w.from <= a && w.from + w.count >= b && w.cols.length === this.ncols();
    if (covered && !this.stale) return;
    const span = Math.max(200, b - a);
    const req = ++this.gen;
    this.stale = false;
    this.fetching = true;
    const [from, to] = [Math.max(0, a - span), b + span];
    Promise.all([api.window(from, to), api.shapes(from, to)])
      .then(([win, shapes]) => {
        if (req !== this.gen) return;
        this.dirty = true;
        if (win.cols.length !== this.ncols()) return; // indicators changed in between: fetch again
        this.win = win;
        this.shapes = new Map(shapes.map((s) => [s.id, s.shapes]));
      })
      .catch((e) => this.onError?.(e))
      .finally(() => { this.fetching = false; });
  }

  // ------------------------------------------------------------------ coordinates

  private X(i: number) { return this.plotW - (this.right - i) * this.barW; }
  private idx(x: number) { return this.right - (this.plotW - x) / this.barW; }
  private F(p: Pane, v: number) { return p.log ? Math.log(v) : v; }
  private Fi(p: Pane, f: number) { return p.log ? Math.exp(f) : f; }
  private Y(p: Pane, v: number) { const a = this.F(p, p.max); return p.y + ((a - this.F(p, v)) / (a - this.F(p, p.min))) * p.h; }
  private V(p: Pane, y: number) { const a = this.F(p, p.max); return this.Fi(p, a - ((y - p.y) / p.h) * (a - this.F(p, p.min))); }
  private L(t: number) { return t + this.s.tz * 3600; }
  /** Axis label for a value: percent scale shows change from the first visible close. */
  private pfmt(p: Pane, v: number) {
    if (p.ind) return fmtAuto(v);
    if (this.s.scale === "percent" && this.base) return `${((v / this.base - 1) * 100).toFixed(2)}%`;
    return this.fmt(v);
  }

  timeToIdx(t: number) {
    const ts = this.times, n = ts.length;
    if (!n) return 0;
    if (t < ts[0]) return (t - ts[0]) / this.tfSec;
    if (t >= ts[n - 1]) return n - 1 + (t - ts[n - 1]) / this.tfSec;
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (ts[m] <= t) lo = m; else hi = m; }
    return lo + Math.min(1, (t - ts[lo]) / this.tfSec);
  }

  idxToTime(i: number) {
    const ts = this.times, n = ts.length;
    const k = Math.round(i);
    if (k < 0) return (ts[0] ?? 0) + k * this.tfSec;
    if (k >= n) return (ts[n - 1] ?? 0) + (k - n + 1) * this.tfSec;
    return ts[k];
  }

  private fmt = (p: number) => (this.meta ? p.toFixed(this.meta.digits) : p.toFixed(5));

  private paneOf(d: D.Drawing) { return this.panes.find((p) => p.key === (d.pane ?? "main")); }

  private coords(m: Pane): D.Coords {
    return {
      x: (t) => this.X(this.timeToIdx(t)),
      y: (p) => this.Y(m, p),
      w: this.plotW, top: m.y, h: m.h,
      fmt: m.ind ? fmtAuto : this.fmt,
      bars: (t0, t1) => Math.round(Math.abs(this.timeToIdx(t1) - this.timeToIdx(t0))),
    };
  }

  private winBar(i: number) {
    const w = this.win;
    if (!w || i < w.from || i >= w.from + w.count || i >= this.len) return null;
    const j = i - w.from, c = w.cols;
    return { t: c[0][j], o: c[1][j], h: c[2][j], l: c[3][j], c: c[4][j], v: c[5][j], j };
  }

  /**
   * Mouse position to anchor point in pane m (bar-snapped time; price magnet-snapped on the main pane).
   * With Shift held and a reference point, locks to a horizontal or vertical line through it, whichever is closer.
   */
  private pt(m: Pane, mx: number, my: number, ref?: D.Pt): D.Pt {
    const i = Math.round(this.idx(mx));
    let p = this.V(m, my);
    const b = this.magnet && !m.ind ? this.winBar(i) : null;
    if (b) {
      const best = [b.o, b.h, b.l, b.c].reduce((a, v) => (Math.abs(this.Y(m, v) - my) < Math.abs(this.Y(m, a) - my) ? v : a));
      if (Math.abs(this.Y(m, best) - my) < 14) p = best;
    }
    if (this.shift && ref) {
      const horiz = Math.abs(mx - this.X(this.timeToIdx(ref.t))) >= Math.abs(my - this.Y(m, ref.p));
      return horiz ? { t: this.idxToTime(i), p: ref.p } : { t: ref.t, p };
    }
    return { t: this.idxToTime(i), p };
  }

  // ------------------------------------------------------------------ layout + scales

  private layout() {
    const subs = this.inds.filter((i) => !i.def.overlay);
    const seen: Record<string, number> = {};
    const keys = subs.map((i) => `${i.def.id}#${(seen[i.def.id] = (seen[i.def.id] ?? -1) + 1)}`);
    const sh = subs.length ? Math.min(160, (this.plotH * 0.6) / subs.length) : 0;
    let hs = keys.map((k) => this.heights[k] ?? sh);
    const total = hs.reduce((a, b) => a + b, 0), room = Math.max(0, this.plotH - MIN_MAIN);
    if (total > room) hs = hs.map((h) => (h * room) / total);
    let y = this.plotH - hs.reduce((a, b) => a + b, 0);
    this.panes = [{ key: "main", y: 0, h: y, ind: null, min: 0, max: 1, log: false }];
    subs.forEach((ind, k) => { this.panes.push({ key: keys[k], y, h: hs[k], ind, min: 0, max: 1, log: false }); y += hs[k]; });

    const w = this.win;
    const [a, b] = this.visibleRange();
    const ja = w ? Math.max(0, a - w.from) : 0, jb = w ? Math.min(w.count, b - w.from, this.len - w.from) : 0;
    this.base = w && jb > ja ? w.cols[4][ja] : 0;
    for (const p of this.panes) {
      let lo = Infinity, hi = -Infinity;
      const take = (v: number) => { if (isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; } };
      if (w) {
        const cols: number[] = [];
        if (!p.ind) {
          for (let j = ja; j < jb; j++) { take(w.cols[2][j]); take(w.cols[3][j]); }
          for (const i of this.inds) if (i.def.overlay) i.def.outputs.forEach((o, k) => { if (o.plot !== "background" && o.plot !== "hidden") cols.push(i.col + k); });
        } else {
          p.ind.def.outputs.forEach((o, k) => { if (o.plot !== "background" && o.plot !== "hidden") cols.push(p.ind!.col + k); if (o.plot === "histogram") take(0); });
          p.ind.def.levels.forEach(take);
        }
        for (const c of cols) for (let j = ja; j < jb; j++) take(w.cols[c][j]);
      }
      if (!isFinite(lo)) { lo = 0; hi = 1; }
      p.log = !p.ind && this.s.scale === "log" && lo > 0;
      const fl = this.F(p, lo), fh = this.F(p, hi);
      const range = fh - fl || Math.abs(fh) * 0.01 || 1;
      p.min = this.Fi(p, fl - range * 0.08);
      p.max = this.Fi(p, fh + range * 0.08);
      const mr = this.manual[p.key];
      if (mr) { p.min = mr.min; p.max = mr.max; }
    }
  }

  private paneAt(y: number) { return this.panes.find((p) => y >= p.y && y < p.y + p.h) ?? null; }
  /** Sub-pane whose top edge is within 4px of y. */
  private edgeAt(y: number) { return this.panes.find((p, k) => k > 0 && Math.abs(y - p.y) <= 4) ?? null; }

  private priceTicks(p: Pane) {
    const out: number[] = [];
    if (p.log) {
      // one rounded tick per ~45px band, rounded to that band's own price step
      for (let y = p.y + 20; y < p.y + p.h; y += 45) {
        const v = this.V(p, y), st = niceStep(Math.abs(v - this.V(p, y + 45)));
        const r = Math.round(v / st) * st;
        if (out[out.length - 1] !== r) out.push(r);
      }
      return out;
    }
    const pc = !p.ind && this.s.scale === "percent" ? this.base : 0;
    const to = (v: number) => (pc ? (v / pc - 1) * 100 : v), from = (q: number) => (pc ? pc * (1 + q / 100) : q);
    const lo = to(p.min), hi = to(p.max);
    const step = niceStep((hi - lo) / Math.max(2, p.h / 45));
    for (let q = Math.ceil(lo / step) * step; q <= hi; q += step) out.push(from(q));
    return out;
  }

  private timeTicks(): { x: number; s: string; major: boolean }[] {
    const ts = this.times;
    const [a, b] = this.visibleRange();
    const hiIdx = Math.min(b, ts.length) - 1;
    if (hiIdx <= a) return [];
    const secPerPx = Math.max(1, (ts[hiIdx] - ts[a]) / ((hiIdx - a) * this.barW));
    const target = secPerPx * 110;
    const units = [60, 300, 900, 1800, 3600, 7200, 14400, 21600, 43200, 86400, 604800];
    const unit = units.find((u) => u >= target) ?? (target < 2629800 ? 2629800 : 31557600 * Math.ceil(target / 31557600));
    const key = (t: number) => {
      const d = new Date(t * 1000);
      if (unit === 604800) return Math.floor((t / 86400 + 4) / 7);
      if (unit === 2629800) return d.getUTCFullYear() * 12 + d.getUTCMonth();
      if (unit > 2629800) return Math.floor(d.getUTCFullYear() / (unit / 31557600));
      return Math.floor(t / unit);
    };
    const out: { x: number; s: string; major: boolean }[] = [];
    let prevKey = key(this.L(ts[a])), prevDay = Math.floor(this.L(ts[a]) / 86400), lastX = -1e9;
    for (let i = a + 1; i <= hiIdx; i++) {
      const t = this.L(ts[i]), k = key(t);
      if (k === prevKey) continue;
      prevKey = k;
      const x = this.X(i);
      if (x - lastX < 70) continue;
      const d = new Date(t * 1000), day = Math.floor(t / 86400);
      const date = `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
      let s: string, major = false;
      if (unit < 86400) {
        major = day !== prevDay;
        s = major ? date : `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
      } else if (unit <= 604800) {
        major = d.getUTCDate() <= 7 && unit === 604800 || d.getUTCDate() === 1;
        s = d.getUTCMonth() === 0 && d.getUTCDate() <= 7 ? String(d.getUTCFullYear()) : date;
      } else {
        major = d.getUTCMonth() === 0;
        s = major ? String(d.getUTCFullYear()) : MONTHS[d.getUTCMonth()];
      }
      prevDay = day;
      lastX = x;
      out.push({ x, s, major });
    }
    return out;
  }

  // ------------------------------------------------------------------ render

  private render() {
    this.layout();
    const { w, h, dpr } = this;
    for (const x of [this.bgx, this.ovx]) { x.setTransform(dpr, 0, 0, dpr, 0, 0); x.clearRect(0, 0, w, h); }
    const ticks = this.timeTicks();

    // background + grid
    const g = this.bgx;
    g.fillStyle = this.s.bg;
    g.fillRect(0, 0, w, h);
    g.fillStyle = this.s.grid;
    if (this.s.vertGrid) for (const t of ticks) g.fillRect(Math.round(t.x), 0, 1, this.plotH);
    if (this.s.horzGrid) for (const p of this.panes) for (const v of this.priceTicks(p)) g.fillRect(0, Math.round(this.Y(p, v)), this.plotW, 1);

    this.renderSeries();
    this.renderOverlay(ticks);
  }

  private renderSeries() {
    const r = this.r, w = this.win, dpr = this.dpr;
    r.begin(this.w, this.h, dpr);
    if (!w || !this.len) return;
    const [a, b] = this.visibleRange();
    const ja = Math.max(0, a - w.from), jb = Math.min(w.count, b - w.from, this.len - w.from);
    if (jb <= ja) return;
    const snap = (v: number) => Math.round(v * dpr) / dpr;
    const px = 1 / dpr;
    const wick = Math.max(1, Math.round(dpr)) / dpr;
    const bodyW = Math.max(wick, this.barW * 0.7);
    const [m] = this.panes;
    const c = w.cols;

    const rb = this.rects;

    // background shading (behind candles)
    for (const p of this.panes) {
      const inds = p.ind ? [p.ind] : this.inds.filter((i) => i.def.overlay);
      rb.clear();
      for (const ind of inds) ind.def.outputs.forEach((o, k) => {
        const col = c[ind.col + k];
        if (o.plot !== "background" || !col) return;
        const color = parseColor(o.color, 0.2);
        for (let j = ja; j < jb; j++) {
          if (!isFinite(col[j])) continue;
          const x = this.X(w.from + j);
          rb.push(snap(x - this.barW / 2), p.y, snap(x + this.barW / 2), p.y + p.h, color);
        }
      });
      if (rb.n) { r.clip(0, p.y, this.plotW, p.h); r.rects(rb); }
    }

    // candles
    r.clip(0, m.y, this.plotW, m.h);
    rb.clear();
    for (let j = ja; j < jb; j++) {
      const x = this.X(w.from + j), o = c[1][j], hi = c[2][j], lo = c[3][j], cl = c[4][j];
      const col = cl >= o ? this.UP : this.DOWN;
      const wx = snap(x - wick / 2);
      rb.push(wx, snap(this.Y(m, hi)), wx + wick, Math.max(snap(this.Y(m, lo)), snap(this.Y(m, hi)) + px), cl >= o ? this.WUP : this.WDOWN);
      const bx = snap(x - bodyW / 2), by = snap(this.Y(m, Math.max(o, cl)));
      rb.push(bx, by, Math.max(bx + wick, snap(x + bodyW / 2)), Math.max(by + px, snap(this.Y(m, Math.min(o, cl)))), col);
    }
    r.rects(rb);

    // indicators
    for (const p of this.panes) {
      const inds = p.ind ? [p.ind] : this.inds.filter((i) => i.def.overlay);
      if (!inds.length) continue;
      r.clip(0, p.y, this.plotW, p.h);
      for (const ind of inds) {
        ind.def.outputs.forEach((o, k) => {
          const col = c[ind.col + k];
          if (!col || o.plot === "background" || o.plot === "hidden") return;
          const color = parseColor(o.color);
          if (o.plot === "line") {
            const pts = new Float32Array((jb - ja) * 2);
            for (let j = ja; j < jb; j++) {
              const v = col[j];
              pts[(j - ja) * 2] = this.X(w.from + j);
              pts[(j - ja) * 2 + 1] = isFinite(v) ? this.Y(p, v) : GAP;
            }
            r.polyline(pts, color, 1.5);
          } else if (o.plot === "connected") {
            // ponytail: neighbours are searched only inside the loaded window, so a segment whose
            // other end is outside it is not drawn.
            let a0 = ja - 1, b0 = jb;
            while (a0 >= 0 && !isFinite(col[a0])) a0--;
            while (b0 < w.count && !isFinite(col[b0])) b0++;
            const pts: number[] = [];
            for (let j = Math.max(a0, 0); j <= Math.min(b0, w.count - 1); j++) {
              if (isFinite(col[j])) pts.push(this.X(w.from + j), this.Y(p, col[j]));
            }
            r.polyline(new Float32Array(pts), color, 1.5);
          } else {
            rb.clear();
            const neg: RGBA = [this.DOWN[0], this.DOWN[1], this.DOWN[2], 0.8];
            const hw = o.plot === "dots" ? 1.5 : Math.max(wick, this.barW * 0.6) / 2;
            const zero = this.Y(p, Math.max(p.min, Math.min(p.max, 0)));
            for (let j = ja; j < jb; j++) {
              const v = col[j];
              if (!isFinite(v)) continue;
              const x = this.X(w.from + j), y = this.Y(p, v);
              if (o.plot === "dots") rb.push(x - hw, y - hw, x + hw, y + hw, color);
              else rb.push(snap(x - hw), Math.min(y, zero), Math.max(snap(x - hw) + wick, snap(x + hw)), Math.max(y, zero) + px, v < 0 ? neg : [color[0], color[1], color[2], 0.8]);
            }
            r.rects(rb);
          }
        });
      }
    }
  }

  private renderOverlay(ticks: { x: number; s: string; major: boolean }[]) {
    const x = this.ovx, { plotW, plotH } = this, m = this.panes[0];
    x.font = "11px system-ui, sans-serif";
    x.textBaseline = "middle";

    // levels
    x.strokeStyle = "#787b86";
    x.setLineDash([4, 4]);
    x.lineWidth = 1;
    for (const p of this.panes) {
      for (const lv of p.ind?.def.levels ?? []) {
        const y = Math.round(this.Y(p, lv)) + 0.5;
        x.beginPath(); x.moveTo(0, y); x.lineTo(plotW, y); x.stroke();
      }
    }
    x.setLineDash([]);

    // trades + positions (main pane), drawings (each in its own pane)
    for (const p of this.panes) {
      x.save();
      x.beginPath(); x.rect(0, p.y, plotW, p.h); x.clip();
      this.renderShapes(x, p);
      if (p === m) this.renderSim(x);
      const c = this.coords(p);
      for (const d of this.hidden ? [] : this.drawings) if (this.paneOf(d) === p) D.render(x, d, c, d === this.selected);
      if (this.draft && this.paneOf(this.draft) === p) D.render(x, this.draft, c, true);
      x.restore();
    }

    // axes
    const { bg, border, text } = this.s;
    x.fillStyle = bg;
    x.fillRect(plotW, 0, AXIS_W, this.h);
    x.fillRect(0, plotH, this.w, TIME_H);
    x.fillStyle = border;
    x.fillRect(plotW, 0, 1, plotH);
    x.fillRect(0, plotH, this.w, 1);
    for (const p of this.panes) {
      if (p.y > 0) x.fillRect(0, p.y, this.w, 1);
      x.fillStyle = text;
      x.textAlign = "left";
      for (const v of this.priceTicks(p)) {
        const y = this.Y(p, v);
        if (y > p.y + 6 && y < p.y + p.h - 6) x.fillText(this.pfmt(p, v), plotW + 6, y);
      }
      x.fillStyle = border;
    }
    x.textAlign = "center";
    for (const t of ticks) {
      x.fillStyle = text;
      x.font = t.major ? "bold 11px system-ui, sans-serif" : "11px system-ui, sans-serif";
      x.fillText(t.s, t.x, plotH + TIME_H / 2);
    }
    x.font = "11px system-ui, sans-serif";

    // last price
    const last = this.winBar(this.len - 1);
    const lastPrice = last?.c ?? this.view?.bid;
    if (this.s.priceLine && lastPrice !== undefined && isFinite(lastPrice)) {
      const y = this.Y(m, lastPrice);
      const col = !last ? this.s.accent : last.c >= last.o ? this.s.up : this.s.down;
      if (y > m.y && y < m.y + m.h) {
        x.strokeStyle = col;
        x.setLineDash([2, 2]);
        x.beginPath(); x.moveTo(0, Math.round(y) + 0.5); x.lineTo(plotW, Math.round(y) + 0.5); x.stroke();
        x.setLineDash([]);
        this.axisLabel(x, plotW, y, this.pfmt(m, lastPrice), col);
      }
    }

    this.renderLegends(x);
    this.renderCrosshair(x);
  }

  private axisLabel(x: CanvasRenderingContext2D, px: number, y: number, s: string, bg: string) {
    x.fillStyle = bg;
    x.fillRect(px, y - 9, AXIS_W, 18);
    x.fillStyle = "#fff";
    x.textAlign = "left";
    x.fillText(s, px + 6, y);
  }

  private renderShapes(x: CanvasRenderingContext2D, p: Pane) {
    const inds = p.ind ? [p.ind] : this.inds.filter((i) => i.def.overlay);
    x.lineWidth = 1;
    for (const ind of inds) for (const s of this.shapes.get(ind.info.id) ?? []) {
      const x0 = this.X(this.timeToIdx(s.t0)), x1 = this.X(this.timeToIdx(s.t1));
      if (Math.max(x0, x1) < 0 || Math.min(x0, x1) > this.plotW) continue;
      const y0 = this.Y(p, s.p0), y1 = this.Y(p, s.p1);
      if (s.kind === "box") {
        x.globalAlpha = 0.2;
        x.fillStyle = s.color;
        x.fillRect(Math.min(x0, x1), Math.min(y0, y1), Math.max(1, Math.abs(x1 - x0)), Math.abs(y1 - y0));
        x.globalAlpha = 1;
      } else {
        x.strokeStyle = s.color;
        x.beginPath(); x.moveTo(x0, y0); x.lineTo(x1, y1); x.stroke();
      }
    }
  }

  private renderSim(x: CanvasRenderingContext2D) {
    const sim = this.view?.sim, m = this.panes[0];
    if (!sim) return;
    const hl = (price: number | null, col: string, text: string) => {
      if (price == null) return;
      const y = Math.round(this.Y(m, price)) + 0.5;
      x.strokeStyle = col;
      x.setLineDash([6, 3]);
      x.beginPath(); x.moveTo(0, y); x.lineTo(this.plotW, y); x.stroke();
      x.setLineDash([]);
      x.font = "11px system-ui, sans-serif";
      const tw = x.measureText(text).width + 10;
      x.fillStyle = col;
      x.fillRect(this.plotW - tw - 80, y - 9, tw, 18);
      x.fillStyle = "#fff";
      x.textAlign = "left";
      x.fillText(text, this.plotW - tw - 75, y);
    };
    for (const p of sim.positions) {
      hl(p.entry, this.s.accent, `${p.side.toUpperCase()} ${p.lots}  ${p.pnl >= 0 ? "+" : ""}${p.pnl.toFixed(2)}`);
      hl(p.sl, this.s.down, `SL #${p.id}`);
      hl(p.tp, this.s.up, `TP #${p.id}`);
    }
    for (const t of sim.history.slice(-300)) {
      const x0 = this.X(this.timeToIdx(t.entry_time)), x1 = this.X(this.timeToIdx(t.exit_time));
      if (x1 < 0 || x0 > this.plotW) continue;
      const y0 = this.Y(m, t.entry), y1 = this.Y(m, t.exit);
      x.strokeStyle = t.pnl >= 0 ? this.s.up : this.s.down;
      x.setLineDash([3, 3]);
      x.beginPath(); x.moveTo(x0, y0); x.lineTo(x1, y1); x.stroke();
      x.setLineDash([]);
      const tri = (cx: number, cy: number, up: boolean, col: string) => {
        x.fillStyle = col;
        x.beginPath();
        x.moveTo(cx, cy); x.lineTo(cx - 5, cy + (up ? 8 : -8)); x.lineTo(cx + 5, cy + (up ? 8 : -8));
        x.fill();
      };
      tri(x0, y0, t.side === "buy", t.side === "buy" ? this.s.accent : this.s.down);
      tri(x1, y1, t.side !== "buy", "#787b86");
    }
  }

  private renderLegends(x: CanvasRenderingContext2D) {
    const hov = this.mouse && this.mouse.x < this.plotW ? Math.round(this.idx(this.mouse.x)) : Math.floor(this.right);
    const b = this.winBar(clamp(hov, 0, this.len - 1));
    x.textAlign = "left";
    x.font = "12px system-ui, sans-serif";
    const m = this.panes[0], TEXT = this.s.text;
    let y = m.y + 14;
    if (!this.s.ohlcLegend) y -= 17;
    else if (this.meta) {
      let cx = 8;
      const put = (s: string, col: string) => { x.fillStyle = col; x.fillText(s, cx, y); cx += x.measureText(s).width + 8; };
      put(`${this.meta.name} · ${this.tf}`, TEXT);
      if (b) {
        const col = b.c >= b.o ? this.s.up : this.s.down;
        for (const [k, v] of [["O", b.o], ["H", b.h], ["L", b.l], ["C", b.c]] as const) { put(k, TEXT); cx -= 6; put(this.fmt(v), col); }
        put(`V ${fmtAuto(b.v)}`, TEXT);
      }
    }
    const hidden = (o: IndMeta["outputs"][number], v: number) => `${o.label} ${fmtAuto(v)}`;
    const values = (ind: Ind) => ind.def.outputs.map((o, k) => {
      const v = b ? this.win!.cols[ind.col + k]?.[b.j] ?? NaN : NaN;
      return o.plot === "hidden" ? hidden(o, v) : b ? fmtAuto(v) : "";
    });
    const params = (ind: Ind) => ind.def.inputs.filter((i) => i.kind === "int" || i.kind === "float").map((i) => ind.info.params[i.key]).join(" ");
    if (!this.s.indLegend) return;
    for (const ind of this.inds.filter((i) => i.def.overlay)) {
      y += 17;
      let cx = 8;
      x.fillStyle = TEXT;
      const head = `${ind.def.name} ${params(ind)}`;
      x.fillText(head, cx, y);
      cx += x.measureText(head).width + 8;
      ind.def.outputs.forEach((o, k) => {
        const v = b ? this.win!.cols[ind.col + k]?.[b.j] : NaN;
        const s = o.plot === "hidden" ? hidden(o, v ?? NaN) : v !== undefined && isFinite(v) ? this.fmt(v) : "—";
        x.fillStyle = o.color;
        x.fillText(s, cx, y);
        cx += x.measureText(s).width + 8;
      });
    }
    for (const p of this.panes.slice(1)) {
      const ind = p.ind!;
      let cx = 8;
      x.fillStyle = TEXT;
      const head = `${ind.def.name} ${params(ind)}`;
      x.fillText(head, cx, p.y + 14);
      cx += x.measureText(head).width + 8;
      values(ind).forEach((s, k) => {
        x.fillStyle = ind.def.outputs[k].color;
        x.fillText(s, cx, p.y + 14);
        cx += x.measureText(s).width + 8;
      });
    }
  }

  private renderCrosshair(x: CanvasRenderingContext2D) {
    const ms = this.mouse && (this.snap ?? this.mouse);
    if (!ms || ms.x >= this.plotW || ms.y >= this.plotH) return;
    const i = Math.round(this.idx(ms.x));
    const cx = Math.round(this.X(i)) + 0.5, cy = Math.round(ms.y) + 0.5;
    x.strokeStyle = this.pickMode ? this.s.accent : this.s.crosshair;
    x.lineWidth = this.pickMode ? 2 : 1;
    x.setLineDash(this.pickMode ? [] : DASH[this.s.crossStyle]);
    x.beginPath();
    x.moveTo(cx, 0); x.lineTo(cx, this.plotH);
    if (!this.pickMode) { x.moveTo(0, cy); x.lineTo(this.plotW, cy); }
    x.stroke();
    x.setLineDash([]);
    x.lineWidth = 1;
    const p = this.paneAt(ms.y);
    if (p) this.axisLabel(x, this.plotW, ms.y, this.pfmt(p, this.V(p, ms.y)), "#363a45");
    const t = this.idxToTime(i);
    if (t) {
      const d = new Date(this.L(t) * 1000);
      const s = `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${String(d.getUTCFullYear()).slice(2)}  ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
      x.font = "11px system-ui, sans-serif";
      const tw = x.measureText(s).width + 12;
      x.fillStyle = "#363a45";
      x.fillRect(cx - tw / 2, this.plotH + 1, tw, TIME_H - 2);
      x.fillStyle = "#fff";
      x.textAlign = "center";
      x.fillText(s, cx, this.plotH + TIME_H / 2);
    }
    if (this.pickMode) {
      x.fillStyle = this.s.accent;
      x.textAlign = "left";
      x.fillText("Click a bar to start replay from it", cx + 8, 40);
    }
  }

  // ------------------------------------------------------------------ interaction

  private pos(e: PointerEvent | WheelEvent) {
    const r = this.ov.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  private down = (e: PointerEvent) => {
    if (e.button !== 0 || !this.meta) return;
    const { x: mx, y: my } = this.pos(e);
    this.ov.setPointerCapture(e.pointerId);
    this.shift = e.shiftKey;
    this.dirty = true;

    if (this.pickMode) {
      if (mx < this.plotW) {
        this.pickMode = false;
        this.onPick?.(clamp(Math.round(this.idx(mx)), 0, this.len - 1));
      }
      return;
    }
    const edge = !this.tool && !this.draft ? this.edgeAt(my) : null;
    if (edge) {
      const k = this.panes.indexOf(edge), above = this.panes[k - 1];
      this.drag = { kind: "resize", y0: my, above: above.key, below: edge.key, ha0: above.h, hb0: edge.h };
      return;
    }
    const pane = this.paneAt(my);
    if (mx >= this.plotW && my < this.plotH) {
      if (pane) this.drag = { kind: "pscale", key: pane.key, y0: my, min: pane.min, max: pane.max };
      return;
    }
    if (my >= this.plotH) { this.drag = { kind: "tscale", x0: mx, barW0: this.barW }; return; }

    const dp = this.draft ? this.paneOf(this.draft) : pane;
    if (this.tool && dp && !(dp.ind && (this.tool === "long" || this.tool === "short"))) {
      const n = this.draft?.pts.length ?? 0;
      const q = this.pt(dp, mx, my, n >= 2 ? this.draft!.pts[n - 2] : undefined);
      if (!this.draft) {
        this.draft = { id: crypto.randomUUID(), type: this.tool, pts: [q], color: "#2962ff", width: 2, ...this.styles[this.tool] };
        if (dp.ind) this.draft.pane = dp.key;
      } else {
        this.draft.pts[this.draft.pts.length - 1] = q;
      }
      if (this.draft.pts.length >= D.CLICKS[this.draft.type]) {
        const d = this.draft;
        D.finish(d);
        this.drawings.push(d);
        this.draft = null;
        this.tool = null;
        this.select(d);
        this.onDrawingsChange?.();
        this.onToolDone?.();
      } else {
        this.draft.pts.push({ ...q });
      }
      return;
    }

    if (!this.hidden) {
      for (let k = this.drawings.length - 1; k >= 0; k--) {
        const d = this.drawings[k], p = this.paneOf(d);
        if (!p || my < p.y || my >= p.y + p.h) continue;
        const h = D.hit(d, this.coords(p), mx, my);
        if (h === null) continue;
        this.select(d);
        if (!d.locked) {
          this.drag = h === "body"
            ? { kind: "move", d, x0: mx, y0: my, orig: d.pts.map((p) => ({ ...p })) }
            : { kind: "handle", d, i: h };
        }
        return;
      }
    }
    this.select(null);
    const key = pane?.key ?? "main";
    this.drag = { kind: "pan", x0: mx, y0: my, right0: this.right, key, manual0: this.manual[key] ?? null };
  };

  private move = (e: PointerEvent) => {
    const { x: mx, y: my } = this.pos(e);
    this.mouse = { x: mx, y: my };
    this.shift = e.shiftKey;
    this.dirty = true;
    const d = this.drag;
    const dpane = this.draft && this.paneOf(this.draft);
    if (dpane) {
      const pts = this.draft!.pts;
      pts[pts.length - 1] = this.pt(dpane, mx, my, pts[pts.length - 2]);
    }
    this.updateSnap(mx, my);
    if (!d) {
      this.ov.style.cursor = this.pickMode || this.tool ? "crosshair" : this.edgeAt(my) ? "row-resize" : mx >= this.plotW ? "ns-resize" : my >= this.plotH ? "ew-resize" : "default";
      return;
    }
    const byKey = (k: string) => this.panes.find((p) => p.key === k);
    switch (d.kind) {
      case "pan": {
        this.right = this.clampRight(d.right0 - (mx - d.x0) / this.barW);
        const m = byKey(d.key);
        if (d.manual0 && m) {
          const lo = this.F(m, d.manual0.min), hi = this.F(m, d.manual0.max), dp = ((my - d.y0) / m.h) * (hi - lo);
          this.manual[d.key] = { min: this.Fi(m, lo + dp), max: this.Fi(m, hi + dp) };
        }
        break;
      }
      case "pscale": {
        const m = byKey(d.key);
        if (!m) break;
        const f = Math.exp((my - d.y0) * 0.006);
        const lo = this.F(m, d.min), hi = this.F(m, d.max);
        const mid = (lo + hi) / 2, half = ((hi - lo) / 2) * f;
        this.manual[d.key] = { min: this.Fi(m, mid - half), max: this.Fi(m, mid + half) };
        break;
      }
      case "resize": {
        // Moving the edge trades height between the two panes; the main pane just absorbs the change.
        const minA = d.above === "main" ? MIN_MAIN : MIN_SUB;
        const dy = clamp(my - d.y0, minA - d.ha0, d.hb0 - MIN_SUB);
        this.heights[d.below] = d.hb0 - dy;
        if (d.above !== "main") this.heights[d.above] = d.ha0 + dy;
        break;
      }
      case "tscale":
        this.barW = clamp(d.barW0 * Math.exp((mx - d.x0) * 0.01), 0.5, 80);
        break;
      case "handle": {
        const m = this.paneOf(d.d);
        if (!m) break;
        const P = d.d.pts, ls = d.d.type === "long" || d.d.type === "short";
        D.moveHandle(d.d, d.i, this.pt(m, mx, my, P[d.i === 0 ? 1 : ls ? 0 : d.i - 1]));
        this.updateSnap(mx, my);
        break;
      }
      case "move": {
        const m = this.paneOf(d.d);
        if (!m) break;
        // Shift moves along one axis only, whichever the mouse has moved further on.
        const horiz = Math.abs(mx - d.x0) >= Math.abs(my - d.y0);
        const di = this.shift && !horiz ? 0 : Math.round(this.idx(mx) - this.idx(d.x0));
        const dp = this.shift && horiz ? 0 : this.V(m, my) - this.V(m, d.y0);
        d.d.pts = d.orig.map((p) => ({ t: this.idxToTime(Math.round(this.timeToIdx(p.t)) + di), p: p.p + dp }));
        break;
      }
    }
  };

  /** Point the crosshair at the anchor being placed or dragged, so it shows the magnet/Shift snap. */
  private updateSnap(mx: number, my: number) {
    const d = this.drag;
    let m: Pane | null | undefined = null, q: D.Pt | undefined;
    if (this.draft) { m = this.paneOf(this.draft); q = this.draft.pts[this.draft.pts.length - 1]; }
    else if (d?.kind === "handle") { m = this.paneOf(d.d); q = d.d.pts[d.i]; }
    else if (this.tool && !d && mx < this.plotW) { m = this.paneAt(my); q = m ? this.pt(m, mx, my) : undefined; }
    this.snap = m && q ? { x: this.X(this.timeToIdx(q.t)), y: this.Y(m, q.p) } : null;
  }

  private up = (e: PointerEvent) => {
    this.ov.releasePointerCapture(e.pointerId);
    if (this.drag?.kind === "handle" || this.drag?.kind === "move") this.onDrawingsChange?.();
    if (this.drag?.kind === "resize") this.onHeightsChange?.();
    this.drag = null;
    this.snap = null;
  };

  private wheel = (e: WheelEvent) => {
    e.preventDefault();
    const { x: mx } = this.pos(e);
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      this.right = this.clampRight(this.right + e.deltaX / this.barW);
    } else {
      const anchorX = Math.min(mx, this.plotW);
      const ia = this.idx(anchorX);
      this.barW = clamp(this.barW * Math.exp(-e.deltaY * 0.0015), 0.5, 80);
      this.right = this.clampRight(ia + (this.plotW - anchorX) / this.barW);
    }
    this.dirty = true;
  };

  private clampRight(r: number) {
    return clamp(r, 5, Math.max(5, this.len - 1 + (this.plotW / this.barW) * 0.8));
  }

  // ------------------------------------------------------------------ public helpers for the UI

  select(d: D.Drawing | null) {
    this.selected = d;
    this.dirty = true;
    this.onSelect?.(d);
  }

  setTool(t: D.DType | null) {
    this.tool = t;
    this.draft = null;
    this.snap = null;
    this.pickMode = false;
    this.dirty = true;
  }

  deleteSelected() {
    if (!this.selected) return;
    this.drawings = this.drawings.filter((d) => d !== this.selected);
    this.select(null);
    this.onDrawingsChange?.();
  }

  cloneSelected() {
    const s = this.selected;
    if (!s) return;
    const c: D.Drawing = { ...s, id: crypto.randomUUID(), locked: false, pts: s.pts.map((p) => ({ t: this.idxToTime(Math.round(this.timeToIdx(p.t)) + 5), p: p.p })) };
    this.drawings.push(c);
    this.select(c);
    this.onDrawingsChange?.();
  }

  cancel() {
    this.draft = null;
    this.snap = null;
    this.tool = null;
    this.pickMode = false;
    this.select(null);
  }

  goToEnd() {
    this.right = this.len - 1 + 8;
    this.dirty = true;
  }
}
