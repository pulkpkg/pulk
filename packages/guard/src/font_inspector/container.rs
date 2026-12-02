use std::{
    borrow::Cow,
    collections::{BTreeMap, BTreeSet},
    io::{self, Read},
};

use flate2::read::ZlibDecoder;
use serde::Serialize;

pub const MAX_INPUT_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_DECOMPRESSED_TABLE_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_TOTAL_DECOMPRESSED_BYTES: usize = 64 * 1024 * 1024;
pub const MAX_EXPANSION_RATIO: f64 = 100.0;
pub const EXPANSION_RATIO_MIN_BYTES: usize = 1024 * 1024;
pub const MAX_TTC_FONTS: usize = 64;
pub const MAX_TABLES_PER_FACE: usize = 256;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FontContainerFormat {
    SfntTrueType,
    SfntOpenTypeCff,
    TrueTypeCollection,
    Woff1,
    Woff2,
}

#[derive(Debug, Clone)]
pub struct ParsedFace<'a> {
    pub tables: BTreeMap<[u8; 4], Vec<Cow<'a, [u8]>>>,
    pub duplicate_tags: Vec<[u8; 4]>,
    pub total_table_bytes: usize,
}

fn insert_face_table<'a>(
    tables: &mut BTreeMap<[u8; 4], Vec<Cow<'a, [u8]>>>,
    duplicate_tags: &mut BTreeSet<[u8; 4]>,
    tag: [u8; 4],
    data: Cow<'a, [u8]>,
) {
    let entry = tables.entry(tag).or_default();
    if !entry.is_empty() {
        duplicate_tags.insert(tag);
    }
    entry.push(data);
}

#[derive(Debug, Clone)]
pub struct ParsedContainer<'a> {
    pub format: FontContainerFormat,
    pub faces: Vec<ParsedFace<'a>>,
    pub input_bytes: usize,
    pub decompressed_bytes: usize,
    pub expansion_ratio: f64,
    pub bomb_detected: Option<String>,
}

#[derive(Debug, Clone)]
pub enum ContainerError {
    NotAFont(String),
    Malformed(String),
    DecompressionBomb(String),
}

impl ContainerError {
    pub fn message(&self) -> &str {
        match self {
            Self::NotAFont(m) | Self::Malformed(m) | Self::DecompressionBomb(m) => m,
        }
    }
}

pub fn is_font_magic(bytes: &[u8]) -> bool {
    if bytes.len() < 4 {
        return false;
    }
    matches!(
        &bytes[..4],
        b"\x00\x01\x00\x00" | b"OTTO" | b"true" | b"typ1" | b"ttcf" | b"wOFF" | b"wOF2"
    )
}

pub fn is_font_extension(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.ends_with(".ttf")
        || lower.ends_with(".otf")
        || lower.ends_with(".ttc")
        || lower.ends_with(".woff")
        || lower.ends_with(".woff2")
}

pub(crate) fn read_u16_be(bytes: &[u8], offset: usize) -> Option<u16> {
    let slice = bytes.get(offset..offset.checked_add(2)?)?;
    Some(u16::from_be_bytes([slice[0], slice[1]]))
}

