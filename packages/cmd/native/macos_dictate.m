#include "macos_dictate.h"

#import <AppKit/AppKit.h>
#import <stdatomic.h>
#import <ApplicationServices/ApplicationServices.h>
#import <CoreFoundation/CoreFoundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#import <IOKit/ps/IOPowerSources.h>
#import <IOKit/ps/IOPSKeys.h>
#import <IOKit/pwr_mgt/IOPMLib.h>
#import <IOKit/IOKitLib.h>
#import <Metal/Metal.h>
#import <QuartzCore/CAMetalLayer.h>
#import <QuartzCore/CATransaction.h>
#import <os/lock.h>
#import <simd/simd.h>
#include <signal.h>
#include <sys/sysctl.h>
#include <unistd.h>

#define PULK_CMD_KEYCODE_OFF 0xFFFF
#define PULK_HOTSPOT_PAD 44.0
#define PULK_DOCK_LONG 48.0
#define PULK_DOCK_SHORT 6.0
#define PULK_SLIM_LONG 72.0
#define PULK_SLIM_SHORT 26.0
#define PULK_FULL_LONG 108.0
#define PULK_FULL_SHORT 48.0
#define PULK_ORB_SIZE 38.0

static CFRunLoopRef g_hotkey_loop = NULL;
static CFMachPortRef g_event_tap = NULL;
static CFRunLoopSourceRef g_event_tap_source = NULL;
static void snap_front_window_async(int32_t action);
extern uint64_t tb_shared_device_handle(void);
extern int32_t pulk_cmd_config_set_hud_edge(int32_t edge);
extern int32_t pulk_cmd_config_window_undo_limit(void);
extern int32_t pulk_cmd_vocab_add(const uint8_t *ptr, size_t len);
extern int32_t pulk_cmd_vocab_remove(const uint8_t *ptr, size_t len);
extern size_t  pulk_cmd_vocab_list(uint8_t *buf, size_t cap);
extern int32_t pulk_cmd_shortcut_add(const uint8_t *trigger_ptr, size_t trigger_len, const uint8_t *expand_ptr, size_t expand_len);
extern int32_t pulk_cmd_shortcut_remove(const uint8_t *trigger_ptr, size_t trigger_len);
extern size_t  pulk_cmd_shortcut_list_tsv(uint8_t *buf, size_t cap);
extern void    pulk_cmd_copyedit_get(int32_t *out_strip, int32_t *out_grammar, int32_t *out_punct);
extern int32_t pulk_cmd_copyedit_set(int32_t strip, int32_t grammar, int32_t punct);

typedef struct {
    uint16_t keycode;
    int pressed;
    void (*on_press)(void *);
    void (*on_release)(void *);
    void *ctx;
} HotkeyState;

static HotkeyState *g_hotkey_state = NULL;

static inline NSString *ns_from_utf8(const uint8_t *ptr, size_t len) {
    if (!ptr || len == 0) return nil;
    return [[NSString alloc] initWithBytes:ptr length:len encoding:NSUTF8StringEncoding];
}

static inline BOOL pasteboard_set_string(NSString *str) {
    if (!str) return NO;
    NSPasteboard *pb = [NSPasteboard generalPasteboard];
    [pb clearContents];
    return [pb setString:str forType:NSPasteboardTypeString];
}

int32_t pulk_cmd_accessibility_trusted(int32_t prompt) {
    if (prompt) {
        NSDictionary *opts = @{(__bridge NSString *)kAXTrustedCheckOptionPrompt: @YES};
        return AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)opts) ? 1 : 0;
    }
    return AXIsProcessTrusted() ? 1 : 0;
}

static BOOL is_terminal_bundle(NSString *bundleId) {
    if (!bundleId) return NO;
    static NSSet<NSString *> *s_terminals = nil;
    static dispatch_once_t onceTerm;
    dispatch_once(&onceTerm, ^{
        s_terminals = [NSSet setWithObjects:
            @"com.apple.Terminal",
            @"com.mitchellh.ghostty",
            @"dev.warp.Warp-Stable",
            @"net.kovidgoyal.kitty",
            @"org.alacritty",
            @"com.github.wez.wezterm",
            @"co.zeit.hyper",
            nil];
    });
    return [s_terminals containsObject:bundleId];
}

static BOOL ax_copy_rect(AXUIElementRef el, CGRect *outRect) {
    if (!el || !outRect) return NO;
    static CFArrayRef s_rect_attrs = NULL;
    static dispatch_once_t onceRect;
    dispatch_once(&onceRect, ^{
        const void *keys[2] = { kAXPositionAttribute, kAXSizeAttribute };
        s_rect_attrs = CFArrayCreate(kCFAllocatorDefault, keys, 2, &kCFTypeArrayCallBacks);
    });
    CFArrayRef values = NULL;
    if (AXUIElementCopyMultipleAttributeValues(el, s_rect_attrs, 0, &values) != kAXErrorSuccess || !values) {
        return NO;
    }
    BOOL ok = NO;
    if (CFArrayGetCount(values) == 2) {
        CFTypeRef posRef = CFArrayGetValueAtIndex(values, 0);
        CFTypeRef sizeRef = CFArrayGetValueAtIndex(values, 1);
        CGPoint pt = CGPointZero;
        CGSize sz = CGSizeZero;
        if (posRef && sizeRef &&
            CFGetTypeID(posRef) == AXValueGetTypeID() &&
            CFGetTypeID(sizeRef) == AXValueGetTypeID() &&
            AXValueGetValue((AXValueRef)posRef, kAXValueCGPointType, &pt) &&
            AXValueGetValue((AXValueRef)sizeRef, kAXValueCGSizeType, &sz) &&
            sz.width > 0.0 && sz.height > 0.0) {
            *outRect = CGRectMake(pt.x, pt.y, sz.width, sz.height);
            ok = YES;
        }
    }
    CFRelease(values);
    return ok;
}

static BOOL ax_is_settable_text(AXUIElementRef el) {
    Boolean settable = false;
    if (AXUIElementIsAttributeSettable(el, kAXValueAttribute, &settable) == kAXErrorSuccess && settable) {
        return YES;
    }
    settable = false;
    return AXUIElementIsAttributeSettable(el, kAXSelectedTextRangeAttribute, &settable) == kAXErrorSuccess && settable;
}

static int ax_editable_input_tier(AXUIElementRef el) {
    if (!el) return 0;
    static CFArrayRef s_tier_attrs = NULL;
    static dispatch_once_t onceTier;
    dispatch_once(&onceTier, ^{
        const void *keys[4] = { kAXEnabledAttribute, CFSTR("AXEditable"), kAXRoleAttribute, kAXSubroleAttribute };
        s_tier_attrs = CFArrayCreate(kCFAllocatorDefault, keys, 4, &kCFTypeArrayCallBacks);
    });
    CFArrayRef values = NULL;
    if (AXUIElementCopyMultipleAttributeValues(el, s_tier_attrs, 0, &values) != kAXErrorSuccess || !values) {
        return 0;
    }
    if (CFArrayGetCount(values) < 4) {
        CFRelease(values);
        return 0;
    }
    CFTypeRef enabledRef = CFArrayGetValueAtIndex(values, 0);
    if (enabledRef && CFGetTypeID(enabledRef) == CFBooleanGetTypeID() &&
        !CFBooleanGetValue((CFBooleanRef)enabledRef)) {
        CFRelease(values);
        return 0;
    }
    CFTypeRef editableRef = CFArrayGetValueAtIndex(values, 1);
    if (editableRef && CFGetTypeID(editableRef) == CFBooleanGetTypeID() &&
        CFBooleanGetValue((CFBooleanRef)editableRef)) {
        CFRelease(values);
        return 3;
    }
    CFTypeRef roleRef = CFArrayGetValueAtIndex(values, 2);
    if (!roleRef || CFGetTypeID(roleRef) != CFStringGetTypeID()) {
        CFRelease(values);
        return 0;
    }

    CFTypeRef subroleRef = CFArrayGetValueAtIndex(values, 3);
    BOOL hasSub = (subroleRef && CFGetTypeID(subroleRef) == CFStringGetTypeID());

    int tier = 0;
    if (CFEqual(roleRef, kAXTextAreaRole)) {
        // Check non-ReadOnly first to skip 2 cross-process Mach IPC settable checks on normal text areas.
        if (!(hasSub && CFEqual(subroleRef, CFSTR("AXReadOnly"))) || ax_is_settable_text(el)) {
            tier = 3;
        }
    } else if (CFEqual(roleRef, kAXTextFieldRole) || CFEqual(roleRef, kAXComboBoxRole)) {
        if (ax_is_settable_text(el)) {
            tier = (hasSub && CFEqual(subroleRef, CFSTR("AXSearchField"))) ? 1 : 2;
        }
    } else if (CFEqual(roleRef, CFSTR("AXSearchField"))) {
        tier = 1;
    }

    CFRelease(values);
    return tier;
}

static BOOL ax_is_focused_editable(AXUIElementRef app) {
    CFTypeRef focused = NULL;
    BOOL ok = NO;
    if (AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute, &focused) == kAXErrorSuccess && focused) {
        ok = (ax_editable_input_tier((AXUIElementRef)focused) > 0);
    }
    if (focused) CFRelease(focused);
    return ok;
}

static dispatch_queue_t focus_prep_queue(void) {
    static dispatch_queue_t s_q = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        s_q = dispatch_queue_create("pulk.ax.focus", DISPATCH_QUEUE_SERIAL);
    });
    return s_q;
}

static pid_t s_focus_checked_pid = 0;
static double s_focus_checked_time = 0.0;
static BOOL s_focus_was_editable = NO;
static BOOL s_focus_checked_is_term = NO;
static _Atomic uint64_t s_frontmost_epoch = 0;
static uint64_t s_focus_checked_epoch = 0;

static void ensure_frontmost_epoch_observer(void) {
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        [[[NSWorkspace sharedWorkspace] notificationCenter]
            addObserverForName:NSWorkspaceDidActivateApplicationNotification
                        object:nil
                         queue:nil
                    usingBlock:^(__unused NSNotification *note) {
            atomic_fetch_add(&s_frontmost_epoch, 1);
        }];
    });
}

static void record_focus_checked(pid_t pid, BOOL editable) {
    s_focus_checked_pid = pid;
    s_focus_checked_time = CACurrentMediaTime();
    s_focus_was_editable = editable;
    s_focus_checked_epoch = atomic_load(&s_frontmost_epoch);
}

static void ensure_frontmost_input_focused_for(pid_t pid, BOOL is_term) {
    if (!AXIsProcessTrusted() || pid <= 0 || pid == getpid()) return;

    if (is_term) {
        record_focus_checked(pid, YES);
        return;
    }

    AXUIElementRef app = AXUIElementCreateApplication(pid);
    if (!app) return;
    AXUIElementSetMessagingTimeout(app, 0.25f);

    if (ax_is_focused_editable(app)) {
        record_focus_checked(pid, YES);
        CFRelease(app);
        return;
    }

    // Enable Chromium/Electron accessibility tree lazily if supported, then re-check focus once.
    AXUIElementSetAttributeValue(app, CFSTR("AXManualAccessibility"), kCFBooleanTrue);
    if (ax_is_focused_editable(app)) {
        record_focus_checked(pid, YES);
        CFRelease(app);
        return;
    }

    CFTypeRef winRef = NULL;
    if (AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute, &winRef) != kAXErrorSuccess || !winRef) {
        if (winRef) CFRelease(winRef);
        record_focus_checked(pid, NO);
        CFRelease(app);
        return;
    }
    AXUIElementRef win = (AXUIElementRef)winRef;

    CGRect winRect = CGRectZero;
    if (!ax_copy_rect(win, &winRect)) {
        record_focus_checked(pid, NO);
        CFRelease(win);
        CFRelease(app);
        return;
    }

    enum { kMaxVisited = 500, kMaxDepth = 18, kMaxChildren = 64 };
    typedef struct {
        AXUIElementRef el;
        int depth;
    } AxQueueItem;

    AxQueueItem queue[kMaxVisited];
    int head = 0;
    int tail = 0;
    CFRetain(win);
    queue[tail++] = (AxQueueItem){ win, 0 };

    AXUIElementRef bestTarget = NULL;
    CGRect bestRect = CGRectZero;
    double bestScore = -1.0;

    while (head < tail) {
        AxQueueItem cur = queue[head++];
        int tier = ax_editable_input_tier(cur.el);
        if (tier > 0) {
            CGRect r = CGRectZero;
            if (ax_copy_rect(cur.el, &r) && r.size.width >= 40.0 && r.size.height >= 16.0) {
                CGPoint center = CGPointMake(CGRectGetMidX(r), CGRectGetMidY(r));
                if (CGRectContainsPoint(CGRectInset(winRect, 2.0, 2.0), center)) {
                    double score = (double)tier * 1000.0 +
                                   fmin(r.size.width * r.size.height, 120000.0) * 0.002 +
                                   ((center.y - winRect.origin.y) / fmax(winRect.size.height, 1.0)) * 300.0;
                    if (score > bestScore) {
                        bestScore = score;
                        bestRect = r;
                        if (bestTarget) CFRelease(bestTarget);
                        CFRetain(cur.el);
                        bestTarget = cur.el;
                    }
                }
            }
        }

        if (cur.depth < kMaxDepth && tail < kMaxVisited) {
            CFTypeRef childrenRef = NULL;
            if (AXUIElementCopyAttributeValue(cur.el, kAXChildrenAttribute, &childrenRef) == kAXErrorSuccess && childrenRef) {
                if (CFGetTypeID(childrenRef) == CFArrayGetTypeID()) {
                    CFArrayRef arr = (CFArrayRef)childrenRef;
                    CFIndex count = CFArrayGetCount(arr);
                    if (count > kMaxChildren) count = kMaxChildren;
                    for (CFIndex i = 0; i < count && tail < kMaxVisited; i++) {
                        AXUIElementRef child = (AXUIElementRef)CFArrayGetValueAtIndex(arr, i);
                        if (child) {
                            CFRetain(child);
                            queue[tail++] = (AxQueueItem){ child, cur.depth + 1 };
                        }
                    }
                }
                CFRelease(childrenRef);
            }
        }

        CFRelease(cur.el);
    }

    if (bestTarget) {
        AXUIElementSetAttributeValue(bestTarget, kAXFocusedAttribute, kCFBooleanTrue);
        BOOL nowFocused = NO;
        for (int poll = 0; poll < 3 && !nowFocused; poll++) {
            usleep(2500);
            nowFocused = ax_is_focused_editable(app);
        }

        if (!nowFocused) {
            CGPoint clickPt = CGPointMake(
                bestRect.origin.x + bestRect.size.width * 0.35,
                bestRect.origin.y + fmin(bestRect.size.height * 0.5, 22.0)
            );
            CGEventRef curEv = CGEventCreate(NULL);
            CGPoint savedPt = curEv ? CGEventGetLocation(curEv) : clickPt;
            if (curEv) CFRelease(curEv);

            CGEventRef down = CGEventCreateMouseEvent(NULL, kCGEventLeftMouseDown, clickPt, kCGMouseButtonLeft);
            CGEventRef up = CGEventCreateMouseEvent(NULL, kCGEventLeftMouseUp, clickPt, kCGMouseButtonLeft);
            if (down && up) {
                CGEventPost(kCGHIDEventTap, down);
                CGEventPost(kCGHIDEventTap, up);
                CGWarpMouseCursorPosition(savedPt);
                usleep(18000);
            }
            if (down) CFRelease(down);
            if (up) CFRelease(up);
            nowFocused = ax_is_focused_editable(app);
        }
        record_focus_checked(pid, nowFocused);
        CFRelease(bestTarget);
    } else {
        record_focus_checked(pid, NO);
    }

    CFRelease(win);
    CFRelease(app);
}

void pulk_cmd_prepare_paste_focus(void) {
    pid_t pid = 0;
    BOOL is_term = NO;
    if ([NSThread isMainThread]) {
        NSRunningApplication *front = [[NSWorkspace sharedWorkspace] frontmostApplication];
        if (front) {
            pid = front.processIdentifier;
            is_term = is_terminal_bundle(front.bundleIdentifier);
        }
    }
    dispatch_async(focus_prep_queue(), ^{
        @autoreleasepool {
            pid_t target_pid = pid;
            BOOL target_term = is_term;
            if (target_pid <= 0) {
                NSRunningApplication *front = [[NSWorkspace sharedWorkspace] frontmostApplication];
                if (front) {
                    target_pid = front.processIdentifier;
                    target_term = is_terminal_bundle(front.bundleIdentifier);
                }
            }
            ensure_frontmost_input_focused_for(target_pid, target_term);
        }
    });
}

static void wait_or_ensure_frontmost_input_focused(void) {
    ensure_frontmost_epoch_observer();
    dispatch_sync(focus_prep_queue(), ^{
        @autoreleasepool {
            uint64_t epoch = atomic_load(&s_frontmost_epoch);
            CFTimeInterval now = CACurrentMediaTime();
            if (epoch == s_focus_checked_epoch && s_focus_checked_pid != 0) {
                CFTimeInterval age = now - s_focus_checked_time;
                if ((age < 1.5 && (s_focus_checked_is_term || !s_focus_was_editable)) ||
                    (s_focus_was_editable && age < 0.35)) {
                    return;
                }
            }
            NSRunningApplication *front = [[NSWorkspace sharedWorkspace] frontmostApplication];
            if (!front || front.processIdentifier == getpid()) {
                return;
            }
            pid_t pid = front.processIdentifier;
            BOOL is_term = is_terminal_bundle(front.bundleIdentifier);
            s_focus_checked_is_term = is_term;
            if (pid == s_focus_checked_pid && (CACurrentMediaTime() - s_focus_checked_time) < 1.5) {
                if (is_term || !s_focus_was_editable) {
                    // Terminal fast-path, OR we already ran the full 500-node AX BFS / click fallback
                    // < 1.5 s ago on this non-AX/canvas app: do not repeat a 2nd BFS or double-click.
                    return;
                }
                AXUIElementRef app = AXUIElementCreateApplication(pid);
                if (app) {
                    AXUIElementSetMessagingTimeout(app, 0.25f);
                    BOOL ok = ax_is_focused_editable(app);
                    CFRelease(app);
                    if (ok) {
                        return;
                    }
                }
            }
            ensure_frontmost_input_focused_for(pid, is_term);
        }
    });
}

int32_t pulk_cmd_paste_text(const uint8_t *utf8, size_t len) {
    if (!utf8 || len == 0) {
        return 0;
    }
    @autoreleasepool {
        NSString *text = ns_from_utf8(utf8, len);
        if (!text) {
            return -1;
        }
        wait_or_ensure_frontmost_input_focused();
        NSPasteboard *pb = [NSPasteboard generalPasteboard];
        NSString *saved = [pb stringForType:NSPasteboardTypeString];

        if (!pasteboard_set_string(text)) {
            return -2;
        }
        NSInteger expectedCount = pb.changeCount;
        usleep(8000);

        CGEventSourceRef src = CGEventSourceCreate(kCGEventSourceStatePrivate);
        if (!src) {
            return -3;
        }
        // Virtual keycode 0x09 = 'v' on US macOS keyboard.
        CGEventRef down = CGEventCreateKeyboardEvent(src, (CGKeyCode)0x09, true);
        CGEventRef up = CGEventCreateKeyboardEvent(src, (CGKeyCode)0x09, false);
        if (down && up) {
            CGEventSetFlags(down, kCGEventFlagMaskCommand);
            CGEventSetFlags(up, kCGEventFlagMaskCommand);
            CGEventPost(kCGHIDEventTap, down);
            usleep(1500);
            CGEventPost(kCGHIDEventTap, up);
        }
        if (down) CFRelease(down);
        if (up) CFRelease(up);
        CFRelease(src);

        if (saved != nil) {
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(300 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
                if ([NSPasteboard generalPasteboard].changeCount == expectedCount) {
                    pasteboard_set_string(saved);
                }
            });
        }
    }
    return 0;
}

static int is_modifier_keycode(uint16_t keycode) {
    return keycode == 0x3D || keycode == 0x3A || keycode == 0x3F ||
           keycode == 0x36 || keycode == 0x37 || keycode == 0x38 ||
           keycode == 0x3C || keycode == 0x3B || keycode == 0x3E ||
           keycode == 0x39;
}

static inline int modifier_flag_is_down(uint16_t keycode, CGEventFlags flags) {
    switch (keycode) {
        case 0x3F:             return (flags & kCGEventFlagMaskSecondaryFn) != 0;
        case 0x3D: case 0x3A:  return (flags & kCGEventFlagMaskAlternate) != 0;
        case 0x36: case 0x37:  return (flags & kCGEventFlagMaskCommand) != 0;
        case 0x38: case 0x3C:  return (flags & kCGEventFlagMaskShift) != 0;
        case 0x3B: case 0x3E:  return (flags & kCGEventFlagMaskControl) != 0;
        case 0x39:             return (flags & kCGEventFlagMaskAlphaShift) != 0;
        default:               return 0;
    }
}

static CGEventRef hotkey_callback(CGEventTapProxy proxy, CGEventType type, CGEventRef event, void *user_info) {
    (void)proxy;
    HotkeyState *state = (HotkeyState *)user_info;
    if (type == kCGEventTapDisabledByTimeout || type == kCGEventTapDisabledByUserInput) {
        if (g_event_tap) {
            CGEventTapEnable(g_event_tap, true);
        }
        return event;
    }

    uint16_t code = (uint16_t)CGEventGetIntegerValueField(event, kCGKeyboardEventKeycode);
    if (type == kCGEventKeyDown) {
        CGEventFlags flags = CGEventGetFlags(event);
        CGEventFlags want = kCGEventFlagMaskControl | kCGEventFlagMaskAlternate;
        CGEventFlags forbid = kCGEventFlagMaskCommand | kCGEventFlagMaskShift;
        if ((flags & want) == want && (flags & forbid) == 0) {
            int32_t snap = -1;
            switch (code) {
                case 0x7B: snap = 0; break; // Left
                case 0x7C: snap = 1; break; // Right
                case 0x7E: snap = 2; break; // Up (Fill)
                case 0x7D: snap = 3; break; // Down (Restore)
                default: break;
            }
            if (snap >= 0) {
                snap_front_window_async(snap);
                return NULL;
            }
        }
    }
    if (state->pressed && type == kCGEventFlagsChanged && is_modifier_keycode(state->keycode)) {
        if (!modifier_flag_is_down(state->keycode, CGEventGetFlags(event))) {
            state->pressed = 0;
            if (state->on_release) state->on_release(state->ctx);
            if (state->keycode == 0x3F && code == 0x3F) {
                return NULL;
            }
            return event;
        }
    }
    if (state->keycode == 0x24 && code == 0x4C) {
        code = 0x24;
    }
    if (state->keycode == PULK_CMD_KEYCODE_OFF || code != state->keycode) {
        return event;
    }

    if (type == kCGEventFlagsChanged && is_modifier_keycode(state->keycode)) {
        int is_down = modifier_flag_is_down(state->keycode, CGEventGetFlags(event));
        if (is_down && !state->pressed) {
            state->pressed = 1;
            if (state->on_press) state->on_press(state->ctx);
        } else if (!is_down && state->pressed) {
            state->pressed = 0;
            if (state->on_release) state->on_release(state->ctx);
        }
    } else if (type == kCGEventKeyDown && !state->pressed) {
        state->pressed = 1;
        if (state->on_press) state->on_press(state->ctx);
    } else if (type == kCGEventKeyUp && state->pressed) {
        state->pressed = 0;
        if (state->on_release) state->on_release(state->ctx);
    }
    if (state->keycode == 0x3F || !is_modifier_keycode(state->keycode)) {
        return NULL;
    }
    return event;
}

static _Atomic int32_t s_reload_requested = 0;
extern void pulk_cmd_wake_update_watcher(void);

int32_t pulk_cmd_hotkey_run(uint16_t keycode, void (*on_press)(void *), void (*on_release)(void *), void *ctx) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
    }

    HotkeyState state = {
        .keycode = keycode,
        .pressed = 0,
        .on_press = on_press,
        .on_release = on_release,
        .ctx = ctx,
    };

    CGEventMask mask = CGEventMaskBit(kCGEventKeyDown) |
                       CGEventMaskBit(kCGEventFlagsChanged);
    if (!is_modifier_keycode(keycode)) {
        mask |= CGEventMaskBit(kCGEventKeyUp);
    }
    CFMachPortRef tap = CGEventTapCreate(
        kCGSessionEventTap,
        kCGHeadInsertEventTap,
        kCGEventTapOptionDefault,
        mask,
        hotkey_callback,
        &state
    );
    if (!tap) {
        return -1;
    }

    g_hotkey_state = &state;
    g_event_tap = tap;
    g_hotkey_loop = CFRunLoopGetMain();
    CFRunLoopSourceRef source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0);
    g_event_tap_source = source;
    CFRunLoopAddSource(g_hotkey_loop, source, kCFRunLoopCommonModes);
    CGEventTapEnable(tap, true);

    signal(SIGTERM, SIG_IGN);
    signal(SIGINT, SIG_IGN);
    signal(SIGUSR1, SIG_IGN);
    dispatch_source_t sigTermSrc = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGTERM, 0, dispatch_get_main_queue());
    dispatch_source_set_event_handler(sigTermSrc, ^{ pulk_cmd_hotkey_stop(); });
    dispatch_resume(sigTermSrc);
    dispatch_source_t sigIntSrc = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGINT, 0, dispatch_get_main_queue());
    dispatch_source_set_event_handler(sigIntSrc, ^{ pulk_cmd_hotkey_stop(); });
    dispatch_resume(sigIntSrc);
    dispatch_source_t sigUsr1Src = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGUSR1, 0, dispatch_get_main_queue());
    dispatch_source_set_event_handler(sigUsr1Src, ^{
        atomic_store(&s_reload_requested, 1);
        pulk_cmd_wake_update_watcher();
    });
    dispatch_resume(sigUsr1Src);

    [NSApp run];

    dispatch_source_cancel(sigTermSrc);
    dispatch_source_cancel(sigIntSrc);
    dispatch_source_cancel(sigUsr1Src);
    signal(SIGTERM, SIG_DFL);
    signal(SIGINT, SIG_DFL);
    signal(SIGUSR1, SIG_DFL);

    if (g_event_tap_source) {
        if (g_hotkey_loop) {
            CFRunLoopRemoveSource(g_hotkey_loop, g_event_tap_source, kCFRunLoopCommonModes);
        }
        CFRelease(g_event_tap_source);
        g_event_tap_source = NULL;
    }
    if (g_event_tap) {
        CGEventTapEnable(g_event_tap, false);
        CFRelease(g_event_tap);
        g_event_tap = NULL;
    }
    g_hotkey_state = NULL;
    g_hotkey_loop = NULL;
    return 0;
}

void pulk_cmd_hotkey_stop(void) {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (NSApp) {
            [NSApp stop:nil];
            NSEvent *wake = [NSEvent otherEventWithType:NSEventTypeApplicationDefined
                                               location:NSZeroPoint
                                          modifierFlags:0
                                              timestamp:0
                                           windowNumber:0
                                                context:nil
                                                subtype:0
                                                  data1:0
                                                  data2:0];
            [NSApp postEvent:wake atStart:YES];
        }
    });
}

#define PULK_CMD_BAR_COUNT 7

typedef NS_ENUM(NSInteger, PulkCmdHudEdge) {
    PulkCmdHudEdgeLeft = 0,
    PulkCmdHudEdgeRight = 1,
    PulkCmdHudEdgeBottom = 2,
};

typedef NS_ENUM(NSInteger, PulkCmdHudMode) {
    PulkCmdHudModeDocked = 0,
    PulkCmdHudModeHover = 1,
    PulkCmdHudModeListening = 2,
    PulkCmdHudModeTranscribing = 3,
    PulkCmdHudModeDragging = 4,
    PulkCmdHudModeCopied = 5,
    PulkCmdHudModeCollapsing = 6,
};

@interface PulkCmdWaveformView : NSView
@property (nonatomic, assign) PulkCmdHudMode mode;
@property (nonatomic, assign) PulkCmdHudEdge edge;
@property (nonatomic, assign) NSRect pillRect;
- (void)resetLevels;
- (void)cancelAnimation;
- (void)startPulseTimer;
- (void)stopPulseTimer;
@end

typedef struct {
    os_unfair_lock lock;
    float level;
    float bands[PULK_CMD_BAR_COUNT];
    BOOL dirty;
} PulkAudioBandStaging;

typedef struct {
    PulkCmdHudEdge nearestEdge;
    PulkCmdHudEdge originEdge;
    BOOL originDetached;
    CGFloat detach;
    CGFloat detachTarget;
    CGFloat hotspotGrow[3];
    CGFloat hotspotColor[3];
    CGFloat hotspotTargetGrow[3];
    CGFloat hotspotTargetColor[3];
    BOOL autopilot;
    BOOL fastAbsorb;
    BOOL autopilotCaught;
    CGFloat autopilotMaxSpeed;
    NSPoint autopilotPt;
    NSPoint autopilotTarget;
    CGPoint autopilotVel;
    NSPoint lastPt;
    BOOL hasLastPt;
    CGPoint vel;
    double lastTime;
    CGPoint orbSlosh;
    CGPoint orbSloshVel;
    NSRect visibleFrame;
    NSRect hotspotRects[3];
    BOOL hasCachedLayout;
} PulkDragState;

static NSPanel *g_hud_panel = nil;
static NSVisualEffectView *g_hud_glass = nil;
static PulkCmdWaveformView *g_hud_view = nil;
static uint64_t g_transcribe_gen = 0;
static PulkCmdHudEdge g_hud_edge = PulkCmdHudEdgeLeft;
static NSString *g_hotkey_label = @"fn";
static NSPanel *g_hotspot_panels[3] = { nil, nil, nil };
@class PulkCmdHotspotView;
static PulkCmdHotspotView *g_hotspot_views[3] = { nil, nil, nil };
static PulkDragState g_drag = {
    .nearestEdge = PulkCmdHudEdgeLeft,
    .originEdge = PulkCmdHudEdgeLeft,
    .hotspotGrow = { 0.0, 0.0, 0.0 },
    .hotspotColor = { 0.0, 0.0, 0.0 },
    .hotspotTargetGrow = { 0.0, 0.0, 0.0 },
    .hotspotTargetColor = { 0.0, 0.0, 0.0 },
    .autopilotMaxSpeed = 44.0,
};
static PulkAudioBandStaging g_band_staging = { OS_UNFAIR_LOCK_INIT, 0.0f, {0}, NO };
static NSStatusItem *g_status_item = nil;

