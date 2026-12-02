//! 16 kHz mono PCM WAV reader.

use std::path::Path;

pub fn read_wav_16khz_mono(path: &Path) -> Result<Vec<f32>, String> {
    let data = std::fs::read(path).map_err(|e| format!("read {}: {e}", path.display()))?;
    parse_wav_16khz_mono(&data)
}

pub fn parse_wav_16khz_mono(data: &[u8]) -> Result<Vec<f32>, String> {
    if data.len() < 44 || &data[0..4] != b"RIFF" || &data[8..12] != b"WAVE" {
        return Err("invalid WAV header (expected RIFF/WAVE)".to_owned());
    }

    let mut pos = 12usize;
    let mut channels = 0u16;
    let mut sample_rate = 0u32;
    let mut bits_per_sample = 0u16;
    let mut audio_format = 0u16;

    while pos + 8 <= data.len() {
        let id = &data[pos..pos + 4];
        let size = u32::from_le_bytes(data[pos + 4..pos + 8].try_into().unwrap()) as usize;
        let body_start = pos + 8;
        let body_end = body_start.saturating_add(size).min(data.len());
        let body = &data[body_start..body_end];

        if id == b"fmt " && body.len() >= 16 {
            audio_format = u16::from_le_bytes(body[0..2].try_into().unwrap());
            channels = u16::from_le_bytes(body[2..4].try_into().unwrap());
            sample_rate = u32::from_le_bytes(body[4..8].try_into().unwrap());
            bits_per_sample = u16::from_le_bytes(body[14..16].try_into().unwrap());
        } else if id == b"data" {
            if audio_format != 1 || channels != 1 || sample_rate != 16_000 || bits_per_sample != 16
            {
                return Err(format!(
                    "expected 16 kHz mono PCM16 WAV (got fmt={audio_format}, ch={channels}, rate={sample_rate}, bits={bits_per_sample})"
                ));
            }
            const INV_I16_SCALE: f32 = 1.0 / 32768.0;
            let samples: Vec<f32> = body
                .as_chunks::<2>()
                .0
                .iter()
                .map(|&[lo, hi]| f32::from(i16::from_le_bytes([lo, hi])) * INV_I16_SCALE)
                .collect();
            return Ok(samples);
        }
        pos = body_end + (size & 1);
    }

    Err("WAV file missing data chunk".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_valid_16khz_mono_wav_and_rejects_bad_headers() {
        let mut wav = Vec::new();
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&40u32.to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes()); // PCM
        wav.extend_from_slice(&1u16.to_le_bytes()); // mono
        wav.extend_from_slice(&16_000u32.to_le_bytes());
        wav.extend_from_slice(&32_000u32.to_le_bytes());
        wav.extend_from_slice(&2u16.to_le_bytes());
        wav.extend_from_slice(&16u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&4u32.to_le_bytes());
        wav.extend_from_slice(&0i16.to_le_bytes());
        wav.extend_from_slice(&16_384i16.to_le_bytes());

        let samples = parse_wav_16khz_mono(&wav).expect("valid wav");
        assert_eq!(samples.len(), 2);
        assert!((samples[0] - 0.0).abs() < 1e-6);
        assert!((samples[1] - 0.5).abs() < 1e-5);

        assert!(parse_wav_16khz_mono(b"not a wav").is_err());
        assert!(parse_wav_16khz_mono(b"RIFF\x00\x00\x00\x00WAVE").is_err());
    }

    #[test]
    fn rejects_wrong_format_channels_rate_and_missing_data() {
        let make_wav = |fmt: u16, ch: u16, rate: u32, with_data: bool| {
            let mut wav = Vec::new();
            wav.extend_from_slice(b"RIFF");
            wav.extend_from_slice(&36u32.to_le_bytes());
            wav.extend_from_slice(b"WAVEfmt ");
            wav.extend_from_slice(&16u32.to_le_bytes());
            wav.extend_from_slice(&fmt.to_le_bytes());
            wav.extend_from_slice(&ch.to_le_bytes());
            wav.extend_from_slice(&rate.to_le_bytes());
            wav.extend_from_slice(&(rate * u32::from(ch) * 2).to_le_bytes());
            wav.extend_from_slice(&(ch * 2).to_le_bytes());
            wav.extend_from_slice(&16u16.to_le_bytes());
            if with_data {
                wav.extend_from_slice(b"data");
                wav.extend_from_slice(&2u32.to_le_bytes());
                wav.extend_from_slice(&0i16.to_le_bytes());
            }
            wav
        };

        assert!(parse_wav_16khz_mono(&make_wav(3, 1, 16_000, true)).is_err());
        assert!(parse_wav_16khz_mono(&make_wav(1, 2, 16_000, true)).is_err());
        assert!(parse_wav_16khz_mono(&make_wav(1, 1, 44_100, true)).is_err());
        assert!(parse_wav_16khz_mono(&make_wav(1, 1, 16_000, false)).is_err());
    }
}
