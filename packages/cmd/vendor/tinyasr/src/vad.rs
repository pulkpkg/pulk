//! Silero VAD v5 / v6 (16 kHz branch of silero_vad.onnx): speech probability per 512-sample chunk.
//!
//! STFT as a convolution (256-sample window, hop 128) -> magnitude -> 4 convolutions (k=3) with ReLU -> LSTM cell
//! (128) -> ReLU -> linear -> sigmoid. The model sees 64 samples of the previous chunk before each chunk.

use alloc::vec;
use alloc::vec::Vec;

use crate::kernels::{Packed, gemm_into, sigmoid, tanh};

#[cfg(not(feature = "std"))]
use crate::compat::F32Ext;
use crate::onnx::Graph;

pub const CHUNK: usize = 512;
const CTX: usize = 64;
const H: usize = 128;

struct Conv {
    w: Packed, // out x (in * 3), [in channel][tap]
    b: Vec<f32>,
    stride: usize,
}

pub struct Vad {
    basis: Packed, // 258 x 256: rows 0..129 real, 129..258 imaginary
    convs: Vec<Conv>,
    w_ih: Packed,
    w_hh: Packed,
    b: Vec<f32>, // b_ih + b_hh
    out_w: Vec<f32>,
    out_b: f32,
}

/// The running state of one audio stream (with reusable scratch buffers for zero-alloc `Vad::chunk`).
#[derive(Clone)]
pub struct VadState {
    h: Vec<f32>,
    c: Vec<f32>,
    ctx: Vec<f32>,
    pad: Vec<f32>,
    frames: Vec<f32>,
    spec: Vec<f32>,
    buf_a: Vec<f32>,
    buf_b: Vec<f32>,
    col: Vec<f32>,
    gi: Vec<f32>,
    gh: Vec<f32>,
}

impl VadState {
    pub fn new() -> VadState {
        const T0: usize = (CTX + CHUNK + 64 - 256) / 128 + 1;
        VadState {
            h: vec![0.0; H],
            c: vec![0.0; H],
            ctx: vec![0.0; CTX],
            pad: vec![0.0; CTX + CHUNK + 64],
            frames: vec![0.0; T0 * 256],
            spec: vec![0.0; T0 * 258],
            buf_a: vec![0.0; T0 * 129],
            buf_b: vec![0.0; T0 * 128],
            col: vec![0.0; T0 * 129 * 3],
            gi: vec![0.0; 4 * H],
            gh: vec![0.0; 4 * H],
        }
    }
}

impl Default for VadState {
    fn default() -> VadState {
        VadState::new()
    }
}

