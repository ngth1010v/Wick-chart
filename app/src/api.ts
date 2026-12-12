import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export const SOURCES = ["open", "high", "low", "close", "hl2", "hlc3", "ohlc4", "volume"] as const;

export type Input =
  | { kind: "int"; key: string; label: string; default: number; min: number; max: number }
  | { kind: "float"; key: string; label: string; default: number; min: number; max: number; step: number }
  | { kind: "bool"; key: string; label: string; default: boolean }
  | { kind: "source"; key: string; label: string; default: (typeof SOURCES)[number] }
  | { kind: "choice"; key: string; label: string; default: number; options: string[] };

export type IndMeta = {
  id: string;
  name: string;
  overlay: boolean;
  inputs: Input[];
  outputs: { key: string; label: string; plot: "line" | "histogram" | "dots" | "connected" | "background" | "hidden"; color: string }[];
  levels: number[];
};
/** Indicator shape in price/time space: a line from (t0, p0) to (t1, p1), or a filled box with those corners. */
export type Shape = { kind: "line" | "box"; t0: number; p0: number; t1: number; p1: number; color: string };
/** error: panic message if the indicator code crashed (it then draws nothing). */
export type IndInfo = { id: number; def: string; params: Record<string, number>; error: string | null };
/** Hot reload of indicator sources, see app/src-tauri/src/hot.rs. */
export type HotEvent = { state: "building" } | { state: "error"; msg: string } | { state: "ready"; defs: IndMeta[]; indicators: IndInfo[] };

export type SymbolMeta = {
  name: string; description: string; digits: number; point: number; contract_size: number;
  tick_size: number; tick_value: number; currency_profit: string; volume_min: number; volume_step: number;
};
export type Side = "buy" | "sell";
export type Position = { id: number; side: Side; lots: number; entry: number; entry_time: number; sl: number | null; tp: number | null; pnl: number };
export type Trade = { id: number; side: Side; lots: number; entry: number; entry_time: number; exit: number; exit_time: number; pnl: number; reason: string };
export type Sim = { start_balance: number; balance: number; equity: number; positions: Position[]; history: Trade[] };
export type View = { len: number; replay_time: number | null; replay_end: boolean; bid: number; ask: number; sim: Sim | null };
export type Opened = { meta: SymbolMeta; tf_seconds: number; view: View; indicators: IndInfo[] };
export type LocalSymbol = { name: string; bars: number; first: number; last: number };
export type Mt5Symbol = { name: string; description: string; path: string };

/** Columnar window: cols[0..6] = time, open, high, low, close, volume, then indicator outputs. */
export type Win = { len: number; from: number; count: number; cols: Float64Array[] };

function decodeWindow(buf: ArrayBuffer): Win {
  const a = new Float64Array(buf);
  const [len, from, count, ncols] = [a[0], a[1], a[2], a[3]];
  const cols = Array.from({ length: ncols }, (_, c) => a.subarray(4 + c * count, 4 + (c + 1) * count));
  return { len, from, count, cols };
}

export const api = {
  mt5Symbols: () => invoke<Mt5Symbol[]>("mt5_symbols"),
  download: (symbol: string) => invoke<{ bars: number }>("download", { symbol }),
  onDownload: (cb: (e: { symbol: string; msg: { progress?: string; bars?: number; error?: string; done?: boolean } }) => void) =>
    listen<{ symbol: string; msg: any }>("download", (e) => cb(e.payload)),
  localSymbols: () => invoke<LocalSymbol[]>("local_symbols"),
  openSymbol: (name: string, tf: string) => invoke<Opened>("open_symbol", { name, tf }),
  setTf: (tf: string) => invoke<Opened>("set_tf", { tf }),
  times: async () => new Uint32Array(await invoke<ArrayBuffer>("times")),
  window: async (from: number, to: number) => decodeWindow(await invoke<ArrayBuffer>("window", { from, to })),
  shapes: (from: number, to: number) => invoke<{ id: number; shapes: Shape[] }[]>("shapes", { from, to }),
  indicatorDefs: () => invoke<IndMeta[]>("indicator_defs"),
  onHotReload: (cb: (e: HotEvent) => void) => listen<HotEvent>("indicators", (e) => cb(e.payload)),
  watchIndicators: () => invoke<void>("watch_indicators"),
  addIndicator: (def: string, params: Record<string, number>) => invoke<IndInfo[]>("add_indicator", { def, params }),
  updateIndicator: (id: number, params: Record<string, number>) => invoke<IndInfo[]>("update_indicator", { id, params }),
  removeIndicator: (id: number) => invoke<IndInfo[]>("remove_indicator", { id }),
  replayStart: (index: number, balance: number) => invoke<View>("replay_start", { index, balance }),
  replayStep: (n: number) => invoke<View>("replay_step", { n }),
  replayStepBar: () => invoke<View>("replay_step_bar"),
  replayStop: () => invoke<View>("replay_stop"),
  order: (side: Side, lots: number, sl: number | null, tp: number | null) => invoke<View>("order", { side, lots, sl, tp }),
  modifyPosition: (id: number, sl: number | null, tp: number | null) => invoke<View>("modify_position", { id, sl, tp }),
  closePosition: (id: number) => invoke<View>("close_position", { id }),
};
