// tinyasr Zipformer2 encoder kernels. All FP32. Every kernel but mm is 1-D: one thread per output
// element, 256 threads per group, bounds-checked. Uint parameters come through buffer(15).
#include <metal_stdlib>
using namespace metal;

constant uint FC_BIAS [[function_constant(0)]];  // 1: add bias at the store
constant uint FC_ACT  [[function_constant(1)]];  // 0 none, 1 swoosh_l, 2 swoosh_r
constant uint FC_ADD  [[function_constant(2)]];  // 1: y += result (residual add)
constant uint FC_BT   [[function_constant(3)]];  // bmm: 1 = B is [N][K] (Y = A B^T), 0 = B is [K][N] (Y = A B)
constant uint FC_POS      [[function_constant(4)]];  // bmm: 1 = add the relative-position term of attn_scores
constant uint FC_HALF_RAW [[function_constant(5)]];  // bmm: 1 = P is FP16 (half*), 0/unset = P is FP32 (float*)
constant bool HAS_FC_HALF = is_function_constant_defined(FC_HALF_RAW);
constant uint FC_HALF = HAS_FC_HALF ? FC_HALF_RAW : 0u;

static inline float softplus(float x) { return max(x, 0.0f) + log(1.0f + exp(-fabs(x))); }
static inline float swoosh_l(float x) { return softplus(x - 4.0f) - 0.08f * x - 0.035f; }
static inline float swoosh_r(float x) { return softplus(x - 1.0f) - 0.08f * x - 0.3132617f; }
static inline float swash(float x) { return 0.25f * softplus(4.0f * x - 1.0f) - 0.08f * x - 0.07831542f; }
static inline float sigm(float x) { return 1.0f / (1.0f + exp(-x)); }
static inline float silu_f(float x) { return x * sigm(x); }
static inline float apply_fc_act(float v) {
    if (FC_ACT == 1) return swoosh_l(v);
    if (FC_ACT == 2) return swoosh_r(v);
    if (FC_ACT == 3) return swash(v);
    if (FC_ACT == 4) return silu_f(v);
    return v;
}

// ---------------------------------------------------------------------------------------------
// Y [rows, n_out] (=|+=) act(X [rows, n_in] * W^T + b). W row-major [n_out][n_in] (PyTorch).
// 64x64 output tiles, K step 32, 256 threads in 8 simdgroups (after whisper.blood / llama.blood
// mm_enc, MIT). n_in must be a multiple of 8; the K tail is zero-filled.
constant uint TR = 64, TO = 64, TK = 32, KS = 40, OS = 65;
struct MmP { uint n_in, n_out, rows; };

template <typename T, typename T4, typename SimdMat>
static inline void mm_impl(const device float *w, const device float *x,
                           device float *y, const device float *bias,
                           constant MmP &p,
                           threadgroup T *xs, threadgroup T *ws, threadgroup float *out,
                           uint2 tg, uint tid, uint sg)
{
    const uint o0 = tg.x * TO, r0 = tg.y * TR;
    const uint wo = tid >> 2, part = tid & 3;
    const bool w_ok = o0 + wo < p.n_out;
    const device float *wrow = w + ulong(w_ok ? o0 + wo : 0u) * p.n_in;
    const uint sr = 16 * (sg >> 1), so = 32 * (sg & 1);
    simdgroup_float8x8 acc[2][4];
    for (uint a = 0; a < 2; a++) for (uint c = 0; c < 4; c++) acc[a][c] = make_filled_simdgroup_matrix<float, 8, 8>(0.0f);
    const uint xe0 = tid, xe1 = tid + 256;
    const uint xr0 = xe0 >> 3, xc0 = (xe0 & 7) << 2;
    const uint xr1 = xe1 >> 3, xc1 = (xe1 & 7) << 2;
    const bool x0_ok = r0 + xr0 < p.rows, x1_ok = r0 + xr1 < p.rows;
    const device float *x0 = x + ulong(x0_ok ? r0 + xr0 : 0u) * p.n_in + xc0;
    const device float *x1 = x + ulong(x1_ok ? r0 + xr1 : 0u) * p.n_in + xc1;
    const uint j0 = part << 3;
    threadgroup T *wc = ws + wo;
    for (uint k = 0; k < p.n_in; k += TK) {
        float4 a0 = (x0_ok && k + xc0 < p.n_in) ? float4(*(const device packed_float4 *)(x0 + k)) : float4(0.0f);
        float4 a1 = (x1_ok && k + xc1 < p.n_in) ? float4(*(const device packed_float4 *)(x1 + k)) : float4(0.0f);
        float4 wa = 0.0f, wb = 0.0f;
        if (w_ok && k + j0 < p.n_in) {
            const device packed_float4 *q = (const device packed_float4 *)(wrow + k + j0);
            wa = float4(q[0]); wb = float4(q[1]);
        }
        *(threadgroup T4 *)(xs + xr0 * KS + xc0) = T4(a0);
        *(threadgroup T4 *)(xs + xr1 * KS + xc1) = T4(a1);
        wc[(j0 + 0) * OS] = T(wa.x); wc[(j0 + 1) * OS] = T(wa.y); wc[(j0 + 2) * OS] = T(wa.z); wc[(j0 + 3) * OS] = T(wa.w);
        wc[(j0 + 4) * OS] = T(wb.x); wc[(j0 + 5) * OS] = T(wb.y); wc[(j0 + 6) * OS] = T(wb.z); wc[(j0 + 7) * OS] = T(wb.w);
        threadgroup_barrier(mem_flags::mem_threadgroup);
        for (uint kk = 0; kk < TK; kk += 8) {
            SimdMat xa[2], wt[4];
            for (uint a = 0; a < 2; a++) simdgroup_load(xa[a], xs + (sr + 8 * a) * KS + kk, KS);
            for (uint c = 0; c < 4; c++) simdgroup_load(wt[c], ws + kk * OS + so + 8 * c, OS);
            for (uint a = 0; a < 2; a++) for (uint c = 0; c < 4; c++) simdgroup_multiply_accumulate(acc[a][c], xa[a], wt[c], acc[a][c]);
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);
    }
    for (uint a = 0; a < 2; a++) for (uint c = 0; c < 4; c++)
        simdgroup_store(acc[a][c], out + (sr + 8 * a) * TO + so + 8 * c, TO);
    threadgroup_barrier(mem_flags::mem_threadgroup);
    const uint c = tid & (TO - 1);
    const uint oc = o0 + c;
    if (oc < p.n_out) {
        const float bval = FC_BIAS ? bias[oc] : 0.0f;
        for (uint r = tid >> 6; r < TR; r += 4) {
            const uint gr = r0 + r;
            if (gr < p.rows) {
                float v = out[r * TO + c];
                if (FC_BIAS) v += bval;
                v = apply_fc_act(v);
                const ulong at = ulong(gr) * p.n_out + oc;
                if (FC_ADD) y[at] += v; else y[at] = v;
            }
        }
    }
}

kernel void mm(const device float *w [[buffer(0)]], const device float *x [[buffer(1)]],
               device float *y [[buffer(2)]], const device float *bias [[buffer(3)]],
               constant MmP &p [[buffer(15)]],
               uint2 tg [[threadgroup_position_in_grid]], uint tid [[thread_index_in_threadgroup]],
               uint sg [[simdgroup_index_in_threadgroup]])
{
    alignas(16) threadgroup union {
        struct { float xs[TR * KS]; float ws[TK * OS]; } k;
        float out[TR * TO];
    } sm;
    mm_impl<float, float4, simdgroup_float8x8>(w, x, y, bias, p, sm.k.xs, sm.k.ws, sm.out, tg, tid, sg);
}

// fp16-operand variant of mm (same tiling), fp32 accumulators.
kernel void mmh(const device float *w [[buffer(0)]], const device float *x [[buffer(1)]],
                device float *y [[buffer(2)]], const device float *bias [[buffer(3)]],
                constant MmP &p [[buffer(15)]],
                uint2 tg [[threadgroup_position_in_grid]], uint tid [[thread_index_in_threadgroup]],
                uint sg [[simdgroup_index_in_threadgroup]])
{
    const uint OS = 72;
    alignas(16) threadgroup union {
        struct { half xs[TR * KS]; half ws[TK * OS]; } k;
        float out[TR * TO];
    } sm;
    mm_impl<half, half4, simdgroup_half8x8>(w, x, y, bias, p, sm.k.xs, sm.k.ws, sm.out, tg, tid, sg);
}

// ---------------------------------------------------------------------------------------------
// Native .tzf i4_g64_s16 & FP16-weight matmuls (wide 64x64 and narrow-M 16x32), plus fused GLU
// (FC_ACT == 5: interleaved value/gate row pairs -> n_out/2 outputs) and fused conv3_mm_h16.
constant uint TK_Q = 64, KS_Q = 72, OS_Q = 72;
constant uint TR_S = 16, TO_S = 32, OS_S = 40;
struct MmQ4P { uint n_in, k_pad, n_out, rows; };
struct Conv3MmP { uint to, fo, cin, f, st, sf, pf, n_out; };

template <uint TILE_R, uint TILE_O>
static inline void mm_store_epilogue(
    const threadgroup float *out,
    device float *y,
    const device float *bias,
    uint r0,
    uint o0,
    uint rows,
    uint n_out,
    uint tid,
    uint nthreads)
{
    if (FC_ACT == 5) {
        const uint half_tile = TILE_O >> 1;
        const uint pair = tid & (half_tile - 1);
        const uint c = pair << 1;
        const uint oc = o0 + c;
        const uint out_cols = n_out >> 1;
        const uint r_step = nthreads / half_tile;
        if (oc + 1 < n_out) {
            const float b0 = FC_BIAS ? bias[oc] : 0.0f;
            const float b1 = FC_BIAS ? bias[oc + 1] : 0.0f;
            for (uint r = tid / half_tile; r < TILE_R; r += r_step) {
                const uint gr = r0 + r;
                if (gr < rows) {
                    const float v0 = out[r * TILE_O + c] + b0;
                    const float v1 = out[r * TILE_O + c + 1] + b1;
                    const float g = v0 * sigm(v1);
                    const ulong at = ulong(gr) * out_cols + (oc >> 1);
                    if (FC_ADD) y[at] += g; else y[at] = g;
                }
            }
        }
        return;
    }
    const uint c = tid & (TILE_O - 1);
    const uint oc = o0 + c;
    const uint r_step = nthreads / TILE_O;
    if (oc < n_out) {
        const float bval = FC_BIAS ? bias[oc] : 0.0f;
        for (uint r = tid / TILE_O; r < TILE_R; r += r_step) {
            const uint gr = r0 + r;
            if (gr < rows) {
                float v = out[r * TILE_O + c];
                if (FC_BIAS) v += bval;
                v = apply_fc_act(v);
                const ulong at = ulong(gr) * n_out + oc;
                if (FC_ADD) y[at] += v; else y[at] = v;
            }
        }
    }
}

static inline void unpack_q4x16_to_tg_row(
    const device uchar *src8,
    half sc,
    threadgroup half *dst_row16)
{
    const uint2 q2 = *(const device uint2 *)src8;
    const uint w0 = q2.x;
    const uint w1 = q2.y;
    *(threadgroup half4 *)(dst_row16 + 0) = half4(
        half(int((w0 >> 0) & 0xfu) - 8), half(int((w0 >> 4) & 0xfu) - 8),
        half(int((w0 >> 8) & 0xfu) - 8), half(int((w0 >> 12) & 0xfu) - 8)) * sc;
    *(threadgroup half4 *)(dst_row16 + 4) = half4(
        half(int((w0 >> 16) & 0xfu) - 8), half(int((w0 >> 20) & 0xfu) - 8),
        half(int((w0 >> 24) & 0xfu) - 8), half(int((w0 >> 28) & 0xfu) - 8)) * sc;
    *(threadgroup half4 *)(dst_row16 + 8) = half4(
        half(int((w1 >> 0) & 0xfu) - 8), half(int((w1 >> 4) & 0xfu) - 8),
        half(int((w1 >> 8) & 0xfu) - 8), half(int((w1 >> 12) & 0xfu) - 8)) * sc;
    *(threadgroup half4 *)(dst_row16 + 12) = half4(
        half(int((w1 >> 16) & 0xfu) - 8), half(int((w1 >> 20) & 0xfu) - 8),
        half(int((w1 >> 24) & 0xfu) - 8), half(int((w1 >> 28) & 0xfu) - 8)) * sc;
}

static inline void unpack_q4x16_to_tg_col(
    const device uchar *src8,
    half sc,
    threadgroup half *dst_col16,
    uint stride)
{
    const uint2 q2 = *(const device uint2 *)src8;
    const uint w0 = q2.x;
    const uint w1 = q2.y;
    for (uint i = 0; i < 8; i++) {
        dst_col16[i * stride] = half(int((w0 >> (i * 4)) & 0xfu) - 8) * sc;
        dst_col16[(i + 8) * stride] = half(int((w1 >> (i * 4)) & 0xfu) - 8) * sc;
    }
}

static inline float4 load_x4_safe(const device float *xrow, uint col, uint n_in) {
    if (col + 4 <= n_in) {
        return float4(*(const device packed_float4 *)(xrow + col));
    }
    return float4(
        (col + 0 < n_in) ? xrow[col + 0] : 0.0f,
        (col + 1 < n_in) ? xrow[col + 1] : 0.0f,
        (col + 2 < n_in) ? xrow[col + 2] : 0.0f,
        0.0f
    );
}

