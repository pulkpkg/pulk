#![allow(clippy::disallowed_methods)] // Test fixture builders copy synthetic font byte slices

use std::{
    io::Write,
    path::{Path, PathBuf},
    process::Command,
    sync::atomic::{AtomicU64, Ordering},
};

use flate2::{
    Compression,
    write::{DeflateEncoder, GzEncoder, ZlibEncoder},
};
use http_body_util::{BodyExt, combinators::BoxBody};
use hudsucker::{
    Body, Error as HudsuckerError,
    hyper::{
        Response, StatusCode,
        body::{Body as HttpBody, Bytes, Frame},
        header,
    },
};
use pulk_guard::{
    font_inspector::{
        FontVerdict,
        archive::{first_blocking_font, inspect_response_payload},
        container::FontContainerFormat,
        format_human_report, inspect_font_bytes, inspect_font_file,
    },
    proxy::{inspect_http_response, inspect_http_response_for_url},
};

fn write_u16(buf: &mut Vec<u8>, v: u16) {
    buf.extend_from_slice(&v.to_be_bytes());
}

fn write_u32(buf: &mut Vec<u8>, v: u32) {
    buf.extend_from_slice(&v.to_be_bytes());
}

fn build_sfnt(flavor: [u8; 4], tables: &[([u8; 4], &[u8])]) -> Vec<u8> {
    let mut sorted: Vec<([u8; 4], &[u8])> = tables.to_vec();
    sorted.sort_by_key(|(tag, _)| *tag);
    let num_tables = sorted.len() as u16;
    let header_len = 12 + sorted.len() * 16;
    let mut out = Vec::new();
    out.extend_from_slice(&flavor);
    write_u16(&mut out, num_tables);
    write_u16(&mut out, 0);
    write_u16(&mut out, 0);
    write_u16(&mut out, 0);

    let mut offset = header_len;
    let mut padded_tables: Vec<Vec<u8>> = Vec::new();
    for (tag, data) in &sorted {
        out.extend_from_slice(tag);
        write_u32(&mut out, 0); // checksum
        write_u32(&mut out, offset as u32);
        write_u32(&mut out, data.len() as u32);
        let mut padded = data.to_vec();
        while !padded.len().is_multiple_of(4) {
            padded.push(0);
        }
        offset += padded.len();
        padded_tables.push(padded);
    }
    for padded in padded_tables {
        out.extend_from_slice(&padded);
    }
    out
}

fn build_maxp(num_glyphs: u16) -> Vec<u8> {
    let mut out = Vec::new();
    write_u32(&mut out, 0x0001_0000);
    write_u16(&mut out, num_glyphs);
    out
}

fn build_cmap_format12(start_char: u32, end_char: u32, start_glyph: u32) -> Vec<u8> {
    let mut out = Vec::new();
    write_u16(&mut out, 0); // version
    write_u16(&mut out, 1); // numTables
    write_u16(&mut out, 3); // platformID
    write_u16(&mut out, 10); // encodingID
    write_u32(&mut out, 12); // subtable offset

    // Format 12 subtable (28 bytes)
    write_u16(&mut out, 12); // format
    write_u16(&mut out, 0); // reserved
    write_u32(&mut out, 28); // length
    write_u32(&mut out, 0); // language
    write_u32(&mut out, 1); // numGroups
    write_u32(&mut out, start_char);
    write_u32(&mut out, end_char);
    write_u32(&mut out, start_glyph);
    out
}

fn build_svg_table(doc_bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    write_u16(&mut out, 0); // version
    write_u32(&mut out, 10); // svgDocumentListOffset
    write_u32(&mut out, 0); // reserved
    // SVGDocumentList at offset 10
    write_u16(&mut out, 1); // numEntries
    write_u16(&mut out, 1); // startGlyphID
    write_u16(&mut out, 1); // endGlyphID
    write_u32(&mut out, 14); // svgDocOffset relative to doc list (2 + 12 = 14)
    write_u32(&mut out, doc_bytes.len() as u32);
    out.extend_from_slice(doc_bytes);
    out
}

fn build_woff1(tables: &[([u8; 4], &[u8])]) -> Vec<u8> {
    let mut compressed_entries: Vec<([u8; 4], Vec<u8>, usize)> = Vec::new();
    let mut total_sfnt_size = 12 + tables.len() * 16;
    for (tag, data) in tables {
        let mut encoder = ZlibEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(data).unwrap();
        let comp = encoder.finish().unwrap();
        let stored = if comp.len() < data.len() {
            comp
        } else {
            data.to_vec()
        };
        total_sfnt_size += data.len().div_ceil(4) * 4;
        compressed_entries.push((*tag, stored, data.len()));
    }

    let dir_end = 44 + tables.len() * 20;
    let mut body = Vec::new();
    let mut dir = Vec::new();
    for (tag, stored, orig_len) in &compressed_entries {
        let offset = dir_end + body.len();
        dir.extend_from_slice(tag);
        write_u32(&mut dir, offset as u32);
        write_u32(&mut dir, stored.len() as u32);
        write_u32(&mut dir, *orig_len as u32);
        write_u32(&mut dir, 0);
        body.extend_from_slice(stored);
        while !body.len().is_multiple_of(4) {
            body.push(0);
        }
    }

    let total_len = dir_end + body.len();
    let mut out = Vec::new();
    out.extend_from_slice(b"wOFF");
    out.extend_from_slice(b"\x00\x01\x00\x00");
    write_u32(&mut out, total_len as u32);
    write_u16(&mut out, tables.len() as u16);
    write_u16(&mut out, 0);
    write_u32(&mut out, total_sfnt_size as u32);
    write_u16(&mut out, 1);
    write_u16(&mut out, 0);
    write_u32(&mut out, 0);
    write_u32(&mut out, 0);
    write_u32(&mut out, 0);
    write_u32(&mut out, 0);
    write_u32(&mut out, 0);
    out.extend_from_slice(&dir);
    out.extend_from_slice(&body);
    out
}

fn push_uint_base128(out: &mut Vec<u8>, value: u32) {
    let mut tmp = Vec::new();
    let mut v = value;
    tmp.push((v & 0x7F) as u8);
    v >>= 7;
    while v > 0 {
        tmp.push(((v & 0x7F) as u8) | 0x80);
        v >>= 7;
    }
    tmp.reverse();
    out.extend_from_slice(&tmp);
}

fn build_woff2(tables: &[([u8; 4], &[u8])]) -> Vec<u8> {
    let mut dir = Vec::new();
    let mut raw_stream = Vec::new();
    let mut total_sfnt_size = 12 + tables.len() * 16;

    for (tag, data) in tables {
        // Use tag_idx = 63 (arbitrary 4-byte tag) and transform_version = 0 (untransformed)
        // except for glyf/loca which we do not pass here.
        dir.push(63u8);
        dir.extend_from_slice(tag);
        push_uint_base128(&mut dir, data.len() as u32);
        raw_stream.extend_from_slice(data);
        total_sfnt_size += data.len().div_ceil(4) * 4;
    }

    let mut comp_stream = Vec::new();
    {
        let mut writer = brotli::CompressorWriter::new(&mut comp_stream, 4096, 4, 22);
        writer.write_all(&raw_stream).unwrap();
    }

    let total_len = 48 + dir.len() + comp_stream.len();
    let mut out = Vec::new();
    out.extend_from_slice(b"wOF2");
    out.extend_from_slice(b"\x00\x01\x00\x00");
    write_u32(&mut out, total_len as u32);
    write_u16(&mut out, tables.len() as u16);
    write_u16(&mut out, 0);
    write_u32(&mut out, total_sfnt_size as u32);
    write_u32(&mut out, comp_stream.len() as u32);
    write_u16(&mut out, 1);
    write_u16(&mut out, 0);
    write_u32(&mut out, 0);
    write_u32(&mut out, 0);
    write_u32(&mut out, 0);
    write_u32(&mut out, 0);
    write_u32(&mut out, 0);
    out.extend_from_slice(&dir);
    out.extend_from_slice(&comp_stream);
    out
}

/// Builds a synthetic GSUB table with a single feature referencing a list of
/// lookups wrapped in LookupType 7 (`ExtensionSubst`) pointing to inner types
/// 2 (MultipleSubst), 5 (ContextSubst), 6 (ChainContextSubst), and 8 (ReverseChain).
fn build_gsub_with_ext7(
    feature_tag: [u8; 4],
    inner_types: &[u16],
    rule_count_per_lookup: u16,
) -> Vec<u8> {
    let mut out = Vec::new();
    // Header (10 bytes)
    write_u16(&mut out, 1); // major
    write_u16(&mut out, 0); // minor
    write_u16(&mut out, 10); // scriptListOffset (empty 2 bytes)
    write_u16(&mut out, 12); // featureListOffset

    let feature_table_len = 2 + 6 + 4 + inner_types.len() * 2;
    let lookup_list_off = 12 + feature_table_len;
    write_u16(&mut out, lookup_list_off as u16);

    // ScriptList at 10 (2 bytes)
    write_u16(&mut out, 0);

    // FeatureList at 12
    write_u16(&mut out, 1); // featureCount
    out.extend_from_slice(&feature_tag);
    write_u16(&mut out, 8); // offset relative to FeatureList (2 + 6 = 8)
    // Feature table
    write_u16(&mut out, 0); // featureParams
    write_u16(&mut out, inner_types.len() as u16); // lookupIndexCount
    for i in 0..inner_types.len() {
        write_u16(&mut out, i as u16);
    }

    assert_eq!(out.len(), lookup_list_off);
    // LookupList
    write_u16(&mut out, inner_types.len() as u16);
    let lookup_offsets_pos = out.len();
    for _ in inner_types {
        write_u16(&mut out, 0); // placeholder
    }

    for (idx, &inner_type) in inner_types.iter().enumerate() {
        let lookup_start = out.len();
        let rel = (lookup_start - lookup_list_off) as u16;
        out[lookup_offsets_pos + idx * 2..lookup_offsets_pos + idx * 2 + 2]
            .copy_from_slice(&rel.to_be_bytes());

        // Lookup header (type 7, flag 0, subtableCount 1, subtableOffset = 8)
        write_u16(&mut out, 7);
        write_u16(&mut out, 0);
        write_u16(&mut out, 1);
        write_u16(&mut out, 8);

        // ExtensionSubst Format 1 at lookup_start + 8 (8 bytes)
        write_u16(&mut out, 1); // substFormat
        write_u16(&mut out, inner_type); // extensionLookupType
        write_u32(&mut out, 8); // extensionOffset relative to ext subtable

        // Inner subtable right after ExtensionSubst
        match inner_type {
            2 => {
                // MultipleSubst fmt 1: format=1, coverage=0, sequenceCount=rule_count_per_lookup
                write_u16(&mut out, 1);
                write_u16(&mut out, 0);
                write_u16(&mut out, rule_count_per_lookup);
            }
            5 => {
                // ContextSubst fmt 1: format=1, coverage=0, subRuleSetCount=1, offset=8 -> ruleCount
                write_u16(&mut out, 1);
                write_u16(&mut out, 0);
                write_u16(&mut out, 1);
                write_u16(&mut out, 8);
                write_u16(&mut out, rule_count_per_lookup);
            }
            6 => {
                // ChainContextSubst fmt 1: format=1, coverage=0, chainSubRuleSetCount=1, offset=8 -> ruleCount
                write_u16(&mut out, 1);
                write_u16(&mut out, 0);
                write_u16(&mut out, 1);
                write_u16(&mut out, 8);
                write_u16(&mut out, rule_count_per_lookup);
            }
            8 => {
                // ReverseChainSingleSubst fmt 1: format=1, coverage=0, backCount=0, lookCount=0, glyphCount
                write_u16(&mut out, 1);
                write_u16(&mut out, 0);
                write_u16(&mut out, 0);
                write_u16(&mut out, 0);
                write_u16(&mut out, rule_count_per_lookup);
            }
            _ => {
                write_u16(&mut out, 1);
                write_u16(&mut out, 0);
            }
        }
    }

    out
}

fn build_tar_gz_with_entry(entry_name: &str, payload: &[u8]) -> Vec<u8> {
    let mut tar = Vec::new();
    let mut header = [0u8; 512];
    header[..entry_name.len()].copy_from_slice(entry_name.as_bytes());
    header[100..107].copy_from_slice(b"0000644");
    let size_oct = format!("{:011o}", payload.len());
    header[124..135].copy_from_slice(size_oct.as_bytes());
    header[156] = b'0';
    header[257..263].copy_from_slice(b"ustar\0");
    header[263..265].copy_from_slice(b"00");
    // Fill checksum
    header[148..156].fill(b' ');
    let sum: u32 = header.iter().map(|&b| u32::from(b)).sum();
    let sum_str = format!("{sum:06o}\0 ");
    header[148..156].copy_from_slice(sum_str.as_bytes());

    tar.extend_from_slice(&header);
    tar.extend_from_slice(payload);
    while !tar.len().is_multiple_of(512) {
        tar.push(0);
    }
    tar.extend_from_slice(&[0u8; 1024]);

    let mut gz = GzEncoder::new(Vec::new(), Compression::default());
    gz.write_all(&tar).unwrap();
    gz.finish().unwrap()
}

