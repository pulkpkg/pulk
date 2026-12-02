// Metal bridge for tinyasr-blood. Adapted from whisper.blood src/metal_bridge.m (MIT, Hemant), itself
// copied from llama.blood. Changes: tb_ prefix, shader source passed in at runtime, serial encoder,
// no residency sets, safe math.
#import <Foundation/Foundation.h>
#import <Metal/Metal.h>
#include <string.h>
#include "metal_bridge.h"

static _Thread_local char tb_err[4096];
static int32_t tb_fail(const char *msg) { strlcpy(tb_err, msg ? msg : "unknown error", sizeof tb_err); return -1; }
static int32_t tb_fail_ns(NSError *e, const char *fb) { return tb_fail(e ? e.localizedDescription.UTF8String : fb); }
static uint64_t tb_keep(id o) { return (uint64_t)(uintptr_t)(__bridge_retained void *)o; }
#define TB_OBJ(T, h) ((__bridge T)(void *)(uintptr_t)(h))

static uint64_t tb_copy_str(const char *s, uint8_t *dst, size_t len) {
    if (!s || !dst || len == 0) return 0;
    size_t n = strlen(s);
    if (n > len) n = len;
    memcpy(dst, s, n);
    return n;
}

uint64_t tb_last_error(uint8_t *buf, size_t len) {
    return tb_copy_str(tb_err, buf, len);
}
static id<MTLDevice> tb_shared_mtl_device(void) {
    static id<MTLDevice> s_dev = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        s_dev = MTLCreateSystemDefaultDevice();
    });
    return s_dev;
}
uint64_t tb_shared_device_handle(void) {
    id<MTLDevice> d = tb_shared_mtl_device();
    return d ? (uint64_t)(uintptr_t)(__bridge void *)d : 0;
}
int32_t tb_device_open(uint64_t *out_dev, uint64_t *out_queue) {
    @autoreleasepool {
        id<MTLDevice> d = tb_shared_mtl_device();
        if (!d) return tb_fail("no Metal device");
        id<MTLCommandQueue> q = [d newCommandQueue];
        if (!q) return tb_fail("no command queue");
        *out_dev = tb_keep(d); *out_queue = tb_keep(q);
        return 0;
    }
}
uint64_t tb_device_name(uint64_t dev, uint8_t *buf, size_t len) {
    @autoreleasepool {
        if (!dev) return 0;
        return tb_copy_str(TB_OBJ(id<MTLDevice>, dev).name.UTF8String, buf, len);
    }
}
int32_t tb_buffer_new(uint64_t dev, uint64_t len, uint64_t *out_buf) {
    @autoreleasepool {
        id<MTLBuffer> b = [TB_OBJ(id<MTLDevice>, dev) newBufferWithLength:(len ? len : 16) options:MTLResourceStorageModeShared];
        if (!b) return tb_fail("newBufferWithLength failed");
        *out_buf = tb_keep(b);
        return 0;
    }
}
uint8_t *tb_buffer_contents(uint64_t buf, uint64_t *out_len) {
    if (!buf) {
        if (out_len) *out_len = 0;
        return NULL;
    }
    id<MTLBuffer> b = TB_OBJ(id<MTLBuffer>, buf);
    if (out_len) *out_len = (uint64_t)b.length;
    return (uint8_t *)b.contents;
}
int32_t tb_buffer_write(uint64_t buf, uint64_t off, const uint8_t *src, size_t len) {
    id<MTLBuffer> b = TB_OBJ(id<MTLBuffer>, buf);
    if (off > b.length || len > b.length - off) return tb_fail("buffer write out of range");
    memcpy((uint8_t *)b.contents + off, src, len);
    return 0;
}
int32_t tb_buffer_read(uint64_t buf, uint64_t off, uint8_t *dst, size_t len) {
    id<MTLBuffer> b = TB_OBJ(id<MTLBuffer>, buf);
    if (off > b.length || len > b.length - off) return tb_fail("buffer read out of range");
    memcpy(dst, (const uint8_t *)b.contents + off, len);
    return 0;
}
static uint64_t s_shader_hash = 0;

static uint64_t tb_fnv1a_64(const uint8_t *data, size_t len) {
    uint64_t h = 0xcbf29ce484222325ULL;
    for (size_t i = 0; i < len; i++) {
        h ^= (uint64_t)data[i];
        h *= 0x100000001b3ULL;
    }
    return h;
}

