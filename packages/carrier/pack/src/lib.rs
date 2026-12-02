use sha2::{Digest, Sha512};
use std::fs::File;
use std::io::Read;
#[cfg(feature = "encode")]
use std::io::Write;
use std::path::Path;

pub const MAGIC: &[u8; 8] = b"NCZSTD01";
pub const VERSION: u16 = 1;
pub const HEADER_SIZE: usize = 128;
pub const MAX_RAW_LEN: usize = 2 * 1024 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Header {
    pub compressed_len: usize,
    pub raw_len: usize,
    pub sha512: [u8; 64],
    pub blake3: [u8; 32],
}

pub struct DecodedPayload {
    pub raw: Vec<u8>,
    pub sha512: [u8; 64],
    pub blake3: [u8; 32],
}

pub fn validate_native_magic(raw: &[u8]) -> Result<(), String> {
    if raw.len() < 4 {
        return Err("native addon too small".to_owned());
    }
    let head: [u8; 4] = raw[0..4].try_into().unwrap();
    if head == *b"\x7fELF" {
        return Ok(());
    }
    if matches!(
        head,
        [0xfe, 0xed, 0xfa, 0xcf]
            | [0xcf, 0xfa, 0xed, 0xfe]
            | [0xfe, 0xed, 0xfa, 0xce]
            | [0xce, 0xfa, 0xed, 0xfe]
            | [0xca, 0xfe, 0xba, 0xbe]
            | [0xbe, 0xba, 0xfe, 0xca]
    ) {
        return Ok(());
    }
    if raw[0..2] == *b"MZ" && raw.len() >= 0x40 {
        let pe_off = u32::from_le_bytes(raw[0x3c..0x40].try_into().unwrap()) as usize;
        if pe_off + 4 <= raw.len() && raw[pe_off..pe_off + 4] == *b"PE\0\0" {
            return Ok(());
        }
    }
    Err("invalid native addon magic".to_owned())
}

pub fn parse_header(payload: &[u8]) -> Result<Header, String> {
    if payload.len() < HEADER_SIZE {
        return Err("carrier payload truncated".to_owned());
    }
    if &payload[0..8] != MAGIC {
        return Err("invalid carrier magic".to_owned());
    }
    let version = u16::from_le_bytes([payload[8], payload[9]]);
    let header_size = u16::from_le_bytes([payload[10], payload[11]]) as usize;
    if version != VERSION || header_size != HEADER_SIZE {
        return Err("unsupported carrier version".to_owned());
    }
    let compressed_len = u64::from_le_bytes(payload[12..20].try_into().unwrap()) as usize;
    let raw_len = u64::from_le_bytes(payload[20..28].try_into().unwrap()) as usize;
    if raw_len == 0 || raw_len > MAX_RAW_LEN {
        return Err("invalid raw length".to_owned());
    }
    if payload.len() != HEADER_SIZE + compressed_len {
        return Err("carrier payload length mismatch".to_owned());
    }
    Ok(Header {
        compressed_len,
        raw_len,
        sha512: payload[28..92].try_into().unwrap(),
        blake3: payload[92..124].try_into().unwrap(),
    })
}

pub fn verify_file_blake3(path: &Path, expected_len: usize, expected_blake3: &[u8; 32]) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if meta.len() != expected_len as u64 {
        return false;
    }
    let Ok(mut file) = File::open(path) else {
        return false;
    };
    let mut hasher = blake3::Hasher::new();
    let mut buf = [0u8; 256 * 1024];
    loop {
        match file.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                hasher.update(&buf[..n]);
            }
            Err(_) => return false,
        }
    }
    hasher.finalize().as_bytes() == expected_blake3
}