static inline CGFloat clamp01(CGFloat v) { return fmax(0.0, fmin(1.0, v)); }
static inline CGFloat clamp_sym(CGFloat v, CGFloat lim) { return fmax(-lim, fmin(lim, v)); }
static inline CGFloat dist2d(CGFloat dx, CGFloat dy) { return sqrt(dx * dx + dy * dy); }
static inline void apply_orb_slosh(CGFloat dx, CGFloat dy) {
    g_drag.orbSloshVel.x = clamp_sym(g_drag.orbSloshVel.x - dx * 0.015, 0.85);
    g_drag.orbSloshVel.y = clamp_sym(g_drag.orbSloshVel.y - dy * 0.015, 0.85);
}
static inline void reset_drag_physics(void) {
    g_drag.autopilot = NO;
    g_drag.fastAbsorb = NO;
    g_drag.autopilotCaught = NO;
    g_drag.autopilotMaxSpeed = 44.0;
    g_drag.detach = 0.0;
    g_drag.detachTarget = 0.0;
    g_drag.vel = CGPointZero;
    g_drag.autopilotVel = CGPointZero;
    g_drag.orbSlosh = CGPointZero;
    g_drag.orbSloshVel = CGPointZero;
    g_drag.hasLastPt = NO;
}
static inline NSRect main_visible_frame(void) {
    NSScreen *screen = [NSScreen mainScreen];
    return screen ? [screen visibleFrame] : NSMakeRect(0, 0, 1440, 900);
}
static inline CGFloat drag_circle_scale(void) {
    return clamp01(g_drag.hotspotGrow[(int)g_drag.nearestEdge]);
}
static inline float clamp01f(float v) { return fmaxf(0.0f, fminf(1.0f, v)); }
static inline float smoothstep01f(float t) {
    float c = clamp01f(t);
    return c * c * (3.0f - 2.0f * c);
}
static inline CGFloat smoothstep01(CGFloat t) {
    CGFloat c = clamp01(t);
    return c * c * (3.0 - 2.0 * c);
}
static inline CGFloat ease_out_cubic(CGFloat p) {
    CGFloat u = 1.0 - clamp01(p);
    return 1.0 - u * u * u;
}
static inline float rms_to_level(float rms) {
    float gated = rms - 0.0025f;
    float norm = (gated > 0.0f) ? clamp01f(gated / 0.038f) : 0.0f;
    return powf(norm, 0.72f);
}
static inline CGPoint edge_slim_offset(PulkCmdHudEdge edge, CGFloat factor) {
    if (edge == PulkCmdHudEdgeLeft) return CGPointMake(factor * -11.0, 0.0);
    if (edge == PulkCmdHudEdgeRight) return CGPointMake(factor * 11.0, 0.0);
    return CGPointMake(0.0, factor * -11.0);
}
static inline CGFloat rounded_rect_distance(NSRect r, NSPoint pt) {
    CGFloat rad = fmin(r.size.width, r.size.height) * 0.5;
    CGFloat dx = fmax(0.0, fabs(pt.x - NSMidX(r)) - (r.size.width * 0.5 - rad));
    CGFloat dy = fmax(0.0, fabs(pt.y - NSMidY(r)) - (r.size.height * 0.5 - rad));
    return fmax(0.0, dist2d(dx, dy) - rad);
}
static NSVisualEffectView *make_hud_glass_view(NSRect frame, CGFloat radius) {
    NSVisualEffectView *glass = [[NSVisualEffectView alloc] initWithFrame:frame];
    glass.material = NSVisualEffectMaterialHUDWindow;
    glass.blendingMode = NSVisualEffectBlendingModeBehindWindow;
    glass.state = NSVisualEffectStateActive;
    glass.wantsLayer = YES;
    glass.layer.masksToBounds = YES;
    glass.layer.cornerRadius = radius;
    return glass;
}
static void update_glass_layout(NSVisualEffectView *glass, NSRect frame, CGFloat radius, CGFloat alpha) {
    if (!glass) return;
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    glass.frame = frame;
    glass.layer.cornerRadius = radius;
    if (alpha >= 0.0) {
        glass.alphaValue = alpha;
        glass.hidden = (alpha <= 0.0);
    }
    [CATransaction commit];
}
static void sync_drag_glass(void) {
    if (g_hud_glass && !g_hud_glass.hidden) {
        CGFloat cs = drag_circle_scale();
        CGFloat curDiam = 26.0 + 12.0 * cs;
        CGFloat inset = (38.0 - curDiam) * 0.5;
        update_glass_layout(g_hud_glass, NSMakeRect(inset, inset, curDiam, curDiam), curDiam * 0.5, 0.0);
    }
    if (g_hud_panel && g_hud_view && g_hud_view.mode == PulkCmdHudModeDragging) {
        BOOL wantShadow = (g_drag.detach > 0.5);
        if (g_hud_panel.hasShadow != wantShadow) {
            g_hud_panel.hasShadow = wantShadow;
        }
    }
}
static NSMenuItem *g_header_item = nil;
static NSMenuItem *g_header_sep = nil;
static NSMenuItem *g_dictation_item = nil;
static NSMenuItem *g_persist_item = nil;
static NSMenu *g_hotkey_menu = nil;
static NSMutableArray<NSString *> *g_history = nil;
static NSImage *make_menubar_icon(BOOL active, const float *bands);
static void refresh_menubar_icon_on_main(const float *bands);

static CGFloat pulk_voice_bar_span(float bandLevel, float envWeight, CGFloat minSpan, CGFloat maxSpan) {
    CGFloat weighted = fmin(1.0, (CGFloat)bandLevel * (0.56 + 0.44 * (CGFloat)envWeight));
    return minSpan + (maxSpan - minSpan) * weighted;
}

static inline uint16_t pulk_talking_quant_key(const float *bands, uint8_t *outQ1, uint8_t *outQ2, uint8_t *outQ3) {
    float low = bands ? (bands[0] + bands[1]) * 0.5f : 0.0f;
    float mid = bands ? (bands[2] + bands[3] + bands[4]) * (1.0f / 3.0f) : 0.0f;
    float high = bands ? (bands[5] + bands[6]) * 0.5f : 0.0f;
    int q1 = (int)lrintf((float)(pulk_voice_bar_span(low, 0.74f, 2.0, 10.0) - 2.0));
    int q2 = (int)lrintf((float)(pulk_voice_bar_span(mid, 1.00f, 2.0, 10.0) - 2.0));
    int q3 = (int)lrintf((float)(pulk_voice_bar_span(high, 0.74f, 2.0, 10.0) - 2.0));
    uint8_t u1 = (uint8_t)(q1 < 0 ? 0 : (q1 > 7 ? 7 : q1));
    uint8_t u2 = (uint8_t)(q2 < 0 ? 0 : (q2 > 8 ? 8 : q2));
    uint8_t u3 = (uint8_t)(q3 < 0 ? 0 : (q3 > 7 ? 7 : q3));
    if (outQ1) *outQ1 = u1;
    if (outQ2) *outQ2 = u2;
    if (outQ3) *outQ3 = u3;
    return (uint16_t)((u1 << 8) | (u2 << 4) | u3);
}

static NSRect hud_container_frame_for_edge(PulkCmdHudEdge edge) {
    NSRect visible = main_visible_frame();
    if (edge == PulkCmdHudEdgeBottom) {
        return NSMakeRect(visible.origin.x + (visible.size.width - PULK_SLIM_LONG) * 0.5, visible.origin.y + 6.0, PULK_SLIM_LONG, PULK_SLIM_SHORT);
    }
    CGFloat x = (edge == PulkCmdHudEdgeRight)
        ? (NSMaxX(visible) - PULK_SLIM_SHORT - 6.0)
        : (visible.origin.x + 6.0);
    return NSMakeRect(x, visible.origin.y + (visible.size.height - PULK_SLIM_LONG) * 0.5, PULK_SLIM_SHORT, PULK_SLIM_LONG);
}

static NSRect hud_local_pill_rect_for_mode(PulkCmdHudMode mode, PulkCmdHudEdge edge) {
    if (mode == PulkCmdHudModeDragging) {
        return NSMakeRect(0.0, 0.0, PULK_ORB_SIZE, PULK_ORB_SIZE);
    }
    BOOL isExpanded = (mode == PulkCmdHudModeHover || mode == PulkCmdHudModeListening || mode == PulkCmdHudModeCopied);
    if (edge == PulkCmdHudEdgeBottom) {
        CGFloat w = isExpanded ? PULK_SLIM_LONG : PULK_DOCK_LONG;
        CGFloat h = isExpanded ? PULK_SLIM_SHORT : PULK_DOCK_SHORT;
        return NSMakeRect((PULK_SLIM_LONG - w) * 0.5, 0.0, w, h);
    }
    CGFloat w = isExpanded ? PULK_SLIM_SHORT : PULK_DOCK_SHORT;
    CGFloat h = isExpanded ? PULK_SLIM_LONG : PULK_DOCK_LONG;
    CGFloat x = (edge == PulkCmdHudEdgeRight) ? (PULK_SLIM_SHORT - w) : 0.0;
    return NSMakeRect(x, (PULK_SLIM_LONG - h) * 0.5, w, h);
}

static NSRect hud_frame_for_mode(PulkCmdHudMode mode) {
    if (mode == PulkCmdHudModeDragging) {
        NSRect visible = main_visible_frame();
        return NSMakeRect(NSMidX(visible) - PULK_ORB_SIZE * 0.5, NSMidY(visible) - PULK_ORB_SIZE * 0.5, PULK_ORB_SIZE, PULK_ORB_SIZE);
    }
    NSRect container = hud_container_frame_for_edge(g_hud_edge);
    NSRect local = hud_local_pill_rect_for_mode(mode, g_hud_edge);
    return NSMakeRect(container.origin.x + local.origin.x, container.origin.y + local.origin.y, local.size.width, local.size.height);
}

static CGFloat hud_radius_for_mode(PulkCmdHudMode mode) {
    if (mode == PulkCmdHudModeDocked || mode == PulkCmdHudModeTranscribing) return 3.0;
    if (mode == PulkCmdHudModeDragging) return 19.0;
    return 13.0;
}

static inline CGFloat hud_glass_alpha_for_mode(PulkCmdHudMode mode) {
    return (mode == PulkCmdHudModeHover || mode == PulkCmdHudModeDragging) ? 0.0 : 1.0;
}

static void apply_hud_mode(PulkCmdHudMode mode) {
    if (!g_hud_panel || !g_hud_view) {
        return;
    }
    g_hud_view.mode = mode;
    g_hud_view.edge = g_hud_edge;
    if (mode == PulkCmdHudModeDragging) {
        g_hud_view.pillRect = NSMakeRect(0.0, 0.0, PULK_ORB_SIZE, PULK_ORB_SIZE);
        g_hud_view.needsDisplay = YES;
        return;
    }
    NSRect container = hud_container_frame_for_edge(g_hud_edge);
    if (!NSEqualRects(g_hud_panel.frame, container)) {
        [g_hud_panel setFrame:container display:NO];
        g_hud_panel.contentView.frame = NSMakeRect(0.0, 0.0, container.size.width, container.size.height);
        g_hud_view.frame = NSMakeRect(0.0, 0.0, container.size.width, container.size.height);
    }
    NSRect pill = hud_local_pill_rect_for_mode(mode, g_hud_edge);
    g_hud_view.pillRect = pill;
    if (g_hud_glass) {
        update_glass_layout(g_hud_glass, pill, hud_radius_for_mode(mode), hud_glass_alpha_for_mode(mode));
    }
    [g_hud_view updateTrackingAreas];
    g_hud_view.needsDisplay = YES;
}

static CGColorSpaceRef shared_rgb_colorspace(void) {
    static CGColorSpaceRef cs = NULL;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        cs = CGColorSpaceCreateDeviceRGB();
    });
    return cs;
}

typedef struct {
    simd_float2 size;
    simd_float2 pillCenter;
    simd_float2 innerHalf;
    simd_float2 magnetPt;
    simd_float2 pullDir;
    float radius;
    float strength;
    float phase;
    float colorMix;
    float logoRad;
    float detach;
    float pullFade;
    float kNeckBase;
    float pillBottom;
    float invPillH;
    simd_float2 ballPos[5];
    simd_float2 _pad;
    simd_float4 ballCol[5];
} PulkLavaUniforms;
_Static_assert(offsetof(PulkLavaUniforms, ballCol) == 128, "PulkLavaUniforms Metal alignment");

typedef struct {
    float x, y;
    float vx, vy;
    float r;
    float temp;
    float cr, cg, cb;
} PulkFluidOrb;

static id<MTLDevice> g_fx_device = nil;
static id<MTLCommandQueue> g_fx_queue = nil;
static id<MTLRenderPipelineState> g_fx_lava_pipe = nil;

static BOOL ensure_lava_metal_pipeline(void) {
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        uint64_t sharedDev = tb_shared_device_handle();
        g_fx_device = sharedDev ? (__bridge id<MTLDevice>)(void *)(uintptr_t)sharedDev : MTLCreateSystemDefaultDevice();
        if (!g_fx_device) return;
        g_fx_queue = [g_fx_device newCommandQueue];
        if (!g_fx_queue) return;

        NSString *src =
            @"#include <metal_stdlib>\n"
             "using namespace metal;\n"
             "struct PulkLavaUniforms {\n"
             "    float2 size;\n"
             "    float2 pillCenter;\n"
             "    float2 innerHalf;\n"
             "    float2 magnetPt;\n"
             "    float2 pullDir;\n"
             "    float radius;\n"
             "    float strength;\n"
             "    float phase;\n"
             "    float colorMix;\n"
             "    float logoRad;\n"
             "    float detach;\n"
             "    float pullFade;\n"
             "    float kNeckBase;\n"
             "    float pillBottom;\n"
             "    float invPillH;\n"
             "    float2 ballPos[5];\n"
             "    float2 _pad;\n"
             "    float4 ballCol[5];\n"
             "};\n"
             "static inline float smin_poly(float a, float b, float k) {\n"
             "    float h = saturate(0.5f + 0.5f * (b - a) / k);\n"
             "    return mix(b, a, h) - k * h * (1.0f - h);\n"
             "}\n"
             "struct VOut { float4 pos [[position]]; float2 uv; };\n"
             "vertex VOut lava_vs(uint vid [[vertex_id]]) {\n"
             "    float2 pos = float2((vid == 1) ? 3.0f : -1.0f, (vid == 2) ? 3.0f : -1.0f);\n"
             "    VOut o;\n"
             "    o.pos = float4(pos, 0.0f, 1.0f);\n"
             "    o.uv = pos * 0.5f + 0.5f;\n"
             "    return o;\n"
             "}\n"
             "fragment half4 lava_fs(VOut in [[stage_in]], constant PulkLavaUniforms &u [[buffer(0)]]) {\n"
             "    float2 p = in.uv * u.size;\n"
             "    float2 dp = p - u.pillCenter;\n"
             "    float2 q = abs(dp) - u.innerHalf;\n"
             "    float sdPill = length(max(q, 0.0f)) + min(max(q.x, q.y), 0.0f) - u.radius;\n"
             "    float sd = sdPill;\n"
             "    if (u.pullFade > 0.001f) {\n"
             "        float dirMask = smoothstep(-2.0f, 10.0f, dot(dp, u.pullDir));\n"
             "        if (dirMask > 0.001f) {\n"
             "            float sdLogo = length(p - u.magnetPt) - u.logoRad;\n"
             "            float kNeck = u.kNeckBase * dirMask;\n"
             "            float sdPull = (kNeck > 0.01f) ? smin_poly(sdPill, sdLogo, kNeck) : min(sdPill, sdLogo);\n"
             "            sd = mix(sdPill, sdPull, dirMask * u.pullFade);\n"
             "        }\n"
             "    }\n"
             "    float finalMask = 1.0f - smoothstep(-0.75f, 0.75f, sd);\n"
             "    if (u.detach > 0.95f && u.pullFade > 0.001f) {\n"
             "        float pillOnlyMask = 1.0f - smoothstep(-0.75f, 0.75f, sdPill);\n"
             "        finalMask = mix(finalMask, pillOnlyMask, smoothstep(0.95f, 1.0f, u.detach));\n"
             "    }\n"
             "    if (finalMask <= 0.001f) return half4(0.0h);\n"
             "    half maskH = half(finalMask);\n"
             "    half cm = half(saturate(u.colorMix));\n"
             "    half neutralRim = half(smoothstep(-1.5f, -0.5f, sd) * (1.0f - smoothstep(-0.2f, 0.5f, sd)));\n"
             "    half3 hoverRgb = mix(half3(0.44h, 0.45h, 0.48h), half3(1.0h), 0.22h * neutralRim);\n"
             "    half4 hoverSolid = half4(hoverRgb * 0.96h, 0.96h);\n"
             "    if (cm <= 0.001h) return hoverSolid * maskH;\n"
             "    float2 pWarp = p + float2(\n"
             "        sin(p.y * 0.065f - u.phase * 1.15f) * 13.5f,\n"
             "        cos(p.x * 0.065f + u.phase * 0.95f) * 13.5f\n"
             "    );\n"
             "    constexpr float kInvBallVar = -1.44269504f / 720.0f;\n"
             "    float wSum = 0.0f;\n"
             "    float3 sc = float3(0.0f);\n"
             "    for (int k = 0; k < 5; k++) {\n"
             "        float2 d = pWarp - u.ballPos[k];\n"
             "        float wgt = exp2(dot(d, d) * kInvBallVar);\n"
             "        wSum += wgt;\n"
             "        sc += wgt * u.ballCol[k].rgb;\n"
             "    }\n"
             "    half3 meshCol = half3(sc / max(wSum, 1e-5f));\n"
             "    half ny = half(saturate((p.y - u.pillBottom) * u.invPillH));\n"
             "    const half3 s0 = half3(0.22h, 0.62h, 1.00h);\n"
             "    const half3 s1 = half3(0.14h, 0.90h, 0.76h);\n"
             "    const half3 s2 = half3(0.68h, 0.24h, 1.00h);\n"
             "    const half3 s3 = half3(1.00h, 0.24h, 0.68h);\n"
             "    const half3 s4 = half3(1.00h, 0.80h, 0.22h);\n"
             "    half3 spine = (ny < 0.25h) ? mix(s0, s1, ny * 4.0h) :\n"
             "                  (ny < 0.55h) ? mix(s1, s2, (ny - 0.25h) * 3.333333h) :\n"
             "                  (ny < 0.80h) ? mix(s2, s3, (ny - 0.55h) * 4.0h) :\n"
             "                                 mix(s3, s4, (ny - 0.80h) * 5.0h);\n"
             "    half3 baseCol = mix(spine, meshCol, 0.74h);\n"
             "    half luma = dot(baseCol, half3(0.299h, 0.587h, 0.114h));\n"
             "    baseCol = saturate(mix(half3(luma), baseCol, 1.28h));\n"
             "    float2 dm = pWarp - u.magnetPt;\n"
             "    half magGlow = half(exp2(dot(dm, dm) * (-1.44269504f / 1400.0f)) * 0.18f * u.strength);\n"
             "    half3 outCol = saturate(baseCol * (1.0h + magGlow));\n"
             "    half rimMask = half(smoothstep(-2.2f, -1.0f, sd) * (1.0f - smoothstep(-0.3f, 0.6f, sd)));\n"
             "    half3 rimCol = saturate(outCol * 1.14h);\n"
             "    outCol = mix(outCol, rimCol, rimMask * half(0.85f * u.strength));\n"
             "    half4 lava = half4(outCol * 0.96h, 0.96h);\n"
             "    return mix(hoverSolid, lava, cm) * maskH;\n"
             "}\n";

        NSError *err = nil;
        MTLCompileOptions *opts = [MTLCompileOptions new];
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
        opts.fastMathEnabled = YES;
#pragma clang diagnostic pop
        id<MTLLibrary> lib = [g_fx_device newLibraryWithSource:src options:opts error:&err];
        if (!lib) {
            NSLog(@"[pulk/cmd] lava metal shader error: %@", err);
            return;
        }
        id<MTLFunction> vs = [lib newFunctionWithName:@"lava_vs"];
        id<MTLFunction> fs = [lib newFunctionWithName:@"lava_fs"];
        MTLRenderPipelineDescriptor *desc = [[MTLRenderPipelineDescriptor alloc] init];
        desc.vertexFunction = vs;
        desc.fragmentFunction = fs;
        desc.colorAttachments[0].pixelFormat = MTLPixelFormatBGRA8Unorm;
        g_fx_lava_pipe = [g_fx_device newRenderPipelineStateWithDescriptor:desc error:&err];
        if (!g_fx_lava_pipe) {
            NSLog(@"[pulk/cmd] lava metal pipeline error: %@", err);
        }
    });
    return g_fx_lava_pipe != nil;
}

@interface PulkCmdHotspotView : NSView
@property (nonatomic, assign) NSPoint magnetPoint;
@property (nonatomic, assign) CGFloat magnetStrength;
@property (nonatomic, assign) float phase;
@property (nonatomic, assign) CGFloat growFactor;
@property (nonatomic, assign) CGFloat colorMix;
@property (nonatomic, assign) PulkCmdHudEdge edge;
- (void)invalidateRenderCache;
- (BOOL)needsLavaRenderWithForce:(BOOL)force;
- (BOOL)encodeLavaIntoCommandBuffer:(id<MTLCommandBuffer>)cmd;
- (void)renderLavaFrame;
@end

@implementation PulkCmdHotspotView {
    PulkFluidOrb _orbs[5];
    BOOL _fluidInit;
    NSSize _fluidSize;
    MTLRenderPassDescriptor *_passDesc;
    BOOL _hasRendered;
    NSSize _lastRenderedSize;
    CGFloat _lastBackingScale;
    CGFloat _lastGrow;
    CGFloat _lastColorMix;
    NSPoint _lastMagnetPt;
    float _lastLogoRad;
    CGFloat _lastDetach;
}

- (void)invalidateRenderCache {
    _hasRendered = NO;
}

- (void)initFluidForSize:(NSSize)sz {
    float pad = (float)PULK_HOTSPOT_PAD;
    float w = fmaxf(24.0f, (float)sz.width - 2.0f * pad);
    float h = fmaxf(24.0f, (float)sz.height - 2.0f * pad);
    float scale = fminf(w, h) / 48.0f;
    const float baseR[4] = { 21.0f, 23.0f, 20.5f, 22.0f };
    const float initTemps[4] = { 0.72f, 0.36f, 0.78f, 0.30f };
    const float zoneFrac[4] = { 0.22f, 0.78f, 0.42f, 0.62f };
    const float initY[4] = { 0.28f, 0.56f, 0.72f, 0.86f };
    const float colors[4][3] = {
        { 0.14f, 0.90f, 0.76f }, // Cyan-Mint (lower-mid ambient)
        { 0.68f, 0.24f, 1.00f }, // Rich Violet-Purple (mid ambient)
        { 1.00f, 0.24f, 0.68f }, // Hot Pink / Magenta (upper-mid magnetic)
        { 1.00f, 0.80f, 0.22f }, // Golden Yellow (top magnetic)
    };
    BOOL horiz = w >= h;
    for (int i = 0; i < 4; i++) {
        float x = pad + (horiz ? (w * zoneFrac[i]) : (w * (0.34f + (i % 2) * 0.32f)));
        float y = pad + (horiz ? (h * initY[i]) : (h * zoneFrac[i]));
        _orbs[i] = (PulkFluidOrb){
            x, y,
            (i % 2 == 0 ? 1.5f : -1.5f),
            (initTemps[i] - 0.46f) * 5.0f,
            baseR[i] * scale,
            initTemps[i],
            colors[i][0], colors[i][1], colors[i][2],
        };
    }

    float domeR = fminf(w, h) * 0.48f;
    _orbs[4] = (PulkFluidOrb){ pad + w * 0.5f, pad, 0.0f, 0.0f, domeR, 0.95f, 0.14f, 0.56f, 1.00f };

    _fluidSize = sz;
    _fluidInit = YES;
}

- (void)stepFluid {
    NSRect bounds = self.bounds;
    float padBox = (float)PULK_HOTSPOT_PAD;
    float w = fmaxf(24.0f, (float)bounds.size.width - 2.0f * padBox);
    float h = fmaxf(24.0f, (float)bounds.size.height - 2.0f * padBox);
    if (!_fluidInit || !NSEqualSizes(_fluidSize, bounds.size)) {
        [self initFluidForSize:bounds.size];
    }

    const float dt = 1.0f / 60.0f;
    float p = self.phase;
    float s = (float)self.magnetStrength;
    float mx = (float)fmax(padBox, fmin(padBox + w, self.magnetPoint.x));
    float my = (float)fmax(padBox, fmin(padBox + h, self.magnetPoint.y));
    float invDecay = 1.0f / fmaxf(fmaxf(w, h) * 0.55f, 24.0f);
    float invH = 1.0f / fmaxf(h, 1.0f);
    BOOL horiz = w >= h;

    // Heated bottom dome gentle breathing
    _orbs[4].x = padBox + w * 0.5f + sinf(p * 0.20f) * w * 0.16f;
    _orbs[4].y = padBox - 1.5f + 5.0f * (0.5f + 0.5f * sinf(p * 0.24f));

    const float zoneFrac[4] = { 0.22f, 0.78f, 0.42f, 0.62f };
    float ax[4] = {0}, ay[4] = {0};

    for (int i = 0; i < 4; i++) {
        float ny = (_orbs[i].y - padBox) * invH;
        if (ny < 0.22f) {
            _orbs[i].temp = fminf(0.92f, _orbs[i].temp + 0.16f * dt);
        } else if (ny > 0.78f) {
            _orbs[i].temp = fmaxf(0.08f, _orbs[i].temp - 0.16f * dt);
        }
        ay[i] += (_orbs[i].temp - 0.46f) * 14.0f;
        ax[i] += sinf(p * 0.26f + (float)i * 1.7f) * 3.0f;

        // Soft home-zone spring so ambient lobes stay spread across the pill
        float homeX = padBox + (horiz ? (w * zoneFrac[i]) : (w * (0.36f + (i % 2) * 0.28f)));
        ax[i] += (homeX - _orbs[i].x) * ((i < 2) ? 0.55f : 0.22f);

        // Only lobes 2 & 3 are magnetically attracted to the dragged icon;
        // lobes 0, 1 & 4 keep flowing buoyantly so no gaps ever form.
        if (i >= 2 && s > 0.02f) {
            float dx = mx - _orbs[i].x;
            float dy = my - _orbs[i].y;
            float d2 = dx * dx + dy * dy;
            if (d2 > 0.25f) {
                float dist = sqrtf(d2);
                float prox = expf(-dist * invDecay);
                float pullDist = fminf(dist, 26.0f);
                float kMag = (1.6f + 4.0f * prox) * s * (pullDist / dist);
                ax[i] += dx * kMag;
                ay[i] += dy * kMag;
            }
        }
    }

    // Strong soft-body separation so lobes never clump
    for (int i = 0; i < 4; i++) {
        for (int j = i + 1; j < 4; j++) {
            float dx = _orbs[j].x - _orbs[i].x;
            float dy = _orbs[j].y - _orbs[i].y;
            float sep = (_orbs[i].r + _orbs[j].r) * 1.12f;
            float d2 = dx * dx + dy * dy;
            if (d2 > 0.25f && d2 < sep * sep) {
                float d = sqrtf(d2);
                float f = (sep - d) * (2.2f / d);
                ax[i] -= dx * f;
                ay[i] -= dy * f;
                ax[j] += dx * f;
                ay[j] += dy * f;
            }
        }
    }

    for (int i = 0; i < 4; i++) {
        _orbs[i].vx = (_orbs[i].vx + ax[i] * dt) * 0.962f;
        _orbs[i].vy = (_orbs[i].vy + ay[i] * dt) * 0.962f;
        float spd2 = _orbs[i].vx * _orbs[i].vx + _orbs[i].vy * _orbs[i].vy;
        if (spd2 > 576.0f) {
            float sc = 24.0f / sqrtf(spd2);
            _orbs[i].vx *= sc;
            _orbs[i].vy *= sc;
        }
        _orbs[i].x += _orbs[i].vx * dt;
        _orbs[i].y += _orbs[i].vy * dt;

        float pad = _orbs[i].r * 0.45f;
        float minX = padBox + pad, maxX = fmaxf(minX + 1.0f, padBox + w - pad);
        float minY = padBox + pad, maxY = fmaxf(minY + 1.0f, padBox + h - pad);
        if (_orbs[i].x < minX) {
            _orbs[i].x = minX;
            _orbs[i].vx = fabsf(_orbs[i].vx) * 0.58f;
        } else if (_orbs[i].x > maxX) {
            _orbs[i].x = maxX;
            _orbs[i].vx = -fabsf(_orbs[i].vx) * 0.58f;
        }
        if (_orbs[i].y < minY) {
            _orbs[i].y = minY;
            _orbs[i].vy = fabsf(_orbs[i].vy) * 0.55f;
            _orbs[i].vx += (i % 2 == 0 ? 0.6f : -0.6f);
        } else if (_orbs[i].y > maxY) {
            _orbs[i].y = maxY;
            _orbs[i].vy = -fabsf(_orbs[i].vy) * 0.55f;
            _orbs[i].vx += (i % 2 == 0 ? -0.6f : 0.6f);
        }
    }
}

- (instancetype)initWithFrame:(NSRect)frameRect {
    self = [super initWithFrame:frameRect];
    if (self) {
        self.growFactor = 0.0;
        self.colorMix = 0.0;
        self.layer = [self makeBackingLayer];
        self.wantsLayer = YES;
    }
    return self;
}

- (BOOL)wantsUpdateLayer {
    return YES;
}

- (CALayer *)makeBackingLayer {
    CAMetalLayer *layer = [CAMetalLayer layer];
    if (ensure_lava_metal_pipeline()) {
        layer.device = g_fx_device;
    }
    layer.pixelFormat = MTLPixelFormatBGRA8Unorm;
    layer.opaque = NO;
    layer.framebufferOnly = YES;
    layer.presentsWithTransaction = NO;
    return layer;
}

- (void)updateLayer {
    [self renderLavaFrame];
}

