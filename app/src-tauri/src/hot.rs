//! Hot reload of indicators: when an indicator source changes, build wick_core as a DLL and
//! swap its registry into the running engine. Replay and open positions are kept.
//!
//! Rust has no stable ABI, so a DLL is only used if `wick_abi()` matches: same compiler and same
//! source for the types that cross the boundary (see core/build.rs).
use crate::{err, AppState, Res};
use serde::Serialize;
use std::ffi::c_void;
use std::os::windows::{ffi::OsStrExt, process::CommandExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use std::time::{Duration, SystemTime};
use tauri::{AppHandle, Emitter, Manager};
use wick_core::engine::IndInfo;
use wick_core::indicator::{Meta, Registry};
use wick_core::indicators::{wick_abi, wick_registry};

type MakeRegistry = fn() -> Result<Registry, String>;
static CURRENT: Mutex<MakeRegistry> = Mutex::new(wick_registry);

/// The newest registry: the one built into the exe, or the last one hot loaded.
pub fn registry() -> Res<Registry> {
    let make = *CURRENT.lock().map_err(err)?;
    make()
}

pub fn defs() -> Res<Vec<Meta>> {
    Ok(registry()?.0.into_iter().map(|d| d.meta).collect())
}

#[derive(Clone, Serialize)]
#[serde(tag = "state", rename_all = "lowercase")]
enum Event {
    Building,
    Error { msg: String },
    Ready { defs: Vec<Meta>, indicators: Vec<IndInfo> },
}

extern "system" {
    fn LoadLibraryW(path: *const u16) -> *mut c_void;
    fn GetProcAddress(module: *mut c_void, name: *const u8) -> *mut c_void;
}

/// Modification times of the sources that can be hot reloaded. Folders are listed too, so a
/// deleted file counts as a change.
fn snapshot(src: &Path) -> Vec<(PathBuf, SystemTime)> {
    let dirs = ["indicators", "indicators/custom", "indicators/private"].map(|d| src.join(d));
    let mut paths = vec![src.join("ta.rs")];
    for d in dirs {
        let files = std::fs::read_dir(&d).into_iter().flatten().flatten().map(|e| e.path());
        paths.extend(files.filter(|p| p.extension().is_some_and(|x| x == "rs")));
        paths.push(d);
    }
    paths.sort();
    paths.into_iter().filter_map(|p| { let t = p.metadata().ok()?.modified().ok()?; Some((p, t)) }).collect()
}

/// Watch the sources this exe was built from. Does nothing if they are not on this machine.
pub fn watch(app: AppHandle) {
    let Ok(repo) = std::path::absolute(concat!(env!("CARGO_MANIFEST_DIR"), "/../..")) else { return };
    let src = repo.join("core/src");
    if !src.is_dir() { return; }
    std::thread::spawn(move || {
        std::fs::remove_dir_all(repo.join("target/hot/loaded")).ok(); // DLLs of earlier runs
        let built = std::env::current_exe().and_then(|p| p.metadata()?.modified()).unwrap_or(SystemTime::UNIX_EPOCH);
        let mut seen = snapshot(&src);
        // Sources edited while the app was closed: build right away.
        let mut pending = seen.iter().any(|(_, t)| *t > built);
        for n in 0.. {
            if pending {
                pending = false;
                app.emit("indicators", Event::Building).ok();
                let ev = reload(&app, &repo, n).unwrap_or_else(|msg| Event::Error { msg });
                app.emit("indicators", ev).ok();
            }
            // ponytail: 500 ms polling of a few files, use ReadDirectoryChangesW if there are ever thousands
            std::thread::sleep(Duration::from_millis(500));
            let mut now = snapshot(&src);
            while now != seen { // wait until the files stop changing
                (seen, pending) = (now, true);
                std::thread::sleep(Duration::from_millis(300));
                now = snapshot(&src);
            }
        }
    });
}

fn reload(app: &AppHandle, repo: &Path, n: u32) -> Res<Event> {
    let hot = repo.join("target/hot");
    let out = Command::new("cargo")
        .args(["rustc", "-q", "-p", "wick_core", "--lib", "--release", "--crate-type", "cdylib"])
        .args(["--message-format", "short", "--config", "profile.release.lto=false", "--target-dir"])
        .arg(&hot)
        .current_dir(repo)
        .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
        .output()
        .map_err(|e| format!("cannot run cargo: {e}"))?;
    if !out.status.success() {
        let log = String::from_utf8_lossy(&out.stderr);
        let errors: Vec<_> = log.lines().filter(|l| l.contains("error")).take(5).collect();
        return Err(format!("Indicator build failed\n{}", if errors.is_empty() { log.trim().to_string() } else { errors.join("\n") }));
    }

    // Load a copy: Windows locks a loaded DLL, which would block the next build.
    let dir = hot.join("loaded");
    std::fs::create_dir_all(&dir).map_err(err)?;
    let dll = dir.join(format!("{}-{n}.dll", std::process::id()));
    std::fs::copy(hot.join("release/wick_core.dll"), &dll).map_err(err)?;
    let make = load(&dll)?;
    let reg = make()?;

    *CURRENT.lock().map_err(err)? = make;
    let mut indicators = vec![];
    if let Some(e) = app.state::<AppState>().0.lock().map_err(err)?.as_mut() {
        e.set_registry(reg);
        indicators = e.indicators();
    }
    Ok(Event::Ready { defs: defs()?, indicators })
}

/// The DLL is never unloaded: names, colors and code of its indicators stay in use.
fn load(dll: &Path) -> Res<MakeRegistry> {
    let wide: Vec<u16> = dll.as_os_str().encode_wide().chain([0]).collect();
    // SAFETY: both symbols are defined in core/src/indicators/mod.rs. `wick_abi` is extern "C";
    // `wick_registry` uses the Rust ABI and is only used after the ABI check.
    unsafe {
        let module = LoadLibraryW(wide.as_ptr());
        if module.is_null() { return Err(format!("cannot load {}: {}", dll.display(), std::io::Error::last_os_error())); }
        let abi = GetProcAddress(module, c"wick_abi".as_ptr().cast());
        let make = GetProcAddress(module, c"wick_registry".as_ptr().cast());
        if abi.is_null() || make.is_null() { return Err("indicator DLL has no wick_abi / wick_registry".into()); }
        if std::mem::transmute::<*mut c_void, extern "C" fn() -> u64>(abi)() != wick_abi() {
            return Err("The indicator framework or the Rust compiler changed. Run build.bat and restart the app.".into());
        }
        Ok(std::mem::transmute::<*mut c_void, MakeRegistry>(make))
    }
}
