// max-file-lines: canon-parity-validator: cohesive multi-port Canon parity matrix, port capability, and live symbol drift validator.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

export type PortName = string
export const DEFAULT_PORT_NAMES: readonly string[] = [
  'rust',
  'typescript',
  'go',
  'cpp',
]

export interface PortCapability {
  targets: string[]
  hasWasm: boolean
  hasGpu: boolean
  hasWarmCli: boolean
}

export type CanonParityIssueKind =
  | 'schema'
  | 'coverage'
  | 'reference'
  | 'rejected-reintroduced'
  | 'drift'

export interface CanonParityIssue {
  kind: CanonParityIssueKind
  file: string
  rowId?: string
  port?: PortName
  message: string
}

export interface CanonParityValidationOptions {
  strictBucketA?: boolean
  matrixDir?: string
  requiredPorts?: readonly string[]
}

export interface CanonParityValidationReport {
  filesChecked: number
  rowsChecked: number
  ports: string[]
  hasCapabilities: boolean
  errors: CanonParityIssue[]
  rejectedViolations: CanonParityIssue[]
  warnings: CanonParityIssue[]
}

export interface CanonPortsValidationReport {
  ok: boolean
  filesChecked: number
  rowsChecked: number
  ports: string[]
  hasCapabilities: boolean
  errors: CanonParityIssue[]
}

interface PortEntry {
  status?: unknown
  reason?: unknown
  path?: unknown
  note?: unknown
}

interface MatrixRow {
  id?: unknown
  name?: unknown
  description?: unknown
  category?: unknown
  required?: unknown
  ports?: Record<string, PortEntry>
  assertions?: unknown
  matrix_files?: unknown
}

interface MatrixDocument {
  area?: unknown
  rows?: unknown
  port_capabilities?: unknown
}

interface ParsedMatrix {
  file: string
  doc: MatrixDocument
  rows: MatrixRow[]
  rowIds: Set<string>
}

export const DEFAULT_CANON_MATRIX_DIR = '.pulk/canon'
export const SINGLE_CANON_FILE = '.pulk/canon.json'
const LEGACY_CANON_DIR = '.pulk/parity'
const LEGACY_SINGLE_CANON_FILE = '.pulk/parity.json'
const LEGACY_MATRIX_DIR = 'conformance/matrix'
const MODULES_FILE = 'modules.json'
const KEBAB_CASE_RE = /^[a-z][a-z0-9]*(?:-[a-zA-Z0-9]+)*$/

