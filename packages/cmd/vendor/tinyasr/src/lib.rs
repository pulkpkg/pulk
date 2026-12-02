//! Whole on-device speech recognition with no dependencies: microphone audio in, words with times out.
//!
//! Two ways to recognize:
//!
//! - [`Session`]: live audio. A streaming pass (Zipformer2 transducer) gives text as you speak; the open
//!   sentence is re-decoded with full context at pauses; Silero VAD tells speech from silence, and the model's
//!   end-of-turn head whether the speaker has finished, which ends the sentence and makes its words final.
//! - [`Transcription`]: a finished recording. Only the full-context pass, over sentence-sized pieces cut at pauses;
//!   words come out piece by piece as they are decoded (an iterator).
//!
//! Both recognize in exactly one language, given when they are created. They never choose among several: spoken
//! language identification does that, once, before recognition: [`lid`] (tinylid; C API in include/tinylid.h), see
//! [`lid::Model::detect`].
//!
//! Every model is a file the caller hands over as bytes ([`Files`]): the recognizer (.tzf, int4, with its end-of-turn
//! head; uncompressed - the host unzips a .tzf.gz) and Silero VAD straight from its ONNX file. Languages are codes the
//! model file names (`"en"`, `"uz-Cyrl"`, ...; [`Models::langs`]), with their writing rules: the library knows none
//! of its own. The host calls in from whatever thread it
//! likes; the work runs on that thread, or on as many as the host allows ([`Models::set_threads`], or its own
//! parallel-for: [`Models::set_parallel_for`]), with the same results.
//!
//! ```no_run
//! # let read = |p: &str| std::fs::read(p).unwrap();
//! let (asr, vad) = (read("model.tzf"), read("silero_vad.onnx"));
//! let models = tinyasr::Models::load(tinyasr::Files { asr: &asr, vad: &vad }).unwrap();
//! let mic: Vec<f32> = vec![0.0; 16000];
//!
//! // the language: known (`let lang = "en";`), or picked by tinylid among the ones this model has
//! let mut lid = tinyasr::lid::Model::from_bytes(&read("tinylid.bin")).unwrap();
//! lid.set_vad(&vad).unwrap();
//! let lang = lid.detect(&mic, &models.langs()).map_or("en".to_string(), |(lang, _p)| lang);
//!
//! let mut s = tinyasr::Session::new(&models, &lang, Default::default()).unwrap();
//! for e in s.push(&mic).into_iter().chain(s.finish()) {
//!     if let tinyasr::Event::Commit(words) = e { println!("{words:?}") }
//! }
//! ```

#![cfg_attr(all(not(feature = "std"), not(test)), no_std)]
#![deny(unsafe_code)]

#[macro_use] // vec! in every module, also without std
extern crate alloc;

mod compat;
mod context;
mod fbank;
mod kernels;
pub mod lid;
mod model;
#[cfg(feature = "c-api")]
mod ffi;
mod file;
// a static library without std carries its allocator (the host's malloc) and panic handler
#[cfg(all(not(feature = "std"), not(target_arch = "wasm32"), not(test)))]
mod no_std_runtime;
mod onnx;
mod par;
mod pool;
mod session;
mod text;
mod tinypar;
mod vad;
mod zapformer;

use alloc::boxed::Box;
use alloc::string::String;
use alloc::vec::Vec;

pub use context::{ContextGraph, DEFAULT_CONTEXT_SCORE};
pub use file::Transcription;
#[cfg(feature = "std")]
pub use kernels::{Linear as KernelLinear, f16_to_f32, f32_to_f16};
#[cfg(feature = "std")]
pub use model::{
    EncodedTurn, ZipAttnView, ZipBiasNormView, ZipConvView, ZipEmbedView, ZipFfnView,
    ZipLayerView, ZipNonlinView, ZipSelfAttnView, ZipStackView, ZipformerAttnSpec,
    ZipformerBiasNormSpec, ZipformerConvSpec, ZipformerEmbedSpec, ZipformerEncoderSpec,
    ZipformerFfnSpec, ZipformerLayerSpec, ZipformerLinearSpec, ZipformerNonlinSpec,
    ZipformerSelfAttnSpec, ZipformerStackSpec, ZipformerView, rel_pe_table,
};
pub use session::Session;
pub use tinypar::TinyPar;
pub use vad::{Vad, VadState};
#[cfg(feature = "std")]
pub use zapformer::{
    ZapAttnView, ZapConvView, ZapEmbedView, ZapFfnView, ZapLayerView, ZapRmsNormView,
    ZapSeqNormView, ZapStackView, ZapformerView, angular_freq_basis,
};

