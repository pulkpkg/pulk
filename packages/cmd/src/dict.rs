//! Optional local post-processing and custom vocabulary replacements.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::SystemTime;

#[derive(Debug, Clone)]
pub struct CmdConfig {
    pub hotkey: Option<String>,
    pub hud_edge: Option<String>,
    pub locale: Option<String>,
    pub strip_fillers: bool,
    pub grammar_fixes: bool,
    pub auto_punctuation: bool,
    pub vocab: BTreeSet<String>,
    pub replacements: BTreeMap<String, String>,
    pub shortcuts: BTreeMap<String, String>,
    pub lid_enabled: bool,
    pub lid_battery_cutoff: u8,
    pub window_undo_limit: u8,
    pub auto_update: bool,
    sorted_replacements: Vec<(String, String, u64)>,
}

impl Default for CmdConfig {
    fn default() -> Self {
        Self {
            hotkey: None,
            hud_edge: None,
            locale: None,
            strip_fillers: false,
            grammar_fixes: true,
            auto_punctuation: true,
            vocab: BTreeSet::new(),
            replacements: BTreeMap::new(),
            shortcuts: BTreeMap::new(),
            lid_enabled: true,
            lid_battery_cutoff: 25,
            window_undo_limit: 10,
            auto_update: true,
            sorted_replacements: Vec::new(),
        }
    }
}

type ConfigCache = Option<(PathBuf, SystemTime, Arc<CmdConfig>)>;

fn config_cache() -> &'static Mutex<ConfigCache> {
    static CACHE: OnceLock<Mutex<ConfigCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

pub const DEFAULT_VOCAB: &[&str] = &[".config", "Cargo.toml", "TOML"];

pub const DEFAULT_REPLACEMENTS: &[(&str, &str)] = &[
    ("Polk", "pulk"),
    ("Pulc", "pulk"),
    ("agy", "Antigravity"),
    ("anti-gravity", "Antigravity"),
    ("anti gravity", "Antigravity"),
    ("hot key", "hotkey"),
    ("hockey", "hotkey"),
    ("mono repo", "monorepo"),
    ("sub module", "submodule"),
    ("sub agent", "subagent"),
    ("work tree", "worktree"),
    ("lock file", "lockfile"),
    ("ox lint", "oxlint"),
    ("cargo toml", "Cargo.toml"),
    ("dot config", ".config"),
    ("tommel", "TOML"),
    ("pmpm", "pnpm"),
    ("p n p m", "pnpm"),
    ("open code", "OpenCode"),
    ("claude code", "Claude Code"),
    ("type script", "TypeScript"),
    ("java script", "JavaScript"),
    ("git hub", "GitHub"),
    ("home brew", "Homebrew"),
    ("code ql", "CodeQL"),
    ("rip grep", "ripgrep"),
    ("tiny asr", "TinyASR"),
    ("sha 256", "SHA-256"),
    ("mac os", "macOS"),
    ("micon", "mic icon"),
    ("elipsis", "ellipsis"),
    ("datas update", "status update"),
    ("rainstorm", "brainstorm"),
    ("wakey", "Wakey"),
    ("insomnia", "Insomnia"),
    ("agent insomnia", "Agent Insomnia"),
    ("codify", "Codify"),
    ("pulk cmd", "pulk/cmd"),
    ("pulk command", "pulk/cmd"),
    ("v8", "V8"),
];

impl CmdConfig {
    pub fn config_dir() -> Option<PathBuf> {
        let home = std::env::var_os("HOME")?;
        Some(PathBuf::from(home).join(".pulk"))
    }

    pub fn config_path() -> Option<PathBuf> {
        Some(Self::config_dir()?.join("cmd.json"))
    }

    pub fn load_cached() -> Arc<Self> {
        let Some(path) = Self::config_path() else {
            return Arc::new(Self::default());
        };
        let Ok(meta) = fs::metadata(&path) else {
            return Arc::new(Self::default());
        };
        let mtime = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
        let cache = config_cache();
        {
            let guard = cache.lock().unwrap_or_else(|e| e.into_inner());
            if let Some((cached_path, cached_mtime, cached_cfg)) = guard.as_ref()
                && cached_path == &path
                && *cached_mtime == mtime
            {
                return Arc::clone(cached_cfg);
            }
        }
        let Ok(raw) = fs::read_to_string(&path) else {
            return Arc::new(Self::default());
        };
        let parsed = Arc::new(Self::parse_json(&raw));
        *cache.lock().unwrap_or_else(|e| e.into_inner()) =
            Some((path, mtime, Arc::clone(&parsed)));
        parsed
    }

    pub fn load_default() -> Self {
        (*Self::load_cached()).clone()
    }

    pub fn hotwords(&self) -> Vec<&str> {
        let mut unique = Vec::with_capacity(self.vocab.len() + self.replacements.len());
        unique.extend(self.vocab.iter().map(String::as_str));
        unique.extend(self.replacements.values().map(String::as_str));
        unique.sort_unstable();
        unique.dedup();
        unique
    }

    pub fn save_default(&self) -> Result<PathBuf, String> {
        let path = Self::config_path().ok_or_else(|| "HOME is not set".to_owned())?;
        write_file_atomic(&path, self.to_json().as_bytes())
            .map_err(|e| format!("failed to write {}: {e}", path.display()))?;
        let mtime = fs::metadata(&path)
            .and_then(|m| m.modified())
            .unwrap_or(SystemTime::UNIX_EPOCH);
        *config_cache().lock().unwrap_or_else(|e| e.into_inner()) =
            Some((path.clone(), mtime, Arc::new(self.clone())));
        Ok(path)
    }