int32_t tb_library_new(uint64_t dev, const uint8_t *src, size_t src_len, uint64_t *out_lib) {
    @autoreleasepool {
        s_shader_hash = tb_fnv1a_64(src, src_len);
        NSError *e = nil;
        NSString *s = [[NSString alloc] initWithBytes:src length:src_len encoding:NSUTF8StringEncoding];
        if (!s) return tb_fail("shader source is not UTF-8");
        MTLCompileOptions *o = [MTLCompileOptions new];
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
        o.fastMathEnabled = YES;
#pragma clang diagnostic pop
        id<MTLLibrary> l = [TB_OBJ(id<MTLDevice>, dev) newLibraryWithSource:s options:o error:&e];
        if (!l) return tb_fail_ns(e, "shader compile failed");
        *out_lib = tb_keep(l);
        return 0;
    }
}
int32_t tb_library_new_data(uint64_t dev, const uint8_t *data, size_t data_len, uint64_t *out_lib) {
    @autoreleasepool {
        if (!data || data_len == 0) return tb_fail("empty metallib data");
        s_shader_hash = tb_fnv1a_64(data, data_len);
        NSError *e = nil;
        dispatch_data_t dd = dispatch_data_create(data, data_len, NULL, DISPATCH_DATA_DESTRUCTOR_DEFAULT);
        id<MTLLibrary> l = [TB_OBJ(id<MTLDevice>, dev) newLibraryWithData:dd error:&e];
        if (!l) return tb_fail_ns(e, "metallib load failed");
        *out_lib = tb_keep(l);
        return 0;
    }
}
static id<MTLBinaryArchive> tb_binary_archive(id<MTLDevice> dev, NSURL **out_url) {
    static id<MTLBinaryArchive> s_archive = nil;
    static NSURL *s_url = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        if (@available(macOS 11.0, *)) {
            NSString *cacheDir = [NSHomeDirectory() stringByAppendingPathComponent:@".pulk/cache"];
            [[NSFileManager defaultManager] createDirectoryAtPath:cacheDir
                                      withIntermediateDirectories:YES
                                                       attributes:nil
                                                            error:nil];
            NSString *devName = [[dev.name stringByReplacingOccurrencesOfString:@" " withString:@"_"]
                stringByReplacingOccurrencesOfString:@"/" withString:@"_"];
            NSString *path = [cacheDir stringByAppendingPathComponent:
                [NSString stringWithFormat:@"metal_pso_%@_%016llx.bin", devName ?: @"default", (unsigned long long)s_shader_hash]];
            s_url = [NSURL fileURLWithPath:path];
            MTLBinaryArchiveDescriptor *ad = [MTLBinaryArchiveDescriptor new];
            if ([[NSFileManager defaultManager] fileExistsAtPath:path]) {
                ad.url = s_url;
            }
            NSError *ae = nil;
            s_archive = [dev newBinaryArchiveWithDescriptor:ad error:&ae];
            if (!s_archive && ad.url) {
                ad.url = nil;
                s_archive = [dev newBinaryArchiveWithDescriptor:ad error:&ae];
            }
        }
    });
    if (out_url) *out_url = s_url;
    return s_archive;
}

