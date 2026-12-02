//! Zero-model audio prosody, syntactic question/exclamation punctuation, and lightweight grammar pass.

mod engine;
mod lang;

#[cfg(test)]
mod tests;

use std::borrow::Cow;

#[cfg(test)]
pub use lang::en::{apply_grammar as apply_grammar_pass, is_syntactic_question};

const TAIL_CAP_SAMPLES: usize = 19_200; // 1.2s at 16 kHz
const FRAME_LEN: usize = 320; // 20ms at 16 kHz
const VOICED_RMS_MIN: f32 = 0.015;

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct ProsodyStats {
    pub rising_pitch: bool,
    pub emphatic_energy: bool,
    pub peak_rms: f32,
}

pub struct ProsodyTracker {
    tail: Vec<f32>,
    tail_head: usize,
    peak_rms: f32,
    rms_sum: f32,
    voiced_frames: usize,
}

impl ProsodyTracker {
    pub fn new() -> Self {
        Self {
            tail: Vec::with_capacity(TAIL_CAP_SAMPLES),
            tail_head: 0,
            peak_rms: 0.0,
            rms_sum: 0.0,
            voiced_frames: 0,
        }
    }

    pub fn push(&mut self, samples: &[f32]) -> f32 {
        if samples.is_empty() {
            return 0.0;
        }
        let rms = slice_rms(samples);
        if rms > VOICED_RMS_MIN {
            self.voiced_frames += 1;
            self.rms_sum += rms;
            if rms > self.peak_rms {
                self.peak_rms = rms;
            }
        }
        if samples.len() >= TAIL_CAP_SAMPLES {
            self.tail.clear();
            self.tail
                .extend_from_slice(&samples[samples.len() - TAIL_CAP_SAMPLES..]);
            self.tail_head = 0;
        } else if self.tail.len() < TAIL_CAP_SAMPLES {
            let space = TAIL_CAP_SAMPLES - self.tail.len();
            let direct = samples.len().min(space);
            self.tail.extend_from_slice(&samples[..direct]);
            if direct < samples.len() {
                let rem = &samples[direct..];
                self.tail[..rem.len()].copy_from_slice(rem);
                self.tail_head = rem.len();
            }
        } else {
            let first = (TAIL_CAP_SAMPLES - self.tail_head).min(samples.len());
            self.tail[self.tail_head..self.tail_head + first].copy_from_slice(&samples[..first]);
            if first < samples.len() {
                let rest = samples.len() - first;
                self.tail[..rest].copy_from_slice(&samples[first..]);
                self.tail_head = rest;
            } else {
                self.tail_head += first;
                if self.tail_head == TAIL_CAP_SAMPLES {
                    self.tail_head = 0;
                }
            }
        }
        rms
    }

    pub fn finish(&mut self) -> ProsodyStats {
        let mean_rms = if self.voiced_frames > 0 {
            self.rms_sum / self.voiced_frames as f32
        } else {
            0.0
        };
        let emphatic_energy = self.voiced_frames >= 6
            && self.peak_rms >= 0.14
            && self.peak_rms >= mean_rms * 2.1;
        let rising_pitch = self.detect_rising_pitch();
        ProsodyStats {
            rising_pitch,
            emphatic_energy,
            peak_rms: self.peak_rms,
        }
    }

    fn detect_rising_pitch(&mut self) -> bool {
        if self.tail.len() < FRAME_LEN * 10 {
            return false;
        }
        if self.tail_head != 0 {
            self.tail.rotate_left(self.tail_head);
            self.tail_head = 0;
        }
        let buf = &self.tail;
        let total_frames = buf.len() / FRAME_LEN;
        let mut end_frame = total_frames;
        while end_frame > 0 {
            let start = (end_frame - 1) * FRAME_LEN;
            if slice_rms(&buf[start..start + FRAME_LEN]) >= VOICED_RMS_MIN {
                break;
            }
            end_frame -= 1;
        }
        if end_frame < 10 {
            return false;
        }
        let start_frame = end_frame.saturating_sub(32);
        let mut f0s = [0.0f32; 32];
        let mut f0_len = 0usize;
        for f in start_frame..end_frame {
            let frame = &buf[f * FRAME_LEN..(f + 1) * FRAME_LEN];
            if let Some(hz) = estimate_f0(frame, f + 1 != end_frame) {
                f0s[f0_len] = hz;
                f0_len += 1;
            }
        }
        if f0_len < 10 {
            return false;
        }
        let tail_count = (f0_len * 30 / 100).max(4);
        let split = f0_len - tail_count;
        if split < 5 {
            return false;
        }
        let (lo_f0s, hi_f0s) = f0s[..f0_len].split_at_mut(split);
        let prev_f0 = median_f32(lo_f0s);
        let end_f0 = median_f32(hi_f0s);
        prev_f0 > 0.0
            && end_f0 >= prev_f0 * 1.28
            && (end_f0 - prev_f0) >= 35.0
            && end_f0 >= 135.0
    }
}

