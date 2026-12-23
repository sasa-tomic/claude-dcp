import { describe, expect, test } from 'claude-code/testing'

import { indexRows } from './model'
import { KEPT_USER_LIMIT } from './compress'
import { answeredRequests, approxTokens, blockReport, callLabel, formatTokens, historyReport, resolveLimit, rowChars, tokensOf, tokensPerChar, userReport } from './nudges'
import { Transcript } from './rows.fixture'
import type { Row } from './rows'

describe('resolveLimit', () => {
  test('reads token counts and percentages of the model window', () => {
    expect(resolveLimit('100000', 200000)).toBe(100000)
    expect(resolveLimit('40%', 200000)).toBe(80000)
    expect(resolveLimit(' 150% ', 1000)).toBe(1000)
  })

  test('rejects anything else loudly', () => {
    expect(() => resolveLimit('lots', 200000)).toThrow('Invalid context limit "lots"')
    expect(() => resolveLimit('-5', 200000)).toThrow('Invalid context limit')
  })
})

describe('token estimates', () => {
  test('turns characters into tokens at the rate measured for the conversation, and formats thousands with one decimal', () => {
    expect(tokensOf(400, 0.25)).toBe(100)
    expect(tokensOf(400, 0.33)).toBe(132)
    expect(approxTokens(950)).toBe('~950')
    expect(approxTokens(12345)).toBe('~12.3k')
  })
})

describe('rowChars', () => {
  test('counts message content and what the model sees of an attachment, and nothing of rows the model never sees', () => {
    const rendered = [{ content: 'Contents of /a/CLAUDE.md' }]
    expect(rowChars([{ type: 'user', message: { content: 'hi' } }])).toBe(4)
    expect(rowChars([{ type: 'attachment', attachment: { type: 'nested_memory' }, rendered }])).toBe(JSON.stringify(rendered).length)
    expect(rowChars([{ type: 'attachment', attachment: { type: 'thinking_drop' } }, { type: 'last-prompt' }])).toBe(0)
  })
})

describe('tokensPerChar', () => {
  // `input` is the whole input side; `read` the part of it read from the cache, the rest written to it
  const answer = (id: string, input: number, output: number, text = 'a', model = 'm', read = input - 2) => ({ type: 'assistant', message: { id, model, content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: output, cache_read_input_tokens: read, cache_creation_input_tokens: input - 1 - read } } })
  const result = (chars: number) => ({ type: 'user', message: { role: 'user', content: 'y'.repeat(chars) } })
  const rate = (rows: Row[], from: number, to: number, grew: number) => grew / rowChars(rows.slice(from, to))

  test('takes the median over consecutive requests of what the input grew by per character of the rows added, answer included', () => {
    const rows = [answer('a', 1000, 50), result(998), answer('b', 1450, 30), result(398), answer('c', 1650, 10), result(98), answer('d', 3000, 5)]
    expect(tokensPerChar(rows)).toBe(rate(rows, 2, 4, 200))
    expect(tokensPerChar(rows.slice(0, 5))).toBe((rate(rows, 0, 2, 450) + rate(rows, 2, 4, 200)) / 2)
  })

  test('counts the rows of one request once, whatever the number of rows the answer spans', () => {
    const rows = [answer('a', 1000, 50), answer('a', 1000, 50, 'b'), result(998), answer('b', 1500, 30)]
    expect(tokensPerChar(rows)).toBe(rate(rows, 0, 3, 500))
  })

  test('leaves out a pair whose second request does not reuse the whole cached prefix (a fork or restart), a pair across a compressed block, and placeholder answers', () => {
    const restart = [answer('a', 1000, 50), result(998), answer('b', 1450, 30, 'a', 'm', 200), result(398), answer('c', 1750, 10)]
    expect(tokensPerChar(restart)).toBe(rate(restart, 2, 4, 300))
    const t = new Transcript()
    t.block(1, 'summary')
    const block = [answer('a', 1000, 50), result(998), answer('b', 1450, 30), ...t.rows, answer('c', 1700, 10)]
    expect(tokensPerChar(block)).toBe(rate(block, 0, 2, 450))
    const placeholder = [answer('a', 1000, 50), result(998), answer('s', 0, 0, 'No response requested.', '<synthetic>'), answer('b', 1450, 30)]
    expect(tokensPerChar(placeholder)).toBe(rate(placeholder, 0, 3, 450))
  })

  test('sizes an answer without its thinking, whose signature does not follow the tokens it took', () => {
    const plain = answer('a', 1000, 50)
    const thought = { ...plain, message: { ...plain.message, content: [{ type: 'thinking', thinking: '', signature: 'S'.repeat(5000) }, { type: 'redacted_thinking', data: 'R'.repeat(900) }, ...plain.message.content] } }
    expect(rowChars([thought])).toBe(rowChars([plain]))
  })

  test('lists the answered requests once each, in file order, without placeholders and rows that carry no usage', () => {
    const rows = [{ type: 'user', message: { content: 'hi' } }, answer('a', 1000, 50), answer('a', 1000, 60, 'b'), answer('s', 0, 0, 'x', '<synthetic>'), { type: 'assistant', message: { id: 'bare', content: [] } }, answer('b', 1100, 5)]
    expect(answeredRequests(rows).map(r => [r.first, r.usage.output_tokens])).toEqual([[1, 60], [5, 5]])
  })

  test('leaves out the answers a compaction copied, whose usage Claude Code sets to zero: they would pull the median to 0', () => {
    const zeroed = (id: string) => ({ type: 'assistant', message: { id, model: 'm', content: [{ type: 'text', text: 'a' }], usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } })
    const rows = [zeroed('x'), result(98), zeroed('y'), result(98), zeroed('z'), result(98), answer('a', 1000, 50), result(998), answer('b', 1450, 30)]
    expect(tokensPerChar(rows)).toBe(rate(rows, 6, 8, 450))
  })

  test('is undefined when there is nothing to measure', () => {
    expect(tokensPerChar([])).toBeUndefined()
    expect(tokensPerChar([answer('a', 1000, 50)])).toBeUndefined()
  })
})