- (BOOL)needsLavaRenderWithForce:(BOOL)force {
    NSRect bounds = self.bounds;
    if (bounds.size.width <= 0.0 || bounds.size.height <= 0.0) return NO;
    if (force || !_hasRendered || self.colorMix > 0.001) return YES;
    CGFloat backingScale = self.window ? self.window.backingScaleFactor : 2.0;
    if (backingScale < 1.0) backingScale = 2.0;
    float logoRad = 13.0f + 6.0f * (float)drag_circle_scale();
    return !NSEqualSizes(_lastRenderedSize, bounds.size) ||
           fabs(backingScale - _lastBackingScale) >= 1e-3 ||
           fabs(self.growFactor - _lastGrow) >= 1e-4 ||
           fabs(self.colorMix - _lastColorMix) >= 1e-4 ||
           fabsf(logoRad - _lastLogoRad) >= 1e-3f ||
           fabs(g_drag.detach - _lastDetach) >= 1e-4 ||
           fabs(self.magnetPoint.x - _lastMagnetPt.x) >= 0.25 ||
           fabs(self.magnetPoint.y - _lastMagnetPt.y) >= 0.25;
}

- (BOOL)encodeLavaIntoCommandBuffer:(id<MTLCommandBuffer>)cmd {
    if (!cmd) return NO;
    CAMetalLayer *layer = (CAMetalLayer *)self.layer;
    if (![layer isKindOfClass:[CAMetalLayer class]]) {
        layer = (CAMetalLayer *)[self makeBackingLayer];
        self.layer = layer;
    }
    if (!ensure_lava_metal_pipeline()) {
        return NO;
    }
    NSRect bounds = self.bounds;
    if (bounds.size.width <= 0.0 || bounds.size.height <= 0.0) return NO;
    CGFloat backingScale = self.window ? self.window.backingScaleFactor : 2.0;
    if (backingScale < 1.0) backingScale = 2.0;
    float logoRad = 13.0f + 6.0f * (float)drag_circle_scale();
    CGSize targetSize = CGSizeMake(bounds.size.width * backingScale, bounds.size.height * backingScale);
    if (!CGSizeEqualToSize(layer.drawableSize, targetSize)) {
        layer.drawableSize = targetSize;
    }
    if (layer.contentsScale != backingScale) {
        layer.contentsScale = backingScale;
    }

    if (!_fluidInit || !NSEqualSizes(_fluidSize, bounds.size)) {
        [self initFluidForSize:bounds.size];
    }
    if (self.colorMix > 0.001) {
        [self stepFluid];
    }

    CGFloat s = self.magnetStrength;
    float fullW = fmaxf(24.0f, (float)bounds.size.width - 2.0f * (float)PULK_HOTSPOT_PAD);
    float fullH = fmaxf(24.0f, (float)bounds.size.height - 2.0f * (float)PULK_HOTSPOT_PAD);
    BOOL isHoriz = (fullW >= fullH);
    float slimW = isHoriz ? (float)PULK_SLIM_LONG : (float)PULK_SLIM_SHORT;
    float slimH = isHoriz ? (float)PULK_SLIM_SHORT : (float)PULK_SLIM_LONG;
    float dockW = isHoriz ? (float)PULK_DOCK_LONG : (float)PULK_DOCK_SHORT;
    float dockH = isHoriz ? (float)PULK_DOCK_SHORT : (float)PULK_DOCK_LONG;
    float g = (float)clamp_sym(self.growFactor, 1.0);
    float pillW, pillH;
    CGFloat offFactor;
    if (g >= 0.0f) {
        pillW = slimW + (fullW - slimW) * g;
        pillH = slimH + (fullH - slimH) * g;
        offFactor = 1.0 - (CGFloat)g;
    } else {
        float t = g + 1.0f;
        pillW = dockW + (slimW - dockW) * t;
        pillH = dockH + (slimH - dockH) * t;
        offFactor = 1.0 + (1.0 - (CGFloat)t) * (10.0 / 11.0);
    }
    float radius = fminf(pillW, pillH) * 0.5f;
    CGPoint slimOff = edge_slim_offset(self.edge, offFactor);
    float cx = (float)bounds.size.width * 0.5f + (float)slimOff.x;
    float cy = (float)bounds.size.height * 0.5f + (float)slimOff.y;
    float halfW = pillW * 0.5f;
    float halfH = pillH * 0.5f;

    PulkLavaUniforms u;
    memset(&u, 0, sizeof(u));
    u.size = simd_make_float2((float)bounds.size.width, (float)bounds.size.height);
    u.pillCenter = simd_make_float2(cx, cy);
    u.innerHalf = simd_make_float2(halfW - radius, halfH - radius);
    u.magnetPt = simd_make_float2((float)self.magnetPoint.x, (float)self.magnetPoint.y);
    u.radius = radius;
    u.strength = (float)s;
    u.phase = self.phase;
    u.colorMix = (float)clamp01(self.colorMix);
    u.logoRad = logoRad;
    u.detach = (float)clamp01(g_drag.detach);
    u.pillBottom = cy - halfH;
    u.invPillH = 1.0f / fmaxf(pillH, 1.0f);

    float pvx = u.magnetPt.x - cx;
    float pvy = u.magnetPt.y - cy;
    float pvLen = sqrtf(pvx * pvx + pvy * pvy);
    u.pullDir = (pvLen > 0.5f) ? simd_make_float2(pvx / pvLen, pvy / pvLen) : simd_make_float2(0.0f, 0.0f);
    u.pullFade = smoothstep01f((pvLen - 3.0f) / 15.0f);
    float qlx = fabsf(pvx) - u.innerHalf.x;
    float qly = fabsf(pvy) - u.innerHalf.y;
    float qmx = fmaxf(qlx, 0.0f);
    float qmy = fmaxf(qly, 0.0f);
    float logoDist = fmaxf(sqrtf(qmx * qmx + qmy * qmy) + fminf(fmaxf(qlx, qly), 0.0f) - radius, 0.0f);
    float neckRaw = 1.0f - smoothstep01f((logoDist - 8.0f) / 16.0f);
    u.kNeckBase = 11.0f * u.pullFade * neckRaw;

    if (u.colorMix > 0.001f) {
        for (int i = 0; i < 5; i++) {
            u.ballPos[i] = simd_make_float2(_orbs[i].x, _orbs[i].y);
            u.ballCol[i] = simd_make_float4(_orbs[i].cr, _orbs[i].cg, _orbs[i].cb, 1.0f);
        }
    }

    id<CAMetalDrawable> drawable = [layer nextDrawable];
    if (!drawable) return NO;

    if (!_passDesc) {
        _passDesc = [MTLRenderPassDescriptor renderPassDescriptor];
        _passDesc.colorAttachments[0].loadAction = MTLLoadActionDontCare;
        _passDesc.colorAttachments[0].storeAction = MTLStoreActionStore;
    }
    _passDesc.colorAttachments[0].texture = drawable.texture;

    id<MTLRenderCommandEncoder> enc = [cmd renderCommandEncoderWithDescriptor:_passDesc];
    [enc setRenderPipelineState:g_fx_lava_pipe];
    [enc setFragmentBytes:&u length:sizeof(u) atIndex:0];
    [enc drawPrimitives:MTLPrimitiveTypeTriangle vertexStart:0 vertexCount:3];
    [enc endEncoding];
    _passDesc.colorAttachments[0].texture = nil;
    [cmd presentDrawable:drawable];

    _hasRendered = YES;
    _lastRenderedSize = bounds.size;
    _lastBackingScale = backingScale;
    _lastGrow = self.growFactor;
    _lastColorMix = self.colorMix;
    _lastMagnetPt = self.magnetPoint;
    _lastLogoRad = logoRad;
    _lastDetach = g_drag.detach;
    return YES;
}

- (void)renderLavaFrame {
    if (!ensure_lava_metal_pipeline()) return;
    id<MTLCommandBuffer> cmd = [g_fx_queue commandBuffer];
    if ([self encodeLavaIntoCommandBuffer:cmd]) {
        [cmd commit];
    }
}
@end

static BOOL render_hotspots_batch(float phase, BOOL syncUniforms, BOOL includeHidden, BOOL waitCompleted) {
    if (!ensure_lava_metal_pipeline()) return NO;
    id<MTLCommandBuffer> cmd = nil;
    BOOL encodedAny = NO;
    for (int i = 0; i < 3; i++) {
        NSPanel *panel = g_hotspot_panels[i];
        PulkCmdHotspotView *hv = g_hotspot_views[i];
        if (!panel || !hv || panel.alphaValue <= 0.005) continue;
        if (!includeHidden && !panel.isVisible) continue;
        if (syncUniforms) {
            hv.phase = phase;
            hv.growFactor = g_drag.hotspotGrow[i];
            hv.colorMix = g_drag.hotspotColor[i];
        }
        if (![hv needsLavaRenderWithForce:includeHidden]) continue;
        if (!cmd) cmd = [g_fx_queue commandBuffer];
        if ([hv encodeLavaIntoCommandBuffer:cmd]) {
            encodedAny = YES;
        }
    }
    if (encodedAny && cmd) {
        [cmd commit];
        if (waitCompleted) {
            [cmd waitUntilCompleted];
        }
    }
    return encodedAny;
}

static void hide_hotspot_panels(void) {
    g_drag.hasCachedLayout = NO;
    for (int i = 0; i < 3; i++) {
        if (g_hotspot_views[i]) {
            g_hotspot_views[i].growFactor = g_drag.hotspotGrow[i];
            g_hotspot_views[i].colorMix = 0.0;
            [g_hotspot_views[i] invalidateRenderCache];
        }
        if (g_hotspot_panels[i]) {
            [g_hotspot_panels[i] orderOut:nil];
            g_hotspot_panels[i].alphaValue = 1.0;
        }
    }
}

static void cancel_drag_if_active(void) {
    if (g_hud_view && g_hud_view.mode == PulkCmdHudModeDragging) {
        reset_drag_physics();
        hide_hotspot_panels();
        if (g_hud_panel) {
            g_hud_panel.hasShadow = YES;
        }
    }
}

@implementation PulkCmdWaveformView {
    float _levels[PULK_CMD_BAR_COUNT];
    float _targetBands[PULK_CMD_BAR_COUNT];
    float _targetLevel;
    float _smoothLevel;
    float _phase;
    float _drainLevel;
    float _copiedProgress;
    BOOL _animActive;
    BOOL _lastListeningActive;
    float _animProgress;
    NSRect _animFromFrame;
    NSRect _animToFrame;
    CGFloat _animFromRadius;
    CGFloat _animToRadius;
    CGFloat _animFromGlassAlpha;
    CGFloat _animToGlassAlpha;
    PulkCmdHudMode _animTargetMode;
    BOOL _animResonateGlow;
    NSTimer *_pulseTimer;
    NSTrackingArea *_trackingArea;
    BOOL _dragPending;
    NSPoint _dragOrigin;
    uint32_t _transcribeTick;
    uint32_t _menubarTick;
    uint16_t _lastMenubarQuantKey;
}

- (NSView *)hitTest:(NSPoint)point {
    if (self.mode == PulkCmdHudModeDragging) {
        return [super hitTest:point];
    }
    NSRect activeRect = (_pillRect.size.width > 0.0 && _pillRect.size.height > 0.0) ? _pillRect : self.bounds;
    return NSPointInRect(point, NSInsetRect(activeRect, -2.0, -2.0)) ? self : nil;
}

- (void)updateTrackingAreas {
    [super updateTrackingAreas];
    if (_trackingArea) {
        [self removeTrackingArea:_trackingArea];
    }
    NSRect trackRect = (self.mode != PulkCmdHudModeDragging && _pillRect.size.width > 0.0 && _pillRect.size.height > 0.0)
        ? NSIntersectionRect(self.bounds, NSInsetRect(_pillRect, -1.0, -1.0))
        : self.bounds;
    _trackingArea = [[NSTrackingArea alloc]
        initWithRect:trackRect
             options:(NSTrackingMouseEnteredAndExited | NSTrackingActiveAlways)
               owner:self
            userInfo:nil];
    [self addTrackingArea:_trackingArea];
}

- (void)animateToMode:(PulkCmdHudMode)targetMode resonateGlow:(BOOL)resonate {
    if (!g_hud_panel) {
        apply_hud_mode(targetMode);
        return;
    }
    NSRect container = hud_container_frame_for_edge(g_hud_edge);
    if (!NSEqualRects(g_hud_panel.frame, container)) {
        [g_hud_panel setFrame:container display:NO];
        g_hud_panel.contentView.frame = NSMakeRect(0.0, 0.0, container.size.width, container.size.height);
        self.frame = NSMakeRect(0.0, 0.0, container.size.width, container.size.height);
    }
    _animFromFrame = (_pillRect.size.width > 0.0 && _pillRect.size.height > 0.0)
        ? _pillRect
        : hud_local_pill_rect_for_mode(self.mode, g_hud_edge);
    _animToFrame = hud_local_pill_rect_for_mode(targetMode, g_hud_edge);
    _animFromRadius = g_hud_glass ? g_hud_glass.layer.cornerRadius : hud_radius_for_mode(self.mode);
    _animToRadius = hud_radius_for_mode(targetMode);
    _animFromGlassAlpha = (g_hud_glass && !g_hud_glass.hidden) ? g_hud_glass.alphaValue : 0.0;
    _animToGlassAlpha = hud_glass_alpha_for_mode(targetMode);
    _animTargetMode = targetMode;
    _animResonateGlow = resonate;
    if (resonate) {
        if (self.mode == PulkCmdHudModeTranscribing) {
            _drainLevel = 0.72f;
        } else if (self.mode == PulkCmdHudModeDragging) {
            CGFloat remColor = g_drag.hotspotColor[(int)g_hud_edge];
            _drainLevel = (remColor > 0.12) ? (float)(remColor * 0.55) : 0.0f;
        } else {
            _drainLevel = (_smoothLevel > 0.04f) ? fmaxf(_smoothLevel, 0.55f) : 0.0f;
        }
    } else if (targetMode == PulkCmdHudModeListening || targetMode == PulkCmdHudModeTranscribing) {
        _drainLevel = 0.0f;
    }
    _animProgress = 0.0f;
    _animActive = YES;
    self.mode = (targetMode == PulkCmdHudModeDocked) ? PulkCmdHudModeCollapsing : targetMode;
    self.edge = g_hud_edge;
    [self startPulseTimer];
    self.needsDisplay = YES;
}

- (void)mouseEntered:(NSEvent *)event {
    (void)event;
    if (self.mode == PulkCmdHudModeDocked || (_animActive && _animTargetMode == PulkCmdHudModeDocked)) {
        [self animateToMode:PulkCmdHudModeHover resonateGlow:NO];
    }
}

- (void)mouseExited:(NSEvent *)event {
    (void)event;
    if (self.mode == PulkCmdHudModeHover || (_animActive && _animTargetMode == PulkCmdHudModeHover)) {
        [self animateToMode:PulkCmdHudModeDocked resonateGlow:NO];
    }
}

- (void)cancelAnimation {
    _animActive = NO;
}

- (void)startPulseTimer {
    if (_pulseTimer) {
        return;
    }
    _pulseTimer = [NSTimer timerWithTimeInterval:(1.0 / 60.0)
                                          target:self
                                        selector:@selector(tickPulse)
                                        userInfo:nil
                                         repeats:YES];
    [[NSRunLoop mainRunLoop] addTimer:_pulseTimer forMode:NSRunLoopCommonModes];
}

- (void)stopPulseTimer {
    if (_pulseTimer) {
        [_pulseTimer invalidate];
        _pulseTimer = nil;
    }
}

- (void)tickDragging {
    _phase += 0.012f;
    if (g_drag.autopilot) {
        CGFloat dx = g_drag.autopilotTarget.x - g_drag.autopilotPt.x;
        CGFloat dy = g_drag.autopilotTarget.y - g_drag.autopilotPt.y;
        if (g_drag.fastAbsorb) {
            CGFloat dist = dist2d(dx, dy);
            if (!g_drag.autopilotCaught) {
                if (dist <= 56.0) {
                    g_drag.autopilotCaught = YES;
                    g_drag.autopilotVel = CGPointZero;
                } else {
                    CGFloat ux = dx / dist;
                    CGFloat uy = dy / dist;
                    CGFloat grav = g_drag.autopilotMaxSpeed * ((dist < 220.0) ? 0.17 : 0.11);
                    g_drag.autopilotVel.x = g_drag.autopilotVel.x * 0.86 + ux * grav;
                    g_drag.autopilotVel.y = g_drag.autopilotVel.y * 0.86 + uy * grav;
                    CGFloat spd = dist2d(g_drag.autopilotVel.x, g_drag.autopilotVel.y);
                    if (spd > g_drag.autopilotMaxSpeed) {
                        CGFloat sc = g_drag.autopilotMaxSpeed / spd;
                        g_drag.autopilotVel.x *= sc;
                        g_drag.autopilotVel.y *= sc;
                        spd = g_drag.autopilotMaxSpeed;
                    }
                    if (spd >= dist || ((dx - g_drag.autopilotVel.x) * dx + (dy - g_drag.autopilotVel.y) * dy) <= 0.0) {
                        g_drag.autopilotCaught = YES;
                        g_drag.autopilotVel = CGPointZero;
                    } else {
                        g_drag.autopilotPt.x += g_drag.autopilotVel.x;
                        g_drag.autopilotPt.y += g_drag.autopilotVel.y;
                        NSRect vis = NSInsetRect(g_drag.hasCachedLayout ? g_drag.visibleFrame : main_visible_frame(), 12.0, 12.0);
                        g_drag.autopilotPt.x = fmax(NSMinX(vis), fmin(NSMaxX(vis), g_drag.autopilotPt.x));
                        g_drag.autopilotPt.y = fmax(NSMinY(vis), fmin(NSMaxY(vis), g_drag.autopilotPt.y));
                        apply_orb_slosh(g_drag.autopilotVel.x, g_drag.autopilotVel.y);
                    }
                }
            }
            if (g_drag.autopilotCaught) {
                g_drag.autopilotPt.x += dx * 0.32;
                g_drag.autopilotPt.y += dy * 0.32;
                apply_orb_slosh(dx * 0.32, dy * 0.32);
            }
        } else {
            g_drag.autopilotPt.x += dx * 0.22;
            g_drag.autopilotPt.y += dy * 0.22;
            apply_orb_slosh(dx * 0.22, dy * 0.22);
        }
        [g_hud_panel setFrameOrigin:NSMakePoint(g_drag.autopilotPt.x - 19.0, g_drag.autopilotPt.y - 19.0)];
        update_hotspots_for_point(g_drag.autopilotPt);
        BOOL allUnusedFaded = YES;
        for (int i = 0; i < 3; i++) {
            if (i != (int)g_hud_edge && g_hotspot_panels[i] && g_hotspot_panels[i].alphaValue >= 0.03) {
                allUnusedFaded = NO;
                break;
            }
        }
        if (dx * dx + dy * dy < 1.44 && allUnusedFaded && g_drag.hotspotGrow[(int)g_hud_edge] < 0.04 && g_drag.hotspotColor[(int)g_hud_edge] < 0.04) {
            reset_drag_physics();
            g_hud_panel.hasShadow = YES;
            NSRect hoverScreenFrame = hud_frame_for_mode(PulkCmdHudModeHover);
            apply_hud_mode(PulkCmdHudModeHover);
            BOOL mouseInside = NSPointInRect([NSEvent mouseLocation], NSInsetRect(hoverScreenFrame, -4.0, -4.0));
            if (mouseInside) {
                [self stopPulseTimer];
            } else {
                [self animateToMode:PulkCmdHudModeDocked resonateGlow:NO];
            }
            [g_hud_panel displayIfNeeded];
            hide_hotspot_panels();
            return;
        }
    } else if (CACurrentMediaTime() - g_drag.lastTime > 0.06) {
        g_drag.vel.x *= 0.72;
        g_drag.vel.y *= 0.72;
    }
    g_drag.orbSloshVel.x = (g_drag.orbSloshVel.x - g_drag.orbSlosh.x * 0.038) * 0.84;
    g_drag.orbSloshVel.y = (g_drag.orbSloshVel.y - g_drag.orbSlosh.y * 0.038) * 0.84;
    g_drag.orbSlosh.x = clamp_sym(g_drag.orbSlosh.x + g_drag.orbSloshVel.x, 1.0);
    g_drag.orbSlosh.y = clamp_sym(g_drag.orbSlosh.y + g_drag.orbSloshVel.y, 1.0);
    CGFloat prevNearestGrow = g_drag.hotspotGrow[(int)g_drag.nearestEdge];
    CGFloat prevNearestColor = g_drag.hotspotColor[(int)g_drag.nearestEdge];
    CGFloat prevDetach = g_drag.detach;
    g_drag.detach += (g_drag.detachTarget - g_drag.detach) * 0.24;
    if (fabs(g_drag.detachTarget - g_drag.detach) < 0.002) {
        g_drag.detach = g_drag.detachTarget;
    }
    for (int i = 0; i < 3; i++) {
        NSPanel *p = g_hotspot_panels[i];
        if (g_drag.autopilot) {
            if (i != (int)g_hud_edge && p && g_drag.hotspotGrow[i] <= -0.90) {
                p.alphaValue = (p.alphaValue * 0.78 < 0.01) ? 0.0 : (p.alphaValue * 0.78);
            }
        } else if (p && p.alphaValue < 1.0) {
            CGFloat a = p.alphaValue + (1.0 - p.alphaValue) * 0.24;
            p.alphaValue = (a > 0.98) ? 1.0 : a;
        }
        BOOL allowExpand = g_drag.autopilot || (i == (int)g_drag.originEdge) || (p && p.alphaValue >= 0.85);
        if (!allowExpand) continue;
        CGFloat step = (g_drag.autopilot && i != (int)g_hud_edge) ? 0.26 : 0.18;
        g_drag.hotspotGrow[i] += (g_drag.hotspotTargetGrow[i] - g_drag.hotspotGrow[i]) * step;
        g_drag.hotspotColor[i] += (g_drag.hotspotTargetColor[i] - g_drag.hotspotColor[i]) * step;
        if (fabs(g_drag.hotspotTargetGrow[i] - g_drag.hotspotGrow[i]) < 0.002) g_drag.hotspotGrow[i] = g_drag.hotspotTargetGrow[i];
        if (fabs(g_drag.hotspotTargetColor[i] - g_drag.hotspotColor[i]) < 0.002) g_drag.hotspotColor[i] = g_drag.hotspotTargetColor[i];
    }
    render_hotspots_batch(_phase, YES, NO, NO);
    CGFloat nearestColor = g_drag.hotspotColor[(int)g_drag.nearestEdge];
    if (fabs(g_drag.hotspotGrow[(int)g_drag.nearestEdge] - prevNearestGrow) > 0.0005 ||
        fabs(nearestColor - prevNearestColor) > 0.0005 ||
        fabs(g_drag.detach - prevDetach) > 0.0005) {
        sync_drag_glass();
        self.needsDisplay = YES;
    } else if (g_drag.detach > 0.01 && nearestColor > 0.005) {
        self.needsDisplay = YES;
    }
}

- (void)tickPulse {
    if (_drainLevel > 0.0f) {
        float drainStep = (self.edge == PulkCmdHudEdgeBottom) ? 0.0042f : 0.009f;
        _drainLevel = fmaxf(0.0f, _drainLevel - drainStep);
        self.needsDisplay = YES;
    }
    if (_animActive) {
        _phase += 0.024f;
        _animProgress += 0.065f;
        if (_animProgress >= 1.0f) {
            _animActive = NO;
            _animProgress = 1.0f;
            apply_hud_mode(_animTargetMode);
            if (_animTargetMode == PulkCmdHudModeHover ||
                (_animTargetMode == PulkCmdHudModeDocked && _drainLevel <= 0.0f)) {
                [self stopPulseTimer];
                if (_animTargetMode == PulkCmdHudModeDocked) {
                    [self resetLevels];
                }
            }
            return;
        }
        CGFloat t = ease_out_cubic((CGFloat)_animProgress);
        NSRect cur = NSMakeRect(
            _animFromFrame.origin.x + (_animToFrame.origin.x - _animFromFrame.origin.x) * t,
            _animFromFrame.origin.y + (_animToFrame.origin.y - _animFromFrame.origin.y) * t,
            _animFromFrame.size.width + (_animToFrame.size.width - _animFromFrame.size.width) * t,
            _animFromFrame.size.height + (_animToFrame.size.height - _animFromFrame.size.height) * t
        );
        _pillRect = cur;
        update_glass_layout(
            g_hud_glass,
            cur,
            _animFromRadius + (_animToRadius - _animFromRadius) * t,
            _animFromGlassAlpha + (_animToGlassAlpha - _animFromGlassAlpha) * t
        );
        self.needsDisplay = YES;
        if (self.mode != PulkCmdHudModeListening) {
            return;
        }
    }
    if (self.mode == PulkCmdHudModeDragging) {
        [self tickDragging];
        return;
    }
    if (self.mode == PulkCmdHudModeCopied) {
        _copiedProgress += 0.065f;
        if (_copiedProgress >= 1.0f) {
            _copiedProgress = 1.0f;
            [self stopPulseTimer];
        }
        self.needsDisplay = YES;
        return;
    }
    if (self.mode == PulkCmdHudModeDocked) {
        if (_drainLevel <= 0.0f) {
            [self stopPulseTimer];
            [self resetLevels];
        }
        return;
    }
    if (self.mode == PulkCmdHudModeTranscribing) {
        _phase += 0.012f;
        if ((++_transcribeTick & 1u) == 0u) {
            self.needsDisplay = YES;
        }
        return;
    }
    if (self.mode == PulkCmdHudModeListening) {
        os_unfair_lock_lock(&g_band_staging.lock);
        if (g_band_staging.dirty) {
            _targetLevel = g_band_staging.level;
            memcpy(_targetBands, g_band_staging.bands, sizeof(_targetBands));
            g_band_staging.dirty = NO;
        }
        os_unfair_lock_unlock(&g_band_staging.lock);
    }
    _phase += 0.036f;
    float decay = (self.edge == PulkCmdHudEdgeBottom) ? 0.075f : 0.11f;
    float rate = (_targetLevel > _smoothLevel) ? 0.65f : decay;
    _smoothLevel += (_targetLevel - _smoothLevel) * rate;
    if (_smoothLevel < 0.002f && _targetLevel < 0.002f) {
        _smoothLevel = 0.0f;
    }
    for (int i = 0; i < PULK_CMD_BAR_COUNT; i++) {
        float bRate = (_targetBands[i] > _levels[i]) ? 0.68f : 0.16f;
        _levels[i] += (_targetBands[i] - _levels[i]) * bRate;
        if (_levels[i] < 0.002f && _targetBands[i] < 0.002f) {
            _levels[i] = 0.0f;
        }
    }
    if (self.mode == PulkCmdHudModeListening) {
        BOOL anyActive = (_smoothLevel > 0.0f);
        for (int i = 0; i < PULK_CMD_BAR_COUNT && !anyActive; i++) {
            if (_levels[i] > 0.0f) anyActive = YES;
        }
        if (anyActive || _lastListeningActive) {
            _lastListeningActive = anyActive;
            self.needsDisplay = YES;
            // Update menubar waveform icon at 15 Hz (every 4th 60 Hz tick), or immediately on quiet transition.
            if (g_status_item && (!anyActive || ((++_menubarTick & 3u) == 0u))) {
                uint16_t qk = anyActive ? pulk_talking_quant_key(_levels, NULL, NULL, NULL) : 0u;
                if (!anyActive || qk != _lastMenubarQuantKey) {
                    _lastMenubarQuantKey = qk;
                    refresh_menubar_icon_on_main(anyActive ? _levels : NULL);
                }
            }
        }
    }
}

static NSRect hotspot_rect_for_edge_in_visible(PulkCmdHudEdge edge, NSRect visible) {
    if (edge == PulkCmdHudEdgeLeft) {
        return NSMakeRect(visible.origin.x + 6.0, visible.origin.y + (visible.size.height - PULK_FULL_LONG) * 0.5, PULK_FULL_SHORT, PULK_FULL_LONG);
    }
    if (edge == PulkCmdHudEdgeRight) {
        return NSMakeRect(NSMaxX(visible) - PULK_FULL_SHORT - 6.0, visible.origin.y + (visible.size.height - PULK_FULL_LONG) * 0.5, PULK_FULL_SHORT, PULK_FULL_LONG);
    }
    return NSMakeRect(visible.origin.x + (visible.size.width - PULK_FULL_LONG) * 0.5, visible.origin.y + 6.0, PULK_FULL_LONG, PULK_FULL_SHORT);
}

static NSPanel *make_overlay_panel(NSRect frame, NSWindowLevel level, BOOL ignoresMouse, BOOL hasShadow, NSView **outRoot) {
    NSPanel *p = [[NSPanel alloc]
        initWithContentRect:frame
                  styleMask:(NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel)
                    backing:NSBackingStoreBuffered
                      defer:NO];
    p.opaque = NO;
    p.backgroundColor = [NSColor clearColor];
    p.level = level;
    p.ignoresMouseEvents = ignoresMouse;
    p.hasShadow = hasShadow;
    NSView *root = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, frame.size.width, frame.size.height)];
    root.wantsLayer = YES;
    root.layer.backgroundColor = [NSColor clearColor].CGColor;
    p.contentView = root;
    if (outRoot) *outRoot = root;
    return p;
}

static void cache_drag_layout(void) {
    g_drag.visibleFrame = main_visible_frame();
    for (int i = 0; i < 3; i++) {
        g_drag.hotspotRects[i] = hotspot_rect_for_edge_in_visible((PulkCmdHudEdge)i, g_drag.visibleFrame);
    }
    g_drag.hasCachedLayout = YES;
}

static NSRect cached_hotspot_rect(PulkCmdHudEdge edge) {
    if (!g_drag.hasCachedLayout) {
        cache_drag_layout();
    }
    return g_drag.hotspotRects[(int)edge];
}

static NSRect pill_rect_from_full(NSRect fullR, PulkCmdHudEdge edge, CGFloat g) {
    CGFloat gc = clamp01(g);
    BOOL isHoriz = (fullR.size.width >= fullR.size.height);
    CGFloat slimW = isHoriz ? PULK_SLIM_LONG : PULK_SLIM_SHORT;
    CGFloat slimH = isHoriz ? PULK_SLIM_SHORT : PULK_SLIM_LONG;
    CGFloat pw = slimW + (fullR.size.width - slimW) * gc;
    CGFloat ph = slimH + (fullR.size.height - slimH) * gc;
    CGPoint off = edge_slim_offset(edge, 1.0 - gc);
    return NSMakeRect(NSMidX(fullR) + off.x - pw * 0.5, NSMidY(fullR) + off.y - ph * 0.5, pw, ph);
}

