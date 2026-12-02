//! Minimal CLI parser for `pulk-cmd`.

use std::path::PathBuf;

#[derive(Debug, PartialEq, Eq)]
pub enum DictAction {
    Wizard,
    List,
    Seed,
    Add { heard: String, meant: String },
    Remove { heard: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DaemonStartMode {
    Exclusive,
    Replace,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpdateAction {
    Apply,
    CheckOnly,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Command {
    Transcribe {
        wav: PathBuf,
        model: PathBuf,
        cpu: bool,
        json: bool,
    },
    Daemon {
        model: PathBuf,
        hotkey: Option<String>,
        no_paste: bool,
        cpu: bool,
        start_mode: DaemonStartMode,
    },
    Update {
        action: UpdateAction,
        json: bool,
    },
    Doctor {
        json: bool,
    },
    Setup,
    Dict(DictAction),
    Help,
    Version,
}

pub fn default_model_path() -> PathBuf {
    crate::models::models_dir().join(crate::models::DEFAULT_MODEL_FILE)
}

pub fn default_vad_path() -> PathBuf {
    crate::models::models_dir().join(crate::models::VAD_FILE)
}

pub fn default_para_path() -> PathBuf {
    crate::models::models_dir().join(crate::models::PARA_FILE)
}

pub fn default_lid_path() -> PathBuf {
    crate::models::models_dir().join(crate::models::LID_FILE)
}

pub fn parse_args(args: &[String]) -> Result<Command, String> {
    if args.is_empty() || args.iter().any(|a| a == "-h" || a == "--help") {
        return Ok(Command::Help);
    }
    if args.iter().any(|a| a == "-V" || a == "--version") {
        return Ok(Command::Version);
    }

    let sub = args[0].as_str();
    let rest = &args[1..];
    if sub == "dict" {
        return parse_dict_args(rest);
    }
    let mut model = default_model_path();
    let mut hotkey: Option<String> = None;
    let mut cpu = false;
    let mut json = false;
    let mut no_paste = false;
    let mut replace = false;
    let mut pos: Option<PathBuf> = None;

    let mut i = 0;
    while i < rest.len() {
        match rest[i].as_str() {
            "--model" => {
                i += 1;
                model = PathBuf::from(rest.get(i).ok_or("--model requires a path")?);
            }
            "--hotkey" => {
                i += 1;
                hotkey = Some(rest.get(i).ok_or("--hotkey requires a key")?.clone());
            }
            "--cpu" => cpu = true,
            "--json" => json = true,
            "--no-paste" => no_paste = true,
            "--replace" => replace = true,
            other if other.starts_with('-') => return Err(format!("unknown flag: {other}")),
            other => {
                if pos.is_some() {
                    return Err(format!("unexpected positional argument: {other}"));
                }
                pos = Some(PathBuf::from(other));
            }
        }
        i += 1;
    }

    if replace && sub != "daemon" {
        return Err("--replace is only valid for daemon".to_owned());
    }

    match sub {
        "transcribe" => {
            let wav = pos.ok_or("transcribe requires <file.wav>")?;
            Ok(Command::Transcribe {
                wav,
                model,
                cpu,
                json,
            })
        }
        "daemon" => Ok(Command::Daemon {
            model,
            hotkey,
            no_paste,
            cpu,
            start_mode: if replace {
                DaemonStartMode::Replace
            } else {
                DaemonStartMode::Exclusive
            },
        }),
        "doctor" => Ok(Command::Doctor { json }),
        "setup" => Ok(Command::Setup),
        "update" => match pos.as_deref().and_then(|p| p.to_str()) {
            None => Ok(Command::Update {
                action: UpdateAction::Apply,
                json,
            }),
            Some("check") => Ok(Command::Update {
                action: UpdateAction::CheckOnly,
                json,
            }),
            Some(_) => Err("usage: pulk-cmd update [check] [--json]".to_owned()),
        },
        other => Err(format!("unknown command: {other}")),
    }
}

fn parse_dict_args(rest: &[String]) -> Result<Command, String> {
    if rest.is_empty() {
        return Ok(Command::Dict(DictAction::Wizard));
    }
    match rest[0].as_str() {
        "list" if rest.len() == 1 => Ok(Command::Dict(DictAction::List)),
        "seed" if rest.len() == 1 => Ok(Command::Dict(DictAction::Seed)),
        "add" if rest.len() == 3 => Ok(Command::Dict(DictAction::Add {
            heard: rest[1].clone(),
            meant: rest[2].clone(),
        })),
        "remove" if rest.len() == 2 => Ok(Command::Dict(DictAction::Remove {
            heard: rest[1].clone(),
        })),
        _ => Err("usage: pulk-cmd dict [list | seed | add <heard> <meant> | remove <heard>]".to_owned()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_subcommands() {
        let args: Vec<String> = ["transcribe", "a.wav", "--cpu", "--json"]
            .into_iter()
            .map(str::to_owned)
            .collect();
        assert_eq!(
            parse_args(&args).unwrap(),
            Command::Transcribe {
                wav: PathBuf::from("a.wav"),
                model: default_model_path(),
                cpu: true,
                json: true,
            }
        );

        let args: Vec<String> = ["daemon", "--hotkey", "fn", "--no-paste"]
            .into_iter()
            .map(str::to_owned)
            .collect();
        assert_eq!(
            parse_args(&args).unwrap(),
            Command::Daemon {
                model: default_model_path(),
                hotkey: Some("fn".to_owned()),
                no_paste: true,
                cpu: false,
                start_mode: DaemonStartMode::Exclusive,
            }
        );

        let args_replace: Vec<String> = ["daemon", "--replace"]
            .into_iter()
            .map(str::to_owned)
            .collect();
        assert_eq!(
            parse_args(&args_replace).unwrap(),
            Command::Daemon {
                model: default_model_path(),
                hotkey: None,
                no_paste: false,
                cpu: false,
                start_mode: DaemonStartMode::Replace,
            }
        );
        assert!(parse_args(&["transcribe".to_owned(), "a.wav".to_owned(), "--replace".to_owned()]).is_err());

        let dict_add: Vec<String> = ["dict", "add", "Polk, Pulc", "pulk"]
            .into_iter()
            .map(str::to_owned)
            .collect();
        assert_eq!(
            parse_args(&dict_add).unwrap(),
            Command::Dict(DictAction::Add {
                heard: "Polk, Pulc".to_owned(),
                meant: "pulk".to_owned(),
            })
        );
        assert_eq!(
            parse_args(&["dict".to_owned()]).unwrap(),
            Command::Dict(DictAction::Wizard)
        );
        assert_eq!(
            parse_args(&["dict".to_owned(), "list".to_owned()]).unwrap(),
            Command::Dict(DictAction::List)
        );
        assert_eq!(
            parse_args(&["dict".to_owned(), "remove".to_owned(), "Polk".to_owned()]).unwrap(),
            Command::Dict(DictAction::Remove {
                heard: "Polk".to_owned()
            })
        );
        assert!(parse_args(&["unknown".to_owned()]).is_err());
        assert!(parse_args(&["transcribe".to_owned()]).is_err());
        assert!(parse_args(&["--bad-flag".to_owned()]).is_err());
        assert_eq!(parse_args(&["--help".to_owned()]).unwrap(), Command::Help);
        assert_eq!(parse_args(&["-V".to_owned()]).unwrap(), Command::Version);
        assert_eq!(parse_args(&["setup".to_owned()]).unwrap(), Command::Setup);
        assert_eq!(
            parse_args(&["doctor".to_owned(), "--json".to_owned()]).unwrap(),
            Command::Doctor { json: true }
        );
        assert_eq!(
            parse_args(&[
                "transcribe".to_owned(),
                "a.wav".to_owned(),
                "--model".to_owned(),
                "/tmp/m.tzf".to_owned()
            ])
            .unwrap(),
            Command::Transcribe {
                wav: PathBuf::from("a.wav"),
                model: PathBuf::from("/tmp/m.tzf"),
                cpu: false,
                json: false,
            }
        );
        assert!(parse_args(&["daemon".to_owned(), "--model".to_owned()]).is_err());
        assert!(parse_args(&["daemon".to_owned(), "--hotkey".to_owned()]).is_err());
        assert!(parse_args(&["transcribe".to_owned(), "a.wav".to_owned(), "b.wav".to_owned()]).is_err());
        assert!(parse_args(&["dict".to_owned(), "bogus".to_owned()]).is_err());
        assert_eq!(
            parse_args(&["update".to_owned()]).unwrap(),
            Command::Update {
                action: UpdateAction::Apply,
                json: false,
            }
        );
        assert_eq!(
            parse_args(&["update".to_owned(), "check".to_owned(), "--json".to_owned()]).unwrap(),
            Command::Update {
                action: UpdateAction::CheckOnly,
                json: true,
            }
        );
        assert!(parse_args(&["update".to_owned(), "bogus".to_owned()]).is_err());
    }
}