// Wide 64x64x64 native i4_g64_s16 matmul (256 threads, 8 simdgroups).
kernel void mm_q4(const device uchar *w_q4 [[buffer(0)]], const device half *w_sc [[buffer(1)]],
                  const device float *x [[buffer(2)]], device float *y [[buffer(3)]],
                  const device float *bias [[buffer(4)]], constant MmQ4P &p [[buffer(15)]],
                  uint2 tg [[threadgroup_position_in_grid]], uint tid [[thread_index_in_threadgroup]],
                  uint sg [[simdgroup_index_in_threadgroup]])
{
    const uint OS_Q = 72;
    alignas(16) threadgroup union {
        struct { half xs[TR * KS_Q]; half ws[TK_Q * OS_Q]; } k;
        float out[TR * TO];
    } sm;
    const uint o0 = tg.x * TO, r0 = tg.y * TR;
    const uint ng = p.k_pad >> 6;
    const uint row_q_bytes = p.k_pad >> 1;
    const uint wo = tid >> 2, part = tid & 3, j0 = part << 4;
    const bool w_ok = (o0 + wo < p.n_out);
    const device uchar *wrow = w_q4 + ulong(w_ok ? (o0 + wo) : 0u) * row_q_bytes;
    const device half *srow = w_sc + ulong(w_ok ? (o0 + wo) : 0u) * ng;

    const uint sr = 16 * (sg >> 1), so = 32 * (sg & 1);
    simdgroup_float8x8 acc[2][4];
    for (uint a = 0; a < 2; a++) for (uint c = 0; c < 4; c++)
        acc[a][c] = make_filled_simdgroup_matrix<float, 8, 8>(0.0f);

    const uint xr0 = tid >> 3, xc0 = (tid & 7) << 3;
    const uint xr1 = (tid + 256) >> 3, xc1 = ((tid + 256) & 7) << 3;
    const bool x0_ok = (r0 + xr0 < p.rows), x1_ok = (r0 + xr1 < p.rows);
    const device float *xrow0 = x + ulong(x0_ok ? (r0 + xr0) : 0u) * p.n_in;
    const device float *xrow1 = x + ulong(x1_ok ? (r0 + xr1) : 0u) * p.n_in;
    threadgroup half *wr = sm.k.ws + j0 * OS_Q + wo;

    for (uint k0 = 0; k0 < p.k_pad; k0 += TK_Q) {
        const float4 a00 = x0_ok ? load_x4_safe(xrow0, k0 + xc0, p.n_in) : float4(0.0f);
        const float4 a01 = x0_ok ? load_x4_safe(xrow0, k0 + xc0 + 4, p.n_in) : float4(0.0f);
        const float4 a10 = x1_ok ? load_x4_safe(xrow1, k0 + xc1, p.n_in) : float4(0.0f);
        const float4 a11 = x1_ok ? load_x4_safe(xrow1, k0 + xc1 + 4, p.n_in) : float4(0.0f);
        *(threadgroup half4 *)(sm.k.xs + xr0 * KS_Q + xc0) = half4(a00);
        *(threadgroup half4 *)(sm.k.xs + xr0 * KS_Q + xc0 + 4) = half4(a01);
        *(threadgroup half4 *)(sm.k.xs + xr1 * KS_Q + xc1) = half4(a10);
        *(threadgroup half4 *)(sm.k.xs + xr1 * KS_Q + xc1 + 4) = half4(a11);

        if (w_ok) {
            const half sc = srow[k0 >> 6];
            unpack_q4x16_to_tg_col(wrow + (k0 >> 1) + (part << 3), sc, wr, OS_Q);
        } else {
            for (uint i = 0; i < 16; i++) wr[i * OS_Q] = 0.0h;
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);
        for (uint kk = 0; kk < TK_Q; kk += 8) {
            simdgroup_half8x8 xa[2], wt[4];
            for (uint a = 0; a < 2; a++) simdgroup_load(xa[a], sm.k.xs + (sr + 8 * a) * KS_Q + kk, KS_Q);
            for (uint c = 0; c < 4; c++) simdgroup_load(wt[c], sm.k.ws + kk * OS_Q + so + 8 * c, OS_Q);
            for (uint a = 0; a < 2; a++) for (uint c = 0; c < 4; c++)
                simdgroup_multiply_accumulate(acc[a][c], xa[a], wt[c], acc[a][c]);
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);
    }
    for (uint a = 0; a < 2; a++) for (uint c = 0; c < 4; c++)
        simdgroup_store(acc[a][c], sm.out + (sr + 8 * a) * TO + so + 8 * c, TO);
    threadgroup_barrier(mem_flags::mem_threadgroup);
    mm_store_epilogue<TR, TO>(sm.out, y, bias, r0, o0, p.rows, p.n_out, tid, 256);
}

// Narrow-M 16x32x64 native i4_g64_s16 matmul (128 threads, 4 simdgroups) for short push-to-talk utterances.
kernel void mm_q4_s(const device uchar *w_q4 [[buffer(0)]], const device half *w_sc [[buffer(1)]],
                    const device float *x [[buffer(2)]], device float *y [[buffer(3)]],
                    const device float *bias [[buffer(4)]], constant MmQ4P &p [[buffer(15)]],
                    uint2 tg [[threadgroup_position_in_grid]], uint tid [[thread_index_in_threadgroup]],
                    uint sg [[simdgroup_index_in_threadgroup]])
{
    const uint OS_S = 40;
    alignas(16) threadgroup union {
        struct { half xs[TR_S * KS_Q]; half ws[TK_Q * OS_S]; } k;
        float out[TR_S * TO_S];
    } sm;
    const uint o0 = tg.x * TO_S, r0 = tg.y * TR_S;
    const uint ng = p.k_pad >> 6;
    const uint row_q_bytes = p.k_pad >> 1;
    const uint wo = tid >> 2, part = tid & 3, j0 = part << 4;
    const bool w_ok = (o0 + wo < p.n_out);
    const device uchar *wrow = w_q4 + ulong(w_ok ? (o0 + wo) : 0u) * row_q_bytes;
    const device half *srow = w_sc + ulong(w_ok ? (o0 + wo) : 0u) * ng;

    const uint sr = 8 * (sg >> 1), so = 16 * (sg & 1);
    simdgroup_float8x8 acc0 = make_filled_simdgroup_matrix<float, 8, 8>(0.0f);
    simdgroup_float8x8 acc1 = make_filled_simdgroup_matrix<float, 8, 8>(0.0f);

    const uint xr = tid >> 3, xc = (tid & 7) << 3;
    const bool x_ok = (r0 + xr < p.rows);
    const device float *xrow = x + ulong(x_ok ? (r0 + xr) : 0u) * p.n_in;
    threadgroup half *wr = sm.k.ws + j0 * OS_S + wo;

    for (uint k0 = 0; k0 < p.k_pad; k0 += TK_Q) {
        const float4 a0 = x_ok ? load_x4_safe(xrow, k0 + xc, p.n_in) : float4(0.0f);
        const float4 a1 = x_ok ? load_x4_safe(xrow, k0 + xc + 4, p.n_in) : float4(0.0f);
        *(threadgroup half4 *)(sm.k.xs + xr * KS_Q + xc) = half4(a0);
        *(threadgroup half4 *)(sm.k.xs + xr * KS_Q + xc + 4) = half4(a1);

        if (w_ok) {
            const half sc = srow[k0 >> 6];
            unpack_q4x16_to_tg_col(wrow + (k0 >> 1) + (part << 3), sc, wr, OS_S);
        } else {
            for (uint i = 0; i < 16; i++) wr[i * OS_S] = 0.0h;
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);
        for (uint kk = 0; kk < TK_Q; kk += 8) {
            simdgroup_half8x8 xa, wt0, wt1;
            simdgroup_load(xa, sm.k.xs + sr * KS_Q + kk, KS_Q);
            simdgroup_load(wt0, sm.k.ws + kk * OS_S + so + 0, OS_S);
            simdgroup_load(wt1, sm.k.ws + kk * OS_S + so + 8, OS_S);
            simdgroup_multiply_accumulate(acc0, xa, wt0, acc0);
            simdgroup_multiply_accumulate(acc1, xa, wt1, acc1);
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);
    }
    simdgroup_store(acc0, sm.out + sr * TO_S + so, TO_S);
    simdgroup_store(acc1, sm.out + sr * TO_S + so + 8, TO_S);
    threadgroup_barrier(mem_flags::mem_threadgroup);
    mm_store_epilogue<TR_S, TO_S>(sm.out, y, bias, r0, o0, p.rows, p.n_out, tid, 128);
}

// Wide 64x64x32 FP16-weight matmul (256 threads, 8 simdgroups).
kernel void mm_h16(const device half *w [[buffer(0)]], const device float *x [[buffer(1)]],
                   device float *y [[buffer(2)]], const device float *bias [[buffer(3)]],
                   constant MmP &p [[buffer(15)]],
                   uint2 tg [[threadgroup_position_in_grid]], uint tid [[thread_index_in_threadgroup]],
                   uint sg [[simdgroup_index_in_threadgroup]])
{
    const uint OS = 72;
    alignas(16) threadgroup union {
        struct { half xs[TR * KS]; half ws[TK * OS]; } k;
        float out[TR * TO];
    } sm;
    const uint o0 = tg.x * TO, r0 = tg.y * TR;
    const uint wo = tid >> 2, part = tid & 3, j0 = part << 3;
    const bool w_ok = (o0 + wo < p.n_out);
    const device half *wrow = w + ulong(w_ok ? (o0 + wo) : 0u) * p.n_in;
    const uint sr = 16 * (sg >> 1), so = 32 * (sg & 1);
    simdgroup_float8x8 acc[2][4];
    for (uint a = 0; a < 2; a++) for (uint c = 0; c < 4; c++)
        acc[a][c] = make_filled_simdgroup_matrix<float, 8, 8>(0.0f);
    const uint xr0 = tid >> 3, xc0 = (tid & 7) << 2;
    const uint xr1 = (tid + 256) >> 3, xc1 = ((tid + 256) & 7) << 2;
    const bool x0_ok = (r0 + xr0 < p.rows), x1_ok = (r0 + xr1 < p.rows);
    const device float *xrow0 = x + ulong(x0_ok ? (r0 + xr0) : 0u) * p.n_in;
    const device float *xrow1 = x + ulong(x1_ok ? (r0 + xr1) : 0u) * p.n_in;
    threadgroup half *wr = sm.k.ws + j0 * OS + wo;
    for (uint k0 = 0; k0 < p.n_in; k0 += TK) {
        const float4 a0 = x0_ok ? load_x4_safe(xrow0, k0 + xc0, p.n_in) : float4(0.0f);
        const float4 a1 = x1_ok ? load_x4_safe(xrow1, k0 + xc1, p.n_in) : float4(0.0f);
        *(threadgroup half4 *)(sm.k.xs + xr0 * KS + xc0) = half4(a0);
        *(threadgroup half4 *)(sm.k.xs + xr1 * KS + xc1) = half4(a1);
        if (w_ok && k0 + j0 + 8 <= p.n_in) {
            const device packed_half4 *q = (const device packed_half4 *)(wrow + k0 + j0);
            const half4 h0 = half4(q[0]), h1 = half4(q[1]);
            wr[0 * OS] = h0.x; wr[1 * OS] = h0.y; wr[2 * OS] = h0.z; wr[3 * OS] = h0.w;
            wr[4 * OS] = h1.x; wr[5 * OS] = h1.y; wr[6 * OS] = h1.z; wr[7 * OS] = h1.w;
        } else {
            for (uint u = 0; u < 8; u++) {
                wr[u * OS] = (w_ok && k0 + j0 + u < p.n_in) ? wrow[k0 + j0 + u] : 0.0h;
            }
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);
        for (uint kk = 0; kk < TK; kk += 8) {
            simdgroup_half8x8 xa[2], wt[4];
            for (uint a = 0; a < 2; a++) simdgroup_load(xa[a], sm.k.xs + (sr + 8 * a) * KS + kk, KS);
            for (uint c = 0; c < 4; c++) simdgroup_load(wt[c], sm.k.ws + kk * OS + so + 8 * c, OS);
            for (uint a = 0; a < 2; a++) for (uint c = 0; c < 4; c++)
                simdgroup_multiply_accumulate(acc[a][c], xa[a], wt[c], acc[a][c]);
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);
    }
    for (uint a = 0; a < 2; a++) for (uint c = 0; c < 4; c++)
        simdgroup_store(acc[a][c], sm.out + (sr + 8 * a) * TO + so + 8 * c, TO);
    threadgroup_barrier(mem_flags::mem_threadgroup);
    mm_store_epilogue<TR, TO>(sm.out, y, bias, r0, o0, p.rows, p.n_out, tid, 256);
}