static void update_hotspots_for_point(NSPoint pt) {
    if (!g_drag.hasCachedLayout) {
        cache_drag_layout();
    }
    const NSRect *rects = g_drag.hotspotRects;
    PulkCmdHudEdge best = PulkCmdHudEdgeLeft;
    CGFloat bestDist = CGFLOAT_MAX;
    for (int i = 0; i < 3; i++) {
        CGFloat dx = pt.x - NSMidX(rects[i]);
        CGFloat dy = pt.y - NSMidY(rects[i]);
        CGFloat d = dx * dx + dy * dy;
        if (d < bestDist) {
            bestDist = d;
            best = (PulkCmdHudEdge)i;
        }
    }
    if (g_drag.autopilot) {
        best = g_hud_edge;
    }
    g_drag.nearestEdge = best;
    NSRect curBestR = pill_rect_from_full(rects[(int)best], best, g_drag.hotspotGrow[(int)best]);
    CGFloat logoDist = rounded_rect_distance(curBestR, pt);
    g_drag.detachTarget = smoothstep01((logoDist - 18.0) / 8.0);
    CGFloat slimOrigDist = rounded_rect_distance(pill_rect_from_full(rects[(int)g_drag.originEdge], g_drag.originEdge, 0.0), pt);
    if (!g_drag.originDetached && slimOrigDist >= 100.0) {
        g_drag.originDetached = YES;
    }
    CGFloat dragSpeed = dist2d(g_drag.vel.x, g_drag.vel.y);
    for (int i = 0; i < 3; i++) {
        NSPanel *p = g_hotspot_panels[i];
        if (!p) continue;
        NSRect r = rects[i];
        CGFloat dist = dist2d(pt.x - NSMidX(r), pt.y - NSMidY(r));
        BOOL isBest = (i == (int)best);
        CGFloat strength = fmax(0.28, 1.0 - dist / 380.0);
        if (isBest) strength = fmax(strength, 0.62);
        CGFloat slimEdgeDist = rounded_rect_distance(pill_rect_from_full(r, (PulkCmdHudEdge)i, 0.0), pt);
        if (i == (int)g_drag.originEdge && !g_drag.originDetached) {
            g_drag.hotspotTargetGrow[i] = smoothstep01((slimOrigDist - 44.0) / 56.0);
            g_drag.hotspotTargetColor[i] = smoothstep01((slimOrigDist - 12.0) / 44.0);
        } else if (g_drag.autopilot && i != (int)g_hud_edge) {
            g_drag.hotspotTargetGrow[i] = -1.0;
            g_drag.hotspotTargetColor[i] = 0.0;
        } else if (g_drag.autopilot && g_drag.fastAbsorb && i == (int)g_hud_edge) {
            CGFloat targetDist = dist2d(pt.x - g_drag.autopilotTarget.x, pt.y - g_drag.autopilotTarget.y);
            CGFloat val = (targetDist > 14.0) ? 1.0 : 0.0;
            g_drag.hotspotTargetGrow[i] = val;
            g_drag.hotspotTargetColor[i] = val;
        } else if (!g_drag.autopilot && dragSpeed > 240.0) {
            g_drag.hotspotTargetGrow[i] = 1.0;
            g_drag.hotspotTargetColor[i] = 1.0;
        } else {
            CGFloat smoothT = smoothstep01((slimEdgeDist - 12.0) / 44.0);
            g_drag.hotspotTargetGrow[i] = smoothT;
            g_drag.hotspotTargetColor[i] = smoothT;
        }
        PulkCmdHotspotView *hv = g_hotspot_views[i];
        if (!hv) continue;
        hv.magnetPoint = NSMakePoint(pt.x - p.frame.origin.x, pt.y - p.frame.origin.y);
        hv.magnetStrength = strength;
        hv.growFactor = g_drag.hotspotGrow[i];
        hv.colorMix = g_drag.hotspotColor[i];
    }
}

- (void)mouseDown:(NSEvent *)event {
    (void)event;
    if (g_drag.autopilot) {
        g_drag.autopilot = NO;
        g_drag.detach = 0.0;
        g_drag.detachTarget = 0.0;
        for (int i = 0; i < 3; i++) {
            if (g_hotspot_panels[i]) {
                g_hotspot_panels[i].alphaValue = 1.0;
            }
        }
    }
    if (self.mode == PulkCmdHudModeListening || self.mode == PulkCmdHudModeTranscribing) {
        return;
    }
    _dragPending = YES;
    _dragOrigin = [NSEvent mouseLocation];
}

- (void)mouseDragged:(NSEvent *)event {
    (void)event;
    NSPoint pt = [NSEvent mouseLocation];
    if (self.mode != PulkCmdHudModeDragging) {
        if (!_dragPending) {
            return;
        }
        CGFloat dx = pt.x - _dragOrigin.x;
        CGFloat dy = pt.y - _dragOrigin.y;
        if (dx * dx + dy * dy < 16.0) {
            return;
        }
        _dragPending = NO;
        _animActive = NO;
        reset_drag_physics();
        cache_drag_layout();
        g_drag.originEdge = g_hud_edge;
        g_drag.originDetached = NO;
        g_drag.lastTime = CACurrentMediaTime();
        g_drag.lastPt = pt;
        g_drag.hasLastPt = YES;
        // Start all 3 pills collapsed (grow=0, color=0) so target pills smoothly grow + colorize
        // out of the collapsed pill instead of popping in at full size, while origin stays collapsed until pulled.
        for (int i = 0; i < 3; i++) {
            CGFloat initGrow = (i == (int)g_drag.originEdge) ? 0.0 : -1.0;
            g_drag.hotspotGrow[i] = initGrow;
            g_drag.hotspotTargetGrow[i] = initGrow;
            g_drag.hotspotColor[i] = 0.0;
            g_drag.hotspotTargetColor[i] = 0.0;
        }
        for (int i = 0; i < 3; i++) {
            NSRect r = NSInsetRect(g_drag.hotspotRects[i], -PULK_HOTSPOT_PAD, -PULK_HOTSPOT_PAD);
            if (!g_hotspot_panels[i]) {
                NSView *root = nil;
                NSPanel *p = make_overlay_panel(r, NSFloatingWindowLevel, YES, NO, &root);
                PulkCmdHotspotView *hv = [[PulkCmdHotspotView alloc] initWithFrame:NSMakeRect(0, 0, r.size.width, r.size.height)];
                hv.edge = (PulkCmdHudEdge)i;
                [root addSubview:hv];
                g_hotspot_panels[i] = p;
                g_hotspot_views[i] = hv;
            }
            [g_hotspot_panels[i] setFrame:r display:NO];
            g_hotspot_panels[i].alphaValue = (i == (int)g_drag.originEdge) ? 1.0 : 0.0;
            g_hotspot_panels[i].contentView.frame = NSMakeRect(0, 0, r.size.width, r.size.height);
            g_hotspot_views[i].frame = NSMakeRect(0, 0, r.size.width, r.size.height);
            g_hotspot_views[i].growFactor = g_drag.hotspotGrow[i];
            g_hotspot_views[i].colorMix = 0.0;
            g_hotspot_views[i].phase = _phase;
        }
        update_hotspots_for_point(pt);
        // Pre-render the collapsed-pill frame (grow=0, color=0) into each CAMetalLayer and wait
        // before showing the panels so repeat drags never flash a stale full-size texture on frame 0.
        BOOL preRendered = render_hotspots_batch(_phase, NO, YES, YES);
        for (int i = 0; i < 3; i++) {
            [g_hotspot_panels[i] orderFrontRegardless];
        }
        [g_hud_panel orderFrontRegardless];
        g_hud_view.mode = PulkCmdHudModeDragging;
        g_hud_view.pillRect = NSMakeRect(0.0, 0.0, 38.0, 38.0);
        [g_hud_panel setFrame:NSMakeRect(pt.x - 19.0, pt.y - 19.0, 38.0, 38.0) display:NO];
        g_hud_panel.contentView.frame = NSMakeRect(0.0, 0.0, 38.0, 38.0);
        update_glass_layout(g_hud_glass, NSMakeRect(6.0, 6.0, 26.0, 26.0), 13.0, 0.0);
        g_hud_view.frame = NSMakeRect(0, 0, 38.0, 38.0);
        [g_hud_view startPulseTimer];
        if (!preRendered) {
            render_hotspots_batch(_phase, NO, NO, NO);
        }
        return;
    }
    double now = CACurrentMediaTime();
    if (g_drag.hasLastPt) {
        CGFloat mdx = pt.x - g_drag.lastPt.x;
        CGFloat mdy = pt.y - g_drag.lastPt.y;
        double dt = now - g_drag.lastTime;
        if (dt > 0.001 && dt < 0.12) {
            g_drag.vel.x = g_drag.vel.x * 0.55 + (mdx / dt) * 0.45;
            g_drag.vel.y = g_drag.vel.y * 0.55 + (mdy / dt) * 0.45;
        } else if (dt >= 0.12) {
            g_drag.vel = CGPointZero;
        }
        apply_orb_slosh(mdx, mdy);
    }
    g_drag.lastTime = now;
    g_drag.lastPt = pt;
    g_drag.hasLastPt = YES;
    [g_hud_panel setFrameOrigin:NSMakePoint(pt.x - 19.0, pt.y - 19.0)];
    update_hotspots_for_point(pt);
}

- (void)mouseUp:(NSEvent *)event {
    (void)event;
    _dragPending = NO;
    if (self.mode != PulkCmdHudModeDragging) {
        if (g_history && g_history.count > 0) {
            pasteboard_set_string(g_history[0]);
            _animActive = NO;
            apply_hud_mode(PulkCmdHudModeCopied);
            _copiedProgress = 0.0f;
            [self startPulseTimer];
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1.1 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
                if (g_hud_view && g_hud_view.mode == PulkCmdHudModeCopied) {
                    apply_hud_mode(PulkCmdHudModeDocked);
                }
            });
        }
        return;
    }
    NSRect curFrame = g_hud_panel.frame;
    NSPoint curPt = NSMakePoint(NSMidX(curFrame), NSMidY(curFrame));
    BOOL freshVel = (CACurrentMediaTime() - g_drag.lastTime) < 0.09;
    CGFloat speed = freshVel ? dist2d(g_drag.vel.x, g_drag.vel.y) : 0.0;
    PulkCmdHudEdge targetEdge = g_drag.nearestEdge;

    if (speed >= 150.0) {
        CGFloat ux = g_drag.vel.x / speed;
        CGFloat uy = g_drag.vel.y / speed;
        NSRect origR = cached_hotspot_rect(g_drag.originEdge);
        CGFloat ox = NSMidX(origR) - curPt.x;
        CGFloat oy = NSMidY(origR) - curPt.y;
        CGFloat od = dist2d(ox, oy);
        CGFloat originDot = (od > 1.0) ? (ux * ox + uy * oy) / od : -1.0;

        if (originDot < 0.2) {
            CGFloat bestDot = -2.0;
            for (int i = 0; i < 3; i++) {
                if (i == (int)g_drag.originEdge) continue;
                NSRect hr = cached_hotspot_rect((PulkCmdHudEdge)i);
                CGFloat ex = NSMidX(hr) - curPt.x;
                CGFloat ey = NSMidY(hr) - curPt.y;
                CGFloat ed = dist2d(ex, ey);
                if (ed > 1.0) {
                    CGFloat dot = (ux * ex + uy * ey) / ed;
                    if (dot > bestDot) {
                        bestDot = dot;
                        targetEdge = (PulkCmdHudEdge)i;
                    }
                }
            }
            g_drag.fastAbsorb = YES;
            CGFloat throwNorm = clamp01((speed - 150.0) / 1400.0);
            g_drag.autopilotMaxSpeed = 13.0 + 31.0 * throwNorm;
            CGFloat minLaunch = 9.0 + 18.0 * throwNorm;
            CGFloat vx = clamp_sym(g_drag.vel.x / 60.0, g_drag.autopilotMaxSpeed);
            CGFloat vy = clamp_sym(g_drag.vel.y / 60.0, g_drag.autopilotMaxSpeed);
            if (vx * vx + vy * vy < minLaunch * minLaunch) {
                vx = ux * minLaunch;
                vy = uy * minLaunch;
            }
            g_drag.autopilotVel = CGPointMake(vx, vy);
        } else {
            g_drag.fastAbsorb = YES;
            g_drag.autopilotVel = CGPointMake(clamp_sym(g_drag.vel.x / 60.0, 46.0), clamp_sym(g_drag.vel.y / 60.0, 46.0));
        }
    } else if (g_drag.hotspotGrow[(int)targetEdge] > 0.55) {
        g_drag.fastAbsorb = YES;
        g_drag.autopilotVel = CGPointZero;
    } else {
        g_drag.fastAbsorb = NO;
        g_drag.autopilotVel = CGPointZero;
    }

    g_hud_edge = targetEdge;
    pulk_cmd_config_set_hud_edge((int32_t)g_hud_edge);
    NSRect hoverFrame = hud_frame_for_mode(PulkCmdHudModeHover);
    g_drag.autopilotTarget = NSMakePoint(NSMidX(hoverFrame), NSMidY(hoverFrame));
    g_drag.autopilotPt = curPt;
    g_drag.autopilotCaught = NO;
    g_drag.autopilot = YES;
    [self startPulseTimer];
}

- (void)resetLevels {
    os_unfair_lock_lock(&g_band_staging.lock);
    g_band_staging.level = 0.0f;
    memset(g_band_staging.bands, 0, sizeof(g_band_staging.bands));
    g_band_staging.dirty = NO;
    os_unfair_lock_unlock(&g_band_staging.lock);

    for (int i = 0; i < PULK_CMD_BAR_COUNT; i++) {
        _levels[i] = 0.0f;
        _targetBands[i] = 0.0f;
    }
    _lastMenubarQuantKey = 0xFFFFu;
    _targetLevel = 0.0f;
    _smoothLevel = 0.0f;
    _phase = 0.0f;
    self.needsDisplay = YES;
}

static NSString *L(NSString *key);

static CGColorSpaceRef shared_srgb_colorspace(void) {
    static CGColorSpaceRef cs = NULL;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        cs = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
        if (!cs) cs = shared_rgb_colorspace();
    });
    return cs;
}

static inline CGPathRef make_rounded_rect_path(CGRect rect, CGFloat radius) {
    CGFloat r = fmin(fmax(0.0, radius), fmin(rect.size.width, rect.size.height) * 0.5);
    return CGPathCreateWithRoundedRect(rect, r, r, NULL);
}

static void clip_rounded_rect(CGContextRef ctx, CGRect rect, CGFloat radius) {
    CGPathRef path = make_rounded_rect_path(rect, radius);
    CGContextAddPath(ctx, path);
    CGContextClip(ctx);
    CGPathRelease(path);
}

static void clip_rounded_border_stroke(CGContextRef ctx, CGRect rect, CGFloat radius, CGFloat inset, CGFloat lineWidth) {
    CGRect insetRect = CGRectInset(rect, inset, inset);
    CGPathRef borderPath = make_rounded_rect_path(insetRect, fmax(1.0, radius - inset));
    CGContextAddPath(ctx, borderPath);
    CGContextSetLineWidth(ctx, lineWidth);
    CGContextReplacePathWithStrokedPath(ctx);
    CGContextClip(ctx);
    CGPathRelease(borderPath);
}

static void draw_pill_bg_cg(
    CGContextRef ctx,
    CGRect bounds,
    CGFloat radius,
    BOOL srgb,
    CGFloat fr, CGFloat fg, CGFloat fb, CGFloat fa,
    CGFloat sr, CGFloat sg, CGFloat sb, CGFloat sa
) {
    if (!ctx) return;
    CGColorSpaceRef cs = srgb ? shared_srgb_colorspace() : shared_rgb_colorspace();
    CGFloat fillComps[4] = { fr, fg, fb, fa };
    CGFloat strokeComps[4] = { sr, sg, sb, sa };
    CGPathRef path = make_rounded_rect_path(bounds, radius);
    CGContextSaveGState(ctx);
    CGContextSetFillColorSpace(ctx, cs);
    CGContextSetFillColor(ctx, fillComps);
    CGContextAddPath(ctx, path);
    CGContextFillPath(ctx);
    CGContextSetStrokeColorSpace(ctx, cs);
    CGContextSetStrokeColor(ctx, strokeComps);
    CGContextSetLineWidth(ctx, 1.0);
    CGContextAddPath(ctx, path);
    CGContextStrokePath(ctx);
    CGContextRestoreGState(ctx);
    CGPathRelease(path);
}

static CGGradientRef shared_oilslick_gradient(void) {
    static CGGradientRef s_grad = NULL;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        CGFloat cols[20] = {
            0.13, 0.72, 0.81, 1.0,
            0.49, 0.36, 1.00, 0.92,
            0.90, 0.29, 0.50, 0.88,
            0.96, 0.72, 0.34, 0.85,
            0.18, 0.85, 0.65, 1.0
        };
        CGFloat locs[5] = { 0.0, 0.25, 0.50, 0.75, 1.0 };
        s_grad = CGGradientCreateWithColorComponents(shared_rgb_colorspace(), cols, locs, 5);
    });
    return s_grad;
}

static CGGradientRef create_fade_gradient(CGColorSpaceRef cs, CGFloat r, CGFloat g, CGFloat b, CGFloat a0) {
    CGFloat cols[8] = { r, g, b, a0, r, g, b, 0.0 };
    return CGGradientCreateWithColorComponents(cs, cols, NULL, 2);
}

static CGGradientRef shared_hover_sheen_gradient(void) {
    static CGGradientRef s_grad = NULL;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        s_grad = create_fade_gradient(shared_rgb_colorspace(), 1.0, 1.0, 1.0, 0.14);
    });
    return s_grad;
}

static CGGradientRef shared_hover_amb_gradient(void) {
    static CGGradientRef s_grad = NULL;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        s_grad = create_fade_gradient(shared_rgb_colorspace(), 0.18, 0.72, 0.98, 0.18);
    });
    return s_grad;
}

static void draw_hover_sheen_and_amb(CGContextRef ctx, CGRect bounds, CGFloat radius, CGFloat alpha) {
    if (!ctx || alpha <= 0.01) return;
    CGContextSaveGState(ctx);
    clip_rounded_rect(ctx, bounds, radius);
    CGContextSetAlpha(ctx, alpha);
    CGFloat cx = CGRectGetMidX(bounds);
    CGContextDrawLinearGradient(ctx, shared_hover_sheen_gradient(), CGPointMake(cx, bounds.size.height), CGPointMake(cx, bounds.size.height * 0.55), 0);
    CGContextDrawLinearGradient(ctx, shared_hover_amb_gradient(), CGPointMake(cx, 0.0), CGPointMake(cx, bounds.size.height * 0.55), 0);
    CGContextRestoreGState(ctx);
}

static void draw_voice_glow_orbit(
    CGContextRef ctx,
    CGRect bounds,
    CGFloat radius,
    float phase,
    CGFloat intensity,
    BOOL isProcessing,
    const float *levels
) {
    if (!ctx || intensity <= 0.002) return;

    CGColorSpaceRef cs = shared_rgb_colorspace();
    CGFloat cx = CGRectGetMidX(bounds);

    if (!isProcessing && levels != NULL) {
        // Listening: Soft atmospheric radial lobes rising from the bottom (no sharp linear edges)
        CGFloat e = clamp01(intensity);
        CGFloat fade = smoothstep01(e / 0.16);
        CGFloat tMid = smoothstep01((e - 0.20) / 0.45);
        CGFloat tHot = smoothstep01((e - 0.45) / 0.43);

        const struct { float baseX, fx, fy, px, py; CGFloat r, g, b, a; } lobes[6] = {
            { 0.12f, 0.9f, 1.2f, 0.0f, 0.8f, 0.14, 0.56, 1.00, 0.58 },
            { 0.28f, 1.1f, 0.9f, 1.2f, 1.9f, 0.14, 0.90, 0.76, 0.62 },
            { 0.44f, 0.8f, 1.3f, 2.3f, 0.5f, 0.14 + (0.68 - 0.14) * tMid, 0.90 + (0.24 - 0.90) * tMid, 0.76 + (1.00 - 0.76) * tMid, 0.64 },
            { 0.60f, 1.0f, 1.1f, 3.4f, 2.7f, 0.22 + (1.00 - 0.22) * tMid, 0.74 + (0.24 - 0.74) * tMid, 1.00 + (0.68 - 1.00) * tMid, 0.60 },
            { 0.76f, 0.7f, 1.4f, 4.5f, 1.3f, 0.24 + (1.00 - 0.24) * tHot, 0.94 + (0.82 - 0.94) * tHot, 0.76 + (0.22 - 0.76) * tHot, 0.54 },
            { 0.90f, 1.2f, 0.8f, 5.4f, 3.1f, 0.14 + (0.68 - 0.14) * tMid, 0.72 + (0.24 - 0.72) * tMid, 1.00, 0.54 },
        };

        CGPoint anchors[6];
        CGFloat reaches[6];
        CGFloat alphas[6];
        CGFloat maxReach = bounds.size.height * (0.30 + 0.95 * e);
        for (int i = 0; i < 6; i++) {
            CGFloat x = bounds.size.width * (CGFloat)(lobes[i].baseX + 0.08f * sinf(phase * lobes[i].fx + lobes[i].px));
            CGFloat mod = 0.70 + 0.30 * (CGFloat)sinf(phase * lobes[i].fy + lobes[i].py);
            anchors[i] = CGPointMake(x, 0.0);
            reaches[i] = 6.0 + maxReach * mod;
            alphas[i] = fmin(1.0, lobes[i].a * (0.35 + 0.65 * e) * fade * mod);
        }

        CGGradientRef grads[6] = { NULL };
        static CGGradientRef s_fixedGrads[2] = { NULL, NULL };
        static CGGradientRef s_dynGrads[4] = { NULL, NULL, NULL, NULL };
        static int s_lastMidQ = -1;
        static int s_lastHotQ = -1;
        static dispatch_once_t onceLobes;
        dispatch_once(&onceLobes, ^{
            s_fixedGrads[0] = create_fade_gradient(cs, 0.14, 0.56, 1.00, 1.0);
            s_fixedGrads[1] = create_fade_gradient(cs, 0.14, 0.90, 0.76, 1.0);
        });
        grads[0] = s_fixedGrads[0];
        grads[1] = s_fixedGrads[1];
        int midQ = (int)(tMid * 64.0 + 0.5);
        int hotQ = (int)(tHot * 64.0 + 0.5);
        if (midQ != s_lastMidQ) {
            s_lastMidQ = midQ;
            static const int kMidIdx[3] = { 0, 1, 3 };
            for (int j = 0; j < 3; j++) {
                int k = kMidIdx[j];
                if (s_dynGrads[k]) {
                    CGGradientRelease(s_dynGrads[k]);
                    s_dynGrads[k] = NULL;
                }
                int i = 2 + k;
                s_dynGrads[k] = create_fade_gradient(cs, lobes[i].r, lobes[i].g, lobes[i].b, 1.0);
            }
        }
        if (hotQ != s_lastHotQ) {
            s_lastHotQ = hotQ;
            if (s_dynGrads[2]) {
                CGGradientRelease(s_dynGrads[2]);
                s_dynGrads[2] = NULL;
            }
            s_dynGrads[2] = create_fade_gradient(cs, lobes[4].r, lobes[4].g, lobes[4].b, 1.0);
        }
        for (int k = 0; k < 4; k++) {
            grads[2 + k] = s_dynGrads[k];
        }

        CGContextSaveGState(ctx);
        clip_rounded_rect(ctx, bounds, radius);
        CGContextSetBlendMode(ctx, kCGBlendModeScreen);
        for (int i = 0; i < 6; i++) {
            if (alphas[i] <= 0.01 || !grads[i]) continue;
            CGContextSetAlpha(ctx, alphas[i]);
            CGContextDrawRadialGradient(ctx, grads[i], anchors[i], 0.0, anchors[i], reaches[i], 0);
        }
        CGContextRestoreGState(ctx);

        CGContextSaveGState(ctx);
        clip_rounded_border_stroke(ctx, bounds, radius, 0.75, 2.0);
        CGContextSetBlendMode(ctx, kCGBlendModeScreen);
        for (int i = 0; i < 6; i++) {
            if (alphas[i] <= 0.01 || !grads[i]) continue;
            CGContextSetAlpha(ctx, fmin(1.0, alphas[i] * 1.25));
            CGContextDrawRadialGradient(ctx, grads[i], anchors[i], 0.0, anchors[i], reaches[i] * 0.85, 0);
        }
        CGContextRestoreGState(ctx);
        return;
    }

    // Thinking: Subtle, slow swirling gasoline-on-water iridescent sheen inside the thin collapsed line
    CGFloat cy = CGRectGetMidY(bounds);
    BOOL isHoriz = (bounds.size.width > bounds.size.height);
    CGFloat longDim = isHoriz ? bounds.size.width : bounds.size.height;
    CGFloat shortDim = isHoriz ? bounds.size.height : bounds.size.width;
    CGFloat shift = 0.14 * (CGFloat)sinf(phase * 0.35f) * longDim;
    CGPoint gStart = isHoriz ? CGPointMake(-shift, cy) : CGPointMake(cx, -shift);
    CGPoint gEnd   = isHoriz ? CGPointMake(longDim - shift, cy) : CGPointMake(cx, longDim - shift);

    CGGradientRef oilGrad = shared_oilslick_gradient();

    CGContextSaveGState(ctx);
    clip_rounded_rect(ctx, bounds, radius);
    CGContextSetBlendMode(ctx, kCGBlendModeNormal);
    CGContextSetAlpha(ctx, 0.18 * intensity);
    CGContextDrawLinearGradient(ctx, oilGrad, gStart, gEnd, kCGGradientDrawsBeforeStartLocation | kCGGradientDrawsAfterEndLocation);
    CGContextSetAlpha(ctx, 1.0);

    // 5 slow-drifting thin-film interference slicks
    static CGGradientRef s_slickGrads[5] = { NULL };
    static dispatch_once_t onceSlick;
    dispatch_once(&onceSlick, ^{
        const CGFloat slickRGB[5][3] = {
            { 0.13, 0.72, 0.81 },
            { 0.49, 0.36, 1.00 },
            { 0.90, 0.29, 0.50 },
            { 0.96, 0.72, 0.34 },
            { 0.18, 0.85, 0.65 },
        };
        for (int i = 0; i < 5; i++) {
            s_slickGrads[i] = create_fade_gradient(cs, slickRGB[i][0], slickRGB[i][1], slickRGB[i][2], 1.0);
        }
    });
    const struct { float baseU, fu, fv, pu, pv; CGFloat a, radFrac; } slicks[5] = {
        { 0.14f, 0.42f, 0.57f, 0.0f, 0.8f, 0.26, 0.44 },
        { 0.34f, 0.57f, 0.33f, 1.4f, 2.1f, 0.28, 0.46 },
        { 0.54f, 0.33f, 0.65f, 2.7f, 0.5f, 0.24, 0.42 },
        { 0.74f, 0.65f, 0.48f, 4.1f, 1.9f, 0.22, 0.36 },
        { 0.90f, 0.48f, 0.42f, 5.2f, 3.3f, 0.25, 0.48 },
    };
    CGContextSetBlendMode(ctx, kCGBlendModeScreen);
    for (int i = 0; i < 5; i++) {
        CGFloat u = (CGFloat)(slicks[i].baseU + 0.16f * sinf(phase * slicks[i].fu + slicks[i].pu));
        CGFloat v = 0.5 + 0.28 * (CGFloat)sinf(phase * slicks[i].fv + slicks[i].pv);
        CGPoint pt = isHoriz
            ? CGPointMake(u * longDim, v * shortDim)
            : CGPointMake(v * shortDim, u * longDim);
        CGFloat mod = 0.72 + 0.28 * (CGFloat)sinf(phase * (slicks[i].fu + 0.15f) + slicks[i].pv);
        CGContextSetAlpha(ctx, slicks[i].a * intensity * mod);
        CGContextDrawRadialGradient(ctx, s_slickGrads[i], pt, 0.0, pt, longDim * slicks[i].radFrac, 0);
    }
    CGContextRestoreGState(ctx);

    CGContextSaveGState(ctx);
    clip_rounded_border_stroke(ctx, bounds, radius, 0.5, 1.0);
    CGContextSetAlpha(ctx, 0.34 * intensity);
    CGContextDrawLinearGradient(ctx, oilGrad, gStart, gEnd, kCGGradientDrawsBeforeStartLocation | kCGGradientDrawsAfterEndLocation);
    CGContextRestoreGState(ctx);
}

static void add_pulk_icon_bars_cg(CGMutablePathRef path, CGFloat ox, CGFloat oy, CGFloat s, CGFloat b1, CGFloat b2, CGFloat b3) {
    CGFloat r = 1.0 * s;
    const CGFloat xs[3] = { 3.6, 7.6, 11.6 };
    const CGFloat bs[3] = { b1, b2, b3 };
    for (int i = 0; i < 3; i++) {
        CGRect rect = CGRectMake(ox + xs[i] * s, oy + (12.0 - bs[i] * 0.5) * s, 2.0 * s, bs[i] * s);
        CGFloat rr = fmin(r, fmin(rect.size.width, rect.size.height) * 0.5);
        CGPathAddRoundedRect(path, NULL, rect, rr, rr);
    }
}

static void add_pulk_icon_nib_cg(CGMutablePathRef path, CGFloat ox, CGFloat oy, CGFloat s) {
    CGPathMoveToPoint(path, NULL, ox + 13.0 * s, oy + 4.0 * s);
    CGPathAddLineToPoint(path, NULL, ox + 16.5 * s, oy + 4.0 * s);
    CGPathAddLineToPoint(path, NULL, ox + 21.0 * s, oy + 20.0 * s);
    CGPathAddLineToPoint(path, NULL, ox + 17.5 * s, oy + 20.0 * s);
    CGPathCloseSubpath(path);
}

static CGPathRef shared_pulk_nib_unit_path(void) {
    static CGPathRef s_nib = NULL;
    static dispatch_once_t onceNib;
    dispatch_once(&onceNib, ^{
        CGMutablePathRef m = CGPathCreateMutable();
        add_pulk_icon_nib_cg(m, 0.0, 0.0, 1.0);
        s_nib = m;
    });
    return s_nib;
}

