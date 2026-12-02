//! macOS Accessibility, clipboard paste-at-cursor, and global hotkey bindings.

use std::ffi::c_void;

unsafe extern "C" {
    fn pulk_cmd_accessibility_trusted(prompt: i32) -> i32;
    fn pulk_cmd_prepare_paste_focus();
    fn pulk_cmd_paste_text(utf8: *const u8, len: usize) -> i32;
    fn pulk_cmd_hotkey_run(
        keycode: u16,
        on_press: extern "C" fn(*mut c_void),
        on_release: extern "C" fn(*mut c_void),
        ctx: *mut c_void,
    ) -> i32;
    fn pulk_cmd_hud_init(edge: i32, hotkey_utf8: *const u8, hotkey_len: usize);
    fn pulk_cmd_hud_show();
    fn pulk_cmd_hud_set_bands(rms: f32, bands7: *const f32);
    fn pulk_cmd_hud_set_transcribing();
    fn pulk_cmd_hud_hide();
    fn pulk_cmd_lid_set_awake(enable: i32);
    fn pulk_cmd_power_status(out_pct: *mut i32, out_on_ac: *mut i32);
    fn pulk_cmd_menu_update_lid_status(
        status_utf8: *const u8,
        status_len: usize,
        batt_utf8: *const u8,
        batt_len: usize,
        holding: i32,
        enabled: i32,
        cutoff: i32,
        pct: i32,
        on_ac: i32,
    );
    fn pulk_cmd_menu_add_history(utf8: *const u8, len: usize);
    fn pulk_cmd_begin_turn_activity();
    fn pulk_cmd_end_turn_activity();
    fn pulk_cmd_hotkey_stop();
    fn pulk_cmd_take_reload_requested() -> i32;
}

pub fn accessibility_trusted(prompt: bool) -> bool {
    unsafe { pulk_cmd_accessibility_trusted(i32::from(prompt)) != 0 }
}

/// Asynchronously pre-checks and focuses the frontmost app's editable text field (including iTerm2's
/// `AXTextArea` across tab switches) while ASR is running so `paste_text` pays zero AX BFS latency.
pub fn prepare_paste_focus() {
    unsafe { pulk_cmd_prepare_paste_focus() };
}

pub fn paste_text(text: &str) -> Result<(), String> {
    if text.is_empty() {
        return Ok(());
    }
    let rc = unsafe { pulk_cmd_paste_text(text.as_ptr(), text.len()) };
    if rc == 0 {
        Ok(())
    } else {
        Err(format!("paste_text failed with code {rc}"))
    }
}

pub fn parse_hotkey(name: &str) -> Option<u16> {
    match name.trim().to_ascii_lowercase().as_str() {
        "right-option" | "roption" | "ralt" => Some(0x3D),
        "left-option" | "loption" | "option" | "alt" => Some(0x3A),
        "fn" | "globe" => Some(0x3F),
        "right-command" | "rcmd" => Some(0x36),
        "left-command" | "lcmd" | "cmd" => Some(0x37),
        "left-control" | "lctrl" | "control" | "ctrl" => Some(0x3B),
        "right-control" | "rctrl" => Some(0x3E),
        "left-shift" | "lshift" | "shift" => Some(0x38),
        "right-shift" | "rshift" => Some(0x3C),
        "caps-lock" | "capslock" => Some(0x39),
        "f13" => Some(0x69),
        "f14" => Some(0x6B),
        "f15" => Some(0x71),
        "f16" => Some(0x6A),
        "f17" => Some(0x40),
        "f18" => Some(0x4F),
        "f19" => Some(0x50),
        "f20" => Some(0x5A),
        "escape" | "esc" => Some(0x35),
        "space" => Some(0x31),
        "tab" => Some(0x30),
        "return" | "enter" => Some(0x24),
        "delete" | "backspace" => Some(0x33),
        "forward-delete" => Some(0x75),
        "page-up" | "pgup" => Some(0x74),
        "page-down" | "pgdn" | "pgdown" => Some(0x79),
        "home" => Some(0x73),
        "end" => Some(0x77),
        "arrow-up" | "up" => Some(0x7E),
        "arrow-down" | "down" => Some(0x7D),
        "arrow-left" | "left" => Some(0x7B),
        "arrow-right" | "right" => Some(0x7C),
        "off" | "none" => Some(0xFFFF),
        _ => None,
    }
}

struct HotkeyCallbacks<F1, F2> {
    on_press: F1,
    on_release: F2,
}

extern "C" fn trampoline_press<F1: FnMut(), F2: FnMut()>(ctx: *mut c_void) {
    let cbs = unsafe { &mut *ctx.cast::<HotkeyCallbacks<F1, F2>>() };
    (cbs.on_press)();
}

extern "C" fn trampoline_release<F1: FnMut(), F2: FnMut()>(ctx: *mut c_void) {
    let cbs = unsafe { &mut *ctx.cast::<HotkeyCallbacks<F1, F2>>() };
    (cbs.on_release)();
}

