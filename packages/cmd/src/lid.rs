//! Keep-awake ("Wakey") agent watcher and power policy state machine.

use crate::dict::CmdConfig;
use crate::locale;
use crate::macos::{self, PowerInfo};
#[cfg(not(target_os = "macos"))]
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LidState {
    Disabled,
    CutoffBattery,
    StandingBy,
    Holding,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct LidSnapshot {
    state: LidState,
    battery_pct: i32,
    on_ac: bool,
    enabled: bool,
    cutoff: u8,
    agent_mask: u16,
}

#[derive(Debug, Clone)]
struct LidControl {
    enabled: bool,
    battery_cutoff: u8,
    last_snapshot: Option<LidSnapshot>,
}

impl LidControl {
    fn from_config(cfg: &CmdConfig) -> Self {
        Self {
            enabled: cfg.lid_enabled,
            battery_cutoff: cfg.lid_battery_cutoff,
            last_snapshot: None,
        }
    }

    fn save_to_config(&self) {
        let mut cfg = CmdConfig::load_default();
        cfg.lid_enabled = self.enabled;
        cfg.lid_battery_cutoff = self.battery_cutoff;
        let _ = cfg.save_default();
    }
}

static LID_CONTROL: OnceLock<Mutex<LidControl>> = OnceLock::new();
static LID_WAKE: OnceLock<(Mutex<u64>, Condvar)> = OnceLock::new();

fn wake_pair() -> &'static (Mutex<u64>, Condvar) {
    LID_WAKE.get_or_init(|| (Mutex::new(0), Condvar::new()))
}

pub fn notify_lid_watcher() {
    let (lock, cvar) = wake_pair();
    let mut epoch = lock.lock().unwrap_or_else(|e| e.into_inner());
    *epoch = epoch.wrapping_add(1);
    cvar.notify_all();
}

fn control() -> &'static Mutex<LidControl> {
    LID_CONTROL.get_or_init(|| Mutex::new(LidControl::from_config(&CmdConfig::load_default())))
}

fn is_battery_cutoff(cutoff: u8, power: PowerInfo) -> bool {
    cutoff > 0 && !power.on_ac && power.battery_pct >= 0 && power.battery_pct <= i32::from(cutoff)
}

pub fn evaluate_lid_state(
    enabled: bool,
    cutoff: u8,
    power: PowerInfo,
    active_agents: usize,
) -> LidState {
    if !enabled {
        return LidState::Disabled;
    }
    if is_battery_cutoff(cutoff, power) {
        return LidState::CutoffBattery;
    }
    if active_agents > 0 {
        LidState::Holding
    } else {
        LidState::StandingBy
    }
}

const WATCHED_AGENTS: &[&str] = &[
    "agy",
    "claude",
    "codex",
    "opencode",
    "gemini",
    "copilot",
    "cursor-agent",
    "cline",
    "pi",
    "hermes",
];

const WATCHED_AGENT_LEN_BOUNDS: (usize, usize) = {
    let mut min_len = usize::MAX;
    let mut max_len = 0usize;
    let mut i = 0usize;
    while i < WATCHED_AGENTS.len() {
        let l = WATCHED_AGENTS[i].len();
        if l < min_len {
            min_len = l;
        }
        if l > max_len {
            max_len = l;
        }
        i += 1;
    }
    (min_len, max_len)
};

pub fn match_agent_index(comm: &str) -> Option<usize> {
    let base = comm.trim().rsplit('/').next().unwrap_or("");
    let (min_len, max_len) = WATCHED_AGENT_LEN_BOUNDS;
    if !(min_len..=max_len).contains(&base.len()) {
        return None;
    }
    WATCHED_AGENTS
        .iter()
        .position(|&agent| base.eq_ignore_ascii_case(agent))
}

#[cfg(test)]
pub fn match_agent_name(comm: &str) -> Option<&'static str> {
    match_agent_index(comm).map(|idx| WATCHED_AGENTS[idx])
}

#[cfg(target_os = "macos")]
unsafe extern "C" {
    fn proc_listpids(kind: u32, typeinfo: u32, buffer: *mut i32, buffersize: i32) -> i32;
    fn proc_name(pid: i32, buffer: *mut u8, buffersize: u32) -> i32;
    fn getuid() -> u32;
}

