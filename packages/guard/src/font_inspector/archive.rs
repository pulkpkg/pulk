use std::io::{self, Cursor, Read};

use flate2::read::{DeflateDecoder, GzDecoder, ZlibDecoder};
use percent_encoding::percent_decode_str;

use super::{
    FontInspectionReport, FontVerdict,
    container::{MAX_INPUT_BYTES, is_font_extension, is_font_magic},
    decompression_bomb_report, inspect_font_bytes,
};

pub const MAX_RESPONSE_INSPECT_BYTES: usize = 16 * 1024 * 1024;
const MAX_ARCHIVE_DECOMPRESSED_BYTES: usize = 32 * 1024 * 1024;
const MAX_TAR_STREAM_BYTES: usize = 128 * 1024 * 1024;
const MAX_ARCHIVE_FONT_ENTRY_BYTES: usize = 16 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES: usize = 4096;

#[derive(Debug, Clone)]
pub struct ArchiveFontResult {
    pub entry_path: String,
    pub report: FontInspectionReport,
}

enum BoundedReadOutcome {
    Ok(Vec<u8>),
    ExceededCap,
    Err,
}

pub fn is_font_content_type(content_type: Option<&str>) -> bool {
    let Some(raw) = content_type else {
        return false;
    };
    let mime = raw
        .split(';')
        .next()
        .unwrap_or(raw)
        .trim()
        .to_ascii_lowercase();
    mime.starts_with("font/")
        || mime.starts_with("application/font")
        || mime.starts_with("application/x-font")
        || mime == "application/x-woff"
        || mime == "application/vnd.ms-fontobject"
}

pub fn is_text_plain_content_type(content_type: Option<&str>) -> bool {
    let Some(raw) = content_type else {
        return false;
    };
    let mime = raw
        .split(';')
        .next()
        .unwrap_or(raw)
        .trim()
        .to_ascii_lowercase();
    mime == "text/plain"
}

pub fn is_archive_magic(bytes: &[u8]) -> bool {
    (bytes.len() >= 2 && bytes[0] == 0x1F && bytes[1] == 0x8B)
        || (bytes.len() >= 4 && &bytes[..4] == b"PK\x03\x04")
        || (bytes.len() >= 512 && &bytes[257..262] == b"ustar")
}

pub fn is_font_or_archive_magic(bytes: &[u8]) -> bool {
    is_font_magic(bytes) || is_archive_magic(bytes)
}

fn clean_decoded_path(path: &str) -> String {
    let clean = path.split(['?', '#']).next().unwrap_or(path);
    percent_decode_str(clean).decode_utf8_lossy().into_owned()
}

pub fn is_decoded_font_extension(path: &str) -> bool {
    let clean = path.split(['?', '#']).next().unwrap_or(path);
    if is_font_extension(clean) {
        return true;
    }
    let decoded = clean_decoded_path(clean);
    is_font_extension(&decoded)
}

pub fn is_font_or_archive_extension(path: &str) -> bool {
    let clean = path.split(['?', '#']).next().unwrap_or(path);
    if is_font_extension(clean) {
        return true;
    }
    let decoded = clean_decoded_path(clean);
    if is_font_extension(&decoded) {
        return true;
    }
    let lower = decoded.to_ascii_lowercase();
    const ARCHIVE_OR_COMPRESSED_FONT_EXTS: &[&str] = &[
        ".ttf.gz",
        ".otf.gz",
        ".ttc.gz",
        ".woff.gz",
        ".woff2.gz",
        ".tgz",
        ".tar.gz",
        ".tar",
        ".zip",
        ".whl",
        ".crate",
        ".nupkg",
        ".gem",
        ".jar",
    ];
    ARCHIVE_OR_COMPRESSED_FONT_EXTS
        .iter()
        .any(|ext| lower.ends_with(ext))
}