pub(crate) fn read_u32_be(bytes: &[u8], offset: usize) -> Option<u32> {
    let slice = bytes.get(offset..offset.checked_add(4)?)?;
    Some(u32::from_be_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

pub fn parse_container(bytes: &[u8]) -> Result<ParsedContainer<'_>, ContainerError> {
    if bytes.len() < 12 {
        return Err(ContainerError::NotAFont(
            "input is too short to be a font".to_owned(),
        ));
    }
    if bytes.len() > MAX_INPUT_BYTES {
        return Err(ContainerError::DecompressionBomb(format!(
            "font input exceeds maximum allowed size ({} > {MAX_INPUT_BYTES} bytes)",
            bytes.len()
        )));
    }
    match &bytes[..4] {
        b"\x00\x01\x00\x00" | b"true" | b"typ1" => {
            parse_sfnt_single(bytes, FontContainerFormat::SfntTrueType)
        }
        b"OTTO" => parse_sfnt_single(bytes, FontContainerFormat::SfntOpenTypeCff),
        b"ttcf" => parse_ttc(bytes),
        b"wOFF" => parse_woff1(bytes),
        b"wOF2" => parse_woff2(bytes),
        _ => Err(ContainerError::NotAFont(
            "unrecognized font container signature".to_owned(),
        )),
    }
}

fn parse_sfnt_face<'a>(
    bytes: &'a [u8],
    face_offset: usize,
) -> Result<ParsedFace<'a>, ContainerError> {
    let num_tables = read_u16_be(
        bytes,
        face_offset
            .checked_add(4)
            .ok_or_else(|| ContainerError::Malformed("SFNT offset overflow".to_owned()))?,
    )
    .ok_or_else(|| ContainerError::Malformed("truncated SFNT header".to_owned()))?
        as usize;

    if num_tables == 0 || num_tables > MAX_TABLES_PER_FACE {
        return Err(ContainerError::Malformed(format!(
            "invalid SFNT table count: {num_tables}"
        )));
    }

    let dir_start = face_offset
        .checked_add(12)
        .ok_or_else(|| ContainerError::Malformed("SFNT directory offset overflow".to_owned()))?;
    let mut tables: BTreeMap<[u8; 4], Vec<Cow<'a, [u8]>>> = BTreeMap::new();
    let mut duplicate_tags: BTreeSet<[u8; 4]> = BTreeSet::new();
    let mut total_table_bytes = 0usize;

    for idx in 0..num_tables {
        let entry_off = dir_start
            .checked_add(idx.checked_mul(16).ok_or_else(|| {
                ContainerError::Malformed("SFNT table directory overflow".to_owned())
            })?)
            .ok_or_else(|| ContainerError::Malformed("SFNT entry offset overflow".to_owned()))?;
        let tag_slice = bytes
            .get(
                entry_off..entry_off.checked_add(4).ok_or_else(|| {
                    ContainerError::Malformed("SFNT tag slice overflow".to_owned())
                })?,
            )
            .ok_or_else(|| {
                ContainerError::Malformed("truncated SFNT table directory".to_owned())
            })?;
        let tag = [tag_slice[0], tag_slice[1], tag_slice[2], tag_slice[3]];
        let offset = read_u32_be(bytes, entry_off + 8)
            .ok_or_else(|| ContainerError::Malformed("truncated SFNT table offset".to_owned()))?
            as usize;
        let length = read_u32_be(bytes, entry_off + 12)
            .ok_or_else(|| ContainerError::Malformed("truncated SFNT table length".to_owned()))?
            as usize;
        if length > MAX_DECOMPRESSED_TABLE_BYTES {
            return Err(ContainerError::DecompressionBomb(format!(
                "SFNT table exceeds maximum size ({length} bytes)"
            )));
        }
        let end = offset
            .checked_add(length)
            .ok_or_else(|| ContainerError::Malformed("SFNT table span overflow".to_owned()))?;
        let data = bytes
            .get(offset..end)
            .ok_or_else(|| ContainerError::Malformed("SFNT table extends past EOF".to_owned()))?;
        total_table_bytes = total_table_bytes.saturating_add(length);
        insert_face_table(&mut tables, &mut duplicate_tags, tag, Cow::Borrowed(data));
    }

    Ok(ParsedFace {
        tables,
        duplicate_tags: duplicate_tags.into_iter().collect(),
        total_table_bytes,
    })
}

fn parse_sfnt_single(
    bytes: &[u8],
    format: FontContainerFormat,
) -> Result<ParsedContainer<'_>, ContainerError> {
    let face = parse_sfnt_face(bytes, 0)?;
    let decompressed_bytes = face.total_table_bytes.max(bytes.len());
    Ok(ParsedContainer {
        format,
        faces: vec![face],
        input_bytes: bytes.len(),
        decompressed_bytes,
        expansion_ratio: 1.0,
        bomb_detected: None,
    })
}

