// Non-macOS stand-in for metal_bridge.m: every call fails cleanly, so only the CPU path runs here.
#include "metal_bridge.h"
static const char msg[] = "Metal is only available on macOS; use the emu device";
uint64_t tb_last_error(uint8_t *buf, size_t len) {
    if (!buf || len == 0) return 0;
    size_t n = sizeof(msg) - 1;
    if (n > len) n = len;
    for (size_t i = 0; i < n; i++) buf[i] = (uint8_t)msg[i];
    return n;
}
uint64_t tb_shared_device_handle(void) { return 0; }
int32_t tb_device_open(uint64_t *a, uint64_t *b) { (void)a; (void)b; return -1; }
uint64_t tb_device_name(uint64_t d, uint8_t *b, size_t l) { (void)d; (void)b; (void)l; return 0; }
int32_t tb_buffer_new(uint64_t d, uint64_t l, uint64_t *o) { (void)d; (void)l; (void)o; return -1; }
uint8_t *tb_buffer_contents(uint64_t b, uint64_t *o) { (void)b; if (o) *o = 0; return NULL; }
int32_t tb_buffer_write(uint64_t b, uint64_t o, const uint8_t *s, size_t l) { (void)b; (void)o; (void)s; (void)l; return -1; }
int32_t tb_buffer_read(uint64_t b, uint64_t o, uint8_t *d, size_t l) { (void)b; (void)o; (void)d; (void)l; return -1; }
int32_t tb_library_new(uint64_t d, const uint8_t *s, size_t l, uint64_t *o) { (void)d; (void)s; (void)l; (void)o; return -1; }
int32_t tb_library_new_data(uint64_t d, const uint8_t *s, size_t l, uint64_t *o) { (void)d; (void)s; (void)l; (void)o; return -1; }
int32_t tb_pipeline_new(uint64_t d, uint64_t l, const uint8_t *n, size_t nl, const uint32_t *c, size_t nc, uint64_t *o) { (void)d; (void)l; (void)n; (void)nl; (void)c; (void)nc; (void)o; return -1; }
int32_t tb_cb_begin(uint64_t q, uint64_t *a, uint64_t *b) { (void)q; (void)a; (void)b; return -1; }
int32_t tb_enc_pipeline(uint64_t e, uint64_t p) { (void)e; (void)p; return -1; }
int32_t tb_enc_buffer(uint64_t e, uint32_t i, uint64_t b, uint64_t o) { (void)e; (void)i; (void)b; (void)o; return -1; }
int32_t tb_enc_u32s(uint64_t e, uint32_t i, const uint32_t *s, size_t n) { (void)e; (void)i; (void)s; (void)n; return -1; }
int32_t tb_enc_dispatch(uint64_t e, uint32_t a, uint32_t b, uint32_t c, uint32_t d, uint32_t f, uint32_t g) { (void)e; (void)a; (void)b; (void)c; (void)d; (void)f; (void)g; return -1; }
int32_t tb_cb_commit(uint64_t c, uint64_t e) { (void)c; (void)e; return -1; }
int32_t tb_cb_wait(uint64_t c, uint64_t *a, uint64_t *b) { (void)c; (void)a; (void)b; return -1; }
void tb_end_encoding(uint64_t enc) { (void)enc; }
void tb_release(uint64_t h) { (void)h; }
int32_t tb_mic_start(void) { return -1; }
int32_t tb_mic_start_turn(uint64_t t) { (void)t; return -1; }
uint64_t tb_mic_read(uint8_t *d, size_t l) { (void)d; (void)l; return 0; }
void tb_mic_wake(void) {}
void tb_mic_cancel_turn(uint64_t t) { (void)t; }
int32_t tb_mic_stop_turn(uint64_t t) { (void)t; return 0; }
int32_t tb_mic_stop(void) { return 0; }
uint64_t tb_mic_name(uint8_t *d, size_t l) { (void)d; (void)l; return 0; }
