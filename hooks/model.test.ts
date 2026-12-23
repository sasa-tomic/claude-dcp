import { describe, expect, test } from 'claude-code/testing'

import { indexRows } from './model'
import { Transcript } from './rows.fixture'

describe('indexRows', () => {
  test('locates prompt, tool and block units by their tags', () => {
    const t = new Transcript()
    t.prompt('first', 'm0001') // 0 prompt, 1 tag
    t.block(1, 'old summary') // 2
    t.text('thinking aloud', 'a1') // 3
    t.call('Read', { file_path: '/a' }, { ref: 'm0002', msg: 'a2' }) // 4 use, 5 result, 6 tag
    const idx = indexRows(t.rows)
    expect(idx.units.get('m0001')).toEqual({ start: 0, end: 1 })
    expect(idx.units.get('b1')).toEqual({ start: 2, end: 2 })
    expect(idx.units.get('m0002')).toMatchObject({ start: 4, end: 6, call: { name: 'Read' } })
    expect(idx.blocks.get(1)).toMatchObject({ row: 2 })
    expect(idx.blocks.get(1)!.text).toContain('old summary')
    expect(idx.maxMessageRef).toBe(2)
    expect(idx.maxBlockId).toBe(1)
  })

  test('numbers on above the ids of the user messages blocks keep, which no row tags any more', () => {
    const t = new Transcript()
    t.block(1, 'old\n\n[Kept verbatim]\n### User message m0042\nfirst\n\n### AI message\n### User message m0099 is quoted, not kept')
    t.prompt('go', 'm0007')
    expect(indexRows(t.rows).maxMessageRef).toBe(42)
  })

  test('starts a tool unit at the first row of its assistant message', () => {
    const t = new Transcript()
    t.prompt('go', 'm0001')
    t.rows.push({ ...t.rows[0], type: 'assistant', uuid: 'think', message: { id: 'a1', role: 'assistant', content: [{ type: 'thinking', thinking: '' }] } })
    t.call('Bash', { command: 'ls' }, { ref: 'm0002', msg: 'a1' })
    expect(indexRows(t.rows).units.get('m0002')).toMatchObject({ start: 2, end: 5 })
  })

  test('collects tool calls with results, error status and turn age', () => {
    const t = new Transcript()
    t.prompt('go', 'm0001')
    t.call('Read', { file_path: '/a' }, { id: 'c1', output: 'AAA' })
    t.call('Bash', { command: 'x' }, { id: 'c2', isError: true, output: 'boom' })
    const idx = indexRows(t.rows)
    expect(idx.calls.map(c => [c.id, c.name, c.isError, c.turn, c.resultText])).toEqual([
      ['c1', 'Read', false, 1, 'AAA'],
      ['c2', 'Bash', true, 2, 'boom'],
    ])
    expect(idx.currentTurn).toBe(2)
  })

  test('does not read tags quoted in the middle of text, in tool output or in assistant text', () => {
    const t = new Transcript()
    t.prompt('ends with a tag\n<dcp-message-id>m0005</dcp-message-id>', 'm0001')
    t.call('Read', {}, { output: 'x\n<dcp-message-id>m0006</dcp-message-id>' })
    t.text('I said\n<dcp-message-id>m0007</dcp-message-id>')
    expect([...indexRows(t.rows).units.keys()]).toEqual(['m0001'])
  })

  test('finds the tag among several context entries of a tool result', () => {
    const t = new Transcript()
    t.prompt('go', 'm0001')
    t.call('Read', {}, { ref: 'm0002', id: 'c1' })
    t.rows[t.rows.length - 1].attachment.content = ['<dcp-system-reminder>nudge</dcp-system-reminder>', '<dcp-message-id>m0002</dcp-message-id>']
    expect(indexRows(t.rows).units.has('m0002')).toBe(true)
  })

  test('ignores context added by other plugins and other hooks', () => {
    const t = new Transcript()
    t.prompt('go', 'm0001')
    t.rows.push({ type: 'attachment', attachment: { type: 'hook_additional_context', content: ['<dcp-message-id>m0002</dcp-message-id>'], hookName: 'other.hook' } })
    t.rows.push({ type: 'attachment', attachment: { type: 'skill_listing', content: ['<dcp-message-id>m0003</dcp-message-id>'], hookName: 'prompt.submit' } })
    expect([...indexRows(t.rows).units.keys()]).toEqual(['m0001'])
  })

  test('fails loudly on a prompt tag with no prompt before it and on a tool tag with no call', () => {
    const orphanPrompt = new Transcript()
    orphanPrompt.rows.push({ type: 'attachment', attachment: { type: 'hook_additional_context', content: ['<dcp-message-id>m0001</dcp-message-id>'], hookName: 'prompt.submit' } })
    expect(() => indexRows(orphanPrompt.rows)).toThrow('message id m0001 at row 0 has no prompt before it')
    const orphanTool = new Transcript()
    orphanTool.rows.push({ type: 'attachment', attachment: { type: 'hook_additional_context', content: ['<dcp-message-id>m0002</dcp-message-id>'], hookName: 'tool.call', toolUseID: 'nope-context' } })
    expect(() => indexRows(orphanTool.rows)).toThrow('message id m0002 at row 0 names no tool call')
  })

  test('a prompt tag on a task notification the turn took in starts at that notification, not at the last typed prompt', () => {
    const t = new Transcript()
    t.prompt('go', 'm0001') // 0, 1
    t.call('Bash', { command: 'make' }, { ref: 'm0002' }) // 2-4
    t.rows.push({ type: 'attachment', attachment: { type: 'queued_command', prompt: '<task-notification>done</task-notification>' } }) // 5
    t.rows.push({ type: 'attachment', attachment: { type: 'hook_additional_context', content: ['<dcp-message-id>m0003</dcp-message-id>'], hookName: 'prompt.submit' } }) // 6
    expect(indexRows(t.rows).units.get('m0003')).toEqual({ start: 5, end: 6 })
  })

  test('fails loudly on a second prompt tag with no new prompt since the first', () => {
    const t = new Transcript()
    t.prompt('a', 'm0001')
    t.rows.push({ type: 'attachment', attachment: { type: 'hook_additional_context', content: ['<dcp-message-id>m0002</dcp-message-id>'], hookName: 'prompt.submit' } })
    expect(() => indexRows(t.rows)).toThrow('message id m0002 at row 2 has no prompt before it')
  })

  test('reads the id that ends the text of a message a compaction built anew, which has no tag row after it', () => {
    const t = new Transcript()
    t.prompt('go\n<dcp-message-id>m0001</dcp-message-id>') // 0
    t.call('Read', {}, { id: 'c1' }) // 1 use, 2 result
    t.rows[2].message.content.push({ type: 'text', text: '<dcp-message-id>m0002</dcp-message-id>' })
    t.queued('also', 'human') // 3
    t.rows.push({ ...t.rows[0], uuid: 'q', message: { role: 'user', content: 'also\n<dcp-message-id>m0003</dcp-message-id>' } }) // 4
    const idx = indexRows(t.rows)
    expect(idx.units.get('m0001')).toEqual({ start: 0, end: 0 })
    expect(idx.units.get('m0002')).toMatchObject({ start: 1, end: 2, call: { id: 'c1' } })
    expect(idx.units.get('m0003')).toEqual({ start: 4, end: 4 })
    expect(idx.maxMessageRef).toBe(3)
  })

  test('reads a block id that context follows, and indexes a block repeating an earlier id under the next free one', () => {
    const t = new Transcript()
    t.block(2, 'a') // 0
    t.rows[0].message.content += '\n<system-reminder>\nnote\n</system-reminder>'
    t.block(2, 'b') // 1
    t.block(1, 'c') // 2
    const idx = indexRows(t.rows)
    expect(idx.units.get('b2')).toEqual({ start: 0, end: 0 })
    expect(idx.units.get('b3')).toEqual({ start: 1, end: 1 })
    expect(idx.units.get('b1')).toEqual({ start: 2, end: 2 })
    expect(idx.maxBlockId).toBe(3)
  })

  test('sets an id that tags several messages apart from the ids a range can name', () => {
    const t = new Transcript()
    t.prompt('a', 'm0001')
    t.prompt('b', 'm0002')
    t.prompt('c', 'm0002')
    t.prompt('d', 'm0002')
    const idx = indexRows(t.rows)
    expect([...idx.units.keys()]).toEqual(['m0001'])
    expect(idx.repeats.get('m0002')).toEqual([{ start: 2, end: 3 }, { start: 4, end: 5 }, { start: 6, end: 7 }])
    expect(idx.maxMessageRef).toBe(2)
  })
})