int32_t tb_pipeline_new(uint64_t dev, uint64_t lib, const uint8_t *name, size_t name_len,
                        const uint32_t *consts, size_t n_consts, uint64_t *out_pipe) {
    @autoreleasepool {
        NSError *e = nil;
        NSString *s = [[NSString alloc] initWithBytes:name length:name_len encoding:NSUTF8StringEncoding];
        MTLFunctionConstantValues *v = [MTLFunctionConstantValues new];
        uint32_t zero = 0;
        for (size_t i = 0; i < n_consts; i++) [v setConstantValue:&consts[i] type:MTLDataTypeUInt atIndex:i];
        for (size_t i = n_consts; i < 6; i++) [v setConstantValue:&zero type:MTLDataTypeUInt atIndex:i];
        id<MTLFunction> f = [TB_OBJ(id<MTLLibrary>, lib) newFunctionWithName:s constantValues:v error:&e];
        if (!f) return tb_fail_ns(e, "kernel not found");
        id<MTLDevice> d = TB_OBJ(id<MTLDevice>, dev);
        NSURL *archURL = nil;
        id<MTLBinaryArchive> arch = tb_binary_archive(d, &archURL);
        id<MTLComputePipelineState> p = nil;
        if (arch) {
            MTLComputePipelineDescriptor *desc = [MTLComputePipelineDescriptor new];
            desc.computeFunction = f;
            desc.binaryArchives = @[arch];
            p = [d newComputePipelineStateWithDescriptor:desc options:MTLPipelineOptionFailOnBinaryArchiveMiss reflection:nil error:&e];
            if (!p) {
                e = nil;
                p = [d newComputePipelineStateWithDescriptor:desc options:MTLPipelineOptionNone reflection:nil error:&e];
                if (p && archURL) {
                    NSError *ae = nil;
                    if ([arch addComputePipelineFunctionsWithDescriptor:desc error:&ae]) {
                        [arch serializeToURL:archURL error:&ae];
                    }
                }
            }
        }
        if (!p) {
            p = [d newComputePipelineStateWithFunction:f error:&e];
        }
        if (!p) return tb_fail_ns(e, "pipeline failed");
        *out_pipe = tb_keep(p);
        return 0;
    }
}
int32_t tb_cb_begin(uint64_t queue, uint64_t *out_cb, uint64_t *out_enc) {
    @autoreleasepool {
        id<MTLCommandBuffer> cb = [TB_OBJ(id<MTLCommandQueue>, queue) commandBuffer];
        id<MTLComputeCommandEncoder> e = [cb computeCommandEncoderWithDispatchType:MTLDispatchTypeSerial];
        if (!e) return tb_fail("no compute encoder");
        *out_cb = tb_keep(cb); *out_enc = tb_keep(e);
        return 0;
    }
}
int32_t tb_enc_pipeline(uint64_t enc, uint64_t pipe) {
    [TB_OBJ(id<MTLComputeCommandEncoder>, enc) setComputePipelineState:TB_OBJ(id<MTLComputePipelineState>, pipe)];
    return 0;
}
int32_t tb_enc_buffer(uint64_t enc, uint32_t index, uint64_t buf, uint64_t off) {
    id<MTLBuffer> b = TB_OBJ(id<MTLBuffer>, buf);
    if (!b || off >= b.length || index > 30) return tb_fail("bad buffer binding");
    [TB_OBJ(id<MTLComputeCommandEncoder>, enc) setBuffer:b offset:off atIndex:index];
    return 0;
}
int32_t tb_enc_u32s(uint64_t enc, uint32_t index, const uint32_t *src, size_t n) {
    if (n == 0 || n > 1024 || index > 30) return tb_fail("bad params binding");
    [TB_OBJ(id<MTLComputeCommandEncoder>, enc) setBytes:src length:n * 4 atIndex:index];
    return 0;
}
int32_t tb_enc_dispatch(uint64_t enc, uint32_t gx, uint32_t gy, uint32_t gz, uint32_t tx, uint32_t ty, uint32_t tz) {
    [TB_OBJ(id<MTLComputeCommandEncoder>, enc) dispatchThreadgroups:MTLSizeMake(gx, gy, gz)
                                              threadsPerThreadgroup:MTLSizeMake(tx, ty, tz)];
    return 0;
}
int32_t tb_cb_commit(uint64_t cb, uint64_t enc) {
    @autoreleasepool {
        id<MTLComputeCommandEncoder> e = TB_OBJ(id<MTLComputeCommandEncoder>, enc);
        [e endEncoding];
        [TB_OBJ(id<MTLCommandBuffer>, cb) commit];
        return 0;
    }
}
int32_t tb_cb_wait(uint64_t cb, uint64_t *t0, uint64_t *t1) {
    @autoreleasepool {
        id<MTLCommandBuffer> c = TB_OBJ(id<MTLCommandBuffer>, cb);
        [c waitUntilCompleted];
        *t0 = (uint64_t)(c.GPUStartTime * 1e9); *t1 = (uint64_t)(c.GPUEndTime * 1e9);
        if (c.status != MTLCommandBufferStatusCompleted) return tb_fail_ns(c.error, "command buffer failed");
        return 0;
    }
}
void tb_end_encoding(uint64_t enc) {
    if (enc) {
        [TB_OBJ(id<MTLComputeCommandEncoder>, enc) endEncoding];
    }
}
void tb_release(uint64_t h) { if (h) { id o = (__bridge_transfer id)(void *)(uintptr_t)h; (void)o; } }