// Narrow-M 16x32x32 FP16-weight matmul (128 threads, 4 simdgroups).
kernel void mm_h16_s(const device half *w [[buffer(0)]], const device float *x [[buffer(1)]],
                     device float *y [[buffer(2)]], const device float *bias [[buffer(3)]],
                     constant MmP &p [[buffer(15)]],
                     uint2 tg [[threadgroup_position_in_grid]], uint tid [[thread_index_in_threadgroup]],
                     uint sg [[simdgroup_index_in_threadgroup]])
{
    const uint OS_S = 40;
    alignas(16) threadgroup union {
        struct { half xs[TR_S * KS]; half ws[TK * OS_S]; } k;
        float out[TR_S * TO_S];
    } sm;
    const uint o0 = tg.x * TO_S, r0 = tg.y * TR_S;
    const uint wo = tid >> 2, part = tid & 3, j0 = part << 3;
    const bool w_ok = (o0 + wo < p.n_out);
    const device half *wrow = w + ulong(w_ok ? (o0 + wo) : 0u) * p.n_in;
    const uint sr = 8 * (sg >> 1), so = 16 * (sg & 1);
    simdgroup_float8x8 acc0 = make_filled_simdgroup_matrix<float, 8, 8>(0.0f);
    simdgroup_float8x8 acc1 = make_filled_simdgroup_matrix<float, 8, 8>(0.0f);
    const uint xr = tid >> 3, xc = (tid & 7) << 2;
    const bool x_ok = (r0 + xr < p.rows);
    const device float *xrow = x + ulong(x_ok ? (r0 + xr) : 0u) * p.n_in;
    threadgroup half *wr = sm.k.ws + j0 * OS_S + wo;
    for (uint k0 = 0; k0 < p.n_in; k0 += TK) {
        const float4 a0 = x_ok ? load_x4_safe(xrow, k0 + xc, p.n_in) : float4(0.0f);
        *(threadgroup half4 *)(sm.k.xs + xr * KS + xc) = half4(a0);
        if (w_ok && k0 + j0 + 8 <= p.n_in) {
            const device packed_half4 *q = (const device packed_half4 *)(wrow + k0 + j0);
            const half4 h0 = half4(q[0]), h1 = half4(q[1]);
            wr[0 * OS_S] = h0.x; wr[1 * OS_S] = h0.y; wr[2 * OS_S] = h0.z; wr[3 * OS_S] = h0.w;
            wr[4 * OS_S] = h1.x; wr[5 * OS_S] = h1.y; wr[6 * OS_S] = h1.z; wr[7 * OS_S] = h1.w;
        } else {
            for (uint u = 0; u < 8; u++) {
                wr[u * OS_S] = (w_ok && k0 + j0 + u < p.n_in) ? wrow[k0 + j0 + u] : 0.0h;
            }
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);
        for (uint kk = 0; kk < TK; kk += 8) {
            simdgroup_half8x8 xa, wt0, wt1;
            simdgroup_load(xa, sm.k.xs + sr * KS + kk, KS);
            simdgroup_load(wt0, sm.k.ws + kk * OS_S + so + 0, OS_S);
            simdgroup_load(wt1, sm.k.ws + kk * OS_S + so + 8, OS_S);
            simdgroup_multiply_accumulate(acc0, xa, wt0, acc0);
            simdgroup_multiply_accumulate(acc1, xa, wt1, acc1);
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);
    }
    simdgroup_store(acc0, sm.out + sr * TO_S + so, TO_S);
    simdgroup_store(acc1, sm.out + sr * TO_S + so + 8, TO_S);
    threadgroup_barrier(mem_flags::mem_threadgroup);
    mm_store_epilogue<TR_S, TO_S>(sm.out, y, bias, r0, o0, p.rows, p.n_out, tid, 128);
}

// Fused im2col3 + FP16-weight matmul (eliminates separate im2col3 kernel & intermediate global buffer).
kernel void conv3_mm_h16(const device half *w [[buffer(0)]], const device float *x [[buffer(1)]],
                         device float *y [[buffer(2)]], const device float *bias [[buffer(3)]],
                         constant Conv3MmP &p [[buffer(15)]],
                         uint2 tg [[threadgroup_position_in_grid]], uint tid [[thread_index_in_threadgroup]],
                         uint sg [[simdgroup_index_in_threadgroup]])
{
    const uint OS = 72;
    alignas(16) threadgroup union {
        struct { half xs[TR * KS]; half ws[TK * OS]; } k;
        float out[TR * TO];
    } sm;
    const uint rows = p.to * p.fo;
    const uint n_in = 9 * p.cin;
    const uint o0 = tg.x * TO, r0 = tg.y * TR;
    const uint wo = tid >> 2, part = tid & 3, j0 = part << 3;
    const bool w_ok = (o0 + wo < p.n_out);
    const device half *wrow = w + ulong(w_ok ? (o0 + wo) : 0u) * n_in;
    const uint sr = 16 * (sg >> 1), so = 32 * (sg & 1);
    simdgroup_float8x8 acc[2][4];
    for (uint a = 0; a < 2; a++) for (uint c = 0; c < 4; c++)
        acc[a][c] = make_filled_simdgroup_matrix<float, 8, 8>(0.0f);

    const uint xr0 = tid >> 3, xc0 = (tid & 7) << 2;
    const uint xr1 = (tid + 256) >> 3, xc1 = ((tid + 256) & 7) << 2;
    const uint gr0 = r0 + xr0, gr1 = r0 + xr1;
    const bool x0_ok = (gr0 < rows), x1_ok = (gr1 < rows);
    const uint i0 = x0_ok ? (gr0 / p.fo) : 0u, fj0 = x0_ok ? (gr0 - i0 * p.fo) : 0u;
    const uint i1 = x1_ok ? (gr1 / p.fo) : 0u, fj1 = x1_ok ? (gr1 - i1 * p.fo) : 0u;
    threadgroup half *wc = sm.k.ws + wo;

    for (uint k0 = 0; k0 < n_in; k0 += TK) {
        half4 hv0 = half4(0.0h), hv1 = half4(0.0h);
        if (x0_ok) {
            #pragma unroll
            for (uint u = 0; u < 4; u++) {
                const uint col = k0 + xc0 + u;
                if (col < n_in) {
                    const uint ab = col / p.cin, ci = col - ab * p.cin;
                    const uint aa = ab / 3, bb = ab - aa * 3;
                    const uint tt = i0 * p.st + aa, fp = fj0 * p.sf + bb;
                    if (fp >= p.pf && fp - p.pf < p.f) {
                        hv0[u] = half(x[(ulong(tt) * p.f + fp - p.pf) * p.cin + ci]);
                    }
                }
            }
        }
        if (x1_ok) {
            #pragma unroll
            for (uint u = 0; u < 4; u++) {
                const uint col = k0 + xc1 + u;
                if (col < n_in) {
                    const uint ab = col / p.cin, ci = col - ab * p.cin;
                    const uint aa = ab / 3, bb = ab - aa * 3;
                    const uint tt = i1 * p.st + aa, fp = fj1 * p.sf + bb;
                    if (fp >= p.pf && fp - p.pf < p.f) {
                        hv1[u] = half(x[(ulong(tt) * p.f + fp - p.pf) * p.cin + ci]);
                    }
                }
            }
        }
        *(threadgroup half4 *)(sm.k.xs + xr0 * KS + xc0) = hv0;
        *(threadgroup half4 *)(sm.k.xs + xr1 * KS + xc1) = hv1;

        if (w_ok && k0 + j0 + 8 <= n_in) {
            const device packed_half4 *q = (const device packed_half4 *)(wrow + k0 + j0);
            const half4 wa = half4(q[0]), wb = half4(q[1]);
            wc[(j0 + 0) * OS] = wa.x; wc[(j0 + 1) * OS] = wa.y; wc[(j0 + 2) * OS] = wa.z; wc[(j0 + 3) * OS] = wa.w;
            wc[(j0 + 4) * OS] = wb.x; wc[(j0 + 5) * OS] = wb.y; wc[(j0 + 6) * OS] = wb.z; wc[(j0 + 7) * OS] = wb.w;
        } else {
            for (uint u = 0; u < 8; u++) {
                wc[(j0 + u) * OS] = (w_ok && k0 + j0 + u < n_in) ? wrow[k0 + j0 + u] : 0.0h;
            }
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);
        for (uint kk = 0; kk < TK; kk += 8) {
            simdgroup_half8x8 xa[2], wt[4];
            for (uint a = 0; a < 2; a++) simdgroup_load(xa[a], sm.k.xs + (sr + 8 * a) * KS + kk, KS);
            for (uint c = 0; c < 4; c++) simdgroup_load(wt[c], sm.k.ws + kk * OS + so + 8 * c, OS);
            for (uint a = 0; a < 2; a++) for (uint c = 0; c < 4; c++)
                simdgroup_multiply_accumulate(acc[a][c], xa[a], wt[c], acc[a][c]);
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);
    }
    for (uint a = 0; a < 2; a++) for (uint c = 0; c < 4; c++)
        simdgroup_store(acc[a][c], sm.out + (sr + 8 * a) * TO + so + 8 * c, TO);
    threadgroup_barrier(mem_flags::mem_threadgroup);
    mm_store_epilogue<TR, TO>(sm.out, y, bias, r0, o0, rows, p.n_out, tid, 256);
}

// conv3 reading FP16 weights with FC_ACT activation (swoosh_r for Zipformer, swash for Zapformer).
kernel void conv3_h16(const device float *x [[buffer(0)]], const device half *w [[buffer(1)]],
                      const device float *b [[buffer(2)]], device float *y [[buffer(3)]],
                      constant uint *p [[buffer(15)]], uint g [[thread_position_in_grid]])
{
    const uint to = p[0], fo = p[1], cout = p[2], cin = p[3], f = p[4], st = p[5], sf = p[6], pf = p[7];
    if (g >= to * fo * cout) return;
    const uint r = g / cout, co = g - r * cout;
    const uint i = r / fo, j = r - i * fo;
    // Note: Tensors::conv_linear stores tap-major columns (aa * 3 + bb) * cin + ci.
    const device half *w_co = w + ulong(co) * cin * 9;
    float a = b[co];
    for (uint aa = 0; aa < 3; aa++) {
        const uint tt = i * st + aa;
        for (uint bb = 0; bb < 3; bb++) {
            const uint fp = j * sf + bb;
            if (fp < pf || fp - pf >= f) continue;
            const device float *xr = x + (ulong(tt) * f + fp - pf) * cin;
            const device half *wr = w_co + (aa * 3 + bb) * cin;
            for (uint ci = 0; ci < cin; ci++) a += float(wr[ci]) * xr[ci];
        }
    }
    y[g] = apply_fc_act(a);
}

// ---------------------------------------------------------------------------------------------
// Attention scores s[h][i][j] = q_i.k_j + pq_i.P[t-1-i+j] (full context). p: t, heads, qd, pd, w (row width of y).
kernel void attn_scores(const device float *y [[buffer(0)]], const device float *P [[buffer(1)]],
                        device float *s [[buffer(2)]], constant uint *p [[buffer(15)]], uint g [[thread_position_in_grid]])
{
    const uint t = p[0], H = p[1], qd = p[2], pd = p[3], w = p[4];
    if (g >= H * t * t) return;
    const uint qt = g / t, j = g - qt * t;
    const uint h = qt / t, i = qt - h * t;
    const device float *yi = y + ulong(i) * w;
    const device float *q = yi + h * qd;
    const device float *k = y + ulong(j) * w + (H + h) * qd;
    float4 a4 = float4(0.0f);
    uint c = 0;
    for (; c + 4 <= qd; c += 4) {
        a4 = fma(float4(*(const device packed_float4 *)(q + c)),
                 float4(*(const device packed_float4 *)(k + c)), a4);
    }
    float a = (a4.x + a4.y) + (a4.z + a4.w);
    for (; c < qd; c++) a = fma(q[c], k[c], a);
    const device float *pq = yi + 2 * H * qd + h * pd;
    const device float *pr = P + ulong(t - 1 - i + j) * (H * pd) + h * pd;
    float4 p4 = float4(0.0f);
    uint pc = 0;
    for (; pc + 4 <= pd; pc += 4) {
        p4 = fma(float4(*(const device packed_float4 *)(pq + pc)),
                 float4(*(const device packed_float4 *)(pr + pc)), p4);
    }
    a += (p4.x + p4.y) + (p4.z + p4.w);
    for (; pc < pd; pc++) a = fma(pq[pc], pr[pc], a);
    s[g] = a;
}

// Softmax of each row of length p[0]; one 256-thread group per row.
// Separate red_m/red_z arrays avoid a barrier between max and sum reductions.
static inline float tg_reduce_max(float v, threadgroup float *red, uint sg, uint lane, uint nsg) {
    float m = simd_max(v);
    if (lane == 0) red[sg] = m;
    threadgroup_barrier(mem_flags::mem_threadgroup);
    m = red[0];
    for (uint q = 1; q < nsg; q++) m = max(m, red[q]);
    return m;
}
static inline float tg_reduce_sum(float v, threadgroup float *red, uint sg, uint lane, uint nsg) {
    float z = simd_sum(v);
    if (lane == 0) red[sg] = z;
    threadgroup_barrier(mem_flags::mem_threadgroup);
    z = red[0];
    for (uint q = 1; q < nsg; q++) z += red[q];
    return z;
}

kernel void softmax_rows(device float *s [[buffer(0)]], constant uint *p [[buffer(15)]],
                         uint row [[threadgroup_position_in_grid]], uint tid [[thread_index_in_threadgroup]],
                         uint sg [[simdgroup_index_in_threadgroup]], uint lane [[thread_index_in_simdgroup]],
                         uint nsg [[simdgroups_per_threadgroup]])
{
    threadgroup float red_m[8];
    threadgroup float red_z[8];
    const uint t = p[0];
    device float *r = s + ulong(row) * t;
    if (t <= 256) {
        const float v = (tid < t) ? r[tid] : -1e30f;
        const float m = tg_reduce_max(v, red_m, sg, lane, nsg);
        const float e = (tid < t) ? exp(v - m) : 0.0f;
        const float z = tg_reduce_sum(e, red_z, sg, lane, nsg);
        if (tid < t) r[tid] = e * (1.0f / z);
        return;
    }
    float m = -1e30f;
    for (uint j = tid; j < t; j += 256) m = max(m, r[j]);
    m = tg_reduce_max(m, red_m, sg, lane, nsg);
    float z = 0.0f;
    for (uint j = tid; j < t; j += 256) { const float e = exp(r[j] - m); r[j] = e; z += e; }
    z = tg_reduce_sum(z, red_z, sg, lane, nsg);
    const float inv = 1.0f / z;
    for (uint j = tid; j < t; j += 256) r[j] *= inv;
}

