//! Warm Metal GPU + TinyASR dictation daemon with edge HUD and paste-at-cursor.

use crate::cli::{DaemonStartMode, UpdateAction, default_lid_path, default_para_path, default_vad_path};
use crate::dict::{self, CmdConfig};
use crate::engine::PulkCmdEngine;
use crate::lid;
use crate::macos;
use crate::metal::MicStream;
use crate::post::{ProsodyStats, ProsodyTracker, compute_voice_bands_with_rms};
use crate::state::{DictationEvent, DictationState, transition};
use crate::update::{UpdateOutcome, UpdateTrigger};
use std::fs;
use std::io::{Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::Instant;

struct DaemonTurnControl {
    dictation: DictationState,
    pending_turn: Option<(u64, Arc<AtomicBool>)>,
    active_turn_id: u64,
    mic_join: Option<JoinHandle<(ProsodyStats, usize)>>,
    asr_join: Option<JoinHandle<Result<(String, String), String>>>,
}

impl DaemonTurnControl {
    fn new(initial: DictationState) -> Self {
        Self {
            dictation: initial,
            pending_turn: None,
            active_turn_id: 0,
            mic_join: None,
            asr_join: None,
        }
    }
}

fn pulk_config_dir() -> PathBuf {
    CmdConfig::config_dir().unwrap_or_else(|| PathBuf::from(".pulk"))
}

fn draft_file_path() -> PathBuf {
    pulk_config_dir().join("draft.txt")
}

fn history_file_path() -> PathBuf {
    pulk_config_dir().join("history.json")
}

fn daemon_lock_path() -> PathBuf {
    pulk_config_dir().join("daemon.lock")
}

struct DaemonInstanceLock {
    file: fs::File,
}

impl Drop for DaemonInstanceLock {
    fn drop(&mut self) {
        let _ = self.file.set_len(0);
    }
}

fn write_lock_pid(file: &mut fs::File, pid: u32) -> Result<(), String> {
    file.set_len(0)
        .map_err(|e| format!("truncate daemon lock: {e}"))?;
    file.seek(SeekFrom::Start(0))
        .map_err(|e| format!("seek daemon lock: {e}"))?;
    writeln!(file, "{pid}").map_err(|e| format!("write daemon lock pid: {e}"))?;
    file.flush().map_err(|e| format!("flush daemon lock: {e}"))?;
    Ok(())
}

fn read_holder_pid(lock_path: &Path) -> Option<u32> {
    for attempt in 0..4 {
        if let Ok(raw) = fs::read_to_string(lock_path)
            && let Some(pid) = raw.trim().parse::<u32>().ok().filter(|&p| p > 0)
        {
            return Some(pid);
        }
        if attempt < 3 {
            thread::sleep(std::time::Duration::from_millis(10));
        }
    }
    None
}

#[cfg(unix)]
fn is_verified_pulk_cmd_pid(pid: u32) -> Result<(), String> {
    if pid <= 1 || pid == std::process::id() {
        return Err(format!("invalid daemon lock holder pid {pid}"));
    }
    #[cfg(unix)]
    {
        #[cfg(target_os = "macos")]
        {
            const ESRCH: i32 = 3;
            unsafe extern "C" {
                fn kill(pid: i32, sig: i32) -> i32;
                fn proc_name(pid: i32, buffer: *mut u8, buffersize: u32) -> i32;
            }
            let mut buf = [0u8; 256];
            let n = unsafe { proc_name(pid as i32, buf.as_mut_ptr(), buf.len() as u32) };
            if n <= 0 {
                let alive = unsafe { kill(pid as i32, 0) };
                if alive != 0 && std::io::Error::last_os_error().raw_os_error() == Some(ESRCH) {
                    return Err("process already exited".to_owned());
                }
                return Err(format!("refusing to signal non-pulk-cmd process (pid {pid})"));
            }
            let name = std::str::from_utf8(&buf[..n as usize]).unwrap_or("");
            if !name.starts_with("pulk-cmd") && !name.starts_with("pulk_cmd") {
                return Err(format!(
                    "refusing to signal non-pulk-cmd process '{name}' (pid {pid})"
                ));
            }
        }
        #[cfg(target_os = "linux")]
        if let Ok(comm) = fs::read_to_string(format!("/proc/{pid}/comm")) {
            let name = comm.trim();
            if !name.starts_with("pulk-cmd") && !name.starts_with("pulk_cmd") {
                return Err(format!(
                    "refusing to signal non-pulk-cmd process '{name}' (pid {pid})"
                ));
            }
        }
        Ok(())
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        Err("process signaling unsupported on this platform".to_owned())
    }
}

fn terminate_verified_daemon_pid(pid: u32) -> Result<(), String> {
    if pid <= 1 || pid == std::process::id() {
        return Err(format!("invalid daemon lock holder pid {pid}"));
    }
    #[cfg(unix)]
    {
        const SIGTERM: i32 = 15;
        const ESRCH: i32 = 3;
        unsafe extern "C" {
            fn kill(pid: i32, sig: i32) -> i32;
        }
        if let Err(err) = is_verified_pulk_cmd_pid(pid) {
            if err == "process already exited" {
                return Ok(());
            }
            return Err(err);
        }
        if unsafe { kill(pid as i32, SIGTERM) } != 0 {
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() == Some(ESRCH) {
                return Ok(());
            }
            return Err(format!("failed to stop previous pulk-cmd daemon (pid {pid}): {err}"));
        }
        Ok(())
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        Err("pulk-cmd daemon is already running; stop the existing process first".to_owned())
    }
}

fn update_wake_pair() -> &'static (Mutex<bool>, Condvar) {
    static PAIR: OnceLock<(Mutex<bool>, Condvar)> = OnceLock::new();
    PAIR.get_or_init(|| (Mutex::new(false), Condvar::new()))
}

