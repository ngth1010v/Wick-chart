import { useCallback, useEffect, useRef, useState } from "react";
import { api, IndInfo, IndMeta, LocalSymbol, Side, View } from "./api";
import { Chart } from "./chart/Chart";
import { Drawing, DType, TOOLS } from "./chart/drawings";
import { IndicatorDialog, SymbolDialog } from "./Dialogs";

const TFS = ["M1", "M5", "M15", "M30", "H1", "H4", "D1", "W1", "MN1"];
const SPEEDS = [1, 2, 5, 10, 30, 60, 120, 300, 600]; // M1 bars per second
const store = {
  get: <T,>(k: string, d: T): T => { try { return JSON.parse(localStorage.getItem("wick:" + k) ?? "") as T; } catch { return d; } },
  set: (k: string, v: unknown) => localStorage.setItem("wick:" + k, JSON.stringify(v)),
};
const num = (s: string) => (s.trim() === "" || !isFinite(+s) ? null : +s);
const fmtTime = (t: number) => new Date(t * 1000).toISOString().slice(0, 16).replace("T", " ");

export default function App() {
  const host = useRef<HTMLDivElement>(null);
  const chart = useRef<Chart | null>(null);
  const [local, setLocal] = useState<LocalSymbol[]>([]);
  const [defs, setDefs] = useState<IndMeta[]>([]);
  const [sym, setSym] = useState<string | null>(null);
  const [tf, setTf] = useState(store.get("tf", "H1"));
  const [inds, setInds] = useState<IndInfo[]>([]);
  const [view, setView] = useState<View | null>(null);
  const [digits, setDigits] = useState(5);
  const [dialog, setDialog] = useState<"symbols" | "indicators" | null>(null);
  const [tool, setTool] = useState<DType | null>(null);
  const [magnet, setMagnet] = useState(true);
  const [hidden, setHidden] = useState(false);
  const [selected, setSelected] = useState<Drawing | null>(null);
  const [, bump] = useState(0);
  const [picking, setPicking] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(store.get("speed", 10));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const symRef = useRef<string | null>(null);
  symRef.current = sym;

  const fail = useCallback((e: unknown) => { setError(String(e)); setPlaying(false); }, []);
  const saveDrawings = useCallback(() => {
    const c = chart.current;
    if (c && symRef.current) store.set("drawings:" + symRef.current, c.drawings);
    bump((n) => n + 1);
  }, []);

  // ---------------------------------------------------------------- setup
  useEffect(() => {
    const c = new Chart(host.current!);
    chart.current = c;
    c.onSelect = setSelected;
    c.onDrawingsChange = saveDrawings;
    c.onToolDone = () => setTool(null);
    c.onError = fail;
    (async () => {
      try {
        const [l, d] = await Promise.all([api.localSymbols(), api.indicatorDefs()]);
        setLocal(l);
        setDefs(d);
        const last = store.get<string | null>("symbol", null);
        const start = l.find((s) => s.name === last)?.name ?? l[0]?.name;
        if (start) await open(start, tf, d, true);
        else setDialog("symbols");
      } catch (e) { fail(e); }
    })();
    return () => c.destroy();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const open = async (name: string, timeframe: string, d = defs, first = false) => {
    const c = chart.current!;
    setBusy(`Loading ${name}…`);
    try {
      setPlaying(false);
      const o = await api.openSymbol(name, timeframe);
      let infos = o.indicators;
      if (first && !infos.length) {
        for (const s of store.get<{ def: string; params: Record<string, number> }[]>("indicators", [])) {
          infos = await api.addIndicator(s.def, s.params).catch(() => infos);
        }
      }
      const times = await api.times();
      c.setData(o.meta, timeframe, o.tf_seconds, o.view.len, times, o.view);
      c.setInds(infos, d);
      c.drawings = store.get("drawings:" + name, []);
      c.cancel();
      setInds(infos);
      setView(o.view);
      setDigits(o.meta.digits);
      setSym(name);
      setTf(timeframe);
      store.set("symbol", name);
      store.set("tf", timeframe);
    } catch (e) { fail(e); }
    setBusy("");
  };

  const changeTf = async (t: string) => {
    const c = chart.current!;
    if (!sym || t === tf) return;
    setBusy(`Building ${t}…`);
    try {
      setPlaying(false);
      const anchor = c.idxToTime(c.right - (c.plotW / c.barW) / 2); // keep the centre time in view
      const o = await api.setTf(t);
      const times = await api.times();
      c.setData(o.meta, t, o.tf_seconds, o.view.len, times, o.view, true);
      c.right = c.timeToIdx(anchor) + (c.plotW / c.barW) / 2;
      c.setInds(o.indicators, defs);
      setView(o.view);
      setTf(t);
      store.set("tf", t);
    } catch (e) { fail(e); }
    setBusy("");
  };

  const applyInds = (infos: IndInfo[]) => {
    setInds(infos);
    chart.current!.setInds(infos, defs);
    store.set("indicators", infos.map((i) => ({ def: i.def, params: i.params })));
  };

  // ---------------------------------------------------------------- replay + trading
  const apply = useCallback((v: View) => {
    chart.current!.setView(v);
    setView(v);
    if (v.replay_end) setPlaying(false);
  }, []);
  const run = (p: Promise<View>) => p.then(apply).catch(fail);

  const pickReplayStart = () => {
    const c = chart.current!;
    c.setTool(null);
    c.pickMode = true;
    setPicking(true);
    c.onPick = (i) => {
      setPicking(false);
      run(api.replayStart(i, 10_000));
    };
  };
  const stopReplay = () => { setPlaying(false); run(api.replayStop()); chart.current!.goToEnd(); };
  const replaying = view?.replay_time != null;

  useEffect(() => {
    if (!playing) return;
    const rate = Math.min(speed, 30);
    const n = Math.max(1, Math.round(speed / rate));
    let inFlight = false;
    const id = setInterval(() => {
      if (inFlight) return;
      inFlight = true;
      api.replayStep(n).then(apply).catch(fail).finally(() => { inFlight = false; });
    }, 1000 / rate);
    return () => clearInterval(id);
  }, [playing, speed, apply, fail]);

  // ---------------------------------------------------------------- keyboard
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest("input, select, textarea")) return;
      const c = chart.current!;
      if (e.key === "Delete" || e.key === "Backspace") c.deleteSelected();
      else if (e.key === "Escape") { c.cancel(); setTool(null); setPicking(false); }
      else if (replaying && e.key === "ArrowRight") { e.preventDefault(); run(e.shiftKey ? api.replayStepBar() : api.replayStep(1)); }
      else if (replaying && e.key === " ") { e.preventDefault(); setPlaying((p) => !p); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const pickTool = (t: DType | null) => {
    const c = chart.current!;
    c.setTool(t === tool ? null : t);
    setTool(t === tool ? null : t);
    setPicking(false);
  };
  const editSel = (patch: Partial<Drawing>) => {
    if (!selected) return;
    Object.assign(selected, patch);
    chart.current!.redraw();
    saveDrawings();
  };

  return (
    <div className="app">
      <header className="top">
        <button className="sym" onClick={() => setDialog("symbols")} title="Symbols">{sym ?? "Symbols…"} ▾</button>
        <select value={sym ?? ""} onChange={(e) => open(e.target.value, tf)} aria-label="Downloaded symbol">
          {local.map((s) => <option key={s.name}>{s.name}</option>)}
        </select>
        <span className="sep" />
        {TFS.map((t) => <button key={t} className={t === tf ? "on" : ""} onClick={() => changeTf(t)}>{t}</button>)}
        <span className="sep" />
        <button onClick={() => setDialog("indicators")} disabled={!sym}>ƒ Indicators</button>
        <span className="sep" />
        <button className={picking || replaying ? "on" : ""} onClick={replaying ? stopReplay : pickReplayStart} disabled={!sym}>
          {replaying ? "■ Exit replay" : picking ? "Pick a bar…" : "⏪ Replay"}
        </button>
        <span className="grow" />
        {busy && <span className="muted">{busy}</span>}
        <span className="muted small">v0.0.0-beta</span>
      </header>

      <aside className="tools">
        <button className={!tool ? "on" : ""} onClick={() => pickTool(null)} title="Cursor">➤</button>
        {TOOLS.map((t) => (
          <button key={t.type} className={tool === t.type ? "on" : ""} title={t.title} onClick={() => pickTool(t.type)}>{t.label}</button>
        ))}
        <hr />
        <button className={magnet ? "on" : ""} title="Magnet (snap to OHLC)" onClick={() => { chart.current!.magnet = !magnet; setMagnet(!magnet); }}>🧲</button>
        <button className={hidden ? "on" : ""} title="Hide all drawings" onClick={() => { chart.current!.hidden = !hidden; chart.current!.redraw(); setHidden(!hidden); }}>👁</button>
        <button title="Delete all drawings" onClick={() => { const c = chart.current!; c.drawings = []; c.select(null); saveDrawings(); c.redraw(); }}>🗑</button>
      </aside>

      <main className="chart-wrap">
        <div className="chart" ref={host} />
        {selected && (
          <div className="dtool">
            <input type="color" value={selected.color} onChange={(e) => editSel({ color: e.target.value })} aria-label="Color" />
            <select value={selected.width} onChange={(e) => editSel({ width: +e.target.value })} aria-label="Line width">
              {[1, 2, 3, 4].map((w) => <option key={w} value={w}>{w}px</option>)}
            </select>
            {selected.type === "text" && (
              <input autoFocus placeholder="Text" value={selected.text ?? ""} onChange={(e) => editSel({ text: e.target.value })} />
            )}
            <button className={selected.locked ? "on" : ""} onClick={() => editSel({ locked: !selected.locked })}>{selected.locked ? "🔒" : "🔓"}</button>
            <button onClick={() => chart.current!.cloneSelected()} title="Clone">⧉</button>
            <button onClick={() => chart.current!.deleteSelected()} title="Delete">🗑</button>
          </div>
        )}
        {error && <div className="toast" onClick={() => setError("")}>{error} <b>✕</b></div>}
      </main>

      {replaying && view && (
        <>
          <footer className="replay">
            <button onClick={() => setPlaying(!playing)} disabled={view.replay_end}>{playing ? "⏸ Pause" : "▶ Play"}</button>
            <button onClick={() => run(api.replayStep(1))} title="Next M1 (→)">+1m</button>
            <button onClick={() => run(api.replayStepBar())} title="Next bar (Shift+→)">⏭ Bar</button>
            <label>Speed
              <select value={speed} onChange={(e) => { setSpeed(+e.target.value); store.set("speed", +e.target.value); }}>
                {SPEEDS.map((s) => <option key={s} value={s}>{s} M1/s</option>)}
              </select>
            </label>
            <button onClick={pickReplayStart} title="Choose a new start bar">↺ Jump</button>
            <span className="muted">{fmtTime(view.replay_time!)}{view.replay_end ? " · end of data" : ""}</span>
            <span className="grow" />
            <button onClick={stopReplay}>Exit</button>
          </footer>
          <TradePanel view={view} digits={digits} run={run} />
        </>
      )}

      {dialog === "symbols" && (
        <SymbolDialog local={local} onClose={() => setDialog(null)}
          onChanged={() => api.localSymbols().then(setLocal)}
          onOpen={(s) => { setDialog(null); open(s, tf, defs, !sym); }} />
      )}
      {dialog === "indicators" && (
        <IndicatorDialog defs={defs} active={inds} onClose={() => setDialog(null)}
          onAdd={(d, p) => api.addIndicator(d, p).then(applyInds).catch(fail)}
          onUpdate={(id, p) => api.updateIndicator(id, p).then(applyInds).catch(fail)}
          onRemove={(id) => api.removeIndicator(id).then(applyInds).catch(fail)} />
      )}
    </div>
  );
}

function TradePanel({ view, digits, run }: { view: View; digits: number; run: (p: Promise<View>) => void }) {
  const [lots, setLots] = useState(store.get("lots", "0.1"));
  const [sl, setSl] = useState("");
  const [tp, setTp] = useState("");
  const sim = view.sim!;
  const f = (p: number) => p.toFixed(digits);
  const money = (v: number) => (v >= 0 ? "+" : "") + v.toFixed(2);
  const order = (side: Side) => {
    store.set("lots", lots);
    run(api.order(side, +lots, num(sl), num(tp)));
  };
  const wins = sim.history.filter((t) => t.pnl > 0).length;
  const net = sim.balance - sim.start_balance;

  return (
    <aside className="trade">
      <div className="kv"><span>Balance</span><b>{sim.balance.toFixed(2)}</b></div>
      <div className="kv"><span>Equity</span><b className={sim.equity >= sim.balance ? "up" : "down"}>{sim.equity.toFixed(2)}</b></div>
      <div className="kv"><span>Net</span><b className={net >= 0 ? "up" : "down"}>{money(net)}</b></div>
      <div className="kv"><span>Trades</span><b>{sim.history.length} · {sim.history.length ? Math.round((wins / sim.history.length) * 100) : 0}% win</b></div>
      <hr />
      <label>Lots <input value={lots} onChange={(e) => setLots(e.target.value)} /></label>
      <label>SL <input value={sl} placeholder="price" onChange={(e) => setSl(e.target.value)} /></label>
      <label>TP <input value={tp} placeholder="price" onChange={(e) => setTp(e.target.value)} /></label>
      <div className="buysell">
        <button className="sell" onClick={() => order("sell")}>SELL<br />{f(view.bid)}</button>
        <button className="buy" onClick={() => order("buy")}>BUY<br />{f(view.ask)}</button>
      </div>
      <h4>Positions</h4>
      {sim.positions.map((p) => (
        <div className="pos" key={p.id}>
          <div className="kv">
            <span className={p.side === "buy" ? "up" : "down"}>#{p.id} {p.side.toUpperCase()} {p.lots} @ {f(p.entry)}</span>
            <b className={p.pnl >= 0 ? "up" : "down"}>{money(p.pnl)}</b>
          </div>
          <div className="kv">
            <input defaultValue={p.sl ?? ""} placeholder="SL" aria-label="Stop loss"
              onBlur={(e) => num(e.target.value) !== p.sl && run(api.modifyPosition(p.id, num(e.target.value), p.tp))} />
            <input defaultValue={p.tp ?? ""} placeholder="TP" aria-label="Take profit"
              onBlur={(e) => num(e.target.value) !== p.tp && run(api.modifyPosition(p.id, p.sl, num(e.target.value)))} />
            <button onClick={() => run(api.closePosition(p.id))}>Close</button>
          </div>
        </div>
      ))}
      {!sim.positions.length && <div className="muted small">None</div>}
      <h4>History</h4>
      <div className="scroll">
        {sim.history.slice().reverse().map((t) => (
          <div className="kv small" key={t.id}>
            <span>#{t.id} {t.side} {t.lots} {t.reason}</span>
            <b className={t.pnl >= 0 ? "up" : "down"}>{money(t.pnl)}</b>
          </div>
        ))}
      </div>
    </aside>
  );
}
