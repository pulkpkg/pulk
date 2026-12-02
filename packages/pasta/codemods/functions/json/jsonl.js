// MIT licensed. See LICENSE.pulk and provenance.json in the generated library.

/**
 * @file Newline-delimited JSON (JSONL) parsing and serialization with LF/CRLF
 *   support, blank-line skipping, and line-numbered error diagnostics.
 */

function parseJsonl(text, source = '<jsonl>') {
  const lines = text.split(/\r?\n/u)
  const items = []
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim()
    if (line.length === 0) {
      continue
    }
    try {
      items.push(JSON.parse(line))
    } catch (cause) {
      throw new Error(`Invalid JSONL at ${source}:${i + 1}: ${cause.message}`, {
        cause,
      })
    }
  }
  return items
}

function stringifyJsonl(items) {
  if (items.length === 0) {
    return ''
  }
  return `${items.map(item => JSON.stringify(item)).join('\n')}\n`
}
