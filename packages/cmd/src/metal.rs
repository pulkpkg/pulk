#![allow(dead_code)]
//! Safe RAII wrappers around the `tb_*` Metal and AVFoundation mic bridge.

use std::fmt;

pub const KERNELS_METAL: &str = include_str!("../native/kernels.metal");
#[cfg(pulk_has_metallib)]
pub const KERNELS_METALLIB: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/kernels.metallib"));

#[allow(dead_code)]
unsafe extern "C" {
    fn tb_last_error(buf: *mut u8, len: usize) -> u64;
    fn tb_shared_device_handle() -> u64;
    fn tb_device_open(out_dev: *mut u64, out_queue: *mut u64) -> i32;
    fn tb_device_name(dev: u64, buf: *mut u8, len: usize) -> u64;
    fn tb_buffer_new(dev: u64, len: u64, out_buf: *mut u64) -> i32;
    fn tb_buffer_contents(buf: u64, out_len: *mut u64) -> *mut u8;
    fn tb_buffer_write(buf: u64, off: u64, src: *const u8, len: usize) -> i32;
    fn tb_buffer_read(buf: u64, off: u64, dst: *mut u8, len: usize) -> i32;
    fn tb_library_new(dev: u64, src: *const u8, src_len: usize, out_lib: *mut u64) -> i32;
    fn tb_library_new_data(dev: u64, data: *const u8, data_len: usize, out_lib: *mut u64) -> i32;
    fn tb_pipeline_new(
        dev: u64,
        lib: u64,
        name: *const u8,
        name_len: usize,
        consts: *const u32,
        n_consts: usize,
        out_pipe: *mut u64,
    ) -> i32;
    fn tb_cb_begin(queue: u64, out_cb: *mut u64, out_enc: *mut u64) -> i32;
    fn tb_enc_pipeline(enc: u64, pipe: u64) -> i32;
    fn tb_enc_buffer(enc: u64, index: u32, buf: u64, off: u64) -> i32;
    fn tb_enc_u32s(enc: u64, index: u32, src: *const u32, n: usize) -> i32;
    fn tb_enc_dispatch(
        enc: u64,
        gx: u32,
        gy: u32,
        gz: u32,
        tx: u32,
        ty: u32,
        tz: u32,
    ) -> i32;
    fn tb_cb_commit(cb: u64, enc: u64) -> i32;
    fn tb_cb_wait(cb: u64, out_gpu_start_ns: *mut u64, out_gpu_end_ns: *mut u64) -> i32;
    fn tb_end_encoding(enc: u64);
    fn tb_release(handle: u64);
    fn tb_mic_start() -> i32;
    fn tb_mic_start_turn(turn_id: u64) -> i32;
    fn tb_mic_read(dst: *mut u8, len: usize) -> u64;
    fn tb_mic_wake();
    fn tb_mic_cancel_turn(turn_id: u64);
    fn tb_mic_stop_turn(turn_id: u64) -> i32;
    fn tb_mic_stop() -> i32;
    fn tb_mic_name(buf: *mut u8, len: usize) -> u64;
}

#[derive(Debug)]
pub struct MetalError {
    pub code: i32,
    pub message: String,
}

impl fmt::Display for MetalError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "metal error ({}): {}", self.code, self.message)
    }
}

impl std::error::Error for MetalError {}

fn read_c_buf<const N: usize>(f: impl FnOnce(*mut u8, usize) -> u64) -> String {
    let mut buf = [0u8; N];
    let n = f(buf.as_mut_ptr(), buf.len()) as usize;
    String::from_utf8_lossy(&buf[..n.min(buf.len())]).into_owned()
}

fn last_error(code: i32) -> MetalError {
    let message = read_c_buf::<4096>(|p, n| unsafe { tb_last_error(p, n) });
    MetalError { code, message }
}

fn check(rc: i32) -> Result<(), MetalError> {
    if rc == 0 {
        Ok(())
    } else {
        Err(last_error(rc))
    }
}

pub struct MetalDevice {
    dev: u64,
    queue: u64,
}

impl MetalDevice {
    pub fn open() -> Result<Self, MetalError> {
        let mut dev = 0u64;
        let mut queue = 0u64;
        check(unsafe { tb_device_open(&mut dev, &mut queue) })?;
        Ok(Self { dev, queue })
    }

    pub fn name(&self) -> String {
        read_c_buf::<256>(|p, n| unsafe { tb_device_name(self.dev, p, n) })
    }

    pub fn alloc(&self, len_bytes: u64) -> Result<MetalBuffer, MetalError> {
        let mut handle = 0u64;
        check(unsafe { tb_buffer_new(self.dev, len_bytes.max(4), &mut handle) })?;
        Ok(MetalBuffer {
            handle: MetalHandle(handle),
            len: len_bytes,
        })
    }

    pub fn compile_library(&self, source: &str) -> Result<MetalLibrary, MetalError> {
        let mut handle = 0u64;
        check(unsafe { tb_library_new(self.dev, source.as_ptr(), source.len(), &mut handle) })?;
        Ok(MetalLibrary {
            handle: MetalHandle(handle),
        })
    }

    pub fn load_metallib(&self, data: &[u8]) -> Result<MetalLibrary, MetalError> {
        let mut handle = 0u64;
        check(unsafe { tb_library_new_data(self.dev, data.as_ptr(), data.len(), &mut handle) })?;
        Ok(MetalLibrary {
            handle: MetalHandle(handle),
        })
    }

    /// Loads the precompiled `.metallib` when built by `build.rs`, falling back to runtime compilation of `KERNELS_METAL`.
    pub fn open_default_kernels(&self) -> Result<MetalLibrary, MetalError> {
        #[cfg(pulk_has_metallib)]
        if let Ok(lib) = self.load_metallib(KERNELS_METALLIB) {
            return Ok(lib);
        }
        self.compile_library(KERNELS_METAL)
    }

    pub fn pipeline(
        &self,
        lib: &MetalLibrary,
        name: &str,
        consts: &[u32],
    ) -> Result<MetalPipeline, MetalError> {
        let mut handle = 0u64;
        let ptr = if consts.is_empty() {
            std::ptr::null()
        } else {
            consts.as_ptr()
        };
        check(unsafe {
            tb_pipeline_new(
                self.dev,
                lib.handle.0,
                name.as_ptr(),
                name.len(),
                ptr,
                consts.len(),
                &mut handle,
            )
        })?;
        Ok(MetalPipeline {
            handle: MetalHandle(handle),
        })
    }

    pub fn begin_batch(&self) -> Result<CommandBatch, MetalError> {
        let mut cb = 0u64;
        let mut enc = 0u64;
        check(unsafe { tb_cb_begin(self.queue, &mut cb, &mut enc) })?;
        Ok(CommandBatch {
            cb,
            enc,
            ended: false,
        })
    }
}

impl Drop for MetalDevice {
    fn drop(&mut self) {
        unsafe {
            if self.queue != 0 {
                tb_release(self.queue);
            }
            if self.dev != 0 {
                tb_release(self.dev);
            }
        }
    }
}

struct MetalHandle(u64);

impl Drop for MetalHandle {
    fn drop(&mut self) {
        if self.0 != 0 {
            unsafe { tb_release(self.0) };
        }
    }
}

mod sealed {
    pub trait Sealed {}
    impl Sealed for u8 {}
    impl Sealed for i8 {}
    impl Sealed for u16 {}
    impl Sealed for i16 {}
    impl Sealed for u32 {}
    impl Sealed for i32 {}
    impl Sealed for f32 {}
}

/// Plain-old-data primitive types with no padding and all bit patterns valid.
pub trait MetalPod: Copy + sealed::Sealed {}
impl MetalPod for u8 {}
impl MetalPod for i8 {}
impl MetalPod for u16 {}
impl MetalPod for i16 {}
impl MetalPod for u32 {}
impl MetalPod for i32 {}
impl MetalPod for f32 {}

pub struct MetalBuffer {
    handle: MetalHandle,
    len: u64,
}

impl MetalBuffer {
    pub fn len_bytes(&self) -> u64 {
        self.len
    }

    /// Direct mutable slice view into unified shared `MTLBuffer.contents` (`[0..self.len]`),
    /// avoiding extra host staging allocations during weight loading.
    pub fn as_mut_bytes(&mut self) -> Result<&mut [u8], MetalError> {
        let mut cap = 0u64;
        let ptr = unsafe { tb_buffer_contents(self.handle.0, &mut cap) };
        if ptr.is_null() || cap < self.len {
            return Err(MetalError {
                code: -1,
                message: "buffer contents unavailable".into(),
            });
        }
        Ok(unsafe { std::slice::from_raw_parts_mut(ptr, self.len as usize) })
    }

