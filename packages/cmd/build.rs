use std::env;

fn main() {
    println!("cargo:rustc-check-cfg=cfg(pulk_has_metallib)");
    println!("cargo:rerun-if-env-changed=GITHUB_SHA");
    if let Some(sha) = env::var("GITHUB_SHA")
        .ok()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            std::process::Command::new("git")
                .args(["rev-parse", "HEAD"])
                .output()
                .ok()
                .filter(|o| o.status.success())
                .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_ascii_lowercase())
        })
        && (7..=64).contains(&sha.len())
        && sha.bytes().all(|b| b.is_ascii_hexdigit())
    {
        println!("cargo:rustc-env=PULK_CMD_BUILD_SHA={sha}");
    }
    println!("cargo:rerun-if-changed=native/kernels.metal");
    println!("cargo:rerun-if-changed=native/metal_bridge.h");
    println!("cargo:rerun-if-changed=native/metal_bridge.m");
    println!("cargo:rerun-if-changed=native/metal_stub.c");
    println!("cargo:rerun-if-changed=native/macos_dictate.h");
    println!("cargo:rerun-if-changed=native/macos_dictate.m");
    println!("cargo:rerun-if-changed=native/macos_dictate_stub.c");

    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let mut build = cc::Build::new();
    build.include("native");

    let opt_flag = if env::var("PROFILE").as_deref() == Ok("release") {
        "-O3"
    } else {
        "-O2"
    };

    if target_os == "macos" {
        if let Ok(out_dir) = env::var("OUT_DIR") {
            let air_path = format!("{out_dir}/kernels.air");
            let lib_path = format!("{out_dir}/kernels.metallib");
            let air_ok = std::process::Command::new("xcrun")
                .args([
                    "-sdk",
                    "macosx",
                    "metal",
                    "-O3",
                    "-ffast-math",
                    "-c",
                    "native/kernels.metal",
                    "-o",
                    &air_path,
                ])
                .status()
                .is_ok_and(|s| s.success());
            if air_ok {
                let lib_ok = std::process::Command::new("xcrun")
                    .args(["-sdk", "macosx", "metallib", &air_path, "-o", &lib_path])
                    .status()
                    .is_ok_and(|s| s.success());
                if lib_ok && std::fs::metadata(&lib_path).is_ok_and(|m| m.len() > 0) {
                    println!("cargo:rustc-cfg=pulk_has_metallib");
                }
            }
        }
        build
            .file("native/metal_bridge.m")
            .file("native/macos_dictate.m")
            .flag("-fobjc-arc")
            .flag(opt_flag)
            .flag("-Wall");
        println!("cargo:rustc-link-lib=framework=Metal");
        println!("cargo:rustc-link-lib=framework=QuartzCore");
        println!("cargo:rustc-link-lib=framework=Foundation");
        println!("cargo:rustc-link-lib=framework=AVFoundation");
        println!("cargo:rustc-link-lib=framework=AudioToolbox");
        println!("cargo:rustc-link-lib=framework=AppKit");
        println!("cargo:rustc-link-lib=framework=ApplicationServices");
        println!("cargo:rustc-link-lib=framework=CoreGraphics");
        println!("cargo:rustc-link-lib=framework=CoreFoundation");
        println!("cargo:rustc-link-lib=framework=IOKit");
    } else {
        build
            .file("native/metal_stub.c")
            .file("native/macos_dictate_stub.c")
            .flag_if_supported("-O2");
    }

    build.compile("pulk_cmd_native");
}