// ---- microphone: default input via AudioQueue (16 kHz mono float32) with AVAudioEngine fallback.
// Lifecycle is guarded by `tb_mic_life_mutex` (strictly outer to `tb_mic_mutex`, never acquired in the
// AudioQueue callback). Stop flushes partial `< 20 ms` audio BEFORE setting `tb_mic_stopped = 1`, wakes
// `tb_mic_read` immediately, and disposes `AudioQueue` asynchronously off the release critical path.
#import <AVFoundation/AVFoundation.h>
#import <AudioToolbox/AudioToolbox.h>
#include <pthread.h>
#include <stdatomic.h>
#include <sys/ioctl.h>
#include <sys/time.h>

#define TB_RING_CAP 65536u
#define TB_RING_MASK (TB_RING_CAP - 1u)
#define TB_AQ_BUF_COUNT 4
#define TB_AQ_BUF_FRAMES 320u // 20 ms at 16 kHz

static pthread_mutex_t tb_mic_life_mutex = PTHREAD_MUTEX_INITIALIZER;
static AudioQueueRef tb_mic_aq = NULL;
static BOOL tb_mic_auth_ok = NO;
static AVAudioEngine *tb_mic_engine;
static uint64_t tb_mic_active_turn = 0;
#define TB_CANCELED_RING_CAP 64u
static uint64_t tb_mic_canceled_ring[TB_CANCELED_RING_CAP];
static size_t tb_mic_canceled_pos = 0;
static _Atomic int tb_mic_flushing = 0;

static BOOL tb_mic_is_turn_canceled_locked(uint64_t turn_id) {
    if (turn_id == 0) return NO;
    for (size_t i = 0; i < TB_CANCELED_RING_CAP; i++) {
        if (tb_mic_canceled_ring[i] == turn_id) return YES;
    }
    return NO;
}

static void tb_mic_mark_turn_canceled_locked(uint64_t turn_id) {
    if (turn_id == 0 || tb_mic_is_turn_canceled_locked(turn_id)) return;
    tb_mic_canceled_ring[tb_mic_canceled_pos & (TB_CANCELED_RING_CAP - 1u)] = turn_id;
    tb_mic_canceled_pos++;
}

static float tb_ring[TB_RING_CAP];
static size_t tb_ring_head = 0;
static size_t tb_ring_tail = 0;
static pthread_mutex_t tb_mic_mutex = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t tb_mic_cond = PTHREAD_COND_INITIALIZER;
static int tb_mic_stopped = 0;

static NSString *tb_mic_desc = nil;

static dispatch_queue_t tb_mic_dispose_queue(void) {
    static dispatch_queue_t s_q = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        s_q = dispatch_queue_create("pulk.mic.dispose", DISPATCH_QUEUE_SERIAL);
    });
    return s_q;
}

static BOOL tb_mic_ring_push(const float *samples, size_t count) {
    pthread_mutex_lock(&tb_mic_mutex);
    BOOL stopped = (tb_mic_stopped != 0);
    if (!stopped && count > 0) {
        size_t avail = TB_RING_CAP - (tb_ring_head - tb_ring_tail);
        size_t to_write = (count < avail) ? count : avail;
        size_t wpos = tb_ring_head & TB_RING_MASK;
        size_t first = TB_RING_CAP - wpos;
        if (first > to_write) first = to_write;
        memcpy(&tb_ring[wpos], samples, first * sizeof(float));
        if (to_write > first) {
            memcpy(&tb_ring[0], samples + first, (to_write - first) * sizeof(float));
        }
        tb_ring_head += to_write;
        pthread_cond_signal(&tb_mic_cond);
    }
    pthread_mutex_unlock(&tb_mic_mutex);
    return !stopped;
}

static void tb_mic_aq_callback(
    void *inUserData,
    AudioQueueRef inAQ,
    AudioQueueBufferRef inBuffer,
    const AudioTimeStamp *inStartTime,
    UInt32 inNumberPacketDescriptions,
    const AudioStreamPacketDescription *inPacketDescs
) {
    (void)inUserData; (void)inStartTime; (void)inNumberPacketDescriptions; (void)inPacketDescs;
    size_t count = inBuffer->mAudioDataByteSize / sizeof(float);
    BOOL keep_running = tb_mic_ring_push((const float *)inBuffer->mAudioData, count);
    if (keep_running && atomic_load_explicit(&tb_mic_flushing, memory_order_acquire) == 0) {
        AudioQueueEnqueueBuffer(inAQ, inBuffer, 0, NULL);
    }
}

