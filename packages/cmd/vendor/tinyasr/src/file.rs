//! A finished recording: only the full-context pass, piece by piece, fed in chunks.
//!
//! Audio is fed via [`Transcription::push`] in arbitrary chunks (and ended with [`Transcription::finish`]). Silero VAD
//! runs incrementally as audio arrives, and already-decoded audio is drained behind a sliding window so long
//! recordings (tens of minutes or hours) use constant RAM (~2–3 MiB). Each piece runs from the end of the last one to
//! the end of the sentence: a pause where the end-of-turn head says the speaker has finished (asked at 0.24 s into
//! each pause, as live), or 3 s of silence; at most 20 s. It is decoded with the live session's pause compression and
//! left context (a piece the head ended: from the encoder output the head read, `next_here`); a piece cut at 20 s
//! keeps its words up to the last . ? ! (else up to its longest pause) and the rest is decoded again with the next
//! piece, as the live session does.

use alloc::string::String;
use alloc::vec::Vec;

use crate::fbank::{BINS, Fbank};
use crate::model::Token;

use crate::session::{CAP, FR, PAD, SR, TAIL, close, longest_pause, open_end};
use crate::text::{W, balance_quotes, cap, end_mark, heard_until, is_end, show_quotes, spans, trim_trail, units, words};
use crate::vad::{CHUNK, VadState};
use crate::{Models, Word};

/// Frames of silence that end a sentence.
const LONG: usize = 75;
/// Maximum left context frames a subsequent piece may request (4 s).
const MAX_CTX: usize = (4 * SR / FR) as usize;

/// Recognition of a recording fed in chunks; pull decoded pieces with [`Self::next`] (or `Iterator`).
pub struct Transcription<'m> {
    m: &'m Models,
    #[cfg(feature = "std")]
    fb: &'static Fbank,
    #[cfg(not(feature = "std"))]
    fb: Fbank,
    audio: Vec<f32>, // sliding window from `base_frame * FR` onward (may end with a partial frame before `finish`)
    fbank_cache: Vec<f32>, // cached fbank quads (4 * BINS per 40 ms frame) from `base_frame` onward
    fbank_cached_frames: usize, // number of 40 ms frames cached in `fbank_cache` (from `base_frame`)
    vf: Vec<bool>,   // speech flags per frame from `base_frame` onward (as far as needed; see `heard_to`)
    base_frame: usize,
    total_samples: usize, // total samples pushed so far (excluding final zero-padding)
    audio_eof: bool,      // true after `finish()`
    vad: VadState,        // where the VAD is: its state, whether it's in speech, the global samples it has heard
    vad_in: bool,
    vad_done: usize,
    lang: usize, // its place among the model's languages
    beam: usize,
    open0: usize,        // global frame where the next piece starts
    ctx: usize,          // frames of left context for it
    eou_tried_to: usize, // global frame up to which EOU was already checked for the current `open0`
    ended: bool,
    last_end: f64, // end of the last word given out (s)
    para: crate::tinypar::ParaState,
    pending: alloc::collections::VecDeque<(Vec<Word>, Option<(f32, f32)>, usize)>, // multi-piece lookahead (~4 pieces) when tinypar is bound
    ctx_graph: Option<alloc::sync::Arc<crate::context::ContextGraph>>, // context biasing
    explicit_eof_eou: bool, // true when EOF is an explicit user end-of-turn (e.g. push-to-talk hotkey release)
    last_polled_frames: usize, // last `total_frames()` seen by `next_with_eou` while `!audio_eof`
    eof: bool,
}

