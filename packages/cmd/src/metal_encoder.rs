//! Metal GPU full-context Zipformer2 (`arch=0`) and Zapformer (`arch=1`, `TZF7`) encoders
//! implementing `tinyasr::FullEncoderBackend`.
//!
//! - Streams native `.tzf` `i4_g64_s16` weights + `f16` scales + `FP16` front-end weights directly
//!   into unified `MTLBuffer.contents` without 4x FP32 staging copies (`~32 MiB` vs `217 MiB`).
//! - Precomputes static `FP16` relative-position projections up to `STATIC_MAX_TC = 1536` (>30 s),
//!   eliminating per-call CPU `rel_pe_table`, CPU->GPU `pe_buf` uploads, and 15 `attn_pos` matmuls.
//! - Dispatches adaptive narrow-`M` (`16x32x64` `mm_q4_s` / `16x32x32` `mm_h16_s`) tiles for short
//!   push-to-talk utterances and wide `64x64` tiles for long batches.
//! - Fuses `im2col3` (`conv3_mm_h16`), `glu` (`FC_ACT=5`), `nl_mul` (`FC_ACT=6` on `bmm`),
//!   `biasnorm + lang_vec`, and `joiner.enc` (`encode_full_with_proj`).
//! - Shares one `ScratchArena` across all cached language packs on `MetalRuntime`.

use crate::metal::{
    CommandBatch, MetalBuffer, MetalDevice, MetalError, MetalLibrary, MetalPipeline,
};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use tinyasr::{
    EncodedTurn, FullEncoderBackend, KernelLinear, ZapConvView, ZapFfnView, ZapformerView,
    ZipConvView, ZipFfnView, ZipNonlinView, ZipSelfAttnView, ZipformerView, angular_freq_basis,
    f16_to_f32, f32_to_f16,
};
#[cfg(all(test, target_os = "macos"))]
use tinyasr::{
    ZipformerBiasNormSpec, ZipformerConvSpec, ZipformerEncoderSpec, ZipformerFfnSpec,
    ZipformerLayerSpec, ZipformerLinearSpec, ZipformerNonlinSpec, ZipformerSelfAttnSpec,
    ZipformerStackSpec,
};
#[cfg(all(test, not(target_os = "macos")))]
use tinyasr::{ZipformerLinearSpec, ZipformerSelfAttnSpec};

const FW: u32 = 19;
const C3: u32 = 128;
/// Static positional projection horizon in 50 Hz `tc` frames (`1536` frames = `30.72 s` audio).
/// Longer single turns transparently fall back to dynamic per-call positional encoding.
const STATIC_MAX_TC: usize = 1536;
/// Row threshold up to which narrow-`M` (`16x32`, 128-thread) matmul kernels are dispatched.
const NARROW_M_MAX_ROWS: u32 = 96;
const MAX_RETAINED_SCRATCH_BYTES: u64 = 160 * 1024 * 1024;

type PipeKey = (bool, u32, bool, bool); // (has_bias, act, add, narrow)

struct ZapPipelines {
    conv3_h16_swash: MetalPipeline,
    conv3_mm_h16_swash: MetalPipeline,
    zap_embed_post_pad: MetalPipeline,
    zap_init_stack: MetalPipeline,
    zap_rmsnorm: MetalPipeline,
    zap_vg_prep: MetalPipeline,
    zap_attn_post: MetalPipeline,
    zap_conv_wm: MetalPipeline,
    zap_conv_dw: MetalPipeline,
    zap_layer_res_sq: MetalPipeline,
    zap_seq_norm_mults: MetalPipeline,
    zap_seq_norm_apply: MetalPipeline,
}

pub struct MetalRuntime {
    dev: MetalDevice,
    lib: MetalLibrary,
    q4_pipes: Mutex<HashMap<PipeKey, Arc<MetalPipeline>>>,
    h16_pipes: Mutex<HashMap<PipeKey, Arc<MetalPipeline>>>,
    #[cfg(all(test, target_os = "macos"))]
    mm_f32_pipes: Mutex<HashMap<(bool, u32, bool), Arc<MetalPipeline>>>,
    conv3_h16_swoosh_r: MetalPipeline,
    conv3_mm_h16_swoosh_r: MetalPipeline,
    bmm_scores_h16: MetalPipeline,
    bmm_scores_f32: MetalPipeline,
    bmm_apply: MetalPipeline,
    bmm_apply_nlmul: MetalPipeline,
    bmm16: MetalPipeline,
    dw7x4: MetalPipeline,
    softmax_rows: MetalPipeline,
    nl_gate: MetalPipeline,
    conv_dw: MetalPipeline,
    biasnorm: MetalPipeline,
    bypass: MetalPipeline,
    copy_cols: MetalPipeline,
    downsample: MetalPipeline,
    upsample_bypass: MetalPipeline,
    zap_pipes: OnceLock<Result<ZapPipelines, String>>,
    arena: Mutex<ScratchArena>,
}

static METAL_RUNTIME: OnceLock<Option<Arc<MetalRuntime>>> = OnceLock::new();

impl MetalRuntime {
    pub fn shared() -> Option<Arc<Self>> {
        METAL_RUNTIME
            .get_or_init(|| Self::init().ok().map(Arc::new))
            .clone()
    }

    fn init() -> Result<Self, MetalError> {
        let dev = MetalDevice::open()?;
        let lib = dev.open_default_kernels()?;

        // Compile base PSOs & Zipformer matmul variants concurrently across P-cores!
        let q4_keys: &[PipeKey] = &[
            (false, 0, false, false),
            (false, 0, false, true),
            (true, 0, false, false),
            (true, 0, false, true),
            (true, 0, true, false),
            (true, 0, true, true),
            (true, 1, false, false),
            (true, 1, false, true),
            (true, 5, false, false),
            (true, 5, false, true),
        ];
        let h16_keys: &[PipeKey] = &[
            (true, 0, false, false),
            (true, 0, false, true),
            (true, 0, true, false),
            (true, 0, true, true),
            (true, 1, false, false),
            (true, 1, false, true),
        ];

        let (base_a, base_b, q4_built, h16_built) = std::thread::scope(|s| {
            let dev_ref = &dev;
            let lib_ref = &lib;
            let ha = s.spawn(move || -> Result<_, MetalError> {
                Ok((
                    dev_ref.pipeline(lib_ref, "conv3_h16", &[0, 2, 0])?,
                    dev_ref.pipeline(lib_ref, "conv3_mm_h16", &[1, 2, 0])?,
                    dev_ref.pipeline(lib_ref, "bmm", &[0, 0, 0, 1, 1, 1])?,
                    dev_ref.pipeline(lib_ref, "bmm", &[0, 0, 0, 1, 1, 0])?,
                    dev_ref.pipeline(lib_ref, "bmm", &[0, 0, 0, 0, 0, 0])?,
                    dev_ref.pipeline(lib_ref, "bmm", &[0, 6, 0, 0, 0, 0])?,
                    dev_ref.pipeline(lib_ref, "bmm16", &[])?,
                    dev_ref.pipeline(lib_ref, "dw7x4", &[])?,
                ))
            });
            let hb = s.spawn(move || -> Result<_, MetalError> {
                Ok((
                    dev_ref.pipeline(lib_ref, "softmax_rows", &[])?,
                    dev_ref.pipeline(lib_ref, "nl_gate", &[])?,
                    dev_ref.pipeline(lib_ref, "conv_dw", &[])?,
                    dev_ref.pipeline(lib_ref, "biasnorm", &[])?,
                    dev_ref.pipeline(lib_ref, "bypass", &[])?,
                    dev_ref.pipeline(lib_ref, "copy_cols", &[])?,
                    dev_ref.pipeline(lib_ref, "downsample", &[])?,
                    dev_ref.pipeline(lib_ref, "upsample_bypass", &[])?,
                ))
            });
            let hq = s.spawn(move || -> Result<HashMap<PipeKey, Arc<MetalPipeline>>, MetalError> {
                let mut m = HashMap::with_capacity(q4_keys.len());
                for &key in q4_keys {
                    let (b, act, add, narrow) = key;
                    let name = if narrow { "mm_q4_s" } else { "mm_q4" };
                    let p = dev_ref.pipeline(lib_ref, name, &[u32::from(b), act, u32::from(add)])?;
                    m.insert(key, Arc::new(p));
                }
                Ok(m)
            });
            let hh = s.spawn(move || -> Result<HashMap<PipeKey, Arc<MetalPipeline>>, MetalError> {
                let mut m = HashMap::with_capacity(h16_keys.len());
                for &key in h16_keys {
                    let (b, act, add, narrow) = key;
                    let name = if narrow { "mm_h16_s" } else { "mm_h16" };
                    let p = dev_ref.pipeline(lib_ref, name, &[u32::from(b), act, u32::from(add)])?;
                    m.insert(key, Arc::new(p));
                }
                Ok(m)
            });
            (
                ha.join().unwrap(),
                hb.join().unwrap(),
                hq.join().unwrap(),
                hh.join().unwrap(),
            )
        });

        let (
            conv3_h16_swoosh_r,
            conv3_mm_h16_swoosh_r,
            bmm_scores_h16,
            bmm_scores_f32,
            bmm_apply,
            bmm_apply_nlmul,
            bmm16,
            dw7x4,
        ) = base_a?;
        let (
            softmax_rows,
            nl_gate,
            conv_dw,
            biasnorm,
            bypass,
            copy_cols,
            downsample,
            upsample_bypass,
        ) = base_b?;

        Ok(Self {
            conv3_h16_swoosh_r,
            conv3_mm_h16_swoosh_r,
            bmm_scores_h16,
            bmm_scores_f32,
            bmm_apply,
            bmm_apply_nlmul,
            bmm16,
            dw7x4,
            softmax_rows,
            nl_gate,
            conv_dw,
            biasnorm,
            bypass,
            copy_cols,
            downsample,
            upsample_bypass,
            q4_pipes: Mutex::new(q4_built?),
            h16_pipes: Mutex::new(h16_built?),
            #[cfg(all(test, target_os = "macos"))]
            mm_f32_pipes: Mutex::new(HashMap::new()),
            zap_pipes: OnceLock::new(),
            arena: Mutex::new(ScratchArena::new()),
            lib,
            dev,
        })
    }

    fn zap(&self) -> Result<&ZapPipelines, MetalError> {
        let res = self.zap_pipes.get_or_init(|| {
            let build = || -> Result<ZapPipelines, MetalError> {
                for narrow in [true, false] {
                    let _ = self.q4_pipe(false, 0, true, narrow)?;
                    let _ = self.q4_pipe(true, 4, false, narrow)?;
                    let _ = self.h16_pipe(false, 0, true, narrow)?;
                    let _ = self.h16_pipe(true, 3, false, narrow)?;
                }
                Ok(ZapPipelines {
                    conv3_h16_swash: self.dev.pipeline(&self.lib, "conv3_h16", &[0, 3, 0])?,
                    conv3_mm_h16_swash: self.dev.pipeline(&self.lib, "conv3_mm_h16", &[1, 3, 0])?,
                    zap_embed_post_pad: self.dev.pipeline(&self.lib, "zap_embed_post_pad", &[])?,
                    zap_init_stack: self.dev.pipeline(&self.lib, "zap_init_stack", &[])?,
                    zap_rmsnorm: self.dev.pipeline(&self.lib, "zap_rmsnorm", &[])?,
                    zap_vg_prep: self.dev.pipeline(&self.lib, "zap_vg_prep", &[])?,
                    zap_attn_post: self.dev.pipeline(&self.lib, "zap_attn_post", &[])?,
                    zap_conv_wm: self.dev.pipeline(&self.lib, "zap_conv_wm", &[])?,
                    zap_conv_dw: self.dev.pipeline(&self.lib, "zap_conv_dw", &[])?,
                    zap_layer_res_sq: self.dev.pipeline(&self.lib, "zap_layer_res_sq", &[])?,
                    zap_seq_norm_mults: self.dev.pipeline(&self.lib, "zap_seq_norm_mults", &[])?,
                    zap_seq_norm_apply: self.dev.pipeline(&self.lib, "zap_seq_norm_apply", &[])?,
                })
            };
            build().map_err(|e| e.message)
        });
        match res {
            Ok(zp) => Ok(zp),
            Err(msg) => Err(MetalError {
                code: -1,
                message: msg.clone(),
            }),
        }
    }

    fn q4_pipe(
        &self,
        has_bias: bool,
        act: u32,
        add: bool,
        narrow: bool,
    ) -> Result<Arc<MetalPipeline>, MetalError> {
        let key = (has_bias, act, add, narrow);
        let mut map = self.q4_pipes.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(p) = map.get(&key) {
            return Ok(Arc::clone(p));
        }
        let name = if narrow { "mm_q4_s" } else { "mm_q4" };
        let pipe = Arc::new(self.dev.pipeline(
            &self.lib,
            name,
            &[u32::from(has_bias), act, u32::from(add)],
        )?);
        map.insert(key, Arc::clone(&pipe));
        Ok(pipe)
    }

    fn h16_pipe(
        &self,
        has_bias: bool,
        act: u32,
        add: bool,
        narrow: bool,
    ) -> Result<Arc<MetalPipeline>, MetalError> {
        let key = (has_bias, act, add, narrow);
        let mut map = self.h16_pipes.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(p) = map.get(&key) {
            return Ok(Arc::clone(p));
        }
        let name = if narrow { "mm_h16_s" } else { "mm_h16" };
        let pipe = Arc::new(self.dev.pipeline(
            &self.lib,
            name,
            &[u32::from(has_bias), act, u32::from(add)],
        )?);
        map.insert(key, Arc::clone(&pipe));
        Ok(pipe)
    }

    #[cfg(all(test, target_os = "macos"))]
    fn mm_f32_pipe(
        &self,
        has_bias: bool,
        act: u32,
        add: bool,
    ) -> Result<Arc<MetalPipeline>, MetalError> {
        let key = (has_bias, act, add);
        let mut map = self.mm_f32_pipes.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(p) = map.get(&key) {
            return Ok(Arc::clone(p));
        }
        let pipe = Arc::new(self.dev.pipeline(
            &self.lib,
            "mm",
            &[u32::from(has_bias), act, u32::from(add)],
        )?);
        map.insert(key, Arc::clone(&pipe));
        Ok(pipe)
    }

    /// Pre-allocates the shared `ScratchArena` slab for a 10 s utterance (`t = 1000`, `tc = 500`)
    /// so the first real push-to-talk turn pays zero `MTLBuffer` allocation or page-fault latency.
    pub fn warm_scratch(&self) -> Result<(), MetalError> {
        let mut arena = self.arena.lock().unwrap_or_else(|e| e.into_inner());
        let t = 1000usize;
        let tc = 500usize;
        let needs = ScratchNeeds {
            feats: t * 80,
            tmp_a: t * 80 * 16,
            tmp_b: (t / 2) * 40 * 64,
            im2col: tc * (FW as usize) * 384,
            act_a: tc * 384,
            act_b: tc * 384,
            stack_y: tc * 384,
            layer_orig: tc * 384,
            attn_w: 4 * tc * tc,
            work1: tc * 1536,
            work2: tc * 1152,
            work3: tc * 768,
            wm: 2 * tc * 384,
            g_out: tc * 384,
            full_out: tc * 384,
            enc_out: (tc / 2) * 384,
            proj_out: (tc / 2) * 384,
            pe_buf: 0,
        };
        arena.layout(&self.dev, &needs, true)
    }
}

/// Builds the appropriate Metal GPU encoder (`MetalZipformerEncoder` for `arch=0` or
/// `MetalZapformerEncoder` for `arch=1` `TZF7`) for any of the 37 `tinyasr` language packs.
pub fn build_metal_encoder(models: &tinyasr::Models) -> Result<Arc<dyn FullEncoderBackend>, String> {
    if models.zipformer_view().is_some() {
        Ok(Arc::new(MetalZipformerEncoder::from_models(models)?))
    } else if models.zapformer_view().is_some() {
        Ok(Arc::new(MetalZapformerEncoder::from_models(models)?))
    } else {
        Err("model is neither Zipformer2 nor Zapformer".to_owned())
    }
}

#[derive(Clone, Copy)]
enum GpuWeightFormat {
    Q4G64 { q_off: u64, s_off: u64, k_pad: u32 },
    H16 { w_off: u64 },
    #[cfg(test)]
    F32 {
        #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
        w_off: u64,
    },
}

#[derive(Clone, Copy)]
struct GpuLinear {
    fmt: GpuWeightFormat,
    b_off: Option<u64>,
    n_in: u32,
    n_out: u32,
}

impl GpuLinear {
    #[allow(clippy::too_many_arguments)]
    fn encode(
        &self,
        rt: &MetalRuntime,
        weights: &MetalBuffer,
        batch: &CommandBatch,
        x: &MetalBuffer,
        x_off: u64,
        y: &MetalBuffer,
        y_off: u64,
        rows: u32,
        act: u32,
        add: bool,
    ) -> Result<(), MetalError> {
        let narrow = rows <= NARROW_M_MAX_ROWS || (rows <= 128 && (self.n_out.div_ceil(64) * rows.div_ceil(64)) < 16);
        let has_b = self.b_off.is_some();
        match self.fmt {
            GpuWeightFormat::Q4G64 {
                q_off,
                s_off,
                k_pad,
            } => {
                let pipe = rt.q4_pipe(has_b, act, add, narrow)?;
                batch.set_pipeline(&pipe)?;
                batch.set_buffer(0, weights, q_off)?;
                batch.set_buffer(1, weights, s_off)?;
                batch.set_buffer(2, x, x_off)?;
                batch.set_buffer(3, y, y_off)?;
                batch.set_buffer(4, weights, self.b_off.unwrap_or(0))?;
                batch.set_u32s(15, &[self.n_in, k_pad, self.n_out, rows])?;
                if narrow {
                    batch.dispatch(
                        [self.n_out.div_ceil(32), rows.div_ceil(16), 1],
                        [128, 1, 1],
                    )
                } else {
                    batch.dispatch(
                        [self.n_out.div_ceil(64), rows.div_ceil(64), 1],
                        [256, 1, 1],
                    )
                }
            }
            GpuWeightFormat::H16 { w_off } => {
                let pipe = rt.h16_pipe(has_b, act, add, narrow)?;
                batch.set_pipeline(&pipe)?;
                batch.set_buffer(0, weights, w_off)?;
                batch.set_buffer(1, x, x_off)?;
                batch.set_buffer(2, y, y_off)?;
                batch.set_buffer(3, weights, self.b_off.unwrap_or(0))?;
                batch.set_u32s(15, &[self.n_in, self.n_out, rows])?;
                if narrow {
                    batch.dispatch(
                        [self.n_out.div_ceil(32), rows.div_ceil(16), 1],
                        [128, 1, 1],
                    )
                } else {
                    batch.dispatch(
                        [self.n_out.div_ceil(64), rows.div_ceil(64), 1],
                        [256, 1, 1],
                    )
                }
            }
            #[cfg(all(test, target_os = "macos"))]
            GpuWeightFormat::F32 { w_off } => {
                let pipe = rt.mm_f32_pipe(has_b, act, add)?;
                batch.set_pipeline(&pipe)?;
                batch.set_buffer(0, weights, w_off)?;
                batch.set_buffer(1, x, x_off)?;
                batch.set_buffer(2, y, y_off)?;
                batch.set_buffer(3, weights, self.b_off.unwrap_or(0))?;
                batch.set_u32s(15, &[self.n_in, self.n_out, rows])?;
                batch.dispatch(
                    [self.n_out.div_ceil(64), rows.div_ceil(64), 1],
                    [256, 1, 1],
                )
            }
            #[cfg(all(test, not(target_os = "macos")))]
            GpuWeightFormat::F32 { .. } => unreachable!("Metal GPU runs on macOS only"),
        }
    }
}

