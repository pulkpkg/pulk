//! TinyASR speech-to-text engine wrapper with streaming, paragraphing, LRU pack cache,
//! async `tinylid`, and `Event::Eou` midstream language switching.

use crate::dict::CmdConfig;
use crate::models;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, mpsc};
use std::thread::{self, JoinHandle};

const SAMPLE_RATE: usize = 16_000;
const LID_MIN_SAMPLES: usize = SAMPLE_RATE;
const LID_EARLY_SAMPLES: usize = SAMPLE_RATE + SAMPLE_RATE / 4;
const LID_RETRY_SAMPLES: usize = SAMPLE_RATE * 6;
const LID_WINDOW_SAMPLES: usize = SAMPLE_RATE * 6;
const MAX_SEGMENT_SAMPLES: usize = SAMPLE_RATE * 30;
const SETTLED_TRIM_SLACK: usize = SAMPLE_RATE * 4;
const LID_CONFIDENCE_THRESHOLD: f32 = 0.75;
const EOU_PROB_THRESHOLD: f32 = 0.5;
const EOU_ARM_WINDOW_SAMPLES: usize = SAMPLE_RATE * 3 / 4;
const MAX_CACHED_PACKS: usize = 4;

struct LoadedPack {
    pack_file: String,
    models: tinyasr::Models,
}

/// Bounded LRU cache for loaded TinyASR language packs (LRU at index 0, MRU at back).
struct PackCache<V> {
    capacity: usize,
    entries: Vec<(String, Arc<V>)>,
}

impl<V> PackCache<V> {
    fn new(capacity: usize) -> Self {
        let capacity = capacity.max(1);
        Self {
            capacity,
            entries: Vec::with_capacity(capacity),
        }
    }

    fn get(&mut self, key: &str) -> Option<Arc<V>> {
        let idx = self.entries.iter().position(|(k, _)| k == key)?;
        let entry = self.entries.remove(idx);
        let val = Arc::clone(&entry.1);
        self.entries.push(entry);
        Some(val)
    }

    fn insert(&mut self, key: String, val: Arc<V>) -> Option<String> {
        if let Some(idx) = self.entries.iter().position(|(k, _)| k == &key) {
            self.entries.remove(idx);
            self.entries.push((key, val));
            return None;
        }
        let evicted = if self.entries.len() >= self.capacity {
            Some(self.entries.remove(0).0)
        } else {
            None
        };
        self.entries.push((key, val));
        evicted
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.entries.len()
    }

    #[cfg(test)]
    fn keys_lru_to_mru(&self) -> Vec<&str> {
        self.entries.iter().map(|(k, _)| k.as_str()).collect()
    }
}

struct ActiveState {
    cache: PackCache<LoadedPack>,
    pack: Arc<LoadedPack>,
    lang: String,
}

type ContextCacheKey = (String, String, Vec<String>);

pub struct PulkCmdEngine {
    active: Mutex<ActiveState>,
    lid: Option<Arc<tinyasr::lid::Model>>,
    vad: Arc<tinyasr::Vad>,
    para: Option<Arc<tinyasr::TinyPar>>,
    pool: Option<tinyasr::ThreadPool>,
    context_cache: Mutex<HashMap<ContextCacheKey, Option<Arc<tinyasr::ContextGraph>>>>,
    has_para: bool,
    use_metal: bool,
    metal_active: bool,
}

pub struct PulkCmdStream<'a> {
    transcription: tinyasr::Transcription<'a>,
    out: String,
    draft_paths: Option<(PathBuf, PathBuf)>,
    draft_prefix: String,
}

struct LidJob {
    epoch: u64,
    samples: Vec<f32>,
}

#[derive(Debug, Clone, PartialEq)]
struct LidResult {
    epoch: u64,
    detected: Option<(String, f32)>,
}

struct AsyncLidWorker {
    tx: Option<mpsc::Sender<LidJob>>,
    rx: mpsc::Receiver<LidResult>,
    handle: Option<JoinHandle<()>>,
}

impl AsyncLidWorker {
    fn spawn<F>(detector: F) -> Self
    where
        F: Fn(&[f32]) -> Option<(String, f32)> + Send + 'static,
    {
        let (job_tx, job_rx) = mpsc::channel::<LidJob>();
        let (res_tx, res_rx) = mpsc::channel::<LidResult>();
        let handle = thread::spawn(move || {
            while let Ok(mut job) = job_rx.recv() {
                while let Ok(newer) = job_rx.try_recv() {
                    job = newer;
                }
                let detected = detector(&job.samples);
                if res_tx
                    .send(LidResult {
                        epoch: job.epoch,
                        detected,
                    })
                    .is_err()
                {
                    break;
                }
            }
        });
        Self {
            tx: Some(job_tx),
            rx: res_rx,
            handle: Some(handle),
        }
    }

    fn submit(&self, job: LidJob) {
        if let Some(tx) = &self.tx {
            let _ = tx.send(job);
        }
    }

    fn try_recv(&self) -> Option<LidResult> {
        self.rx.try_recv().ok()
    }

    fn recv_for_epoch(&self, target_epoch: u64) -> Option<LidResult> {
        while let Ok(res) = self.rx.recv() {
            if res.epoch == target_epoch {
                return Some(res);
            }
        }
        None
    }
}

