//! Localization and configurable menu/UI string lookup.

use crate::dict::{CmdConfig, parse_json_string_map};
use std::collections::BTreeMap;
use std::fs;
use std::sync::OnceLock;

const DEFAULT_EN_JSON: &str = include_str!("../locales/en.json");

static LOCALE_MAP: OnceLock<BTreeMap<String, String>> = OnceLock::new();

pub fn parse_locale_json(raw: &str, out: &mut BTreeMap<String, String>) {
    if let Some(open) = raw.find('{') {
        parse_json_string_map(&raw[open + 1..], out);
    }
}

fn load_locale_map() -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    parse_locale_json(DEFAULT_EN_JSON, &mut map);

    let cfg = CmdConfig::load_cached();
    let lang = cfg.locale.as_deref().unwrap_or("en");
    if let Some(dir) = CmdConfig::config_dir() {
        let user_path = dir.join("locales").join(format!("{lang}.json"));
        if let Ok(raw) = fs::read_to_string(user_path) {
            parse_locale_json(&raw, &mut map);
        }
    }
    map
}

pub fn t(key: &str) -> &str {
    let map = LOCALE_MAP.get_or_init(load_locale_map);
    map.get(key).map(String::as_str).unwrap_or(key)
}

#[unsafe(no_mangle)]
pub extern "C" fn pulk_cmd_locale_get(
    key_ptr: *const u8,
    key_len: usize,
    buf: *mut u8,
    cap: usize,
) -> usize {
    let Some(key) = (unsafe { crate::dict::ffi_str(key_ptr, key_len) }) else {
        return 0;
    };
    unsafe { crate::dict::ffi_write_str(t(key), buf, cap) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_default_en_json_and_merges_overrides() {
        let mut map = BTreeMap::new();
        parse_locale_json(DEFAULT_EN_JSON, &mut map);
        assert_eq!(map.get("menu.dictation").map(String::as_str), Some("Dictate"));
        assert_eq!(map.get("menu.wakey").map(String::as_str), Some("Insomnia"));
        assert_eq!(map.get("menu.window").map(String::as_str), Some("Snap"));
        assert_eq!(map.get("dict.title").map(String::as_str), Some("Dictate Preferences"));
        assert_eq!(map.get("dictation.recent.empty").map(String::as_str), Some("No Dictations"));
        assert_eq!(map.get("dictation.recent").map(String::as_str), Some("Recent"));
        assert_eq!(map.get("window.move_left").map(String::as_str), Some("Snap Left"));
        assert_eq!(map.get("window.move_right").map(String::as_str), Some("Snap Right"));
        assert_eq!(map.get("window.fill_screen").map(String::as_str), Some("Fill Screen"));
        assert_eq!(map.get("window.restore").map(String::as_str), Some("Undo"));

        parse_locale_json(r#"{"menu.dictation": "Voice", "common.off": "Disabled"}"#, &mut map);
        assert_eq!(map.get("menu.dictation").map(String::as_str), Some("Voice"));
        assert_eq!(map.get("common.off").map(String::as_str), Some("Disabled"));
    }

    #[test]
    fn missing_key_returns_key_itself() {
        assert_eq!(t("nonexistent.locale.key"), "nonexistent.locale.key");
        assert_eq!(t("menu.dictation"), "Dictate");
    }
}