pub fn should_inspect_content_type(content_type: Option<&str>) -> bool {
    let Some(raw) = content_type else {
        return true;
    };
    let mime = raw
        .split(';')
        .next()
        .unwrap_or(raw)
        .trim()
        .to_ascii_lowercase();
    if mime.is_empty() {
        return true;
    }
    is_font_content_type(Some(&mime))
        || matches!(
            mime.as_str(),
            "application/octet-stream"
                | "binary/octet-stream"
                | "application/gzip"
                | "application/x-gzip"
                | "application/x-tgz"
                | "application/x-tar"
                | "application/x-gtar"
                | "application/x-compressed-tar"
                | "application/x-tar+gzip"
                | "application/zip"
                | "application/x-zip"
                | "application/x-zip-compressed"
                | "application/java-archive"
        )
}

pub fn inspect_response_payload(
    bytes: &[u8],
    content_type: Option<&str>,
) -> Vec<ArchiveFontResult> {
    inspect_response_payload_with_encoding(bytes, content_type, None)
}

pub fn inspect_response_payload_with_encoding(
    bytes: &[u8],
    content_type: Option<&str>,
    content_encoding: Option<&str>,
) -> Vec<ArchiveFontResult> {
    inspect_response_payload_with_options(bytes, content_type, content_encoding, false)
}

pub fn inspect_response_payload_with_options(
    bytes: &[u8],
    content_type: Option<&str>,
    content_encoding: Option<&str>,
    force_inspect: bool,
) -> Vec<ArchiveFontResult> {
    inspect_response_payload_internal(bytes, content_type, content_encoding, force_inspect, false)
}

pub fn inspect_response_payload_for_url(
    bytes: &[u8],
    content_type: Option<&str>,
    content_encoding: Option<&str>,
    request_path: Option<&str>,
) -> Vec<ArchiveFontResult> {
    let url_matches = request_path.is_some_and(is_font_or_archive_extension);
    let url_is_font = request_path.is_some_and(is_decoded_font_extension);
    inspect_response_payload_internal(
        bytes,
        content_type,
        content_encoding,
        url_matches,
        url_is_font,
    )
}

fn inspect_response_payload_internal(
    bytes: &[u8],
    content_type: Option<&str>,
    content_encoding: Option<&str>,
    force_inspect: bool,
    url_is_font: bool,
) -> Vec<ArchiveFontResult> {
    if bytes.len() < 2 || bytes.len() > MAX_RESPONSE_INSPECT_BYTES {
        return Vec::new();
    }
    if !force_inspect
        && !should_inspect_content_type(content_type)
        && !is_font_or_archive_magic(bytes)
    {
        return Vec::new();
    }

    if let Some(encoding) = content_encoding {
        let primary = encoding
            .split(',')
            .next_back()
            .unwrap_or(encoding)
            .trim()
            .to_ascii_lowercase();
        if !primary.is_empty() && primary != "identity" {
            return inspect_encoded_payload(bytes, content_type, &primary, url_is_font);
        }
    }

    inspect_unwrapped_payload(bytes)
}

fn inspect_encoded_payload(
    bytes: &[u8],
    content_type: Option<&str>,
    encoding: &str,
    url_is_font: bool,
) -> Vec<ArchiveFontResult> {
    let treat_as_font = is_font_content_type(content_type) || url_is_font;
    let cap = if treat_as_font {
        MAX_INPUT_BYTES
    } else {
        MAX_ARCHIVE_DECOMPRESSED_BYTES
    };
    let outcome = match encoding {
        "gzip" | "x-gzip" => return inspect_gzip_payload(bytes, content_type),
        "br" => bounded_read(brotli_decompressor::Decompressor::new(bytes, 4096), cap),
        "deflate" => match bounded_read(ZlibDecoder::new(bytes), cap) {
            BoundedReadOutcome::Err => bounded_read(DeflateDecoder::new(bytes), cap),
            other => other,
        },
        _ => return inspect_unwrapped_payload(bytes),
    };

    match outcome {
        BoundedReadOutcome::Ok(decoded) => inspect_unwrapped_payload(&decoded),
        BoundedReadOutcome::ExceededCap if treat_as_font => {
            vec![ArchiveFontResult {
                entry_path: "<response>".to_owned(),
                report: decompression_bomb_report(
                    bytes,
                    format!(
                        "HTTP Content-Encoding `{encoding}` font payload exceeds {cap} byte limit"
                    ),
                    bytes.len(),
                ),
            }]
        }
        BoundedReadOutcome::ExceededCap | BoundedReadOutcome::Err => Vec::new(),
    }
}