// Must be called with `tb_mic_life_mutex` held. Stops capture synchronously (flushing partial buffer into ring),
// marks `tb_mic_stopped = 1` + wakes readers, and optionally disposes asynchronously on `tb_mic_dispose_queue`.
static void tb_mic_stop_locked(BOOL remove_tap, BOOL async_dispose) {
    AudioQueueRef q = tb_mic_aq;
    tb_mic_aq = NULL;
    AVAudioEngine *eng = tb_mic_engine;
    tb_mic_engine = nil;
    tb_mic_desc = nil;
    tb_mic_active_turn = 0;

    if (!q && !eng) {
        return;
    }

    atomic_store_explicit(&tb_mic_flushing, 1, memory_order_release);
    if (q) {
        // Flush any partial `< 20 ms` buffer into `tb_mic_aq_callback` BEFORE setting `tb_mic_stopped = 1`.
        AudioQueueStop(q, true);
    }
    if (eng) {
        if (remove_tap) {
            [eng.inputNode removeTapOnBus:0];
        }
        [eng stop];
    }

    pthread_mutex_lock(&tb_mic_mutex);
    tb_mic_stopped = 1;
    pthread_cond_broadcast(&tb_mic_cond);
    pthread_mutex_unlock(&tb_mic_mutex);

    if (q || eng) {
        if (async_dispose) {
            dispatch_async(tb_mic_dispose_queue(), ^{
                @autoreleasepool {
                    if (q) {
                        AudioQueueDispose(q, true);
                    }
                    if (eng) {
                        [eng reset];
                    }
                }
            });
        } else {
            if (q) {
                AudioQueueDispose(q, true);
            }
            if (eng) {
                [eng reset];
            }
        }
    }
}

