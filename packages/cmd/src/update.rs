//! Self-update for `pulk-cmd` via GHCR OCI artifacts (`ghcr.io/pulkpkg/pulk/cmd:latest-<platform>`).

use crate::cli::UpdateAction;
use crate::dict;
use crate::sha256::{sha256_file, verify_file_sha256};
use std::cell::RefCell;
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};

pub const DEFAULT_GHCR_REPO: &str = "pulkpkg/pulk/cmd";
pub const CMD_LAYER_MEDIA_TYPE: &str = "application/vnd.pulk.cmd.binary.v1+tar.gz";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpdateTrigger {
    ManualCli,
    BackgroundDaemon,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UpdateOutcome {
    UpToDate {
        digest: String,
        revision: Option<String>,
    },
    Available {
        digest: String,
        revision: Option<String>,
    },
    Updated {
        digest: String,
        previous_revision: Option<String>,
        new_revision: Option<String>,
        exe_path: PathBuf,
    },
    SkippedDevBuild {
        exe_path: PathBuf,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteRelease {
    pub digest: String,
    pub sha256_hex: String,
    pub revision: Option<String>,
}

pub trait UpdateBackend {
    fn fetch_latest(&self, platform: &str) -> Result<RemoteRelease, String>;
    fn download_blob(&self, sha256_hex: &str, dest: &Path) -> Result<(), String>;
}

pub fn build_revision() -> Option<&'static str> {
    option_env!("PULK_CMD_BUILD_SHA").filter(|s| !s.is_empty())
}

pub const fn current_platform_slug() -> Option<&'static str> {
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        Some("darwin-arm64")
    }
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    {
        Some("darwin-x64")
    }
    #[cfg(all(target_os = "linux", target_arch = "aarch64", target_env = "musl"))]
    {
        Some("linux-arm64-musl")
    }
    #[cfg(all(target_os = "linux", target_arch = "aarch64", not(target_env = "musl")))]
    {
        Some("linux-arm64")
    }
    #[cfg(all(target_os = "linux", target_arch = "x86_64", target_env = "musl"))]
    {
        Some("linux-x64-musl")
    }
    #[cfg(all(target_os = "linux", target_arch = "x86_64", not(target_env = "musl")))]
    {
        Some("linux-x64")
    }
    #[cfg(all(target_os = "windows", target_arch = "aarch64"))]
    {
        Some("win32-arm64")
    }
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    {
        Some("win32-x64")
    }
    #[cfg(not(any(
        all(target_os = "macos", target_arch = "aarch64"),
        all(target_os = "macos", target_arch = "x86_64"),
        all(target_os = "linux", target_arch = "aarch64"),
        all(target_os = "linux", target_arch = "x86_64"),
        all(target_os = "windows", target_arch = "aarch64"),
        all(target_os = "windows", target_arch = "x86_64"),
    )))]
    {
        None
    }
}

pub fn is_cargo_target_exe(path: &Path) -> bool {
    let parts: Vec<&str> = path
        .components()
        .filter_map(|c| match c {
            Component::Normal(s) => s.to_str(),
            _ => None,
        })
        .collect();
    for (idx, part) in parts.iter().enumerate() {
        if *part == "target" {
            if matches!(parts.get(idx + 1).copied(), Some("debug" | "release")) {
                return true;
            }
            if matches!(parts.get(idx + 2).copied(), Some("debug" | "release")) {
                return true;
            }
        }
    }
    false
}

fn update_state_path() -> PathBuf {
    dict::CmdConfig::config_dir()
        .unwrap_or_else(|| PathBuf::from(".pulk"))
        .join("update-state.json")
}