describe('conversation size', () => {
  test('formats exact token counts without a tilde', () => {
    expect(formatTokens(950)).toBe('950')
    expect(formatTokens(62300)).toBe('62.3k')
  })

  test('weighs only the message content of user and assistant rows', () => {
    const t = new Transcript()
    t.prompt('x'.repeat(400))
    t.call('Read', {}, { output: 'y'.repeat(800) })
    t.rows.push({ type: 'queue-operation', content: 'z'.repeat(8000) })
    expect(rowChars(t.rows)).toBeGreaterThan(1300)
    expect(rowChars(t.rows)).toBeLessThan(1400)
  })
})

describe('reports', () => {
  test('user report is empty up to the limit and, past it, asks to drop the marginal user messages', () => {
    expect(userReport(KEPT_USER_LIMIT)).toBe('')
    expect(userReport(KEPT_USER_LIMIT + 5)).toBe(
      `User messages kept verbatim: ${KEPT_USER_LIMIT + 5}, over the limit of ${KEPT_USER_LIMIT}. In each range you compress, list in drop the IDs of user messages that add only marginal value to the task at hand; the rest stay verbatim.`,
    )
  })

  test('block report with no blocks is one line', () => {
    expect(blockReport(new Map(), 0.25)).toBe('Compressed blocks: 0 (none)')
  })

  test('block report lists the largest blocks, their total and how merging works', () => {
    const blocks = new Map(Array.from({ length: 10 }, (_, i) => [i + 1, { row: i, text: 'x'.repeat((i + 1) * 4000) }] as const))
    const text = blockReport(blocks, 0.25)
    expect(text).toContain('Compressed blocks: 10 (b1, b2, b3, b4, b5, b6, b7, b8, b9, b10)')
    expect(text).toContain('  - b10: ~10.0k\n  - b9: ~9.0k')
    expect(text).toContain('  - ... +2 smaller')
    expect(text).toContain('~55.0k in total')
    expect(text).toContain('A range over blocks (e.g. b1..b8) merges them')
    expect(text).toContain('(e.g. b1..b8)')
    expect(text).toContain('merges them: their user messages stay verbatim')
  })

  test('history report lists each user turn as a ready range with its size, prompt and tools, then the largest messages', () => {
    const t = new Transcript()
    t.prompt('read the config', 'm0001')
    t.call('Read', { file_path: '/etc/app.conf' }, { ref: 'm0002', output: 'x'.repeat(8000) })
    t.call('Bash', { command: 'ls', description: 'List files' }, { ref: 'm0003', output: 'y'.repeat(400) })
    t.call('Read', { file_path: '/b' }, { ref: 'm0004' })
    t.block(1, 'summary text')
    t.prompt('now fix it', 'm0005')
    const text = historyReport(t.rows, indexRows(t.rows), 0.25)
    expect(text).toMatch(/^- m0001\.\.m0004 ~2\.\dk "read the config"; Read×2, Bash$/m)
    expect(text).toMatch(/^- m0005 ~\d+ "now fix it"$/m)
    expect(text).toMatch(/^- m0002 ~2\.\dk Read: \/etc\/app\.conf$/m)
    expect(text).toMatch(/^- m0003 ~\d+ Bash: List files$/m)
    expect(text).not.toContain('b1')
  })

  test('history report breaks a turn at a compressed block, so no listed range spans one', () => {
    const t = new Transcript()
    t.prompt('go', 'm0001')
    t.block(1, 'summary text')
    t.call('Read', { file_path: '/a' }, { ref: 'm0002' })
    expect(historyReport(t.rows, indexRows(t.rows), 0.25)).toMatch(/^- m0002 ~\d+ \(continued\); Read$/m)
  })

  test('history report counts a row shared by parallel calls of one message once', () => {
    const t = new Transcript()
    t.prompt('go', 'm0001')
    t.call('Read', { file_path: '/a' }, { ref: 'm0002', output: 'x'.repeat(4000), msg: 'A' })
    t.call('Read', { file_path: '/b' }, { ref: 'm0003', output: 'y'.repeat(4000), msg: 'A' })
    const text = historyReport(t.rows, indexRows(t.rows), 0.25)
    const size = (ref: string) => Number(new RegExp(`^- ${ref} ~(\\d+\\.\\d)k`, 'm').exec(text)![1])
    expect(Math.abs(size('m0002') - size('m0003'))).toBeLessThan(0.1)
  })

  test('history report folds turns past the listed count into one line', () => {
    const t = new Transcript()
    for (let i = 1; i <= 17; i++) t.prompt(`p${i}`, `m${String(i).padStart(4, '0')}`)
    expect(historyReport(t.rows, indexRows(t.rows), 0.25)).toMatch(/^- \.\.\. 2 smaller turns, ~\d+ together$/m)
  })

  test('callLabel prefers the description, then the file, pattern or command, flattened and cut', () => {
    const call = (input: Record<string, any>) => ({ id: 'c', name: 'Bash', input, useRow: 0, isError: false, resultText: '', isLaunch: false, turn: 1 })
    expect(callLabel(call({ description: 'Run tests', command: 'make' }))).toBe('Bash: Run tests')
    expect(callLabel(call({ command: 'a\n  b' }))).toBe('Bash: a b')
    expect(callLabel(call({ command: 'x'.repeat(60) }))).toBe(`Bash: ${'x'.repeat(47)}…`)
    expect(callLabel(call({}))).toBe('Bash')
  })

  test('sizes follow the measured rate', () => {
    const blocks = new Map([[1, { row: 0, text: 'x'.repeat(4000) }]])
    expect(blockReport(blocks, 0.5)).toContain('  - b1: ~2.0k')
    const t = new Transcript()
    t.prompt('small', 'm0001')
    t.call('Read', {}, { ref: 'm0002', output: 'x'.repeat(8000) })
    expect(historyReport(t.rows, indexRows(t.rows), 0.5)).toMatch(/^- m0002 ~4\.\dk Read$/m)
  })

  test('history report is empty when nothing is uncompressed', () => {
    const t = new Transcript()
    t.block(1, 'only a summary')
    expect(historyReport(t.rows, indexRows(t.rows), 0.25)).toBe('')
  })
})