pub fn run_hotkey_loop<F1: FnMut(), F2: FnMut()>(
    keycode: u16,
    on_press: F1,
    on_release: F2,
) -> Result<(), String> {
    let mut cbs = HotkeyCallbacks {
        on_press,
        on_release,
    };
    let ctx = (&raw mut cbs).cast::<c_void>();
    let rc = unsafe {
        pulk_cmd_hotkey_run(
            keycode,
            trampoline_press::<F1, F2>,
            trampoline_release::<F1, F2>,
            ctx,
        )
    };
    if rc == 0 {
        Ok(())
    } else {
        Err(format!(
            "hotkey event tap failed (code {rc}); grant Accessibility permission"
        ))
    }
}

pub fn parse_hud_edge(edge: Option<&str>) -> i32 {
    match edge.map(str::trim).map(str::to_ascii_lowercase).as_deref() {
        Some("right") => 1,
        Some("bottom") => 2,
        _ => 0,
    }
}

pub fn hud_init(edge: i32, hotkey: &str) {
    unsafe { pulk_cmd_hud_init(edge, hotkey.as_ptr(), hotkey.len()) };
}

pub fn hud_show() {
    unsafe { pulk_cmd_hud_show() };
}

pub fn hud_set_bands(rms: f32, bands: &[f32; 7]) {
    unsafe { pulk_cmd_hud_set_bands(rms, bands.as_ptr()) };
}

pub fn hud_set_transcribing() {
    unsafe { pulk_cmd_hud_set_transcribing() };
}