// out[i][h*d + c] = sum_j w[h][i][j] v[j*vd + voff + h*d + c]. p: t, heads, d, vd, voff.
kernel void attn_apply(const device float *wt [[buffer(0)]], const device float *v [[buffer(1)]],
                       device float *o [[buffer(2)]], constant uint *p [[buffer(15)]], uint g [[thread_position_in_grid]])
{
    const uint t = p[0], H = p[1], d = p[2], vd = p[3], voff = p[4];
    if (g >= t * H * d) return;
    const uint hd = H * d;
    const uint i = g / hd, rem = g - i * hd;
    const uint h = rem / d, c = rem - h * d;
    const device float *wr = wt + (ulong(h) * t + i) * t;
    const device float *vc = v + voff + rem;
    float a = 0.0f;
    for (uint j = 0; j < t; j++) a += wr[j] * vc[ulong(j) * vd];
    o[g] = a;
}

// NonlinAttention gate: xs[i][c] = z[i][hid+c] * tanh(z[i][c]). p: n = t*hid, hid.
kernel void nl_gate(const device float *z [[buffer(0)]], device float *xs [[buffer(1)]],
                    constant uint *p [[buffer(15)]], uint g [[thread_position_in_grid]])
{
    if (g >= p[0]) return;
    const uint hid = p[1], i = g / hid, c = g - i * hid;
    const device float *zr = z + ulong(i) * 3 * hid;
    xs[g] = zr[hid + c] * tanh(zr[c]);
}

// o[i][c] *= z[i][2hid+c]. p: n, hid.
kernel void nl_mul(const device float *z [[buffer(0)]], device float *o [[buffer(1)]],
                   constant uint *p [[buffer(15)]], uint g [[thread_position_in_grid]])
{
    if (g >= p[0]) return;
    const uint hid = p[1], i = g / hid, c = g - i * hid;
    o[g] *= z[ulong(i) * 3 * hid + 2 * hid + c];
}

// g[i][c] = z[i][c] * sigmoid(z[i][d+c]). p: n = t*d, d.
kernel void glu(const device float *z [[buffer(0)]], device float *o [[buffer(1)]],
                constant uint *p [[buffer(15)]], uint g [[thread_position_in_grid]])
{
    if (g >= p[0]) return;
    const uint d = p[1], i = g / d, c = g - i * d;
    const device float *zr = z + ulong(i) * 2 * d;
    o[g] = zr[c] * sigm(zr[d + c]);
}

// Conv module depthwise part (causal + chunkwise with edge scales), then swoosh_r. p: t, d, k.
// Fuses the shared [u0..uh) reads of gin between causal and chunkwise filters and hoists all bounds.
kernel void conv_dw(const device float *gin [[buffer(0)]], const device float *cw [[buffer(1)]],
                    const device float *cb [[buffer(2)]], const device float *kw [[buffer(3)]],
                    const device float *kb [[buffer(4)]], const device float *sc [[buffer(5)]],
                    device float *yo [[buffer(6)]], constant uint *p [[buffer(15)]], uint g [[thread_position_in_grid]])
{
    const uint t = p[0], d = p[1], k = p[2];
    if (g >= t * d) return;
    const uint i = g / d, c = g - i * d;
    const uint lp = k >> 1, half_ = lp + 1;
    const uint u0 = (i < lp) ? (lp - i) : 0u;
    const uint u1 = min(k, t + lp - i);
    const uint uh = min(half_, u1);
    const device float *cwc = cw + ulong(c) * half_;
    const device float *kwc = kw + ulong(c) * k;
    const device float *gp = gin + ulong(i + u0 - lp) * d + c;
    float a = cb[c];
    float b = kb[c];
    for (uint u = u0; u < uh; u++, gp += d) {
        const float x = *gp;
        a += cwc[u] * x;
        b += kwc[u] * x;
    }
    for (uint u = uh; u < u1; u++, gp += d) {
        b += kwc[u] * (*gp);
    }
    const bool has_l = (i < k);
    const bool has_r = (t < k) || (i >= t - k);
    float s = 1.0f;
    if (has_l || has_r) {
        const device float *scc = sc + ulong(c) * k;
        if (has_l) s += scc[i];
        if (has_r) s += scc[ulong(d) * k + (i + k - t)];
    }
    yo[g] = swoosh_r(a + b * s);
}

// BiasNorm per row, then:
// - p[3] == 1: bypass with orig: x = o + (x - o) * byp
// - p[3] == 2: fused + lang_vec: x = x * s + byp
// One 32-thread simdgroup per row. p: rows, d, scale bits, mode.
kernel void biasnorm(device float *x [[buffer(0)]], const device float *bias [[buffer(1)]],
                     const device float *orig [[buffer(2)]], const device float *byp [[buffer(3)]],
                     constant uint *p [[buffer(15)]], uint row [[threadgroup_position_in_grid]], uint lane [[thread_index_in_threadgroup]])
{
    const uint d = p[1];
    const float scale = as_type<float>(p[2]);
    const uint mode = p[3];
    device float *r = x + ulong(row) * d;
    float ms = 0.0f;
    if ((d & 3u) == 0u) {
        const uint d4 = d >> 2;
        device packed_float4 *r4 = (device packed_float4 *)r;
        const device packed_float4 *b4 = (const device packed_float4 *)bias;
        float4 ms4 = float4(0.0f);
        for (uint c = lane; c < d4; c += 32) {
            const float4 v = float4(r4[c]) - float4(b4[c]);
            ms4 += v * v;
        }
        ms = simd_sum((ms4.x + ms4.y) + (ms4.z + ms4.w));
        const float s = scale * rsqrt(ms * (1.0f / float(d)));
        if (mode == 1u) {
            const device packed_float4 *o4 = (const device packed_float4 *)(orig + ulong(row) * d);
            const device packed_float4 *byp4 = (const device packed_float4 *)byp;
            for (uint c = lane; c < d4; c += 32) {
                const float4 ov = float4(o4[c]);
                r4[c] = packed_float4(fma(float4(r4[c]) * s - ov, float4(byp4[c]), ov));
            }
        } else if (mode == 2u) {
            const device packed_float4 *lv4 = (const device packed_float4 *)byp;
            for (uint c = lane; c < d4; c += 32) {
                r4[c] = packed_float4(fma(float4(r4[c]), float4(s), float4(lv4[c])));
            }
        } else {
            for (uint c = lane; c < d4; c += 32) r4[c] = packed_float4(float4(r4[c]) * s);
        }
    } else {
        for (uint c = lane; c < d; c += 32) { const float v = r[c] - bias[c]; ms += v * v; }
        ms = simd_sum(ms);
        const float s = scale * rsqrt(ms * (1.0f / float(d)));
        if (mode == 1u) {
            const device float *o = orig + ulong(row) * d;
            for (uint c = lane; c < d; c += 32) {
                const float ov = o[c];
                r[c] = ov + (r[c] * s - ov) * byp[c];
            }
        } else if (mode == 2u) {
            for (uint c = lane; c < d; c += 32) r[c] = r[c] * s + byp[c];
        } else {
            for (uint c = lane; c < d; c += 32) r[c] *= s;
        }
    }
}

// x = o + (x - o) * s[e % d]. p: n, d.
kernel void bypass(device float *x [[buffer(0)]], const device float *o [[buffer(1)]], const device float *s [[buffer(2)]],
                   constant uint *p [[buffer(15)]], uint g [[thread_position_in_grid]])
{
    if (g >= p[0]) return;
    const float ov = o[g];
    x[g] = ov + (x[g] - ov) * s[g % p[1]];
}

// dst[i*dd + o0 + c] = c < cn ? src[i*sd + a + c] : 0, for c < dn. p: rows, sd, a, dd, o0, cn, dn.
kernel void copy_cols(const device float *src [[buffer(0)]], device float *dst [[buffer(1)]],
                      constant uint *p [[buffer(15)]], uint g [[thread_position_in_grid]])
{
    const uint rows = p[0], sd = p[1], a = p[2], dd = p[3], o0 = p[4], cn = p[5], dn = p[6];
    if (g >= rows * dn) return;
    const uint i = g / dn, c = g - i * dn;
    dst[ulong(i) * dd + o0 + c] = c < cn ? src[ulong(i) * sd + a + c] : 0.0f;
}

// out[i][c] = sum_q w[q] x[min(i*ds+q, t-1)][c]. p: n = dt*d, d, ds, t.
kernel void downsample(const device float *x [[buffer(0)]], const device float *w [[buffer(1)]], device float *out [[buffer(2)]],
                       constant uint *p [[buffer(15)]], uint g [[thread_position_in_grid]])
{
    if (g >= p[0]) return;
    const uint d = p[1], ds = p[2], t = p[3], i = g / d, c = g - i * d;
    float a = 0.0f;
    for (uint q = 0; q < ds; q++) a += w[q] * x[ulong(min(i * ds + q, t - 1)) * d + c];
    out[g] = a;
}

// x[i][c] = x + (y[i/ds][c] - x) * s[c]. p: n = t*d, d, ds.
kernel void upsample_bypass(device float *x [[buffer(0)]], const device float *y [[buffer(1)]], const device float *s [[buffer(2)]],
                            constant uint *p [[buffer(15)]], uint g [[thread_position_in_grid]])
{
    if (g >= p[0]) return;
    const uint d = p[1], ds = p[2], i = g / d, c = g - i * d;
    const float o = x[g];
    x[g] = o + (y[ulong(i / ds) * d + c] - o) * s[c];
}

// x[i][c] += v[c]. p: n, d.
kernel void add_row(device float *x [[buffer(0)]], const device float *v [[buffer(1)]],
                    constant uint *p [[buffer(15)]], uint g [[thread_position_in_grid]])
{
    if (g >= p[0]) return;
    x[g] += v[g % p[1]];
}

// 3x3 convolution of a channels-last image (t x f x cin), weight [cout][cin][3][3], no time padding,
// pf frequency padding, strides (st, sf), then swoosh_r. p: to, fo, cout, cin, f, st, sf, pf.
kernel void conv3(const device float *x [[buffer(0)]], const device float *w [[buffer(1)]], const device float *b [[buffer(2)]],
                  device float *y [[buffer(3)]], constant uint *p [[buffer(15)]], uint g [[thread_position_in_grid]])
{
    const uint to = p[0], fo = p[1], cout = p[2], cin = p[3], f = p[4], st = p[5], sf = p[6], pf = p[7];
    if (g >= to * fo * cout) return;
    const uint r = g / cout, co = g - r * cout;
    const uint i = r / fo, j = r - i * fo;
    const device float *w_co = w + ulong(co) * cin * 9;
    float a = b[co];
    for (uint aa = 0; aa < 3; aa++) {
        const uint tt = i * st + aa;
        for (uint bb = 0; bb < 3; bb++) {
            const uint fp = j * sf + bb;
            if (fp < pf || fp - pf >= f) continue;
            const device float *xr = x + (ulong(tt) * f + fp - pf) * cin;
            const device float *wr = w_co + aa * 3 + bb;
            for (uint ci = 0; ci < cin; ci++) a += wr[ci * 9] * xr[ci];
        }
    }
    y[g] = swoosh_r(a);
}

// ConvNeXt depthwise 7x7 with zero padding 3 in time and frequency, over (tc x fw x ch). p: tc, fw, ch.
kernel void dw7(const device float *x [[buffer(0)]], const device float *w [[buffer(1)]], const device float *b [[buffer(2)]],
                device float *y [[buffer(3)]], constant uint *p [[buffer(15)]], uint g [[thread_position_in_grid]])
{
    const uint tc = p[0], fw = p[1], ch = p[2];
    if (g >= tc * fw * ch) return;
    const uint r = g / ch, c = g - r * ch;
    const uint i = r / fw, f = r - i * fw;
    const uint dt0 = (i < 3) ? (3 - i) : 0u;
    const uint dt1 = min(7u, tc + 3 - i);
    const uint df0 = (f < 3) ? (3 - f) : 0u;
    const uint df1 = min(7u, fw + 3 - f);
    const device float *wc = w + ulong(c) * 49;
    float a = b[c];
    for (uint dt = dt0; dt < dt1; dt++) {
        const device float *xr = x + (ulong(i + dt - 3) * fw + (f + df0 - 3)) * ch + c;
        const device float *wt = wc + dt * 7;
        for (uint df = df0; df < df1; df++, xr += ch) {
            a += wt[df] * (*xr);
        }
    }
    y[g] = a;
}

// im2col for conv3: col[(i*fo+j)][(aa*3+bb)*cin+ci] = x[(i*st+aa)*f + j*sf+bb-pf][ci], or 0 in the padding.
// The conv is then mm(Wr, col) with Wr[co][(aa*3+bb)*cin+ci] = w[co][ci][aa][bb]. p: to, fo, cin, f, st, sf, pf.
kernel void im2col3(const device float *x [[buffer(0)]], device float *col [[buffer(1)]],
                    constant uint *p [[buffer(15)]], uint g [[thread_position_in_grid]])
{
    const uint to = p[0], fo = p[1], cin = p[2], f = p[3], st = p[4], sf = p[5], pf = p[6];
    const uint kn = 9 * cin;
    if (g >= to * fo * kn) return;
    const uint r = g / kn, rem = g - r * kn;
    const uint ab = rem / cin, ci = rem - ab * cin;
    const uint i = r / fo, j = r - i * fo;
    const uint aa = ab / 3, bb = ab - aa * 3, tt = i * st + aa, fp = j * sf + bb;
    col[g] = (fp < pf || fp - pf >= f) ? 0.0f : x[(ulong(tt) * f + fp - pf) * cin + ci];
}