    fn rebuild_sorted_replacements(&mut self) {
        self.sorted_replacements =
            build_sorted_pairs(&self.vocab, &self.replacements, &self.shortcuts);
    }

    pub fn to_json(&self) -> String {
        let mut w = JsonObjWriter::new();
        if let Some(h) = &self.hotkey {
            w.str_field("hotkey", h);
        }
        if let Some(e) = &self.hud_edge {
            w.str_field("hud_edge", e);
        }
        if let Some(l) = &self.locale {
            w.str_field("locale", l);
        }
        if self.strip_fillers {
            w.bool_field("strip_fillers", true);
        }
        w.bool_field("grammar_fixes", self.grammar_fixes);
        w.bool_field("auto_punctuation", self.auto_punctuation);
        w.bool_field("lid_enabled", self.lid_enabled);
        w.u8_field("lid_battery_cutoff", self.lid_battery_cutoff);
        w.u8_field("window_undo_limit", self.window_undo_limit);
        w.bool_field("auto_update", self.auto_update);
        if !self.vocab.is_empty() {
            w.str_array("vocab", self.vocab.iter().map(String::as_str));
        }
        if !self.replacements.is_empty() {
            w.str_map("replacements", &self.replacements);
        }
        if !self.shortcuts.is_empty() {
            w.str_map("shortcuts", &self.shortcuts);
        }
        w.finish()
    }

    pub fn add_replacements(&mut self, heard_csv: &str, meant: &str) -> usize {
        let target = meant.trim();
        if target.is_empty() {
            return 0;
        }
        let mut count = 0;
        for part in heard_csv.split(',') {
            let key = part.trim();
            if !key.is_empty() {
                self.replacements.insert(key.to_owned(), target.to_owned());
                count += 1;
            }
        }
        if count > 0 {
            self.rebuild_sorted_replacements();
        }
        count
    }

    pub fn seed_defaults(&mut self) -> usize {
        let mut added = 0;
        for &(heard, meant) in DEFAULT_REPLACEMENTS {
            let exists = self
                .replacements
                .keys()
                .any(|k| k.eq_ignore_ascii_case(heard));
            if !exists {
                self.replacements.insert(heard.to_owned(), meant.to_owned());
                added += 1;
            }
        }
        for &term in DEFAULT_VOCAB {
            let exists = self
                .vocab
                .iter()
                .any(|v| v.eq_ignore_ascii_case(term));
            if !exists {
                self.vocab.insert(term.to_owned());
                added += 1;
            }
        }
        if added > 0 {
            self.rebuild_sorted_replacements();
        }
        added
    }

    pub fn remove_replacement(&mut self, heard: &str) -> bool {
        if remove_case_insensitive_key(&mut self.replacements, heard) {
            self.rebuild_sorted_replacements();
            true
        } else {
            false
        }
    }

    pub fn add_vocab(&mut self, csv: &str) -> usize {
        let mut count = 0;
        for part in csv.split(',') {
            let term = part.trim();
            if !term.is_empty() && self.vocab.insert(term.to_owned()) {
                count += 1;
            }
        }
        if count > 0 {
            self.rebuild_sorted_replacements();
        }
        count
    }

    pub fn remove_vocab(&mut self, term: &str) -> bool {
        let target = term.trim();
        let mut removed = remove_case_insensitive_set(&mut self.vocab, target);
        let self_keys: Vec<String> = self
            .replacements
            .iter()
            .filter(|(k, v)| k.eq_ignore_ascii_case(v) && v.eq_ignore_ascii_case(target))
            .map(|(k, _)| k.clone())
            .collect();
        for k in self_keys {
            self.replacements.remove(&k);
            removed = true;
        }
        if removed {
            self.rebuild_sorted_replacements();
        }
        removed
    }

    pub fn add_shortcut(&mut self, trigger: &str, expand: &str) -> bool {
        let k = trigger.trim();
        let v = expand.trim();
        if k.is_empty() || v.is_empty() {
            return false;
        }
        self.shortcuts.insert(k.to_owned(), v.to_owned());
        self.rebuild_sorted_replacements();
        true
    }

    pub fn remove_shortcut(&mut self, trigger: &str) -> bool {
        if remove_case_insensitive_key(&mut self.shortcuts, trigger) {
            self.rebuild_sorted_replacements();
            true
        } else {
            false
        }
    }

    pub fn parse_json(raw: &str) -> Self {
        let mut cfg = Self::default();
        for_each_top_level_json_field(raw, |key, val| {
            match key {
                "hotkey" => cfg.hotkey = parse_json_trimmed_string(val),
                "hud_edge" => cfg.hud_edge = parse_json_trimmed_string(val),
                "locale" => cfg.locale = parse_json_trimmed_string(val),
                "strip_fillers" => {
                    if let Some(b) = parse_json_bool(val) {
                        cfg.strip_fillers = b;
                    }
                }
                "grammar_fixes" => {
                    if let Some(b) = parse_json_bool(val) {
                        cfg.grammar_fixes = b;
                    }
                }
                "auto_punctuation" => {
                    if let Some(b) = parse_json_bool(val) {
                        cfg.auto_punctuation = b;
                    }
                }
                "lid_enabled" => {
                    if let Some(b) = parse_json_bool(val) {
                        cfg.lid_enabled = b;
                    }
                }
                "lid_battery_cutoff" => {
                    if let Some(n) = parse_json_u8(val) {
                        cfg.lid_battery_cutoff = n;
                    }
                }
                "window_undo_limit" => {
                    if let Some(n) = parse_json_u8(val) {
                        cfg.window_undo_limit = n;
                    }
                }
                "auto_update" => {
                    if let Some(b) = parse_json_bool(val) {
                        cfg.auto_update = b;
                    }
                }
                "vocab" => {
                    if let Some(inner) = val.strip_prefix('[') {
                        for item in parse_json_string_array(inner, usize::MAX) {
                            let t = item.trim();
                            if !t.is_empty() {
                                cfg.vocab.insert(t.to_owned());
                            }
                        }
                    }
                }
                "replacements" => {
                    if let Some(inner) = val.strip_prefix('{') {
                        parse_json_string_map(inner, &mut cfg.replacements);
                    }
                }
                "shortcuts" => {
                    if let Some(inner) = val.strip_prefix('{') {
                        parse_json_string_map(inner, &mut cfg.shortcuts);
                    }
                }
                _ => {}
            }
            true
        });
        cfg.rebuild_sorted_replacements();
        cfg
    }