pub(crate) fn slice_rms(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    let (chunks, rem) = samples.as_chunks::<4>();
    let mut s0 = 0.0f32;
    let mut s1 = 0.0f32;
    let mut s2 = 0.0f32;
    let mut s3 = 0.0f32;
    for &[a, b, c, d] in chunks {
        s0 += a * a;
        s1 += b * b;
        s2 += c * c;
        s3 += d * d;
    }
    let mut sum = (s0 + s1) + (s2 + s3);
    for &x in rem {
        sum += x * x;
    }
    (sum / samples.len() as f32).sqrt()
}

fn dot_f32(a: &[f32], b: &[f32]) -> f32 {
    let (ac, ar) = a.as_chunks::<4>();
    let (bc, br) = b.as_chunks::<4>();
    let mut s0 = 0.0f32;
    let mut s1 = 0.0f32;
    let mut s2 = 0.0f32;
    let mut s3 = 0.0f32;
    for (&[a0, a1, a2, a3], &[b0, b1, b2, b3]) in ac.iter().zip(bc) {
        s0 += a0 * b0;
        s1 += a1 * b1;
        s2 += a2 * b2;
        s3 += a3 * b3;
    }
    let mut sum = (s0 + s1) + (s2 + s3);
    for (&x, &y) in ar.iter().zip(br) {
        sum += x * y;
    }
    sum
}

fn estimate_f0(frame: &[f32], require_voiced: bool) -> Option<f32> {
    // 16 kHz / [42..=200] => 80 Hz .. 380 Hz
    let n = frame.len();
    let max_lag = 200.min(n / 2);
    if max_lag <= 42 || n > FRAME_LEN {
        return None;
    }
    let mut p_sq = [0.0f32; FRAME_LEN + 1];
    for (i, &x) in frame.iter().enumerate() {
        p_sq[i + 1] = p_sq[i] + x * x;
    }
    let total_e = p_sq[n];
    if require_voiced && total_e < VOICED_RMS_MIN * VOICED_RMS_MIN * n as f32 {
        return None;
    }
    let mut best_lag = 0usize;
    let mut best_corr_sq = 0.0f32;
    for lag in 42..=max_lag {
        let len = n - lag;
        let num = dot_f32(&frame[..len], &frame[lag..]);
        if num <= 0.0 {
            continue;
        }
        let e12 = p_sq[len] * (total_e - p_sq[lag]);
        if e12 > 1e-12 && num * num > best_corr_sq * e12 {
            best_corr_sq = (num * num) / e12;
            best_lag = lag;
        }
    }
    if best_corr_sq >= 0.62 * 0.62 && best_lag > 0 {
        Some(16_000.0 / best_lag as f32)
    } else {
        None
    }
}

fn median_f32(vals: &mut [f32]) -> f32 {
    vals.sort_by(|a, b| a.total_cmp(b));
    let mid = vals.len() / 2;
    if vals.len() % 2 == 1 {
        vals[mid]
    } else {
        0.5 * (vals[mid - 1] + vals[mid])
    }
}

#[cfg(test)]
pub fn compute_voice_bands(samples: &[f32]) -> [f32; 7] {
    compute_voice_bands_with_rms(samples, slice_rms(samples))
}

