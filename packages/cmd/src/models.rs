//! Pinned HuggingFace `TelegramMessenger/TinyASR` model manifest and SHA-256 downloader.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

pub const HF_COMMIT: &str = "0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239";

#[derive(Debug, Clone, Copy)]
pub struct ModelAsset {
    pub filename: &'static str,
    pub gz_name: &'static str,
    pub gz_sha256: &'static str,
    pub langs: &'static [&'static str],
}

pub const DEFAULT_MODEL_FILE: &str = "en-es-it-pt.tzf";
pub const VAD_FILE: &str = "silero_vad.onnx";
pub const PARA_FILE: &str = "tinypar.tpar";
pub const LID_FILE: &str = "tinylid.bin";

const ASSET_EN_ES_IT_PT: ModelAsset = ModelAsset {
    filename: DEFAULT_MODEL_FILE,
    gz_name: "en-es-it-pt.tzf.gz",
    gz_sha256: "7f2dcfcf16abd076769291aff538afa48ae08697c1ec69b90c7b9896f28b2e20",
    langs: &["en", "es", "it", "pt"],
};

const ASSET_FR_DE: ModelAsset = ModelAsset {
    filename: "fr-de.tzf",
    gz_name: "fr-de.tzf.gz",
    gz_sha256: "bad824503ae2250abab9004e36e863746e540209e01200a2294314e185a6b226",
    langs: &["fr", "de"],
};

const ASSET_ZH: ModelAsset = ModelAsset {
    filename: "zh.tzf",
    gz_name: "zh.tzf.gz",
    gz_sha256: "533cd1ccf30fc6f4e0308dfa81f80f0323bacc51a927c1850a24e7a8e176bb59",
    langs: &["zh"],
};

pub const CORE_ASSETS: &[ModelAsset] = &[
    ASSET_EN_ES_IT_PT,
    ASSET_FR_DE,
    ASSET_ZH,
    ModelAsset {
        filename: VAD_FILE,
        gz_name: "silero_vad.onnx.gz",
        gz_sha256: "4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13",
        langs: &[],
    },
    ModelAsset {
        filename: PARA_FILE,
        gz_name: "tinypar.tpar.gz",
        gz_sha256: "cc84c450dd4e4fd84932e09f1e4154cced22ce2026a2e949d26ceeca072a4d50",
        langs: &[],
    },
    ModelAsset {
        filename: LID_FILE,
        gz_name: "tinylid.bin.gz",
        gz_sha256: "40237963d6012b31ac8a62a3efe887f0a1a1a07ed6dd99bf0b3e48b739029876",
        langs: &[],
    },
];