// ---------------------------------------------------------------------------------------------
// Batched (grid z) Y[z][m][n] = sum_k A[z][m][k] B[z](k,n), strided views, the mm kernel's 64x64 simdgroup tiles.
// With FC_POS (attention scores, M == N == t): Y += sum_c Q[z][m][c] P[z][t-1-m+n][c], c < pd.
struct BmmP { uint M, N, K, lda, ldb, ldy, a_zs, b_zs, y_zs, pd, ldq, q_zs, ldp, p_zs, Z; };

static inline float4 load_f4_checked(const device float *row, uint col, uint limit) {
    if (col + 3 < limit) {
        return float4(*(const device packed_float4 *)(row + col));
    }
    return float4(
        (col + 0 < limit) ? row[col + 0] : 0.0f,
        (col + 1 < limit) ? row[col + 1] : 0.0f,
        (col + 2 < limit) ? row[col + 2] : 0.0f,
        0.0f
    );
}

struct BmmALoader {
    uint r0, c0, r1, c1;
    bool ok0, ok1;
    const device float *row0, *row1;

    static inline BmmALoader make(const device float *A, constant BmmP &p, uint m0, uint tid) {
        BmmALoader l;
        l.r0 = tid >> 3; l.c0 = (tid & 7) << 2;
        l.r1 = (tid + 256) >> 3; l.c1 = ((tid + 256) & 7) << 2;
        l.ok0 = m0 + l.r0 < p.M;
        l.ok1 = m0 + l.r1 < p.M;
        l.row0 = l.ok0 ? (A + ulong(m0 + l.r0) * p.lda) : nullptr;
        l.row1 = l.ok1 ? (A + ulong(m0 + l.r1) * p.lda) : nullptr;
        return l;
    }

    inline void load(uint k0, uint K, threadgroup half *xs) const {
        const float4 v0 = ok0 ? load_f4_checked(row0, k0 + c0, K) : float4(0.0f);
        const float4 v1 = ok1 ? load_f4_checked(row1, k0 + c1, K) : float4(0.0f);
        *(threadgroup half4 *)(xs + r0 * KS + c0) = half4(v0);
        *(threadgroup half4 *)(xs + r1 * KS + c1) = half4(v1);
    }
};

kernel void bmm(const device float *A [[buffer(0)]], const device float *B [[buffer(1)]],
                device float *Y [[buffer(2)]], const device float *P [[buffer(3)]], const device float *Q [[buffer(4)]],
                constant BmmP &p [[buffer(15)]],
                uint3 tg [[threadgroup_position_in_grid]], uint tid [[thread_index_in_threadgroup]],
                uint sg [[simdgroup_index_in_threadgroup]])
{
    const uint OS = 72;
    alignas(16) threadgroup union {
        struct { half xs[TR * KS]; half ws[TK * OS]; } k;
        float out[TR * TO];
    } sm;
    const uint n0 = tg.x * TO, m0 = tg.y * TR, z = tg.z;
    A += ulong(z) * p.a_zs; B += ulong(z) * p.b_zs; Y += ulong(z) * p.y_zs;
    const uint sr = 16 * (sg >> 1), so = 32 * (sg & 1);
    const BmmALoader al = BmmALoader::make(A, p, m0, tid);
    // Hoist B row pointers for FC_BT=1 (n is K-invariant)
    const uint bn0 = tid >> 3, bk0 = (tid & 7) << 2;
    const uint bn1 = (tid + 256) >> 3, bk1 = ((tid + 256) & 7) << 2;
    const bool bok0 = n0 + bn0 < p.N, bok1 = n0 + bn1 < p.N;
    const device float *brow0 = (FC_BT && bok0) ? (B + ulong(n0 + bn0) * p.ldb) : nullptr;
    const device float *brow1 = (FC_BT && bok1) ? (B + ulong(n0 + bn1) * p.ldb) : nullptr;
    threadgroup half *wc0 = sm.k.ws + bn0;
    threadgroup half *wc1 = sm.k.ws + bn1;
    simdgroup_float8x8 acc[2][4];
    for (uint a = 0; a < 2; a++) for (uint c = 0; c < 4; c++) acc[a][c] = make_filled_simdgroup_matrix<float, 8, 8>(0.0f);
    for (uint k0 = 0; k0 < p.K; k0 += TK) {
        al.load(k0, p.K, sm.k.xs);
        if (FC_BT) {
            const float4 v0 = bok0 ? load_f4_checked(brow0, k0 + bk0, p.K) : float4(0.0f);
            wc0[(bk0 + 0) * OS] = half(v0.x); wc0[(bk0 + 1) * OS] = half(v0.y);
            wc0[(bk0 + 2) * OS] = half(v0.z); wc0[(bk0 + 3) * OS] = half(v0.w);
            const float4 v1 = bok1 ? load_f4_checked(brow1, k0 + bk1, p.K) : float4(0.0f);
            wc1[(bk1 + 0) * OS] = half(v1.x); wc1[(bk1 + 1) * OS] = half(v1.y);
            wc1[(bk1 + 2) * OS] = half(v1.z); wc1[(bk1 + 3) * OS] = half(v1.w);
        } else {
            for (uint q = 0; q < 2; q++) {
                const uint e = tid + 256 * q, kk = e >> 4, n = (e & 15) << 2;
                const float4 v = (k0 + kk < p.K) ? load_f4_checked(B + ulong(k0 + kk) * p.ldb, n0 + n, p.N) : float4(0.0f);
                *(threadgroup half4 *)(sm.k.ws + kk * OS + n) = half4(v);
            }
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);
        for (uint kk = 0; kk < TK; kk += 8) {
            simdgroup_half8x8 xa[2], wt[4];
            for (uint a = 0; a < 2; a++) simdgroup_load(xa[a], sm.k.xs + (sr + 8 * a) * KS + kk, KS);
            for (uint c = 0; c < 4; c++) simdgroup_load(wt[c], sm.k.ws + kk * OS + so + 8 * c, OS);
            for (uint a = 0; a < 2; a++) for (uint c = 0; c < 4; c++) simdgroup_multiply_accumulate(acc[a][c], xa[a], wt[c], acc[a][c]);
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);
    }
    for (uint a = 0; a < 2; a++) for (uint c = 0; c < 4; c++)
        simdgroup_store(acc[a][c], sm.out + (sr + 8 * a) * TO + so + 8 * c, TO);
    threadgroup_barrier(mem_flags::mem_threadgroup);
    const uint c = tid & (TO - 1), n = n0 + c;
    if (n < p.N) {
        const device float *Qz = FC_POS ? (Q + ulong(z) * p.q_zs) : nullptr;
        const device float *Pz = (FC_POS && !FC_HALF) ? (P + ulong(z) * p.p_zs) : nullptr;
        const device half *Pzh = (FC_POS && FC_HALF) ? ((const device half *)P + ulong(z) * p.p_zs) : nullptr;
        for (uint r = tid >> 6; r < TR; r += 4) {
            const uint m = m0 + r;
            if (m < p.M) {
                float v = sm.out[r * TO + c];
                if (FC_POS) {
                    const device float *pq = Qz + ulong(m) * p.ldq;
                    float4 p4 = float4(0.0f);
                    uint u = 0;
                    if (FC_HALF) {
                        const device half *pr = Pzh + ulong(p.M - 1 - m + n) * p.ldp;
                        for (; u + 4 <= p.pd; u += 4) {
                            p4 = fma(float4(*(const device packed_float4 *)(pq + u)),
                                     float4(*(const device packed_half4 *)(pr + u)), p4);
                        }
                        v += (p4.x + p4.y) + (p4.z + p4.w);
                        for (; u < p.pd; u++) v = fma(pq[u], float(pr[u]), v);
                    } else {
                        const device float *pr = Pz + ulong(p.M - 1 - m + n) * p.ldp;
                        for (; u + 4 <= p.pd; u += 4) {
                            p4 = fma(float4(*(const device packed_float4 *)(pq + u)),
                                     float4(*(const device packed_float4 *)(pr + u)), p4);
                        }
                        v += (p4.x + p4.y) + (p4.z + p4.w);
                        for (; u < p.pd; u++) v = fma(pq[u], pr[u], v);
                    }
                }
                if (FC_ACT == 6) {
                    // Fused nl_mul: P binds `z` (t x 3*hid), multiply by z[m, 2*hid + n].
                    v *= P[ulong(m) * (3 * p.N) + 2 * p.N + n];
                }
                Y[ulong(m) * p.ldy + n] = v;
            }
        }
    }
}

// bmm for narrow outputs (N <= 16, B is [K][N], no position term): 64x16 tiles, each simdgroup 8 rows x 16.
// Same per-output arithmetic order as bmm; unioned scratch cuts threadgroup memory by 4 KB.
kernel void bmm16(const device float *A [[buffer(0)]], const device float *B [[buffer(1)]],
                  device float *Y [[buffer(2)]], constant BmmP &p [[buffer(15)]],
                  uint3 tg [[threadgroup_position_in_grid]], uint tid [[thread_index_in_threadgroup]],
                  uint sg [[simdgroup_index_in_threadgroup]])
{
    alignas(16) threadgroup union {
        struct { half xs[TR * KS]; half ws[TK * 24]; } k;
        float out[TR * 16];
    } sm;
    const uint m0 = tg.y * TR, z = tg.z;
    A += ulong(z) * p.a_zs; B += ulong(z) * p.b_zs; Y += ulong(z) * p.y_zs;
    const BmmALoader al = BmmALoader::make(A, p, m0, tid);
    simdgroup_float8x8 acc[2];
    acc[0] = make_filled_simdgroup_matrix<float, 8, 8>(0.0f);
    acc[1] = make_filled_simdgroup_matrix<float, 8, 8>(0.0f);
    for (uint k0 = 0; k0 < p.K; k0 += TK) {
        al.load(k0, p.K, sm.k.xs);
        if (tid < 128) {
            const uint kk = tid >> 2, n = (tid & 3) << 2;
            const float4 v = (k0 + kk < p.K) ? load_f4_checked(B + ulong(k0 + kk) * p.ldb, n, p.N) : float4(0.0f);
            *(threadgroup half4 *)(sm.k.ws + kk * 24 + n) = half4(v);
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);
        for (uint kk = 0; kk < TK; kk += 8) {
            simdgroup_half8x8 xa, wt0, wt1;
            simdgroup_load(xa, sm.k.xs + (8 * sg) * KS + kk, KS);
            simdgroup_load(wt0, sm.k.ws + kk * 24, 24);
            simdgroup_load(wt1, sm.k.ws + kk * 24 + 8, 24);
            simdgroup_multiply_accumulate(acc[0], xa, wt0, acc[0]);
            simdgroup_multiply_accumulate(acc[1], xa, wt1, acc[1]);
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);
    }
    simdgroup_store(acc[0], sm.out + (8 * sg) * 16, 16);
    simdgroup_store(acc[1], sm.out + (8 * sg) * 16 + 8, 16);
    threadgroup_barrier(mem_flags::mem_threadgroup);
    const uint n = tid & 15;
    if (n < p.N) {
        for (uint r = tid >> 4; r < TR; r += 16) {
            const uint m = m0 + r;
            if (m < p.M) Y[ulong(m) * p.ldy + n] = sm.out[r * 16 + n];
        }
    }
}

// dw7 with 4 consecutive time steps per thread (rows i0..i0+3).
// Compile-time constant loops (0..10, 0..7) keep wk[49] & xv[7] in registers (no stack spill),
// and zero-filled xv[df] eliminates the inner bounds branches.
kernel void dw7x4(const device float *x [[buffer(0)]], const device float *w [[buffer(1)]], const device float *b [[buffer(2)]],
                  device float *y [[buffer(3)]], constant uint *p [[buffer(15)]], uint g [[thread_position_in_grid]])
{
    const uint tc = p[0], fw = p[1], ch = p[2], tb = (tc + 3) >> 2;
    if (g >= tb * fw * ch) return;
    const uint rc = g / ch, c = g - rc * ch;
    const uint ti = rc / fw, f = rc - ti * fw;
    const uint i0 = ti << 2;
    const device float *wc = w + ulong(c) * 49;
    float wk[49];
    for (uint q = 0; q < 49; q++) wk[q] = wc[q];
    const float bv = b[c];
    float a0 = bv, a1 = bv, a2 = bv, a3 = bv;
    const bool f_interior = (f >= 3) && (f + 3 < fw);
    #pragma unroll
    for (uint s = 0; s < 10; s++) {
        if (i0 + s < 3 || i0 + s - 3 >= tc) continue;
        const device float *xr = x + ulong(i0 + s - 3) * fw * ch + c;
        float xv[7];
        if (f_interior) {
            const device float *xb = xr + ulong(f - 3) * ch;
            for (uint df = 0; df < 7; df++) xv[df] = xb[ulong(df) * ch];
        } else {
            for (uint df = 0; df < 7; df++) {
                const bool ok = (f + df >= 3) && (f + df - 3 < fw);
                xv[df] = ok ? xr[ulong(f + df - 3) * ch] : 0.0f;
            }
        }
        if (s < 7) {
            for (uint df = 0; df < 7; df++) a0 += wk[s * 7 + df] * xv[df];
        }
        if (s >= 1 && s < 8) {
            for (uint df = 0; df < 7; df++) a1 += wk[(s - 1) * 7 + df] * xv[df];
        }
        if (s >= 2 && s < 9) {
            for (uint df = 0; df < 7; df++) a2 += wk[(s - 2) * 7 + df] * xv[df];
        }
        if (s >= 3) {
            for (uint df = 0; df < 7; df++) a3 += wk[(s - 3) * 7 + df] * xv[df];
        }
    }
    const ulong stride = ulong(fw) * ch;
    device float *yo = y + (ulong(i0) * fw + f) * ch + c;
    if (i0 + 0 < tc) yo[0] = a0;
    if (i0 + 1 < tc) yo[stride] = a1;
    if (i0 + 2 < tc) yo[2 * stride] = a2;
    if (i0 + 3 < tc) yo[3 * stride] = a3;
}