pub(crate) fn compute_voice_bands_with_rms(samples: &[f32], rms: f32) -> [f32; 7] {
    if samples.is_empty() {
        return [0.0; 7];
    }
    let gated = (rms - 0.0025).max(0.0);
    let loud = (gated / 0.036).clamp(0.0, 1.0).powf(0.68);
    if loud <= 0.0 {
        return [0.0; 7];
    }

    // 2 * cos(2 * pi * freq / 16000) for [150, 300, 550, 950, 1600, 2700, 4400] Hz
    const COEFFS: [f32; 7] = [
        1.9965293,
        1.9861306,
        1.9535432,
        1.8624833,
        std::f32::consts::GOLDEN_RATIO,
        0.9776135,
        -0.3128689,
    ];
    const GAINS: [f32; 7] = [1.0, 1.1, 1.3, 1.6, 2.1, 2.8, 3.6];
    let sub_len = samples.len().min(256);
    let n_frames = (samples.len() / sub_len).max(1);
    let inv_frames = 1.0 / n_frames as f32;
    let mut sum_mag = [0.0f32; 7];

    // Process 4 independent frames in lockstep when available (the standard 1024-sample mic chunk
    // has 4 x 256-sample frames), saturating 4-wide SIMD FMA pipelines with zero cross-lane stalls.
    let mut frame_off = 0usize;
    while frame_off + 4 * sub_len <= samples.len() {
        let f0 = &samples[frame_off..frame_off + sub_len];
        let f1 = &samples[frame_off + sub_len..frame_off + 2 * sub_len];
        let f2 = &samples[frame_off + 2 * sub_len..frame_off + 3 * sub_len];
        let f3 = &samples[frame_off + 3 * sub_len..frame_off + 4 * sub_len];
        for b in 0..7 {
            let c = COEFFS[b];
            let mut s1 = [0.0f32; 4];
            let mut s2 = [0.0f32; 4];
            let mut j = 0usize;
            while j + 1 < sub_len {
                let x0 = [f0[j], f1[j], f2[j], f3[j]];
                let x1 = [f0[j + 1], f1[j + 1], f2[j + 1], f3[j + 1]];
                for k in 0..4 {
                    s2[k] = c.mul_add(s1[k], x0[k] - s2[k]);
                }
                for k in 0..4 {
                    s1[k] = c.mul_add(s2[k], x1[k] - s1[k]);
                }
                j += 2;
            }
            if j < sub_len {
                let x = [f0[j], f1[j], f2[j], f3[j]];
                for k in 0..4 {
                    let s = c.mul_add(s1[k], x[k] - s2[k]);
                    s2[k] = s1[k];
                    s1[k] = s;
                }
            }
            for k in 0..4 {
                let power = (-c)
                    .mul_add(s1[k] * s2[k], s2[k].mul_add(s2[k], s1[k] * s1[k]))
                    .max(0.0);
                sum_mag[b] += power.sqrt();
            }
        }
        frame_off += 4 * sub_len;
    }

    for frame in samples[frame_off..].chunks_exact(sub_len) {
        let mut s1 = [0.0f32; 7];
        let mut s2 = [0.0f32; 7];
        let mut j = 0usize;
        while j + 1 < sub_len {
            let x0 = frame[j];
            let x1 = frame[j + 1];
            for b in 0..7 {
                s2[b] = COEFFS[b].mul_add(s1[b], x0 - s2[b]);
            }
            for b in 0..7 {
                s1[b] = COEFFS[b].mul_add(s2[b], x1 - s1[b]);
            }
            j += 2;
        }
        if j < sub_len {
            let x = frame[j];
            for b in 0..7 {
                let s = COEFFS[b].mul_add(s1[b], x - s2[b]);
                s2[b] = s1[b];
                s1[b] = s;
            }
        }
        for b in 0..7 {
            let power = (-COEFFS[b])
                .mul_add(s1[b] * s2[b], s2[b].mul_add(s2[b], s1[b] * s1[b]))
                .max(0.0);
            sum_mag[b] += power.sqrt();
        }
    }

    let mut raw = [0.0f32; 7];
    let mut max_band = 1e-6f32;
    for i in 0..7 {
        let val = sum_mag[i] * inv_frames * GAINS[i];
        raw[i] = val;
        if val > max_band {
            max_band = val;
        }
    }

    let inv_max = 1.0 / max_band;
    let mut out = [0.0f32; 7];
    for i in 0..7 {
        let rel = (raw[i] * inv_max).clamp(0.0, 1.0);
        out[i] = (loud * (0.28 + 0.88 * rel.powf(0.65))).clamp(0.0, 1.0);
    }
    out
}

// ── Language-agnostic punctuation & prosody orchestration ────────────────────

