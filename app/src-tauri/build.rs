use std::{env, path::Path};

fn main() {
    // Release builds embed the PyInstaller collector (built by build.bat) so the app is one exe.
    println!("cargo::rustc-check-cfg=cfg(embedded_collector)");
    let exe = Path::new(&env::var("CARGO_MANIFEST_DIR").unwrap()).join("../../collector/dist/collector.exe");
    println!("cargo:rerun-if-changed={}", exe.display());
    if env::var("PROFILE").as_deref() == Ok("release") && exe.exists() {
        println!("cargo:rustc-cfg=embedded_collector");
        println!("cargo:rustc-env=COLLECTOR_EXE={}", exe.canonicalize().unwrap().display());
    }
    tauri_build::build()
}