// ---------------------------------------------------------------------------------------------
// RNN-T modified beam search (tinyasr's Model::beam_rnnt), one threadgroup per piece, 512 threads.
// Each frame: joiner logits of every hypothesis, log-softmax, the best `beam` (hypothesis, token) pairs (ties: the
// earlier pair), equal token sequences merged by log-add, then the decoder (embedding + grouped conv + ReLU,
// decoder_proj) for the hypotheses that emitted a token. exp / tanh are tinyasr's polynomial ones.
constant uint BJD = 512;   // joiner and decoder dim
constant uint BMAX = 4;    // most hypotheses
constant uint BCTX = 8;    // most decoder context
constant uint BLG = 1088;  // most output rows of a language
constant uint NONE = 0xffffffffu;
struct BeamP { uint nv, beam, ctxn, maxnodes, scr; };

static inline float t_exp(float x) {
    const float t = clamp(x * 1.44269504f, -126.0f, 126.0f);
    const float i = floor(t);
    const float f = t - i;
    const float p = 1.0f + f * (0.6931472f + f * (0.2402265f + f * (0.05550411f + f * (0.009618129f + f * 0.001333355f))));
    return as_type<float>(as_type<uint>(i + 127.0f + 8388608.0f) - 0x4b000000u << 23) * p;
}
static inline float t_tanh(float x) { return 1.0f - 2.0f / (t_exp(2.0f * x) + 1.0f); }

// `better`: (s, i) comes before (t, j) in the candidate order.
static inline bool better(float s, uint i, float t, uint j) { return s > t || (s == t && i < j); }

// Load 16 int8 weights into 4 float4 vectors and dot with 4 float4 activations.
static inline void load_i8x16(const device char4 *w4, thread float4 wv[4]) {
    wv[0] = float4(w4[0]);
    wv[1] = float4(w4[1]);
    wv[2] = float4(w4[2]);
    wv[3] = float4(w4[3]);
}
static inline float dot_f4x4(const thread float4 a[4], const thread float4 b[4]) {
    float4 acc = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
    return (acc.x + acc.y) + (acc.z + acc.w);
}
static inline float dot_i8x16_f4x4(const device char4 *w4, const thread float4 b[4]) {
    float4 acc = float4(w4[0]) * b[0] + float4(w4[1]) * b[1] + float4(w4[2]) * b[2] + float4(w4[3]) * b[3];
    return (acc.x + acc.y) + (acc.z + acc.w);
}
static inline void load_tg_f4x4(const threadgroup float *src, thread float4 dst[4]) {
    dst[0] = *(const threadgroup float4 *)(src + 0);
    dst[1] = *(const threadgroup float4 *)(src + 4);
    dst[2] = *(const threadgroup float4 *)(src + 8);
    dst[3] = *(const threadgroup float4 *)(src + 12);
}

// Shared decoder grouped-conv + ReLU for one output channel j over context ctx[0..C).
static inline float decoder_conv_relu(uint j, uint C, const device float *emb, const device float *conv, const threadgroup uint *ctx) {
    const uint g4 = (j >> 2) << 2;
    const device float *cj = conv + ulong(j * 4) * C;
    float a = 0.0f;
    for (uint k = 0; k < C; k++) {
        const float4 ev = *(const device float4 *)(emb + ulong(ctx[k]) * BJD + g4);
        a += cj[0 * C + k] * ev.x
           + cj[1 * C + k] * ev.y
           + cj[2 * C + k] * ev.z
           + cj[3 * C + k] * ev.w;
    }
    return max(a, 0.0f);
}

// Shared int8 joiner logits matmul for beam_rnnt (threadgroup dst) & beam1_logits (device dst).
template <typename OutPtr>
static inline void beam_joiner_logits(
    uint nh, uint nv, uint r_start, uint r_stride,
    const device char *jw, const device float *jb, const device float *js, const device uint *ids,
    const threadgroup float *hrow, OutPtr dst, uint ln)
{
    float4 hr[BMAX][4];
    for (uint h = 0; h < nh; h++) load_tg_f4x4(hrow + h * BJD + ln * 16, hr[h]);
    for (uint r = r_start; r < nv; r += r_stride) {
        const uint row = ids[r];
        float4 wv[4];
        load_i8x16((const device char4 *)(jw + ulong(row) * BJD + ln * 16), wv);
        float acc[BMAX];
        for (uint h = 0; h < nh; h++) acc[h] = simd_sum(dot_f4x4(wv, hr[h]));
        if (ln == 0) {
            const float sc = js[row], bb = jb[row];
            for (uint h = 0; h < nh; h++) dst[h * nv + r] = fma(acc[h], sc, bb);
        }
    }
}

// Shared tanh(ep[tid] + dcur[h * BJD + tid]) for beam_rnnt & beam1_logits.
// Loads ep[tid] once into a register instead of re-reading per hypothesis.
static inline void beam_compute_hrow(
    uint nh, const device float *e, const device float *dcur,
    threadgroup float *hrow, uint tid)
{
    const float ev = e[tid];
    for (uint h = 0; h < nh; h++) {
        const uint q = h * BJD + tid;
        hrow[q] = t_tanh(ev + dcur[q]);
    }
}

// Shared decoder step (embedding + grouped conv + ReLU + int8 decoder_proj) for beam_rnnt & beam1_step.
static inline void beam_decoder_step(
    uint nn, uint C, bool run_decoder,
    const device float *emb, const device float *conv,
    const device char *dw, const device float *db, const device float *dws,
    const device float *dcur, device float *dnxt,
    threadgroup float *ybuf,
    threadgroup uint *nsrc, threadgroup uint *npend, threadgroup uint *nctx,
    threadgroup uint *hhead, threadgroup uint *hlen, threadgroup float *hlp,
    threadgroup ulong *hhash, threadgroup uint *hctx,
    threadgroup uint *nhead, threadgroup uint *nlen, threadgroup float *nlp,
    threadgroup ulong *nhash, threadgroup uint *st,
    uint tid, uint sg, uint ln)
{
    if (run_decoder) {
        bool any_pend = false;
        for (uint o = 0; o < nn; o++) {
            const uint e = o * BJD + tid;
            if (npend[o]) {
                any_pend = true;
                ybuf[e] = decoder_conv_relu(tid, C, emb, conv, nctx + o * BCTX);
            } else {
                dnxt[e] = dcur[nsrc[o] * BJD + tid];
            }
        }
        if (any_pend) {
            threadgroup_barrier(mem_flags::mem_threadgroup);
            float4 yv[BMAX][4];
            for (uint o = 0; o < nn; o++) {
                if (npend[o]) load_tg_f4x4(ybuf + o * BJD + ln * 16, yv[o]);
            }
            for (uint r = sg; r < BJD; r += 16) {
                float4 wv[4];
                load_i8x16((const device char4 *)(dw + ulong(r) * BJD + ln * 16), wv);
                for (uint o = 0; o < nn; o++) {
                    if (!npend[o]) continue;
                    const float a = simd_sum(dot_f4x4(wv, yv[o]));
                    if (ln == 0) dnxt[o * BJD + r] = fma(a, dws[r], db[r]);
                }
            }
        }
    }
    if (tid == 0) {
        for (uint o = 0; o < nn; o++) {
            hhead[o] = nhead[o]; hlen[o] = nlen[o]; hlp[o] = nlp[o]; hhash[o] = nhash[o];
            for (uint k = 0; k < C; k++) hctx[o * BCTX + k] = nctx[o * BCTX + k];
        }
        st[0] = nn;
    }
    threadgroup_barrier(mem_flags::mem_threadgroup | mem_flags::mem_device);
}

// Shared log-sum-exp, top-beam selection, and token-sequence merge for beam_rnnt & beam1_step.
static inline void beam_lse_topk_merge(
    uint nh, uint nv, uint beam, uint C, uint frame_i,
    const device uint *ids, device uint *nd,
    threadgroup float *lg, threadgroup float *hmax, threadgroup float *lse,
    threadgroup float *hlp, threadgroup float *nlp,
    threadgroup uint *hhead, threadgroup uint *hlen, threadgroup uint *nhead,
    threadgroup uint *nlen, threadgroup uint *nsrc, threadgroup uint *npend,
    threadgroup ulong *hhash, threadgroup ulong *nhash,
    threadgroup uint *hctx, threadgroup uint *nctx, threadgroup uint *st,
    threadgroup float *tsc, threadgroup uint *tix,
    uint tid, uint sg, uint ln)
{
    {
        const uint h = sg >> 2, part = sg & 3;
        float m = -FLT_MAX;
        if (h < nh) for (uint k2 = part * 32 + ln; k2 < nv; k2 += 128) m = max(m, lg[h * nv + k2]);
        m = simd_max(m);
        if (ln == 0) hmax[h * 4 + part] = m;
    }
    threadgroup_barrier(mem_flags::mem_threadgroup);
    if (tid < nh) lse[tid] = max(max(hmax[tid * 4], hmax[tid * 4 + 1]), max(hmax[tid * 4 + 2], hmax[tid * 4 + 3]));
    threadgroup_barrier(mem_flags::mem_threadgroup);
    {
        const uint h = sg >> 2, part = sg & 3;
        float s = 0.0f;
        if (h < nh) { const float mx = lse[h]; for (uint k2 = part * 32 + ln; k2 < nv; k2 += 128) s += t_exp(lg[h * nv + k2] - mx); }
        s = simd_sum(s);
        if (ln == 0) hmax[h * 4 + part] = s;
    }
    threadgroup_barrier(mem_flags::mem_threadgroup);
    if (tid < nh) lse[tid] = lse[tid] + precise::log((hmax[tid * 4] + hmax[tid * 4 + 1]) + (hmax[tid * 4 + 2] + hmax[tid * 4 + 3]));
    threadgroup_barrier(mem_flags::mem_threadgroup);
    {
        float bs[4] = {-FLT_MAX, -FLT_MAX, -FLT_MAX, -FLT_MAX};
        uint bi[4] = {NONE, NONE, NONE, NONE};
        for (uint h = 0; h < nh; h++) {
            const float base = hlp[h] - lse[h];
            const uint row_off = h * nv;
            for (uint k = tid; k < nv; k += 512) {
                const uint c = row_off + k;
                const float sc2 = base + lg[c];
                if (better(sc2, c, bs[3], bi[3])) {
                    uint pos = 3;
                    while (pos > 0 && better(sc2, c, bs[pos - 1], bi[pos - 1])) { bs[pos] = bs[pos - 1]; bi[pos] = bi[pos - 1]; pos--; }
                    bs[pos] = sc2; bi[pos] = c;
                }
            }
        }
        for (uint off = 16; off > 0; off >>= 1) {
            float os[4]; uint oi[4];
            for (uint q = 0; q < 4; q++) { os[q] = simd_shuffle_down(bs[q], off); oi[q] = simd_shuffle_down(bi[q], off); }
            float ms[4]; uint mi[4]; uint x = 0, y = 0;
            for (uint q = 0; q < 4; q++) {
                if (better(bs[x], bi[x], os[y], oi[y])) { ms[q] = bs[x]; mi[q] = bi[x]; x++; }
                else { ms[q] = os[y]; mi[q] = oi[y]; y++; }
            }
            for (uint q = 0; q < 4; q++) { bs[q] = ms[q]; bi[q] = mi[q]; }
        }
        if (ln == 0) for (uint q = 0; q < 4; q++) { tsc[sg * 4 + q] = bs[q]; tix[sg * 4 + q] = bi[q]; }
    }
    threadgroup_barrier(mem_flags::mem_threadgroup);
    if (tid == 0) {
        float bs[BMAX]; uint bi[BMAX]; uint n = 0;
        for (uint t = 0; t < 16; t++) {
            for (uint q = 0; q < 4; q++) {
                const float s2 = tsc[t * 4 + q]; const uint c = tix[t * 4 + q];
                if (c == NONE) break;
                if (n < beam || better(s2, c, bs[n - 1], bi[n - 1])) {
                    uint pos = n < beam ? n : beam - 1;
                    while (pos > 0 && better(s2, c, bs[pos - 1], bi[pos - 1])) { bs[pos] = bs[pos - 1]; bi[pos] = bi[pos - 1]; pos--; }
                    bs[pos] = s2; bi[pos] = c;
                    if (n < beam) n++;
                } else break;
            }
        }
        uint m = 0, nodes_used = st[2];
        for (uint q = 0; q < n; q++) {
            const uint c = bi[q], h = c / nv, k = c - h * nv, id = ids[k];
            uint head = hhead[h], len = hlen[h], pend = 0;
            ulong hs = hhash[h];
            if (id != 0) {
                const uint nn2 = nodes_used++;
                nd[nn2 * 4] = id; nd[nn2 * 4 + 1] = frame_i;
                nd[nn2 * 4 + 2] = as_type<uint>(lg[c] - lse[h]); nd[nn2 * 4 + 3] = head;
                head = nn2; len++; pend = 1;
                hs = hs * 0x100000001b3ul + ulong(id + 1);
            }
            int found = -1;
            for (uint o = 0; o < m && found < 0; o++)
                if (nlen[o] == len && nhash[o] == hs) found = int(o);
            if (found >= 0) {
                const float x = nlp[found], y = bs[q];
                const float hi = max(x, y), lo = min(x, y);
                nlp[found] = hi + precise::log(1.0f + t_exp(lo - hi));
            } else {
                nhead[m] = head; nlen[m] = len; nlp[m] = bs[q]; nsrc[m] = h; npend[m] = pend; nhash[m] = hs;
                for (uint kk = 0; kk < C; kk++)
                    nctx[m * BCTX + kk] = pend ? (kk + 1 < C ? hctx[h * BCTX + kk + 1] : id) : hctx[h * BCTX + kk];
                m++;
            }
        }
        st[1] = m; st[2] = nodes_used;
    }
    threadgroup_barrier(mem_flags::mem_threadgroup);
}