fn build_zip_with_entry(entry_name: &str, payload: &[u8], deflate: bool) -> Vec<u8> {
    let (method, data) = if deflate {
        let mut enc = DeflateEncoder::new(Vec::new(), Compression::default());
        enc.write_all(payload).unwrap();
        (8u16, enc.finish().unwrap())
    } else {
        (0u16, payload.to_vec())
    };
    let name_bytes = entry_name.as_bytes();
    let mut zip = Vec::new();
    // Local file header
    zip.extend_from_slice(b"PK\x03\x04");
    zip.extend_from_slice(&20u16.to_le_bytes());
    zip.extend_from_slice(&0u16.to_le_bytes());
    zip.extend_from_slice(&method.to_le_bytes());
    zip.extend_from_slice(&0u16.to_le_bytes());
    zip.extend_from_slice(&0u16.to_le_bytes());
    zip.extend_from_slice(&0u32.to_le_bytes());
    zip.extend_from_slice(&(data.len() as u32).to_le_bytes());
    zip.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    zip.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
    zip.extend_from_slice(&0u16.to_le_bytes());
    zip.extend_from_slice(name_bytes);
    zip.extend_from_slice(&data);

    let cd_offset = zip.len() as u32;
    // Central directory header
    zip.extend_from_slice(b"PK\x01\x02");
    zip.extend_from_slice(&20u16.to_le_bytes());
    zip.extend_from_slice(&20u16.to_le_bytes());
    zip.extend_from_slice(&0u16.to_le_bytes());
    zip.extend_from_slice(&method.to_le_bytes());
    zip.extend_from_slice(&0u16.to_le_bytes());
    zip.extend_from_slice(&0u16.to_le_bytes());
    zip.extend_from_slice(&0u32.to_le_bytes());
    zip.extend_from_slice(&(data.len() as u32).to_le_bytes());
    zip.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    zip.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
    zip.extend_from_slice(&0u16.to_le_bytes());
    zip.extend_from_slice(&0u16.to_le_bytes());
    zip.extend_from_slice(&0u16.to_le_bytes());
    zip.extend_from_slice(&0u16.to_le_bytes());
    zip.extend_from_slice(&0u32.to_le_bytes());
    zip.extend_from_slice(&0u32.to_le_bytes()); // local header offset = 0
    zip.extend_from_slice(name_bytes);
    let cd_size = zip.len() as u32 - cd_offset;

    // EOCD
    zip.extend_from_slice(b"PK\x05\x06");
    zip.extend_from_slice(&0u16.to_le_bytes());
    zip.extend_from_slice(&0u16.to_le_bytes());
    zip.extend_from_slice(&1u16.to_le_bytes());
    zip.extend_from_slice(&1u16.to_le_bytes());
    zip.extend_from_slice(&cd_size.to_le_bytes());
    zip.extend_from_slice(&cd_offset.to_le_bytes());
    zip.extend_from_slice(&0u16.to_le_bytes());
    zip
}

fn temp_font_path(label: &str) -> PathBuf {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let id = COUNTER.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!(
        "pulk-guard-font-test-{label}-{}-{id}.ttf",
        std::process::id()
    ))
}

#[test]
fn allows_benign_sfnt_woff1_and_woff2_fonts() {
    let maxp = build_maxp(100);
    let cmap = build_cmap_format12(0x41, 0x9A, 1);
    let head = [0u8; 54];
    let tables: &[([u8; 4], &[u8])] = &[(*b"cmap", &cmap), (*b"head", &head), (*b"maxp", &maxp)];

    for (bytes, expected_fmt) in [
        (
            build_sfnt(*b"\x00\x01\x00\x00", tables),
            FontContainerFormat::SfntTrueType,
        ),
        (
            build_sfnt(*b"OTTO", tables),
            FontContainerFormat::SfntOpenTypeCff,
        ),
        (build_woff1(tables), FontContainerFormat::Woff1),
        (build_woff2(tables), FontContainerFormat::Woff2),
    ] {
        let report = inspect_font_bytes(&bytes).expect("benign font parses");
        assert_eq!(report.container, expected_fmt);
        assert_eq!(report.verdict, FontVerdict::Allow);
        assert!(report.findings.is_empty());
        assert_eq!(report.glyph_mapping.num_glyphs, 100);
        assert_eq!(report.glyph_mapping.mapped_glyphs, 90);
        assert!(report.glyph_mapping.unmapped_glyph_ratio < 0.15);
    }
}

#[test]
fn blocks_wasm_table_across_containers_and_ttc() {
    let maxp = build_maxp(16);
    let cmap = build_cmap_format12(0x41, 0x4A, 1);
    let wasm = b"\x00asm\x01\x00\x00\x00";
    let tables: &[([u8; 4], &[u8])] = &[(*b"Wasm", wasm), (*b"cmap", &cmap), (*b"maxp", &maxp)];

    for bytes in [
        build_sfnt(*b"\x00\x01\x00\x00", tables),
        build_woff1(tables),
        build_woff2(tables),
    ] {
        let report = inspect_font_bytes(&bytes).expect("wasm font parses");
        assert_eq!(report.verdict, FontVerdict::Block);
        assert!(report.has_wasm_table);
        assert_eq!(report.wasm_bytes, wasm.len());
        assert!(report.findings.iter().any(|f| f.code == "wasm_table"));
    }

    // TrueType Collection containing one benign face and one Wasm face.
    let face0 = build_sfnt(
        *b"\x00\x01\x00\x00",
        &[(*b"cmap", &cmap), (*b"maxp", &maxp)],
    );
    let face1 = build_sfnt(*b"\x00\x01\x00\x00", tables);
    let mut ttc = Vec::new();
    ttc.extend_from_slice(b"ttcf");
    write_u32(&mut ttc, 0x0001_0000);
    write_u32(&mut ttc, 2); // numFonts
    let off0 = 20u32;
    let off1 = off0 + face0.len() as u32;
    write_u32(&mut ttc, off0);
    write_u32(&mut ttc, off1);
    // Adjust absolute table offsets inside each SFNT face when embedded in TTC
    let rebase = |mut face: Vec<u8>, base: u32| {
        let count = u16::from_be_bytes([face[4], face[5]]) as usize;
        for i in 0..count {
            let pos = 12 + i * 16 + 8;
            let orig = u32::from_be_bytes([face[pos], face[pos + 1], face[pos + 2], face[pos + 3]]);
            face[pos..pos + 4].copy_from_slice(&(orig + base).to_be_bytes());
        }
        face
    };
    ttc.extend_from_slice(&rebase(face0, off0));
    ttc.extend_from_slice(&rebase(face1, off1));

    let report = inspect_font_bytes(&ttc).expect("TTC parses");
    assert_eq!(report.container, FontContainerFormat::TrueTypeCollection);
    assert_eq!(report.face_count, 2);
    assert_eq!(report.verdict, FontVerdict::Block);
    assert!(report.has_wasm_table);
}

#[test]
fn blocks_malicious_svg_variants_and_allows_static_svg() {
    let maxp = build_maxp(10);
    let cmap = build_cmap_format12(0x41, 0x48, 1);

    let static_svg = build_svg_table(
        br#"<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><path d="M0 0h10v10z"/></svg>"#,
    );
    let benign = build_sfnt(
        *b"\x00\x01\x00\x00",
        &[
            (*b"SVG ", &static_svg),
            (*b"cmap", &cmap),
            (*b"maxp", &maxp),
        ],
    );
    let benign_report = inspect_font_bytes(&benign).unwrap();
    assert_eq!(benign_report.verdict, FontVerdict::Allow);
    assert!(benign_report.svg.present);
    assert!(!benign_report.svg.has_external_ref);

    let vectors: &[(&[u8], &str)] = &[
        (b"<svg><script>alert(1)</script></svg>", "svg_script"),
        (b"<svg onload=\"fetch('/')\"/>", "svg_event_handler"),
        (
            b"<svg><foreignObject><div>x</div></foreignObject></svg>",
            "svg_foreign_object",
        ),
        (
            b"<svg><a href=\"javascript:alert(1)\"/></svg>",
            "svg_javascript_uri",
        ),
        (
            b"<svg><image href=\"https://evil.example/beacon.png\"/></svg>",
            "svg_external_ref",
        ),
        (
            b"<svg style=\"fill:url(https://evil.example/a)\"/>",
            "svg_external_ref",
        ),
    ];

    for (doc, expected_code) in vectors {
        let svg_tbl = build_svg_table(doc);
        let sfnt = build_sfnt(
            *b"\x00\x01\x00\x00",
            &[(*b"SVG ", &svg_tbl), (*b"cmap", &cmap), (*b"maxp", &maxp)],
        );
        let report = inspect_font_bytes(&sfnt).unwrap();
        assert_eq!(
            report.verdict,
            FontVerdict::Block,
            "failed for {expected_code}"
        );
        assert!(
            report.findings.iter().any(|f| f.code == *expected_code),
            "expected {expected_code} in {:?}",
            report.findings
        );
    }

    // Gzipped SVG document containing <script>
    let mut gz = GzEncoder::new(Vec::new(), Compression::default());
    gz.write_all(b"<svg><script>1</script></svg>").unwrap();
    let gz_doc = gz.finish().unwrap();
    let svg_tbl = build_svg_table(&gz_doc);
    let sfnt = build_sfnt(
        *b"\x00\x01\x00\x00",
        &[(*b"SVG ", &svg_tbl), (*b"cmap", &cmap), (*b"maxp", &maxp)],
    );
    let report = inspect_font_bytes(&sfnt).unwrap();
    assert_eq!(report.verdict, FontVerdict::Block);
    assert!(report.svg.has_script);
}

#[test]
fn unwraps_gsub_extension_subst_and_detects_required_vs_optional_and_colr_highlighter() {
    let maxp = build_maxp(400);
    let cmap = build_cmap_format12(0x20, 0x7E, 1); // 95 mapped out of 399 -> ~76% unmapped
    let gsub_ccmp = build_gsub_with_ext7(*b"ccmp", &[2, 5, 6, 8], 10);
    let pad = vec![0u8; 4096];
    let sfnt = build_sfnt(
        *b"\x00\x01\x00\x00",
        &[
            (*b"GSUB", &gsub_ccmp),
            (*b"cmap", &cmap),
            (*b"glyf", &pad),
            (*b"maxp", &maxp),
        ],
    );
    let report = inspect_font_bytes(&sfnt).unwrap();
    assert_eq!(report.verdict, FontVerdict::Review);
    assert_eq!(report.gsub.extension_wrapper_count, 4);
    assert!(report.gsub.has_multiple_subst);
    assert!(report.gsub.has_context_subst);
    assert!(report.gsub.has_chain_context_subst);
    assert!(report.gsub.has_reverse_chain_subst);
    assert_eq!(report.gsub.required_active_lookup_features, vec!["ccmp"]);
    assert!(report.gsub.optional_active_lookup_features.is_empty());
    assert!(report.gsub.estimated_rule_count >= 40);
    assert!(
        report
            .findings
            .iter()
            .any(|f| f.code == "gsub_required_active_shaping")
    );

    // Optional `calt` + COLR/CPAL + high unmapped glyph ratio (syntax highlighter pattern)
    let gsub_calt = build_gsub_with_ext7(*b"calt", &[6], 4);
    let colr = [0, 1, 0, 0, 0, 0, 0, 0]; // COLR v1
    let cpal = [0, 0, 0, 8, 0, 1, 0, 8]; // 8 entries, 1 palette
    let sfnt_colr = build_sfnt(
        *b"\x00\x01\x00\x00",
        &[
            (*b"COLR", &colr),
            (*b"CPAL", &cpal),
            (*b"GSUB", &gsub_calt),
            (*b"cmap", &cmap),
            (*b"glyf", &pad),
            (*b"maxp", &maxp),
        ],
    );
    let colr_report = inspect_font_bytes(&sfnt_colr).unwrap();
    assert_eq!(colr_report.verdict, FontVerdict::Review);
    assert!(colr_report.color.has_colr);
    assert_eq!(colr_report.color.colr_version, Some(1));
    assert!(colr_report.color.has_cpal);
    assert_eq!(colr_report.color.cpal_entries, Some(8));
    assert_eq!(
        colr_report.gsub.optional_active_lookup_features,
        vec!["calt"]
    );
    assert!(colr_report.gsub.required_active_lookup_features.is_empty());
    assert!(
        colr_report
            .findings
            .iter()
            .any(|f| f.code == "colr_active_shaping_unmapped_glyphs")
    );
}