    pub fn apply(&self, input: &str) -> String {
        let mut out = if self.strip_fillers {
            strip_filler_words(input)
        } else {
            input.to_owned()
        };
        if !self.sorted_replacements.is_empty() {
            apply_replacement_pairs(&mut out, &self.sorted_replacements);
        } else if !self.vocab.is_empty()
            || !self.replacements.is_empty()
            || !self.shortcuts.is_empty()
        {
            let pairs = build_sorted_pairs(&self.vocab, &self.replacements, &self.shortcuts);
            apply_replacement_pairs(&mut out, &pairs);
        }
        let trimmed = out.trim();
        if trimmed.len() == out.len() {
            out
        } else {
            trimmed.to_owned()
        }
    }
}

struct JsonObjWriter {
    out: String,
    first: bool,
}

impl JsonObjWriter {
    fn new() -> Self {
        Self {
            out: String::from("{\n"),
            first: true,
        }
    }

    fn key(&mut self, name: &str) {
        if !self.first {
            self.out.push_str(",\n");
        }
        self.first = false;
        self.out.push_str("  \"");
        self.out.push_str(name);
        self.out.push_str("\": ");
    }

    fn str_field(&mut self, name: &str, val: &str) {
        self.key(name);
        push_json_escaped(&mut self.out, val);
    }

    fn raw_field(&mut self, name: &str, raw: &str) {
        self.key(name);
        self.out.push_str(raw);
    }

    fn bool_field(&mut self, name: &str, val: bool) {
        self.raw_field(name, if val { "true" } else { "false" });
    }

    fn u8_field(&mut self, name: &str, val: u8) {
        use std::fmt::Write as _;
        self.key(name);
        let _ = write!(self.out, "{val}");
    }

    fn str_array<'a>(&mut self, name: &str, items: impl IntoIterator<Item = &'a str>) {
        self.key(name);
        self.out.push_str("[\n");
        for (idx, item) in items.into_iter().enumerate() {
            if idx > 0 {
                self.out.push_str(",\n");
            }
            self.out.push_str("    ");
            push_json_escaped(&mut self.out, item);
        }
        self.out.push_str("\n  ]");
    }

    fn str_map(&mut self, name: &str, map: &BTreeMap<String, String>) {
        self.key(name);
        self.out.push_str("{\n");
        for (idx, (k, v)) in map.iter().enumerate() {
            if idx > 0 {
                self.out.push_str(",\n");
            }
            self.out.push_str("    ");
            push_json_escaped(&mut self.out, k);
            self.out.push_str(": ");
            push_json_escaped(&mut self.out, v);
        }
        self.out.push_str("\n  }");
    }

    fn finish(mut self) -> String {
        self.out.push_str("\n}\n");
        self.out
    }
}

const BYTE_BIT_LUT: [u64; 256] = {
    let mut lut = [0u64; 256];
    let mut i = 0usize;
    while i < 256 {
        let b = i as u8;
        let bit = match b {
            b'a'..=b'z' => b - b'a',
            b'0'..=b'9' => 26 + (b - b'0'),
            b' ' => 36,
            b'.' => 37,
            b'-' => 38,
            b'_' => 39,
            b'\'' => 40,
            b'/' => 41,
            _ => 42 + (b % 22),
        };
        lut[i] = 1u64 << bit;
        i += 1;
    }
    lut
};

fn lower_and_mask_into(src: &str, lower: &mut String) -> u64 {
    lower.clear();
    lower.reserve(src.len());
    let mut m = 0u64;
    // Fast single-pass ASCII lowercasing + bitmask computation (safe for valid UTF-8 since
    // ASCII uppercase bytes 0x41..=0x5A never appear inside multi-byte UTF-8 sequences).
    let buf = unsafe { lower.as_mut_vec() };
    for &raw_b in src.as_bytes() {
        let b = raw_b.to_ascii_lowercase();
        buf.push(b);
        m |= BYTE_BIT_LUT[b as usize];
    }
    m
}

fn byte_mask(s: &str) -> u64 {
    let mut m = 0u64;
    for &b in s.as_bytes() {
        m |= BYTE_BIT_LUT[b as usize];
    }
    m
}

