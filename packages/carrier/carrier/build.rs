use std::env;
use std::fs;
use std::path::PathBuf;

fn main() {
    napi_build::setup();
    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os == "macos" {
        println!("cargo:rustc-cdylib-link-arg=-Wl,-dead_strip");
    } else if target_os == "linux" {
        println!("cargo:rustc-cdylib-link-arg=-Wl,--gc-sections");
    }

    println!("cargo:rerun-if-env-changed=CARRIER_PAYLOAD");
    println!("cargo:rerun-if-env-changed=CARRIER_NAMESPACE");
    println!("cargo:rerun-if-env-changed=CARRIER_PACKAGE");
    println!("cargo:rerun-if-env-changed=CARRIER_FILENAME");

    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR"));
    let payload_out = out_dir.join("payload.nc");

    if let Ok(src) = env::var("CARRIER_PAYLOAD") {
        println!("cargo:rerun-if-changed={src}");
        fs::copy(&src, &payload_out).expect("copy CARRIER_PAYLOAD");
    } else {
        fs::write(&payload_out, b"").expect("write empty placeholder payload");
    }

    let ns = env::var("CARRIER_NAMESPACE").unwrap_or_else(|_| "pulk".to_owned());
    let pkg = env::var("CARRIER_PACKAGE").unwrap_or_else(|_| "addon".to_owned());
    let filename = env::var("CARRIER_FILENAME").unwrap_or_else(|_| "addon.node".to_owned());

    let meta = format!(
        "pub static PAYLOAD: &[u8] = include_bytes!(concat!(env!(\"OUT_DIR\"), \"/payload.nc\"));\n\
         pub const NAMESPACE: &str = {ns:?};\n\
         pub const PACKAGE_NAME: &str = {pkg:?};\n\
         pub const ADDON_FILENAME: &str = {filename:?};\n"
    );
    fs::write(out_dir.join("carrier_meta.rs"), meta).expect("write carrier_meta.rs");
}
