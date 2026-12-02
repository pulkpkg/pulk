// Pulk utility: newline-delimited JSON (JSONL) parsing and serialization.
export function parseJsonl<T = unknown>(text: string, source = '<jsonl>'): T[] {
  const lines = text.split(/\r?\n/u)
  const items: T[] = []
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim()
    if (line.length === 0) {
      continue
    }
    try {
      items.push(JSON.parse(line) as T)
    } catch (cause) {
      throw new Error(
        `Invalid JSONL at ${source}:${i + 1}: ${(cause as Error).message}`,
        { cause },
      )
    }
  }
  return items
}

export function stringifyJsonl<T>(items: readonly T[]): string {
  if (items.length === 0) {
    return ''
  }
  return `${items.map(item => JSON.stringify(item)).join('\n')}\n`
}