impl Drop for AsyncLidWorker {
    fn drop(&mut self) {
        self.tx.take();
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LidState {
    Disabled,
    Collecting { attempts: u8 },
    Probing { epoch: u64, attempts: u8 },
    Settled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EouState {
    Idle,
    Armed {
        remaining_samples: usize,
    },
    PendingConfirmation {
        boundary_sample: usize,
        out_len: usize,
    },
}

#[derive(Debug, Clone, PartialEq)]
enum LidAction {
    None,
    SwitchLanguage { target_lang: String, prob: f32 },
}

/// Pure state machine coordinating async LID probes and `Event::Eou` segment boundaries.
///
/// Tracks `stream_samples` and `buf_start_sample` so that delayed EOU boundaries (from
/// `Transcription`'s 1.0s VAD `tail_pad` or `tinypar`'s multi-piece lookahead) drain ONLY
/// up to the exact piece end sample without dropping any audio from the following sentence.
struct LidSwitchController {
    lid_state: LidState,
    eou_state: EouState,
    epoch: u64,
    stream_samples: usize,
    buf_start_sample: usize,
    seg_audio: Vec<f32>,
    last_probed_len: usize,
    confirmed_out_len: usize,
}

impl LidSwitchController {
    fn new(lid_enabled: bool) -> Self {
        Self {
            lid_state: if lid_enabled {
                LidState::Collecting { attempts: 0 }
            } else {
                LidState::Disabled
            },
            eou_state: EouState::Idle,
            epoch: 0,
            stream_samples: 0,
            buf_start_sample: 0,
            seg_audio: if lid_enabled {
                Vec::with_capacity(SAMPLE_RATE * 3)
            } else {
                Vec::new()
            },
            last_probed_len: 0,
            confirmed_out_len: 0,
        }
    }

    fn dispatch_probe_prefix(&mut self, attempts: u8, max_len: usize) -> LidJob {
        self.epoch += 1;
        let len = max_len.min(self.seg_audio.len()).min(LID_WINDOW_SAMPLES);
        let samples = self.seg_audio[..len].to_vec();
        self.last_probed_len = samples.len();
        self.lid_state = LidState::Probing {
            epoch: self.epoch,
            attempts: attempts.saturating_add(1),
        };
        LidJob {
            epoch: self.epoch,
            samples,
        }
    }

    fn dispatch_probe(&mut self, attempts: u8) -> LidJob {
        self.dispatch_probe_prefix(attempts, self.seg_audio.len())
    }

    fn settle(&mut self) {
        self.lid_state = LidState::Settled;
        if self.seg_audio.len() > MAX_SEGMENT_SAMPLES {
            let drop_n = self.seg_audio.len() - MAX_SEGMENT_SAMPLES;
            self.seg_audio.drain(..drop_n);
            self.buf_start_sample += drop_n;
        }
    }

    fn advance_segment_boundary(
        &mut self,
        boundary_sample: usize,
        out_len: usize,
    ) -> Option<LidJob> {
        self.confirmed_out_len = out_len;
        let drain = boundary_sample
            .saturating_sub(self.buf_start_sample)
            .min(self.seg_audio.len());
        self.seg_audio.drain(..drain);
        if self.seg_audio.is_empty() {
            self.buf_start_sample = self.stream_samples;
        } else {
            self.buf_start_sample += drain;
        }
        self.eou_state = EouState::Idle;
        self.epoch += 1;
        self.lid_state = LidState::Collecting { attempts: 0 };
        self.last_probed_len = 0;
        if self.seg_audio.len() >= LID_EARLY_SAMPLES {
            Some(self.dispatch_probe(0))
        } else {
            None
        }
    }

    fn on_audio_chunk(&mut self, chunk: &[f32]) -> Option<LidJob> {
        if self.lid_state == LidState::Disabled {
            return None;
        }
        self.stream_samples += chunk.len();
        if let EouState::Armed { remaining_samples } = &mut self.eou_state {
            *remaining_samples = remaining_samples.saturating_sub(chunk.len());
            if *remaining_samples == 0 {
                self.eou_state = EouState::Idle;
            }
        }
        if self.lid_state == LidState::Settled {
            self.seg_audio.extend_from_slice(chunk);
            if self.seg_audio.len() > MAX_SEGMENT_SAMPLES + SETTLED_TRIM_SLACK {
                let drop_n = self.seg_audio.len() - MAX_SEGMENT_SAMPLES;
                self.seg_audio.drain(..drop_n);
                self.buf_start_sample += drop_n;
            }
            return None;
        }
        if self.seg_audio.len() < MAX_SEGMENT_SAMPLES {
            let take = chunk.len().min(MAX_SEGMENT_SAMPLES - self.seg_audio.len());
            self.seg_audio.extend_from_slice(&chunk[..take]);
        }
        match self.lid_state {
            LidState::Collecting { attempts: 0 } if self.seg_audio.len() >= LID_EARLY_SAMPLES => {
                Some(self.dispatch_probe(0))
            }
            LidState::Collecting { attempts: 1 } if self.seg_audio.len() >= LID_RETRY_SAMPLES => {
                Some(self.dispatch_probe(1))
            }
            _ => None,
        }
    }

    fn on_event(
        &mut self,
        ev: &tinyasr::Event,
        current_out_len: usize,
        boundary_sample: Option<usize>,
    ) -> Option<LidJob> {
        if self.lid_state == LidState::Disabled {
            return None;
        }
        match ev {
            tinyasr::Event::Eou { p, .. } => {
                if *p > EOU_PROB_THRESHOLD {
                    if matches!(self.eou_state, EouState::Idle | EouState::Armed { .. }) {
                        self.eou_state = EouState::Armed {
                            remaining_samples: EOU_ARM_WINDOW_SAMPLES,
                        };
                    }
                } else if matches!(self.eou_state, EouState::Armed { .. }) {
                    self.eou_state = EouState::Idle;
                }
                None
            }
            tinyasr::Event::Commit(words) if !words.is_empty() => {
                if !matches!(self.eou_state, EouState::Armed { .. }) {
                    return None;
                }
                let boundary = boundary_sample.unwrap_or(self.stream_samples);
                match self.lid_state {
                    LidState::Settled => self.advance_segment_boundary(boundary, current_out_len),
                    LidState::Collecting { attempts } => {
                        let seg_len = boundary
                            .saturating_sub(self.buf_start_sample)
                            .min(self.seg_audio.len());
                        if seg_len >= LID_MIN_SAMPLES {
                            self.eou_state = EouState::PendingConfirmation {
                                boundary_sample: boundary,
                                out_len: current_out_len,
                            };
                            Some(self.dispatch_probe_prefix(attempts, seg_len))
                        } else {
                            self.eou_state = EouState::Idle;
                            None
                        }
                    }
                    LidState::Probing { .. } => {
                        self.eou_state = EouState::PendingConfirmation {
                            boundary_sample: boundary,
                            out_len: current_out_len,
                        };
                        None
                    }
                    LidState::Disabled => None,
                }
            }
            tinyasr::Event::Commit(_)
            | tinyasr::Event::Replace(_)
            | tinyasr::Event::Partial { .. } => None,
        }
    }

    fn on_lid_result(&mut self, result: LidResult, current_lang: &str) -> (LidAction, Option<LidJob>) {
        let LidState::Probing { epoch, attempts } = self.lid_state else {
            return (LidAction::None, None);
        };
        if result.epoch != epoch {
            return (LidAction::None, None);
        }
        if let Some((det_lang, prob)) = result.detected
            && prob >= LID_CONFIDENCE_THRESHOLD
        {
            if !det_lang.eq_ignore_ascii_case(current_lang) {
                return (
                    LidAction::SwitchLanguage {
                        target_lang: det_lang,
                        prob,
                    },
                    None,
                );
            }
            let next_job = if let EouState::PendingConfirmation {
                boundary_sample,
                out_len,
            } = self.eou_state
            {
                self.advance_segment_boundary(boundary_sample, out_len)
            } else {
                self.settle();
                None
            };
            return (LidAction::None, next_job);
        }

        // Inconclusive detection: if EOU already ended this segment, advance the boundary
        // immediately so the next segment gets fresh LID rather than mixing two sentences.
        let next_job = if let EouState::PendingConfirmation {
            boundary_sample,
            out_len,
        } = self.eou_state
        {
            self.advance_segment_boundary(boundary_sample, out_len)
        } else if attempts >= 2 {
            self.settle();
            None
        } else {
            self.lid_state = LidState::Collecting { attempts };
            None
        };
        (LidAction::None, next_job)
    }

    fn commit_switch(&mut self) -> (usize, Vec<f32>) {
        let confirmed_out_len = self.confirmed_out_len;
        let replay = std::mem::take(&mut self.seg_audio);
        // Keep the replay tail aligned with the new stream's sample counter so any EOU
        // inside or right after replay drains to the exact sample boundary.
        self.stream_samples = replay.len();
        self.buf_start_sample = 0;
        self.seg_audio = replay.clone();
        self.confirmed_out_len = 0;
        self.eou_state = EouState::Idle;
        self.lid_state = LidState::Settled;
        self.last_probed_len = 0;
        (confirmed_out_len, replay)
    }

    fn abort_switch(&mut self) -> Option<LidJob> {
        if let EouState::PendingConfirmation {
            boundary_sample,
            out_len,
        } = self.eou_state
        {
            self.advance_segment_boundary(boundary_sample, out_len)
        } else {
            self.settle();
            None
        }
    }

    fn finalize_probe(&mut self, worker: &AsyncLidWorker) -> Option<u64> {
        match self.lid_state {
            LidState::Probing { epoch, .. } => Some(epoch),
            LidState::Collecting { attempts }
                if self.seg_audio.len() >= LID_MIN_SAMPLES
                    && self.seg_audio.len().min(LID_WINDOW_SAMPLES) > self.last_probed_len =>
            {
                let job = self.dispatch_probe(attempts);
                let epoch = job.epoch;
                worker.submit(job);
                Some(epoch)
            }
            LidState::Disabled | LidState::Settled | LidState::Collecting { .. } => None,
        }
    }
}

#[cfg(target_os = "macos")]
fn pcore_physical_cpus() -> Option<usize> {
    unsafe extern "C" {
        fn sysctlbyname(
            name: *const std::ffi::c_char,
            oldp: *mut std::ffi::c_void,
            oldlenp: *mut usize,
            newp: *const std::ffi::c_void,
            newlen: usize,
        ) -> std::ffi::c_int;
    }
    let mut count: i32 = 0;
    let mut size = std::mem::size_of::<i32>();
    let rc = unsafe {
        sysctlbyname(
            c"hw.perflevel0.physicalcpu".as_ptr(),
            (&raw mut count).cast::<std::ffi::c_void>(),
            &mut size,
            std::ptr::null(),
            0,
        )
    };
    if rc == 0 && count > 0 {
        Some(count as usize)
    } else {
        None
    }
}

fn worker_threads() -> usize {
    #[cfg(target_os = "macos")]
    if let Some(pcores) = pcore_physical_cpus() {
        return pcores.clamp(1, 8);
    }
    std::thread::available_parallelism()
        .map(|n| n.get().min(8))
        .unwrap_or(4)
}

fn initial_lang_for_pack(pack_file: &str) -> String {
    models::LANG_PACKS
        .iter()
        .find(|p| p.filename == pack_file)
        .and_then(|p| p.langs.first().copied())
        .unwrap_or("en")
        .to_owned()
}

fn supported_lid_langs() -> &'static [&'static str] {
    static SUPPORTED_LANGS: OnceLock<Vec<&'static str>> = OnceLock::new();
    SUPPORTED_LANGS.get_or_init(models::all_supported_langs)
}

fn load_pack_with_shared(
    model_path: &Path,
    vad: Arc<tinyasr::Vad>,
    para: Option<Arc<tinyasr::TinyPar>>,
    pool: Option<tinyasr::ThreadPool>,
    use_metal: bool,
) -> Result<(LoadedPack, bool), String> {
    let mut models = tinyasr::Models::load_file_with_shared(model_path, vad, para, pool)
        .map_err(|e| format!("load tinyasr models: {e}"))?;
    let mut metal_active = false;
    if use_metal && let Ok(gpu_enc) = crate::metal_encoder::build_metal_encoder(&models) {
        models.set_full_encoder(Some(gpu_enc));
        models.drop_cpu_encoder();
        metal_active = true;
    }
    let pack_file = model_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(models::DEFAULT_MODEL_FILE)
        .to_owned();
    Ok((LoadedPack { pack_file, models }, metal_active))
}

impl PulkCmdEngine {
    pub fn load(
        model_path: &Path,
        vad_path: &Path,
        para_path: &Path,
        lid_path: &Path,
        use_metal: bool,
    ) -> Result<Self, String> {
        Self::load_inner(model_path, vad_path, para_path, Some(lid_path), use_metal)
    }

    pub fn load_for_transcribe(
        model_path: &Path,
        vad_path: &Path,
        para_path: &Path,
        use_metal: bool,
    ) -> Result<Self, String> {
        Self::load_inner(model_path, vad_path, para_path, None, use_metal)
    }

    fn load_inner(
        model_path: &Path,
        vad_path: &Path,
        para_path: &Path,
        lid_path: Option<&Path>,
        use_metal: bool,
    ) -> Result<Self, String> {
        let vad_bytes = fs::read(vad_path).map_err(|e| format!("read vad: {e}"))?;
        let vad = Arc::new(
            tinyasr::Vad::from_onnx(&vad_bytes).map_err(|e| format!("parse vad: {e}"))?,
        );
        let para = if para_path.exists() {
            let para_bytes = fs::read(para_path).map_err(|e| format!("read tinypar: {e}"))?;
            if para_bytes.is_empty() {
                None
            } else {
                Some(Arc::new(
                    tinyasr::TinyPar::from_bytes(&para_bytes)
                        .map_err(|e| format!("load tinypar: {e}"))?,
                ))
            }
        } else {
            None
        };
        let has_para = para.is_some();
        let pool = tinyasr::ThreadPool::new(worker_threads());
        let load_lid_path = lid_path.filter(|lp| lp.exists());

        let (pack_res, lid_res) = thread::scope(|s| {
            let lid_handle = load_lid_path.map(|lp| {
                let vad = Arc::clone(&vad);
                let pool = pool.clone();
                s.spawn(move || -> Result<Arc<tinyasr::lid::Model>, String> {
                    let lid_bytes = fs::read(lp).map_err(|e| format!("read tinylid: {e}"))?;
                    let mut m = tinyasr::lid::Model::from_bytes(&lid_bytes)
                        .map_err(|e| format!("load tinylid: {e}"))?;
                    m.set_shared_vad(Some(vad));
                    m.set_shared_pool(pool);
                    Ok(Arc::new(m))
                })
            });
            let pack_res = load_pack_with_shared(
                model_path,
                Arc::clone(&vad),
                para.clone(),
                pool.clone(),
                use_metal,
            );
            let lid_res = lid_handle
                .map(|h| h.join().unwrap_or_else(|_| Err("tinylid loader panicked".into())))
                .transpose();
            (pack_res, lid_res)
        });
        let (pack, metal_active) = pack_res?;
        let lid = lid_res?;
        let initial_lang = initial_lang_for_pack(&pack.pack_file);
        let pack = Arc::new(pack);
        let mut cache = PackCache::new(MAX_CACHED_PACKS);
        cache.insert(pack.pack_file.clone(), Arc::clone(&pack));
        Ok(Self {
            active: Mutex::new(ActiveState {
                cache,
                pack,
                lang: initial_lang,
            }),
            lid,
            vad,
            para,
            pool,
            context_cache: Mutex::new(HashMap::new()),
            has_para,
            use_metal,
            metal_active,
        })
    }

    pub fn has_para(&self) -> bool {
        self.has_para
    }

    pub fn has_lid(&self) -> bool {
        self.lid.is_some()
    }

    pub fn has_metal(&self) -> bool {
        self.metal_active
    }

    /// Eagerly spawns the shared P-core worker pool, pre-allocates the shared Metal `ScratchArena`,
    /// pre-builds the hotwords `ContextGraph`, and runs a real non-silent synthetic utterance
    /// through both full-context GPU+CPU ASR search and `tinylid` so the first user hotkey turn
    /// hits zero cold-start lazy initialization.
    pub fn warmup(&self) {
        if let Some(ref pool) = self.pool {
            pool.warm();
        }
        if self.metal_active
            && let Some(rt) = crate::metal_encoder::MetalRuntime::shared()
        {
            let _ = rt.warm_scratch();
        }

        let (pack, lang) = {
            let st = self.active.lock().unwrap_or_else(|e| e.into_inner());
            (Arc::clone(&st.pack), st.lang.clone())
        };
        let cfg = CmdConfig::load_cached();
        let hotwords = cfg.hotwords();
        let ctx = self.resolve_context(&pack, &lang, &hotwords).ok().flatten();

        // 2.1 s speech-like multi-harmonic burst (RMS ~ 0.11 >> 0.008) + 0.35 s trailing silence:
        // `tc ~ 105 > 96` on `ds=1` stacks and `dt ~ 53 <= 96` on `ds>=2` stacks, exercising BOTH
        // wide `mm_q4`/`mm_h16` and narrow `mm_q4_s`/`mm_h16_s` Metal PSOs, fused `joiner.enc`,
        // `Fbank::shared()`, Silero VAD, `eou_head`, CPU `search_proj`, `tinypar`, and `tinylid`.
        let burst_len = SAMPLE_RATE * 21 / 10;
        let total_len = burst_len + SAMPLE_RATE * 7 / 20;
        let warm_pcm: Vec<f32> = (0..total_len)
            .map(|i| {
                if i >= burst_len {
                    return 0.0;
                }
                let s = i as f32 / SAMPLE_RATE as f32;
                let env = (std::f32::consts::PI * s / 2.1).sin();
                env * (0.12 * (2.0 * std::f32::consts::PI * 190.0 * s).sin()
                    + 0.08 * (2.0 * std::f32::consts::PI * 480.0 * s).sin()
                    + 0.05 * (2.0 * std::f32::consts::PI * 1050.0 * s).sin())
            })
            .collect();

        thread::scope(|s| {
            let lid_h = self.lid.as_ref().map(|lid| {
                let lid = Arc::clone(lid);
                let pcm = &warm_pcm;
                s.spawn(move || {
                    let _ = lid.detect(pcm, supported_lid_langs());
                })
            });
            if let Ok(mut stream) =
                PulkCmdStream::new_with_context(&pack.models, &lang, ctx, true, None, "")
            {
                stream.push(&warm_pcm);
                let _ = stream.finish();
            }
            if let Some(h) = lid_h {
                let _ = h.join();
            }
        });
    }

    fn resolve_context(
        &self,
        pack: &LoadedPack,
        lang: &str,
        hotwords: &[&str],
    ) -> Result<Option<Arc<tinyasr::ContextGraph>>, String> {
        if hotwords.is_empty() {
            return Ok(None);
        }
        let key: ContextCacheKey = (
            pack.pack_file.clone(),
            lang.to_owned(),
            hotwords.iter().map(|&s| s.to_owned()).collect(),
        );
        {
            let cache = self.context_cache.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(found) = cache.get(&key) {
                return Ok(found.clone());
            }
        }
        let built = pack
            .models
            .build_context_phrases(lang, hotwords, tinyasr::DEFAULT_CONTEXT_SCORE)?;
        let mut cache = self.context_cache.lock().unwrap_or_else(|e| e.into_inner());
        if cache.len() >= 32 {
            cache.clear();
        }
        cache.insert(key, built.clone());
        Ok(built)
    }

    fn resolve_pack_for_lang(&self, lang: &str) -> Result<Arc<LoadedPack>, String> {
        let asset = models::pack_for_lang(lang)
            .ok_or_else(|| format!("no TinyASR language pack for '{lang}'"))?;

        {
            let mut st = self.active.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(cached) = st.cache.get(asset.filename) {
                return Ok(cached);
            }
        }

        let (asset, path) = models::ensure_lang_pack(lang)?;
        let (loaded, _) = load_pack_with_shared(
            &path,
            Arc::clone(&self.vad),
            self.para.clone(),
            self.pool.clone(),
            self.use_metal,
        )?;
        let pack = Arc::new(loaded);

        let mut st = self.active.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = st.cache.get(asset.filename) {
            return Ok(existing);
        }
        st.cache
            .insert(asset.filename.to_owned(), Arc::clone(&pack));
        Ok(pack)
    }

    fn set_active_lang(&self, lang: &str, pack: Arc<LoadedPack>) {
        let mut st = self.active.lock().unwrap_or_else(|e| e.into_inner());
        st.cache.insert(pack.pack_file.clone(), Arc::clone(&pack));
        st.pack = pack;
        st.lang = lang.to_owned();
    }

    fn apply_lid_result(
        &self,
        controller: &mut LidSwitchController,
        worker: &AsyncLidWorker,
        res: LidResult,
        current_lang: &str,
    ) -> Option<(Arc<LoadedPack>, String)> {
        let (action, next_job) = controller.on_lid_result(res, current_lang);
        if let Some(job) = next_job {
            worker.submit(job);
        }
        match action {
            LidAction::None => None,
            LidAction::SwitchLanguage { target_lang, prob } => {
                eprintln!(
                    "[pulk/cmd] detected language '{target_lang}' (p={prob:.2}), switching..."
                );
                match self.resolve_pack_for_lang(&target_lang) {
                    Ok(next_pack) => Some((next_pack, target_lang)),
                    Err(err) => {
                        eprintln!(
                            "[pulk/cmd] failed to load language pack for '{target_lang}': {err}, continuing in '{current_lang}'"
                        );
                        if let Some(job) = controller.abort_switch() {
                            worker.submit(job);
                        }
                        None
                    }
                }
            }
        }
    }

    pub fn transcribe_samples(&self, samples: &[f32], hotwords: &[&str]) -> Result<String, String> {
        if samples.is_empty() {
            return Ok(String::new());
        }
        let (pack, lang) = {
            let st = self.active.lock().unwrap_or_else(|e| e.into_inner());
            (Arc::clone(&st.pack), st.lang.clone())
        };
        let ctx = self.resolve_context(&pack, &lang, hotwords)?;
        let mut stream =
            PulkCmdStream::new_with_context(&pack.models, &lang, ctx.clone(), true, None, "")?;
        stream.push(samples);
        let mut out = stream.finish();
        if samples.len() <= SHORT_FALLBACK_MAX_SAMPLES {
            apply_short_utterance_vad_bypass_if_empty(&mut out, samples, |padded| {
                pack.models
                    .transcribe_direct_with_context(padded, &lang, ctx.as_deref())
            });
        }
        Ok(out)
    }

    #[cfg(all(test, target_os = "macos"))]
    fn set_active_vad_thresholds(&self, vad_on: f32, vad_off: f32) {
        let mut st = self.active.lock().unwrap_or_else(|e| e.into_inner());
        st.cache = PackCache::new(MAX_CACHED_PACKS);
        let pack = Arc::get_mut(&mut st.pack).expect("unique active pack in test");
        pack.models.set_vad_thresholds(vad_on, vad_off);
        let key = pack.pack_file.clone();
        let cloned = Arc::clone(&st.pack);
        st.cache.insert(key, cloned);
    }

    pub fn transcribe_stream_session(
        &self,
        hotwords: &[&str],
        rx: mpsc::Receiver<Vec<f32>>,
        tx_pool: mpsc::Sender<Vec<f32>>,
        draft_path: Option<&Path>,
    ) -> Result<(String, String), String> {
        let (mut current_pack, mut current_lang) = {
            let st = self.active.lock().unwrap_or_else(|e| e.into_inner());
            (Arc::clone(&st.pack), st.lang.clone())
        };

        let worker = self.lid.as_ref().map(|lid| {
            let lid = Arc::clone(lid);
            AsyncLidWorker::spawn(move |samples| lid.detect(samples, supported_lid_langs()))
        });

        let mut controller = LidSwitchController::new(worker.is_some());
        let mut committed_prefix = String::new();
        let mut replay_audio: Vec<f32> = Vec::new();
        let mut short_audio: Vec<f32> = Vec::new();
        let mut rx_open = true;

        loop {
            let ctx = self.resolve_context(&current_pack, &current_lang, hotwords)?;
            let mut stream = PulkCmdStream::new_with_context(
                &current_pack.models,
                &current_lang,
                ctx.clone(),
                true,
                draft_path,
                &committed_prefix,
            )?;
            if !replay_audio.is_empty() {
                stream.push_with(&replay_audio, |ev, out_len, boundary_sample| {
                    if let Some(job) = controller.on_event(ev, out_len, boundary_sample)
                        && let Some(ref w) = worker
                    {
                        w.submit(job);
                    }
                });
                replay_audio.clear();
            }

            let mut pending_switch: Option<(Arc<LoadedPack>, String)> = None;

            if rx_open {
                while let Ok(mut chunk) = rx.recv() {
                    collect_short_fallback_chunk(&mut short_audio, &committed_prefix, &chunk);
                    if let Some(job) = controller.on_audio_chunk(&chunk)
                        && let Some(ref w) = worker
                    {
                        w.submit(job);
                    }

                    stream.push_with(&chunk, |ev, out_len, boundary_sample| {
                        if let Some(job) = controller.on_event(ev, out_len, boundary_sample)
                            && let Some(ref w) = worker
                        {
                            w.submit(job);
                        }
                    });

                    chunk.clear();
                    let _ = tx_pool.send(chunk);

                    if let Some(ref w) = worker {
                        while let Some(res) = w.try_recv() {
                            if let Some(switched) =
                                self.apply_lid_result(&mut controller, w, res, &current_lang)
                            {
                                pending_switch = Some(switched);
                                break;
                            }
                        }
                    }

                    if pending_switch.is_some() {
                        break;
                    }
                }
                if pending_switch.is_none() {
                    rx_open = false;
                }
            }

            if pending_switch.is_none()
                && !rx_open
                && let Some(ref w) = worker
            {
                while let Some(res) = w.try_recv() {
                    if let Some(switched) =
                        self.apply_lid_result(&mut controller, w, res, &current_lang)
                    {
                        pending_switch = Some(switched);
                        break;
                    }
                }
            }

            if let Some((next_pack, next_lang)) = pending_switch {
                let (confirmed_len, replay) = controller.commit_switch();
                let confirmed_end = confirmed_len.min(stream.out.len());
                if stream.out.is_char_boundary(confirmed_end) {
                    append_segment(&mut committed_prefix, &stream.out[..confirmed_end]);
                }
                drop(stream);
                self.set_active_lang(&next_lang, Arc::clone(&next_pack));
                current_pack = next_pack;
                current_lang = next_lang;
                replay_audio = replay;
                continue;
            }

            // Overlap `finalize_probe` (`tinylid` on `AsyncLidWorker`) concurrently with `stream.finish()`!
            // Re-decode ONLY if `finalize_probe` actually detects a language mismatch.
            let final_probe_epoch = if !rx_open {
                worker.as_ref().and_then(|w| controller.finalize_probe(w))
            } else {
                None
            };
            let pre_switch_confirmed = if final_probe_epoch.is_some() {
                let confirmed_end = controller.confirmed_out_len.min(stream.out.len());
                if stream.out.is_char_boundary(confirmed_end) {
                    stream.out[..confirmed_end].to_owned()
                } else {
                    String::new()
                }
            } else {
                String::new()
            };

            let tail = stream.finish();

            if let (Some(w), Some(first_epoch)) = (&worker, final_probe_epoch) {
                let mut next_ep = Some(first_epoch);
                while pending_switch.is_none()
                    && let Some(target_epoch) = next_ep
                {
                    let Some(res) = w.recv_for_epoch(target_epoch) else {
                        break;
                    };
                    pending_switch =
                        self.apply_lid_result(&mut controller, w, res, &current_lang);
                    next_ep = if pending_switch.is_none() {
                        controller.finalize_probe(w)
                    } else {
                        None
                    };
                }
                if let Some((next_pack, next_lang)) = pending_switch {
                    let (_, replay) = controller.commit_switch();
                    append_segment(&mut committed_prefix, &pre_switch_confirmed);
                    self.set_active_lang(&next_lang, Arc::clone(&next_pack));
                    current_pack = next_pack;
                    current_lang = next_lang;
                    replay_audio = replay;
                    continue;
                }
            }

            append_segment(&mut committed_prefix, &tail);
            apply_short_utterance_vad_bypass_if_empty(&mut committed_prefix, &short_audio, |padded| {
                current_pack
                    .models
                    .transcribe_direct_with_context(padded, &current_lang, ctx.as_deref())
            });
            return Ok((committed_prefix, current_lang));
        }
    }
}

impl<'a> PulkCmdStream<'a> {
    #[cfg(all(test, target_os = "macos"))]
    fn new(
        models: &'a tinyasr::Models,
        lang: &str,
        hotwords: &[&str],
        draft_path: Option<&Path>,
        draft_prefix: &str,
    ) -> Result<Self, String> {
        let ctx = models.build_context_phrases(lang, hotwords, tinyasr::DEFAULT_CONTEXT_SCORE)?;
        Self::new_with_context(models, lang, ctx, true, draft_path, draft_prefix)
    }

    fn new_with_context(
        models: &'a tinyasr::Models,
        lang: &str,
        ctx: Option<Arc<tinyasr::ContextGraph>>,
        explicit_eof_eou: bool,
        draft_path: Option<&Path>,
        draft_prefix: &str,
    ) -> Result<Self, String> {
        let mut transcription =
            tinyasr::Transcription::new(models, lang, tinyasr::DEFAULT_BEAM)
                .map_err(|e| format!("tinyasr transcription ({lang}): {e:?}"))?;
        transcription.set_explicit_eof_eou(explicit_eof_eou);
        if ctx.is_some() {
            transcription.set_shared_context(ctx);
        }
        let draft_paths = draft_path.map(|p| {
            if let Some(parent) = p.parent() {
                let _ = fs::create_dir_all(parent);
            }
            (p.to_path_buf(), p.with_extension("txt.tmp"))
        });
        Ok(Self {
            transcription,
            out: String::new(),
            draft_paths,
            draft_prefix: draft_prefix.to_owned(),
        })
    }

    pub fn push(&mut self, samples: &[f32]) {
        self.push_with(samples, |_, _, _| {});
    }

    fn push_with<F>(&mut self, samples: &[f32], mut on_event: F)
    where
        F: FnMut(&tinyasr::Event, usize, Option<usize>),
    {
        if samples.is_empty() {
            return;
        }
        self.transcription.push(samples);
        while let Some((words, eou, next_sample)) = self.transcription.next_with_eou() {
            if let Some((at, p)) = eou {
                let eou_ev = tinyasr::Event::Eou { at, p };
                on_event(&eou_ev, self.out.len(), Some(next_sample));
            }
            let commit_ev = tinyasr::Event::Commit(words);
            self.handle_event(&commit_ev, true);
            on_event(&commit_ev, self.out.len(), Some(next_sample));
        }
    }

    pub fn finish(mut self) -> String {
        self.transcription.finish();
        while let Some((words, _, _)) = self.transcription.next_with_eou() {
            let commit_ev = tinyasr::Event::Commit(words);
            self.handle_event(&commit_ev, false);
        }
        let trimmed = self.out.trim();
        if trimmed.len() == self.out.len() {
            self.out
        } else {
            trimmed.to_owned()
        }
    }

    fn handle_event(&mut self, ev: &tinyasr::Event, persist_draft: bool) {
        let changed = match ev {
            tinyasr::Event::Commit(words) => {
                let prev = self.out.len();
                append_words(&mut self.out, words);
                self.out.len() != prev
            }
            tinyasr::Event::Replace(words) => {
                self.out.clear();
                append_words(&mut self.out, words);
                true
            }
            tinyasr::Event::Partial { .. } | tinyasr::Event::Eou { .. } => false,
        };
        if persist_draft
            && changed
            && let Some((ref path, ref tmp)) = self.draft_paths
        {
            let mut combined =
                String::with_capacity(self.draft_prefix.len() + self.out.len() + 1);
            append_segment(&mut combined, &self.draft_prefix);
            append_segment(&mut combined, &self.out);
            if !combined.is_empty() && fs::write(tmp, combined.as_bytes()).is_ok() {
                let _ = fs::rename(tmp, path);
            }
        }
    }
}

fn append_segment(out: &mut String, segment: &str) {
    let trimmed = segment.trim();
    if trimmed.is_empty() {
        return;
    }
    if !out.is_empty() {
        out.push(' ');
    }
    out.push_str(trimmed);
}

fn append_words(out: &mut String, words: &[tinyasr::Word]) {
    for w in words {
        if !out.is_empty() && !w.join && !w.text.starts_with(['.', ',', '!', '?', ';', ':']) {
            out.push(' ');
        }
        out.push_str(&w.text);
    }
}

const SHORT_FALLBACK_MAX_SAMPLES: usize = 16_000 * 4;
const SHORT_FALLBACK_MIN_SAMPLES: usize = 1_600; // 0.1 s
const SHORT_FALLBACK_MIN_PEAK_RMS: f32 = 0.008;
const SHORT_FALLBACK_LEAD_PAD: usize = 3_200; // 200 ms
const SHORT_FALLBACK_TRAIL_PAD: usize = 3_840; // 240 ms

fn should_run_vad_bypass_fallback(samples: &[f32]) -> bool {
    if samples.len() < SHORT_FALLBACK_MIN_SAMPLES {
        return false;
    }
    samples.chunks(512).any(|chunk| {
        let sum_sq: f32 = chunk.iter().map(|&s| s * s).sum();
        (sum_sq / chunk.len() as f32).sqrt() >= SHORT_FALLBACK_MIN_PEAK_RMS
    })
}

fn pad_short_utterance_for_direct_decode(samples: &[f32]) -> Vec<f32> {
    let mut padded = Vec::with_capacity(
        SHORT_FALLBACK_LEAD_PAD + samples.len() + SHORT_FALLBACK_TRAIL_PAD,
    );
    padded.resize(SHORT_FALLBACK_LEAD_PAD, 0.0);
    padded.extend_from_slice(samples);
    padded.resize(padded.len() + SHORT_FALLBACK_TRAIL_PAD, 0.0);
    padded
}

fn collect_short_fallback_chunk(
    short_audio: &mut Vec<f32>,
    committed_prefix: &str,
    chunk: &[f32],
) {
    if committed_prefix.is_empty() && short_audio.len() < SHORT_FALLBACK_MAX_SAMPLES {
        let take = chunk.len().min(SHORT_FALLBACK_MAX_SAMPLES - short_audio.len());
        short_audio.extend_from_slice(&chunk[..take]);
    }
}

fn apply_short_utterance_vad_bypass_if_empty<F>(
    out: &mut String,
    short_audio: &[f32],
    decode: F,
) -> bool
where
    F: FnOnce(&[f32]) -> Result<Vec<tinyasr::Word>, String>,
{
    if !out.is_empty() || !should_run_vad_bypass_fallback(short_audio) {
        return false;
    }
    let padded = pad_short_utterance_for_direct_decode(short_audio);
    let Ok(words) = decode(&padded) else {
        return false;
    };
    append_words(out, &words);
    let trimmed = out.trim();
    if trimmed.len() != out.len() {
        *out = trimmed.to_owned();
    }
    !out.is_empty()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn word(text: &str) -> tinyasr::Word {
        tinyasr::Word {
            text: text.to_owned(),
            start: 0.0,
            end: 0.1,
            join: false,
        }
    }

    #[test]
    fn appends_words_with_punctuation_and_join_rules() {
        let mut out = String::new();
        let words = vec![
            tinyasr::Word {
                text: "Hello".to_owned(),
                start: 0.0,
                end: 0.3,
                join: false,
            },
            tinyasr::Word {
                text: "world".to_owned(),
                start: 0.3,
                end: 0.6,
                join: false,
            },
            tinyasr::Word {
                text: "!".to_owned(),
                start: 0.6,
                end: 0.7,
                join: true,
            },
        ];
        append_words(&mut out, &words);
        assert_eq!(out, "Hello world!");
    }

    #[test]
    fn appends_multiple_commits_and_auto_joins_punctuation() {
        let mut out = String::new();
        let w = |text: &str, join: bool| tinyasr::Word {
            text: text.to_owned(),
            start: 0.0,
            end: 0.1,
            join,
        };
        append_words(&mut out, &[]);
        assert_eq!(out, "");
        append_words(&mut out, &[w("Yes", false), w(",", false)]);
        append_words(&mut out, &[w("it", false), w("works", false), w("?", false)]);
        assert_eq!(out, "Yes, it works?");
    }

    #[test]
    fn append_segment_trims_and_joins_cleanly() {
        let mut out = String::new();
        append_segment(&mut out, "   ");
        assert_eq!(out, "");
        append_segment(&mut out, "  Hello world. ");
        assert_eq!(out, "Hello world.");
        append_segment(&mut out, "");
        assert_eq!(out, "Hello world.");
        append_segment(&mut out, "  Bonjour!  ");
        assert_eq!(out, "Hello world. Bonjour!");
    }

    #[test]
    fn pack_cache_evicts_lru_and_promotes_on_get_and_reinsert() {
        let mut cache = PackCache::new(3);
        assert_eq!(cache.insert("a.tzf".into(), Arc::new(1)), None);
        assert_eq!(cache.insert("b.tzf".into(), Arc::new(2)), None);
        assert_eq!(cache.insert("c.tzf".into(), Arc::new(3)), None);
        assert_eq!(cache.keys_lru_to_mru(), vec!["a.tzf", "b.tzf", "c.tzf"]);

        // Accessing "a.tzf" promotes it to MRU, making "b.tzf" LRU.
        assert_eq!(*cache.get("a.tzf").unwrap(), 1);
        assert_eq!(cache.keys_lru_to_mru(), vec!["b.tzf", "c.tzf", "a.tzf"]);

        // Inserting "d.tzf" evicts "b.tzf".
        assert_eq!(
            cache.insert("d.tzf".into(), Arc::new(4)),
            Some("b.tzf".to_owned())
        );
        assert_eq!(cache.len(), 3);
        assert!(cache.get("b.tzf").is_none());
        assert_eq!(cache.keys_lru_to_mru(), vec!["c.tzf", "a.tzf", "d.tzf"]);

        // Re-inserting an existing key updates its value and promotes it without eviction.
        assert_eq!(cache.insert("c.tzf".into(), Arc::new(30)), None);
        assert_eq!(cache.keys_lru_to_mru(), vec!["a.tzf", "d.tzf", "c.tzf"]);
        assert_eq!(*cache.get("c.tzf").unwrap(), 30);

        // Zero capacity is clamped to 1.
        let mut min_cache = PackCache::new(0);
        assert_eq!(min_cache.insert("x.tzf".into(), Arc::new(10)), None);
        assert_eq!(
            min_cache.insert("y.tzf".into(), Arc::new(20)),
            Some("x.tzf".to_owned())
        );
        assert_eq!(min_cache.len(), 1);
    }

    #[test]
    fn async_lid_worker_runs_off_thread_and_coalesces_stale_jobs() {
        let (started_tx, started_rx) = mpsc::channel::<()>();
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let release_rx = Mutex::new(release_rx);
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let calls_worker = Arc::clone(&calls);

        let worker = AsyncLidWorker::spawn(move |samples| {
            let n = calls_worker.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if n == 0 {
                let _ = started_tx.send(());
                let _ = release_rx.lock().unwrap().recv();
            }
            let v = samples.first().copied().unwrap_or(0.0);
            if v > 0.5 {
                Some(("fr".to_owned(), 0.95))
            } else {
                Some(("en".to_owned(), 0.92))
            }
        });

        // Submit job 1 and wait until worker is actively running it.
        worker.submit(LidJob {
            epoch: 1,
            samples: vec![0.1; 100],
        });
        started_rx.recv().unwrap();

        // Queue stale job 2 and newer job 3 while worker is blocked on job 1.
        worker.submit(LidJob {
            epoch: 2,
            samples: vec![0.2; 100],
        });
        worker.submit(LidJob {
            epoch: 3,
            samples: vec![0.8; 100],
        });
        release_tx.send(()).unwrap();

        // recv_for_epoch(3) skips job 1's result and returns job 3; job 2 was coalesced away.
        let r3 = worker.recv_for_epoch(3).unwrap();
        assert_eq!(r3.detected, Some(("fr".to_owned(), 0.95)));
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 2);
    }

    #[test]
    fn controller_early_probe_triggers_switch_and_replays_segment() {
        let mut ctrl = LidSwitchController::new(true);

        // 1.0s is below early trigger (1.25s).
        assert!(ctrl.on_audio_chunk(&vec![0.1; SAMPLE_RATE]).is_none());
        assert_eq!(ctrl.lid_state, LidState::Collecting { attempts: 0 });

        // Reaching 1.25s dispatches epoch 1 probe.
        let job = ctrl.on_audio_chunk(&vec![0.2; SAMPLE_RATE / 4]).unwrap();
        assert_eq!(job.epoch, 1);
        assert_eq!(job.samples.len(), LID_EARLY_SAMPLES);
        assert_eq!(
            ctrl.lid_state,
            LidState::Probing {
                epoch: 1,
                attempts: 1
            }
        );

        // Extra audio arrives while probe is running.
        assert!(ctrl.on_audio_chunk(&vec![0.3; 1024]).is_none());

        // Stale epoch is ignored.
        assert_eq!(
            ctrl.on_lid_result(
                LidResult {
                    epoch: 99,
                    detected: Some(("de".to_owned(), 0.99)),
                },
                "en",
            )
            .0,
            LidAction::None
        );

        // Matching epoch detects French -> triggers switch.
        assert_eq!(
            ctrl.on_lid_result(
                LidResult {
                    epoch: 1,
                    detected: Some(("fr".to_owned(), 0.94)),
                },
                "en",
            )
            .0,
            LidAction::SwitchLanguage {
                target_lang: "fr".to_owned(),
                prob: 0.94,
            }
        );

        let (confirmed_len, replay) = ctrl.commit_switch();
        assert_eq!(confirmed_len, 0);
        assert_eq!(replay.len(), LID_EARLY_SAMPLES + 1024);
        assert_eq!(ctrl.lid_state, LidState::Settled);
    }

    #[test]
    fn controller_retries_after_inconclusive_early_probe() {
        let mut ctrl = LidSwitchController::new(true);

        let job1 = ctrl.on_audio_chunk(&vec![0.0; LID_EARLY_SAMPLES]).unwrap();
        assert_eq!(job1.epoch, 1);

        // Low confidence (< 0.75) returns to Collecting { attempts: 1 }.
        assert_eq!(
            ctrl.on_lid_result(
                LidResult {
                    epoch: 1,
                    detected: Some(("es".to_owned(), 0.60)),
                },
                "en",
            )
            .0,
            LidAction::None
        );
        assert_eq!(ctrl.lid_state, LidState::Collecting { attempts: 1 });

        // Audio up to 5.25s does not retry yet.
        assert!(ctrl.on_audio_chunk(&vec![0.0; SAMPLE_RATE * 4]).is_none());

        // Reaching 6.25s dispatches retry probe (epoch 2).
        let job2 = ctrl.on_audio_chunk(&vec![0.0; SAMPLE_RATE]).unwrap();
        assert_eq!(job2.epoch, 2);
        assert_eq!(job2.samples.len(), LID_WINDOW_SAMPLES);

        // High confidence on retry switches language.
        assert_eq!(
            ctrl.on_lid_result(
                LidResult {
                    epoch: 2,
                    detected: Some(("es".to_owned(), 0.88)),
                },
                "en",
            )
            .0,
            LidAction::SwitchLanguage {
                target_lang: "es".to_owned(),
                prob: 0.88,
            }
        );
    }

    #[test]
    fn controller_eou_resets_lid_for_midstream_language_switch() {
        let mut ctrl = LidSwitchController::new(true);

        // Sentence 1: 2s English -> probe confirms "en" -> Settled.
        let job1 = ctrl.on_audio_chunk(&vec![0.1; LID_EARLY_SAMPLES]).unwrap();
        assert_eq!(
            ctrl.on_lid_result(
                LidResult {
                    epoch: job1.epoch,
                    detected: Some(("EN".to_owned(), 0.96)),
                },
                "en",
            )
            .0,
            LidAction::None
        );
        assert_eq!(ctrl.lid_state, LidState::Settled);

        // Low-probability EOU does not arm boundary.
        assert!(
            ctrl.on_event(&tinyasr::Event::Eou { at: 2.2, p: 0.3 }, 12, None)
                .is_none()
        );
        assert_eq!(ctrl.eou_state, EouState::Idle);

        // High-probability EOU arms boundary, then Commit finalizes Sentence 1.
        assert!(
            ctrl.on_event(&tinyasr::Event::Eou { at: 2.5, p: 0.91 }, 12, None)
                .is_none()
        );
        assert!(matches!(ctrl.eou_state, EouState::Armed { .. }));
        assert!(
            ctrl.on_event(&tinyasr::Event::Commit(vec![word("Hello.")]), 18, None)
                .is_none()
        );
        assert_eq!(ctrl.confirmed_out_len, 18);
        assert_eq!(ctrl.lid_state, LidState::Collecting { attempts: 0 });
        assert!(ctrl.seg_audio.is_empty());

        // Sentence 2: 2s French -> new probe detects "fr" -> switches while preserving Sentence 1!
        let job2 = ctrl.on_audio_chunk(&vec![0.9; LID_EARLY_SAMPLES]).unwrap();
        assert_eq!(
            ctrl.on_lid_result(
                LidResult {
                    epoch: job2.epoch,
                    detected: Some(("fr".to_owned(), 0.93)),
                },
                "en",
            )
            .0,
            LidAction::SwitchLanguage {
                target_lang: "fr".to_owned(),
                prob: 0.93,
            }
        );

        let (confirmed_len, replay) = ctrl.commit_switch();
        assert_eq!(confirmed_len, 18);
        assert_eq!(replay.len(), LID_EARLY_SAMPLES);
        assert!(replay.iter().all(|&s| (s - 0.9).abs() < 1e-6));
    }

    #[test]
    fn controller_eou_before_lid_settles_defers_boundary_until_probe_completes() {
        // Case 1: Short 1.5s Sentence 1 is actually French while on English -> replays Sentence 1.
        let mut ctrl = LidSwitchController::new(true);
        assert!(ctrl.on_audio_chunk(&vec![0.5; SAMPLE_RATE]).is_none());
        assert!(
            ctrl.on_event(&tinyasr::Event::Eou { at: 1.5, p: 0.85 }, 10, None)
                .is_none()
        );
        let job = ctrl
            .on_event(&tinyasr::Event::Commit(vec![word("wrong")]), 10, None)
            .unwrap();
        assert_eq!(
            ctrl.eou_state,
            EouState::PendingConfirmation {
                boundary_sample: SAMPLE_RATE,
                out_len: 10,
            }
        );
        // More audio arrives for Sentence 2 before probe finishes.
        assert!(ctrl.on_audio_chunk(&vec![0.6; 2048]).is_none());
        assert_eq!(
            ctrl.on_lid_result(
                LidResult {
                    epoch: job.epoch,
                    detected: Some(("fr".to_owned(), 0.91)),
                },
                "en",
            )
            .0,
            LidAction::SwitchLanguage {
                target_lang: "fr".to_owned(),
                prob: 0.91,
            }
        );
        let (confirmed_len, replay) = ctrl.commit_switch();
        assert_eq!(confirmed_len, 0);
        assert_eq!(replay.len(), SAMPLE_RATE + 2048);

        // Case 2: Short 1.5s Sentence 1 matches English -> promotes confirmed_out_len and drains Sentence 1 audio.
        let mut ctrl2 = LidSwitchController::new(true);
        assert!(ctrl2.on_audio_chunk(&vec![0.1; SAMPLE_RATE]).is_none());
        assert!(
            ctrl2
                .on_event(&tinyasr::Event::Eou { at: 1.5, p: 0.85 }, 10, None)
                .is_none()
        );
        let job2 = ctrl2
            .on_event(&tinyasr::Event::Commit(vec![word("Hello.")]), 10, None)
            .unwrap();
        assert!(ctrl2.on_audio_chunk(&vec![0.2; 2048]).is_none());
        assert_eq!(
            ctrl2
                .on_lid_result(
                    LidResult {
                        epoch: job2.epoch,
                        detected: Some(("en".to_owned(), 0.95)),
                    },
                    "en",
                )
                .0,
            LidAction::None
        );
        assert_eq!(ctrl2.confirmed_out_len, 10);
        assert_eq!(ctrl2.seg_audio.len(), 2048);
        assert_eq!(ctrl2.eou_state, EouState::Idle);
        assert_eq!(ctrl2.lid_state, LidState::Collecting { attempts: 0 });
    }

    #[test]
    fn controller_finalize_probe_handles_short_and_settled_utterances() {
        let worker = AsyncLidWorker::spawn(|_| Some(("de".to_owned(), 0.90)));

        // Too short (< 1.0s): no final probe dispatched.
        let mut short = LidSwitchController::new(true);
        assert!(short.on_audio_chunk(&vec![0.1; SAMPLE_RATE / 2]).is_none());
        assert!(short.finalize_probe(&worker).is_none());

        // 1.5s (< 2.0s early trigger, >= 1.0s min): final probe dispatched and returns "de".
        let mut medium = LidSwitchController::new(true);
        assert!(medium.on_audio_chunk(&vec![0.1; SAMPLE_RATE]).is_none());
        let epoch = medium.finalize_probe(&worker).unwrap();
        let res = worker.recv_for_epoch(epoch).unwrap();
        assert_eq!(
            medium.on_lid_result(res, "en").0,
            LidAction::SwitchLanguage {
                target_lang: "de".to_owned(),
                prob: 0.90,
            }
        );

        // Abort switch keeps state safe and marks Settled.
        assert!(medium.abort_switch().is_none());
        assert_eq!(medium.lid_state, LidState::Settled);
        assert!(medium.finalize_probe(&worker).is_none());

        // Disabled controller never buffers or probes.
        let mut disabled = LidSwitchController::new(false);
        assert!(disabled.on_audio_chunk(&vec![0.1; LID_EARLY_SAMPLES]).is_none());
        assert!(disabled.seg_audio.is_empty());
        assert!(disabled.finalize_probe(&worker).is_none());
    }

    #[test]
    fn controller_inconclusive_pending_eou_advances_boundary_and_disarms_stale_eou() {
        // Bug 1 regression: inconclusive probe on PendingConfirmation must advance boundary
        // immediately so Sentence 2 gets fresh LID without mixing Sentence 1's audio.
        let mut ctrl = LidSwitchController::new(true);
        assert!(ctrl.on_audio_chunk(&vec![0.1; SAMPLE_RATE]).is_none());
        assert!(
            ctrl.on_event(&tinyasr::Event::Eou { at: 1.5, p: 0.88 }, 10, None)
                .is_none()
        );
        let job1 = ctrl
            .on_event(&tinyasr::Event::Commit(vec![word("Hello.")]), 10, None)
            .unwrap();
        // Sentence 2 audio arrives while Sentence 1's probe is running.
        assert!(ctrl.on_audio_chunk(&vec![0.9; 2048]).is_none());
        // Sentence 1's probe returns inconclusive (< 0.75) on attempt 1.
        assert_eq!(
            ctrl.on_lid_result(
                LidResult {
                    epoch: job1.epoch,
                    detected: Some(("en".to_owned(), 0.50)),
                },
                "en",
            )
            .0,
            LidAction::None
        );
        assert_eq!(ctrl.eou_state, EouState::Idle);
        assert_eq!(ctrl.confirmed_out_len, 10);
        assert_eq!(ctrl.lid_state, LidState::Collecting { attempts: 0 });
        assert_eq!(ctrl.seg_audio.len(), 2048);
        assert!(ctrl.seg_audio.iter().all(|&s| (s - 0.9).abs() < 1e-6));

        // Bug 2 regression: Armed EOU disarms after EOU_ARM_WINDOW_SAMPLES without Commit
        // (e.g. speaker resumed talking before q==12).
        let mut ctrl2 = LidSwitchController::new(true);
        let j = ctrl2.on_audio_chunk(&vec![0.1; LID_EARLY_SAMPLES]).unwrap();
        assert_eq!(
            ctrl2
                .on_lid_result(
                    LidResult {
                        epoch: j.epoch,
                        detected: Some(("en".to_owned(), 0.96)),
                    },
                    "en",
                )
                .0,
            LidAction::None
        );
        assert_eq!(ctrl2.lid_state, LidState::Settled);
        // Settled retains a bounded rolling tail so delayed EOU boundaries don't lose speech.
        for _ in 0..40 {
            assert!(ctrl2.on_audio_chunk(&vec![0.2; SAMPLE_RATE]).is_none());
        }
        assert!(ctrl2.seg_audio.len() <= MAX_SEGMENT_SAMPLES + SETTLED_TRIM_SLACK);

        // EOU arms, then > EOU_ARM_WINDOW_SAMPLES arrives with no Commit -> disarms.
        assert!(
            ctrl2
                .on_event(&tinyasr::Event::Eou { at: 2.5, p: 0.90 }, 12, None)
                .is_none()
        );
        assert!(matches!(ctrl2.eou_state, EouState::Armed { .. }));
        assert!(ctrl2.on_audio_chunk(&vec![0.3; EOU_ARM_WINDOW_SAMPLES]).is_none());
        assert_eq!(ctrl2.eou_state, EouState::Idle);
        // Subsequent mid-speech Commit does not falsely advance boundary.
        assert!(
            ctrl2
                .on_event(&tinyasr::Event::Commit(vec![word("still")]), 20, None)
                .is_none()
        );
        assert_eq!(ctrl2.confirmed_out_len, 0);
        assert_eq!(ctrl2.lid_state, LidState::Settled);
    }

    #[test]
    fn controller_delayed_eou_preserves_next_sentence_audio_and_probes_immediately() {
        // Case A: Settled + 1.0s tail_pad delay (Sentence 1 ends at 2.5s, emitted at 3.5s).
        let mut ctrl = LidSwitchController::new(true);
        let j1 = ctrl.on_audio_chunk(&vec![0.1; LID_EARLY_SAMPLES]).unwrap();
        assert_eq!(
            ctrl.on_lid_result(
                LidResult {
                    epoch: j1.epoch,
                    detected: Some(("en".to_owned(), 0.97)),
                },
                "en",
            )
            .0,
            LidAction::None
        );
        assert_eq!(ctrl.lid_state, LidState::Settled);
        // 1.25s more of Sentence 1 (1.25s..2.5s), then 1.0s of Sentence 2 (2.5s..3.5s) before EOU fires.
        assert!(ctrl.on_audio_chunk(&vec![0.1; SAMPLE_RATE + SAMPLE_RATE / 4]).is_none());
        assert!(ctrl.on_audio_chunk(&vec![0.9; SAMPLE_RATE]).is_none());

        let boundary = SAMPLE_RATE * 5 / 2; // exact end of Sentence 1 at 2.5s
        assert!(
            ctrl.on_event(&tinyasr::Event::Eou { at: 2.5, p: 0.95 }, 20, Some(boundary))
                .is_none()
        );
        assert!(
            ctrl.on_event(
                &tinyasr::Event::Commit(vec![word("English.")]),
                20,
                Some(boundary),
            )
            .is_none()
        );
        // All 1.0s of Sentence 2 must be preserved!
        assert_eq!(ctrl.confirmed_out_len, 20);
        assert_eq!(ctrl.seg_audio.len(), SAMPLE_RATE);
        assert!(ctrl.seg_audio.iter().all(|&s| (s - 0.9).abs() < 1e-6));

        // 0.25s more of Sentence 2 triggers immediate 1.25s LID probe with ZERO lost words.
        let j2 = ctrl.on_audio_chunk(&vec![0.9; SAMPLE_RATE / 4]).unwrap();
        assert_eq!(j2.samples.len(), LID_EARLY_SAMPLES);
        assert!(j2.samples.iter().all(|&s| (s - 0.9).abs() < 1e-6));

        // Case B: tinypar lookahead delay (3.0s of Sentence 2 already arrived before Sentence 1 pops)
        // must immediately dispatch Sentence 2's LID probe upon Commit!
        let mut ctrl2 = LidSwitchController::new(true);
        let j = ctrl2.on_audio_chunk(&vec![0.1; LID_EARLY_SAMPLES]).unwrap();
        ctrl2.on_lid_result(
            LidResult {
                epoch: j.epoch,
                detected: Some(("en".to_owned(), 0.96)),
            },
            "en",
        );
        assert!(ctrl2.on_audio_chunk(&vec![0.8; SAMPLE_RATE * 3]).is_none());
        let b1 = LID_EARLY_SAMPLES;
        assert!(
            ctrl2
                .on_event(&tinyasr::Event::Eou { at: 2.0, p: 0.92 }, 15, Some(b1))
                .is_none()
        );
        let j_immediate = ctrl2
            .on_event(&tinyasr::Event::Commit(vec![word("First.")]), 15, Some(b1))
            .unwrap();
        assert_eq!(j_immediate.samples.len(), SAMPLE_RATE * 3);
        assert!(j_immediate.samples.iter().all(|&s| (s - 0.8).abs() < 1e-6));
    }

    #[test]
    fn short_utterance_vad_bypass_rejects_silence_and_accepts_speech() {
        assert!(!should_run_vad_bypass_fallback(&vec![0.1; 800]));
        assert!(!should_run_vad_bypass_fallback(&vec![0.001; 4_000]));
        assert!(should_run_vad_bypass_fallback(&vec![0.05; 4_000]));
    }

    #[test]
    fn pad_short_utterance_adds_leading_and_trailing_silence() {
        let input = vec![0.25f32, -0.5, 0.75];
        let padded = pad_short_utterance_for_direct_decode(&input);
        assert_eq!(
            padded.len(),
            SHORT_FALLBACK_LEAD_PAD + input.len() + SHORT_FALLBACK_TRAIL_PAD
        );
        assert!(padded[..SHORT_FALLBACK_LEAD_PAD].iter().all(|&s| s == 0.0));
        assert_eq!(
            &padded[SHORT_FALLBACK_LEAD_PAD..SHORT_FALLBACK_LEAD_PAD + input.len()],
            input.as_slice()
        );
        assert!(
            padded[SHORT_FALLBACK_LEAD_PAD + input.len()..]
                .iter()
                .all(|&s| s == 0.0)
        );
    }

    #[test]
    fn collect_short_fallback_chunk_caps_at_max_and_stops_once_vad_commits() {
        let mut buf = Vec::new();
        collect_short_fallback_chunk(&mut buf, "", &vec![0.1; 10_000]);
        assert_eq!(buf.len(), 10_000);

        // Once VAD commits non-empty text, further chunks are ignored.
        collect_short_fallback_chunk(&mut buf, "status", &vec![0.2; 5_000]);
        assert_eq!(buf.len(), 10_000);

        // Feeding > SHORT_FALLBACK_MAX_SAMPLES caps strictly at SHORT_FALLBACK_MAX_SAMPLES.
        collect_short_fallback_chunk(&mut buf, "", &vec![0.3; SHORT_FALLBACK_MAX_SAMPLES]);
        assert_eq!(buf.len(), SHORT_FALLBACK_MAX_SAMPLES);
    }

    #[test]
    fn short_utterance_vad_bypass_recovers_two_word_phrase_when_vad_misses() {
        let speech = vec![0.04f32; 8_800]; // 0.55s speech-level signal
        let mut out = String::new();
        let recovered = apply_short_utterance_vad_bypass_if_empty(&mut out, &speech, |padded| {
            assert_eq!(
                padded.len(),
                SHORT_FALLBACK_LEAD_PAD + speech.len() + SHORT_FALLBACK_TRAIL_PAD
            );
            assert!(padded[..SHORT_FALLBACK_LEAD_PAD].iter().all(|&s| s == 0.0));
            assert!(
                padded[SHORT_FALLBACK_LEAD_PAD + speech.len()..]
                    .iter()
                    .all(|&s| s == 0.0)
            );
            Ok(vec![
                word("  status"),
                word("update"),
                tinyasr::Word {
                    text: ".".to_owned(),
                    start: 0.4,
                    end: 0.5,
                    join: true,
                },
            ])
        });
        assert!(recovered);
        assert_eq!(out, "status update.");

        // When VAD already warmed up and committed text, fallback must not run.
        let mut already = "status update.".to_owned();
        let mut calls = 0usize;
        let ran = apply_short_utterance_vad_bypass_if_empty(&mut already, &speech, |_| {
            calls += 1;
            Ok(vec![word("ignored")])
        });
        assert!(!ran);
        assert_eq!(calls, 0);
        assert_eq!(already, "status update.");

        // Silence or <100ms micro-tap must not trigger fallback.
        let mut silent_out = String::new();
        assert!(!apply_short_utterance_vad_bypass_if_empty(
            &mut silent_out,
            &vec![0.002f32; 8_800],
            |_| {
                calls += 1;
                Ok(vec![word("noise")])
            },
        ));
        assert!(!apply_short_utterance_vad_bypass_if_empty(
            &mut silent_out,
            &vec![0.08f32; 800],
            |_| {
                calls += 1;
                Ok(vec![word("tap")])
            },
        ));
        assert_eq!(calls, 0);
        assert_eq!(silent_out, "");

        // Decode error or empty words returns false and leaves out empty.
        let mut err_out = String::new();
        assert!(!apply_short_utterance_vad_bypass_if_empty(
            &mut err_out,
            &speech,
            |_| Err("bad".to_owned()),
        ));
        assert!(!apply_short_utterance_vad_bypass_if_empty(
            &mut err_out,
            &speech,
            |_| Ok(vec![]),
        ));
        assert_eq!(err_out, "");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn short_two_word_utterance_recovers_end_to_end_when_silero_vad_does_not_warm_up() {
        let model_path = crate::cli::default_model_path();
        let vad_path = crate::cli::default_vad_path();
        let para_path = crate::cli::default_para_path();
        if !model_path.exists() || !vad_path.exists() {
            eprintln!("skipping short 2-word e2e test: models not downloaded");
            return;
        }

        let wav_path = std::env::temp_dir().join(format!(
            "pulk_short_vad_bypass_{}.wav",
            std::process::id()
        ));
        let status = std::process::Command::new("/usr/bin/say")
            .args([
                "-o",
                wav_path.to_str().unwrap(),
                "--file-format=WAVE",
                "--data-format=LEI16@16000",
                "status update",
            ])
            .status();
        if !matches!(status, Ok(s) if s.success()) {
            let _ = std::fs::remove_file(&wav_path);
            eprintln!("skipping short 2-word e2e test: /usr/bin/say unavailable");
            return;
        }

        let raw_samples = crate::wav::read_wav_16khz_mono(&wav_path).expect("read say wav");
        let _ = std::fs::remove_file(&wav_path);
        let first = raw_samples
            .iter()
            .position(|&s| s.abs() >= 0.005)
            .unwrap_or(0);
        let last = raw_samples
            .iter()
            .rposition(|&s| s.abs() >= 0.005)
            .map_or(raw_samples.len(), |i| i + 1);
        let samples = &raw_samples[first..last];
        assert!(
            samples.len() <= SHORT_FALLBACK_MAX_SAMPLES,
            "trimmed clip too long: {}",
            samples.len()
        );

        let eng = PulkCmdEngine::load_for_transcribe(&model_path, &vad_path, &para_path, true)
            .expect("load engine");
        // Prevent Silero VAD from warming up / triggering (sigmoid output is always < 1.0).
        eng.set_active_vad_thresholds(1.1, 1.1);

        // 1. Prove VAD-gated streaming alone returns empty when Silero VAD doesn't warm up.
        {
            let st = eng.active.lock().unwrap_or_else(|e| e.into_inner());
            let mut vad_only =
                PulkCmdStream::new(&st.pack.models, &st.lang, &["status update"], None, "")
                    .expect("stream");
            vad_only.push(samples);
            assert_eq!(vad_only.finish(), "");
        }

        // 2. Streaming session recovers "status update" via VAD-bypass fallback.
        let (tx, rx) = mpsc::channel::<Vec<f32>>();
        let (tx_pool, _rx_pool) = mpsc::channel::<Vec<f32>>();
        for chunk in samples.chunks(1024) {
            tx.send(chunk.to_vec()).unwrap();
        }
        drop(tx);
        let (streamed, _) = eng
            .transcribe_stream_session(&["status update"], rx, tx_pool, None)
            .expect("transcribe_stream_session");
        let lower_streamed = streamed.to_ascii_lowercase();
        assert!(
            lower_streamed.contains("status") && lower_streamed.contains("update"),
            "streamed fallback missed phrase: {streamed:?}"
        );

        // 3. One-shot transcribe_samples also recovers "status update".
        let oneshot = eng
            .transcribe_samples(samples, &["status update"])
            .expect("transcribe_samples");
        let lower_oneshot = oneshot.to_ascii_lowercase();
        assert!(
            lower_oneshot.contains("status") && lower_oneshot.contains("update"),
            "oneshot fallback missed phrase: {oneshot:?}"
        );

        // 4. Pure silence still returns empty.
        assert_eq!(
            eng.transcribe_samples(&vec![0.0f32; 16_000], &[])
                .expect("silence"),
            ""
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn warmup_spawns_shared_pool_caches_context_and_warms_gpu() {
        let model_path = crate::cli::default_model_path();
        let vad_path = crate::cli::default_vad_path();
        let para_path = crate::cli::default_para_path();
        let lid_path = crate::cli::default_lid_path();
        if !model_path.exists() || !vad_path.exists() {
            return;
        }
        let eng = PulkCmdEngine::load(&model_path, &vad_path, &para_path, &lid_path, true)
            .expect("load engine");
        eng.warmup();
        if let Some(ref pool) = eng.pool {
            assert!(
                pool.is_started(),
                "expected warmup() to spawn shared P-core worker pool"
            );
        }
        let (pack, lang) = {
            let st = eng.active.lock().unwrap();
            (Arc::clone(&st.pack), st.lang.clone())
        };
        let c1 = eng
            .resolve_context(&pack, &lang, &["Pulk", "TinyASR"])
            .expect("build context")
            .expect("some context");
        let c2 = eng
            .resolve_context(&pack, &lang, &["Pulk", "TinyASR"])
            .expect("cached context")
            .expect("some context");
        assert!(Arc::ptr_eq(&c1, &c2), "expected ContextGraph Arc cache hit");
    }
}
