#pragma once
#include <stddef.h>
#include <stdint.h>
// Metal bridge for tinyasr-blood. Adapted from whisper.blood src/metal_bridge.h (MIT, Hemant),
// itself from llama.blood; prefix renamed to tb_. int32_t functions return 0 on success, negative on
// failure (text via tb_last_error). Handles are retained Objective-C pointers stored in uint64_t.
uint64_t tb_last_error(uint8_t *buf, size_t len);
uint64_t tb_shared_device_handle(void);
int32_t  tb_device_open(uint64_t *out_dev, uint64_t *out_queue);
uint64_t tb_device_name(uint64_t dev, uint8_t *buf, size_t len);
int32_t  tb_buffer_new(uint64_t dev, uint64_t len, uint64_t *out_buf);
uint8_t *tb_buffer_contents(uint64_t buf, uint64_t *out_len);
int32_t  tb_buffer_write(uint64_t buf, uint64_t off, const uint8_t *src, size_t len);
int32_t  tb_buffer_read(uint64_t buf, uint64_t off, uint8_t *dst, size_t len);
int32_t  tb_library_new(uint64_t dev, const uint8_t *src, size_t src_len, uint64_t *out_lib);
int32_t  tb_library_new_data(uint64_t dev, const uint8_t *data, size_t data_len, uint64_t *out_lib);
int32_t  tb_pipeline_new(uint64_t dev, uint64_t lib, const uint8_t *name, size_t name_len,
                         const uint32_t *consts, size_t n_consts, uint64_t *out_pipe);
int32_t  tb_cb_begin(uint64_t queue, uint64_t *out_cb, uint64_t *out_enc); // serial compute encoder
int32_t  tb_enc_pipeline(uint64_t enc, uint64_t pipe);
int32_t  tb_enc_buffer(uint64_t enc, uint32_t index, uint64_t buf, uint64_t off);
int32_t  tb_enc_u32s(uint64_t enc, uint32_t index, const uint32_t *src, size_t n);
int32_t  tb_enc_dispatch(uint64_t enc, uint32_t gx, uint32_t gy, uint32_t gz, uint32_t tx, uint32_t ty, uint32_t tz);
int32_t  tb_cb_commit(uint64_t cb, uint64_t enc);
int32_t  tb_cb_wait(uint64_t cb, uint64_t *out_gpu_start_ns, uint64_t *out_gpu_end_ns);
void     tb_end_encoding(uint64_t enc);
void     tb_release(uint64_t handle);
int32_t  tb_mic_start(void);                     // default input, 16 kHz mono float32
int32_t  tb_mic_start_turn(uint64_t turn_id);    // turn-synchronized mic start (skips if turn_id already canceled)
uint64_t tb_mic_read(uint8_t *dst, size_t len);  // bytes read (0: none for 2 s; UINT64_MAX: stopped)
void     tb_mic_wake(void);
void     tb_mic_cancel_turn(uint64_t turn_id);   // cancels or stops `turn_id` without racing `tb_mic_start_turn`
int32_t  tb_mic_stop_turn(uint64_t turn_id);     // flushes partial buffer, wakes reader, disposes AudioQueue asynchronously
int32_t  tb_mic_stop(void);
uint64_t tb_mic_name(uint8_t *dst, size_t len);  // the input device, its rate and channels, after tb_mic_start