fn build_sorted_pairs(
    vocab: &BTreeSet<String>,
    replacements: &BTreeMap<String, String>,
    shortcuts: &BTreeMap<String, String>,
) -> Vec<(String, String, u64)> {
    let mut map: BTreeMap<String, String> = BTreeMap::new();
    for term in vocab {
        let t = term.trim();
        if !t.is_empty() {
            map.insert(t.to_ascii_lowercase(), t.to_owned());
        }
    }
    for (k, v) in replacements {
        if !k.is_empty() {
            map.insert(k.to_ascii_lowercase(), v.clone());
        }
    }
    for (k, v) in shortcuts {
        if !k.is_empty() {
            map.insert(k.to_ascii_lowercase(), v.clone());
        }
    }
    let mut pairs: Vec<(String, String, u64)> = map
        .into_iter()
        .map(|(k, v)| {
            let m = byte_mask(&k);
            (k, v, m)
        })
        .collect();
    pairs.sort_by(|a, b| b.0.len().cmp(&a.0.len()).then_with(|| a.0.cmp(&b.0)));
    pairs
}

fn apply_replacement_pairs(out: &mut String, pairs: &[(String, String, u64)]) {
    if out.is_empty() || pairs.is_empty() {
        return;
    }
    let mut lower_hay = String::with_capacity(out.len());
    let mut hay_mask = lower_and_mask_into(out, &mut lower_hay);
    for (lower_needle, to, needle_mask) in pairs {
        if (hay_mask & *needle_mask) != *needle_mask {
            continue;
        }
        if let Some(replaced) = replace_case_insensitive_phrase(out, &lower_hay, lower_needle, to) {
            *out = replaced;
            hay_mask = lower_and_mask_into(out, &mut lower_hay);
        }
    }
}

fn remove_case_insensitive_key(map: &mut BTreeMap<String, String>, raw: &str) -> bool {
    let key = raw.trim();
    if map.remove(key).is_some() {
        return true;
    }
    if let Some(found) = map.keys().find(|k| k.eq_ignore_ascii_case(key)).cloned() {
        map.remove(&found);
        true
    } else {
        false
    }
}

fn remove_case_insensitive_set(set: &mut BTreeSet<String>, key: &str) -> bool {
    if set.remove(key) {
        return true;
    }
    if let Some(found) = set.iter().find(|v| v.eq_ignore_ascii_case(key)).cloned() {
        set.remove(&found);
        true
    } else {
        false
    }
}

pub(crate) fn write_file_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file");
    let tmp = path.with_file_name(format!(".{name}.{}.{seq}.tmp", std::process::id()));
    fs::write(&tmp, bytes)?;
    fs::rename(&tmp, path)
}