fn update_stage_root() -> PathBuf {
    dict::CmdConfig::config_dir()
        .unwrap_or_else(|| PathBuf::from(".pulk"))
        .join("update-stage")
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct UpdateState {
    digest: String,
    revision: Option<String>,
    exe_sha256: String,
}

fn load_update_state(path: &Path) -> Option<UpdateState> {
    let raw = fs::read_to_string(path).ok()?;
    let mut digest = None;
    let mut revision = None;
    let mut exe_sha256 = None;
    dict::for_each_top_level_json_field(&raw, |key, val| {
        match key {
            "digest" => digest = dict::parse_json_trimmed_string(val),
            "revision" => revision = dict::parse_json_trimmed_string(val),
            "exe_sha256" => exe_sha256 = dict::parse_json_trimmed_string(val),
            _ => {}
        }
        true
    });
    Some(UpdateState {
        digest: digest?,
        revision,
        exe_sha256: exe_sha256?,
    })
}

fn save_update_state(path: &Path, state: &UpdateState) -> Result<(), String> {
    let mut out = String::from("{\n  \"digest\": ");
    dict::push_json_escaped(&mut out, &state.digest);
    if let Some(rev) = &state.revision {
        out.push_str(",\n  \"revision\": ");
        dict::push_json_escaped(&mut out, rev);
    }
    out.push_str(",\n  \"exe_sha256\": ");
    dict::push_json_escaped(&mut out, &state.exe_sha256);
    out.push_str("\n}\n");
    dict::write_file_atomic(path, out.as_bytes())
        .map_err(|e| format!("write {}: {e}", path.display()))
}

pub fn parse_ghcr_token(raw: &str) -> Result<String, String> {
    let mut token = None;
    dict::for_each_top_level_json_field(raw, |key, val| {
        if key == "token" || key == "access_token" {
            token = dict::parse_json_trimmed_string(val);
            return false;
        }
        true
    });
    let tok = token.ok_or_else(|| "GHCR token response missing token".to_owned())?;
    if tok.is_empty()
        || !tok
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~' | b'+' | b'/' | b'='))
    {
        return Err("GHCR token contains invalid characters".to_owned());
    }
    Ok(tok)
}

fn for_each_json_array_object<'a>(
    arr_raw: &'a str,
    mut on_obj: impl FnMut(&'a str) -> bool,
) {
    let bytes = arr_raw.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() && bytes[i] != b'[' {
        i += 1;
    }
    if i >= bytes.len() {
        return;
    }
    i += 1;
    let mut in_str = false;
    let mut escaped = false;
    let mut depth = 0usize;
    let mut obj_start = None;
    while i < bytes.len() {
        let b = bytes[i];
        if in_str {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_str = false;
            }
            i += 1;
            continue;
        }
        match b {
            b'"' => in_str = true,
            b'{' => {
                if depth == 0 {
                    obj_start = Some(i);
                }
                depth += 1;
            }
            b'}' => {
                if depth > 0 {
                    depth -= 1;
                    if depth == 0
                        && let Some(start) = obj_start.take()
                        && !on_obj(&arr_raw[start..=i])
                    {
                        return;
                    }
                }
            }
            b']' if depth == 0 => return,
            _ => {}
        }
        i += 1;
    }
}