#[test]
fn detects_state_machine_tables_and_decompression_bombs() {
    let maxp = build_maxp(100);
    let cmap = build_cmap_format12(0x41, 0x5A, 1); // high unmapped ratio
    let mut morx = vec![0u8; 16];
    morx[4..8].copy_from_slice(&3u32.to_be_bytes());
    let mut silf = vec![0u8; 16];
    silf[0..2].copy_from_slice(&3u16.to_be_bytes());
    silf[8..10].copy_from_slice(&2u16.to_be_bytes());

    let sfnt = build_sfnt(
        *b"\x00\x01\x00\x00",
        &[
            (*b"Silf", &silf),
            (*b"cmap", &cmap),
            (*b"maxp", &maxp),
            (*b"morx", &morx),
        ],
    );
    let report = inspect_font_bytes(&sfnt).unwrap();
    assert!(report.state_machines.has_morx);
    assert_eq!(report.state_machines.morx_chains, 3);
    assert!(report.state_machines.has_silf);
    assert_eq!(report.state_machines.silf_subtables, 2);
    assert_eq!(report.verdict, FontVerdict::Review);

    // Crafted WOFF1 declaring a 100 MiB table (decompression bomb)
    let mut bomb = vec![0u8; 64];
    bomb[0..4].copy_from_slice(b"wOFF");
    bomb[12..14].copy_from_slice(&1u16.to_be_bytes());
    bomb[16..20].copy_from_slice(&(100u32 * 1024 * 1024).to_be_bytes());
    let bomb_report = inspect_font_bytes(&bomb).unwrap();
    assert_eq!(bomb_report.verdict, FontVerdict::Block);
    assert!(
        bomb_report
            .findings
            .iter()
            .any(|f| f.code == "decompression_bomb")
    );
}

#[tokio::test]
async fn archive_and_proxy_response_inspection_blocks_malicious_fonts() {
    let maxp = build_maxp(10);
    let cmap = build_cmap_format12(0x41, 0x48, 1);
    let benign_font = build_sfnt(
        *b"\x00\x01\x00\x00",
        &[(*b"cmap", &cmap), (*b"maxp", &maxp)],
    );
    let evil_font = build_sfnt(
        *b"\x00\x01\x00\x00",
        &[
            (*b"Wasm", b"\x00asm\x01\x00\x00\x00"),
            (*b"cmap", &cmap),
            (*b"maxp", &maxp),
        ],
    );

    // .tgz containing evil font
    let tgz = build_tar_gz_with_entry("package/assets/evil.ttf", &evil_font);
    let tgz_results = inspect_response_payload(&tgz, Some("application/gzip"));
    assert!(first_blocking_font(&tgz_results).is_some());

    // .zip (deflated) containing evil font
    let zip = build_zip_with_entry("dist/fonts/evil.ttf", &evil_font, true);
    let zip_results = inspect_response_payload(&zip, Some("application/zip"));
    assert!(first_blocking_font(&zip_results).is_some());

    // Proxy response handler blocks evil .tgz and direct evil font, allows benign font & JSON
    let evil_res = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/gzip")
        .body(Body::from(tgz))
        .unwrap();
    let inspected_evil = inspect_http_response(evil_res).await;
    assert_eq!(inspected_evil.status(), StatusCode::FORBIDDEN);
    assert_eq!(
        inspected_evil.headers().get("x-pulk-guard").unwrap(),
        "blocked"
    );

    let benign_res = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "font/ttf")
        .body(Body::from(benign_font))
        .unwrap();
    let inspected_benign = inspect_http_response(benign_res).await;
    assert_eq!(inspected_benign.status(), StatusCode::OK);

    let json_res = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(r#"{"name":"demo"}"#))
        .unwrap();
    let inspected_json = inspect_http_response(json_res).await;
    assert_eq!(inspected_json.status(), StatusCode::OK);
}

#[test]
fn inspects_real_pulk_mono_masked_and_cli_subcommand() {
    let repo_root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap();
    let masked_font = repo_root.join("assets/fonts/pulk-mono-masked/PulkMonoMasked[wght].ttf");
    assert!(masked_font.is_file(), "expected {}", masked_font.display());

    let report = inspect_font_file(&masked_font).expect("PulkMonoMasked parses");
    assert_eq!(report.container, FontContainerFormat::SfntTrueType);
    assert_eq!(
        report.sha256,
        "dd892f371761449a471e46c6c4b356579218e0c666bd523a489aac2fcb5e8caf"
    );
    assert!(!report.has_wasm_table);
    assert!(!report.svg.present);
    assert!(report.gsub.present);
    assert!(report.gsub.byte_ratio > 0.40);
    assert!(report.gsub.extension_wrapper_count > 0);
    assert!(report.gsub.has_chain_context_subst);
    assert!(
        report
            .gsub
            .required_active_lookup_features
            .iter()
            .any(|f| f == "ccmp")
    );
    assert_eq!(report.verdict, FontVerdict::Review);

    // Run `pulk-guard inspect-font --json` CLI binary
    let bin = env!("CARGO_BIN_EXE_pulk-guard");
    let out = Command::new(bin)
        .args(["inspect-font", "--json"])
        .arg(&masked_font)
        .output()
        .expect("run pulk-guard inspect-font");
    assert_eq!(out.status.code(), Some(0));
    let parsed: serde_json::Value = serde_json::from_slice(&out.stdout).expect("valid JSON");
    assert_eq!(parsed["verdict"], "review");
    assert_eq!(parsed["gsub"]["hasChainContextSubst"], true);

    // Blocking font exits with code 2
    let evil_path = temp_font_path("cli-wasm");
    let maxp = build_maxp(10);
    let cmap = build_cmap_format12(0x41, 0x48, 1);
    let evil = build_sfnt(
        *b"\x00\x01\x00\x00",
        &[
            (*b"Wasm", b"\x00asm\x01\x00\x00\x00"),
            (*b"cmap", &cmap),
            (*b"maxp", &maxp),
        ],
    );
    std::fs::write(&evil_path, &evil).unwrap();
    let evil_out = Command::new(bin)
        .args(["inspect-font", "--json"])
        .arg(&evil_path)
        .output()
        .expect("run pulk-guard inspect-font on wasm font");
    let _ = std::fs::remove_file(&evil_path);
    assert_eq!(evil_out.status.code(), Some(2));
    let evil_json: serde_json::Value = serde_json::from_slice(&evil_out.stdout).unwrap();
    assert_eq!(evil_json["verdict"], "block");
    assert_eq!(evil_json["hasWasmTable"], true);

    // Edge cases: empty / garbage bytes return Err without panicking
    assert!(inspect_font_bytes(&[]).is_err());
    assert!(inspect_font_bytes(b"not a font at all").is_err());

    // CLI --help exits 0 and unknown flags exit 1
    let help_out = Command::new(bin)
        .args(["inspect-font", "--help"])
        .output()
        .expect("run inspect-font --help");
    assert_eq!(help_out.status.code(), Some(0));

    let bad_flag_out = Command::new(bin)
        .args(["inspect-font", "--unknown-flag"])
        .arg(&masked_font)
        .output()
        .expect("run inspect-font --unknown-flag");
    assert_eq!(bad_flag_out.status.code(), Some(1));
}

#[test]
fn decodes_woff2_known_tag_indices_44_to_62_accurately() {
    let maxp = build_maxp(100);
    let cmap = build_cmap_format12(0x41, 0x5A, 1);
    let mut morx = vec![0u8; 16];
    morx[4..8].copy_from_slice(&2u32.to_be_bytes());
    let mut silf = vec![0u8; 16];
    silf[0..2].copy_from_slice(&3u16.to_be_bytes());
    silf[8..10].copy_from_slice(&4u16.to_be_bytes());
    let fvar = [0u8; 16];
    let sill = [0u8; 8];

    // Build WOFF2 using W3C known tag indices:
    // 0 = cmap, 4 = maxp, 47 = fvar, 53 = morx, 58 = Silf, 62 = Sill
    let known_entries: &[(u8, &[u8])] = &[
        (0, &cmap),
        (4, &maxp),
        (47, &fvar),
        (53, &morx),
        (58, &silf),
        (62, &sill),
    ];
    let mut dir = Vec::new();
    let mut raw_stream = Vec::new();
    let mut total_sfnt_size = 12 + known_entries.len() * 16;
    for &(tag_idx, data) in known_entries {
        dir.push(tag_idx);
        push_uint_base128(&mut dir, data.len() as u32);
        raw_stream.extend_from_slice(data);
        total_sfnt_size += data.len().div_ceil(4) * 4;
    }
    let mut comp_stream = Vec::new();
    {
        let mut writer = brotli::CompressorWriter::new(&mut comp_stream, 4096, 4, 22);
        writer.write_all(&raw_stream).unwrap();
    }
    let total_len = 48 + dir.len() + comp_stream.len();
    let mut woff2 = Vec::new();
    woff2.extend_from_slice(b"wOF2");
    woff2.extend_from_slice(b"\x00\x01\x00\x00");
    write_u32(&mut woff2, total_len as u32);
    write_u16(&mut woff2, known_entries.len() as u16);
    write_u16(&mut woff2, 0);
    write_u32(&mut woff2, total_sfnt_size as u32);
    write_u32(&mut woff2, comp_stream.len() as u32);
    write_u16(&mut woff2, 1);
    write_u16(&mut woff2, 0);
    for _ in 0..5 {
        write_u32(&mut woff2, 0);
    }
    woff2.extend_from_slice(&dir);
    woff2.extend_from_slice(&comp_stream);

    let report = inspect_font_bytes(&woff2).expect("WOFF2 with known tags 47/53/58/62 parses");
    assert!(report.tables.contains(&"fvar".to_owned()));
    assert!(report.tables.contains(&"morx".to_owned()));
    assert!(report.tables.contains(&"Silf".to_owned()));
    assert!(report.tables.contains(&"Sill".to_owned()));
    assert!(report.state_machines.has_morx);
    assert_eq!(report.state_machines.morx_chains, 2);
    assert!(report.state_machines.has_silf);
    assert_eq!(report.state_machines.silf_subtables, 4);
}

#[test]
fn blocks_obfuscated_svg_vectors_and_gzipped_svg_bomb() {
    let maxp = build_maxp(10);
    let cmap = build_cmap_format12(0x41, 0x48, 1);

    let utf16_script: Vec<u8> = {
        let mut out = vec![0xFF, 0xFE];
        for unit in "<svg><script>alert(1)</script></svg>".encode_utf16() {
            out.extend_from_slice(&unit.to_le_bytes());
        }
        out
    };

    let vectors: Vec<(&[u8], &str)> = vec![
        (
            b"<svg><a href=\"&#x6a;avascript:alert(1)\"/></svg>",
            "svg_javascript_uri",
        ),
        (
            b"<svg><a href=\"java&#x09;script:alert(1)\"/></svg>",
            "svg_javascript_uri",
        ),
        (
            b"<svg><image href=\"&#104;ttps://evil.example/b.png\"/></svg>",
            "svg_external_ref",
        ),
        (
            b"<svg xmlns:s=\"http://www.w3.org/2000/svg\"><s:script>alert(1)</s:script></svg>",
            "svg_script",
        ),
        (
            b"<svg xmlns:x=\"http://www.w3.org/2000/svg\"><x:foreignObject/></svg>",
            "svg_foreign_object",
        ),
        (b"<svg id=\"1\"onload=\"alert(1)\"/>", "svg_event_handler"),
        (
            b"<svg><style>@import \"https://evil.example/a.css\";</style></svg>",
            "svg_external_ref",
        ),
        (
            b"<!DOCTYPE svg SYSTEM \"https://evil.example/x.dtd\"><svg/>",
            "svg_external_ref",
        ),
        (&utf16_script, "svg_script"),
    ];

    for (doc, expected_code) in vectors {
        let svg_tbl = build_svg_table(doc);
        let sfnt = build_sfnt(
            *b"\x00\x01\x00\x00",
            &[(*b"SVG ", &svg_tbl), (*b"cmap", &cmap), (*b"maxp", &maxp)],
        );
        let report = inspect_font_bytes(&sfnt).unwrap();
        assert_eq!(
            report.verdict,
            FontVerdict::Block,
            "expected block for {expected_code}"
        );
        assert!(
            report.findings.iter().any(|f| f.code == expected_code),
            "expected {expected_code} in {:?}",
            report.findings
        );
    }

    // Gzipped >4 MiB SVG decompression bomb hiding <script> past cap
    let mut big_svg = Vec::with_capacity(4 * 1024 * 1024 + 64);
    big_svg.extend_from_slice(b"<svg>");
    big_svg.resize(4 * 1024 * 1024 + 16, b' ');
    big_svg.extend_from_slice(b"<script>alert(1)</script></svg>");
    let mut gz = GzEncoder::new(Vec::new(), Compression::best());
    gz.write_all(&big_svg).unwrap();
    let gz_bomb_doc = gz.finish().unwrap();
    let svg_tbl = build_svg_table(&gz_bomb_doc);
    let sfnt = build_sfnt(
        *b"\x00\x01\x00\x00",
        &[(*b"SVG ", &svg_tbl), (*b"cmap", &cmap), (*b"maxp", &maxp)],
    );
    let bomb_report = inspect_font_bytes(&sfnt).unwrap();
    assert_eq!(bomb_report.verdict, FontVerdict::Block);
    assert!(
        bomb_report
            .findings
            .iter()
            .any(|f| f.code == "decompression_bomb")
    );
}