static void draw_pulk_icon_etched_cg(CGContextRef ctx, CGFloat ox, CGFloat oy, CGFloat size, CGFloat alpha) {
    if (!ctx || alpha <= 0.02 || size <= 0.0) return;
    static CGPathRef s_glyphUnit = NULL;
    static dispatch_once_t onceGlyphUnit;
    dispatch_once(&onceGlyphUnit, ^{
        CGMutablePathRef m = CGPathCreateMutable();
        add_pulk_icon_bars_cg(m, 0.0, 0.0, 1.0, 5.4, 9.6, 6.8);
        add_pulk_icon_nib_cg(m, 0.0, 0.0, 1.0);
        s_glyphUnit = m;
    });

    CGFloat s = size / 24.0;
    CGContextSaveGState(ctx);
    CGContextTranslateCTM(ctx, ox, oy);

    CGContextSaveGState(ctx);
    CGContextTranslateCTM(ctx, 0.0, -0.8);
    CGContextScaleCTM(ctx, s, s);
    CGContextSetGrayFillColor(ctx, 0.0, 0.42 * alpha);
    CGContextAddPath(ctx, s_glyphUnit);
    CGContextFillPath(ctx);
    CGContextRestoreGState(ctx);

    CGContextScaleCTM(ctx, s, s);
    CGContextSetGrayFillColor(ctx, 1.0, 0.84 * alpha);
    CGContextAddPath(ctx, s_glyphUnit);
    CGContextFillPath(ctx);
    CGContextSetGrayStrokeColor(ctx, 1.0, 0.45 * alpha);
    CGContextSetLineWidth(ctx, 0.5 / s);
    CGContextAddPath(ctx, s_glyphUnit);
    CGContextStrokePath(ctx);

    CGContextRestoreGState(ctx);
}

static void draw_pulk_icon_cg(
    CGContextRef ctx,
    CGFloat ox,
    CGFloat oy,
    CGFloat size,
    CGFloat br, CGFloat bg, CGFloat bb,
    CGFloat b1, CGFloat b2, CGFloat b3
) {
    if (!ctx || size <= 0.0) return;
    CGFloat s = size / 24.0;
    CGMutablePathRef bars = CGPathCreateMutable();
    add_pulk_icon_bars_cg(bars, ox, oy, s, b1, b2, b3);
    CGContextSetRGBFillColor(ctx, br, bg, bb, 1.0);
    CGContextAddPath(ctx, bars);
    CGContextFillPath(ctx);
    CGPathRelease(bars);

    CGContextSaveGState(ctx);
    CGContextTranslateCTM(ctx, ox, oy);
    CGContextScaleCTM(ctx, s, s);
    CGPathRef nib = shared_pulk_nib_unit_path();
    CGContextSaveGState(ctx);
    CGContextSetBlendMode(ctx, kCGBlendModeClear);
    CGContextSetLineWidth(ctx, 1.2);
    CGContextSetLineJoin(ctx, kCGLineJoinRound);
    CGContextAddPath(ctx, nib);
    CGContextStrokePath(ctx);
    CGContextAddPath(ctx, nib);
    CGContextFillPath(ctx);
    CGContextRestoreGState(ctx);
    CGContextSetRGBFillColor(ctx, 0.23, 0.51, 0.96, 1.0);
    CGContextAddPath(ctx, nib);
    CGContextFillPath(ctx);
    CGContextRestoreGState(ctx);
}

static void draw_linear_grad_in_pill_and_border(
    CGContextRef ctx,
    CGRect bounds,
    CGFloat radius,
    CGGradientRef grad,
    CGPoint startPt,
    CGPoint endPt,
    CGFloat alpha,
    CGFloat borderInset,
    CGFloat borderWidth,
    CGGradientDrawingOptions opts
) {
    CGContextSaveGState(ctx);
    clip_rounded_rect(ctx, bounds, radius);
    CGContextSetAlpha(ctx, alpha);
    CGContextDrawLinearGradient(ctx, grad, startPt, endPt, opts);
    CGContextRestoreGState(ctx);

    CGContextSaveGState(ctx);
    clip_rounded_border_stroke(ctx, bounds, radius, borderInset, borderWidth);
    CGContextSetAlpha(ctx, alpha);
    CGContextDrawLinearGradient(ctx, grad, startPt, endPt, opts);
    CGContextRestoreGState(ctx);
}

static void draw_draining_glow(CGContextRef ctx, CGRect bounds, CGFloat radius, CGFloat drain) {
    if (!ctx || drain <= 0.01) return;
    static CGGradientRef s_drainGrad = NULL;
    static dispatch_once_t onceDrain;
    dispatch_once(&onceDrain, ^{
        CGColorSpaceRef cs = shared_rgb_colorspace();
        CGFloat cols[20] = {
            0.14, 0.56, 1.00, 1.00,
            0.14, 0.90, 0.76, 0.90,
            0.68, 0.24, 1.00, 0.80,
            1.00, 0.24, 0.68, 0.65,
            1.00, 0.80, 0.22, 0.00
        };
        CGFloat locs[5] = { 0.0, 0.30, 0.58, 0.82, 1.0 };
        s_drainGrad = CGGradientCreateWithColorComponents(cs, cols, locs, 5);
    });
    CGFloat cx = CGRectGetMidX(bounds);
    CGFloat drop = (1.0 - drain) * bounds.size.height * 1.15;
    CGPoint startPt = CGPointMake(cx, -drop);
    CGPoint endPt = CGPointMake(cx, bounds.size.height - drop);
    CGFloat a = 0.85 * pow(drain, 1.35);
    draw_linear_grad_in_pill_and_border(ctx, bounds, radius, s_drainGrad, startPt, endPt, a, 0.75, 1.8, 0);
}

static void draw_dragging_orb_cg(CGContextRef ctx, CGRect bounds, float phase) {
    CGFloat d = g_drag.detach;
    CGFloat cs = drag_circle_scale();
    if (d > 0.01) {
        CGFloat curDiam = 26.0 + 12.0 * cs;
        CGFloat inset = (bounds.size.width - curDiam) * 0.5;
        CGRect circleRect = CGRectMake(inset, inset, curDiam, curDiam);
        CGFloat cr = curDiam * 0.5;
        CGFloat cm = clamp01(g_drag.hotspotColor[(int)g_drag.nearestEdge]);
        draw_pill_bg_cg(
            ctx, circleRect, cr, YES,
            0.44, 0.45, 0.48, 0.96 * d,
            1.0, 1.0, 1.0, 0.22 * d * (1.0 - cm)
        );
        CGFloat boost = 0.96 * d * cm;
        if (ctx && boost > 0.005) {
            static CGGradientRef s_bodyGrad = NULL;
            static CGGradientRef s_lobeWarm = NULL;
            static CGGradientRef s_lobeCool = NULL;
            static dispatch_once_t onceBody;
            dispatch_once(&onceBody, ^{
                CGColorSpaceRef rgb = shared_rgb_colorspace();
                CGFloat bodyCols[20] = {
                    0.22, 0.62, 1.00, 1.00,
                    0.14, 0.90, 0.76, 1.00,
                    0.68, 0.24, 1.00, 1.00,
                    1.00, 0.24, 0.68, 1.00,
                    1.00, 0.80, 0.22, 1.00
                };
                CGFloat bodyLocs[5] = { 0.0, 0.25, 0.55, 0.80, 1.0 };
                s_bodyGrad = CGGradientCreateWithColorComponents(rgb, bodyCols, bodyLocs, 5);

                s_lobeWarm = create_fade_gradient(rgb, 1.00, 0.28, 0.72, 1.0);
                s_lobeCool = create_fade_gradient(rgb, 0.14, 0.86, 0.88, 1.0);
            });
            CGFloat cx = CGRectGetMidX(circleRect);
            CGFloat cy = CGRectGetMidY(circleRect);
            CGFloat sloshX = g_drag.orbSlosh.x * cr;
            CGFloat sloshY = g_drag.orbSlosh.y * cr;
            CGFloat swayX = (CGFloat)sinf(phase * 0.65f) * cr * 0.55;
            CGFloat swayY = (CGFloat)cosf(phase * 0.48f) * cr * 0.22;
            CGPoint gStart = CGPointMake(cx + swayX * 0.4 - sloshX * 0.34, CGRectGetMinY(circleRect) - swayY + sloshY * 0.30);
            CGPoint gEnd = CGPointMake(cx - swayX * 0.7 + sloshX * 0.38, CGRectGetMaxY(circleRect) + swayY + sloshY * 0.30);

            CGContextSaveGState(ctx);
            clip_rounded_rect(ctx, circleRect, cr);
            CGContextSetAlpha(ctx, boost);
            CGContextDrawLinearGradient(ctx, s_bodyGrad, gStart, gEnd, kCGGradientDrawsBeforeStartLocation | kCGGradientDrawsAfterEndLocation);

            CGPoint warmPt = CGPointMake(
                cx + (CGFloat)cosf(phase * 0.52f) * cr * 0.48 + sloshX * 0.40,
                cy + (CGFloat)sinf(phase * 0.44f) * cr * 0.48 + sloshY * 0.36
            );
            CGPoint coolPt = CGPointMake(
                cx - (CGFloat)cosf(phase * 0.46f + 1.1f) * cr * 0.48 + sloshX * 0.28,
                cy - (CGFloat)sinf(phase * 0.58f + 0.7f) * cr * 0.48 + sloshY * 0.26
            );
            CGContextSetAlpha(ctx, 0.26 * boost);
            CGContextDrawRadialGradient(ctx, s_lobeWarm, warmPt, 0.0, warmPt, cr * 1.15, 0);
            CGContextDrawRadialGradient(ctx, s_lobeCool, coolPt, 0.0, coolPt, cr * 1.15, 0);
            CGContextRestoreGState(ctx);

            CGContextSaveGState(ctx);
            clip_rounded_border_stroke(ctx, circleRect, cr, 0.75, 1.2);
            CGContextSetAlpha(ctx, boost);
            CGContextDrawLinearGradient(ctx, s_bodyGrad, gStart, gEnd, kCGGradientDrawsBeforeStartLocation | kCGGradientDrawsAfterEndLocation);
            CGContextRestoreGState(ctx);
        }
    }
    CGFloat iconSz = 16.0 + 4.0 * cs;
    draw_pulk_icon_etched_cg(
        ctx,
        (bounds.size.width - iconSz) * 0.5,
        (bounds.size.height - iconSz) * 0.5,
        iconSz,
        1.0
    );
}

static void draw_copied_pill_cg(CGContextRef ctx, CGRect bounds, float copiedProgress) {
    draw_pill_bg_cg(ctx, bounds, 13.0, NO, 0.07, 0.07, 0.09, 0.38, 1.0, 1.0, 1.0, 0.24);
    if (!ctx) return;

    static CGPathRef s_chkPath = NULL;
    static dispatch_once_t onceChk;
    dispatch_once(&onceChk, ^{
        CGMutablePathRef m = CGPathCreateMutable();
        CGPathMoveToPoint(m, NULL, -4.5, -0.3);
        CGPathAddLineToPoint(m, NULL, -1.2, -3.6);
        CGPathAddLineToPoint(m, NULL, 4.8, 3.4);
        s_chkPath = m;
    });

    CGFloat cx = CGRectGetMidX(bounds);
    CGFloat cy = CGRectGetMidY(bounds);
    CGContextSaveGState(ctx);
    CGContextTranslateCTM(ctx, cx, cy);
    CGContextSetLineWidth(ctx, 2.2);
    CGContextSetLineCap(ctx, kCGLineCapRound);
    CGContextSetLineJoin(ctx, kCGLineJoinRound);

    CGContextSaveGState(ctx);
    CGContextTranslateCTM(ctx, 0.0, -0.8);
    CGContextSetGrayStrokeColor(ctx, 0.0, 0.42);
    CGContextAddPath(ctx, s_chkPath);
    CGContextStrokePath(ctx);
    CGContextRestoreGState(ctx);

    CGContextSetGrayStrokeColor(ctx, 1.0, 0.90);
    CGContextAddPath(ctx, s_chkPath);
    CGContextStrokePath(ctx);
    CGContextRestoreGState(ctx);

    if (copiedProgress < 1.0f) {
        static CGGradientRef s_copiedGrad = NULL;
        static dispatch_once_t onceCopied;
        dispatch_once(&onceCopied, ^{
            CGFloat cols[16] = {
                0.13, 0.83, 0.93, 0.42,
                0.93, 0.28, 0.60, 0.34,
                0.58, 0.20, 0.92, 0.24,
                0.22, 0.74, 0.97, 0.0
            };
            CGFloat locs[4] = { 0.0, 0.35, 0.7, 1.0 };
            s_copiedGrad = CGGradientCreateWithColorComponents(shared_rgb_colorspace(), cols, locs, 4);
        });
        CGContextSaveGState(ctx);
        clip_rounded_rect(ctx, bounds, 13.0);
        BOOL isHoriz = (bounds.size.width > bounds.size.height);
        CGPoint center = isHoriz
            ? CGPointMake(bounds.size.width * (CGFloat)copiedProgress, cy)
            : CGPointMake(cx, bounds.size.height * (CGFloat)copiedProgress);
        CGContextSetAlpha(ctx, (CGFloat)(1.0f - copiedProgress));
        CGContextDrawRadialGradient(ctx, s_copiedGrad, center, 0.0, center, 28.0, 0);
        CGContextRestoreGState(ctx);
    }
}

static void draw_listening_bars_cg(CGContextRef ctx, CGRect bounds, BOOL isBottom, const float *levels) {
    if (!ctx) return;
    static const float centerEnv[PULK_CMD_BAR_COUNT] = { 0.22f, 0.46f, 0.74f, 1.00f, 0.74f, 0.46f, 0.22f };
    CGFloat axisLen = isBottom ? bounds.size.width : bounds.size.height;
    CGFloat crossLen = isBottom ? bounds.size.height : bounds.size.width;
    CGFloat waveLen = 48.0;
    CGFloat pad = (axisLen - waveLen) * 0.5;
    CGFloat step = waveLen / (CGFloat)PULK_CMD_BAR_COUNT;
    CGFloat barThick = 2.2;
    CGFloat maxSpan = crossLen - 4.0;
    CGFloat minSpan = 2.5;

    CGContextSetGrayStrokeColor(ctx, 0.96, 0.95);
    CGContextSetLineWidth(ctx, barThick);
    CGContextSetLineCap(ctx, kCGLineCapRound);
    for (int i = 0; i < PULK_CMD_BAR_COUNT; i++) {
        CGFloat span = pulk_voice_bar_span(levels[i], centerEnv[i], minSpan, maxSpan);
        CGFloat half = fmax(0.0, (span - barThick) * 0.5);
        CGFloat axisPos = pad + step * (CGFloat)i + step * 0.5;
        CGFloat crossMid = crossLen * 0.5;
        if (isBottom) {
            CGContextMoveToPoint(ctx, axisPos, crossMid - half);
            CGContextAddLineToPoint(ctx, axisPos, crossMid + half);
        } else {
            CGContextMoveToPoint(ctx, crossMid - half, axisPos);
            CGContextAddLineToPoint(ctx, crossMid + half, axisPos);
        }
    }
    CGContextStrokePath(ctx);
}

- (void)drawRect:(NSRect)dirtyRect {
    (void)dirtyRect;
    CGContextRef ctx = [NSGraphicsContext currentContext].CGContext;
    if (self.mode == PulkCmdHudModeDragging) {
        draw_dragging_orb_cg(ctx, self.bounds, _phase);
        return;
    }

    NSRect pr = (_pillRect.size.width > 0.0 && _pillRect.size.height > 0.0)
        ? _pillRect
        : hud_local_pill_rect_for_mode(self.mode, self.edge);
    CGRect bounds = CGRectMake(0.0, 0.0, pr.size.width, pr.size.height);
    if (ctx) {
        CGContextSaveGState(ctx);
        CGContextTranslateCTM(ctx, pr.origin.x, pr.origin.y);
    }

    switch (self.mode) {
        case PulkCmdHudModeDocked:
            draw_pill_bg_cg(ctx, bounds, 3.0, NO, 0.12, 0.12, 0.14, 0.42, 1.0, 1.0, 1.0, 0.24);
            if (_drainLevel > 0.01f) {
                draw_draining_glow(ctx, bounds, 3.0, (CGFloat)_drainLevel);
            }
            break;

        case PulkCmdHudModeDragging:
            break;

        case PulkCmdHudModeCopied:
            draw_copied_pill_cg(ctx, bounds, _copiedProgress);
            break;

        case PulkCmdHudModeHover: {
            draw_pill_bg_cg(ctx, bounds, 13.0, YES, 0.44, 0.45, 0.48, 0.96, 1.0, 1.0, 1.0, 0.22);
            CGFloat iconAlpha = _animActive ? (CGFloat)_animProgress : 1.0;
            draw_pulk_icon_etched_cg(ctx, (bounds.size.width - 16.0) * 0.5, (bounds.size.height - 16.0) * 0.5, 16.0, iconAlpha);
            break;
        }

        case PulkCmdHudModeCollapsing: {
            CGFloat t = ease_out_cubic((CGFloat)_animProgress);
            CGFloat radius = _animFromRadius + (_animToRadius - _animFromRadius) * t;
            draw_pill_bg_cg(
                ctx, bounds, radius, NO,
                0.07 + 0.05 * t, 0.07 + 0.05 * t, 0.09 + 0.05 * t, 0.38 + 0.04 * t,
                1.0, 1.0, 1.0, 0.22 - 0.04 * t
            );
            if (_animResonateGlow && _drainLevel > 0.01f) {
                draw_draining_glow(ctx, bounds, radius, (CGFloat)_drainLevel);
            } else if (!_animResonateGlow) {
                CGFloat fade = fmax(0.0, 1.0 - t * 1.6);
                if (fade > 0.01) {
                    draw_hover_sheen_and_amb(ctx, bounds, radius, fade);
                    draw_pulk_icon_etched_cg(ctx, (bounds.size.width - 16.0) * 0.5, (bounds.size.height - 16.0) * 0.5, 16.0, fade);
                }
            }
            break;
        }

        case PulkCmdHudModeTranscribing: {
            CGFloat pillR = fmin(bounds.size.width, bounds.size.height) * 0.5;
            draw_pill_bg_cg(ctx, bounds, pillR, NO, 0.07, 0.07, 0.09, 0.48, 1.0, 1.0, 1.0, 0.16);
            draw_voice_glow_orbit(ctx, bounds, pillR, _phase, 1.0, YES, NULL);
            break;
        }

        case PulkCmdHudModeListening:
            draw_pill_bg_cg(ctx, bounds, 13.0, NO, 0.07, 0.07, 0.09, 0.38, 1.0, 1.0, 1.0, 0.22);
            draw_voice_glow_orbit(ctx, bounds, 13.0, _phase * 0.35f, (CGFloat)_smoothLevel, NO, _levels);
            draw_listening_bars_cg(ctx, bounds, self.edge == PulkCmdHudEdgeBottom, _levels);
            break;
    }

    if (ctx) {
        CGContextRestoreGState(ctx);
    }
}
@end

static void ensure_hud_on_main(void) {
    if (g_hud_panel != nil) {
        return;
    }
    NSRect container = hud_container_frame_for_edge(g_hud_edge);
    NSRect pill = hud_local_pill_rect_for_mode(PulkCmdHudModeDocked, g_hud_edge);
    NSView *root = nil;
    NSPanel *panel = make_overlay_panel(container, NSFloatingWindowLevel + 1, NO, YES, &root);
    panel.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces |
                               NSWindowCollectionBehaviorFullScreenAuxiliary;

    NSVisualEffectView *glass = make_hud_glass_view(
        pill,
        hud_radius_for_mode(PulkCmdHudModeDocked)
    );
    PulkCmdWaveformView *view = [[PulkCmdWaveformView alloc] initWithFrame:NSMakeRect(0, 0, container.size.width, container.size.height)];
    view.edge = g_hud_edge;
    view.pillRect = pill;
    [root addSubview:glass];
    [root addSubview:view];
    g_hud_panel = panel;
    g_hud_glass = glass;
    g_hud_view = view;
}

typedef struct {
    uint32_t tag;
    uint32_t flags;
    float args[6];
} PulkSvgOp;

extern size_t pulk_cmd_symbol_lookup(
    const uint8_t *id_ptr,
    size_t id_len,
    float *out_viewbox,
    const PulkSvgOp **out_ops_ptr);

typedef struct {
    CGPathRef path;
    uint32_t flags;
    CGFloat strokeW;
} PulkCachedShape;

@interface PulkCachedSymbol : NSObject {
@public
    float vb[4];
    PulkCachedShape *shapes;
    size_t shapeCount;
}
@end

@implementation PulkCachedSymbol
- (void)dealloc {
    if (shapes) {
        for (size_t i = 0; i < shapeCount; i++) {
            if (shapes[i].path) CGPathRelease(shapes[i].path);
        }
        free(shapes);
    }
}
@end

static PulkCachedSymbol *cached_symbol_for_id(NSString *symbolId) {
    if (!symbolId || symbolId.length == 0) return nil;
    static NSMutableDictionary<NSString *, PulkCachedSymbol *> *s_symCache = nil;
    static os_unfair_lock s_symLock = OS_UNFAIR_LOCK_INIT;
    os_unfair_lock_lock(&s_symLock);
    PulkCachedSymbol *cached = s_symCache ? s_symCache[symbolId] : nil;
    os_unfair_lock_unlock(&s_symLock);
    if (cached) return cached;

    const char *idUtf8 = [symbolId UTF8String];
    if (!idUtf8) return nil;
    float vb[4] = {0.0f, 0.0f, 16.0f, 16.0f};
    const PulkSvgOp *ops = NULL;
    size_t opCount = pulk_cmd_symbol_lookup((const uint8_t *)idUtf8, strlen(idUtf8), vb, &ops);
    if (opCount == 0 || !ops || vb[2] <= 0.0f || vb[3] <= 0.0f) return nil;

    size_t maxShapes = 0;
    for (size_t i = 0; i < opCount; i++) {
        if (ops[i].tag == 5) maxShapes++;
    }
    if (maxShapes == 0) return nil;

    PulkCachedShape *shapes = (PulkCachedShape *)calloc(maxShapes, sizeof(PulkCachedShape));
    if (!shapes) return nil;
    size_t count = 0;
    CGMutablePathRef path = NULL;
    uint32_t shapeFlags = 0;
    CGFloat strokeW = 0.72;
    for (size_t i = 0; i < opCount; i++) {
        const PulkSvgOp op = ops[i];
        switch (op.tag) {
            case 0:
                if (path) CGPathRelease(path);
                path = CGPathCreateMutable();
                shapeFlags = op.flags;
                strokeW = (op.args[0] > 0.0f) ? (CGFloat)op.args[0] : 0.72;
                break;
            case 1:
                if (path) CGPathMoveToPoint(path, NULL, op.args[0], op.args[1]);
                break;
            case 2:
                if (path) CGPathAddLineToPoint(path, NULL, op.args[0], op.args[1]);
                break;
            case 3:
                if (path) CGPathAddCurveToPoint(path, NULL, op.args[0], op.args[1], op.args[2], op.args[3], op.args[4], op.args[5]);
                break;
            case 4:
                if (path) CGPathCloseSubpath(path);
                break;
            case 5:
                if (path && count < maxShapes) {
                    shapes[count].path = CGPathCreateCopy(path);
                    shapes[count].flags = shapeFlags;
                    shapes[count].strokeW = strokeW;
                    count++;
                    CGPathRelease(path);
                    path = NULL;
                }
                break;
            default:
                break;
        }
    }
    if (path) CGPathRelease(path);

    PulkCachedSymbol *sym = [[PulkCachedSymbol alloc] init];
    memcpy(sym->vb, vb, sizeof(vb));
    sym->shapes = shapes;
    sym->shapeCount = count;

    os_unfair_lock_lock(&s_symLock);
    if (!s_symCache) s_symCache = [[NSMutableDictionary alloc] initWithCapacity:40];
    if (!s_symCache[symbolId]) {
        s_symCache[symbolId] = sym;
    } else {
        sym = s_symCache[symbolId];
    }
    os_unfair_lock_unlock(&s_symLock);
    return sym;
}

static BOOL lookup_and_draw_symbol_in_rect(CGContextRef ctx, NSString *symbolId, CGRect dstRect, CGColorRef cgInk, CGFloat knockoutHalo, CGFloat strokeScale) {
    if (!ctx || dstRect.size.width <= 0.0 || dstRect.size.height <= 0.0) return NO;
    PulkCachedSymbol *sym = cached_symbol_for_id(symbolId);
    if (!sym || sym->shapeCount == 0) return NO;

    CGFloat scale = fmin(dstRect.size.width / sym->vb[2], dstRect.size.height / sym->vb[3]);
    CGFloat tx = dstRect.origin.x + (dstRect.size.width - sym->vb[2] * scale) * 0.5 - sym->vb[0] * scale;
    CGFloat ty = dstRect.origin.y + (dstRect.size.height - sym->vb[3] * scale) * 0.5 - sym->vb[1] * scale;

    CGContextSaveGState(ctx);
    CGContextTranslateCTM(ctx, tx, ty);
    CGContextScaleCTM(ctx, scale, scale);
    CGContextSetFillColorWithColor(ctx, cgInk);
    CGContextSetStrokeColorWithColor(ctx, cgInk);

    for (size_t i = 0; i < sym->shapeCount; i++) {
        const PulkCachedShape s = sym->shapes[i];
        if (!s.path) continue;
        BOOL hasFill = (s.flags & 1u) != 0;
        BOOL hasStroke = (s.flags & 2u) != 0;
        BOOL evenOdd = (s.flags & 4u) != 0;
        uint32_t cap = (s.flags >> 3) & 3u;
        uint32_t join = (s.flags >> 5) & 3u;
        if (knockoutHalo > 0.0) {
            CGContextSaveGState(ctx);
            CGContextSetBlendMode(ctx, kCGBlendModeClear);
            CGContextSetLineWidth(ctx, knockoutHalo);
            CGContextSetLineCap(ctx, kCGLineCapRound);
            CGContextSetLineJoin(ctx, kCGLineJoinRound);
            CGContextAddPath(ctx, s.path);
            CGContextStrokePath(ctx);
            CGContextAddPath(ctx, s.path);
            evenOdd ? CGContextEOFillPath(ctx) : CGContextFillPath(ctx);
            CGContextRestoreGState(ctx);
        }
        if (hasFill) {
            CGContextAddPath(ctx, s.path);
            evenOdd ? CGContextEOFillPath(ctx) : CGContextFillPath(ctx);
        }
        if (hasStroke) {
            CGContextSetLineWidth(ctx, s.strokeW * strokeScale);
            CGContextSetLineCap(ctx, cap == 1 ? kCGLineCapButt : (cap == 2 ? kCGLineCapSquare : kCGLineCapRound));
            CGContextSetLineJoin(ctx, join == 1 ? kCGLineJoinMiter : (join == 2 ? kCGLineJoinBevel : kCGLineJoinRound));
            CGContextAddPath(ctx, s.path);
            CGContextStrokePath(ctx);
        }
    }
    CGContextRestoreGState(ctx);
    return YES;
}

static BOOL lookup_and_draw_symbol(CGContextRef ctx, NSString *symbolId, CGFloat ptSize, CGColorRef cgInk, CGFloat knockoutHalo) {
    return lookup_and_draw_symbol_in_rect(ctx, symbolId, CGRectMake(0.0, 0.0, ptSize, ptSize), cgInk, knockoutHalo, 1.0);
}

static BOOL menubar_is_dark_on_main(void) {
    if (@available(macOS 12.0, *)) {
        static NSArray<NSAppearanceName> *s_appearances = nil;
        static dispatch_once_t onceApp;
        dispatch_once(&onceApp, ^{
            s_appearances = @[NSAppearanceNameDarkAqua, NSAppearanceNameAqua];
        });
        NSAppearance *app = g_status_item ? g_status_item.button.effectiveAppearance : [NSAppearance currentDrawingAppearance];
        static NSAppearance *s_last_app = nil;
        static BOOL s_last_dark = NO;
        if (app && app == s_last_app) {
            return s_last_dark;
        }
        s_last_app = app;
        s_last_dark = [[app bestMatchFromAppearancesWithNames:s_appearances] isEqualToString:NSAppearanceNameDarkAqua];
        return s_last_dark;
    }
    return NO;
}

static CGFloat pulk_max_backing_scale(void) {
    static CGFloat s_scale = 0.0;
    if (s_scale <= 0.0) {
        CGFloat maxS = 2.0;
        for (NSScreen *scr in [NSScreen screens]) {
            if (scr.backingScaleFactor > maxS) maxS = scr.backingScaleFactor;
        }
        s_scale = maxS;
    }
    return s_scale;
}

static NSImage *pulk_bake_icon_image(CGSize ptSize, BOOL flipped, BOOL isTemplate, void (^drawBlock)(CGContextRef ctx)) {
    if (ptSize.width <= 0.0 || ptSize.height <= 0.0 || !drawBlock) return nil;
    CGFloat sc = pulk_max_backing_scale();
    size_t pxW = (size_t)lrint(ptSize.width * sc);
    size_t pxH = (size_t)lrint(ptSize.height * sc);
    if (pxW == 0 || pxH == 0) return nil;

    static CGColorSpaceRef s_cs = NULL;
    static dispatch_once_t onceCs;
    dispatch_once(&onceCs, ^{
        s_cs = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    });

    CGContextRef ctx = NULL;
    BOOL isSharedMainCtx = NO;
    if ([NSThread isMainThread]) {
        static CGContextRef s_mainCtx = NULL;
        static size_t s_mainW = 0, s_mainH = 0;
        if (!s_mainCtx || s_mainW != pxW || s_mainH != pxH) {
            if (s_mainCtx) CGContextRelease(s_mainCtx);
            s_mainCtx = CGBitmapContextCreate(NULL, pxW, pxH, 8, pxW * 4, s_cs, (CGBitmapInfo)(kCGBitmapByteOrder32Little | kCGImageAlphaPremultipliedFirst));
            s_mainW = pxW;
            s_mainH = pxH;
        }
        ctx = s_mainCtx;
        isSharedMainCtx = (ctx != NULL);
    } else {
        ctx = CGBitmapContextCreate(NULL, pxW, pxH, 8, pxW * 4, s_cs, (CGBitmapInfo)(kCGBitmapByteOrder32Little | kCGImageAlphaPremultipliedFirst));
    }
    if (!ctx) return nil;

    CGContextSaveGState(ctx);
    CGContextClearRect(ctx, CGRectMake(0.0, 0.0, (CGFloat)pxW, (CGFloat)pxH));
    if (flipped) {
        CGContextTranslateCTM(ctx, 0.0, (CGFloat)pxH);
        CGContextScaleCTM(ctx, sc, -sc);
    } else {
        CGContextScaleCTM(ctx, sc, sc);
    }
    drawBlock(ctx);
    CGContextRestoreGState(ctx);

    CGImageRef cgImg = CGBitmapContextCreateImage(ctx);
    if (!isSharedMainCtx) CGContextRelease(ctx);
    if (!cgImg) return nil;
    NSImage *img = [[NSImage alloc] initWithCGImage:cgImg size:ptSize];
    CGImageRelease(cgImg);
    [img setTemplate:isTemplate];
    return img;
}

