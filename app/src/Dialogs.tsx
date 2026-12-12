import { useEffect, useMemo, useState } from "react";
import { api, IndInfo, IndMeta, Input, LocalSymbol, Mt5Symbol, SOURCES } from "./api";
import { DEFAULTS, Settings } from "./chart/Chart";
import { Icon } from "./icons";

const date = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);

export function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: React.ReactNode; wide?: boolean }) {
  return (
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={"modal" + (wide ? " wide" : "")} role="dialog" aria-label={title}>
        <div className="modal-head">
          <b>{title}</b>
          <button onClick={onClose} aria-label="Close"><Icon name="x" /></button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function SymbolDialog({ local, onClose, onOpen, onChanged }: {
  local: LocalSymbol[]; onClose: () => void; onOpen: (s: string) => void; onChanged: () => void;
}) {
  const [remote, setRemote] = useState<Mt5Symbol[] | null>(null);
  const [err, setErr] = useState("");
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState<Record<string, string>>({});

  useEffect(() => {
    api.mt5Symbols().then(setRemote).catch((e) => setErr(String(e)));
    const un = api.onDownload(({ symbol, msg }) => {
      if (msg.progress) setBusy((b) => ({ ...b, [symbol]: `${msg.progress} · ${msg.bars?.toLocaleString()} bars` }));
    });
    return () => { un.then((f) => f()); };
  }, []);

  const get = async (name: string) => {
    setBusy((b) => ({ ...b, [name]: "starting…" }));
    try {
      await api.download(name);
      onChanged();
    } catch (e) {
      setErr(`${name}: ${e}`);
    } finally {
      setBusy((b) => { const { [name]: _, ...rest } = b; return rest; });
    }
  };

  const f = filter.toLowerCase();
  const shown = useMemo(() => (remote ?? []).filter((s) => !f || s.name.toLowerCase().includes(f) || s.description.toLowerCase().includes(f)), [remote, f]);

  return (
    <Modal title="Symbols" onClose={onClose} wide>
      {err && <div className="error">{err}</div>}
      <div className="cols">
        <section>
          <h4>Downloaded</h4>
          <table>
            <thead><tr><th>Symbol</th><th>M1 bars</th><th>Range</th><th /></tr></thead>
            <tbody>
              {local.map((s) => (
                <tr key={s.name}>
                  <td><a onClick={() => onOpen(s.name)}>{s.name}</a></td>
                  <td>{s.bars.toLocaleString()}</td>
                  <td>{date(s.first)} → {date(s.last)}</td>
                  <td>{busy[s.name] ? <span className="muted">{busy[s.name]}</span> : <button onClick={() => get(s.name)}>Update</button>}</td>
                </tr>
              ))}
              {!local.length && <tr><td colSpan={4} className="muted">Nothing yet. Download a symbol from MT5 →</td></tr>}
            </tbody>
          </table>
        </section>
        <section>
          <h4>MT5 terminal</h4>
          <input placeholder="Filter…" value={filter} onChange={(e) => setFilter(e.target.value)} autoFocus />
          <div className="scroll">
            {!remote && !err && <div className="muted">Connecting to MT5…</div>}
            <table>
              <tbody>
                {shown.map((s) => (
                  <tr key={s.name}>
                    <td><b>{s.name}</b><div className="muted small">{s.description}</div></td>
                    <td>{busy[s.name] ? <span className="muted">{busy[s.name]}</span>
                      : <button onClick={() => get(s.name)}>{local.some((l) => l.name === s.name) ? "Update" : "Download"}</button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </div>
      <p className="muted small">The first download fetches all M1 history the broker has, one year at a time. It can take several minutes. In MT5, set Tools → Options → Charts → "Max bars in chart" to Unlimited.</p>
    </Modal>
  );
}

function InputField({ input, value, onChange }: { input: Input; value: number; onChange: (v: number) => void }) {
  switch (input.kind) {
    case "bool":
      return <input type="checkbox" checked={value !== 0} onChange={(e) => onChange(e.target.checked ? 1 : 0)} />;
    case "source":
      return (
        <select value={value} onChange={(e) => onChange(+e.target.value)}>
          {SOURCES.map((s, i) => <option key={s} value={i}>{s}</option>)}
        </select>
      );
    case "choice":
      return (
        <select value={value} onChange={(e) => onChange(+e.target.value)}>
          {input.options.map((s, i) => <option key={s} value={i}>{s}</option>)}
        </select>
      );
    default:
      return <input type="number" value={value} min={input.min} max={input.max} step={input.kind === "float" ? input.step : 1}
        onChange={(e) => onChange(+e.target.value)} />;
  }
}

export function defaults(def: IndMeta): Record<string, number> {
  return Object.fromEntries(def.inputs.map((i) => [i.key,
    i.kind === "bool" ? +i.default : i.kind === "source" ? SOURCES.indexOf(i.default) : i.default]));
}

export function IndicatorDialog({ defs, active, onClose, onAdd, onUpdate, onRemove }: {
  defs: IndMeta[]; active: IndInfo[]; onClose: () => void;
  onAdd: (def: string, p: Record<string, number>) => void;
  onUpdate: (id: number, p: Record<string, number>) => void;
  onRemove: (id: number) => void;
}) {
  const [edit, setEdit] = useState<{ def: IndMeta; id: number | null; params: Record<string, number> } | null>(null);
  const [filter, setFilter] = useState("");

  if (edit) {
    return (
      <Modal title={edit.def.name} onClose={onClose}>
        <div className="form">
          {edit.def.inputs.map((i) => (
            <label key={i.key}>
              <span>{i.label}</span>
              <InputField input={i} value={edit.params[i.key]} onChange={(v) => setEdit({ ...edit, params: { ...edit.params, [i.key]: v } })} />
            </label>
          ))}
          {!edit.def.inputs.length && <div className="muted">No settings.</div>}
        </div>
        <div className="actions">
          <button onClick={() => setEdit(null)}>Back</button>
          <button className="primary" onClick={() => {
            if (edit.id == null) onAdd(edit.def.id, edit.params); else onUpdate(edit.id, edit.params);
            setEdit(null);
          }}>{edit.id == null ? "Add" : "Apply"}</button>
        </div>
      </Modal>
    );
  }

  const f = filter.toLowerCase();
  return (
    <Modal title="Indicators" onClose={onClose}>
      {active.length > 0 && <>
        <h4>On chart</h4>
        {active.map((a) => {
          const def = defs.find((d) => d.id === a.def);
          if (!def) return null;
          return (
            <div className="row" key={a.id}>
              <span>{def.name} <span className="muted">{def.inputs.filter((i) => i.kind === "int" || i.kind === "float").map((i) => a.params[i.key]).join(", ")}</span></span>
              <span>
                <button onClick={() => setEdit({ def, id: a.id, params: { ...a.params } })}>Settings</button>
                <button onClick={() => onRemove(a.id)} aria-label={`Remove ${def.name}`}><Icon name="x" /></button>
              </span>
            </div>
          );
        })}
        <h4>Add</h4>
      </>}
      <input placeholder="Search…" value={filter} onChange={(e) => setFilter(e.target.value)} autoFocus />
      <div className="scroll">
        {defs.filter((d) => !f || d.name.toLowerCase().includes(f) || d.id.includes(f)).map((d) => (
          <div className="row clickable" key={d.id} onClick={() => setEdit({ def: d, id: null, params: defaults(d) })}>
            <span>{d.name}</span>
            <span className="muted small">{d.id.startsWith("custom.") ? "custom" : d.overlay ? "overlay" : "pane"}</span>
          </div>
        ))}
      </div>
    </Modal>
  );
}

type Opt = [value: string | number, label: string][];
const TZ: Opt = Array.from({ length: 27 }, (_, i) => i - 12)
  .concat([3.5, 4.5, 5.5, 5.75, 6.5, 9.5]).sort((a, b) => a - b)
  .map((h) => [h, h === 0 ? "UTC" : `UTC${h > 0 ? "+" : "-"}${Math.floor(Math.abs(h))}:${String(Math.round((Math.abs(h) % 1) * 60)).padStart(2, "0")}`]);
const SELECTS: Partial<Record<keyof Settings, Opt>> = {
  crossStyle: [["dashed", "Dashed"], ["dotted", "Dotted"], ["solid", "Solid"]],
  scale: [["linear", "Linear"], ["log", "Logarithmic"], ["percent", "Percent"]],
  uiZoom: [0.8, 0.9, 1, 1.1, 1.25, 1.5].map((z) => [z, `${Math.round(z * 100)}%`]),
  tz: TZ,
};
const SECTIONS: [string, [keyof Settings, string][]][] = [
  ["Theme", [["bg", "Background"], ["panel", "Panels"], ["border", "Borders"], ["text", "Text"], ["accent", "Accent"]]],
  ["Candles", [["up", "Up body"], ["down", "Down body"], ["wickUp", "Up wick"], ["wickDown", "Down wick"]]],
  ["Grid & crosshair", [["vertGrid", "Vertical grid"], ["horzGrid", "Horizontal grid"], ["grid", "Grid color"], ["crosshair", "Crosshair color"], ["crossStyle", "Crosshair style"]]],
  ["Scales", [["scale", "Price scale"], ["uiZoom", "UI zoom"]]],
  ["Labels", [["priceLine", "Last price line"], ["ohlcLegend", "OHLC legend"], ["indLegend", "Indicator values"]]],
  ["Time", [["tz", "Timezone (from data time)"]]],
];

/** Changes apply live; the parent persists them. */
export function SettingsDialog({ value, onChange, onClose }: { value: Settings; onChange: (s: Settings) => void; onClose: () => void }) {
  const set = (k: keyof Settings, v: unknown) => onChange({ ...value, [k]: v });
  const field = (k: keyof Settings) => {
    const v = value[k], opts = SELECTS[k];
    if (opts) {
      return (
        <select value={String(v)} onChange={(e) => set(k, typeof DEFAULTS[k] === "number" ? +e.target.value : e.target.value)}>
          {opts.map(([o, l]) => <option key={o} value={String(o)}>{l}</option>)}
        </select>
      );
    }
    if (typeof v === "boolean") return <input type="checkbox" checked={v} onChange={(e) => set(k, e.target.checked)} />;
    return <input type="color" value={String(v)} onChange={(e) => set(k, e.target.value)} />;
  };
  return (
    <Modal title="Settings" onClose={onClose} wide>
      <div className="scroll settings">
        {SECTIONS.map(([title, rows]) => (
          <section key={title} className="form">
            <h4>{title}</h4>
            {rows.map(([k, label]) => <label key={k}>{label} {field(k)}</label>)}
          </section>
        ))}
      </div>
      <div className="actions">
        <button onClick={() => onChange(DEFAULTS)}>Reset to defaults</button>
        <button className="primary" onClick={onClose}>Done</button>
      </div>
    </Modal>
  );
}
