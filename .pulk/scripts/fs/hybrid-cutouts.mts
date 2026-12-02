import {
  findPulkRegions,
  findRepoRegions,
  repoBeginMarker,
  repoEndMarker,
} from '../../../packages/ai/catalog/hooks/pulk/shared/pulk/markers.mts'

export function splicePulkOwnedCutouts(
  target: string,
  canonical: string,
): string {
  const lines = target.split(/\r?\n/)
  const pulkRegions = findPulkRegions(lines)
  const repoRegions = findRepoRegions(lines)
  const repoLines: string[] = []
  if (pulkRegions.length > 0) {
    const pulkLines = new Set<number>()
    for (const region of pulkRegions) {
      for (let index = region.start; index <= region.end; index += 1) {
        pulkLines.add(index)
      }
    }
    for (let index = 0, { length } = lines; index < length; index += 1) {
      if (pulkLines.has(index)) {
        continue
      }
      if (
        repoRegions.some(
          region => index === region.start || index === region.end,
        )
      ) {
        continue
      }
      repoLines.push(lines[index]!)
    }
  } else if (repoRegions.length > 0) {
    for (const region of repoRegions) {
      repoLines.push(...lines.slice(region.start + 1, region.end))
    }
  } else {
    repoLines.push(...lines)
  }

  const canonicalLines = canonical.split(/\r?\n/)
  const canonicalPulk = findPulkRegions(canonicalLines)
  const canonicalRepo = findRepoRegions(canonicalLines)
  const pulkBody =
    canonicalPulk.length > 0
      ? canonicalLines.slice(
          canonicalPulk[0]!.start + 1,
          canonicalPulk[0]!.end,
        )
      : canonicalRepo.length > 0
        ? canonicalLines.filter(
            (_, index) =>
              !canonicalRepo.some(
                region => index >= region.start && index <= region.end,
              ),
          )
        : canonicalLines
  const body = trimCutoutLines(pulkBody)
  const repo = trimCutoutLines(repoLines)
  return [
    ...body,
    repoBeginMarker('hash'),
    ...repo,
    repoEndMarker('hash'),
    '',
  ].join('\n')
}

function trimCutoutLines(lines: readonly string[]): string[] {
  const result = [...lines]
  while (result[0]?.trim() === '') {
    result.shift()
  }
  while (result.at(-1)?.trim() === '') {
    result.pop()
  }
  return result
}
