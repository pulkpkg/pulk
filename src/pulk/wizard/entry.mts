import { writeFileSync } from 'node:fs'
import { runSetup } from './app.mts'
import { parseSelection } from './selection.mts'

export interface WizardEntryDeps {
  runSetup?: typeof runSetup
  writeResult?: (result: unknown) => void
  onError?: (error: unknown) => void
}

export function runWizardEntry(
  rawSelection = process.argv[2],
  deps: WizardEntryDeps = {},
): Promise<void> {
  const setup = deps.runSetup ?? runSetup
  const writeResult =
    deps.writeResult ??
    ((result: unknown) => writeFileSync(3, JSON.stringify(result)))
  const onError =
    deps.onError ??
    ((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error))
      process.exitCode = 1
    })
  const current = parseSelection(rawSelection)
  return setup(current).then(writeResult, onError)
}

// Matches direct CLI invocation of entry.mts or bundled pulk-setup.cjs.
const DIRECT_ENTRY_RE = /(?:^|[/\\])(?:entry\.mts|pulk-setup\.cjs)$/u
if (
  typeof process.argv[1] === 'string' &&
  DIRECT_ENTRY_RE.test(process.argv[1])
) {
  void runWizardEntry()
}