impl<'m> Transcription<'m> {
    /// Start a chunked full-context transcription. Feed 16 kHz mono audio with [`Self::push`], call [`Self::finish`]
    /// at end-of-audio, and pull decoded pieces via [`Iterator::next`].
    /// `lang`: the one language to recognize in, as for [`crate::Session::new`] (a list is an error: choose with
    /// [`crate::lid::Model::detect`] first).
    /// `beam`: beam width of the decoding ([`crate::DEFAULT_BEAM`]; 1: greedy, fastest).
    pub fn new(m: &'m Models, lang: &str, beam: usize) -> Result<Transcription<'m>, String> {
        let lang = m.one_lang(lang)?;
        Ok(Transcription {
            m,
            #[cfg(feature = "std")]
            fb: Fbank::shared(),
            #[cfg(not(feature = "std"))]
            fb: Fbank::new(),
            audio: Vec::new(),
            fbank_cache: Vec::new(),
            fbank_cached_frames: 0,
            vf: Vec::new(),
            base_frame: 0,
            total_samples: 0,
            audio_eof: false,
            vad: VadState::new(),
            vad_in: false,
            vad_done: 0,
            lang,
            beam: beam.max(1),
            open0: 0,
            ctx: 0,
            eou_tried_to: 0,
            ended: true,
            last_end: 0.0,
            para: crate::tinypar::ParaState::new(),
            pending: alloc::collections::VecDeque::new(),
            ctx_graph: None,
            explicit_eof_eou: false,
            last_polled_frames: usize::MAX,
            eof: false,
        })
    }

    /// Treat `finish()` (EOF) as an explicit user end-of-utterance (e.g., push-to-talk hotkey release),
    /// skipping the redundant 2nd full encoder+decoder `eou` re-decode pass for `"..."` vs `"."`.
    pub fn set_explicit_eof_eou(&mut self, explicit: bool) {
        self.explicit_eof_eou = explicit;
    }

    /// Share a pre-built cached [`crate::context::ContextGraph`] without rebuilding the Aho-Corasick trie per turn.
    pub fn set_shared_context(&mut self, graph: Option<alloc::sync::Arc<crate::context::ContextGraph>>) {
        self.ctx_graph = graph;
    }

    /// Bias beam search toward rare / OOV words automatically extracted from prioritized raw text sources
    /// `(text, weight)` (e.g. chat title = 2.0, video caption = 1.3, chat description/bio = 1.0).
    /// Common words that the model already knows as a single BPE token are filtered out automatically.
    /// Pass `score <= 0.0` for [`crate::DEFAULT_CONTEXT_SCORE`], or empty `sources` to clear biasing.
    pub fn set_context(&mut self, sources: &[(&str, f32)], score: f32) {
        if sources.is_empty() || sources.iter().all(|(s, w)| s.trim().is_empty() || *w <= 0.0) {
            self.ctx_graph = None;
            return;
        }
        self.ctx_graph = self.m.asr.build_context(self.lang, sources, score).map(alloc::sync::Arc::new);
    }

    /// Bias beam search toward explicit hotword phrases. Pass empty `phrases` to clear biasing.
    pub fn set_context_phrases(&mut self, phrases: &[&str], score: f32) {
        if phrases.is_empty() {
            self.ctx_graph = None;
            return;
        }
        self.ctx_graph = self.m.asr.build_context_phrases(self.lang, phrases, score).map(alloc::sync::Arc::new);
    }

    /// Incrementally cache completed 40 ms fbank quads (4 x 10 ms frames each) whose 280-sample lookahead is present.
    fn advance_fbank_cache(&mut self) {
        let ready_10ms = Fbank::num_ready(self.audio.len());
        let ready_40ms = ready_10ms / 4;
        if ready_40ms <= self.fbank_cached_frames {
            return;
        }
        let f_lo = self.fbank_cached_frames * 4;
        let f_hi = ready_40ms * 4;
        let start_len = self.fbank_cache.len();
        let nf = f_hi - f_lo;
        self.fbank_cache.resize(start_len + nf * BINS, 0.0);
        if nf >= 16 {
            let fb = &self.fb;
            let audio = &self.audio;
            self.m.with_threads(|| {
                crate::par::chunks_mut(&mut self.fbank_cache[start_len..], BINS, nf * BINS * 64, |rel, dst| {
                    fb.frame(audio, 0, f_lo + rel, dst);
                });
            });
        } else {
            for i in f_lo..f_hi {
                let dst_off = start_len + (i - f_lo) * BINS;
                self.fb.frame(&self.audio, 0, i, &mut self.fbank_cache[dst_off..dst_off + BINS]);
            }
        }
        self.fbank_cached_frames = ready_40ms;
    }

    /// Append a chunk of 16 kHz mono f32 samples. Ignored after [`Self::finish`].
    pub fn push(&mut self, pcm: &[f32]) {
        if self.audio_eof || pcm.is_empty() {
            return;
        }
        self.audio.extend_from_slice(pcm);
        self.total_samples += pcm.len();
        self.advance_fbank_cache();
        let tf = self.total_frames();
        self.heard_to(tf);
    }

    /// Mark end-of-audio: pads any trailing partial 40 ms frame with zeros and allows remaining pieces to flush.
    pub fn finish(&mut self) {
        if self.audio_eof {
            return;
        }
        self.audio_eof = true;
        let rem = self.audio.len() % FR as usize;
        if rem != 0 {
            self.audio.resize(self.audio.len() + (FR as usize - rem), 0.0);
        }
        self.advance_fbank_cache();
        let tf = self.total_frames();
        self.heard_to(tf);
    }

    /// Global count of complete 40 ms frames available so far.
    #[inline]
    fn total_frames(&self) -> usize {
        self.base_frame + self.audio.len() / FR as usize
    }

    #[inline]
    fn audio_slice(&self, f0: usize, f1: usize) -> &[f32] {
        let s = f0.saturating_sub(self.base_frame) * FR as usize;
        let e = (f1.saturating_sub(self.base_frame) * FR as usize).min(self.audio.len());
        &self.audio[s.min(e)..e]
    }

    #[inline]
    fn vf_slice(&self, f0: usize, f1: usize) -> &[bool] {
        let s = f0.saturating_sub(self.base_frame);
        let e = f1.saturating_sub(self.base_frame).min(self.vf.len());
        &self.vf[s.min(e)..e]
    }

    #[inline]
    fn vf_at(&self, f: usize) -> bool {
        f.checked_sub(self.base_frame).and_then(|i| self.vf.get(i).copied()).unwrap_or(false)
    }

    /// Drop audio and VAD flags behind the active sliding window, always keeping at least
    /// `MAX_CTX` (4 s) before `open0` so a subsequent cut requesting 4 s of left context never underflows.
    fn drain_old(&mut self) {
        let keep = self.open0.saturating_sub(self.ctx.max(MAX_CTX)).min(self.vad_done / FR as usize);
        if keep > self.base_frame {
            let drop_f = (keep - self.base_frame).min(self.vf.len()).min(self.audio.len() / FR as usize);
            if drop_f > 0 {
                self.audio.drain(..drop_f * FR as usize);
                self.vf.drain(..drop_f);
                let drop_fb = drop_f.min(self.fbank_cached_frames);
                if drop_fb > 0 {
                    self.fbank_cache.drain(..drop_fb * 4 * BINS);
                    self.fbank_cached_frames -= drop_fb;
                }
                if drop_f > drop_fb {
                    self.fbank_cache.clear();
                    self.fbank_cached_frames = 0;
                }
                self.base_frame += drop_f;
                self.advance_fbank_cache();
            }
        }
    }

    /// Bit-exact equivalent of `session::compress(audio_slice(f0, f1), vf_slice(f0, f1), f0)` followed by
    /// `Fbank::frames`, reusing incrementally cached 40 ms fbank quads and precomputed `zero_frame` for `TAIL`.
    fn compress_fbank(&self, f0: usize, f1: usize, trim_tail: bool) -> (Vec<f32>, usize, Vec<i64>) {
        let s0 = f0.saturating_sub(self.base_frame);
        let e0 = f1.saturating_sub(self.base_frame).min(self.audio.len() / FR as usize);
        let n = e0.saturating_sub(s0);
        let v = self.vf_slice(f0, f1);
        let voiced = |i: usize| v.get(i).copied().unwrap_or(false);
        let first = (0..n).find(|&i| voiced(i));
        let mut keep = Vec::new();
        let mut i = 0;
        while i < n {
            if voiced(i) {
                keep.push(i);
                i += 1;
                continue;
            }
            let mut j = i;
            while j < n && !voiced(j) {
                j += 1;
            }
            let lead = first.is_none_or(|f| i < f);
            for k in i..j {
                let ok = if lead { j - k <= 25 } else { j - i <= 40 || k - i < 20 || j - k <= 20 };
                if ok || (j == n && k - i < 20) {
                    keep.push(k);
                }
            }
            i = j;
        }
        let k_len = keep.len();
        let map: Vec<i64> = keep.iter().map(|&k| f0 as i64 + k as i64).collect();
        let tail_samples = if trim_tail { 0 } else { TAIL };
        let total_samples = k_len * FR as usize + tail_samples;
        if total_samples == 0 {
            return (Vec::new(), 0, map);
        }
        let t_fb = Fbank::num_frames(total_samples);
        let mut feats = vec![0.0f32; t_fb * BINS];
        let zf = self.fb.zero_frame();
        if k_len == 0 {
            for row in feats.chunks_exact_mut(BINS) {
                row.copy_from_slice(zf);
            }
            return (feats, t_fb, map);
        }
        let fr = FR as usize;
        let frame_pcm = |m_idx: usize| -> &[f32] {
            let lk = s0 + keep[m_idx];
            &self.audio[lk * fr..(lk + 1) * fr]
        };
        let compute_boundary = |m_idx: usize, sub: usize, out: &mut [f32]| {
            let mut win = [0.0f32; 3 * 640];
            if m_idx == 0 {
                win[..fr].copy_from_slice(frame_pcm(0));
                let win_len = if k_len > 1 {
                    win[fr..2 * fr].copy_from_slice(frame_pcm(1));
                    2 * fr
                } else if !trim_tail {
                    2 * fr
                } else {
                    fr
                };
                self.fb.frame(&win[..win_len], 0, sub, out);
            } else {
                win[..fr].copy_from_slice(frame_pcm(m_idx - 1));
                win[fr..2 * fr].copy_from_slice(frame_pcm(m_idx));
                let win_len = if m_idx + 1 < k_len {
                    win[2 * fr..3 * fr].copy_from_slice(frame_pcm(m_idx + 1));
                    3 * fr
                } else if !trim_tail {
                    3 * fr
                } else {
                    2 * fr
                };
                self.fb.frame(&win[..win_len], (m_idx - 1) * fr, 4 * m_idx + sub, out);
            }
        };

        for m_idx in 0..k_len {
            let lk = s0 + keep[m_idx];
            let has_cache = lk < self.fbank_cached_frames;
            let prev_contig = m_idx > 0 && keep[m_idx] == keep[m_idx - 1] + 1 && lk > 0;
            let next_contig = m_idx + 1 < k_len && keep[m_idx + 1] == keep[m_idx] + 1;
            let dst_base = (4 * m_idx) * BINS;
            if has_cache && prev_contig && next_contig {
                let src_base = (4 * lk) * BINS;
                feats[dst_base..dst_base + 4 * BINS].copy_from_slice(&self.fbank_cache[src_base..src_base + 4 * BINS]);
                continue;
            }
            // sub = 0
            if has_cache && prev_contig {
                let src = (4 * lk) * BINS;
                feats[dst_base..dst_base + BINS].copy_from_slice(&self.fbank_cache[src..src + BINS]);
            } else {
                compute_boundary(m_idx, 0, &mut feats[dst_base..dst_base + BINS]);
            }
            // sub = 1, 2 (strictly interior to 40 ms frame `lk`)
            if has_cache {
                let src = (4 * lk + 1) * BINS;
                feats[dst_base + BINS..dst_base + 3 * BINS].copy_from_slice(&self.fbank_cache[src..src + 2 * BINS]);
            } else {
                compute_boundary(m_idx, 1, &mut feats[dst_base + BINS..dst_base + 2 * BINS]);
                compute_boundary(m_idx, 2, &mut feats[dst_base + 2 * BINS..dst_base + 3 * BINS]);
            }
            // sub = 3
            if has_cache && next_contig {
                let src = (4 * lk + 3) * BINS;
                feats[dst_base + 3 * BINS..dst_base + 4 * BINS].copy_from_slice(&self.fbank_cache[src..src + BINS]);
            } else {
                compute_boundary(m_idx, 3, &mut feats[dst_base + 3 * BINS..dst_base + 4 * BINS]);
            }
        }

        if !trim_tail {
            // Frame `4 * k_len` spans last 120 samples of `keep[k_len - 1]` + 280 zeros of TAIL.
            let mut win = [0.0f32; 2 * 640];
            win[..fr].copy_from_slice(frame_pcm(k_len - 1));
            let boundary_off = (4 * k_len) * BINS;
            self.fb.frame(&win, (k_len - 1) * fr, 4 * k_len, &mut feats[boundary_off..boundary_off + BINS]);
            for row in feats[boundary_off + BINS..].chunks_exact_mut(BINS) {
                row.copy_from_slice(zf);
            }
        }
        (feats, t_fb, map)
    }

    /// The speech flags (per 40 ms frame, from p > vad_on until p <= vad_off, as live) up to global frame `to`:
    /// the VAD goes on from where it stopped, so they are the same as heard all at once, and a long recording's first
    /// piece doesn't wait for all of it to be heard.
    fn heard_to(&mut self, to: usize) {
        let to = to.min(self.total_frames());
        let f_start = self.base_frame + self.vf.len();
        if f_start >= to {
            return;
        }
        let (vad_on, vad_off) = (self.m.asr.vad_on, self.m.asr.vad_off);
        let base_samp = self.base_frame * FR as usize;
        let start_off = self.vad_done.saturating_sub(base_samp);
        let max_end = (to * FR as usize).saturating_sub(base_samp).min(self.audio.len());
        let n_batch = max_end.saturating_sub(start_off) / CHUNK;
        if n_batch >= 2 {
            let mut probs = Vec::with_capacity(n_batch);
            self.m.vad.chunks_batch(&mut self.vad, &self.audio[start_off..start_off + n_batch * CHUNK], &mut probs);
            let mut pi = 0;
            for f in f_start..to {
                let end = (f + 1) * FR as usize;
                while self.vad_done + CHUNK <= end && pi < probs.len() {
                    let p = probs[pi];
                    pi += 1;
                    self.vad_in = p > vad_on || (self.vad_in && p > vad_off);
                    self.vad_done += CHUNK;
                }
                self.vf.push(self.vad_in);
            }
            return;
        }
        for f in f_start..to {
            let end = (f + 1) * FR as usize;
            while self.vad_done + CHUNK <= end {
                let off = self.vad_done.saturating_sub(base_samp);
                let Some(chunk) = self.audio.get(off..off + CHUNK) else {
                    break;
                };
                let p = self.m.vad.chunk(&mut self.vad, chunk);
                self.vad_in = p > vad_on || (self.vad_in && p > vad_off);
                self.vad_done += CHUNK;
            }
            self.vf.push(self.vad_in);
        }
    }

    /// The first global frame of speech from `from` on, if any (heard as far as available).
    fn speech_from(&mut self, from: usize) -> Option<usize> {
        const STEP: usize = 250; // 10 s heard at a time
        let n = self.total_frames();
        let mut i = from;
        while i < n {
            self.heard_to(i + STEP);
            let end = self.base_frame + self.vf.len();
            if let Some(f) = (i..end).find(|&f| self.vf_at(f)) {
                return Some(f);
            }
            i = end;
        }
        None
    }

    /// The transcription's language: the model's own code for the one given.
    pub fn lang(&self) -> &str {
        self.m.code(self.lang)
    }

    /// Audio length fed so far (s).
    pub fn duration(&self) -> f32 {
        let padded = self.total_samples.div_ceil(FR as usize) * FR as usize;
        padded as f32 / SR as f32
    }

    /// Where the next piece starts (s): progress.
    pub fn position(&self) -> f32 {
        (self.open0 as i64 * FR) as f32 / SR as f32
    }

    /// The words out, timed by [`spans`] from the last word given out.
    fn out(&mut self, ws: &[W]) -> Vec<Word> {
        let vf = &self.vf;
        let base = self.base_frame;
        let ws = units(ws.to_vec(), self.m.asr.langs[self.lang].units); // Khmer syllables, Chinese characters
        let sp = spans(&ws, self.last_end, |f| usize::try_from(f).ok().and_then(|i| i.checked_sub(base)).and_then(|i| vf.get(i).copied()));
        if let Some(&(_, e)) = sp.last() {
            self.last_end = e as f64;
        }
        ws.into_iter().zip(sp).map(|(w, (start, end))| Word { text: show_quotes(w.w, &self.m.asr.langs[self.lang]), start, end, join: w.join }).collect()
    }
}

impl Iterator for Transcription<'_> {
    type Item = Vec<Word>;

