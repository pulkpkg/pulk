pub mod archive;
#[allow(dead_code)]
#[path = "constants.generated.rs"]
pub mod constants;
pub mod container;
pub mod tables;

use std::{collections::BTreeSet, fs, path::Path};

use serde::Serialize;
use sha2::{Digest, Sha256};

use self::{
    constants::{
        GPOS_MASSIVE_RULE_THRESHOLD, GPOS_REQUIRED_ACTIVE_BYTES_THRESHOLD,
        GPOS_REQUIRED_ACTIVE_MIN_RULES_FOR_BYTES, GPOS_REQUIRED_ACTIVE_RULE_THRESHOLD,
        GPOS_REVIEW_BYTE_THRESHOLD, GPOS_REVIEW_RATIO_THRESHOLD, GSUB_LONG_LIGATURE_THRESHOLD,
        GSUB_MASSIVE_RULE_THRESHOLD, GSUB_MULTIPLE_SUBST_EXPANSION_THRESHOLD,
        GSUB_MULTIPLE_SUBST_VOLUME_THRESHOLD, GSUB_REQUIRED_ACTIVE_BYTES_THRESHOLD,
        GSUB_REQUIRED_ACTIVE_RULE_THRESHOLD, GSUB_REVIEW_BYTE_THRESHOLD,
        GSUB_REVIEW_RATIO_THRESHOLD, GSUB_SMARTFONT_LOOKUP_CHAIN_THRESHOLD,
        GSUB_WIDE_CONTEXT_THRESHOLD, GSUB_WORD_SWAP_MIN_SPAN, MAX_INPUT_BYTES, MAX_SVG_DOCS,
        STATE_MACHINE_REVIEW_BYTES_THRESHOLD, UNMAPPED_RATIO_HIGH_THRESHOLD,
        is_reverse_chain_suspicious_feature,
    },
    container::{ContainerError, FontContainerFormat, ParsedFace, parse_container},
    tables::{
        ColorTablesSummary, GlyphMappingSummary, GposSummary, GsubSummary,
        StateMachineTablesSummary, SvgTableSummary, VariationAxesSummary, inspect_color_tables,
        inspect_fvar, inspect_glyph_mapping, inspect_gpos_detailed, inspect_gsub_detailed,
        inspect_state_machines, inspect_svg_table_with_limits, tag_to_string,
    },
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FontVerdict {
    Allow,
    Review,
    Block,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FindingSeverity {
    Info,
    Warn,
    Block,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FontFinding {
    pub code: String,
    pub severity: FindingSeverity,
    pub table: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FontInspectionReport {
    pub container: FontContainerFormat,
    pub sha256: String,
    pub input_bytes: usize,
    pub decompressed_bytes: usize,
    pub expansion_ratio: f64,
    pub face_count: usize,
    pub tables: Vec<String>,
    pub duplicate_tables: Vec<String>,
    pub has_wasm_table: bool,
    pub wasm_bytes: usize,
    pub svg: SvgTableSummary,
    pub state_machines: StateMachineTablesSummary,
    pub gsub: GsubSummary,
    pub gpos: GposSummary,
    pub color: ColorTablesSummary,
    pub variation: VariationAxesSummary,
    pub glyph_mapping: GlyphMappingSummary,
    pub is_smartfont: bool,
    pub verdict: FontVerdict,
    pub findings: Vec<FontFinding>,
}

#[derive(Default)]
struct MergeState {
    all_tables: BTreeSet<String>,
    duplicate_tables: BTreeSet<String>,
    has_wasm_table: bool,
    wasm_bytes: usize,
    svg: SvgTableSummary,
    svg_bomb: Option<String>,
    state_machines: StateMachineTablesSummary,
    gsub: GsubSummary,
    gsub_multiple_subst_common_rules: usize,
    gsub_reverse_chain_features: BTreeSet<String>,
    gsub_reverse_chain_script_required: bool,
    gpos: GposSummary,
    gpos_active_rule_count: usize,
    color: ColorTablesSummary,
    variation: VariationAxesSummary,
    glyph_mapping: GlyphMappingSummary,
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub fn inspect_font_file(path: &Path) -> Result<FontInspectionReport, String> {
    let meta =
        fs::metadata(path).map_err(|err| format!("failed to stat {}: {err}", path.display()))?;
    if meta.len() as usize > MAX_INPUT_BYTES {
        return Ok(decompression_bomb_report(
            &[],
            format!(
                "font file {} exceeds maximum size ({} > {MAX_INPUT_BYTES} bytes)",
                path.display(),
                meta.len()
            ),
            meta.len() as usize,
        ));
    }
    let bytes =
        fs::read(path).map_err(|err| format!("failed to read {}: {err}", path.display()))?;
    inspect_font_bytes(&bytes)
}

pub(crate) fn decompression_bomb_report(
    raw_bytes: &[u8],
    reason: String,
    input_bytes: usize,
) -> FontInspectionReport {
    let format = match raw_bytes.get(..4) {
        Some(b"wOFF") => FontContainerFormat::Woff1,
        Some(b"wOF2") => FontContainerFormat::Woff2,
        Some(b"ttcf") => FontContainerFormat::TrueTypeCollection,
        Some(b"OTTO") => FontContainerFormat::SfntOpenTypeCff,
        _ => FontContainerFormat::SfntTrueType,
    };
    FontInspectionReport {
        container: format,
        sha256: sha256_hex(raw_bytes),
        input_bytes,
        decompressed_bytes: 0,
        expansion_ratio: 0.0,
        face_count: 0,
        tables: Vec::new(),
        duplicate_tables: Vec::new(),
        has_wasm_table: false,
        wasm_bytes: 0,
        svg: SvgTableSummary::default(),
        state_machines: StateMachineTablesSummary::default(),
        gsub: GsubSummary::default(),
        gpos: GposSummary::default(),
        color: ColorTablesSummary::default(),
        variation: VariationAxesSummary::default(),
        glyph_mapping: GlyphMappingSummary::default(),
        is_smartfont: false,
        verdict: FontVerdict::Block,
        findings: vec![FontFinding {
            code: "decompression_bomb".to_owned(),
            severity: FindingSeverity::Block,
            table: None,
            message: reason,
        }],
    }
}

pub fn inspect_font_bytes(bytes: &[u8]) -> Result<FontInspectionReport, String> {
    let digest = sha256_hex(bytes);
    let parsed = match parse_container(bytes) {
        Ok(parsed) => parsed,
        Err(ContainerError::DecompressionBomb(reason)) => {
            return Ok(decompression_bomb_report(bytes, reason, bytes.len()));
        }
        Err(err) => return Err(err.message().to_owned()),
    };

    let mut state = MergeState::default();
    for face in &parsed.faces {
        merge_face(face, &mut state);
    }

    let duplicate_tables: Vec<String> = state.duplicate_tables.iter().cloned().collect();
    let findings = evaluate_findings(&state, &duplicate_tables);
    let is_smartfont = findings.iter().any(|f| f.severity == FindingSeverity::Warn);
    let verdict = verdict_from_findings(&findings);

    Ok(FontInspectionReport {
        container: parsed.format,
        sha256: digest,
        input_bytes: parsed.input_bytes,
        decompressed_bytes: parsed.decompressed_bytes,
        expansion_ratio: (parsed.expansion_ratio * 100.0).round() / 100.0,
        face_count: parsed.faces.len(),
        tables: state.all_tables.into_iter().collect(),
        duplicate_tables,
        has_wasm_table: state.has_wasm_table,
        wasm_bytes: state.wasm_bytes,
        svg: state.svg,
        state_machines: state.state_machines,
        gsub: state.gsub,
        gpos: state.gpos,
        color: state.color,
        variation: state.variation,
        glyph_mapping: state.glyph_mapping,
        is_smartfont,
        verdict,
        findings,
    })
}

fn merge_face(face: &ParsedFace<'_>, state: &mut MergeState) {
    for tag in face.tables.keys() {
        state.all_tables.insert(tag_to_string(*tag));
    }
    for tag in &face.duplicate_tags {
        state.duplicate_tables.insert(tag_to_string(*tag));
    }

    if let Some(wasm_list) = face.tables.get(b"Wasm") {
        for wasm in wasm_list {
            state.has_wasm_table = true;
            state.wasm_bytes = state.wasm_bytes.saturating_add(wasm.len());
        }
    }

    if let Some(svg_list) = face.tables.get(b"SVG ") {
        for svg_data in svg_list {
            let (face_svg, face_bomb) = inspect_svg_table_with_limits(svg_data);
            if state.svg_bomb.is_none() {
                state.svg_bomb = face_bomb;
            }
            state.svg.present = true;
            state.svg.byte_size = state.svg.byte_size.saturating_add(face_svg.byte_size);
            state.svg.document_count = state
                .svg
                .document_count
                .saturating_add(face_svg.document_count);
            state.svg.has_script |= face_svg.has_script;
            state.svg.has_event_handler |= face_svg.has_event_handler;
            state.svg.has_foreign_object |= face_svg.has_foreign_object;
            state.svg.has_javascript_uri |= face_svg.has_javascript_uri;
            state.svg.has_external_ref |= face_svg.has_external_ref;
            state.svg.cap_overflow |= face_svg.cap_overflow;
        }
    }

    merge_state_machines(face, state);
    merge_gsub(face, state);
    merge_gpos(face, state);
    merge_color_and_variation(face, state);
    merge_glyph_mapping(face, state);
}

fn merge_state_machines(face: &ParsedFace<'_>, state: &mut MergeState) {
    if let Some(list) = face.tables.get(b"morx") {
        for data in list {
            let sm = inspect_state_machines(Some(data.as_ref()), None, None);
            state.state_machines.has_morx |= sm.has_morx;
            state.state_machines.morx_bytes = state
                .state_machines
                .morx_bytes
                .saturating_add(sm.morx_bytes);
            state.state_machines.morx_chains = state
                .state_machines
                .morx_chains
                .saturating_add(sm.morx_chains);
        }
    }
    if let Some(list) = face.tables.get(b"mort") {
        for data in list {
            let sm = inspect_state_machines(None, Some(data.as_ref()), None);
            state.state_machines.has_mort |= sm.has_mort;
            state.state_machines.mort_bytes = state
                .state_machines
                .mort_bytes
                .saturating_add(sm.mort_bytes);
            state.state_machines.mort_chains = state
                .state_machines
                .mort_chains
                .saturating_add(sm.mort_chains);
        }
    }
    if let Some(list) = face.tables.get(b"Silf") {
        for data in list {
            let sm = inspect_state_machines(None, None, Some(data.as_ref()));
            state.state_machines.has_silf |= sm.has_silf;
            state.state_machines.silf_bytes = state
                .state_machines
                .silf_bytes
                .saturating_add(sm.silf_bytes);
            state.state_machines.silf_subtables = state
                .state_machines
                .silf_subtables
                .saturating_add(sm.silf_subtables);
        }
    }
}

fn merge_gsub(face: &ParsedFace<'_>, state: &mut MergeState) {
    let Some(gsub_list) = face.tables.get(b"GSUB") else {
        return;
    };
    for gsub_data in gsub_list {
        let detailed = inspect_gsub_detailed(gsub_data, face.total_table_bytes);
        let face_gsub = detailed.summary;
        state.gsub_multiple_subst_common_rules = state
            .gsub_multiple_subst_common_rules
            .saturating_add(detailed.multiple_subst_common_feature_rules);
        state
            .gsub_reverse_chain_features
            .extend(detailed.reverse_chain_features);
        state.gsub_reverse_chain_script_required |= detailed.reverse_chain_script_required;

        state.gsub.present = true;
        state.gsub.byte_size = state.gsub.byte_size.saturating_add(face_gsub.byte_size);
        if face_gsub.byte_ratio > state.gsub.byte_ratio {
            state.gsub.byte_ratio = face_gsub.byte_ratio;
        }
        state.gsub.lookup_count = state
            .gsub
            .lookup_count
            .saturating_add(face_gsub.lookup_count);
        state.gsub.subtable_count = state
            .gsub
            .subtable_count
            .saturating_add(face_gsub.subtable_count);
        state.gsub.extension_wrapper_count = state
            .gsub
            .extension_wrapper_count
            .saturating_add(face_gsub.extension_wrapper_count);
        state.gsub.estimated_rule_count = state
            .gsub
            .estimated_rule_count
            .saturating_add(face_gsub.estimated_rule_count);
        state.gsub.chained_context_lookup_count = state
            .gsub
            .chained_context_lookup_count
            .saturating_add(face_gsub.chained_context_lookup_count);
        state.gsub.feature_variation_count = state
            .gsub
            .feature_variation_count
            .saturating_add(face_gsub.feature_variation_count);
        for (ty, count) in face_gsub.lookup_type_counts {
            *state.gsub.lookup_type_counts.entry(ty).or_insert(0) += count;
        }
        state.gsub.has_multiple_subst |= face_gsub.has_multiple_subst;
        state.gsub.has_context_subst |= face_gsub.has_context_subst;
        state.gsub.has_chain_context_subst |= face_gsub.has_chain_context_subst;
        state.gsub.has_reverse_chain_subst |= face_gsub.has_reverse_chain_subst;
        state.gsub.max_ligature_components = state
            .gsub
            .max_ligature_components
            .max(face_gsub.max_ligature_components);
        state.gsub.long_ligature_count = state
            .gsub
            .long_ligature_count
            .saturating_add(face_gsub.long_ligature_count);
        state.gsub.max_context_span = state.gsub.max_context_span.max(face_gsub.max_context_span);
        state.gsub.wide_context_rule_count = state
            .gsub
            .wide_context_rule_count
            .saturating_add(face_gsub.wide_context_rule_count);
        state.gsub.max_multiple_subst_expansion = state
            .gsub
            .max_multiple_subst_expansion
            .max(face_gsub.max_multiple_subst_expansion);
        state.gsub.cap_overflow |= face_gsub.cap_overflow;
        merge_sorted_unique(&mut state.gsub.scripts, face_gsub.scripts);
        merge_sorted_unique(
            &mut state.gsub.required_features,
            face_gsub.required_features,
        );
        merge_sorted_unique(
            &mut state.gsub.optional_features,
            face_gsub.optional_features,
        );
        merge_sorted_unique(
            &mut state.gsub.required_active_lookup_features,
            face_gsub.required_active_lookup_features,
        );
        merge_sorted_unique(
            &mut state.gsub.optional_active_lookup_features,
            face_gsub.optional_active_lookup_features,
        );
    }
}

fn merge_gpos(face: &ParsedFace<'_>, state: &mut MergeState) {
    let Some(gpos_list) = face.tables.get(b"GPOS") else {
        return;
    };
    for gpos_data in gpos_list {
        let detailed = inspect_gpos_detailed(gpos_data, face.total_table_bytes);
        let face_gpos = detailed.summary;
        state.gpos_active_rule_count = state
            .gpos_active_rule_count
            .saturating_add(detailed.active_rule_count);

        state.gpos.present = true;
        state.gpos.byte_size = state.gpos.byte_size.saturating_add(face_gpos.byte_size);
        if face_gpos.byte_ratio > state.gpos.byte_ratio {
            state.gpos.byte_ratio = face_gpos.byte_ratio;
        }
        state.gpos.lookup_count = state
            .gpos
            .lookup_count
            .saturating_add(face_gpos.lookup_count);
        state.gpos.subtable_count = state
            .gpos
            .subtable_count
            .saturating_add(face_gpos.subtable_count);
        state.gpos.extension_wrapper_count = state
            .gpos
            .extension_wrapper_count
            .saturating_add(face_gpos.extension_wrapper_count);
        state.gpos.estimated_rule_count = state
            .gpos
            .estimated_rule_count
            .saturating_add(face_gpos.estimated_rule_count);
        state.gpos.feature_variation_count = state
            .gpos
            .feature_variation_count
            .saturating_add(face_gpos.feature_variation_count);
        for (ty, count) in face_gpos.lookup_type_counts {
            *state.gpos.lookup_type_counts.entry(ty).or_insert(0) += count;
        }
        state.gpos.has_context_pos |= face_gpos.has_context_pos;
        state.gpos.has_chain_context_pos |= face_gpos.has_chain_context_pos;
        state.gpos.cap_overflow |= face_gpos.cap_overflow;
        merge_sorted_unique(
            &mut state.gpos.required_active_lookup_features,
            face_gpos.required_active_lookup_features,
        );
        merge_sorted_unique(
            &mut state.gpos.optional_active_lookup_features,
            face_gpos.optional_active_lookup_features,
        );
    }
}

fn merge_color_and_variation(face: &ParsedFace<'_>, state: &mut MergeState) {
    if let Some(colr_list) = face.tables.get(b"COLR") {
        for data in colr_list {
            let fc = inspect_color_tables(Some(data.as_ref()), None);
            if fc.has_colr {
                state.color.has_colr = true;
                state.color.colr_bytes = state.color.colr_bytes.saturating_add(fc.colr_bytes);
                state.color.colr_version = state.color.colr_version.max(fc.colr_version);
            }
        }
    }
    if let Some(cpal_list) = face.tables.get(b"CPAL") {
        for data in cpal_list {
            let fc = inspect_color_tables(None, Some(data.as_ref()));
            if fc.has_cpal {
                state.color.has_cpal = true;
                state.color.cpal_bytes = state.color.cpal_bytes.saturating_add(fc.cpal_bytes);
                state.color.cpal_palettes = state.color.cpal_palettes.max(fc.cpal_palettes);
                state.color.cpal_entries = state.color.cpal_entries.max(fc.cpal_entries);
            }
        }
    }
    if let Some(fvar_list) = face.tables.get(b"fvar") {
        for data in fvar_list {
            let fv = inspect_fvar(Some(data.as_ref()));
            if fv.has_fvar {
                state.variation.has_fvar = true;
                state.variation.axis_count = state.variation.axis_count.max(fv.axis_count);
                merge_sorted_unique(&mut state.variation.custom_axes, fv.custom_axes);
            }
        }
    }
}

fn merge_glyph_mapping(face: &ParsedFace<'_>, state: &mut MergeState) {
    let maxp_slice = face.tables.get(b"maxp").and_then(|list| {
        list.iter()
            .max_by_key(|d| container::read_u16_be(d, 4).unwrap_or(0))
            .map(AsRef::as_ref)
    });
    let cmaps: Vec<Option<&[u8]>> = match face.tables.get(b"cmap") {
        Some(list) if !list.is_empty() => list.iter().map(|d| Some(d.as_ref())).collect(),
        _ => vec![None],
    };
    for cmap_slice in cmaps {
        let face_glyph = inspect_glyph_mapping(maxp_slice, cmap_slice);
        if face_glyph.unmapped_glyph_ratio > state.glyph_mapping.unmapped_glyph_ratio
            || state.glyph_mapping.num_glyphs == 0
        {
            state.glyph_mapping.num_glyphs = face_glyph.num_glyphs;
            state.glyph_mapping.mapped_glyphs = face_glyph.mapped_glyphs;
            state.glyph_mapping.unmapped_glyph_ratio = face_glyph.unmapped_glyph_ratio;
        }
    }
}

fn merge_sorted_unique(target: &mut Vec<String>, incoming: Vec<String>) {
    let mut set: BTreeSet<String> = target.drain(..).collect();
    set.extend(incoming);
    target.extend(set);
}

fn is_non_arabic_script(scripts: &[String]) -> bool {
    if scripts.is_empty() {
        return true;
    }
    let has_arab = scripts.iter().any(|s| s == "arab");
    if !has_arab {
        return true;
    }
    scripts.iter().any(|s| s != "arab" && s != "DFLT")
}

fn evaluate_findings(state: &MergeState, duplicate_tables: &[String]) -> Vec<FontFinding> {
    let mut findings = Vec::new();

    if let Some(reason) = state.svg_bomb.as_deref() {
        findings.push(FontFinding {
            code: "decompression_bomb".to_owned(),
            severity: FindingSeverity::Block,
            table: Some("SVG ".to_owned()),
            message: reason.to_owned(),
        });
    }

    if !duplicate_tables.is_empty() {
        findings.push(FontFinding {
            code: "duplicate_table_tag".to_owned(),
            severity: FindingSeverity::Block,
            table: Some(duplicate_tables.join(",")),
            message: format!(
                "font container declares duplicate table tag(s) [{}] (polyglot directory bypass)",
                duplicate_tables.join(", ")
            ),
        });
    }

    if state.has_wasm_table {
        findings.push(FontFinding {
            code: "wasm_table".to_owned(),
            severity: FindingSeverity::Block,
            table: Some("Wasm".to_owned()),
            message: format!(
                "font contains executable WebAssembly shaper table (`Wasm`, {} bytes)",
                state.wasm_bytes
            ),
        });
    }

    push_svg_findings(&state.svg, &mut findings);
    push_state_machine_findings(&state.state_machines, &state.glyph_mapping, &mut findings);
    push_gsub_findings(state, &mut findings);
    push_gpos_findings(state, &mut findings);
    push_variation_findings(state, &mut findings);

    findings
}

fn push_svg_findings(svg: &SvgTableSummary, findings: &mut Vec<FontFinding>) {
    if !svg.present {
        return;
    }
    if svg.has_script {
        findings.push(FontFinding {
            code: "svg_script".to_owned(),
            severity: FindingSeverity::Block,
            table: Some("SVG ".to_owned()),
            message: "OpenType `SVG ` table contains a `<script>` or `<handler>` element"
                .to_owned(),
        });
    }
    if svg.has_event_handler {
        findings.push(FontFinding {
            code: "svg_event_handler".to_owned(),
            severity: FindingSeverity::Block,
            table: Some("SVG ".to_owned()),
            message:
                "OpenType `SVG ` table contains an inline `on*=` event handler or SMIL event target"
                    .to_owned(),
        });
    }
    if svg.has_foreign_object {
        findings.push(FontFinding {
            code: "svg_foreign_object".to_owned(),
            severity: FindingSeverity::Block,
            table: Some("SVG ".to_owned()),
            message: "OpenType `SVG ` table contains `<foreignObject>`".to_owned(),
        });
    }
    if svg.has_javascript_uri {
        findings.push(FontFinding {
            code: "svg_javascript_uri".to_owned(),
            severity: FindingSeverity::Block,
            table: Some("SVG ".to_owned()),
            message: "OpenType `SVG ` table contains an active script/data URI".to_owned(),
        });
    }
    if svg.has_external_ref {
        findings.push(FontFinding {
            code: "svg_external_ref".to_owned(),
            severity: FindingSeverity::Block,
            table: Some("SVG ".to_owned()),
            message: "OpenType `SVG ` table contains an external URL reference".to_owned(),
        });
    }
    if svg.cap_overflow {
        findings.push(FontFinding {
            code: "table_cap_overflow".to_owned(),
            severity: FindingSeverity::Block,
            table: Some("SVG ".to_owned()),
            message: format!(
                "OpenType `SVG ` table document count exceeds inspection cap ({} > {MAX_SVG_DOCS})",
                svg.document_count
            ),
        });
    }
}

fn push_state_machine_findings(
    state_machines: &StateMachineTablesSummary,
    glyph_mapping: &GlyphMappingSummary,
    findings: &mut Vec<FontFinding>,
) {
    if !state_machines.has_morx && !state_machines.has_mort && !state_machines.has_silf {
        return;
    }
    let sm_bytes = state_machines
        .morx_bytes
        .saturating_add(state_machines.mort_bytes)
        .saturating_add(state_machines.silf_bytes);
    let severity = if sm_bytes >= STATE_MACHINE_REVIEW_BYTES_THRESHOLD
        || glyph_mapping.unmapped_glyph_ratio >= UNMAPPED_RATIO_HIGH_THRESHOLD
    {
        FindingSeverity::Warn
    } else {
        FindingSeverity::Info
    };
    let mut names = Vec::new();
    if state_machines.has_morx {
        names.push("morx");
    }
    if state_machines.has_mort {
        names.push("mort");
    }
    if state_machines.has_silf {
        names.push("Silf");
    }
    findings.push(FontFinding {
        code: "state_machine_table".to_owned(),
        severity,
        table: Some(names.join(",")),
        message: format!(
            "font contains state-machine shaping table(s) ({}, {sm_bytes} bytes)",
            names.join(", ")
        ),
    });
}

fn push_gsub_findings(state: &MergeState, findings: &mut Vec<FontFinding>) {
    let gsub = &state.gsub;
    if !gsub.present {
        return;
    }

    if gsub.cap_overflow {
        findings.push(FontFinding {
            code: "table_cap_overflow".to_owned(),
            severity: FindingSeverity::Warn,
            table: Some("GSUB".to_owned()),
            message: "GSUB table exceeded inspection iteration cap (possible padding/evasion)"
                .to_owned(),
        });
    }

    let has_active_lookup = gsub.has_multiple_subst
        || gsub.has_context_subst
        || gsub.has_chain_context_subst
        || gsub.has_reverse_chain_subst;

    if !gsub.required_active_lookup_features.is_empty()
        && (gsub.estimated_rule_count >= GSUB_REQUIRED_ACTIVE_RULE_THRESHOLD
            || gsub.byte_size >= GSUB_REQUIRED_ACTIVE_BYTES_THRESHOLD
            || gsub.byte_ratio >= GSUB_REVIEW_RATIO_THRESHOLD)
    {
        findings.push(FontFinding {
            code: "gsub_required_active_shaping".to_owned(),
            severity: FindingSeverity::Warn,
            table: Some("GSUB".to_owned()),
            message: format!(
                "always-on GSUB feature(s) [{}] drive active substitution lookups ({} estimated rules, {} bytes, {:.1}% of font)",
                gsub.required_active_lookup_features.join(", "),
                gsub.estimated_rule_count,
                gsub.byte_size,
                gsub.byte_ratio * 100.0
            ),
        });
    }

    if gsub.byte_size >= GSUB_REVIEW_BYTE_THRESHOLD
        || gsub.byte_ratio >= GSUB_REVIEW_RATIO_THRESHOLD
        || (has_active_lookup && gsub.estimated_rule_count >= GSUB_MASSIVE_RULE_THRESHOLD)
    {
        findings.push(FontFinding {
            code: "gsub_heavy_program".to_owned(),
            severity: FindingSeverity::Warn,
            table: Some("GSUB".to_owned()),
            message: format!(
                "large GSUB shaping table ({} bytes, {:.1}% of font, {} lookups, {} estimated rules)",
                gsub.byte_size,
                gsub.byte_ratio * 100.0,
                gsub.lookup_count,
                gsub.estimated_rule_count
            ),
        });
    }

    if gsub.chained_context_lookup_count >= GSUB_SMARTFONT_LOOKUP_CHAIN_THRESHOLD {
        findings.push(FontFinding {
            code: "gsub_smartfont_state_machine".to_owned(),
            severity: FindingSeverity::Warn,
            table: Some("GSUB".to_owned()),
            message: format!(
                "GSUB chains {} contextual substitution lookups across active shaping features (threshold >= {GSUB_SMARTFONT_LOOKUP_CHAIN_THRESHOLD})",
                gsub.chained_context_lookup_count
            ),
        });
    }

    if gsub.feature_variation_count > 0
        && (has_active_lookup || gsub.max_ligature_components >= GSUB_LONG_LIGATURE_THRESHOLD)
    {
        findings.push(FontFinding {
            code: "gsub_feature_variations_active_shaping".to_owned(),
            severity: FindingSeverity::Warn,
            table: Some("GSUB".to_owned()),
            message: format!(
                "GSUB v1.1 declares {} FeatureVariation record(s) paired with active substitution lookups",
                gsub.feature_variation_count
            ),
        });
    }

    if gsub.max_ligature_components >= GSUB_LONG_LIGATURE_THRESHOLD {
        findings.push(FontFinding {
            code: "gsub_long_word_ligature".to_owned(),
            severity: FindingSeverity::Warn,
            table: Some("GSUB".to_owned()),
            message: format!(
                "GSUB LookupType 4 contains {} long word-length ligature rule(s) (max {} components, threshold >= {GSUB_LONG_LIGATURE_THRESHOLD})",
                gsub.long_ligature_count, gsub.max_ligature_components
            ),
        });
    }

    if gsub.max_context_span >= GSUB_WIDE_CONTEXT_THRESHOLD {
        findings.push(FontFinding {
            code: "gsub_wide_context_rule".to_owned(),
            severity: FindingSeverity::Warn,
            table: Some("GSUB".to_owned()),
            message: format!(
                "GSUB contextual substitution matches {} wide glyph sequence rule(s) (max span {} glyphs, threshold >= {GSUB_WIDE_CONTEXT_THRESHOLD})",
                gsub.wide_context_rule_count, gsub.max_context_span
            ),
        });
    }

    if gsub.max_ligature_components >= GSUB_WORD_SWAP_MIN_SPAN
        && gsub.max_multiple_subst_expansion >= GSUB_WORD_SWAP_MIN_SPAN
    {
        findings.push(FontFinding {
            code: "gsub_word_swap_pipeline".to_owned(),
            severity: FindingSeverity::Warn,
            table: Some("GSUB".to_owned()),
            message: format!(
                "GSUB combines multi-glyph ligature collapse (max {} components) with LookupType 2 glyph expansion (max {} glyphs)",
                gsub.max_ligature_components, gsub.max_multiple_subst_expansion
            ),
        });
    }

    if gsub.max_multiple_subst_expansion >= GSUB_MULTIPLE_SUBST_EXPANSION_THRESHOLD
        || state.gsub_multiple_subst_common_rules >= GSUB_MULTIPLE_SUBST_VOLUME_THRESHOLD
    {
        findings.push(FontFinding {
            code: "gsub_multiple_subst_expansion".to_owned(),
            severity: FindingSeverity::Warn,
            table: Some("GSUB".to_owned()),
            message: format!(
                "GSUB LookupType 2 performs 1-to-many glyph expansion (max expansion {}, {} rule(s) on common shaping features)",
                gsub.max_multiple_subst_expansion, state.gsub_multiple_subst_common_rules
            ),
        });
    }

    if gsub.has_reverse_chain_subst {
        let on_suspicious_feature = state.gsub_reverse_chain_script_required
            || state
                .gsub_reverse_chain_features
                .iter()
                .any(|f| is_reverse_chain_suspicious_feature(f));
        if on_suspicious_feature || is_non_arabic_script(&gsub.scripts) {
            let scripts_label = if gsub.scripts.is_empty() {
                "none".to_owned()
            } else {
                gsub.scripts.join(", ")
            };
            let features_label = if state.gsub_reverse_chain_features.is_empty() {
                "none".to_owned()
            } else {
                state
                    .gsub_reverse_chain_features
                    .iter()
                    .cloned()
                    .collect::<Vec<_>>()
                    .join(", ")
            };
            findings.push(FontFinding {
                code: "gsub_reverse_chain_subst".to_owned(),
                severity: FindingSeverity::Warn,
                table: Some("GSUB".to_owned()),
                message: format!(
                    "GSUB LookupType 8 (ReverseChainSingleSubst) detected on non-Arabic script or common shaping feature (scripts: [{scripts_label}], features: [{features_label}])"
                ),
            });
        }
    }

    if (state.color.has_colr || state.color.has_cpal)
        && has_active_lookup
        && state.glyph_mapping.unmapped_glyph_ratio >= UNMAPPED_RATIO_HIGH_THRESHOLD
    {
        findings.push(FontFinding {
            code: "colr_active_shaping_unmapped_glyphs".to_owned(),
            severity: FindingSeverity::Warn,
            table: Some("COLR".to_owned()),
            message: format!(
                "COLR/CPAL paired with active GSUB lookups and {:.1}% unmapped glyphs ({}/{} mapped)",
                state.glyph_mapping.unmapped_glyph_ratio * 100.0,
                state.glyph_mapping.mapped_glyphs,
                state.glyph_mapping.num_glyphs
            ),
        });
    } else if has_active_lookup
        && state.glyph_mapping.num_glyphs >= 64
        && state.glyph_mapping.unmapped_glyph_ratio >= UNMAPPED_RATIO_HIGH_THRESHOLD
    {
        findings.push(FontFinding {
            code: "high_unmapped_glyph_ratio".to_owned(),
            severity: FindingSeverity::Warn,
            table: Some("cmap".to_owned()),
            message: format!(
                "{:.1}% of glyphs are unmapped in cmap ({}/{} mapped) alongside active GSUB substitutions",
                state.glyph_mapping.unmapped_glyph_ratio * 100.0,
                state.glyph_mapping.mapped_glyphs,
                state.glyph_mapping.num_glyphs
            ),
        });
    }
}

fn push_gpos_findings(state: &MergeState, findings: &mut Vec<FontFinding>) {
    let gpos = &state.gpos;
    if !gpos.present {
        return;
    }

    if gpos.cap_overflow {
        findings.push(FontFinding {
            code: "table_cap_overflow".to_owned(),
            severity: FindingSeverity::Warn,
            table: Some("GPOS".to_owned()),
            message: "GPOS table exceeded inspection iteration cap (possible padding/evasion)"
                .to_owned(),
        });
    }

    let has_active_pos = gpos.has_context_pos || gpos.has_chain_context_pos;

    if !gpos.required_active_lookup_features.is_empty()
        && (state.gpos_active_rule_count >= GPOS_REQUIRED_ACTIVE_RULE_THRESHOLD
            || (gpos.byte_size >= GPOS_REQUIRED_ACTIVE_BYTES_THRESHOLD
                && state.gpos_active_rule_count >= GPOS_REQUIRED_ACTIVE_MIN_RULES_FOR_BYTES)
            || gpos.byte_ratio >= GPOS_REVIEW_RATIO_THRESHOLD)
    {
        findings.push(FontFinding {
            code: "gpos_required_active_positioning".to_owned(),
            severity: FindingSeverity::Warn,
            table: Some("GPOS".to_owned()),
            message: format!(
                "always-on GPOS feature(s) [{}] drive active contextual positioning ({} active rules, {} bytes, {:.1}% of font)",
                gpos.required_active_lookup_features.join(", "),
                state.gpos_active_rule_count,
                gpos.byte_size,
                gpos.byte_ratio * 100.0
            ),
        });
    }

    if (has_active_pos
        && (gpos.byte_size >= GPOS_REVIEW_BYTE_THRESHOLD
            || gpos.byte_ratio >= GPOS_REVIEW_RATIO_THRESHOLD
            || state.gpos_active_rule_count >= GPOS_MASSIVE_RULE_THRESHOLD))
        || (gpos.byte_size >= GPOS_REVIEW_BYTE_THRESHOLD
            && gpos.byte_ratio >= GPOS_REVIEW_RATIO_THRESHOLD)
    {
        findings.push(FontFinding {
            code: "gpos_heavy_program".to_owned(),
            severity: FindingSeverity::Warn,
            table: Some("GPOS".to_owned()),
            message: format!(
                "large GPOS positioning table ({} bytes, {:.1}% of font, {} lookups, {} estimated rules)",
                gpos.byte_size,
                gpos.byte_ratio * 100.0,
                gpos.lookup_count,
                gpos.estimated_rule_count
            ),
        });
    }
}

fn push_variation_findings(state: &MergeState, findings: &mut Vec<FontFinding>) {
    if !state.variation.has_fvar || state.variation.custom_axes.is_empty() {
        return;
    }
    let has_active_shaping = (state.gsub.present
        && (state.gsub.has_multiple_subst
            || state.gsub.has_context_subst
            || state.gsub.has_chain_context_subst
            || state.gsub.has_reverse_chain_subst
            || state.gsub.max_ligature_components >= GSUB_LONG_LIGATURE_THRESHOLD))
        || state.gpos.has_context_pos
        || state.gpos.has_chain_context_pos
        || state.color.has_colr
        || state.color.has_cpal;
    if has_active_shaping {
        findings.push(FontFinding {
            code: "fvar_custom_axes_active_shaping".to_owned(),
            severity: FindingSeverity::Warn,
            table: Some("fvar".to_owned()),
            message: format!(
                "variable font declares custom fvar axis/axes [{}] paired with active shaping or COLR tables",
                state.variation.custom_axes.join(", ")
            ),
        });
    }
}

fn verdict_from_findings(findings: &[FontFinding]) -> FontVerdict {
    let mut verdict = FontVerdict::Allow;
    for finding in findings {
        match finding.severity {
            FindingSeverity::Block => return FontVerdict::Block,
            FindingSeverity::Warn => verdict = FontVerdict::Review,
            FindingSeverity::Info => {}
        }
    }
    verdict
}

pub fn format_human_report(path: Option<&Path>, report: &FontInspectionReport) -> String {
    let mut lines = Vec::new();
    let label = path.map_or_else(|| "<bytes>".to_owned(), |p| p.display().to_string());
    let verdict = match report.verdict {
        FontVerdict::Allow => "ALLOW",
        FontVerdict::Review => "REVIEW",
        FontVerdict::Block => "BLOCK",
    };
    lines.push(format!("Font: {label}"));
    lines.push(format!(
        "Verdict: {verdict} | Smartfont: {} | Container: {:?} | Faces: {} | Size: {} B (decompressed {} B, {:.2}x)",
        if report.is_smartfont { "yes" } else { "no" },
        report.container,
        report.face_count,
        report.input_bytes,
        report.decompressed_bytes,
        report.expansion_ratio
    ));
    lines.push(format!("SHA-256: {}", report.sha256));
    lines.push(format!(
        "Glyphs: {}/{} mapped ({:.1}% unmapped) | Tables: {}",
        report.glyph_mapping.mapped_glyphs,
        report.glyph_mapping.num_glyphs,
        report.glyph_mapping.unmapped_glyph_ratio * 100.0,
        report.tables.join(", ")
    ));
    if !report.duplicate_tables.is_empty() {
        lines.push(format!(
            "Duplicate Tables: {}",
            report.duplicate_tables.join(", ")
        ));
    }
    if report.gsub.present {
        lines.push(format!(
            "GSUB: {} B ({:.1}%) | scripts: [{}] | lookups: {} (ext7: {}) | subtables: {} | est rules: {} | req active: [{}] | opt active: [{}]",
            report.gsub.byte_size,
            report.gsub.byte_ratio * 100.0,
            report.gsub.scripts.join(", "),
            report.gsub.lookup_count,
            report.gsub.extension_wrapper_count,
            report.gsub.subtable_count,
            report.gsub.estimated_rule_count,
            report.gsub.required_active_lookup_features.join(", "),
            report.gsub.optional_active_lookup_features.join(", "),
        ));
    }
    if report.gpos.present {
        lines.push(format!(
            "GPOS: {} B ({:.1}%) | lookups: {} (ext9: {}) | subtables: {} | est rules: {} | req active: [{}] | opt active: [{}]",
            report.gpos.byte_size,
            report.gpos.byte_ratio * 100.0,
            report.gpos.lookup_count,
            report.gpos.extension_wrapper_count,
            report.gpos.subtable_count,
            report.gpos.estimated_rule_count,
            report.gpos.required_active_lookup_features.join(", "),
            report.gpos.optional_active_lookup_features.join(", "),
        ));
    }
    if report.variation.has_fvar {
        lines.push(format!(
            "Variation (fvar): {} axis/axes | custom: [{}]",
            report.variation.axis_count,
            report.variation.custom_axes.join(", ")
        ));
    }
    if report.findings.is_empty() {
        lines.push("Findings: none".to_owned());
    } else {
        lines.push(format!("Findings ({}):", report.findings.len()));
        for finding in &report.findings {
            let sev = match finding.severity {
                FindingSeverity::Info => "info",
                FindingSeverity::Warn => "warn",
                FindingSeverity::Block => "block",
            };
            lines.push(format!("  [{sev}] {}: {}", finding.code, finding.message));
        }
    }
    lines.join("\n")
}