pub fn parse_oci_cmd_manifest(raw: &str) -> Result<RemoteRelease, String> {
    let mut matched_digest: Option<String> = None;
    let mut fallback_digest: Option<String> = None;
    let mut layer_count = 0usize;
    let mut revision: Option<String> = None;

    dict::for_each_top_level_json_field(raw, |key, val| {
        match key {
            "layers" => {
                for_each_json_array_object(val, |obj| {
                    layer_count += 1;
                    let mut media_type = None;
                    let mut digest = None;
                    dict::for_each_top_level_json_field(obj, |lk, lv| {
                        match lk {
                            "mediaType" => media_type = dict::parse_json_trimmed_string(lv),
                            "digest" => digest = dict::parse_json_trimmed_string(lv),
                            _ => {}
                        }
                        true
                    });
                    if let Some(d) = digest {
                        if media_type.as_deref() == Some(CMD_LAYER_MEDIA_TYPE) {
                            matched_digest = Some(d);
                            return false;
                        }
                        if media_type
                            .as_deref()
                            .is_some_and(|mt| mt.ends_with("+tar.gz"))
                            && fallback_digest.is_none()
                        {
                            fallback_digest = Some(d);
                        }
                    }
                    true
                });
            }
            "annotations" => {
                dict::for_each_top_level_json_field(val, |ak, av| {
                    if ak == "org.opencontainers.image.revision" {
                        revision = dict::parse_json_trimmed_string(av);
                        return false;
                    }
                    true
                });
            }
            _ => {}
        }
        true
    });

    let digest = matched_digest
        .or_else(|| (layer_count == 1).then_some(fallback_digest).flatten())
        .ok_or_else(|| "OCI manifest missing pulk-cmd binary layer".to_owned())?;
    let hex = digest
        .strip_prefix("sha256:")
        .ok_or_else(|| format!("unsupported OCI layer digest: {digest}"))?;
    if hex.len() != 64 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(format!("invalid sha256 digest in OCI manifest: {digest}"));
    }
    let sha256_hex = hex.to_ascii_lowercase();
    Ok(RemoteRelease {
        digest: format!("sha256:{sha256_hex}"),
        sha256_hex,
        revision,
    })
}

pub struct GhcrCurlBackend {
    repo: String,
    token: RefCell<Option<String>>,
}

impl Default for GhcrCurlBackend {
    fn default() -> Self {
        Self::new(DEFAULT_GHCR_REPO)
    }
}

impl GhcrCurlBackend {
    pub fn new(repo: &str) -> Self {
        Self {
            repo: repo.to_owned(),
            token: RefCell::new(None),
        }
    }

    fn bearer_token(&self) -> Result<String, String> {
        if let Some(tok) = self.token.borrow().as_ref() {
            return Ok(tok.clone());
        }
        let token_url = format!(
            "https://ghcr.io/token?service=ghcr.io&scope=repository:{}:pull",
            self.repo
        );
        let out = Command::new("curl")
            .args(["-fsSL", "--connect-timeout", "10", "--max-time", "20"])
            .arg(&token_url)
            .output()
            .map_err(|e| format!("curl ghcr token: {e}"))?;
        if !out.status.success() {
            return Err(format!(
                "ghcr token request failed (exit {:?})",
                out.status.code()
            ));
        }
        let raw = String::from_utf8_lossy(&out.stdout);
        let tok = parse_ghcr_token(&raw)?;
        *self.token.borrow_mut() = Some(tok.clone());
        Ok(tok)
    }

    fn run_curl_with_config(
        &self,
        config: &str,
        extra_args: &[&str],
        dest: Option<&Path>,
    ) -> Result<Vec<u8>, String> {
        let mut cmd = Command::new("curl");
        cmd.args([
            "-fsSL",
            "--retry",
            "2",
            "--connect-timeout",
            "15",
            "--max-time",
            "120",
        ]);
        cmd.args(extra_args);
        if let Some(path) = dest {
            cmd.arg("-o").arg(path);
        }
        cmd.args(["--config", "-"]);
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = cmd.spawn().map_err(|e| format!("spawn curl: {e}"))?;
        if let Some(mut stdin) = child.stdin.take() {
            stdin
                .write_all(config.as_bytes())
                .map_err(|e| format!("write curl config: {e}"))?;
        }
        let out = child
            .wait_with_output()
            .map_err(|e| format!("wait curl: {e}"))?;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr);
            return Err(format!(
                "curl failed (exit {:?}): {}",
                out.status.code(),
                err.trim()
            ));
        }
        Ok(out.stdout)
    }
}