pub(crate) fn push_json_escaped(out: &mut String, s: &str) {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                use std::fmt::Write as _;
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

pub(crate) fn parse_json_quoted(s: &str) -> Option<(String, &str)> {
    let s = s.trim_start();
    let rest = s.strip_prefix('"')?;
    let mut out = String::new();
    let mut chars = rest.char_indices();
    while let Some((i, ch)) = chars.next() {
        match ch {
            '"' => return Some((out, &rest[i + 1..])),
            '\\' => {
                let (_, esc) = chars.next()?;
                match esc {
                    '"' => out.push('"'),
                    '\\' => out.push('\\'),
                    'n' => out.push('\n'),
                    'r' => out.push('\r'),
                    't' => out.push('\t'),
                    'u' => {
                        let mut code = 0u32;
                        for _ in 0..4 {
                            let (_, h) = chars.next()?;
                            code = code * 16 + h.to_digit(16)?;
                        }
                        if let Some(c) = char::from_u32(code) {
                            out.push(c);
                        }
                    }
                    other => out.push(other),
                }
            }
            other => out.push(other),
        }
    }
    None
}

pub(crate) fn parse_json_string_map(mut s: &str, out: &mut BTreeMap<String, String>) {
    loop {
        s = s.trim_start_matches(|c: char| c.is_whitespace() || c == ',');
        if s.is_empty() || s.starts_with('}') {
            break;
        }
        let Some((key, after_key)) = parse_json_quoted(s) else {
            break;
        };
        let Some(after_colon) = after_key.trim_start().strip_prefix(':') else {
            break;
        };
        let Some((val, after_val)) = parse_json_quoted(after_colon) else {
            break;
        };
        if !key.is_empty() {
            out.insert(key, val);
        }
        s = after_val;
    }
}

pub(crate) unsafe fn ffi_str<'a>(ptr: *const u8, len: usize) -> Option<&'a str> {
    if ptr.is_null() || len == 0 {
        return None;
    }
    let bytes = unsafe { std::slice::from_raw_parts(ptr, len) };
    std::str::from_utf8(bytes).ok()
}

pub(crate) unsafe fn ffi_write_str(s: &str, buf: *mut u8, cap: usize) -> usize {
    if buf.is_null() || cap == 0 {
        return 0;
    }
    let n = s.floor_char_boundary(cap);
    unsafe {
        std::ptr::copy_nonoverlapping(s.as_ptr(), buf, n);
    }
    n
}

fn mutate_config(f: impl FnOnce(&mut CmdConfig) -> bool) -> i32 {
    let mut cfg = CmdConfig::load_default();
    if !f(&mut cfg) {
        return -1;
    }
    if cfg.save_default().is_ok() { 0 } else { -1 }
}

unsafe fn write_tsv_map(
    map: &BTreeMap<String, String>,
    skip_self: bool,
    buf: *mut u8,
    cap: usize,
) -> usize {
    if buf.is_null() || cap == 0 {
        return 0;
    }
    let mut tsv = String::with_capacity(map.len() * 24);
    for (k, v) in map {
        if skip_self && k.eq_ignore_ascii_case(v) {
            continue;
        }
        tsv.push_str(k);
        tsv.push('\t');
        tsv.push_str(v);
        tsv.push('\n');
    }
    unsafe { ffi_write_str(&tsv, buf, cap) }
}

#[unsafe(no_mangle)]
pub extern "C" fn pulk_cmd_dict_add_entry(
    heard_ptr: *const u8,
    heard_len: usize,
    meant_ptr: *const u8,
    meant_len: usize,
) -> i32 {
    let (Some(heard), Some(meant)) = (
        unsafe { ffi_str(heard_ptr, heard_len) },
        unsafe { ffi_str(meant_ptr, meant_len) },
    ) else {
        return -1;
    };
    mutate_config(|cfg| cfg.add_replacements(heard, meant) > 0)
}

#[unsafe(no_mangle)]
pub extern "C" fn pulk_cmd_dict_remove_entry(heard_ptr: *const u8, heard_len: usize) -> i32 {
    let Some(heard) = (unsafe { ffi_str(heard_ptr, heard_len) }) else {
        return -1;
    };
    mutate_config(|cfg| cfg.remove_replacement(heard))
}

#[unsafe(no_mangle)]
pub extern "C" fn pulk_cmd_dict_list_tsv(buf: *mut u8, cap: usize) -> usize {
    let cfg = CmdConfig::load_cached();
    unsafe { write_tsv_map(&cfg.replacements, true, buf, cap) }
}

#[unsafe(no_mangle)]
pub extern "C" fn pulk_cmd_vocab_add(ptr: *const u8, len: usize) -> i32 {
    let Some(csv) = (unsafe { ffi_str(ptr, len) }) else {
        return -1;
    };
    mutate_config(|cfg| cfg.add_vocab(csv) > 0)
}

#[unsafe(no_mangle)]
pub extern "C" fn pulk_cmd_vocab_remove(ptr: *const u8, len: usize) -> i32 {
    let Some(term) = (unsafe { ffi_str(ptr, len) }) else {
        return -1;
    };
    mutate_config(|cfg| cfg.remove_vocab(term))
}

#[unsafe(no_mangle)]
pub extern "C" fn pulk_cmd_vocab_list(buf: *mut u8, cap: usize) -> usize {
    if buf.is_null() || cap == 0 {
        return 0;
    }
    let cfg = CmdConfig::load_cached();
    let mut terms: BTreeSet<&str> = cfg.vocab.iter().map(String::as_str).collect();
    for (k, v) in &cfg.replacements {
        if k.eq_ignore_ascii_case(v) {
            terms.insert(v.as_str());
        }
    }
    let mut out = String::with_capacity(terms.len() * 16);
    for t in terms {
        out.push_str(t);
        out.push('\n');
    }
    unsafe { ffi_write_str(&out, buf, cap) }
}

#[unsafe(no_mangle)]
pub extern "C" fn pulk_cmd_shortcut_add(
    trigger_ptr: *const u8,
    trigger_len: usize,
    expand_ptr: *const u8,
    expand_len: usize,
) -> i32 {
    let (Some(trigger), Some(expand)) = (
        unsafe { ffi_str(trigger_ptr, trigger_len) },
        unsafe { ffi_str(expand_ptr, expand_len) },
    ) else {
        return -1;
    };
    mutate_config(|cfg| cfg.add_shortcut(trigger, expand))
}

#[unsafe(no_mangle)]
pub extern "C" fn pulk_cmd_shortcut_remove(trigger_ptr: *const u8, trigger_len: usize) -> i32 {
    let Some(trigger) = (unsafe { ffi_str(trigger_ptr, trigger_len) }) else {
        return -1;
    };
    mutate_config(|cfg| cfg.remove_shortcut(trigger))
}

#[unsafe(no_mangle)]
pub extern "C" fn pulk_cmd_shortcut_list_tsv(buf: *mut u8, cap: usize) -> usize {
    let cfg = CmdConfig::load_cached();
    unsafe { write_tsv_map(&cfg.shortcuts, false, buf, cap) }
}

#[unsafe(no_mangle)]
pub extern "C" fn pulk_cmd_copyedit_get(
    out_strip: *mut i32,
    out_grammar: *mut i32,
    out_punct: *mut i32,
) {
    let cfg = CmdConfig::load_cached();
    unsafe {
        if !out_strip.is_null() {
            *out_strip = i32::from(cfg.strip_fillers);
        }
        if !out_grammar.is_null() {
            *out_grammar = i32::from(cfg.grammar_fixes);
        }
        if !out_punct.is_null() {
            *out_punct = i32::from(cfg.auto_punctuation);
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn pulk_cmd_copyedit_set(strip: i32, grammar: i32, punct: i32) -> i32 {
    mutate_config(|cfg| {
        cfg.strip_fillers = strip != 0;
        cfg.grammar_fixes = grammar != 0;
        cfg.auto_punctuation = punct != 0;
        true
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn pulk_cmd_config_set_hotkey(ptr: *const u8, len: usize) -> i32 {
    let Some(raw) = (unsafe { ffi_str(ptr, len) }) else {
        return -1;
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return -1;
    }
    mutate_config(|cfg| {
        cfg.hotkey = Some(trimmed.to_owned());
        true
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn pulk_cmd_config_set_hud_edge(edge: i32) -> i32 {
    let edge_str = match edge {
        1 => "right",
        2 => "bottom",
        _ => "left",
    };
    mutate_config(|cfg| {
        cfg.hud_edge = Some(edge_str.to_owned());
        true
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn pulk_cmd_config_ensure_file() -> i32 {
    let Some(path) = CmdConfig::config_path() else {
        return -1;
    };
    if path.exists() {
        return 0;
    }
    if CmdConfig::default().save_default().is_ok() { 0 } else { -1 }
}

#[unsafe(no_mangle)]
pub extern "C" fn pulk_cmd_config_window_undo_limit() -> i32 {
    i32::from(CmdConfig::load_cached().window_undo_limit)
}

pub fn run_dict_wizard() -> Result<(), String> {
    let mut cfg = CmdConfig::load_default();
    if let Some(path) = CmdConfig::config_path() {
        println!("pulk-cmd dictionary ({})", path.display());
    }
    if cfg.replacements.is_empty() {
        println!("No custom words yet.");
    } else {
        println!("Current mappings:");
        for (k, v) in &cfg.replacements {
            println!("  {k} -> {v}");
        }
    }
    println!();

    let stdin = io::stdin();
    let mut stdout = io::stdout();
    loop {
        print!("Heard as (comma-separated, Enter to finish): ");
        stdout.flush().map_err(|e| e.to_string())?;
        let mut heard = String::new();
        stdin.read_line(&mut heard).map_err(|e| e.to_string())?;
        let heard = heard.trim();
        if heard.is_empty() {
            break;
        }

        print!("Replace with: ");
        stdout.flush().map_err(|e| e.to_string())?;
        let mut meant = String::new();
        stdin.read_line(&mut meant).map_err(|e| e.to_string())?;
        let meant = meant.trim();
        if meant.is_empty() {
            println!("Skipped (empty replacement).");
            continue;
        }

        let added = cfg.add_replacements(heard, meant);
        if added > 0 {
            let path = cfg.save_default()?;
            println!("Saved {added} mapping(s) to {}", path.display());
        }
    }
    Ok(())
}

pub(crate) fn for_each_top_level_json_field<'a>(raw: &'a str, mut on_field: impl FnMut(&'a str, &'a str) -> bool) {
    let bytes = raw.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    let mut depth = 0usize;
    while i < len {
        match bytes[i] {
            b'{' | b'[' => {
                depth += 1;
                i += 1;
            }
            b'}' | b']' => {
                depth = depth.saturating_sub(1);
                i += 1;
            }
            b'"' => {
                let start = i + 1;
                i += 1;
                while i < len {
                    if bytes[i] == b'\\' {
                        i = (i + 2).min(len);
                    } else if bytes[i] == b'"' {
                        let end = i;
                        i += 1;
                        if depth == 1 {
                            let rest = raw[i..].trim_start();
                            if let Some(after_colon) = rest.strip_prefix(':')
                                && !on_field(&raw[start..end], after_colon.trim_start())
                            {
                                return;
                            }
                        }
                        break;
                    } else {
                        i += 1;
                    }
                }
            }
            _ => i += 1,
        }
    }
}

#[cfg(test)]
fn extract_json_value_start<'a>(raw: &'a str, key: &str) -> Option<&'a str> {
    if key.is_empty() {
        return None;
    }
    let mut found = None;
    for_each_top_level_json_field(raw, |k, v| {
        if k == key {
            found = Some(v);
            false
        } else {
            true
        }
    });
    found
}

pub(crate) fn parse_json_trimmed_string(after_colon: &str) -> Option<String> {
    let (val, _) = parse_json_quoted(after_colon)?;
    let trimmed = val.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_owned())
    }
}

fn is_json_token_delim(b: Option<u8>) -> bool {
    matches!(b, None | Some(b',' | b'}' | b']' | b' ' | b'\t' | b'\r' | b'\n'))
}

pub(crate) fn parse_json_bool(after_colon: &str) -> Option<bool> {
    if after_colon.starts_with("true") && is_json_token_delim(after_colon.as_bytes().get(4).copied())
    {
        Some(true)
    } else if after_colon.starts_with("false")
        && is_json_token_delim(after_colon.as_bytes().get(5).copied())
    {
        Some(false)
    } else {
        None
    }
}

fn parse_json_u8(after_colon: &str) -> Option<u8> {
    let len = after_colon.bytes().take_while(u8::is_ascii_digit).count();
    if len == 0 || !is_json_token_delim(after_colon.as_bytes().get(len).copied()) {
        return None;
    }
    after_colon[..len].parse().ok()
}

#[cfg(test)]
fn extract_json_string(raw: &str, key: &str) -> Option<String> {
    parse_json_trimmed_string(extract_json_value_start(raw, key)?)
}

#[inline]
fn is_filler_token(tok: &str) -> bool {
    let bare = tok.trim_matches(|c: char| matches!(c, ',' | '.' | '!' | '?'));
    matches!(bare.len(), 2 | 3)
        && (bare.eq_ignore_ascii_case("um")
            || bare.eq_ignore_ascii_case("uh")
            || bare.eq_ignore_ascii_case("erm"))
}

fn strip_filler_words(input: &str) -> String {
    if !input.split_whitespace().any(is_filler_token) {
        return input.to_owned();
    }
    let mut out = String::with_capacity(input.len());
    for tok in input.split_whitespace() {
        if is_filler_token(tok) {
            continue;
        }
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(tok);
    }
    out
}

fn replace_case_insensitive_phrase(
    haystack: &str,
    lower_hay: &str,
    lower_needle: &str,
    replacement: &str,
) -> Option<String> {
    let mut out: Option<String> = None;
    let mut copied = 0usize;
    let mut cursor = 0usize;

    while let Some(rel) = lower_hay[cursor..].find(lower_needle) {
        let start = cursor + rel;
        let end = start + lower_needle.len();
        let left_ok = match haystack[..start].chars().next_back() {
            None => true,
            Some('.') if lower_needle.starts_with(|c: char| c.is_alphanumeric()) => {
                !haystack[..start - 1].ends_with(|c: char| c.is_alphanumeric())
            }
            Some(c) => !c.is_alphanumeric(),
        };
        let right_ok =
            end == haystack.len() || !haystack[end..].starts_with(|c: char| c.is_alphanumeric());
        if left_ok && right_ok {
            if &haystack[start..end] != replacement {
                let buf = out.get_or_insert_with(|| String::with_capacity(haystack.len()));
                buf.push_str(&haystack[copied..start]);
                buf.push_str(replacement);
                copied = end;
            }
            cursor = end;
        } else {
            let step = haystack[start..].chars().next().map_or(1, char::len_utf8);
            cursor = start + step;
        }
    }
    let mut buf = out?;
    buf.push_str(&haystack[copied..]);
    Some(buf)
}

pub(crate) fn parse_json_string_array(raw: &str, max_items: usize) -> Vec<String> {
    let mut s = raw.trim_start();
    if let Some(rest) = s.strip_prefix('[') {
        s = rest;
    }
    let mut out = Vec::new();
    while out.len() < max_items {
        s = s.trim_start_matches(|c: char| c.is_whitespace() || c == ',');
        if s.is_empty() || s.starts_with(']') {
            break;
        }
        let Some((val, after_val)) = parse_json_quoted(s) else {
            break;
        };
        if !val.is_empty() {
            out.push(val);
        }
        s = after_val;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replaces_vocabulary_and_strips_fillers() {
        let mut replacements = BTreeMap::new();
        replacements.insert("ox lint".to_owned(), "oxlint".to_owned());
        replacements.insert("cargo toml".to_owned(), "Cargo.toml".to_owned());
        let cfg = CmdConfig {
            hotkey: None,
            hud_edge: None,
            strip_fillers: true,
            replacements,
            ..CmdConfig::default()
        };
        let got = cfg.apply("Um, run ox lint on uh cargo toml please.");
        assert_eq!(got, "run oxlint on Cargo.toml please.");

        let parsed =
            CmdConfig::parse_json(r#"{"hotkey":"fn","hud_edge":"right","strip_fillers":true}"#);
        assert_eq!(parsed.hotkey.as_deref(), Some("fn"));
        assert_eq!(parsed.hud_edge.as_deref(), Some("right"));
        assert!(parsed.strip_fillers);
    }

    #[test]
    fn round_trips_json_and_orders_longest_phrase_first() {
        let mut cfg = CmdConfig {
            hotkey: Some("fn".to_owned()),
            hud_edge: Some("left".to_owned()),
            strip_fillers: true,
            replacements: BTreeMap::new(),
            ..CmdConfig::default()
        };
        assert_eq!(cfg.add_replacements("Polk, Pulc", "pulk"), 2);
        assert_eq!(cfg.add_replacements("Polk Jod", "pulk-cmd"), 1);

        let json = cfg.to_json();
        let parsed = CmdConfig::parse_json(&json);
        assert_eq!(parsed.hotkey.as_deref(), Some("fn"));
        assert_eq!(parsed.hud_edge.as_deref(), Some("left"));
        assert!(parsed.strip_fillers);
        assert_eq!(parsed.replacements.get("Polk").map(String::as_str), Some("pulk"));
        assert_eq!(
            parsed.replacements.get("Polk Jod").map(String::as_str),
            Some("pulk-cmd")
        );

        assert_eq!(parsed.apply("Run Polk Jod on Pulc"), "Run pulk-cmd on pulk");

        let mut mut_cfg = parsed;
        assert!(mut_cfg.remove_replacement("polk"));
        assert!(!mut_cfg.replacements.contains_key("Polk"));
    }

    #[test]
    fn respects_word_boundaries_and_empty_inputs() {
        let mut cfg = CmdConfig::default();
        assert_eq!(cfg.add_replacements("polk", "pulk"), 1);
        assert_eq!(cfg.apply("polka dots and polk"), "polka dots and pulk");
        assert_eq!(cfg.add_replacements("ignored", "   "), 0);
        assert!(!cfg.remove_replacement("missing"));
    }

    #[test]
    fn round_trips_json_with_commas_colons_and_quotes() {
        let mut cfg = CmdConfig::default();
        cfg.replacements
            .insert("foo, bar: \"baz\"".to_owned(), "qux".to_owned());
        let parsed = CmdConfig::parse_json(&cfg.to_json());
        assert_eq!(
            parsed.replacements.get("foo, bar: \"baz\"").map(String::as_str),
            Some("qux")
        );
    }

    #[test]
    fn strips_punctuated_fillers_and_round_trips_wakey_fields() {
        let cfg = CmdConfig {
            strip_fillers: true,
            lid_enabled: false,
            lid_battery_cutoff: 35,
            auto_update: false,
            ..CmdConfig::default()
        };
        assert_eq!(cfg.apply("Um... uh! erm?"), "");
        assert_eq!(cfg.apply("   "), "");
        assert!(CmdConfig::default().auto_update);

        let parsed = CmdConfig::parse_json(&cfg.to_json());
        assert!(!parsed.lid_enabled);
        assert_eq!(parsed.lid_battery_cutoff, 35);
        assert!(!parsed.auto_update);
    }

    #[test]
    fn deduplicates_and_sorts_hotwords() {
        let mut cfg = CmdConfig::default();
        cfg.add_replacements("Polk, Pulc", "pulk");
        cfg.add_replacements("ox lint", "oxlint");
        assert_eq!(cfg.hotwords(), vec!["oxlint", "pulk"]);
    }

    #[test]
    fn seeds_defaults_idempotently() {
        let mut cfg = CmdConfig::default();
        let added = cfg.seed_defaults();
        assert_eq!(added, DEFAULT_REPLACEMENTS.len() + DEFAULT_VOCAB.len());
        assert_eq!(cfg.seed_defaults(), 0);
        assert_eq!(cfg.replacements.get("Polk").map(String::as_str), Some("pulk"));
        assert_eq!(
            cfg.replacements.get("dot config").map(String::as_str),
            Some(".config")
        );
        assert!(cfg.vocab.contains(".config"));
        assert_eq!(
            cfg.apply("Is dot config commonplace"),
            "Is .config commonplace"
        );
    }

    #[test]
    fn round_trips_lingo_vocab_shortcuts_and_copyedit() {
        let mut cfg = CmdConfig::default();
        assert_eq!(cfg.add_vocab("Wakey, Cargo.toml"), 2);
        assert!(cfg.add_shortcut("my email", "hi@pulk.dev"));
        cfg.strip_fillers = true;
        cfg.grammar_fixes = false;
        cfg.auto_punctuation = false;

        let parsed = CmdConfig::parse_json(&cfg.to_json());
        assert!(parsed.vocab.contains("Wakey"));
        assert!(parsed.vocab.contains("Cargo.toml"));
        assert_eq!(
            parsed.shortcuts.get("my email").map(String::as_str),
            Some("hi@pulk.dev")
        );
        assert!(parsed.strip_fillers);
        assert!(!parsed.grammar_fixes);
        assert!(!parsed.auto_punctuation);
        assert_eq!(parsed.apply("wakey cargo.toml my email"), "Wakey Cargo.toml hi@pulk.dev");
        assert!(parsed.hotwords().contains(&"Wakey"));
    }

    #[test]
    fn config_paths_live_under_dot_pulk() {
        if let Some(dir) = CmdConfig::config_dir() {
            assert_eq!(dir.file_name().and_then(|n| n.to_str()), Some(".pulk"));
        }
        if let Some(path) = CmdConfig::config_path() {
            assert!(path.ends_with(Path::new(".pulk").join("cmd.json")));
        }
    }

    #[test]
    fn bitmask_filter_handles_unicode_punctuation_and_no_filler_fast_path() {
        let mut cfg = CmdConfig {
            strip_fillers: true,
            ..CmdConfig::default()
        };
        cfg.seed_defaults();
        cfg.add_replacements("café", "Café");
        cfg.add_shortcut("my sig", "— Pulk Dev");

        // No-filler fast path + Unicode + multi-word + punctuation boundaries
        assert_eq!(
            cfg.apply("Meet at the café to review cargo toml, my sig!"),
            "Meet at the Café to review Cargo.toml, — Pulk Dev!"
        );
        // Should not match partial tokens or corrupt multi-byte UTF-8
        assert_eq!(cfg.apply("日本語テスト"), "日本語テスト");
        assert_eq!(cfg.apply(""), "");
        // Chained mask refresh when a replacement introduces bytes needed by another rule
        let mut chain = CmdConfig::default();
        chain.add_replacements("alpha beta", "gamma");
        chain.add_replacements("gamma", "DELTA");
        assert_eq!(chain.apply("alpha beta"), "DELTA");

        // Struct-literal vocab/shortcuts without rebuild_sorted_replacements()
        let literal = CmdConfig {
            vocab: BTreeSet::from(["Wakey".to_owned(), "Cargo.toml".to_owned()]),
            shortcuts: BTreeMap::from([("my sig".to_owned(), "— Pulk".to_owned())]),
            ..CmdConfig::default()
        };
        assert_eq!(
            literal.apply("Wakey and wakey in Cargo.toml and cargo.toml, my sig"),
            "Wakey and Wakey in Cargo.toml and Cargo.toml, — Pulk"
        );
        // Dotted-extension guard keeps Cargo.toml intact while still casing standalone toml -> TOML
        assert_eq!(
            cfg.apply("Edit Cargo.toml and toml and ...toml in .config"),
            "Edit Cargo.toml and TOML and ...TOML in .config"
        );
    }

    #[test]
    fn extract_json_value_start_handles_utf8_empty_and_value_collisions() {
        assert_eq!(extract_json_value_start("{\"a\": 1}", ""), None);
        assert_eq!(extract_json_value_start("{\"α\": 1}", "α"), Some("1}"));
        assert_eq!(extract_json_value_start("{\"αβ\": 1, \"α\": 2}", "α"), Some("2}"));
        // Must ignore quoted value string matching key name before the real key
        let raw = r#"{"note": "hotkey", "hotkey": "fn"}"#;
        assert_eq!(extract_json_string(raw, "hotkey").as_deref(), Some("fn"));

        // Value collisions for "vocab" / "replacements" / "shortcuts" keys must not confuse parse_json
        let collision_json = r#"{
            "hotkey": "vocab",
            "locale": "replacements",
            "vocab": ["Cargo.toml"],
            "replacements": { "shortcuts": "real-val" },
            "shortcuts": { "brb": "be right back" }
        }"#;
        let parsed = CmdConfig::parse_json(collision_json);
        assert!(parsed.vocab.contains("Cargo.toml"));
        assert_eq!(parsed.replacements.get("shortcuts").map(String::as_str), Some("real-val"));
        assert_eq!(parsed.shortcuts.get("brb").map(String::as_str), Some("be right back"));

        // Malformed trailing tokens on bool/u8 fields must fall back to defaults
        let malformed = r#"{"strip_fillers": truexyz, "lid_battery_cutoff": 25.5, "window_undo_limit": 12abc}"#;
        let parsed_bad = CmdConfig::parse_json(malformed);
        assert!(!parsed_bad.strip_fillers);
        assert_eq!(parsed_bad.lid_battery_cutoff, 25);
        assert_eq!(parsed_bad.window_undo_limit, 10);
    }
}
