#pragma once
#include <stddef.h>
#include <stdint.h>

int32_t pulk_cmd_accessibility_trusted(int32_t prompt);
void    pulk_cmd_prepare_paste_focus(void);
int32_t pulk_cmd_paste_text(const uint8_t *utf8, size_t len);
int32_t pulk_cmd_hotkey_run(uint16_t keycode, void (*on_press)(void *), void (*on_release)(void *), void *ctx);
void    pulk_cmd_hotkey_stop(void);

void    pulk_cmd_hud_init(int32_t edge, const uint8_t *hotkey_utf8, size_t hotkey_len);
void    pulk_cmd_hud_show(void);
void    pulk_cmd_hud_set_bands(float rms, const float *bands7);
void    pulk_cmd_hud_set_transcribing(void);
void    pulk_cmd_hud_hide(void);

void    pulk_cmd_lid_set_awake(int32_t enable);
void    pulk_cmd_power_status(int32_t *out_pct, int32_t *out_on_ac);
void    pulk_cmd_menu_update_lid_status(
    const uint8_t *status_utf8,
    size_t status_len,
    const uint8_t *batt_utf8,
    size_t batt_len,
    int32_t holding,
    int32_t enabled,
    int32_t cutoff,
    int32_t pct,
    int32_t on_ac);
void    pulk_cmd_menu_add_history(const uint8_t *utf8, size_t len);
void    pulk_cmd_begin_turn_activity(void);
void    pulk_cmd_end_turn_activity(void);
int32_t pulk_cmd_take_reload_requested(void);