pub fn hud_hide() {
    unsafe { pulk_cmd_hud_hide() };
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PowerInfo {
    pub battery_pct: i32,
    pub on_ac: bool,
}

pub fn power_status() -> PowerInfo {
    let mut pct = -1;
    let mut on_ac = 1;
    unsafe { pulk_cmd_power_status(&raw mut pct, &raw mut on_ac) };
    PowerInfo {
        battery_pct: pct,
        on_ac: on_ac != 0,
    }
}

pub fn lid_set_awake(enable: bool) {
    unsafe { pulk_cmd_lid_set_awake(i32::from(enable)) };
}

pub fn menu_update_lid_status(
    status: &str,
    batt: &str,
    holding: bool,
    enabled: bool,
    cutoff: u8,
    pct: i32,
    on_ac: bool,
) {
    unsafe {
        pulk_cmd_menu_update_lid_status(
            status.as_ptr(),
            status.len(),
            batt.as_ptr(),
            batt.len(),
            i32::from(holding),
            i32::from(enabled),
            i32::from(cutoff),
            pct,
            i32::from(on_ac),
        );
    }
}

pub fn menu_add_history(text: &str) {
    if !text.is_empty() {
        unsafe { pulk_cmd_menu_add_history(text.as_ptr(), text.len()) };
    }
}

pub fn begin_turn_activity() {
    unsafe { pulk_cmd_begin_turn_activity() };
}

pub fn end_turn_activity() {
    unsafe { pulk_cmd_end_turn_activity() };
}

pub fn hotkey_stop() {
    unsafe { pulk_cmd_hotkey_stop() };
}

pub fn take_reload_requested() -> bool {
    unsafe { pulk_cmd_take_reload_requested() != 0 }
}

pub fn set_thread_qos_user_interactive() {
    #[cfg(target_os = "macos")]
    unsafe {
        unsafe extern "C" {
            fn pthread_set_qos_class_self_np(qos_class: u32, relative_priority: i32) -> i32;
        }
        const QOS_CLASS_USER_INTERACTIVE: u32 = 0x21;
        let _ = pthread_set_qos_class_self_np(QOS_CLASS_USER_INTERACTIVE, 0);
    }
}

pub fn set_thread_qos_utility() {
    #[cfg(target_os = "macos")]
    unsafe {
        unsafe extern "C" {
            fn pthread_set_qos_class_self_np(qos_class: u32, relative_priority: i32) -> i32;
        }
        const QOS_CLASS_UTILITY: u32 = 0x11;
        let _ = pthread_set_qos_class_self_np(QOS_CLASS_UTILITY, 0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_supported_hotkeys() {
        assert_eq!(parse_hotkey("right-option"), Some(0x3D));
        assert_eq!(parse_hotkey("FN"), Some(0x3F));
        assert_eq!(parse_hotkey("right-command"), Some(0x36));
        assert_eq!(parse_hotkey("right-control"), Some(0x3E));
        assert_eq!(parse_hotkey("left-shift"), Some(0x38));
        assert_eq!(parse_hotkey("caps-lock"), Some(0x39));
        assert_eq!(parse_hotkey("f13"), Some(0x69));
        assert_eq!(parse_hotkey("f18"), Some(0x4F));
        assert_eq!(parse_hotkey("f20"), Some(0x5A));
        assert_eq!(parse_hotkey("escape"), Some(0x35));
        assert_eq!(parse_hotkey("return"), Some(0x24));
        assert_eq!(parse_hotkey("enter"), Some(0x24));
        assert_eq!(parse_hotkey("forward-delete"), Some(0x75));
        assert_eq!(parse_hotkey("pgup"), Some(0x74));
        assert_eq!(parse_hotkey("pgdn"), Some(0x79));
        assert_eq!(parse_hotkey("arrow-up"), Some(0x7E));
        assert_eq!(parse_hotkey("off"), Some(0xFFFF));
        assert_eq!(parse_hotkey("unknown-key"), None);
        assert_eq!(parse_hud_edge(Some("right")), 1);
        assert_eq!(parse_hud_edge(Some("bottom")), 2);
        assert_eq!(parse_hud_edge(None), 0);
    }

    #[test]
    fn macos_ui_uses_sprite_sheet_symbols_instead_of_sf_symbols() {
        let src = include_str!("../native/macos_dictate.m");
        assert!(src.contains("pulk_cmd_symbol_lookup"));
        assert!(src.contains("sym:globe"));
        assert!(!src.contains("sf:globe"));
        assert!(!src.contains("imageWithSystemSymbolName"));
        assert!(src.contains("localizedStandardCompare:"));
        assert!(src.contains("PulkMenubarModeWaking"));
        assert!(src.contains("PulkMenubarModeSnapping"));
        assert!(src.contains("@\"insomnia\""));
        assert!(src.contains("PULK_WAKING_FRAME_COUNT"));
        assert!(src.contains("make_waking_menubar_frame"));
        assert!(src.contains("PULK_SNAP_FRAME_COUNT"));
        assert!(src.contains("make_snapping_menubar_frame"));
        assert!(src.contains("PulkSnapWiggleRightSide"));
        assert!(src.contains("PulkSnapWiggleLeftSide"));
        assert!(src.contains("PulkSnapWiggleAllSides"));
        assert!(src.contains("pulk_snap_wiggle_rect"));
        assert!(src.contains("@\"snap-left\""));
        assert!(src.contains("@\"snap-right\""));
        assert!(src.contains("@\"snap-fill\""));
        assert!(src.contains("@\"snap-undo\""));
        assert!(src.contains("pulk_bake_icon_image"));
        assert!(src.contains("kCGBitmapByteOrder32Little"));
        assert!(src.contains("PulkCachedSymbol"));
        assert!(src.contains("AppleClamshellState"));
        assert!(src.contains("IOPMrootDomain"));
        assert!(src.contains("setup_clamshell_observer_on_main"));
        assert!(src.contains("g_held_while_lid_closed"));
    }

    #[test]
    fn paste_uses_private_event_source_and_safe_clipboard_restore_window() {
        let src = include_str!("../native/macos_dictate.m");
        let start = src
            .find("int32_t pulk_cmd_paste_text")
            .expect("pulk_cmd_paste_text present");
        let body = &src[start..src[start..].find("\n}\n").map_or(src.len(), |i| start + i)];
        assert!(body.contains("kCGEventSourceStatePrivate"));
        assert!(!body.contains("kCGEventSourceStateHIDSystemState"));
        assert!(body.contains("usleep(8000)"));
        assert!(body.contains("300 * NSEC_PER_MSEC"));
        assert!(!body.contains("120 * NSEC_PER_MSEC"));
    }

    #[test]
    fn hotkey_release_cannot_stick_when_modifier_flag_clears() {
        let src = include_str!("../native/macos_dictate.m");
        let start = src
            .find("static CGEventRef hotkey_callback")
            .expect("hotkey_callback present");
        let body = &src[start..src[start..].find("\n}\n").map_or(src.len(), |i| start + i)];
        let release_precheck = body
            .find("if (state->pressed && type == kCGEventFlagsChanged")
            .expect("pre-check for modifier release present");
        let code_filter = body
            .find("code != state->keycode")
            .expect("keycode filter present");
        assert!(
            release_precheck < code_filter,
            "modifier release check must run before code != state->keycode early return"
        );
        assert!(src.contains("modifier_flag_is_down"));
    }

    #[test]
    fn snap_submenu_orders_snap_left_snap_right_fill_screen_undo() {
        let src = include_str!("../native/macos_dictate.m");
        let start = src
            .find("NSMenu *winMenu = [[NSMenu alloc] init];")
            .expect("Snap submenu builder present");
        let end = src[start..]
            .find("mWindows.submenu = winMenu;")
            .map(|i| start + i)
            .expect("Snap submenu assignment present");
        let block = &src[start..end];
        let i_left = block.find(r#"L(@"window.move_left")"#).expect("Snap Left present");
        let i_right = block.find(r#"L(@"window.move_right")"#).expect("Snap Right present");
        let i_fill = block.find(r#"L(@"window.fill_screen")"#).expect("Fill Screen present");
        let i_undo = block.find(r#"L(@"window.restore")"#).expect("Undo present");
        assert!(i_left < i_right && i_right < i_fill && i_fill < i_undo);
    }
}