static inline void beam_init_state(
    uint C, threadgroup uint *st, threadgroup uint *nhead, threadgroup uint *nlen,
    threadgroup float *nlp, threadgroup uint *nsrc, threadgroup uint *npend,
    threadgroup ulong *nhash, threadgroup uint *nctx)
{
    st[0] = 0; st[1] = 1; st[2] = 0;
    nhead[0] = NONE; nlen[0] = 0; nlp[0] = 0.0f; nsrc[0] = 0; npend[0] = 1; nhash[0] = 0;
    for (uint k = 0; k < C; k++) nctx[k] = 0;
}

static inline void beam_write_best(
    uint nh, const threadgroup float *hlp, const threadgroup uint *hhead, const threadgroup uint *hlen,
    device uint *out_pair)
{
    uint best = 0;
    for (uint o = 1; o < nh; o++) if (hlp[o] >= hlp[best]) best = o;
    out_pair[0] = hhead[best]; out_pair[1] = hlen[best];
}

[[max_total_threads_per_threadgroup(512)]]
kernel void beam_rnnt(const device float *ep [[buffer(0)]], const device char *jw [[buffer(1)]],
                      const device float *jb [[buffer(2)]], const device uint *ids [[buffer(3)]],
                      const device float *emb [[buffer(4)]], const device float *conv [[buffer(5)]],
                      const device char *dw [[buffer(6)]], const device float *db [[buffer(7)]],
                      const device uint *pc [[buffer(8)]], device float *scr [[buffer(9)]],
                      device uint *nodes [[buffer(10)]], device uint *res [[buffer(11)]],
                      const device float *js [[buffer(12)]], const device float *dws [[buffer(13)]],
                      constant BeamP &p [[buffer(15)]],
                      uint pi [[threadgroup_position_in_grid]], uint tid [[thread_index_in_threadgroup]],
                      uint sg [[simdgroup_index_in_threadgroup]], uint ln [[thread_index_in_simdgroup]])
{
    alignas(16) threadgroup float hrow[BMAX * BJD];
    alignas(16) threadgroup float lgt[BMAX * BLG];      // logits; the decoder's ybuf before them
    threadgroup float hmax[BMAX * 4];
    threadgroup float lse[BMAX];
    threadgroup float hlp[BMAX], nlp[BMAX];
    threadgroup uint hhead[BMAX], hlen[BMAX], nhead[BMAX], nlen[BMAX], nsrc[BMAX], npend[BMAX];
    threadgroup ulong hhash[BMAX], nhash[BMAX];
    threadgroup uint hctx[BMAX * BCTX], nctx[BMAX * BCTX];
    threadgroup uint st[4]; // nh, nn, nnodes
    threadgroup float tsc[16 * 4];
    threadgroup uint tix[16 * 4];

    const uint row0 = pc[2 * pi], T = pc[2 * pi + 1];
    const uint nv = p.nv, beam = p.beam, C = p.ctxn;
    device float *dbuf = scr + ulong(pi) * p.scr;
    device uint *nd = nodes + ulong(pi) * p.maxnodes * 4;

    if (tid == 0) {
        beam_init_state(C, st, nhead, nlen, nlp, nsrc, npend, nhash, nctx);
    }
    threadgroup_barrier(mem_flags::mem_threadgroup);
    uint par = 0;
    for (uint i = 0; i <= T; i++) {
        device float *dcur = dbuf + par * BMAX * BJD;
        device float *dnxt = dbuf + (i == 0 ? 0 : (par ^ 1)) * BMAX * BJD;
        beam_decoder_step(st[1], C, i < T, emb, conv, dw, db, dws, dcur, dnxt, lgt,
                          nsrc, npend, nctx, hhead, hlen, hlp, hhash, hctx,
                          nhead, nlen, nlp, nhash, st, tid, sg, ln);
        if (i > 0) par ^= 1;
        if (i == T) break;
        dcur = dbuf + par * BMAX * BJD;
        const uint nh = st[0];
        const device float *e = ep + ulong(row0 + i) * BJD;
        beam_compute_hrow(nh, e, dcur, hrow, tid);
        threadgroup_barrier(mem_flags::mem_threadgroup);
        beam_joiner_logits(nh, nv, sg, 16, jw, jb, js, ids, hrow, lgt, ln);
        threadgroup_barrier(mem_flags::mem_threadgroup);
        beam_lse_topk_merge(nh, nv, beam, C, i, ids, nd, lgt, hmax, lse, hlp, nlp,
                            hhead, hlen, nhead, nlen, nsrc, npend, hhash, nhash,
                            hctx, nctx, st, tsc, tix, tid, sg, ln);
    }
    if (tid == 0) {
        beam_write_best(st[0], hlp, hhead, hlen, res + 2 * pi);
    }
}

// ---------------------------------------------------------------------------------------------
// The same beam search for one piece, a frame per two dispatches, so that the joiner logits use the whole GPU:
// beam1_logits (many threadgroups) writes every hypothesis's logits, beam1_step (one threadgroup) does the rest of
// the frame. The state between dispatches is in `S`. Each value is computed as in beam_rnnt, so the results are too.
struct BState {
    uint nh, nn, nnodes, par;
    uint hhead[BMAX], hlen[BMAX]; float hlp[BMAX]; ulong hhash[BMAX]; uint hctx[BMAX * BCTX];
};
struct Beam1P { uint nv, beam, ctxn, maxnodes, scr, i, T, mode; };

[[max_total_threads_per_threadgroup(512)]]
kernel void beam1_logits(const device float *ep [[buffer(0)]], const device char *jw [[buffer(1)]],
                         const device float *jb [[buffer(2)]], const device uint *ids [[buffer(3)]],
                         device float *scr [[buffer(9)]], const device float *js [[buffer(12)]],
                         const device BState *S [[buffer(14)]], constant Beam1P &p [[buffer(15)]],
                         uint tg [[threadgroup_position_in_grid]], uint ntg [[threadgroups_per_grid]],
                         uint tid [[thread_index_in_threadgroup]],
                         uint sg [[simdgroup_index_in_threadgroup]], uint ln [[thread_index_in_simdgroup]])
{
    alignas(16) threadgroup float hrow[BMAX * BJD];
    const uint nv = p.nv, i = p.i, nh = S->nh;
    const device float *dbuf = scr;
    device float *lgd = scr + 2 * BMAX * BJD;
    const device float *dcur = dbuf + S->par * BMAX * BJD;
    const device float *e = ep + ulong(i) * BJD;
    beam_compute_hrow(nh, e, dcur, hrow, tid);
    threadgroup_barrier(mem_flags::mem_threadgroup);
    const uint gs = tg * 16 + sg, gstride = ntg * 16;
    beam_joiner_logits(nh, nv, gs, gstride, jw, jb, js, ids, hrow, lgd, ln);
}

