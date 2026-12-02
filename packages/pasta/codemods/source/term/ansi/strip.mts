/**
 * @file ANSI / ECMA-48 escape-code regex factory and stripping helpers.
 *   Matches CSI plus all ST/BEL-terminated control strings — OSC (`ESC ]` /
 *   `0x9D`), DCS (`ESC P` / `0x90`, including `tmux`/`screen` doubled-ESC
 *   passthrough), SOS (`ESC X` / `0x98`), PM (`ESC ^` / `0x9E`), and APC
 *   (`ESC _` / `0x9F`, used by the Kitty Graphics protocol `ESC _ G ... ST`).
 */

import { RegExpCtor } from '../../primordials/regexp.mjs'
import { StringPrototypeReplace } from '../../primordials/string.mjs'

export function ansiRegex(
  options?:
    | {
        onlyFirst?: boolean | undefined
      }
    | undefined,
): RegExp {
  const { onlyFirst } = options ?? {}
  // Valid string terminator sequences are BEL, ESC\, and 0x9c.
  const ST = '(?:\\u0007|\\u001B\\u005C|\\u009C)'
  // All ECMA-48 control strings (OSC, DCS, SOS, PM, APC, screen title `ESC k`),
  // including C1 introducers and doubled-ESC payloads inside tmux passthrough.
  const controlPayload =
    '(?:\\u001B\\u001B|[^\\u0007\\u0018\\u001A\\u001B\\u0080-\\u009F])*?'
  const controlString = `(?:(?:\\u001B[\\]PX^_k]|[\\u0090\\u0098\\u009D-\\u009F])${controlPayload}${ST})`
  // CSI and related: ESC/C1, optional intermediates, optional params (supports ; and :) then final byte.
  const csi =
    '[\\u001B\\u009B][[\\]()#;?]*(?:\\d{1,4}(?:[;:]\\d{0,4})*)?[\\dA-PR-TZcf-nq-uy=><~]'
  const pattern = `${controlString}|${csi}`
  return new RegExpCtor(pattern, onlyFirst ? undefined : 'g')
}

const ANSI_FULL = ansiRegex()

/**
 * Strip ANSI and ECMA-48 control-string escape codes (including Kitty Graphics
 * APC and DCS passthrough sequences) from text.
 */
export function stripAnsi(text: string): string {
  return StringPrototypeReplace(text, ANSI_FULL, '')
}
