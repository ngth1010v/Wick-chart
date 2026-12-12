#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod hot;

use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::Mutex;
use tauri::ipc::Response;
use tauri::{AppHandle, Emitter, Manager, State};
use wick_core::data::{load_m1, load_meta, SymbolMeta};
use wick_core::engine::{Engine, IndInfo, IndShapes, View};
use wick_core::indicator::Meta;
use wick_core::sim::Side;
use wick_core::tf::Tf;

type Res<T> = Result<T, String>;
struct AppState(Mutex<Option<Engine>>);

fn err(e: impl std::fmt::Display) -> String { e.to_string() }

fn root(app: &AppHandle) -> Res<PathBuf> {
    app.path().app_local_data_dir().map_err(err)
}

fn data_dir(app: &AppHandle) -> Res<PathBuf> {
    let d = root(app)?.join("data");
    std::fs::create_dir_all(&d).map_err(err)?;
    Ok(d)
}

fn with<T>(s: &State<AppState>, f: impl FnOnce(&mut Engine) -> Res<T>) -> Res<T> {
    let mut g = s.0.lock().map_err(err)?;
    f(g.as_mut().ok_or("no symbol open")?)
}

fn parse_tf(tf: &str) -> Res<Tf> { Tf::parse(tf).ok_or(format!("bad timeframe '{tf}'")) }

// ------------------------------------------------------------------ collector

#[cfg(embedded_collector)]
fn collector(app: &AppHandle) -> Res<Command> {
    const EXE: &[u8] = include_bytes!(env!("COLLECTOR_EXE"));
    // Name by size so a new build never runs a stale copy.
    let path = root(app)?.join(format!("collector-{}.exe", EXE.len()));
    if !path.exists() {
        let tmp = path.with_extension("tmp");
        std::fs::write(&tmp, EXE).map_err(err)?;
        std::fs::rename(&tmp, &path).map_err(err)?;
    }
    Ok(Command::new(path))
}

#[cfg(not(embedded_collector))]
fn collector(_: &AppHandle) -> Res<Command> {
    let mut c = Command::new("python");
    c.arg(concat!(env!("CARGO_MANIFEST_DIR"), "/../../collector/collector.py"));
    Ok(c)
}

/// Run the collector; every stdout line is JSON. Returns the last line.
fn run_collector(app: &AppHandle, args: &[&str], on_line: impl Fn(&Value)) -> Res<Value> {
    let mut cmd = collector(app)?;
    cmd.args(args).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = cmd.spawn().map_err(|e| format!("cannot start collector: {e}"))?;
    let mut last = Value::Null;
    for line in BufReader::new(child.stdout.take().unwrap()).lines() {
        let Ok(v) = serde_json::from_str::<Value>(&line.map_err(err)?) else { continue };
        on_line(&v);
        last = v;
    }
    let mut stderr = String::new();
    child.stderr.take().unwrap().read_to_string(&mut stderr).ok();
    child.wait().map_err(err)?;
    match last.get("error") {
        Some(e) => Err(e.as_str().unwrap_or("collector error").to_string()),
        None if last.is_null() => Err(format!("collector produced no output. {}", stderr.trim())),
        None => Ok(last),
    }
}

#[tauri::command(async)]
fn mt5_symbols(app: AppHandle) -> Res<Value> {
    Ok(run_collector(&app, &["symbols"], |_| {})?["symbols"].take())
}

#[tauri::command(async)]
fn download(app: AppHandle, symbol: String) -> Res<Value> {
    let dir = data_dir(&app)?;
    run_collector(&app, &["download", &symbol, &dir.to_string_lossy()], |v| {
        app.emit("download", serde_json::json!({ "symbol": symbol, "msg": v })).ok();
    })
}

#[derive(Serialize)]
struct LocalSymbol { name: String, bars: u64, first: i64, last: i64 }