[[max_total_threads_per_threadgroup(512)]]
kernel void beam1_step(const device float *ep [[buffer(0)]], const device char *jw [[buffer(1)]],
                       const device float *jb [[buffer(2)]], const device uint *ids [[buffer(3)]],
                       const device float *emb [[buffer(4)]], const device float *conv [[buffer(5)]],
                       const device char *dw [[buffer(6)]], const device float *db [[buffer(7)]],
                       const device uint *pc [[buffer(8)]], device float *scr [[buffer(9)]],
                       device uint *nodes [[buffer(10)]], device uint *res [[buffer(11)]],
                       const device float *js [[buffer(12)]], const device float *dws [[buffer(13)]],
                       device BState *S [[buffer(14)]], constant Beam1P &p [[buffer(15)]],
                       uint tid [[thread_index_in_threadgroup]],
                       uint sg [[simdgroup_index_in_threadgroup]], uint ln [[thread_index_in_simdgroup]])
{
    alignas(16) threadgroup float lgt[BMAX * BLG];
    threadgroup float hmax[BMAX * 4];
    threadgroup float lse[BMAX];
    threadgroup float hlp[BMAX], nlp[BMAX];
    threadgroup uint hhead[BMAX], hlen[BMAX], nhead[BMAX], nlen[BMAX], nsrc[BMAX], npend[BMAX];
    threadgroup ulong hhash[BMAX], nhash[BMAX];
    threadgroup uint hctx[BMAX * BCTX], nctx[BMAX * BCTX];
    threadgroup uint st[4];
    threadgroup float tsc[16 * 4];
    threadgroup uint tix[16 * 4];

    const uint nv = p.nv, beam = p.beam, C = p.ctxn, i = p.i;
    device float *dbuf = scr;
    const device float *lgd = scr + 2 * BMAX * BJD;
    const bool first = (p.mode == 0);
    uint par = first ? 0 : S->par;
    if (tid == 0) {
        if (first) {
            beam_init_state(C, st, nhead, nlen, nlp, nsrc, npend, nhash, nctx);
        } else {
            st[0] = S->nh; st[2] = S->nnodes;
            for (uint o = 0; o < S->nh; o++) {
                hhead[o] = S->hhead[o]; hlen[o] = S->hlen[o]; hlp[o] = S->hlp[o]; hhash[o] = S->hhash[o];
                for (uint k = 0; k < C; k++) hctx[o * BCTX + k] = S->hctx[o * BCTX + k];
            }
        }
    }
    threadgroup_barrier(mem_flags::mem_threadgroup);
    if (!first) {
        const uint nh = st[0];
        const uint total = nh * nv;
        const uint total4 = total >> 2;
        const device packed_float4 *src4 = (const device packed_float4 *)lgd;
        threadgroup float4 *dst4 = (threadgroup float4 *)lgt;
        for (uint q = tid; q < total4; q += 512) dst4[q] = float4(src4[q]);
        for (uint q = (total4 << 2) + tid; q < total; q += 512) lgt[q] = lgd[q];
        threadgroup_barrier(mem_flags::mem_threadgroup);
        beam_lse_topk_merge(nh, nv, beam, C, i, ids, nodes, lgt, hmax, lse, hlp, nlp,
                            hhead, hlen, nhead, nlen, nsrc, npend, hhash, nhash,
                            hctx, nctx, st, tsc, tix, tid, sg, ln);
    }
    {
        const bool is_final = first ? (p.T == 0) : (i + 1 == p.T);
        device float *dcur = dbuf + par * BMAX * BJD;
        device float *dnxt = dbuf + (first ? 0 : (par ^ 1)) * BMAX * BJD;
        beam_decoder_step(st[1], C, !is_final, emb, conv, dw, db, dws, dcur, dnxt, lgt,
                          nsrc, npend, nctx, hhead, hlen, hlp, hhash, hctx,
                          nhead, nlen, nlp, nhash, st, tid, sg, ln);
        if (!first) par ^= 1;
    }
    if (tid == 0) {
        const uint nh = st[0];
        S->nh = nh; S->nnodes = st[2]; S->par = par;
        for (uint o = 0; o < nh; o++) {
            S->hhead[o] = hhead[o]; S->hlen[o] = hlen[o]; S->hlp[o] = hlp[o]; S->hhash[o] = hhash[o];
            for (uint k = 0; k < C; k++) S->hctx[o * BCTX + k] = hctx[o * BCTX + k];
        }
        if (first ? p.T == 0 : i + 1 == p.T) {
            beam_write_best(nh, hlp, hhead, hlen, res);
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Greedy RNN-T (tinyasr's Model::greedy), one threadgroup per piece, 512 threads: up to 3 tokens a frame, the
// first of equal best logits. The decoder and joiner as in beam_rnnt, for one hypothesis. Writes per piece, at
// out[pc[3 pi + 2]]: the count, then (id, frame) pairs.
struct GreedyP { uint nv, ctxn; };

[[max_total_threads_per_threadgroup(512)]]
kernel void greedy_rnnt(const device float *ep [[buffer(0)]], const device char *jw [[buffer(1)]],
                        const device float *jb [[buffer(2)]], const device uint *ids [[buffer(3)]],
                        const device float *emb [[buffer(4)]], const device float *conv [[buffer(5)]],
                        const device char *dw [[buffer(6)]], const device float *db [[buffer(7)]],
                        const device uint *pc [[buffer(8)]], device uint *outv [[buffer(9)]],
                        const device float *js [[buffer(10)]], const device float *dws [[buffer(11)]],
                        constant GreedyP &p [[buffer(15)]],
                        uint pi [[threadgroup_position_in_grid]], uint tid [[thread_index_in_threadgroup]],
                        uint sg [[simdgroup_index_in_threadgroup]], uint ln [[thread_index_in_simdgroup]])
{
    alignas(16) threadgroup float buf[BJD]; // shared by decoder ybuf and joiner hrow
    threadgroup float dp[BJD];
    threadgroup uint ctx[BCTX];
    threadgroup float bv[16];
    threadgroup uint bix[16];
    threadgroup uint st[2]; // best row, tokens written

    const uint row0 = pc[3 * pi], T = pc[3 * pi + 1], o0 = pc[3 * pi + 2];
    const uint nv = p.nv, C = p.ctxn;
    if (tid == 0) { for (uint k = 0; k < C; k++) ctx[k] = 0; st[1] = 0; }
    threadgroup_barrier(mem_flags::mem_threadgroup);
    uint i = 0, s = 0;
    bool pend = true;
    while (true) {
        if (pend) {
            buf[tid] = decoder_conv_relu(tid, C, emb, conv, ctx);
            threadgroup_barrier(mem_flags::mem_threadgroup);
            float4 yv[4];
            load_tg_f4x4(buf + ln * 16, yv);
            for (uint r = sg; r < BJD; r += 16) {
                const float a = simd_sum(dot_i8x16_f4x4((const device char4 *)(dw + ulong(r) * BJD + ln * 16), yv));
                if (ln == 0) dp[r] = fma(a, dws[r], db[r]);
            }
            threadgroup_barrier(mem_flags::mem_threadgroup);
            pend = false;
        }
        if (i >= T) break;
        const device float *e = ep + ulong(row0 + i) * BJD;
        buf[tid] = t_tanh(e[tid] + dp[tid]);
        threadgroup_barrier(mem_flags::mem_threadgroup);
        float4 hr[4];
        load_tg_f4x4(buf + ln * 16, hr);
        float b = -FLT_MAX; uint bi = NONE;
        for (uint r = sg; r < nv; r += 16) {
            const uint row = ids[r];
            const float a = simd_sum(dot_i8x16_f4x4((const device char4 *)(jw + ulong(row) * BJD + ln * 16), hr));
            if (ln == 0) {
                const float v = fma(a, js[row], jb[row]);
                if (better(v, r, b, bi)) { b = v; bi = r; }
            }
        }
        if (ln == 0) { bv[sg] = b; bix[sg] = bi; }
        threadgroup_barrier(mem_flags::mem_threadgroup);
        if (tid == 0) {
            float b = bv[0]; uint bi = bix[0];
            for (uint t = 1; t < 16; t++) if (better(bv[t], bix[t], b, bi)) { b = bv[t]; bi = bix[t]; }
            const uint id = ids[bi];
            st[0] = id;
            if (id != 0) {
                const uint n = st[1];
                outv[o0 + 1 + 2 * n] = id; outv[o0 + 2 + 2 * n] = i;
                st[1] = n + 1;
                for (uint k = 0; k + 1 < C; k++) ctx[k] = ctx[k + 1];
                ctx[C - 1] = id;
            }
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);
        if (st[0] != 0) {
            pend = true;
            s++;
            if (s == 3) { i++; s = 0; }
        } else {
            i++; s = 0;
        }
    }
    if (tid == 0) outv[o0] = st[1];
}

// ---------------------------------------------------------------------------------------------
// Zapformer (`arch=1`, TZF7) dedicated kernels.

// Post-embed: e[0..tc, c] = e[0..tc, c] * 0.15 + lang_vec[c]; thread (tc - 1, c) also writes padded rows tc..t_pad.
// p: tc, t_pad, d0. Dispatched over tc * d0 threads (zero read/write race on row tc - 1).
kernel void zap_embed_post_pad(device float *e [[buffer(0)]], const device float *lv [[buffer(1)]],
                               constant uint *p [[buffer(15)]], uint g [[thread_position_in_grid]])
{
    const uint tc = p[0], t_pad = p[1], d0 = p[2];
    if (g >= tc * d0) return;
    const uint i = g / d0, c = g - i * d0;
    const float val = e[g] * 0.15f + lv[c];
    e[g] = val;
    if (i + 1 == tc) {
        for (uint pi = tc; pi < t_pad; pi++) {
            e[ulong(pi) * d0 + c] = val;
        }
    }
}

// Stack init: bypass[g] = r0 * src[g]; src[g] *= input_scale.
// p: n, r0_bits, isc_bits.
kernel void zap_init_stack(device float *src [[buffer(0)]], device float *byp [[buffer(1)]],
                           constant uint *p [[buffer(15)]], uint g [[thread_position_in_grid]])
{
    if (g >= p[0]) return;
    const float r0 = as_type<float>(p[1]);
    const float isc = as_type<float>(p[2]);
    const float v = src[g];
    byp[g] = r0 * v;
    src[g] = isc * v;
}

// RMSNorm per row (one 32-thread simdgroup per row).
// mode == 0: in-place on `x`.
// mode == 1: copy `x -> orig` AND write `rmsnorm(x) -> out_normed` (fuses layer_orig save + attn.in_norm!).
// p: rows, d, scale_bits, eps2_bits, mode.
kernel void zap_rmsnorm(device float *x [[buffer(0)]], device float *orig [[buffer(1)]],
                        device float *out_normed [[buffer(2)]], constant uint *p [[buffer(15)]],
                        uint row [[threadgroup_position_in_grid]], uint lane [[thread_index_in_threadgroup]])
{
    if (row >= p[0]) return;
    const uint d = p[1];
    const float scale = as_type<float>(p[2]);
    const float eps2 = as_type<float>(p[3]);
    const uint mode = p[4];
    device float *r = x + ulong(row) * d;
    float sq = 0.0f;
    if (mode == 1u) {
        device float *o = orig + ulong(row) * d;
        for (uint c = lane; c < d; c += 32) {
            const float v = r[c];
            o[c] = v;
            sq += v * v;
        }
        sq = simd_sum(sq);
        const float mult = scale * rsqrt(sq * (1.0f / float(d)) + eps2);
        device float * yn = out_normed + ulong(row) * d;
        for (uint c = lane; c < d; c += 32) yn[c] = o[c] * mult;
    } else {
        for (uint c = lane; c < d; c += 32) {
            const float v = r[c];
            sq += v * v;
        }
        sq = simd_sum(sq);
        const float mult = scale * rsqrt(sq * (1.0f / float(d)) + eps2);
        for (uint c = lane; c < d; c += 32) r[c] *= mult;
    }
}

// ZapAttn value/gate prep + causal weighted mean (1 thread per channel c in 0..vdim).
// Reads vg (t x 3*vdim), writes v_all (t x vdim), wm (t x vdim), and g_out (t x vdim).
// p: t, vdim.
kernel void zap_vg_prep(const device float *vg [[buffer(0)]], const device float *wm_w [[buffer(1)]],
                        device float *v_all [[buffer(2)]], device float *wm [[buffer(3)]],
                        device float *g_out [[buffer(4)]], constant uint *p [[buffer(15)]],
                        uint c [[thread_position_in_grid]])
{
    const uint t = p[0], vdim = p[1];
    if (c >= vdim) return;
    const float w = wm_w[c];
    float cs = 0.0f;
    for (uint i = 0; i < t; i++) {
        const device float *row = vg + ulong(i) * 3 * vdim;
        const float v = row[c] * sigm(row[vdim + c]);
        const ulong idx = ulong(i) * vdim + c;
        v_all[idx] = v;
        cs += v;
        wm[idx] = cs * (1.0f / float(i + 1)) * w;
        g_out[idx] = sigm(row[2 * vdim + c]);
    }
}

// ZapAttn post: out_v[g] = (out_v[g] + wm[g]) * g_out[g]. p: n = t * vdim.
kernel void zap_attn_post(device float *out_v [[buffer(0)]], const device float *wm [[buffer(1)]],
                          const device float *g_out [[buffer(2)]], constant uint *p [[buffer(15)]],
                          uint g [[thread_position_in_grid]])
{
    if (g >= p[0]) return;
    out_v[g] = (out_v[g] + wm[g]) * g_out[g];
}

// ZapConv step A: causal weighted mean prefix sum per channel c in 0..dim over x_part (first half of xy: t x 2*dim).
// p: t, dim.
kernel void zap_conv_wm(const device float *xy [[buffer(0)]], const device float *wm_w [[buffer(1)]],
                        device float *wm_out [[buffer(2)]], constant uint *p [[buffer(15)]],
                        uint c [[thread_position_in_grid]])
{
    const uint t = p[0], d = p[1];
    if (c >= d) return;
    const float w = wm_w[c];
    float cs = 0.0f;
    for (uint i = 0; i < t; i++) {
        cs += xy[ulong(i) * 2 * d + c];
        wm_out[ulong(i) * d + c] = cs * (1.0f / float(i + 1)) * w;
    }
}

// ZapConv step B: 2-D causal depthwise conv1d + weighted mean + y_gate sigmoid + SiLU across all t * dim elements!
// Note: dw_w is channel-major [dim, kernel]. p: t, dim, kernel.
kernel void zap_conv_dw(const device float *xy [[buffer(0)]], const device float *dw_w [[buffer(1)]],
                        const device float *wm_in [[buffer(2)]], device float *h_out [[buffer(3)]],
                        constant uint *p [[buffer(15)]], uint g [[thread_position_in_grid]])
{
    const uint t = p[0], d = p[1], k = p[2];
    if (g >= t * d) return;
    const uint i = g / d, c = g - i * d;
    const uint left_pad = k - 1;
    const uint j0 = (i < left_pad) ? (left_pad - i) : 0u;
    const device float *wc = dw_w + ulong(c) * k;
    float acc = 0.0f;
    for (uint j = j0; j < k; j++) {
        const uint ti = i + j - left_pad;
        acc += wc[j] * xy[ulong(ti) * 2 * d + c];
    }
    const float yg = sigm(xy[ulong(i) * 2 * d + d + c]);
    h_out[g] = silu_f((acc + wm_in[g]) * yg);
}

// ZapLayer end step A (1 simdgroup of 32 threads per row):
// src[row] = orig[row] + 0.25 * (src[row] - orig[row]), writes row_ms[row] = sum_sq(src[row]) / dim.
// p: t, dim.
kernel void zap_layer_res_sq(device float *src [[buffer(0)]], const device float *orig [[buffer(1)]],
                             device float *row_ms [[buffer(2)]], constant uint *p [[buffer(15)]],
                             uint row [[threadgroup_position_in_grid]], uint lane [[thread_index_in_threadgroup]])
{
    const uint t = p[0], d = p[1];
    if (row >= t) return;
    device float *sr = src + ulong(row) * d;
    const device float *orow = orig + ulong(row) * d;
    float sq = 0.0f;
    for (uint c = lane; c < d; c += 32) {
        const float o = orow[c];
        const float v = o + 0.25f * (sr[c] - o);
        sr[c] = v;
        sq += v * v;
    }
    sq = simd_sum(sq);
    if (lane == 0) row_ms[row] = sq * (1.0f / float(d));
}

// ZapLayer end step B (parallel 256-thread simdgroup prefix scan over `t` row mean-squares -> CausalSeqNorm per-row multiplier).
// p: t, scale_bits, offset_bits, ballast_frames_bits, ballast_sum_bits.
kernel void zap_seq_norm_mults(device float *row_ms [[buffer(0)]], constant uint *p [[buffer(15)]],
                               uint tid [[thread_index_in_threadgroup]],
                               uint sg [[simdgroup_index_in_threadgroup]],
                               uint lane [[thread_index_in_simdgroup]])
{
    threadgroup float sg_sums[8];
    threadgroup float sg_prefix[8];
    const uint t = p[0];
    const float scale = as_type<float>(p[1]);
    const float offset = as_type<float>(p[2]);
    const float bf = as_type<float>(p[3]);
    float run = as_type<float>(p[4]);
    for (uint base = 0; base < t; base += 256) {
        const uint idx = base + tid;
        const float x = (idx < t) ? row_ms[idx] : 0.0f;
        const float inc = simd_prefix_inclusive_sum(x);
        if (lane == 31) sg_sums[sg] = inc;
        threadgroup_barrier(mem_flags::mem_threadgroup);
        if (sg == 0) {
            const float s = (lane < 8) ? sg_sums[lane] : 0.0f;
            const float pfx = simd_prefix_exclusive_sum(s);
            if (lane < 8) sg_prefix[lane] = pfx;
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);
        if (idx < t) {
            const float total_inc = run + sg_prefix[sg] + inc;
            const float len = bf + float(idx + 1);
            row_ms[idx] = scale * sqrt(len / max(total_inc, 1e-12f)) + offset;
        }
        run += sg_prefix[7] + sg_sums[7];
        threadgroup_barrier(mem_flags::mem_threadgroup);
    }
}

// ZapLayer end step C: apply CausalSeqNorm multiplier, clamp(-5, 5), and accumulate `bypass += rl * src`.
// p: n = t * dim, dim, rl_bits.
kernel void zap_seq_norm_apply(device float *src [[buffer(0)]], const device float *mults [[buffer(1)]],
                               device float *byp [[buffer(2)]], constant uint *p [[buffer(15)]],
                               uint g [[thread_position_in_grid]])
{
    if (g >= p[0]) return;
    const uint d = p[1];
    const float rl = as_type<float>(p[2]);
    const float v = clamp(src[g] * mults[g / d], -5.0f, 5.0f);
    src[g] = v;
    byp[g] += rl * v;
}
