mod cli;
mod daemon;
mod dict;
mod engine;
mod lid;
mod locale;
mod macos;
mod metal;
mod metal_encoder;
mod models;
mod post;
mod sha256;
mod state;
mod symbols;
mod update;
mod wav;

use cli::{Command, DictAction, UpdateAction, parse_args};
use dict::CmdConfig;
use std::process::ExitCode;

struct DoctorReport {
    ok: bool,
    metal_device: Option<String>,
    metal_shaders_compiled: bool,
    accessibility_trusted: bool,
    default_model_path: String,
    default_model_present: bool,
    error: Option<String>,
}

fn json_str_or_null(val: Option<&str>) -> String {
    match val {
        Some(s) => {
            let mut out = String::with_capacity(s.len() + 2);
            dict::push_json_escaped(&mut out, s);
            out
        }
        None => "null".to_owned(),
    }
}

fn run_doctor(json: bool) -> ExitCode {
    let model_path = cli::default_model_path();
    let mut report = DoctorReport {
        ok: false,
        metal_device: None,
        metal_shaders_compiled: false,
        accessibility_trusted: macos::accessibility_trusted(false),
        default_model_path: model_path.display().to_string(),
        default_model_present: model_path.exists(),
        error: None,
    };

    match metal::MetalDevice::open() {
        Ok(dev) => {
            report.metal_device = Some(dev.name());
            match dev.open_default_kernels() {
                Ok(_lib) => {
                    report.metal_shaders_compiled = true;
                    report.ok = true;
                }
                Err(e) => report.error = Some(e.to_string()),
            }
        }
        Err(e) => report.error = Some(e.to_string()),
    }

    if json {
        println!(
            "{{\n  \"ok\": {},\n  \"metal_device\": {},\n  \"metal_shaders_compiled\": {},\n  \"accessibility_trusted\": {},\n  \"default_model_path\": {},\n  \"default_model_present\": {},\n  \"error\": {}\n}}",
            report.ok,
            json_str_or_null(report.metal_device.as_deref()),
            report.metal_shaders_compiled,
            report.accessibility_trusted,
            json_str_or_null(Some(&report.default_model_path)),
            report.default_model_present,
            json_str_or_null(report.error.as_deref()),
        );
    } else if report.ok {
        println!(
            "pulk-cmd doctor: Metal GPU={:?}, shaders=ok, accessibility={}, model_present={}",
            report.metal_device.as_deref().unwrap_or("none"),
            report.accessibility_trusted,
            report.default_model_present
        );
    } else {
        eprintln!(
            "pulk-cmd doctor failed: {}",
            report.error.as_deref().unwrap_or("unknown error")
        );
    }

    if report.ok {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

fn run_dict(action: DictAction) -> ExitCode {
    let res: Result<(), String> = match action {
        DictAction::Wizard => dict::run_dict_wizard(),
        DictAction::List => {
            let cfg = CmdConfig::load_cached();
            if cfg.replacements.is_empty() {
                println!("No custom words yet.");
            } else {
                for (k, v) in &cfg.replacements {
                    println!("{k} -> {v}");
                }
            }
            Ok(())
        }
        DictAction::Seed => {
            let mut cfg = CmdConfig::load_default();
            let added = cfg.seed_defaults();
            if added > 0 {
                cfg.save_default().map(|path| {
                    println!("Seeded {added} mapping(s) in {}", path.display());
                })
            } else {
                println!("Dictionary already has all default mappings.");
                Ok(())
            }
        }
        DictAction::Add { heard, meant } => {
            let mut cfg = CmdConfig::load_default();
            let added = cfg.add_replacements(&heard, &meant);
            if added == 0 {
                Err("both <heard> and <meant> must be non-empty".to_owned())
            } else {
                cfg.save_default().map(|path| {
                    println!("Saved {added} mapping(s) to {}", path.display());
                })
            }
        }
        DictAction::Remove { heard } => {
            let mut cfg = CmdConfig::load_default();
            if cfg.remove_replacement(&heard) {
                cfg.save_default().map(|path| {
                    println!("Removed '{heard}' from {}", path.display());
                })
            } else {
                println!("No mapping found for '{heard}'");
                Ok(())
            }
        }
    };
    match res {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("pulk-cmd dict error: {e}");
            ExitCode::FAILURE
        }
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match parse_args(&args) {
        Ok(Command::Help) => {
            println!(
                "Usage: pulk-cmd <transcribe|daemon|setup|dict|doctor|update> [options]\n\nCommands:\n  transcribe <file.wav>  Transcribe a 16 kHz mono WAV file\n  daemon [--replace]     Warm Metal GPU dictation daemon (single instance)\n  setup                  Download & SHA-256 verify TinyASR models\n  dict [list|add|remove|seed] Custom vocabulary & spelling wizard\n  doctor [--json]        Check Metal GPU, shaders, and Accessibility\n  update [check]         Update pulk-cmd from GHCR (or check for updates)"
            );
            ExitCode::SUCCESS
        }
        Ok(Command::Version) => {
            println!("pulk-cmd {}", env!("CARGO_PKG_VERSION"));
            ExitCode::SUCCESS
        }
        Ok(Command::Doctor { json }) => run_doctor(json),
        Ok(Command::Setup) => match models::setup_core_models() {
            Ok(()) => {
                let mut cfg = CmdConfig::load_default();
                let added = cfg.seed_defaults();
                if added > 0 {
                    let _ = cfg.save_default();
                }
                ExitCode::SUCCESS
            }
            Err(e) => {
                eprintln!("pulk-cmd setup error: {e}");
                ExitCode::FAILURE
            }
        },
        Ok(Command::Update { action, json }) => {
            match update::run_update_default(action, update::UpdateTrigger::ManualCli) {
                Ok(outcome) => {
                    match outcome {
                        update::UpdateOutcome::UpToDate { digest, revision } => {
                            if json {
                                println!(
                                    "{{\"ok\":true,\"status\":\"up_to_date\",\"digest\":{},\"revision\":{},\"daemon_reloaded\":false}}",
                                    json_str_or_null(Some(&digest)),
                                    json_str_or_null(revision.as_deref()),
                                );
                            } else {
                                println!(
                                    "pulk-cmd is up to date ({}, {digest})",
                                    revision.as_deref().unwrap_or("unknown")
                                );
                            }
                        }
                        update::UpdateOutcome::Available { digest, revision } => {
                            if json {
                                println!(
                                    "{{\"ok\":true,\"status\":\"available\",\"digest\":{},\"revision\":{},\"daemon_reloaded\":false}}",
                                    json_str_or_null(Some(&digest)),
                                    json_str_or_null(revision.as_deref()),
                                );
                            } else {
                                println!(
                                    "pulk-cmd update available ({}, {digest}); run `pulk-cmd update`",
                                    revision.as_deref().unwrap_or("unknown")
                                );
                            }
                        }
                        update::UpdateOutcome::Updated {
                            digest,
                            previous_revision: _,
                            new_revision,
                            exe_path,
                        } => {
                            let reloaded = if action == UpdateAction::Apply {
                                daemon::notify_running_daemon_reload()
                            } else {
                                false
                            };
                            if json {
                                println!(
                                    "{{\"ok\":true,\"status\":\"updated\",\"digest\":{},\"revision\":{},\"exe_path\":{},\"daemon_reloaded\":{reloaded}}}",
                                    json_str_or_null(Some(&digest)),
                                    json_str_or_null(new_revision.as_deref()),
                                    json_str_or_null(Some(&exe_path.display().to_string())),
                                );
                            } else {
                                println!(
                                    "pulk-cmd updated {} ({}, {digest}){}",
                                    exe_path.display(),
                                    new_revision.as_deref().unwrap_or("unknown"),
                                    if reloaded {
                                        "; signaled running daemon to reload"
                                    } else {
                                        ""
                                    }
                                );
                            }
                        }
                        update::UpdateOutcome::SkippedDevBuild { exe_path } => {
                            if json {
                                println!(
                                    "{{\"ok\":true,\"status\":\"skipped_dev_build\",\"exe_path\":{},\"daemon_reloaded\":false}}",
                                    json_str_or_null(Some(&exe_path.display().to_string())),
                                );
                            } else {
                                println!("skipped dev build at {}", exe_path.display());
                            }
                        }
                    }
                    ExitCode::SUCCESS
                }
                Err(e) => {
                    if json {
                        println!(
                            "{{\"ok\":false,\"error\":{}}}",
                            json_str_or_null(Some(&e))
                        );
                    } else {
                        eprintln!("pulk-cmd update error: {e}");
                    }
                    ExitCode::FAILURE
                }
            }
        }
        Ok(Command::Dict(action)) => run_dict(action),
        Ok(Command::Daemon {
            model,
            hotkey,
            no_paste,
            cpu,
            start_mode,
        }) => match daemon::run_daemon(&model, hotkey.as_deref(), no_paste, cpu, start_mode) {
            Ok(()) => ExitCode::SUCCESS,
            Err(e) => {
                eprintln!("pulk-cmd daemon error: {e}");
                ExitCode::FAILURE
            }
        },
        Ok(Command::Transcribe {
            wav,
            model,
            cpu,
            json,
        }) => {
            let vad = cli::default_vad_path();
            let para = cli::default_para_path();
            let cfg = CmdConfig::load_cached();
            let hotwords = cfg.hotwords();
            let samples = match wav::read_wav_16khz_mono(&wav) {
                Ok(s) => s,
                Err(e) => {
                    eprintln!("pulk-cmd transcribe error: {e}");
                    return ExitCode::FAILURE;
                }
            };
            match engine::PulkCmdEngine::load_for_transcribe(&model, &vad, &para, !cpu) {
                Ok(eng) => match eng.transcribe_samples(&samples, &hotwords) {
                    Ok(raw) => {
                        let text = cfg.apply(&raw);
                        if json {
                            println!(
                                "{{\"ok\":true,\"text\":{}}}",
                                json_str_or_null(Some(&text))
                            );
                        } else {
                            println!("{text}");
                        }
                        ExitCode::SUCCESS
                    }
                    Err(e) => {
                        eprintln!("pulk-cmd transcribe error: {e}");
                        ExitCode::FAILURE
                    }
                },
                Err(e) => {
                    eprintln!("pulk-cmd transcribe error: {e}");
                    ExitCode::FAILURE
                }
            }
        }
        Err(msg) => {
            eprintln!("error: {msg}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_json_str_or_null() {
        assert_eq!(json_str_or_null(None), "null");
        assert_eq!(json_str_or_null(Some("hello")), "\"hello\"");
        assert_eq!(
            json_str_or_null(Some("a\"b\\c")),
            "\"a\\\"b\\\\c\""
        );
    }
}
