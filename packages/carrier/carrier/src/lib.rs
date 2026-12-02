use std::env;
use std::ffi::c_void;
use std::fs;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use libloading::Library;
use pulk_carrier_pack::{decode_and_verify, parse_header, verify_file_blake3};

include!(concat!(env!("OUT_DIR"), "/carrier_meta.rs"));

type RegisterFn = unsafe extern "C" fn(*mut c_void, *mut c_void) -> *mut c_void;

static REGISTER: OnceLock<RegisterFn> = OnceLock::new();
static INIT_LOCK: Mutex<()> = Mutex::new(());

fn cache_base() -> PathBuf {
    if let Ok(dir) = env::var("CARRIER_CACHE_DIR") {
        if !dir.is_empty() {
            return PathBuf::from(dir);
        }
    }
    #[cfg(target_os = "macos")]
    if let Ok(home) = env::var("HOME") {
        return PathBuf::from(home).join("Library/Caches").join(NAMESPACE);
    }
    #[cfg(target_os = "windows")]
    if let Ok(local) = env::var("LOCALAPPDATA") {
        return PathBuf::from(local).join(NAMESPACE);
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Ok(xdg) = env::var("XDG_CACHE_HOME") {
            if !xdg.is_empty() {
                return PathBuf::from(xdg).join(NAMESPACE);
            }
        }
        if let Ok(home) = env::var("HOME") {
            return PathBuf::from(home).join(".cache").join(NAMESPACE);
        }
    }
    env::temp_dir().join(NAMESPACE)
}

fn hex_prefix(bytes: &[u8], count: usize) -> String {
    let mut s = String::with_capacity(count * 2);
    for b in bytes.iter().take(count) {
        use std::fmt::Write;
        let _ = write!(&mut s, "{b:02x}");
    }
    s
}

fn sweep_stale_temps(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) == Some("tmp") {
            let _ = fs::remove_file(path);
        }
    }
}

fn write_atomic(target: &Path, raw: &[u8]) -> Result<(), String> {
    let Some(dir) = target.parent() else {
        return Err("missing target parent".to_owned());
    };
    fs::create_dir_all(dir).map_err(|e| format!("create cache dir: {e}"))?;
    sweep_stale_temps(dir);
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let name = target.file_name().and_then(|s| s.to_str()).unwrap_or("addon.node");
    let tmp = dir.join(format!("{name}.{}.{nonce}.tmp", std::process::id()));
    fs::write(&tmp, raw).map_err(|e| format!("write temp addon: {e}"))?;
    #[cfg(unix)]
    let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o755));
    if let Err(err) = fs::rename(&tmp, target) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("rename addon: {err}"));
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn try_linux_inplace(raw: &[u8]) -> Option<PathBuf> {
    if env::var("CARRIER_REPLACE").as_deref() == Ok("0") {
        return None;
    }
    static ANCHOR: u8 = 0;
    let mut info: libc::Dl_info = unsafe { std::mem::zeroed() };
    if unsafe { libc::dladdr((&ANCHOR as *const u8).cast(), &mut info) } == 0
        || info.dli_fname.is_null()
    {
        return None;
    }
    let cstr = unsafe { std::ffi::CStr::from_ptr(info.dli_fname) };
    let path = PathBuf::from(cstr.to_str().ok()?);
    if write_atomic(&path, raw).is_ok() {
        Some(path)
    } else {
        None
    }
}

fn materialize() -> Result<PathBuf, String> {
    let header = parse_header(PAYLOAD)?;
    let tag = hex_prefix(&header.sha512, 8);
    let mut dir = cache_base();
    for part in PACKAGE_NAME.split('/') {
        dir.push(part);
    }
    dir.push(&tag);
    let target = dir.join(ADDON_FILENAME);

    if verify_file_blake3(&target, header.raw_len, &header.blake3) {
        return Ok(target);
    }

    let decoded = decode_and_verify(PAYLOAD)?;
    #[cfg(target_os = "linux")]
    if let Some(replaced) = try_linux_inplace(&decoded.raw) {
        return Ok(replaced);
    }

    if let Err(err) = write_atomic(&target, &decoded.raw) {
        if verify_file_blake3(&target, header.raw_len, &header.blake3) {
            return Ok(target);
        }
        return Err(err);
    }
    Ok(target)
}

fn load_register() -> Result<RegisterFn, String> {
    if let Some(reg) = REGISTER.get() {
        return Ok(*reg);
    }
    let _guard = INIT_LOCK.lock().map_err(|_| "carrier lock poisoned".to_owned())?;
    if let Some(reg) = REGISTER.get() {
        return Ok(*reg);
    }
    let path = materialize()?;
    #[cfg(unix)]
    let library = unsafe {
        libloading::os::unix::Library::open(
            Some(&path),
            libloading::os::unix::RTLD_NOW | libloading::os::unix::RTLD_LOCAL,
        )
        .map(Library::from)
        .map_err(|e| format!("dlopen {}: {e}", path.display()))?
    };
    #[cfg(not(unix))]
    let library = unsafe {
        Library::new(&path).map_err(|e| format!("load {}: {e}", path.display()))?
    };
    let register: RegisterFn = unsafe {
        *library
            .get::<RegisterFn>(b"napi_register_module_v1\0")
            .map_err(|e| format!("resolve napi_register_module_v1: {e}"))?
    };
    std::mem::forget(library);
    let _ = REGISTER.set(register);
    Ok(register)
}

#[no_mangle]
pub unsafe extern "C" fn napi_register_module_v1(
    env: *mut c_void,
    exports: *mut c_void,
) -> *mut c_void {
    match load_register() {
        Ok(register) => unsafe { register(env, exports) },
        Err(err) => {
            eprintln!("pulk-napi-carrier: {err}");
            std::ptr::null_mut()
        }
    }
}