#[cfg(feature = "encode")]
pub fn pack(raw: &[u8]) -> Result<Vec<u8>, String> {
    if raw.is_empty() || raw.len() > MAX_RAW_LEN {
        return Err("invalid raw addon size".to_owned());
    }
    validate_native_magic(raw)?;
    let level = if raw.len() >= 8 * 1024 * 1024 { 22 } else { 19 };
    let mut compressor =
        zstd::bulk::Compressor::new(level).map_err(|e| format!("zstd init: {e}"))?;
    let _ = compressor.set_parameter(zstd::zstd_safe::CParameter::ChecksumFlag(false));
    let _ = compressor.set_parameter(zstd::zstd_safe::CParameter::ContentSizeFlag(true));
    let _ = compressor.set_parameter(zstd::zstd_safe::CParameter::HashLog(20));
    if raw.len() >= 8 * 1024 * 1024 {
        let _ = compressor.set_parameter(zstd::zstd_safe::CParameter::EnableLongDistanceMatching(true));
        let _ = compressor.set_parameter(zstd::zstd_safe::CParameter::SearchLog(8));
        let _ = compressor.set_parameter(zstd::zstd_safe::CParameter::WindowLog(26));
    }
    let compressed = compressor
        .compress(raw)
        .map_err(|e| format!("zstd compress: {e}"))?;
    if compressed.len() >= raw.len() {
        return Err(format!(
            "compressed payload ({}) is not smaller than raw ({})",
            compressed.len(),
            raw.len()
        ));
    }

    let sha512: [u8; 64] = Sha512::digest(raw).into();
    let blake3: [u8; 32] = *blake3::hash(raw).as_bytes();

    let mut out = Vec::with_capacity(HEADER_SIZE + compressed.len());
    out.write_all(MAGIC).map_err(|e| e.to_string())?;
    out.write_all(&VERSION.to_le_bytes()).map_err(|e| e.to_string())?;
    out.write_all(&(HEADER_SIZE as u16).to_le_bytes()).map_err(|e| e.to_string())?;
    out.write_all(&(compressed.len() as u64).to_le_bytes()).map_err(|e| e.to_string())?;
    out.write_all(&(raw.len() as u64).to_le_bytes()).map_err(|e| e.to_string())?;
    out.write_all(&sha512).map_err(|e| e.to_string())?;
    out.write_all(&blake3).map_err(|e| e.to_string())?;
    out.write_all(&[0u8; 4]).map_err(|e| e.to_string())?;
    out.write_all(&compressed).map_err(|e| e.to_string())?;
    Ok(out)
}

pub fn decode_and_verify(payload: &[u8]) -> Result<DecodedPayload, String> {
    let header = parse_header(payload)?;
    let raw = zstd::bulk::decompress(&payload[HEADER_SIZE..], header.raw_len)
        .map_err(|e| format!("zstd decompress: {e}"))?;
    if raw.len() != header.raw_len {
        return Err("decompressed length mismatch".to_owned());
    }
    validate_native_magic(&raw)?;
    if *blake3::hash(&raw).as_bytes() != header.blake3 {
        return Err("carrier blake3 mismatch".to_owned());
    }
    let actual_sha512: [u8; 64] = Sha512::digest(&raw).into();
    if actual_sha512 != header.sha512 {
        return Err("carrier sha512 mismatch".to_owned());
    }
    Ok(DecodedPayload {
        raw,
        sha512: header.sha512,
        blake3: header.blake3,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_elf() -> Vec<u8> {
        let mut buf = vec![0u8; 64 * 1024];
        buf[0..4].copy_from_slice(b"\x7fELF");
        for (i, b) in buf[4..].iter_mut().enumerate() {
            *b = (i % 251) as u8;
        }
        buf
    }

    #[test]
    fn pack_parse_and_decode_round_trip() {
        let raw = sample_elf();
        let packed = pack(&raw).expect("pack");
        let header = parse_header(&packed).expect("parse_header");
        assert_eq!(header.raw_len, raw.len());
        let decoded = decode_and_verify(&packed).expect("decode_and_verify");
        assert_eq!(decoded.raw, raw);
    }

    #[test]
    fn rejects_invalid_magic_and_corruption() {
        assert!(pack(&[]).is_err());
        assert!(pack(&[1, 2, 3, 4]).is_err());
        let raw = sample_elf();
        let mut packed = pack(&raw).expect("pack");
        packed[92] ^= 0xff;
        assert!(decode_and_verify(&packed).is_err());
        assert!(parse_header(&packed[..10]).is_err());
    }

    #[test]
    fn verify_file_blake3_checks_contents() {
        let raw = sample_elf();
        let digest: [u8; 32] = *blake3::hash(&raw).as_bytes();
        let tmp = std::env::temp_dir().join(format!("pulk-carrier-test-{}.bin", std::process::id()));
        std::fs::write(&tmp, &raw).expect("write tmp");
        assert!(verify_file_blake3(&tmp, raw.len(), &digest));
        assert!(!verify_file_blake3(&tmp, raw.len() + 1, &digest));
        let mut bad = digest;
        bad[0] ^= 1;
        assert!(!verify_file_blake3(&tmp, raw.len(), &bad));
        let _ = std::fs::remove_file(&tmp);
    }
}