#[cfg(test)]
pub fn is_tonal_language(lang: &str) -> bool {
    lang::for_lang(lang).tonal
}

#[cfg(test)]
pub fn is_syntactic_question_for_lang(sentence: &str, base_lang: &str) -> bool {
    lang::for_lang(base_lang).is_syntactic_question(sentence)
}

pub fn polish_with_options(
    text: &str,
    prosody: &ProsodyStats,
    lang: &str,
    grammar_fixes: bool,
    auto_punctuation: bool,
) -> String {
    let rules = lang::for_lang(lang);
    let grammared = match (grammar_fixes, rules.apply_grammar) {
        (true, Some(apply)) => apply(text),
        _ => engine::collapse_spaces_preserve_newlines(text),
    };
    if auto_punctuation {
        apply_punctuation_and_prosody(&grammared, prosody, lang)
    } else {
        grammared.trim().to_owned()
    }
}

#[cfg(test)]
pub fn polish(text: &str, prosody: &ProsodyStats, lang: &str) -> String {
    polish_with_options(text, prosody, lang, true, true)
}

pub fn apply_punctuation_and_prosody(text: &str, prosody: &ProsodyStats, base_lang: &str) -> String {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return String::new();
    }

    let rules = lang::for_lang(base_lang);
    let mut result = String::with_capacity(trimmed.len() + 8);
    let mut iter = trimmed.split('\n').peekable();
    let mut first_line = true;
    while let Some(line) = iter.next() {
        if !first_line {
            result.push('\n');
        }
        first_line = false;
        let line_trim = line.trim();
        if line_trim.is_empty() {
            continue;
        }
        let is_final_line = iter.peek().is_none();
        process_line_sentences(line_trim, is_final_line, prosody, rules, &mut result);
    }
    result
}

fn is_sentence_dot(line: &str, dot_idx: usize, cur: &str) -> bool {
    let bytes = line.as_bytes();
    if bytes.get(dot_idx) != Some(&b'.') {
        return false;
    }
    if dot_idx > 0 && bytes[dot_idx - 1] == b'.' {
        return false;
    }
    if let Some(next_ch) = line[dot_idx + 1..].chars().next()
        && (next_ch == '.' || next_ch.is_alphanumeric())
    {
        return false;
    }
    let trimmed_cur = cur.trim_end();
    let last_word = trimmed_cur
        .rsplit_once(char::is_whitespace)
        .map_or(trimmed_cur, |(_, w)| w)
        .trim_start_matches(|c: char| !c.is_alphanumeric());
    if !(2..=3).contains(&last_word.len()) {
        return true;
    }
    const ABBREVS: &[&str] = &[
        "e.g", "i.e", "etc", "vs", "mr", "mrs", "ms", "dr", "st", "jr", "sr",
    ];
    !ABBREVS.iter().any(|a| last_word.eq_ignore_ascii_case(a))
}

fn is_exclamatory(body: &str, prosody: &ProsodyStats, rules: &lang::LangRules) -> bool {
    let mut words = body.split_whitespace();
    let Some(first_raw) = words.next() else {
        return false;
    };
    let first = first_raw.trim_matches(|c: char| !c.is_alphanumeric());
    rules.is_exclamation_word(first) || (prosody.peak_rms >= 0.18 && words.take(6).count() <= 5)
}

fn emit_styled_sentence(
    body: &str,
    punct: Option<char>,
    is_final: bool,
    prosody: &ProsodyStats,
    rules: &lang::LangRules,
    line_started: &mut bool,
    out: &mut String,
) {
    if body.is_empty() {
        if let Some(p) = punct {
            out.push(p);
            *line_started = true;
        }
        return;
    }
    if *line_started {
        out.push(' ');
    }
    *line_started = true;
    let final_punct = match punct {
        Some('?') => Some('?'),
        Some('!') => Some('!'),
        other => {
            if rules.is_syntactic_question(body) {
                Some('?')
            } else if rules.has_unclosed_inverted_exclam(body) {
                Some('!')
            } else if is_final
                && !rules.tonal
                && prosody.rising_pitch
                && !rules.is_imperative_command(body)
            {
                Some('?')
            } else if is_final
                && prosody.emphatic_energy
                && is_exclamatory(body, prosody, rules)
            {
                Some('!')
            } else {
                other
            }
        }
    };
    if let Some((inv_q, inv_ex)) = rules.inverted_punct {
        if final_punct == Some('?') && !body.contains(inv_q) && !body.starts_with(inv_ex) {
            out.push(inv_q);
        } else if final_punct == Some('!')
            && !body.contains(inv_ex)
            && !body.starts_with(inv_q)
        {
            out.push(inv_ex);
        }
    }
    out.push_str(body);
    if let Some(p) = final_punct {
        out.push(p);
    }
}