impl UpdateBackend for GhcrCurlBackend {
    fn fetch_latest(&self, platform: &str) -> Result<RemoteRelease, String> {
        let tok = self.bearer_token()?;
        let url = format!("https://ghcr.io/v2/{}/manifests/latest-{platform}", self.repo);
        let cfg = format!(
            "url = \"{url}\"\nheader = \"Authorization: Bearer {tok}\"\nheader = \"Accept: application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json\"\n"
        );
        let bytes = self.run_curl_with_config(&cfg, &[], None)?;
        let raw = String::from_utf8(bytes).map_err(|_| "OCI manifest is not valid UTF-8".to_owned())?;
        parse_oci_cmd_manifest(&raw)
    }

    fn download_blob(&self, sha256_hex: &str, dest: &Path) -> Result<(), String> {
        let tok = self.bearer_token()?;
        let url = format!("https://ghcr.io/v2/{}/blobs/sha256:{sha256_hex}", self.repo);
        let cfg = format!("url = \"{url}\"\nheader = \"Authorization: Bearer {tok}\"\n");
        let _ = self.run_curl_with_config(&cfg, &[], Some(dest))?;
        Ok(())
    }
}

struct StageDirGuard {
    path: PathBuf,
}

impl Drop for StageDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn next_stage_id() -> u64 {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    SEQ.fetch_add(1, Ordering::Relaxed)
}

fn binary_filename() -> &'static str {
    if cfg!(windows) { "pulk-cmd.exe" } else { "pulk-cmd" }
}

fn set_executable_permissions(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = fs::metadata(path)
            .map_err(|e| format!("stat {}: {e}", path.display()))?
            .permissions();
        perms.set_mode(0o755);
        fs::set_permissions(path, perms)
            .map_err(|e| format!("chmod {}: {e}", path.display()))?;
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
    Ok(())
}

fn verify_staged_binary(staged_bin: &Path) -> Result<(), String> {
    let meta = fs::metadata(staged_bin)
        .map_err(|e| format!("stat staged binary {}: {e}", staged_bin.display()))?;
    if !meta.is_file() || meta.len() == 0 {
        return Err(format!("staged binary {} is empty", staged_bin.display()));
    }
    set_executable_permissions(staged_bin)?;

    #[cfg(target_os = "macos")]
    {
        let cs = Command::new("/usr/bin/codesign")
            .args(["--verify", "--strict"])
            .arg(staged_bin)
            .output()
            .map_err(|e| format!("codesign verify {}: {e}", staged_bin.display()))?;
        if !cs.status.success() {
            let stderr = String::from_utf8_lossy(&cs.stderr);
            return Err(format!(
                "codesign verification failed for {}: {}",
                staged_bin.display(),
                stderr.trim()
            ));
        }
    }

    let ver = Command::new(staged_bin)
        .arg("--version")
        .output()
        .map_err(|e| format!("smoke-test {}: {e}", staged_bin.display()))?;
    if !ver.status.success() {
        return Err(format!(
            "staged binary --version failed (exit {:?})",
            ver.status.code()
        ));
    }
    let stdout = String::from_utf8_lossy(&ver.stdout);
    if !stdout.trim().starts_with("pulk-cmd") {
        return Err(format!(
            "unexpected --version output from staged binary: {}",
            stdout.trim()
        ));
    }
    Ok(())
}