int32_t tb_mic_start_turn(uint64_t turn_id) {
    @autoreleasepool {
        if (turn_id != 0) {
            pthread_mutex_lock(&tb_mic_life_mutex);
            if (tb_mic_is_turn_canceled_locked(turn_id)) {
                pthread_mutex_unlock(&tb_mic_life_mutex);
                return 1;
            }
            pthread_mutex_unlock(&tb_mic_life_mutex);
        }

        if (!tb_mic_auth_ok) {
            AVAuthorizationStatus st = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio];
            if (st == AVAuthorizationStatusNotDetermined) {
                dispatch_semaphore_t sem = dispatch_semaphore_create(0);
                __block BOOL ok = NO;
                [AVCaptureDevice requestAccessForMediaType:AVMediaTypeAudio completionHandler:^(BOOL g) { ok = g; dispatch_semaphore_signal(sem); }];
                dispatch_semaphore_wait(sem, DISPATCH_TIME_FOREVER);
                if (!ok) return tb_fail("microphone access was not allowed");
            } else if (st != AVAuthorizationStatusAuthorized) {
                return tb_fail("microphone access is off for this terminal: allow it in System Settings > Privacy & Security > Microphone");
            }
            tb_mic_auth_ok = YES;
        }

        // Wait for any previous turn's async AudioQueueDispose before opening a new AudioQueue.
        dispatch_sync(tb_mic_dispose_queue(), ^{});

        pthread_mutex_lock(&tb_mic_life_mutex);
        if (turn_id != 0 && tb_mic_is_turn_canceled_locked(turn_id)) {
            // Quick-tap race: hotkey was already released before `tb_mic_start_turn` ran.
            // Return 1 without touching `tb_ring` (which an earlier turn may still be draining) or opening hardware.
            pthread_mutex_unlock(&tb_mic_life_mutex);
            return 1;
        }
        tb_mic_stop_locked(YES, NO);

        tb_mic_active_turn = turn_id;
        atomic_store_explicit(&tb_mic_flushing, 0, memory_order_release);
        pthread_mutex_lock(&tb_mic_mutex);
        tb_ring_head = 0;
        tb_ring_tail = 0;
        tb_mic_stopped = 0;
        pthread_mutex_unlock(&tb_mic_mutex);

        AudioStreamBasicDescription fmt = {0};
        fmt.mSampleRate = 16000.0;
        fmt.mFormatID = kAudioFormatLinearPCM;
        fmt.mFormatFlags = kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked;
        fmt.mBytesPerPacket = sizeof(float);
        fmt.mFramesPerPacket = 1;
        fmt.mBytesPerFrame = sizeof(float);
        fmt.mChannelsPerFrame = 1;
        fmt.mBitsPerChannel = 32;

        AudioQueueRef aq = NULL;
        OSStatus aqStatus = AudioQueueNewInput(&fmt, tb_mic_aq_callback, NULL, NULL, NULL, 0, &aq);
        if (aqStatus == noErr && aq != NULL) {
            UInt32 bufBytes = TB_AQ_BUF_FRAMES * (UInt32)sizeof(float);
            BOOL enqueuedAll = YES;
            for (int i = 0; i < TB_AQ_BUF_COUNT; i++) {
                AudioQueueBufferRef buf = NULL;
                if (AudioQueueAllocateBuffer(aq, bufBytes, &buf) != noErr ||
                    AudioQueueEnqueueBuffer(aq, buf, 0, NULL) != noErr) {
                    enqueuedAll = NO;
                    break;
                }
            }
            if (enqueuedAll && AudioQueueStart(aq, NULL) == noErr) {
                tb_mic_aq = aq;
                pthread_mutex_unlock(&tb_mic_life_mutex);
                return 0;
            }
            AudioQueueDispose(aq, true);
        }

        AVAudioEngine *engine = [[AVAudioEngine alloc] init];
        AVAudioInputNode *in = engine.inputNode;
        AVAudioFormat *src = [in outputFormatForBus:0];
        if (src.sampleRate <= 0 || src.channelCount == 0) {
            pthread_mutex_unlock(&tb_mic_life_mutex);
            return tb_fail("no microphone input");
        }
        AVAudioFormat *dst = [[AVAudioFormat alloc] initWithCommonFormat:AVAudioPCMFormatFloat32 sampleRate:16000 channels:1 interleaved:NO];
        AVAudioConverter *conv = [[AVAudioConverter alloc] initFromFormat:src toFormat:dst];
        if (!conv) {
            pthread_mutex_unlock(&tb_mic_life_mutex);
            return tb_fail("cannot convert the microphone's audio to 16 kHz");
        }
        conv.downmix = YES;
        __block AVAudioPCMBuffer *out_buf = [[AVAudioPCMBuffer alloc] initWithPCMFormat:dst frameCapacity:2048];
        #pragma clang diagnostic push
        #pragma clang diagnostic ignored "-Wdeprecated-declarations"
        const BOOL mic_debug = (getenv("TA_MIC_DEBUG") != NULL);
        const double rate_ratio = 16000.0 / src.sampleRate;
        [in installTapOnBus:0 bufferSize:1024 format:src block:^(AVAudioPCMBuffer *b, AVAudioTime *when) {
            (void)when;
            @autoreleasepool {
                if (mic_debug) {
                    static double last = 0;
                    if (b.format.sampleRate != last) { fprintf(stderr, "[mic] tap buffer %.0f Hz %u ch, %u frames (converter from %.0f Hz)\n", b.format.sampleRate, b.format.channelCount, b.frameLength, src.sampleRate); last = b.format.sampleRate; }
                }
                AVAudioFrameCount cap = (AVAudioFrameCount)(b.frameLength * rate_ratio) + 64;
                if (!out_buf || out_buf.frameCapacity < cap) {
                    out_buf = [[AVAudioPCMBuffer alloc] initWithPCMFormat:dst frameCapacity:cap];
                }
                out_buf.frameLength = 0;
                __block BOOL given = NO;
                NSError *err = nil;
                [conv convertToBuffer:out_buf error:&err withInputFromBlock:^AVAudioBuffer *(AVAudioPacketCount n, AVAudioConverterInputStatus *s) {
                    (void)n;
                    if (given) { *s = AVAudioConverterInputStatus_NoDataNow; return nil; }
                    given = YES; *s = AVAudioConverterInputStatus_HaveData; return b;
                }];
                AVAudioFrameCount count = out_buf.frameLength;
                if (count > 0) {
                    (void)tb_mic_ring_push(out_buf.floatChannelData[0], (size_t)count);
                }
            }
        }];
        #pragma clang diagnostic pop
        NSError *err = nil;
        [engine prepare];
        if (![engine startAndReturnError:&err]) {
            [in removeTapOnBus:0];
            [engine stop];
            [engine reset];
            pthread_mutex_unlock(&tb_mic_life_mutex);
            return tb_fail_ns(err, "cannot start the microphone");
        }
        tb_mic_engine = engine;
        pthread_mutex_unlock(&tb_mic_life_mutex);
        return 0;
    }
}