pub const LANG_PACKS: &[ModelAsset] = &[
    ASSET_EN_ES_IT_PT,
    ASSET_FR_DE,
    ASSET_ZH,
    ModelAsset {
        filename: "en-ru-uk.tzf",
        gz_name: "en-ru-uk.tzf.gz",
        gz_sha256: "5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53",
        langs: &["ru", "uk"],
    },
    ModelAsset {
        filename: "ja.tzf",
        gz_name: "ja.tzf.gz",
        gz_sha256: "a45ae9ceefd835f445129186d305162ee40a2c7603b2c8bd762e4a51cbb303d7",
        langs: &["ja"],
    },
    ModelAsset {
        filename: "ko.tzf",
        gz_name: "ko.tzf.gz",
        gz_sha256: "90628502ceb88b0d06f7d47a0d01f2a2c5be7ff5df940050c8a58837396a24f0",
        langs: &["ko"],
    },
    ModelAsset {
        filename: "ar.tzf",
        gz_name: "ar.tzf.gz",
        gz_sha256: "ab77dcb6a17fd2b4b0d0ecf1534f6b1147ab28dbabcd6e5a4c4340bdd5eeb4e3",
        langs: &["ar"],
    },
    ModelAsset {
        filename: "hi-mr-ur.tzf",
        gz_name: "hi-mr-ur.tzf.gz",
        gz_sha256: "e3e961db0dfb0fc7508b70015280a1e7aae97d5a458840ca08b7d475e59a94ed",
        langs: &["hi", "mr", "ur"],
    },
    ModelAsset {
        filename: "nl-sv-no-da-is-af.tzf",
        gz_name: "nl-sv-no-da-is-af.tzf.gz",
        gz_sha256: "f3953e13b986071c11fc333ae6d9ca973fc0a67e9364fb5203e4ac7082e8d234",
        langs: &["nl", "sv", "no", "da", "is", "af"],
    },
    ModelAsset {
        filename: "pl-cs-sk.tzf",
        gz_name: "pl-cs-sk.tzf.gz",
        gz_sha256: "66ecf9a7b787e9dc77e8b1eb56357e38f309101ea8c531825b34961f8da891fd",
        langs: &["pl", "cs", "sk"],
    },
    ModelAsset {
        filename: "tr-az.tzf",
        gz_name: "tr-az.tzf.gz",
        gz_sha256: "8c24de3262e4615cb0734a32be7ebf9e48eaddf60d9a9bfd4f95d16bb0691a78",
        langs: &["tr", "az"],
    },
    ModelAsset {
        filename: "vi.tzf",
        gz_name: "vi.tzf.gz",
        gz_sha256: "57435cb0ccc03aabd571b15fe550dcb5474f7abc75d4e7f541aaa7d5cf6d25fe",
        langs: &["vi"],
    },
    ModelAsset {
        filename: "id-ms.tzf",
        gz_name: "id-ms.tzf.gz",
        gz_sha256: "5f4dc3a9a59b4ffbac3dfcef3cbd487c1859cb3967f38c1400e7a85230ae7eac",
        langs: &["id", "ms"],
    },
    ModelAsset {
        filename: "th-lo.tzf",
        gz_name: "th-lo.tzf.gz",
        gz_sha256: "0293cfe94a3a344c308365e348570427d6436f7bcc737da961d69eedc4c2b7d8",
        langs: &["th", "lo"],
    },
    ModelAsset {
        filename: "he.tzf",
        gz_name: "he.tzf.gz",
        gz_sha256: "dcda824d137c690816796803af6dfccaab82beb3a1d9387e446803b12aa2d365",
        langs: &["he"],
    },
    ModelAsset {
        filename: "el.tzf",
        gz_name: "el.tzf.gz",
        gz_sha256: "d3f8672c1908d2bcc34c92ee33b32ea89deea0c0e94559b923d5b4a7f3cc2361",
        langs: &["el"],
    },
    ModelAsset {
        filename: "hu-fi-et.tzf",
        gz_name: "hu-fi-et.tzf.gz",
        gz_sha256: "1a9748a89206e1dd0d34111d36e9c26e6ce81118da9258287601adcaaebca353",
        langs: &["hu", "fi", "et"],
    },
    ModelAsset {
        filename: "ro-sq.tzf",
        gz_name: "ro-sq.tzf.gz",
        gz_sha256: "3ded1e7a2330cf38ebabbf1521d90f91ab6f3c32fbf01be009910fc190546d91",
        langs: &["ro", "sq"],
    },
    ModelAsset {
        filename: "bg-sr-hr-bs-sl-mk.tzf",
        gz_name: "bg-sr-hr-bs-sl-mk.tzf.gz",
        gz_sha256: "5a0818f88129b4ca15a6e5684901329a056661d9b8b8025d69ac8bb242d9d189",
        langs: &["bg", "sr", "hr", "bs", "sl", "mk"],
    },
    ModelAsset {
        filename: "fa.tzf",
        gz_name: "fa.tzf.gz",
        gz_sha256: "88dce8f9af55e337f325834222808017fe5764a35e5a8ac52375b4779808e71f",
        langs: &["fa"],
    },
    ModelAsset {
        filename: "bn.tzf",
        gz_name: "bn.tzf.gz",
        gz_sha256: "acf676cdf33b97072f83224a5af7af105f1a4d86d7e448b6a4afc5d387cba791",
        langs: &["bn"],
    },
    ModelAsset {
        filename: "yue.tzf",
        gz_name: "yue.tzf.gz",
        gz_sha256: "8e7cce5aed5c546930259bb7f0eb5073b72194c2a403775b5b30e00c32fec29e",
        langs: &["yue"],
    },
    ModelAsset {
        filename: "ta-te-kn-ml.tzf",
        gz_name: "ta-te-kn-ml.tzf.gz",
        gz_sha256: "650a602c38c3472f0edc7aed79419fa059dc1b8887dc2e49e2333503add04853",
        langs: &["ta", "te", "kn", "ml"],
    },
    ModelAsset {
        filename: "gu-bn-pa-si-or-as.tzf",
        gz_name: "gu-bn-pa-si-or-as.tzf.gz",
        gz_sha256: "5199fb8981ed019731d7baa1b078043607814b9c10ee76f0ef741a4583d9c83d",
        langs: &["gu", "pa", "si", "or", "as"],
    },
    ModelAsset {
        filename: "uz.tzf",
        gz_name: "uz.tzf.gz",
        gz_sha256: "28593eb4d94907077162a508c3953913e25ee1ae7e1c49888812e86e4a955546",
        langs: &["uz"],
    },
    ModelAsset {
        filename: "kk-ky.tzf",
        gz_name: "kk-ky.tzf.gz",
        gz_sha256: "9af0bc3bb49824d7c5e02a9f81118b19d5d8984af75479a8ab18e8e0ccc7bd12",
        langs: &["kk", "ky"],
    },
    ModelAsset {
        filename: "ka-hy.tzf",
        gz_name: "ka-hy.tzf.gz",
        gz_sha256: "28977ea8f4dae34968e1bc8f717dc8c34773fdbad97e5991c4fa369e22e5d73b",
        langs: &["ka", "hy"],
    },
    ModelAsset {
        filename: "lt-lv.tzf",
        gz_name: "lt-lv.tzf.gz",
        gz_sha256: "908d833e27a77289c20ff114b9567e45836d33eb7b79af037df649906b7d6991",
        langs: &["lt", "lv"],
    },
    ModelAsset {
        filename: "be.tzf",
        gz_name: "be.tzf.gz",
        gz_sha256: "550c75a2e67f7d9a8f9a294a30d174ea3d4e6823035ce7905581f034c406f744",
        langs: &["be"],
    },
    ModelAsset {
        filename: "am.tzf",
        gz_name: "am.tzf.gz",
        gz_sha256: "51a75b6df8bdc1b1d220015c5a9849499dfe63b8e1c59b7e9d4fa5777f6bb827",
        langs: &["am"],
    },
    ModelAsset {
        filename: "ku.tzf",
        gz_name: "ku.tzf.gz",
        gz_sha256: "142e1985f19571e75761fecd7d40d27d67f6c21090e4245cdebbb28205b08ae8",
        langs: &["ku"],
    },
    ModelAsset {
        filename: "mn.tzf",
        gz_name: "mn.tzf.gz",
        gz_sha256: "4ad0c074a4996f2e7de27a96504b5967fb53dc218b1c701c7c7b34d87f50f295",
        langs: &["mn"],
    },
    ModelAsset {
        filename: "my.tzf",
        gz_name: "my.tzf.gz",
        gz_sha256: "d0deec7b8c745e5f66424c3b98e745d300b0c5f881372a040216dfcbdffda7ce",
        langs: &["my"],
    },
    ModelAsset {
        filename: "tg.tzf",
        gz_name: "tg.tzf.gz",
        gz_sha256: "362f72d70df36b7c7dfeb78b440165d2c3035468dcb39eed0997aa371ebe2f69",
        langs: &["tg"],
    },
    ModelAsset {
        filename: "tk.tzf",
        gz_name: "tk.tzf.gz",
        gz_sha256: "17c8a03f92f6a80f3d20536fea81b685b8fe801f7b2226c767cf0f27fb27c967",
        langs: &["tk"],
    },
    ModelAsset {
        filename: "tt-ba.tzf",
        gz_name: "tt-ba.tzf.gz",
        gz_sha256: "3417ec872ce7cd9fff0935534a01d788d05b66d5c3e1b6c84f2b46d020442052",
        langs: &["tt", "ba"],
    },
    ModelAsset {
        filename: "en-km.tzf",
        gz_name: "en-km.tzf.gz",
        gz_sha256: "3c967ecf85208ef859f8610084df306b844f01a82f072aeda1413f960774d590",
        langs: &["km"],
    },
];