fn inspect_unwrapped_payload(bytes: &[u8]) -> Vec<ArchiveFontResult> {
    if bytes.len() < 4 {
        return Vec::new();
    }

    if is_font_magic(bytes) {
        return match inspect_font_bytes(bytes) {
            Ok(report) => vec![ArchiveFontResult {
                entry_path: "<response>".to_owned(),
                report,
            }],
            Err(_) => Vec::new(),
        };
    }

    if bytes[0] == 0x1F && bytes[1] == 0x8B {
        return inspect_gzip_payload(bytes, None);
    }

    if &bytes[..4] == b"PK\x03\x04" {
        return inspect_zip(bytes);
    }

    if bytes.len() >= 512 && &bytes[257..262] == b"ustar" {
        return inspect_tar_reader(Cursor::new(bytes));
    }

    Vec::new()
}

pub fn first_blocking_font(results: &[ArchiveFontResult]) -> Option<String> {
    for item in results {
        if item.report.verdict == FontVerdict::Block {
            let reason = item
                .report
                .findings
                .iter()
                .find(|f| f.severity == super::FindingSeverity::Block)
                .map_or("blocked font payload", |f| f.message.as_str());
            return Some(format!(
                "malicious font in {}: {reason} (sha256:{})",
                item.entry_path, item.report.sha256
            ));
        }
    }
    None
}

fn bounded_read<R: Read>(mut reader: R, cap: usize) -> BoundedReadOutcome {
    let mut out = Vec::new();
    let mut buf = [0u8; 16 * 1024];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => return BoundedReadOutcome::Ok(out),
            Ok(n) => {
                if out.len().saturating_add(n) > cap {
                    return BoundedReadOutcome::ExceededCap;
                }
                out.extend_from_slice(&buf[..n]);
            }
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => return BoundedReadOutcome::Err,
        }
    }
}

fn read_up_to<R: Read>(reader: &mut R, limit: usize) -> io::Result<Vec<u8>> {
    let mut out = Vec::with_capacity(limit.min(64 * 1024));
    let mut buf = [0u8; 8192];
    while out.len() < limit {
        let want = (limit - out.len()).min(buf.len());
        match reader.read(&mut buf[..want]) {
            Ok(0) => break,
            Ok(n) => out.extend_from_slice(&buf[..n]),
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(err),
        }
    }
    Ok(out)
}

fn inspect_gzip_payload(bytes: &[u8], content_type: Option<&str>) -> Vec<ArchiveFontResult> {
    let mut decoder = GzDecoder::new(bytes);
    let Ok(prefix) = read_up_to(&mut decoder, 4) else {
        return Vec::new();
    };
    if prefix.len() < 4 {
        return Vec::new();
    }

    // Handle gzip-compressed raw font (e.g. `Content-Encoding: gzip` on font/ttf or `.ttf.gz`).
    if is_font_magic(&prefix) {
        let mut full = prefix;
        match bounded_read(decoder, MAX_INPUT_BYTES.saturating_sub(full.len())) {
            BoundedReadOutcome::Ok(rest) => {
                full.extend_from_slice(&rest);
                return match inspect_font_bytes(&full) {
                    Ok(report) => vec![ArchiveFontResult {
                        entry_path: "<response>".to_owned(),
                        report,
                    }],
                    Err(_) => Vec::new(),
                };
            }
            BoundedReadOutcome::ExceededCap => {
                return vec![ArchiveFontResult {
                    entry_path: "<response>".to_owned(),
                    report: decompression_bomb_report(
                        bytes,
                        format!("gzipped font payload exceeds {MAX_INPUT_BYTES} byte limit"),
                        bytes.len(),
                    ),
                }];
            }
            BoundedReadOutcome::Err => return Vec::new(),
        }
    }

    if is_font_content_type(content_type) {
        return Vec::new();
    }

    // Stream tar entries without buffering the entire uncompressed tarball in memory.
    let chained = Cursor::new(prefix).chain(decoder);
    inspect_tar_reader(chained)
}