fn parse_ttc(bytes: &[u8]) -> Result<ParsedContainer<'_>, ContainerError> {
    let num_fonts = read_u32_be(bytes, 8)
        .ok_or_else(|| ContainerError::Malformed("truncated TTC header".to_owned()))?
        as usize;
    if num_fonts == 0 || num_fonts > MAX_TTC_FONTS {
        return Err(ContainerError::Malformed(format!(
            "invalid TTC font count: {num_fonts}"
        )));
    }
    let mut faces = Vec::with_capacity(num_fonts);
    for idx in 0..num_fonts {
        let off_pos = 12usize
            .checked_add(
                idx.checked_mul(4).ok_or_else(|| {
                    ContainerError::Malformed("TTC table offset overflow".to_owned())
                })?,
            )
            .ok_or_else(|| ContainerError::Malformed("TTC offset position overflow".to_owned()))?;
        let face_offset = read_u32_be(bytes, off_pos)
            .ok_or_else(|| ContainerError::Malformed("truncated TTC offset table".to_owned()))?
            as usize;
        faces.push(parse_sfnt_face(bytes, face_offset)?);
    }
    Ok(ParsedContainer {
        format: FontContainerFormat::TrueTypeCollection,
        faces,
        input_bytes: bytes.len(),
        decompressed_bytes: bytes.len(),
        expansion_ratio: 1.0,
        bomb_detected: None,
    })
}

fn bounded_read_to_end<R: Read>(
    mut reader: R,
    max_bytes: usize,
) -> Result<Vec<u8>, ContainerError> {
    let mut out = Vec::new();
    let mut chunk = [0u8; 16 * 1024];
    loop {
        match reader.read(&mut chunk) {
            Ok(0) => return Ok(out),
            Ok(n) => {
                if out.len().saturating_add(n) > max_bytes {
                    return Err(ContainerError::DecompressionBomb(format!(
                        "decompressed stream exceeds maximum allowed size ({max_bytes} bytes)"
                    )));
                }
                out.extend_from_slice(&chunk[..n]);
            }
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => {
                return Err(ContainerError::Malformed(format!(
                    "decompression failed: {err}"
                )));
            }
        }
    }
}

fn check_expansion_ratio(
    input_bytes: usize,
    decompressed_bytes: usize,
) -> Result<f64, ContainerError> {
    let ratio = if input_bytes == 0 {
        1.0
    } else {
        decompressed_bytes as f64 / input_bytes as f64
    };
    if decompressed_bytes > MAX_TOTAL_DECOMPRESSED_BYTES {
        return Err(ContainerError::DecompressionBomb(format!(
            "decompressed font exceeds {MAX_TOTAL_DECOMPRESSED_BYTES} bytes ({decompressed_bytes})"
        )));
    }
    if decompressed_bytes >= EXPANSION_RATIO_MIN_BYTES && ratio > MAX_EXPANSION_RATIO {
        return Err(ContainerError::DecompressionBomb(format!(
            "decompression expansion ratio {ratio:.1}x exceeds limit {MAX_EXPANSION_RATIO:.0}x"
        )));
    }
    Ok(ratio)
}