/// Shared worker thread pool that can be bound across multiple [`Models`] packs and [`lid::Model`].
#[cfg(feature = "std")]
#[derive(Clone)]
pub struct ThreadPool(alloc::sync::Arc<par::Exec>);

#[cfg(feature = "std")]
impl ThreadPool {
    /// Creates a worker pool of up to `threads` total threads (`threads <= 1` runs inline on the caller).
    pub fn new(threads: usize) -> Option<Self> {
        (threads > 1).then(|| Self(alloc::sync::Arc::new(par::Exec::Pool(par::Pool::new(threads)))))
    }

    /// Eagerly spawns the background worker threads so the first inference pays zero spawn latency.
    pub fn warm(&self) {
        self.0.warm();
    }

    /// Whether the worker threads have already been spawned.
    pub fn is_started(&self) -> bool {
        self.0.is_started()
    }

    /// Total concurrency (calling thread + spawned workers).
    pub fn threads(&self) -> usize {
        self.0.threads()
    }
}

/// Optional host-provided accelerator for full-context encoder passes (`encode_full`).
#[cfg(feature = "std")]
pub trait FullEncoderBackend: Send + Sync {
    /// Encodes fbank features `(t x 80)` for language index `lang`.
    /// Returning `Some((enc, t_out))` uses the accelerated output; returning `None` falls back to CPU.
    fn encode_full(&self, feats: &[f32], t: usize, lang: usize) -> Option<(Vec<f32>, usize)>;

    /// Encodes fbank features `(t x 80)` and optionally fuses `joiner.enc(enc)` (`ep`) on the accelerator.
    /// When `need_enc` is `false`, `EncodedTurn::enc` may be `None` if `EncodedTurn::ep` is `Some(...)`.
    fn encode_full_with_proj(
        &self,
        feats: &[f32],
        t: usize,
        lang: usize,
        _need_enc: bool,
    ) -> Option<EncodedTurn> {
        self.encode_full(feats, t, lang).map(|(enc, te)| EncodedTurn {
            enc: Some(enc),
            ep: None,
            te,
        })
    }
}

/// Sample rate of all audio in and out (mono f32 in [-1, 1]).
pub const SAMPLE_RATE: u32 = 16_000;

/// Beam width of the full-context pass unless the host sets one ([`Options::beam`], [`Transcription::new`]); 1 is greedy.
pub const DEFAULT_BEAM: usize = 4;

/// Version of the library (its API and the model files it reads: 10 recognizes in exactly one language,
/// given to [`Session::new`] / [`Transcription::new`]; 9 added Zapformer `arch=1` + 2-layer causal gated
/// Conv1d `dec_conv2_k` decoder support on top of v8's optional `tinypar` TPAR4 paragraph / line-break formatting,
/// plus TZF7/6/5/4/3/2/1 and Silero VAD v5/v6); C: `tinyasr_version()`.
pub fn version() -> u32 {
    10
}

/// The place of the one language to recognize in among a model's `codes`. `lang` is one of the codes (any case, `_` or
/// `-`), or a plain language whose variants the model has ("uz": the first of "uz-Latn", "uz-Cyrl"; what tinylid says
/// for them). Anything else is an error that says what to do: no language (even if the model has a single one), or a
/// list of them.
fn one_lang(codes: &[&str], lang: &str) -> Result<usize, String> {
    let lang = lang.trim();
    let same = |a: &str, b: &str| a.len() == b.len() && a.bytes().zip(b.bytes()).all(|(a, b)| a.eq_ignore_ascii_case(&b) || (matches!(a, b'-' | b'_') && matches!(b, b'-' | b'_')));
    let what = if lang.is_empty() {
        "no language given: "
    } else if lang.contains([',', ';', ' ', '|', '+']) {
        "several languages given: "
    } else if let Some(k) = codes.iter().position(|c| same(c, lang)) {
        return Ok(k);
    } else if let Some(k) = codes.iter().position(|c| c.split(['-', '_']).next().is_some_and(|b| same(b, lang))) {
        return Ok(k);
    } else {
        "this model does not have the language given: "
    };
    let mut e = String::from(what);
    e.push_str("tinyasr recognizes in exactly one, of this model's: ");
    e.push_str(&codes.join(", "));
    e.push_str(". To choose among several, run tinylid first (tinylid_detect; Rust: lid::Model::detect) and pass its answer");
    Err(e)
}

