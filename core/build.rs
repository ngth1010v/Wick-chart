//! Generates the module list for src/indicators/custom/*.rs and src/indicators/private/*.rs.
//! private/ is gitignored (local-only indicators) and may not exist.
//! Each file must define `pub fn register(r: &mut Registry)`.
use std::hash::{DefaultHasher, Hash, Hasher};
use std::{env, fs, path::Path, process::Command};

fn main() {
    let root = Path::new(&env::var("CARGO_MANIFEST_DIR").unwrap()).join("src/indicators");
    let (mut mods, mut calls) = (String::new(), String::new());
    for sub in ["custom", "private"] {
        let dir = root.join(sub);
        println!("cargo:rerun-if-changed={}", dir.display());
        let mut files: Vec<_> = fs::read_dir(&dir).map(|rd| rd.flatten().map(|e| e.path()).collect()).unwrap_or_default();
        files.retain(|p| p.extension().is_some_and(|e| e == "rs"));
        files.sort();
        for p in &files {
            let name = format!("{sub}_{}", p.file_stem().unwrap().to_string_lossy().replace(['-', ' ', '.'], "_"));
            println!("cargo:rerun-if-changed={}", p.display());
            mods += &format!("#[path = {:?}] mod {name};\n", p.display().to_string().replace('\\', "/"));
            calls += &format!("    {name}::register(r);\n");
        }
    }

    // Fingerprint of everything that decides the layout of types shared with a hot loaded DLL
    // (app/src-tauri/src/hot.rs): the compiler and the files that define those types.
    let mut h = DefaultHasher::new();
    Command::new(env::var("RUSTC").unwrap()).arg("-vV").output().unwrap().stdout.hash(&mut h);
    for f in ["indicator.rs", "data.rs"] {
        let p = root.join("..").join(f);
        println!("cargo:rerun-if-changed={}", p.display());
        fs::read_to_string(&p).unwrap().replace('\r', "").hash(&mut h);
    }
    println!("cargo:rustc-env=WICK_ABI={}", h.finish());

    let code = format!("{mods}\npub fn register(r: &mut crate::indicator::Registry) {{\n    let _ = &r;\n{calls}}}\n");
    fs::write(Path::new(&env::var("OUT_DIR").unwrap()).join("custom_indicators.rs"), code).unwrap();
}