pub fn models_dir() -> PathBuf {
    crate::dict::CmdConfig::config_dir()
        .unwrap_or_else(|| PathBuf::from(".pulk"))
        .join("models")
}

pub fn pack_for_lang(lang: &str) -> Option<&'static ModelAsset> {
    let base = lang.trim().split(['-', '_']).next().unwrap_or("");
    if base.is_empty() {
        return None;
    }
    LANG_PACKS
        .iter()
        .find(|p| p.langs.iter().any(|l| l.eq_ignore_ascii_case(base)))
}

pub fn all_supported_langs() -> Vec<&'static str> {
    LANG_PACKS
        .iter()
        .flat_map(|p| p.langs.iter().copied())
        .collect()
}

fn verify_sha256(path: &Path, expected: &str) -> Result<(), String> {
    crate::sha256::verify_file_sha256(path, expected)
}

pub fn ensure_asset(asset: &ModelAsset) -> Result<PathBuf, String> {
    let dir = models_dir();
    let dest = dir.join(asset.filename);
    if fs::metadata(&dest).is_ok_and(|m| m.len() > 0) {
        return Ok(dest);
    }
    fs::create_dir_all(&dir).map_err(|e| format!("create {}: {e}", dir.display()))?;

    let url = format!(
        "https://huggingface.co/TelegramMessenger/TinyASR/resolve/{HF_COMMIT}/models/{}",
        asset.gz_name
    );
    let pid = std::process::id();
    let gz_tmp = dir.join(format!("{}.{pid}.gz.tmp", asset.filename));
    let out_tmp = dir.join(format!("{}.{pid}.tmp", asset.filename));

    eprintln!("pulk-cmd: downloading {} ...", asset.gz_name);
    let dl = Command::new("curl")
        .args([
            "-fSL",
            "--retry",
            "3",
            "--connect-timeout",
            "15",
            "--speed-limit",
            "1024",
            "--speed-time",
            "30",
            "-o",
        ])
        .arg(&gz_tmp)
        .arg(&url)
        .status()
        .map_err(|e| format!("curl {}: {e}", asset.gz_name))?;
    if !dl.success() {
        let _ = fs::remove_file(&gz_tmp);
        return Err(format!("download failed for {url}"));
    }

    if let Err(e) = verify_sha256(&gz_tmp, asset.gz_sha256) {
        let _ = fs::remove_file(&gz_tmp);
        return Err(e);
    }

    let gunzip = Command::new("gzip")
        .args(["-dc"])
        .arg(&gz_tmp)
        .stdout(
            fs::File::create(&out_tmp)
                .map_err(|e| format!("create {}: {e}", out_tmp.display()))?,
        )
        .status()
        .map_err(|e| format!("gzip -dc {}: {e}", asset.gz_name))?;
    let _ = fs::remove_file(&gz_tmp);
    if !gunzip.success() {
        let _ = fs::remove_file(&out_tmp);
        return Err(format!("gunzip failed for {}", asset.gz_name));
    }

    fs::rename(&out_tmp, &dest).map_err(|e| format!("rename {}: {e}", dest.display()))?;
    eprintln!("pulk-cmd: installed {}", dest.display());
    Ok(dest)
}