fn install_staged_binary(staged_bin: &Path, target_exe: &Path) -> Result<(), String> {
    let parent = target_exe
        .parent()
        .ok_or_else(|| format!("target path {} has no parent", target_exe.display()))?;
    fs::create_dir_all(parent).map_err(|e| format!("create {}: {e}", parent.display()))?;
    let bin_name = binary_filename();
    let sibling_tmp = parent.join(format!(
        ".{bin_name}.update.{}.{}.tmp",
        std::process::id(),
        next_stage_id()
    ));

    if let Err(e) = fs::copy(staged_bin, &sibling_tmp) {
        let _ = fs::remove_file(&sibling_tmp);
        return Err(format!("stage copy to {}: {e}", sibling_tmp.display()));
    }
    if let Err(e) = set_executable_permissions(&sibling_tmp) {
        let _ = fs::remove_file(&sibling_tmp);
        return Err(e);
    }
    if let Ok(f) = fs::File::open(&sibling_tmp) {
        let _ = f.sync_all();
    }

    #[cfg(unix)]
    {
        fs::rename(&sibling_tmp, target_exe).map_err(|e| {
            let _ = fs::remove_file(&sibling_tmp);
            format!("replace {}: {e}", target_exe.display())
        })?;
    }
    #[cfg(windows)]
    {
        let old_exe = target_exe.with_extension("exe.old");
        let _ = fs::remove_file(&old_exe);
        let moved_old = if target_exe.exists() {
            fs::rename(target_exe, &old_exe).map_err(|e| {
                let _ = fs::remove_file(&sibling_tmp);
                format!("backup {}: {e}", target_exe.display())
            })?;
            true
        } else {
            false
        };
        if let Err(e) = fs::rename(&sibling_tmp, target_exe) {
            if moved_old {
                let _ = fs::rename(&old_exe, target_exe);
            }
            let _ = fs::remove_file(&sibling_tmp);
            return Err(format!("replace {}: {e}", target_exe.display()));
        }
    }
    Ok(())
}

pub fn run_update_with_backend(
    action: UpdateAction,
    trigger: UpdateTrigger,
    target_exe: &Path,
    state_path: &Path,
    stage_root: &Path,
    backend: &dyn UpdateBackend,
) -> Result<UpdateOutcome, String> {
    if trigger == UpdateTrigger::BackgroundDaemon
        && is_cargo_target_exe(target_exe)
        && std::env::var_os("PULK_CMD_FORCE_AUTO_UPDATE").is_none()
    {
        return Ok(UpdateOutcome::SkippedDevBuild {
            exe_path: target_exe.to_path_buf(),
        });
    }

    let platform =
        current_platform_slug().ok_or_else(|| "unsupported platform for auto-update".to_owned())?;
    let remote = backend.fetch_latest(platform)?;
    let resolved_exe = fs::canonicalize(target_exe).unwrap_or_else(|_| target_exe.to_path_buf());
    let running_self = std::env::current_exe()
        .ok()
        .and_then(|p| fs::canonicalize(&p).ok())
        .is_some_and(|p| p == resolved_exe);

    let rev_matches = (trigger == UpdateTrigger::BackgroundDaemon || running_self)
        && match (build_revision(), remote.revision.as_deref()) {
            (Some(local), Some(rem)) => local.eq_ignore_ascii_case(rem),
            _ => false,
        };
    let state_matches = load_update_state(state_path).is_some_and(|st| {
        st.digest.eq_ignore_ascii_case(&remote.digest)
            && sha256_file(&resolved_exe).is_ok_and(|h| h.eq_ignore_ascii_case(&st.exe_sha256))
    });
    if rev_matches || state_matches {
        return Ok(UpdateOutcome::UpToDate {
            digest: remote.digest,
            revision: remote.revision,
        });
    }

    if action == UpdateAction::CheckOnly {
        return Ok(UpdateOutcome::Available {
            digest: remote.digest,
            revision: remote.revision,
        });
    }

    let stage_dir = stage_root.join(format!("stage-{}-{}", std::process::id(), next_stage_id()));
    fs::create_dir_all(&stage_dir)
        .map_err(|e| format!("create stage dir {}: {e}", stage_dir.display()))?;
    let _stage_guard = StageDirGuard {
        path: stage_dir.clone(),
    };

    let archive_path = stage_dir.join("pulk-cmd.tar.gz");
    backend.download_blob(&remote.sha256_hex, &archive_path)?;
    verify_file_sha256(&archive_path, &remote.sha256_hex)?;

    let bin_name = binary_filename();
    let tar_status = Command::new("tar")
        .args(["-xzf"])
        .arg(&archive_path)
        .arg("-C")
        .arg(&stage_dir)
        .arg(bin_name)
        .status()
        .map_err(|e| format!("tar extract {bin_name}: {e}"))?;
    if !tar_status.success() {
        return Err(format!("tar extract failed (exit {:?})", tar_status.code()));
    }

    let staged_bin = stage_dir.join(bin_name);
    verify_staged_binary(&staged_bin)?;
    install_staged_binary(&staged_bin, &resolved_exe)?;

    let exe_sha256 = sha256_file(&resolved_exe)?;
    save_update_state(
        state_path,
        &UpdateState {
            digest: remote.digest.clone(),
            revision: remote.revision.clone(),
            exe_sha256,
        },
    )?;

    Ok(UpdateOutcome::Updated {
        digest: remote.digest,
        previous_revision: build_revision().map(str::to_owned),
        new_revision: remote.revision,
        exe_path: resolved_exe,
    })
}