/// Two-pass direct-to-`MTLBuffer` cursor: pass 1 (`buf = None`) computes aligned byte offsets,
/// pass 2 (`buf = Some(&mut [u8])`) streams weights directly into unified shared memory.
struct DirectCursor<'a> {
    buf: Option<&'a mut [u8]>,
    off: usize,
}

impl<'a> DirectCursor<'a> {
    fn sizing() -> Self {
        Self { buf: None, off: 0 }
    }

    fn writing(buf: &'a mut [u8]) -> Self {
        Self {
            buf: Some(buf),
            off: 0,
        }
    }

    #[inline]
    fn align16(&mut self) {
        let rem = self.off & 15;
        if rem != 0 {
            let pad = 16 - rem;
            if let Some(b) = self.buf.as_deref_mut() {
                b[self.off..self.off + pad].fill(0);
            }
            self.off += pad;
        }
    }

    fn alloc_bytes(&mut self, len: usize, write: impl FnOnce(&mut [u8])) -> u64 {
        self.align16();
        let start = self.off;
        self.off = self.off.checked_add(len).expect("Metal weight offset overflow");
        if let Some(b) = self.buf.as_deref_mut() {
            write(&mut b[start..start + len]);
        }
        start as u64
    }

    fn push_f32(&mut self, slice: &[f32]) -> u64 {
        self.alloc_bytes(std::mem::size_of_val(slice), |dst| {
            for (i, &v) in slice.iter().enumerate() {
                dst[i * 4..(i + 1) * 4].copy_from_slice(&v.to_le_bytes());
            }
        })
    }

    fn push_f32_as_h16(&mut self, slice: &[f32]) -> u64 {
        self.alloc_bytes(slice.len() * 2, |dst| {
            for (i, &v) in slice.iter().enumerate() {
                let h = f32_to_f16(v);
                dst[i * 2..(i + 1) * 2].copy_from_slice(&h.to_le_bytes());
            }
        })
    }

    fn push_kernel_linear(
        &mut self,
        lin: &KernelLinear,
        force_h16: bool,
        scale_mul: f32,
        row_scale_prefix: Option<(usize, f32)>, // scale rows `0..prefix` (both W & bias) by `k_scale`
        src_row: impl Fn(usize) -> usize + Copy,
    ) -> GpuLinear {
        let n_out = lin.n();
        let n_in = lin.k();
        let fmt = if !force_h16 && let Some(k_pad) = lin.q4_g64_k_pad() {
            let q_len = n_out * (k_pad / 2);
            let ng = k_pad / 64;
            let s_len = n_out * ng * 2;
            self.align16();
            let q_start = self.off;
            self.off += q_len;
            self.align16();
            let s_start = self.off;
            self.off += s_len;
            if let Some(b) = self.buf.as_deref_mut() {
                let (head, tail) = b.split_at_mut(s_start);
                let dst_q = &mut head[q_start..q_start + q_len];
                let dst_s = &mut tail[..s_len];
                lin.write_q4_g64_s16(dst_q, dst_s, scale_mul, src_row)
                    .expect("q4_g64 write");
                if let Some((pref, p_mul)) = row_scale_prefix {
                    for r in 0..pref.min(n_out) {
                        for c in 0..ng {
                            let idx = (r * ng + c) * 2;
                            let h = u16::from_le_bytes([dst_s[idx], dst_s[idx + 1]]);
                            let h2 = f32_to_f16(f16_to_f32(h) * p_mul);
                            dst_s[idx..idx + 2].copy_from_slice(&h2.to_le_bytes());
                        }
                    }
                }
            }
            GpuWeightFormat::Q4G64 {
                q_off: q_start as u64,
                s_off: s_start as u64,
                k_pad: k_pad as u32,
            }
        } else {
            let w_off = self.alloc_bytes(n_out * n_in * 2, |dst| {
                lin.write_f16_rows(dst, scale_mul, src_row);
                if let Some((pref, p_mul)) = row_scale_prefix {
                    for r in 0..pref.min(n_out) {
                        let row = &mut dst[r * n_in * 2..(r + 1) * n_in * 2];
                        for col in 0..n_in {
                            let h = u16::from_le_bytes([row[col * 2], row[col * 2 + 1]]);
                            let h2 = f32_to_f16(f16_to_f32(h) * p_mul);
                            row[col * 2..col * 2 + 2].copy_from_slice(&h2.to_le_bytes());
                        }
                    }
                }
            });
            GpuWeightFormat::H16 { w_off }
        };

        let b_off = lin.b.as_ref().map(|bias| {
            self.alloc_bytes(n_out * 4, |dst| {
                for r in 0..n_out {
                    let mut bv = bias[src_row(r)];
                    if let Some((pref, p_mul)) = row_scale_prefix
                        && r < pref
                    {
                        bv *= p_mul;
                    }
                    dst[r * 4..(r + 1) * 4].copy_from_slice(&bv.to_le_bytes());
                }
            })
        });

        GpuLinear {
            fmt,
            b_off,
            n_in: n_in as u32,
            n_out: n_out as u32,
        }
    }
}

#[derive(Clone, Copy, Default)]
struct ScratchSlice {
    offset: u64,
}

#[derive(Default)]
struct ScratchNeeds {
    feats: usize,
    tmp_a: usize,
    tmp_b: usize,
    im2col: usize,
    act_a: usize,
    act_b: usize,
    stack_y: usize,
    layer_orig: usize,
    attn_w: usize,
    work1: usize,
    work2: usize,
    work3: usize,
    wm: usize,
    g_out: usize,
    full_out: usize,
    enc_out: usize,
    proj_out: usize,
    pe_buf: usize,
}

struct ScratchArena {
    slab: Option<MetalBuffer>,
    feats: ScratchSlice,
    tmp_a: ScratchSlice,
    tmp_b: ScratchSlice,
    im2col: ScratchSlice,
    act_a: ScratchSlice,
    act_b: ScratchSlice,
    stack_y: ScratchSlice,
    layer_orig: ScratchSlice,
    attn_w: ScratchSlice,
    work1: ScratchSlice,
    work2: ScratchSlice,
    work3: ScratchSlice,
    wm: ScratchSlice,
    g_out: ScratchSlice,
    full_out: ScratchSlice,
    enc_out: ScratchSlice,
    proj_out: ScratchSlice,
    pe_buf: ScratchSlice,
}

impl ScratchArena {
    fn new() -> Self {
        Self {
            slab: None,
            feats: ScratchSlice::default(),
            tmp_a: ScratchSlice::default(),
            tmp_b: ScratchSlice::default(),
            im2col: ScratchSlice::default(),
            act_a: ScratchSlice::default(),
            act_b: ScratchSlice::default(),
            stack_y: ScratchSlice::default(),
            layer_orig: ScratchSlice::default(),
            attn_w: ScratchSlice::default(),
            work1: ScratchSlice::default(),
            work2: ScratchSlice::default(),
            work3: ScratchSlice::default(),
            wm: ScratchSlice::default(),
            g_out: ScratchSlice::default(),
            full_out: ScratchSlice::default(),
            enc_out: ScratchSlice::default(),
            proj_out: ScratchSlice::default(),
            pe_buf: ScratchSlice::default(),
        }
    }

    #[inline]
    fn alloc_slice(cursor: &mut u64, floats: usize) -> Result<ScratchSlice, MetalError> {
        let bytes = (floats.max(4) as u64)
            .checked_mul(4)
            .ok_or_else(|| MetalError {
                code: -1,
                message: format!("scratch buffer size overflow for {floats} floats"),
            })?;
        let aligned = (*cursor + 255) & !255;
        *cursor = aligned.checked_add(bytes).ok_or_else(|| MetalError {
            code: -1,
            message: "scratch slab offset overflow".to_owned(),
        })?;
        Ok(ScratchSlice { offset: aligned })
    }

    fn layout(
        &mut self,
        dev: &MetalDevice,
        needs: &ScratchNeeds,
        exact: bool,
    ) -> Result<(), MetalError> {
        let mut cursor = 0u64;
        self.feats = Self::alloc_slice(&mut cursor, needs.feats)?;
        self.tmp_a = Self::alloc_slice(&mut cursor, needs.tmp_a)?;
        self.tmp_b = Self::alloc_slice(&mut cursor, needs.tmp_b)?;
        self.act_a = Self::alloc_slice(&mut cursor, needs.act_a)?;
        self.act_b = Self::alloc_slice(&mut cursor, needs.act_b)?;
        self.stack_y = Self::alloc_slice(&mut cursor, needs.stack_y)?;
        self.layer_orig = Self::alloc_slice(&mut cursor, needs.layer_orig)?;

        // Phase 1 `im2col` (`pw1` hidden tensor) is dead before Stack 0 begins in both Zipformer
        // and Zapformer, so alias it against Phase 2 `{attn_w, work1, work2, work3}`.
        let phase2_base = (cursor + 255) & !255;
        let mut im2col_cursor = phase2_base;
        self.im2col = Self::alloc_slice(&mut im2col_cursor, needs.im2col)?;
        let mut p2_cursor = phase2_base;
        self.attn_w = Self::alloc_slice(&mut p2_cursor, needs.attn_w)?;
        self.work1 = Self::alloc_slice(&mut p2_cursor, needs.work1)?;
        self.work2 = Self::alloc_slice(&mut p2_cursor, needs.work2)?;
        self.work3 = Self::alloc_slice(&mut p2_cursor, needs.work3)?;
        cursor = im2col_cursor.max(p2_cursor);

        // Dedicated non-aliased `wm` and `g_out` slices for Zapformer Phase 2 so `ja.tzf`
        // never aliases live buffers.
        self.wm = Self::alloc_slice(&mut cursor, needs.wm)?;
        self.g_out = Self::alloc_slice(&mut cursor, needs.g_out)?;
        self.full_out = Self::alloc_slice(&mut cursor, needs.full_out)?;
        self.enc_out = Self::alloc_slice(&mut cursor, needs.enc_out)?;
        self.proj_out = Self::alloc_slice(&mut cursor, needs.proj_out)?;
        self.pe_buf = Self::alloc_slice(&mut cursor, needs.pe_buf)?;

        let total_bytes = (cursor + 4095) & !4095;
        let realloc = match &self.slab {
            Some(buf) => buf.len_bytes() < total_bytes,
            None => true,
        };
        if realloc {
            let alloc_bytes = if exact {
                total_bytes.max(4096)
            } else if total_bytes <= 1024 * 1024 {
                total_bytes.next_power_of_two().max(4096)
            } else {
                let padded = total_bytes.saturating_add(total_bytes / 4);
                (padded.saturating_add(65535)) & !65535
            };
            self.slab = Some(dev.alloc(alloc_bytes)?);
        }
        Ok(())
    }

    fn trim_oversized(&mut self, dev: &MetalDevice) {
        if let Some(buf) = &self.slab
            && buf.len_bytes() > MAX_RETAINED_SCRATCH_BYTES
        {
            self.slab = dev.alloc(32 * 1024 * 1024).ok();
        }
    }
}

// =============================================================================================
// Zipformer2 (`arch=0`) Metal Encoder
// =============================================================================================

#[derive(Clone, Copy)]
struct GpuBiasNorm {
    bias_off: u64,
    scale_bits: u32,
}

#[derive(Clone, Copy)]
struct GpuFfn {
    inp: GpuLinear,
    out: GpuLinear,
}

#[derive(Clone, Copy)]
struct GpuNonlin {
    inp: GpuLinear,
    out: GpuLinear,
    hid: u32,
}

#[derive(Clone, Copy)]
struct GpuSelfAttn {
    inp: GpuLinear,
    out: GpuLinear,
    heads: u32,
    vd: u32,
}

#[derive(Clone, Copy)]
struct GpuConv {
    inp: GpuLinear,
    inp_glu_interleaved: bool,
    causal_w_off: u64,
    causal_b_off: u64,
    chunk_w_off: u64,
    chunk_b_off: u64,
    scale_off: u64,
    out: GpuLinear,
    dim: u32,
    kernel: u32,
}

struct GpuLayer {
    attn_in: GpuLinear,
    attn_pos: GpuLinear,
    static_pos_h16_off: Option<u64>,
    static_max_lag: usize,
    heads: u32,
    qd: u32,
    pd: u32,
    ff1: GpuFfn,
    ff2: GpuFfn,
    ff3: GpuFfn,
    nonlin: GpuNonlin,
    sa1: GpuSelfAttn,
    sa2: GpuSelfAttn,
    conv1: GpuConv,
    conv2: GpuConv,
    norm: GpuBiasNorm,
    bypass_off: u64,
    bypass_mid_off: u64,
}

struct GpuStack {
    layers: Vec<GpuLayer>,
    dim: u32,
    ds: u32,
    down_off: u64,
    combine_off: u64,
}

struct GpuEmbed {
    c0: GpuLinear,
    c1: GpuLinear,
    c2: GpuLinear,
    embed_h16: bool,
    dw_w_off: u64,
    dw_b_off: u64,
    pw1: GpuLinear,
    pw2: GpuLinear,
    out: GpuLinear,
    norm: GpuBiasNorm,
}

pub struct MetalZipformerEncoder {
    rt: Arc<MetalRuntime>,
    weights: MetalBuffer,
    embed: GpuEmbed,
    stacks: Vec<GpuStack>,
    stack_pieces: Vec<Vec<(u32, u32, u32)>>,
    out_dim: u32,
    out_down_off: u64,
    out_down_len: u32,
    lang_vec_offs: Vec<u64>,
    joiner_enc: Option<GpuLinear>,
    pos_dim: usize,
    max_stack_dim: usize,
    max_layer_work1_per_frame: usize,
    max_layer_work2_per_frame: usize,
    max_layer_work3_per_frame: usize,
    max_attn_heads_div_ds2: Vec<(usize, usize)>,
}

impl MetalZipformerEncoder {
    pub fn from_models(models: &tinyasr::Models) -> Result<Self, String> {
        let rt = MetalRuntime::shared().ok_or_else(|| "Metal device unavailable".to_owned())?;
        let view = models
            .zipformer_view()
            .ok_or_else(|| "model is not a Zipformer2 encoder".to_owned())?;
        Self::from_view(rt, &view)
    }

    fn from_view(rt: Arc<MetalRuntime>, view: &ZipformerView<'_>) -> Result<Self, String> {
        if view.stacks.is_empty() || view.out_down.is_empty() {
            return Err("ZipformerView has empty stacks or out_down".to_owned());
        }
        let c3 = C3 as usize;
        if view.embed.c0.k() != 9
            || view.embed.c0.b.is_none()
            || view.embed.c1.k() != 9 * view.embed.c0.n()
            || view.embed.c2.k() != 9 * view.embed.c1.n()
            || view.embed.c2.n() != c3
            || view.embed.dw_w.len() != 49 * c3
            || view.embed.dw_b.len() != c3
            || view.embed.pw1.k() != c3
            || view.embed.pw2.k() != view.embed.pw1.n()
            || view.embed.pw2.n() != c3
            || view.embed.out.k() != (FW as usize) * c3
            || view.embed.norm.bias.len() != view.embed.out.n()
        {
            return Err("unexpected Zipformer embed tensor shapes".to_owned());
        }

        // Precompute channel-major 7x7 dw_w (24.5 KB) and static projected pos tables (~0.6 MiB total)
        let mut dw_w_cm = vec![0.0f32; c3 * 49];
        for tap in 0..49 {
            for ch in 0..c3 {
                dw_w_cm[ch * 49 + tap] = view.embed.dw_w[tap * c3 + ch];
            }
        }
        let mut pe_by_ds: HashMap<usize, (usize, Vec<f32>)> = HashMap::new();
        for st in &view.stacks {
            if st.dim == 0 || st.ds == 0 {
                return Err("invalid stack dim or ds".to_owned());
            }
            pe_by_ds.entry(st.ds).or_insert_with(|| {
                let max_lag = STATIC_MAX_TC.div_ceil(st.ds);
                let pe = tinyasr::rel_pe_table(max_lag + 1, view.pos_dim);
                (max_lag, pe)
            });
        }

        // Precompute projected static FP16 pos tables per (stack, layer)
        let mut static_pos_tables: Vec<Vec<(usize, Vec<f32>)>> = Vec::with_capacity(view.stacks.len());
        for st in &view.stacks {
            let &(max_lag, ref pe) = &pe_by_ds[&st.ds];
            let np = 2 * max_lag + 1;
            let mut st_tables = Vec::with_capacity(st.layers.len());
            for l in &st.layers {
                let proj = l.attn.pos.apply(pe, np);
                st_tables.push((max_lag, proj));
            }
            static_pos_tables.push(st_tables);
        }

        type ZipStreamedWeights = (GpuEmbed, Vec<GpuStack>, u64, Vec<u64>, GpuLinear);
        let stream_pass = |cur: &mut DirectCursor<'_>| -> Result<ZipStreamedWeights, String> {
            let id_row = |r: usize| r;
            let c0 = cur.push_kernel_linear(view.embed.c0, true, 1.0, None, id_row);
            let c1 = cur.push_kernel_linear(view.embed.c1, true, 1.0, None, id_row);
            let c2 = cur.push_kernel_linear(view.embed.c2, true, 1.0, None, id_row);
            let dw_w_off = cur.push_f32(&dw_w_cm);
            let dw_b_off = cur.push_f32(view.embed.dw_b);
            let pw1 = cur.push_kernel_linear(view.embed.pw1, true, 1.0, None, id_row);
            let pw2 = cur.push_kernel_linear(view.embed.pw2, true, 1.0, None, id_row);
            let out = cur.push_kernel_linear(view.embed.out, true, 1.0, None, id_row);
            let norm = GpuBiasNorm {
                bias_off: cur.push_f32(view.embed.norm.bias),
                scale_bits: view.embed.norm.scale.to_bits(),
            };
            let embed = GpuEmbed {
                c0,
                c1,
                c2,
                embed_h16: true,
                dw_w_off,
                dw_b_off,
                pw1,
                pw2,
                out,
                norm,
            };

            let push_ffn = |cur: &mut DirectCursor<'_>, f: &ZipFfnView<'_>| GpuFfn {
                inp: cur.push_kernel_linear(f.inp, false, 1.0, None, id_row),
                out: cur.push_kernel_linear(f.out, false, 1.0, None, id_row),
            };
            let push_nonlin = |cur: &mut DirectCursor<'_>, n: &ZipNonlinView<'_>| GpuNonlin {
                inp: cur.push_kernel_linear(n.inp, false, 1.0, None, id_row),
                out: cur.push_kernel_linear(n.out, false, 1.0, None, id_row),
                hid: n.hid as u32,
            };
            let push_sa = |cur: &mut DirectCursor<'_>, s: &ZipSelfAttnView<'_>| -> Result<GpuSelfAttn, String> {
                if s.heads == 0 || !s.inp.n().is_multiple_of(s.heads) || s.out.k() != s.inp.n() {
                    return Err("invalid self_attn shape".to_owned());
                }
                Ok(GpuSelfAttn {
                    inp: cur.push_kernel_linear(s.inp, false, 1.0, None, id_row),
                    out: cur.push_kernel_linear(s.out, false, 1.0, None, id_row),
                    heads: s.heads as u32,
                    vd: (s.inp.n() / s.heads) as u32,
                })
            };
            let push_conv = |cur: &mut DirectCursor<'_>, c: &ZipConvView<'_>| -> Result<GpuConv, String> {
                let d = c.dim;
                let k = c.kernel;
                let half = k / 2 + 1;
                if d == 0 || k == 0 || c.inp.n() != 2 * d || c.out.k() != d || c.out.n() != d {
                    return Err("unexpected conv shape".to_owned());
                }
                let causal_w_off = cur.alloc_bytes(d * half * 4, |dst| {
                    for u in 0..half {
                        for ch in 0..d {
                            let idx = (ch * half + u) * 4;
                            dst[idx..idx + 4].copy_from_slice(&c.causal_w[u * d + ch].to_le_bytes());
                        }
                    }
                });
                let causal_b_off = cur.push_f32(c.causal_b);
                let chunk_w_off = cur.alloc_bytes(d * k * 4, |dst| {
                    for u in 0..k {
                        for ch in 0..d {
                            let idx = (ch * k + u) * 4;
                            dst[idx..idx + 4].copy_from_slice(&c.chunk_w[u * d + ch].to_le_bytes());
                        }
                    }
                });
                let chunk_b_off = cur.push_f32(c.chunk_b);
                let scale_off = cur.alloc_bytes(2 * d * k * 4, |dst| {
                    for side in 0..2 {
                        for u in 0..k {
                            for ch in 0..d {
                                let idx = ((side * d + ch) * k + u) * 4;
                                dst[idx..idx + 4]
                                    .copy_from_slice(&c.scale[(side * k + u) * d + ch].to_le_bytes());
                            }
                        }
                    }
                });
                // Interleave value row `ch` and gate row `d + ch` so `FC_ACT = 5` fuses GLU inside matmul!
                let glu_perm = |r: usize| if r & 1 == 0 { r >> 1 } else { d + (r >> 1) };
                Ok(GpuConv {
                    inp: cur.push_kernel_linear(c.inp, false, 1.0, None, glu_perm),
                    inp_glu_interleaved: true,
                    causal_w_off,
                    causal_b_off,
                    chunk_w_off,
                    chunk_b_off,
                    scale_off,
                    out: cur.push_kernel_linear(c.out, false, 1.0, None, id_row),
                    dim: d as u32,
                    kernel: k as u32,
                })
            };

            let mut stacks = Vec::with_capacity(view.stacks.len());
            for (s_idx, st) in view.stacks.iter().enumerate() {
                if st.ds > 1 && (st.down.len() != st.ds || st.combine.len() != st.dim) {
                    return Err("invalid stack downsample/combine lens".to_owned());
                }
                let mut layers = Vec::with_capacity(st.layers.len());
                for (l_idx, l) in st.layers.iter().enumerate() {
                    let (h, qd, pd) = (l.attn.heads, l.attn.qd, l.attn.pd);
                    if h == 0
                        || l.attn.in_proj.n() != h * (2 * qd + pd)
                        || l.attn.pos.k() != view.pos_dim
                        || l.attn.pos.n() != h * pd
                    {
                        return Err("unexpected ZipLayer attn shape".to_owned());
                    }
                    let &(max_lag, ref proj_pe) = &static_pos_tables[s_idx][l_idx];
                    let static_pos_h16_off = Some(cur.push_f32_as_h16(proj_pe));
                    layers.push(GpuLayer {
                        attn_in: cur.push_kernel_linear(l.attn.in_proj, false, 1.0, None, id_row),
                        attn_pos: cur.push_kernel_linear(l.attn.pos, false, 1.0, None, id_row),
                        static_pos_h16_off,
                        static_max_lag: max_lag,
                        heads: h as u32,
                        qd: qd as u32,
                        pd: pd as u32,
                        ff1: push_ffn(cur, &l.ff1),
                        ff2: push_ffn(cur, &l.ff2),
                        ff3: push_ffn(cur, &l.ff3),
                        nonlin: push_nonlin(cur, &l.nonlin),
                        sa1: push_sa(cur, &l.sa1)?,
                        sa2: push_sa(cur, &l.sa2)?,
                        conv1: push_conv(cur, &l.conv1)?,
                        conv2: push_conv(cur, &l.conv2)?,
                        norm: GpuBiasNorm {
                            bias_off: cur.push_f32(l.norm.bias),
                            scale_bits: l.norm.scale.to_bits(),
                        },
                        bypass_off: cur.push_f32(l.bypass),
                        bypass_mid_off: cur.push_f32(l.bypass_mid),
                    });
                }
                stacks.push(GpuStack {
                    layers,
                    dim: st.dim as u32,
                    ds: st.ds as u32,
                    down_off: cur.push_f32(st.down),
                    combine_off: cur.push_f32(st.combine),
                });
            }

            let out_down_off = cur.push_f32(view.out_down);
            let mut lang_vec_offs = Vec::with_capacity(view.lang_vec.len());
            for lv in view.lang_vec {
                if lv.len() != embed.out.n_out as usize {
                    return Err("lang_vec len mismatch".to_owned());
                }
                lang_vec_offs.push(cur.push_f32(lv));
            }
            let joiner_enc = cur.push_kernel_linear(view.joiner_enc, false, 1.0, None, id_row);
            Ok((embed, stacks, out_down_off, lang_vec_offs, joiner_enc))
        };