fn parse_tar_octal(field: &[u8]) -> Option<usize> {
    let trimmed = field
        .iter()
        .copied()
        .take_while(|&b| b != 0)
        .collect::<Vec<u8>>();
    let text = std::str::from_utf8(&trimmed).ok()?.trim();
    if text.is_empty() {
        return Some(0);
    }
    usize::from_str_radix(text, 8).ok()
}

fn read_tar_string(field: &[u8]) -> String {
    let end = field.iter().position(|&b| b == 0).unwrap_or(field.len());
    String::from_utf8_lossy(&field[..end]).into_owned()
}

fn discard_exact<R: Read>(reader: &mut R, mut count: usize) -> bool {
    let mut buf = [0u8; 16 * 1024];
    while count > 0 {
        let want = count.min(buf.len());
        match reader.read(&mut buf[..want]) {
            Ok(0) => return false,
            Ok(n) => count -= n,
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => return false,
        }
    }
    true
}

fn inspect_tar_reader<R: Read>(mut reader: R) -> Vec<ArchiveFontResult> {
    let mut results = Vec::new();
    let mut entries_seen = 0usize;
    let mut total_read = 0usize;
    let mut gnu_long_name: Option<String> = None;

    while entries_seen < MAX_ARCHIVE_ENTRIES && total_read < MAX_TAR_STREAM_BYTES {
        let Ok(header) = read_up_to(&mut reader, 512) else {
            break;
        };
        if header.len() < 512 || header.iter().all(|&b| b == 0) {
            break;
        }
        total_read = total_read.saturating_add(512);
        entries_seen += 1;

        let Some(size) = parse_tar_octal(&header[124..136]) else {
            break;
        };
        let typeflag = header[156];
        let padded = size.div_ceil(512).saturating_mul(512);
        if total_read.saturating_add(padded) > MAX_TAR_STREAM_BYTES {
            break;
        }
        let padding = padded.saturating_sub(size);

        if typeflag == b'L' {
            if size > 64 * 1024 {
                break;
            }
            let Ok(name_bytes) = read_up_to(&mut reader, size) else {
                break;
            };
            if name_bytes.len() != size || !discard_exact(&mut reader, padding) {
                break;
            }
            total_read = total_read.saturating_add(padded);
            gnu_long_name = Some(read_tar_string(&name_bytes));
            continue;
        }

        let name = if let Some(long_name) = gnu_long_name.take() {
            long_name
        } else {
            let base = read_tar_string(&header[0..100]);
            let prefix = read_tar_string(&header[345..500]);
            if prefix.is_empty() {
                base
            } else {
                format!("{prefix}/{base}")
            }
        };

        let is_regular = typeflag == 0 || typeflag == b'0';
        if is_regular && (12..=MAX_ARCHIVE_FONT_ENTRY_BYTES).contains(&size) {
            let Ok(magic) = read_up_to(&mut reader, 4) else {
                break;
            };
            if magic.len() < 4 {
                break;
            }
            let remaining = size - 4;
            if is_font_extension(&name) || is_font_magic(&magic) {
                let Ok(rest) = read_up_to(&mut reader, remaining) else {
                    break;
                };
                if rest.len() != remaining || !discard_exact(&mut reader, padding) {
                    break;
                }
                let mut payload = magic;
                payload.extend_from_slice(&rest);
                if let Ok(report) = inspect_font_bytes(&payload) {
                    results.push(ArchiveFontResult {
                        entry_path: name,
                        report,
                    });
                }
            } else if !discard_exact(&mut reader, remaining.saturating_add(padding)) {
                break;
            }
        } else if !discard_exact(&mut reader, padded) {
            break;
        }
        total_read = total_read.saturating_add(padded);
    }

    results
}

