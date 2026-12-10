//! Generates the module list for src/indicators/custom/*.rs and src/indicators/private/*.rs.
//! private/ is gitignored (local-only indicators) and may not exist.
//! Each file must define `pub fn register(r: &mut Registry)`.
use std::{env, fs, path::Path};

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
    let code = format!("{mods}\npub fn register(r: &mut crate::indicator::Registry) {{\n    let _ = &r;\n{calls}}}\n");
    fs::write(Path::new(&env::var("OUT_DIR").unwrap()).join("custom_indicators.rs"), code).unwrap();
}
