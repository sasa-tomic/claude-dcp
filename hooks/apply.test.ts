import { describe, expect, test } from 'claude-code/testing'
import type { SessionMessage } from 'claude-code'

import { compactionMessages, freshMessageId, planCompaction, repairPatches, wrapBlock, isTurnRunning, isMessage } from './apply'
import { type Plan } from './compress'
import { tagLine } from './ids'
import { indexRows } from './model'
import type { Row } from './rows'
import { Transcript } from './rows.fixture'

const plan = (s: number, e: number, kept: string): Plan => ({ index: 0, entry: { startId: 'x', endId: 'y' }, s, e, messageCount: 0, kept, consumedBlockIds: [], saves: [] })
const tag = (ref: string) => tagLine(ref).trim()

describe('wrapBlock', () => {
  test('puts the header first and the block tag last', () => {
    expect(wrapBlock(3, '  body ')).toBe(`[Compressed conversation section]\nbody\n\n${tagLine('b3')}`)
    expect(wrapBlock(3, '')).toBe(`[Compressed conversation section]\n${tagLine('b3')}`)
  })
})

describe('planCompaction', () => {
  function session() {
    const t = new Transcript()
    t.prompt('keep', 'm0001') // 0 prompt, 1 tag
    t.prompt('old goal', 'm0002') // 2 prompt, 3 tag
    t.call('Read', { file_path: '/a' }, { ref: 'm0003', output: 'AAA' }) // 4 use, 5 result, 6 tag
    t.prompt('after', 'm0004') // 7 prompt, 8 tag
    return t
  }

  test('puts the block in place of the first message of a range and drops its other messages; the rest stays as Claude Code has it', () => {
    const { rows } = session()
    const c = planCompaction(rows, rows, [plan(2, 6, 'SUMMARY')], 5)
    expect([...c.fates]).toEqual([
      [2, [{ role: 'user', text: wrapBlock(5, 'SUMMARY'), toolUses: [] }]],
      [4, []],
      [5, []],
    ])
    expect(c.firstChanged).toBe(2)
    expect(c.rows.map(r => r.uuid ?? 'built')).toEqual(['u001', 'u002', 'built', 'u008', 'u009'])
  })

  test('numbers blocks in range order whatever the plans\' order', () => {
    const { rows } = session()
    const c = planCompaction(rows, rows, [plan(7, 8, 'second'), plan(0, 1, 'first')], 1)
    expect(c.fates.get(0)![0].text).toBe(wrapBlock(1, 'first'))
    expect(c.fates.get(7)![0].text).toBe(wrapBlock(2, 'second'))
  })

  test('builds anew a tool result a strategy changed, its id moved from the attachment Claude Code would drop into its text', () => {
    const { rows } = session()
    const edited = rows.map((r, i) => (i === 5 ? { ...r, message: { ...r.message, content: [{ type: 'tool_result', tool_use_id: 'toolu_5', content: 'PRUNED' }] } } : r))
    const c = planCompaction(rows, edited, [], 1)
    expect([...c.fates]).toEqual([[5, [{ role: 'user', text: tag('m0003'), toolUses: [], toolResults: [{ tool_use_id: 'toolu_5', text: 'PRUNED', isError: false }] }]]])
    expect(c.firstChanged).toBe(5)
  })

  test('puts what the attachments of a message built anew said into its text, before its id; a stripped reminder says nothing', () => {
    const { rows } = session()
    const note = { type: 'attachment', uuid: 'd', attachment: { type: 'diagnostics' }, rendered: [{ content: 'line 3: error' }] }
    const nudge = { type: 'attachment', uuid: 'n', attachment: { type: 'hook_additional_context', hookName: 'tool.call', content: ['<dcp-system-reminder>x</dcp-system-reminder>'] }, rendered: [{ content: '<dcp-system-reminder>x</dcp-system-reminder>' }] }
    const all = [...rows.slice(0, 6), note, nudge, ...rows.slice(6)]
    const edited = all.map((r, i) => (i === 7 ? { ...r, rendered: [{ content: '' }] } : r))
    expect(planCompaction(all, edited, [], 1).fates.get(5)![0].text).toBe(`line 3: error\n${tag('m0003')}`)
  })

  test('carries what an attachment after a range said in a message of its own, so the block still ends with its id', () => {
    const { rows } = session()
    const note = { type: 'attachment', uuid: 'd', attachment: { type: 'diagnostics' }, rendered: [{ content: 'line 3: error' }] }
    const all = [...rows.slice(0, 7), note, ...rows.slice(7)]
    const c = planCompaction(all, all, [plan(2, 6, 'S')], 4)
    expect(c.fates.get(2)).toEqual([{ role: 'user', text: wrapBlock(4, 'S'), toolUses: [] }])
    expect(c.fates.get(5)).toEqual([{ role: 'user', text: 'line 3: error', toolUses: [] }])
    expect(indexRows(c.rows).blocks.has(4)).toBe(true)
  })

  test('carries none of the session context Claude Code attaches anew after a compaction', () => {
    const { rows } = session()
    const context = [
      { type: 'attachment', uuid: 'i', attachment: { type: 'instructions' }, rendered: [{ content: 'CLAUDE.md body' }] },
      { type: 'attachment', uuid: 's', attachment: { type: 'hook_additional_context', hookName: 'SessionStart', content: ['rules'] }, rendered: [{ content: 'rules' }] },
    ]
    const all = [...rows.slice(0, 6), ...context, ...rows.slice(6)]
    const c = planCompaction(all, all, [], 1)
    expect(c.fates.get(5)![0].text).toBe(tag('m0003'))
    expect(c.rows.some(r => r.uuid === 'i' || r.uuid === 's')).toBe(false)
  })

  test('builds an assistant message of several rows as one, with every tool use, when one of its rows changed', () => {
    const t = new Transcript()
    t.prompt('go', 'm0001') // 0, 1
    t.text('looking', 'a1') // 2
    t.call('Bash', { command: 'x' }, { msg: 'a1', id: 'c1', ref: 'm0002' }) // 3 use, 4 result, 5 tag
    const edited = t.rows.map((r, i) => (i === 3 ? { ...r, message: { ...r.message, content: [{ type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'PRUNED' } }] } } : r))
    const c = planCompaction(t.rows, edited, [], 1)
    expect([...c.fates]).toEqual([
      [2, [{ role: 'assistant', text: 'looking', toolUses: [{ tool_use_id: 'c1', tool: 'Bash', input: { command: 'PRUNED' } }] }]],
      [3, []],
    ])
  })

  test('builds a message a range holds in part from its other rows: the call the range dropped does not come back without its result', () => {
    const t = new Transcript()
    t.prompt('go', 'm0001') // 0, 1
    t.call('Bash', { command: 'x' }, { msg: 'a1', id: 'c1', ref: 'm0002' }) // 2 use, 3 result, 4 tag
    t.call('Bash', { command: 'y' }, { msg: 'a1', id: 'c2', isError: true }) // 5 use, 6 result
    const edited = t.rows.map((r, i) => (i === 5 ? { ...r, message: { ...r.message, content: [{ type: 'tool_use', id: 'c2', name: 'Bash', input: { command: 'PRUNED' } }] } } : r))
    const c = planCompaction(t.rows, edited, [plan(2, 4, 'S')], 1)
    expect([...c.fates]).toEqual([
      [2, [{ role: 'user', text: wrapBlock(1, 'S'), toolUses: [] }]],
      [3, []],
      [5, [{ role: 'assistant', text: '', toolUses: [{ tool_use_id: 'c2', tool: 'Bash', input: { command: 'PRUNED' } }] }]],
    ])
  })

  test('carries a message the user sent while a turn ran, owned by a replaced message, as a message of its own with its id', () => {
    const t = new Transcript()
    t.prompt('go', 'm0001') // 0, 1
    t.call('Bash', { command: 'x' }, { ref: 'm0002' }) // 2 use, 3 result, 4 tag
    t.queued('also this', 'human', 'm0003') // 5 queued, 6 tag
    t.text('done') // 7
    const c = planCompaction(t.rows, t.rows, [plan(2, 4, 'S')], 1)
    expect(c.fates.get(2)).toEqual([{ role: 'user', text: wrapBlock(1, 'S'), toolUses: [] }])
    expect(c.fates.get(3)).toEqual([{ role: 'user', text: `also this\n${tag('m0003')}`, toolUses: [] }])
  })

  test('puts the block of a range of attachments alone after the message that owns them, built anew without their id', () => {
    const t = new Transcript()
    t.prompt('go', 'm0001') // 0, 1
    t.call('Bash', { command: 'x' }, { ref: 'm0002' }) // 2 use, 3 result, 4 tag
    t.queued('note', 'task', 'm0003') // 5 queued, 6 tag
    t.text('done') // 7
    const idx = indexRows(t.rows)
    const c = planCompaction(t.rows, t.rows, [plan(idx.units.get('m0003')!.start, 6, 'S')], 1)
    expect(c.fates.get(3)).toEqual([
      { role: 'user', text: tag('m0002'), toolUses: [], toolResults: [{ tool_use_id: 'toolu_3', text: 'ok', isError: false }] },
      { role: 'user', text: wrapBlock(1, 'S'), toolUses: [] },
    ])
    expect(c.fates.has(7)).toBe(false)
  })

  test('refuses a range that holds no message and follows none', () => {
    const rows = [{ type: 'attachment', uuid: 'a', attachment: { type: 'queued_command', prompt: 'p' } }, ...session().rows]
    expect(() => planCompaction(rows, rows, [plan(0, 0, 'S')], 1)).toThrow('range x..y (rows 0..0) holds no message and follows none')
  })
})