int32_t tb_mic_start(void) {
    return tb_mic_start_turn(0);
}

uint64_t tb_mic_name(uint8_t *dst, size_t len) {
    uint64_t n = 0;
    pthread_mutex_lock(&tb_mic_life_mutex);
    if (!tb_mic_desc && tb_mic_aq) {
        @autoreleasepool {
            AVCaptureDevice *dev = [AVCaptureDevice defaultDeviceWithMediaType:AVMediaTypeAudio];
            tb_mic_desc = [NSString stringWithFormat:@"%@, 16 kHz, 1 channel (AudioQueue)", dev ? dev.localizedName : @"default input"];
        }
    } else if (!tb_mic_desc && tb_mic_engine) {
        @autoreleasepool {
            AVAudioFormat *src = [tb_mic_engine.inputNode outputFormatForBus:0];
            AVCaptureDevice *dev = [AVCaptureDevice defaultDeviceWithMediaType:AVMediaTypeAudio];
            tb_mic_desc = [NSString stringWithFormat:@"%@, %.0f kHz, %u channel%s", dev ? dev.localizedName : @"default input",
                           src.sampleRate / 1000.0, (unsigned)src.channelCount, src.channelCount == 1 ? "" : "s"];
        }
    }
    n = tb_copy_str(tb_mic_desc ? tb_mic_desc.UTF8String : "", dst, len);
    pthread_mutex_unlock(&tb_mic_life_mutex);
    return n;
}

uint64_t tb_mic_read(uint8_t *dst, size_t len) {
    size_t max_samples = len / sizeof(float);
    if (max_samples == 0) return 0;

    pthread_mutex_lock(&tb_mic_mutex);
    if (tb_ring_head == tb_ring_tail && !tb_mic_stopped) {
        struct timeval tv;
        gettimeofday(&tv, NULL);
        struct timespec ts;
        ts.tv_sec = tv.tv_sec + 2;
        ts.tv_nsec = tv.tv_usec * 1000;
        pthread_cond_timedwait(&tb_mic_cond, &tb_mic_mutex, &ts);
    }
    if (tb_mic_stopped && tb_ring_head == tb_ring_tail) {
        pthread_mutex_unlock(&tb_mic_mutex);
        return UINT64_MAX;
    }
    size_t have = tb_ring_head - tb_ring_tail;
    size_t n = (have < max_samples) ? have : max_samples;
    float *out = (float *)dst;
    size_t rpos = tb_ring_tail & TB_RING_MASK;
    size_t first = TB_RING_CAP - rpos;
    if (first > n) first = n;
    memcpy(out, &tb_ring[rpos], first * sizeof(float));
    if (n > first) {
        memcpy(out + first, &tb_ring[0], (n - first) * sizeof(float));
    }
    tb_ring_tail += n;
    pthread_mutex_unlock(&tb_mic_mutex);
    return n * sizeof(float);
}

void tb_mic_wake(void) {
    pthread_mutex_lock(&tb_mic_mutex);
    tb_mic_stopped = 1;
    pthread_cond_broadcast(&tb_mic_cond);
    pthread_mutex_unlock(&tb_mic_mutex);
}

void tb_mic_cancel_turn(uint64_t turn_id) {
    pthread_mutex_lock(&tb_mic_life_mutex);
    tb_mic_mark_turn_canceled_locked(turn_id);
    if (turn_id == 0 || (tb_mic_active_turn != 0 && tb_mic_active_turn == turn_id)) {
        tb_mic_stop_locked(YES, YES);
    }
    pthread_mutex_unlock(&tb_mic_life_mutex);
}

int32_t tb_mic_stop_turn(uint64_t turn_id) {
    @autoreleasepool {
        pthread_mutex_lock(&tb_mic_life_mutex);
        tb_mic_mark_turn_canceled_locked(turn_id);
        if (turn_id == 0 || (tb_mic_active_turn != 0 && tb_mic_active_turn == turn_id)) {
            tb_mic_stop_locked(YES, YES);
        }
        pthread_mutex_unlock(&tb_mic_life_mutex);
        return 0;
    }
}

int32_t tb_mic_stop(void) {
    return tb_mic_stop_turn(0);
}