        // Pass 1: exact byte size without staging Vec<f32>
        let mut sizing = DirectCursor::sizing();
        let _ = stream_pass(&mut sizing)?;
        let total_bytes = sizing.off.max(16) as u64;

        // Pass 2: stream directly into `MTLBuffer.contents`
        let mut weights = rt
            .dev
            .alloc(total_bytes)
            .map_err(|e| format!("alloc Metal weights: {e}"))?;
        let (embed, stacks, out_down_off, lang_vec_offs, joiner_enc) = {
            let dst = weights
                .as_mut_bytes()
                .map_err(|e| format!("map Metal weights: {e}"))?;
            let mut writer = DirectCursor::writing(dst);
            stream_pass(&mut writer)?
        };
        drop(static_pos_tables);
        drop(pe_by_ds);

        Self::finish_init(
            rt,
            weights,
            embed,
            stacks,
            out_down_off,
            view.out_down.len() as u32,
            lang_vec_offs,
            Some(joiner_enc),
            view.pos_dim,
        )
    }

    #[cfg(all(test, target_os = "macos"))]
    pub fn from_spec(rt: Arc<MetalRuntime>, spec: ZipformerEncoderSpec) -> Result<Self, String> {
        if spec.stacks.is_empty() {
            return Err("ZipformerEncoderSpec has no stacks".to_owned());
        }
        if spec.out_down.is_empty() {
            return Err("ZipformerEncoderSpec has empty out_down".to_owned());
        }
        let mut wb = WeightBuilder::new();
        if spec.embed.c0.n_in != 9 || spec.embed.c0.b.is_none() {
            return Err("unexpected embed.c0 shape".to_owned());
        }
        let c0 = wb.push_linear(&spec.embed.c0, false)?;
        if spec.embed.c1.n_in != 9 * spec.embed.c0.n_out {
            return Err("unexpected embed.c1 shape".to_owned());
        }
        let c1 = wb.push_linear(&spec.embed.c1, true)?;
        if spec.embed.c2.n_in != 9 * spec.embed.c1.n_out || spec.embed.c2.n_out != C3 as usize {
            return Err("unexpected embed.c2 shape".to_owned());
        }
        let c2 = wb.push_linear(&spec.embed.c2, true)?;
        let c3 = C3 as usize;
        if spec.embed.dw_w.len() != 49 * c3 || spec.embed.dw_b.len() != c3 {
            return Err("unexpected ConvNeXt depthwise weight shape".to_owned());
        }
        let mut dw_w_cm = vec![0.0f32; c3 * 49];
        for tap in 0..49 {
            for ch in 0..c3 {
                dw_w_cm[ch * 49 + tap] = spec.embed.dw_w[tap * c3 + ch];
            }
        }
        let dw_w_off = wb.push(&dw_w_cm);
        let dw_b_off = wb.push(&spec.embed.dw_b);
        if spec.embed.pw1.n_in != c3
            || spec.embed.pw2.n_in != spec.embed.pw1.n_out
            || spec.embed.pw2.n_out != c3
            || spec.embed.out.n_in != (FW as usize) * c3
            || spec.embed.norm.bias.len() != spec.embed.out.n_out
        {
            return Err("unexpected embed ConvNeXt/out shape".to_owned());
        }
        let pw1 = wb.push_linear(&spec.embed.pw1, true)?;
        let pw2 = wb.push_linear(&spec.embed.pw2, true)?;
        let out = wb.push_linear(&spec.embed.out, true)?;
        let norm = wb.push_biasnorm(&spec.embed.norm);
        let embed = GpuEmbed {
            c0,
            c1,
            c2,
            embed_h16: false,
            dw_w_off,
            dw_b_off,
            pw1,
            pw2,
            out,
            norm,
        };
        let mut stacks = Vec::with_capacity(spec.stacks.len());
        for st in &spec.stacks {
            stacks.push(wb.push_stack(st, spec.pos_dim)?);
        }
        let out_down_off = wb.push(&spec.out_down);
        let out_down_len = spec.out_down.len() as u32;
        let mut lang_vec_offs = Vec::with_capacity(spec.lang_vec.len());
        for lv in &spec.lang_vec {
            if lv.len() != embed.out.n_out as usize {
                return Err("lang_vec len mismatch".to_owned());
            }
            lang_vec_offs.push(wb.push(lv));
        }
        let weights = rt
            .dev
            .alloc((wb.data.len() * 4) as u64)
            .map_err(|e| format!("alloc Metal weights: {e}"))?;
        weights
            .write_f32(0, &wb.data)
            .map_err(|e| format!("upload Metal weights: {e}"))?;
        Self::finish_init(
            rt,
            weights,
            embed,
            stacks,
            out_down_off,
            out_down_len,
            lang_vec_offs,
            None,
            spec.pos_dim,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn finish_init(
        rt: Arc<MetalRuntime>,
        weights: MetalBuffer,
        embed: GpuEmbed,
        stacks: Vec<GpuStack>,
        out_down_off: u64,
        out_down_len: u32,
        lang_vec_offs: Vec<u64>,
        joiner_enc: Option<GpuLinear>,
        pos_dim: usize,
    ) -> Result<Self, String> {
        let mut max_stack_dim = embed.out.n_out as usize;
        let mut max_w1 = 0usize;
        let mut max_w2 = 0usize;
        let mut max_w3 = 0usize;
        let mut max_attn_heads_div_ds2 = Vec::with_capacity(stacks.len());

        for gs in &stacks {
            max_stack_dim = max_stack_dim.max(gs.dim as usize);
            let mut max_h = 0usize;
            for l in &gs.layers {
                max_h = max_h.max(l.heads as usize);
                let attn_y = l.attn_in.n_out as usize;
                let ff_max = (l.ff1.inp.n_out as usize)
                    .max(l.ff2.inp.n_out as usize)
                    .max(l.ff3.inp.n_out as usize);
                let nl_z = l.nonlin.inp.n_out as usize;
                let sa_v = (l.sa1.inp.n_out as usize).max(l.sa2.inp.n_out as usize);
                let conv_z = (l.conv1.inp.n_out as usize).max(l.conv2.inp.n_out as usize);
                max_w1 = max_w1
                    .max(attn_y)
                    .max(ff_max)
                    .max(nl_z)
                    .max(sa_v)
                    .max(conv_z);
                let pos_w = (l.attn_pos.n_out as usize) * 2;
                let nl_hid = l.nonlin.hid as usize;
                max_w2 = max_w2
                    .max(pos_w)
                    .max(nl_hid)
                    .max(sa_v)
                    .max(gs.dim as usize);
                max_w3 = max_w3.max(nl_hid).max(gs.dim as usize);
            }
            max_attn_heads_div_ds2.push((max_h, gs.ds as usize));
        }

        let last = stacks.len() - 1;
        let mut pieces = vec![(last, 0u32, stacks[last].dim)];
        let mut out_dim = stacks[last].dim;
        for i in (0..last).rev() {
            let d = stacks[i].dim;
            if d > out_dim {
                pieces.push((i, out_dim, d));
                out_dim = d;
            }
        }
        let mut stack_pieces = vec![Vec::new(); stacks.len()];
        let mut dst_o0 = 0u32;
        for &(s, a, b) in &pieces {
            let len = b - a;
            stack_pieces[s].push((a, len, dst_o0));
            dst_o0 += len;
        }

        Ok(Self {
            rt,
            weights,
            embed,
            stacks,
            stack_pieces,
            out_dim,
            out_down_off,
            out_down_len,
            lang_vec_offs,
            joiner_enc,
            pos_dim,
            max_stack_dim,
            max_layer_work1_per_frame: max_w1,
            max_layer_work2_per_frame: max_w2,
            max_layer_work3_per_frame: max_w3,
            max_attn_heads_div_ds2,
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn encode_mm(
        &self,
        batch: &CommandBatch,
        lin: &GpuLinear,
        x: &MetalBuffer,
        x_off: u64,
        y: &MetalBuffer,
        y_off: u64,
        rows: u32,
        act: u32,
        add: bool,
    ) -> Result<(), MetalError> {
        lin.encode(&self.rt, &self.weights, batch, x, x_off, y, y_off, rows, act, add)
    }

    fn encode_ffn(
        &self,
        batch: &CommandBatch,
        ffn: &GpuFfn,
        slab: &MetalBuffer,
        cur_off: u64,
        work1_off: u64,
        t: u32,
    ) -> Result<(), MetalError> {
        self.encode_mm(batch, &ffn.inp, slab, cur_off, slab, work1_off, t, 1, false)?;
        self.encode_mm(batch, &ffn.out, slab, work1_off, slab, cur_off, t, 0, true)
    }

    #[allow(clippy::too_many_arguments)]
    fn encode_self_attn(
        &self,
        batch: &CommandBatch,
        sa: &GpuSelfAttn,
        slab: &MetalBuffer,
        cur_off: u64,
        attn_w_off: u64,
        work1_off: u64,
        work2_off: u64,
        t: u32,
    ) -> Result<(), MetalError> {
        self.encode_mm(batch, &sa.inp, slab, cur_off, slab, work1_off, t, 0, false)?;
        let vdim = sa.heads * sa.vd;
        let params = [
            t,
            sa.vd,
            t,
            t,
            vdim,
            vdim,
            t * t,
            sa.vd,
            sa.vd,
            0,
            0,
            0,
            0,
            0,
            sa.heads,
        ];
        if sa.vd <= 16 {
            batch.set_pipeline(&self.rt.bmm16)?;
            batch.set_buffer(0, slab, attn_w_off)?;
            batch.set_buffer(1, slab, work1_off)?;
            batch.set_buffer(2, slab, work2_off)?;
            batch.set_u32s(15, &params)?;
            batch.dispatch([1, t.div_ceil(64), sa.heads], [256, 1, 1])?;
        } else {
            batch.set_pipeline(&self.rt.bmm_apply)?;
            batch.set_buffer(0, slab, attn_w_off)?;
            batch.set_buffer(1, slab, work1_off)?;
            batch.set_buffer(2, slab, work2_off)?;
            batch.set_u32s(15, &params)?;
            batch.dispatch(
                [sa.vd.div_ceil(64), t.div_ceil(64), sa.heads],
                [256, 1, 1],
            )?;
        }
        self.encode_mm(batch, &sa.out, slab, work2_off, slab, cur_off, t, 0, true)
    }

    #[allow(clippy::too_many_arguments)]
    fn encode_conv(
        &self,
        batch: &CommandBatch,
        conv: &GpuConv,
        slab: &MetalBuffer,
        cur_off: u64,
        work1_off: u64,
        work2_off: u64,
        work3_off: u64,
        t: u32,
    ) -> Result<(), MetalError> {
        let n = t * conv.dim;
        if conv.inp_glu_interleaved {
            // Fused matmul + GLU directly into `work2` (`FC_ACT = 5`)!
            self.encode_mm(batch, &conv.inp, slab, cur_off, slab, work2_off, t, 5, false)?;
        } else {
            self.encode_mm(batch, &conv.inp, slab, cur_off, slab, work1_off, t, 0, false)?;
            let glu = self.rt.dev.pipeline(&self.rt.lib, "glu", &[])?;
            batch.set_pipeline(&glu)?;
            batch.set_buffer(0, slab, work1_off)?;
            batch.set_buffer(1, slab, work2_off)?;
            batch.set_u32s(15, &[n, conv.dim])?;
            batch.dispatch([n.div_ceil(256), 1, 1], [256, 1, 1])?;
        }

        batch.set_pipeline(&self.rt.conv_dw)?;
        batch.set_buffer(0, slab, work2_off)?;
        batch.set_buffer(1, &self.weights, conv.causal_w_off)?;
        batch.set_buffer(2, &self.weights, conv.causal_b_off)?;
        batch.set_buffer(3, &self.weights, conv.chunk_w_off)?;
        batch.set_buffer(4, &self.weights, conv.chunk_b_off)?;
        batch.set_buffer(5, &self.weights, conv.scale_off)?;
        batch.set_buffer(6, slab, work3_off)?;
        batch.set_u32s(15, &[t, conv.dim, conv.kernel])?;
        batch.dispatch([n.div_ceil(256), 1, 1], [256, 1, 1])?;

        self.encode_mm(batch, &conv.out, slab, work3_off, slab, cur_off, t, 0, true)
    }

    fn run_gpu(
        &self,
        feats: &[f32],
        t: usize,
        lang: usize,
        need_enc: bool,
        want_proj: bool,
    ) -> Result<EncodedTurn, MetalError> {
        let t_u = t as u32;
        let t0 = t_u - 2;
        let f0 = 80u32;
        let t1 = (t0 - 3) / 2 + 1;
        let f1 = (f0 - 3) / 2 + 1; // 39
        let tc = t1 - 2;
        let f2 = (f1 - 3) / 2 + 1; // 19
        debug_assert_eq!(f2, FW);
        let tc_usize = tc as usize;
        let t_out = tc_usize.div_ceil(self.out_down_len as usize);

        // Only allocate/upload dynamic `rel_pe_table` when `dt > static_max_lag + 1` (>30.7 s single segment)
        // or when built via legacy `from_spec`.
        let mut pe_offsets: HashMap<usize, u64> = HashMap::new();
        let mut pe_staging: Vec<f32> = Vec::new();
        for st in &self.stacks {
            let dt = tc_usize.div_ceil(st.ds as usize);
            let needs_dyn = st
                .layers
                .iter()
                .any(|l| l.static_pos_h16_off.is_none() || dt > l.static_max_lag + 1);
            if needs_dyn {
                pe_offsets.entry(dt).or_insert_with(|| {
                    let rem = pe_staging.len() & 3;
                    if rem != 0 {
                        pe_staging.resize(pe_staging.len() + (4 - rem), 0.0);
                    }
                    let off = (pe_staging.len() * 4) as u64;
                    let table = tinyasr::rel_pe_table(dt, self.pos_dim);
                    pe_staging.extend_from_slice(&table);
                    off
                });
            }
        }

        let mut arena = self.rt.arena.lock().unwrap_or_else(|e| e.into_inner());
        let dev = &self.rt.dev;

        let need_tmp_a = ((t0 * f0 * self.embed.c0.n_out) as usize).max((tc * FW * C3) as usize);
        let need_tmp_b = ((t1 * f1 * self.embed.c1.n_out) as usize).max((tc * FW * C3) as usize);
        let need_im2col = if self.embed.embed_h16 {
            (tc * FW * self.embed.pw1.n_out) as usize
        } else {
            ((t1 * f1 * 9 * self.embed.c0.n_out) as usize)
                .max((tc * FW * 9 * self.embed.c1.n_out) as usize)
                .max((tc * FW * self.embed.pw1.n_out) as usize)
        };
        let need_act = tc_usize * self.max_stack_dim;
        let need_attn_w = self
            .max_attn_heads_div_ds2
            .iter()
            .map(|&(h, ds)| {
                let dt = tc_usize.div_ceil(ds);
                h * dt * dt
            })
            .max()
            .unwrap_or(1);
        let do_proj = want_proj && self.joiner_enc.is_some();
        let jdim = self.joiner_enc.map_or(0, |j| j.n_out as usize);

        let needs = ScratchNeeds {
            feats: t * 80,
            tmp_a: need_tmp_a,
            tmp_b: need_tmp_b,
            im2col: need_im2col,
            act_a: need_act,
            act_b: need_act,
            stack_y: need_act,
            layer_orig: need_act,
            attn_w: need_attn_w,
            work1: tc_usize * self.max_layer_work1_per_frame,
            work2: tc_usize * self.max_layer_work2_per_frame,
            work3: tc_usize * self.max_layer_work3_per_frame,
            wm: 0,
            g_out: 0,
            full_out: tc_usize * self.out_dim as usize,
            enc_out: t_out * self.out_dim as usize,
            proj_out: if do_proj { t_out * jdim } else { 0 },
            pe_buf: pe_staging.len(),
        };
        arena.layout(dev, &needs, false)?;

        let slab = arena.slab.as_ref().unwrap();
        let feats_off = arena.feats.offset;
        let tmp_a_off = arena.tmp_a.offset;
        let tmp_b_off = arena.tmp_b.offset;
        let im2col_off = arena.im2col.offset;
        let act_a_off = arena.act_a.offset;
        let act_b_off = arena.act_b.offset;
        let stack_y_off = arena.stack_y.offset;
        let layer_orig_off = arena.layer_orig.offset;
        let attn_w_off = arena.attn_w.offset;
        let work1_off = arena.work1.offset;
        let work2_off = arena.work2.offset;
        let work3_off = arena.work3.offset;
        let full_out_off = arena.full_out.offset;
        let enc_out_off = arena.enc_out.offset;
        let proj_out_off = arena.proj_out.offset;
        let pe_buf_off = arena.pe_buf.offset;

        slab.write_f32(feats_off, &feats[..t * 80])?;
        if !pe_staging.is_empty() {
            slab.write_f32(pe_buf_off, &pe_staging)?;
        }

        let batch = dev.begin_batch()?;

        // 1. Front-end
        let c0_n = t0 * f0 * self.embed.c0.n_out;
        if let GpuWeightFormat::H16 { w_off: c0_w } = self.embed.c0.fmt {
            batch.set_pipeline(&self.rt.conv3_h16_swoosh_r)?;
            batch.set_buffer(0, slab, feats_off)?;
            batch.set_buffer(1, &self.weights, c0_w)?;
            batch.set_buffer(2, &self.weights, self.embed.c0.b_off.unwrap_or(0))?;
            batch.set_buffer(3, slab, tmp_a_off)?;
            batch.set_u32s(15, &[t0, f0, self.embed.c0.n_out, 1, 80, 1, 1, 1])?;
            batch.dispatch([c0_n.div_ceil(256), 1, 1], [256, 1, 1])?;
        }
        #[cfg(all(test, target_os = "macos"))]
        if let GpuWeightFormat::F32 { w_off: c0_w } = self.embed.c0.fmt {
            let conv3 = dev.pipeline(&self.rt.lib, "conv3", &[])?;
            batch.set_pipeline(&conv3)?;
            batch.set_buffer(0, slab, feats_off)?;
            batch.set_buffer(1, &self.weights, c0_w)?;
            batch.set_buffer(2, &self.weights, self.embed.c0.b_off.unwrap_or(0))?;
            batch.set_buffer(3, slab, tmp_a_off)?;
            batch.set_u32s(15, &[t0, f0, self.embed.c0.n_out, 1, 80, 1, 1, 1])?;
            batch.dispatch([c0_n.div_ceil(256), 1, 1], [256, 1, 1])?;
        }

        // c1 & c2: fused `conv3_mm_h16` when H16, eliminating `im2col3` dispatches!
        if let (
            GpuWeightFormat::H16 { w_off: c1_w },
            GpuWeightFormat::H16 { w_off: c2_w },
        ) = (self.embed.c1.fmt, self.embed.c2.fmt)
        {
            batch.set_pipeline(&self.rt.conv3_mm_h16_swoosh_r)?;
            batch.set_buffer(0, &self.weights, c1_w)?;
            batch.set_buffer(1, slab, tmp_a_off)?;
            batch.set_buffer(2, slab, tmp_b_off)?;
            batch.set_buffer(3, &self.weights, self.embed.c1.b_off.unwrap_or(0))?;
            batch.set_u32s(
                15,
                &[
                    t1,
                    f1,
                    self.embed.c0.n_out,
                    f0,
                    2,
                    2,
                    0,
                    self.embed.c1.n_out,
                ],
            )?;
            batch.dispatch(
                [self.embed.c1.n_out.div_ceil(64), (t1 * f1).div_ceil(64), 1],
                [256, 1, 1],
            )?;

            batch.set_pipeline(&self.rt.conv3_mm_h16_swoosh_r)?;
            batch.set_buffer(0, &self.weights, c2_w)?;
            batch.set_buffer(1, slab, tmp_b_off)?;
            batch.set_buffer(2, slab, tmp_a_off)?;
            batch.set_buffer(3, &self.weights, self.embed.c2.b_off.unwrap_or(0))?;
            batch.set_u32s(
                15,
                &[
                    tc,
                    FW,
                    self.embed.c1.n_out,
                    f1,
                    1,
                    2,
                    0,
                    self.embed.c2.n_out,
                ],
            )?;
            batch.dispatch(
                [self.embed.c2.n_out.div_ceil(64), (tc * FW).div_ceil(64), 1],
                [256, 1, 1],
            )?;
        } else {
            let im2col_pipe = dev.pipeline(&self.rt.lib, "im2col3", &[])?;
            let c1_im_n = t1 * f1 * 9 * self.embed.c0.n_out;
            batch.set_pipeline(&im2col_pipe)?;
            batch.set_buffer(0, slab, tmp_a_off)?;
            batch.set_buffer(1, slab, im2col_off)?;
            batch.set_u32s(15, &[t1, f1, self.embed.c0.n_out, f0, 2, 2, 0])?;
            batch.dispatch([c1_im_n.div_ceil(256), 1, 1], [256, 1, 1])?;
            self.encode_mm(&batch, &self.embed.c1, slab, im2col_off, slab, tmp_b_off, t1 * f1, 2, false)?;

            let c2_im_n = tc * FW * 9 * self.embed.c1.n_out;
            batch.set_pipeline(&im2col_pipe)?;
            batch.set_buffer(0, slab, tmp_b_off)?;
            batch.set_buffer(1, slab, im2col_off)?;
            batch.set_u32s(15, &[tc, FW, self.embed.c1.n_out, f1, 1, 2, 0])?;
            batch.dispatch([c2_im_n.div_ceil(256), 1, 1], [256, 1, 1])?;
            self.encode_mm(&batch, &self.embed.c2, slab, im2col_off, slab, tmp_a_off, tc * FW, 2, false)?;
        }

        // ConvNeXt: dw7x4 + pw1 + pw2
        let dw_n4 = tc.div_ceil(4) * FW * C3;
        batch.set_pipeline(&self.rt.dw7x4)?;
        batch.set_buffer(0, slab, tmp_a_off)?;
        batch.set_buffer(1, &self.weights, self.embed.dw_w_off)?;
        batch.set_buffer(2, &self.weights, self.embed.dw_b_off)?;
        batch.set_buffer(3, slab, tmp_b_off)?;
        batch.set_u32s(15, &[tc, FW, C3])?;
        batch.dispatch([dw_n4.div_ceil(256), 1, 1], [256, 1, 1])?;

        self.encode_mm(&batch, &self.embed.pw1, slab, tmp_b_off, slab, im2col_off, tc * FW, 1, false)?;
        self.encode_mm(&batch, &self.embed.pw2, slab, im2col_off, slab, tmp_a_off, tc * FW, 0, true)?;

        // Embed finish: out + fused (biasnorm + lang_vec) (`mode = 2`)
        let mut cd = self.embed.out.n_out;
        let mut use_b = false;
        self.encode_mm(&batch, &self.embed.out, slab, tmp_a_off, slab, act_a_off, tc, 0, false)?;

        batch.set_pipeline(&self.rt.biasnorm)?;
        batch.set_buffer(0, slab, act_a_off)?;
        batch.set_buffer(1, &self.weights, self.embed.norm.bias_off)?;
        batch.set_buffer(2, slab, act_a_off)?;
        batch.set_buffer(3, &self.weights, self.lang_vec_offs[lang])?;
        batch.set_u32s(15, &[tc, cd, self.embed.norm.scale_bits, 2])?;
        batch.dispatch([tc, 1, 1], [32, 1, 1])?;

        // 2. Encoder stacks
        for (s_idx, st) in self.stacks.iter().enumerate() {
            if st.dim != cd {
                let (src_off, dst_off) = if use_b { (act_b_off, act_a_off) } else { (act_a_off, act_b_off) };
                let n = tc * st.dim;
                batch.set_pipeline(&self.rt.copy_cols)?;
                batch.set_buffer(0, slab, src_off)?;
                batch.set_buffer(1, slab, dst_off)?;
                batch.set_u32s(15, &[tc, cd, 0, st.dim, 0, cd.min(st.dim), st.dim])?;
                batch.dispatch([n.div_ceil(256), 1, 1], [256, 1, 1])?;
                use_b = !use_b;
                cd = st.dim;
            }
            let cur_full_off = if use_b { act_b_off } else { act_a_off };
            let dt = tc.div_ceil(st.ds);
            let dt_usize = dt as usize;

            let cur_off = if st.ds == 1 {
                cur_full_off
            } else {
                let n = dt * st.dim;
                batch.set_pipeline(&self.rt.downsample)?;
                batch.set_buffer(0, slab, cur_full_off)?;
                batch.set_buffer(1, &self.weights, st.down_off)?;
                batch.set_buffer(2, slab, stack_y_off)?;
                batch.set_u32s(15, &[n, st.dim, st.ds, tc])?;
                batch.dispatch([n.div_ceil(256), 1, 1], [256, 1, 1])?;
                stack_y_off
            };

            let d = st.dim;
            let td = dt * d;
            for layer in &st.layers {
                batch.set_pipeline(&self.rt.copy_cols)?;
                batch.set_buffer(0, slab, cur_off)?;
                batch.set_buffer(1, slab, layer_orig_off)?;
                batch.set_u32s(15, &[dt, d, 0, d, 0, d, d])?;
                batch.dispatch([td.div_ceil(256), 1, 1], [256, 1, 1])?;

                self.encode_mm(&batch, &layer.attn_in, slab, cur_off, slab, work1_off, dt, 0, false)?;
                let y_w = layer.attn_in.n_out;
                let h = layer.heads;
                let qd = layer.qd;
                let pd = layer.pd;
                let k_off = u64::from(h * qd) * 4;
                let pq_off = u64::from(2 * h * qd) * 4;
                let score_params = [
                    dt,
                    dt,
                    qd,
                    y_w,
                    y_w,
                    dt,
                    qd,
                    qd,
                    dt * dt,
                    pd,
                    y_w,
                    pd,
                    h * pd,
                    pd,
                    h,
                ];

                if let Some(pos_h16_base) = layer.static_pos_h16_off
                    && dt_usize <= layer.static_max_lag + 1
                {
                    // Static FP16 precomputed pos table: 0 attn_pos matmul!
                    let row_start = layer.static_max_lag - (dt_usize - 1);
                    let pos_byte_off = pos_h16_base + (row_start * (h as usize) * (pd as usize) * 2) as u64;
                    batch.set_pipeline(&self.rt.bmm_scores_h16)?;
                    batch.set_buffer(0, slab, work1_off)?;
                    batch.set_buffer(1, slab, work1_off + k_off)?;
                    batch.set_buffer(2, slab, attn_w_off)?;
                    batch.set_buffer(3, &self.weights, pos_byte_off)?;
                    batch.set_buffer(4, slab, work1_off + pq_off)?;
                    batch.set_u32s(15, &score_params)?;
                    batch.dispatch([dt.div_ceil(64), dt.div_ceil(64), h], [256, 1, 1])?;
                } else {
                    
                    let pe_off = pe_offsets[&dt_usize];
                    let np = 2 * dt - 1;
                    self.encode_mm(&batch, &layer.attn_pos, slab, pe_buf_off + pe_off, slab, work2_off, np, 0, false)?;
                    batch.set_pipeline(&self.rt.bmm_scores_f32)?;
                    batch.set_buffer(0, slab, work1_off)?;
                    batch.set_buffer(1, slab, work1_off + k_off)?;
                    batch.set_buffer(2, slab, attn_w_off)?;
                    batch.set_buffer(3, slab, work2_off)?;
                    batch.set_buffer(4, slab, work1_off + pq_off)?;
                    batch.set_u32s(15, &score_params)?;
                    batch.dispatch([dt.div_ceil(64), dt.div_ceil(64), h], [256, 1, 1])?;
                }

                batch.set_pipeline(&self.rt.softmax_rows)?;
                batch.set_buffer(0, slab, attn_w_off)?;
                batch.set_u32s(15, &[dt])?;
                batch.dispatch([h * dt, 1, 1], [256, 1, 1])?;

                // ff1
                self.encode_ffn(&batch, &layer.ff1, slab, cur_off, work1_off, dt)?;

                // nonlin (with `nl_mul` fused into `bmm_apply_nlmul`!)
                self.encode_mm(&batch, &layer.nonlin.inp, slab, cur_off, slab, work1_off, dt, 0, false)?;
                let nl_n = dt * layer.nonlin.hid;
                batch.set_pipeline(&self.rt.nl_gate)?;
                batch.set_buffer(0, slab, work1_off)?;
                batch.set_buffer(1, slab, work2_off)?;
                batch.set_u32s(15, &[nl_n, layer.nonlin.hid])?;
                batch.dispatch([nl_n.div_ceil(256), 1, 1], [256, 1, 1])?;

                batch.set_pipeline(&self.rt.bmm_apply_nlmul)?;
                batch.set_buffer(0, slab, attn_w_off)?;
                batch.set_buffer(1, slab, work2_off)?;
                batch.set_buffer(2, slab, work3_off)?;
                batch.set_buffer(3, slab, work1_off)?; // bound as P for fused `z[m, 2*hid + n]` multiply!
                batch.set_u32s(
                    15,
                    &[
                        dt,
                        layer.nonlin.hid,
                        dt,
                        dt,
                        layer.nonlin.hid,
                        layer.nonlin.hid,
                        0,
                        0,
                        0,
                        0,
                        0,
                        0,
                        0,
                        0,
                        1,
                    ],
                )?;
                batch.dispatch(
                    [layer.nonlin.hid.div_ceil(64), dt.div_ceil(64), 1],
                    [256, 1, 1],
                )?;

                self.encode_mm(&batch, &layer.nonlin.out, slab, work3_off, slab, cur_off, dt, 0, true)?;

                // sa1, conv1, ff2, bypass_mid, sa2, conv2, ff3
                self.encode_self_attn(&batch, &layer.sa1, slab, cur_off, attn_w_off, work1_off, work2_off, dt)?;
                self.encode_conv(&batch, &layer.conv1, slab, cur_off, work1_off, work2_off, work3_off, dt)?;
                self.encode_ffn(&batch, &layer.ff2, slab, cur_off, work1_off, dt)?;

                batch.set_pipeline(&self.rt.bypass)?;
                batch.set_buffer(0, slab, cur_off)?;
                batch.set_buffer(1, slab, layer_orig_off)?;
                batch.set_buffer(2, &self.weights, layer.bypass_mid_off)?;
                batch.set_u32s(15, &[td, d])?;
                batch.dispatch([td.div_ceil(256), 1, 1], [256, 1, 1])?;

                self.encode_self_attn(&batch, &layer.sa2, slab, cur_off, attn_w_off, work1_off, work2_off, dt)?;
                self.encode_conv(&batch, &layer.conv2, slab, cur_off, work1_off, work2_off, work3_off, dt)?;
                self.encode_ffn(&batch, &layer.ff3, slab, cur_off, work1_off, dt)?;

                // norm + bypass (fused, mode = 1)
                batch.set_pipeline(&self.rt.biasnorm)?;
                batch.set_buffer(0, slab, cur_off)?;
                batch.set_buffer(1, &self.weights, layer.norm.bias_off)?;
                batch.set_buffer(2, slab, layer_orig_off)?;
                batch.set_buffer(3, &self.weights, layer.bypass_off)?;
                batch.set_u32s(15, &[dt, d, layer.norm.scale_bits, 1])?;
                batch.dispatch([dt, 1, 1], [32, 1, 1])?;
            }

            if st.ds > 1 {
                let n = tc * d;
                batch.set_pipeline(&self.rt.upsample_bypass)?;
                batch.set_buffer(0, slab, cur_full_off)?;
                batch.set_buffer(1, slab, stack_y_off)?;
                batch.set_buffer(2, &self.weights, st.combine_off)?;
                batch.set_u32s(15, &[n, d, st.ds])?;
                batch.dispatch([n.div_ceil(256), 1, 1], [256, 1, 1])?;
            }

            for &(src_a, len, dst_o0) in &self.stack_pieces[s_idx] {
                let n = tc * len;
                batch.set_pipeline(&self.rt.copy_cols)?;
                batch.set_buffer(0, slab, cur_full_off)?;
                batch.set_buffer(1, slab, full_out_off)?;
                batch.set_u32s(15, &[tc, d, src_a, self.out_dim, dst_o0, len, len])?;
                batch.dispatch([n.div_ceil(256), 1, 1], [256, 1, 1])?;
            }
        }

        // 3. Final output downsample + optional fused `joiner.enc`
        let out_n = (t_out as u32) * self.out_dim;
        batch.set_pipeline(&self.rt.downsample)?;
        batch.set_buffer(0, slab, full_out_off)?;
        batch.set_buffer(1, &self.weights, self.out_down_off)?;
        batch.set_buffer(2, slab, enc_out_off)?;
        batch.set_u32s(15, &[out_n, self.out_dim, self.out_down_len, tc])?;
        batch.dispatch([out_n.div_ceil(256), 1, 1], [256, 1, 1])?;

        if do_proj {
            let j_lin = self.joiner_enc.as_ref().unwrap();
            
            self.encode_mm(&batch, j_lin, slab, enc_out_off, slab, proj_out_off, t_out as u32, 0, false)?;
        }

        batch.commit_and_wait()?;

        let enc = if need_enc || !do_proj {
            let mut out = vec![0.0f32; t_out * self.out_dim as usize];
            slab.read_f32(enc_out_off, &mut out)?;
            Some(out)
        } else {
            None
        };
        let ep = if do_proj {
            let mut p_out = vec![0.0f32; t_out * jdim];
            slab.read_f32(proj_out_off, &mut p_out)?;
            Some(p_out)
        } else {
            None
        };
        arena.trim_oversized(&self.rt.dev);
        Ok(EncodedTurn {
            enc,
            ep,
            te: t_out,
        })
    }
}

impl FullEncoderBackend for MetalZipformerEncoder {
    fn encode_full(&self, feats: &[f32], t: usize, lang: usize) -> Option<(Vec<f32>, usize)> {
        if !(9..=60_000).contains(&t)
            || feats.len() < t * 80
            || lang >= self.lang_vec_offs.len()
        {
            return None;
        }
        match self.run_gpu(feats, t, lang, true, false) {
            Ok(res) => Some((res.enc?, res.te)),
            Err(e) => {
                eprintln!("pulk-cmd metal zipformer fallback to cpu: {e}");
                None
            }
        }
    }

    fn encode_full_with_proj(
        &self,
        feats: &[f32],
        t: usize,
        lang: usize,
        need_enc: bool,
    ) -> Option<EncodedTurn> {
        if !(9..=60_000).contains(&t)
            || feats.len() < t * 80
            || lang >= self.lang_vec_offs.len()
        {
            return None;
        }
        match self.run_gpu(feats, t, lang, need_enc, true) {
            Ok(res) => Some(res),
            Err(e) => {
                eprintln!("pulk-cmd metal zipformer fallback to cpu: {e}");
                None
            }
        }
    }
}

// Legacy FP32 `WeightBuilder` retained for `MetalZipformerEncoder::from_spec` & unit tests.
#[cfg(test)]
struct WeightBuilder {
    data: Vec<f32>,
}

#[cfg(test)]
impl WeightBuilder {
    fn new() -> Self {
        Self {
            data: Vec::with_capacity(1 << 16),
        }
    }

    fn push(&mut self, slice: &[f32]) -> u64 {
        let rem = self.data.len() & 3;
        if rem != 0 {
            self.data.resize(self.data.len() + (4 - rem), 0.0);
        }
        let off_bytes = (self.data.len() * 4) as u64;
        self.data.extend_from_slice(slice);
        off_bytes
    }

    fn push_linear(
        &mut self,
        lin: &ZipformerLinearSpec,
        require_k_mult8: bool,
    ) -> Result<GpuLinear, String> {
        if lin.w.len() != lin.n_out * lin.n_in {
            return Err(format!(
                "linear weight len {} != {}x{}",
                lin.w.len(),
                lin.n_out,
                lin.n_in
            ));
        }
        if require_k_mult8 && !lin.n_in.is_multiple_of(8) {
            return Err(format!(
                "linear n_in={} is not a multiple of 8 for Metal mm kernel",
                lin.n_in
            ));
        }
        let w_off = self.push(&lin.w);
        let b_off = match &lin.b {
            Some(b) => {
                if b.len() != lin.n_out {
                    return Err(format!("linear bias len {} != {}", b.len(), lin.n_out));
                }
                Some(self.push(b))
            }
            None => None,
        };
        Ok(GpuLinear {
            fmt: GpuWeightFormat::F32 { w_off },
            b_off,
            n_in: lin.n_in as u32,
            n_out: lin.n_out as u32,
        })
    }

    #[cfg(all(test, target_os = "macos"))]
    fn push_biasnorm(&mut self, bn: &ZipformerBiasNormSpec) -> GpuBiasNorm {
        GpuBiasNorm {
            bias_off: self.push(&bn.bias),
            scale_bits: bn.scale.to_bits(),
        }
    }

    #[cfg(all(test, target_os = "macos"))]
    fn push_ffn(&mut self, f: &ZipformerFfnSpec) -> Result<GpuFfn, String> {
        Ok(GpuFfn {
            inp: self.push_linear(&f.inp, true)?,
            out: self.push_linear(&f.out, true)?,
        })
    }

    #[cfg(all(test, target_os = "macos"))]
    fn push_nonlin(&mut self, n: &ZipformerNonlinSpec) -> Result<GpuNonlin, String> {
        Ok(GpuNonlin {
            inp: self.push_linear(&n.inp, true)?,
            out: self.push_linear(&n.out, true)?,
            hid: n.hid as u32,
        })
    }

    fn push_self_attn(&mut self, s: &ZipformerSelfAttnSpec) -> Result<GpuSelfAttn, String> {
        if s.heads == 0 || !s.inp.n_out.is_multiple_of(s.heads) {
            return Err(format!(
                "invalid self_attn heads={} for inp.n_out={}",
                s.heads, s.inp.n_out
            ));
        }
        if s.out.n_in != s.inp.n_out {
            return Err(format!(
                "self_attn out.n_in={} != inp.n_out={}",
                s.out.n_in, s.inp.n_out
            ));
        }
        Ok(GpuSelfAttn {
            inp: self.push_linear(&s.inp, true)?,
            out: self.push_linear(&s.out, true)?,
            heads: s.heads as u32,
            vd: (s.inp.n_out / s.heads) as u32,
        })
    }

    #[cfg(all(test, target_os = "macos"))]
    fn push_conv(&mut self, c: &ZipformerConvSpec) -> Result<GpuConv, String> {
        let d = c.dim;
        let k = c.kernel;
        let half = k / 2 + 1;
        if d == 0
            || k == 0
            || c.inp.n_out != 2 * d
            || c.out.n_in != d
            || c.out.n_out != d
            || c.causal_w.len() != half * d
            || c.causal_b.len() != d
            || c.chunk_w.len() != k * d
            || c.chunk_b.len() != d
            || c.scale.len() != 2 * k * d
        {
            return Err(format!("unexpected conv shapes for dim={d}, kernel={k}"));
        }
        let mut cw = vec![0.0f32; d * half];
        for u in 0..half {
            for ch in 0..d {
                cw[ch * half + u] = c.causal_w[u * d + ch];
            }
        }
        let mut kw = vec![0.0f32; d * k];
        for u in 0..k {
            for ch in 0..d {
                kw[ch * k + u] = c.chunk_w[u * d + ch];
            }
        }
        let mut sc = vec![0.0f32; 2 * d * k];
        for side in 0..2 {
            for u in 0..k {
                for ch in 0..d {
                    sc[(side * d + ch) * k + u] = c.scale[(side * k + u) * d + ch];
                }
            }
        }
        Ok(GpuConv {
            inp: self.push_linear(&c.inp, true)?,
            inp_glu_interleaved: false,
            causal_w_off: self.push(&cw),
            causal_b_off: self.push(&c.causal_b),
            chunk_w_off: self.push(&kw),
            chunk_b_off: self.push(&c.chunk_b),
            scale_off: self.push(&sc),
            out: self.push_linear(&c.out, true)?,
            dim: d as u32,
            kernel: k as u32,
        })
    }

    #[cfg(all(test, target_os = "macos"))]
    fn push_layer(
        &mut self,
        l: &ZipformerLayerSpec,
        stack_dim: usize,
        pos_dim: usize,
    ) -> Result<GpuLayer, String> {
        let (h, qd, pd) = (l.attn.heads, l.attn.qd, l.attn.pd);
        if h == 0
            || l.attn.in_proj.n_out != h * (2 * qd + pd)
            || l.attn.pos.n_in != pos_dim
            || l.attn.pos.n_out != h * pd
            || l.nonlin.hid == 0
            || l.nonlin.inp.n_out != 3 * l.nonlin.hid
            || l.nonlin.out.n_in != l.nonlin.hid
            || l.bypass.len() != stack_dim
            || l.bypass_mid.len() != stack_dim
            || l.norm.bias.len() != stack_dim
        {
            return Err("unexpected layer shape".to_owned());
        }
        Ok(GpuLayer {
            attn_in: self.push_linear(&l.attn.in_proj, true)?,
            attn_pos: self.push_linear(&l.attn.pos, true)?,
            static_pos_h16_off: None,
            static_max_lag: 0,
            heads: h as u32,
            qd: qd as u32,
            pd: pd as u32,
            ff1: self.push_ffn(&l.ff1)?,
            ff2: self.push_ffn(&l.ff2)?,
            ff3: self.push_ffn(&l.ff3)?,
            nonlin: self.push_nonlin(&l.nonlin)?,
            sa1: self.push_self_attn(&l.sa1)?,
            sa2: self.push_self_attn(&l.sa2)?,
            conv1: self.push_conv(&l.conv1)?,
            conv2: self.push_conv(&l.conv2)?,
            norm: self.push_biasnorm(&l.norm),
            bypass_off: self.push(&l.bypass),
            bypass_mid_off: self.push(&l.bypass_mid),
        })
    }

    #[cfg(all(test, target_os = "macos"))]
    fn push_stack(&mut self, s: &ZipformerStackSpec, pos_dim: usize) -> Result<GpuStack, String> {
        if s.dim == 0 || s.ds == 0 {
            return Err("invalid stack dim/ds".to_owned());
        }
        if s.ds > 1 && (s.down.len() != s.ds || s.combine.len() != s.dim) {
            return Err("invalid stack downsample/combine lens".to_owned());
        }
        let mut layers = Vec::with_capacity(s.layers.len());
        for l in &s.layers {
            layers.push(self.push_layer(l, s.dim, pos_dim)?);
        }
        Ok(GpuStack {
            layers,
            dim: s.dim as u32,
            ds: s.ds as u32,
            down_off: self.push(&s.down),
            combine_off: self.push(&s.combine),
        })
    }
}

// =============================================================================================
// Zapformer (`arch=1`, `TZF7`) Metal Encoder — supports all 26 Zapformer language packs
// =============================================================================================

#[derive(Clone, Copy)]
struct GpuZapRmsNorm {
    scale_bits: u32,
    eps2_bits: u32,
}

#[derive(Clone, Copy)]
struct GpuZapSeqNorm {
    scale_bits: u32,
    offset_bits: u32,
    ballast_frames_bits: u32,
    ballast_sum_bits: u32,
}

#[derive(Clone, Copy)]
struct GpuZapFfn {
    in_proj: GpuLinear,
    out_proj: GpuLinear,
}

#[derive(Clone, Copy)]
struct GpuZapConv {
    in_proj: GpuLinear, // input_scale = 3.0 pre-baked into weights!
    dw_w_off: u64,      // channel-major [dim, kernel]
    wm_w_off: u64,      // [dim]
    out_proj: GpuLinear,
    dim: u32,
    kernel: u32,
}

struct GpuZapAttn {
    in_norm: GpuZapRmsNorm,
    qkp_in_proj: GpuLinear, // k_scale = 1/sqrt(qd) pre-baked into Q rows [0..H*qd)!
    rel_w_h16_off: u64,     // [H*pd, 128] FP16 for dynamic fallback (>30.7 s)
    static_rwb_h16_off: u64, // [(2*max_lag + 1), H*pd] FP16 static projected pos table!
    static_max_lag: usize,
    vg_in_proj: GpuLinear,
    wm_w_off: u64,
    out_proj: GpuLinear,
    heads: u32,
    qd: u32,
    pd: u32,
    vd: u32,
}

struct GpuZapLayer {
    ff1: GpuZapFfn,
    attn: GpuZapAttn,
    conv: Option<GpuZapConv>,
    ff2: Option<GpuZapFfn>,
    norm: GpuZapSeqNorm,
    res_scale_bits: u32,
}

struct GpuZapStack {
    ds: u32,
    dim: u32,
    proj: GpuLinear,
    proj_t: GpuLinear,
    input_scale_bits: u32,
    r0_bits: u32,
    layers: Vec<GpuZapLayer>,
}

struct GpuZapEmbed {
    c0: GpuLinear,
    c1: GpuLinear,
    c2: GpuLinear,
    dw_w_off: u64,
    dw_b_off: u64,
    pw1: GpuLinear,
    pw2: GpuLinear,
    out: GpuLinear,
}

pub struct MetalZapformerEncoder {
    rt: Arc<MetalRuntime>,
    weights: MetalBuffer,
    embed: GpuZapEmbed,
    stacks: Vec<GpuZapStack>,
    out_norm: GpuZapRmsNorm,
    d0: u32,
    enc_dim: u32,
    ds_max: u32,
    out_ds: u32,
    lang_vec_offs: Vec<u64>,
    joiner_enc: GpuLinear,
    max_stack_dim: usize,
    max_vdim: usize,
    max_work1_per_frame: usize,
    max_work2_per_frame: usize,
    max_work3_per_frame: usize,
    max_attn_heads_ds: Vec<(usize, usize)>,
}

impl MetalZapformerEncoder {
    pub fn from_models(models: &tinyasr::Models) -> Result<Self, String> {
        let rt = MetalRuntime::shared().ok_or_else(|| "Metal device unavailable".to_owned())?;
        let view = models
            .zapformer_view()
            .ok_or_else(|| "model is not a Zapformer (arch=1) encoder".to_owned())?;
        Self::from_view(rt, &view)
    }

    fn from_view(rt: Arc<MetalRuntime>, view: &ZapformerView<'_>) -> Result<Self, String> {
        let _ = rt.zap().map_err(|e| format!("init Zapformer Metal PSOs: {e}"))?;
        if view.stacks.is_empty() || view.d0 == 0 || view.out_ds == 0 || view.ds_max == 0 {
            return Err("invalid ZapformerView header".to_owned());
        }
        let c3 = C3 as usize;
        if view.embed.c0.k() != 9
            || view.embed.c0.n() != 16
            || view.embed.c1.k() != 9 * 16
            || view.embed.c1.n() != 64
            || view.embed.c2.k() != 9 * 64
            || view.embed.c2.n() != c3
            || view.embed.dw_w.len() != 49 * c3
            || view.embed.dw_b.len() != c3
            || view.embed.pw1.k() != c3
            || view.embed.pw2.k() != view.embed.pw1.n()
            || view.embed.pw2.n() != c3
            || view.embed.out.k() != (FW as usize) * c3
            || view.embed.out.n() != view.d0
        {
            return Err("unexpected Zapformer embed shapes".to_owned());
        }

        let mut dw_w_cm = vec![0.0f32; c3 * 49];
        for tap in 0..49 {
            for ch in 0..c3 {
                dw_w_cm[ch * 49 + tap] = view.embed.dw_w[tap * c3 + ch];
            }
        }

        // Precompute static angular_freq_basis @ rel_w^T (`(2*max_lag + 1) x (H*pd)`) per layer!
        const NF2: usize = 128;
        let mut basis_by_ds: HashMap<usize, (usize, Vec<f32>)> = HashMap::new();
        for st in &view.stacks {
            if st.ds == 0 || st.dim == 0 {
                return Err("invalid ZapStack dim/ds".to_owned());
            }
            basis_by_ds.entry(st.ds).or_insert_with(|| {
                let max_lag = STATIC_MAX_TC.div_ceil(st.ds);
                let basis = angular_freq_basis(max_lag + 1);
                (max_lag, basis)
            });
        }
        let mut static_rwb: Vec<Vec<(usize, Vec<f32>)>> = Vec::with_capacity(view.stacks.len());
        for st in &view.stacks {
            let &(max_lag, ref basis) = &basis_by_ds[&st.ds];
            let n_lags = 2 * max_lag + 1;
            let mut st_rwb = Vec::with_capacity(st.layers.len());
            for l in &st.layers {
                let hpd = l.attn.heads * l.attn.pd;
                if l.attn.rel_w.len() != hpd * NF2 {
                    return Err("unexpected ZapAttn rel_w shape".to_owned());
                }
                // Compute row-major [lag, hpd]: `basis (n_lags x 128) * rel_w^T (128 x hpd)`.
                let mut proj = vec![0.0f32; n_lags * hpd];
                for lag in 0..n_lags {
                    let brow = &basis[lag * NF2..(lag + 1) * NF2];
                    let dst = &mut proj[lag * hpd..(lag + 1) * hpd];
                    for r in 0..hpd {
                        let wrow = &l.attn.rel_w[r * NF2..(r + 1) * NF2];
                        let mut a0 = 0.0f32;
                        let mut a1 = 0.0f32;
                        let mut a2 = 0.0f32;
                        let mut a3 = 0.0f32;
                        let mut f = 0;
                        while f + 4 <= NF2 {
                            a0 += brow[f] * wrow[f];
                            a1 += brow[f + 1] * wrow[f + 1];
                            a2 += brow[f + 2] * wrow[f + 2];
                            a3 += brow[f + 3] * wrow[f + 3];
                            f += 4;
                        }
                        let mut acc = (a0 + a1) + (a2 + a3);
                        while f < NF2 {
                            acc += brow[f] * wrow[f];
                            f += 1;
                        }
                        dst[r] = acc;
                    }
                }
                st_rwb.push((max_lag, proj));
            }
            static_rwb.push(st_rwb);
        }

        let stream_pass = |cur: &mut DirectCursor<'_>| -> Result<
            (GpuZapEmbed, Vec<GpuZapStack>, Vec<u64>, GpuLinear),
            String,
        > {
            let id_row = |r: usize| r;
            let embed = GpuZapEmbed {
                c0: cur.push_kernel_linear(view.embed.c0, true, 1.0, None, id_row),
                c1: cur.push_kernel_linear(view.embed.c1, true, 1.0, None, id_row),
                c2: cur.push_kernel_linear(view.embed.c2, true, 1.0, None, id_row),
                dw_w_off: cur.push_f32(&dw_w_cm),
                dw_b_off: cur.push_f32(view.embed.dw_b),
                pw1: cur.push_kernel_linear(view.embed.pw1, true, 1.0, None, id_row),
                pw2: cur.push_kernel_linear(view.embed.pw2, true, 1.0, None, id_row),
                out: cur.push_kernel_linear(view.embed.out, true, 1.0, None, id_row),
            };

            let push_ffn = |cur: &mut DirectCursor<'_>, f: &ZapFfnView<'_>| GpuZapFfn {
                in_proj: cur.push_kernel_linear(f.in_proj, false, 1.0, None, id_row),
                out_proj: cur.push_kernel_linear(f.out_proj, false, 1.0, None, id_row),
            };
            let push_conv = |cur: &mut DirectCursor<'_>, c: &ZapConvView<'_>| -> Result<GpuZapConv, String> {
                let d = c.dim;
                let k = c.kernel;
                if d == 0 || k == 0 || c.dw_w.len() != k * d || c.wm_w.len() != d {
                    return Err("unexpected ZapConv shape".to_owned());
                }
                // Transpose dw_w from tap-major [k, d] -> channel-major [d, k] for `zap_conv_dw`.
                let mut dw_cm = vec![0.0f32; d * k];
                for tap in 0..k {
                    for ch in 0..d {
                        dw_cm[ch * k + tap] = c.dw_w[tap * d + ch];
                    }
                }
                Ok(GpuZapConv {
                    // Bake `input_scale = 3.0` into `in_proj` weights (leaving bias unscaled)!
                    in_proj: cur.push_kernel_linear(c.in_proj, false, 3.0, None, id_row),
                    dw_w_off: cur.push_f32(&dw_cm),
                    wm_w_off: cur.push_f32(c.wm_w),
                    out_proj: cur.push_kernel_linear(c.out_proj, false, 1.0, None, id_row),
                    dim: d as u32,
                    kernel: k as u32,
                })
            };

            let mut stacks = Vec::with_capacity(view.stacks.len());
            for (s_idx, st) in view.stacks.iter().enumerate() {
                if st.residual_scales.len() != st.layers.len() + 1 {
                    return Err("unexpected ZapStack residual_scales len".to_owned());
                }
                let proj = cur.push_kernel_linear(st.proj, false, 1.0, None, id_row);
                // Keep `proj_t` in FP16 to preserve full orthogonal precision without double-quantizing.
                let proj_t = cur.push_kernel_linear(st.proj_t, true, 1.0, None, id_row);
                let mut layers = Vec::with_capacity(st.layers.len());
                for (l_idx, l) in st.layers.iter().enumerate() {
                    let (h, qd, pd, vd) = (l.attn.heads, l.attn.qd, l.attn.pd, l.attn.vd);
                    let qdim = h * qd;
                    let k_scale = 1.0f32 / (qd as f32).sqrt();
                    let &(max_lag, ref rwb) = &static_rwb[s_idx][l_idx];
                    let attn = GpuZapAttn {
                        in_norm: GpuZapRmsNorm {
                            scale_bits: l.attn.in_norm.scale.to_bits(),
                            eps2_bits: l.attn.in_norm.eps2.to_bits(),
                        },
                        // Bake `k_scale = 1/sqrt(qd)` into Q rows `0..H*qd` (weights + bias)!
                        qkp_in_proj: cur.push_kernel_linear(
                            l.attn.qkp_in_proj,
                            false,
                            1.0,
                            Some((qdim, k_scale)),
                            id_row,
                        ),
                        rel_w_h16_off: cur.push_f32_as_h16(l.attn.rel_w),
                        static_rwb_h16_off: cur.push_f32_as_h16(rwb),
                        static_max_lag: max_lag,
                        vg_in_proj: cur.push_kernel_linear(l.attn.vg_in_proj, false, 1.0, None, id_row),
                        wm_w_off: cur.push_f32(l.attn.wm_w),
                        out_proj: cur.push_kernel_linear(l.attn.out_proj, false, 1.0, None, id_row),
                        heads: h as u32,
                        qd: qd as u32,
                        pd: pd as u32,
                        vd: vd as u32,
                    };
                    let conv = match &l.conv {
                        Some(c) => Some(push_conv(cur, c)?),
                        None => None,
                    };
                    let ff2 = l.ff2.as_ref().map(|f| push_ffn(cur, f));
                    layers.push(GpuZapLayer {
                        ff1: push_ffn(cur, &l.ff1),
                        attn,
                        conv,
                        ff2,
                        norm: GpuZapSeqNorm {
                            scale_bits: l.norm.scale.to_bits(),
                            offset_bits: l.norm.offset.to_bits(),
                            ballast_frames_bits: l.norm.ballast_frames.to_bits(),
                            ballast_sum_bits: l.norm.ballast_sum.to_bits(),
                        },
                        res_scale_bits: st.residual_scales[l_idx + 1].to_bits(),
                    });
                }
                stacks.push(GpuZapStack {
                    ds: st.ds as u32,
                    dim: st.dim as u32,
                    proj,
                    proj_t,
                    input_scale_bits: st.input_scale.to_bits(),
                    r0_bits: st.residual_scales[0].to_bits(),
                    layers,
                });
            }

            let mut lang_vec_offs = Vec::with_capacity(view.lang_vec.len());
            for lv in view.lang_vec {
                if lv.len() != view.d0 {
                    return Err("Zapformer lang_vec len mismatch".to_owned());
                }
                lang_vec_offs.push(cur.push_f32(lv));
            }
            let joiner_enc = cur.push_kernel_linear(view.joiner_enc, false, 1.0, None, id_row);
            Ok((embed, stacks, lang_vec_offs, joiner_enc))
        };

        let mut sizing = DirectCursor::sizing();
        let _ = stream_pass(&mut sizing)?;
        let total_bytes = sizing.off.max(16) as u64;

        let mut weights = rt
            .dev
            .alloc(total_bytes)
            .map_err(|e| format!("alloc Zapformer Metal weights: {e}"))?;
        let (embed, stacks, lang_vec_offs, joiner_enc) = {
            let dst = weights
                .as_mut_bytes()
                .map_err(|e| format!("map Zapformer Metal weights: {e}"))?;
            let mut writer = DirectCursor::writing(dst);
            stream_pass(&mut writer)?
        };
        drop(static_rwb);
        drop(basis_by_ds);

        let mut max_stack_dim = view.d0;
        let mut max_vdim = 1usize;
        let mut max_w1 = 1usize;
        let mut max_w2 = 1usize;
        let mut max_w3 = 1usize;
        let mut max_attn_heads_ds = Vec::with_capacity(stacks.len());
        for st in &stacks {
            let dim = st.dim as usize;
            max_stack_dim = max_stack_dim.max(dim);
            let mut max_h = 1usize;
            for l in &st.layers {
                max_h = max_h.max(l.attn.heads as usize);
                let vdim = (l.attn.heads * l.attn.vd) as usize;
                max_vdim = max_vdim.max(vdim);
                let ff1_n = l.ff1.in_proj.n_out as usize;
                let ff2_n = l.ff2.as_ref().map_or(0, |f| f.in_proj.n_out as usize);
                let qkp_n = l.attn.qkp_in_proj.n_out as usize;
                let vg_n = l.attn.vg_in_proj.n_out as usize;
                max_w1 = max_w1.max(ff1_n).max(ff2_n).max(qkp_n).max(2 * dim).max(vdim);
                max_w2 = max_w2.max(vg_n).max(2 * vdim).max(dim).max((l.attn.heads * l.attn.pd * 2) as usize);
                max_w3 = max_w3.max(vdim).max(dim);
            }
            max_attn_heads_ds.push((max_h, st.ds as usize));
        }

        Ok(Self {
            rt,
            weights,
            embed,
            stacks,
            out_norm: GpuZapRmsNorm {
                scale_bits: view.out_norm.scale.to_bits(),
                eps2_bits: view.out_norm.eps2.to_bits(),
            },
            d0: view.d0 as u32,
            enc_dim: view.enc_dim as u32,
            ds_max: view.ds_max as u32,
            out_ds: view.out_ds as u32,
            lang_vec_offs,
            joiner_enc,
            max_stack_dim,
            max_vdim,
            max_work1_per_frame: max_w1,
            max_work2_per_frame: max_w2,
            max_work3_per_frame: max_w3,
            max_attn_heads_ds,
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn encode_mm(
        &self,
        batch: &CommandBatch,
        lin: &GpuLinear,
        x: &MetalBuffer,
        x_off: u64,
        y: &MetalBuffer,
        y_off: u64,
        rows: u32,
        act: u32,
        add: bool,
    ) -> Result<(), MetalError> {
        lin.encode(&self.rt, &self.weights, batch, x, x_off, y, y_off, rows, act, add)
    }

    fn run_gpu(
        &self,
        feats: &[f32],
        t: usize,
        lang: usize,
        need_enc: bool,
        want_proj: bool,
    ) -> Result<EncodedTurn, MetalError> {
        let t_u = t as u32;
        let t0 = t_u - 2;
        let f0 = 80u32;
        let t1 = (t0 - 3) / 2 + 1;
        let f1 = 39u32;
        let tc = t1 - 2;
        let tc_usize = tc as usize;
        let t_pad = tc.div_ceil(self.ds_max) * self.ds_max;
        let t_pad_usize = t_pad as usize;
        let t_out = tc_usize.div_ceil(self.out_ds as usize);

        // Dynamic basis fallback only if `dt > static_max_lag + 1` (>30.7 s single turn).
        let mut pe_offsets: HashMap<usize, u64> = HashMap::new();
        let mut pe_staging: Vec<f32> = Vec::new();
        for st in &self.stacks {
            let dt = t_pad_usize / (st.ds as usize);
            if st.layers.iter().any(|l| dt > l.attn.static_max_lag + 1) {
                pe_offsets.entry(dt).or_insert_with(|| {
                    let rem = pe_staging.len() & 3;
                    if rem != 0 {
                        pe_staging.resize(pe_staging.len() + (4 - rem), 0.0);
                    }
                    let off = (pe_staging.len() * 4) as u64;
                    let basis = angular_freq_basis(dt);
                    pe_staging.extend_from_slice(&basis);
                    off
                });
            }
        }

        let mut arena = self.rt.arena.lock().unwrap_or_else(|e| e.into_inner());
        let dev = &self.rt.dev;

        let need_tmp_a = ((t0 * f0 * 16) as usize)
            .max((tc * FW * C3) as usize)
            .max(t_pad_usize * self.max_vdim);
        let need_tmp_b = ((t1 * f1 * 64) as usize)
            .max((tc * FW * C3) as usize)
            .max(t_pad_usize * self.max_vdim);
        let need_im2col = (tc * FW * self.embed.pw1.n_out) as usize;
        let need_e = (t_pad_usize * self.d0 as usize).max(t_out * self.enc_dim as usize);
        let need_stack = t_pad_usize * self.max_stack_dim;
        let need_attn_w = self
            .max_attn_heads_ds
            .iter()
            .map(|&(h, ds)| {
                let dt = t_pad_usize / ds;
                h * dt * dt
            })
            .max()
            .unwrap_or(1);
        let jdim = self.joiner_enc.n_out as usize;

        let needs = ScratchNeeds {
            feats: t * 80,
            tmp_a: need_tmp_a,
            tmp_b: need_tmp_b,
            im2col: need_im2col,
            act_a: need_e,
            act_b: need_stack,
            stack_y: need_stack,
            layer_orig: need_stack,
            attn_w: need_attn_w,
            work1: t_pad_usize * self.max_work1_per_frame,
            work2: t_pad_usize * self.max_work2_per_frame,
            work3: t_pad_usize * self.max_work3_per_frame,
            wm: (2 * t_pad_usize * self.max_stack_dim).min(2 * t_pad_usize * 384),
            g_out: (t_pad_usize * self.max_stack_dim).min(262_144),
            full_out: need_stack,
            enc_out: 0,
            proj_out: if want_proj { t_out * jdim } else { 0 },
            pe_buf: pe_staging.len(),
        };
        arena.layout(dev, &needs, false)?;

        let slab = arena.slab.as_ref().unwrap();
        let feats_off = arena.feats.offset;
        let tmp_a_off = arena.tmp_a.offset;
        let tmp_b_off = arena.tmp_b.offset;
        let im2col_off = arena.im2col.offset;
        let e_off = arena.act_a.offset;
        let src_off = arena.act_b.offset;
        let byp_off = arena.stack_y.offset;
        let orig_off = arena.layer_orig.offset;
        let xq_off = arena.full_out.offset;
        let attn_w_off = arena.attn_w.offset;
        let work1_off = arena.work1.offset;
        let work2_off = arena.work2.offset;
        let work3_off = arena.work3.offset;
        let _wm_off = arena.wm.offset;
        let _g_out_off = arena.g_out.offset;
        let proj_out_off = arena.proj_out.offset;
        let pe_buf_off = arena.pe_buf.offset;

        slab.write_f32(feats_off, &feats[..t * 80])?;
        if !pe_staging.is_empty() {
            slab.write_f32(pe_buf_off, &pe_staging)?;
        }

        let zp = self.rt.zap()?;
        let batch = dev.begin_batch()?;

        // 1. ZapEmbed front-end (`swash`, `FC_ACT = 3`)
        let (GpuWeightFormat::H16 { w_off: c0_w }, GpuWeightFormat::H16 { w_off: c1_w }, GpuWeightFormat::H16 { w_off: c2_w }) =
            (self.embed.c0.fmt, self.embed.c1.fmt, self.embed.c2.fmt)
        else {
            return Err(MetalError {
                code: -1,
                message: "ZapEmbed conv weights must be H16".into(),
            });
        };
        let c0_n = t0 * f0 * 16;
        batch.set_pipeline(&zp.conv3_h16_swash)?;
        batch.set_buffer(0, slab, feats_off)?;
        batch.set_buffer(1, &self.weights, c0_w)?;
        batch.set_buffer(2, &self.weights, self.embed.c0.b_off.unwrap_or(0))?;
        batch.set_buffer(3, slab, tmp_a_off)?;
        batch.set_u32s(15, &[t0, f0, 16, 1, 80, 1, 1, 1])?;
        batch.dispatch([c0_n.div_ceil(256), 1, 1], [256, 1, 1])?;

        batch.set_pipeline(&zp.conv3_mm_h16_swash)?;
        batch.set_buffer(0, &self.weights, c1_w)?;
        batch.set_buffer(1, slab, tmp_a_off)?;
        batch.set_buffer(2, slab, tmp_b_off)?;
        batch.set_buffer(3, &self.weights, self.embed.c1.b_off.unwrap_or(0))?;
        batch.set_u32s(15, &[t1, f1, 16, f0, 2, 2, 0, 64])?;
        batch.dispatch([1, (t1 * f1).div_ceil(64), 1], [256, 1, 1])?;

        batch.set_pipeline(&zp.conv3_mm_h16_swash)?;
        batch.set_buffer(0, &self.weights, c2_w)?;
        batch.set_buffer(1, slab, tmp_b_off)?;
        batch.set_buffer(2, slab, tmp_a_off)?;
        batch.set_buffer(3, &self.weights, self.embed.c2.b_off.unwrap_or(0))?;
        batch.set_u32s(15, &[tc, FW, 64, f1, 1, 2, 0, C3])?;
        batch.dispatch([2, (tc * FW).div_ceil(64), 1], [256, 1, 1])?;

        let dw_n4 = tc.div_ceil(4) * FW * C3;
        batch.set_pipeline(&self.rt.dw7x4)?;
        batch.set_buffer(0, slab, tmp_a_off)?;
        batch.set_buffer(1, &self.weights, self.embed.dw_w_off)?;
        batch.set_buffer(2, &self.weights, self.embed.dw_b_off)?;
        batch.set_buffer(3, slab, tmp_b_off)?;
        batch.set_u32s(15, &[tc, FW, C3])?;
        batch.dispatch([dw_n4.div_ceil(256), 1, 1], [256, 1, 1])?;

        self.encode_mm(&batch, &self.embed.pw1, slab, tmp_b_off, slab, im2col_off, tc * FW, 3, false)?;
        self.encode_mm(&batch, &self.embed.pw2, slab, im2col_off, slab, tmp_a_off, tc * FW, 0, true)?;
        self.encode_mm(&batch, &self.embed.out, slab, tmp_a_off, slab, e_off, tc, 0, false)?;

        // Scale * 0.15 + lang_vec + pad tc..t_pad
        let emb_n = tc * self.d0;
        batch.set_pipeline(&zp.zap_embed_post_pad)?;
        batch.set_buffer(0, slab, e_off)?;
        batch.set_buffer(1, &self.weights, self.lang_vec_offs[lang])?;
        batch.set_u32s(15, &[tc, t_pad, self.d0])?;
        batch.dispatch([emb_n.div_ceil(256), 1, 1], [256, 1, 1])?;

        // 2. ZapStacks
        for st in &self.stacks {
            let dt = t_pad / st.ds;
            let dt_usize = dt as usize;
            let dim = st.dim;
            let td = dt * dim;

            // Zero-copy downsample: `e_buf` (t_pad x d0) is row-major `(dt x (ds * d0))`!
            self.encode_mm(&batch, &st.proj, slab, e_off, slab, src_off, dt, 0, false)?;

            batch.set_pipeline(&zp.zap_init_stack)?;
            batch.set_buffer(0, slab, src_off)?;
            batch.set_buffer(1, slab, byp_off)?;
            batch.set_u32s(15, &[td, st.r0_bits, st.input_scale_bits])?;
            batch.dispatch([td.div_ceil(256), 1, 1], [256, 1, 1])?;

            for l in &st.layers {
                // Save `orig_buf = src_buf` AND compute `xq_buf = attn.in_norm(src_buf)` in one fused pass!
                batch.set_pipeline(&zp.zap_rmsnorm)?;
                batch.set_buffer(0, slab, src_off)?;
                batch.set_buffer(1, slab, orig_off)?;
                batch.set_buffer(2, slab, xq_off)?;
                batch.set_u32s(
                    15,
                    &[
                        dt,
                        dim,
                        l.attn.in_norm.scale_bits,
                        l.attn.in_norm.eps2_bits,
                        1,
                    ],
                )?;
                batch.dispatch([dt, 1, 1], [32, 1, 1])?;

                // ff1 (`SiLU`, `FC_ACT = 4`)
                self.encode_mm(&batch, &l.ff1.in_proj, slab, src_off, slab, work1_off, dt, 4, false)?;
                self.encode_mm(&batch, &l.ff1.out_proj, slab, work1_off, slab, src_off, dt, 0, true)?;

                // self_attn(src_orig -> xq_buf, src_buf)
                self.encode_mm(&batch, &l.attn.qkp_in_proj, slab, xq_off, slab, work1_off, dt, 0, false)?;
                let (h, qd, pd, vd) = (l.attn.heads, l.attn.qd, l.attn.pd, l.attn.vd);
                let qkp_w = l.attn.qkp_in_proj.n_out;
                let k_off = u64::from(h * qd) * 4;
                let pq_off = u64::from(2 * h * qd) * 4;
                let score_params = [
                    dt,
                    dt,
                    qd,
                    qkp_w,
                    qkp_w,
                    dt,
                    qd,
                    qd,
                    dt * dt,
                    pd,
                    qkp_w,
                    pd,
                    h * pd,
                    pd,
                    h,
                ];
                if dt_usize <= l.attn.static_max_lag + 1 {
                    let row_start = l.attn.static_max_lag - (dt_usize - 1);
                    let pos_off = l.attn.static_rwb_h16_off
                        + (row_start * (h as usize) * (pd as usize) * 2) as u64;
                    batch.set_pipeline(&self.rt.bmm_scores_h16)?;
                    batch.set_buffer(0, slab, work1_off)?;
                    batch.set_buffer(1, slab, work1_off + k_off)?;
                    batch.set_buffer(2, slab, attn_w_off)?;
                    batch.set_buffer(3, &self.weights, pos_off)?;
                    batch.set_buffer(4, slab, work1_off + pq_off)?;
                    batch.set_u32s(15, &score_params)?;
                    batch.dispatch([dt.div_ceil(64), dt.div_ceil(64), h], [256, 1, 1])?;
                } else {
                    
                    let pe_off = pe_offsets[&dt_usize];
                    let np = 2 * dt - 1;
                    let dyn_rel = GpuLinear {
                        fmt: GpuWeightFormat::H16 {
                            w_off: l.attn.rel_w_h16_off,
                        },
                        b_off: None,
                        n_in: 128,
                        n_out: h * pd,
                    };
                    self.encode_mm(&batch, &dyn_rel, slab, pe_buf_off + pe_off, slab, work2_off, np, 0, false)?;
                    batch.set_pipeline(&self.rt.bmm_scores_f32)?;
                    batch.set_buffer(0, slab, work1_off)?;
                    batch.set_buffer(1, slab, work1_off + k_off)?;
                    batch.set_buffer(2, slab, attn_w_off)?;
                    batch.set_buffer(3, slab, work2_off)?;
                    batch.set_buffer(4, slab, work1_off + pq_off)?;
                    batch.set_u32s(15, &score_params)?;
                    batch.dispatch([dt.div_ceil(64), dt.div_ceil(64), h], [256, 1, 1])?;
                }

                batch.set_pipeline(&self.rt.softmax_rows)?;
                batch.set_buffer(0, slab, attn_w_off)?;
                batch.set_u32s(15, &[dt])?;
                batch.dispatch([h * dt, 1, 1], [256, 1, 1])?;

                // vg_in_proj(src_buf) -> work2 (dt x 3*vdim), then zap_vg_prep -> v_all in work1, wm in tmp_b, g_out in tmp_a
                let vdim = h * vd;
                let tv = dt * vdim;
                self.encode_mm(&batch, &l.attn.vg_in_proj, slab, src_off, slab, work2_off, dt, 0, false)?;
                batch.set_pipeline(&zp.zap_vg_prep)?;
                batch.set_buffer(0, slab, work2_off)?;
                batch.set_buffer(1, &self.weights, l.attn.wm_w_off)?;
                batch.set_buffer(2, slab, work1_off)?; // v_all
                batch.set_buffer(3, slab, tmp_b_off)?; // wm
                batch.set_buffer(4, slab, tmp_a_off)?; // g_out
                batch.set_u32s(15, &[dt, vdim])?;
                batch.dispatch([vdim.div_ceil(256), 1, 1], [256, 1, 1])?;

                let v_params = [
                    dt,
                    vd,
                    dt,
                    dt,
                    vdim,
                    vdim,
                    dt * dt,
                    vd,
                    vd,
                    0,
                    0,
                    0,
                    0,
                    0,
                    h,
                ];
                if vd <= 16 {
                    batch.set_pipeline(&self.rt.bmm16)?;
                    batch.set_buffer(0, slab, attn_w_off)?;
                    batch.set_buffer(1, slab, work1_off)?;
                    batch.set_buffer(2, slab, work3_off)?;
                    batch.set_u32s(15, &v_params)?;
                    batch.dispatch([1, dt.div_ceil(64), h], [256, 1, 1])?;
                } else {
                    batch.set_pipeline(&self.rt.bmm_apply)?;
                    batch.set_buffer(0, slab, attn_w_off)?;
                    batch.set_buffer(1, slab, work1_off)?;
                    batch.set_buffer(2, slab, work3_off)?;
                    batch.set_u32s(15, &v_params)?;
                    batch.dispatch([vd.div_ceil(64), dt.div_ceil(64), h], [256, 1, 1])?;
                }

                batch.set_pipeline(&zp.zap_attn_post)?;
                batch.set_buffer(0, slab, work3_off)?;
                batch.set_buffer(1, slab, tmp_b_off)?;
                batch.set_buffer(2, slab, tmp_a_off)?;
                batch.set_u32s(15, &[tv])?;
                batch.dispatch([tv.div_ceil(256), 1, 1], [256, 1, 1])?;

                self.encode_mm(&batch, &l.attn.out_proj, slab, work3_off, slab, src_off, dt, 0, true)?;

                if let Some(conv) = &l.conv {
                    self.encode_mm(&batch, &conv.in_proj, slab, src_off, slab, work1_off, dt, 0, false)?;

                    batch.set_pipeline(&zp.zap_conv_wm)?;
                    batch.set_buffer(0, slab, work1_off)?;
                    batch.set_buffer(1, &self.weights, conv.wm_w_off)?;
                    batch.set_buffer(2, slab, work2_off)?;
                    batch.set_u32s(15, &[dt, conv.dim])?;
                    batch.dispatch([conv.dim.div_ceil(256), 1, 1], [256, 1, 1])?;

                    let c_td = dt * conv.dim;
                    batch.set_pipeline(&zp.zap_conv_dw)?;
                    batch.set_buffer(0, slab, work1_off)?;
                    batch.set_buffer(1, &self.weights, conv.dw_w_off)?;
                    batch.set_buffer(2, slab, work2_off)?;
                    batch.set_buffer(3, slab, work3_off)?;
                    batch.set_u32s(15, &[dt, conv.dim, conv.kernel])?;
                    batch.dispatch([c_td.div_ceil(256), 1, 1], [256, 1, 1])?;

                    self.encode_mm(&batch, &conv.out_proj, slab, work3_off, slab, src_off, dt, 0, true)?;

                    if let Some(ff2) = &l.ff2 {
                        self.encode_mm(&batch, &ff2.in_proj, slab, src_off, slab, work1_off, dt, 4, false)?;
                        self.encode_mm(&batch, &ff2.out_proj, slab, work1_off, slab, src_off, dt, 0, true)?;
                    }
                }

                // Layer residual blend + CausalSeqNorm + clamp(-5, 5) + bypass accumulate
                batch.set_pipeline(&zp.zap_layer_res_sq)?;
                batch.set_buffer(0, slab, src_off)?;
                batch.set_buffer(1, slab, orig_off)?;
                batch.set_buffer(2, slab, work1_off)?;
                batch.set_u32s(15, &[dt, dim])?;
                batch.dispatch([dt, 1, 1], [32, 1, 1])?;

                batch.set_pipeline(&zp.zap_seq_norm_mults)?;
                batch.set_buffer(0, slab, work1_off)?;
                batch.set_u32s(
                    15,
                    &[
                        dt,
                        l.norm.scale_bits,
                        l.norm.offset_bits,
                        l.norm.ballast_frames_bits,
                        l.norm.ballast_sum_bits,
                    ],
                )?;
                batch.dispatch([1, 1, 1], [256, 1, 1])?;

                batch.set_pipeline(&zp.zap_seq_norm_apply)?;
                batch.set_buffer(0, slab, src_off)?;
                batch.set_buffer(1, slab, work1_off)?;
                batch.set_buffer(2, slab, byp_off)?;
                batch.set_u32s(15, &[td, dim, l.res_scale_bits])?;
                batch.dispatch([td.div_ceil(256), 1, 1], [256, 1, 1])?;
            }

            // Zero-copy upsample + residual add back into `e_buf` (`dt x (ds * d0)` == `t_pad x d0`)!
            self.encode_mm(&batch, &st.proj_t, slab, byp_off, slab, e_off, dt, 0, true)?;
        }

        // 3. Output zero-copy downsample (`t_out x (out_ds * d0)`) + `out_norm` + optional fused `joiner.enc`
        batch.set_pipeline(&zp.zap_rmsnorm)?;
        batch.set_buffer(0, slab, e_off)?;
        batch.set_buffer(1, slab, e_off)?;
        batch.set_buffer(2, slab, e_off)?;
        batch.set_u32s(
            15,
            &[
                t_out as u32,
                self.enc_dim,
                self.out_norm.scale_bits,
                self.out_norm.eps2_bits,
                0,
            ],
        )?;
        batch.dispatch([t_out as u32, 1, 1], [32, 1, 1])?;

        if want_proj {
            
            self.encode_mm(
                &batch,
                &self.joiner_enc,
                slab,
                e_off,
                slab,
                proj_out_off,
                t_out as u32,
                0,
                false,
            )?;
        }

        batch.commit_and_wait()?;

        let enc = if need_enc || !want_proj {
            let mut out = vec![0.0f32; t_out * self.enc_dim as usize];
            slab.read_f32(e_off, &mut out)?;
            Some(out)
        } else {
            None
        };
        let ep = if want_proj {
            let mut p_out = vec![0.0f32; t_out * jdim];
            slab.read_f32(proj_out_off, &mut p_out)?;
            Some(p_out)
        } else {
            None
        };
        arena.trim_oversized(&self.rt.dev);
        Ok(EncodedTurn {
            enc,
            ep,
            te: t_out,
        })
    }
}

impl FullEncoderBackend for MetalZapformerEncoder {
    fn encode_full(&self, feats: &[f32], t: usize, lang: usize) -> Option<(Vec<f32>, usize)> {
        if !(9..=60_000).contains(&t)
            || feats.len() < t * 80
            || lang >= self.lang_vec_offs.len()
        {
            return None;
        }
        match self.run_gpu(feats, t, lang, true, false) {
            Ok(res) => Some((res.enc?, res.te)),
            Err(e) => {
                eprintln!("pulk-cmd metal zapformer fallback to cpu: {e}");
                None
            }
        }
    }

    fn encode_full_with_proj(
        &self,
        feats: &[f32],
        t: usize,
        lang: usize,
        need_enc: bool,
    ) -> Option<EncodedTurn> {
        if !(9..=60_000).contains(&t)
            || feats.len() < t * 80
            || lang >= self.lang_vec_offs.len()
        {
            return None;
        }
        match self.run_gpu(feats, t, lang, need_enc, true) {
            Ok(res) => Some(res),
            Err(e) => {
                eprintln!("pulk-cmd metal zapformer fallback to cpu: {e}");
                None
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(target_os = "macos")]
    use crate::cli;

    #[cfg(target_os = "macos")]
    fn cosine_sim_and_max_diff(a: &[f32], b: &[f32]) -> (f64, f32) {
        assert_eq!(a.len(), b.len());
        let (mut dot, mut na, mut nb, mut max_diff) = (0.0f64, 0.0f64, 0.0f64, 0.0f32);
        for (&x, &y) in a.iter().zip(b) {
            assert!(y.is_finite(), "non-finite GPU encoder output");
            dot += f64::from(x) * f64::from(y);
            na += f64::from(x) * f64::from(x);
            nb += f64::from(y) * f64::from(y);
            max_diff = max_diff.max((x - y).abs());
        }
        (dot / (na.sqrt() * nb.sqrt()), max_diff)
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn metal_encoder_matches_cpu_on_real_model() {
        let model_path = cli::default_model_path();
        let vad_path = cli::default_vad_path();
        if !model_path.exists() || !vad_path.exists() {
            eprintln!("skipping real-model parity test: models not downloaded");
            return;
        }
        let models = tinyasr::Models::load_file(&model_path, &vad_path).expect("load models");
        let gpu = MetalZipformerEncoder::from_models(&models).expect("init MetalZipformerEncoder");

        // Synthesize 3 seconds of speech-like multi-harmonic signal so fbank features are non-trivial.
        let n_samples = 16_000 * 3;
        let pcm: Vec<f32> = (0..n_samples)
            .map(|i| {
                let s = i as f32 / 16_000.0;
                let env = (s * 4.0).sin().abs();
                env * (0.25 * (2.0 * std::f32::consts::PI * 220.0 * s).sin()
                    + 0.15 * (2.0 * std::f32::consts::PI * 520.0 * s).sin()
                    + 0.10 * (2.0 * std::f32::consts::PI * 1100.0 * s).sin())
            })
            .collect();
        let (feats, t) = models.compute_fbank(&pcm);
        assert!(t > 100);

        let (cpu_out, cpu_t) = models.encode_full_cpu(&feats, t, 0);
        let (gpu_out, gpu_t) = gpu.encode_full(&feats, t, 0).expect("gpu encode_full");
        assert_eq!(cpu_t, gpu_t);
        let (cos_sim, max_diff) = cosine_sim_and_max_diff(&cpu_out, &gpu_out);
        eprintln!(
            "parity(t={t}, t_out={cpu_t}, weights={:.1} MiB): cos_sim={cos_sim:.6}, max_diff={max_diff:.5}",
            gpu.weights.len_bytes() as f64 / (1024.0 * 1024.0)
        );
        assert!(
            cos_sim > 0.999,
            "GPU vs CPU encoder cosine similarity too low: {cos_sim} (max_diff={max_diff})"
        );
        assert!(
            gpu.weights.len_bytes() < 64 * 1024 * 1024,
            "expected native q4+f16 GPU weights < 64 MiB, got {} B",
            gpu.weights.len_bytes()
        );

        // Verify fused `encode_full_with_proj` produces identical `enc` and projected `ep`.
        let turn = gpu
            .encode_full_with_proj(&feats, t, 0, true)
            .expect("encode_full_with_proj");
        assert_eq!(turn.te, cpu_t);
        let (enc_cos, _) = cosine_sim_and_max_diff(&gpu_out, turn.enc.as_ref().unwrap());
        assert!(enc_cos > 0.999999);
        if let Some(view) = models.zipformer_view() {
            let cpu_ep = view.joiner_enc.apply(&cpu_out, cpu_t);
            let (ep_cos, ep_max) = cosine_sim_and_max_diff(&cpu_ep, turn.ep.as_ref().unwrap());
            eprintln!("parity(ep, t_out={cpu_t}): cos_sim={ep_cos:.6}, max_diff={ep_max:.5}");
            assert!(ep_cos > 0.999, "fused joiner.enc cos_sim too low: {ep_cos}");
        }

        // Also test long-form (15s, tc > 700 > 256) to exercise wide 64x64 mm_q4, multi-tile bmm and softmax t > 256.
        let long_pcm: Vec<f32> = (0..(16_000 * 15))
            .map(|i| {
                let s = i as f32 / 16_000.0;
                let env = (s * 3.0).sin().abs();
                env * (0.25 * (2.0 * std::f32::consts::PI * 220.0 * s).sin()
                    + 0.15 * (2.0 * std::f32::consts::PI * 520.0 * s).sin())
            })
            .collect();
        let (l_feats, l_t) = models.compute_fbank(&long_pcm);
        let (l_cpu, l_ct) = models.encode_full_cpu(&l_feats, l_t, 0);
        let (l_gpu, l_gt) = gpu.encode_full(&l_feats, l_t, 0).expect("gpu long encode_full");
        assert_eq!(l_ct, l_gt);
        let (l_cos, l_max) = cosine_sim_and_max_diff(&l_cpu, &l_gpu);
        eprintln!("parity(t={l_t}, t_out={l_ct}): cos_sim={l_cos:.6}, max_diff={l_max:.5}");
        assert!(
            l_cos > 0.999,
            "GPU vs CPU long encoder cosine similarity too low: {l_cos} (max_diff={l_max})"
        );

        // Edge cases:
        // 1. Tiny/invalid inputs return None cleanly (CPU fallback).
        assert!(gpu.encode_full(&[], 0, 0).is_none());
        assert!(gpu.encode_full(&[0.0; 8 * 80], 8, 0).is_none());
        assert!(gpu.encode_full(&[0.0; 20 * 80], 20, 999).is_none());

        // 2. Minimum valid t=9 (`tc=1`, single edge-padded frame) runs cleanly on GPU;
        //    FP32 `from_spec` matches CPU > 0.999999 and FP16/q4 `from_models` matches > 0.995,
        //    while any >=300 ms window (t=30) matches > 0.999!
        let (min_cpu, min_ct) = models.encode_full_cpu(&feats[..9 * 80], 9, 0);
        let (min_gpu, min_gt) = gpu.encode_full(&feats[..9 * 80], 9, 0).expect("t=9 gpu");
        assert_eq!(min_ct, min_gt);
        let (min_cos, min_max) = cosine_sim_and_max_diff(&min_cpu, &min_gpu);
        let gpu_fp32 = MetalZipformerEncoder::from_spec(
            MetalRuntime::shared().unwrap(),
            models.zipformer_encoder_spec().unwrap(),
        )
        .expect("from_spec");
        let (min_fp32, _) = gpu_fp32.encode_full(&feats[..9 * 80], 9, 0).expect("t=9 fp32");
        let (min_fp32_cos, _) = cosine_sim_and_max_diff(&min_cpu, &min_fp32);
        let (q4_vs_fp32_cos, _) = cosine_sim_and_max_diff(&min_gpu, &min_fp32);
        let (t30_cpu, t30_ct) = models.encode_full_cpu(&feats[..30 * 80], 30, 0);
        let (t30_gpu, t30_gt) = gpu.encode_full(&feats[..30 * 80], 30, 0).expect("t=30 gpu");
        assert_eq!(t30_ct, t30_gt);
        let (t30_cos, t30_max) = cosine_sim_and_max_diff(&t30_cpu, &t30_gpu);
        eprintln!(
            "t=9 q4/f16: cos_sim={min_cos:.6} (max={min_max:.5}, vs_fp32={q4_vs_fp32_cos:.6}) | t=30 q4/f16: cos_sim={t30_cos:.6} (max={t30_max:.5})"
        );
        assert!(q4_vs_fp32_cos > 0.999, "t=9 q4/f16 vs fp32 cos_sim too low: {q4_vs_fp32_cos}");
        assert!(min_cos > 0.995 && min_fp32_cos > 0.995, "t=9 cos_sim too low: {min_cos}");
        assert!(t30_cos > 0.999, "t=30 q4/f16 cos_sim too low: {t30_cos}");

        // 3. Shrinking t (reusing ScratchArena after t=1500, narrow-M tiles) + non-zero language index (lang=1)
        // produces no stale-buffer corruption and matches CPU.
        let lang_idx = if models.langs().len() > 1 { 1 } else { 0 };
        let (s_cpu, s_ct) = models.encode_full_cpu(&feats[..120 * 80], 120, lang_idx);
        let (s_gpu, s_gt) = gpu
            .encode_full(&feats[..120 * 80], 120, lang_idx)
            .expect("shrunk t=120 gpu");
        assert_eq!(s_ct, s_gt);
        let (s_cos, _) = cosine_sim_and_max_diff(&s_cpu, &s_gpu);
        assert!(
            s_cos > 0.999,
            "shrunk/lang={lang_idx} cos_sim too low: {s_cos}"
        );

        // 4. Verify all additional downloaded language packs (including fr-de.tzf, zh.tzf, and any arch=1 Zapformer packs).
        for asset in crate::models::LANG_PACKS {
            if asset.filename == crate::models::DEFAULT_MODEL_FILE {
                continue;
            }
            let p = crate::models::models_dir().join(asset.filename);
            if !p.exists() {
                continue;
            }
            let pack_name = asset.filename;
            let pm = tinyasr::Models::load_file(&p, &vad_path).expect("load extra pack");
            let pg = build_metal_encoder(&pm).expect("init extra pack gpu");
            let (pf, pt) = pm.compute_fbank(&pcm);
            let (pc, pct) = pm.encode_full_cpu(&pf, pt, 0);
            let (pg_out, pgt) = pg.encode_full(&pf, pt, 0).expect("extra pack gpu encode_full");
            assert_eq!(pct, pgt, "{pack_name} frame count mismatch");
            let (pcos, pmax) = cosine_sim_and_max_diff(&pc, &pg_out);
            eprintln!("parity({pack_name}, t={pt}, t_out={pct}): cos_sim={pcos:.6}, max_diff={pmax:.5}");
            assert!(
                pcos > 0.999,
                "{pack_name} GPU vs CPU cosine similarity too low: {pcos} (max_diff={pmax})"
            );
        }
    }

    #[cfg(target_os = "macos")]
    fn build_synthetic_tzf7_zapformer_bytes() -> Vec<u8> {
        struct TzfWriter {
            cfg: Vec<(String, i32)>,
            text: Vec<(String, String)>,
            tensors: Vec<u8>,
            n_tensors: u32,
            seed: u64,
        }

        impl TzfWriter {
            fn new() -> Self {
                Self {
                    cfg: Vec::new(),
                    text: Vec::new(),
                    tensors: Vec::new(),
                    n_tensors: 0,
                    seed: 0x9e37_79b9_7f4a_7c15,
                }
            }

            fn next_val(&mut self, amp: f32) -> f32 {
                self.seed = self
                    .seed
                    .wrapping_mul(6364136223846793005)
                    .wrapping_add(1442695040888963407);
                let u = ((self.seed >> 40) as i32 - (1 << 23)) as f32 / ((1 << 23) as f32);
                u * amp
            }

            fn push_str(buf: &mut Vec<u8>, s: &str) {
                buf.extend_from_slice(&(s.len() as u16).to_le_bytes());
                buf.extend_from_slice(s.as_bytes());
            }

            fn align4(buf: &mut Vec<u8>) {
                while !buf.len().is_multiple_of(4) {
                    buf.push(0);
                }
            }

            fn add_f32(&mut self, name: &str, dims: &[u32], vals: &[f32]) {
                let n: usize = dims.iter().map(|&d| d as usize).product();
                assert_eq!(vals.len(), n, "{name}");
                Self::push_str(&mut self.tensors, name);
                self.tensors.push(0); // F32
                self.tensors.push(dims.len() as u8);
                for &d in dims {
                    self.tensors.extend_from_slice(&d.to_le_bytes());
                }
                Self::align4(&mut self.tensors);
                for &v in vals {
                    self.tensors.extend_from_slice(&v.to_le_bytes());
                }
                self.n_tensors += 1;
            }

            fn add_rand_f32(&mut self, name: &str, dims: &[u32], amp: f32) {
                let n: usize = dims.iter().map(|&d| d as usize).product();
                let vals: Vec<f32> = (0..n).map(|_| self.next_val(amp)).collect();
                self.add_f32(name, dims, &vals);
            }

            fn add_rand_q4_g64_s16(&mut self, name: &str, rows: usize, cols: usize, scale_amp: f32) {
                Self::push_str(&mut self.tensors, name);
                self.tensors.push(1); // integer
                self.tensors.push(2); // 2D
                self.tensors.extend_from_slice(&(rows as u32).to_le_bytes());
                self.tensors.extend_from_slice(&(cols as u32).to_le_bytes());
                self.tensors.push(4); // 4-bit
                self.tensors.extend_from_slice(&64u32.to_le_bytes()); // group = 64
                self.tensors.push(1); // st = 1 (f16 scales)
                Self::align4(&mut self.tensors);
                let row_pad = cols.div_ceil(64) * 64;
                for _ in 0..rows {
                    for p in 0..(row_pad / 2) {
                        let c0 = p * 2;
                        let c1 = c0 + 1;
                        let q0 = if c0 < cols {
                            ((self.next_val(7.0).round() as i32).clamp(-8, 7) + 8) as u8
                        } else {
                            8u8
                        };
                        let q1 = if c1 < cols {
                            ((self.next_val(7.0).round() as i32).clamp(-8, 7) + 8) as u8
                        } else {
                            8u8
                        };
                        self.tensors.push((q0 & 0x0f) | ((q1 & 0x0f) << 4));
                    }
                }
                Self::align4(&mut self.tensors);
                let ng = row_pad / 64;
                for _ in 0..(rows * ng) {
                    let sc = (self.next_val(scale_amp).abs() + 0.002) * scale_amp;
                    let h = f32_to_f16(sc);
                    self.tensors.extend_from_slice(&h.to_le_bytes());
                }
                self.n_tensors += 1;
            }
        }

        // To make `Tensors::parse_cursor`'s `r.align4()` match identically regardless of header length,
        // write tensors directly into the final buffer after writing `cfg` and `text`!
        let cfg = [
            ("arch", 1i32),
            ("left_context", 32),
            ("chunk", 16),
            ("context", 2),
            ("n_stacks", 2),
            ("output_downsampling_factor", 2),
            // Stack 0: ds=1, dim=64, kernel=7 (with conv_module & ff2, vd=16 -> bmm16)
            ("encoder_dim.0", 64),
            ("num_encoder_layers.0", 1),
            ("downsampling_factor.0", 1),
            ("num_heads.0", 4),
            ("query_head_dim.0", 16),
            ("value_head_dim.0", 16),
            ("pos_head_dim.0", 8),
            ("cnn_module_kernel.0", 7),
            // Stack 1: ds=4, dim=96 (non-multiple of 64 -> padded q4_g64_s16!), kernel=0 (no conv/ff2), vd=24 (>16 -> bmm_apply)
            ("encoder_dim.1", 96),
            ("num_encoder_layers.1", 1),
            ("downsampling_factor.1", 4),
            ("num_heads.1", 3),
            ("query_head_dim.1", 16),
            ("value_head_dim.1", 24),
            ("pos_head_dim.1", 8),
            ("cnn_module_kernel.1", 0),
            ("n_langs", 2),
            ("shared", 4),
            ("lang_size", 4),
        ];
        let text = [("arch", "zapformer"), ("lang.0", "en"), ("lang.1", "de")];
        let mut w = TzfWriter::new();
        for &(k, v) in &cfg {
            w.cfg.push((k.to_owned(), v));
        }
        for &(k, v) in &text {
            w.text.push((k.to_owned(), v.to_owned()));
        }

        let mut hdr = Vec::new();
        hdr.extend_from_slice(b"TZF7");
        hdr.extend_from_slice(&(w.cfg.len() as u32).to_le_bytes());
        for (k, v) in &w.cfg {
            TzfWriter::push_str(&mut hdr, k);
            hdr.extend_from_slice(&v.to_le_bytes());
        }
        hdr.extend_from_slice(&(w.text.len() as u32).to_le_bytes());
        for (k, v) in &w.text {
            TzfWriter::push_str(&mut hdr, k);
            TzfWriter::push_str(&mut hdr, v);
        }
        let n_tensors_pos = hdr.len();
        hdr.extend_from_slice(&0u32.to_le_bytes());
        w.tensors = hdr;

        // ZapEmbed (d0 = 64)
        w.add_rand_f32("encoder_embed.conv.0.weight", &[16, 1, 3, 3], 0.25);
        w.add_rand_f32("encoder_embed.conv.0.bias", &[16], 0.05);
        w.add_rand_f32("encoder_embed.conv.3.weight", &[64, 16, 3, 3], 0.15);
        w.add_rand_f32("encoder_embed.conv.3.bias", &[64], 0.05);
        w.add_rand_f32("encoder_embed.conv.5.weight", &[128, 64, 3, 3], 0.10);
        w.add_rand_f32("encoder_embed.conv.5.bias", &[128], 0.05);
        w.add_rand_f32("encoder_embed.convnext.depthwise_conv.weight", &[128, 49], 0.15);
        w.add_rand_f32("encoder_embed.convnext.depthwise_conv.bias", &[128], 0.05);
        w.add_rand_q4_g64_s16("encoder_embed.convnext.pointwise_conv1.weight", 256, 128, 0.08);
        w.add_rand_f32("encoder_embed.convnext.pointwise_conv1.bias", &[256], 0.05);
        w.add_rand_q4_g64_s16("encoder_embed.convnext.pointwise_conv2.weight", 128, 256, 0.08);
        w.add_rand_f32("encoder_embed.convnext.pointwise_conv2.bias", &[128], 0.05);
        w.add_rand_f32("encoder_embed.out.weight", &[64, 2432], 0.05);
        w.add_rand_f32("encoder_embed.out.bias", &[64], 0.05);

        w.add_f32("encoder.out_norm.scale", &[1], &[1.05]);
        w.add_f32("encoder.out_norm.eps", &[1], &[1e-5]);

        // Stacks 0 & 1
        let stack_specs = [
            (0usize, 1usize, 64usize, 4usize, 16usize, 16usize, 8usize, 7usize),
            (1usize, 4usize, 96usize, 3usize, 16usize, 24usize, 8usize, 0usize),
        ];
        for (s, ds, dim, heads, qd, vd, pd, kernel) in stack_specs {
            let sb = format!("encoder.encoders.{s}");
            w.add_rand_q4_g64_s16(&format!("{sb}.proj.weight"), dim, 64 * ds, 0.08);
            w.add_f32(&format!("{sb}.input_scale"), &[1], &[0.85]);
            w.add_f32(&format!("{sb}.residual_scales"), &[2], &[0.9, 0.45]);

            let lb = format!("{sb}.layers.0");
            w.add_rand_q4_g64_s16(&format!("{lb}.feed_forward1.in_proj.weight"), 160, dim, 0.08);
            w.add_rand_f32(&format!("{lb}.feed_forward1.in_proj.bias"), &[160], 0.04);
            w.add_rand_q4_g64_s16(&format!("{lb}.feed_forward1.out_proj.weight"), dim, 160, 0.08);
            w.add_rand_f32(&format!("{lb}.feed_forward1.out_proj.bias"), &[dim as u32], 0.04);

            w.add_f32(&format!("{lb}.self_attn.in_norm.scale"), &[1], &[1.1]);
            w.add_f32(&format!("{lb}.self_attn.in_norm.eps"), &[1], &[1e-5]);
            let qkp_out = heads * (2 * qd + pd);
            w.add_rand_q4_g64_s16(&format!("{lb}.self_attn.qkp_in_proj.weight"), qkp_out, dim, 0.08);
            w.add_rand_f32(&format!("{lb}.self_attn.qkp_in_proj.bias"), &[qkp_out as u32], 0.04);
            w.add_rand_f32(&format!("{lb}.self_attn.rel_pos.weight"), &[(heads * pd) as u32, 128], 0.08);
            let vg_out = 3 * heads * vd;
            w.add_rand_q4_g64_s16(&format!("{lb}.self_attn.vg_in_proj.weight"), vg_out, dim, 0.08);
            w.add_rand_f32(&format!("{lb}.self_attn.vg_in_proj.bias"), &[vg_out as u32], 0.04);
            w.add_rand_f32(&format!("{lb}.self_attn.weighted_mean.weights"), &[(heads * vd) as u32], 0.3);
            w.add_rand_q4_g64_s16(&format!("{lb}.self_attn.out_proj.weight"), dim, heads * vd, 0.08);
            w.add_rand_f32(&format!("{lb}.self_attn.out_proj.bias"), &[dim as u32], 0.04);

            if kernel > 0 {
                w.add_rand_q4_g64_s16(&format!("{lb}.conv_module.in_proj.weight"), 2 * dim, dim, 0.08);
                w.add_rand_f32(&format!("{lb}.conv_module.in_proj.bias"), &[(2 * dim) as u32], 0.04);
                w.add_rand_f32(&format!("{lb}.conv_module.depthwise_conv.weight"), &[dim as u32, kernel as u32], 0.15);
                w.add_rand_f32(&format!("{lb}.conv_module.weighted_mean.weights"), &[dim as u32], 0.25);
                w.add_rand_q4_g64_s16(&format!("{lb}.conv_module.out_proj.weight"), dim, dim, 0.08);
                w.add_rand_f32(&format!("{lb}.conv_module.out_proj.bias"), &[dim as u32], 0.04);

                w.add_rand_q4_g64_s16(&format!("{lb}.feed_forward2.in_proj.weight"), 128, dim, 0.08);
                w.add_rand_f32(&format!("{lb}.feed_forward2.in_proj.bias"), &[128], 0.04);
                w.add_rand_q4_g64_s16(&format!("{lb}.feed_forward2.out_proj.weight"), dim, 128, 0.08);
                w.add_rand_f32(&format!("{lb}.feed_forward2.out_proj.bias"), &[dim as u32], 0.04);
            }

            w.add_f32(&format!("{lb}.norm.scale"), &[1], &[0.95]);
            w.add_f32(&format!("{lb}.norm.offset"), &[1], &[0.05]);
            w.add_f32(&format!("{lb}.norm.ballast_rms"), &[1], &[0.8]);
            w.add_f32(&format!("{lb}.norm.ballast_frames"), &[1], &[0.5]);
        }

        // Languages + Decoder + Joiner (d0=64, enc_dim=128, dec_dim=64, jdim=64, vocab=12)
        w.add_rand_f32("lang_embed.weight", &[2, 64], 0.15);
        w.add_rand_f32("decoder.embedding.weight", &[12, 64], 0.2);
        w.add_rand_f32("decoder.conv.weight", &[64, 4, 2], 0.15);
        w.add_rand_q4_g64_s16("joiner.encoder_proj.weight", 64, 128, 0.08);
        w.add_rand_f32("joiner.encoder_proj.bias", &[64], 0.03);
        w.add_rand_f32("joiner.decoder_proj.weight", &[64, 64], 0.08);
        w.add_rand_f32("joiner.decoder_proj.bias", &[64], 0.03);
        w.add_rand_f32("joiner.output_linear.weight", &[12, 64], 0.1);
        w.add_rand_f32("joiner.output_linear.bias", &[12], 0.02);

        let n_tensors = w.n_tensors;
        let mut out = w.tensors;
        out[n_tensors_pos..n_tensors_pos + 4].copy_from_slice(&n_tensors.to_le_bytes());

        let pieces = [
            "<blk>", "▁a", "▁b", ".", "▁the", "▁cat", "▁sat", "▁on", "▁der", "▁und", "▁ist", "▁ein",
        ];
        out.extend_from_slice(&(pieces.len() as u32).to_le_bytes());
        for p in &pieces {
            TzfWriter::push_str(&mut out, p);
        }
        out
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn metal_zapformer_encoder_matches_cpu_on_tzf7_model() {
        let vad_path = cli::default_vad_path();
        if !vad_path.exists() {
            eprintln!("skipping TZF7 Zapformer GPU parity test: silero_vad.onnx not downloaded");
            return;
        }
        let vad_bytes = std::fs::read(&vad_path).expect("read vad");
        let tzf_bytes = build_synthetic_tzf7_zapformer_bytes();
        let models = tinyasr::Models::load(tinyasr::Files {
            asr: &tzf_bytes,
            vad: &vad_bytes,
        })
        .expect("parse synthetic TZF7 Zapformer");
        assert!(models.zapformer_view().is_some());

        let gpu = build_metal_encoder(&models).expect("build MetalZapformerEncoder");

        // Test t=9 (minimum valid, tc=1 -> t_pad=4 padding!), 3s (narrow/medium), 15s (wide 64x64 + multi-tile bmm), and lang=1!
        let long_pcm: Vec<f32> = (0..(16_000 * 15))
            .map(|i| {
                let s = i as f32 / 16_000.0;
                let env = (s * 3.7).sin().abs();
                env * (0.25 * (2.0 * std::f32::consts::PI * 210.0 * s).sin()
                    + 0.15 * (2.0 * std::f32::consts::PI * 530.0 * s).sin()
                    + 0.10 * (2.0 * std::f32::consts::PI * 980.0 * s).sin())
            })
            .collect();
        let (feats, full_t) = models.compute_fbank(&long_pcm);

        for &(t, lang) in &[(9usize, 0usize), (137, 0), (301, 1), (full_t, 0)] {
            let sub = &feats[..t * 80];
            let (cpu_out, cpu_t) = models.encode_full_cpu(sub, t, lang);
            let (gpu_out, gpu_t) = gpu.encode_full(sub, t, lang).expect("zapformer gpu encode_full");
            assert_eq!(cpu_t, gpu_t, "t={t} frame mismatch");
            let (cos_sim, max_diff) = cosine_sim_and_max_diff(&cpu_out, &gpu_out);
            eprintln!(
                "zapformer parity(t={t}, lang={lang}, t_out={cpu_t}): cos_sim={cos_sim:.6}, max_diff={max_diff:.5}"
            );
            assert!(
                cos_sim > 0.999,
                "Zapformer GPU vs CPU cos_sim too low at t={t}, lang={lang}: {cos_sim} (max_diff={max_diff})"
            );
        }

        // Verify fused `encode_full_with_proj` on Zapformer (`need_enc = false` and `need_enc = true`).
        let (cpu_out, cpu_t) = models.encode_full_cpu(&feats[..301 * 80], 301, 0);
        let view = models.zapformer_view().unwrap();
        let cpu_ep = view.joiner_enc.apply(&cpu_out, cpu_t);
        let turn_ep_only = gpu
            .encode_full_with_proj(&feats[..301 * 80], 301, 0, false)
            .expect("zapformer encode_full_with_proj");
        assert!(turn_ep_only.enc.is_none());
        assert_eq!(turn_ep_only.te, cpu_t);
        let (ep_cos, ep_max) = cosine_sim_and_max_diff(&cpu_ep, turn_ep_only.ep.as_ref().unwrap());
        eprintln!("zapformer parity(ep, t=301): cos_sim={ep_cos:.6}, max_diff={ep_max:.5}");
        assert!(ep_cos > 0.999, "Zapformer ep cos_sim too low: {ep_cos}");

        // Invalid boundary checks
        assert!(gpu.encode_full(&[], 0, 0).is_none());
        assert!(gpu.encode_full(&[0.0; 8 * 80], 8, 0).is_none());
        assert!(gpu.encode_full(&[0.0; 20 * 80], 20, 99).is_none());
    }

    #[test]
    fn weight_builder_rejects_malformed_specs() {
        let mut wb = WeightBuilder::new();
        let bad = ZipformerLinearSpec {
            n_out: 16,
            n_in: 12,
            w: vec![0.0; 16 * 12],
            b: Some(vec![0.0; 16]),
        };
        assert!(wb.push_linear(&bad, true).is_err());
        assert!(wb.push_linear(&bad, false).is_ok());

        let zero_heads = ZipformerSelfAttnSpec {
            inp: ZipformerLinearSpec {
                n_out: 16,
                n_in: 16,
                w: vec![0.0; 16 * 16],
                b: None,
            },
            out: ZipformerLinearSpec {
                n_out: 16,
                n_in: 16,
                w: vec![0.0; 16 * 16],
                b: None,
            },
            heads: 0,
        };
        assert!(wb.push_self_attn(&zero_heads).is_err());
    }

    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "manual benchmark: cargo test --release bench_metal_vs_cpu_encoder -- --ignored --nocapture"]
    fn bench_metal_vs_cpu_encoder() {
        use std::time::Instant;
        let model_path = cli::default_model_path();
        let vad_path = cli::default_vad_path();
        let para_path = cli::default_para_path();
        let t_load = Instant::now();
        let mut models = tinyasr::Models::load_file(&model_path, &vad_path).expect("load models");
        let threads = std::thread::available_parallelism()
            .map(|n| n.get().min(8))
            .unwrap_or(4);
        models.set_threads(threads);
        let load_ms = t_load.elapsed().as_secs_f64() * 1000.0;

        let t_gpu_init = Instant::now();
        let gpu = MetalZipformerEncoder::from_models(&models).expect("init MetalZipformerEncoder");
        let gpu_init_ms = t_gpu_init.elapsed().as_secs_f64() * 1000.0;
        eprintln!(
            "load={load_ms:.1}ms, gpu_init={gpu_init_ms:.1}ms (threads={threads}, weights={} MiB)",
            gpu.weights.len_bytes() / (1024 * 1024)
        );

        for secs in [3usize, 10, 20, 30] {
            let pcm: Vec<f32> = (0..(16_000 * secs))
                .map(|i| {
                    let s = i as f32 / 16_000.0;
                    (s * 3.0).sin().abs() * 0.25 * (2.0 * std::f32::consts::PI * 220.0 * s).sin()
                })
                .collect();
            let (feats, t) = models.compute_fbank(&pcm);
            // Warmup both
            let _ = models.encode_full_cpu(&feats, t, 0);
            let _ = gpu.encode_full(&feats, t, 0).unwrap();

            let iters = if secs <= 10 { 5 } else { 3 };
            let t0 = Instant::now();
            for _ in 0..iters {
                let _ = models.encode_full_cpu(&feats, t, 0);
            }
            let cpu_ms = t0.elapsed().as_secs_f64() * 1000.0 / iters as f64;

            let t1 = Instant::now();
            for _ in 0..iters {
                let _ = gpu.encode_full(&feats, t, 0).unwrap();
            }
            let gpu_ms = t1.elapsed().as_secs_f64() * 1000.0 / iters as f64;
            eprintln!(
                "encode_full({secs:2}s, t={t:4}): CPU={cpu_ms:6.1}ms | Metal={gpu_ms:5.1}ms | speedup={:.2}x",
                cpu_ms / gpu_ms
            );
        }

        let default_wav = std::path::PathBuf::from("/tmp/pulk_bench_long.wav");
        let (wav_path, cleanup_wav) = if default_wav.exists() {
            (default_wav, false)
        } else {
            let gen_wav = std::env::temp_dir().join(format!(
                "pulk_bench_50s_{}.wav",
                std::process::id()
            ));
            let passage = "The quick brown fox jumps over the lazy dog while testing real time neural speech recognition on Apple Silicon Metal hardware. ".repeat(11);
            let ok = std::process::Command::new("/usr/bin/say")
                .args([
                    "-o",
                    gen_wav.to_str().unwrap(),
                    "--file-format=WAVE",
                    "--data-format=LEI16@16000",
                    &passage,
                ])
                .status()
                .is_ok_and(|s| s.success());
            (gen_wav, ok)
        };
        if wav_path.exists() {
            let samples = crate::wav::read_wav_16khz_mono(&wav_path).expect("read bench wav");
            if cleanup_wav {
                let _ = std::fs::remove_file(&wav_path);
            }
            let secs_audio = samples.len() as f64 / 16_000.0;
            let eng_cpu =
                crate::engine::PulkCmdEngine::load_for_transcribe(&model_path, &vad_path, &para_path, false)
                    .expect("load cpu engine");
            let eng_gpu =
                crate::engine::PulkCmdEngine::load_for_transcribe(&model_path, &vad_path, &para_path, true)
                    .expect("load gpu engine");
            // Warmup
            let out_cpu = eng_cpu.transcribe_samples(&samples, &[]).unwrap();
            let out_gpu = eng_gpu.transcribe_samples(&samples, &[]).unwrap();
            assert!(!out_cpu.is_empty() && !out_gpu.is_empty());

            let t0 = Instant::now();
            for _ in 0..3 {
                let _ = eng_cpu.transcribe_samples(&samples, &[]).unwrap();
            }
            let cpu_ms = t0.elapsed().as_secs_f64() * 1000.0 / 3.0;

            let t1 = Instant::now();
            for _ in 0..3 {
                let _ = eng_gpu.transcribe_samples(&samples, &[]).unwrap();
            }
            let gpu_ms = t1.elapsed().as_secs_f64() * 1000.0 / 3.0;
            eprintln!(
                "transcribe_samples({secs_audio:.1}s speech): CPU={cpu_ms:6.1}ms | Metal={gpu_ms:5.1}ms | speedup={:.2}x",
                cpu_ms / gpu_ms
            );
        }
    }
}