pub fn setup_core_models() -> Result<(), String> {
    std::thread::scope(|s| {
        let handles: Vec<_> = CORE_ASSETS
            .iter()
            .map(|asset| s.spawn(move || ensure_asset(asset)))
            .collect();
        for h in handles {
            h.join().map_err(|_| "model download thread panicked".to_owned())??;
        }
        Ok(())
    })
}

pub fn ensure_lang_pack(lang: &str) -> Result<(&'static ModelAsset, PathBuf), String> {
    let asset = pack_for_lang(lang)
        .ok_or_else(|| format!("no TinyASR language pack for '{lang}'"))?;
    let path = ensure_asset(asset)?;
    Ok((asset, path))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_language_packs_and_validates_sha256_format() {
        assert_eq!(pack_for_lang("en").unwrap().filename, "en-es-it-pt.tzf");
        assert_eq!(pack_for_lang("fr").unwrap().filename, "fr-de.tzf");
        assert_eq!(pack_for_lang("ja").unwrap().filename, "ja.tzf");
        assert_eq!(pack_for_lang("zh-CN").unwrap().filename, "zh.tzf");
        assert!(pack_for_lang("xx").is_none());

        for asset in CORE_ASSETS.iter().chain(LANG_PACKS.iter()) {
            assert_eq!(asset.gz_sha256.len(), 64, "bad sha256 len for {}", asset.gz_name);
            assert!(
                asset.gz_sha256.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')),
                "non-hex sha256 for {}",
                asset.gz_name
            );
        }
    }
}
