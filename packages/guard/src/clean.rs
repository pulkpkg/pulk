use std::{
    collections::BTreeSet,
    env,
    fs::{self, File},
    io::Read,
    path::{Path, PathBuf},
    process::Command,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CleanEntry {
    pub path: PathBuf,
    pub found: usize,
    pub removed: usize,
    pub locked: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CleanReport {
    pub scanned_dbs: usize,
    pub found_cookies: usize,
    pub removed_cookies: usize,
    pub locked_dbs: usize,
    pub entries: Vec<CleanEntry>,
}

fn is_sqlite_file(path: &Path) -> bool {
    let Ok(mut f) = File::open(path) else {
        return false;
    };
    let mut header = [0u8; 16];
    f.read_exact(&mut header).is_ok() && &header == b"SQLite format 3\0"
}

fn collect_profile_dbs(root: &Path, seen: &mut BTreeSet<PathBuf>) {
    if !root.is_dir() {
        return;
    }
    for rel in ["Cookies", "Network/Cookies", "Default/Cookies", "Default/Network/Cookies"] {
        let candidate = root.join(rel);
        if is_sqlite_file(&candidate) {
            seen.insert(candidate);
        }
    }
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str.starts_with("Profile ") {
            let profile_dir = entry.path();
            if profile_dir.is_dir() {
                for rel in ["Cookies", "Network/Cookies"] {
                    let candidate = profile_dir.join(rel);
                    if is_sqlite_file(&candidate) {
                        seen.insert(candidate);
                    }
                }
            }
        }
    }
}

pub fn discover_cookie_dbs_under(base_dirs: &[PathBuf]) -> Vec<PathBuf> {
    let mut seen = BTreeSet::new();
    for root in base_dirs {
        collect_profile_dbs(root, &mut seen);
    }
    seen.into_iter().collect()
}

pub fn default_browser_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    #[cfg(target_os = "macos")]
    if let Some(home) = env::var_os("HOME").map(PathBuf::from) {
        let app_sup = home.join("Library/Application Support");
        for rel in [
            "Google/Chrome",
            "Chromium",
            "Arc/User Data",
            "BraveSoftware/Brave-Browser",
            "Microsoft Edge",
            "Vivaldi",
            "Helium",
            "net.imput.helium",
            "Claude",
            "Cursor",
            "Antigravity",
        ] {
            roots.push(app_sup.join(rel));
        }
    }
    #[cfg(target_os = "linux")]
    if let Some(home) = env::var_os("HOME").map(PathBuf::from) {
        let cfg = home.join(".config");
        for rel in [
            "google-chrome",
            "chromium",
            "BraveSoftware/Brave-Browser",
            "microsoft-edge",
            "vivaldi",
            "Claude",
        ] {
            roots.push(cfg.join(rel));
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(local) = env::var_os("LOCALAPPDATA").map(PathBuf::from) {
            for rel in [
                "Google/Chrome/User Data",
                "Chromium/User Data",
                "BraveSoftware/Brave-Browser/User Data",
                "Microsoft/Edge/User Data",
            ] {
                roots.push(local.join(rel));
            }
        }
        if let Some(roaming) = env::var_os("APPDATA").map(PathBuf::from) {
            roots.push(roaming.join("Claude"));
        }
    }
    roots
}

#[derive(Debug)]
enum SqliteError {
    NotFound,
    Locked,
    Other,
}

fn parse_sqlite_count(out: &str) -> usize {
    out.lines()
        .last()
        .unwrap_or("0")
        .trim()
        .parse()
        .unwrap_or(0)
}

fn run_sqlite(db: &Path, sql: &str) -> Result<String, SqliteError> {
    let out = Command::new("sqlite3")
        .arg(db)
        .arg(".timeout 2000")
        .arg(sql)
        .output()
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                SqliteError::NotFound
            } else {
                SqliteError::Other
            }
        })?;
    if out.status.success() {
        return Ok(String::from_utf8_lossy(&out.stdout).trim().to_owned());
    }
    let stderr = String::from_utf8_lossy(&out.stderr).to_ascii_lowercase();
    if stderr.contains("database is locked") || stderr.contains("database is busy") {
        Err(SqliteError::Locked)
    } else {
        Err(SqliteError::Other)
    }
}

pub fn clean_cookie_dbs(dbs: &[PathBuf], dry_run: bool) -> Result<CleanReport, String> {
    let mut report = CleanReport {
        scanned_dbs: dbs.len(),
        ..CleanReport::default()
    };
    for db in dbs {
        let count_out = match run_sqlite(
            db,
            "SELECT count(*) FROM cookies WHERE lower(name) = '__ssid';",
        ) {
            Ok(s) => s,
            Err(SqliteError::Locked) => {
                report.locked_dbs += 1;
                report.entries.push(CleanEntry {
                    path: db.clone(),
                    found: 0,
                    removed: 0,
                    locked: true,
                });
                continue;
            }
            Err(SqliteError::NotFound) => return Err("sqlite3 CLI not found on PATH".to_owned()),
            Err(SqliteError::Other) => continue,
        };
        let found = parse_sqlite_count(&count_out);
        if found == 0 {
            continue;
        }
        report.found_cookies += found;
        let mut removed = 0usize;
        let mut locked = false;
        if !dry_run {
            match run_sqlite(
                db,
                "DELETE FROM cookies WHERE lower(name) = '__ssid'; SELECT changes();",
            ) {
                Ok(del_out) => {
                    removed = parse_sqlite_count(&del_out);
                    report.removed_cookies += removed;
                }
                Err(SqliteError::Locked) => {
                    locked = true;
                    report.locked_dbs += 1;
                }
                Err(SqliteError::NotFound) => {
                    return Err("sqlite3 CLI not found on PATH".to_owned());
                }
                Err(SqliteError::Other) => {}
            }
        }
        report.entries.push(CleanEntry {
            path: db.clone(),
            found,
            removed,
            locked,
        });
    }
    Ok(report)
}

pub fn run_clean_default(dry_run: bool) -> Result<CleanReport, String> {
    let dbs = discover_cookie_dbs_under(&default_browser_roots());
    clean_cookie_dbs(&dbs, dry_run)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn discovers_and_cleans_ssid_cookies_in_sqlite_db() {
        let dir = env::temp_dir().join(format!("pulk_guard_clean_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let profile = dir.join("Default");
        fs::create_dir_all(&profile).unwrap();
        let db = profile.join("Cookies");

        let init = Command::new("sqlite3")
            .arg(&db)
            .arg("CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT); INSERT INTO cookies VALUES ('.claude.ai', '__ssid', 'track123'), ('.claude.ai', 'session', 'keep');")
            .output()
            .unwrap();
        assert!(init.status.success());

        let found_dbs = discover_cookie_dbs_under(std::slice::from_ref(&dir));
        assert_eq!(found_dbs, vec![db.clone()]);

        let dry = clean_cookie_dbs(&found_dbs, true).unwrap();
        assert_eq!(dry.found_cookies, 1);
        assert_eq!(dry.removed_cookies, 0);

        let live = clean_cookie_dbs(&found_dbs, false).unwrap();
        assert_eq!(live.found_cookies, 1);
        assert_eq!(live.removed_cookies, 1);

        let remaining = run_sqlite(&db, "SELECT name FROM cookies;").unwrap();
        assert_eq!(remaining, "session");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn ignores_non_sqlite_files() {
        let dir = env::temp_dir().join(format!("pulk_guard_nonsqlite_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("Cookies"), b"not a sqlite file").unwrap();

        let found_dbs = discover_cookie_dbs_under(std::slice::from_ref(&dir));
        assert!(found_dbs.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }
}
