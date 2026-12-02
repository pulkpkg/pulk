// max-file-lines: metadata-inspector: single-pass TypeScript source metadata and recipe extractor
/**
 * @file Single-pass TypeScript `.mts` source metadata inspector for the
 *   codify script catalog (`isCli`, `describe`, `help`, `heavyJob`,
 *   `mutates`, `recipes`, exports).
 */

export interface ScriptRecipeEntry {
  intent: string
  args: string[]
  mutates?: boolean
  describe?: string
}

export interface ScriptCatalogEntry {
  path: string
  isCli: boolean
  describe: string
  help?: string
  heavyJob?: string
  json?: boolean | string
  mutates?: boolean
  intents?: string[]
  replaces?: string[]
  recipes?: ScriptRecipeEntry[]
  npmScript?: string
  exports: string[]
}

const LINE_COMMENT_RE = /^\/\/\s*(.+)/u
const DIRECTIVE_COMMENT_RE = /^(?:\/\/\s*max-file-lines:[^\n]*\n\s*)+/u
const EXPORT_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/u
const STRING_LITERAL_RE = /'((?:\\.|[^'\\\n])+)'|"((?:\\.|[^"\\\n])+)"/gu
export const SCRIPT_META_DECL_RE =
  /^(?:export\s+)?const\s+(?:SCRIPT_META|scriptMeta|meta)\b(?:\s*:\s*[^=\n]+)?\s*=\s*\{/gmu
const META_FIELD_RE =
  /\b(describe|help|heavyJob)\s*:\s*(?:'((?:\\.|[^'\\\n])+)'|"((?:\\.|[^"\\\n])+)"|`((?:\\.|[^`\\])+)`)|\bjson\s*:\s*(true\b|false\b|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*")|\bmutates\s*:\s*(true|false)\b/gu
const SCRIPT_EXPORT_RE =
  /^export\s+(?:(?:async\s+)?(?:function|const|let|class|interface|type)\s+([A-Za-z_$][A-Za-z0-9_$]*)|(?:type\s+)?\{([^}]+)\})/gmu
const CLI_CALL_MARKER_RE =
  /(?<!\bfunction\s+)\b(?:runMain|isMainModule)\s*\(|import\.meta\.url\s*===/u

function stripCommentsAndStrings(source: string): string {
  let out = ''
  let segmentStart = 0
  for (let i = 0, { length } = source; i < length; i += 1) {
    const skipped = skipCommentOrString(source, i)
    if (skipped !== -1) {
      if (i > segmentStart) {
        out += source.slice(segmentStart, i)
      }
      out += ' '
      i = skipped
      segmentStart = i + 1
    }
  }
  if (segmentStart < source.length) {
    out += source.slice(segmentStart)
  }
  return out
}

const REGEX_PRECEDING_PUNCT = new Set([
  '=',
  '(',
  ',',
  '[',
  '!',
  '&',
  '|',
  '?',
  ':',
  ';',
  '{',
  '}',
  '~',
  '^',
  '+',
  '-',
  '*',
  '%',
  '<',
  '>',
])

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'in',
  'of',
  'typeof',
  'void',
  'delete',
  'yield',
  'await',
  'new',
  'else',
  'do',
])

function canStartRegexLiteral(source: string, index: number): boolean {
  let k = index - 1
  while (k >= 0 && /\s/u.test(source[k]!)) {
    k -= 1
  }
  if (k < 0) {
    return true
  }
  const prev = source[k]!
  if (REGEX_PRECEDING_PUNCT.has(prev)) {
    return true
  }
  if (/[A-Za-z0-9_$]/u.test(prev)) {
    let start = k
    while (start > 0 && /[A-Za-z0-9_$]/u.test(source[start - 1]!)) {
      start -= 1
    }
    return REGEX_PRECEDING_KEYWORDS.has(source.slice(start, k + 1))
  }
  return false
}

function skipRegexLiteral(source: string, index: number): number {
  let inCharClass = false
  for (let j = index + 1, { length } = source; j < length; j += 1) {
    const c = source[j]
    if (c === '\\') {
      j += 1
    } else if (c === '\n') {
      return -1
    } else if (c === '[') {
      inCharClass = true
    } else if (c === ']') {
      inCharClass = false
    } else if (c === '/' && !inCharClass) {
      let end = j
      while (end + 1 < length && /[a-z]/iu.test(source[end + 1]!)) {
        end += 1
      }
      return end
    }
  }
  return -1
}