static CGPathRef shared_pulk_nib_flipped_unit_path(void) {
    static CGPathRef s_nib = NULL;
    static dispatch_once_t onceNib;
    dispatch_once(&onceNib, ^{
        CGMutablePathRef m = CGPathCreateMutable();
        CGPathMoveToPoint(m, NULL, 17.5, 4.0);
        CGPathAddLineToPoint(m, NULL, 21.0, 4.0);
        CGPathAddLineToPoint(m, NULL, 16.5, 20.0);
        CGPathAddLineToPoint(m, NULL, 13.0, 20.0);
        CGPathCloseSubpath(m);
        s_nib = m;
    });
    return s_nib;
}

static void draw_foreground_pulk_nib_flipped_cg(CGContextRef ctx, CGFloat s) {
    CGContextSaveGState(ctx);
    CGContextScaleCTM(ctx, s, s);
    CGPathRef nib = shared_pulk_nib_flipped_unit_path();
    CGContextSaveGState(ctx);
    CGContextSetBlendMode(ctx, kCGBlendModeClear);
    CGContextSetLineWidth(ctx, 1.2);
    CGContextSetLineJoin(ctx, kCGLineJoinRound);
    CGContextAddPath(ctx, nib);
    CGContextStrokePath(ctx);
    CGContextAddPath(ctx, nib);
    CGContextFillPath(ctx);
    CGContextRestoreGState(ctx);
    CGContextSetRGBFillColor(ctx, 0.23, 0.51, 0.96, 1.0);
    CGContextAddPath(ctx, nib);
    CGContextFillPath(ctx);
    CGContextRestoreGState(ctx);
}

static CGColorRef shared_black_cgcolor(void) {
    static CGColorRef s_black = NULL;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        s_black = CGColorCreateSRGB(0.0, 0.0, 0.0, 1.0);
    });
    return s_black;
}

static CGColorRef shared_menubar_fg_cgcolor(BOOL isDark) {
    static CGColorRef s_fg[2] = { NULL, NULL };
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        s_fg[0] = CGColorCreateSRGB(0.10, 0.10, 0.10, 1.0);
        s_fg[1] = CGColorCreateSRGB(0.96, 0.96, 0.96, 1.0);
    });
    return s_fg[isDark ? 1 : 0];
}

static CGColorRef shared_secondary_ink_cgcolor(BOOL isDark) {
    static CGColorRef s_sec[2] = { NULL, NULL };
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        s_sec[0] = CGColorCreateSRGB(0.12, 0.12, 0.14, 0.58);
        s_sec[1] = CGColorCreateSRGB(0.92, 0.92, 0.94, 0.62);
    });
    return s_sec[isDark ? 1 : 0];
}

static CGPathRef shared_snap_frame_path(void) {
    static CGPathRef s_mon = NULL;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        s_mon = CGPathCreateWithRoundedRect(CGRectMake(2.0, 3.0, 12.0, 10.0), 1.75, 1.75, NULL);
    });
    return s_mon;
}

static NSImage *sprite_symbol_image(NSString *symbolId, CGFloat ptSize, BOOL isTemplate) {
    if (!symbolId || symbolId.length == 0 || ptSize <= 0.0) return nil;
    BOOL isDark = !isTemplate && menubar_is_dark_on_main();
    static NSMutableDictionary<NSString *, NSImage *> *s_cache = nil;
    static os_unfair_lock s_lock = OS_UNFAIR_LOCK_INIT;
    NSString *cacheKey = [NSString stringWithFormat:@"%@|%.2f|%d", symbolId, (double)ptSize, isTemplate ? 2 : (isDark ? 1 : 0)];
    os_unfair_lock_lock(&s_lock);
    NSImage *cached = s_cache ? s_cache[cacheKey] : nil;
    os_unfair_lock_unlock(&s_lock);
    if (cached) return cached;

    if (!cached_symbol_for_id(symbolId)) return nil;
    NSImage *img = pulk_bake_icon_image(NSMakeSize(ptSize, ptSize), YES, isTemplate, ^(CGContextRef ctx) {
        CGColorRef cgInk = isTemplate ? shared_black_cgcolor() : shared_secondary_ink_cgcolor(isDark);
        lookup_and_draw_symbol(ctx, symbolId, ptSize, cgInk, 0.0);
    });
    if (!img) return nil;
    os_unfair_lock_lock(&s_lock);
    if (!s_cache) s_cache = [[NSMutableDictionary alloc] initWithCapacity:32];
    s_cache[cacheKey] = img;
    os_unfair_lock_unlock(&s_lock);
    return img;
}

static NSImage *make_menubar_icon(BOOL active, const float *bands) {
    static NSImage *s_idle_icon = nil;
    if (!active) {
        if (!s_idle_icon) {
            s_idle_icon = sprite_symbol_image(@"pulk-nib", 18.0, YES);
        }
        return s_idle_icon;
    }

    uint8_t q1 = 0, q2 = 0, q3 = 0;
    pulk_talking_quant_key(bands, &q1, &q2, &q3);
    BOOL isDark = menubar_is_dark_on_main();
    int themeIdx = isDark ? 1 : 0;
    static NSImage *s_talking_frames[2][8][9][8] = { { { { nil } } } };
    if (s_talking_frames[themeIdx][q1][q2][q3]) {
        return s_talking_frames[themeIdx][q1][q2][q3];
    }

    CGFloat w = isDark ? 0.96 : 0.10;
    CGFloat b1 = 2.0 + (CGFloat)q1;
    CGFloat b2 = 2.0 + (CGFloat)q2;
    CGFloat b3 = 2.0 + (CGFloat)q3;
    NSImage *img = pulk_bake_icon_image(NSMakeSize(18.0, 18.0), NO, NO, ^(CGContextRef ctx) {
        draw_pulk_icon_cg(ctx, 0.0, 0.0, 18.0, w, w, w, b1, b2, b3);
    });
    if (img) {
        s_talking_frames[themeIdx][q1][q2][q3] = img;
    }
    return img;
}

typedef NS_ENUM(NSInteger, PulkMenubarMode) {
    PulkMenubarModeIdle = 0,
    PulkMenubarModeWaking = 1,
    PulkMenubarModeSnapping = 2,
    PulkMenubarModeDictating = 3,
};

static BOOL g_menubar_dictating = NO;
static BOOL g_menubar_waking = NO;
static int32_t g_menubar_snap_action = -1;
static uint64_t g_menubar_snap_gen = 0;

static PulkMenubarMode current_menubar_mode_on_main(void) {
    if (g_menubar_dictating) return PulkMenubarModeDictating;
    if (g_menubar_snap_action >= 0) return PulkMenubarModeSnapping;
    if (g_menubar_waking) return PulkMenubarModeWaking;
    return PulkMenubarModeIdle;
}

#define PULK_WAKING_FRAME_COUNT 48
static uint32_t g_waking_frame = 0;
static int32_t g_menubar_waking_pop_tail = -1;
static dispatch_source_t g_waking_timer = nil;
static BOOL g_lid_holding = NO;
static BOOL g_clamshell_closed = NO;
static BOOL g_held_while_lid_closed = NO;
static IONotificationPortRef g_clamshell_notify_port = NULL;
static io_object_t g_clamshell_notifier = 0;

static BOOL read_clamshell_closed(io_service_t service) {
    if (!service) return NO;
    CFTypeRef prop = IORegistryEntryCreateCFProperty(service, CFSTR("AppleClamshellState"), kCFAllocatorDefault, 0);
    if (!prop) return NO;
    BOOL closed = (CFGetTypeID(prop) == CFBooleanGetTypeID()) && CFBooleanGetValue((CFBooleanRef)prop);
    CFRelease(prop);
    return closed;
}

static void handle_clamshell_state_on_main(BOOL closed) {
    if (closed) {
        g_clamshell_closed = YES;
        if (g_lid_holding) {
            g_held_while_lid_closed = YES;
        }
    } else if (g_clamshell_closed) {
        g_clamshell_closed = NO;
        if (g_lid_holding || g_held_while_lid_closed) {
            g_held_while_lid_closed = NO;
            g_menubar_waking = YES;
            g_menubar_waking_pop_tail = -1;
            g_waking_frame = 0;
            refresh_menubar_icon_on_main(NULL);
        }
    }
}

static void clamshell_interest_cb(void *refCon, io_service_t service, natural_t messageType, void *messageArgument) {
    (void)refCon;
    (void)messageType;
    (void)messageArgument;
    handle_clamshell_state_on_main(read_clamshell_closed(service));
}

static void setup_clamshell_observer_on_main(void) {
    if (g_clamshell_notify_port) return;
    io_service_t rootDomain = IOServiceGetMatchingService(0, IOServiceMatching("IOPMrootDomain"));
    if (!rootDomain) return;
    g_clamshell_closed = read_clamshell_closed(rootDomain);
    g_clamshell_notify_port = IONotificationPortCreate(0);
    if (g_clamshell_notify_port) {
        CFRunLoopSourceRef src = IONotificationPortGetRunLoopSource(g_clamshell_notify_port);
        if (src) {
            CFRunLoopAddSource(CFRunLoopGetMain(), src, kCFRunLoopCommonModes);
        }
        IOServiceAddInterestNotification(
            g_clamshell_notify_port,
            rootDomain,
            kIOGeneralInterest,
            clamshell_interest_cb,
            NULL,
            &g_clamshell_notifier);
    }
    IOObjectRelease(rootDomain);
}

static NSImage *make_waking_menubar_frame(uint32_t frameIdx) {
    uint32_t frame = frameIdx % PULK_WAKING_FRAME_COUNT;
    BOOL isDark = menubar_is_dark_on_main();
    int themeIdx = isDark ? 1 : 0;

    if (frame >= 43 && frame <= 45) {
        static NSImage *s_fg_nib_only[2] = { nil, nil };
        if (!s_fg_nib_only[themeIdx]) {
            s_fg_nib_only[themeIdx] = pulk_bake_icon_image(NSMakeSize(18.0, 18.0), YES, NO, ^(CGContextRef ctx) {
                draw_foreground_pulk_nib_flipped_cg(ctx, 18.0 / 24.0);
            });
        }
        return s_fg_nib_only[themeIdx];
    }

    static NSImage *s_waking_frames[2][PULK_WAKING_FRAME_COUNT] = { { nil } };
    if (s_waking_frames[themeIdx][frame]) {
        return s_waking_frames[themeIdx][frame];
    }

    CGFloat w = isDark ? 0.96 : 0.10;
    NSImage *img = nil;
    if (frame <= 37 || frame >= 46) {
        float kx, ky;
        if (frame <= 37) {
            float u = (float)frame / 37.0f;
            float breath = 0.5f - 0.5f * cosf(u * 15.7079633f);
            float climax = (u > 0.8f) ? ((u - 0.8f) * 0.30f) : 0.0f;
            kx = 0.48f + 0.60f * breath + climax;
            ky = 0.50f + 0.53f * breath + climax * 0.85f;
        } else {
            kx = (frame == 46) ? 0.24f : 0.36f;
            ky = kx;
        }
        uint32_t qx = (uint32_t)lrintf(kx * 64.0f);
        uint32_t qy = (uint32_t)lrintf(ky * 64.0f);
        uint32_t qKey = ((uint32_t)themeIdx << 16) | ((qx & 0xFFu) << 8) | (qy & 0xFFu);
        static NSMutableDictionary<NSNumber *, NSImage *> *s_quantBreath = nil;
        if (!s_quantBreath) s_quantBreath = [[NSMutableDictionary alloc] initWithCapacity:48];
        img = s_quantBreath[@(qKey)];
        if (!img) {
            float qkx = (float)qx / 64.0f;
            float qky = (float)qy / 64.0f;
            img = pulk_bake_icon_image(NSMakeSize(18.0, 18.0), YES, NO, ^(CGContextRef ctx) {
                CGFloat s = 18.0 / 24.0;
                CGColorRef fg = shared_menubar_fg_cgcolor(isDark);
                CGFloat ax = (1.0 + 13.3) * s;
                CGFloat ay = (4.0 + 11.5) * s;
                CGContextSaveGState(ctx);
                CGContextTranslateCTM(ctx, ax, ay);
                CGContextScaleCTM(ctx, qkx, qky);
                CGContextTranslateCTM(ctx, -ax, -ay);
                lookup_and_draw_symbol_in_rect(
                    ctx, @"insomnia", CGRectMake(0.75, 3.0, 12.0, 12.0),
                    fg, 0.0, 1.0f / powf((qkx + qky) * 0.5f, 0.78f));
                CGContextRestoreGState(ctx);
                draw_foreground_pulk_nib_flipped_cg(ctx, s);
            });
            if (img) s_quantBreath[@(qKey)] = img;
        }
    } else {
        static const float kPopDirs[7][2] = {
            {  0.9396926f,  0.3420201f },
            {  0.3090170f,  0.9510565f },
            { -0.6156615f,  0.7880108f },
            { -1.0000000f,  0.0000000f },
            { -0.6156615f, -0.7880108f },
            {  0.2588190f, -0.9659258f },
            {  0.9063078f, -0.4226183f },
        };
        float p = (float)(frame - 38) / 4.0f;
        img = pulk_bake_icon_image(NSMakeSize(18.0, 18.0), YES, NO, ^(CGContextRef ctx) {
            CGFloat s = 18.0 / 24.0;
            CGFloat cx = 7.8 * s, cy = 11.3 * s;
            CGFloat rIn = (3.0 + p * 3.0) * s;
            CGFloat rOut = (4.8 + p * 1.9 * (1.0 - 0.3 * p)) * s;
            CGContextSaveGState(ctx);
            CGContextSetRGBStrokeColor(ctx, w, w, w, 1.0 - p * 0.78);
            CGContextSetLineWidth(ctx, 0.82 * s * (1.0 - 0.45 * p));
            CGContextSetLineCap(ctx, kCGLineCapRound);
            for (int i = 0; i < 7; i++) {
                float ca = kPopDirs[i][0], sa = kPopDirs[i][1];
                CGContextMoveToPoint(ctx, cx + ca * rIn, cy + sa * rIn);
                CGContextAddLineToPoint(ctx, cx + ca * rOut, cy + sa * rOut);
            }
            CGContextStrokePath(ctx);
            CGContextRestoreGState(ctx);
            draw_foreground_pulk_nib_flipped_cg(ctx, s);
        });
    }
    if (img) {
        s_waking_frames[themeIdx][frame] = img;
    }
    return img;
}

static void sync_waking_timer_on_main(BOOL needTimer) {
    if (needTimer) {
        if (!g_waking_timer) {
            g_waking_timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
            dispatch_source_set_timer(g_waking_timer, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(80 * NSEC_PER_MSEC)), 80 * NSEC_PER_MSEC, 30 * NSEC_PER_MSEC);
            dispatch_source_set_event_handler(g_waking_timer, ^{
                if (g_menubar_waking_pop_tail >= 0) {
                    if (g_menubar_waking_pop_tail < 4) {
                        g_menubar_waking_pop_tail++;
                    } else {
                        g_menubar_waking_pop_tail = -1;
                    }
                } else if (current_menubar_mode_on_main() == PulkMenubarModeWaking) {
                    g_waking_frame++;
                    if (g_waking_frame >= 43) {
                        g_menubar_waking = NO;
                        g_waking_frame = 0;
                    }
                }
                refresh_menubar_icon_on_main(NULL);
            });
            dispatch_resume(g_waking_timer);
        }
    } else if (g_waking_timer) {
        dispatch_source_cancel(g_waking_timer);
        g_waking_timer = nil;
    }
}

#define PULK_SNAP_FRAME_COUNT 11
static uint32_t g_snap_frame = 0;
static int32_t g_prev_menubar_snap_action = 2;
static dispatch_source_t g_snap_timer = nil;

typedef NS_ENUM(NSInteger, PulkSnapWiggleMode) {
    PulkSnapWiggleAllSides = 0,
    PulkSnapWiggleRightSide = 1,
    PulkSnapWiggleLeftSide = 2,
};

static inline PulkSnapWiggleMode classify_snap_wiggle_mode(NSRect target, CGFloat minX, CGFloat maxX, CGFloat tol) {
    BOOL dockedLeft = fabs(NSMinX(target) - minX) <= tol;
    BOOL dockedRight = fabs(NSMaxX(target) - maxX) <= tol;
    if (dockedLeft && !dockedRight) return PulkSnapWiggleRightSide;
    if (dockedRight && !dockedLeft) return PulkSnapWiggleLeftSide;
    return PulkSnapWiggleAllSides;
}

static inline NSRect pulk_snap_wiggle_rect(
    NSRect src,
    NSRect dst,
    float u,
    PulkSnapWiggleMode mode,
    CGFloat edgeAmp,
    CGFloat allSidesAmp,
    CGFloat minW,
    CGFloat minH
) {
    if (u <= 0.0f) return src;
    if (u >= 1.0f) return dst;
    if (u < 0.22f) {
        float s = u / 0.22f;
        CGFloat t = (CGFloat)(s * (2.0f - s));
        return NSMakeRect(
            src.origin.x + (dst.origin.x - src.origin.x) * t,
            src.origin.y + (dst.origin.y - src.origin.y) * t,
            fmax(minW, src.size.width + (dst.size.width - src.size.width) * t),
            fmax(minH, src.size.height + (dst.size.height - src.size.height) * t)
        );
    }
    float w = (u - 0.22f) / 0.78f;
    CGFloat ring = (CGFloat)(expf(-4.2f * w) * sinf(15.7079633f * w));
    switch (mode) {
        case PulkSnapWiggleRightSide: {
            CGFloat dir = (NSMaxX(dst) < NSMaxX(src)) ? -1.0 : 1.0;
            CGFloat d = dir * ring * edgeAmp;
            return NSMakeRect(dst.origin.x, dst.origin.y, fmax(minW, dst.size.width + d), dst.size.height);
        }
        case PulkSnapWiggleLeftSide: {
            CGFloat dir = (NSMinX(dst) > NSMinX(src)) ? -1.0 : 1.0;
            CGFloat d = dir * ring * edgeAmp;
            CGFloat rightEdge = NSMaxX(dst);
            CGFloat newW = fmax(minW, dst.size.width + d);
            return NSMakeRect(rightEdge - newW, dst.origin.y, newW, dst.size.height);
        }
        case PulkSnapWiggleAllSides:
        default: {
            CGFloat dir = ((dst.size.width + dst.size.height) < (src.size.width + src.size.height)) ? -1.0 : 1.0;
            CGFloat d = dir * ring * allSidesAmp;
            CGFloat newW = fmax(minW, dst.size.width + 2.0 * d);
            CGFloat newH = fmax(minH, dst.size.height + 2.0 * d);
            return NSMakeRect(
                NSMidX(dst) - newW * 0.5,
                NSMidY(dst) - newH * 0.5,
                newW,
                newH
            );
        }
    }
}

static NSImage *make_snapping_menubar_frame(int32_t fromAction, int32_t action, uint32_t frameIdx) {
    int32_t act = (action >= 0 && action <= 3) ? action : 2;
    int32_t fromAct = (act == 3) ? 2 : ((fromAction >= 0 && fromAction <= 3) ? fromAction : 2);
    uint32_t frame = (frameIdx < PULK_SNAP_FRAME_COUNT) ? frameIdx : (PULK_SNAP_FRAME_COUNT - 1);
    BOOL isDark = menubar_is_dark_on_main();
    int themeIdx = isDark ? 1 : 0;
    CGFloat w = isDark ? 0.96 : 0.10;

    static NSImage *s_snap_rest[2][4] = { { nil } };
    if (frame == 0 || frame >= 10) {
        int32_t restAct = (frame == 0) ? fromAct : act;
        if (s_snap_rest[themeIdx][restAct]) {
            return s_snap_rest[themeIdx][restAct];
        }
    }

    static NSImage *s_snap_frames[2][4][4][PULK_SNAP_FRAME_COUNT] = { { { { nil } } } };
    if (s_snap_frames[themeIdx][fromAct][act][frame]) {
        return s_snap_frames[themeIdx][fromAct][act][frame];
    }

    static const float kTargets[4][5] = {
        { 3.4f, 4.4f, 3.3f, 7.2f, 1.0f }, // Left
        { 9.3f, 4.4f, 3.3f, 7.2f, 1.0f }, // Right
        { 3.4f, 4.4f, 9.2f, 7.2f, 0.0f }, // Fill
        { 5.2f, 5.2f, 5.6f, 5.6f, 0.0f }, // Undo (Centered)
    };
    const float *src = kTargets[fromAct];
    const float *dst = kTargets[act];
    NSRect srcR = NSMakeRect(src[0], src[1], src[2], src[3]);
    NSRect dstR = NSMakeRect(dst[0], dst[1], dst[2], dst[3]);
    PulkSnapWiggleMode wiggleMode = classify_snap_wiggle_mode(dstR, 3.4, 12.6, 0.15);
    float u = (frame == 0) ? 0.0f : (frame >= 10 ? 1.0f : ((float)frame / 9.0f));
    NSRect stepR = pulk_snap_wiggle_rect(srcR, dstR, u, wiggleMode, 0.60, 0.40, 1.2, 1.2);

    float rx = (float)stepR.origin.x;
    float ry = (float)stepR.origin.y;
    float rw = (float)stepR.size.width;
    float rh = (float)stepR.size.height;
    if (rx < 2.85f) rx = 2.85f;
    if (ry < 3.85f) ry = 3.85f;
    if (rx + rw > 13.15f) rw = 13.15f - rx;
    if (ry + rh > 12.15f) rh = 12.15f - ry;
    float divAlpha = dst[4] * fminf(1.0f, u / 0.22f);

    NSImage *img = pulk_bake_icon_image(NSMakeSize(18.0, 18.0), YES, NO, ^(CGContextRef ctx) {
        CGFloat s = 18.0 / 24.0;
        CGContextSaveGState(ctx);
        CGContextTranslateCTM(ctx, 1.2 * s, 4.0 * s);
        CGContextScaleCTM(ctx, s, s);
        CGContextSetRGBStrokeColor(ctx, w, w, w, 1.0);
        CGContextSetRGBFillColor(ctx, w, w, w, 1.0);
        CGContextSetLineWidth(ctx, 0.72);
        CGContextSetLineCap(ctx, kCGLineCapRound);
        CGContextSetLineJoin(ctx, kCGLineJoinRound);

        CGContextAddPath(ctx, shared_snap_frame_path());
        CGContextStrokePath(ctx);

        if (divAlpha > 0.02f) {
            CGContextSaveGState(ctx);
            CGContextSetAlpha(ctx, divAlpha);
            CGContextMoveToPoint(ctx, 8.0, 3.0);
            CGContextAddLineToPoint(ctx, 8.0, 13.0);
            CGContextStrokePath(ctx);
            CGContextRestoreGState(ctx);
        }

        CGPathRef pane = CGPathCreateWithRoundedRect(CGRectMake(rx, ry, rw, rh), 0.65, 0.65, NULL);
        CGContextAddPath(ctx, pane);
        CGContextFillPath(ctx);
        CGPathRelease(pane);
        CGContextRestoreGState(ctx);

        draw_foreground_pulk_nib_flipped_cg(ctx, s);
    });
    if (img) {
        if (frame == 0 || frame >= 10) {
            s_snap_rest[themeIdx][(frame == 0) ? fromAct : act] = img;
        } else {
            s_snap_frames[themeIdx][fromAct][act][frame] = img;
        }
    }
    return img;
}

static void sync_snap_timer_on_main(BOOL needTimer) {
    if (needTimer) {
        if (!g_snap_timer) {
            g_snap_timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
            dispatch_source_set_timer(g_snap_timer, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(45 * NSEC_PER_MSEC)), 45 * NSEC_PER_MSEC, 10 * NSEC_PER_MSEC);
            dispatch_source_set_event_handler(g_snap_timer, ^{
                if (current_menubar_mode_on_main() == PulkMenubarModeSnapping && g_snap_frame + 1 < PULK_SNAP_FRAME_COUNT) {
                    g_snap_frame++;
                    refresh_menubar_icon_on_main(NULL);
                } else {
                    sync_snap_timer_on_main(NO);
                }
            });
            dispatch_resume(g_snap_timer);
        }
    } else if (g_snap_timer) {
        dispatch_source_cancel(g_snap_timer);
        g_snap_timer = nil;
    }
}

static void refresh_menubar_icon_on_main(const float *bands) {
    if (!g_status_item) return;
    PulkMenubarMode mode = current_menubar_mode_on_main();
    BOOL needWakingTimer = (mode == PulkMenubarModeWaking) || (mode == PulkMenubarModeIdle && g_menubar_waking_pop_tail >= 0);
    sync_waking_timer_on_main(needWakingTimer);
    sync_snap_timer_on_main(mode == PulkMenubarModeSnapping && g_snap_frame + 1 < PULK_SNAP_FRAME_COUNT);

    NSImage *nextIcon = nil;
    switch (mode) {
        case PulkMenubarModeDictating:
            nextIcon = make_menubar_icon(YES, bands);
            break;
        case PulkMenubarModeSnapping:
            nextIcon = make_snapping_menubar_frame(g_prev_menubar_snap_action, g_menubar_snap_action, g_snap_frame);
            break;
        case PulkMenubarModeWaking:
            nextIcon = make_waking_menubar_frame(g_waking_frame);
            break;
        case PulkMenubarModeIdle:
        default:
            if (g_menubar_waking_pop_tail >= 0) {
                nextIcon = make_waking_menubar_frame((uint32_t)(38 + g_menubar_waking_pop_tail));
            } else {
                nextIcon = make_menubar_icon(NO, NULL);
            }
            break;
    }
    if (nextIcon && g_status_item.button.image != nextIcon) {
        g_status_item.button.image = nextIcon;
    }
}

extern int32_t pulk_cmd_dict_add_entry(
    const uint8_t *heard_ptr,
    size_t heard_len,
    const uint8_t *meant_ptr,
    size_t meant_len);
extern int32_t pulk_cmd_dict_remove_entry(const uint8_t *heard_ptr, size_t heard_len);
extern size_t pulk_cmd_dict_list_tsv(uint8_t *buf, size_t cap);
extern int32_t pulk_cmd_config_set_hotkey(const uint8_t *ptr, size_t len);
extern int32_t pulk_cmd_config_ensure_file(void);
extern size_t pulk_cmd_locale_get(const uint8_t *key_ptr, size_t key_len, uint8_t *buf, size_t cap);

static NSString *L(NSString *key) {
    if (!key) return @"";
    static NSMutableDictionary<NSString *, NSString *> *s_cache = nil;
    static os_unfair_lock s_lock = OS_UNFAIR_LOCK_INIT;
    os_unfair_lock_lock(&s_lock);
    if (!s_cache) {
        s_cache = [[NSMutableDictionary alloc] initWithCapacity:64];
    }
    NSString *cached = s_cache[key];
    os_unfair_lock_unlock(&s_lock);
    if (cached) return cached;

    const char *k = [key UTF8String];
    if (!k) return key;
    uint8_t buf[512];
    size_t n = pulk_cmd_locale_get((const uint8_t *)k, strlen(k), buf, sizeof(buf));
    NSString *val = ns_from_utf8(buf, n) ?: key;
    os_unfair_lock_lock(&s_lock);
    s_cache[key] = val;
    os_unfair_lock_unlock(&s_lock);
    return val;
}
extern void pulk_cmd_lid_toggle_enabled(void);
extern void pulk_cmd_lid_set_cutoff(int32_t pct);

static IOPMAssertionID g_lid_assertion = 0;
static NSMenuItem *g_lid_toggle_item = nil;
static NSMenuItem *g_lid_status_item = nil;
static NSMenu *g_lid_cutoff_menu = nil;
static NSMenu *g_history_menu = nil;

void pulk_cmd_lid_set_awake(int32_t enable) {
    if (enable) {
        if (g_lid_assertion == 0) {
            IOPMAssertionID aid = 0;
            IOReturn rc = IOPMAssertionCreateWithName(
                kIOPMAssertionTypePreventUserIdleSystemSleep,
                kIOPMAssertionLevelOn,
                CFSTR("pulk/cmd: persisting agents while lid is closed"),
                &aid);
            if (rc == kIOReturnSuccess) {
                g_lid_assertion = aid;
            }
        }
    } else if (g_lid_assertion != 0) {
        IOPMAssertionRelease(g_lid_assertion);
        g_lid_assertion = 0;
    }
}

static _Atomic int32_t s_cached_power_pct = -1;
static _Atomic int32_t s_cached_power_on_ac = 1;
static _Atomic BOOL s_power_cache_valid = NO;

static void refresh_power_status_cache(void) {
    int32_t pct = -1;
    int32_t on_ac = 1;
    CFTypeRef info = IOPSCopyPowerSourcesInfo();
    if (info) {
        CFArrayRef list = IOPSCopyPowerSourcesList(info);
        if (list) {
            CFIndex count = CFArrayGetCount(list);
            for (CFIndex i = 0; i < count; i++) {
                CFDictionaryRef desc = IOPSGetPowerSourceDescription(info, CFArrayGetValueAtIndex(list, i));
                if (!desc) continue;
                CFStringRef psType = CFDictionaryGetValue(desc, CFSTR(kIOPSTypeKey));
                BOOL isInternal = (psType && CFStringCompare(psType, CFSTR(kIOPSInternalBatteryType), 0) == kCFCompareEqualTo);
                if (!isInternal && pct >= 0) continue;
                CFNumberRef cur = CFDictionaryGetValue(desc, CFSTR(kIOPSCurrentCapacityKey));
                CFNumberRef max = CFDictionaryGetValue(desc, CFSTR(kIOPSMaxCapacityKey));
                if (cur && max) {
                    int c = 0, m = 100;
                    CFNumberGetValue(cur, kCFNumberIntType, &c);
                    CFNumberGetValue(max, kCFNumberIntType, &m);
                    if (m > 0) pct = (c * 100) / m;
                }
                CFStringRef src = CFDictionaryGetValue(desc, CFSTR(kIOPSPowerSourceStateKey));
                if (src) {
                    on_ac = CFStringCompare(src, CFSTR(kIOPSACPowerValue), 0) == kCFCompareEqualTo ? 1 : 0;
                }
                if (isInternal) break;
            }
            CFRelease(list);
        }
        CFRelease(info);
    }
    atomic_store(&s_cached_power_pct, pct);
    atomic_store(&s_cached_power_on_ac, on_ac);
    atomic_store(&s_power_cache_valid, YES);
}

