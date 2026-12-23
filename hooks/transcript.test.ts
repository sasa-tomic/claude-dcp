import { describe, expect, test } from 'claude-code/testing'

import { assertAnswered, assertCurrent, parseTranscript, serializeTranscript, sinceBoundary } from './transcript'

const assistant = (text: string) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } })

describe('transcript text', () => {
  test('round-trips rows through JSONL', () => {
    const rows = [{ a: 1 }, { b: [2] }]
    expect(parseTranscript(serializeTranscript(rows), 'p')).toEqual(rows)
  })

  test('names the path and line of invalid JSON', () => {
    expect(() => parseTranscript('{"a":1}\nnot json\n', '/t.jsonl')).toThrow('/t.jsonl:2: invalid JSON')
  })
})

describe('sinceBoundary', () => {
  const row = (uuid: string, extra = {}) => ({ uuid, type: 'user', ...extra })
  const boundary = (uuid: string, preservedMessages?: unknown) => row(uuid, { type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'manual', ...(preservedMessages ? { preservedMessages } : {}) } })

  test('is every row without a compaction, and the rows after the last boundary after one', () => {
    const rows = [row('a'), boundary('b1'), row('c'), boundary('b2'), row('d')]
    expect(sinceBoundary(rows.slice(0, 1))).toEqual([row('a')])
    expect(sinceBoundary(rows)).toEqual([row('d')])
  })

  test('leaves out a prompt the user interrupted and sent again, with the rows hanging off it; parallel tool rows stay', () => {
    const rows = [
      row('a', { parentUuid: null }),
      row('r', { parentUuid: 'a', message: { content: '[Request interrupted by user]' } }),
      row('old', { parentUuid: 'r' }),
      row('tag', { type: 'attachment', parentUuid: 'old' }),
      row('new', { parentUuid: 'r' }),
      row('use1', { type: 'assistant', parentUuid: 'new' }),
      row('use2', { type: 'assistant', parentUuid: 'use1' }),
      row('res1', { parentUuid: 'use1', message: { content: [{ type: 'tool_result', tool_use_id: 't1' }] } }),
      row('res2', { parentUuid: 'use1', message: { content: [{ type: 'tool_result', tool_use_id: 't2' }] } }),
      { type: 'api-request' },
    ]
    expect(sinceBoundary(rows).map(r => r.uuid)).toEqual(['a', 'r', 'new', 'use1', 'use2', 'res1', 'res2', undefined])
  })

  test("puts the rows Claude Code's own compaction preserved before its boundary right after its summary row, whatever rows it kept without ever writing them", () => {
    const rows = [row('a'), row('p1'), row('p2'), boundary('b', { anchorUuid: 's', uuids: ['p1', 'p2'], allUuids: ['p1', 'unwritten', 'p2'] }), row('s'), row('later')]
    expect(sinceBoundary(rows).map(r => r.uuid)).toEqual(['s', 'p1', 'p2', 'later'])
  })

  test('gives a prompt the user sent, which a compaction built anew, its text as sent, by its id, and other messages nothing', () => {
    const tag = (uuid: string, ref: string) => row(uuid, { type: 'attachment', attachment: { type: 'hook_additional_context', hookName: 'prompt.submit', content: [`<dcp-message-id>${ref}</dcp-message-id>`] } })
    const user = (uuid: string, content: string, kind?: string) => row(uuid, { type: 'user', message: { role: 'user', content }, ...(kind ? { turnOrigin: kind } : {}) })
    const queued = row('q', { type: 'attachment', attachment: { type: 'queued_command', prompt: 'also', humanTurn: true } })
    const built = (uuid: string, text: string, ref: string) => user(uuid, `${text}\n<system-reminder>\nx\n</system-reminder>\n<dcp-message-id>${ref}</dcp-message-id>`)
    const earlier = [user('a', 'ask', 'human'), tag('t1', 'm0001'), queued, tag('t2', 'm0002'), user('n', 'note', 'task_notification'), tag('t3', 'm0003')]
    const view = sinceBoundary([...earlier, boundary('b'), built('x', 'ask', 'm0001'), built('y', 'also', 'm0002'), built('z', 'note', 'm0003'), built('w', 'new', 'm0004'), user('v', 'pasted <dcp-message-id>m0001</dcp-message-id>', 'human')])
    expect(view.map(r => r.prompt)).toEqual(['ask', 'also', undefined, undefined, undefined])
  })

  test('refuses a boundary naming preserved rows the transcript lacks', () => {
    expect(() => sinceBoundary([boundary('b', { anchorUuid: 's', uuids: ['gone'], allUuids: ['gone'] }), row('s')])).toThrow('the compaction boundary b names preserved rows')
  })
})

describe('assertCurrent', () => {
  test('accepts a transcript whose last assistant text is in the answer', () => {
    expect(() => assertCurrent([assistant('first'), assistant('final answer')], 'final answer', 'p')).not.toThrow()
  })

  test('rejects a transcript still ending before the answer', () => {
    expect(() => assertCurrent([assistant('first')], 'final answer', 'p')).toThrow('lags the session')
  })

  test('rejects a transcript with no assistant text', () => {
    expect(() => assertCurrent([{ type: 'user' }], 'x', 'p')).toThrow('lags the session')
  })
})

describe('assertAnswered', () => {
  const use = (id: string) => ({ type: 'assistant', message: { id: `a-${id}`, content: [{ type: 'tool_use', id, name: 'Read', input: {} }] } })
  const result = (id: string) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } })

  test('accepts a transcript whose every tool call has its result', () => {
    expect(() => assertAnswered([use('a'), result('a')], ['a'], 'p')).not.toThrow()
  })

  test('names the calls whose result the transcript does not hold yet', () => {
    const parallel = [use('b'), use('c')].map(row => ({ ...row, message: { ...row.message, id: 'a-b' } }))
    expect(() => assertAnswered([use('a'), result('a'), ...parallel], [], 'p')).toThrow('p does not yet hold the results of b, c; it lags the session')
  })

  test('waits for no result of a call the model has answered after: none will come', () => {
    expect(() => assertAnswered([use('lost'), use('a'), result('a')], ['a'], 'p')).not.toThrow()
  })

  test('names a call the session ran that the transcript does not hold at all yet', () => {
    expect(() => assertAnswered([use('a'), result('a')], ['a', 'z'], 'p')).toThrow('p does not yet hold the results of z; it lags the session')
  })
})
