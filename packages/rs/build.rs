//! Compiles Parade's rules to machine code, so that a program neither carries a compiler nor
//! waits for one when it starts.

use std::{env, fs, path::Path};

fn main() {
    println!("cargo::rerun-if-changed=rules.wasm");
    let wasm = fs::read("rules.wasm")
        .expect("rules.wasm is missing. Build it with `bun run rules` in the repository's root.");
    let mut config = wasmtime::Config::new();
    config.target(&env::var("TARGET").unwrap()).unwrap();
    let engine = wasmtime::Engine::new(&config).unwrap();
    let native = engine.precompile_module(&wasm).unwrap();
    fs::write(Path::new(&env::var("OUT_DIR").unwrap()).join("rules.bin"), native).unwrap();
}