#[unsafe(no_mangle)]
pub extern "C" fn pulk_cmd_wake_update_watcher() {
    let (lock, cvar) = update_wake_pair();
    let mut woken = lock.lock().unwrap_or_else(|e| e.into_inner());
    *woken = true;
    cvar.notify_all();
}

pub fn notify_running_daemon_reload() -> bool {
    let Some(pid) = read_holder_pid(&daemon_lock_path()) else {
        return false;
    };
    #[cfg(unix)]
    {
        #[cfg(target_os = "macos")]
        const SIGUSR1: i32 = 30;
        #[cfg(not(target_os = "macos"))]
        const SIGUSR1: i32 = 10;
        unsafe extern "C" {
            fn kill(pid: i32, sig: i32) -> i32;
        }
        if is_verified_pulk_cmd_pid(pid).is_err() {
            return false;
        }
        unsafe { kill(pid as i32, SIGUSR1) == 0 }
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        false
    }
}

impl DaemonInstanceLock {
    fn acquire(lock_path: &Path, mode: DaemonStartMode) -> Result<Self, String> {
        Self::acquire_with_terminator(lock_path, mode, terminate_verified_daemon_pid)
    }

    fn acquire_with_terminator<F>(
        lock_path: &Path,
        mode: DaemonStartMode,
        terminate: F,
    ) -> Result<Self, String>
    where
        F: FnOnce(u32) -> Result<(), String>,
    {
        if let Some(parent) = lock_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("create lock dir {}: {e}", parent.display()))?;
        }
        let mut file = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(lock_path)
            .map_err(|e| format!("open {}: {e}", lock_path.display()))?;
        match file.try_lock() {
            Ok(()) => {
                write_lock_pid(&mut file, std::process::id())?;
                Ok(Self { file })
            }
            Err(fs::TryLockError::Error(e)) => {
                Err(format!("lock {}: {e}", lock_path.display()))
            }
            Err(fs::TryLockError::WouldBlock) => {
                let holder = read_holder_pid(lock_path);
                match mode {
                    DaemonStartMode::Exclusive => match holder {
                        Some(pid) => Err(format!(
                            "pulk-cmd daemon is already running (pid {pid}); pass --replace to restart it"
                        )),
                        None => Err(
                            "pulk-cmd daemon is already running; pass --replace to restart it"
                                .to_owned(),
                        ),
                    },
                    DaemonStartMode::Replace => {
                        let pid = holder.ok_or_else(|| {
                            "pulk-cmd daemon is already running (lock held, pid unknown)"
                                .to_owned()
                        })?;
                        terminate(pid)?;
                        let deadline = Instant::now() + std::time::Duration::from_secs(3);
                        loop {
                            match file.try_lock() {
                                Ok(()) => {
                                    write_lock_pid(&mut file, std::process::id())?;
                                    return Ok(Self { file });
                                }
                                Err(fs::TryLockError::WouldBlock) => {
                                    if Instant::now() >= deadline {
                                        return Err(format!(
                                            "timed out waiting for previous pulk-cmd daemon (pid {pid}) to exit"
                                        ));
                                    }
                                    thread::sleep(std::time::Duration::from_millis(20));
                                }
                                Err(fs::TryLockError::Error(e)) => {
                                    return Err(format!("lock {}: {e}", lock_path.display()));
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

fn clear_draft(path: &Path) {
    let _ = fs::remove_file(path);
}

fn prepend_history_file(path: &Path, text: &str) {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return;
    }
    let mut items = fs::read_to_string(path)
        .map(|raw| dict::parse_json_string_array(&raw, 10))
        .unwrap_or_default();
    items.insert(0, trimmed.to_owned());
    items.truncate(10);
    let est = items.iter().map(|s| s.len() + 6).sum::<usize>() + 4;
    let mut out = String::with_capacity(est);
    out.push_str("[\n");
    for (idx, item) in items.iter().enumerate() {
        if idx > 0 {
            out.push_str(",\n");
        }
        out.push_str("  ");
        dict::push_json_escaped(&mut out, item);
    }
    out.push_str("\n]\n");
    let _ = dict::write_file_atomic(path, out.as_bytes());
}

fn finalize_transcript(raw: &str, prosody: &ProsodyStats, lang: &str) -> String {
    let cfg = CmdConfig::load_cached();
    let applied = cfg.apply(raw);
    crate::post::polish_with_options(&applied, prosody, lang, cfg.grammar_fixes, cfg.auto_punctuation)
}

fn recover_draft_into_history(draft_path: &Path, history_path: &Path) {
    let Ok(raw) = fs::read_to_string(draft_path) else {
        return;
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        clear_draft(draft_path);
        return;
    }
    let text = finalize_transcript(trimmed, &ProsodyStats::default(), "en");
    if !text.is_empty() {
        prepend_history_file(history_path, &text);
        eprintln!("[pulk/cmd] recovered interrupted draft into Recent");
    }
    clear_draft(draft_path);
}

pub fn run_daemon(
    model_path: &Path,
    cli_hotkey: Option<&str>,
    no_paste: bool,
    cpu: bool,
    start_mode: DaemonStartMode,
) -> Result<(), String> {
    let cfg = CmdConfig::load_cached();
    let hotkey = cli_hotkey.or(cfg.hotkey.as_deref()).unwrap_or("fn");
    let keycode = macos::parse_hotkey(hotkey)
        .ok_or_else(|| format!("unsupported hotkey: {hotkey}"))?;
    let _instance_lock = DaemonInstanceLock::acquire(&daemon_lock_path(), start_mode)?;

    let vad_path = default_vad_path();
    let para_path = default_para_path();
    let lid_path = default_lid_path();
    let engine: Option<Arc<PulkCmdEngine>> = if model_path.exists() && vad_path.exists() {
        let loaded = PulkCmdEngine::load(model_path, &vad_path, &para_path, &lid_path, !cpu)?;
        loaded.warmup();
        eprintln!(
            "pulk-cmd daemon: TinyASR model loaded ({}, metal={}, tinypar={}, tinylid={})",
            model_path.display(),
            loaded.has_metal(),
            loaded.has_para(),
            loaded.has_lid()
        );
        Some(Arc::new(loaded))
    } else {
        eprintln!(
            "pulk-cmd daemon: model/VAD missing at {} — run `pulk-cmd setup`",
            model_path.display()
        );
        None
    };

    let turn_ctrl = Arc::new((Mutex::new(DaemonTurnControl::new(DictationState::Idle)), Condvar::new()));
    let turn_seq = Arc::new(AtomicU64::new(0));

    let ctrl_press = Arc::clone(&turn_ctrl);
    let seq_press = Arc::clone(&turn_seq);
    let engine_press = engine.clone();

    let ctrl_rel = Arc::clone(&turn_ctrl);

    let draft_path = draft_file_path();
    let history_path = history_file_path();
    recover_draft_into_history(&draft_path, &history_path);

    let edge = macos::parse_hud_edge(cfg.hud_edge.as_deref());
    macos::hud_init(edge, hotkey);
    let lid_stop = Arc::new(AtomicBool::new(false));
    let lid_handle = lid::spawn_lid_watcher(Arc::clone(&lid_stop));

    let restart_args: Vec<std::ffi::OsString> = std::env::args_os().skip(1).collect();
    let restart_for_update = Arc::new(AtomicBool::new(false));
    let update_stop = Arc::new(AtomicBool::new(false));
    let update_stop_bg = Arc::clone(&update_stop);
    let update_ctrl = Arc::clone(&turn_ctrl);
    let update_restart = Arc::clone(&restart_for_update);
    let update_handle = thread::spawn(move || {
        crate::macos::set_thread_qos_utility();
        const INITIAL_DELAY: std::time::Duration = std::time::Duration::from_secs(60);
        const CHECK_INTERVAL: std::time::Duration = std::time::Duration::from_secs(6 * 3600);
        let mut next_check = Instant::now() + INITIAL_DELAY;
        let (lock, cvar) = update_wake_pair();

        while !update_stop_bg.load(Ordering::Acquire) {
            let now = Instant::now();
            if now < next_check {
                let wait_for = next_check - now;
                let mut woken = lock.lock().unwrap_or_else(|e| e.into_inner());
                if !*woken && !update_stop_bg.load(Ordering::Acquire) {
                    let (guard, _) = cvar
                        .wait_timeout(woken, wait_for)
                        .unwrap_or_else(|e| e.into_inner());
                    woken = guard;
                }
                *woken = false;
            }
            if update_stop_bg.load(Ordering::Acquire) {
                break;
            }
            let mut should_reload = macos::take_reload_requested();
            if !should_reload && Instant::now() >= next_check {
                next_check = Instant::now() + CHECK_INTERVAL;
                if CmdConfig::load_cached().auto_update
                    && std::env::var_os("PULK_CMD_NO_AUTO_UPDATE").is_none()
                    && let Ok(UpdateOutcome::Updated {
                        new_revision,
                        digest,
                        ..
                    }) = crate::update::run_update_default(
                        UpdateAction::Apply,
                        UpdateTrigger::BackgroundDaemon,
                    )
                {
                    eprintln!(
                        "[pulk/cmd] auto-updated binary ({}, {}); restarting when idle",
                        new_revision.as_deref().unwrap_or("unknown"),
                        digest
                    );
                    should_reload = true;
                }
            }
            if should_reload {
                let (ctrl_lock, ctrl_cvar) = &*update_ctrl;
                let mut ctrl = ctrl_lock.lock().unwrap_or_else(|e| e.into_inner());
                while !update_stop_bg.load(Ordering::Acquire)
                    && (ctrl.dictation != DictationState::Idle || ctrl.pending_turn.is_some())
                {
                    let (guard, _) = ctrl_cvar
                        .wait_timeout(ctrl, std::time::Duration::from_millis(250))
                        .unwrap_or_else(|e| e.into_inner());
                    ctrl = guard;
                }
                if !update_stop_bg.load(Ordering::Acquire) {
                    update_restart.store(true, Ordering::Release);
                    macos::hotkey_stop();
                }
                break;
            }
        }
    });
    eprintln!("pulk-cmd daemon: listening for hotkey '{hotkey}' (no_paste={no_paste})");

    let start_listening_locked =
        |ctrl: &mut DaemonTurnControl,
         engine_opt: Option<Arc<PulkCmdEngine>>,
         draft_for_turn: PathBuf,
         turn_id_val: u64,
         turn_stop_flag: Arc<AtomicBool>| {
            ctrl.active_turn_id = turn_id_val;
            macos::hud_show();
            let (tx, rx) = mpsc::channel::<Vec<f32>>();
            let (tx_pool, rx_pool) = mpsc::channel::<Vec<f32>>();
            for _ in 0..4 {
                let _ = tx_pool.send(Vec::with_capacity(MIC_CHUNK_CAP));
            }
            crate::macos::begin_turn_activity();
            if let Some(eng) = engine_opt {
                let ah = thread::spawn(move || {
                    crate::macos::set_thread_qos_user_interactive();
                    let cfg_hw = CmdConfig::load_cached();
                    let hotwords = cfg_hw.hotwords();
                    eng.transcribe_stream_session(&hotwords, rx, tx_pool, Some(&draft_for_turn))
                });
                ctrl.asr_join = Some(ah);
            } else {
                drop(rx);
                ctrl.asr_join = None;
            }
            let mh = thread::spawn(move || {
                crate::macos::set_thread_qos_user_interactive();
                if turn_stop_flag.load(Ordering::Acquire) {
                    MicStream::cancel_turn(turn_id_val);
                    drop(tx);
                    return (ProsodyTracker::new().finish(), 0);
                }
                if let Ok(mic) = MicStream::start_turn(turn_id_val) {
                    let res = capture_mic_samples(
                        &rx_pool,
                        tx,
                        |buf| mic.read_samples(buf),
                        macos::hud_set_bands,
                    );
                    let _ = mic.stop();
                    return res;
                }
                (ProsodyTracker::new().finish(), 0)
            });
            ctrl.mic_join = Some(mh);
        };

    let draft_press = draft_path.clone();
    let draft_rel = draft_path.clone();
    let res = macos::run_hotkey_loop(
        keycode,
        move || {
            let turn_id = seq_press.fetch_add(1, Ordering::Relaxed) + 1;
            let turn_stop = Arc::new(AtomicBool::new(false));

            let mut ctrl = ctrl_press.0.lock().unwrap_or_else(|e| e.into_inner());
            if let Some((prev_id, prev_flag)) = ctrl.pending_turn.take() {
                prev_flag.store(true, Ordering::Release);
                if ctrl.active_turn_id != prev_id {
                    MicStream::cancel_turn(prev_id);
                }
            }
            ctrl.pending_turn = Some((turn_id, Arc::clone(&turn_stop)));

            if let Ok(next) = transition(ctrl.dictation, DictationEvent::HotkeyPressed) {
                ctrl.dictation = next;
                start_listening_locked(
                    &mut ctrl,
                    engine_press.clone(),
                    draft_press.clone(),
                    turn_id,
                    turn_stop,
                );
            } else {
                drop(ctrl);
                let ctrl_wait = Arc::clone(&ctrl_press);
                let engine_wait = engine_press.clone();
                let draft_wait = draft_press.clone();
                thread::spawn(move || {
                    if !wait_for_idle_and_start_listening(
                        &ctrl_wait,
                        turn_id,
                        &turn_stop,
                        std::time::Duration::from_millis(PRESS_WAIT_IDLE_TIMEOUT_MS),
                        |ctrl| {
                            start_listening_locked(
                                ctrl,
                                engine_wait,
                                draft_wait,
                                turn_id,
                                Arc::clone(&turn_stop),
                            );
                        },
                    ) {
                        MicStream::cancel_turn(turn_id);
                    }
                });
            }
        },
        move || {
            let mut ctrl = ctrl_rel.0.lock().unwrap_or_else(|e| e.into_inner());
            let released_turn = ctrl.pending_turn.take();
            if let Some((_, ref flag)) = released_turn {
                flag.store(true, Ordering::Release);
            }
            ctrl_rel.1.notify_all();

            if let Ok(next) = transition(ctrl.dictation, DictationEvent::HotkeyReleased) {
                ctrl.dictation = next;
                let turn_id = if ctrl.active_turn_id != 0 {
                    let tid = ctrl.active_turn_id;
                    ctrl.active_turn_id = 0;
                    tid
                } else {
                    released_turn.map_or(0, |(tid, _)| tid)
                };
                let mic_join = ctrl.mic_join.take();
                let asr_join = ctrl.asr_join.take();
                crate::macos::end_turn_activity();
                macos::hud_set_transcribing();
                drop(ctrl);

                if !no_paste {
                    // Overlap frontmost AX focus prep (including iTerm2 tab-switch AXTextArea refocus)
                    // with the 15 ms audio tail + ASR decode so paste_text pays zero AX BFS latency.
                    macos::prepare_paste_focus();
                }
                let ctrl_done = Arc::clone(&ctrl_rel);
                let draft_done = draft_rel.clone();

                thread::spawn(move || {
                    let t0 = Instant::now();
                    if mic_join.is_some() {
                        thread::sleep(std::time::Duration::from_millis(MIC_RELEASE_TAIL_MS));
                    }
                    if turn_id != 0 {
                        let _ = MicStream::stop_turn(turn_id);
                    } else {
                        MicStream::wake();
                    }
                    let (prosody, captured_samples) = mic_join
                        .and_then(|mh| mh.join().ok())
                        .unwrap_or_default();
                    let mut done_ev = DictationEvent::Cancelled;
                    if let Some(ah) = asr_join {
                        match ah.join() {
                            Ok(Ok((raw, lang))) => {
                                let text = finalize_transcript(&raw, &prosody, &lang);
                                if !text.is_empty() {
                                    let mut c_mid =
                                        ctrl_done.0.lock().unwrap_or_else(|e| e.into_inner());
                                    if let Ok(next) =
                                        transition(c_mid.dictation, DictationEvent::TranscriptReady)
                                    {
                                        c_mid.dictation = next;
                                    }
                                    drop(c_mid);
                                    macos::menu_add_history(&text);
                                    eprintln!(
                                        "[pulk/cmd] \"{}\" ({:.2}s audio, {}ms post-release)",
                                        text,
                                        captured_samples as f32 / 16_000.0,
                                        t0.elapsed().as_millis()
                                    );
                                    if no_paste {
                                        println!("{text}");
                                        done_ev = DictationEvent::Injected;
                                    } else if let Err(err) = macos::paste_text(&text) {
                                        eprintln!("[pulk/cmd] paste failed: {err}");
                                        done_ev = DictationEvent::Failed;
                                    } else {
                                        done_ev = DictationEvent::Injected;
                                    }
                                } else {
                                    eprintln!(
                                        "[pulk/cmd] empty transcript ({:.2}s audio, peak_rms={:.4}, {}ms post-release)",
                                        captured_samples as f32 / 16_000.0,
                                        prosody.peak_rms,
                                        t0.elapsed().as_millis()
                                    );
                                }
                            }
                            Ok(Err(err)) => {
                                eprintln!("[pulk/cmd] transcribe error: {err}");
                                done_ev = DictationEvent::Failed;
                            }
                            Err(_) => {
                                eprintln!("[pulk/cmd] transcribe worker panicked");
                                done_ev = DictationEvent::Failed;
                            }
                        }
                    }
                    macos::hud_hide();
                    clear_draft(&draft_done);
                    let mut c_end = ctrl_done.0.lock().unwrap_or_else(|e| e.into_inner());
                    c_end.dictation =
                        transition(c_end.dictation, done_ev).unwrap_or(DictationState::Idle);
                    drop(c_end);
                    ctrl_done.1.notify_all();
                });
            } else if let Some((tid, _)) = released_turn {
                drop(ctrl);
                MicStream::cancel_turn(tid);
            }
        },
    );

    let (mic_left, asr_left, pending_left, active_tid) = {
        let mut ctrl = turn_ctrl.0.lock().unwrap_or_else(|e| e.into_inner());
        let tid = ctrl.active_turn_id;
        ctrl.active_turn_id = 0;
        (
            ctrl.mic_join.take(),
            ctrl.asr_join.take(),
            ctrl.pending_turn.take(),
            tid,
        )
    };
    crate::macos::end_turn_activity();
    if mic_left.is_some() || asr_left.is_some() {
        if let Some((_, ref flag)) = pending_left {
            flag.store(true, Ordering::Release);
        }
        let stop_tid = if active_tid != 0 {
            active_tid
        } else {
            pending_left.map_or(0, |(tid, _)| tid)
        };
        if stop_tid != 0 {
            let _ = MicStream::stop_turn(stop_tid);
        } else {
            MicStream::wake();
        }
        let (prosody, _) = mic_left.and_then(|mh| mh.join().ok()).unwrap_or_default();
        if let Some(ah) = asr_left
            && let Ok(Ok((raw, lang))) = ah.join()
        {
            let text = finalize_transcript(&raw, &prosody, &lang);
            if !text.is_empty() {
                prepend_history_file(&history_path, &text);
                eprintln!("[pulk/cmd] flushed in-flight dictation on shutdown");
            }
        }
        clear_draft(&draft_path);
    } else {
        recover_draft_into_history(&draft_path, &history_path);
    }

    update_stop.store(true, Ordering::Release);
    pulk_cmd_wake_update_watcher();
    let _ = update_handle.join();
    lid_stop.store(true, Ordering::Release);
    crate::lid::notify_lid_watcher();
    let _ = lid_handle.join();
    drop(_instance_lock);
    if res.is_ok() && restart_for_update.load(Ordering::Acquire) {
        let exe = std::env::current_exe().map_err(|e| format!("resolve current_exe: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            let err = std::process::Command::new(&exe).args(&restart_args).exec();
            return Err(format!("re-exec after update failed: {err}"));
        }
        #[cfg(windows)]
        {
            std::process::Command::new(&exe)
                .args(&restart_args)
                .spawn()
                .map_err(|e| format!("respawn after update failed: {e}"))?;
            return Ok(());
        }
    }
    res
}

const MIC_CHUNK_CAP: usize = 1024;
const MIC_RELEASE_TAIL_MS: u64 = 15;
const PRESS_WAIT_IDLE_TIMEOUT_MS: u64 = 600;

fn wait_for_idle_and_start_listening<F>(
    ctrl_pair: &(Mutex<DaemonTurnControl>, Condvar),
    turn_id: u64,
    turn_stop: &AtomicBool,
    timeout: std::time::Duration,
    on_entered: F,
) -> bool
where
    F: FnOnce(&mut DaemonTurnControl),
{
    let (lock, cvar) = ctrl_pair;
    let deadline = Instant::now() + timeout;
    let mut ctrl = lock.lock().unwrap_or_else(|e| e.into_inner());
    loop {
        let still_current = ctrl
            .pending_turn
            .as_ref()
            .is_some_and(|(id, _)| *id == turn_id);
        if turn_stop.load(Ordering::Acquire) || !still_current {
            return false;
        }
        if let Ok(next) = transition(ctrl.dictation, DictationEvent::HotkeyPressed) {
            ctrl.dictation = next;
            // Execute `on_entered` (which spawns `mh`/`ah` and calls `hud_show()`) BEFORE unlocking
            // `ctrl` so `HotkeyReleased` can never observe `Listening` with empty `mic_join`/`asr_join`.
            on_entered(&mut ctrl);
            return true;
        }
        let now = Instant::now();
        if now >= deadline {
            return false;
        }
        let wait_slice = (deadline - now).min(std::time::Duration::from_millis(15));
        let (guard, _) = cvar
            .wait_timeout(ctrl, wait_slice)
            .unwrap_or_else(|e| e.into_inner());
        ctrl = guard;
    }
}

fn capture_mic_samples<F, B>(
    rx_pool: &mpsc::Receiver<Vec<f32>>,
    tx: mpsc::Sender<Vec<f32>>,
    mut read_next: F,
    mut on_bands: B,
) -> (crate::post::ProsodyStats, usize)
where
    F: FnMut(&mut [f32]) -> Result<Option<usize>, crate::metal::MetalError>,
    B: FnMut(f32, &[f32; 7]),
{
    let mut tracker = ProsodyTracker::new();
    let mut total_samples = 0usize;
    let mut slot = rx_pool
        .try_recv()
        .unwrap_or_else(|_| Vec::with_capacity(MIC_CHUNK_CAP));
    loop {
        slot.resize(MIC_CHUNK_CAP, 0.0);
        match read_next(&mut slot) {
            Ok(Some(n)) if n > 0 => {
                slot.truncate(n);
                total_samples += n;
                let rms = tracker.push(&slot);
                let bands = compute_voice_bands_with_rms(&slot, rms);
                on_bands(rms, &bands);
                if tx.send(slot).is_err() {
                    break;
                }
                slot = rx_pool
                    .try_recv()
                    .unwrap_or_else(|_| Vec::with_capacity(MIC_CHUNK_CAP));
            }
            Ok(Some(_)) => {}
            Ok(None) | Err(_) => break,
        }
    }
    drop(tx);
    (tracker.finish(), total_samples)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_rms_for_silence_and_signal() {
        assert_eq!(crate::post::slice_rms(&[]), 0.0);
        assert_eq!(crate::post::slice_rms(&[0.0, 0.0, 0.0]), 0.0);
        let rms = crate::post::slice_rms(&[0.5, -0.5, 0.5, -0.5]);
        assert!((rms - 0.5).abs() < 1e-6);
    }

    #[test]
    fn prepend_history_escapes_and_caps_at_ten() {
        let dir = std::env::temp_dir().join(format!("pulk_hist_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let hist = dir.join("history.json");

        for i in 0..12 {
            prepend_history_file(&hist, &format!("item \"{i}\""));
        }
        let raw = fs::read_to_string(&hist).unwrap();
        let parsed = dict::parse_json_string_array(&raw, 10);
        assert_eq!(parsed.len(), 10);
        assert_eq!(parsed[0], "item \"11\"");
        assert_eq!(parsed[9], "item \"2\"");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn recover_draft_moves_text_to_history_and_clears_draft() {
        let dir = std::env::temp_dir().join(format!("pulk_draft_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let draft = dir.join("draft.txt");
        let hist = dir.join("history.json");

        fs::write(&draft, "hello world").unwrap();
        recover_draft_into_history(&draft, &hist);
        assert!(!draft.exists());
        let parsed = dict::parse_json_string_array(&fs::read_to_string(&hist).unwrap(), 10);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0], "hello world");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn capture_mic_samples_drains_all_tail_chunks_until_eof() {
        let (tx, rx) = mpsc::channel::<Vec<f32>>();
        let (_tx_pool, rx_pool) = mpsc::channel::<Vec<f32>>();
        let mut chunks = vec![
            Ok(Some(vec![0.1f32, 0.2, 0.3])),
            Ok(Some(vec![0.4f32, 0.5])),
            Ok(None),
        ]
        .into_iter();
        let mut band_calls = 0usize;
        let (_, total_samples) = capture_mic_samples(
            &rx_pool,
            tx,
            |buf| match chunks.next() {
                Some(Ok(Some(src))) => {
                    buf[..src.len()].copy_from_slice(&src);
                    Ok(Some(src.len()))
                }
                Some(Ok(None)) | None => Ok(None),
                Some(Err(e)) => Err(e),
            },
            |_rms, _bands| band_calls += 1,
        );
        let drained: Vec<Vec<f32>> = rx.iter().collect();
        assert_eq!(drained, vec![vec![0.1f32, 0.2, 0.3], vec![0.4f32, 0.5]]);
        assert_eq!(total_samples, 5);
        assert_eq!(band_calls, 2);
        const { assert!(MIC_RELEASE_TAIL_MS >= 15) };
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn quick_tap_cancel_turn_prevents_late_mic_open_without_poisoning_other_turns() {
        let turn_id = 0x7fff_0001u64;
        MicStream::cancel_turn(turn_id);
        let mic = MicStream::start_turn(turn_id)
            .expect("cancelled turn short-circuits without hardware open");
        let mut buf = [0.0f32; 64];
        assert_eq!(
            mic.read_samples(&mut buf).expect("read after cancel"),
            None,
            "cancelled turn must immediately return EOF without blocking or opening AudioQueue"
        );
        assert_eq!(mic.device_name(), "");

        // Verify cancelling a high turn_id (0x7fff_0001) does NOT poison unrelated smaller turn_ids
        // when those smaller turn_ids are subsequently cancelled/checked via the ring buffer.
        let small_id = 42u64;
        MicStream::cancel_turn(small_id);
        let mic_small = MicStream::start_turn(small_id).expect("small turn cancel");
        assert_eq!(mic_small.read_samples(&mut buf).unwrap(), None);
    }

    #[test]
    fn capture_mic_samples_stops_cleanly_on_empty_eof() {
        let (tx, rx) = mpsc::channel::<Vec<f32>>();
        let (_tx_pool, rx_pool) = mpsc::channel::<Vec<f32>>();
        let (summary, total_samples) = capture_mic_samples(
            &rx_pool,
            tx,
            |_buf| Ok(None),
            |_rms, _bands| panic!("unexpected bands callback"),
        );
        assert_eq!(rx.iter().count(), 0);
        assert_eq!(total_samples, 0);
        assert!(!summary.rising_pitch);
        assert!(!summary.emphatic_energy);
    }

    #[test]
    fn wait_for_idle_queues_back_to_back_press_atomically_and_aborts_if_released_early() {
        // Case 1: Back-to-back press while previous turn is Transcribing waits for Idle and enters Listening
        // with `active_turn_id` and `mic_join` populated BEFORE any release thread can acquire the lock!
        let pair = Arc::new((
            Mutex::new(DaemonTurnControl::new(DictationState::Transcribing)),
            Condvar::new(),
        ));
        let stop = Arc::new(AtomicBool::new(false));
        pair.0.lock().unwrap().pending_turn = Some((7, Arc::clone(&stop)));
        let pair_bg = Arc::clone(&pair);
        let stop_bg = Arc::clone(&stop);
        let h = thread::spawn(move || {
            wait_for_idle_and_start_listening(
                &pair_bg,
                7,
                &stop_bg,
                std::time::Duration::from_millis(300),
                |ctrl| {
                    ctrl.active_turn_id = 7;
                    ctrl.mic_join = Some(thread::spawn(|| (ProsodyStats::default(), 160)));
                },
            )
        });
        thread::sleep(std::time::Duration::from_millis(25));
        pair.0.lock().unwrap().dictation = DictationState::Idle;
        pair.1.notify_all();
        assert!(h.join().unwrap());
        {
            let mut ctrl = pair.0.lock().unwrap();
            assert_eq!(ctrl.dictation, DictationState::Listening);
            assert_eq!(ctrl.active_turn_id, 7);
            assert_eq!(ctrl.mic_join.take().unwrap().join().unwrap().1, 160);
        }

        // Case 2: Releasing early while still Injecting aborts cleanly without mutating state or calling callback.
        let pair2 = Arc::new((
            Mutex::new(DaemonTurnControl::new(DictationState::Injecting)),
            Condvar::new(),
        ));
        let stop2 = Arc::new(AtomicBool::new(false));
        pair2.0.lock().unwrap().pending_turn = Some((8, Arc::clone(&stop2)));
        let pair2_bg = Arc::clone(&pair2);
        let stop2_bg = Arc::clone(&stop2);
        let h2 = thread::spawn(move || {
            wait_for_idle_and_start_listening(
                &pair2_bg,
                8,
                &stop2_bg,
                std::time::Duration::from_millis(300),
                |_ctrl| panic!("must not enter listening after early release"),
            )
        });
        thread::sleep(std::time::Duration::from_millis(10));
        pair2.0.lock().unwrap().pending_turn = None;
        stop2.store(true, Ordering::Release);
        pair2.1.notify_all();
        assert!(!h2.join().unwrap());
        assert_eq!(pair2.0.lock().unwrap().dictation, DictationState::Injecting);
    }

    #[test]
    fn daemon_lock_enforces_single_instance_and_preserves_holder_pid() {
        let dir = std::env::temp_dir().join(format!("pulk_lock_excl_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let lock_path = dir.join("daemon.lock");

        // Stale PID bytes in an unlocked file must not block acquisition.
        fs::write(&lock_path, "999999\n").unwrap();

        let lock1 = DaemonInstanceLock::acquire(&lock_path, DaemonStartMode::Exclusive)
            .expect("first acquire succeeds");
        let expected = format!("{}\n", std::process::id());
        assert_eq!(fs::read_to_string(&lock_path).unwrap(), expected);

        let err = match DaemonInstanceLock::acquire(&lock_path, DaemonStartMode::Exclusive) {
            Ok(_) => panic!("second acquire must fail while first holds lock"),
            Err(e) => e,
        };
        assert!(err.contains("already running"), "unexpected err: {err}");
        assert_eq!(fs::read_to_string(&lock_path).unwrap(), expected);

        drop(lock1);
        assert_eq!(fs::read_to_string(&lock_path).unwrap(), "");

        let lock3 = DaemonInstanceLock::acquire(&lock_path, DaemonStartMode::Exclusive)
            .expect("acquire succeeds after drop");
        drop(lock3);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn daemon_lock_replace_waits_for_holder_release_and_guards_pid() {
        let dir = std::env::temp_dir().join(format!("pulk_lock_repl_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let lock_path = dir.join("daemon.lock");

        let mut lock_file = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&lock_path)
            .unwrap();
        lock_file.try_lock().unwrap();
        write_lock_pid(&mut lock_file, 424_242).unwrap();

        let (release_tx, release_rx) = mpsc::channel::<()>();
        let holder = thread::spawn(move || {
            let _ = release_rx.recv();
            thread::sleep(std::time::Duration::from_millis(30));
            drop(lock_file);
        });

        let lock2 = DaemonInstanceLock::acquire_with_terminator(
            &lock_path,
            DaemonStartMode::Replace,
            |pid| {
                assert_eq!(pid, 424_242);
                release_tx.send(()).unwrap();
                Ok(())
            },
        )
        .expect("replace acquire succeeds after holder releases");
        assert_eq!(
            fs::read_to_string(&lock_path).unwrap(),
            format!("{}\n", std::process::id())
        );
        holder.join().unwrap();
        drop(lock2);

        assert!(terminate_verified_daemon_pid(1).is_err());
        assert!(terminate_verified_daemon_pid(std::process::id()).is_err());
        let _ = fs::remove_dir_all(&dir);
    }
}