/// A recognized word: its text (with punctuation) and times (s from the start of the audio). `join`: written without a
/// space before it (Khmer: a word is cut into syllables, Chinese into characters, each with its own times).
#[derive(Clone, Debug, PartialEq)]
pub struct Word {
    pub text: String,
    pub start: f32,
    pub end: f32,
    pub join: bool,
}

/// What recognition reports, in order.
#[derive(Clone, Debug, PartialEq)]
pub enum Event {
    /// Final words, after all earlier ones; they never change.
    Commit(Vec<Word>),
    /// Replaces all committed words of the session (emitted at `finish` when `tinypar` is loaded, formatted with full context).
    Replace(Vec<Word>),
    /// The words not final yet, replacing the previous `Partial`: `open` from the full-context re-decode, `tail` from
    /// the streaming pass after it (newest, least sure).
    Partial { open: Vec<Word>, tail: Vec<Word> },
    /// Diagnostics: the end-of-turn head at a pause (time s, P(the speaker has finished)).
    Eou { at: f32, p: f32 },
}

/// The model files, as bytes.
pub struct Files<'a> {
    /// The recognizer (.tzf, uncompressed). If it has no end-of-turn head (`eou_head.*`, v5.6 on), a sentence ends
    /// only after 1.6 s of silence.
    pub asr: &'a [u8],
    /// silero_vad.onnx (v5 or v6).
    pub vad: &'a [u8],
}

/// The loaded models; read-only, so one instance can serve several sessions.
pub struct Models {
    asr: model::Model,
    vad: alloc::sync::Arc<Vad>,
    pub(crate) para: Option<alloc::sync::Arc<tinypar::TinyPar>>,
    #[cfg(feature = "std")]
    exec: Option<alloc::sync::Arc<par::Exec>>,
}