fn process_line_sentences(
    line: &str,
    is_final_line: bool,
    prosody: &ProsodyStats,
    rules: &lang::LangRules,
    out: &mut String,
) {
    // Fast path for the common single-sentence line with no internal splits: zero Vec allocations.
    let mut first_break: Option<(usize, char)> = None;
    for (idx, ch) in line.char_indices() {
        if matches!(ch, '?' | '!') || is_sentence_dot(line, idx, &line[..idx]) {
            first_break = Some((idx, ch));
            break;
        }
    }
    let single_span = match first_break {
        None => Some((line.trim(), None)),
        Some((idx, ch)) if idx + ch.len_utf8() == line.len() => {
            Some((line[..idx].trim(), Some(ch)))
        }
        Some(_) => None,
    };
    if let Some((body, punct)) = single_span {
        let mut line_started = false;
        if !body.is_empty()
            && let Some(split_rules) = rules.compound_split
            && let Some(parts) = engine::split_long_sentence(body, punct, split_rules, |s| {
                rules.is_syntactic_question(s)
            })
        {
            let last_idx = parts.len().saturating_sub(1);
            for (idx, (part, part_punct)) in parts.into_iter().enumerate() {
                let styled = rules
                    .intro_comma
                    .and_then(|r| engine::apply_introductory_comma(&part, r))
                    .unwrap_or(part);
                emit_styled_sentence(
                    &styled,
                    part_punct,
                    is_final_line && idx == last_idx,
                    prosody,
                    rules,
                    &mut line_started,
                    out,
                );
            }
            return;
        }
        let styled = match rules
            .intro_comma
            .and_then(|r| engine::apply_introductory_comma(body, r))
        {
            Some(s) => Cow::Owned(s),
            None => Cow::Borrowed(body),
        };
        emit_styled_sentence(
            &styled,
            punct,
            is_final_line,
            prosody,
            rules,
            &mut line_started,
            out,
        );
        return;
    }

    let mut raw_spans: Vec<(&str, Option<char>)> = Vec::new();
    let mut start = 0;
    for (idx, ch) in line.char_indices() {
        if matches!(ch, '?' | '!') || is_sentence_dot(line, idx, &line[start..idx]) {
            raw_spans.push((line[start..idx].trim(), Some(ch)));
            start = idx + ch.len_utf8();
        }
    }
    if start < line.len() {
        let tail = line[start..].trim();
        if !tail.is_empty() {
            raw_spans.push((tail, None));
        }
    }

    let mut spans: Vec<(Cow<'_, str>, Option<char>)> = Vec::with_capacity(raw_spans.len());
    for (body, punct) in raw_spans {
        if body.is_empty() {
            spans.push((Cow::Borrowed(""), punct));
            continue;
        }
        if let Some(split_rules) = rules.compound_split
            && let Some(parts) = engine::split_long_sentence(body, punct, split_rules, |s| {
                rules.is_syntactic_question(s)
            })
        {
            for (part, part_punct) in parts {
                let styled = rules
                    .intro_comma
                    .and_then(|r| engine::apply_introductory_comma(&part, r))
                    .unwrap_or(part);
                spans.push((Cow::Owned(styled), part_punct));
            }
            continue;
        }
        let styled = match rules
            .intro_comma
            .and_then(|r| engine::apply_introductory_comma(body, r))
        {
            Some(s) => Cow::Owned(s),
            None => Cow::Borrowed(body),
        };
        spans.push((styled, punct));
    }

    let last_idx = spans.len().saturating_sub(1);
    let mut line_started = false;
    for (idx, (body, punct)) in spans.into_iter().enumerate() {
        emit_styled_sentence(
            &body,
            punct,
            is_final_line && idx == last_idx,
            prosody,
            rules,
            &mut line_started,
            out,
        );
    }
}