const WASM_FLAT_EXPORTS: Readonly<Record<string, string>> = {
  'export-parse': 'parse',
  'export-version': 'version',
  'export-is-valid': 'is_valid',
  'export-simple': 'simple',
  'export-walk': 'walk',
  'export-full': 'full',
  'export-recursive': 'recursive',
  'export-findAll': 'findAll',
  'export-countNodes': 'countNodes',
  'export-fullAncestor': 'fullAncestor',
  'export-findNodeAt': 'findNodeAt',
  'export-findNodeAround': 'findNodeAround',
  'export-findNodeAfter': 'findNodeAfter',
  'export-findNodeBefore': 'findNodeBefore',
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function readCached(
  root: string,
  relPath: string,
  cache: Map<string, string | null>,
): string | null {
  if (cache.has(relPath)) {
    return cache.get(relPath) ?? null
  }
  const abs = resolve(root, relPath)
  const content = existsSync(abs) ? readFileSync(abs, 'utf8') : null
  cache.set(relPath, content)
  return content
}

export interface DiscoveredCanonMatrices {
  matrixDirRel: string
  matrixRoot: string
  files: string[]
  singleFile: boolean
  present: boolean
}

function collectJsonDirectoryFiles(
  dirRel: string,
  dirRoot: string,
  errors: CanonParityIssue[],
): string[] {
  const entries = readdirSync(dirRoot).toSorted()
  for (const entry of entries) {
    if (!entry.endsWith('.json')) {
      errors.push({
        kind: 'schema',
        file: `${dirRel}/${entry}`,
        message: `Unexpected non-JSON file "${entry}" in ${dirRel}/; keep documentation under docs/ and keep ${dirRel}/ JSON-only`,
      })
    }
  }
  const files = entries.filter(name => name.endsWith('.json'))
  if (!files.includes(MODULES_FILE)) {
    errors.push({
      kind: 'coverage',
      file: MODULES_FILE,
      message: `Missing required inventory matrix: ${MODULES_FILE}`,
    })
  }
  return files
}

function resolveLegacyCanonLayout(
  root: string,
  hasPrimary: boolean,
  hasLegacyDir: boolean,
  hasLegacySingle: boolean,
  errors: CanonParityIssue[],
): DiscoveredCanonMatrices | undefined {
  if (hasPrimary) {
    if (hasLegacyDir || hasLegacySingle) {
      errors.push({
        kind: 'schema',
        file: hasLegacyDir ? LEGACY_CANON_DIR : LEGACY_SINGLE_CANON_FILE,
        message: `Found legacy "${LEGACY_CANON_DIR}" alongside "${DEFAULT_CANON_MATRIX_DIR}"; remove legacy canon files after migrating to Canon`,
      })
    }
    return undefined
  }
  if (hasLegacyDir && hasLegacySingle) {
    errors.push({
      kind: 'schema',
      file: LEGACY_SINGLE_CANON_FILE,
      message: `Found both "${LEGACY_SINGLE_CANON_FILE}" and "${LEGACY_CANON_DIR}/"; use one layout`,
    })
  }
  if (hasLegacyDir) {
    const legacyDirAbs = resolve(root, LEGACY_CANON_DIR)
    return {
      matrixDirRel: LEGACY_CANON_DIR,
      matrixRoot: legacyDirAbs,
      files: collectJsonDirectoryFiles(LEGACY_CANON_DIR, legacyDirAbs, errors),
      singleFile: false,
      present: true,
    }
  }
  if (hasLegacySingle) {
    return {
      matrixDirRel: '.pulk',
      matrixRoot: resolve(root, '.pulk'),
      files: ['parity.json'],
      singleFile: true,
      present: true,
    }
  }
  return undefined
}

export function discoverCanonMatrixLayout(
  root: string,
  errors: CanonParityIssue[],
  matrixDirOverride?: string,
  requirePresent = true,
): DiscoveredCanonMatrices {
  if (existsSync(resolve(root, LEGACY_MATRIX_DIR))) {
    errors.push({
      kind: 'schema',
      file: LEGACY_MATRIX_DIR,
      message: `Legacy matrix directory "${LEGACY_MATRIX_DIR}" is disallowed; store Canon matrices under "${DEFAULT_CANON_MATRIX_DIR}/" (or "${SINGLE_CANON_FILE}" for a single file)`,
    })
  }

  const primaryDirRel = matrixDirOverride ?? DEFAULT_CANON_MATRIX_DIR
  const primaryDirRoot = resolve(root, primaryDirRel)
  const hasPrimaryDir = existsSync(primaryDirRoot)
  const hasSingleCanon =
    !matrixDirOverride && existsSync(resolve(root, SINGLE_CANON_FILE))
  const hasLegacyDir =
    primaryDirRel !== LEGACY_CANON_DIR &&
    existsSync(resolve(root, LEGACY_CANON_DIR))
  const hasLegacySingle =
    !matrixDirOverride && existsSync(resolve(root, LEGACY_SINGLE_CANON_FILE))

  if (hasPrimaryDir && hasSingleCanon) {
    errors.push({
      kind: 'schema',
      file: SINGLE_CANON_FILE,
      message: `Found both "${SINGLE_CANON_FILE}" and "${primaryDirRel}/"; use "${SINGLE_CANON_FILE}" for a single config or "${primaryDirRel}/*" for multiple files`,
    })
  }
  const legacyLayout = resolveLegacyCanonLayout(
    root,
    hasPrimaryDir || hasSingleCanon,
    hasLegacyDir,
    hasLegacySingle,
    errors,
  )
  if (hasPrimaryDir) {
    return {
      matrixDirRel: primaryDirRel,
      matrixRoot: primaryDirRoot,
      files: collectJsonDirectoryFiles(primaryDirRel, primaryDirRoot, errors),
      singleFile: false,
      present: true,
    }
  }
  if (hasSingleCanon) {
    return {
      matrixDirRel: '.pulk',
      matrixRoot: resolve(root, '.pulk'),
      files: ['canon.json'],
      singleFile: true,
      present: true,
    }
  }
  if (legacyLayout) {
    return legacyLayout
  }

  if (requirePresent) {
    errors.push({
      kind: 'schema',
      file: primaryDirRel,
      message: `Missing Canon parity configuration: expected "${primaryDirRel}/" or "${SINGLE_CANON_FILE}"`,
    })
  }
  return {
    matrixDirRel: primaryDirRel,
    matrixRoot: primaryDirRoot,
    files: [],
    singleFile: false,
    present: false,
  }
}

function isValidPortStatus(
  status: unknown,
): status is 'implemented' | 'opt-out' | 'not-applicable' {
  return (
    status === 'implemented' ||
    status === 'opt-out' ||
    status === 'not-applicable'
  )
}

function isRequiredCoreModuleRow(file: string, row: MatrixRow): boolean {
  return (
    file === MODULES_FILE && (row.category === 'core' || row.required === true)
  )
}

function validatePortEntry(
  file: string,
  rowId: string,
  category: unknown,
  port: PortName,
  entry: unknown,
  errors: CanonParityIssue[],
): void {
  if (!isPlainObject(entry)) {
    errors.push({
      kind: 'schema',
      file,
      rowId,
      port,
      message: `Port "${port}" must be an object`,
    })
    return
  }
  const { status, reason } = entry
  if (!isValidPortStatus(status)) {
    errors.push({
      kind: 'schema',
      file,
      rowId,
      port,
      message: `Port "${port}" has invalid status ${JSON.stringify(status)}; expected "implemented", "opt-out", or "not-applicable"`,
    })
    return
  }
  if (
    (status === 'opt-out' || status === 'not-applicable') &&
    !isNonEmptyString(reason)
  ) {
    errors.push({
      kind: 'schema',
      file,
      rowId,
      port,
      message: `Port "${port}" has status "${status}" without a non-empty reason`,
    })
  }
  if (category === 'rejected' && status !== 'opt-out') {
    errors.push({
      kind: status === 'implemented' ? 'rejected-reintroduced' : 'schema',
      file,
      rowId,
      port,
      message: `Rejected anti-pattern row "${rowId}" must remain "opt-out" in port "${port}", found "${status}"`,
    })
  }
  if (
    category !== 'rejected' &&
    (status === 'opt-out' || status === 'not-applicable') &&
    isNonEmptyString(reason) &&
    /^correctly clear\b/i.test(reason.trim())
  ) {
    errors.push({
      kind: 'schema',
      file,
      rowId,
      port,
      message: `Non-rejected row "${rowId}" in port "${port}" uses "${status}" with "${reason.trim()}" — satisfied invariants/policies must use status "implemented"`,
    })
  }
}

function validateRowId(
  file: string,
  typed: MatrixRow,
  index: number,
  seenIds: Set<string>,
  errors: CanonParityIssue[],
): string {
  const rowId = isNonEmptyString(typed.id) ? typed.id : `<row#${index}>`
  if (!isNonEmptyString(typed.id) || !KEBAB_CASE_RE.test(typed.id)) {
    errors.push({
      kind: 'schema',
      file,
      rowId,
      message: `Row id ${JSON.stringify(typed.id)} must be non-empty kebab-case`,
    })
    return rowId
  }
  if (seenIds.has(typed.id)) {
    errors.push({
      kind: 'schema',
      file,
      rowId,
      message: `Duplicate row id "${typed.id}"`,
    })
    return rowId
  }
  seenIds.add(typed.id)
  return rowId
}

function validateRowAssertions(
  file: string,
  rowId: string,
  typed: MatrixRow,
  errors: CanonParityIssue[],
): void {
  if (file === MODULES_FILE) {
    const valid =
      Array.isArray(typed.matrix_files) &&
      typed.matrix_files.length > 0 &&
      typed.matrix_files.every(item => isNonEmptyString(item))
    if (!valid) {
      errors.push({
        kind: 'schema',
        file,
        rowId,
        message: `Modules row "${rowId}" must have a non-empty string array "matrix_files"`,
      })
    }
    return
  }
  if (!Array.isArray(typed.assertions)) {
    errors.push({
      kind: 'schema',
      file,
      rowId,
      message: `Row "${rowId}" must have an "assertions" array`,
    })
  }
}

function validateRequiredCoreModulePort(
  file: string,
  rowId: string,
  typed: MatrixRow,
  port: PortName,
  status: unknown,
  errors: CanonParityIssue[],
): void {
  if (!isRequiredCoreModuleRow(file, typed)) {
    return
  }
  if (status === 'opt-out') {
    errors.push({
      kind: 'coverage',
      file,
      rowId,
      port,
      message: `Required core module "${rowId}" cannot use "opt-out" in port "${port}"; implement every required core subsystem`,
    })
  } else if (status === 'not-applicable' && typed.category === 'core') {
    errors.push({
      kind: 'coverage',
      file,
      rowId,
      port,
      message: `Required core module "${rowId}" cannot use "not-applicable" in port "${port}"; implement every required core subsystem`,
    })
  }
}

function validateRowPorts(
  file: string,
  rowId: string,
  typed: MatrixRow,
  requiredPorts: readonly string[],
  errors: CanonParityIssue[],
): void {
  if (!isPlainObject(typed.ports)) {
    errors.push({
      kind: 'schema',
      file,
      rowId,
      message: `Row "${rowId}" missing "ports" object`,
    })
    return
  }
  let implementedCount = 0
  let validPortCount = 0
  for (const port of requiredPorts) {
    if (!Object.hasOwn(typed.ports, port)) {
      errors.push({
        kind: 'schema',
        file,
        rowId,
        port,
        message: `Row "${rowId}" missing required port key "${port}"`,
      })
      continue
    }
    const entry = typed.ports[port]
    validatePortEntry(file, rowId, typed.category, port, entry, errors)
    if (isPlainObject(entry) && isValidPortStatus(entry.status)) {
      validPortCount += 1
      if (entry.status === 'implemented') {
        implementedCount += 1
      }
      validateRequiredCoreModulePort(
        file,
        rowId,
        typed,
        port,
        entry.status,
        errors,
      )
    }
  }
  if (
    typed.category !== 'rejected' &&
    validPortCount === requiredPorts.length &&
    implementedCount === 0
  ) {
    errors.push({
      kind: 'schema',
      file,
      rowId,
      message: `Row "${rowId}" is not "implemented" in any port; speculative unbuilt ideas do not belong in Canon parity matrices`,
    })
  }
}

function parseRawMatrixFile(
  matrixRoot: string,
  file: string,
  errors: CanonParityIssue[],
): ParsedMatrix | undefined {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(resolve(matrixRoot, file), 'utf8'))
  } catch (error) {
    errors.push({
      kind: 'schema',
      file,
      message: `Invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    })
    return undefined
  }
  if (!isPlainObject(raw)) {
    errors.push({
      kind: 'schema',
      file,
      message: 'Top-level JSON value must be an object',
    })
    return undefined
  }
  const doc = raw as MatrixDocument
  if (!isNonEmptyString(doc.area)) {
    errors.push({
      kind: 'schema',
      file,
      message: 'Missing non-empty top-level "area" string',
    })
  }
  if (!Array.isArray(doc.rows) || doc.rows.length === 0) {
    errors.push({
      kind: 'schema',
      file,
      message: 'Top-level "rows" must be a non-empty array',
    })
    return { file, doc, rows: [], rowIds: new Set() }
  }
  const rows: MatrixRow[] = []
  for (let i = 0, { length } = doc.rows; i < length; i += 1) {
    const row = doc.rows[i]
    if (!isPlainObject(row)) {
      errors.push({
        kind: 'schema',
        file,
        message: `Row at index ${i} must be an object`,
      })
      continue
    }
    rows.push(row as MatrixRow)
  }
  return { file, doc, rows, rowIds: new Set() }
}

function collectRowPortKeys(rows: readonly MatrixRow[]): string[] {
  const keys = new Set<string>()
  for (const row of rows) {
    if (isPlainObject(row.ports)) {
      for (const key of Object.keys(row.ports)) {
        keys.add(key)
      }
    }
  }
  return [...keys]
}

function inferRequiredPorts(
  rawMatrices: Map<string, ParsedMatrix>,
  explicitPorts?: readonly string[],
): string[] {
  if (explicitPorts && explicitPorts.length > 0) {
    return [...explicitPorts]
  }
  const modulesMatrix = rawMatrices.get(MODULES_FILE)
  if (isPlainObject(modulesMatrix?.doc.port_capabilities)) {
    const capKeys = Object.keys(modulesMatrix.doc.port_capabilities)
    if (capKeys.length > 0) {
      return capKeys
    }
  }
  if (modulesMatrix) {
    const modPorts = collectRowPortKeys(modulesMatrix.rows)
    if (modPorts.length > 0) {
      return modPorts
    }
  }
  const allRows: MatrixRow[] = []
  for (const matrix of rawMatrices.values()) {
    allRows.push(...matrix.rows)
  }
  const unionPorts = collectRowPortKeys(allRows)
  return unionPorts.length > 0 ? unionPorts : [...DEFAULT_PORT_NAMES]
}

function validateRowRequiredField(
  file: string,
  rowId: string,
  row: MatrixRow,
  errors: CanonParityIssue[],
): void {
  if (row.required !== undefined && typeof row.required !== 'boolean') {
    errors.push({
      kind: 'schema',
      file,
      rowId,
      message: `Row "${rowId}" field "required" must be a boolean`,
    })
  }
}

function validateParsedRows(
  matrix: ParsedMatrix,
  requiredPorts: readonly string[],
  errors: CanonParityIssue[],
): void {
  const { file, rows, rowIds } = matrix
  for (let i = 0, { length } = rows; i < length; i += 1) {
    const typed = rows[i]!
    const rowId = validateRowId(file, typed, i, rowIds, errors)
    for (const field of ['name', 'description', 'category'] as const) {
      if (!isNonEmptyString(typed[field])) {
        errors.push({
          kind: 'schema',
          file,
          rowId,
          message: `Row "${rowId}" missing non-empty "${field}"`,
        })
      }
    }
    validateRowRequiredField(file, rowId, typed, errors)
    validateRowAssertions(file, rowId, typed, errors)
    validateRowPorts(file, rowId, typed, requiredPorts, errors)
  }
}

function validateModuleCoverage(
  files: string[],
  parsedByFile: Map<string, ParsedMatrix>,
  errors: CanonParityIssue[],
): void {
  const modulesMatrix = parsedByFile.get(MODULES_FILE)
  if (!modulesMatrix) {
    return
  }
  const covered = new Set<string>()
  for (const row of modulesMatrix.rows) {
    if (!Array.isArray(row.matrix_files)) {
      continue
    }
    const rowId = isNonEmptyString(row.id) ? row.id : undefined
    for (const target of row.matrix_files) {
      if (typeof target !== 'string') {
        continue
      }
      covered.add(target)
      if (!parsedByFile.has(target)) {
        errors.push({
          kind: 'coverage',
          file: MODULES_FILE,
          rowId,
          message: `Module "${rowId ?? 'unknown'}" references missing matrix file "${target}"`,
        })
      }
    }
  }
  for (const file of files) {
    if (file !== MODULES_FILE && !covered.has(file)) {
      errors.push({
        kind: 'coverage',
        file: MODULES_FILE,
        message: `Matrix file "${file}" is not covered by ${MODULES_FILE}`,
      })
    }
  }
}

function validateSingleReference(
  file: string,
  rowId: string | undefined,
  assertion: Record<string, unknown>,
  parsedByFile: Map<string, ParsedMatrix>,
  errors: CanonParityIssue[],
): void {
  const target = assertion.target
  if (!isNonEmptyString(target)) {
    errors.push({
      kind: 'reference',
      file,
      rowId,
      message: 'Reference assertion missing non-empty "target"',
    })
    return
  }
  const hashIdx = target.indexOf('#')
  const targetFile = hashIdx === -1 ? target : target.slice(0, hashIdx)
  const targetId = hashIdx === -1 ? undefined : target.slice(hashIdx + 1)
  const targetMatrix = parsedByFile.get(targetFile)
  if (!targetMatrix) {
    errors.push({
      kind: 'reference',
      file,
      rowId,
      message: `Broken reference target "${target}": file "${targetFile}" not found`,
    })
    return
  }
  if (
    targetId !== undefined &&
    (!targetId || !targetMatrix.rowIds.has(targetId))
  ) {
    errors.push({
      kind: 'reference',
      file,
      rowId,
      message: `Broken reference target "${target}": row "${targetId}" not found in ${targetFile}`,
    })
  }
}

function validateReferencesAndCoverage(
  files: string[],
  parsedByFile: Map<string, ParsedMatrix>,
  errors: CanonParityIssue[],
): void {
  validateModuleCoverage(files, parsedByFile, errors)
  for (const [file, matrix] of parsedByFile) {
    for (const row of matrix.rows) {
      if (!Array.isArray(row.assertions)) {
        continue
      }
      const rowId = isNonEmptyString(row.id) ? row.id : undefined
      for (const assertion of row.assertions) {
        if (isPlainObject(assertion) && assertion.kind === 'reference') {
          validateSingleReference(file, rowId, assertion, parsedByFile, errors)
        }
      }
    }
  }
}

function parsePortCapabilityTable(
  rawCaps: Record<string, unknown>,
  requiredPorts: readonly string[],
  errors: CanonParityIssue[],
): Map<PortName, PortCapability> {
  const parsedCaps = new Map<PortName, PortCapability>()
  for (const port of requiredPorts) {
    const entry = rawCaps[port]
    if (!isPlainObject(entry)) {
      errors.push({
        kind: 'schema',
        file: MODULES_FILE,
        port,
        message: `port_capabilities missing object entry for "${port}"`,
      })
      continue
    }
    const targetsValid =
      Array.isArray(entry.targets) &&
      entry.targets.length > 0 &&
      entry.targets.every(t => isNonEmptyString(t))
    const booleansValid =
      typeof entry.hasWasm === 'boolean' &&
      typeof entry.hasGpu === 'boolean' &&
      typeof entry.hasWarmCli === 'boolean'
    if (!targetsValid || !booleansValid) {
      errors.push({
        kind: 'schema',
        file: MODULES_FILE,
        port,
        message: `port_capabilities.${port} must declare non-empty targets[], boolean hasWasm, hasGpu, hasWarmCli`,
      })
      continue
    }
    parsedCaps.set(port, {
      targets: entry.targets as string[],
      hasWasm: entry.hasWasm as boolean,
      hasGpu: entry.hasGpu as boolean,
      hasWarmCli: entry.hasWarmCli as boolean,
    })
  }
  return parsedCaps
}

function getCapabilityGatedFlags(file: string, rowId: string) {
  return {
    isWasmRow:
      file === 'wasm.json' || (file === MODULES_FILE && rowId === 'wasm'),
    isGpuRow: rowId.startsWith('gpu-') && rowId !== 'gpu-prerequisites',
    isWarmCliRow:
      file === 'cli.json' &&
      (rowId === 'flag-test262-server' || rowId === 'flag-parse-server'),
  }
}

function checkImplementedAgainstCapabilities(
  file: string,
  rowId: string,
  port: PortName,
  cap: PortCapability,
  flags: ReturnType<typeof getCapabilityGatedFlags>,
  errors: CanonParityIssue[],
): void {
  if (!cap.hasWasm && flags.isWasmRow) {
    errors.push({
      kind: 'schema',
      file,
      rowId,
      port,
      message: `Port "${port}" declares hasWasm=false and cannot mark "${rowId}" as implemented`,
    })
  }
  if (!cap.hasGpu && flags.isGpuRow) {
    errors.push({
      kind: 'schema',
      file,
      rowId,
      port,
      message: `Port "${port}" declares hasGpu=false and cannot mark GPU row "${rowId}" as implemented`,
    })
  }
  if (!cap.hasWarmCli && flags.isWarmCliRow) {
    errors.push({
      kind: 'schema',
      file,
      rowId,
      port,
      message: `Port "${port}" declares hasWarmCli=false and cannot mark warm CLI row "${rowId}" as implemented`,
    })
  }
}

function isBackedByFalseCapability(
  cap: PortCapability,
  flags: ReturnType<typeof getCapabilityGatedFlags>,
): boolean {
  return (
    (flags.isWasmRow && !cap.hasWasm) ||
    (flags.isGpuRow && !cap.hasGpu) ||
    (flags.isWarmCliRow && !cap.hasWarmCli)
  )
}

function checkNotApplicableAgainstCapabilities(
  file: string,
  row: MatrixRow,
  rowId: string,
  port: PortName,
  cap: PortCapability,
  flags: ReturnType<typeof getCapabilityGatedFlags>,
  errors: CanonParityIssue[],
): void {
  const capabilityChecks: ReadonlyArray<readonly [boolean, string]> = [
    [
      cap.hasWasm && flags.isWasmRow,
      `Port "${port}" declares hasWasm=true and cannot mark "${rowId}" as "not-applicable"`,
    ],
    [
      cap.hasGpu && flags.isGpuRow,
      `Port "${port}" declares hasGpu=true and cannot mark GPU row "${rowId}" as "not-applicable"`,
    ],
    [
      cap.hasWarmCli && flags.isWarmCliRow,
      `Port "${port}" declares hasWarmCli=true and cannot mark warm CLI row "${rowId}" as "not-applicable"`,
    ],
  ]
  let flagged = false
  for (const [violated, message] of capabilityChecks) {
    if (violated) {
      flagged = true
      errors.push({ kind: 'schema', file, rowId, port, message })
    }
  }
  if (flagged || isBackedByFalseCapability(cap, flags)) {
    return
  }
  if (isRequiredCoreModuleRow(file, row)) {
    if (row.category !== 'core') {
      errors.push({
        kind: 'coverage',
        file,
        rowId,
        port,
        message: `Required core module "${rowId}" cannot use "not-applicable" in port "${port}" without a matching false port_capabilities flag`,
      })
    }
    return
  }
  errors.push({
    kind: 'schema',
    file,
    rowId,
    port,
    message: `Port "${port}" cannot mark "${rowId}" as "not-applicable" without a matching false port_capabilities flag; use "opt-out" for parity debt`,
  })
}

function checkRowAgainstCapabilities(
  file: string,
  row: MatrixRow,
  parsedCaps: Map<PortName, PortCapability>,
  errors: CanonParityIssue[],
): void {
  const rowId = isNonEmptyString(row.id) ? row.id : '<row>'
  if (!row.ports) {
    return
  }
  const flags = getCapabilityGatedFlags(file, rowId)
  for (const [port, cap] of parsedCaps) {
    const status = row.ports[port]?.status
    if (status === 'implemented') {
      checkImplementedAgainstCapabilities(file, rowId, port, cap, flags, errors)
    } else if (status === 'not-applicable') {
      checkNotApplicableAgainstCapabilities(
        file,
        row,
        rowId,
        port,
        cap,
        flags,
        errors,
      )
    }
  }
}

function validateRequiredModulesWithoutCapabilities(
  modulesMatrix: ParsedMatrix | undefined,
  requiredPorts: readonly string[],
  errors: CanonParityIssue[],
): void {
  if (!modulesMatrix) {
    return
  }
  for (const row of modulesMatrix.rows) {
    if (
      !isRequiredCoreModuleRow(MODULES_FILE, row) ||
      row.category === 'core'
    ) {
      continue
    }
    const rowId = isNonEmptyString(row.id) ? row.id : '<row>'
    for (const port of requiredPorts) {
      if (row.ports?.[port]?.status === 'not-applicable') {
        errors.push({
          kind: 'coverage',
          file: MODULES_FILE,
          rowId,
          port,
          message: `Required core module "${rowId}" cannot use "not-applicable" in port "${port}" without a matching false port_capabilities flag`,
        })
      }
    }
  }
}

function validatePortCapabilities(
  parsedByFile: Map<string, ParsedMatrix>,
  requiredPorts: readonly string[],
  errors: CanonParityIssue[],
): boolean {
  const modulesMatrix = parsedByFile.get(MODULES_FILE)
  const rawCaps = modulesMatrix?.doc.port_capabilities
  if (rawCaps === undefined) {
    validateRequiredModulesWithoutCapabilities(
      modulesMatrix,
      requiredPorts,
      errors,
    )
    return false
  }
  if (!isPlainObject(rawCaps)) {
    errors.push({
      kind: 'schema',
      file: MODULES_FILE,
      message: 'Top-level "port_capabilities" must be an object',
    })
    return true
  }
  const parsedCaps = parsePortCapabilityTable(rawCaps, requiredPorts, errors)
  for (const [file, matrix] of parsedByFile) {
    for (const row of matrix.rows) {
      checkRowAgainstCapabilities(file, row, parsedCaps, errors)
    }
  }
  return true
}

function parseEnumBlock(
  content: string,
  blockPattern: RegExp,
  linePattern: RegExp,
): Map<string, number> | undefined {
  const match = blockPattern.exec(content)
  if (!match?.[1]) {
    return undefined
  }
  const map = new Map<string, number>()
  for (const rawLine of match[1].split('\n')) {
    const clean = rawLine.replace(/\/\/.*$/, '').trim()
    const item = linePattern.exec(clean)
    if (item?.[1] && item[2]) {
      map.set(item[1], Number(item[2]))
    }
  }
  return map
}

function compareDiscriminantMaps(
  baseline: Map<string, number>,
  other: Map<string, number>,
  port: PortName,
  errors: CanonParityIssue[],
): void {
  for (const [name, value] of baseline) {
    const otherValue = other.get(name)
    if (otherValue !== value) {
      errors.push({
        kind: 'drift',
        file: 'ast-stable.json',
        rowId: 'kind-discriminant-lock',
        port,
        message: `NodeKind::${name} discriminant mismatch: Rust=${value}, ${port}=${otherValue ?? 'missing'}`,
      })
    }
  }
  for (const [name, value] of other) {
    if (!baseline.has(name)) {
      errors.push({
        kind: 'drift',
        file: 'ast-stable.json',
        rowId: 'kind-discriminant-lock',
        port,
        message: `NodeKind::${name}=${value} exists in ${port} but is missing from Rust`,
      })
    }
  }
}

function verifyMatrixDiscriminantAssertions(
  astMatrix: ParsedMatrix,
  rsKinds: Map<string, number>,
  errors: CanonParityIssue[],
): void {
  for (const rowId of [
    'kind-discriminant-lock',
    'tsrx-kind-discriminant-lock',
  ]) {
    const row = astMatrix.rows.find(r => r.id === rowId)
    if (!row || !Array.isArray(row.assertions)) {
      continue
    }
    for (const assertion of row.assertions) {
      if (
        !isPlainObject(assertion) ||
        assertion.kind !== 'discriminant' ||
        typeof assertion.name !== 'string' ||
        typeof assertion.expect !== 'number' ||
        assertion.name.includes('::')
      ) {
        continue
      }
      const actual = rsKinds.get(assertion.name)
      if (actual !== assertion.expect) {
        errors.push({
          kind: 'drift',
          file: 'ast-stable.json',
          rowId,
          port: 'rust',
          message: `Matrix discriminant ${assertion.name}=${assertion.expect} mismatches compact_ast.rs (${actual ?? 'missing'})`,
        })
      }
    }
  }
}

function verifyPortDiscriminants(
  rsKinds: Map<string, number>,
  port: PortName,
  content: string | null,
  blockPattern: RegExp,
  linePattern: RegExp,
  errors: CanonParityIssue[],
): void {
  if (!content) {
    return
  }
  const portKinds = parseEnumBlock(content, blockPattern, linePattern)
  if (!portKinds || portKinds.size === 0) {
    errors.push({
      kind: 'drift',
      file: 'ast-stable.json',
      rowId: 'kind-discriminant-lock',
      port,
      message: `Failed to parse ${port} NodeKind enum`,
    })
    return
  }
  compareDiscriminantMaps(rsKinds, portKinds, port, errors)
}

function parseKindNameSwitch(
  content: string,
  linePattern: RegExp,
): Map<string, number> | undefined {
  const fnIdx = content.indexOf('pub fn kind_name(')
  if (fnIdx < 0) {
    return undefined
  }
  const slice = content.slice(fnIdx, fnIdx + 12_000)
  const map = new Map<string, number>()
  for (const rawLine of slice.split('\n')) {
    const clean = rawLine.trim()
    if (clean === '}' && map.size > 0) {
      break
    }
    const m = linePattern.exec(clean)
    if (m?.[1] && m[2]) {
      map.set(m[2], Number(m[1]))
    }
  }
  return map
}

function compareSubsetDiscriminantMaps(
  baseline: Map<string, number>,
  other: Map<string, number>,
  port: PortName,
  errors: CanonParityIssue[],
): void {
  for (const [name, value] of other) {
    const expected = baseline.get(name)
    if (expected !== value) {
      errors.push({
        kind: 'drift',
        file: 'ast-stable.json',
        rowId: 'kind-discriminant-lock',
        port,
        message: `NodeKind::${name} discriminant mismatch: Rust=${expected ?? 'missing'}, ${port}=${value}`,
      })
    }
  }
}

function verifyKindNameSwitchPort(
  rsKinds: Map<string, number>,
  port: PortName,
  content: string | null,
  sourcePath: string,
  linePattern: RegExp,
  errors: CanonParityIssue[],
): void {
  if (!content) {
    return
  }
  const portKinds = parseKindNameSwitch(content, linePattern)
  if (!portKinds || portKinds.size === 0) {
    errors.push({
      kind: 'drift',
      file: 'ast-stable.json',
      rowId: 'kind-discriminant-lock',
      port,
      message: `Failed to parse ${port} NodeKind mapping from ${sourcePath}`,
    })
    return
  }
  compareSubsetDiscriminantMaps(rsKinds, portKinds, port, errors)
}

function verifySwitchPortsDiscriminants(
  lockRow: MatrixRow,
  rsKinds: Map<string, number>,
  root: string,
  cache: Map<string, string | null>,
  errors: CanonParityIssue[],
): void {
  if (lockRow.ports?.blood?.status === 'implemented') {
    verifyKindNameSwitchPort(
      rsKinds,
      'blood',
      readCached(root, 'lang/blood/core/src/ast.blood', cache),
      'lang/blood/core/src/ast.blood',
      /^(\d+)u32\s*=>\s*"([A-Za-z0-9_]+)",?$/,
      errors,
    )
  }
  if (lockRow.ports?.rattle?.status === 'implemented') {
    verifyKindNameSwitchPort(
      rsKinds,
      'rattle',
      readCached(root, 'lang/rt/core/src/ast.rt', cache),
      'lang/rt/core/src/ast.rt',
      /^(\d+)\s*=>\s*"([A-Za-z0-9_]+)",?$/,
      errors,
    )
  }
}

function verifyNodeKindDiscriminants(
  root: string,
  parsedByFile: Map<string, ParsedMatrix>,
  cache: Map<string, string | null>,
  errors: CanonParityIssue[],
): void {
  const astMatrix = parsedByFile.get('ast-stable.json')
  const lockRow = astMatrix?.rows.find(r => r.id === 'kind-discriminant-lock')
  if (!astMatrix || !lockRow?.ports) {
    return
  }
  const rsContent = readCached(
    root,
    'lang/rs/crates/ast/src/compact_ast.rs',
    cache,
  )
  if (!rsContent) {
    return
  }
  const rsKinds = parseEnumBlock(
    rsContent,
    /pub enum NodeKind\s*\{([\s\S]*?)\n\}/,
    /^([A-Za-z0-9_]+)\s*=\s*(\d+)\s*,?$/,
  )
  if (!rsKinds || rsKinds.size === 0) {
    errors.push({
      kind: 'drift',
      file: 'ast-stable.json',
      rowId: 'kind-discriminant-lock',
      port: 'rust',
      message: 'Failed to parse Rust NodeKind enum from compact_ast.rs',
    })
    return
  }

  verifyMatrixDiscriminantAssertions(astMatrix, rsKinds, errors)

  if (lockRow.ports.go?.status === 'implemented') {
    verifyPortDiscriminants(
      rsKinds,
      'go',
      readCached(root, 'lang/go/src/ast/compact_ast.go', cache),
      /type NodeKind uint16[\s\S]*?const\s*\(([\s\S]*?)\n\)/,
      /^NodeKind([A-Za-z0-9_]+)\s+NodeKind\s*=\s*(\d+)$/,
      errors,
    )
  }
  if (lockRow.ports.cpp?.status === 'implemented') {
    verifyPortDiscriminants(
      rsKinds,
      'cpp',
      readCached(root, 'lang/cpp/src/ast/compact_ast.hpp', cache),
      /enum class NodeKind\s*:\s*uint16_t\s*\{([\s\S]*?)\n\};/,
      /^([A-Za-z0-9_]+)\s*=\s*(\d+)\s*,?$/,
      errors,
    )
  }
  verifySwitchPortsDiscriminants(lockRow, rsKinds, root, cache, errors)
}

function isImplemented(row: MatrixRow | undefined, port: PortName): boolean {
  return row?.ports?.[port]?.status === 'implemented'
}

interface SymbolRule {
  file: string
  rowId: string
  port: PortName
  sourcePath: string
  pattern: string | RegExp
  bucketA?: boolean
  missingDetail: string
}

function checkSymbolRules(
  root: string,
  parsedByFile: Map<string, ParsedMatrix>,
  cache: Map<string, string | null>,
  options: CanonParityValidationOptions,
  rules: readonly SymbolRule[],
  errors: CanonParityIssue[],
  warnings: CanonParityIssue[],
): void {
  for (const rule of rules) {
    const matrix = parsedByFile.get(rule.file)
    const row = matrix?.rows.find(r => r.id === rule.rowId)
    if (!isImplemented(row, rule.port)) {
      continue
    }
    const content = readCached(root, rule.sourcePath, cache)
    if (content === null) {
      continue
    }
    const matched =
      typeof rule.pattern === 'string'
        ? content.includes(rule.pattern)
        : rule.pattern.test(content)
    if (!matched) {
      const target = rule.bucketA && !options.strictBucketA ? warnings : errors
      target.push({
        kind: 'drift',
        file: rule.file,
        rowId: rule.rowId,
        port: rule.port,
        message: rule.missingDetail,
      })
    }
  }
}

function buildSurfaceSymbolRules(): SymbolRule[] {
  const rules: SymbolRule[] = []
  for (const [rowId, exportName] of Object.entries(WASM_FLAT_EXPORTS)) {
    rules.push(
      {
        file: 'wasm.json',
        rowId,
        port: 'go',
        sourcePath: 'lang/go/src/wasm/main.go',
        pattern: `"${exportName}"`,
        missingDetail: `Go WASM marks "${rowId}" implemented, but "${exportName}" is missing from lang/go/src/wasm/main.go`,
      },
      {
        file: 'wasm.json',
        rowId,
        port: 'cpp',
        sourcePath: 'lang/cpp/wasm/loader.mjs',
        pattern: new RegExp(`\\b${exportName}\\s*[(,:]`),
        missingDetail: `C++ WASM marks "${rowId}" implemented, but "${exportName}" is missing from lang/cpp/wasm/loader.mjs`,
      },
    )
  }

  const asbsplRe =
    /ASBSPL|'A',\s*'S',\s*'B',\s*'S',\s*'P',\s*'L'|TokenCacheSplitsMagic|TOKEN_CACHE_SPLITS_MAGIC/
  rules.push(
    {
      file: 'wasm.json',
      rowId: 'aqs-bindings',
      port: 'go',
      sourcePath: 'lang/go/src/wasm/main.go',
      pattern: '"aqs_match"',
      bucketA: true,
      missingDetail:
        'Go WASM marks "aqs-bindings" implemented, pending Bucket A aqs_match export in lang/go/src/wasm/main.go',
    },
    {
      file: 'wasm.json',
      rowId: 'aqs-bindings',
      port: 'cpp',
      sourcePath: 'lang/cpp/src/wasm/wasm_bindings.cpp',
      pattern: '"th8h_aqs_match"',
      bucketA: true,
      missingDetail:
        'C++ WASM marks "aqs-bindings" implemented, pending Bucket A th8h_aqs_match export in lang/cpp/src/wasm/wasm_bindings.cpp',
    },
    {
      file: 'lsp.json',
      rowId: 'did-save',
      port: 'go',
      sourcePath: 'lang/go/src/lsp/server.go',
      pattern: '"textDocument/didSave"',
      missingDetail:
        'Go LSP marks "did-save" implemented, but "textDocument/didSave" is missing from lang/go/src/lsp/server.go',
    },
    {
      file: 'lsp.json',
      rowId: 'did-save',
      port: 'cpp',
      sourcePath: 'lang/cpp/src/lsp/lsp_server.cpp',
      pattern: '"textDocument/didSave"',
      missingDetail:
        'C++ LSP marks "did-save" implemented, but "textDocument/didSave" is missing from lang/cpp/src/lsp/lsp_server.cpp',
    },
    {
      file: 'lsp.json',
      rowId: 'initialize-pre-init-rejection',
      port: 'go',
      sourcePath: 'lang/go/src/lsp/server.go',
      pattern: '-32002',
      bucketA: true,
      missingDetail:
        'Go LSP marks "initialize-pre-init-rejection" implemented, pending Bucket A -32002 guard in lang/go/src/lsp/server.go',
    },
    {
      file: 'lsp.json',
      rowId: 'initialize-pre-init-rejection',
      port: 'cpp',
      sourcePath: 'lang/cpp/src/lsp/lsp_server.cpp',
      pattern: '-32002',
      bucketA: true,
      missingDetail:
        'C++ LSP marks "initialize-pre-init-rejection" implemented, pending Bucket A -32002 guard in lang/cpp/src/lsp/lsp_server.cpp',
    },
    {
      file: 'cache.json',
      rowId: 'asbspl-magic-header',
      port: 'go',
      sourcePath: 'lang/go/src/lexer/token_cache.go',
      pattern: asbsplRe,
      missingDetail:
        'Go cache marks "asbspl-magic-header" implemented, but ASBSPL is missing from lang/go/src/lexer/token_cache.go',
    },
    {
      file: 'cache.json',
      rowId: 'asbspl-magic-header',
      port: 'cpp',
      sourcePath: 'lang/cpp/src/ast/ast_cache.cpp',
      pattern: asbsplRe,
      missingDetail:
        'C++ cache marks "asbspl-magic-header" implemented, but ASBSPL is missing from lang/cpp/src/ast/ast_cache.cpp',
    },
    {
      file: 'ids.json',
      rowId: 'txt-uses-node-end-reliable',
      port: 'go',
      sourcePath: 'lang/go/src/ids/flavors.go',
      pattern: /TxtI[dD]ForNode/,
      bucketA: true,
      missingDetail:
        'Go ids marks "txt-uses-node-end-reliable" implemented, pending Bucket A TxtIDForNode in lang/go/src/ids/flavors.go',
    },
    {
      file: 'ids.json',
      rowId: 'txt-uses-node-end-reliable',
      port: 'cpp',
      sourcePath: 'lang/cpp/src/ids/flavors.hpp',
      pattern: 'txt_id_for_node',
      bucketA: true,
      missingDetail:
        'C++ ids marks "txt-uses-node-end-reliable" implemented, pending Bucket A txt_id_for_node in lang/cpp/src/ids/flavors.hpp',
    },
    {
      file: 'ids.json',
      rowId: 'diff-positioned',
      port: 'go',
      sourcePath: 'lang/go/src/ids/diff.go',
      pattern: 'DiffPositioned',
      bucketA: true,
      missingDetail:
        'Go ids marks "diff-positioned" implemented, pending Bucket A DiffPositioned in lang/go/src/ids/diff.go',
    },
    {
      file: 'ids.json',
      rowId: 'diff-positioned',
      port: 'cpp',
      sourcePath: 'lang/cpp/src/ids/diff.hpp',
      pattern: 'diff_positioned',
      bucketA: true,
      missingDetail:
        'C++ ids marks "diff-positioned" implemented, pending Bucket A diff_positioned in lang/cpp/src/ids/diff.hpp',
    },
    {
      file: 'ast-stable.json',
      rowId: 'binary-ast-flag-utf16',
      port: 'go',
      sourcePath: 'lang/go/src/ast/compact_transfer.go',
      pattern: /FLAG_UTF16|BinaryASTFlagUTF16/i,
      bucketA: true,
      missingDetail:
        'Go ast marks "binary-ast-flag-utf16" implemented, pending Bucket A FLAG_UTF16 in lang/go/src/ast/compact_transfer.go',
    },
    {
      file: 'ast-stable.json',
      rowId: 'binary-ast-flag-utf16',
      port: 'cpp',
      sourcePath: 'lang/cpp/src/ast/compact_transfer.cpp',
      pattern: 'FLAG_UTF16',
      bucketA: true,
      missingDetail:
        'C++ ast marks "binary-ast-flag-utf16" implemented, pending Bucket A FLAG_UTF16 in lang/cpp/src/ast/compact_transfer.cpp',
    },
    {
      file: 'ast-stable.json',
      rowId: 'binary-ast-flag-ident-syms',
      port: 'go',
      sourcePath: 'lang/go/src/ast/compact_transfer.go',
      pattern: /FLAG_IDENT_SYMS|BinaryASTFlagIdentSyms/i,
      bucketA: true,
      missingDetail:
        'Go ast marks "binary-ast-flag-ident-syms" implemented, pending Bucket A FLAG_IDENT_SYMS in lang/go/src/ast/compact_transfer.go',
    },
    {
      file: 'ast-stable.json',
      rowId: 'binary-ast-flag-ident-syms',
      port: 'cpp',
      sourcePath: 'lang/cpp/src/ast/compact_transfer.cpp',
      pattern: 'FLAG_IDENT_SYMS',
      bucketA: true,
      missingDetail:
        'C++ ast marks "binary-ast-flag-ident-syms" implemented, pending Bucket A FLAG_IDENT_SYMS in lang/cpp/src/ast/compact_transfer.cpp',
    },
    {
      file: 'ast-stable.json',
      rowId: 'binary-ast-flag-utf16',
      port: 'blood',
      sourcePath: 'lang/blood/core/src/binary_ast.blood',
      pattern: /bin_flag_utf16|BIN_FLAG_UTF16|want_utf16/,
      missingDetail:
        'Blood ast marks "binary-ast-flag-utf16" implemented, but UTF-16 binary flag support is missing from lang/blood/core/src/binary_ast.blood',
    },
    {
      file: 'ast-stable.json',
      rowId: 'binary-ast-flag-ident-syms',
      port: 'blood',
      sourcePath: 'lang/blood/core/src/binary_ast.blood',
      pattern: /SymInternTable|sym_ids|want_syms/,
      missingDetail:
        'Blood ast marks "binary-ast-flag-ident-syms" implemented, but symbol interning is missing from lang/blood/core/src/binary_ast.blood',
    },
    {
      file: 'ast-stable.json',
      rowId: 'binary-ast-flag-utf16',
      port: 'rattle',
      sourcePath: 'lang/rt/core/src/binary_ast.rt',
      pattern: 'BIN_FLAG_UTF16',
      missingDetail:
        'Rattle ast marks "binary-ast-flag-utf16" implemented, but BIN_FLAG_UTF16 is missing from lang/rt/core/src/binary_ast.rt',
    },
    {
      file: 'ast-stable.json',
      rowId: 'binary-ast-flag-ident-syms',
      port: 'rattle',
      sourcePath: 'lang/rt/core/src/binary_ast.rt',
      pattern: 'BIN_FLAG_IDENT_SYMS',
      missingDetail:
        'Rattle ast marks "binary-ast-flag-ident-syms" implemented, but BIN_FLAG_IDENT_SYMS is missing from lang/rt/core/src/binary_ast.rt',
    },
    {
      file: 'cli.json',
      rowId: 'flag-test262-server',
      port: 'blood',
      sourcePath: 'lang/blood/cli/src/main.blood',
      pattern: '--test262-server',
      missingDetail:
        'Blood cli marks "flag-test262-server" implemented, but --test262-server is missing from lang/blood/cli/src/main.blood',
    },
    {
      file: 'cli.json',
      rowId: 'flag-test262-server',
      port: 'rattle',
      sourcePath: 'lang/rt/cli/src/main.rt',
      pattern: '--test262-server',
      missingDetail:
        'Rattle cli marks "flag-test262-server" implemented, but --test262-server is missing from lang/rt/cli/src/main.rt',
    },
    {
      file: 'wasm.json',
      rowId: 'export-parse',
      port: 'blood',
      sourcePath: 'lang/blood/wasm/index.mjs',
      pattern: 'parseSync(',
      missingDetail:
        'Blood WASM marks "export-parse" implemented, but parseSync is missing from lang/blood/wasm/index.mjs',
    },
    {
      file: 'wasm.json',
      rowId: 'aqs-bindings',
      port: 'blood',
      sourcePath: 'lang/blood/wasm/index.mjs',
      pattern: 'querySync(',
      missingDetail:
        'Blood WASM marks "aqs-bindings" implemented, but querySync is missing from lang/blood/wasm/index.mjs',
    },
  )

  return rules
}

function verifySurfaceSymbols(
  root: string,
  parsedByFile: Map<string, ParsedMatrix>,
  cache: Map<string, string | null>,
  options: CanonParityValidationOptions,
  errors: CanonParityIssue[],
  warnings: CanonParityIssue[],
): void {
  checkSymbolRules(
    root,
    parsedByFile,
    cache,
    options,
    buildSurfaceSymbolRules(),
    errors,
    warnings,
  )
}

/**
 * Validate all Canon language-parity matrices against schema, cross-reference,
 * port capability, anti-pattern, and live source-backed symbol invariants.
 */
export function validateCanonMatrices(
  root: string,
  options: CanonParityValidationOptions = {},
): CanonParityValidationReport {
  const errors: CanonParityIssue[] = []
  const warnings: CanonParityIssue[] = []
  const { matrixRoot, files, singleFile } = discoverCanonMatrixLayout(
    root,
    errors,
    options.matrixDir,
    true,
  )
  const parsedByFile = new Map<string, ParsedMatrix>()
  let rowsChecked = 0

  for (const file of files) {
    const parsed = parseRawMatrixFile(matrixRoot, file, errors)
    if (parsed) {
      parsedByFile.set(file, parsed)
      rowsChecked += parsed.rows.length
    }
  }

  const requiredPorts = inferRequiredPorts(parsedByFile, options.requiredPorts)
  for (const matrix of parsedByFile.values()) {
    validateParsedRows(matrix, requiredPorts, errors)
  }

  let hasCapabilities = false
  if (!singleFile) {
    validateReferencesAndCoverage(files, parsedByFile, errors)
    hasCapabilities = validatePortCapabilities(
      parsedByFile,
      requiredPorts,
      errors,
    )
  } else {
    for (const [file, matrix] of parsedByFile) {
      for (const row of matrix.rows) {
        if (!Array.isArray(row.assertions)) {
          continue
        }
        const rowId = isNonEmptyString(row.id) ? row.id : undefined
        for (const assertion of row.assertions) {
          if (isPlainObject(assertion) && assertion.kind === 'reference') {
            validateSingleReference(
              file,
              rowId,
              assertion,
              parsedByFile,
              errors,
            )
          }
        }
      }
    }
  }

  const fileCache = new Map<string, string | null>()
  verifyNodeKindDiscriminants(root, parsedByFile, fileCache, errors)
  verifySurfaceSymbols(root, parsedByFile, fileCache, options, errors, warnings)

  const rejectedViolations = errors.filter(
    issue => issue.kind === 'rejected-reintroduced',
  )
  return {
    filesChecked: files.length,
    rowsChecked,
    ports: requiredPorts,
    hasCapabilities,
    errors,
    rejectedViolations,
    warnings,
  }
}

/**
 * Validate declarative `port_capabilities`, required port keys, and port
 * status/capability integrity across `.pulk/canon/*.json` (or
 * `.pulk/canon.json`) for the `canon:ports` sub-check.
 */
export function validateCanonPorts(
  root: string,
  options: CanonParityValidationOptions = {},
): CanonPortsValidationReport {
  const errors: CanonParityIssue[] = []
  const discovered = discoverCanonMatrixLayout(
    root,
    errors,
    options.matrixDir,
    false,
  )
  if (!discovered.present) {
    return {
      ok: errors.length === 0,
      filesChecked: 0,
      rowsChecked: 0,
      ports: [],
      hasCapabilities: false,
      errors,
    }
  }
  const parsedByFile = new Map<string, ParsedMatrix>()
  let rowsChecked = 0
  for (const file of discovered.files) {
    const parsed = parseRawMatrixFile(discovered.matrixRoot, file, errors)
    if (parsed) {
      parsedByFile.set(file, parsed)
      rowsChecked += parsed.rows.length
    }
  }
  const requiredPorts = inferRequiredPorts(parsedByFile, options.requiredPorts)
  for (const matrix of parsedByFile.values()) {
    const { file, rows } = matrix
    for (let i = 0, { length } = rows; i < length; i += 1) {
      const row = rows[i]!
      const rowId = isNonEmptyString(row.id) ? row.id : `<row#${i}>`
      validateRowRequiredField(file, rowId, row, errors)
      validateRowPorts(file, rowId, row, requiredPorts, errors)
    }
  }
  const hasCapabilities = !discovered.singleFile
    ? validatePortCapabilities(parsedByFile, requiredPorts, errors)
    : false

  return {
    ok: errors.length === 0,
    filesChecked: discovered.files.length,
    rowsChecked,
    ports: requiredPorts,
    hasCapabilities,
    errors,
  }
}

/**
 * Run Canon parity matrix validation, print diagnostics, and return exit code:
 * 0 on pass, 1 on schema/coverage/reference/drift violation, 2 on
 * rejected-anti-pattern violation.
 */
export function runCanonParityCheck(
  root: string,
  options: CanonParityValidationOptions = {},
): number {
  const report = validateCanonMatrices(root, options)
  for (const warning of report.warnings) {
    console.warn(`[warn:${warning.kind}] ${warning.file}: ${warning.message}`)
  }
  for (const error of report.errors) {
    console.error(`[${error.kind}] ${error.file}: ${error.message}`)
  }
  if (report.rejectedViolations.length > 0) {
    return 2
  }
  if (report.errors.length > 0) {
    return 1
  }
  console.log(
    `canon parity check passed: ${report.filesChecked} matrix files, ${report.rowsChecked} rows verified (${report.warnings.length} pending Bucket A warnings).`,
  )
  return 0
}