    pub fn write_bytes(&self, offset: u64, src: &[u8]) -> Result<(), MetalError> {
        if src.is_empty() {
            return Ok(());
        }
        check(unsafe { tb_buffer_write(self.handle.0, offset, src.as_ptr(), src.len()) })
    }

    pub fn read_bytes(&self, offset: u64, dst: &mut [u8]) -> Result<(), MetalError> {
        if dst.is_empty() {
            return Ok(());
        }
        check(unsafe { tb_buffer_read(self.handle.0, offset, dst.as_mut_ptr(), dst.len()) })
    }

    pub fn write_slice<T: MetalPod>(&self, offset_bytes: u64, src: &[T]) -> Result<(), MetalError> {
        let bytes = unsafe {
            std::slice::from_raw_parts(src.as_ptr().cast::<u8>(), std::mem::size_of_val(src))
        };
        self.write_bytes(offset_bytes, bytes)
    }

    pub fn read_slice<T: MetalPod>(&self, offset_bytes: u64, dst: &mut [T]) -> Result<(), MetalError> {
        let bytes = unsafe {
            std::slice::from_raw_parts_mut(
                dst.as_mut_ptr().cast::<u8>(),
                std::mem::size_of_val(dst),
            )
        };
        self.read_bytes(offset_bytes, bytes)
    }

    pub fn write_f32(&self, offset_bytes: u64, src: &[f32]) -> Result<(), MetalError> {
        self.write_slice(offset_bytes, src)
    }

    pub fn read_f32(&self, offset_bytes: u64, dst: &mut [f32]) -> Result<(), MetalError> {
        self.read_slice(offset_bytes, dst)
    }
}

pub struct MetalLibrary {
    handle: MetalHandle,
}

pub struct MetalPipeline {
    handle: MetalHandle,
}

pub struct CommandBatch {
    cb: u64,
    enc: u64,
    ended: bool,
}

impl CommandBatch {
    pub fn set_pipeline(&self, pipe: &MetalPipeline) -> Result<(), MetalError> {
        check(unsafe { tb_enc_pipeline(self.enc, pipe.handle.0) })
    }

    pub fn set_buffer(&self, index: u32, buf: &MetalBuffer, offset: u64) -> Result<(), MetalError> {
        check(unsafe { tb_enc_buffer(self.enc, index, buf.handle.0, offset) })
    }

    pub fn set_u32s(&self, index: u32, vals: &[u32]) -> Result<(), MetalError> {
        check(unsafe { tb_enc_u32s(self.enc, index, vals.as_ptr(), vals.len()) })
    }

    pub fn dispatch(&self, grid: [u32; 3], threads: [u32; 3]) -> Result<(), MetalError> {
        check(unsafe {
            tb_enc_dispatch(
                self.enc, grid[0], grid[1], grid[2], threads[0], threads[1], threads[2],
            )
        })
    }

    /// Commits and waits for GPU completion, returning `(gpu_start_ns, gpu_end_ns)`.
    pub fn commit_and_wait(mut self) -> Result<(u64, u64), MetalError> {
        self.ended = true;
        check(unsafe { tb_cb_commit(self.cb, self.enc) })?;
        let mut start_ns = 0u64;
        let mut end_ns = 0u64;
        check(unsafe { tb_cb_wait(self.cb, &mut start_ns, &mut end_ns) })?;
        Ok((start_ns, end_ns))
    }
}