#[tauri::command(async)]
fn local_symbols(app: AppHandle) -> Res<Vec<LocalSymbol>> {
    let time_at = |f: &mut std::fs::File, pos: u64| -> std::io::Result<i64> {
        let mut b = [0u8; 8];
        f.seek(SeekFrom::Start(pos))?;
        f.read_exact(&mut b)?;
        Ok(i64::from_le_bytes(b))
    };
    let mut out = vec![];
    for e in std::fs::read_dir(data_dir(&app)?).map_err(err)?.flatten() {
        let p = e.path();
        if p.extension().is_none_or(|x| x != "m1") { continue; }
        let Ok(mut f) = std::fs::File::open(&p) else { continue };
        let bars = f.metadata().map_err(err)?.len() / 64;
        if bars == 0 { continue; }
        let (Ok(first), Ok(last)) = (time_at(&mut f, 0), time_at(&mut f, (bars - 1) * 64)) else { continue };
        out.push(LocalSymbol { name: p.file_stem().unwrap().to_string_lossy().into(), bars, first, last });
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(out)
}

// ------------------------------------------------------------------ chart

#[derive(Serialize)]
struct Opened { meta: SymbolMeta, tf_seconds: i64, view: View, indicators: Vec<IndInfo> }

fn opened(e: &Engine) -> Opened {
    Opened { meta: e.meta.clone(), tf_seconds: e.tf().seconds(), view: e.view(), indicators: e.indicators() }
}

#[tauri::command(async)]
fn open_symbol(app: AppHandle, s: State<AppState>, name: String, tf: String) -> Res<Opened> {
    let tf = parse_tf(&tf)?;
    let dir = data_dir(&app)?;
    let meta = load_meta(&dir.join(format!("{name}.json"))).map_err(|e| format!("{name}.json: {e}"))?;
    let m1 = load_m1(&dir.join(format!("{name}.m1"))).map_err(|e| format!("{name}.m1: {e}"))?;
    let mut g = s.0.lock().map_err(err)?;
    match g.as_mut() {
        Some(e) => {
            e.load(meta, m1);
            if e.tf() != tf { e.set_tf(tf); }
        }
        None => *g = Some(Engine::new(hot::registry()?, meta, m1, tf)),
    }
    Ok(opened(g.as_ref().unwrap()))
}

#[tauri::command(async)]
fn set_tf(s: State<AppState>, tf: String) -> Res<Opened> {
    let tf = parse_tf(&tf)?;
    with(&s, |e| { e.set_tf(tf); Ok(opened(e)) }) // replay cursor is an M1 index, so replay survives
}

#[tauri::command(async)]
fn times(s: State<AppState>) -> Res<Response> {
    with(&s, |e| Ok(Response::new(bytemuck::cast_slice(&e.times()).to_vec())))
}

#[tauri::command(async)]
fn window(s: State<AppState>, from: usize, to: usize) -> Res<Response> {
    with(&s, |e| Ok(Response::new(bytemuck::cast_slice(&e.window(from, to)).to_vec())))
}

#[tauri::command(async)]
fn shapes(s: State<AppState>, from: usize, to: usize) -> Res<Vec<IndShapes>> {
    with(&s, |e| Ok(e.shapes(from, to)))
}

#[tauri::command]
fn indicator_defs() -> Res<Vec<Meta>> { hot::defs() }

/// Called by the UI once it listens for "indicators" events. `tauri dev` already rebuilds by itself.
#[tauri::command]
fn watch_indicators(app: AppHandle) {
    static ONCE: std::sync::Once = std::sync::Once::new();
    if !cfg!(debug_assertions) { ONCE.call_once(|| hot::watch(app)); }
}

#[tauri::command(async)]
fn add_indicator(s: State<AppState>, def: String, params: HashMap<String, f64>) -> Res<Vec<IndInfo>> {
    with(&s, |e| { e.add_indicator(&def, &params)?; Ok(e.indicators()) })
}

#[tauri::command(async)]
fn update_indicator(s: State<AppState>, id: u32, params: HashMap<String, f64>) -> Res<Vec<IndInfo>> {
    with(&s, |e| { e.update_indicator(id, &params)?; Ok(e.indicators()) })
}

#[tauri::command(async)]
fn remove_indicator(s: State<AppState>, id: u32) -> Res<Vec<IndInfo>> {
    with(&s, |e| { e.remove_indicator(id); Ok(e.indicators()) })
}

// ------------------------------------------------------------------ replay + sim

#[tauri::command(async)]
fn replay_start(s: State<AppState>, index: usize, balance: f64) -> Res<View> {
    with(&s, |e| { e.replay_start(index, balance); Ok(e.view()) })
}

#[tauri::command(async)]
fn replay_step(s: State<AppState>, n: usize) -> Res<View> {
    with(&s, |e| { e.replay_step(n); Ok(e.view()) })
}

#[tauri::command(async)]
fn replay_step_bar(s: State<AppState>) -> Res<View> {
    with(&s, |e| { e.replay_step_bar(); Ok(e.view()) })
}

#[tauri::command(async)]
fn replay_stop(s: State<AppState>) -> Res<View> {
    with(&s, |e| { e.replay_stop(); Ok(e.view()) })
}

#[tauri::command(async)]
fn order(s: State<AppState>, side: Side, lots: f64, sl: Option<f64>, tp: Option<f64>) -> Res<View> {
    with(&s, |e| { e.order(side, lots, sl, tp)?; Ok(e.view()) })
}

#[tauri::command(async)]
fn modify_position(s: State<AppState>, id: u32, sl: Option<f64>, tp: Option<f64>) -> Res<View> {
    with(&s, |e| { e.modify(id, sl, tp)?; Ok(e.view()) })
}

#[tauri::command(async)]
fn close_position(s: State<AppState>, id: u32) -> Res<View> {
    with(&s, |e| { e.close(id)?; Ok(e.view()) })
}

fn main() {
    tauri::Builder::default()
        .manage(AppState(Mutex::new(None)))
        .invoke_handler(tauri::generate_handler![
            mt5_symbols, download, local_symbols, open_symbol, set_tf, times, window, shapes,
            indicator_defs, watch_indicators, add_indicator, update_indicator, remove_indicator,
            replay_start, replay_step, replay_step_bar, replay_stop, order, modify_position, close_position
        ])
        .run(tauri::generate_context!())
        .expect("error while running WickChart");
}