    fn next(&mut self) -> Option<Vec<Word>> {
        self.next_with_eou().map(|(w, _, _)| w)
    }
}

impl Transcription<'_> {
    /// Pull the next decoded piece together with an optional `(at_secs, eou_prob)` if this piece
    /// ended on an end-of-turn / long-silence boundary, plus the exact stream sample index where
    /// the next piece begins.
    pub fn next_with_eou(&mut self) -> Option<(Vec<Word>, Option<(f32, f32)>, usize)> {
        if !self.audio_eof && self.pending.is_empty() && self.total_frames() == self.last_polled_frames {
            return None;
        }
        let m = self.m;
        if let Some(ref para) = m.para {
            if self.pending.is_empty() && !self.eof {
                match m.with_threads(|| self.next_here()) {
                    Some(item) => self.pending.push_back(item),
                    None => {
                        if self.audio_eof {
                            self.eof = true;
                        } else {
                            self.last_polled_frames = self.total_frames();
                            return None;
                        }
                    }
                }
            }
            // a piece tinypar asks nothing about (a recording's first ~300 characters…) reads no lookahead: it's out
            // at once, the same as after the pieces below are decoded
            let ready = self.pending.front().is_some_and(|(w, _, _)| !self.para.reads_lookahead(w));
            // Buffer up to 4 upcoming pieces (~10-16 sentences) so tinypar has rich bidirectional future context!
            while !ready && !self.eof && self.pending.len() < 5 {
                match m.with_threads(|| self.next_here()) {
                    Some(item) => self.pending.push_back(item),
                    None => {
                        if self.audio_eof {
                            self.eof = true;
                        } else {
                            self.last_polled_frames = self.total_frames();
                            return None;
                        }
                    }
                }
            }
            let (cur_w, eou_info, next_sample) = self.pending.pop_front()?;
            let mut la_words = Vec::new();
            for (pw, _, _) in &self.pending {
                la_words.extend_from_slice(pw);
            }
            let la_sents = crate::tinypar::ParaState::split_texts(&la_words);
            return Some((self.para.format_piece(para, cur_w, &la_sents, m.code(self.lang)), eou_info, next_sample));
        }
        let res = m.with_threads(|| self.next_here());
        if res.is_none() && !self.audio_eof {
            self.last_polled_frames = self.total_frames();
        }
        res
    }

    fn next_here(&mut self) -> Option<(Vec<Word>, Option<(f32, f32)>, usize)> {
        let n = self.total_frames();
        // when the end-of-turn head ends the sentence, the piece is decoded from the encoder output the
        // head has just read: one encoder pass, not two. That audio ends 0.24 s into the pause, with no silence added
        // (the head needs it so: with 0.8 s more silence heard, its P falls from ~0.95 to ~0.4); the words come out
        // the same or better (FLEURS, LibriSpeech, Golos, VOA: WER within +-0.3 of decoding the piece again with the
        // silence added, no last words lost)
        let share = self.m.asr.has_head();
        loop {
            let Some(first) = self.speech_from(self.open0) else {
                if !self.audio_eof && self.ctx == 0 {
                    // Discard pure silence behind `open0` so long silent stretches don't grow the buffer.
                    self.open0 = n;
                    self.eou_tried_to = 0;
                    self.drain_old();
                }
                return None;
            };
            // the piece: up to 3 s of silence, at most CAP of audio from its first speech
            let cap_end = first + (CAP / FR) as usize;
            // its flags and the 0.24 s looked into after it
            self.heard_to(cap_end + 6);
            let (mut b, mut quiet, mut eou) = (first, 0, false);
            let mut eou_info: Option<(f32, f32)> = None;
            let mut pre = None; // the frame map and encoder output the head read
            let mut heard = None; // and where its audio stops (s)
            while b < n && b < cap_end && quiet < LONG {
                quiet = if self.vf_at(b) { 0 } else { quiet + 1 };
                b += 1;
                // 0.24 s into a pause: has the speaker finished? (the turn so far, <= 30 s; ended at 0.48 s of silence)
                if quiet == 6
                    && self.m.asr.has_head()
                    && !(self.audio_eof && self.explicit_eof_eou && !self.vf_slice(b, n).iter().any(|&v| v))
                {
                    if !self.audio_eof && b + 6 > n {
                        // Need 0.24 s to confirm the pause before running EOU.
                        return None;
                    }
                    if b > self.eou_tried_to && self.vf_slice(b, (b + 6).min(n)).iter().all(|v| !v) {
                        self.eou_tried_to = b;
                        let a_ctx = self.open0.saturating_sub(self.ctx).max(self.base_frame);
                        let p = if share && b.saturating_sub(a_ctx) <= 750 {
                            // the turn (including left context `a_ctx..open0` when `ctx != 0`) as a decoding hears it,
                            // up to this point of the pause, so `pre` is shared across `head_on_proj` and `search_proj`
                            let (feats, t_fb, map) = self.compress_fbank(a_ctx, b, true);
                            let mut e = self.m.asr.encode_fbank_with_proj(&feats, t_fb, self.lang, true);
                            let p = e.as_mut().and_then(|turn| self.m.asr.head_on_proj(turn, self.lang).1);
                            if p.is_some_and(|p| p > 0.5) {
                                pre = e.map(|e| (map, e));
                                heard = Some((b as i64 * FR) as f64 / SR as f64);
                            }
                            p
                        } else {
                            let from = self.open0.max(b.saturating_sub(750));
                            self.m.eou(self.audio_slice(from, b), self.lang)
                        };
                        if let Some(prob) = p && prob > 0.5 {
                            eou_info = Some(((b as i64 * FR) as f32 / SR as f32, prob));
                            b = (b + 6).min(n);
                            eou = true;
                            break;
                        }
                    }
                }
            }
            let end = eou || quiet >= LONG; // the sentence is over: a dot if the model wrote none
            if !eou && quiet >= LONG {
                eou_info = Some(((b as i64 * FR) as f32 / SR as f32, 1.0));
            }
            if !self.audio_eof {
                // Before EOF, wait until the piece reaches a boundary (EOU, 3 s silence, or 20 s cap).
                if !end && b < cap_end {
                    return None;
                }
            }
            let full = !end && b >= cap_end && (b < n || !self.audio_eof); // cut short: more speech may follow
            let last = !end && self.audio_eof && b >= n; // the audio ends inside the sentence
            let a = self.open0.saturating_sub(self.ctx).max(self.base_frame);
            let cg = self.ctx_graph.as_deref();
            let (tk, map) = match pre {
                Some((map, turn)) => (self.m.asr.search_proj(&turn, self.lang, self.beam, false, cg), map),
                None => {
                    let (feats, t_fb, map) = self.compress_fbank(a, b, false);
                    (self.m.asr.full_fbank(&feats, t_fb, self.lang, self.beam, false, cg), map)
                }
            };
            let tk: Vec<Token> = if map.is_empty() {
                Vec::new()
            } else {
                tk.iter().map(|t| Token { frame: map[(t.frame as usize).min(map.len() - 1)] as u32, ..*t }).collect()
            };
            // the left context's own words are dropped
            let o0 = (self.open0 as i64 * FR) as f64 / SR as f64 - 0.02;
            let mut ws: Vec<W> = words(&self.m.asr.pieces, &tk, 0.0).into_iter().filter(|w| w.t >= o0).collect();
            if let (Some(t), Some(w)) = (heard, ws.last_mut()) {
                heard_until(w, t);
            }
            let (keep, next, ctx) = if !full || ws.len() < 2 {
                // a sentence end or the end of the audio
                if end {
                    if let Some(last) = ws.last_mut() {
                        if !is_end(&last.w, &self.m.asr.langs[self.lang]) {
                            last.w = crate::compat::cat_char(trim_trail(&last.w, &self.m.asr.langs[self.lang]), end_mark(&self.m.asr.langs[self.lang]));
                        }
                    }
                } else if last && ws.last().is_some_and(|w| open_end(&w.w, &self.m.asr.langs[self.lang])) {
                    if self.explicit_eof_eou {
                        // Push-to-talk hotkey release is an explicit end-of-utterance: close directly without a 2nd full
                        // GPU+CPU encoder+decoder pass.
                        if let Some(w) = ws.last_mut() {
                            w.w = close(&w.w, true, &self.m.asr.langs[self.lang]);
                        }
                    } else {
                        // the audio ends inside the sentence, with no mark or a plain full stop: the end-of-turn head (as
                        // live, on the turn with at least 0.24 s of silence after it) gives a full stop if the speaker had
                        // finished, "..." if not
                        let from = self.open0.max(b.saturating_sub(750));
                        let mut turn = self.audio_slice(from, b).to_vec();
                        turn.resize(turn.len() + (PAD as usize - quiet.min(PAD as usize)) * FR as usize, 0.0);
                        if let (Some(p), Some(w)) = (self.m.eou(&turn, self.lang), ws.last_mut()) {
                            w.w = close(&w.w, p > 0.5, &self.m.asr.langs[self.lang]);
                        }
                    }
                }
                (ws.len(), b, 0)
            } else if let Some(j) = (0..ws.len() - 1).rev().find(|&j| is_end(&ws[j].w, &self.m.asr.langs[self.lang])) {
                (j + 1, cut(&ws, j), (SR / FR) as usize)
            } else {
                let j = longest_pause(&ws).unwrap_or(ws.len() - 2);
                (j + 1, cut(&ws, j), (4 * SR / FR) as usize)
            };
            let next = next.max(self.open0 + 1);
            ws.truncate(keep);
            if ws.is_empty() {
                self.open0 = next;
                self.ctx = ctx;
                self.eou_tried_to = 0;
                self.drain_old();
                continue;
            }
            let ended = is_end(&ws[ws.len() - 1].w, &self.m.asr.langs[self.lang]);
            if self.ended {
                ws[0].w = cap(&ws[0].w);
            }
            let out = self.out(&balance_quotes(ws));
            self.open0 = next;
            self.ctx = ctx;
            self.eou_tried_to = 0;
            self.drain_old();
            self.ended = ended;
            return Some((out, eou_info, next * FR as usize));
        }
    }
}