fn read_u16_le(bytes: &[u8], off: usize) -> Option<u16> {
    let s = bytes.get(off..off.checked_add(2)?)?;
    Some(u16::from_le_bytes([s[0], s[1]]))
}

fn read_u32_le(bytes: &[u8], off: usize) -> Option<u32> {
    let s = bytes.get(off..off.checked_add(4)?)?;
    Some(u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
}

fn inspect_zip(zip: &[u8]) -> Vec<ArchiveFontResult> {
    if let Some(results) = inspect_zip_via_central_directory(zip) {
        return results;
    }
    inspect_zip_local_headers(zip)
}

fn locate_zip_entry_data(zip: &[u8], local_header_off: usize, comp_size: usize) -> Option<&[u8]> {
    if local_header_off + 30 > zip.len()
        || &zip[local_header_off..local_header_off + 4] != b"PK\x03\x04"
    {
        return None;
    }
    let name_len = read_u16_le(zip, local_header_off + 26)? as usize;
    let extra_len = read_u16_le(zip, local_header_off + 28)? as usize;
    let data_start = local_header_off
        .checked_add(30)?
        .checked_add(name_len)?
        .checked_add(extra_len)?;
    let data_end = data_start.checked_add(comp_size)?;
    zip.get(data_start..data_end)
}

fn sniff_zip_entry_font_magic(raw: &[u8], method: u16) -> bool {
    match method {
        0 => is_font_magic(raw),
        8 => {
            let mut decoder = DeflateDecoder::new(raw);
            let Ok(prefix) = read_up_to(&mut decoder, 4) else {
                return false;
            };
            is_font_magic(&prefix)
        }
        _ => false,
    }
}

fn inspect_zip_entry_payload(
    zip: &[u8],
    name: String,
    local_header_off: usize,
    method: u16,
    comp_size: usize,
    total_unpacked: &mut usize,
    results: &mut Vec<ArchiveFontResult>,
) {
    let Some(raw) = locate_zip_entry_data(zip, local_header_off, comp_size) else {
        return;
    };
    let has_font_ext = is_font_extension(&name);
    if !has_font_ext && !sniff_zip_entry_font_magic(raw, method) {
        return;
    }

    let remaining_budget = MAX_ARCHIVE_DECOMPRESSED_BYTES.saturating_sub(*total_unpacked);
    let cap = MAX_ARCHIVE_FONT_ENTRY_BYTES.min(remaining_budget);
    if cap == 0 {
        return;
    }

    let outcome = match method {
        0 => {
            if raw.len() > cap {
                BoundedReadOutcome::ExceededCap
            } else {
                #[allow(clippy::disallowed_methods)] // Owned Vec<u8> returned across archive boundary
                BoundedReadOutcome::Ok(raw.to_vec())
            }
        }
        8 => bounded_read(DeflateDecoder::new(raw), cap),
        _ => return,
    };

    match outcome {
        BoundedReadOutcome::Ok(entry_bytes) => {
            *total_unpacked = total_unpacked.saturating_add(entry_bytes.len());
            if let Ok(report) = inspect_font_bytes(&entry_bytes) {
                results.push(ArchiveFontResult {
                    entry_path: name,
                    report,
                });
            }
        }
        BoundedReadOutcome::ExceededCap => {
            results.push(ArchiveFontResult {
                entry_path: name,
                report: decompression_bomb_report(
                    raw,
                    format!("ZIP font entry exceeds maximum decompressed size ({cap} bytes)"),
                    raw.len(),
                ),
            });
        }
        BoundedReadOutcome::Err => {}
    }
}

fn inspect_zip_via_central_directory(zip: &[u8]) -> Option<Vec<ArchiveFontResult>> {
    if zip.len() < 22 {
        return None;
    }
    let search_start = zip.len().saturating_sub(65_557);
    let mut eocd_pos = None;
    let mut i = zip.len() - 22;
    loop {
        if &zip[i..i + 4] == b"PK\x05\x06" {
            eocd_pos = Some(i);
            break;
        }
        if i <= search_start {
            break;
        }
        i -= 1;
    }
    let eocd = eocd_pos?;
    let total_entries = (read_u16_le(zip, eocd + 10)? as usize).min(MAX_ARCHIVE_ENTRIES);
    let cd_size = read_u32_le(zip, eocd + 12)? as usize;
    let cd_offset = read_u32_le(zip, eocd + 16)? as usize;
    let cd_end = cd_offset.checked_add(cd_size)?;
    if cd_end > zip.len() {
        return None;
    }

    let mut results = Vec::new();
    let mut total_unpacked = 0usize;
    let mut cursor = cd_offset;

    for _ in 0..total_entries {
        if cursor + 46 > cd_end || &zip[cursor..cursor + 4] != b"PK\x01\x02" {
            break;
        }
        let method = read_u16_le(zip, cursor + 10)?;
        let comp_size = read_u32_le(zip, cursor + 20)? as usize;
        let name_len = read_u16_le(zip, cursor + 28)? as usize;
        let extra_len = read_u16_le(zip, cursor + 30)? as usize;
        let comment_len = read_u16_le(zip, cursor + 32)? as usize;
        let local_header_off = read_u32_le(zip, cursor + 42)? as usize;

        let name_start = cursor + 46;
        let name_end = name_start.checked_add(name_len)?;
        let name = String::from_utf8_lossy(zip.get(name_start..name_end)?).into_owned();
        cursor = name_end.checked_add(extra_len)?.checked_add(comment_len)?;

        inspect_zip_entry_payload(
            zip,
            name,
            local_header_off,
            method,
            comp_size,
            &mut total_unpacked,
            &mut results,
        );
    }

    Some(results)
}

fn inspect_zip_local_headers(zip: &[u8]) -> Vec<ArchiveFontResult> {
    let mut results = Vec::new();
    let mut cursor = 0usize;
    let mut entries = 0usize;
    let mut total_unpacked = 0usize;

    while cursor + 30 <= zip.len() && entries < MAX_ARCHIVE_ENTRIES {
        if &zip[cursor..cursor + 4] != b"PK\x03\x04" {
            break;
        }
        entries += 1;
        let Some(flags) = read_u16_le(zip, cursor + 6) else {
            break;
        };
        let Some(method) = read_u16_le(zip, cursor + 8) else {
            break;
        };
        let Some(comp_size) = read_u32_le(zip, cursor + 18).map(|v| v as usize) else {
            break;
        };
        let Some(name_len) = read_u16_le(zip, cursor + 26).map(|v| v as usize) else {
            break;
        };
        let Some(extra_len) = read_u16_le(zip, cursor + 28).map(|v| v as usize) else {
            break;
        };
        if (flags & 0x08) != 0 {
            break;
        }
        let Some(name_end) = (cursor + 30).checked_add(name_len) else {
            break;
        };
        let Some(data_start) = name_end.checked_add(extra_len) else {
            break;
        };
        let Some(data_end) = data_start.checked_add(comp_size) else {
            break;
        };
        if data_end > zip.len() {
            break;
        }
        let name = String::from_utf8_lossy(&zip[cursor + 30..name_end]).into_owned();
        inspect_zip_entry_payload(
            zip,
            name,
            cursor,
            method,
            comp_size,
            &mut total_unpacked,
            &mut results,
        );
        cursor = data_end;
    }

    results
}