function skipTemplateLiteral(source: string, index: number): number {
  for (let j = index + 1, { length } = source; j < length; j += 1) {
    const c = source[j]
    if (c === '\\') {
      j += 1
    } else if (c === '`') {
      return j
    } else if (c === '$' && source[j + 1] === '{') {
      let depth = 1
      j += 2
      for (; j < length && depth > 0; j += 1) {
        const inner = skipCommentOrString(source, j)
        if (inner !== -1) {
          j = inner
          continue
        }
        if (source[j] === '{') {
          depth += 1
        } else if (source[j] === '}') {
          depth -= 1
          if (depth === 0) {
            break
          }
        }
      }
    }
  }
  return source.length
}

function skipQuotedString(
  source: string,
  index: number,
  quote: string,
): number {
  for (let j = index + 1, { length } = source; j < length; j += 1) {
    const c = source[j]
    if (c === '\\') {
      j += 1
    } else if (c === quote) {
      return j
    } else if (c === '\n') {
      return -1
    }
  }
  return -1
}

function skipCommentOrString(source: string, index: number): number {
  const ch = source[index]!
  if (ch === '/') {
    const next = source[index + 1] ?? ''
    if (next === '/') {
      const nl = source.indexOf('\n', index + 2)
      return nl === -1 ? source.length : nl
    }
    if (next === '*') {
      const end = source.indexOf('*/', index + 2)
      return end === -1 ? source.length : end + 1
    }
    return canStartRegexLiteral(source, index)
      ? skipRegexLiteral(source, index)
      : -1
  }
  if (ch === '`') {
    return skipTemplateLiteral(source, index)
  }
  if (ch === "'" || ch === '"') {
    return skipQuotedString(source, index, ch)
  }
  return -1
}

function extractScriptMetaBlock(source: string): string | undefined {
  SCRIPT_META_DECL_RE.lastIndex = 0
  let lastDecl: RegExpExecArray | null = null
  let decl = SCRIPT_META_DECL_RE.exec(source)
  while (decl !== null) {
    lastDecl = decl
    decl = SCRIPT_META_DECL_RE.exec(source)
  }
  if (!lastDecl) {
    return undefined
  }
  const openIdx = lastDecl.index + lastDecl[0].length - 1
  const closeIdx = findMatchingDelimiter(source, openIdx, '{', '}')
  return closeIdx === -1 ? undefined : source.slice(openIdx, closeIdx + 1)
}

