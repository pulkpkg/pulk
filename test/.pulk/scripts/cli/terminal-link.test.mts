import assert from 'node:assert/strict'
import test from 'node:test'

import {
  COPY_ACTION,
  NEXT_MODEL_ACTION,
  RUN_PREFIX,
  PULK_ACTIONS,
  PULK_URL_SCHEME,
  copyUrl,
  isPulkAction,
  nextModelUrl,
  osc8Link,
  parseBypassProtocol,
  parsePulkUrl,
  renderBypassMarkdownMessage,
  renderBypassTerminalMessage,
  supportsHyperlinks,
  toCopyLink,
  toMarkdownCopyLink,
} from '../../../../.pulk/scripts/cli/terminal-link.mts'

test('constants and isPulkAction enforce the closed action set', () => {
  assert.equal(PULK_URL_SCHEME, 'x-pulk-security--pulk')
  assert.equal(COPY_ACTION, 'copy')
  assert.equal(NEXT_MODEL_ACTION, 'next-model')
  assert.deepEqual(PULK_ACTIONS, ['copy', 'next-model'])
  assert.equal(RUN_PREFIX, '! ')

  assert.equal(isPulkAction('copy'), true)
  assert.equal(isPulkAction('next-model'), true)
  assert.equal(isPulkAction('COPY'), false)
  assert.equal(isPulkAction('submit'), false)
  assert.equal(isPulkAction(''), false)
})

test('supportsHyperlinks honors FORCE_HYPERLINK, NO_HYPERLINK, WT_SESSION, and TERM_PROGRAM', () => {
  assert.equal(supportsHyperlinks({ FORCE_HYPERLINK: '1' }), true)
  assert.equal(supportsHyperlinks({ FORCE_HYPERLINK: 'true' }), true)
  assert.equal(supportsHyperlinks({ FORCE_HYPERLINK: '0' }), false)
  assert.equal(supportsHyperlinks({ FORCE_HYPERLINK: 'FALSE' }), false)
  assert.equal(
    supportsHyperlinks({ FORCE_HYPERLINK: '1', NO_HYPERLINK: '1' }),
    true,
  )
  assert.equal(
    supportsHyperlinks({ FORCE_HYPERLINK: '', WT_SESSION: 'session-1' }),
    true,
  )
  assert.equal(
    supportsHyperlinks({ NO_HYPERLINK: '1', WT_SESSION: 'session-1' }),
    false,
  )
  assert.equal(supportsHyperlinks({ WT_SESSION: 'abc' }), true)
  assert.equal(supportsHyperlinks({ TERM_PROGRAM: 'iTerm.app' }), true)
  assert.equal(supportsHyperlinks({ TERM_PROGRAM: 'ghostty' }), true)
  assert.equal(supportsHyperlinks({ TERM_PROGRAM: 'Apple_Terminal' }), false)
  assert.equal(supportsHyperlinks({}), false)
  assert.equal(typeof supportsHyperlinks(), 'boolean')
})

test('osc8Link and toCopyLink emit OSC 8 sequences when supported and plain text otherwise', () => {
  const url = 'https://example.com'
  assert.equal(
    osc8Link('click', url, { FORCE_HYPERLINK: '1' }),
    '\u001B]8;;https://example.com\u0007click\u001B]8;;\u0007',
  )
  assert.equal(osc8Link('click', url, { FORCE_HYPERLINK: '0' }), 'click')
  assert.equal(typeof osc8Link('click', url), 'string')

  assert.equal(
    toCopyLink('ALLOW PUSH', { FORCE_HYPERLINK: '1' }),
    `\u001B]8;;${PULK_URL_SCHEME}://copy?text=ALLOW%20PUSH\u0007ALLOW PUSH\u001B]8;;\u0007`,
  )
  assert.equal(toCopyLink('ALLOW PUSH', { FORCE_HYPERLINK: '0' }), 'ALLOW PUSH')
  assert.equal(typeof toCopyLink('ALLOW PUSH'), 'string')
})