impl Vad {
    #[cold]
    pub fn from_onnx(b: &[u8]) -> Result<Vad, &'static str> {
        let g = Graph::parse(b)?;
        // weights of the 16 kHz branch: v6 prefixes them with "16k/", v5 with "If_0_then_branch__Inline_0__"
        let pfx = if g.tensor("16k/stft.forward_basis_buffer").is_ok() {
            "16k/"
        } else {
            "If_0_then_branch__Inline_0__"
        };
        let w = |name: &str| -> Result<Vec<f32>, &'static str> {
            let mut key = alloc::string::String::from(pfx);
            key.push_str(name);
            Ok(g.tensor(&key).map_err(|_| "silero_vad.onnx: weights not found (Silero VAD v5 or v6 expected)")?.f32s())
        };
        // a weight of exactly n values
        let wn = |name: &str, n: usize| -> Result<Vec<f32>, &'static str> {
            let v = w(name)?;
            if v.len() == n { Ok(v) } else { Err("silero_vad.onnx: a weight has an unexpected size (Silero VAD v5 or v6 expected)") }
        };
        let basis = wn("stft.forward_basis_buffer", 258 * 256)?;
        let mut convs = Vec::new();
        for (i, (cin, cout, stride)) in [(129, 128, 1), (128, 64, 2), (64, 64, 2), (64, 128, 1)].into_iter().enumerate() {
            let wt = wn(&crate::compat::cat_idx("encoder.", i, ".reparam_conv.weight"), cout * cin * 3)?;
            convs.push(Conv { w: Packed::from_rows(&wt, cout, cin * 3), b: wn(&crate::compat::cat_idx("encoder.", i, ".reparam_conv.bias"), cout)?, stride });
        }
        let (bi, bh) = (wn("decoder.rnn.bias_ih", 4 * H)?, wn("decoder.rnn.bias_hh", 4 * H)?);
        Ok(Vad {
            basis: Packed::from_rows(&basis, 258, 256),
            convs,
            w_ih: Packed::from_rows(&wn("decoder.rnn.weight_ih", 4 * H * H)?, 4 * H, H),
            w_hh: Packed::from_rows(&wn("decoder.rnn.weight_hh", 4 * H * H)?, 4 * H, H),
            b: bi.iter().zip(&bh).map(|(a, b)| a + b).collect(),
            out_w: wn("decoder.decoder.2.weight", H)?,
            out_b: wn("decoder.decoder.2.bias", 1)?[0],
        })
    }

    /// Speech probability of the next 512 samples (zero heap allocations).
    pub fn chunk(&self, st: &mut VadState, x: &[f32]) -> f32 {
        assert_eq!(x.len(), CHUNK);
        // context + chunk, reflect-padded by 64 on the right
        let n = CTX + CHUNK;
        st.pad[..CTX].copy_from_slice(&st.ctx);
        st.pad[CTX..n].copy_from_slice(x);
        for i in 0..64 {
            st.pad[n + i] = st.pad[n - 2 - i];
        }
        st.ctx.copy_from_slice(&x[CHUNK - CTX..]);
        // STFT magnitudes: 4 frames x 129 bins (time-major)
        let t = (st.pad.len() - 256) / 128 + 1;
        for (i, f) in st.frames[..t * 256].chunks_exact_mut(256).enumerate() {
            f.copy_from_slice(&st.pad[i * 128..i * 128 + 256]);
        }
        gemm_into(&st.frames[..t * 256], t, &self.basis, None, &mut st.spec[..t * 258]);
        for (dst, r) in st.buf_a[..t * 129].chunks_exact_mut(129).zip(st.spec[..t * 258].chunks_exact(258)) {
            for k in 0..129 {
                let re = r[k];
                let im = r[129 + k];
                dst[k] = (re * re + im * im).sqrt();
            }
        }
        let (mut frames, mut ch) = (t, 129);
        let mut cur_in_a = true;
        for c in &self.convs {
            let out_t = (frames - 1) / c.stride + 1;
            let col_len = out_t * ch * 3;
            let out_len = out_t * c.w.n;
            if cur_in_a {
                im2col_into(&st.buf_a[..frames * ch], frames, ch, out_t, c.stride, &mut st.col[..col_len]);
                gemm_into(&st.col[..col_len], out_t, &c.w, Some(&c.b), &mut st.buf_b[..out_len]);
                st.buf_b[..out_len].iter_mut().for_each(|v| *v = v.max(0.0));
            } else {
                im2col_into(&st.buf_b[..frames * ch], frames, ch, out_t, c.stride, &mut st.col[..col_len]);
                gemm_into(&st.col[..col_len], out_t, &c.w, Some(&c.b), &mut st.buf_a[..out_len]);
                st.buf_a[..out_len].iter_mut().for_each(|v| *v = v.max(0.0));
            }
            cur_in_a = !cur_in_a;
            (frames, ch) = (out_t, c.w.n);
        }
        // one frame of 128 left: LSTM cell (gates i, f, g, o)
        let h_in = if cur_in_a { &st.buf_a[..H] } else { &st.buf_b[..H] };
        gemm_into(h_in, 1, &self.w_ih, Some(&self.b), &mut st.gi[..4 * H]);
        gemm_into(&st.h, 1, &self.w_hh, None, &mut st.gh[..4 * H]);
        for j in 0..H {
            let g0 = st.gi[j] + st.gh[j];
            let g1 = st.gi[H + j] + st.gh[H + j];
            let g2 = st.gi[2 * H + j] + st.gh[2 * H + j];
            let g3 = st.gi[3 * H + j] + st.gh[3 * H + j];
            let (i, f, c, o) = (sigmoid(g0), sigmoid(g1), tanh(g2), sigmoid(g3));
            st.c[j] = f * st.c[j] + i * c;
            st.h[j] = o * tanh(st.c[j]);
        }
        let z: f32 = st.h.iter().zip(&self.out_w).map(|(h, w)| h.max(0.0) * w).sum::<f32>() + self.out_b;
        sigmoid(z)
    }

    /// Batched Silero VAD over `xs.len() / CHUNK` contiguous 512-sample chunks, appending one speech probability per chunk to `out`.
    pub fn chunks_batch(&self, st: &mut VadState, xs: &[f32], out: &mut Vec<f32>) {
        let n_chunks = xs.len() / CHUNK;
        if n_chunks == 0 {
            return;
        }
        if n_chunks == 1 {
            out.push(self.chunk(st, &xs[..CHUNK]));
            return;
        }
        let n = CTX + CHUNK;
        let t = (n + 64 - 256) / 128 + 1; // 4
        let mut frames_buf = vec![0f32; n_chunks * t * 256];
        for k in 0..n_chunks {
            let x = &xs[k * CHUNK..(k + 1) * CHUNK];
            if k == 0 {
                st.pad[..CTX].copy_from_slice(&st.ctx);
            } else {
                st.pad[..CTX].copy_from_slice(&xs[k * CHUNK - CTX..k * CHUNK]);
            }
            st.pad[CTX..n].copy_from_slice(x);
            for i in 0..64 {
                st.pad[n + i] = st.pad[n - 2 - i];
            }
            let dst = &mut frames_buf[k * t * 256..(k + 1) * t * 256];
            for (i, f) in dst.chunks_exact_mut(256).enumerate() {
                f.copy_from_slice(&st.pad[i * 128..i * 128 + 256]);
            }
        }
        st.ctx.copy_from_slice(&xs[n_chunks * CHUNK - CTX..n_chunks * CHUNK]);

        let total_t = n_chunks * t;
        let mut spec = vec![0f32; total_t * 258];
        gemm_into(&frames_buf, total_t, &self.basis, None, &mut spec);
        let mut buf_a = vec![0f32; total_t * 129];
        for (dst, r) in buf_a.chunks_exact_mut(129).zip(spec.chunks_exact(258)) {
            for k in 0..129 {
                let re = r[k];
                let im = r[129 + k];
                dst[k] = (re * re + im * im).sqrt();
            }
        }
        let mut buf_b = Vec::new();
        let mut col = Vec::new();
        let (mut frames, mut ch) = (t, 129);
        let mut cur_in_a = true;
        for c in &self.convs {
            let out_t = (frames - 1) / c.stride + 1;
            let col_chunk = out_t * ch * 3;
            let out_chunk = out_t * c.w.n;
            col.resize(n_chunks * col_chunk, 0.0);
            if cur_in_a {
                buf_b.resize(n_chunks * out_chunk, 0.0);
                for k in 0..n_chunks {
                    im2col_into(
                        &buf_a[k * frames * ch..(k + 1) * frames * ch],
                        frames,
                        ch,
                        out_t,
                        c.stride,
                        &mut col[k * col_chunk..(k + 1) * col_chunk],
                    );
                }
                gemm_into(&col, n_chunks * out_t, &c.w, Some(&c.b), &mut buf_b);
                buf_b.iter_mut().for_each(|v| *v = v.max(0.0));
            } else {
                buf_a.resize(n_chunks * out_chunk, 0.0);
                for k in 0..n_chunks {
                    im2col_into(
                        &buf_b[k * frames * ch..(k + 1) * frames * ch],
                        frames,
                        ch,
                        out_t,
                        c.stride,
                        &mut col[k * col_chunk..(k + 1) * col_chunk],
                    );
                }
                gemm_into(&col, n_chunks * out_t, &c.w, Some(&c.b), &mut buf_a);
                buf_a.iter_mut().for_each(|v| *v = v.max(0.0));
            }
            cur_in_a = !cur_in_a;
            (frames, ch) = (out_t, c.w.n);
        }
        let h_in = if cur_in_a { &buf_a[..n_chunks * H] } else { &buf_b[..n_chunks * H] };
        let mut gi_all = vec![0f32; n_chunks * 4 * H];
        gemm_into(h_in, n_chunks, &self.w_ih, Some(&self.b), &mut gi_all);
        out.reserve(n_chunks);
        for k in 0..n_chunks {
            let gi = &gi_all[k * 4 * H..(k + 1) * 4 * H];
            gemm_into(&st.h, 1, &self.w_hh, None, &mut st.gh[..4 * H]);
            for j in 0..H {
                let g0 = gi[j] + st.gh[j];
                let g1 = gi[H + j] + st.gh[H + j];
                let g2 = gi[2 * H + j] + st.gh[2 * H + j];
                let g3 = gi[3 * H + j] + st.gh[3 * H + j];
                let (i, f, c, o) = (sigmoid(g0), sigmoid(g1), tanh(g2), sigmoid(g3));
                st.c[j] = f * st.c[j] + i * c;
                st.h[j] = o * tanh(st.c[j]);
            }
            let z: f32 = st.h.iter().zip(&self.out_w).map(|(h, w)| h.max(0.0) * w).sum::<f32>() + self.out_b;
            out.push(sigmoid(z));
        }
    }
}

/// Rows of [channel][tap] for a k=3, pad=1 convolution over time-major input (frames x ch), into `col`.
fn im2col_into(x: &[f32], frames: usize, ch: usize, out_frames: usize, stride: usize, col: &mut [f32]) {
    col.fill(0.0);
    for (t, row) in col.chunks_exact_mut(ch * 3).take(out_frames).enumerate() {
        for j in 0..3 {
            let src = (t * stride + j) as isize - 1;
            if src < 0 || src as usize >= frames {
                continue;
            }
            let s = &x[src as usize * ch..(src as usize + 1) * ch];
            for (i, v) in s.iter().enumerate() {
                row[i * 3 + j] = *v;
            }
        }
    }
}