#[cfg(target_os = "macos")]
fn scan_active_agent_mask() -> u16 {
    const PROC_UID_ONLY: u32 = 4;
    static UID: OnceLock<u32> = OnceLock::new();
    let uid = *UID.get_or_init(|| unsafe { getuid() });
    let mut pids = [0i32; 2048];
    let bytes = unsafe {
        proc_listpids(
            PROC_UID_ONLY,
            uid,
            pids.as_mut_ptr(),
            (pids.len() * std::mem::size_of::<i32>()) as i32,
        )
    };
    if bytes <= 0 {
        return 0;
    }
    let count = ((bytes as usize) / std::mem::size_of::<i32>()).min(pids.len());
    let all_mask: u16 = (1u16 << WATCHED_AGENTS.len()) - 1;
    static PID_CACHE: OnceLock<Mutex<std::collections::HashMap<i32, Option<u8>>>> = OnceLock::new();
    let mut cache = PID_CACHE
        .get_or_init(|| Mutex::new(std::collections::HashMap::with_capacity(256)))
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let mut mask = 0u16;
    let mut name_buf = [0u8; 256];
    let mut seen = Vec::with_capacity(count);
    for &pid in &pids[..count] {
        if pid <= 0 {
            continue;
        }
        seen.push(pid);
        let entry = match cache.get(&pid).copied() {
            Some(cached) => cached,
            None => {
                let n = unsafe { proc_name(pid, name_buf.as_mut_ptr(), name_buf.len() as u32) };
                let matched = if n > 0
                    && let Ok(s) = std::str::from_utf8(&name_buf[..n as usize])
                {
                    match_agent_index(s).map(|i| i as u8)
                } else {
                    None
                };
                cache.insert(pid, matched);
                matched
            }
        };
        if let Some(idx) = entry {
            mask |= 1u16 << idx;
            if mask == all_mask {
                break;
            }
        }
    }
    if cache.len() > count.saturating_mul(2) {
        let live: std::collections::HashSet<i32> = seen.into_iter().collect();
        cache.retain(|pid, _| live.contains(pid));
    }
    mask
}

#[cfg(not(target_os = "macos"))]
fn scan_active_agent_mask() -> u16 {
    let Ok(out) = Command::new("ps").args(["-axo", "comm="]).output() else {
        return 0;
    };
    let text = String::from_utf8_lossy(&out.stdout);
    let mut mask = 0u16;
    for line in text.lines() {
        if let Some(idx) = match_agent_index(line) {
            mask |= 1u16 << idx;
        }
    }
    mask
}

fn format_holding_status(agent_mask: u16) -> String {
    let mut count = 0usize;
    let mut names = String::with_capacity(48);
    for (i, &agent) in WATCHED_AGENTS.iter().enumerate() {
        if (agent_mask & (1u16 << i)) != 0 {
            if count > 0 {
                names.push_str(", ");
            }
            names.push_str(agent);
            count += 1;
        }
    }
    locale::t("wakey.status.active")
        .replace("{count}", &count.to_string())
        .replace("{agents}", &names)
}

pub fn refresh_lid_status() {
    let (enabled, cutoff, prev_snapshot) = {
        let ctrl = control().lock().unwrap_or_else(|e| e.into_inner());
        (ctrl.enabled, ctrl.battery_cutoff, ctrl.last_snapshot)
    };

    let power = macos::power_status();
    let skip_scan = !enabled || is_battery_cutoff(cutoff, power);
    let agent_mask = if skip_scan { 0 } else { scan_active_agent_mask() };
    let agent_count = agent_mask.count_ones() as usize;
    let state = evaluate_lid_state(enabled, cutoff, power, agent_count);

    let snapshot = LidSnapshot {
        state,
        battery_pct: power.battery_pct,
        on_ac: power.on_ac,
        enabled,
        cutoff,
        agent_mask,
    };
    if prev_snapshot == Some(snapshot) {
        return;
    }

    let holding = state == LidState::Holding;
    let prev_holding = prev_snapshot.map(|s| s.state == LidState::Holding);
    if prev_holding != Some(holding) {
        macos::lid_set_awake(holding);
    }

    let status_text = match state {
        LidState::Disabled => locale::t("wakey.status.off").to_owned(),
        LidState::CutoffBattery => locale::t("wakey.status.cutoff")
            .replace("{cutoff}", &cutoff.to_string()),
        LidState::StandingBy => locale::t("wakey.status.idle").to_owned(),
        LidState::Holding => format_holding_status(agent_mask),
    };

    let batt_text = if power.battery_pct >= 0 {
        format!("{}%", power.battery_pct)
    } else {
        locale::t("common.ac").to_owned()
    };

    {
        let mut ctrl = control().lock().unwrap_or_else(|e| e.into_inner());
        if ctrl.enabled == enabled && ctrl.battery_cutoff == cutoff {
            ctrl.last_snapshot = Some(snapshot);
        }
    }
    macos::menu_update_lid_status(
        &status_text,
        &batt_text,
        holding,
        enabled,
        cutoff,
        power.battery_pct,
        power.on_ac,
    );
}