impl Drop for CommandBatch {
    fn drop(&mut self) {
        unsafe {
            if self.enc != 0 {
                if !self.ended {
                    tb_end_encoding(self.enc);
                }
                tb_release(self.enc);
            }
            if self.cb != 0 {
                tb_release(self.cb);
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MicStreamState {
    Active,
    Canceled,
    Stopped,
}

pub struct MicStream {
    state: MicStreamState,
    turn_id: u64,
}

impl MicStream {
    pub fn start() -> Result<Self, MetalError> {
        Self::start_turn(0)
    }

    pub fn start_turn(turn_id: u64) -> Result<Self, MetalError> {
        let rc = unsafe { tb_mic_start_turn(turn_id) };
        if rc < 0 {
            return Err(last_error(rc));
        }
        let state = if rc == 0 {
            MicStreamState::Active
        } else {
            MicStreamState::Canceled
        };
        Ok(Self { state, turn_id })
    }

    pub fn device_name(&self) -> String {
        if self.state != MicStreamState::Active {
            return String::new();
        }
        read_c_buf::<256>(|p, n| unsafe { tb_mic_name(p, n) })
    }

    /// Reads 16 kHz mono `f32` samples. Returns `Ok(None)` when the stream has stopped.
    pub fn read_samples(&self, dst: &mut [f32]) -> Result<Option<usize>, MetalError> {
        if self.state != MicStreamState::Active {
            return Ok(None);
        }
        let bytes = unsafe {
            std::slice::from_raw_parts_mut(
                dst.as_mut_ptr().cast::<u8>(),
                std::mem::size_of_val(dst),
            )
        };
        let n = unsafe { tb_mic_read(bytes.as_mut_ptr(), bytes.len()) };
        if n == u64::MAX {
            Ok(None)
        } else {
            Ok(Some((n as usize) / std::mem::size_of::<f32>()))
        }
    }

    pub fn wake() {
        unsafe { tb_mic_wake() };
    }

    pub fn cancel_turn(turn_id: u64) {
        unsafe { tb_mic_cancel_turn(turn_id) };
    }

    pub fn stop_turn(turn_id: u64) -> Result<(), MetalError> {
        check(unsafe { tb_mic_stop_turn(turn_id) })
    }

    pub fn stop(mut self) -> Result<(), MetalError> {
        if self.state == MicStreamState::Active {
            self.state = MicStreamState::Stopped;
            check(unsafe { tb_mic_stop_turn(self.turn_id) })
        } else {
            self.state = MicStreamState::Stopped;
            Ok(())
        }
    }
}

impl Drop for MicStream {
    fn drop(&mut self) {
        if self.state == MicStreamState::Active {
            let _ = unsafe { tb_mic_stop_turn(self.turn_id) };
        }
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    #[cfg(target_os = "macos")]
    #[test]
    fn metal_opens_compiles_and_roundtrips_buffer() {
        let dev = MetalDevice::open().expect("open Metal device");
        assert!(!dev.name().is_empty());
        let lib = dev
            .compile_library(KERNELS_METAL)
            .expect("compile kernels.metal");
        drop(lib);

        let buf = dev.alloc(16).expect("alloc 16 bytes");
        let input = [1.25f32, -2.5, 3.75, 42.0];
        buf.write_f32(0, &input).expect("write f32");
        let mut output = [0.0f32; 4];
        buf.read_f32(0, &mut output).expect("read f32");
        assert_eq!(input, output);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn metal_kernels_numerical_accuracy() {
        let dev = MetalDevice::open().expect("open Metal device");
        let lib = dev
            .compile_library(KERNELS_METAL)
            .expect("compile kernels.metal");

        // 1. mm and mmh with bias + swoosh_r (FC_BIAS=1, FC_ACT=2, FC_ADD=0), multi-K-tile (n_in=72 > TK=32)
        let (rows, n_in, n_out) = (19u32, 72u32, 27u32);
        let x: Vec<f32> = (0..(rows * n_in) as usize)
            .map(|i| ((i % 13) as f32 - 6.0) * 0.15)
            .collect();
        let w: Vec<f32> = (0..(n_out * n_in) as usize)
            .map(|i| ((i % 11) as f32 - 5.0) * 0.12)
            .collect();
        let bias: Vec<f32> = (0..n_out as usize).map(|i| (i as f32 - 10.0) * 0.05).collect();
        let softplus = |z: f32| z.max(0.0) + (1.0 + (-z.abs()).exp()).ln();
        let swoosh_l = |v: f32| softplus(v - 4.0) - 0.08 * v - 0.035;
        let swoosh_r = |v: f32| softplus(v - 1.0) - 0.08 * v - 0.3132617;
        let mut expected_mm = vec![0.0f32; (rows * n_out) as usize];
        let mut expected_mm_add = vec![0.0f32; (rows * n_out) as usize];
        let y_init: Vec<f32> = (0..(rows * n_out) as usize)
            .map(|i| ((i % 7) as f32 - 3.0) * 0.25)
            .collect();
        for r in 0..rows as usize {
            for o in 0..n_out as usize {
                let mut acc = bias[o];
                for k in 0..n_in as usize {
                    acc += x[r * n_in as usize + k] * w[o * n_in as usize + k];
                }
                let idx = r * n_out as usize + o;
                expected_mm[idx] = swoosh_r(acc);
                expected_mm_add[idx] = y_init[idx] + swoosh_l(acc);
            }
        }
        let bw = dev.alloc((w.len() * 4) as u64).unwrap();
        let bx = dev.alloc((x.len() * 4) as u64).unwrap();
        let by = dev.alloc((expected_mm.len() * 4) as u64).unwrap();
        let bb = dev.alloc((bias.len() * 4) as u64).unwrap();
        bw.write_f32(0, &w).unwrap();
        bx.write_f32(0, &x).unwrap();
        bb.write_f32(0, &bias).unwrap();
        for (kname, tol) in [("mm", 1e-4f32), ("mmh", 2e-2f32)] {
            let pipe = dev.pipeline(&lib, kname, &[1, 2, 0]).unwrap();
            let batch = dev.begin_batch().unwrap();
            batch.set_pipeline(&pipe).unwrap();
            batch.set_buffer(0, &bw, 0).unwrap();
            batch.set_buffer(1, &bx, 0).unwrap();
            batch.set_buffer(2, &by, 0).unwrap();
            batch.set_buffer(3, &bb, 0).unwrap();
            batch.set_u32s(15, &[n_in, n_out, rows]).unwrap();
            batch
                .dispatch([n_out.div_ceil(64), rows.div_ceil(64), 1], [256, 1, 1])
                .unwrap();
            batch.commit_and_wait().unwrap();
            let mut got = vec![0.0f32; expected_mm.len()];
            by.read_f32(0, &mut got).unwrap();
            for (i, (&g, &e)) in got.iter().zip(&expected_mm).enumerate() {
                assert!(
                    (g - e).abs() < tol,
                    "{kname}[{i}]: got {g}, expected {e} (tol {tol})"
                );
            }
        }
        // Also test FC_BIAS=1, FC_ACT=1 (swoosh_l), FC_ADD=1 (residual add)
        by.write_f32(0, &y_init).unwrap();
        let pipe_add = dev.pipeline(&lib, "mm", &[1, 1, 1]).unwrap();
        let batch = dev.begin_batch().unwrap();
        batch.set_pipeline(&pipe_add).unwrap();
        batch.set_buffer(0, &bw, 0).unwrap();
        batch.set_buffer(1, &bx, 0).unwrap();
        batch.set_buffer(2, &by, 0).unwrap();
        batch.set_buffer(3, &bb, 0).unwrap();
        batch.set_u32s(15, &[n_in, n_out, rows]).unwrap();
        batch
            .dispatch([n_out.div_ceil(64), rows.div_ceil(64), 1], [256, 1, 1])
            .unwrap();
        batch.commit_and_wait().unwrap();
        let mut got_add = vec![0.0f32; expected_mm_add.len()];
        by.read_f32(0, &mut got_add).unwrap();
        for (i, (&g, &e)) in got_add.iter().zip(&expected_mm_add).enumerate() {
            assert!((g - e).abs() < 1e-4, "mm(add+swoosh_l)[{i}]: {g} vs {e}");
        }

        // 2. softmax_rows for both t <= 256 (t=73) and t > 256 (t=300)
        let sm_pipe = dev.pipeline(&lib, "softmax_rows", &[]).unwrap();
        for t in [73u32, 300u32] {
            let nrows = 5u32;
            let mut s: Vec<f32> = (0..(nrows * t) as usize)
                .map(|i| ((i * 7 % 29) as f32 - 14.0) * 0.2)
                .collect();
            let mut exp_s = s.clone();
            for row in exp_s.chunks_exact_mut(t as usize) {
                let m = row.iter().copied().fold(f32::NEG_INFINITY, f32::max);
                let mut z = 0.0f32;
                for v in row.iter_mut() {
                    *v = (*v - m).exp();
                    z += *v;
                }
                for v in row.iter_mut() {
                    *v /= z;
                }
            }
            let bs = dev.alloc((s.len() * 4) as u64).unwrap();
            bs.write_f32(0, &s).unwrap();
            let batch = dev.begin_batch().unwrap();
            batch.set_pipeline(&sm_pipe).unwrap();
            batch.set_buffer(0, &bs, 0).unwrap();
            batch.set_u32s(15, &[t]).unwrap();
            batch.dispatch([nrows, 1, 1], [256, 1, 1]).unwrap();
            batch.commit_and_wait().unwrap();
            bs.read_f32(0, &mut s).unwrap();
            for (i, (&g, &e)) in s.iter().zip(&exp_s).enumerate() {
                assert!(
                    (g - e).abs() < 1e-5,
                    "softmax(t={t})[{i}]: got {g}, expected {e}"
                );
            }
        }

        // 3. dw7 and dw7x4 vs independent CPU reference (both normal and small boundary shapes)
        let p_dw7 = dev.pipeline(&lib, "dw7", &[]).unwrap();
        let p_dw7x4 = dev.pipeline(&lib, "dw7x4", &[]).unwrap();
        for (tc, fw, ch) in [(15u32, 11u32, 8u32), (3u32, 5u32, 4u32)] {
            let dx: Vec<f32> = (0..(tc * fw * ch) as usize)
                .map(|i| ((i % 17) as f32 - 8.0) * 0.1)
                .collect();
            let dw_w: Vec<f32> = (0..(ch * 49) as usize)
                .map(|i| ((i % 9) as f32 - 4.0) * 0.05)
                .collect();
            let dw_b: Vec<f32> = (0..ch as usize).map(|i| i as f32 * 0.03).collect();
            let mut cpu_dw = vec![0.0f32; dx.len()];
            for i in 0..tc as isize {
                for f in 0..fw as isize {
                    for c in 0..ch as usize {
                        let mut acc = dw_b[c];
                        for dt in 0..7isize {
                            let ti = i + dt - 3;
                            if ti < 0 || ti >= tc as isize {
                                continue;
                            }
                            for df in 0..7isize {
                                let fi = f + df - 3;
                                if fi < 0 || fi >= fw as isize {
                                    continue;
                                }
                                acc += dw_w[c * 49 + (dt as usize) * 7 + df as usize]
                                    * dx[((ti as usize) * fw as usize + fi as usize) * ch as usize
                                        + c];
                            }
                        }
                        cpu_dw[((i as usize) * fw as usize + f as usize) * ch as usize + c] = acc;
                    }
                }
            }
            let bdx = dev.alloc((dx.len() * 4) as u64).unwrap();
            let bdw = dev.alloc((dw_w.len() * 4) as u64).unwrap();
            let bdb = dev.alloc((dw_b.len() * 4) as u64).unwrap();
            let bdy1 = dev.alloc((dx.len() * 4) as u64).unwrap();
            let bdy2 = dev.alloc((dx.len() * 4) as u64).unwrap();
            bdx.write_f32(0, &dx).unwrap();
            bdw.write_f32(0, &dw_w).unwrap();
            bdb.write_f32(0, &dw_b).unwrap();
            let batch = dev.begin_batch().unwrap();
            batch.set_pipeline(&p_dw7).unwrap();
            batch.set_buffer(0, &bdx, 0).unwrap();
            batch.set_buffer(1, &bdw, 0).unwrap();
            batch.set_buffer(2, &bdb, 0).unwrap();
            batch.set_buffer(3, &bdy1, 0).unwrap();
            batch.set_u32s(15, &[tc, fw, ch]).unwrap();
            batch
                .dispatch([(tc * fw * ch).div_ceil(256), 1, 1], [256, 1, 1])
                .unwrap();
            batch.set_pipeline(&p_dw7x4).unwrap();
            batch.set_buffer(3, &bdy2, 0).unwrap();
            let n4 = tc.div_ceil(4) * fw * ch;
            batch.dispatch([n4.div_ceil(256), 1, 1], [256, 1, 1]).unwrap();
            batch.commit_and_wait().unwrap();
            let mut y1 = vec![0.0f32; dx.len()];
            let mut y2 = vec![0.0f32; dx.len()];
            bdy1.read_f32(0, &mut y1).unwrap();
            bdy2.read_f32(0, &mut y2).unwrap();
            for (i, ((&a, &b), &c)) in y1.iter().zip(&y2).zip(&cpu_dw).enumerate() {
                assert!((a - c).abs() < 1e-5, "dw7({tc}x{fw}x{ch})[{i}]: {a} vs cpu {c}");
                assert!((b - c).abs() < 1e-5, "dw7x4({tc}x{fw}x{ch})[{i}]: {b} vs cpu {c}");
            }
        }

        // 4. bmm16 numerical accuracy
        let (m, n, k, z) = (35u32, 13u32, 48u32, 3u32);
        let a_dat: Vec<f32> = (0..(z * m * k) as usize)
            .map(|i| ((i % 11) as f32 - 5.0) * 0.1)
            .collect();
        let b_dat: Vec<f32> = (0..(z * k * n) as usize)
            .map(|i| ((i % 7) as f32 - 3.0) * 0.15)
            .collect();
        let ba = dev.alloc((a_dat.len() * 4) as u64).unwrap();
        let bb16 = dev.alloc((b_dat.len() * 4) as u64).unwrap();
        let by16 = dev.alloc(((z * m * n) * 4) as u64).unwrap();
        ba.write_f32(0, &a_dat).unwrap();
        bb16.write_f32(0, &b_dat).unwrap();
        let p_bmm16 = dev.pipeline(&lib, "bmm16", &[]).unwrap();
        let batch = dev.begin_batch().unwrap();
        batch.set_pipeline(&p_bmm16).unwrap();
        batch.set_buffer(0, &ba, 0).unwrap();
        batch.set_buffer(1, &bb16, 0).unwrap();
        batch.set_buffer(2, &by16, 0).unwrap();
        batch
            .set_u32s(15, &[m, n, k, k, n, n, m * k, k * n, m * n, 0, 0, 0, 0, 0, z])
            .unwrap();
        batch.dispatch([1, m.div_ceil(64), z], [256, 1, 1]).unwrap();
        batch.commit_and_wait().unwrap();
        let mut got16 = vec![0.0f32; (z * m * n) as usize];
        by16.read_f32(0, &mut got16).unwrap();
        for zz in 0..z as usize {
            for mi in 0..m as usize {
                for ni in 0..n as usize {
                    let mut acc = 0.0f32;
                    for ki in 0..k as usize {
                        acc += a_dat[(zz * m as usize + mi) * k as usize + ki]
                            * b_dat[(zz * k as usize + ki) * n as usize + ni];
                    }
                    let g = got16[(zz * m as usize + mi) * n as usize + ni];
                    assert!((g - acc).abs() < 5e-4, "bmm16[{zz},{mi},{ni}]: {g} vs {acc}");
                }
            }
        }

        // 5. biasnorm numerical accuracy (both d % 4 == 0 vectorized and d % 4 != 0 scalar, with/without bypass)
        let p_bn = dev.pipeline(&lib, "biasnorm", &[]).unwrap();
        for &(rows, d, with_bypass) in &[(4u32, 64u32, 0u32), (3u32, 64u32, 1u32), (3u32, 37u32, 1u32)] {
            let scale = 1.35f32;
            let mut x: Vec<f32> = (0..(rows * d) as usize)
                .map(|i| ((i % 19) as f32 - 9.0) * 0.2)
                .collect();
            let bias: Vec<f32> = (0..d as usize).map(|i| ((i % 7) as f32 - 3.0) * 0.05).collect();
            let orig: Vec<f32> = (0..(rows * d) as usize)
                .map(|i| ((i % 11) as f32 - 5.0) * 0.1)
                .collect();
            let byp: Vec<f32> = (0..d as usize).map(|i| 0.2 + (i % 5) as f32 * 0.15).collect();
            let mut expected = x.clone();
            for r in 0..rows as usize {
                let row = &mut expected[r * d as usize..(r + 1) * d as usize];
                let ms: f32 = row
                    .iter()
                    .zip(&bias)
                    .map(|(&v, &b)| (v - b) * (v - b))
                    .sum();
                let s = scale / (ms / d as f32).sqrt();
                for c in 0..d as usize {
                    let v = row[c] * s;
                    row[c] = if with_bypass != 0 {
                        let ov = orig[r * d as usize + c];
                        ov + (v - ov) * byp[c]
                    } else {
                        v
                    };
                }
            }
            let bx = dev.alloc((x.len() * 4) as u64).unwrap();
            let bb = dev.alloc((bias.len() * 4) as u64).unwrap();
            let bo = dev.alloc((orig.len() * 4) as u64).unwrap();
            let bs = dev.alloc((byp.len() * 4) as u64).unwrap();
            bx.write_f32(0, &x).unwrap();
            bb.write_f32(0, &bias).unwrap();
            bo.write_f32(0, &orig).unwrap();
            bs.write_f32(0, &byp).unwrap();
            let batch = dev.begin_batch().unwrap();
            batch.set_pipeline(&p_bn).unwrap();
            batch.set_buffer(0, &bx, 0).unwrap();
            batch.set_buffer(1, &bb, 0).unwrap();
            batch.set_buffer(2, &bo, 0).unwrap();
            batch.set_buffer(3, &bs, 0).unwrap();
            batch
                .set_u32s(15, &[rows, d, scale.to_bits(), with_bypass])
                .unwrap();
            batch.dispatch([rows, 1, 1], [32, 1, 1]).unwrap();
            batch.commit_and_wait().unwrap();
            bx.read_f32(0, &mut x).unwrap();
            for (i, (&g, &e)) in x.iter().zip(&expected).enumerate() {
                assert!(
                    (g - e).abs() < 1e-4,
                    "biasnorm(d={d},byp={with_bypass})[{i}]: {g} vs {e}"
                );
            }
        }

        // 6. Verify every remaining kernel compiles into a valid compute pipeline.
        for (name, consts) in [
            ("attn_scores", &[][..]),
            ("attn_apply", &[][..]),
            ("nl_gate", &[][..]),
            ("nl_mul", &[][..]),
            ("glu", &[][..]),
            ("conv_dw", &[][..]),
            ("biasnorm", &[][..]),
            ("bypass", &[][..]),
            ("copy_cols", &[][..]),
            ("downsample", &[][..]),
            ("upsample_bypass", &[][..]),
            ("add_row", &[][..]),
            ("conv3", &[][..]),
            ("im2col3", &[][..]),
            ("bmm", &[0, 0, 0, 1, 1][..]),
            ("beam_rnnt", &[][..]),
            ("beam1_logits", &[][..]),
            ("beam1_step", &[][..]),
            ("greedy_rnnt", &[][..]),
        ] {
            dev.pipeline(&lib, name, consts)
                .unwrap_or_else(|e| panic!("pipeline {name}: {e}"));
        }

        // 6. Verify the inline lava_vs/lava_fs Metal shader in native/macos_dictate.m compiles cleanly.
        let dictate_src = include_str!("../native/macos_dictate.m");
        let marker = "@\"#include <metal_stdlib>\\n\"";
        let start = dictate_src
            .find(marker)
            .expect("lava shader source in macos_dictate.m");
        let end = dictate_src[start..]
            .find(";\n")
            .expect("end of lava shader string");
        let mut lava_msl = String::new();
        for line in dictate_src[start..start + end].lines() {
            let t = line.trim().trim_start_matches('@');
            if let Some(inner) = t.strip_prefix('"').and_then(|s| s.strip_suffix('"')) {
                lava_msl.push_str(&inner.replace("\\n", "\n"));
            }
        }
        assert!(lava_msl.contains("lava_vs") && lava_msl.contains("lava_fs"));
        let _lava_lib = dev
            .compile_library(&lava_msl)
            .expect("compile lava_vs/lava_fs from macos_dictate.m");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn metal_conv_dw_and_bmm_numerical_accuracy() {
        let dev = MetalDevice::open().expect("open Metal device");
        let lib = dev
            .compile_library(KERNELS_METAL)
            .expect("compile kernels.metal");
        let swoosh_r = |v: f32| {
            let z = v - 1.0;
            (z.max(0.0) + (1.0 + (-z.abs()).exp()).ln()) - 0.08 * v - 0.3132617
        };

        // 1. conv_dw for both t < k (t=5, k=9) and t >= k (t=23, k=9)
        let p_conv = dev.pipeline(&lib, "conv_dw", &[]).unwrap();
        for (t, d, k) in [(5u32, 7u32, 9u32), (23u32, 7u32, 9u32)] {
            let lp = k / 2;
            let half_k = lp + 1;
            let gin: Vec<f32> = (0..(t * d) as usize)
                .map(|i| ((i % 19) as f32 - 9.0) * 0.11)
                .collect();
            let cw: Vec<f32> = (0..(d * half_k) as usize)
                .map(|i| ((i % 7) as f32 - 3.0) * 0.09)
                .collect();
            let cb: Vec<f32> = (0..d as usize).map(|i| i as f32 * 0.04 - 0.1).collect();
            let kw: Vec<f32> = (0..(d * k) as usize)
                .map(|i| ((i % 11) as f32 - 5.0) * 0.07)
                .collect();
            let kb: Vec<f32> = (0..d as usize).map(|i| 0.05 - i as f32 * 0.02).collect();
            let sc: Vec<f32> = (0..(2 * d * k) as usize)
                .map(|i| ((i % 13) as f32 - 6.0) * 0.03)
                .collect();

            let mut cpu = vec![0.0f32; (t * d) as usize];
            for i in 0..t as isize {
                for c in 0..d as usize {
                    let mut a = cb[c];
                    for u in 0..half_k as isize {
                        let idx = i + u - lp as isize;
                        if idx >= 0 && idx < t as isize {
                            a += cw[c * half_k as usize + u as usize]
                                * gin[idx as usize * d as usize + c];
                        }
                    }
                    let mut b = kb[c];
                    for u in 0..k as isize {
                        let idx = i + u - lp as isize;
                        if idx >= 0 && idx < t as isize {
                            b += kw[c * k as usize + u as usize]
                                * gin[idx as usize * d as usize + c];
                        }
                    }
                    let mut s = 1.0f32;
                    if (i as u32) < k {
                        s += sc[c * k as usize + i as usize];
                    }
                    if t < k || (i as u32) >= t - k {
                        let ri = (i as u32) + k - t;
                        s += sc[(d as usize + c) * k as usize + ri as usize];
                    }
                    cpu[i as usize * d as usize + c] = swoosh_r(a + b * s);
                }
            }

            let b_gin = dev.alloc((gin.len() * 4) as u64).unwrap();
            let b_cw = dev.alloc((cw.len() * 4) as u64).unwrap();
            let b_cb = dev.alloc((cb.len() * 4) as u64).unwrap();
            let b_kw = dev.alloc((kw.len() * 4) as u64).unwrap();
            let b_kb = dev.alloc((kb.len() * 4) as u64).unwrap();
            let b_sc = dev.alloc((sc.len() * 4) as u64).unwrap();
            let b_yo = dev.alloc((cpu.len() * 4) as u64).unwrap();
            b_gin.write_f32(0, &gin).unwrap();
            b_cw.write_f32(0, &cw).unwrap();
            b_cb.write_f32(0, &cb).unwrap();
            b_kw.write_f32(0, &kw).unwrap();
            b_kb.write_f32(0, &kb).unwrap();
            b_sc.write_f32(0, &sc).unwrap();
            let batch = dev.begin_batch().unwrap();
            batch.set_pipeline(&p_conv).unwrap();
            batch.set_buffer(0, &b_gin, 0).unwrap();
            batch.set_buffer(1, &b_cw, 0).unwrap();
            batch.set_buffer(2, &b_cb, 0).unwrap();
            batch.set_buffer(3, &b_kw, 0).unwrap();
            batch.set_buffer(4, &b_kb, 0).unwrap();
            batch.set_buffer(5, &b_sc, 0).unwrap();
            batch.set_buffer(6, &b_yo, 0).unwrap();
            batch.set_u32s(15, &[t, d, k]).unwrap();
            batch
                .dispatch([(t * d).div_ceil(256), 1, 1], [256, 1, 1])
                .unwrap();
            batch.commit_and_wait().unwrap();
            let mut got = vec![0.0f32; cpu.len()];
            b_yo.read_f32(0, &mut got).unwrap();
            for (idx, (&g, &e)) in got.iter().zip(&cpu).enumerate() {
                assert!(
                    (g - e).abs() < 1e-5,
                    "conv_dw(t={t},k={k})[{idx}]: got {g}, expected {e}"
                );
            }
        }

        // 2. bmm with FC_BT=1, FC_POS=1 (attention scores + relative position term)
        let (m, n, k, pd, z) = (37u32, 37u32, 40u32, 12u32, 3u32);
        let a_dat: Vec<f32> = (0..(z * m * k) as usize)
            .map(|i| ((i % 13) as f32 - 6.0) * 0.08)
            .collect();
        let b_dat: Vec<f32> = (0..(z * n * k) as usize)
            .map(|i| ((i % 9) as f32 - 4.0) * 0.09)
            .collect();
        let q_dat: Vec<f32> = (0..(z * m * pd) as usize)
            .map(|i| ((i % 7) as f32 - 3.0) * 0.12)
            .collect();
        let p_rows = 2 * m - 1;
        let p_dat: Vec<f32> = (0..(z * p_rows * pd) as usize)
            .map(|i| ((i % 11) as f32 - 5.0) * 0.07)
            .collect();
        let ba = dev.alloc((a_dat.len() * 4) as u64).unwrap();
        let bb = dev.alloc((b_dat.len() * 4) as u64).unwrap();
        let by = dev.alloc(((z * m * n) * 4) as u64).unwrap();
        let bp = dev.alloc((p_dat.len() * 4) as u64).unwrap();
        let bq = dev.alloc((q_dat.len() * 4) as u64).unwrap();
        ba.write_f32(0, &a_dat).unwrap();
        bb.write_f32(0, &b_dat).unwrap();
        bp.write_f32(0, &p_dat).unwrap();
        bq.write_f32(0, &q_dat).unwrap();
        let p_bmm_pos = dev.pipeline(&lib, "bmm", &[0, 0, 0, 1, 1]).unwrap();
        let batch = dev.begin_batch().unwrap();
        batch.set_pipeline(&p_bmm_pos).unwrap();
        batch.set_buffer(0, &ba, 0).unwrap();
        batch.set_buffer(1, &bb, 0).unwrap();
        batch.set_buffer(2, &by, 0).unwrap();
        batch.set_buffer(3, &bp, 0).unwrap();
        batch.set_buffer(4, &bq, 0).unwrap();
        batch
            .set_u32s(
                15,
                &[
                    m,
                    n,
                    k,
                    k,
                    k,
                    n,
                    m * k,
                    n * k,
                    m * n,
                    pd,
                    pd,
                    m * pd,
                    pd,
                    p_rows * pd,
                    z,
                ],
            )
            .unwrap();
        batch
            .dispatch([n.div_ceil(64), m.div_ceil(64), z], [256, 1, 1])
            .unwrap();
        batch.commit_and_wait().unwrap();
        let mut got_pos = vec![0.0f32; (z * m * n) as usize];
        by.read_f32(0, &mut got_pos).unwrap();
        for zz in 0..z as usize {
            for mi in 0..m as usize {
                for ni in 0..n as usize {
                    let mut acc = 0.0f32;
                    for ki in 0..k as usize {
                        acc += a_dat[(zz * m as usize + mi) * k as usize + ki]
                            * b_dat[(zz * n as usize + ni) * k as usize + ki];
                    }
                    let pi = m as usize - 1 - mi + ni;
                    for ui in 0..pd as usize {
                        acc += q_dat[(zz * m as usize + mi) * pd as usize + ui]
                            * p_dat[(zz * p_rows as usize + pi) * pd as usize + ui];
                    }
                    let g = got_pos[(zz * m as usize + mi) * n as usize + ni];
                    assert!(
                        (g - acc).abs() < 5e-4,
                        "bmm(BT+POS)[{zz},{mi},{ni}]: {g} vs {acc}"
                    );
                }
            }
        }

        // 3. bmm with FC_BT=0, FC_POS=0 and non-multiple-of-4 K & N tails (tests packed_float4 + scalar tail)
        let (m2, n2, k2, z2) = (35u32, 37u32, 39u32, 2u32);
        let a2: Vec<f32> = (0..(z2 * m2 * k2) as usize)
            .map(|i| ((i % 11) as f32 - 5.0) * 0.07)
            .collect();
        let b2: Vec<f32> = (0..(z2 * k2 * n2) as usize)
            .map(|i| ((i % 13) as f32 - 6.0) * 0.06)
            .collect();
        let ba2 = dev.alloc((a2.len() * 4) as u64).unwrap();
        let bb2 = dev.alloc((b2.len() * 4) as u64).unwrap();
        let by2 = dev.alloc(((z2 * m2 * n2) * 4) as u64).unwrap();
        ba2.write_f32(0, &a2).unwrap();
        bb2.write_f32(0, &b2).unwrap();
        let p_bmm_nt = dev.pipeline(&lib, "bmm", &[0, 0, 0, 0, 0]).unwrap();
        let batch = dev.begin_batch().unwrap();
        batch.set_pipeline(&p_bmm_nt).unwrap();
        batch.set_buffer(0, &ba2, 0).unwrap();
        batch.set_buffer(1, &bb2, 0).unwrap();
        batch.set_buffer(2, &by2, 0).unwrap();
        batch.set_buffer(3, &ba2, 0).unwrap();
        batch.set_buffer(4, &ba2, 0).unwrap();
        batch
            .set_u32s(
                15,
                &[
                    m2,
                    n2,
                    k2,
                    k2,
                    n2,
                    n2,
                    m2 * k2,
                    k2 * n2,
                    m2 * n2,
                    0,
                    0,
                    0,
                    0,
                    0,
                    z2,
                ],
            )
            .unwrap();
        batch
            .dispatch([n2.div_ceil(64), m2.div_ceil(64), z2], [256, 1, 1])
            .unwrap();
        batch.commit_and_wait().unwrap();
        let mut got_nt = vec![0.0f32; (z2 * m2 * n2) as usize];
        by2.read_f32(0, &mut got_nt).unwrap();
        for zz in 0..z2 as usize {
            for mi in 0..m2 as usize {
                for ni in 0..n2 as usize {
                    let mut acc = 0.0f32;
                    for ki in 0..k2 as usize {
                        acc += a2[(zz * m2 as usize + mi) * k2 as usize + ki]
                            * b2[(zz * k2 as usize + ki) * n2 as usize + ni];
                    }
                    let g = got_nt[(zz * m2 as usize + mi) * n2 as usize + ni];
                    assert!(
                        (g - acc).abs() < 5e-4,
                        "bmm(NT)[{zz},{mi},{ni}]: {g} vs {acc}"
                    );
                }
            }
        }

        // 4. bmm16 with non-multiple-of-4 K & N tails
        let (m3, n3, k3, z3) = (35u32, 13u32, 39u32, 2u32);
        let a3: Vec<f32> = (0..(z3 * m3 * k3) as usize)
            .map(|i| ((i % 9) as f32 - 4.0) * 0.08)
            .collect();
        let b3: Vec<f32> = (0..(z3 * k3 * n3) as usize)
            .map(|i| ((i % 7) as f32 - 3.0) * 0.09)
            .collect();
        let ba3 = dev.alloc((a3.len() * 4) as u64).unwrap();
        let bb3 = dev.alloc((b3.len() * 4) as u64).unwrap();
        let by3 = dev.alloc(((z3 * m3 * n3) * 4) as u64).unwrap();
        ba3.write_f32(0, &a3).unwrap();
        bb3.write_f32(0, &b3).unwrap();
        let p_bmm16 = dev.pipeline(&lib, "bmm16", &[]).unwrap();
        let batch = dev.begin_batch().unwrap();
        batch.set_pipeline(&p_bmm16).unwrap();
        batch.set_buffer(0, &ba3, 0).unwrap();
        batch.set_buffer(1, &bb3, 0).unwrap();
        batch.set_buffer(2, &by3, 0).unwrap();
        batch
            .set_u32s(
                15,
                &[
                    m3,
                    n3,
                    k3,
                    k3,
                    n3,
                    n3,
                    m3 * k3,
                    k3 * n3,
                    m3 * n3,
                    0,
                    0,
                    0,
                    0,
                    0,
                    z3,
                ],
            )
            .unwrap();
        batch
            .dispatch([1, m3.div_ceil(64), z3], [256, 1, 1])
            .unwrap();
        batch.commit_and_wait().unwrap();
        let mut got16 = vec![0.0f32; (z3 * m3 * n3) as usize];
        by3.read_f32(0, &mut got16).unwrap();
        for zz in 0..z3 as usize {
            for mi in 0..m3 as usize {
                for ni in 0..n3 as usize {
                    let mut acc = 0.0f32;
                    for ki in 0..k3 as usize {
                        acc += a3[(zz * m3 as usize + mi) * k3 as usize + ki]
                            * b3[(zz * k3 as usize + ki) * n3 as usize + ni];
                    }
                    let g = got16[(zz * m3 as usize + mi) * n3 as usize + ni];
                    assert!(
                        (g - acc).abs() < 1e-4,
                        "bmm16[{zz},{mi},{ni}]: {g} vs {acc}"
                    );
                }
            }
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn metal_rnnt_beam_and_greedy_numerical_accuracy() {
        const BJD: usize = 512;
        const BMAX: usize = 4;
        const NONE: u32 = u32::MAX;

        fn t_exp(x: f32) -> f32 {
            let t = (x * std::f32::consts::LOG2_E).clamp(-126.0, 126.0);
            let i = t.floor();
            let f = t - i;
            let p = 1.0
                + f * (std::f32::consts::LN_2
                    + f * (0.2402265
                        + f * (0.05550411 + f * (0.009618129 + f * 0.001333355))));
            let bits = ((i + 127.0 + 8388608.0).to_bits().wrapping_sub(0x4b00_0000)) << 23;
            f32::from_bits(bits) * p
        }
        fn t_tanh(x: f32) -> f32 {
            1.0 - 2.0 / (t_exp(2.0 * x) + 1.0)
        }
        fn better(s: f32, i: u32, t: f32, j: u32) -> bool {
            s > t || (s == t && i < j)
        }
        fn write_u32s(buf: &MetalBuffer, vals: &[u32]) {
            buf.write_slice(0, vals).unwrap();
        }
        fn read_u32s(buf: &MetalBuffer, dst: &mut [u32]) {
            buf.read_slice(0, dst).unwrap();
        }
        fn write_i8s(buf: &MetalBuffer, vals: &[i8]) {
            buf.write_slice(0, vals).unwrap();
        }

        let dev = MetalDevice::open().expect("open Metal device");
        let lib = dev
            .compile_library(KERNELS_METAL)
            .expect("compile kernels.metal");

        let vocab = 32usize;
        let nv = 24usize;
        let ctxn = 2usize;
        let beam = 4usize;
        let t_frames = 6usize;
        let maxnodes = 64usize;

        // Deterministic synthetic weights exercising signed i8 [-128..127], per-row scales,
        // non-blank emissions, blank emissions, and beam merges.
        let ids: Vec<u32> = (0..nv).map(|r| if r == 0 { 0 } else { (r + 3) as u32 }).collect();
        let ep: Vec<f32> = (0..t_frames * BJD)
            .map(|i| {
                let f = i / BJD;
                let j = i % BJD;
                (((f * 31 + j * 17) % 29) as f32 - 14.0) * 0.06
            })
            .collect();
        let jw: Vec<i8> = (0..vocab * BJD)
            .map(|i| {
                let r = i / BJD;
                let c = i % BJD;
                (((r * 53 + c * 19 + 7) % 251) as i32 - 125) as i8
            })
            .collect();
        // Bias blank (row 0) moderately so frames alternate between emitting tokens and blanks.
        let jb: Vec<f32> = (0..vocab)
            .map(|r| if r == 0 { 0.45 } else { ((r % 7) as f32 - 2.5) * 0.25 })
            .collect();
        let js: Vec<f32> = (0..vocab)
            .map(|r| 0.004 + (r % 5) as f32 * 0.0012)
            .collect();
        let emb: Vec<f32> = (0..vocab * BJD)
            .map(|i| (((i * 13 + 5) % 23) as f32 - 11.0) * 0.05)
            .collect();
        let conv: Vec<f32> = (0..BJD * 4 * ctxn)
            .map(|i| (((i * 11 + 3) % 17) as f32 - 8.0) * 0.06)
            .collect();
        let dw: Vec<i8> = (0..BJD * BJD)
            .map(|i| (((i * 37 + 11) % 241) as i32 - 120) as i8)
            .collect();
        let db: Vec<f32> = (0..BJD).map(|r| ((r % 11) as f32 - 5.0) * 0.03).collect();
        let dws: Vec<f32> = (0..BJD).map(|r| 0.003 + (r % 7) as f32 * 0.0005).collect();

        let run_decoder_cpu = |ctx: &[u32]| -> Vec<f32> {
            let mut ybuf = vec![0.0f32; BJD];
            for j in 0..BJD {
                let g = j >> 2;
                let mut a = 0.0f32;
                for q in 0..4 {
                    for k in 0..ctxn {
                        a += conv[(j * 4 + q) * ctxn + k] * emb[ctx[k] as usize * BJD + g * 4 + q];
                    }
                }
                ybuf[j] = a.max(0.0);
            }
            let mut dp = vec![0.0f32; BJD];
            for r in 0..BJD {
                let mut a = 0.0f32;
                for c in 0..BJD {
                    a += f32::from(dw[r * BJD + c]) * ybuf[c];
                }
                dp[r] = a * dws[r] + db[r];
            }
            dp
        };

        let run_joiner_cpu = |frame: usize, dp: &[f32]| -> Vec<f32> {
            let mut hrow = vec![0.0f32; BJD];
            for q in 0..BJD {
                hrow[q] = t_tanh(ep[frame * BJD + q] + dp[q]);
            }
            let mut lg = vec![0.0f32; nv];
            for r in 0..nv {
                let row = ids[r] as usize;
                let mut a = 0.0f32;
                for c in 0..BJD {
                    a += f32::from(jw[row * BJD + c]) * hrow[c];
                }
                lg[r] = a * js[row] + jb[row];
            }
            lg
        };

        // --- CPU reference: greedy_rnnt ---
        let mut cpu_greedy: Vec<(u32, u32)> = Vec::new();
        {
            let mut ctx = vec![0u32; ctxn];
            let mut dp = run_decoder_cpu(&ctx);
            let mut i = 0usize;
            let mut s = 0usize;
            while i < t_frames {
                let lg = run_joiner_cpu(i, &dp);
                let mut best_v = f32::NEG_INFINITY;
                let mut best_i = NONE;
                for (r, &v) in lg.iter().enumerate() {
                    if better(v, r as u32, best_v, best_i) {
                        best_v = v;
                        best_i = r as u32;
                    }
                }
                let id = ids[best_i as usize];
                if id != 0 {
                    cpu_greedy.push((id, i as u32));
                    for k in 0..ctxn - 1 {
                        ctx[k] = ctx[k + 1];
                    }
                    ctx[ctxn - 1] = id;
                    dp = run_decoder_cpu(&ctx);
                    s += 1;
                    if s == 3 {
                        i += 1;
                        s = 0;
                    }
                } else {
                    i += 1;
                    s = 0;
                }
            }
        }
        assert!(
            !cpu_greedy.is_empty(),
            "synthetic RNN-T test must emit at least one non-blank token"
        );

        // --- CPU reference: beam_rnnt ---
        #[derive(Clone)]
        struct Hyp {
            tokens: Vec<(u32, u32, f32)>,
            lp: f32,
            hash: u64,
            ctx: Vec<u32>,
            dp: Vec<f32>,
        }
        let mut hyps = vec![Hyp {
            tokens: Vec::new(),
            lp: 0.0,
            hash: 0,
            ctx: vec![0u32; ctxn],
            dp: run_decoder_cpu(&vec![0u32; ctxn]),
        }];
        for frame in 0..t_frames {
            let mut lgt = Vec::with_capacity(hyps.len() * nv);
            let mut lse = vec![0.0f32; hyps.len()];
            for (h, hyp) in hyps.iter().enumerate() {
                let lg = run_joiner_cpu(frame, &hyp.dp);
                let mx = lg.iter().copied().fold(f32::NEG_INFINITY, f32::max);
                let sum: f32 = lg.iter().map(|&v| t_exp(v - mx)).sum();
                lse[h] = mx + sum.ln();
                lgt.extend_from_slice(&lg);
            }
            let mut cands: Vec<(f32, u32)> = (0..hyps.len() * nv)
                .map(|c| {
                    let h = c / nv;
                    (hyps[h].lp + lgt[c] - lse[h], c as u32)
                })
                .collect();
            cands.sort_by(|&(s1, i1), &(s2, i2)| {
                if better(s1, i1, s2, i2) {
                    std::cmp::Ordering::Less
                } else {
                    std::cmp::Ordering::Greater
                }
            });
            cands.truncate(beam);

            let mut next_hyps: Vec<Hyp> = Vec::new();
            for &(sc, c) in &cands {
                let h = c as usize / nv;
                let k = c as usize % nv;
                let id = ids[k];
                let mut tokens = hyps[h].tokens.clone();
                let mut hash = hyps[h].hash;
                let mut ctx = hyps[h].ctx.clone();
                let pend = id != 0;
                if pend {
                    tokens.push((id, frame as u32, lgt[c as usize] - lse[h]));
                    hash = hash.wrapping_mul(0x100000001b3u64).wrapping_add(u64::from(id + 1));
                    for kk in 0..ctxn - 1 {
                        ctx[kk] = ctx[kk + 1];
                    }
                    ctx[ctxn - 1] = id;
                }
                if let Some(ex) = next_hyps
                    .iter_mut()
                    .find(|o| o.tokens.len() == tokens.len() && o.hash == hash)
                {
                    let hi = ex.lp.max(sc);
                    let lo = ex.lp.min(sc);
                    ex.lp = hi + (1.0 + t_exp(lo - hi)).ln();
                } else {
                    let dp = if pend && frame + 1 < t_frames {
                        run_decoder_cpu(&ctx)
                    } else {
                        hyps[h].dp.clone()
                    };
                    next_hyps.push(Hyp {
                        tokens,
                        lp: sc,
                        hash,
                        ctx,
                        dp,
                    });
                }
            }
            hyps = next_hyps;
        }
        let mut best_hyp = 0usize;
        for o in 1..hyps.len() {
            if hyps[o].lp >= hyps[best_hyp].lp {
                best_hyp = o;
            }
        }
        let cpu_beam = &hyps[best_hyp].tokens;

        // Upload shared GPU buffers
        let b_ep = dev.alloc((ep.len() * 4) as u64).unwrap();
        let b_jw = dev.alloc(jw.len() as u64).unwrap();
        let b_jb = dev.alloc((jb.len() * 4) as u64).unwrap();
        let b_ids = dev.alloc((ids.len() * 4) as u64).unwrap();
        let b_emb = dev.alloc((emb.len() * 4) as u64).unwrap();
        let b_conv = dev.alloc((conv.len() * 4) as u64).unwrap();
        let b_dw = dev.alloc(dw.len() as u64).unwrap();
        let b_db = dev.alloc((db.len() * 4) as u64).unwrap();
        let b_js = dev.alloc((js.len() * 4) as u64).unwrap();
        let b_dws = dev.alloc((dws.len() * 4) as u64).unwrap();
        b_ep.write_f32(0, &ep).unwrap();
        write_i8s(&b_jw, &jw);
        b_jb.write_f32(0, &jb).unwrap();
        write_u32s(&b_ids, &ids);
        b_emb.write_f32(0, &emb).unwrap();
        b_conv.write_f32(0, &conv).unwrap();
        write_i8s(&b_dw, &dw);
        b_db.write_f32(0, &db).unwrap();
        b_js.write_f32(0, &js).unwrap();
        b_dws.write_f32(0, &dws).unwrap();

        // 1. Run GPU greedy_rnnt (2 pieces: T=t_frames and T=0)
        let p_greedy = dev.pipeline(&lib, "greedy_rnnt", &[]).unwrap();
        let b_gpc = dev.alloc(6 * 4).unwrap();
        let b_gout = dev.alloc(128 * 4).unwrap();
        write_u32s(&b_gpc, &[0, t_frames as u32, 0, 0, 0, 64]);
        let batch = dev.begin_batch().unwrap();
        batch.set_pipeline(&p_greedy).unwrap();
        batch.set_buffer(0, &b_ep, 0).unwrap();
        batch.set_buffer(1, &b_jw, 0).unwrap();
        batch.set_buffer(2, &b_jb, 0).unwrap();
        batch.set_buffer(3, &b_ids, 0).unwrap();
        batch.set_buffer(4, &b_emb, 0).unwrap();
        batch.set_buffer(5, &b_conv, 0).unwrap();
        batch.set_buffer(6, &b_dw, 0).unwrap();
        batch.set_buffer(7, &b_db, 0).unwrap();
        batch.set_buffer(8, &b_gpc, 0).unwrap();
        batch.set_buffer(9, &b_gout, 0).unwrap();
        batch.set_buffer(10, &b_js, 0).unwrap();
        batch.set_buffer(11, &b_dws, 0).unwrap();
        batch.set_u32s(15, &[nv as u32, ctxn as u32]).unwrap();
        batch.dispatch([2, 1, 1], [512, 1, 1]).unwrap();
        batch.commit_and_wait().unwrap();
        let mut gout = vec![0u32; 128];
        read_u32s(&b_gout, &mut gout);
        let g_count = gout[0] as usize;
        let gpu_greedy: Vec<(u32, u32)> = (0..g_count)
            .map(|k| (gout[1 + 2 * k], gout[2 + 2 * k]))
            .collect();
        assert_eq!(gpu_greedy, cpu_greedy, "greedy_rnnt GPU vs CPU mismatch");
        assert_eq!(gout[64], 0, "greedy_rnnt T=0 piece should emit 0 tokens");

        // Helper to unwind linked list of beam nodes into chronological (id, frame, lp)
        let unwind_nodes = |nodes: &[u32], head: u32, len: u32| -> Vec<(u32, u32, f32)> {
            let mut seq = Vec::with_capacity(len as usize);
            let mut cur = head;
            while cur != NONE {
                let base = cur as usize * 4;
                seq.push((nodes[base], nodes[base + 1], f32::from_bits(nodes[base + 2])));
                cur = nodes[base + 3];
            }
            seq.reverse();
            assert_eq!(seq.len(), len as usize);
            seq
        };

        // 2. Run GPU beam_rnnt (2 pieces: T=t_frames and T=0)
        let p_beam = dev.pipeline(&lib, "beam_rnnt", &[]).unwrap();
        let scr_per_piece = 2 * BMAX * BJD;
        let b_bpc = dev.alloc(4 * 4).unwrap();
        let b_bscr = dev.alloc((2 * scr_per_piece * 4) as u64).unwrap();
        let b_bnodes = dev.alloc((2 * maxnodes * 4 * 4) as u64).unwrap();
        let b_bres = dev.alloc(4 * 4).unwrap();
        write_u32s(&b_bpc, &[0, t_frames as u32, 0, 0]);
        let batch = dev.begin_batch().unwrap();
        batch.set_pipeline(&p_beam).unwrap();
        batch.set_buffer(0, &b_ep, 0).unwrap();
        batch.set_buffer(1, &b_jw, 0).unwrap();
        batch.set_buffer(2, &b_jb, 0).unwrap();
        batch.set_buffer(3, &b_ids, 0).unwrap();
        batch.set_buffer(4, &b_emb, 0).unwrap();
        batch.set_buffer(5, &b_conv, 0).unwrap();
        batch.set_buffer(6, &b_dw, 0).unwrap();
        batch.set_buffer(7, &b_db, 0).unwrap();
        batch.set_buffer(8, &b_bpc, 0).unwrap();
        batch.set_buffer(9, &b_bscr, 0).unwrap();
        batch.set_buffer(10, &b_bnodes, 0).unwrap();
        batch.set_buffer(11, &b_bres, 0).unwrap();
        batch.set_buffer(12, &b_js, 0).unwrap();
        batch.set_buffer(13, &b_dws, 0).unwrap();
        batch
            .set_u32s(
                15,
                &[
                    nv as u32,
                    beam as u32,
                    ctxn as u32,
                    maxnodes as u32,
                    scr_per_piece as u32,
                ],
            )
            .unwrap();
        batch.dispatch([2, 1, 1], [512, 1, 1]).unwrap();
        batch.commit_and_wait().unwrap();
        let mut bres = [0u32; 4];
        let mut bnodes = vec![0u32; 2 * maxnodes * 4];
        read_u32s(&b_bres, &mut bres);
        read_u32s(&b_bnodes, &mut bnodes);
        let gpu_beam = unwind_nodes(&bnodes[..maxnodes * 4], bres[0], bres[1]);
        assert_eq!(gpu_beam.len(), cpu_beam.len(), "beam_rnnt token length mismatch");
        for (idx, (&(gid, gf, glp), &(cid, cf, clp))) in
            gpu_beam.iter().zip(cpu_beam).enumerate()
        {
            assert_eq!((gid, gf), (cid, cf), "beam_rnnt token[{idx}] mismatch");
            assert!((glp - clp).abs() < 1e-4, "beam_rnnt lp[{idx}]: {glp} vs {clp}");
        }
        assert_eq!((bres[2], bres[3]), (NONE, 0), "beam_rnnt T=0 piece mismatch");

        // 3. Run GPU beam1_logits + beam1_step and assert exact parity with beam_rnnt
        let p_b1_log = dev.pipeline(&lib, "beam1_logits", &[]).unwrap();
        let p_b1_step = dev.pipeline(&lib, "beam1_step", &[]).unwrap();
        let b_s1 = dev.alloc(512).unwrap();
        let b_scr1 = dev.alloc(((scr_per_piece + BMAX * nv) * 4) as u64).unwrap();
        let b_nodes1 = dev.alloc((maxnodes * 4 * 4) as u64).unwrap();
        let b_res1 = dev.alloc(2 * 4).unwrap();
        let batch = dev.begin_batch().unwrap();
        // mode=0 init
        batch.set_pipeline(&p_b1_step).unwrap();
        batch.set_buffer(0, &b_ep, 0).unwrap();
        batch.set_buffer(1, &b_jw, 0).unwrap();
        batch.set_buffer(2, &b_jb, 0).unwrap();
        batch.set_buffer(3, &b_ids, 0).unwrap();
        batch.set_buffer(4, &b_emb, 0).unwrap();
        batch.set_buffer(5, &b_conv, 0).unwrap();
        batch.set_buffer(6, &b_dw, 0).unwrap();
        batch.set_buffer(7, &b_db, 0).unwrap();
        batch.set_buffer(8, &b_bpc, 0).unwrap();
        batch.set_buffer(9, &b_scr1, 0).unwrap();
        batch.set_buffer(10, &b_nodes1, 0).unwrap();
        batch.set_buffer(11, &b_res1, 0).unwrap();
        batch.set_buffer(12, &b_js, 0).unwrap();
        batch.set_buffer(13, &b_dws, 0).unwrap();
        batch.set_buffer(14, &b_s1, 0).unwrap();
        batch
            .set_u32s(
                15,
                &[
                    nv as u32,
                    beam as u32,
                    ctxn as u32,
                    maxnodes as u32,
                    scr_per_piece as u32,
                    0,
                    t_frames as u32,
                    0,
                ],
            )
            .unwrap();
        batch.dispatch([1, 1, 1], [512, 1, 1]).unwrap();
        for fi in 0..t_frames as u32 {
            let params = [
                nv as u32,
                beam as u32,
                ctxn as u32,
                maxnodes as u32,
                scr_per_piece as u32,
                fi,
                t_frames as u32,
                1,
            ];
            batch.set_pipeline(&p_b1_log).unwrap();
            batch.set_u32s(15, &params).unwrap();
            batch.dispatch([2, 1, 1], [512, 1, 1]).unwrap();
            batch.set_pipeline(&p_b1_step).unwrap();
            batch.set_u32s(15, &params).unwrap();
            batch.dispatch([1, 1, 1], [512, 1, 1]).unwrap();
        }
        batch.commit_and_wait().unwrap();
        let mut res1 = [0u32; 2];
        let mut nodes1 = vec![0u32; maxnodes * 4];
        read_u32s(&b_res1, &mut res1);
        read_u32s(&b_nodes1, &mut nodes1);
        let gpu_beam1 = unwind_nodes(&nodes1, res1[0], res1[1]);
        assert_eq!(gpu_beam1.len(), gpu_beam.len(), "beam1 vs beam_rnnt length mismatch");
        for (idx, (&(id1, f1, lp1), &(id0, f0, lp0))) in
            gpu_beam1.iter().zip(&gpu_beam).enumerate()
        {
            assert_eq!((id1, f1), (id0, f0), "beam1 vs beam_rnnt token[{idx}] mismatch");
            assert!((lp1 - lp0).abs() < 1e-6, "beam1 vs beam_rnnt lp[{idx}]: {lp1} vs {lp0}");
        }
    }
}
