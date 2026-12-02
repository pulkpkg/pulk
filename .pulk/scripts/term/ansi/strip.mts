/**
 * @file Hardened ECMA-48 / ANSI escape-sequence stripper and untrusted terminal
 *   output sanitizer. Strips CSI, OSC (7-bit & C1 0x9D), DCS (ESC P / 0x90,
 *   including tmux/screen doubled-ESC passthrough), SOS (ESC X / 0x98), PM
 *   (ESC ^ / 0x9E), and APC (ESC _ / 0x9F — used by the Kitty Graphics protocol
 *   `ESC _ G ... ST` file-existence/size oracle disclosed in
 *   oss-security/2026/12/29/4).
 */

export function ansiRegex(options?: { readonly onlyFirst?: boolean }): RegExp {
  const { onlyFirst } = options ?? {}
  const terminator = '(?:\\u0007|\\u001B\\u005C|\\u009C)'
  const controlPayload =
    '(?:\\u001B\\u001B|[^\\u0007\\u0018\\u001A\\u001B\\u0080-\\u009F])*?'
  const controlString = `(?:(?:\\u001B[\\]PX^_k]|[\\u0090\\u0098\\u009D-\\u009F])${controlPayload}${terminator})`
  const csi =
    '[\\u001B\\u009B][[\\]()#;?]*(?:\\d{1,4}(?:[;:]\\d{0,4})*)?[\\dA-PR-TZcf-nq-uy=><~]'
  return new RegExp(`${controlString}|${csi}`, onlyFirst ? undefined : 'g')
}

const ANSI_FULL = ansiRegex()

// Remaining raw C0/C1 non-whitespace control characters (preserving \t, \n, \r)
// so even an unterminated or chunk-split `ESC _ G` / `0x9F` APC introducer can
// never reach a Kitty / Ghostty / WezTerm pty.
// oxlint-disable-next-line no-control-regex
const RAW_TERMINAL_CONTROLS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu

export function stripAnsi(text: string): string {
  return text.replace(ANSI_FULL, '')
}

export function sanitizeTerminalText(text: string): string {
  return stripAnsi(text).replace(RAW_TERMINAL_CONTROLS_RE, '')
}
