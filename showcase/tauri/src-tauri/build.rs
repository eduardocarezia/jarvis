// On macOS, compiles the Swift helpers into the sidecar paths Tauri bundles (externalBin):
// jarvis-voice (talk chord + speech) and jarvis-hands (window capture, reading and controlling apps).
fn main() {
    #[cfg(target_os = "macos")]
    {
        build_swift_helper("voice");
        build_swift_helper("hands");
    }
    tauri_build::build()
}

#[cfg(target_os = "macos")]
fn build_rnnoise(manifest_dir: &std::path::Path, target: &str) -> (std::path::PathBuf, std::path::PathBuf) {
    use std::process::Command;
    println!("cargo:rerun-if-changed=rnnoise-ffi/src");
    println!("cargo:rerun-if-changed=rnnoise-ffi/Cargo.toml");
    println!("cargo:rerun-if-changed=rnnoise-ffi/rnnoise_bridge.h");
    let crate_dir = manifest_dir.join("rnnoise-ffi");
    let manifest = crate_dir.join("Cargo.toml");
    let target_dir = crate_dir.join("target");
    let cargo = std::env::var("CARGO").unwrap_or_else(|_| "cargo".to_owned());
    let status = Command::new(cargo)
        .args(["build", "--release", "--manifest-path"])
        .arg(&manifest)
        .args(["--target", target, "--target-dir"])
        .arg(&target_dir)
        .env("MACOSX_DEPLOYMENT_TARGET", "11.0")
        .env_remove("CARGO_TARGET_DIR")
        .env_remove("CARGO_ENCODED_RUSTFLAGS")
        .env_remove("RUSTFLAGS")
        .status()
        .expect("cargo not found while building rnnoise-ffi");
    assert!(status.success(), "building rnnoise-ffi staticlib failed");
    let header = crate_dir.join("rnnoise_bridge.h");
    let lib = target_dir.join(target).join("release").join("libjarvis_rnnoise.a");
    assert!(lib.is_file(), "expected rnnoise staticlib at {}", lib.display());
    (header, lib)
}

#[cfg(target_os = "macos")]
fn build_swift_helper(name: &str) {
    use std::path::PathBuf;
    use std::process::Command;
    println!("cargo:rerun-if-changed={name}");
    println!("cargo:rerun-if-changed=shared");
    let target = std::env::var("TARGET").expect("cargo sets TARGET");
    let arch = if target.starts_with("aarch64") { "arm64" } else { "x86_64" };
    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").expect("cargo sets this"));
    let dir = manifest_dir.join("binaries");
    std::fs::create_dir_all(&dir).expect("create binaries dir");
    let out = dir.join(format!("jarvis-{name}-{target}"));
    let mut cmd = Command::new("swiftc");
    cmd.args(["-O", "-swift-version", "5", "-target", &format!("{arch}-apple-macos11.0")])
        // Newer than macOS 11: loaded only where it exists (used behind #available).
        .args(["-Xlinker", "-weak_framework", "-Xlinker", "ScreenCaptureKit"]);
    if name == "voice" {
        let (header, lib) = build_rnnoise(&manifest_dir, &target);
        cmd.arg("-import-objc-header")
            .arg(&header)
            .arg(&lib)
            .args(["-Xlinker", "-dead_strip"]);
    }
    let status = cmd
        .arg("-o")
        .arg(&out)
        .args(sources(name))
        .status()
        .expect("swiftc not found (install the Xcode Command Line Tools)");
    assert!(status.success(), "compiling the {name} helper failed");
}

/// Every .swift file in the helper's folder, main.swift first (it holds the top-level code), then the shared ones.
#[cfg(target_os = "macos")]
fn sources(name: &str) -> Vec<std::path::PathBuf> {
    let mut files: Vec<_> = std::fs::read_dir(name)
        .expect("helper folder")
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().is_some_and(|x| x == "swift"))
        .collect();
    files.sort_by_key(|p| (p.file_name() != Some(std::ffi::OsStr::new("main.swift")), p.clone()));
    let mut shared: Vec<_> = std::fs::read_dir("shared")
        .expect("shared helper folder")
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().is_some_and(|x| x == "swift"))
        .collect();
    shared.sort();
    files.extend(shared);
    files
}