pub fn spawn_lid_watcher(stop: Arc<AtomicBool>) -> JoinHandle<()> {
    thread::spawn(move || {
        crate::macos::set_thread_qos_utility();
        refresh_lid_status();
        let (lock, cvar) = wake_pair();
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        while !stop.load(Ordering::Acquire) {
            let enabled = control().lock().unwrap_or_else(|e| e.into_inner()).enabled;
            if enabled {
                let (next_guard, _) = cvar
                    .wait_timeout(guard, Duration::from_secs(5))
                    .unwrap_or_else(|e| e.into_inner());
                guard = next_guard;
            } else {
                guard = cvar.wait(guard).unwrap_or_else(|e| e.into_inner());
            }
            if stop.load(Ordering::Acquire) {
                break;
            }
            drop(guard);
            refresh_lid_status();
            guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        }
        drop(guard);
        macos::lid_set_awake(false);
    })
}

fn update_lid_control(f: impl FnOnce(&mut LidControl)) {
    let snapshot = {
        let mut ctrl = control().lock().unwrap_or_else(|e| e.into_inner());
        f(&mut ctrl);
        ctrl.clone()
    };
    snapshot.save_to_config();
    notify_lid_watcher();
}

#[unsafe(no_mangle)]
pub extern "C" fn pulk_cmd_lid_toggle_enabled() {
    update_lid_control(|ctrl| ctrl.enabled = !ctrl.enabled);
}

#[unsafe(no_mangle)]
pub extern "C" fn pulk_cmd_lid_set_cutoff(pct: i32) {
    update_lid_control(|ctrl| ctrl.battery_cutoff = pct.clamp(0, 100) as u8);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn evaluates_lid_state_machine() {
        let ac = PowerInfo {
            battery_pct: 80,
            on_ac: true,
        };
        let low_batt = PowerInfo {
            battery_pct: 20,
            on_ac: false,
        };
        assert_eq!(evaluate_lid_state(false, 25, ac, 2), LidState::Disabled);
        assert_eq!(
            evaluate_lid_state(true, 25, low_batt, 2),
            LidState::CutoffBattery
        );
        assert_eq!(evaluate_lid_state(true, 25, ac, 0), LidState::StandingBy);
        assert_eq!(evaluate_lid_state(true, 25, ac, 2), LidState::Holding);
    }

    #[test]
    fn matches_watched_agent_basenames() {
        for agent in [
            "agy",
            "claude",
            "codex",
            "opencode",
            "gemini",
            "copilot",
            "cursor-agent",
            "cline",
            "pi",
            "hermes",
        ] {
            assert_eq!(match_agent_name(agent), Some(agent));
        }
        assert_eq!(match_agent_name("/usr/local/bin/claude"), Some("claude"));
        assert_eq!(match_agent_name("  CLAUDE  "), Some("claude"));
        assert_eq!(match_agent_name("/opt/bin/Codex"), Some("codex"));
        assert_eq!(match_agent_name("zsh"), None);
    }

    #[test]
    fn desktop_without_battery_never_trips_cutoff() {
        let desktop = PowerInfo {
            battery_pct: -1,
            on_ac: true,
        };
        assert_eq!(evaluate_lid_state(true, 25, desktop, 1), LidState::Holding);
        assert_eq!(evaluate_lid_state(true, 0, desktop, 0), LidState::StandingBy);
    }
}