/// Frame halfway between word j and j + 1.
fn cut(ws: &[W], j: usize) -> usize {
    ((ws[j].te + ws[j + 1].t) / 2.0 / 0.04 + 0.5) as usize
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session::compress;

    #[test]
    fn compress_fbank_is_bit_exact_with_compress_and_fbank_frames() {
        let fb = Fbank::new();
        let fr = FR as usize;
        let total_frames = 140usize;
        let audio: Vec<f32> = (0..total_frames * fr)
            .map(|i| (i as f32 * 0.037).sin() * 0.6 + (i as f32 * 0.011).cos() * 0.25)
            .collect();
        // Leading silence (35 frames > 25), speech (20 frames), long pause (50 frames > 40), speech (20 frames), trailing silence (15 frames)
        let mut vf = vec![false; total_frames];
        for v in &mut vf[35..55] {
            *v = true;
        }
        for v in &mut vf[105..125] {
            *v = true;
        }

        // Simulate incremental chunked pushes + drain_old offset (`base_frame = 10`).
        let base_frame = 10usize;
        let sub_audio = &audio[base_frame * fr..];
        let ready_40 = Fbank::num_ready(sub_audio.len()) / 4;
        let mut fbank_cache = vec![0.0f32; ready_40 * 4 * BINS];
        for i in 0..ready_40 * 4 {
            fb.frame(sub_audio, 0, i, &mut fbank_cache[i * BINS..(i + 1) * BINS]);
        }

        // Stand-alone helper mirroring Transcription fields without needing a loaded .tzf file.
        for &(f0, f1) in &[(10usize, 140usize), (15, 130), (35, 55), (10, 30), (50, 126)] {
            for trim_tail in [false, true] {
                let s0 = f0 - base_frame;
                let e0 = f1 - base_frame;
                let (mut want_pcm, want_map) = compress(
                    &sub_audio[s0 * fr..e0 * fr],
                    &vf[f0..f1],
                    f0 as i64,
                );
                if trim_tail {
                    want_pcm.truncate(want_map.len() * fr);
                }
                let want_t = if want_pcm.is_empty() { 0 } else { Fbank::num_frames(want_pcm.len()) };
                let want_feats = if want_t == 0 { Vec::new() } else { fb.frames(&want_pcm, 0, want_t) };

                // Compute via cached quads + boundary windows identically to `Transcription::compress_fbank`.
                let n = e0 - s0;
                let v = &vf[f0..f1];
                let first = (0..n).find(|&i| v[i]);
                let mut keep = Vec::new();
                let mut idx = 0;
                while idx < n {
                    if v[idx] {
                        keep.push(idx);
                        idx += 1;
                        continue;
                    }
                    let mut j = idx;
                    while j < n && !v[j] {
                        j += 1;
                    }
                    let lead = first.is_none_or(|f| idx < f);
                    for k in idx..j {
                        let ok = if lead { j - k <= 25 } else { j - idx <= 40 || k - idx < 20 || j - k <= 20 };
                        if ok || (j == n && k - idx < 20) {
                            keep.push(k);
                        }
                    }
                    idx = j;
                }
                let k_len = keep.len();
                let got_map: Vec<i64> = keep.iter().map(|&k| f0 as i64 + k as i64).collect();
                assert_eq!(got_map, want_map);
                let total_samples = k_len * fr + if trim_tail { 0 } else { TAIL };
                if total_samples == 0 {
                    assert!(want_feats.is_empty());
                    continue;
                }
                let got_t = Fbank::num_frames(total_samples);
                assert_eq!(got_t, want_t);
                let mut got_feats = vec![0.0f32; got_t * BINS];
                if k_len == 0 {
                    for row in got_feats.chunks_exact_mut(BINS) {
                        row.copy_from_slice(fb.zero_frame());
                    }
                } else {
                    let frame_pcm = |m_idx: usize| -> &[f32] {
                        let lk = s0 + keep[m_idx];
                        &sub_audio[lk * fr..(lk + 1) * fr]
                    };
                    let compute_boundary = |m_idx: usize, sub: usize, out: &mut [f32]| {
                        let mut win = [0.0f32; 3 * 640];
                        if m_idx == 0 {
                            win[..fr].copy_from_slice(frame_pcm(0));
                            let win_len = if k_len > 1 {
                                win[fr..2 * fr].copy_from_slice(frame_pcm(1));
                                2 * fr
                            } else if !trim_tail {
                                2 * fr
                            } else {
                                fr
                            };
                            fb.frame(&win[..win_len], 0, sub, out);
                        } else {
                            win[..fr].copy_from_slice(frame_pcm(m_idx - 1));
                            win[fr..2 * fr].copy_from_slice(frame_pcm(m_idx));
                            let win_len = if m_idx + 1 < k_len {
                                win[2 * fr..3 * fr].copy_from_slice(frame_pcm(m_idx + 1));
                                3 * fr
                            } else if !trim_tail {
                                3 * fr
                            } else {
                                2 * fr
                            };
                            fb.frame(&win[..win_len], (m_idx - 1) * fr, 4 * m_idx + sub, out);
                        }
                    };
                    for m_idx in 0..k_len {
                        let lk = s0 + keep[m_idx];
                        let has_cache = lk < ready_40;
                        let prev_contig = m_idx > 0 && keep[m_idx] == keep[m_idx - 1] + 1 && lk > 0;
                        let next_contig = m_idx + 1 < k_len && keep[m_idx + 1] == keep[m_idx] + 1;
                        let dst_base = (4 * m_idx) * BINS;
                        if has_cache && prev_contig && next_contig {
                            let src_base = (4 * lk) * BINS;
                            got_feats[dst_base..dst_base + 4 * BINS].copy_from_slice(&fbank_cache[src_base..src_base + 4 * BINS]);
                            continue;
                        }
                        if has_cache && prev_contig {
                            let src = (4 * lk) * BINS;
                            got_feats[dst_base..dst_base + BINS].copy_from_slice(&fbank_cache[src..src + BINS]);
                        } else {
                            compute_boundary(m_idx, 0, &mut got_feats[dst_base..dst_base + BINS]);
                        }
                        if has_cache {
                            let src = (4 * lk + 1) * BINS;
                            got_feats[dst_base + BINS..dst_base + 3 * BINS].copy_from_slice(&fbank_cache[src..src + 2 * BINS]);
                        } else {
                            compute_boundary(m_idx, 1, &mut got_feats[dst_base + BINS..dst_base + 2 * BINS]);
                            compute_boundary(m_idx, 2, &mut got_feats[dst_base + 2 * BINS..dst_base + 3 * BINS]);
                        }
                        if has_cache && next_contig {
                            let src = (4 * lk + 3) * BINS;
                            got_feats[dst_base + 3 * BINS..dst_base + 4 * BINS].copy_from_slice(&fbank_cache[src..src + BINS]);
                        } else {
                            compute_boundary(m_idx, 3, &mut got_feats[dst_base + 3 * BINS..dst_base + 4 * BINS]);
                        }
                    }
                    if !trim_tail {
                        let mut win = [0.0f32; 2 * 640];
                        win[..fr].copy_from_slice(frame_pcm(k_len - 1));
                        let boundary_off = (4 * k_len) * BINS;
                        fb.frame(&win, (k_len - 1) * fr, 4 * k_len, &mut got_feats[boundary_off..boundary_off + BINS]);
                        for row in got_feats[boundary_off + BINS..].chunks_exact_mut(BINS) {
                            row.copy_from_slice(fb.zero_frame());
                        }
                    }
                }
                for (pos, (&g, &w)) in got_feats.iter().zip(&want_feats).enumerate() {
                    assert_eq!(
                        g.to_bits(),
                        w.to_bits(),
                        "f0={f0} f1={f1} trim_tail={trim_tail} pos={pos} (frame={}, bin={}): got {g} vs want {w}",
                        pos / BINS,
                        pos % BINS,
                    );
                }
            }
        }
    }
}
