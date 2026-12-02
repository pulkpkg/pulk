use std::{
    collections::{BTreeMap, BTreeSet},
    io::Read,
};

use flate2::read::GzDecoder;
use serde::Serialize;

pub use super::constants::{
    COMMON_SHAPING_FEATURES, GSUB_LONG_LIGATURE_THRESHOLD, GSUB_SMARTFONT_LOOKUP_CHAIN_THRESHOLD,
    GSUB_WIDE_CONTEXT_THRESHOLD, MAX_GSUB_LOOKUPS, MAX_GSUB_SETS_PER_SUBTABLE,
    MAX_GSUB_SUBTABLES_PER_LOOKUP, MAX_SVG_DOCS, REVERSE_CHAIN_SUSPICIOUS_FEATURES,
};
use super::{
    constants::{
        MAX_CMAP_SUBTABLES, MAX_FVAR_AXES, MAX_GSUB_FEATURES, MAX_GSUB_INNER_ENTRIES,
        MAX_GSUB_SCRIPTS, MAX_SVG_DOC_BYTES, SAFE_XML_NS_URLS, is_all_required_feature,
        is_common_shaping_feature, is_core_required_feature, is_gpos_core_required_feature,
        is_registered_fvar_axis,
    },
    container::{MAX_DECOMPRESSED_TABLE_BYTES, read_u16_be, read_u32_be},
};

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GsubSummary {
    pub present: bool,
    pub byte_size: usize,
    pub byte_ratio: f64,
    pub lookup_count: usize,
    pub subtable_count: usize,
    pub extension_wrapper_count: usize,
    pub lookup_type_counts: BTreeMap<u16, usize>,
    pub estimated_rule_count: usize,
    pub chained_context_lookup_count: usize,
    pub feature_variation_count: usize,
    pub scripts: Vec<String>,
    pub required_features: Vec<String>,
    pub optional_features: Vec<String>,
    pub required_active_lookup_features: Vec<String>,
    pub optional_active_lookup_features: Vec<String>,
    pub has_multiple_subst: bool,
    pub has_context_subst: bool,
    pub has_chain_context_subst: bool,
    pub has_reverse_chain_subst: bool,
    pub max_ligature_components: usize,
    pub long_ligature_count: usize,
    pub max_context_span: usize,
    pub wide_context_rule_count: usize,
    pub max_multiple_subst_expansion: usize,
    pub cap_overflow: bool,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct GsubInspection {
    pub summary: GsubSummary,
    pub multiple_subst_common_feature_rules: usize,
    pub reverse_chain_features: Vec<String>,
    pub reverse_chain_script_required: bool,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GposSummary {
    pub present: bool,
    pub byte_size: usize,
    pub byte_ratio: f64,
    pub lookup_count: usize,
    pub subtable_count: usize,
    pub extension_wrapper_count: usize,
    pub lookup_type_counts: BTreeMap<u16, usize>,
    pub estimated_rule_count: usize,
    pub feature_variation_count: usize,
    pub has_context_pos: bool,
    pub has_chain_context_pos: bool,
    pub required_active_lookup_features: Vec<String>,
    pub optional_active_lookup_features: Vec<String>,
    pub cap_overflow: bool,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct GposInspection {
    pub summary: GposSummary,
    pub active_rule_count: usize,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SvgTableSummary {
    pub present: bool,
    pub byte_size: usize,
    pub document_count: usize,
    pub has_script: bool,
    pub has_event_handler: bool,
    pub has_foreign_object: bool,
    pub has_javascript_uri: bool,
    pub has_external_ref: bool,
    pub cap_overflow: bool,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StateMachineTablesSummary {
    pub has_morx: bool,
    pub morx_bytes: usize,
    pub morx_chains: u32,
    pub has_mort: bool,
    pub mort_bytes: usize,
    pub mort_chains: u32,
    pub has_silf: bool,
    pub silf_bytes: usize,
    pub silf_subtables: u16,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ColorTablesSummary {
    pub has_colr: bool,
    pub colr_version: Option<u16>,
    pub colr_bytes: usize,
    pub has_cpal: bool,
    pub cpal_palettes: Option<u16>,
    pub cpal_entries: Option<u16>,
    pub cpal_bytes: usize,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VariationAxesSummary {
    pub has_fvar: bool,
    pub axis_count: u16,
    pub custom_axes: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GlyphMappingSummary {
    pub num_glyphs: u16,
    pub mapped_glyphs: usize,
    pub unmapped_glyph_ratio: f64,
}

pub fn tag_to_string(tag: [u8; 4]) -> String {
    tag.iter()
        .map(|&b| {
            if b.is_ascii_graphic() || b == b' ' {
                b as char
            } else {
                '?'
            }
        })
        .collect()
}

fn round4(val: f64) -> f64 {
    (val * 10_000.0).round() / 10_000.0
}

struct ParsedScriptList {
    scripts: Vec<String>,
    required_feature_indices: BTreeSet<usize>,
    cap_overflow: bool,
}

fn parse_script_list(data: &[u8], script_list_off: usize) -> ParsedScriptList {
    let mut scripts = BTreeSet::new();
    let mut required = BTreeSet::new();
    let mut cap_overflow = false;
    if script_list_off == 0 || script_list_off + 2 > data.len() {
        return ParsedScriptList {
            scripts: Vec::new(),
            required_feature_indices: required,
            cap_overflow,
        };
    }
    let raw_script_count = read_u16_be(data, script_list_off).unwrap_or(0) as usize;
    if raw_script_count > MAX_GSUB_SCRIPTS {
        cap_overflow = true;
    }
    let script_count = raw_script_count.min(MAX_GSUB_SCRIPTS);
    for si in 0..script_count {
        let rec_off = script_list_off + 2 + si * 6;
        let Some(tag_bytes) = data.get(rec_off..rec_off + 4) else {
            break;
        };
        scripts.insert(tag_to_string([
            tag_bytes[0],
            tag_bytes[1],
            tag_bytes[2],
            tag_bytes[3],
        ]));
        let Some(script_rel) = read_u16_be(data, rec_off + 4) else {
            break;
        };
        let script_off = script_list_off.saturating_add(script_rel as usize);
        let Some(default_lang_rel) = read_u16_be(data, script_off) else {
            continue;
        };
        if default_lang_rel != 0
            && let Some(req_idx) = read_u16_be(
                data,
                script_off.saturating_add(default_lang_rel as usize) + 2,
            )
            && req_idx != 0xFFFF
        {
            required.insert(req_idx as usize);
        }
        let raw_lang_count = read_u16_be(data, script_off.saturating_add(2)).unwrap_or(0) as usize;
        if raw_lang_count > MAX_GSUB_SCRIPTS {
            cap_overflow = true;
        }
        let lang_count = raw_lang_count.min(MAX_GSUB_SCRIPTS);
        for li in 0..lang_count {
            let Some(lang_rel) = read_u16_be(data, script_off + 4 + li * 6 + 4) else {
                break;
            };
            if let Some(req_idx) =
                read_u16_be(data, script_off.saturating_add(lang_rel as usize) + 2)
                && req_idx != 0xFFFF
            {
                required.insert(req_idx as usize);
            }
        }
    }
    ParsedScriptList {
        scripts: scripts.into_iter().collect(),
        required_feature_indices: required,
        cap_overflow,
    }
}

struct ParsedFeatureList {
    lookup_to_features: BTreeMap<usize, BTreeSet<(String, bool)>>,
    feature_by_index: Vec<(String, bool)>,
    required_set: BTreeSet<String>,
    optional_set: BTreeSet<String>,
    cap_overflow: bool,
}

fn parse_feature_list(
    data: &[u8],
    feature_list_off: usize,
    script_required_feature_indices: &BTreeSet<usize>,
) -> ParsedFeatureList {
    let mut lookup_to_features: BTreeMap<usize, BTreeSet<(String, bool)>> = BTreeMap::new();
    let mut feature_by_index: Vec<(String, bool)> = Vec::new();
    let mut required_set = BTreeSet::new();
    let mut optional_set = BTreeSet::new();
    let mut cap_overflow = false;

    if feature_list_off > 0 && feature_list_off + 2 <= data.len() {
        let feature_count = read_u16_be(data, feature_list_off).unwrap_or(0) as usize;
        if feature_count > MAX_GSUB_FEATURES {
            cap_overflow = true;
        }
        let capped_features = feature_count.min(MAX_GSUB_FEATURES);
        for idx in 0..capped_features {
            let rec_off = feature_list_off + 2 + idx * 6;
            let Some(tag_bytes) = data.get(rec_off..rec_off + 4) else {
                break;
            };
            let tag = tag_to_string([tag_bytes[0], tag_bytes[1], tag_bytes[2], tag_bytes[3]]);
            let Some(feat_rel_u16) = read_u16_be(data, rec_off + 4) else {
                break;
            };
            let feat_rel = feat_rel_u16 as usize;
            let is_script_required = script_required_feature_indices.contains(&idx);
            feature_by_index.push((tag.clone(), is_script_required));
            if is_script_required || is_all_required_feature(&tag) {
                required_set.insert(tag.clone());
            } else {
                optional_set.insert(tag.clone());
            }

            let feat_off = feature_list_off.saturating_add(feat_rel);
            let Some(lookup_idx_count) = read_u16_be(data, feat_off.saturating_add(2)) else {
                continue;
            };
            let lookup_idx_count = lookup_idx_count as usize;
            if lookup_idx_count > MAX_GSUB_LOOKUPS {
                cap_overflow = true;
            }
            for li in 0..lookup_idx_count.min(MAX_GSUB_LOOKUPS) {
                let Some(lookup_idx) = read_u16_be(data, feat_off + 4 + li * 2) else {
                    break;
                };
                lookup_to_features
                    .entry(lookup_idx as usize)
                    .or_default()
                    .insert((tag.clone(), is_script_required));
            }
        }
    }

    ParsedFeatureList {
        lookup_to_features,
        feature_by_index,
        required_set,
        optional_set,
        cap_overflow,
    }
}

fn read_feature_variations_offset(data: &[u8]) -> usize {
    if data.len() < 14 {
        return 0;
    }
    let major = read_u16_be(data, 0).unwrap_or(0);
    let minor = read_u16_be(data, 2).unwrap_or(0);
    if major == 1 && minor >= 1 {
        read_u32_be(data, 10).unwrap_or(0) as usize
    } else {
        0
    }
}

fn parse_feature_variations(
    data: &[u8],
    fv_off: usize,
    feature_info: &mut ParsedFeatureList,
    inner_budget: &mut usize,
) -> (usize, bool) {
    if fv_off == 0 || fv_off.saturating_add(8) > data.len() {
        return (0, false);
    }
    let raw_record_count = read_u32_be(data, fv_off + 4).unwrap_or(0) as usize;
    let mut cap_overflow = raw_record_count > MAX_GSUB_FEATURES;
    let record_count = raw_record_count.min(MAX_GSUB_FEATURES);
    for ri in 0..record_count {
        if *inner_budget == 0 {
            cap_overflow = true;
            break;
        }
        *inner_budget -= 1;
        let Some(subst_rel) = read_u32_be(data, fv_off.saturating_add(8 + ri * 8 + 4)) else {
            break;
        };
        if subst_rel == 0 {
            continue;
        }
        let subst_off = fv_off.saturating_add(subst_rel as usize);
        let Some(raw_subst_count) = read_u16_be(data, subst_off.saturating_add(4)) else {
            continue;
        };
        let raw_subst_count = raw_subst_count as usize;
        if raw_subst_count > MAX_GSUB_FEATURES {
            cap_overflow = true;
        }
        for si in 0..raw_subst_count.min(MAX_GSUB_FEATURES) {
            if *inner_budget == 0 {
                cap_overflow = true;
                break;
            }
            *inner_budget -= 1;
            let sub_rec_off = subst_off.saturating_add(6 + si * 6);
            let Some(feat_idx) = read_u16_be(data, sub_rec_off) else {
                break;
            };
            let Some(alt_feat_rel) = read_u32_be(data, sub_rec_off.saturating_add(2)) else {
                break;
            };
            if alt_feat_rel == 0 {
                continue;
            }
            let feat_ref =
                if let Some(existing) = feature_info.feature_by_index.get(feat_idx as usize) {
                    existing.clone()
                } else {
                    feature_info.required_set.insert("rvrn".to_owned());
                    ("rvrn".to_owned(), true)
                };
            let alt_feat_off = subst_off.saturating_add(alt_feat_rel as usize);
            let raw_alt_lookups =
                read_u16_be(data, alt_feat_off.saturating_add(2)).unwrap_or(0) as usize;
            if raw_alt_lookups > MAX_GSUB_LOOKUPS {
                cap_overflow = true;
            }
            for li in 0..raw_alt_lookups.min(MAX_GSUB_LOOKUPS) {
                let Some(lookup_idx) = read_u16_be(data, alt_feat_off.saturating_add(4 + li * 2))
                else {
                    break;
                };
                feature_info
                    .lookup_to_features
                    .entry(lookup_idx as usize)
                    .or_default()
                    .insert(feat_ref.clone());
            }
        }
    }
    (raw_record_count, cap_overflow)
}

pub fn inspect_gsub(data: &[u8], total_face_bytes: usize) -> GsubSummary {
    inspect_gsub_detailed(data, total_face_bytes).summary
}

pub(crate) fn inspect_gsub_detailed(data: &[u8], total_face_bytes: usize) -> GsubInspection {
    let mut summary = GsubSummary {
        present: true,
        byte_size: data.len(),
        byte_ratio: if total_face_bytes > 0 {
            round4(data.len() as f64 / total_face_bytes as f64)
        } else {
            0.0
        },
        ..GsubSummary::default()
    };

    if data.len() < 10 {
        return GsubInspection {
            summary,
            multiple_subst_common_feature_rules: 0,
            reverse_chain_features: Vec::new(),
            reverse_chain_script_required: false,
        };
    }
    let script_list_off = read_u16_be(data, 4).unwrap_or(0) as usize;
    let feature_list_off = read_u16_be(data, 6).unwrap_or(0) as usize;
    let lookup_list_off = read_u16_be(data, 8).unwrap_or(0) as usize;

    let script_info = parse_script_list(data, script_list_off);
    summary.scripts = script_info.scripts;
    summary.cap_overflow |= script_info.cap_overflow;

    let mut feature_info = parse_feature_list(
        data,
        feature_list_off,
        &script_info.required_feature_indices,
    );
    summary.cap_overflow |= feature_info.cap_overflow;

    let mut inner_entry_budget = MAX_GSUB_INNER_ENTRIES;
    let (fv_count, fv_overflow) = parse_feature_variations(
        data,
        read_feature_variations_offset(data),
        &mut feature_info,
        &mut inner_entry_budget,
    );
    summary.feature_variation_count = fv_count;
    summary.cap_overflow |= fv_overflow;

    let mut req_active_features = BTreeSet::new();
    let mut opt_active_features = BTreeSet::new();
    let mut reverse_chain_features = BTreeSet::new();
    let mut reverse_chain_script_required = false;
    let mut multiple_subst_common_feature_rules = 0usize;

    if lookup_list_off > 0 && lookup_list_off + 2 <= data.len() {
        let lookup_count = read_u16_be(data, lookup_list_off).unwrap_or(0) as usize;
        summary.lookup_count = lookup_count;
        if lookup_count > MAX_GSUB_LOOKUPS {
            summary.cap_overflow = true;
        }
        let capped_lookups = lookup_count.min(MAX_GSUB_LOOKUPS);

        for lookup_idx in 0..capped_lookups {
            let Some(lookup_rel) = read_u16_be(data, lookup_list_off + 2 + lookup_idx * 2) else {
                break;
            };
            let lookup_off = lookup_list_off.saturating_add(lookup_rel as usize);
            let Some(raw_type) = read_u16_be(data, lookup_off) else {
                continue;
            };
            let Some(subtable_count) = read_u16_be(data, lookup_off.saturating_add(4)) else {
                continue;
            };
            let subtable_count = subtable_count as usize;
            summary.subtable_count = summary.subtable_count.saturating_add(subtable_count);
            if subtable_count > MAX_GSUB_SUBTABLES_PER_LOOKUP {
                summary.cap_overflow = true;
            }

            if raw_type == 7 {
                summary.extension_wrapper_count = summary.extension_wrapper_count.saturating_add(1);
            }

            let mut effective_types_for_lookup = BTreeSet::new();
            let mut lookup_type2_rules = 0usize;

            for st_idx in 0..subtable_count.min(MAX_GSUB_SUBTABLES_PER_LOOKUP) {
                if inner_entry_budget == 0 {
                    summary.cap_overflow = true;
                    break;
                }
                inner_entry_budget -= 1;
                let Some(st_rel) = read_u16_be(data, lookup_off + 6 + st_idx * 2) else {
                    break;
                };
                let st_off = lookup_off.saturating_add(st_rel as usize);
                let (eff_type, eff_off) = if raw_type == 7 {
                    // ExtensionSubst Format 1: substFormat (u16), extensionLookupType (u16), extensionOffset (u32)
                    let fmt = read_u16_be(data, st_off).unwrap_or(0);
                    if fmt != 1 {
                        continue;
                    }
                    let ext_type = read_u16_be(data, st_off + 2).unwrap_or(0);
                    let ext_rel = read_u32_be(data, st_off + 4).unwrap_or(0) as usize;
                    let Some(target) = st_off.checked_add(ext_rel) else {
                        continue;
                    };
                    (ext_type, target)
                } else {
                    (raw_type, st_off)
                };

                if eff_type == 0 || eff_type == 7 {
                    continue;
                }
                effective_types_for_lookup.insert(eff_type);
                *summary.lookup_type_counts.entry(eff_type).or_insert(0) += 1;

                let rules = inspect_gsub_subtable(
                    data,
                    eff_type,
                    eff_off,
                    &mut summary,
                    &mut inner_entry_budget,
                );
                summary.estimated_rule_count = summary.estimated_rule_count.saturating_add(rules);
                if eff_type == 2 {
                    lookup_type2_rules = lookup_type2_rules.saturating_add(rules);
                }
            }

            let has_contextual_type = effective_types_for_lookup
                .iter()
                .any(|t| matches!(t, 5 | 6 | 8));
            let is_active_type = has_contextual_type || effective_types_for_lookup.contains(&2);
            if let Some(feats) = feature_info.lookup_to_features.get(&lookup_idx) {
                if is_active_type {
                    for (feat, is_script_required) in feats {
                        if *is_script_required || is_core_required_feature(feat) {
                            req_active_features.insert(feat.clone());
                        } else if !is_all_required_feature(feat) {
                            opt_active_features.insert(feat.clone());
                        }
                    }
                }
                if has_contextual_type
                    && feats.iter().any(|(feat, is_script_required)| {
                        *is_script_required
                            || is_core_required_feature(feat)
                            || !is_all_required_feature(feat)
                    })
                {
                    summary.chained_context_lookup_count =
                        summary.chained_context_lookup_count.saturating_add(1);
                }
                if lookup_type2_rules > 0
                    && feats
                        .iter()
                        .any(|(feat, _)| is_common_shaping_feature(feat))
                {
                    multiple_subst_common_feature_rules =
                        multiple_subst_common_feature_rules.saturating_add(lookup_type2_rules);
                }
                if effective_types_for_lookup.contains(&8) {
                    for (feat, is_script_required) in feats {
                        reverse_chain_features.insert(feat.clone());
                        reverse_chain_script_required |= *is_script_required;
                    }
                }
            }
        }
    }

    summary.has_multiple_subst = summary.lookup_type_counts.contains_key(&2);
    summary.has_context_subst = summary.lookup_type_counts.contains_key(&5);
    summary.has_chain_context_subst = summary.lookup_type_counts.contains_key(&6);
    summary.has_reverse_chain_subst = summary.lookup_type_counts.contains_key(&8);
    summary.required_features = feature_info.required_set.into_iter().collect();
    summary.optional_features = feature_info.optional_set.into_iter().collect();
    summary.required_active_lookup_features = req_active_features.into_iter().collect();
    summary.optional_active_lookup_features = opt_active_features.into_iter().collect();
    GsubInspection {
        summary,
        multiple_subst_common_feature_rules,
        reverse_chain_features: reverse_chain_features.into_iter().collect(),
        reverse_chain_script_required,
    }
}

fn inspect_gsub_subtable(
    data: &[u8],
    lookup_type: u16,
    off: usize,
    summary: &mut GsubSummary,
    inner_budget: &mut usize,
) -> usize {
    let Some(format) = read_u16_be(data, off) else {
        return 0;
    };
    match lookup_type {
        1 => match format {
            1 => 1,
            2 => read_u16_be(data, off + 4).unwrap_or(0) as usize,
            _ => 0,
        },
        2 => {
            // MultipleSubst Format 1: substFormat, coverageOffset, sequenceCount, sequenceOffsets[]
            if format != 1 {
                return 0;
            }
            let seq_count = read_u16_be(data, off + 4).unwrap_or(0) as usize;
            let capped_seqs = seq_count.min(MAX_GSUB_SETS_PER_SUBTABLE);
            for i in 0..capped_seqs {
                let Some(seq_rel) = read_u16_be(data, off + 6 + i * 2) else {
                    break;
                };
                if *inner_budget == 0 {
                    summary.cap_overflow = true;
                    break;
                }
                *inner_budget -= 1;
                if seq_rel == 0 {
                    continue;
                }
                if let Some(glyph_count) = read_u16_be(data, off.saturating_add(seq_rel as usize)) {
                    let count = glyph_count as usize;
                    if count > summary.max_multiple_subst_expansion {
                        summary.max_multiple_subst_expansion = count;
                    }
                }
            }
            seq_count
        }
        3 => {
            if format == 1 {
                read_u16_be(data, off + 4).unwrap_or(0) as usize
            } else {
                0
            }
        }
        4 => {
            // LigatureSubst Format 1: substFormat, coverageOffset, ligatureSetCount, ligatureSetOffsets[]
            if format != 1 {
                return 0;
            }
            let set_count =
                (read_u16_be(data, off + 4).unwrap_or(0) as usize).min(MAX_GSUB_SETS_PER_SUBTABLE);
            let mut total = 0usize;
            for i in 0..set_count {
                if *inner_budget == 0 {
                    summary.cap_overflow = true;
                    break;
                }
                *inner_budget -= 1;
                let Some(set_rel) = read_u16_be(data, off + 6 + i * 2) else {
                    break;
                };
                if set_rel == 0 {
                    continue;
                }
                let set_off = off.saturating_add(set_rel as usize);
                let Some(lig_count) = read_u16_be(data, set_off) else {
                    continue;
                };
                let lig_count = lig_count as usize;
                total = total.saturating_add(lig_count);
                for li in 0..lig_count.min(MAX_GSUB_SETS_PER_SUBTABLE) {
                    let Some(lig_rel) = read_u16_be(data, set_off.saturating_add(2 + li * 2))
                    else {
                        break;
                    };
                    if *inner_budget == 0 {
                        summary.cap_overflow = true;
                        break;
                    }
                    *inner_budget -= 1;
                    if lig_rel == 0 {
                        continue;
                    }
                    let lig_off = set_off.saturating_add(lig_rel as usize);
                    if let Some(comp_count) = read_u16_be(data, lig_off.saturating_add(2)) {
                        let comp = comp_count as usize;
                        if comp > summary.max_ligature_components {
                            summary.max_ligature_components = comp;
                        }
                        if comp >= GSUB_LONG_LIGATURE_THRESHOLD {
                            summary.long_ligature_count =
                                summary.long_ligature_count.saturating_add(1);
                        }
                    }
                }
            }
            total
        }
        5 => match format {
            // ContextSubst Fmt 1: format, coverage, subRuleSetCount, subRuleSetOffsets[]
            1 => inspect_context_rule_sets(data, off, 4, 6, false, summary, inner_budget),
            // ContextSubst Fmt 2: format, coverage, classDef, subClassSetCount, subClassSetOffsets[]
            2 => inspect_context_rule_sets(data, off, 6, 8, false, summary, inner_budget),
            // ContextSubst Fmt 3: single coverage-based contextual rule
            3 => inspect_context_format3(data, off, false, summary),
            _ => 0,
        },
        6 => match format {
            // ChainContextSubst Fmt 1: format, coverage, chainSubRuleSetCount, offsets[]
            1 => inspect_context_rule_sets(data, off, 4, 6, true, summary, inner_budget),
            // ChainContextSubst Fmt 2: format, coverage, backtrackClassDef, inputClassDef, lookaheadClassDef, chainSubClassSetCount, offsets[]
            2 => inspect_context_rule_sets(data, off, 10, 12, true, summary, inner_budget),
            // ChainContextSubst Fmt 3: single chaining contextual rule
            3 => inspect_context_format3(data, off, true, summary),
            _ => 0,
        },
        8 => {
            // ReverseChainSingleSubst Format 1:
            // format (2), coverage (2), backtrackGlyphCount (2), backtrackOffsets (2*b),
            // lookaheadGlyphCount (2), lookaheadOffsets (2*l), glyphCount (2)
            if format != 1 {
                return 0;
            }
            let back_opt = read_u16_be(data, off + 4).map(|v| v as usize);
            let back_count = back_opt.unwrap_or(0);
            let look_off = off
                .saturating_add(6)
                .saturating_add(back_count.saturating_mul(2));
            let look_opt = read_u16_be(data, look_off).map(|v| v as usize);
            let look_count = look_opt.unwrap_or(0);
            if let (Some(b), Some(l)) = (back_opt, look_opt)
                && (b > 0 || l > 0)
            {
                record_context_span(summary, b.saturating_add(1).saturating_add(l));
            }
            let glyph_count_off = look_off
                .saturating_add(2)
                .saturating_add(look_count.saturating_mul(2));
            (read_u16_be(data, glyph_count_off).unwrap_or(1) as usize).max(1)
        }
        _ => 0,
    }
}

fn record_context_span(summary: &mut GsubSummary, span: usize) {
    if span > summary.max_context_span {
        summary.max_context_span = span;
    }
    if span >= GSUB_WIDE_CONTEXT_THRESHOLD {
        summary.wide_context_rule_count = summary.wide_context_rule_count.saturating_add(1);
    }
}

fn read_chain_rule_span(data: &[u8], rule_off: usize) -> Option<usize> {
    let back_count = read_u16_be(data, rule_off)? as usize;
    let in_off = rule_off
        .saturating_add(2)
        .saturating_add(back_count.saturating_mul(2));
    let in_count = read_u16_be(data, in_off)? as usize;
    let in_seq_len = in_count.saturating_sub(1);
    let look_off = in_off
        .saturating_add(2)
        .saturating_add(in_seq_len.saturating_mul(2));
    let look_count = read_u16_be(data, look_off)? as usize;
    Some(
        back_count
            .saturating_add(in_count)
            .saturating_add(look_count),
    )
}

fn inspect_context_rule_sets(
    data: &[u8],
    off: usize,
    count_rel: usize,
    array_rel: usize,
    is_chain: bool,
    summary: &mut GsubSummary,
    inner_budget: &mut usize,
) -> usize {
    let set_count = (read_u16_be(data, off.saturating_add(count_rel)).unwrap_or(0) as usize)
        .min(MAX_GSUB_SETS_PER_SUBTABLE);
    let mut total = 0usize;
    for i in 0..set_count {
        if *inner_budget == 0 {
            summary.cap_overflow = true;
            break;
        }
        *inner_budget -= 1;
        let Some(set_rel) = read_u16_be(data, off.saturating_add(array_rel).saturating_add(i * 2))
        else {
            break;
        };
        if set_rel == 0 {
            continue;
        }
        let set_off = off.saturating_add(set_rel as usize);
        let Some(rule_count) = read_u16_be(data, set_off) else {
            continue;
        };
        let rule_count = rule_count as usize;
        total = total.saturating_add(rule_count);
        for ri in 0..rule_count.min(MAX_GSUB_SETS_PER_SUBTABLE) {
            let Some(rule_rel) = read_u16_be(data, set_off.saturating_add(2 + ri * 2)) else {
                break;
            };
            if *inner_budget == 0 {
                summary.cap_overflow = true;
                break;
            }
            *inner_budget -= 1;
            if rule_rel == 0 {
                continue;
            }
            let rule_off = set_off.saturating_add(rule_rel as usize);
            let span = if is_chain {
                read_chain_rule_span(data, rule_off)
            } else {
                read_u16_be(data, rule_off).map(|v| v as usize)
            };
            if let Some(span_val) = span {
                record_context_span(summary, span_val);
            }
        }
    }
    total
}

fn inspect_context_format3(
    data: &[u8],
    off: usize,
    is_chain: bool,
    summary: &mut GsubSummary,
) -> usize {
    if !is_chain {
        if let Some(glyph_count) = read_u16_be(data, off.saturating_add(2)) {
            record_context_span(summary, glyph_count as usize);
        }
        return 1;
    }
    let Some(back_count) = read_u16_be(data, off.saturating_add(2)).map(|v| v as usize) else {
        return 1;
    };
    let in_off = off
        .saturating_add(4)
        .saturating_add(back_count.saturating_mul(2));
    let Some(in_count) = read_u16_be(data, in_off).map(|v| v as usize) else {
        return 1;
    };
    let look_off = in_off
        .saturating_add(2)
        .saturating_add(in_count.saturating_mul(2));
    if let Some(look_count) = read_u16_be(data, look_off).map(|v| v as usize) {
        record_context_span(
            summary,
            back_count
                .saturating_add(in_count)
                .saturating_add(look_count),
        );
    }
    1
}

pub fn inspect_gpos(data: &[u8], total_face_bytes: usize) -> GposSummary {
    inspect_gpos_detailed(data, total_face_bytes).summary
}

pub(crate) fn inspect_gpos_detailed(data: &[u8], total_face_bytes: usize) -> GposInspection {
    let mut summary = GposSummary {
        present: true,
        byte_size: data.len(),
        byte_ratio: if total_face_bytes > 0 {
            round4(data.len() as f64 / total_face_bytes as f64)
        } else {
            0.0
        },
        ..GposSummary::default()
    };

    if data.len() < 10 {
        return GposInspection {
            summary,
            active_rule_count: 0,
        };
    }
    let script_list_off = read_u16_be(data, 4).unwrap_or(0) as usize;
    let feature_list_off = read_u16_be(data, 6).unwrap_or(0) as usize;
    let lookup_list_off = read_u16_be(data, 8).unwrap_or(0) as usize;

    let script_info = parse_script_list(data, script_list_off);
    summary.cap_overflow |= script_info.cap_overflow;

    let mut feature_info = parse_feature_list(
        data,
        feature_list_off,
        &script_info.required_feature_indices,
    );
    summary.cap_overflow |= feature_info.cap_overflow;

    let mut inner_entry_budget = MAX_GSUB_INNER_ENTRIES;
    let (fv_count, fv_overflow) = parse_feature_variations(
        data,
        read_feature_variations_offset(data),
        &mut feature_info,
        &mut inner_entry_budget,
    );
    summary.feature_variation_count = fv_count;
    summary.cap_overflow |= fv_overflow;

    let mut req_active_features = BTreeSet::new();
    let mut opt_active_features = BTreeSet::new();
    let mut active_rule_count = 0usize;

    if lookup_list_off > 0 && lookup_list_off + 2 <= data.len() {
        let lookup_count = read_u16_be(data, lookup_list_off).unwrap_or(0) as usize;
        summary.lookup_count = lookup_count;
        if lookup_count > MAX_GSUB_LOOKUPS {
            summary.cap_overflow = true;
        }
        let capped_lookups = lookup_count.min(MAX_GSUB_LOOKUPS);

        for lookup_idx in 0..capped_lookups {
            let Some(lookup_rel) = read_u16_be(data, lookup_list_off + 2 + lookup_idx * 2) else {
                break;
            };
            let lookup_off = lookup_list_off.saturating_add(lookup_rel as usize);
            let Some(raw_type) = read_u16_be(data, lookup_off) else {
                continue;
            };
            let Some(subtable_count) = read_u16_be(data, lookup_off.saturating_add(4)) else {
                continue;
            };
            let subtable_count = subtable_count as usize;
            summary.subtable_count = summary.subtable_count.saturating_add(subtable_count);
            if subtable_count > MAX_GSUB_SUBTABLES_PER_LOOKUP {
                summary.cap_overflow = true;
            }

            if raw_type == 9 {
                summary.extension_wrapper_count = summary.extension_wrapper_count.saturating_add(1);
            }

            let mut effective_types_for_lookup = BTreeSet::new();

            for st_idx in 0..subtable_count.min(MAX_GSUB_SUBTABLES_PER_LOOKUP) {
                if inner_entry_budget == 0 {
                    summary.cap_overflow = true;
                    break;
                }
                inner_entry_budget -= 1;
                let Some(st_rel) = read_u16_be(data, lookup_off + 6 + st_idx * 2) else {
                    break;
                };
                let st_off = lookup_off.saturating_add(st_rel as usize);
                let (eff_type, eff_off) = if raw_type == 9 {
                    // ExtensionPos Format 1: posFormat (u16), extensionLookupType (u16), extensionOffset (u32)
                    let fmt = read_u16_be(data, st_off).unwrap_or(0);
                    if fmt != 1 {
                        continue;
                    }
                    let ext_type = read_u16_be(data, st_off + 2).unwrap_or(0);
                    let ext_rel = read_u32_be(data, st_off + 4).unwrap_or(0) as usize;
                    let Some(target) = st_off.checked_add(ext_rel) else {
                        continue;
                    };
                    (ext_type, target)
                } else {
                    (raw_type, st_off)
                };

                if eff_type == 0 || eff_type == 9 {
                    continue;
                }
                effective_types_for_lookup.insert(eff_type);
                *summary.lookup_type_counts.entry(eff_type).or_insert(0) += 1;

                let rules = estimate_gpos_subtable_rules(
                    data,
                    eff_type,
                    eff_off,
                    &mut summary.cap_overflow,
                    &mut inner_entry_budget,
                );
                summary.estimated_rule_count = summary.estimated_rule_count.saturating_add(rules);
                if matches!(eff_type, 7 | 8) {
                    active_rule_count = active_rule_count.saturating_add(rules);
                }
            }

            let is_active_type = effective_types_for_lookup
                .iter()
                .any(|t| matches!(t, 7 | 8));
            if is_active_type && let Some(feats) = feature_info.lookup_to_features.get(&lookup_idx)
            {
                for (feat, is_script_required) in feats {
                    if *is_script_required || is_gpos_core_required_feature(feat) {
                        req_active_features.insert(feat.clone());
                    } else {
                        opt_active_features.insert(feat.clone());
                    }
                }
            }
        }
    }

    summary.has_context_pos = summary.lookup_type_counts.contains_key(&7);
    summary.has_chain_context_pos = summary.lookup_type_counts.contains_key(&8);
    summary.required_active_lookup_features = req_active_features.into_iter().collect();
    summary.optional_active_lookup_features = opt_active_features.into_iter().collect();
    GposInspection {
        summary,
        active_rule_count,
    }
}

fn estimate_gpos_subtable_rules(
    data: &[u8],
    lookup_type: u16,
    off: usize,
    cap_overflow: &mut bool,
    inner_budget: &mut usize,
) -> usize {
    let Some(format) = read_u16_be(data, off) else {
        return 0;
    };
    match lookup_type {
        1 => match format {
            1 => 1,
            2 => read_u16_be(data, off.saturating_add(6)).unwrap_or(0) as usize,
            _ => 0,
        },
        2 => match format {
            1 => sum_rule_sets(data, off, 8, 10, cap_overflow, inner_budget),
            2 => {
                let c1 = read_u16_be(data, off.saturating_add(12)).unwrap_or(0) as usize;
                let c2 = read_u16_be(data, off.saturating_add(14)).unwrap_or(0) as usize;
                c1.saturating_mul(c2)
            }
            _ => 0,
        },
        3 => {
            if format == 1 {
                read_u16_be(data, off.saturating_add(4)).unwrap_or(0) as usize
            } else {
                0
            }
        }
        4..=6 => {
            if format != 1 {
                return 0;
            }
            let Some(mark_array_rel) = read_u16_be(data, off.saturating_add(8)) else {
                return 0;
            };
            read_u16_be(data, off.saturating_add(mark_array_rel as usize)).unwrap_or(0) as usize
        }
        7 => match format {
            1 => sum_rule_sets(data, off, 4, 6, cap_overflow, inner_budget),
            2 => sum_rule_sets(data, off, 6, 8, cap_overflow, inner_budget),
            3 => 1,
            _ => 0,
        },
        8 => match format {
            1 => sum_rule_sets(data, off, 4, 6, cap_overflow, inner_budget),
            2 => sum_rule_sets(data, off, 10, 12, cap_overflow, inner_budget),
            3 => 1,
            _ => 0,
        },
        _ => 0,
    }
}

fn sum_rule_sets(
    data: &[u8],
    off: usize,
    count_rel: usize,
    array_rel: usize,
    cap_overflow: &mut bool,
    inner_budget: &mut usize,
) -> usize {
    let set_count = (read_u16_be(data, off.saturating_add(count_rel)).unwrap_or(0) as usize)
        .min(MAX_GSUB_SETS_PER_SUBTABLE);
    let mut total = 0usize;
    for i in 0..set_count {
        if *inner_budget == 0 {
            *cap_overflow = true;
            break;
        }
        *inner_budget -= 1;
        let Some(set_rel) = read_u16_be(data, off.saturating_add(array_rel).saturating_add(i * 2))
        else {
            break;
        };
        if set_rel == 0 {
            continue;
        }
        if let Some(rule_count) = read_u16_be(data, off.saturating_add(set_rel as usize)) {
            total = total.saturating_add(rule_count as usize);
        }
    }
    total
}

pub fn inspect_svg_table(data: &[u8]) -> SvgTableSummary {
    inspect_svg_table_with_limits(data).0
}

pub fn inspect_svg_table_with_limits(data: &[u8]) -> (SvgTableSummary, Option<String>) {
    let mut summary = SvgTableSummary {
        present: true,
        byte_size: data.len(),
        ..SvgTableSummary::default()
    };
    let mut bomb: Option<String> = None;

    let mut scanned_any = false;
    if data.len() >= 10 {
        let doc_list_off = read_u32_be(data, 2).unwrap_or(0) as usize;
        if let Some(num_entries) = read_u16_be(data, doc_list_off) {
            let num_entries = num_entries as usize;
            summary.document_count = num_entries;
            if num_entries > MAX_SVG_DOCS {
                summary.cap_overflow = true;
            }
            let count = num_entries.min(MAX_SVG_DOCS);
            for i in 0..count {
                let rec = doc_list_off.saturating_add(2).saturating_add(i * 12);
                let Some(rel_off) = read_u32_be(data, rec.saturating_add(4)) else {
                    break;
                };
                let Some(doc_len) = read_u32_be(data, rec.saturating_add(8)) else {
                    break;
                };
                let doc_start = doc_list_off.saturating_add(rel_off as usize);
                let doc_end = doc_start.saturating_add(doc_len as usize);
                let Some(doc_bytes) = data.get(doc_start..doc_end) else {
                    continue;
                };
                scanned_any = true;
                scan_svg_document(doc_bytes, &mut summary, &mut bomb);
            }
        }
    }

    if !scanned_any {
        scan_svg_document(data, &mut summary, &mut bomb);
    }
    (summary, bomb)
}

fn decode_svg_text(payload: &[u8]) -> String {
    if payload.len() >= 2 && payload[0] == 0xFF && payload[1] == 0xFE {
        let units: Vec<u16> = payload[2..]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| u16::from_le_bytes(*c))
            .collect();
        return String::from_utf16_lossy(&units).replace('\0', "");
    }
    if payload.len() >= 2 && payload[0] == 0xFE && payload[1] == 0xFF {
        let units: Vec<u16> = payload[2..]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| u16::from_be_bytes(*c))
            .collect();
        return String::from_utf16_lossy(&units).replace('\0', "");
    }
    String::from_utf8_lossy(payload).replace('\0', "")
}

fn decode_xml_entities(input: &str) -> String {
    if !input.contains('&') {
        return input.to_owned();
    }
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'&'
            && let Some((ch, next_i)) = parse_xml_entity(input, i)
        {
            out.push(ch);
            i = next_i;
            continue;
        }
        let ch = input[i..].chars().next().unwrap_or('\u{FFFD}');
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn parse_xml_entity(input: &str, start: usize) -> Option<(char, usize)> {
    let tail = &input[start + 1..];
    if let Some(hex_tail) = tail.strip_prefix("#x").or_else(|| tail.strip_prefix("#X")) {
        let digits_len = hex_tail
            .bytes()
            .take(64)
            .take_while(u8::is_ascii_hexdigit)
            .count();
        if digits_len > 0 {
            let trimmed = hex_tail[..digits_len].trim_start_matches('0');
            if trimmed.len() > 6 {
                return None;
            }
            let code = if trimmed.is_empty() {
                0
            } else {
                u32::from_str_radix(trimmed, 16).ok()?
            };
            let ch = char::from_u32(code)?;
            let after = start + 3 + digits_len;
            let next = if input.as_bytes().get(after) == Some(&b';') {
                after + 1
            } else {
                after
            };
            return Some((ch, next));
        }
    } else if let Some(dec_tail) = tail.strip_prefix('#') {
        let digits_len = dec_tail
            .bytes()
            .take(64)
            .take_while(u8::is_ascii_digit)
            .count();
        if digits_len > 0 {
            let trimmed = dec_tail[..digits_len].trim_start_matches('0');
            if trimmed.len() > 7 {
                return None;
            }
            let code = if trimmed.is_empty() {
                0
            } else {
                trimmed.parse::<u32>().ok()?
            };
            let ch = char::from_u32(code)?;
            let after = start + 2 + digits_len;
            let next = if input.as_bytes().get(after) == Some(&b';') {
                after + 1
            } else {
                after
            };
            return Some((ch, next));
        }
    } else if let Some(semi) = tail.bytes().take(12).position(|b| b == b';') {
        let name = tail[..semi].to_ascii_lowercase();
        let ch = match name.as_str() {
            "lt" => '<',
            "gt" => '>',
            "amp" => '&',
            "quot" => '"',
            "apos" => '\'',
            "colon" => ':',
            "tab" => '\t',
            "newline" => '\n',
            _ => return None,
        };
        return Some((ch, start + 1 + semi + 1));
    }
    None
}

fn decode_css_escapes(input: &str) -> String {
    if !input.contains('\\') {
        return input.to_owned();
    }
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            let next = bytes[i + 1];
            if next == b'\r' {
                i += if bytes.get(i + 2) == Some(&b'\n') {
                    3
                } else {
                    2
                };
                continue;
            }
            if next == b'\n' || next == b'\x0C' {
                i += 2;
                continue;
            }
            if next.is_ascii_hexdigit() {
                let hex_start = i + 1;
                let mut hex_end = hex_start;
                while hex_end < bytes.len()
                    && hex_end - hex_start < 6
                    && bytes[hex_end].is_ascii_hexdigit()
                {
                    hex_end += 1;
                }
                if let Ok(code) = u32::from_str_radix(&input[hex_start..hex_end], 16)
                    && code != 0
                    && let Some(ch) = char::from_u32(code)
                {
                    out.push(ch);
                }
                i = hex_end;
                if i < bytes.len() {
                    if bytes[i] == b'\r' && bytes.get(i + 1) == Some(&b'\n') {
                        i += 2;
                    } else if matches!(bytes[i], b' ' | b'\t' | b'\n' | b'\r' | b'\x0C') {
                        i += 1;
                    }
                }
                continue;
            }
            let ch = input[i + 1..].chars().next().unwrap_or('\u{FFFD}');
            out.push(ch);
            i += 1 + ch.len_utf8();
            continue;
        }
        let ch = input[i..].chars().next().unwrap_or('\u{FFFD}');
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn strip_ascii_control_chars(input: &str) -> String {
    input
        .chars()
        .filter(|&c| !(c as u32 <= 0x1F || c == '\x7F'))
        .collect()
}

fn scan_svg_document(raw: &[u8], summary: &mut SvgTableSummary, bomb: &mut Option<String>) {
    let owned;
    let max_doc = MAX_SVG_DOC_BYTES.min(MAX_DECOMPRESSED_TABLE_BYTES);
    let payload: &[u8] = if raw.len() >= 2 && raw[0] == 0x1F && raw[1] == 0x8B {
        let mut decoder = GzDecoder::new(raw);
        let mut out = Vec::new();
        let mut buf = [0u8; 8192];
        loop {
            match decoder.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if out.len().saturating_add(n) > max_doc {
                        *bomb = Some(format!(
                            "gzipped OpenType `SVG ` document exceeds maximum decompressed size ({max_doc} bytes)"
                        ));
                        out.extend_from_slice(&buf[..n.min(max_doc.saturating_sub(out.len()))]);
                        break;
                    }
                    out.extend_from_slice(&buf[..n]);
                }
                Err(_) => {
                    *bomb =
                        Some("corrupt or unbounded gzipped OpenType `SVG ` document".to_owned());
                    break;
                }
            }
        }
        owned = out;
        &owned
    } else {
        raw
    };

    let raw_text = decode_svg_text(payload);
    let raw_lower = raw_text.to_ascii_lowercase();
    let decoded_1 = decode_xml_entities(&raw_text);
    let decoded_2 = decode_xml_entities(&decoded_1);
    let decoded_1_lower = decoded_1.to_ascii_lowercase();
    let decoded_2_lower = decoded_2.to_ascii_lowercase();
    let compact_1 = strip_ascii_control_chars(&decoded_1_lower);
    let compact_2 = strip_ascii_control_chars(&decoded_2_lower);
    let css_unescaped = decode_css_escapes(&decoded_2_lower).to_ascii_lowercase();
    let css_compact = strip_ascii_control_chars(&css_unescaped);

    let tag_variants = [
        raw_lower.as_str(),
        decoded_1_lower.as_str(),
        decoded_2_lower.as_str(),
    ];
    let uri_variants = [
        raw_lower.as_str(),
        decoded_1_lower.as_str(),
        decoded_2_lower.as_str(),
        compact_1.as_str(),
        compact_2.as_str(),
        css_unescaped.as_str(),
        css_compact.as_str(),
    ];

    if tag_variants
        .iter()
        .any(|v| contains_tag_open(v, "script") || contains_tag_open(v, "handler"))
    {
        summary.has_script = true;
    }
    if tag_variants
        .iter()
        .any(|v| contains_tag_open(v, "foreignobject"))
    {
        summary.has_foreign_object = true;
    }
    if tag_variants.iter().any(|v| has_inline_event_handler(v)) {
        summary.has_event_handler = true;
    }
    if uri_variants.iter().any(|v| has_dangerous_uri(v)) {
        summary.has_javascript_uri = true;
    }
    if uri_variants
        .iter()
        .any(|v| has_external_reference(v) || has_xml_stylesheet_external(v))
    {
        summary.has_external_ref = true;
    }
    for v in &uri_variants {
        scan_smil_tags(v, summary);
    }
}

fn contains_tag_open(lower: &str, tag: &str) -> bool {
    let bytes = lower.as_bytes();
    let mut i = 0usize;
    while let Some(pos) = lower[i..].find('<') {
        let abs = i + pos;
        let mut cursor = abs + 1;
        // Skip optional XML namespace prefix (e.g. `<svg:script>` or `<s:foreignObject>`).
        let prefix_start = cursor;
        while cursor < bytes.len()
            && (bytes[cursor].is_ascii_alphanumeric()
                || matches!(bytes[cursor], b'_' | b'-' | b'.'))
        {
            cursor += 1;
        }
        let tag_start = if cursor > prefix_start && bytes.get(cursor) == Some(&b':') {
            cursor + 1
        } else {
            prefix_start
        };
        if lower[tag_start..].starts_with(tag) {
            let after = tag_start + tag.len();
            if after >= bytes.len()
                || matches!(bytes[after], b' ' | b'\t' | b'\r' | b'\n' | b'>' | b'/')
            {
                return true;
            }
        }
        i = abs + 1;
    }
    false
}

fn has_scheme_with_ws(lower: &str, scheme: &str) -> bool {
    let bytes = lower.as_bytes();
    let mut i = 0usize;
    while let Some(pos) = lower[i..].find(scheme) {
        let abs = i + pos;
        let before_ok = abs == 0 || !bytes[abs - 1].is_ascii_alphanumeric();
        if before_ok {
            let mut j = abs + scheme.len();
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j < bytes.len() && bytes[j] == b':' {
                return true;
            }
        }
        i = abs + 1;
    }
    false
}

fn has_dangerous_data_uri(lower: &str) -> bool {
    let bytes = lower.as_bytes();
    let mut i = 0usize;
    while let Some(pos) = lower[i..].find("data") {
        let abs = i + pos;
        let before_ok = abs == 0 || !bytes[abs - 1].is_ascii_alphanumeric();
        if before_ok {
            let mut j = abs + 4;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j < bytes.len() && bytes[j] == b':' {
                j += 1;
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                let tail = &lower[j..];
                if tail.starts_with("text/html") || tail.starts_with("image/svg+xml") {
                    return true;
                }
            }
        }
        i = abs + 1;
    }
    false
}

fn has_dangerous_uri(lower: &str) -> bool {
    has_scheme_with_ws(lower, "javascript")
        || has_scheme_with_ws(lower, "vbscript")
        || has_dangerous_data_uri(lower)
}

fn parse_tag_attributes(tag_body: &str) -> Vec<(&str, &str)> {
    let bytes = tag_body.as_bytes();
    let mut attrs = Vec::new();
    let mut i = 0usize;
    while i < bytes.len() {
        while i < bytes.len() && (bytes[i].is_ascii_whitespace() || bytes[i] == b'/') {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let name_start = i;
        while i < bytes.len()
            && !bytes[i].is_ascii_whitespace()
            && bytes[i] != b'='
            && bytes[i] != b'>'
            && bytes[i] != b'/'
            && bytes[i] != b'?'
        {
            i += 1;
        }
        let name = &tag_body[name_start..i];
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b'=' {
            if i == name_start {
                i += 1;
            }
            continue;
        }
        i += 1; // skip '='
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let value = if bytes[i] == b'"' || bytes[i] == b'\'' {
            let quote = bytes[i];
            i += 1;
            let val_start = i;
            while i < bytes.len() && bytes[i] != quote {
                i += 1;
            }
            let val = &tag_body[val_start..i];
            if i < bytes.len() {
                i += 1;
            }
            val
        } else {
            let val_start = i;
            while i < bytes.len()
                && !bytes[i].is_ascii_whitespace()
                && bytes[i] != b'>'
                && bytes[i] != b'?'
            {
                i += 1;
            }
            let raw = &tag_body[val_start..i];
            if i == bytes.len() {
                raw.strip_suffix('/').unwrap_or(raw)
            } else {
                raw
            }
        };
        if !name.is_empty() {
            attrs.push((name, value));
        }
    }
    attrs
}

fn find_tag_end(lower: &str, start: usize) -> usize {
    let bytes = lower.as_bytes();
    let mut quote: Option<u8> = None;
    let mut i = start;
    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = quote {
            if b == q {
                quote = None;
            }
        } else if b == b'"' || b == b'\'' {
            quote = Some(b);
        } else if b == b'>' {
            return i;
        }
        i += 1;
    }
    bytes.len()
}

fn is_event_attr_name(name: &str) -> bool {
    name.len() >= 4 && name.starts_with("on") && name.bytes().all(|b| b.is_ascii_alphabetic())
}

fn has_ascii_word(haystack: &str, needle: &str) -> bool {
    let bytes = haystack.as_bytes();
    let mut cursor = 0usize;
    while let Some(pos) = haystack[cursor..].find(needle) {
        let abs = cursor + pos;
        let end = abs + needle.len();
        let before_ok =
            abs == 0 || (!bytes[abs - 1].is_ascii_alphanumeric() && bytes[abs - 1] != b'_');
        let after_ok =
            end >= bytes.len() || (!bytes[end].is_ascii_alphanumeric() && bytes[end] != b'_');
        if before_ok && after_ok {
            return true;
        }
        cursor = abs + 1;
    }
    false
}

fn has_smil_dangerous_scheme(item: &str) -> bool {
    let trimmed = item.trim();
    for prefix in ["javascript", "vbscript", "data"] {
        if let Some(rest) = trimmed.strip_prefix(prefix)
            && rest.trim_start().starts_with(':')
        {
            return true;
        }
    }
    false
}

fn scan_smil_tags(lower: &str, summary: &mut SvgTableSummary) {
    let bytes = lower.as_bytes();
    let mut i = 0usize;
    while let Some(pos) = lower[i..].find('<') {
        let abs = i + pos;
        let tag_end = find_tag_end(lower, abs + 1);
        let mut cursor = abs + 1;
        let name_start = cursor;
        while cursor < tag_end
            && (bytes[cursor].is_ascii_alphanumeric()
                || matches!(bytes[cursor], b'_' | b'-' | b'.' | b':'))
        {
            cursor += 1;
        }
        let full_name = &lower[name_start..cursor];
        let local_name = full_name.rsplit(':').next().unwrap_or(full_name);
        if (local_name == "animate" || local_name == "set")
            && (cursor == tag_end || bytes[cursor].is_ascii_whitespace() || bytes[cursor] == b'/')
        {
            let attrs = parse_tag_attributes(&lower[cursor..tag_end]);
            for (attr_name, attr_val) in attrs {
                if attr_name == "attributename" {
                    if is_event_attr_name(attr_val.trim()) {
                        summary.has_event_handler = true;
                    }
                } else if attr_name == "href"
                    || attr_name.ends_with(":href")
                    || attr_name == "src"
                    || attr_name == "from"
                    || attr_name == "to"
                    || attr_name == "values"
                {
                    for part in attr_val.split(';') {
                        let item = part.trim();
                        if has_smil_dangerous_scheme(item) {
                            summary.has_javascript_uri = true;
                        }
                        if has_external_url_prefix(item) && !is_safe_xml_namespace(item) {
                            summary.has_external_ref = true;
                        }
                    }
                }
            }
        }
        i = tag_end.saturating_add(1).min(lower.len());
    }
}

fn has_xml_stylesheet_external(lower: &str) -> bool {
    let bytes = lower.as_bytes();
    let mut cursor = 0usize;
    while let Some(pos) = lower[cursor..].find("<?xml-stylesheet") {
        let start = cursor + pos;
        let after_name = start + "<?xml-stylesheet".len();
        let valid_boundary = after_name >= bytes.len()
            || bytes[after_name].is_ascii_whitespace()
            || bytes[after_name] == b'?';
        let pi_end = lower[after_name..]
            .find("?>")
            .map_or(lower.len(), |rel| after_name + rel);
        if valid_boundary {
            for (name, value) in parse_tag_attributes(&lower[after_name..pi_end]) {
                if name == "href" {
                    let trimmed = value.trim();
                    if !trimmed.is_empty() && !trimmed.starts_with('#') {
                        return true;
                    }
                }
            }
        }
        cursor = pi_end.saturating_add(2).min(lower.len());
    }
    false
}

fn has_inline_event_handler(lower: &str) -> bool {
    let bytes = lower.as_bytes();
    let mut i = 0usize;
    while let Some(pos) = lower[i..].find('<') {
        let abs = i + pos;
        let tag_end = find_tag_end(lower, abs + 1);
        let mut cursor = abs + 1;
        if cursor < tag_end && bytes[cursor].is_ascii_alphabetic() {
            while cursor < tag_end
                && (bytes[cursor].is_ascii_alphanumeric()
                    || matches!(bytes[cursor], b'_' | b'-' | b'.' | b':'))
            {
                cursor += 1;
            }
            for (attr_name, _) in parse_tag_attributes(&lower[cursor..tag_end]) {
                if is_event_attr_name(attr_name) {
                    return true;
                }
            }
        }
        i = tag_end.saturating_add(1).min(lower.len());
    }
    false
}

fn is_safe_xml_namespace(url_tail: &str) -> bool {
    SAFE_XML_NS_URLS.iter().any(|ns| {
        if let Some(rest) = url_tail.strip_prefix(ns) {
            rest.is_empty()
                || matches!(
                    rest.as_bytes()[0],
                    b'"' | b'\'' | b' ' | b'\t' | b'\r' | b'\n' | b'>' | b'/'
                )
        } else {
            false
        }
    })
}

fn has_external_url_prefix(tail: &str) -> bool {
    tail.starts_with("http://")
        || tail.starts_with("https://")
        || tail.starts_with("//")
        || tail.starts_with("ftp://")
}

fn has_external_reference(lower: &str) -> bool {
    let bytes = lower.as_bytes();
    for attr in ["href", "src"] {
        let mut cursor = 0usize;
        while let Some(pos) = lower[cursor..].find(attr) {
            let abs = cursor + pos;
            let before_ok = abs == 0 || !bytes[abs - 1].is_ascii_alphanumeric();
            let mut j = abs + attr.len();
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if before_ok && j < bytes.len() && bytes[j] == b'=' {
                j += 1;
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                if j < bytes.len() && (bytes[j] == b'"' || bytes[j] == b'\'') {
                    j += 1;
                }
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                let tail = &lower[j..];
                if has_external_url_prefix(tail) && !is_safe_xml_namespace(tail) {
                    return true;
                }
            }
            cursor = abs + attr.len();
        }
    }

    let mut cursor = 0usize;
    while let Some(pos) = lower[cursor..].find("url(") {
        let mut j = cursor + pos + 4;
        while j < bytes.len()
            && (bytes[j].is_ascii_whitespace() || bytes[j] == b'"' || bytes[j] == b'\'')
        {
            j += 1;
        }
        let tail = &lower[j..];
        if has_external_url_prefix(tail) {
            return true;
        }
        cursor = j;
    }

    // CSS @import "https://..." or @import 'http://...'
    let mut cursor = 0usize;
    while let Some(pos) = lower[cursor..].find("@import") {
        let mut j = cursor + pos + "@import".len();
        while j < bytes.len()
            && (bytes[j].is_ascii_whitespace() || bytes[j] == b'"' || bytes[j] == b'\'')
        {
            j += 1;
        }
        let tail = &lower[j..];
        if has_external_url_prefix(tail) {
            return true;
        }
        cursor = j;
    }

    // External DTD / XXE SYSTEM or PUBLIC declarations inside <!DOCTYPE / <!ENTITY
    for decl in ["<!entity", "<!doctype"] {
        let mut cursor = 0usize;
        while let Some(pos) = lower[cursor..].find(decl) {
            let start = cursor + pos;
            let end = lower[start..]
                .find('>')
                .map_or(lower.len(), |rel| start + rel);
            let slice = &lower[start..end];
            if (has_ascii_word(slice, "system") || has_ascii_word(slice, "public"))
                && (slice.contains("http://")
                    || slice.contains("https://")
                    || slice.contains("file://")
                    || slice.contains("ftp://"))
            {
                return true;
            }
            cursor = end.max(start + decl.len());
        }
    }

    false
}

pub fn inspect_state_machines(
    morx: Option<&[u8]>,
    mort: Option<&[u8]>,
    silf: Option<&[u8]>,
) -> StateMachineTablesSummary {
    let mut summary = StateMachineTablesSummary::default();
    if let Some(data) = morx {
        summary.has_morx = true;
        summary.morx_bytes = data.len();
        summary.morx_chains = read_u32_be(data, 4).unwrap_or(0);
    }
    if let Some(data) = mort {
        summary.has_mort = true;
        summary.mort_bytes = data.len();
        summary.mort_chains = read_u32_be(data, 4).unwrap_or(0);
    }
    if let Some(data) = silf {
        summary.has_silf = true;
        summary.silf_bytes = data.len();
        let major = read_u16_be(data, 0).unwrap_or(0);
        // Silf v1/v2 has numSub at offset 4; v3+ has compilerVersion (u32) + numSub at offset 8.
        summary.silf_subtables = if major >= 3 {
            read_u16_be(data, 8).unwrap_or(0)
        } else {
            read_u16_be(data, 4).unwrap_or(0)
        };
    }
    summary
}

pub fn inspect_color_tables(colr: Option<&[u8]>, cpal: Option<&[u8]>) -> ColorTablesSummary {
    let mut summary = ColorTablesSummary::default();
    if let Some(data) = colr {
        summary.has_colr = true;
        summary.colr_bytes = data.len();
        summary.colr_version = read_u16_be(data, 0);
    }
    if let Some(data) = cpal {
        summary.has_cpal = true;
        summary.cpal_bytes = data.len();
        summary.cpal_entries = read_u16_be(data, 2);
        summary.cpal_palettes = read_u16_be(data, 4);
    }
    summary
}

pub fn inspect_fvar(fvar: Option<&[u8]>) -> VariationAxesSummary {
    let Some(data) = fvar else {
        return VariationAxesSummary::default();
    };
    let mut summary = VariationAxesSummary {
        has_fvar: true,
        axis_count: 0,
        custom_axes: Vec::new(),
    };
    if data.len() < 16 {
        return summary;
    }
    let axes_off = read_u16_be(data, 4).unwrap_or(0) as usize;
    let axis_count = read_u16_be(data, 8).unwrap_or(0);
    let axis_size = read_u16_be(data, 10).unwrap_or(0) as usize;
    summary.axis_count = axis_count;
    if axis_size < 4 {
        return summary;
    }
    let mut custom = BTreeSet::new();
    let capped = (axis_count as usize).min(MAX_FVAR_AXES);
    for i in 0..capped {
        let Some(rec_off) = axes_off.checked_add(i.saturating_mul(axis_size)) else {
            break;
        };
        let Some(tag_bytes) = data.get(rec_off..rec_off + 4) else {
            break;
        };
        let tag = tag_to_string([tag_bytes[0], tag_bytes[1], tag_bytes[2], tag_bytes[3]]);
        if !is_registered_fvar_axis(&tag) {
            custom.insert(tag);
        }
    }
    summary.custom_axes = custom.into_iter().collect();
    summary
}

pub fn inspect_glyph_mapping(maxp: Option<&[u8]>, cmap: Option<&[u8]>) -> GlyphMappingSummary {
    let num_glyphs = maxp.and_then(|d| read_u16_be(d, 4)).unwrap_or(0);
    let mut mapped: BTreeSet<u16> = BTreeSet::new();

    if let Some(cmap_data) = cmap
        && cmap_data.len() >= 4
    {
        let num_tables = (read_u16_be(cmap_data, 2).unwrap_or(0) as usize).min(MAX_CMAP_SUBTABLES);
        let mut seen_offsets = BTreeSet::new();
        for i in 0..num_tables {
            let Some(sub_off) = read_u32_be(cmap_data, 4 + i * 8 + 4) else {
                break;
            };
            let sub_off = sub_off as usize;
            if !seen_offsets.insert(sub_off) {
                continue;
            }
            parse_cmap_subtable(cmap_data, sub_off, num_glyphs, &mut mapped);
        }
    }

    let mapped_glyphs = mapped.len();
    let total_non_notdef = usize::from(num_glyphs).saturating_sub(1);
    let unmapped_glyph_ratio = if total_non_notdef == 0 {
        0.0
    } else {
        let clamped_mapped = mapped_glyphs.min(total_non_notdef);
        1.0 - (clamped_mapped as f64 / total_non_notdef as f64)
    };

    GlyphMappingSummary {
        num_glyphs,
        mapped_glyphs,
        unmapped_glyph_ratio: round4(unmapped_glyph_ratio),
    }
}

fn record_glyph(gid: u32, num_glyphs: u16, mapped: &mut BTreeSet<u16>) {
    if gid > 0
        && (num_glyphs == 0 || gid < u32::from(num_glyphs))
        && let Ok(g) = u16::try_from(gid)
    {
        mapped.insert(g);
    }
}

fn parse_cmap_subtable(data: &[u8], off: usize, num_glyphs: u16, mapped: &mut BTreeSet<u16>) {
    let Some(format) = read_u16_be(data, off) else {
        return;
    };
    match format {
        0 => {
            if let (Some(start), Some(end)) = (off.checked_add(6), off.checked_add(262))
                && let Some(slice) = data.get(start..end)
            {
                for &gid in slice {
                    record_glyph(u32::from(gid), num_glyphs, mapped);
                }
            }
        }
        4 => {
            let Some(seg_count_x2) = read_u16_be(data, off.saturating_add(6)) else {
                return;
            };
            let seg_count = (seg_count_x2 / 2) as usize;
            let end_codes_off = off.saturating_add(14);
            let start_codes_off = end_codes_off
                .saturating_add(seg_count.saturating_mul(2))
                .saturating_add(2);
            let id_deltas_off = start_codes_off.saturating_add(seg_count.saturating_mul(2));
            let id_range_offsets_off = id_deltas_off.saturating_add(seg_count.saturating_mul(2));
            for seg in 0..seg_count {
                let Some(end_code) = read_u16_be(data, end_codes_off.saturating_add(seg * 2))
                else {
                    break;
                };
                let Some(start_code) = read_u16_be(data, start_codes_off.saturating_add(seg * 2))
                else {
                    break;
                };
                if start_code == 0xFFFF && end_code == 0xFFFF {
                    break;
                }
                if start_code > end_code {
                    continue;
                }
                let Some(id_delta) = read_u16_be(data, id_deltas_off.saturating_add(seg * 2))
                else {
                    break;
                };
                let ro_pos = id_range_offsets_off.saturating_add(seg * 2);
                let Some(id_range_offset) = read_u16_be(data, ro_pos) else {
                    break;
                };
                for code in start_code..=end_code {
                    let gid = if id_range_offset == 0 {
                        code.wrapping_add(id_delta)
                    } else {
                        let glyph_addr = ro_pos
                            .saturating_add(id_range_offset as usize)
                            .saturating_add(usize::from(code - start_code) * 2);
                        let raw = read_u16_be(data, glyph_addr).unwrap_or(0);
                        if raw == 0 {
                            0
                        } else {
                            raw.wrapping_add(id_delta)
                        }
                    };
                    record_glyph(u32::from(gid), num_glyphs, mapped);
                }
            }
        }
        6 => {
            let entry_count = read_u16_be(data, off.saturating_add(8)).unwrap_or(0) as usize;
            for i in 0..entry_count {
                if let Some(gid) = read_u16_be(data, off.saturating_add(10).saturating_add(i * 2)) {
                    record_glyph(u32::from(gid), num_glyphs, mapped);
                }
            }
        }
        12 | 13 => {
            let num_groups = read_u32_be(data, off.saturating_add(12)).unwrap_or(0) as usize;
            let capped_groups = num_groups.min(65_536);
            for i in 0..capped_groups {
                let g_off = off.saturating_add(16).saturating_add(i * 12);
                let Some(start_char) = read_u32_be(data, g_off) else {
                    break;
                };
                let Some(end_char) = read_u32_be(data, g_off.saturating_add(4)) else {
                    break;
                };
                let Some(start_glyph) = read_u32_be(data, g_off.saturating_add(8)) else {
                    break;
                };
                if start_char > end_char {
                    continue;
                }
                if format == 13 {
                    record_glyph(start_glyph, num_glyphs, mapped);
                } else {
                    let span = (end_char - start_char).min(65_535);
                    for delta in 0..=span {
                        let gid = start_glyph.saturating_add(delta);
                        if num_glyphs > 0 && gid >= u32::from(num_glyphs) {
                            break;
                        }
                        record_glyph(gid, num_glyphs, mapped);
                    }
                }
            }
        }
        _ => {}
    }
}
