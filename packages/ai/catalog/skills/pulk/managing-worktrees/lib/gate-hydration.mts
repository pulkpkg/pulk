import { existsSync, mkdirSync, mkdtempSync, symlinkSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

import { safeDeleteSync } from '../../shared/scripts/safe-delete.mts'
import { getEnvValue } from '../../../../../../../.pulk/scripts/paths/runtime.mts'
import { spawn } from '../../../../../../../.pulk/scripts/process/child-process.mts'

import { sharedTemplateBasePath } from '../../../../../../../.pulk/scripts/paths/util.mts'
import { git } from '../../tidying-worktrees/lib/tidy-worktrees.mts'

export interface GateHydrationOptions {
  pulkDir?: string | undefined
}

const templateRelative = 'template'
const manifestRelative = 'scripts/repo/commit-sync/manifest/pulk-files.json'

async function cleanTemplateCommit(pulkDir: string): Promise<string> {
  if (
    !existsSync(sharedTemplateBasePath(pulkDir)) ||
    !existsSync(path.join(pulkDir, manifestRelative))
  ) {
    throw new Error(
      'Landing hydration failed at producer: expected a canonical template and pulk manifest. Select a complete clean Pulk checkout.',
    )
  }
  const dirty = await git(pulkDir, [
    'status',
    '--porcelain',
    '--untracked-files=all',
    '--',
    templateRelative,
    manifestRelative,
  ])
  if (dirty) {
    throw new Error(
      'Landing hydration refused at producer: template or manifest has uncommitted changes. Select a clean Pulk worktree.',
    )
  }
  return await git(pulkDir, ['rev-parse', 'HEAD'])
}

async function hydrateMemberFromTemplate(
  gateDir: string,
  pulkDir: string,
): Promise<void> {
  const commit = await cleanTemplateCommit(pulkDir)
  const snapshot = mkdtempSync(path.join(os.tmpdir(), 'pulk-land-template-'))
  const links: string[] = []
  try {
    await git(pulkDir, ['worktree', 'add', '--detach', snapshot, commit])
    for (const relative of [templateRelative, manifestRelative]) {
      const destination = path.join(gateDir, relative)
      if (existsSync(destination)) {
        throw new Error(
          'Landing hydration refused at member: temporary template path already exists. Preserve the member path and inspect its layout.',
        )
      }
      mkdirSync(path.dirname(destination), { recursive: true })
      symlinkSync(
        path.join(snapshot, relative),
        destination,
        relative === templateRelative ? 'dir' : 'file',
      )
      links.push(destination)
    }
    await spawn(
      process.execPath,
      [
        path.join(snapshot, 'scripts/repo/bootstrap/pulk.mjs'),
        '--dest',
        gateDir,
        '--from-template',
        '--preserve-tracked',
      ],
      {
        cwd: gateDir,
        stdio: 'pipe',
        stdioString: true,
      },
    )
  } finally {
    try {
      for (let index = links.length - 1; index >= 0; index -= 1) {
        // oxlint-disable-next-line pulk/no-force-delete -- own gate links
        safeDeleteSync(links[index]!, gateDir)
      }
    } finally {
      await git(pulkDir, ['worktree', 'remove', '--force', snapshot])
    }
  }
}

export async function hydrateGateWorktree(
  gateDir: string,
  options?: GateHydrationOptions | undefined,
): Promise<void> {
  const { pulkDir = getEnvValue('PULK_DIR') } = {
    __proto__: null,
    ...options,
  } as GateHydrationOptions
  const bootstrap = path.join(gateDir, 'scripts/repo/bootstrap/pulk.mjs')
  if (existsSync(sharedTemplateBasePath(gateDir))) {
    await spawn(
      process.execPath,
      [bootstrap, '--from-template', '--preserve-tracked'],
      {
        cwd: gateDir,
        stdio: 'pipe',
        stdioString: true,
      },
    )
  } else if (existsSync(bootstrap)) {
    if (pulkDir) {
      await hydrateMemberFromTemplate(gateDir, path.resolve(pulkDir))
    } else {
      await spawn(process.execPath, [bootstrap], {
        cwd: gateDir,
        stdio: 'pipe',
        stdioString: true,
      })
    }
  }
  if (await git(gateDir, ['diff', '--name-only', 'HEAD'])) {
    throw new Error(
      'Landing hydration refused at gate: bootstrap changed committed files. Fix the committed bootstrap inputs before landing.',
    )
  }
}
