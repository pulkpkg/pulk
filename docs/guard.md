# Pulk Guard

Pulk Guard is a local proxy. It checks package files, scans fonts, and blocks tracking hosts.

## How it works

- `packages/guard/src/proxy.rs` checks `CONNECT` tunnels and web calls. It blocks bad hosts before TLS starts. It also blocks bad paths on open hosts. Blocked calls get `403` with `x-pulk-guard: blocked`.
- `packages/guard/src/main.rs` sets proxy and CA env vars for child tools. When it wraps `claude` or `claude-code`, it sets `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `DISABLE_TELEMETRY=1`, and `DISABLE_ERROR_REPORTING=1` if not set.

## What Pulk Guard blocks

- `s-cdn.anthropic.com`: CNAME cloak for Sift device tracking.
- `hexagon-cdn.com`: Sift CNAME cloak target, such as `b-0.hexagon-cdn.com`.
- `beacon.sift.com`, `cdn.sift.com`, `cdn.siftscience.com`: Sift tracking beacon and scripts.
- `statsig.anthropic.com`: Telemetry and feature flag tracking.
- `/device_check_token` on `anthropic.com` and `claude.ai`: Endpoint for `cai_glistening_summit` and Umber Finch.
- `s-*.js` on `anthropic.com` and `claude.ai`: Sift fingerprinting script.
- Sift 1x1 GIF beacons (URLs with `uu`, `S`, and 15+ tracking params), even on new CNAME hosts.
- `__ssid` tracking cookies: Stripped from `Cookie` and `Set-Cookie` headers, and cleared with `Max-Age=0` `Set-Cookie` headers when seen.

Normal chat and API paths like `api.anthropic.com/v1/messages` stay open.

## Clean stored cookies

Run `pulk-guard clean` to drop saved `__ssid` cookies on disk. Use `--dry-run` first. Close open apps if a file is locked.

## References

- [BleepingComputer: Anthropic removes Claude app system scanner after backlash](https://www.bleepingcomputer.com/news/security/anthropic-removes-claude-app-system-scanner-after-backlash/)
- [Engadget: Anthropic removes device fingerprinting code from Claude apps](https://www.engadget.com/2358950/anthropic-removes-device-fingerprinting-code-from-claude-apps/)
- [Sift Docs: Device Fingerprinting API](https://developers.sift.com/tutorials/device-fingerprinting-api)
