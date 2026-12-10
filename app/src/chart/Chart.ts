// Chart: data window, view transform, panes, interaction. WebGL draws series; 2D canvases draw grid and overlay.
import { api, IndInfo, IndMeta, SymbolMeta, View, Win } from "../api";
import * as D from "./drawings";
import { GAP, parseColor, RectBatch, Renderer, RGBA } from "./gl";

const AXIS_W = 72, TIME_H = 26;
const BG = "#131722", GRID = "#1e222d", TEXT = "#b2b5be", BORDER = "#2a2e39", CROSS = "#9598a1";
const UP = parseColor("#26a69a"), DOWN = parseColor("#ef5350");
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export type Ind = { info: IndInfo; def: IndMeta; col: number };
type Pane = { y: number; h: number; ind: Ind | null; min: number; max: number };
type Drag =
  | { kind: "pan"; x0: number; y0: number; right0: number; manual0: { min: number; max: number } | null }
  | { kind: "pscale"; y0: number; min: number; max: number }
  | { kind: "tscale"; x0: number; barW0: number }
  | { kind: "handle"; d: D.Drawing; i: number }
  | { kind: "move"; d: D.Drawing; x0: number; y0: number; orig: D.Pt[] };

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
  private fetching = false;
  private stale = true;
  private gen = 0;

  right = 0;
  barW = 8;
  manual: { min: number; max: number } | null = null;

  drawings: D.Drawing[] = [];
  tool: D.DType | null = null;
  magnet = true;
  hidden = false;
  selected: D.Drawing | null = null;
  private draft: D.Drawing | null = null;
  pickMode = false;

  private mouse: { x: number; y: number } | null = null;
  private drag: Drag | null = null;
  private panes: Pane[] = [];
  private dirty = true;

  onPick?: (index: number) => void;
  onSelect?: (d: D.Drawing | null) => void;
  onDrawingsChange?: () => void;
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
      if (e.offsetX >= this.plotW) { this.manual = null; this.dirty = true; }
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
      this.manual = null;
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

  private ensureData() {
    if (!this.meta || this.fetching || !this.len) return;
    const [a, b] = this.visibleRange();
    const w = this.win;
    const covered = w && w.from <= a && w.from + w.count >= b && w.cols.length === 6 + this.inds.reduce((s, i) => s + i.def.outputs.length, 0);
    if (covered && !this.stale) return;
    const span = Math.max(200, b - a);
    const req = ++this.gen;
    this.stale = false;
    this.fetching = true;
    api.window(Math.max(0, a - span), b + span)
      .then((win) => { if (req === this.gen) { this.win = win; this.dirty = true; } })
      .catch((e) => this.onError?.(e))
      .finally(() => { this.fetching = false; });
  }

  // ------------------------------------------------------------------ coordinates

  private X(i: number) { return this.plotW - (this.right - i) * this.barW; }
  private idx(x: number) { return this.right - (this.plotW - x) / this.barW; }
  private Y(p: Pane, v: number) { return p.y + ((p.max - v) / (p.max - p.min)) * p.h; }
  private V(p: Pane, y: number) { return p.max - ((y - p.y) / p.h) * (p.max - p.min); }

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

  private coords(): D.Coords {
    const m = this.panes[0];
    return {
      x: (t) => this.X(this.timeToIdx(t)),
      y: (p) => this.Y(m, p),
      w: this.plotW, top: m.y, h: m.h, fullH: m.h,
      fmt: this.fmt,
      bars: (t0, t1) => Math.round(Math.abs(this.timeToIdx(t1) - this.timeToIdx(t0))),
    };
  }

  private winBar(i: number) {
    const w = this.win;
    if (!w || i < w.from || i >= w.from + w.count || i >= this.len) return null;
    const j = i - w.from, c = w.cols;
    return { t: c[0][j], o: c[1][j], h: c[2][j], l: c[3][j], c: c[4][j], v: c[5][j], j };
  }

  /** Mouse position to anchor point (bar-snapped time, optionally magnet-snapped price). */
  private pt(mx: number, my: number): D.Pt {
    const m = this.panes[0];
    const i = Math.round(this.idx(mx));
    let p = this.V(m, my);
    const b = this.magnet ? this.winBar(i) : null;
    if (b) {
      const best = [b.o, b.h, b.l, b.c].reduce((a, v) => (Math.abs(this.Y(m, v) - my) < Math.abs(this.Y(m, a) - my) ? v : a));
      if (Math.abs(this.Y(m, best) - my) < 14) p = best;
    }
    return { t: this.idxToTime(i), p };
  }

  // ------------------------------------------------------------------ layout + scales

  private layout() {
    const subs = this.inds.filter((i) => !i.def.overlay);
    const sh = subs.length ? Math.min(160, (this.plotH * 0.6) / subs.length) : 0;
    const mainH = this.plotH - sh * subs.length;
    this.panes = [{ y: 0, h: mainH, ind: null, min: 0, max: 1 }, ...subs.map((ind, k) => ({ y: mainH + k * sh, h: sh, ind, min: 0, max: 1 }))];

    const w = this.win;
    const [a, b] = this.visibleRange();
    const ja = w ? Math.max(0, a - w.from) : 0, jb = w ? Math.min(w.count, b - w.from, this.len - w.from) : 0;
    for (const p of this.panes) {
      let lo = Infinity, hi = -Infinity;
      const take = (v: number) => { if (isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; } };
      if (w) {
        const cols: number[] = [];
        if (!p.ind) {
          for (let j = ja; j < jb; j++) { take(w.cols[2][j]); take(w.cols[3][j]); }
          for (const i of this.inds) if (i.def.overlay) i.def.outputs.forEach((_, k) => cols.push(i.col + k));
        } else {
          p.ind.def.outputs.forEach((o, k) => { cols.push(p.ind!.col + k); if (o.plot === "histogram") take(0); });
          p.ind.def.levels.forEach(take);
        }
        for (const c of cols) for (let j = ja; j < jb; j++) take(w.cols[c][j]);
      }
      if (!isFinite(lo)) { lo = 0; hi = 1; }
      const range = hi - lo || Math.abs(hi) * 0.01 || 1;
      p.min = lo - range * 0.08;
      p.max = hi + range * 0.08;
    }
    if (this.manual) { this.panes[0].min = this.manual.min; this.panes[0].max = this.manual.max; }
  }

  private paneAt(y: number) { return this.panes.find((p) => y >= p.y && y < p.y + p.h) ?? null; }

  private priceTicks(p: Pane) {
    const step = niceStep((p.max - p.min) / Math.max(2, p.h / 45));
    const out: number[] = [];
    for (let v = Math.ceil(p.min / step) * step; v <= p.max; v += step) out.push(v);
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
    let prevKey = key(ts[a]), prevDay = Math.floor(ts[a] / 86400), lastX = -1e9;
    for (let i = a + 1; i <= hiIdx; i++) {
      const t = ts[i], k = key(t);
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
    g.fillStyle = BG;
    g.fillRect(0, 0, w, h);
    g.fillStyle = GRID;
    for (const t of ticks) g.fillRect(Math.round(t.x), 0, 1, this.plotH);
    for (const p of this.panes) for (const v of this.priceTicks(p)) g.fillRect(0, Math.round(this.Y(p, v)), this.plotW, 1);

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

    // candles
    r.clip(0, m.y, this.plotW, m.h);
    const rb = this.rects;
    rb.clear();
    for (let j = ja; j < jb; j++) {
      const x = this.X(w.from + j), o = c[1][j], hi = c[2][j], lo = c[3][j], cl = c[4][j];
      const col = cl >= o ? UP : DOWN;
      const wx = snap(x - wick / 2);
      rb.push(wx, snap(this.Y(m, hi)), wx + wick, Math.max(snap(this.Y(m, lo)), snap(this.Y(m, hi)) + px), col);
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
          if (!col) return;
          const color = parseColor(o.color);
          if (o.plot === "line") {
            const pts = new Float32Array((jb - ja) * 2);
            for (let j = ja; j < jb; j++) {
              const v = col[j];
              pts[(j - ja) * 2] = this.X(w.from + j);
              pts[(j - ja) * 2 + 1] = isFinite(v) ? this.Y(p, v) : GAP;
            }
            r.polyline(pts, color, 1.5);
          } else {
            rb.clear();
            const neg: RGBA = [DOWN[0], DOWN[1], DOWN[2], 0.8];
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

    // trades + positions + drawings (main pane only)
    x.save();
    x.beginPath(); x.rect(0, m.y, plotW, m.h); x.clip();
    this.renderSim(x);
    if (!this.hidden) {
      const c = this.coords();
      for (const d of this.drawings) D.render(x, d, c, d === this.selected);
    }
    if (this.draft) D.render(x, this.draft, this.coords(), true);
    x.restore();

    // axes
    x.fillStyle = BG;
    x.fillRect(plotW, 0, AXIS_W, this.h);
    x.fillRect(0, plotH, this.w, TIME_H);
    x.fillStyle = BORDER;
    x.fillRect(plotW, 0, 1, plotH);
    x.fillRect(0, plotH, this.w, 1);
    for (const p of this.panes) {
      if (p.y > 0) x.fillRect(0, p.y, this.w, 1);
      x.fillStyle = TEXT;
      x.textAlign = "left";
      for (const v of this.priceTicks(p)) {
        const y = this.Y(p, v);
        if (y > p.y + 6 && y < p.y + p.h - 6) x.fillText(p.ind ? fmtAuto(v) : this.fmt(v), plotW + 6, y);
      }
      x.fillStyle = BORDER;
    }
    x.textAlign = "center";
    for (const t of ticks) {
      x.fillStyle = t.major ? "#d1d4dc" : TEXT;
      x.font = t.major ? "bold 11px system-ui, sans-serif" : "11px system-ui, sans-serif";
      x.fillText(t.s, t.x, plotH + TIME_H / 2);
    }
    x.font = "11px system-ui, sans-serif";

    // last price
    const last = this.winBar(this.len - 1);
    const lastPrice = last?.c ?? this.view?.bid;
    if (lastPrice !== undefined && isFinite(lastPrice)) {
      const y = this.Y(m, lastPrice);
      const col = !last ? "#2962ff" : last.c >= last.o ? "#26a69a" : "#ef5350";
      if (y > m.y && y < m.y + m.h) {
        x.strokeStyle = col;
        x.setLineDash([2, 2]);
        x.beginPath(); x.moveTo(0, Math.round(y) + 0.5); x.lineTo(plotW, Math.round(y) + 0.5); x.stroke();
        x.setLineDash([]);
        this.axisLabel(x, plotW, y, this.fmt(lastPrice), col);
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
      hl(p.entry, "#2962ff", `${p.side.toUpperCase()} ${p.lots}  ${p.pnl >= 0 ? "+" : ""}${p.pnl.toFixed(2)}`);
      hl(p.sl, "#ef5350", `SL #${p.id}`);
      hl(p.tp, "#26a69a", `TP #${p.id}`);
    }
    for (const t of sim.history.slice(-300)) {
      const x0 = this.X(this.timeToIdx(t.entry_time)), x1 = this.X(this.timeToIdx(t.exit_time));
      if (x1 < 0 || x0 > this.plotW) continue;
      const y0 = this.Y(m, t.entry), y1 = this.Y(m, t.exit);
      x.strokeStyle = t.pnl >= 0 ? "#26a69a" : "#ef5350";
      x.setLineDash([3, 3]);
      x.beginPath(); x.moveTo(x0, y0); x.lineTo(x1, y1); x.stroke();
      x.setLineDash([]);
      const tri = (cx: number, cy: number, up: boolean, col: string) => {
        x.fillStyle = col;
        x.beginPath();
        x.moveTo(cx, cy); x.lineTo(cx - 5, cy + (up ? 8 : -8)); x.lineTo(cx + 5, cy + (up ? 8 : -8));
        x.fill();
      };
      tri(x0, y0, t.side === "buy", t.side === "buy" ? "#2962ff" : "#ef5350");
      tri(x1, y1, t.side !== "buy", "#787b86");
    }
  }

  private renderLegends(x: CanvasRenderingContext2D) {
    const hov = this.mouse && this.mouse.x < this.plotW ? Math.round(this.idx(this.mouse.x)) : Math.floor(this.right);
    const b = this.winBar(clamp(hov, 0, this.len - 1));
    x.textAlign = "left";
    x.font = "12px system-ui, sans-serif";
    const m = this.panes[0];
    let y = m.y + 14;
    if (this.meta) {
      let cx = 8;
      const put = (s: string, col: string) => { x.fillStyle = col; x.fillText(s, cx, y); cx += x.measureText(s).width + 8; };
      put(`${this.meta.name} · ${this.tf}`, "#d1d4dc");
      if (b) {
        const col = b.c >= b.o ? "#26a69a" : "#ef5350";
        for (const [k, v] of [["O", b.o], ["H", b.h], ["L", b.l], ["C", b.c]] as const) { put(k, TEXT); cx -= 6; put(this.fmt(v), col); }
        put(`V ${fmtAuto(b.v)}`, TEXT);
      }
    }
    const values = (ind: Ind) => ind.def.outputs.map((_, k) => (b ? fmtAuto(this.win!.cols[ind.col + k]?.[b.j] ?? NaN) : ""));
    const params = (ind: Ind) => ind.def.inputs.filter((i) => i.kind === "int" || i.kind === "float").map((i) => ind.info.params[i.key]).join(" ");
    for (const ind of this.inds.filter((i) => i.def.overlay)) {
      y += 17;
      let cx = 8;
      x.fillStyle = TEXT;
      const head = `${ind.def.name} ${params(ind)}`;
      x.fillText(head, cx, y);
      cx += x.measureText(head).width + 8;
      ind.def.outputs.forEach((o, k) => {
        const v = b ? this.win!.cols[ind.col + k]?.[b.j] : NaN;
        const s = v !== undefined && isFinite(v) ? this.fmt(v) : "—";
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
    const ms = this.mouse;
    if (!ms || ms.x >= this.plotW || ms.y >= this.plotH) return;
    const i = Math.round(this.idx(ms.x));
    const cx = Math.round(this.X(i)) + 0.5, cy = Math.round(ms.y) + 0.5;
    x.strokeStyle = this.pickMode ? "#2962ff" : CROSS;
    x.lineWidth = this.pickMode ? 2 : 1;
    x.setLineDash(this.pickMode ? [] : [4, 4]);
    x.beginPath();
    x.moveTo(cx, 0); x.lineTo(cx, this.plotH);
    if (!this.pickMode) { x.moveTo(0, cy); x.lineTo(this.plotW, cy); }
    x.stroke();
    x.setLineDash([]);
    x.lineWidth = 1;
    const p = this.paneAt(ms.y);
    if (p) this.axisLabel(x, this.plotW, ms.y, p.ind ? fmtAuto(this.V(p, ms.y)) : this.fmt(this.V(p, ms.y)), "#363a45");
    const t = this.idxToTime(i);
    if (t) {
      const d = new Date(t * 1000);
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
      x.fillStyle = "#2962ff";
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
    const m = this.panes[0];
    this.dirty = true;

    if (this.pickMode) {
      if (mx < this.plotW) {
        this.pickMode = false;
        this.onPick?.(clamp(Math.round(this.idx(mx)), 0, this.len - 1));
      }
      return;
    }
    if (mx >= this.plotW && my < this.plotH) {
      if (this.paneAt(my) === m) this.drag = { kind: "pscale", y0: my, min: m.min, max: m.max };
      return;
    }
    if (my >= this.plotH) { this.drag = { kind: "tscale", x0: mx, barW0: this.barW }; return; }

    if (this.tool && my >= m.y && my < m.y + m.h) {
      const q = this.pt(mx, my);
      if (!this.draft) {
        this.draft = { id: crypto.randomUUID(), type: this.tool, pts: [q], color: "#2962ff", width: 2 };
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
      const c = this.coords();
      for (let k = this.drawings.length - 1; k >= 0; k--) {
        const d = this.drawings[k];
        const h = D.hit(d, c, mx, my);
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
    this.drag = { kind: "pan", x0: mx, y0: my, right0: this.right, manual0: this.manual };
  };

  private move = (e: PointerEvent) => {
    const { x: mx, y: my } = this.pos(e);
    this.mouse = { x: mx, y: my };
    this.dirty = true;
    const d = this.drag, m = this.panes[0];
    if (this.draft) this.draft.pts[this.draft.pts.length - 1] = this.pt(mx, my);
    if (!d) {
      this.ov.style.cursor = this.pickMode || this.tool ? "crosshair" : mx >= this.plotW ? "ns-resize" : my >= this.plotH ? "ew-resize" : "default";
      return;
    }
    switch (d.kind) {
      case "pan": {
        this.right = this.clampRight(d.right0 - (mx - d.x0) / this.barW);
        if (d.manual0) {
          const dp = ((my - d.y0) / m.h) * (d.manual0.max - d.manual0.min);
          this.manual = { min: d.manual0.min + dp, max: d.manual0.max + dp };
        }
        break;
      }
      case "pscale": {
        const f = Math.exp((my - d.y0) * 0.006);
        const mid = (d.min + d.max) / 2, half = ((d.max - d.min) / 2) * f;
        this.manual = { min: mid - half, max: mid + half };
        break;
      }
      case "tscale":
        this.barW = clamp(d.barW0 * Math.exp((mx - d.x0) * 0.01), 0.5, 80);
        break;
      case "handle":
        D.moveHandle(d.d, d.i, this.pt(mx, my));
        break;
      case "move": {
        const di = Math.round(this.idx(mx) - this.idx(d.x0));
        const dp = this.V(m, my) - this.V(m, d.y0);
        d.d.pts = d.orig.map((p) => ({ t: this.idxToTime(Math.round(this.timeToIdx(p.t)) + di), p: p.p + dp }));
        break;
      }
    }
  };

  private up = (e: PointerEvent) => {
    this.ov.releasePointerCapture(e.pointerId);
    if (this.drag?.kind === "handle" || this.drag?.kind === "move") this.onDrawingsChange?.();
    this.drag = null;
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
    this.tool = null;
    this.pickMode = false;
    this.select(null);
  }

  goToEnd() {
    this.right = this.len - 1 + 8;
    this.dirty = true;
  }
}