impl Models {
    pub fn load(f: Files) -> Result<Models, &'static str> {
        Ok(Models {
            asr: crate::model::Model::from_bytes(f.asr)?,
            vad: alloc::sync::Arc::new(Vad::from_onnx(f.vad)?),
            para: None,
            #[cfg(feature = "std")]
            exec: None,
        })
    }

    /// Evict CPU encoder weights after a GPU encoder backend has been attached.
    pub fn drop_cpu_encoder(&mut self) {
        self.asr.drop_cpu_encoder();
    }

    /// Load models directly from disk paths. The `.tzf` recognizer is streamed one tensor at a time so the full raw
    /// file is never held in RAM alongside the packed model.
    #[cfg(feature = "std")]
    pub fn load_file(asr: impl AsRef<std::path::Path>, vad: impl AsRef<std::path::Path>) -> Result<Models, &'static str> {
        let vad_bytes = std::fs::read(vad).map_err(|_| "vad file: cannot read")?;
        Self::load_file_with_vad_bytes(asr, &vad_bytes)
    }

    /// Stream the `.tzf` recognizer from disk while parsing Silero VAD from already-loaded bytes (in parallel).
    #[cfg(feature = "std")]
    pub fn load_file_with_vad_bytes(asr: impl AsRef<std::path::Path>, vad_bytes: &[u8]) -> Result<Models, &'static str> {
        let asr_path = asr.as_ref();
        let (asr_res, vad_res) = std::thread::scope(|s| {
            let vad_h = s.spawn(|| Vad::from_onnx(vad_bytes));
            let asr_res = crate::model::Model::from_file(asr_path);
            let vad_res = vad_h.join().unwrap_or(Err("vad loader panicked"));
            (asr_res, vad_res)
        });
        Ok(Models {
            asr: asr_res?,
            vad: alloc::sync::Arc::new(vad_res?),
            para: None,
            exec: None,
        })
    }

    /// Stream a `.tzf` recognizer from disk using pre-loaded shared [`Vad`], optional [`TinyPar`], and optional [`ThreadPool`].
    #[cfg(feature = "std")]
    pub fn load_file_with_shared(
        asr: impl AsRef<std::path::Path>,
        vad: alloc::sync::Arc<Vad>,
        para: Option<alloc::sync::Arc<tinypar::TinyPar>>,
        pool: Option<ThreadPool>,
    ) -> Result<Models, &'static str> {
        Ok(Models {
            asr: crate::model::Model::from_file(asr.as_ref())?,
            vad,
            para,
            exec: pool.map(|p| p.0),
        })
    }

    /// Bind an optional `tinypar` paragraph / line-break model (`.tpar`, uncompressed). `None` disables paragraphing.
    pub fn set_para(&mut self, para: Option<&[u8]>) -> Result<(), &'static str> {
        self.para = match para {
            Some(bytes) if !bytes.is_empty() => Some(alloc::sync::Arc::new(tinypar::TinyPar::from_bytes(bytes)?)),
            _ => None,
        };
        Ok(())
    }

    /// Bind an optional shared [`TinyPar`] instance without re-parsing `.tpar`.
    pub fn set_shared_para(&mut self, para: Option<alloc::sync::Arc<tinypar::TinyPar>>) {
        self.para = para;
    }

    /// Bind an optional `tinypar` model from a file path. `None` disables paragraphing.
    #[cfg(feature = "std")]
    pub fn set_para_file(&mut self, para: Option<&std::path::Path>) -> Result<(), &'static str> {
        self.para = match para {
            Some(p) => {
                let bytes = std::fs::read(p).map_err(|_| "para file: cannot read")?;
                if bytes.is_empty() { None } else { Some(alloc::sync::Arc::new(tinypar::TinyPar::from_bytes(&bytes)?)) }
            }
            None => None,
        };
        Ok(())
    }

    /// Bind an optional host-provided accelerator for full-context encoder passes.
    /// `None` restores the portable CPU encoder.
    #[cfg(feature = "std")]
    pub fn set_full_encoder(&mut self, backend: Option<alloc::sync::Arc<dyn FullEncoderBackend>>) {
        self.asr.set_full_encoder(backend);
    }

    /// Exports a read-only FP32 snapshot of the Zipformer2 encoder weights for GPU acceleration.
    /// Returns `None` if this model is not a Zipformer2 encoder.
    #[cfg(feature = "std")]
    pub fn zipformer_encoder_spec(&self) -> Option<ZipformerEncoderSpec> {
        self.asr.zipformer_encoder_spec()
    }

    /// Zero-copy read-only borrow view of the Zipformer2 encoder weights + `joiner.enc` for direct-to-`MTLBuffer` streaming.
    #[cfg(feature = "std")]
    pub fn zipformer_view(&self) -> Option<ZipformerView<'_>> {
        self.asr.zipformer_view()
    }

    /// Zero-copy read-only borrow view of the Zapformer (`arch=1`) encoder weights + `joiner.enc` for direct-to-`MTLBuffer` streaming.
    #[cfg(feature = "std")]
    pub fn zapformer_view(&self) -> Option<ZapformerView<'_>> {
        self.asr.zapformer_view()
    }

    /// Whether this model carries an `eou_head`.
    pub fn has_head(&self) -> bool {
        self.asr.has_head()
    }

    /// Runs the portable CPU full-context encoder directly on fbank features `(t x 80)`.
    #[cfg(feature = "std")]
    pub fn encode_full_cpu(&self, feats: &[f32], t: usize, lang: usize) -> (Vec<f32>, usize) {
        self.with_threads(|| self.asr.encode_full_cpu(feats, t, lang))
    }

    /// Runs `joiner.enc` on CPU over `(te x enc_dim)` encoder frames (used in parity tests).
    #[cfg(feature = "std")]
    pub fn project_joiner_enc_cpu(&self, enc: &[f32], te: usize) -> Vec<f32> {
        if let Some(zv) = self.asr.zipformer_view() {
            return zv.joiner_enc.apply(enc, te);
        }
        if let Some(zv) = self.asr.zapformer_view() {
            return zv.joiner_enc.apply(enc, te);
        }
        Vec::new()
    }

    /// Computes 80-bin log-mel fbank features `(t x 80)` for 16 kHz mono PCM samples.
    #[cfg(feature = "std")]
    pub fn compute_fbank(&self, pcm: &[f32]) -> (Vec<f32>, usize) {
        let fb = fbank::Fbank::shared();
        let t = fbank::Fbank::num_frames(pcm.len());
        let feats = fb.frames(pcm, 0, t);
        (feats, t)
    }

    /// Run the bigger steps on up to `threads` threads (1, the default: only the calling one). The extra threads
    /// start on first use, from the thread that calls in, and inherit its CPU affinity (Linux, Android): pin that
    /// thread to the cores you want them on. Results are the same for any number of threads.
    #[cfg(feature = "std")]
    pub fn set_threads(&mut self, threads: usize) {
        self.exec = (threads > 1).then(|| alloc::sync::Arc::new(par::Exec::Pool(par::Pool::new(threads))));
    }

    /// Share an existing [`ThreadPool`] across multiple [`Models`] packs.
    #[cfg(feature = "std")]
    pub fn set_shared_pool(&mut self, pool: Option<ThreadPool>) {
        self.exec = pool.map(|p| p.0);
    }

    /// Run the bigger steps through the host's parallel-for instead: `f(n, task)` must call `task(i)` for every i in
    /// 0..n, possibly at the same time, and return when all have finished. `threads`: how many it runs at once (steps
    /// too small to be worth splitting stay on one thread).
    #[cfg(feature = "std")]
    pub fn set_parallel_for(&mut self, threads: usize, f: impl Fn(usize, &(dyn Fn(usize) + Sync)) + Send + Sync + 'static) {
        self.exec = (threads > 1).then(|| alloc::sync::Arc::new(par::Exec::Host(alloc::boxed::Box::new(f), threads)));
    }

    /// Runs `body` with this instance's threads.
    fn with_threads<R>(&self, body: impl FnOnce() -> R) -> R {
        let _pass = pool::enter_pass();
        #[cfg(feature = "std")]
        let r = par::enter(self.exec.as_ref(), body);
        #[cfg(not(feature = "std"))]
        let r = body();
        drop(_pass);
        pool::clear(); // freed only when no concurrent pass is active
        r
    }

    /// The languages of the recognizer: the codes its file names, in its order. A recognition takes one of them; to
    /// find out which, hand them to tinylid ([`lid::Model::detect`]).
    pub fn langs(&self) -> Vec<&str> {
        self.asr.langs.iter().map(|l| l.code.as_str()).collect()
    }

    /// See [`one_lang`].
    fn one_lang(&self, lang: &str) -> Result<usize, String> {
        one_lang(&self.langs(), lang)
    }

    /// The code of the model's `k`-th language.
    fn code(&self, k: usize) -> &str {
        &self.asr.langs[k].code
    }

    /// Streaming chunk of the recognizer (ms).
    pub fn chunk_ms(&self) -> u32 {
        (self.asr.chunk * 20) as u32
    }

    /// P(the speaker has finished) at the end of `turn` (the audio since the last sentence end, with the pause); None
    /// without the head or for a turn too short to decode.
    fn eou(&self, turn: &[f32], lang: usize) -> Option<f32> {
        self.asr.full_head(turn, lang).1
    }

    /// Build a reusable per-language [`ContextGraph`] from explicit hotword phrases.
    pub fn build_context_phrases(
        &self,
        lang: &str,
        phrases: &[&str],
        score: f32,
    ) -> Result<Option<alloc::sync::Arc<ContextGraph>>, String> {
        let lang_idx = self.one_lang(lang)?;
        if phrases.is_empty() {
            return Ok(None);
        }
        Ok(self.asr.build_context_phrases(lang_idx, phrases, score).map(alloc::sync::Arc::new))
    }

    /// Direct full-context decode bypassing Silero VAD using a pre-built optional [`ContextGraph`].
    #[cfg(feature = "std")]
    pub fn transcribe_direct_with_context(
        &self,
        samples: &[f32],
        lang: &str,
        ctx: Option<&ContextGraph>,
    ) -> Result<Vec<Word>, String> {
        let lang_idx = self.one_lang(lang)?;
        if samples.is_empty() {
            return Ok(Vec::new());
        }
        let tk = self.with_threads(|| self.asr.full(samples, lang_idx, DEFAULT_BEAM, false, ctx));
        let ws = text::words(&self.asr.pieces, &tk, 0.0);
        let ws = text::units(ws, self.asr.langs[lang_idx].units);
        let l = &self.asr.langs[lang_idx];
        Ok(ws
            .into_iter()
            .map(|w| Word {
                text: text::show_quotes(w.w, l),
                start: w.t as f32,
                end: w.t as f32,
                join: w.join,
            })
            .collect())
    }

    /// Direct full-context decode bypassing Silero VAD, used as a fallback for short push-to-talk
    /// utterances where VAD does not warm up before the speaker finishes.
    #[cfg(feature = "std")]
    pub fn transcribe_direct(
        &self,
        samples: &[f32],
        lang: &str,
        hotwords: &[&str],
    ) -> Result<Vec<Word>, String> {
        let cg = if hotwords.is_empty() {
            None
        } else {
            self.build_context_phrases(lang, hotwords, DEFAULT_CONTEXT_SCORE)?
        };
        self.transcribe_direct_with_context(samples, lang, cg.as_deref())
    }

    /// Override Silero VAD onset/offset probability thresholds (`vad_on`, `vad_off`).
    pub fn set_vad_thresholds(&mut self, vad_on: f32, vad_off: f32) {
        self.asr.vad_on = vad_on;
        self.asr.vad_off = vad_off;
    }
}