fn parse_woff1(bytes: &[u8]) -> Result<ParsedContainer<'_>, ContainerError> {
    if bytes.len() < 44 {
        return Err(ContainerError::Malformed(
            "truncated WOFF 1.0 header".to_owned(),
        ));
    }
    let num_tables = read_u16_be(bytes, 12)
        .ok_or_else(|| ContainerError::Malformed("truncated WOFF table count".to_owned()))?
        as usize;
    if num_tables == 0 || num_tables > MAX_TABLES_PER_FACE {
        return Err(ContainerError::Malformed(format!(
            "invalid WOFF 1.0 table count: {num_tables}"
        )));
    }
    let total_sfnt_size = read_u32_be(bytes, 16).unwrap_or(0) as usize;
    if total_sfnt_size > MAX_TOTAL_DECOMPRESSED_BYTES {
        return Err(ContainerError::DecompressionBomb(format!(
            "WOFF 1.0 declared SFNT size exceeds cap ({total_sfnt_size} bytes)"
        )));
    }

    let mut tables: BTreeMap<[u8; 4], Vec<Cow<'_, [u8]>>> = BTreeMap::new();
    let mut duplicate_tags: BTreeSet<[u8; 4]> = BTreeSet::new();
    let mut total_decompressed = 0usize;

    for idx in 0..num_tables {
        let entry_off =
            44usize
                .checked_add(idx.checked_mul(20).ok_or_else(|| {
                    ContainerError::Malformed("WOFF directory overflow".to_owned())
                })?)
                .ok_or_else(|| ContainerError::Malformed("WOFF entry overflow".to_owned()))?;
        let tag_slice = bytes
            .get(entry_off..entry_off + 4)
            .ok_or_else(|| ContainerError::Malformed("truncated WOFF directory".to_owned()))?;
        let tag = [tag_slice[0], tag_slice[1], tag_slice[2], tag_slice[3]];
        let offset = read_u32_be(bytes, entry_off + 4)
            .ok_or_else(|| ContainerError::Malformed("truncated WOFF offset".to_owned()))?
            as usize;
        let comp_len = read_u32_be(bytes, entry_off + 8)
            .ok_or_else(|| ContainerError::Malformed("truncated WOFF compLength".to_owned()))?
            as usize;
        let orig_len = read_u32_be(bytes, entry_off + 12)
            .ok_or_else(|| ContainerError::Malformed("truncated WOFF origLength".to_owned()))?
            as usize;

        if orig_len > MAX_DECOMPRESSED_TABLE_BYTES {
            return Err(ContainerError::DecompressionBomb(format!(
                "WOFF 1.0 table exceeds maximum decompressed size ({orig_len} bytes)"
            )));
        }
        let end = offset
            .checked_add(comp_len)
            .ok_or_else(|| ContainerError::Malformed("WOFF table span overflow".to_owned()))?;
        let raw_slice = bytes
            .get(offset..end)
            .ok_or_else(|| ContainerError::Malformed("WOFF table extends past EOF".to_owned()))?;

        let data = if comp_len < orig_len {
            let decoder = ZlibDecoder::new(raw_slice);
            let decompressed =
                bounded_read_to_end(decoder, orig_len.min(MAX_DECOMPRESSED_TABLE_BYTES))?;
            if decompressed.len() != orig_len {
                return Err(ContainerError::Malformed(format!(
                    "WOFF 1.0 decompressed length mismatch (got {}, expected {orig_len})",
                    decompressed.len()
                )));
            }
            Cow::Owned(decompressed)
        } else if comp_len == orig_len {
            Cow::Borrowed(raw_slice)
        } else {
            return Err(ContainerError::Malformed(
                "WOFF 1.0 compLength exceeds origLength".to_owned(),
            ));
        };

        total_decompressed = total_decompressed.saturating_add(data.len());
        let _ = check_expansion_ratio(bytes.len(), total_decompressed)?;
        insert_face_table(&mut tables, &mut duplicate_tags, tag, data);
    }

    let ratio = check_expansion_ratio(bytes.len(), total_decompressed)?;
    Ok(ParsedContainer {
        format: FontContainerFormat::Woff1,
        faces: vec![ParsedFace {
            tables,
            duplicate_tags: duplicate_tags.into_iter().collect(),
            total_table_bytes: total_decompressed,
        }],
        input_bytes: bytes.len(),
        decompressed_bytes: total_decompressed,
        expansion_ratio: ratio,
        bomb_detected: None,
    })
}

