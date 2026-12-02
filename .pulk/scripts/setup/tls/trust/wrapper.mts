/**
 * @file Detect exact Pulk Guard shim markers.
 */

export function isGuardTlsWrapperEnvironment(
  env: NodeJS.ProcessEnv,
): boolean {
  return (
    env['PULK_GUARD_ACTIVE_PNPM'] === '1' ||
    env['PULK_GUARD_ACTIVE_CARGO'] === '1'
  )
}