static void power_source_changed_cb(void *context) {
    (void)context;
    refresh_power_status_cache();
}

void pulk_cmd_power_status(int32_t *out_pct, int32_t *out_on_ac) {
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        refresh_power_status_cache();
        CFRunLoopSourceRef src = IOPSNotificationCreateRunLoopSource(power_source_changed_cb, NULL);
        if (src) {
            CFRunLoopAddSource(CFRunLoopGetMain(), src, kCFRunLoopCommonModes);
            CFRelease(src);
        }
    });
    if (out_pct) *out_pct = atomic_load(&s_cached_power_pct);
    if (out_on_ac) *out_on_ac = atomic_load(&s_cached_power_on_ac);
}

static BOOL is_macbook_hardware(void);

static BOOL system_menubar_shows_battery(void) {
    if (!is_macbook_hardware()) {
        return YES;
    }
    CFPropertyListRef val = CFPreferencesCopyAppValue(CFSTR("NSStatusItem VisibleCC Battery"), CFSTR("com.apple.controlcenter"));
    if (!val) {
        val = CFPreferencesCopyAppValue(CFSTR("NSStatusItem Visible Battery"), CFSTR("com.apple.controlcenter"));
    }
    BOOL visible = NO;
    if (val) {
        if (CFGetTypeID(val) == CFBooleanGetTypeID()) {
            visible = CFBooleanGetValue((CFBooleanRef)val);
        } else if ([(__bridge id)val respondsToSelector:@selector(boolValue)]) {
            visible = [(__bridge id)val boolValue];
        }
        CFRelease(val);
    }
    return visible;
}

static NSImage *battery_sf_icon(int32_t pct, BOOL on_ac) {
    static NSImage *s_icons[10] = { nil };
    int level = (pct >= 88) ? 0 : ((pct >= 63) ? 1 : ((pct >= 38) ? 2 : ((pct >= 13) ? 3 : 4)));
    int cacheIdx = level * 2 + (on_ac ? 1 : 0);
    if (s_icons[cacheIdx]) {
        return s_icons[cacheIdx];
    }
    static NSString *const kLevelIds[5] = {
        @"battery-100",
        @"battery-75",
        @"battery-50",
        @"battery-25",
        @"battery-0",
    };
    NSString *levelId = kLevelIds[level];
    NSImage *img = nil;
    if (!on_ac) {
        img = sprite_symbol_image(levelId, 16.0, YES);
    } else {
        img = pulk_bake_icon_image(NSMakeSize(16.0, 16.0), YES, YES, ^(CGContextRef ctx) {
            CGColorRef cgInk = shared_black_cgcolor();
            lookup_and_draw_symbol(ctx, levelId, 16.0, cgInk, 0.0);
            lookup_and_draw_symbol(ctx, @"battery-bolt", 16.0, cgInk, 1.15);
        });
    }
    if (img) {
        s_icons[cacheIdx] = img;
    }
    return img;
}

void pulk_cmd_menu_update_lid_status(
    const uint8_t *status_utf8,
    size_t status_len,
    const uint8_t *batt_utf8,
    size_t batt_len,
    int32_t holding,
    int32_t enabled,
    int32_t cutoff,
    int32_t pct,
    int32_t on_ac) {
    BOOL isHolding = (holding != 0);
    NSString *status = ns_from_utf8(status_utf8, status_len) ?: L(@"wakey.status.idle");
    NSString *batt = ns_from_utf8(batt_utf8, batt_len);
    dispatch_async(dispatch_get_main_queue(), ^{
        g_lid_holding = isHolding;
        if (isHolding && g_clamshell_closed) {
            g_held_while_lid_closed = YES;
        }
        if (!isHolding && g_menubar_waking) {
            g_menubar_waking = NO;
            g_menubar_waking_pop_tail = 0;
            refresh_menubar_icon_on_main(NULL);
        }
        if (g_header_item) {
            BOOL hide = system_menubar_shows_battery() || pct < 0;
            g_header_item.hidden = hide;
            if (g_header_sep) g_header_sep.hidden = hide;
            if (!hide) {
                g_header_item.title = batt ?: [NSString stringWithFormat:@"%d%%", pct];
                g_header_item.image = battery_sf_icon(pct, on_ac != 0);
            }
        }
        if (g_persist_item) {
            NSString *offLabel = L(@"common.off");
            NSString *badge = (enabled && ![status hasPrefix:offLabel]) ? L(@"common.on") : offLabel;
            g_persist_item.title = [NSString stringWithFormat:@"%@ (%@)", L(@"menu.wakey"), badge];
        }
        if (g_lid_status_item) g_lid_status_item.title = status ?: L(@"wakey.status.idle");
        if (g_lid_toggle_item) g_lid_toggle_item.state = enabled ? NSControlStateValueOn : NSControlStateValueOff;
        if (g_lid_cutoff_menu) {
            for (NSMenuItem *item in g_lid_cutoff_menu.itemArray) {
                item.state = (item.tag == cutoff) ? NSControlStateValueOn : NSControlStateValueOff;
            }
        }
    });
}

typedef NS_ENUM(NSInteger, PulkPrefsTab) {
    PulkPrefsTabVocab = 0,
    PulkPrefsTabTypos = 1,
    PulkPrefsTabShortcuts = 2,
    PulkPrefsTabCopyedit = 3,
};

@interface PulkCmdDictWindowController : NSObject <NSTableViewDataSource, NSTableViewDelegate>
- (void)showWindow;
@end

@implementation PulkCmdDictWindowController {
    NSWindow *_window;
    NSSegmentedControl *_tabs;
    NSTableView *_table;
    NSView *_card;
    NSView *_copyeditView;
    NSTextField *_leftField;
    NSTextField *_arrowLabel;
    NSTextField *_rightField;
    NSButton *_addBtn;
    NSTextField *_emptyLabel;
    NSButton *_removeBtn;
    NSButton *_stripCheck;
    NSButton *_grammarCheck;
    NSButton *_punctCheck;
    NSMutableArray<NSArray<NSString *> *> *_rows;
}

- (PulkPrefsTab)activeTab {
    return _tabs ? (PulkPrefsTab)_tabs.selectedSegment : PulkPrefsTabVocab;
}

- (void)updateButtons {
    BOOL isCopyedit = ([self activeTab] == PulkPrefsTabCopyedit);
    if (_removeBtn) {
        _removeBtn.hidden = isCopyedit;
        _removeBtn.enabled = !isCopyedit && (_table.selectedRow >= 0 && _table.selectedRow < (NSInteger)_rows.count);
    }
    if (_emptyLabel) {
        _emptyLabel.hidden = isCopyedit || (_rows.count > 0);
    }
}

static NSTableColumn *add_sortable_column(NSTableView *table, NSString *ident, NSString *title, CGFloat width) {
    NSTableColumn *col = [[NSTableColumn alloc] initWithIdentifier:ident];
    col.title = title;
    col.width = width;
    col.sortDescriptorPrototype = [NSSortDescriptor sortDescriptorWithKey:ident
                                                                ascending:YES
                                                                 selector:@selector(localizedCaseInsensitiveCompare:)];
    [table addTableColumn:col];
    return col;
}

- (void)syncTabLayout {
    PulkPrefsTab tab = [self activeTab];
    BOOL isVocab = (tab == PulkPrefsTabVocab);
    BOOL isCopyedit = (tab == PulkPrefsTabCopyedit);

    _leftField.hidden = isCopyedit;
    _addBtn.hidden = isCopyedit;
    _arrowLabel.hidden = isVocab || isCopyedit;
    _rightField.hidden = isVocab || isCopyedit;
    _table.enclosingScrollView.hidden = isCopyedit;
    _copyeditView.hidden = !isCopyedit;

    if (isVocab) {
        _leftField.frame = NSMakeRect(16, 258, 340, 24);
        _leftField.placeholderString = L(@"lingo.vocab.placeholder");
        _emptyLabel.stringValue = L(@"lingo.vocab.empty");
    } else if (tab == PulkPrefsTabTypos) {
        _leftField.frame = NSMakeRect(16, 258, 156, 24);
        _leftField.placeholderString = L(@"lingo.typos.heard_placeholder");
        _rightField.placeholderString = L(@"lingo.typos.meant_placeholder");
        _emptyLabel.stringValue = L(@"lingo.typos.empty");
    } else if (tab == PulkPrefsTabShortcuts) {
        _leftField.frame = NSMakeRect(16, 258, 156, 24);
        _leftField.placeholderString = L(@"lingo.shortcuts.trigger_placeholder");
        _rightField.placeholderString = L(@"lingo.shortcuts.expand_placeholder");
        _emptyLabel.stringValue = L(@"lingo.shortcuts.empty");
    }

    while (_table.tableColumns.count > 0) {
        [_table removeTableColumn:_table.tableColumns.lastObject];
    }
    NSTableColumn *primary = nil;
    if (isVocab) {
        primary = add_sortable_column(_table, @"col0", L(@"lingo.tab.vocab"), 392);
    } else if (tab == PulkPrefsTabTypos) {
        primary = add_sortable_column(_table, @"col0", L(@"lingo.typos.col_heard"), 194);
        add_sortable_column(_table, @"col1", L(@"lingo.typos.col_meant"), 194);
    } else if (tab == PulkPrefsTabShortcuts) {
        primary = add_sortable_column(_table, @"col0", L(@"lingo.shortcuts.col_trigger"), 156);
        add_sortable_column(_table, @"col1", L(@"lingo.shortcuts.col_expand"), 232);
    }
    if (primary) {
        _table.sortDescriptors = @[primary.sortDescriptorPrototype];
    }

    _card.frame = isCopyedit ? NSMakeRect(16, 52, 408, 230) : NSMakeRect(16, 52, 408, 194);
    _table.enclosingScrollView.frame = _card.bounds;
    _copyeditView.frame = _card.bounds;
    _leftField.stringValue = @"";
    _rightField.stringValue = @"";
}

- (void)sortRows {
    NSSortDescriptor *sd = _table.sortDescriptors.firstObject;
    if (!sd || _rows.count < 2) return;
    NSUInteger col = [sd.key isEqualToString:@"col1"] ? 1 : 0;
    BOOL asc = sd.ascending;
    [_rows sortUsingComparator:^NSComparisonResult(NSArray<NSString *> *a, NSArray<NSString *> *b) {
        NSComparisonResult r = [a[col] localizedCaseInsensitiveCompare:b[col]];
        return asc ? r : (NSComparisonResult)(-r);
    }];
}

- (void)tableView:(NSTableView *)tableView sortDescriptorsDidChange:(NSArray<NSSortDescriptor *> *)oldDescriptors {
    (void)tableView;
    (void)oldDescriptors;
    [self sortRows];
    [_table reloadData];
    [self updateButtons];
}

- (void)reloadRows {
    if (!_rows) _rows = [[NSMutableArray alloc] init];
    [_rows removeAllObjects];
    PulkPrefsTab tab = [self activeTab];
    if (tab == PulkPrefsTabCopyedit) {
        int32_t strip = 0, grammar = 1, punct = 1;
        pulk_cmd_copyedit_get(&strip, &grammar, &punct);
        _stripCheck.state = strip ? NSControlStateValueOn : NSControlStateValueOff;
        _grammarCheck.state = grammar ? NSControlStateValueOn : NSControlStateValueOff;
        _punctCheck.state = punct ? NSControlStateValueOn : NSControlStateValueOff;
        [self updateButtons];
        return;
    }

    uint8_t buf[32768];
    size_t n = 0;
    if (tab == PulkPrefsTabVocab) {
        n = pulk_cmd_vocab_list(buf, sizeof(buf));
    } else if (tab == PulkPrefsTabTypos) {
        n = pulk_cmd_dict_list_tsv(buf, sizeof(buf));
    } else if (tab == PulkPrefsTabShortcuts) {
        n = pulk_cmd_shortcut_list_tsv(buf, sizeof(buf));
    }
    if (n > 0) {
        NSString *text = ns_from_utf8(buf, n);
        for (NSString *line in [text componentsSeparatedByString:@"\n"]) {
            if (line.length == 0) continue;
            if (tab == PulkPrefsTabVocab) {
                [_rows addObject:@[line, @""]];
            } else {
                NSRange r = [line rangeOfString:@"\t"];
                if (r.location != NSNotFound) {
                    [_rows addObject:@[[line substringToIndex:r.location], [line substringFromIndex:r.location + 1]]];
                }
            }
        }
    }
    [self sortRows];
    [_table reloadData];
    [self updateButtons];
}

- (void)ensureWindow {
    if (_window) return;
    _window = [[NSWindow alloc]
        initWithContentRect:NSMakeRect(0, 0, 440, 340)
                  styleMask:(NSWindowStyleMaskTitled | NSWindowStyleMaskClosable)
                    backing:NSBackingStoreBuffered
                      defer:NO];
    _window.title = L(@"dict.title");
    _window.titleVisibility = NSWindowTitleVisible;
    _window.releasedWhenClosed = NO;
    [_window center];

    NSView *root = _window.contentView;

    _tabs = [NSSegmentedControl segmentedControlWithLabels:@[
        L(@"lingo.tab.vocab"),
        L(@"lingo.tab.typos"),
        L(@"lingo.tab.shortcuts"),
        L(@"lingo.tab.copyedit")
    ] trackingMode:NSSegmentSwitchTrackingSelectOne target:self action:@selector(onTabChanged:)];
    _tabs.frame = NSMakeRect(16, 298, 408, 26);
    _tabs.selectedSegment = 0;
    for (NSInteger i = 0; i < 4; i++) {
        [_tabs setWidth:100.0 forSegment:i];
    }
    [root addSubview:_tabs];

    _leftField = [[NSTextField alloc] initWithFrame:NSMakeRect(16, 258, 340, 24)];
    _leftField.bezelStyle = NSTextFieldRoundedBezel;
    [root addSubview:_leftField];

    _arrowLabel = [NSTextField labelWithString:@""];
    NSImage *arrowImg = sprite_symbol_image(@"arrow-right", 12.0, NO);
    if (arrowImg) {
        NSTextAttachment *att = [[NSTextAttachment alloc] init];
        att.image = arrowImg;
        att.bounds = CGRectMake(0, -1.5, 12.0, 12.0);
        _arrowLabel.attributedStringValue = [NSAttributedString attributedStringWithAttachment:att];
    } else {
        _arrowLabel.stringValue = @"→";
    }
    _arrowLabel.frame = NSMakeRect(176, 260, 16, 20);
    _arrowLabel.alignment = NSTextAlignmentCenter;
    _arrowLabel.textColor = [NSColor secondaryLabelColor];
    [root addSubview:_arrowLabel];

    _rightField = [[NSTextField alloc] initWithFrame:NSMakeRect(196, 258, 160, 24)];
    _rightField.bezelStyle = NSTextFieldRoundedBezel;
    [root addSubview:_rightField];

    _addBtn = [NSButton buttonWithTitle:L(@"dict.add") target:self action:@selector(onAdd:)];
    _addBtn.frame = NSMakeRect(364, 256, 60, 28);
    _addBtn.bezelStyle = NSBezelStyleRounded;
    _addBtn.keyEquivalent = @"\r";
    [root addSubview:_addBtn];

    _card = [[NSView alloc] initWithFrame:NSMakeRect(16, 52, 408, 194)];
    _card.wantsLayer = YES;
    _card.layer.cornerRadius = 8.0;
    _card.layer.masksToBounds = YES;
    _card.layer.borderWidth = 1.0;
    _card.layer.borderColor = [NSColor separatorColor].CGColor;
    [root addSubview:_card];

    NSScrollView *scroll = [[NSScrollView alloc] initWithFrame:_card.bounds];
    scroll.hasVerticalScroller = YES;
    scroll.borderType = NSNoBorder;

    _table = [[NSTableView alloc] initWithFrame:scroll.bounds];
    _table.dataSource = self;
    _table.delegate = self;
    _table.style = NSTableViewStyleInset;
    _table.rowHeight = 26.0;
    _table.usesAlternatingRowBackgroundColors = YES;

    scroll.documentView = _table;
    [_card addSubview:scroll];

    _copyeditView = [[NSView alloc] initWithFrame:_card.bounds];
    _copyeditView.hidden = YES;
    _stripCheck = [NSButton checkboxWithTitle:L(@"lingo.copyedit.strip_fillers") target:self action:@selector(onCopyeditChanged:)];
    _stripCheck.frame = NSMakeRect(18, 174, 372, 22);
    [_copyeditView addSubview:_stripCheck];

    _grammarCheck = [NSButton checkboxWithTitle:L(@"lingo.copyedit.grammar_fixes") target:self action:@selector(onCopyeditChanged:)];
    _grammarCheck.frame = NSMakeRect(18, 134, 372, 22);
    [_copyeditView addSubview:_grammarCheck];

    _punctCheck = [NSButton checkboxWithTitle:L(@"lingo.copyedit.auto_punctuation") target:self action:@selector(onCopyeditChanged:)];
    _punctCheck.frame = NSMakeRect(18, 94, 372, 22);
    [_copyeditView addSubview:_punctCheck];
    [_card addSubview:_copyeditView];

    _emptyLabel = [NSTextField labelWithString:L(@"lingo.vocab.empty")];
    _emptyLabel.frame = NSMakeRect(0, 80, 408, 20);
    _emptyLabel.alignment = NSTextAlignmentCenter;
    _emptyLabel.textColor = [NSColor tertiaryLabelColor];
    [_card addSubview:_emptyLabel];

    _removeBtn = [NSButton buttonWithTitle:L(@"dict.remove") target:self action:@selector(onRemove:)];
    _removeBtn.frame = NSMakeRect(16, 14, 82, 28);
    _removeBtn.enabled = NO;
    [root addSubview:_removeBtn];

    NSButton *jsonBtn = [NSButton buttonWithTitle:L(@"dict.json") target:self action:@selector(onOpenJson:)];
    jsonBtn.frame = NSMakeRect(284, 14, 66, 28);
    [root addSubview:jsonBtn];

    NSButton *doneBtn = [NSButton buttonWithTitle:L(@"dict.done") target:self action:@selector(onDone:)];
    doneBtn.frame = NSMakeRect(358, 14, 66, 28);
    [root addSubview:doneBtn];
}

- (void)onTabChanged:(id)sender {
    (void)sender;
    [self syncTabLayout];
    [self reloadRows];
    if ([self activeTab] != PulkPrefsTabCopyedit) {
        [_window makeFirstResponder:_leftField];
    }
}

- (void)onCopyeditChanged:(id)sender {
    (void)sender;
    pulk_cmd_copyedit_set(
        _stripCheck.state == NSControlStateValueOn ? 1 : 0,
        _grammarCheck.state == NSControlStateValueOn ? 1 : 0,
        _punctCheck.state == NSControlStateValueOn ? 1 : 0
    );
}

- (void)showWindow {
    [self ensureWindow];
    [self syncTabLayout];
    [self reloadRows];
    [NSApp activateIgnoringOtherApps:YES];
    [_window makeKeyAndOrderFront:nil];
    if ([self activeTab] != PulkPrefsTabCopyedit) {
        [_window makeFirstResponder:_leftField];
    }
}

- (void)onAdd:(id)sender {
    (void)sender;
    PulkPrefsTab tab = [self activeTab];
    NSCharacterSet *ws = [NSCharacterSet whitespaceAndNewlineCharacterSet];
    NSString *left = [_leftField.stringValue stringByTrimmingCharactersInSet:ws];
    NSString *right = [_rightField.stringValue stringByTrimmingCharactersInSet:ws];
    if (left.length == 0) return;

    const char *lUtf8 = [left UTF8String];
    if (!lUtf8) return;

    int32_t rc = -1;
    if (tab == PulkPrefsTabVocab) {
        rc = pulk_cmd_vocab_add((const uint8_t *)lUtf8, strlen(lUtf8));
    } else if (tab == PulkPrefsTabTypos || tab == PulkPrefsTabShortcuts) {
        if (right.length == 0) return;
        const char *rUtf8 = [right UTF8String];
        if (rUtf8) {
            rc = (tab == PulkPrefsTabTypos)
                ? pulk_cmd_dict_add_entry((const uint8_t *)lUtf8, strlen(lUtf8), (const uint8_t *)rUtf8, strlen(rUtf8))
                : pulk_cmd_shortcut_add((const uint8_t *)lUtf8, strlen(lUtf8), (const uint8_t *)rUtf8, strlen(rUtf8));
        }
    }
    if (rc == 0) {
        _leftField.stringValue = @"";
        _rightField.stringValue = @"";
        [self reloadRows];
        [_window makeFirstResponder:_leftField];
    }
}

- (void)onRemove:(id)sender {
    (void)sender;
    NSInteger row = _table.selectedRow;
    if (row < 0 || row >= (NSInteger)_rows.count) return;
    NSString *key = _rows[(NSUInteger)row][0];
    const char *kUtf8 = [key UTF8String];
    if (!kUtf8) return;

    PulkPrefsTab tab = [self activeTab];
    int32_t rc = -1;
    if (tab == PulkPrefsTabVocab) {
        rc = pulk_cmd_vocab_remove((const uint8_t *)kUtf8, strlen(kUtf8));
    } else if (tab == PulkPrefsTabTypos) {
        rc = pulk_cmd_dict_remove_entry((const uint8_t *)kUtf8, strlen(kUtf8));
    } else if (tab == PulkPrefsTabShortcuts) {
        rc = pulk_cmd_shortcut_remove((const uint8_t *)kUtf8, strlen(kUtf8));
    }
    if (rc == 0) {
        [self reloadRows];
    }
}

- (void)onOpenJson:(id)sender {
    (void)sender;
    pulk_cmd_config_ensure_file();
    NSString *path = [NSHomeDirectory() stringByAppendingPathComponent:@".pulk/cmd.json"];
    [[NSWorkspace sharedWorkspace] openURL:[NSURL fileURLWithPath:path]];
}

- (void)onDone:(id)sender {
    (void)sender;
    [_window orderOut:nil];
}

- (NSInteger)numberOfRowsInTableView:(NSTableView *)tableView {
    (void)tableView;
    return (NSInteger)_rows.count;
}

- (id)tableView:(NSTableView *)tableView objectValueForTableColumn:(NSTableColumn *)tableColumn row:(NSInteger)row {
    (void)tableView;
    if (row < 0 || row >= (NSInteger)_rows.count) return @"";
    NSArray<NSString *> *entry = _rows[(NSUInteger)row];
    return [tableColumn.identifier isEqualToString:@"col0"] ? entry[0] : entry[1];
}

- (void)tableViewSelectionDidChange:(NSNotification *)notification {
    (void)notification;
    [self updateButtons];
}
@end

static PulkCmdDictWindowController *g_dict_ctrl = nil;

@interface PulkCmdMenuTarget : NSObject
- (void)openDictionary:(id)sender;
- (void)selectHotkey:(NSMenuItem *)sender;
- (void)toggleLid:(id)sender;
- (void)setLidCutoff:(NSMenuItem *)sender;
- (void)snapWindow:(NSMenuItem *)sender;
- (void)copyHistoryItem:(NSMenuItem *)sender;
- (void)clearHistory:(id)sender;
- (void)quitApp:(id)sender;
@end

static PulkCmdMenuTarget *g_menu_target = nil;
static void rebuild_history_menu_on_main(void) {
    if (!g_history_menu) return;
    [g_history_menu removeAllItems];
    if (!g_history || g_history.count == 0) {
        NSMenuItem *empty = [[NSMenuItem alloc] initWithTitle:L(@"dictation.recent.empty") action:nil keyEquivalent:@""];
        empty.enabled = NO;
        [g_history_menu addItem:empty];
        return;
    }
    for (NSString *entry in g_history) {
        NSString *oneLine = [[entry stringByReplacingOccurrencesOfString:@"\n" withString:@" "]
            stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
        NSString *label = (oneLine.length > 36)
            ? [[[oneLine substringToIndex:36] stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceCharacterSet]] stringByAppendingString:@"…"]
            : oneLine;
        NSMenuItem *item = [[NSMenuItem alloc] initWithTitle:label
                                                      action:@selector(copyHistoryItem:)
                                               keyEquivalent:@""];
        item.target = g_menu_target;
        item.representedObject = entry;
        item.toolTip = entry;
        [g_history_menu addItem:item];
    }
    [g_history_menu addItem:[NSMenuItem separatorItem]];
    NSMenuItem *clear = [[NSMenuItem alloc] initWithTitle:L(@"dictation.recent.clear")
                                                   action:@selector(clearHistory:)
                                            keyEquivalent:@""];
    clear.target = g_menu_target;
    [g_history_menu addItem:clear];
}

static NSString *history_file_path(void) {
    NSString *dir = [NSHomeDirectory() stringByAppendingPathComponent:@".pulk"];
    return [dir stringByAppendingPathComponent:@"history.json"];
}

static void save_history_to_disk(void) {
    if (!g_history) return;
    NSArray<NSString *> *snapshot = [g_history copy];
    static dispatch_queue_t s_io_queue = nil;
    static dispatch_once_t onceIo;
    dispatch_once(&onceIo, ^{
        s_io_queue = dispatch_queue_create("pulk.history.io", DISPATCH_QUEUE_SERIAL);
    });
    dispatch_async(s_io_queue, ^{
        NSString *path = history_file_path();
        NSString *dir = [path stringByDeletingLastPathComponent];
        [[NSFileManager defaultManager] createDirectoryAtPath:dir withIntermediateDirectories:YES attributes:nil error:nil];
        NSData *data = [NSJSONSerialization dataWithJSONObject:snapshot options:NSJSONWritingPrettyPrinted error:nil];
        if (data) {
            [data writeToFile:path atomically:YES];
        }
    });
}

static void load_history_from_disk(void) {
    if (!g_history) {
        g_history = [[NSMutableArray alloc] init];
    }
    NSData *data = [NSData dataWithContentsOfFile:history_file_path()];
    if (!data) return;
    id obj = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
    if (![obj isKindOfClass:[NSArray class]]) return;
    [g_history removeAllObjects];
    for (id item in (NSArray *)obj) {
        if ([item isKindOfClass:[NSString class]] && ((NSString *)item).length > 0) {
            [g_history addObject:item];
            if (g_history.count >= 10) break;
        }
    }
}

void pulk_cmd_menu_add_history(const uint8_t *utf8, size_t len) {
    NSString *text = ns_from_utf8(utf8, len);
    if (!text || text.length == 0) return;
    dispatch_async(dispatch_get_main_queue(), ^{
        if (!g_history) {
            g_history = [[NSMutableArray alloc] init];
        }
        [g_history insertObject:text atIndex:0];
        if (g_history.count > 10) {
            [g_history removeObjectsInRange:NSMakeRange(10, g_history.count - 10)];
        }
        save_history_to_disk();
        rebuild_history_menu_on_main();
    });
}

static NSString *hotkey_badge_for_name(NSString *name);
@implementation PulkCmdMenuTarget
- (void)openDictionary:(id)sender {
    (void)sender;
    if (!g_dict_ctrl) {
        g_dict_ctrl = [[PulkCmdDictWindowController alloc] init];
    }
    [g_dict_ctrl showWindow];
}
- (void)selectHotkey:(NSMenuItem *)sender {
    NSString *name = [sender.representedObject isKindOfClass:[NSString class]]
        ? (NSString *)sender.representedObject
        : @"fn";
    uint16_t code = (uint16_t)sender.tag;
    if (g_hotkey_state) {
        if (g_hotkey_state->pressed) {
            g_hotkey_state->pressed = 0;
            if (g_hotkey_state->on_release) g_hotkey_state->on_release(g_hotkey_state->ctx);
        }
        uint16_t old_code = g_hotkey_state->keycode;
        g_hotkey_state->keycode = code;
        if (is_modifier_keycode(old_code) != is_modifier_keycode(code) && g_hotkey_loop) {
            if (g_event_tap_source) {
                CFRunLoopRemoveSource(g_hotkey_loop, g_event_tap_source, kCFRunLoopCommonModes);
                CFRelease(g_event_tap_source);
                g_event_tap_source = NULL;
            }
            if (g_event_tap) {
                CGEventTapEnable(g_event_tap, false);
                CFRelease(g_event_tap);
                g_event_tap = NULL;
            }
            CGEventMask mask = CGEventMaskBit(kCGEventKeyDown) |
                               CGEventMaskBit(kCGEventFlagsChanged);
            if (!is_modifier_keycode(code)) {
                mask |= CGEventMaskBit(kCGEventKeyUp);
            }
            CFMachPortRef tap = CGEventTapCreate(
                kCGSessionEventTap,
                kCGHeadInsertEventTap,
                kCGEventTapOptionDefault,
                mask,
                hotkey_callback,
                g_hotkey_state
            );
            if (tap) {
                CFRunLoopSourceRef source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0);
                g_event_tap = tap;
                g_event_tap_source = source;
                CFRunLoopAddSource(g_hotkey_loop, source, kCFRunLoopCommonModes);
                CGEventTapEnable(tap, true);
            }
        }
    }
    g_hotkey_label = name;
    if (g_dictation_item) {
        g_dictation_item.title = [NSString stringWithFormat:@"%@ (%@)", L(@"menu.dictation"), hotkey_badge_for_name(name)];
    }
    if (g_hud_panel) {
        if (code == PULK_CMD_KEYCODE_OFF) {
            [g_hud_panel orderOut:nil];
        } else {
            apply_hud_mode(PulkCmdHudModeDocked);
            [g_hud_panel orderFrontRegardless];
        }
    }
    if (g_hotkey_menu) {
        for (NSMenuItem *item in g_hotkey_menu.itemArray) {
            item.state = ([item.representedObject isEqualToString:name])
                ? NSControlStateValueOn
                : NSControlStateValueOff;
        }
    }
    const char *utf8 = [name UTF8String];
    if (utf8) {
        pulk_cmd_config_set_hotkey((const uint8_t *)utf8, strlen(utf8));
    }
}
- (void)toggleLid:(id)sender { (void)sender; pulk_cmd_lid_toggle_enabled(); }
- (void)setLidCutoff:(NSMenuItem *)sender { pulk_cmd_lid_set_cutoff((int32_t)sender.tag); }
static os_unfair_lock g_window_frames_lock = OS_UNFAIR_LOCK_INIT;
static NSMutableDictionary<NSNumber *, NSMutableArray<NSValue *> *> *g_saved_window_frames = nil;
static NSMenuItem *g_window_undo_item = nil;

static dispatch_queue_t snap_ax_queue(void) {
    static dispatch_queue_t s_q = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        s_q = dispatch_queue_create("pulk.ax.snap", DISPATCH_QUEUE_SERIAL);
    });
    return s_q;
}