const WOFF2_KNOWN_TAGS: &[[u8; 4]] = &[
    *b"cmap", *b"head", *b"hhea", *b"hmtx", *b"maxp", *b"name", *b"OS/2", *b"post", *b"cvt ",
    *b"fpgm", *b"glyf", *b"loca", *b"prep", *b"CFF ", *b"VORG", *b"EBDT", *b"EBLC", *b"gasp",
    *b"hdmx", *b"kern", *b"LTSH", *b"PCLT", *b"VDMX", *b"vhea", *b"vmtx", *b"BASE", *b"GDEF",
    *b"GPOS", *b"GSUB", *b"EBSC", *b"JSTF", *b"MATH", *b"CBDT", *b"CBLC", *b"COLR", *b"CPAL",
    *b"SVG ", *b"sbix", *b"acnt", *b"avar", *b"bdat", *b"bloc", *b"bsln", *b"cvar", *b"fdsc",
    *b"feat", *b"fmtx", *b"fvar", *b"gvar", *b"hsty", *b"just", *b"lcar", *b"mort", *b"morx",
    *b"opbd", *b"prop", *b"trak", *b"Zapf", *b"Silf", *b"Glat", *b"Gloc", *b"Feat", *b"Sill",
];

fn read_uint_base128(bytes: &[u8], cursor: &mut usize) -> Result<u32, ContainerError> {
    let mut accum: u32 = 0;
    for i in 0..5 {
        let byte = *bytes
            .get(*cursor)
            .ok_or_else(|| ContainerError::Malformed("truncated WOFF2 UIntBase128".to_owned()))?;
        *cursor += 1;
        if i == 0 && byte == 0x80 {
            return Err(ContainerError::Malformed(
                "invalid WOFF2 UIntBase128 leading zero".to_owned(),
            ));
        }
        if (accum & 0xFE00_0000) != 0 {
            return Err(ContainerError::Malformed(
                "WOFF2 UIntBase128 overflow".to_owned(),
            ));
        }
        accum = (accum << 7) | u32::from(byte & 0x7F);
        if (byte & 0x80) == 0 {
            return Ok(accum);
        }
    }
    Err(ContainerError::Malformed(
        "WOFF2 UIntBase128 exceeds 5 bytes".to_owned(),
    ))
}

fn read_255_uint16(bytes: &[u8], cursor: &mut usize) -> Result<u16, ContainerError> {
    let code = *bytes
        .get(*cursor)
        .ok_or_else(|| ContainerError::Malformed("truncated WOFF2 255UInt16".to_owned()))?;
    *cursor += 1;
    match code {
        253 => {
            let val = read_u16_be(bytes, *cursor)
                .ok_or_else(|| ContainerError::Malformed("truncated WOFF2 255UInt16".to_owned()))?;
            *cursor += 2;
            Ok(val)
        }
        254 => {
            let val = *bytes
                .get(*cursor)
                .ok_or_else(|| ContainerError::Malformed("truncated WOFF2 255UInt16".to_owned()))?;
            *cursor += 1;
            Ok(u16::from(val) + 506)
        }
        255 => {
            let val = *bytes
                .get(*cursor)
                .ok_or_else(|| ContainerError::Malformed("truncated WOFF2 255UInt16".to_owned()))?;
            *cursor += 1;
            Ok(u16::from(val) + 253)
        }
        _ => Ok(u16::from(code)),
    }
}

struct Woff2DirEntry {
    tag: [u8; 4],
    stored_len: usize,
    orig_len: usize,
    transformed: bool,
}