function parseStringArray(raw: string): string[] {
  const items: string[] = []
  STRING_LITERAL_RE.lastIndex = 0
  let m = STRING_LITERAL_RE.exec(raw)
  while (m !== null) {
    const val = m[1]
      ? m[1].replace(/\\'/gu, "'").replace(/\\\\/gu, '\\')
      : m[2]
        ? m[2].replace(/\\"/gu, '"').replace(/\\\\/gu, '\\')
        : undefined
    if (val && !val.includes('${')) {
      items.push(val)
    }
    m = STRING_LITERAL_RE.exec(raw)
  }
  return items
}

function clampDescription(text: string, maxLen = 160): string {
  if (text.length <= maxLen) {
    return text
  }
  let sliced = text.slice(0, maxLen).trimEnd()
  const backticks = sliced.match(/`/gu)?.length ?? 0
  if (backticks % 2 === 1) {
    const lastTick = sliced.lastIndexOf('`')
    if (lastTick > 0) {
      sliced = sliced.slice(0, lastTick).trimEnd()
    }
  }
  return sliced.replace(/[-:,;(\s]+$/u, '')
}

function isNumberedListDot(text: string, index: number): boolean {
  const prev = text[index - 1]
  if (!prev || !/\d/u.test(prev)) {
    return false
  }
  return index === 1 || /\s/u.test(text[index - 2] ?? '')
}

function firstSentenceRespectingBackticks(text: string): string {
  let inBackticks = false
  for (let i = 0, { length } = text; i < length; i += 1) {
    const ch = text[i]!
    if (ch === '`') {
      inBackticks = !inBackticks
      continue
    }
    if (inBackticks || (ch !== '.' && ch !== '!' && ch !== '?')) {
      continue
    }
    if (ch === '.' && isNumberedListDot(text, i)) {
      continue
    }
    const next = text[i + 1]
    if (next === undefined || /\s/u.test(next)) {
      return text.slice(0, i + 1)
    }
  }
  return text
}

export function extractLeadingComment(source: string): string {
  const withoutShebang = source.replace(/^#![^\n]*\n/u, '').trimStart()
  const tail = withoutShebang.replace(DIRECTIVE_COMMENT_RE, '').trimStart()
  if (tail.startsWith('/**')) {
    const end = tail.indexOf('*/', 3)
    if (end !== -1) {
      const cleaned = tail
        .slice(3, end)
        .split('\n')
        .map(line => line.replace(/^\s*\*\s?/u, '').trim())
        .filter(
          line =>
            line.length > 0 &&
            !line.startsWith('@param') &&
            !line.startsWith('@returns'),
        )
        .map(line => line.replace(/^@file\s+/u, ''))
        .join(' ')
        .replace(/\s+/gu, ' ')
        .trim()
      if (cleaned.length > 0) {
        return clampDescription(firstSentenceRespectingBackticks(cleaned))
      }
    }
  }
  const lineMatch = LINE_COMMENT_RE.exec(tail)
  return lineMatch?.[1] ? clampDescription(lineMatch[1].trim()) : ''
}

interface ExtractedMetaFields {
  describe?: string
  help?: string
  heavyJob?: string
  json?: boolean | string
  mutates?: boolean
  intents?: string[]
  replaces?: string[]
  recipes?: ScriptRecipeEntry[]
}

function findMatchingDelimiter(
  source: string,
  openIdx: number,
  openCh: string,
  closeCh: string,
): number {
  let depth = 0
  for (let i = openIdx, { length } = source; i < length; i += 1) {
    const skipped = skipCommentOrString(source, i)
    if (skipped !== -1) {
      i = skipped
      continue
    }
    const ch = source[i]
    if (ch === openCh) {
      depth += 1
    } else if (ch === closeCh) {
      depth -= 1
      if (depth === 0) {
        return i
      }
    }
  }
  return -1
}

function extractBracketArray(
  block: string,
  fieldName: string,
): { stripped: string; inner?: string } {
  const re = new RegExp(`\\b${fieldName}\\s*:\\s*\\[`, 'u')
  const match = re.exec(block)
  if (!match) {
    return { stripped: block }
  }
  const openBracket = match.index + match[0].length - 1
  const closeBracket = findMatchingDelimiter(block, openBracket, '[', ']')
  if (closeBracket === -1) {
    return { stripped: block }
  }
  const inner = block.slice(openBracket + 1, closeBracket)
  const stripped = block.slice(0, match.index) + block.slice(closeBracket + 1)
  return { stripped, inner }
}

function parseRecipeObject(objSrc: string): ScriptRecipeEntry | undefined {
  const intentM =
    /\bintent\s*:\s*(?:'((?:\\.|[^'\\\n])+)'|"((?:\\.|[^"\\\n])+)")/u.exec(
      objSrc,
    )
  const intent = (
    intentM?.[1]?.replace(/\\'/gu, "'").replace(/\\\\/gu, '\\') ??
    intentM?.[2]?.replace(/\\"/gu, '"').replace(/\\\\/gu, '\\')
  )?.trim()
  const argsExtracted = extractBracketArray(objSrc, 'args')
  if (!intent || argsExtracted.inner === undefined) {
    return undefined
  }
  const args = parseStringArray(argsExtracted.inner)
  const mutM = /\bmutates\s*:\s*(true|false)\b/u.exec(argsExtracted.stripped)
  const descM =
    /\bdescribe\s*:\s*(?:'((?:\\.|[^'\\\n])+)'|"((?:\\.|[^"\\\n])+)")/u.exec(
      argsExtracted.stripped,
    )
  const describe = (
    descM?.[1]?.replace(/\\'/gu, "'").replace(/\\\\/gu, '\\') ??
    descM?.[2]?.replace(/\\"/gu, '"').replace(/\\\\/gu, '\\')
  )?.trim()
  return {
    intent,
    args,
    ...(mutM ? { mutates: mutM[1] === 'true' } : {}),
    ...(describe ? { describe } : {}),
  }
}

function extractRecipesAndStrip(metaBlock: string): {
  stripped: string
  recipes?: ScriptRecipeEntry[]
} {
  const recMatch = /\brecipes\s*:\s*\[/u.exec(metaBlock)
  if (!recMatch) {
    return { stripped: metaBlock }
  }
  const openBracket = recMatch.index + recMatch[0].length - 1
  const closeBracket = findMatchingDelimiter(metaBlock, openBracket, '[', ']')
  if (closeBracket === -1) {
    return { stripped: metaBlock }
  }
  const inner = metaBlock.slice(openBracket + 1, closeBracket)
  const recipes: ScriptRecipeEntry[] = []
  for (let i = 0, { length } = inner; i < length; i += 1) {
    const skipped = skipCommentOrString(inner, i)
    if (skipped !== -1) {
      i = skipped
      continue
    }
    if (inner[i] === '{') {
      const endObj = findMatchingDelimiter(inner, i, '{', '}')
      if (endObj === -1) {
        break
      }
      const parsed = parseRecipeObject(inner.slice(i, endObj + 1))
      if (parsed) {
        recipes.push(parsed)
      }
      i = endObj
    }
  }
  const stripped =
    metaBlock.slice(0, recMatch.index) + metaBlock.slice(closeBracket + 1)
  return recipes.length > 0 ? { stripped, recipes } : { stripped }
}

function parseJsonMetaFlag(raw: string): boolean | string {
  if (raw === 'true') {
    return true
  }
  if (raw === 'false') {
    return false
  }
  return raw.slice(1, -1)
}

function firstHelpLine(raw: string): string | undefined {
  const lines = raw
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
  if (lines.length === 0) {
    return undefined
  }
  if (/^Usage:$/iu.test(lines[0]!) && lines[1]) {
    return `Usage: ${lines[1]}`
  }
  return lines[0]
}

function cleanTemplateMetaValue(raw: string): string | undefined {
  const unescaped = raw.replace(/\\`/gu, '`').trim()
  if (!unescaped) {
    return undefined
  }
  const firstLine = firstHelpLine(unescaped)
  if (!firstLine || firstLine.includes('${')) {
    return undefined
  }
  return firstLine
}

function extractStringArrayJoinValue(
  source: string,
  openBracket: number,
): string | undefined {
  const closeBracket = findMatchingDelimiter(source, openBracket, '[', ']')
  if (closeBracket === -1) {
    return undefined
  }
  const after = source.slice(closeBracket + 1, closeBracket + 32)
  if (!/^\s*\.join\s*\(/u.test(after)) {
    return undefined
  }
  const items = parseStringArray(source.slice(openBracket + 1, closeBracket))
  if (items.length === 0) {
    return undefined
  }
  return firstHelpLine(items.join('\n'))
}

function resolveSimpleValueAt(
  source: string,
  startIdx: number,
  depth = 0,
): string | undefined {
  let idx = startIdx
  while (idx < source.length && /\s/u.test(source[idx]!)) {
    idx += 1
  }
  const ch = source[idx]
  if (!ch) {
    return undefined
  }
  if (ch === "'" || ch === '"') {
    const end = skipQuotedString(source, idx, ch)
    if (end === -1) {
      return undefined
    }
    const raw = source
      .slice(idx + 1, end)
      .replace(ch === "'" ? /\\'/gu : /\\"/gu, ch)
      .replace(/\\n/gu, '\n')
      .replace(/\\\\/gu, '\\')
    return firstHelpLine(raw)
  }
  if (ch === '`') {
    const end = skipTemplateLiteral(source, idx)
    if (end >= source.length) {
      return undefined
    }
    const raw = source.slice(idx + 1, end)
    return resolveTemplateWithLocals(raw, source, depth)
  }
  if (ch === '[') {
    return extractStringArrayJoinValue(source, idx)
  }
  return undefined
}

function lookupLocalStringBinding(
  source: string,
  ident: string,
  depth = 0,
): string | undefined {
  if (depth > 3 || !EXPORT_IDENT_RE.test(ident)) {
    return undefined
  }
  const constRe = new RegExp(
    `(?:^|\\n)\\s*(?:export\\s+)?const\\s+${ident}\\b(?:\\s*:\\s*[^=\\n]+)?\\s*=\\s*`,
    'u',
  )
  const constMatch = constRe.exec(source)
  if (constMatch) {
    const resolved = resolveSimpleValueAt(
      source,
      constMatch.index + constMatch[0].length,
      depth + 1,
    )
    if (resolved) {
      return resolved
    }
  }
  const fnRe = new RegExp(
    `(?:^|\\n)\\s*(?:export\\s+)?function\\s+${ident}\\s*\\([^)]*\\)(?:\\s*:\\s*[^{]+)?\\s*\\{`,
    'u',
  )
  const fnMatch = fnRe.exec(source)
  if (fnMatch) {
    const openBrace = fnMatch.index + fnMatch[0].length - 1
    const closeBrace = findMatchingDelimiter(source, openBrace, '{', '}')
    if (closeBrace !== -1) {
      const body = source.slice(openBrace + 1, closeBrace)
      const retMatch = /\breturn\s+/u.exec(body)
      if (retMatch) {
        return resolveSimpleValueAt(
          body,
          retMatch.index + retMatch[0].length,
          depth + 1,
        )
      }
    }
  }
  return undefined
}

function resolveTemplateWithLocals(
  rawTemplate: string,
  source: string,
  depth = 0,
  externalLookup?: (ident: string) => string | undefined,
): string | undefined {
  const unescaped = rawTemplate.replace(/\\`/gu, '`')
  const interpolated = unescaped.replace(
    /\$\{\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\}/gu,
    (full, ident: string) =>
      lookupLocalStringBinding(source, ident, depth + 1) ??
      externalLookup?.(ident) ??
      full,
  )
  const firstLine = firstHelpLine(interpolated)
  if (!firstLine || firstLine.includes('${')) {
    return undefined
  }
  return firstLine
}

function extractFallbackHelp(
  metaBlock: string,
  source: string,
  externalLookup?: (ident: string) => string | undefined,
): string | undefined {
  const helpMatch = /\bhelp\s*:\s*/u.exec(metaBlock)
  if (!helpMatch) {
    return undefined
  }
  const valStart = helpMatch.index + helpMatch[0].length
  const ch = metaBlock[valStart]
  if (ch === '[') {
    return extractStringArrayJoinValue(metaBlock, valStart)
  }
  if (ch === '`') {
    const end = skipTemplateLiteral(metaBlock, valStart)
    if (end < metaBlock.length) {
      return resolveTemplateWithLocals(
        metaBlock.slice(valStart + 1, end),
        source,
        0,
        externalLookup,
      )
    }
  }
  const identMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)\s*(\(\s*\))?/u.exec(
    metaBlock.slice(valStart),
  )
  if (identMatch?.[1]) {
    const ident = identMatch[1]
    return lookupLocalStringBinding(source, ident, 0) ?? externalLookup?.(ident)
  }
  return undefined
}

export function resolveImportedScriptHelp(
  source: string,
  readRelativeModule: (specifier: string) => string | undefined,
): string | undefined {
  const metaBlock = extractScriptMetaBlock(source)
  if (!metaBlock) {
    return undefined
  }
  const importMap = new Map<string, string>()
  const importRe = /^import\s+\{([^}]+)\}\s+from\s+['"](\.[^'"]+)['"]/gmu
  let m = importRe.exec(source)
  while (m !== null) {
    const spec = m[2]!
    for (const part of m[1]!.split(',')) {
      const cleaned = part
        .trim()
        .replace(/^type\s+/u, '')
        .trim()
      if (!cleaned) {
        continue
      }
      const pieces = cleaned.split(/\s+as\s+/u)
      const localName = (pieces[1] ?? pieces[0] ?? '').trim()
      if (EXPORT_IDENT_RE.test(localName)) {
        importMap.set(localName, `${spec}::${(pieces[0] ?? '').trim()}`)
      }
    }
    m = importRe.exec(source)
  }
  if (importMap.size === 0) {
    return undefined
  }
  return extractFallbackHelp(metaBlock, source, ident => {
    const ref = importMap.get(ident)
    if (!ref) {
      return undefined
    }
    const sep = ref.indexOf('::')
    const spec = ref.slice(0, sep)
    const exportedName = ref.slice(sep + 2)
    const modSource = readRelativeModule(spec)
    return modSource
      ? lookupLocalStringBinding(modSource, exportedName, 0)
      : undefined
  })
}

function applyMetaMatch(
  metaMatch: RegExpExecArray,
  fields: ExtractedMetaFields,
): void {
  if (metaMatch[1]) {
    const value = metaMatch[2]
      ? metaMatch[2].replace(/\\'/gu, "'")
      : metaMatch[3]
        ? metaMatch[3].replace(/\\"/gu, '"')
        : metaMatch[4]
          ? cleanTemplateMetaValue(metaMatch[4])
          : undefined
    if (!value) {
      return
    }
    const key = metaMatch[1] as 'describe' | 'help' | 'heavyJob'
    if (fields[key] === undefined) {
      fields[key] = value.trim()
    }
    return
  }
  if (metaMatch[5] && fields.json === undefined) {
    fields.json = parseJsonMetaFlag(metaMatch[5])
    return
  }
  if (metaMatch[6] && fields.mutates === undefined) {
    fields.mutates = metaMatch[6] === 'true'
  }
}

function extractMetaFields(source: string): ExtractedMetaFields {
  const fields: ExtractedMetaFields = {}
  const metaBlock = extractScriptMetaBlock(source)
  if (!metaBlock) {
    return fields
  }
  const recExtracted = extractRecipesAndStrip(metaBlock)
  if (recExtracted.recipes) {
    fields.recipes = recExtracted.recipes
  }
  const intentsExtracted = extractBracketArray(recExtracted.stripped, 'intents')
  if (intentsExtracted.inner !== undefined) {
    const items = parseStringArray(intentsExtracted.inner)
    if (items.length > 0) {
      fields.intents = items
    }
  }
  const replacesExtracted = extractBracketArray(
    intentsExtracted.stripped,
    'replaces',
  )
  if (replacesExtracted.inner !== undefined) {
    const items = parseStringArray(replacesExtracted.inner)
    if (items.length > 0) {
      fields.replaces = items
    }
  }
  META_FIELD_RE.lastIndex = 0
  let metaMatch = META_FIELD_RE.exec(replacesExtracted.stripped)
  while (metaMatch !== null) {
    applyMetaMatch(metaMatch, fields)
    metaMatch = META_FIELD_RE.exec(replacesExtracted.stripped)
  }
  if (fields.help === undefined) {
    const fallbackHelp = extractFallbackHelp(replacesExtracted.stripped, source)
    if (fallbackHelp) {
      fields.help = fallbackHelp
    }
  }
  return fields
}

function addExportClauseNames(clause: string, names: Set<string>): void {
  for (const part of clause.split(',')) {
    const cleaned = part
      .trim()
      .replace(/^type\s+/u, '')
      .trim()
    if (!cleaned) {
      continue
    }
    const segments = cleaned.split(/\s+as\s+/u)
    const exported = (segments[1] ?? segments[0] ?? '').trim()
    if (EXPORT_IDENT_RE.test(exported)) {
      names.add(exported)
    }
  }
}

export function inspectScriptSource(
  relPath: string,
  source: string,
): ScriptCatalogEntry {
  const names = new Set<string>()
  SCRIPT_EXPORT_RE.lastIndex = 0
  let match = SCRIPT_EXPORT_RE.exec(source)
  while (match !== null) {
    if (match[1]) {
      names.add(match[1])
    } else if (match[2]) {
      addExportClauseNames(match[2], names)
    }
    match = SCRIPT_EXPORT_RE.exec(source)
  }
  const isCli =
    source.startsWith('#!/') ||
    CLI_CALL_MARKER_RE.test(stripCommentsAndStrings(source))

  const fields = extractMetaFields(source)
  const entry: ScriptCatalogEntry = {
    path: relPath,
    isCli,
    describe: fields.describe ?? extractLeadingComment(source),
    exports: [...names].toSorted(),
    ...(fields.help ? { help: fields.help } : {}),
    ...(fields.heavyJob ? { heavyJob: fields.heavyJob } : {}),
    ...(fields.json !== undefined ? { json: fields.json } : {}),
    ...(fields.mutates !== undefined ? { mutates: fields.mutates } : {}),
    ...(fields.intents !== undefined ? { intents: fields.intents } : {}),
    ...(fields.replaces !== undefined ? { replaces: fields.replaces } : {}),
    ...(fields.recipes !== undefined ? { recipes: fields.recipes } : {}),
  }
  return entry
}
