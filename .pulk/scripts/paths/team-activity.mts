/**
 * @file One-reference path resolvers for the team-activity monitor. All
 *   operator data lives under a single umbrella
 *   `~/.pulk/_pulk/hooks/…`, resolved via the canonical
 *   `getPulkAppDir('pulk')` helper — never a hand-rolled home join.
 *   Watch config + state + MCP input files sit under `team-activity/`; per-user
 *   voice cards under `voice/`. Mantra: 1 path, 1 reference.
 */

import os from 'node:os'
import path from 'node:path'

import { getPulkAppDir } from './runtime.mts'

// `~/.pulk/_pulk/hooks` — the umbrella for pulk-automation runtime data.
export function pulkHooksDir(): string {
  return path.join(getPulkAppDir('pulk'), 'hooks')
}

// `…/hooks/team-activity` — watch configs, state, and MCP input files.
export function teamActivityDir(): string {
  return path.join(pulkHooksDir(), 'team-activity')
}

// The default config path for a named watch, the wizard writes here.
export function configPathFor(name: string): string {
  return path.join(teamActivityDir(), `${name}.json`)
}

// Script-owned sibling state file for a given config path.
export function statePathFor(configPath: string): string {
  return `${configPath}.state.json`
}

// `…/hooks/voice` — per-user voice/tone/leadership cards (Phase 3).
export function voiceDir(): string {
  return path.join(pulkHooksDir(), 'voice')
}

// The voice card path for a GitHub login.
export function voiceCardPath(login: string): string {
  return path.join(voiceDir(), `${login}.md`)
}

// Expand a leading `~/` so a config value carries no hardcoded home prefix.
export function expandHome(p: string): string {
  return p.startsWith('~/') ? `${os.homedir()}/${p.slice(2)}` : p
}