#[test]
fn detects_gsub_script_required_feature_index_and_locl_active_shaping() {
    let maxp = build_maxp(120);
    let cmap = build_cmap_format12(0x20, 0x7E, 1);
    let pad = vec![0u8; 4096];

    // 1) `locl` driving LookupType 6 ChainContextSubst
    let gsub_locl = build_gsub_with_ext7(*b"locl", &[6], 20);
    let sfnt_locl = build_sfnt(
        *b"\x00\x01\x00\x00",
        &[
            (*b"GSUB", &gsub_locl),
            (*b"cmap", &cmap),
            (*b"glyf", &pad),
            (*b"maxp", &maxp),
        ],
    );
    let locl_report = inspect_font_bytes(&sfnt_locl).unwrap();
    assert_eq!(locl_report.verdict, FontVerdict::Review);
    assert_eq!(
        locl_report.gsub.required_active_lookup_features,
        vec!["locl"]
    );

    // 2) Custom tag `xxxx` marked required via ScriptList -> DefaultLangSys.requiredFeatureIndex = 0
    let mut gsub = Vec::new();
    write_u16(&mut gsub, 1); // major
    write_u16(&mut gsub, 0); // minor
    write_u16(&mut gsub, 10); // scriptListOffset
    let script_list_len = 2 + 6 + 4 + 6; // 18 bytes
    let feature_list_off = 10 + script_list_len; // 28
    let feature_list_len = 2 + 6 + 6; // 14 bytes
    let lookup_list_off = feature_list_off + feature_list_len; // 42
    write_u16(&mut gsub, feature_list_off as u16);
    write_u16(&mut gsub, lookup_list_off as u16);

    // ScriptList at 10 (18 bytes)
    write_u16(&mut gsub, 1); // scriptCount
    gsub.extend_from_slice(b"DFLT");
    write_u16(&mut gsub, 8); // scriptOffset relative to ScriptList
    // Script table at 18 (4 bytes)
    write_u16(&mut gsub, 4); // defaultLangSysOffset relative to Script table
    write_u16(&mut gsub, 0); // langSysCount
    // DefaultLangSys at 22 (6 bytes)
    write_u16(&mut gsub, 0); // lookupOrderOffset
    write_u16(&mut gsub, 0); // requiredFeatureIndex = 0 (`xxxx`)
    write_u16(&mut gsub, 0); // featureIndexCount

    assert_eq!(gsub.len(), feature_list_off);
    // FeatureList at 28
    write_u16(&mut gsub, 1); // featureCount
    gsub.extend_from_slice(b"xxxx");
    write_u16(&mut gsub, 8); // featureOffset relative to FeatureList
    // Feature table
    write_u16(&mut gsub, 0); // params
    write_u16(&mut gsub, 1); // lookupIndexCount
    write_u16(&mut gsub, 0); // lookupIndex 0

    assert_eq!(gsub.len(), lookup_list_off);
    // LookupList at 42: single LookupType 6 with 20 rules
    write_u16(&mut gsub, 1);
    write_u16(&mut gsub, 4);
    write_u16(&mut gsub, 6); // ChainContextSubst
    write_u16(&mut gsub, 0);
    write_u16(&mut gsub, 1);
    write_u16(&mut gsub, 8);
    write_u16(&mut gsub, 1); // format 1
    write_u16(&mut gsub, 0);
    write_u16(&mut gsub, 1); // set count
    write_u16(&mut gsub, 8);
    write_u16(&mut gsub, 20); // 20 rules

    let sfnt_req = build_sfnt(
        *b"\x00\x01\x00\x00",
        &[
            (*b"GSUB", &gsub),
            (*b"cmap", &cmap),
            (*b"glyf", &pad),
            (*b"maxp", &maxp),
        ],
    );
    let req_report = inspect_font_bytes(&sfnt_req).unwrap();
    assert_eq!(req_report.verdict, FontVerdict::Review);
    assert!(
        req_report
            .gsub
            .required_features
            .contains(&"xxxx".to_owned())
    );
    assert_eq!(
        req_report.gsub.required_active_lookup_features,
        vec!["xxxx"]
    );
}

struct ChunkedBytesBody {
    chunks: std::collections::VecDeque<Bytes>,
}

impl HttpBody for ChunkedBytesBody {
    type Data = Bytes;
    type Error = HudsuckerError;

    fn poll_frame(
        mut self: std::pin::Pin<&mut Self>,
        _cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        std::task::Poll::Ready(self.chunks.pop_front().map(|c| Ok(Frame::data(c))))
    }
}

#[tokio::test]
async fn proxy_streams_oversized_chunked_downloads_and_blocks_compressed_and_disguised_fonts() {
    let maxp = build_maxp(10);
    let cmap = build_cmap_format12(0x41, 0x48, 1);
    let evil_font = build_sfnt(
        *b"\x00\x01\x00\x00",
        &[
            (*b"Wasm", b"\x00asm\x01\x00\x00\x00"),
            (*b"cmap", &cmap),
            (*b"maxp", &maxp),
            // Pad so evil_font is >1024 bytes to test lying ZIP uncomp_size = 10
            (*b"glyf", &[0u8; 2048]),
        ],
    );

    // 1) Content-Encoding: gzip wrapping raw Wasm font
    let mut gz = GzEncoder::new(Vec::new(), Compression::default());
    gz.write_all(&evil_font).unwrap();
    let gz_font = gz.finish().unwrap();
    let gz_res = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "font/ttf")
        .header(header::CONTENT_ENCODING, "gzip")
        .body(Body::from(gz_font))
        .unwrap();
    let inspected_gz = inspect_http_response(gz_res).await;
    assert_eq!(inspected_gz.status(), StatusCode::FORBIDDEN);

    // 2) Content-Encoding: br wrapping raw Wasm font
    let mut br_font = Vec::new();
    {
        let mut writer = brotli::CompressorWriter::new(&mut br_font, 4096, 4, 22);
        writer.write_all(&evil_font).unwrap();
    }
    let br_res = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "font/ttf")
        .header(header::CONTENT_ENCODING, "br")
        .body(Body::from(br_font))
        .unwrap();
    let inspected_br = inspect_http_response(br_res).await;
    assert_eq!(inspected_br.status(), StatusCode::FORBIDDEN);

    // 3) Disguised ZIP entry (`assets/blob.bin`, deflated) + lying uncomp_size = 10
    let mut disguised_zip = build_zip_with_entry("assets/blob.bin", &evil_font, true);
    // Corrupt Central Directory uncomp_size to 10 bytes to simulate lying header
    if let Some(cd_pos) = disguised_zip.windows(4).position(|w| w == b"PK\x01\x02") {
        disguised_zip[cd_pos + 24..cd_pos + 28].copy_from_slice(&10u32.to_le_bytes());
    }
    let zip_results = inspect_response_payload(&disguised_zip, Some("application/zip"));
    assert!(
        first_blocking_font(&zip_results).is_some(),
        "expected disguised ZIP entry with lying uncomp_size to be blocked"
    );

    // 4) Chunked >16 MiB response without Content-Length streams through with 200 OK (no 502)
    let mut chunks = std::collections::VecDeque::new();
    for _ in 0..17 {
        chunks.push_back(Bytes::from(vec![b'A'; 1024 * 1024]));
    }
    let big_body = Body::from(BoxBody::new(ChunkedBytesBody { chunks }));
    let big_res = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/octet-stream")
        .body(big_body)
        .unwrap();
    let streamed = inspect_http_response(big_res).await;
    assert_eq!(streamed.status(), StatusCode::OK);
    let collected = streamed.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(collected.len(), 17 * 1024 * 1024);
}

fn build_fvar(axes: &[[u8; 4]]) -> Vec<u8> {
    let mut out = Vec::new();
    write_u16(&mut out, 1); // major
    write_u16(&mut out, 0); // minor
    write_u16(&mut out, 16); // axesArrayOffset
    write_u16(&mut out, 2); // reserved
    write_u16(&mut out, axes.len() as u16); // axisCount
    write_u16(&mut out, 20); // axisSize
    write_u16(&mut out, 0); // instanceCount
    write_u16(&mut out, 0); // instanceSize
    for tag in axes {
        out.extend_from_slice(tag);
        out.extend_from_slice(&[0u8; 16]);
    }
    out
}

fn build_gsub_with_scripts_and_subtable(
    scripts: &[[u8; 4]],
    feature_tag: [u8; 4],
    lookup_type: u16,
    wrap_ext7: bool,
    subtable: &[u8],
) -> Vec<u8> {
    let mut out = Vec::new();
    write_u16(&mut out, 1); // major
    write_u16(&mut out, 0); // minor
    let script_list_off = 10usize;
    let script_list_len = 2 + scripts.len() * 6 + 4;
    let feature_list_off = script_list_off + script_list_len;
    let feature_list_len = 2 + 6 + 6;
    let lookup_list_off = feature_list_off + feature_list_len;
    write_u16(&mut out, script_list_off as u16);
    write_u16(&mut out, feature_list_off as u16);
    write_u16(&mut out, lookup_list_off as u16);

    // ScriptList
    write_u16(&mut out, scripts.len() as u16);
    let empty_script_rel = (2 + scripts.len() * 6) as u16;
    for tag in scripts {
        out.extend_from_slice(tag);
        write_u16(&mut out, empty_script_rel);
    }
    write_u16(&mut out, 0); // defaultLangSysOffset
    write_u16(&mut out, 0); // langSysCount

    assert_eq!(out.len(), feature_list_off);
    // FeatureList
    write_u16(&mut out, 1);
    out.extend_from_slice(&feature_tag);
    write_u16(&mut out, 8);
    write_u16(&mut out, 0); // featureParams
    write_u16(&mut out, 1); // lookupIndexCount
    write_u16(&mut out, 0); // lookupIndex 0

    assert_eq!(out.len(), lookup_list_off);
    // LookupList
    write_u16(&mut out, 1);
    write_u16(&mut out, 4);
    if wrap_ext7 {
        write_u16(&mut out, 7); // ExtensionSubst
        write_u16(&mut out, 0);
        write_u16(&mut out, 1);
        write_u16(&mut out, 8);
        write_u16(&mut out, 1); // format
        write_u16(&mut out, lookup_type);
        write_u32(&mut out, 8); // ext offset
    } else {
        write_u16(&mut out, lookup_type);
        write_u16(&mut out, 0);
        write_u16(&mut out, 1);
        write_u16(&mut out, 8);
    }
    out.extend_from_slice(subtable);
    out
}

fn build_ligature_subtable(component_counts: &[u16]) -> Vec<u8> {
    let mut out = Vec::new();
    write_u16(&mut out, 1); // substFormat
    write_u16(&mut out, 0); // coverageOffset
    write_u16(&mut out, 1); // ligatureSetCount
    write_u16(&mut out, 8); // ligatureSetOffset[0]
    // LigatureSet at 8
    write_u16(&mut out, component_counts.len() as u16);
    let lig_offsets_pos = out.len();
    for _ in component_counts {
        write_u16(&mut out, 0);
    }
    for (idx, &comp_count) in component_counts.iter().enumerate() {
        let rel = (out.len() - 8) as u16;
        out[lig_offsets_pos + idx * 2..lig_offsets_pos + idx * 2 + 2]
            .copy_from_slice(&rel.to_be_bytes());
        write_u16(&mut out, 10 + idx as u16); // ligatureGlyph
        write_u16(&mut out, comp_count);
        for c in 1..comp_count {
            write_u16(&mut out, c);
        }
    }
    out
}