pub fn run_update_default(
    action: UpdateAction,
    trigger: UpdateTrigger,
) -> Result<UpdateOutcome, String> {
    let exe = std::env::current_exe().map_err(|e| format!("resolve current_exe: {e}"))?;
    let state_path = update_state_path();
    let stage_root = update_stage_root();
    let backend = GhcrCurlBackend::default();
    run_update_with_backend(action, trigger, &exe, &state_path, &stage_root, &backend)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sha256::sha256_bytes;
    use std::cell::Cell;

    struct MockBackend {
        release: RemoteRelease,
        blob: Vec<u8>,
        downloads: Cell<usize>,
    }

    impl UpdateBackend for MockBackend {
        fn fetch_latest(&self, _platform: &str) -> Result<RemoteRelease, String> {
            Ok(self.release.clone())
        }

        fn download_blob(&self, _sha256_hex: &str, dest: &Path) -> Result<(), String> {
            self.downloads.set(self.downloads.get() + 1);
            fs::write(dest, &self.blob).map_err(|e| e.to_string())
        }
    }

    #[test]
    fn platform_slug_and_cargo_target_detection() {
        assert!(current_platform_slug().is_some());
        assert!(is_cargo_target_exe(Path::new(
            "/repo/packages/cmd/target/release/pulk-cmd"
        )));
        assert!(is_cargo_target_exe(Path::new(
            "/repo/packages/cmd/target/aarch64-apple-darwin/debug/pulk-cmd"
        )));
        assert!(!is_cargo_target_exe(Path::new("/usr/local/bin/pulk-cmd")));
        assert!(!is_cargo_target_exe(Path::new("/Users/u/.pulk/bin/pulk-cmd")));
    }

    #[test]
    fn parses_ghcr_token_and_oci_manifest_and_rejects_malformed() {
        assert_eq!(parse_ghcr_token(r#"{"token":"abc.DEF_123-+/="}"#).unwrap(), "abc.DEF_123-+/=");
        assert!(parse_ghcr_token("{\"token\":\"bad\\ntok\"}").is_err());
        assert!(parse_ghcr_token(r#"{"other":"x"}"#).is_err());

        let manifest = r#"{
            "schemaVersion": 2,
            "mediaType": "application/vnd.oci.image.manifest.v1+json",
            "layers": [
                {
                    "mediaType": "application/vnd.pulk.cmd.binary.v1+tar.gz",
                    "digest": "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
                    "size": 1234
                }
            ],
            "annotations": {
                "org.opencontainers.image.revision": "deadbeef1234"
            }
        }"#;
        let parsed = parse_oci_cmd_manifest(manifest).unwrap();
        assert_eq!(
            parsed.digest,
            "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
        );
        assert_eq!(parsed.revision.as_deref(), Some("deadbeef1234"));

        let bad_digest = r#"{"layers":[{"mediaType":"application/vnd.pulk.cmd.binary.v1+tar.gz","digest":"sha256:xyz"}]}"#;
        assert!(parse_oci_cmd_manifest(bad_digest).is_err());
    }

    #[test]
    fn mock_backend_check_apply_tamper_rejection_and_idempotency() {
        let dir = std::env::temp_dir().join(format!("pulk_update_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let helper_c = dir.join("helper.c");
        let helper_bin = dir.join(binary_filename());
        fs::write(
            &helper_c,
            "int main(void) { __builtin_printf(\"pulk-cmd 9.9.9\\n\"); return 0; }\n",
        )
        .unwrap();
        let cc_status = Command::new("cc")
            .arg(&helper_c)
            .arg("-o")
            .arg(&helper_bin)
            .status()
            .expect("compile helper binary");
        assert!(cc_status.success());

        #[cfg(target_os = "macos")]
        {
            let cs = Command::new("/usr/bin/codesign")
                .args(["--force", "--sign", "-"])
                .arg(&helper_bin)
                .status()
                .expect("codesign helper");
            assert!(cs.success());
        }

        let tgz_path = dir.join("bundle.tar.gz");
        let tar_status = Command::new("tar")
            .args(["-C"])
            .arg(&dir)
            .args(["-czf"])
            .arg(&tgz_path)
            .arg(binary_filename())
            .status()
            .expect("tar helper");
        assert!(tar_status.success());
        let blob = fs::read(&tgz_path).unwrap();
        let good_hex = sha256_bytes(&blob);

        let install_dir = dir.join("bin");
        fs::create_dir_all(&install_dir).unwrap();
        let target_exe = install_dir.join(binary_filename());
        fs::write(&target_exe, b"old-binary").unwrap();
        let state_path = dir.join("update-state.json");
        let stage_root = dir.join("stage");

        // 1. Tampered digest is rejected without modifying target_exe.
        let tampered = MockBackend {
            release: RemoteRelease {
                digest: format!("sha256:{}", "0".repeat(64)),
                sha256_hex: "0".repeat(64),
                revision: Some("rev-bad".to_owned()),
            },
            blob: blob.clone(),
            downloads: Cell::new(0),
        };
        assert!(
            run_update_with_backend(
                UpdateAction::Apply,
                UpdateTrigger::ManualCli,
                &target_exe,
                &state_path,
                &stage_root,
                &tampered
            )
            .is_err()
        );
        assert_eq!(fs::read(&target_exe).unwrap(), b"old-binary");

        // 2. CheckOnly returns Available without modifying target_exe.
        let backend = MockBackend {
            release: RemoteRelease {
                digest: format!("sha256:{good_hex}"),
                sha256_hex: good_hex,
                revision: Some("rev-999".to_owned()),
            },
            blob,
            downloads: Cell::new(0),
        };
        let chk = run_update_with_backend(
            UpdateAction::CheckOnly,
            UpdateTrigger::ManualCli,
            &target_exe,
            &state_path,
            &stage_root,
            &backend,
        )
        .unwrap();
        assert!(matches!(chk, UpdateOutcome::Available { .. }));
        assert_eq!(backend.downloads.get(), 0);
        assert_eq!(fs::read(&target_exe).unwrap(), b"old-binary");

        // 3. Apply replaces target_exe and persists update-state.json.
        let upd = run_update_with_backend(
            UpdateAction::Apply,
            UpdateTrigger::ManualCli,
            &target_exe,
            &state_path,
            &stage_root,
            &backend,
        )
        .unwrap();
        assert!(matches!(upd, UpdateOutcome::Updated { .. }));
        assert_eq!(backend.downloads.get(), 1);
        let ver_out = Command::new(&target_exe).arg("--version").output().unwrap();
        assert_eq!(String::from_utf8_lossy(&ver_out.stdout).trim(), "pulk-cmd 9.9.9");

        // 4. Second Apply is UpToDate with 0 downloads.
        let again = run_update_with_backend(
            UpdateAction::Apply,
            UpdateTrigger::ManualCli,
            &target_exe,
            &state_path,
            &stage_root,
            &backend,
        )
        .unwrap();
        assert!(matches!(again, UpdateOutcome::UpToDate { .. }));
        assert_eq!(backend.downloads.get(), 1);

        let _ = fs::remove_dir_all(&dir);
    }
}
