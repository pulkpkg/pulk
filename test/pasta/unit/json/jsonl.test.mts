import { describe, expect, it } from 'vitest'

import {
  parseJsonl,
  stringifyJsonl,
} from '../../../../packages/pasta/src/json/jsonl.mts'

describe('json/jsonl', () => {
  it('parses empty, whitespace-only, LF, and CRLF JSONL inputs', () => {
    expect(parseJsonl('')).toEqual([])
    expect(parseJsonl('  \r\n\n  {"a":1}\r\n{"b":2}\n')).toEqual([
      { a: 1 },
      { b: 2 },
    ])
  })

  it('throws line-numbered errors with cause on invalid JSONL', () => {
    let caught: unknown
    try {
      parseJsonl('{"ok":true}\n{bad json', 'items.jsonl')
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    expect((caught as Error).message).toMatch(
      /^Invalid JSONL at items\.jsonl:2:/u,
    )
    expect((caught as Error).cause).toBeInstanceOf(SyntaxError)

    expect(() => parseJsonl('{bad')).toThrow(/^Invalid JSONL at <jsonl>:1:/u)
  })

  it('stringifies empty and non-empty item arrays', () => {
    expect(stringifyJsonl([])).toBe('')
    expect(stringifyJsonl([{ a: 1 }, { b: 2 }])).toBe('{"a":1}\n{"b":2}\n')
  })
})