describe('compactionMessages', () => {
  const { rows } = (() => {
    const t = new Transcript()
    t.prompt('a', 'm0001') // 0, 1
    t.prompt('b', 'm0002') // 2, 3
    t.prompt('c', 'm0003') // 4, 5
    return t
  })()
  const messages: SessionMessage[] = rows.flatMap(r => (r.type === 'user' ? [{ role: 'user' as const, text: r.message.content, toolUses: [], handle: r.uuid }] : []))
  const block: SessionMessage = { role: 'user', text: 'S', toolUses: [] }
  const compaction = { fates: new Map([[2, [block]]]), rows: [], firstChanged: 2 }

  test('hands back every message as the plan has it, the rest with its handle', () => {
    expect(compactionMessages(messages, rows, compaction)).toEqual([messages[0], block, messages[2]])
  })

  test('refuses a list cut at its start, a message it does not know and a planned message missing from it', () => {
    expect(() => compactionMessages(messages.slice(1), rows, compaction)).toThrow("start at u003, not at the transcript's first message u001")
    expect(() => compactionMessages([...messages, { ...messages[0], handle: 'zz' }], rows, compaction)).toThrow('message zz is not in the transcript')
    expect(() => compactionMessages([messages[0], messages[2]], rows, compaction)).toThrow(/lack transcript rows 2 \(user u00\d; handed around it: /)
  })
})

describe('freshMessageId', () => {
  test('is as long as the id it replaces and fails on one too short to hold its prefix', () => {
    const id = freshMessageId('msg_01ABCDEFGHIJKLMNOPQRSTUV', () => 'abc')
    expect(id).toBe('msg_dcpabcabcabcabcabcabcabc')
    expect(id.length).toBe('msg_01ABCDEFGHIJKLMNOPQRSTUV'.length)
    expect(() => freshMessageId('msg_dc', () => 'a')).toThrow('message id msg_dc is too short')
  })
})

describe('repairPatches', () => {
  const U = (n: number) => `00000000-0000-4000-8000-00000000000${n}`
  const row = (r: Row) => JSON.stringify(r)
  const OLD = 'msg_01OLDOLDOLDOLDOLDOLDOLDO'
  const before = { uuids: new Set([U(1), U(2)]), ids: new Set([OLD]) }
  const use = (uuid: string, parent: string | null) => row({ parentUuid: parent, type: 'assistant', uuid, message: { id: OLD, content: [{ type: 'tool_use', id: 'c1' }] } })
  const result = (uuid: string, parent: string) => row({ parentUuid: parent, type: 'user', uuid, message: { content: [{ type: 'tool_result', tool_use_id: 'c1' }] } })
  const apply = (lines: string[], patches: { line: number; at: number; text: string }[]) =>
    lines.map((l, i) => patches.filter(p => p.line === i).reduce((s, p) => s.slice(0, p.at) + p.text + s.slice(p.at + p.text.length), l))

  test('points a kept tool result at the kept copy of its call and gives kept assistant rows one fresh id of the same length, overwriting ids alone', () => {
    const lines = [use(U(3), null), use(U(4), U(3)), result(U(5), U(2))]
    const fixed = apply(lines, repairPatches(lines, before, () => 'x')).map(l => JSON.parse(l))
    expect(fixed[2]).toEqual({ ...JSON.parse(lines[2]), parentUuid: U(4) })
    expect(fixed[0].message.id).toBe(fixed[1].message.id)
    expect(fixed[0].message.id).toBe(`msg_dcp${'x'.repeat(OLD.length - 7)}`)
    expect(fixed[1]).toEqual({ ...JSON.parse(lines[1]), message: { ...JSON.parse(lines[1]).message, id: fixed[0].message.id } })
  })

  test('leaves rows that point after the boundary and new message ids alone', () => {
    const lines = [row({ parentUuid: U(3), type: 'assistant', uuid: U(4), message: { id: 'msg_01NEWNEWNEWNEWNEWNEWNEWN', content: [] } })]
    expect(repairPatches(lines, before, () => 'x')).toEqual([])
  })

  test('refuses a row pointing before the boundary that is no tool result of a kept call, and an id it cannot find once', () => {
    const lines = [row({ parentUuid: U(1), type: 'user', uuid: U(6), message: { content: 'hi' } })]
    expect(() => repairPatches(lines, before, () => 'x')).toThrow(`row ${U(6)} after the compaction points at ${U(1)} before it, and is no tool result whose call it kept`)
    const twice = [row({ parentUuid: U(3), type: 'assistant', uuid: U(4), message: { id: OLD, content: [{ type: 'tool_use', id: OLD }] } })]
    expect(() => repairPatches(twice, before, () => 'x')).toThrow(`expected "id":"${OLD}" once in a transcript row`)
  })
})

describe('isTurnRunning', () => {
  test("knows the engine's refusal while a turn runs from any other failure", () => {
    expect(isTurnRunning(new Error('dcp: $.session.compact: a turn is running (72ba91ff-6c91-432c-94db-22b9fea126ce); the conversation compacts between turns, so call it from turn.complete or later'))).toBe(true)
    expect(isTurnRunning(new Error('dcp: $.session.compact: aborted'))).toBe(false)
  })
})

describe('isMessage', () => {
  test("counts the summary of Claude Code's own compaction, which it hands over although it only shows it in the transcript", () => {
    const row = { type: 'user', message: { role: 'user', content: 'x' }, isVisibleInTranscriptOnly: true }
    expect(isMessage({ ...row, isCompactSummary: true })).toBe(true)
    expect(isMessage(row)).toBe(false)
    expect(isMessage({ ...row, isVisibleInTranscriptOnly: false, isMeta: true })).toBe(false)
  })
})