/// Session settings.
pub struct Options {
    /// A monotonic clock (s). Re-decodes are spaced by how long they took, to keep them under ~1/3 of real time on a
    /// slow device; without a clock their time is estimated as `decode_rtf` x the audio.
    pub clock: Option<Box<dyn Fn() -> f64>>,
    pub decode_rtf: f32,
    /// Beam width of the full-context pass (re-decodes of the open sentence); 1: greedy (fastest). Streaming text is
    /// always greedy.
    pub beam: usize,
    /// Save CPU in live sessions (for low/mid-range devices): run the end-of-turn head once per pause on a shorter
    /// window, count its time against the re-decode budget, and space out periodic re-decodes.
    pub low_cpu: bool,
}

impl Default for Options {
    fn default() -> Options {
        Options { clock: None, decode_rtf: 0.1, beam: DEFAULT_BEAM, low_cpu: false }
    }
}

#[cfg(test)]
mod tests {
    use super::one_lang;

    #[test]
    fn exactly_one_language() {
        let uz = ["en", "uz-Latn", "uz-Latin-Russian", "uz-Cyrl"];
        // the model's own codes, each variant by itself
        for (k, c) in uz.iter().enumerate() {
            assert_eq!(one_lang(&uz, c), Ok(k));
        }
        assert_eq!(one_lang(&uz, " UZ_cyrl "), Ok(3));
        assert_eq!(one_lang(&["bg", "sr", "sr_latn"], "sr"), Ok(1));
        assert_eq!(one_lang(&["bg", "sr", "sr_latn"], "sr-Latn"), Ok(2));
        // tinylid's plain code: the first variant
        assert_eq!(one_lang(&uz, "uz"), Ok(1));
        assert_eq!(one_lang(&["nl", "no-Bokmål", "no-Nynorsk"], "no"), Ok(1));
        // also when the model has only one
        assert_eq!(one_lang(&["fa"], "fa"), Ok(0));
        assert!(one_lang(&["fa"], "").is_err());
        assert!(one_lang(&["fa"], "en").is_err());
        assert!(one_lang(&["fa"], "fa,en").is_err());
    }

    #[test]
    fn several_or_none_point_to_tinylid() {
        let m = ["en", "ru", "uk"];
        for (lang, why) in [("", "no language"), (" ", "no language"), ("en,ru", "several"), ("en ru", "several"), ("en,", "several"), ("de", "does not have"), ("e", "does not have")] {
            let e = one_lang(&m, lang).unwrap_err();
            assert!(e.contains(why) && e.contains("en, ru, uk") && e.contains("tinylid_detect"), "{lang:?}: {e}");
        }
    }
}
