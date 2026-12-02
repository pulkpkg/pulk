//! Reuse of the big temporary buffers of a pass. A pass allocates and frees hundreds of buffers of 16 KiB to a few MiB;
//! allocators hand such sizes back to the system at once (Android: every use then faults its pages in again, ~15% of
//! the time of a pass on a phone), so they are kept here instead: `zeros` / `copy` take one, `give` returns it. At most
//! `CAP` values are kept, and none after the outermost call returns (`clear`): memory at rest is unchanged.
//! Which buffer a caller gets never changes a result (they are zeroed or overwritten whole).

use alloc::vec::Vec;

/// A buffer of n zeros.
pub fn zeros(n: usize) -> Vec<f32> {
    if let Some(mut v) = imp::take(n) {
        v.clear();
        v.resize(n, 0.0);
        return v;
    }
    alloc::vec![0.0; n]
}

/// A buffer of n values the caller writes whole before reading any (a reused one keeps its old contents).
pub fn any(n: usize) -> Vec<f32> {
    if let Some(mut v) = imp::take(n) {
        v.resize(n, 0.0);
        return v;
    }
    alloc::vec![0.0; n]
}

/// A copy of x.
pub fn copy(x: &[f32]) -> Vec<f32> {
    if let Some(mut v) = imp::take(x.len()) {
        v.clear();
        v.extend_from_slice(x);
        return v;
    }
    x.to_vec()
}

/// A buffer of n `i8` zeros.
pub fn zeros_i8(n: usize) -> Vec<i8> {
    if let Some(mut v) = imp::take_i8(n) {
        v.clear();
        v.resize(n, 0);
        return v;
    }
    alloc::vec![0; n]
}

/// A buffer of n `i8` values the caller writes whole before reading any.
pub fn any_i8(n: usize) -> Vec<i8> {
    if let Some(mut v) = imp::take_i8(n) {
        v.resize(n, 0);
        return v;
    }
    alloc::vec![0; n]
}

pub use imp::{clear, enter_pass, give, give_i8};

#[cfg(feature = "std")]
mod imp {
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// Smaller buffers are the allocator's business (values).
    const MIN: usize = 256;
    /// Values kept at most (12 MiB).
    const CAP: usize = 3 << 20;

    struct Pool {
        free: Vec<Vec<f32>>,
        kept: usize, // sum of their capacities
        free_i8: Vec<Vec<i8>>,
        kept_i8: usize,
    }

    static POOL: Mutex<Pool> = Mutex::new(Pool { free: Vec::new(), kept: 0, free_i8: Vec::new(), kept_i8: 0 });
    static ACTIVE_PASSES: AtomicUsize = AtomicUsize::new(0);

    pub struct PassGuard;

    pub fn enter_pass() -> PassGuard {
        ACTIVE_PASSES.fetch_add(1, Ordering::AcqRel);
        PassGuard
    }

    impl Drop for PassGuard {
        fn drop(&mut self) {
            if ACTIVE_PASSES.fetch_sub(1, Ordering::AcqRel) == 1 {
                let mut p = lock();
                let floor = 2 * 1024 * 1024 / 4; // 2 MiB in f32 elements
                while p.kept > floor {
                    if let Some(v) = p.free.pop() {
                        p.kept -= v.capacity();
                    } else {
                        break;
                    }
                }
                let floor_i8 = 2 * 1024 * 1024;
                while p.kept_i8 > floor_i8 {
                    if let Some(v) = p.free_i8.pop() {
                        p.kept_i8 -= v.capacity();
                    } else {
                        break;
                    }
                }
            }
        }
    }

    fn lock() -> std::sync::MutexGuard<'static, Pool> {
        POOL.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The smallest kept buffer that holds n values (and at most 2n: a big one is not spent on a small need).
    pub fn take(n: usize) -> Option<Vec<f32>> {
        if n < MIN {
            return None;
        }
        let mut p = lock();
        let i = (0..p.free.len()).filter(|&i| (n..=2 * n).contains(&p.free[i].capacity())).min_by_key(|&i| p.free[i].capacity())?;
        let v = p.free.swap_remove(i);
        p.kept -= v.capacity();
        Some(v)
    }

    /// A buffer no longer needed.
    pub fn give(v: Vec<f32>) {
        let c = v.capacity();
        if c < MIN {
            return;
        }
        let mut p = lock();
        if p.kept + c <= CAP {
            p.kept += c;
            p.free.push(v);
        }
    }

    /// The smallest kept `i8` buffer that holds n values (and at most 2n).
    pub fn take_i8(n: usize) -> Option<Vec<i8>> {
        if n < MIN {
            return None;
        }
        let mut p = lock();
        let i = (0..p.free_i8.len()).filter(|&i| (n..=2 * n).contains(&p.free_i8[i].capacity())).min_by_key(|&i| p.free_i8[i].capacity())?;
        let v = p.free_i8.swap_remove(i);
        p.kept_i8 -= v.capacity();
        Some(v)
    }

    /// An `i8` buffer no longer needed.
    pub fn give_i8(v: Vec<i8>) {
        let c = v.capacity();
        if c < MIN {
            return;
        }
        let mut p = lock();
        if p.kept_i8 + c <= CAP {
            p.kept_i8 += c;
            p.free_i8.push(v);
        }
    }

    fn clear_now() {
        let (free, free_i8) = {
            let mut p = lock();
            if ACTIVE_PASSES.load(Ordering::Acquire) > 0 {
                return;
            }
            p.kept = 0;
            p.kept_i8 = 0;
            (core::mem::take(&mut p.free), core::mem::take(&mut p.free_i8))
        };
        drop(free);
        drop(free_i8);
    }

    /// Frees every kept buffer when no concurrent pass is active.
    pub fn clear() {
        if ACTIVE_PASSES.load(Ordering::Acquire) == 0 {
            clear_now();
        }
    }
}

#[cfg(not(feature = "std"))]
mod imp {
    use alloc::vec::Vec;

    pub struct PassGuard;

    pub fn enter_pass() -> PassGuard {
        PassGuard
    }

    pub fn take(_: usize) -> Option<Vec<f32>> {
        None
    }

    pub fn give(_: Vec<f32>) {}

    pub fn take_i8(_: usize) -> Option<Vec<i8>> {
        None
    }

    pub fn give_i8(_: Vec<i8>) {}

    pub fn clear() {}
}
