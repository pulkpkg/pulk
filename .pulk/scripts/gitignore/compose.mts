export interface GitignoreSections {
  pulk: string[]
  pulkAllowlist: string[]
  pack: string[]
  repo: string[]
  denyByDefault: boolean
}

export interface GitignoreParseOptions {
  unmarkedOwner?: 'pulk' | 'repo' | undefined
}

function updateGitignoreOwners(stack: string[], marker: RegExpExecArray): void {
  const name = marker[2]!.replace(/-canonical$/, '')
  if (marker[1] === '/') {
    if (stack.pop() !== name) {
      throw new TypeError(
        'Invalid .gitignore: unmatched ownership marker. Balance its ownership markers.',
      )
    }
    return
  }
  const isChild = name === 'pulk-allowlist' || name === 'pulk-pack'
  if (stack.length && (!isChild || stack.at(-1) !== 'pulk')) {
    throw new TypeError(
      'Invalid .gitignore: nested ownership region. Balance its ownership markers.',
    )
  }
  stack.push(name)
}

function gitignoreOwner(
  stack: string[],
  defaultOwner: 'pulk' | 'repo',
): 'pulk' | 'pulkAllowlist' | 'pack' | 'repo' {
  const name = stack.at(-1)
  if (name === 'pulk-pack') {
    return 'pack'
  }
  if (name === 'pulk-allowlist') {
    return 'pulkAllowlist'
  }
  if (name === 'repo') {
    return 'repo'
  }
  return name === 'pulk' ? 'pulk' : defaultOwner
}

export function parseGitignoreSections(
  source: string,
  options?: GitignoreParseOptions | undefined,
): GitignoreSections {
  const config = { __proto__: null, ...options }
  const sections = {
    __proto__: null,
    pulk: [],
    pulkAllowlist: [],
    pack: [],
    repo: [],
    denyByDefault: false,
  } as GitignoreSections
  const stack: string[] = []
  const lines = source.split(/\r?\n/)
  const hasPulkRegion = lines.some(line =>
    /^# <\/?pulk(?:-canonical)?>$/.test(line),
  )
  const hasRepoRegion = lines.some(line =>
    /^# <\/?repo(?:-canonical)?>$/.test(line),
  )
  // Older sync-managed files marked the pulk-owned body and left repo
  // content outside it. New pulk-owned hybrids mark only repo cutouts.
  const defaultOwner =
    config.unmarkedOwner ??
    (hasPulkRegion || !hasRepoRegion ? 'repo' : 'pulk')
  for (let index = 0, { length } = lines; index < length; index += 1) {
    const line = lines[index]!
    // Exact ownership tags; capture the closing slash and region name.
    const marker =
      /^# <(\/?)(pulk(?:-canonical)?|pulk-allowlist|pulk-pack|repo(?:-canonical)?)>$/.exec(
        line,
      )
    if (marker) {
      updateGitignoreOwners(stack, marker)
      continue
    }
    const owner = gitignoreOwner(stack, defaultOwner)
    if (line === '*' && (owner === 'pulk' || owner === 'repo')) {
      sections.denyByDefault = true
    } else {
      sections[owner].push(line)
    }
  }
  if (stack.length) {
    throw new TypeError(
      'Invalid .gitignore: unclosed ownership region. Balance its ownership markers.',
    )
  }
  if (sections.denyByDefault) {
    sections.pulk = sections.pulk.filter(line => line !== '!*/')
    sections.repo = sections.repo.filter(line => line !== '!*/')
  }
  sections.pulk = trimGitignoreLines(sections.pulk)
  sections.pulkAllowlist = trimGitignoreLines(sections.pulkAllowlist)
  sections.pack = trimGitignoreLines(sections.pack)
  sections.repo = trimGitignoreLines(sections.repo)
  return sections
}

function trimGitignoreLines(lines: readonly string[]): string[] {
  const result = [...lines]
  while (result[0]?.trim() === '') {
    result.shift()
  }
  while (result.at(-1)?.trim() === '') {
    result.pop()
  }
  return result
}

function closeGitignorePackDirectories(
  allowed: readonly string[],
  pack: readonly string[],
): string[] {
  const roots = pack
    .filter(
      line =>
        line &&
        !line.startsWith('!') &&
        !line.startsWith('#') &&
        !line.includes('?') &&
        !line.includes('[') &&
        !line.includes(']'),
    )
    .map(line => {
      const entry = line
        .replace(/^\//, '')
        .replace(/\/\*$/, '')
        .replace(/\/$/, '')
      const pulk = entry.indexOf('/pulk/')
      return pulk < 0 ? entry : entry.slice(0, pulk + '/pulk'.length)
    })
  const result: string[] = []
  const seen = new Set<string>()
  for (const line of allowed) {
    if (!seen.has(line)) {
      result.push(line)
      seen.add(line)
    }
    if (!line.startsWith('!/') || !line.endsWith('/')) {
      continue
    }
    const directory = line.slice(2, -1)
    if (
      !roots.some(
        root => directory === root || directory.startsWith(`${root}/`),
      )
    ) {
      continue
    }
    const closure = `/${directory}/*`
    if (!seen.has(closure)) {
      result.push(closure)
      seen.add(closure)
    }
  }
  return result
}

export function composeGitignore(config: {
  target: string
  pulkBlock?: string | undefined
  pulkAllowlist?: string | undefined
  packBlock?: string | undefined
  repoBlock?: string | undefined
  denyByDefault?: boolean | undefined
}): string {
  const options = { __proto__: null, ...config } as typeof config
  const current = parseGitignoreSections(options.target)
  const pulkBlockSections =
    options.pulkBlock === undefined
      ? undefined
      : parseGitignoreSections(options.pulkBlock, { unmarkedOwner: 'pulk' })
  const repoBlockSections =
    options.repoBlock === undefined
      ? undefined
      : parseGitignoreSections(options.repoBlock, { unmarkedOwner: 'repo' })
  const pulk =
    pulkBlockSections === undefined ? current.pulk : pulkBlockSections.pulk
  const allowed =
    options.pulkAllowlist === undefined
      ? current.pulkAllowlist
      : parseGitignoreSections(options.pulkAllowlist).pulkAllowlist
  const pack =
    options.packBlock === undefined
      ? current.pack
      : parseGitignoreSections(options.packBlock).pack
  const repo =
    repoBlockSections === undefined ? current.repo : repoBlockSections.repo
  const deny =
    options.denyByDefault ??
    (options.target.trim() === ''
      ? (pulkBlockSections?.denyByDefault ?? current.denyByDefault)
      : current.denyByDefault)
  return [
    ...(deny ? ['*', '!*/'] : []),
    ...trimGitignoreLines(pulk),
    ...(pack.length
      ? ['# <pulk-pack>', ...trimGitignoreLines(pack), '# </pulk-pack>']
      : []),
    '# <repo>',
    ...trimGitignoreLines(repo),
    '# </repo>',
    ...(allowed.length
      ? [
          '# <pulk-allowlist>',
          ...closeGitignorePackDirectories(allowed, pack),
          '# </pulk-allowlist>',
        ]
      : []),
    '',
  ].join('\n')
}