fn build_multiple_subst_subtable(expansion_lengths: &[u16]) -> Vec<u8> {
    let mut out = Vec::new();
    write_u16(&mut out, 1); // substFormat
    write_u16(&mut out, 0); // coverageOffset
    write_u16(&mut out, expansion_lengths.len() as u16); // sequenceCount
    let seq_offsets_pos = out.len();
    for _ in expansion_lengths {
        write_u16(&mut out, 0);
    }
    for (idx, &glyph_count) in expansion_lengths.iter().enumerate() {
        let rel = out.len() as u16;
        out[seq_offsets_pos + idx * 2..seq_offsets_pos + idx * 2 + 2]
            .copy_from_slice(&rel.to_be_bytes());
        write_u16(&mut out, glyph_count);
        for g in 0..glyph_count {
            write_u16(&mut out, g + 1);
        }
    }
    out
}

fn build_gpos_with_lookup(
    feature_tag: [u8; 4],
    lookup_type: u16,
    wrap_ext9: bool,
    rule_count: u16,
) -> Vec<u8> {
    let mut out = Vec::new();
    write_u16(&mut out, 1); // major
    write_u16(&mut out, 0); // minor
    write_u16(&mut out, 10); // scriptListOffset
    write_u16(&mut out, 12); // featureListOffset
    write_u16(&mut out, 26); // lookupListOffset
    // ScriptList at 10
    write_u16(&mut out, 0);
    // FeatureList at 12 (14 bytes)
    write_u16(&mut out, 1);
    out.extend_from_slice(&feature_tag);
    write_u16(&mut out, 8);
    write_u16(&mut out, 0);
    write_u16(&mut out, 1);
    write_u16(&mut out, 0);
    // LookupList at 26
    write_u16(&mut out, 1);
    write_u16(&mut out, 4);
    if wrap_ext9 {
        write_u16(&mut out, 9); // ExtensionPos
        write_u16(&mut out, 0);
        write_u16(&mut out, 1);
        write_u16(&mut out, 8);
        write_u16(&mut out, 1); // posFormat
        write_u16(&mut out, lookup_type);
        write_u32(&mut out, 8);
    } else {
        write_u16(&mut out, lookup_type);
        write_u16(&mut out, 0);
        write_u16(&mut out, 1);
        write_u16(&mut out, 8);
    }
    match lookup_type {
        2 => {
            // PairPos Format 1: format, cov, vf1, vf2, pairSetCount=1, offset=12 -> pairValueCount
            write_u16(&mut out, 1);
            write_u16(&mut out, 0);
            write_u16(&mut out, 0);
            write_u16(&mut out, 0);
            write_u16(&mut out, 1);
            write_u16(&mut out, 12);
            write_u16(&mut out, rule_count);
        }
        7 | 8 => {
            // ContextPos / ChainContextPos Format 1
            write_u16(&mut out, 1);
            write_u16(&mut out, 0);
            write_u16(&mut out, 1);
            write_u16(&mut out, 8);
            write_u16(&mut out, rule_count);
        }
        _ => {
            write_u16(&mut out, 1);
            write_u16(&mut out, 0);
        }
    }
    out
}

fn build_overflow_lookup_table(lookup_count: u16) -> Vec<u8> {
    let mut out = Vec::new();
    write_u16(&mut out, 1);
    write_u16(&mut out, 0);
    write_u16(&mut out, 10);
    write_u16(&mut out, 12);
    write_u16(&mut out, 14);
    write_u16(&mut out, 0); // ScriptList
    write_u16(&mut out, 0); // FeatureList
    // LookupList at 14: all offsets point to a single tiny dummy lookup at the end
    write_u16(&mut out, lookup_count);
    let dummy_rel = (2 + usize::from(lookup_count) * 2) as u16;
    for _ in 0..lookup_count {
        write_u16(&mut out, dummy_rel);
    }
    // Dummy LookupType 1 with 0 subtables
    write_u16(&mut out, 1);
    write_u16(&mut out, 0);
    write_u16(&mut out, 0);
    out
}

#[test]
fn blocks_duplicate_table_tag_polyglots_and_inspects_all_occurrences() {
    let maxp = build_maxp(16);
    let cmap = build_cmap_format12(0x41, 0x4E, 1);
    let evil_svg = build_svg_table(b"<svg><script>alert(1)</script></svg>");
    let benign_svg = build_svg_table(b"<svg><path d=\"M0 0h1v1z\"/></svg>");

    // 1) SFNT polyglot: malicious SVG first, benign SVG second (naive HashMap overwrites #1)
    let sfnt_poly = build_sfnt(
        *b"\x00\x01\x00\x00",
        &[
            (*b"SVG ", &evil_svg),
            (*b"SVG ", &benign_svg),
            (*b"cmap", &cmap),
            (*b"maxp", &maxp),
        ],
    );
    let sfnt_rep = inspect_font_bytes(&sfnt_poly).unwrap();
    assert_eq!(sfnt_rep.verdict, FontVerdict::Block);
    assert_eq!(sfnt_rep.duplicate_tables, vec!["SVG "]);
    assert!(sfnt_rep.svg.has_script);
    assert!(
        sfnt_rep
            .findings
            .iter()
            .any(|f| f.code == "duplicate_table_tag")
    );
    assert!(sfnt_rep.findings.iter().any(|f| f.code == "svg_script"));

    // 2) WOFF1 polyglot: real Wasm first, empty Wasm second
    let woff1_poly = build_woff1(&[
        (*b"Wasm", b"\x00asm\x01\x00\x00\x00"),
        (*b"Wasm", b""),
        (*b"cmap", &cmap),
        (*b"maxp", &maxp),
    ]);
    let woff1_rep = inspect_font_bytes(&woff1_poly).unwrap();
    assert_eq!(woff1_rep.verdict, FontVerdict::Block);
    assert_eq!(woff1_rep.duplicate_tables, vec!["Wasm"]);
    assert!(woff1_rep.has_wasm_table);
    assert_eq!(woff1_rep.wasm_bytes, 8);
    assert!(
        woff1_rep
            .findings
            .iter()
            .any(|f| f.code == "duplicate_table_tag")
    );
    assert!(woff1_rep.findings.iter().any(|f| f.code == "wasm_table"));

    // 3) WOFF2 polyglot: active GSUB first, empty GSUB second
    let active_gsub = build_gsub_with_ext7(*b"calt", &[6], 4);
    let empty_gsub = [0, 1, 0, 0, 0, 10, 0, 12, 0, 14, 0, 0, 0, 0, 0, 0];
    let woff2_poly = build_woff2(&[
        (*b"GSUB", &active_gsub),
        (*b"GSUB", &empty_gsub),
        (*b"cmap", &cmap),
        (*b"maxp", &maxp),
    ]);
    let woff2_rep = inspect_font_bytes(&woff2_poly).unwrap();
    assert_eq!(woff2_rep.verdict, FontVerdict::Block);
    assert_eq!(woff2_rep.duplicate_tables, vec!["GSUB"]);
    assert!(woff2_rep.gsub.has_chain_context_subst);
    assert!(
        woff2_rep
            .findings
            .iter()
            .any(|f| f.code == "duplicate_table_tag")
    );
}

#[test]
fn detects_long_word_ligatures_multiple_subst_expansion_and_stealth_reversesub() {
    let maxp = build_maxp(120);
    let cmap = build_cmap_format12(0x20, 0x7E, 1);
    let pad = vec![0u8; 4096];

    // 1) Normal coding ligatures (2-4 components) -> Allow
    let coding_lig = build_ligature_subtable(&[2, 3, 4]);
    let gsub_coding = build_gsub_with_scripts_and_subtable(
        &[*b"DFLT", *b"latn"],
        *b"liga",
        4,
        false,
        &coding_lig,
    );
    let coding_rep = inspect_font_bytes(&build_sfnt(
        *b"\x00\x01\x00\x00",
        &[
            (*b"GSUB", &gsub_coding),
            (*b"cmap", &cmap),
            (*b"glyf", &pad),
            (*b"maxp", &maxp),
        ],
    ))
    .unwrap();
    assert_eq!(coding_rep.verdict, FontVerdict::Allow);
    assert_eq!(coding_rep.gsub.max_ligature_components, 4);
    assert_eq!(coding_rep.gsub.long_ligature_count, 0);
    assert_eq!(coding_rep.gsub.scripts, vec!["DFLT", "latn"]);

    // 2) Word-spoofing 8-component ligature (SansBullshitSans pattern) wrapped in Ext7 -> Review
    let spoof_lig = build_ligature_subtable(&[3, 8]);
    let gsub_spoof =
        build_gsub_with_scripts_and_subtable(&[*b"latn"], *b"liga", 4, true, &spoof_lig);
    let spoof_rep = inspect_font_bytes(&build_sfnt(
        *b"\x00\x01\x00\x00",
        &[
            (*b"GSUB", &gsub_spoof),
            (*b"cmap", &cmap),
            (*b"glyf", &pad),
            (*b"maxp", &maxp),
        ],
    ))
    .unwrap();
    assert_eq!(spoof_rep.verdict, FontVerdict::Review);
    assert_eq!(spoof_rep.gsub.max_ligature_components, 8);
    assert_eq!(spoof_rep.gsub.long_ligature_count, 1);
    assert!(
        spoof_rep
            .findings
            .iter()
            .any(|f| f.code == "gsub_long_word_ligature")
    );

    // 3) Small legitimate ccmp 1->2 decomposition (2 rules) -> Allow
    let legit_decomp = build_multiple_subst_subtable(&[2, 2]);
    let gsub_decomp =
        build_gsub_with_scripts_and_subtable(&[*b"latn"], *b"ccmp", 2, false, &legit_decomp);
    let decomp_rep = inspect_font_bytes(&build_sfnt(
        *b"\x00\x01\x00\x00",
        &[
            (*b"GSUB", &gsub_decomp),
            (*b"cmap", &cmap),
            (*b"glyf", &pad),
            (*b"maxp", &maxp),
        ],
    ))
    .unwrap();
    assert_eq!(decomp_rep.verdict, FontVerdict::Allow);
    assert_eq!(decomp_rep.gsub.max_multiple_subst_expansion, 2);

    // 4) Lisp-in-a-font stealth Type 2 (1->5 expansion on calt, 1 rule) -> Review
    let lisp_expand = build_multiple_subst_subtable(&[5]);
    let gsub_lisp =
        build_gsub_with_scripts_and_subtable(&[*b"latn"], *b"calt", 2, false, &lisp_expand);
    let lisp_rep = inspect_font_bytes(&build_sfnt(
        *b"\x00\x01\x00\x00",
        &[
            (*b"GSUB", &gsub_lisp),
            (*b"cmap", &cmap),
            (*b"glyf", &pad),
            (*b"maxp", &maxp),
        ],
    ))
    .unwrap();
    assert_eq!(lisp_rep.verdict, FontVerdict::Review);
    assert_eq!(lisp_rep.gsub.max_multiple_subst_expansion, 5);
    assert!(
        lisp_rep
            .findings
            .iter()
            .any(|f| f.code == "gsub_multiple_subst_expansion")
    );

    // 5) High-volume Type 2 (16 rules of 1->2 on calt) -> Review
    let high_vol_m = build_multiple_subst_subtable(&[2; 16]);
    let gsub_hv =
        build_gsub_with_scripts_and_subtable(&[*b"latn"], *b"calt", 2, false, &high_vol_m);
    let hv_rep = inspect_font_bytes(&build_sfnt(
        *b"\x00\x01\x00\x00",
        &[
            (*b"GSUB", &gsub_hv),
            (*b"cmap", &cmap),
            (*b"glyf", &pad),
            (*b"maxp", &maxp),
        ],
    ))
    .unwrap();
    assert_eq!(hv_rep.verdict, FontVerdict::Review);
    assert!(
        hv_rep
            .findings
            .iter()
            .any(|f| f.code == "gsub_multiple_subst_expansion")
    );

    // 6) Legitimate Arabic Nastaliq Type 8 on `init` with scripts ["DFLT", "arab"] -> Allow
    let rev_sub = [0, 1, 0, 0, 0, 0, 0, 0, 0, 2]; // fmt 1, cov 0, back 0, look 0, glyphCount 2
    let gsub_arab_ok =
        build_gsub_with_scripts_and_subtable(&[*b"DFLT", *b"arab"], *b"init", 8, false, &rev_sub);
    let arab_ok_rep = inspect_font_bytes(&build_sfnt(
        *b"\x00\x01\x00\x00",
        &[
            (*b"GSUB", &gsub_arab_ok),
            (*b"cmap", &cmap),
            (*b"glyf", &pad),
            (*b"maxp", &maxp),
        ],
    ))
    .unwrap();
    assert_eq!(arab_ok_rep.verdict, FontVerdict::Allow);
    assert_eq!(arab_ok_rep.gsub.scripts, vec!["DFLT", "arab"]);

    // 7) Stealth ThousandType-style Latin Type 8 on `ss01` -> Review
    let gsub_latn_rev =
        build_gsub_with_scripts_and_subtable(&[*b"DFLT", *b"latn"], *b"ss01", 8, false, &rev_sub);
    let latn_rev_rep = inspect_font_bytes(&build_sfnt(
        *b"\x00\x01\x00\x00",
        &[
            (*b"GSUB", &gsub_latn_rev),
            (*b"cmap", &cmap),
            (*b"glyf", &pad),
            (*b"maxp", &maxp),
        ],
    ))
    .unwrap();
    assert_eq!(latn_rev_rep.verdict, FontVerdict::Review);
    assert!(
        latn_rev_rep
            .findings
            .iter()
            .any(|f| f.code == "gsub_reverse_chain_subst")
    );

    // 8) Arabic script Type 8 on `calt` -> Review
    let gsub_arab_calt =
        build_gsub_with_scripts_and_subtable(&[*b"arab"], *b"calt", 8, false, &rev_sub);
    let arab_calt_rep = inspect_font_bytes(&build_sfnt(
        *b"\x00\x01\x00\x00",
        &[
            (*b"GSUB", &gsub_arab_calt),
            (*b"cmap", &cmap),
            (*b"glyf", &pad),
            (*b"maxp", &maxp),
        ],
    ))
    .unwrap();
    assert_eq!(arab_calt_rep.verdict, FontVerdict::Review);
    assert!(
        arab_calt_rep
            .findings
            .iter()
            .any(|f| f.code == "gsub_reverse_chain_subst")
    );

    // 9) Stealth bypass: `DFLT` + `arab` with Type 8 on always-on `rclt` or `locl` -> Review
    for feat in [*b"rclt", *b"locl"] {
        let gsub_stealth =
            build_gsub_with_scripts_and_subtable(&[*b"DFLT", *b"arab"], feat, 8, false, &rev_sub);
        let stealth_rep = inspect_font_bytes(&build_sfnt(
            *b"\x00\x01\x00\x00",
            &[
                (*b"GSUB", &gsub_stealth),
                (*b"cmap", &cmap),
                (*b"glyf", &pad),
                (*b"maxp", &maxp),
            ],
        ))
        .unwrap();
        assert_eq!(stealth_rep.verdict, FontVerdict::Review);
        assert!(
            stealth_rep
                .findings
                .iter()
                .any(|f| f.code == "gsub_reverse_chain_subst")
        );
    }
}