test('copyUrl, nextModelUrl, parsePulkUrl, and toMarkdownCopyLink round-trip cleanly', () => {
  const cUrl = copyUrl('hello [world] & 100%')
  assert.equal(
    cUrl,
    `${PULK_URL_SCHEME}://copy?text=hello%20%5Bworld%5D%20%26%20100%25`,
  )
  const parsedCopy = parsePulkUrl(cUrl)
  assert.equal(parsedCopy?.action, 'copy')
  assert.equal(parsedCopy?.params.get('text'), 'hello [world] & 100%')

  const mUrl = nextModelUrl('open ai/test')
  assert.equal(
    mUrl,
    `${PULK_URL_SCHEME}://next-model?provider=open%20ai%2Ftest`,
  )
  const parsedModel = parsePulkUrl(mUrl)
  assert.equal(parsedModel?.action, 'next-model')
  assert.equal(parsedModel?.params.get('provider'), 'open ai/test')

  assert.equal(parsePulkUrl('not a valid url'), undefined)
  assert.equal(parsePulkUrl('https://copy?text=hi'), undefined)
  assert.equal(parsePulkUrl(`${PULK_URL_SCHEME}://submit?text=hi`), undefined)
  assert.equal(parsePulkUrl(`${PULK_URL_SCHEME}://COPY?text=hi`), undefined)

  assert.equal(
    toMarkdownCopyLink('a\\b[c]'),
    `[a\\\\b\\[c\\]](${PULK_URL_SCHEME}://copy?text=a%5Cb%5Bc%5D)`,
  )
})

test('parseBypassProtocol validates block decisions and optional bypass presentation', () => {
  assert.equal(parseBypassProtocol('{bad json'), undefined)
  assert.equal(parseBypassProtocol('null'), undefined)
  assert.equal(parseBypassProtocol('"string"'), undefined)
  assert.equal(
    parseBypassProtocol('{"decision":"allow","reason":"ok"}'),
    undefined,
  )
  assert.equal(
    parseBypassProtocol('{"decision":"block","reason":123}'),
    undefined,
  )

  assert.deepEqual(
    parseBypassProtocol('{"decision":"block","reason":"blocked"}'),
    { reason: 'blocked' },
  )
  assert.deepEqual(
    parseBypassProtocol(
      JSON.stringify({
        decision: 'block',
        presentation: { kind: 'other', phrases: ['ALLOW'] },
        reason: 'wrong kind',
      }),
    ),
    { reason: 'wrong kind' },
  )
  assert.deepEqual(
    parseBypassProtocol(
      JSON.stringify({
        decision: 'block',
        presentation: { kind: 'bypass', phrases: ['ALLOW', ''] },
        reason: 'empty phrase',
      }),
    ),
    { reason: 'empty phrase' },
  )
  assert.deepEqual(
    parseBypassProtocol(
      JSON.stringify({
        decision: 'block',
        presentation: { kind: 'bypass', phrases: ['ALLOW PUSH'] },
        reason: 'needs phrase',
      }),
    ),
    {
      presentation: { kind: 'bypass', phrases: ['ALLOW PUSH'] },
      reason: 'needs phrase',
    },
  )
})

test('renderBypassTerminalMessage and renderBypassMarkdownMessage format backtick-quoted phrases', () => {
  const message = 'Type `ALLOW $1` or `SECOND` to proceed.'
  const presentation = { phrases: ['ALLOW $1', 'SECOND'] }

  assert.equal(renderBypassTerminalMessage(message, undefined), message)
  assert.equal(
    renderBypassTerminalMessage(message, presentation, {
      FORCE_HYPERLINK: '0',
    }),
    message,
  )
  assert.equal(
    renderBypassTerminalMessage(message, presentation, {
      FORCE_HYPERLINK: '1',
    }),
    `Type ${toCopyLink('ALLOW $1', { FORCE_HYPERLINK: '1' })} or ${toCopyLink('SECOND', { FORCE_HYPERLINK: '1' })} to proceed.`,
  )
  assert.equal(
    typeof renderBypassTerminalMessage(message, presentation),
    'string',
  )

  assert.equal(renderBypassMarkdownMessage(message, undefined), message)
  assert.equal(
    renderBypassMarkdownMessage(message, presentation),
    `Type ${toMarkdownCopyLink('ALLOW $1')} or ${toMarkdownCopyLink('SECOND')} to proceed.`,
  )
})