fn parse_woff2(bytes: &[u8]) -> Result<ParsedContainer<'_>, ContainerError> {
    if bytes.len() < 48 {
        return Err(ContainerError::Malformed(
            "truncated WOFF2 header".to_owned(),
        ));
    }
    let flavor = &bytes[4..8];
    let num_tables = read_u16_be(bytes, 12)
        .ok_or_else(|| ContainerError::Malformed("truncated WOFF2 numTables".to_owned()))?
        as usize;
    if num_tables == 0 || num_tables > MAX_TABLES_PER_FACE {
        return Err(ContainerError::Malformed(format!(
            "invalid WOFF2 table count: {num_tables}"
        )));
    }
    let total_sfnt_size = read_u32_be(bytes, 16).unwrap_or(0) as usize;
    if total_sfnt_size > MAX_TOTAL_DECOMPRESSED_BYTES {
        return Err(ContainerError::DecompressionBomb(format!(
            "WOFF2 declared totalSfntSize exceeds cap ({total_sfnt_size} bytes)"
        )));
    }
    let total_compressed_size = read_u32_be(bytes, 20)
        .ok_or_else(|| ContainerError::Malformed("truncated WOFF2 compressed size".to_owned()))?
        as usize;

    let mut cursor = 48usize;
    let mut entries = Vec::with_capacity(num_tables);
    let mut expected_stream_len = 0usize;

    for _ in 0..num_tables {
        let flags = *bytes
            .get(cursor)
            .ok_or_else(|| ContainerError::Malformed("truncated WOFF2 table flags".to_owned()))?;
        cursor += 1;
        let tag_idx = (flags & 0x3F) as usize;
        let transform_version = (flags >> 6) & 0x03;

        let tag = if tag_idx == 63 {
            let raw = bytes.get(cursor..cursor + 4).ok_or_else(|| {
                ContainerError::Malformed("truncated WOFF2 custom tag".to_owned())
            })?;
            cursor += 4;
            [raw[0], raw[1], raw[2], raw[3]]
        } else {
            *WOFF2_KNOWN_TAGS.get(tag_idx).ok_or_else(|| {
                ContainerError::Malformed(format!("reserved WOFF2 known tag index: {tag_idx}"))
            })?
        };

        let orig_len = read_uint_base128(bytes, &mut cursor)? as usize;
        let is_glyf_or_loca = tag == *b"glyf" || tag == *b"loca";
        let transformed = if is_glyf_or_loca {
            transform_version != 3
        } else {
            transform_version != 0
        };
        let stored_len = if transformed {
            read_uint_base128(bytes, &mut cursor)? as usize
        } else {
            orig_len
        };
        if orig_len > MAX_DECOMPRESSED_TABLE_BYTES || stored_len > MAX_DECOMPRESSED_TABLE_BYTES {
            return Err(ContainerError::DecompressionBomb(format!(
                "WOFF2 table exceeds maximum size ({orig_len} / {stored_len} bytes)"
            )));
        }
        expected_stream_len = expected_stream_len.saturating_add(stored_len);
        if expected_stream_len > MAX_TOTAL_DECOMPRESSED_BYTES {
            return Err(ContainerError::DecompressionBomb(format!(
                "WOFF2 aggregate table size exceeds cap ({expected_stream_len} bytes)"
            )));
        }
        entries.push(Woff2DirEntry {
            tag,
            stored_len,
            orig_len,
            transformed,
        });
    }

    let mut collection_faces: Option<Vec<Vec<usize>>> = None;
    if flavor == b"ttcf" {
        if cursor + 4 > bytes.len() {
            return Err(ContainerError::Malformed(
                "truncated WOFF2 collection header".to_owned(),
            ));
        }
        cursor += 4; // version
        let num_fonts = read_255_uint16(bytes, &mut cursor)? as usize;
        if num_fonts == 0 || num_fonts > MAX_TTC_FONTS {
            return Err(ContainerError::Malformed(format!(
                "invalid WOFF2 collection font count: {num_fonts}"
            )));
        }
        let mut face_indices = Vec::with_capacity(num_fonts);
        for _ in 0..num_fonts {
            let face_table_count = read_255_uint16(bytes, &mut cursor)? as usize;
            if face_table_count > MAX_TABLES_PER_FACE {
                return Err(ContainerError::Malformed(
                    "invalid WOFF2 collection face table count".to_owned(),
                ));
            }
            if cursor + 4 > bytes.len() {
                return Err(ContainerError::Malformed(
                    "truncated WOFF2 collection face flavor".to_owned(),
                ));
            }
            cursor += 4;
            let mut indices = Vec::with_capacity(face_table_count);
            for _ in 0..face_table_count {
                let idx = read_255_uint16(bytes, &mut cursor)? as usize;
                if idx >= entries.len() {
                    return Err(ContainerError::Malformed(
                        "WOFF2 collection table index out of range".to_owned(),
                    ));
                }
                indices.push(idx);
            }
            face_indices.push(indices);
        }
        collection_faces = Some(face_indices);
    }

    let comp_end = cursor
        .checked_add(total_compressed_size)
        .ok_or_else(|| ContainerError::Malformed("WOFF2 stream span overflow".to_owned()))?;
    let comp_slice = bytes.get(cursor..comp_end).ok_or_else(|| {
        ContainerError::Malformed("WOFF2 compressed stream extends past EOF".to_owned())
    })?;

    let decompressor = brotli_decompressor::Decompressor::new(comp_slice, 4096);
    let decompressed = bounded_read_to_end(decompressor, MAX_TOTAL_DECOMPRESSED_BYTES)?;
    let ratio = check_expansion_ratio(bytes.len(), decompressed.len())?;

    let mut stream_off = 0usize;
    let mut table_slices: Vec<([u8; 4], Vec<u8>, usize)> = Vec::with_capacity(entries.len());
    for entry in &entries {
        let end = stream_off.checked_add(entry.stored_len).ok_or_else(|| {
            ContainerError::Malformed("WOFF2 decompressed table offset overflow".to_owned())
        })?;
        let slice = decompressed.get(stream_off..end).ok_or_else(|| {
            ContainerError::Malformed("WOFF2 decompressed stream shorter than directory".to_owned())
        })?;
        stream_off = end;
        let data = if entry.transformed && (entry.tag == *b"glyf" || entry.tag == *b"loca") {
            // Keep raw transformed bytes for size accounting without interpreting transformed contours.
            slice.to_vec()
        } else {
            slice.to_vec()
        };
        table_slices.push((entry.tag, data, entry.orig_len));
    }

    let faces = if let Some(face_indices) = collection_faces {
        face_indices
            .into_iter()
            .map(|indices| {
                let mut tables: BTreeMap<[u8; 4], Vec<Cow<'_, [u8]>>> = BTreeMap::new();
                let mut duplicate_tags: BTreeSet<[u8; 4]> = BTreeSet::new();
                let mut total_table_bytes = 0usize;
                for idx in indices {
                    let (tag, data, orig_len) = &table_slices[idx];
                    total_table_bytes = total_table_bytes.saturating_add(*orig_len);
                    insert_face_table(
                        &mut tables,
                        &mut duplicate_tags,
                        *tag,
                        Cow::Owned(data.clone()),
                    );
                }
                ParsedFace {
                    tables,
                    duplicate_tags: duplicate_tags.into_iter().collect(),
                    total_table_bytes,
                }
            })
            .collect()
    } else {
        let mut tables: BTreeMap<[u8; 4], Vec<Cow<'_, [u8]>>> = BTreeMap::new();
        let mut duplicate_tags: BTreeSet<[u8; 4]> = BTreeSet::new();
        let mut total_table_bytes = 0usize;
        for (tag, data, orig_len) in table_slices {
            total_table_bytes = total_table_bytes.saturating_add(orig_len);
            insert_face_table(&mut tables, &mut duplicate_tags, tag, Cow::Owned(data));
        }
        vec![ParsedFace {
            tables,
            duplicate_tags: duplicate_tags.into_iter().collect(),
            total_table_bytes,
        }]
    };

    Ok(ParsedContainer {
        format: FontContainerFormat::Woff2,
        faces,
        input_bytes: bytes.len(),
        decompressed_bytes: decompressed
            .len()
            .max(total_sfnt_size.min(MAX_TOTAL_DECOMPRESSED_BYTES)),
        expansion_ratio: ratio,
        bomb_detected: None,
    })
}