#[test]
fn detects_gpos_active_positioning_cap_overflows_and_custom_fvar_axes() {
    let maxp = build_maxp(120);
    let cmap = build_cmap_format12(0x20, 0x7E, 1);
    let pad = vec![0u8; 4096];

    // 1) Normal kerning GPOS (PairPos Type 2) -> Allow
    let gpos_kern = build_gpos_with_lookup(*b"kern", 2, false, 100);
    let kern_rep = inspect_font_bytes(&build_sfnt(
        *b"\x00\x01\x00\x00",
        &[
            (*b"GPOS", &gpos_kern),
            (*b"cmap", &cmap),
            (*b"glyf", &pad),
            (*b"maxp", &maxp),
        ],
    ))
    .unwrap();
    assert_eq!(kern_rep.verdict, FontVerdict::Allow);
    assert!(kern_rep.gpos.present);
    assert!(!kern_rep.gpos.has_context_pos);
    assert!(!kern_rep.gpos.has_chain_context_pos);

    // 2) Active GPOS ExtensionPos (Type 9) -> ChainContextPos (Type 8) on `kern` (20 rules) -> Review
    let gpos_active = build_gpos_with_lookup(*b"kern", 8, true, 20);
    let active_rep = inspect_font_bytes(&build_sfnt(
        *b"\x00\x01\x00\x00",
        &[
            (*b"GPOS", &gpos_active),
            (*b"cmap", &cmap),
            (*b"glyf", &pad),
            (*b"maxp", &maxp),
        ],
    ))
    .unwrap();
    assert_eq!(active_rep.verdict, FontVerdict::Review);
    assert_eq!(active_rep.gpos.extension_wrapper_count, 1);
    assert!(active_rep.gpos.has_chain_context_pos);
    assert_eq!(
        active_rep.gpos.required_active_lookup_features,
        vec!["kern"]
    );
    assert!(
        active_rep
            .findings
            .iter()
            .any(|f| f.code == "gpos_required_active_positioning")
    );

    // 3) Heavy GPOS ContextPos (Type 7) on `calt` dominating >= 25% of font -> Review
    let mut gpos_heavy = build_gpos_with_lookup(*b"calt", 7, false, 10);
    gpos_heavy.resize(2048, 0);
    let heavy_rep = inspect_font_bytes(&build_sfnt(
        *b"\x00\x01\x00\x00",
        &[
            (*b"GPOS", &gpos_heavy),
            (*b"cmap", &cmap),
            (*b"glyf", &[0u8; 2048]),
            (*b"maxp", &maxp),
        ],
    ))
    .unwrap();
    assert_eq!(heavy_rep.verdict, FontVerdict::Review);
    assert!(heavy_rep.gpos.has_context_pos);
    assert_eq!(heavy_rep.gpos.optional_active_lookup_features, vec!["calt"]);
    assert!(
        heavy_rep
            .findings
            .iter()
            .any(|f| f.code == "gpos_heavy_program")
    );

    // 4) GSUB and GPOS cap overflow (> 4096 lookups) -> table_cap_overflow (Warn / Review)
    let overflow_tbl = build_overflow_lookup_table(4097);
    let gsub_ov_rep = inspect_font_bytes(&build_sfnt(
        *b"\x00\x01\x00\x00",
        &[
            (*b"GSUB", &overflow_tbl),
            (*b"cmap", &cmap),
            (*b"glyf", &vec![0u8; 65_536]),
            (*b"maxp", &maxp),
        ],
    ))
    .unwrap();
    assert_eq!(gsub_ov_rep.verdict, FontVerdict::Review);
    assert!(gsub_ov_rep.gsub.cap_overflow);
    assert!(
        gsub_ov_rep
            .findings
            .iter()
            .any(|f| f.code == "table_cap_overflow" && f.table.as_deref() == Some("GSUB"))
    );

    let gpos_ov_rep = inspect_font_bytes(&build_sfnt(
        *b"\x00\x01\x00\x00",
        &[
            (*b"GPOS", &overflow_tbl),
            (*b"cmap", &cmap),
            (*b"glyf", &vec![0u8; 65_536]),
            (*b"maxp", &maxp),
        ],
    ))
    .unwrap();
    assert_eq!(gpos_ov_rep.verdict, FontVerdict::Review);
    assert!(gpos_ov_rep.gpos.cap_overflow);
    assert!(
        gpos_ov_rep
            .findings
            .iter()
            .any(|f| f.code == "table_cap_overflow" && f.table.as_deref() == Some("GPOS"))
    );

    // 5) SVG document count cap overflow (> 4096 docs) -> Block
    let mut big_svg_tbl = Vec::new();
    write_u16(&mut big_svg_tbl, 0);
    write_u32(&mut big_svg_tbl, 10);
    write_u32(&mut big_svg_tbl, 0);
    write_u16(&mut big_svg_tbl, 4097); // numEntries > MAX_SVG_DOCS
    let svg_ov_rep = inspect_font_bytes(&build_sfnt(
        *b"\x00\x01\x00\x00",
        &[
            (*b"SVG ", &big_svg_tbl),
            (*b"cmap", &cmap),
            (*b"maxp", &maxp),
        ],
    ))
    .unwrap();
    assert_eq!(svg_ov_rep.verdict, FontVerdict::Block);
    assert!(svg_ov_rep.svg.cap_overflow);
    assert_eq!(svg_ov_rep.svg.document_count, 4097);
    assert!(
        svg_ov_rep
            .findings
            .iter()
            .any(|f| f.code == "table_cap_overflow" && f.table.as_deref() == Some("SVG "))
    );

    // 6) fvar custom axes: standard registered axes with COLR -> Allow; custom axes alone -> Allow; custom axes + COLR -> Review
    let std_fvar = build_fvar(&[*b"wght", *b"wdth", *b"ital", *b"slnt", *b"opsz"]);
    let colr = [0, 1, 0, 0, 0, 0, 0, 0];
    let std_fvar_rep = inspect_font_bytes(&build_sfnt(
        *b"\x00\x01\x00\x00",
        &[
            (*b"COLR", &colr),
            (*b"cmap", &cmap),
            (*b"fvar", &std_fvar),
            (*b"maxp", &maxp),
        ],
    ))
    .unwrap();
    assert_eq!(std_fvar_rep.verdict, FontVerdict::Allow);
    assert!(std_fvar_rep.variation.has_fvar);
    assert_eq!(std_fvar_rep.variation.axis_count, 5);
    assert!(std_fvar_rep.variation.custom_axes.is_empty());

    let custom_fvar = build_fvar(&[*b"wght", *b"DRIP", *b"THME"]);
    let custom_only_rep = inspect_font_bytes(&build_sfnt(
        *b"\x00\x01\x00\x00",
        &[
            (*b"cmap", &cmap),
            (*b"fvar", &custom_fvar),
            (*b"maxp", &maxp),
        ],
    ))
    .unwrap();
    assert_eq!(custom_only_rep.verdict, FontVerdict::Allow);
    assert_eq!(custom_only_rep.variation.custom_axes, vec!["DRIP", "THME"]);

    let custom_colr_rep = inspect_font_bytes(&build_sfnt(
        *b"\x00\x01\x00\x00",
        &[
            (*b"COLR", &colr),
            (*b"cmap", &cmap),
            (*b"fvar", &custom_fvar),
            (*b"maxp", &maxp),
        ],
    ))
    .unwrap();
    assert_eq!(custom_colr_rep.verdict, FontVerdict::Review);
    assert!(
        custom_colr_rep
            .findings
            .iter()
            .any(|f| f.code == "fvar_custom_axes_active_shaping")
    );
}