static void update_window_undo_item_on_main(void) {
    if (!g_window_undo_item) return;
    NSRunningApplication *front = [[NSWorkspace sharedWorkspace] frontmostApplication];
    NSUInteger depth = 0;
    os_unfair_lock_lock(&g_window_frames_lock);
    if (front && g_saved_window_frames) {
        depth = g_saved_window_frames[@(front.processIdentifier)].count;
    }
    os_unfair_lock_unlock(&g_window_frames_lock);
    g_window_undo_item.title = (depth > 0)
        ? [NSString stringWithFormat:@"%@ (%lu)", L(@"window.restore"), (unsigned long)depth]
        : L(@"window.restore");
    g_window_undo_item.enabled = (depth > 0);
}

static BOOL rects_close(NSRect a, NSRect b) {
    return fabs(a.origin.x - b.origin.x) < 4.0 &&
           fabs(a.origin.y - b.origin.y) < 4.0 &&
           fabs(a.size.width - b.size.width) < 4.0 &&
           fabs(a.size.height - b.size.height) < 4.0;
}

static _Atomic uint64_t g_ax_snap_gen = 0;

static void ax_apply_rect(AXUIElementRef win, NSRect r) {
    CGPoint p = r.origin;
    CGSize sz = r.size;
    AXValueRef pv = AXValueCreate(kAXValueCGPointType, &p);
    AXValueRef sv = AXValueCreate(kAXValueCGSizeType, &sz);
    if (pv) {
        AXUIElementSetAttributeValue(win, kAXPositionAttribute, pv);
        CFRelease(pv);
    }
    if (sv) {
        AXUIElementSetAttributeValue(win, kAXSizeAttribute, sv);
        CFRelease(sv);
    }
}

static void snap_front_window_async(int32_t action) {
    dispatch_async(dispatch_get_main_queue(), ^{
        NSRunningApplication *front = [[NSWorkspace sharedWorkspace] frontmostApplication];
        if (!front || front.processIdentifier == getpid()) {
            return;
        }
        int32_t nextAct = (action >= 0 && action <= 3) ? action : 2;
        if (g_menubar_snap_action >= 0) {
            g_prev_menubar_snap_action = g_menubar_snap_action;
        }
        g_menubar_snap_action = nextAct;
        g_snap_frame = 0;
        uint64_t snapGen = ++g_menubar_snap_gen;
        refresh_menubar_icon_on_main(NULL);
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.95 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
            if (snapGen == g_menubar_snap_gen) {
                g_prev_menubar_snap_action = nextAct;
                g_menubar_snap_action = -1;
                refresh_menubar_icon_on_main(NULL);
            }
        });
        pid_t pid = front.processIdentifier;
        NSArray<NSScreen *> *screens = [NSScreen screens];
        CGFloat primaryH = screens.count > 0 ? screens[0].frame.size.height : 900.0;
        NSScreen *mainSc = [NSScreen mainScreen];
        NSRect defaultVis = mainSc ? mainSc.visibleFrame : NSMakeRect(0, 0, 1440, 900);
        NSMutableArray<NSValue *> *scFrames = [NSMutableArray arrayWithCapacity:screens.count];
        NSMutableArray<NSValue *> *visFrames = [NSMutableArray arrayWithCapacity:screens.count];
        for (NSScreen *s in screens) {
            [scFrames addObject:[NSValue valueWithRect:s.frame]];
            [visFrames addObject:[NSValue valueWithRect:s.visibleFrame]];
        }
        int32_t limit = pulk_cmd_config_window_undo_limit();

        // Execute cross-process AX Mach IPC off the global CGEventTap main thread.
        dispatch_async(snap_ax_queue(), ^{
            @autoreleasepool {
                AXUIElementRef app = AXUIElementCreateApplication(pid);
                if (!app) return;
                AXUIElementSetMessagingTimeout(app, 0.25f);

                CFTypeRef winRef = NULL;
                if (AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute, &winRef) != kAXErrorSuccess || !winRef) {
                    CFRelease(app);
                    return;
                }
                AXUIElementRef win = (AXUIElementRef)winRef;

                NSRect curRect = NSZeroRect;
                if (!ax_copy_rect(win, &curRect)) {
                    CFRelease(win);
                    CFRelease(app);
                    return;
                }
                CGFloat cx = curRect.origin.x + curRect.size.width * 0.5;
                CGFloat cy = primaryH - (curRect.origin.y + curRect.size.height * 0.5);
                NSRect vis = defaultVis;
                for (NSUInteger i = 0; i < scFrames.count; i++) {
                    if (NSPointInRect(NSMakePoint(cx, cy), [scFrames[i] rectValue])) {
                        vis = [visFrames[i] rectValue];
                        break;
                    }
                }
                CGFloat axX = vis.origin.x;
                CGFloat axY = primaryH - (vis.origin.y + vis.size.height);
                CGFloat axW = vis.size.width;
                CGFloat axH = vis.size.height;

                NSRect leftRect = NSMakeRect(axX, axY, floor(axW * 0.5), axH);
                NSRect rightRect = NSMakeRect(axX + floor(axW * 0.5), axY, ceil(axW * 0.5), axH);
                NSRect fillRect = NSMakeRect(axX, axY, axW, axH);

                NSRect targetRect = curRect;
                BOOL apply = YES;
                os_unfair_lock_lock(&g_window_frames_lock);
                if (!g_saved_window_frames) {
                    g_saved_window_frames = [[NSMutableDictionary alloc] init];
                } else if (g_saved_window_frames.count > 64) {
                    [g_saved_window_frames removeAllObjects];
                }
                if (action == 3) {
                    NSMutableArray<NSValue *> *stack = g_saved_window_frames[@(pid)];
                    if (stack.count > 0) {
                        targetRect = [[stack lastObject] rectValue];
                        [stack removeLastObject];
                    } else {
                        apply = NO;
                    }
                } else {
                    targetRect = (action == 0) ? leftRect : ((action == 1) ? rightRect : fillRect);
                    if (!rects_close(curRect, targetRect)) {
                        if (limit > 0) {
                            NSMutableArray<NSValue *> *stack = g_saved_window_frames[@(pid)];
                            if (!stack) {
                                stack = [[NSMutableArray alloc] init];
                                g_saved_window_frames[@(pid)] = stack;
                            }
                            if (stack.count == 0 || !rects_close([[stack lastObject] rectValue], curRect)) {
                                [stack addObject:[NSValue valueWithRect:curRect]];
                            }
                            while ((int32_t)stack.count > limit) {
                                [stack removeObjectAtIndex:0];
                            }
                        }
                    } else {
                        apply = NO;
                    }
                }
                os_unfair_lock_unlock(&g_window_frames_lock);

                if (apply) {
                    PulkSnapWiggleMode wiggleMode = classify_snap_wiggle_mode(targetRect, axX, axX + axW, 4.0);
                    uint64_t myGen = atomic_fetch_add(&g_ax_snap_gen, 1) + 1;
                    AXUIElementSetMessagingTimeout(app, 0.04f);
                    CFAbsoluteTime t0 = CFAbsoluteTimeGetCurrent();
                    while (atomic_load(&g_ax_snap_gen) == myGen) {
                        float u = (float)((CFAbsoluteTimeGetCurrent() - t0) / 0.22);
                        if (u >= 1.0f) {
                            ax_apply_rect(win, targetRect);
                            break;
                        }
                        NSRect stepRect = pulk_snap_wiggle_rect(curRect, targetRect, u, wiggleMode, 28.0, 18.0, 120.0, 80.0);
                        ax_apply_rect(win, stepRect);
                        usleep(14000);
                    }
                }

                CFRelease(win);
                CFRelease(app);

                dispatch_async(dispatch_get_main_queue(), ^{
                    update_window_undo_item_on_main();
                });
            }
        });
    });
}

- (void)snapWindow:(NSMenuItem *)sender { snap_front_window_async((int32_t)sender.tag); }
- (void)menuNeedsUpdate:(NSMenu *)menu {
    (void)menu;
    update_window_undo_item_on_main();
}
- (void)copyHistoryItem:(NSMenuItem *)sender {
    NSString *text = [sender.representedObject isKindOfClass:[NSString class]]
        ? (NSString *)sender.representedObject
        : nil;
    if (text.length > 0) {
        pasteboard_set_string(text);
    }
}
- (void)clearHistory:(id)sender {
    (void)sender;
    if (g_history) {
        [g_history removeAllObjects];
    }
    save_history_to_disk();
    rebuild_history_menu_on_main();
}
- (void)quitApp:(id)sender { (void)sender; pulk_cmd_hotkey_stop(); }
@end

static NSString *hotkey_badge_for_name(NSString *name) {
    NSString *lower = name ? [name lowercaseString] : @"fn";
    if ([lower isEqualToString:@"off"] || [lower isEqualToString:@"none"]) return L(@"common.off");
    if ([lower isEqualToString:@"fn"] || [lower isEqualToString:@"globe"]) return L(@"hotkey.fn");
    if ([lower isEqualToString:@"right-option"] || [lower isEqualToString:@"roption"] || [lower isEqualToString:@"ralt"]) return @"R⌥";
    if ([lower isEqualToString:@"left-option"] || [lower isEqualToString:@"loption"] || [lower isEqualToString:@"option"] || [lower isEqualToString:@"alt"]) return @"L⌥";
    if ([lower isEqualToString:@"right-command"] || [lower isEqualToString:@"rcmd"]) return @"R⌘";
    if ([lower isEqualToString:@"left-command"] || [lower isEqualToString:@"lcmd"] || [lower isEqualToString:@"cmd"]) return @"L⌘";
    if ([lower isEqualToString:@"left-control"] || [lower isEqualToString:@"lctrl"] || [lower isEqualToString:@"control"] || [lower isEqualToString:@"ctrl"]) return @"L⌃";
    if ([lower isEqualToString:@"right-control"] || [lower isEqualToString:@"rctrl"]) return @"R⌃";
    if ([lower isEqualToString:@"left-shift"] || [lower isEqualToString:@"lshift"] || [lower isEqualToString:@"shift"]) return @"L⇧";
    if ([lower isEqualToString:@"right-shift"] || [lower isEqualToString:@"rshift"]) return @"R⇧";
    if ([lower isEqualToString:@"caps-lock"] || [lower isEqualToString:@"capslock"]) return @"⇪";
    if ([lower isEqualToString:@"escape"] || [lower isEqualToString:@"esc"]) return @"esc";
    if ([lower isEqualToString:@"return"] || [lower isEqualToString:@"enter"]) return @"↩";
    if ([lower isEqualToString:@"tab"]) return @"⇥";
    if ([lower isEqualToString:@"delete"] || [lower isEqualToString:@"backspace"]) return @"⌫";
    if ([lower isEqualToString:@"forward-delete"]) return @"⌦";
    if ([lower isEqualToString:@"space"]) return @"␣";
    if ([lower isEqualToString:@"page-up"] || [lower isEqualToString:@"pgup"]) return @"pgup";
    if ([lower isEqualToString:@"page-down"] || [lower isEqualToString:@"pgdn"] || [lower isEqualToString:@"pgdown"]) return @"pgdn";
    if ([lower isEqualToString:@"home"]) return @"home";
    if ([lower isEqualToString:@"end"]) return @"end";
    return [lower hasPrefix:@"f"] ? [lower uppercaseString] : (name ?: @"fn");
}

static NSMenuItem *make_menu_item(NSString *title, SEL action, NSString *keyEq, id target, NSInteger tag) {
    NSMenuItem *item = [[NSMenuItem alloc] initWithTitle:title action:action keyEquivalent:keyEq];
    item.target = target;
    item.tag = tag;
    return item;
}

static NSAttributedString *make_key_menu_title(NSString *label, NSString *glyph) {
    NSMutableParagraphStyle *ps = [[NSMutableParagraphStyle alloc] init];
    NSTextTab *tab = [[NSTextTab alloc] initWithTextAlignment:NSTextAlignmentRight location:150.0 options:@{}];
    ps.tabStops = @[tab];
    NSMutableAttributedString *attr = [[NSMutableAttributedString alloc] init];
    [attr appendAttributedString:[[NSAttributedString alloc] initWithString:label attributes:@{
        NSFontAttributeName: [NSFont menuFontOfSize:0],
        NSParagraphStyleAttributeName: ps,
    }]];
    if (glyph && glyph.length > 0) {
        if ([glyph hasPrefix:@"sym:"]) {
            NSString *symId = [glyph substringFromIndex:4];
            NSImage *symImg = sprite_symbol_image(symId, 12.5, NO);
            if (symImg) {
                NSTextAttachment *att = [[NSTextAttachment alloc] init];
                att.image = symImg;
                att.bounds = CGRectMake(0, -2.0, 12.5, 12.5);
                [attr appendAttributedString:[[NSAttributedString alloc] initWithString:@"\t" attributes:@{
                    NSFontAttributeName: [NSFont menuFontOfSize:13.0],
                    NSParagraphStyleAttributeName: ps,
                }]];
                NSMutableAttributedString *attStr = [[NSAttributedString attributedStringWithAttachment:att] mutableCopy];
                [attStr addAttribute:NSParagraphStyleAttributeName value:ps range:NSMakeRange(0, attStr.length)];
                [attr appendAttributedString:attStr];
                return attr;
            }
        }
        [attr appendAttributedString:[[NSAttributedString alloc] initWithString:[NSString stringWithFormat:@"\t%@", glyph] attributes:@{
            NSFontAttributeName: [NSFont menuFontOfSize:13.0],
            NSForegroundColorAttributeName: [NSColor secondaryLabelColor],
            NSParagraphStyleAttributeName: ps,
        }]];
    }
    return attr;
}

static BOOL is_macbook_hardware(void) {
    static BOOL s_is_macbook = NO;
    static dispatch_once_t onceHw;
    dispatch_once(&onceHw, ^{
        char buf[64] = {0};
        size_t len = sizeof(buf) - 1;
        if (sysctlbyname("hw.model", buf, &len, NULL, 0) == 0) {
            s_is_macbook = (strncmp(buf, "MacBook", 7) == 0);
        }
    });
    return s_is_macbook;
}

static void ensure_status_item_on_main(void) {
    if (g_status_item != nil) {
        return;
    }
    g_menu_target = [[PulkCmdMenuTarget alloc] init];
    g_status_item = [[NSStatusBar systemStatusBar] statusItemWithLength:NSSquareStatusItemLength];
    setup_clamshell_observer_on_main();
    refresh_menubar_icon_on_main(NULL);
    g_status_item.button.toolTip = L(@"app.name");

    NSMenu *menu = [[NSMenu alloc] init];
    NSMenuItem *header = [[NSMenuItem alloc] initWithTitle:@""
                                                    action:nil
                                             keyEquivalent:@""];
    header.enabled = NO;
    g_header_item = header;
    NSMenuItem *headerSep = [NSMenuItem separatorItem];
    g_header_sep = headerSep;
    BOOL hideHeader = system_menubar_shows_battery();
    header.hidden = hideHeader;
    headerSep.hidden = hideHeader;
    [menu addItem:header];
    [menu addItem:headerSep];

    // 1. Dictate submenu (Hotkey -> Recent -> separator -> Preferences…)
    NSString *dictTitle = [NSString stringWithFormat:@"%@ (%@)", L(@"menu.dictation"), hotkey_badge_for_name(g_hotkey_label)];
    NSMenuItem *mDictation = [[NSMenuItem alloc] initWithTitle:dictTitle
                                                        action:nil
                                                 keyEquivalent:@""];
    NSMenu *dictMenu = [[NSMenu alloc] init];

    NSMenuItem *mHotkey = [[NSMenuItem alloc] initWithTitle:L(@"dictation.hotkey") action:nil keyEquivalent:@""];
    NSMenu *hkMenu = [[NSMenu alloc] init];
    NSMutableArray<NSDictionary *> *hotkeys = [NSMutableArray array];
    if (!is_macbook_hardware() ||
        [g_hotkey_label caseInsensitiveCompare:@"f18"] == NSOrderedSame ||
        [g_hotkey_label caseInsensitiveCompare:@"f19"] == NSOrderedSame) {
        [hotkeys addObject:@{ @"title": L(@"hotkey.f18"), @"glyph": @"sym:fn-key", @"name": @"f18", @"code": @(0x4F) }];
        [hotkeys addObject:@{ @"title": L(@"hotkey.f19"), @"glyph": @"sym:fn-key", @"name": @"f19", @"code": @(0x50) }];
    }
    [hotkeys addObjectsFromArray:@[
        @{ @"title": L(@"hotkey.fn"),            @"glyph": @"sym:globe",   @"name": @"fn",            @"code": @(0x3F) },
        @{ @"title": L(@"hotkey.left_command"),  @"glyph": @"sym:command", @"name": @"left-command",  @"code": @(0x37) },
        @{ @"title": L(@"hotkey.left_option"),   @"glyph": @"sym:option",  @"name": @"left-option",   @"code": @(0x3A) },
        @{ @"title": L(@"hotkey.right_command"), @"glyph": @"sym:command", @"name": @"right-command", @"code": @(0x36) },
        @{ @"title": L(@"hotkey.right_option"),  @"glyph": @"sym:option",  @"name": @"right-option",  @"code": @(0x3D) },
    ]];
    BOOL hasActive = ([g_hotkey_label caseInsensitiveCompare:@"off"] == NSOrderedSame);
    for (NSDictionary *hk in hotkeys) {
        if ([g_hotkey_label caseInsensitiveCompare:hk[@"name"]] == NSOrderedSame) {
            hasActive = YES;
            break;
        }
    }
    if (!hasActive && g_hotkey_label.length > 0) {
        NSString *lower = [g_hotkey_label lowercaseString];
        if ([lower isEqualToString:@"enter"]) lower = @"return";
        else if ([lower isEqualToString:@"esc"]) lower = @"escape";
        NSString *locKey = [NSString stringWithFormat:@"hotkey.%@", [lower stringByReplacingOccurrencesOfString:@"-" withString:@"_"]];
        NSString *title = L(locKey);
        if ([title isEqualToString:locKey]) title = g_hotkey_label;
        NSString *sym = @"sym:fn-key";
        if ([lower containsString:@"control"] || [lower containsString:@"ctrl"]) sym = @"sym:control";
        else if ([lower containsString:@"shift"]) sym = @"sym:shift";
        else if ([lower containsString:@"caps"]) sym = @"sym:caps-lock";
        else if ([lower isEqualToString:@"escape"]) sym = @"sym:escape";
        else if ([lower isEqualToString:@"return"]) sym = @"sym:return";
        else if ([lower isEqualToString:@"tab"]) sym = @"sym:tab";
        else if ([lower isEqualToString:@"delete"] || [lower isEqualToString:@"backspace"]) sym = @"sym:delete";
        else if ([lower isEqualToString:@"forward-delete"]) sym = @"sym:forward-delete";
        else if ([lower isEqualToString:@"space"]) sym = @"sym:space";
        else if ([lower isEqualToString:@"page-up"] || [lower isEqualToString:@"pgup"]) sym = @"sym:page-up";
        else if ([lower isEqualToString:@"page-down"] || [lower isEqualToString:@"pgdn"] || [lower isEqualToString:@"pgdown"]) sym = @"sym:page-down";
        else if ([lower isEqualToString:@"home"]) sym = @"sym:home";
        else if ([lower isEqualToString:@"end"]) sym = @"sym:end";
        else if ([lower isEqualToString:@"arrow-up"] || [lower isEqualToString:@"up"]) sym = @"sym:arrow-up";
        else if ([lower isEqualToString:@"arrow-down"] || [lower isEqualToString:@"down"]) sym = @"sym:arrow-down";
        else if ([lower isEqualToString:@"arrow-left"] || [lower isEqualToString:@"left"]) sym = @"sym:arrow-left";
        else if ([lower isEqualToString:@"arrow-right"] || [lower isEqualToString:@"right"]) sym = @"sym:arrow-right";
        [hotkeys addObject:@{ @"title": title, @"glyph": sym, @"name": lower, @"code": @(0xFFFF) }];
    }
    for (NSDictionary *hk in hotkeys) {
        NSMenuItem *item = make_menu_item(hk[@"title"], @selector(selectHotkey:), @"", g_menu_target, [hk[@"code"] integerValue]);
        item.attributedTitle = make_key_menu_title(hk[@"title"], hk[@"glyph"]);
        item.representedObject = hk[@"name"];
        item.state = [g_hotkey_label caseInsensitiveCompare:hk[@"name"]] == NSOrderedSame
            ? NSControlStateValueOn
            : NSControlStateValueOff;
        [hkMenu addItem:item];
    }
    [hkMenu addItem:[NSMenuItem separatorItem]];
    NSMenuItem *offItem = make_menu_item(L(@"common.off"), @selector(selectHotkey:), @"", g_menu_target, PULK_CMD_KEYCODE_OFF);
    offItem.representedObject = @"off";
    offItem.state = ([g_hotkey_label caseInsensitiveCompare:@"off"] == NSOrderedSame)
        ? NSControlStateValueOn
        : NSControlStateValueOff;
    [hkMenu addItem:offItem];
    mHotkey.submenu = hkMenu;
    g_hotkey_menu = hkMenu;
    [dictMenu addItem:mHotkey];

    NSMenuItem *mRecent = [[NSMenuItem alloc] initWithTitle:L(@"dictation.recent") action:nil keyEquivalent:@""];
    NSMenu *recentMenu = [[NSMenu alloc] init];
    g_history_menu = recentMenu;
    load_history_from_disk();
    rebuild_history_menu_on_main();
    mRecent.submenu = recentMenu;
    [dictMenu addItem:mRecent];

    [dictMenu addItem:[NSMenuItem separatorItem]];
    [dictMenu addItem:make_menu_item(L(@"dictation.dictionary"), @selector(openDictionary:), @"", g_menu_target, 0)];

    mDictation.submenu = dictMenu;
    g_dictation_item = mDictation;

    // 2. Snap submenu (Snap Left -> Snap Right -> Fill Screen -> Undo)
    NSMenuItem *mWindows = [[NSMenuItem alloc] initWithTitle:L(@"menu.window") action:nil keyEquivalent:@""];
    NSMenu *winMenu = [[NSMenu alloc] init];
    winMenu.delegate = (id<NSMenuDelegate>)g_menu_target;
    for (NSDictionary *w in @[
        @{ @"title": L(@"window.move_left"),   @"tag": @(0), @"key": @(NSLeftArrowFunctionKey),  @"sym": @"snap-left" },
        @{ @"title": L(@"window.move_right"),  @"tag": @(1), @"key": @(NSRightArrowFunctionKey), @"sym": @"snap-right" },
        @{ @"title": L(@"window.fill_screen"), @"tag": @(2), @"key": @(NSUpArrowFunctionKey),    @"sym": @"snap-fill" },
        @{ @"title": L(@"window.restore"),     @"tag": @(3), @"key": @(NSDownArrowFunctionKey),  @"sym": @"snap-undo" },
    ]) {
        unichar ch = (unichar)[w[@"key"] unsignedShortValue];
        NSString *ke = [NSString stringWithCharacters:&ch length:1];
        NSMenuItem *wi = make_menu_item(w[@"title"], @selector(snapWindow:), ke, g_menu_target, [w[@"tag"] integerValue]);
        wi.keyEquivalentModifierMask = (NSEventModifierFlagControl | NSEventModifierFlagOption);
        wi.image = sprite_symbol_image(w[@"sym"], 14.0, YES);
        if (wi.tag == 3) {
            g_window_undo_item = wi;
        }
        [winMenu addItem:wi];
    }
    update_window_undo_item_on_main();
    mWindows.submenu = winMenu;

    // 3. Insomnia submenu (alphanumerically sorted: Dictate -> Insomnia -> Snap)
    NSMenuItem *mPersist = [[NSMenuItem alloc] initWithTitle:[NSString stringWithFormat:@"%@ (%@)", L(@"menu.wakey"), L(@"common.on")] action:nil keyEquivalent:@""];
    NSMenu *persistMenu = [[NSMenu alloc] init];

    NSMenuItem *mLidToggle = make_menu_item(L(@"wakey.toggle"), @selector(toggleLid:), @"", g_menu_target, 0);
    mLidToggle.state = NSControlStateValueOn;
    g_lid_toggle_item = mLidToggle;
    [persistMenu addItem:mLidToggle];

    NSMenuItem *mLidStatus = [[NSMenuItem alloc] initWithTitle:L(@"wakey.status.idle") action:nil keyEquivalent:@""];
    mLidStatus.enabled = NO;
    g_lid_status_item = mLidStatus;
    [persistMenu addItem:mLidStatus];
    [persistMenu addItem:[NSMenuItem separatorItem]];

    NSMenuItem *mCutoff = [[NSMenuItem alloc] initWithTitle:L(@"wakey.battery_limit") action:nil keyEquivalent:@""];
    NSMenu *cutoffMenu = [[NSMenu alloc] init];
    static const int kCutoffs[4] = { 15, 25, 35, 50 };
    for (int i = 0; i < 4; i++) {
        NSString *title = [NSString stringWithFormat:@"%d%%", kCutoffs[i]];
        [cutoffMenu addItem:make_menu_item(title, @selector(setLidCutoff:), @"", g_menu_target, kCutoffs[i])];
    }
    [cutoffMenu addItem:[NSMenuItem separatorItem]];
    [cutoffMenu addItem:make_menu_item(L(@"common.off"), @selector(setLidCutoff:), @"", g_menu_target, 0)];
    mCutoff.submenu = cutoffMenu;
    g_lid_cutoff_menu = cutoffMenu;
    [persistMenu addItem:mCutoff];

    mPersist.submenu = persistMenu;
    g_persist_item = mPersist;

    NSArray<NSDictionary *> *topSections = @[
        @{ @"key": L(@"menu.dictation"), @"item": mDictation },
        @{ @"key": L(@"menu.window"),    @"item": mWindows },
        @{ @"key": L(@"menu.wakey"),     @"item": mPersist },
    ];
    NSArray<NSDictionary *> *sortedSections = [topSections sortedArrayUsingComparator:^NSComparisonResult(NSDictionary *a, NSDictionary *b) {
        return [a[@"key"] localizedStandardCompare:b[@"key"]];
    }];
    for (NSDictionary *sec in sortedSections) {
        [menu addItem:sec[@"item"]];
    }

    [menu addItem:[NSMenuItem separatorItem]];
    [menu addItem:make_menu_item(L(@"menu.quit"), @selector(quitApp:), @"q", g_menu_target, 0)];
    g_status_item.menu = menu;
}

void pulk_cmd_hud_init(int32_t edge, const uint8_t *hotkey_utf8, size_t hotkey_len) {
    NSString *label = ns_from_utf8(hotkey_utf8, hotkey_len) ?: @"fn";
    dispatch_async(dispatch_get_main_queue(), ^{
        g_hud_edge = (edge == 1) ? PulkCmdHudEdgeRight : (edge == 2 ? PulkCmdHudEdgeBottom : PulkCmdHudEdgeLeft);
        g_hotkey_label = label ?: @"fn";
        ensure_status_item_on_main();
        ensure_hud_on_main();
        g_hud_view.edge = g_hud_edge;
        apply_hud_mode(PulkCmdHudModeDocked);
        if ([g_hotkey_label caseInsensitiveCompare:@"off"] != NSOrderedSame) {
            [g_hud_panel orderFrontRegardless];
        }
    });
}

void pulk_cmd_hud_show(void) {
    dispatch_async(dispatch_get_main_queue(), ^{
        g_transcribe_gen++;
        ensure_status_item_on_main();
        g_menubar_dictating = YES;
        refresh_menubar_icon_on_main(NULL);
        ensure_hud_on_main();
        cancel_drag_if_active();
        [g_hud_view resetLevels];
        [g_hud_view animateToMode:PulkCmdHudModeListening resonateGlow:NO];
        [g_hud_panel orderFrontRegardless];
    });
}

void pulk_cmd_hud_set_bands(float rms, const float *bands7) {
    float level = clamp01f(rms_to_level(rms));
    os_unfair_lock_lock(&g_band_staging.lock);
    g_band_staging.level = level;
    for (int i = 0; i < PULK_CMD_BAR_COUNT; i++) {
        g_band_staging.bands[i] = clamp01f(bands7 ? bands7[i] : level);
    }
    g_band_staging.dirty = YES;
    os_unfair_lock_unlock(&g_band_staging.lock);
}

void pulk_cmd_hud_set_transcribing(void) {
    dispatch_async(dispatch_get_main_queue(), ^{
        uint64_t gen = ++g_transcribe_gen;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.18 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
            if (gen == g_transcribe_gen && g_hud_view && g_hud_view.mode == PulkCmdHudModeListening) {
                [g_hud_view animateToMode:PulkCmdHudModeTranscribing resonateGlow:NO];
            }
        });
    });
}

void pulk_cmd_hud_hide(void) {
    dispatch_async(dispatch_get_main_queue(), ^{
        g_transcribe_gen++;
        if (g_status_item) {
            g_menubar_dictating = NO;
            refresh_menubar_icon_on_main(NULL);
        }
        if (g_hud_panel && g_hud_view) {
            cancel_drag_if_active();
            if (g_hud_view.mode == PulkCmdHudModeListening || g_hud_view.mode == PulkCmdHudModeTranscribing) {
                [g_hud_view animateToMode:PulkCmdHudModeDocked resonateGlow:YES];
            } else {
                [g_hud_view cancelAnimation];
                [g_hud_view stopPulseTimer];
                [g_hud_view resetLevels];
                apply_hud_mode(PulkCmdHudModeDocked);
            }
        }
    });
}

int32_t pulk_cmd_take_reload_requested(void) {
    return atomic_exchange(&s_reload_requested, 0);
}

static id<NSObject> s_turn_activity = nil;
static os_unfair_lock s_turn_activity_lock = OS_UNFAIR_LOCK_INIT;

void pulk_cmd_begin_turn_activity(void) {
    os_unfair_lock_lock(&s_turn_activity_lock);
    if (!s_turn_activity) {
        s_turn_activity = [[NSProcessInfo processInfo]
            beginActivityWithOptions:(NSActivityUserInitiatedAllowingIdleSystemSleep |
                                      NSActivityLatencyCritical)
                              reason:@"pulk dictation turn"];
    }
    os_unfair_lock_unlock(&s_turn_activity_lock);
}

void pulk_cmd_end_turn_activity(void) {
    os_unfair_lock_lock(&s_turn_activity_lock);
    id<NSObject> act = s_turn_activity;
    s_turn_activity = nil;
    os_unfair_lock_unlock(&s_turn_activity_lock);
    if (act) {
        [[NSProcessInfo processInfo] endActivity:act];
    }
}