#[test]
fn blocks_advanced_svg_smil_handler_data_uri_xml_stylesheet_and_css_escape_vectors() {
    let maxp = build_maxp(10);
    let cmap = build_cmap_format12(0x41, 0x48, 1);

    // Benign SMIL color animation + local fragment xml-stylesheet -> Allow
    for benign_doc in [
        br#"<svg xmlns="http://www.w3.org/2000/svg"><rect><animate attributeName="fill" from="red" to="blue"/></rect></svg>"#.as_slice(),
        br##"<?xml-stylesheet type="text/css" href="#local"?><svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0h5v5z"/></svg>"##.as_slice(),
    ] {
        let sfnt = build_sfnt(
            *b"\x00\x01\x00\x00",
            &[
                (*b"SVG ", &build_svg_table(benign_doc)),
                (*b"cmap", &cmap),
                (*b"maxp", &maxp),
            ],
        );
        let rep = inspect_font_bytes(&sfnt).unwrap();
        assert_eq!(rep.verdict, FontVerdict::Allow, "false positive on benign SVG");
    }

    let vectors: &[(&[u8], &str)] = &[
        (
            b"<svg><a id=\"x\"><animate attributeName=\"href\" to=\"javascript:alert(1)\"/></a></svg>",
            "svg_javascript_uri",
        ),
        (
            b"<svg><use><set attributeName=\"xlink:href\" to=\"data:text/plain;base64,QQ==\"/></use></svg>",
            "svg_javascript_uri",
        ),
        (
            b"<svg><image><animate attributeName=\"href\" values=\"https://evil.example/a;https://evil.example/b\"/></image></svg>",
            "svg_external_ref",
        ),
        (
            b"<svg><set attributeName=\"onload\" to=\"alert(1)\"/></svg>",
            "svg_event_handler",
        ),
        (
            b"<svg><handler type=\"application/ecmascript\">alert(1)</handler></svg>",
            "svg_script",
        ),
        (
            b"<svg><a href=\"data:text/html;base64,PGI+\"/></svg>",
            "svg_javascript_uri",
        ),
        (
            b"<svg><image href=\"data:image/svg+xml;base64,PHN2Zy8+\"/></svg>",
            "svg_javascript_uri",
        ),
        (
            b"<svg><a href=\"vbscript:msgbox(1)\"/></svg>",
            "svg_javascript_uri",
        ),
        (
            b"<?xml-stylesheet type=\"text/css\" href=\"https://evil.example/x.css\"?><svg/>",
            "svg_external_ref",
        ),
        (
            b"<?xml-stylesheet type=\"text/css\" href=\"evil.css\"?><svg/>",
            "svg_external_ref",
        ),
        (
            b"<svg><a href=\"&amp;#x6a;avascript:alert(1)\"/></svg>",
            "svg_javascript_uri",
        ),
        (
            b"<svg>&amp;lt;script&amp;gt;alert(1)&amp;lt;/script&amp;gt;</svg>",
            "svg_script",
        ),
        (
            b"<svg><style>rect{fill:url(\\68\\74\\74\\70\\73://evil.example/a)}</style></svg>",
            "svg_external_ref",
        ),
        (
            b"<svg><style>@\\69 mport \"\\68 ttps://evil.example/a.css\";</style></svg>",
            "svg_external_ref",
        ),
        (
            b"<svg data-x=\">\" onload=\"alert(1)\"/>",
            "svg_event_handler",
        ),
        (
            b"<svg><set data-x=\">\" attributeName=\"onload\" to=\"alert(1)\"/></svg>",
            "svg_event_handler",
        ),
        (
            b"<svg><image><animate data-x=\">\" attributeName=\"href\" to=\"https://evil.example/a\"/></image></svg>",
            "svg_external_ref",
        ),
        (
            b"<svg onload=\"alert(1)\"",
            "svg_event_handler",
        ),
        (
            b"<svg><a href=\"&#x000000006a;avascript:alert(1)\"/></svg>",
            "svg_javascript_uri",
        ),
        (
            b"<svg><a href=\"&#00000000106;avascript:alert(1)\"/></svg>",
            "svg_javascript_uri",
        ),
        (
            b"<svg><image><animate attributeName=\"href\" to=https://evil.example/a /></image></svg>",
            "svg_external_ref",
        ),
        (
            b"<svg><set attributeName=onload/></svg>",
            "svg_event_handler",
        ),
        (
            b"<svg><style>@import https://evil.example/a.css;</style></svg>",
            "svg_external_ref",
        ),
    ];

    for (doc, expected_code) in vectors {
        let sfnt = build_sfnt(
            *b"\x00\x01\x00\x00",
            &[
                (*b"SVG ", &build_svg_table(doc)),
                (*b"cmap", &cmap),
                (*b"maxp", &maxp),
            ],
        );
        let rep = inspect_font_bytes(&sfnt).unwrap();
        assert_eq!(
            rep.verdict,
            FontVerdict::Block,
            "expected block for {expected_code}"
        );
        assert!(
            rep.findings.iter().any(|f| f.code == *expected_code),
            "expected {expected_code} in {:?}",
            rep.findings
        );
    }
}

#[tokio::test]
async fn proxy_catches_text_plain_spoofed_fonts_and_streams_normal_text_plain() {
    let maxp = build_maxp(10);
    let cmap = build_cmap_format12(0x41, 0x48, 1);
    let evil_ttf = build_sfnt(
        *b"\x00\x01\x00\x00",
        &[
            (*b"Wasm", b"\x00asm\x01\x00\x00\x00"),
            (*b"cmap", &cmap),
            (*b"maxp", &maxp),
        ],
    );
    let evil_woff2 = build_woff2(&[
        (*b"Wasm", b"\x00asm\x01\x00\x00\x00"),
        (*b"cmap", &cmap),
        (*b"maxp", &maxp),
    ]);
    let evil_tgz = build_tar_gz_with_entry("pkg/evil.ttf", &evil_ttf);
    let evil_zip = build_zip_with_entry("pkg/evil.ttf", &evil_ttf, true);

    // 1) Raw TTF / WOFF2 / TGZ / ZIP served with spoofed Content-Type: text/plain
    for payload in [evil_ttf.clone(), evil_woff2.clone(), evil_tgz, evil_zip] {
        let res = Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
            .body(Body::from(payload))
            .unwrap();
        let inspected = inspect_http_response(res).await;
        assert_eq!(inspected.status(), StatusCode::FORBIDDEN);
    }

    // 2) Fragmented 1-byte chunks for spoofed text/plain WOFF2 -> sniff gathers 4 bytes & blocks
    let mut frag_chunks = std::collections::VecDeque::new();
    for b in &evil_woff2 {
        frag_chunks.push_back(Bytes::copy_from_slice(&[*b]));
    }
    let frag_res = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/plain")
        .body(Body::from(BoxBody::new(ChunkedBytesBody {
            chunks: frag_chunks,
        })))
        .unwrap();
    let inspected_frag = inspect_http_response(frag_res).await;
    assert_eq!(inspected_frag.status(), StatusCode::FORBIDDEN);

    // 3) Brotli-compressed evil TTF served as text/plain on a .ttf URL -> URL extension forces inspection
    let mut br_evil = Vec::new();
    {
        let mut writer = brotli::CompressorWriter::new(&mut br_evil, 4096, 4, 22);
        writer.write_all(&evil_ttf).unwrap();
    }
    let br_res = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/plain")
        .header(header::CONTENT_ENCODING, "br")
        .body(Body::from(br_evil.clone()))
        .unwrap();
    let inspected_br = inspect_http_response_for_url(br_res, Some("/raw/main/evil.ttf")).await;
    assert_eq!(inspected_br.status(), StatusCode::FORBIDDEN);

    // 3b) Percent-encoded font extension (/raw/main/evil%2Ettf) -> still forced & blocked
    let br_enc_res = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/plain")
        .header(header::CONTENT_ENCODING, "br")
        .body(Body::from(br_evil))
        .unwrap();
    let inspected_br_enc =
        inspect_http_response_for_url(br_enc_res, Some("/raw/main/evil%2Ettf")).await;
    assert_eq!(inspected_br_enc.status(), StatusCode::FORBIDDEN);

    // 3c) Brotli decompression bomb (>32 MiB) on .ttf URL with spoofed text/plain -> blocked
    let mut br_bomb = Vec::new();
    {
        let mut writer = brotli::CompressorWriter::new(&mut br_bomb, 4096, 1, 22);
        let zeros = vec![0u8; 1024 * 1024];
        for _ in 0..33 {
            writer.write_all(&zeros).unwrap();
        }
    }
    let bomb_res = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/plain")
        .header(header::CONTENT_ENCODING, "br")
        .body(Body::from(br_bomb))
        .unwrap();
    let inspected_bomb = inspect_http_response_for_url(bomb_res, Some("/raw/main/bomb.ttf")).await;
    assert_eq!(inspected_bomb.status(), StatusCode::FORBIDDEN);

    // 4) Normal plain text passes through intact (and large chunked text/plain streams without buffering)
    let ok_res = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .body(Body::from("hello world from plain text\n"))
        .unwrap();
    let inspected_ok = inspect_http_response(ok_res).await;
    assert_eq!(inspected_ok.status(), StatusCode::OK);
    let body_bytes = inspected_ok.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(&body_bytes[..], b"hello world from plain text\n");

    let mut big_text_chunks = std::collections::VecDeque::new();
    for _ in 0..17 {
        big_text_chunks.push_back(Bytes::from(vec![b'x'; 1024 * 1024]));
    }
    let big_text_res = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/plain")
        .body(Body::from(BoxBody::new(ChunkedBytesBody {
            chunks: big_text_chunks,
        })))
        .unwrap();
    let streamed_text = inspect_http_response(big_text_res).await;
    assert_eq!(streamed_text.status(), StatusCode::OK);
    let streamed_bytes = streamed_text
        .into_body()
        .collect()
        .await
        .unwrap()
        .to_bytes();
    assert_eq!(streamed_bytes.len(), 17 * 1024 * 1024);
}

fn build_overlapping_rule_set_bomb(lookup_type: u16, lookup_count: u16, set_count: u16) -> Vec<u8> {
    let mut out = Vec::new();
    write_u16(&mut out, 1);
    write_u16(&mut out, 0);
    write_u16(&mut out, 10);
    write_u16(&mut out, 12);
    write_u16(&mut out, 14);
    write_u16(&mut out, 0); // ScriptList
    write_u16(&mut out, 0); // FeatureList
    // LookupList at 14: all lookups point to the same lookup with 1 subtable
    write_u16(&mut out, lookup_count);
    let lookup_rel = (2 + usize::from(lookup_count) * 2) as u16;
    for _ in 0..lookup_count {
        write_u16(&mut out, lookup_rel);
    }
    // Single Lookup pointing to one Context/ChainContext Fmt 1 subtable
    write_u16(&mut out, lookup_type);
    write_u16(&mut out, 0);
    write_u16(&mut out, 1);
    write_u16(&mut out, 8);
    // Format 1 subtable with `set_count` offsets all pointing to a 2-byte RuleSet at the end
    write_u16(&mut out, 1);
    write_u16(&mut out, 0);
    write_u16(&mut out, set_count);
    let rule_set_rel = (6 + usize::from(set_count) * 2) as u16;
    for _ in 0..set_count {
        write_u16(&mut out, rule_set_rel);
    }
    write_u16(&mut out, 1); // ruleCount = 1
    out
}

fn build_woff2_collection(tables: &[([u8; 4], &[u8])], faces: &[&[u16]]) -> Vec<u8> {
    let mut dir = Vec::new();
    let mut raw_stream = Vec::new();
    let mut total_sfnt_size = 12 + tables.len() * 16;

    for (tag, data) in tables {
        dir.push(63u8);
        dir.extend_from_slice(tag);
        push_uint_base128(&mut dir, data.len() as u32);
        raw_stream.extend_from_slice(data);
        total_sfnt_size += data.len().div_ceil(4) * 4;
    }

    // CollectionHeader: version (u32), numFonts (255UInt16), then CollectionFontEntry[]
    write_u32(&mut dir, 0x0001_0000);
    dir.push(faces.len() as u8);
    for face_indices in faces {
        dir.push(face_indices.len() as u8);
        dir.extend_from_slice(b"\x00\x01\x00\x00");
        for &idx in *face_indices {
            dir.push(idx as u8);
        }
    }

    let mut comp_stream = Vec::new();
    {
        let mut writer = brotli::CompressorWriter::new(&mut comp_stream, 4096, 4, 22);
        writer.write_all(&raw_stream).unwrap();
    }

    let total_len = 48 + dir.len() + comp_stream.len();
    let mut out = Vec::new();
    out.extend_from_slice(b"wOF2");
    out.extend_from_slice(b"ttcf");
    write_u32(&mut out, total_len as u32);
    write_u16(&mut out, tables.len() as u16);
    write_u16(&mut out, 0);
    write_u32(&mut out, total_sfnt_size as u32);
    write_u32(&mut out, comp_stream.len() as u32);
    write_u16(&mut out, 1);
    write_u16(&mut out, 0);
    for _ in 0..5 {
        write_u32(&mut out, 0);
    }
    out.extend_from_slice(&dir);
    out.extend_from_slice(&comp_stream);
    out
}

#[test]
fn bounds_overlapping_rule_set_amplification_and_detects_woff2_collection_duplicate_tags() {
    let maxp = build_maxp(120);
    let cmap = build_cmap_format12(0x20, 0x7E, 1);
    let pad = vec![0u8; 65_536];

    // 1) Overlapping-offset GSUB Type 6 bomb: 500 lookups x 1000 rule sets = 500,000 > 131,072
    let gsub_bomb = build_overlapping_rule_set_bomb(6, 500, 1000);
    let gsub_rep = inspect_font_bytes(&build_sfnt(
        *b"\x00\x01\x00\x00",
        &[
            (*b"GSUB", &gsub_bomb),
            (*b"cmap", &cmap),
            (*b"glyf", &pad),
            (*b"maxp", &maxp),
        ],
    ))
    .unwrap();
    assert_eq!(gsub_rep.verdict, FontVerdict::Review);
    assert!(gsub_rep.gsub.cap_overflow);
    assert!(
        gsub_rep
            .findings
            .iter()
            .any(|f| f.code == "table_cap_overflow" && f.table.as_deref() == Some("GSUB"))
    );

    // 2) Overlapping-offset GPOS Type 8 bomb: 500 lookups x 1000 rule sets = 500,000 > 131,072
    let gpos_bomb = build_overlapping_rule_set_bomb(8, 500, 1000);
    let gpos_rep = inspect_font_bytes(&build_sfnt(
        *b"\x00\x01\x00\x00",
        &[
            (*b"GPOS", &gpos_bomb),
            (*b"cmap", &cmap),
            (*b"glyf", &pad),
            (*b"maxp", &maxp),
        ],
    ))
    .unwrap();
    assert_eq!(gpos_rep.verdict, FontVerdict::Review);
    assert!(gpos_rep.gpos.cap_overflow);
    assert!(
        gpos_rep
            .findings
            .iter()
            .any(|f| f.code == "table_cap_overflow" && f.table.as_deref() == Some("GPOS"))
    );

    // 3) WOFF2 collection: two faces sharing tables -> Allow (no duplicate within a face)
    let woff2_col_ok =
        build_woff2_collection(&[(*b"cmap", &cmap), (*b"maxp", &maxp)], &[&[0, 1], &[0, 1]]);
    let col_ok_rep = inspect_font_bytes(&woff2_col_ok).unwrap();
    assert_eq!(col_ok_rep.verdict, FontVerdict::Allow);
    assert_eq!(col_ok_rep.face_count, 2);
    assert!(col_ok_rep.duplicate_tables.is_empty());

    // 4) WOFF2 collection: one face references two SVG entries -> Block (duplicate_table_tag + svg_script)
    let evil_svg = build_svg_table(b"<svg><script>alert(1)</script></svg>");
    let benign_svg = build_svg_table(b"<svg><path d=\"M0 0h1v1z\"/></svg>");
    let woff2_col_dup = build_woff2_collection(
        &[
            (*b"cmap", &cmap),
            (*b"maxp", &maxp),
            (*b"SVG ", &evil_svg),
            (*b"SVG ", &benign_svg),
        ],
        &[&[0, 1], &[0, 1, 2, 3]],
    );
    let col_dup_rep = inspect_font_bytes(&woff2_col_dup).unwrap();
    assert_eq!(col_dup_rep.verdict, FontVerdict::Block);
    assert!(!col_dup_rep.is_smartfont);
    assert_eq!(col_dup_rep.duplicate_tables, vec!["SVG "]);
    assert!(col_dup_rep.svg.has_script);
    assert!(
        col_dup_rep
            .findings
            .iter()
            .any(|f| f.code == "duplicate_table_tag")
    );
}

#[test]
fn detects_smartfonts_wide_context_chained_state_machines_and_feature_variations() {
    let maxp = build_maxp(120);
    let cmap = build_cmap_format12(0x20, 0x7E, 1);
    let pad = vec![0u8; 4096];

    // 1) Wide Format 3 ChainContextSubst on `calt` (#RRGGBB = 7 glyphs) -> smartfont review
    let mut fmt3_sub = Vec::new();
    write_u16(&mut fmt3_sub, 3); // Format 3
    write_u16(&mut fmt3_sub, 2); // backtrack = 2
    write_u16(&mut fmt3_sub, 0);
    write_u16(&mut fmt3_sub, 0);
    write_u16(&mut fmt3_sub, 1); // input = 1
    write_u16(&mut fmt3_sub, 0);
    write_u16(&mut fmt3_sub, 4); // lookahead = 4
    for _ in 0..4 {
        write_u16(&mut fmt3_sub, 0);
    }
    write_u16(&mut fmt3_sub, 0); // seqLookupCount = 0

    let mut wide_gsub = Vec::new();
    write_u16(&mut wide_gsub, 1);
    write_u16(&mut wide_gsub, 0);
    write_u16(&mut wide_gsub, 10);
    write_u16(&mut wide_gsub, 12);
    write_u16(&mut wide_gsub, 26);
    write_u16(&mut wide_gsub, 0); // ScriptList empty
    write_u16(&mut wide_gsub, 1); // FeatureList: 1 feature `calt` -> lookup 0
    wide_gsub.extend_from_slice(b"calt");
    write_u16(&mut wide_gsub, 8);
    write_u16(&mut wide_gsub, 0);
    write_u16(&mut wide_gsub, 1);
    write_u16(&mut wide_gsub, 0);
    write_u16(&mut wide_gsub, 1); // LookupList: 1 lookup Type 6
    write_u16(&mut wide_gsub, 4);
    write_u16(&mut wide_gsub, 6);
    write_u16(&mut wide_gsub, 0);
    write_u16(&mut wide_gsub, 1);
    write_u16(&mut wide_gsub, 8);
    wide_gsub.extend_from_slice(&fmt3_sub);

    let wide_rep = inspect_font_bytes(&build_sfnt(
        *b"\x00\x01\x00\x00",
        &[
            (*b"GSUB", &wide_gsub),
            (*b"cmap", &cmap),
            (*b"glyf", &pad),
            (*b"maxp", &maxp),
        ],
    ))
    .unwrap();
    assert!(wide_rep.is_smartfont);
    assert_eq!(wide_rep.verdict, FontVerdict::Review);
    assert_eq!(wide_rep.gsub.max_context_span, 7);
    assert_eq!(wide_rep.gsub.wide_context_rule_count, 1);
    assert!(
        wide_rep
            .findings
            .iter()
            .any(|f| f.code == "gsub_wide_context_rule")
    );
    let human = format_human_report(None, &wide_rep);
    assert!(human.contains("Verdict: REVIEW | Smartfont: yes"));

    // 2) Multi-pass 48-lookup `calt` state machine (3-glyph rules) -> gsub_smartfont_state_machine
    let lookup_count = 48u16;
    let lookup_list_off = 24 + lookup_count * 2;
    let single_lookup_rel = 2 + lookup_count * 2;
    let mut chain_gsub = Vec::new();
    write_u16(&mut chain_gsub, 1);
    write_u16(&mut chain_gsub, 0);
    write_u16(&mut chain_gsub, 10);
    write_u16(&mut chain_gsub, 12);
    write_u16(&mut chain_gsub, lookup_list_off);
    write_u16(&mut chain_gsub, 0);
    write_u16(&mut chain_gsub, 1);
    chain_gsub.extend_from_slice(b"calt");
    write_u16(&mut chain_gsub, 8);
    write_u16(&mut chain_gsub, 0);
    write_u16(&mut chain_gsub, lookup_count);
    for idx in 0..lookup_count {
        write_u16(&mut chain_gsub, idx);
    }
    write_u16(&mut chain_gsub, lookup_count);
    for _ in 0..lookup_count {
        write_u16(&mut chain_gsub, single_lookup_rel);
    }
    write_u16(&mut chain_gsub, 6);
    write_u16(&mut chain_gsub, 0);
    write_u16(&mut chain_gsub, 1);
    write_u16(&mut chain_gsub, 8);
    write_u16(&mut chain_gsub, 3); // Format 3, span = 1+1+1 = 3
    write_u16(&mut chain_gsub, 1);
    write_u16(&mut chain_gsub, 0);
    write_u16(&mut chain_gsub, 1);
    write_u16(&mut chain_gsub, 0);
    write_u16(&mut chain_gsub, 1);
    write_u16(&mut chain_gsub, 0);
    write_u16(&mut chain_gsub, 0);

    let chain_rep = inspect_font_bytes(&build_sfnt(
        *b"\x00\x01\x00\x00",
        &[
            (*b"GSUB", &chain_gsub),
            (*b"cmap", &cmap),
            (*b"glyf", &pad),
            (*b"maxp", &maxp),
        ],
    ))
    .unwrap();
    assert!(chain_rep.is_smartfont);
    assert_eq!(chain_rep.verdict, FontVerdict::Review);
    assert_eq!(chain_rep.gsub.chained_context_lookup_count, 48);
    assert!(
        chain_rep
            .findings
            .iter()
            .any(|f| f.code == "gsub_smartfont_state_machine")
    );

    // 3) GSUB 1.1 FeatureVariations alternate-feature active lookup attribution
    let mut fv_gsub = Vec::new();
    write_u16(&mut fv_gsub, 1);
    write_u16(&mut fv_gsub, 1);
    write_u16(&mut fv_gsub, 14);
    write_u16(&mut fv_gsub, 16);
    write_u16(&mut fv_gsub, 28);
    write_u32(&mut fv_gsub, 46);
    write_u16(&mut fv_gsub, 0); // ScriptList at 14
    write_u16(&mut fv_gsub, 1); // FeatureList at 16: `calt` with 0 base lookups
    fv_gsub.extend_from_slice(b"calt");
    write_u16(&mut fv_gsub, 8);
    write_u16(&mut fv_gsub, 0);
    write_u16(&mut fv_gsub, 0);
    write_u16(&mut fv_gsub, 1); // LookupList at 28: Lookup 0 Type 6 Format 3
    write_u16(&mut fv_gsub, 4);
    write_u16(&mut fv_gsub, 6);
    write_u16(&mut fv_gsub, 0);
    write_u16(&mut fv_gsub, 1);
    write_u16(&mut fv_gsub, 8);
    write_u16(&mut fv_gsub, 3);
    write_u16(&mut fv_gsub, 0);
    write_u16(&mut fv_gsub, 0);
    // FeatureVariations at 46
    write_u16(&mut fv_gsub, 1);
    write_u16(&mut fv_gsub, 0);
    write_u32(&mut fv_gsub, 1);
    write_u32(&mut fv_gsub, 0);
    write_u32(&mut fv_gsub, 16); // subst at 62
    write_u16(&mut fv_gsub, 1);
    write_u16(&mut fv_gsub, 0);
    write_u16(&mut fv_gsub, 2);
    write_u16(&mut fv_gsub, 0);
    write_u32(&mut fv_gsub, 18); // altFeat at 80
    write_u16(&mut fv_gsub, 99);
    write_u32(&mut fv_gsub, 18);
    write_u16(&mut fv_gsub, 0);
    write_u16(&mut fv_gsub, 1);
    write_u16(&mut fv_gsub, 0);

    let fv_rep = inspect_font_bytes(&build_sfnt(
        *b"\x00\x01\x00\x00",
        &[
            (*b"GSUB", &fv_gsub),
            (*b"cmap", &cmap),
            (*b"glyf", &pad),
            (*b"maxp", &maxp),
        ],
    ))
    .unwrap();
    assert!(fv_rep.is_smartfont);
    assert_eq!(fv_rep.verdict, FontVerdict::Review);
    assert_eq!(fv_rep.gsub.feature_variation_count, 1);
    assert_eq!(fv_rep.gsub.optional_active_lookup_features, vec!["calt"]);
    assert_eq!(fv_rep.gsub.required_active_lookup_features, vec!["rvrn"]);
    assert!(
        fv_rep
            .findings
            .iter()
            .any(|f| f.code == "gsub_feature_variations_active_shaping")
    );

    // 4) starter.py 3-letter word-swap pipeline (`sub t e h by box; sub box by t h.ink e;`)
    let lig3 = build_ligature_subtable(&[3]);
    let mult3 = build_multiple_subst_subtable(&[3]);
    let mut swap_gsub = Vec::new();
    write_u16(&mut swap_gsub, 1);
    write_u16(&mut swap_gsub, 0);
    write_u16(&mut swap_gsub, 10);
    write_u16(&mut swap_gsub, 12);
    write_u16(&mut swap_gsub, 28);
    write_u16(&mut swap_gsub, 0); // ScriptList
    write_u16(&mut swap_gsub, 1); // FeatureList: `calt` -> lookups 0, 1
    swap_gsub.extend_from_slice(b"calt");
    write_u16(&mut swap_gsub, 8);
    write_u16(&mut swap_gsub, 0);
    write_u16(&mut swap_gsub, 2);
    write_u16(&mut swap_gsub, 0);
    write_u16(&mut swap_gsub, 1);
    // LookupList at 28
    let l0_len = 8 + lig3.len();
    write_u16(&mut swap_gsub, 2);
    write_u16(&mut swap_gsub, 6);
    write_u16(&mut swap_gsub, (6 + l0_len) as u16);
    write_u16(&mut swap_gsub, 4);
    write_u16(&mut swap_gsub, 0);
    write_u16(&mut swap_gsub, 1);
    write_u16(&mut swap_gsub, 8);
    swap_gsub.extend_from_slice(&lig3);
    write_u16(&mut swap_gsub, 2);
    write_u16(&mut swap_gsub, 0);
    write_u16(&mut swap_gsub, 1);
    write_u16(&mut swap_gsub, 8);
    swap_gsub.extend_from_slice(&mult3);

    let swap_rep = inspect_font_bytes(&build_sfnt(
        *b"\x00\x01\x00\x00",
        &[
            (*b"GSUB", &swap_gsub),
            (*b"cmap", &cmap),
            (*b"glyf", &pad),
            (*b"maxp", &maxp),
        ],
    ))
    .unwrap();
    assert!(swap_rep.is_smartfont);
    assert_eq!(swap_rep.verdict, FontVerdict::Review);
    assert!(
        swap_rep
            .findings
            .iter()
            .any(|f| f.code == "gsub_word_swap_pipeline")
    );
}
