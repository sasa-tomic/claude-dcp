import { describe, expect } from 'claude-code/testing'
import type { On } from 'claude-code'

import { test, conversationOf, COMPRESS_CALL, CWD, HOME, ID, LOG, OLD, PROJECTS, SRC, STATUS, TOOL, complete, compress, hintTail, conversation, sessionFile, start, step, submit, world, RATE } from './world.fixture'
import type { World } from './world.fixture'
import { indexRows } from './model'
import { tagLine } from './ids'
import { COMPRESS_REPLY } from './compress'
import { inputTokens } from './nudges'
import { AFTER_CALL, CONTINUE_PROMPT } from './prompts'
import { emptyStats, recordFirstRequest, recordCompaction, type TurnUsage } from './stats'
import { Transcript } from './rows.fixture'
import { isBoundary, serializeTranscript } from './transcript'

const OVER = 'The conversation is over its limit at ~'

describe('session.start', () => {
  test('registers the compress tool with the DCP description, schema and its schema in the tool list', async ($, on) => {
    const { seen } = world(on, { rows: () => conversation().rows })
    await start($)
    const [spec] = seen.tools
    expect(spec.name).toBe('compress')
    expect(spec.isDeferred).toBe(false)
    expect(spec.description.startsWith('Drop ranges of the conversation by their IDs.')).toBe(true)
    expect(spec.inputSchema.required).toEqual(['content'])
    expect(Object.keys(spec.inputSchema.properties.content.items.properties)).toEqual(['startId', 'endId', 'save', 'drop'])
    expect(spec.inputSchema.properties.content.items.required).toEqual(['startId', 'endId'])
  })

  test('a headless run (-p, SDK) gets no tool, system prompt, id tag or stop hold-back: Claude Code refuses it a compaction', async ($, on) => {
    const { seen } = world(on, { tokens: 30000, rows: () => conversation().rows })
    await start($, false)
    await $.tool.call({ tool: 'Read', file_path: '/x' })
    const { sections } = await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: [], tools: [], outputStyle: null, traits: [] })
    expect(seen.tools).toEqual([])
    expect(seen.commands).toEqual([])
    expect(sections.map((s: any) => s.id)).toEqual(['base'])
    expect((await submit($)).context).toBeUndefined()
    expect((await $.classic.Stop({ stop_hook_active: false })).block).toBeUndefined()
  })

  test('continues message numbering after the highest id in an existing transcript', async ($, on) => {
    world(on, { rows: () => conversation().rows })
    await start($)
    expect(await submit($)).toMatchObject({ text: 'hi', context: ['<dcp-message-id>m0004</dcp-message-id>'] })
  })

  test('continues after the highest id when the transcript could not be found at session start but exists by the first prompt', async ($, on) => {
    const w: World = { rows: () => conversation().rows, exists: false }
    world(on, w)
    await start($)
    w.exists = true
    expect(await submit($)).toMatchObject({ context: ['<dcp-message-id>m0004</dcp-message-id>'] })
    expect((await $.tool.call({ tool: 'Read', file_path: '/x' })).context).toContain('<dcp-message-id>m0005</dcp-message-id>')
  })

  test('gives parallel tool results distinct ids while the first of them seeds the numbering from the transcript', async ($, on) => {
    const w: World = { rows: () => [], exists: false }
    world(on, w)
    await start($)
    await submit($)
    w.exists = true
    const results = await Promise.all([$.tool.call({ tool: 'Bash', command: 'a' }), $.tool.call({ tool: 'Bash', command: 'b' })])
    expect(results.map((r: any) => r.context.at(-1))).toEqual(['<dcp-message-id>m0002</dcp-message-id>', '<dcp-message-id>m0003</dcp-message-id>'])
  })

  test('goes on after the last id given out when a reload of its code lost the count and the transcript does not hold that id yet', async ($, on) => {
    world(on, { rows: () => conversation().rows })
    on('state.get', () => ({ value: { value: 7, version: 1 } }))
    const kept: unknown[] = []
    on('state.set', (_$, e) => {
      kept.push(e.value)
      return { value: { isSet: true, version: 2 } }
    })
    await start($)
    expect(await submit($)).toMatchObject({ context: ['<dcp-message-id>m0008</dcp-message-id>'] })
    expect(kept).toEqual([8])
  })

  test('numbers from the resumed session when one is resumed in the running process', async ($, on) => {
    const t = new Transcript()
    const w: World = { rows: () => t.rows }
    world(on, w)
    await start($)
    await submit($)
    w.rows = () => conversation().rows
    await start($)
    expect(await submit($)).toMatchObject({ context: ['<dcp-message-id>m0004</dcp-message-id>'] })
  })

  test('starts numbering at 1 for a session without a transcript yet', async ($, on) => {
    const { seen } = world(on, { rows: () => [], exists: false })
    await start($)
    expect(await submit($)).toMatchObject({ text: 'hi', context: ['<dcp-message-id>m0001</dcp-message-id>'] })
    expect(seen.writes[LOG]).toContain('no transcript for session old-id yet: numbering messages from 1')
  })
})

describe('the session files', () => {
  test('at session start deletes the files of sessions with no transcript and keeps the rest', async ($, on) => {
    const kept = [sessionFile(ID, 'stats'), sessionFile(ID, 'queue'), STATUS]
    const gone = [sessionFile('gone-id', 'stats'), sessionFile('gone-id', 'queue'), `${HOME}/.claude/dcp-status-gone-id`]
    const { seen } = world(on, { rows: () => conversation().rows, texts: Object.fromEntries([...kept, ...gone, `${HOME}/.claude/settings.json`].map(p => [p, '[]'])) })
    await start($)
    expect(seen.shell).toEqual([['rm', '-rf', '--', ...gone.slice(2), ...gone.slice(0, 2)]])
    expect(seen.writes[LOG]).toContain('deleted 3 file(s) of sessions without a transcript')
  })

  test('at session start deletes the saved outputs older than outputDays', async ($, on) => {
    const { seen } = world(on, { rows: () => conversation().rows, saved: true })
    await start($)
    expect(seen.shell).toEqual([['find', `${PROJECTS}/-work-proj/dcp-outputs`, '-type', 'f', '-mmin', '+14400', '-delete']])
  })

  test('a session file that does not parse is an error naming it', async ($, on) => {
    world(on, { rows: () => conversation().rows, texts: { [sessionFile(ID, 'stats')]: '{"segm' } })
    await start($)
    expect((await ($ as any).command.run({ command: 'dcp-stats', args: '' })).text).toMatch(new RegExp(`^dcp: could not parse ${sessionFile(ID, 'stats')}: `))
  })

  test('the log keeps its last 200 lines', async ($, on) => {
    const lines = Array.from({ length: 200 }, (_, i) => `line ${i}`)
    const { seen } = world(on, { rows: () => conversation().rows, texts: { [LOG]: lines.join('\n') + '\n', [sessionFile('gone-id', 'queue')]: '[]' } })
    await start($)
    const kept = seen.writes[LOG]!.split('\n')
    expect(kept).toHaveLength(201)
    expect(kept.slice(0, 2)).toEqual(['line 1', 'line 2'])
    expect(kept.at(-2)).toContain('deleted 1 file(s) of sessions without a transcript')
  })
})

describe('finding the transcript', () => {
  test('finds it by session id in whichever project folder holds it, not by the current directory', async ($, on) => {
    world(on, { tokens: 110000, rows: () => conversation().rows })
    await start($)
    const { context } = await $.tool.call({ tool: 'Read', file_path: '/x' })
    expect(context![0]).toContain(OVER)
  })

  test('follows the transcript when Claude Code moves it to another project folder mid-session', async ($, on) => {
    const w: World = { tokens: 110000, rows: () => conversation().rows }
    const { seen } = world(on, w)
    await start($)
    await $.tool.call({ tool: 'Read', file_path: '/x' })
    w.folder = '-work-proj--claude-worktrees-wt'
    expect((await $.classic.Stop({ stop_hook_active: false })).block).toContain(OVER)
    expect(seen.toasts).toEqual([])
  })

  test('looks in USERPROFILE on Windows, as Claude Code does, not in HOME', async ($, on) => {
    world(on, { tokens: 110000, rows: () => conversation().rows, env: { OS: 'Windows_NT', USERPROFILE: HOME, HOME: '/c/Users/u', SystemRoot: 'C:\\Windows' } })
    await start($)
    const { context } = await $.tool.call({ tool: 'Read', file_path: '/x' })
    expect(context![0]).toContain(OVER)
  })

  test('looks in CLAUDE_CONFIG_DIR when it is set, as Claude Code does', async ($, on) => {
    world(on, { tokens: 110000, rows: () => conversation().rows, env: { CLAUDE_CONFIG_DIR: `${HOME}/.claude`, HOME: '/elsewhere' } })
    await start($)
    const { context } = await $.tool.call({ tool: 'Read', file_path: '/x' })
    expect(context![0]).toContain(OVER)
  })

  test('reports loudly when the home folder variable is unset', async ($, on) => {
    const { seen } = world(on, { tokens: 110000, rows: () => conversation().rows, env: { OS: 'Windows_NT' } })
    await start($)
    await $.tool.call({ tool: 'Read', file_path: '/x' })
    expect(seen.toasts[0]).toBe('dcp: cannot find the home folder: USERPROFILE is unset')
  })

  test('reports loudly when no project folder holds the session transcript', async ($, on) => {
    const { seen } = world(on, { tokens: 110000, rows: () => conversation().rows, exists: false })
    await start($)
    await $.tool.call({ tool: 'Read', file_path: '/x' })
    expect(seen.toasts[0]).toBe('dcp: no transcript found for session old-id')
    expect(seen.writes[LOG]).toContain('ERROR dcp: no transcript found for session old-id')
  })
})

describe('prompt.compose', () => {
  test('adds the DCP system prompt with the registered tool name and protected tools after the base prompt', async ($, on) => {
    world(on, { rows: () => [] })
    await start($)
    const { sections } = await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: ['terminal'], tools: [], outputStyle: null, traits: [] })
    const dcp = sections.at(-1)!
    expect(sections[0].id).toBe('base')
    expect(dcp.id).toBe('dcp:system')
    expect(dcp.scope).toBe('session')
    expect(dcp.text).toContain('mcp__dcp__compress is your only context tool')
    expect(dcp.text).toContain('The outputs of `Task`, `Agent`, `Skill`, `TodoWrite` survive compression')
  })

  test('asks for memory writes only when the engine prompt has its auto-memory section', async ($, on) => {
    world(on, { rows: () => [], memory: true })
    await start($)
    const { sections } = await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: ['terminal'], tools: [], outputStyle: null, traits: [] })
    expect(sections.at(-1)!.text).toContain('save densely to memory')
  })
})

describe('prompt.submit', () => {
  test('tags each prompt with the next message id as hidden context, leaving its text alone', async ($, on) => {
    world(on, { rows: () => [], exists: false })
    await start($)
    expect(await submit($, 'a')).toMatchObject({ text: 'a', context: ['<dcp-message-id>m0001</dcp-message-id>'] })
    expect(await submit($, 'b')).toMatchObject({ text: 'b', context: ['<dcp-message-id>m0002</dcp-message-id>'] })
  })

  test('tags a slash command that starts a turn, whatever its name: its line is a message the user typed', async ($, on) => {
    world(on, { rows: () => [], exists: false })
    await start($)
    expect((await submit($, '/loop 10m go', { command: { name: 'loop', args: '10m go' } })).context).toEqual(['<dcp-message-id>m0001</dcp-message-id>'])
    expect((await submit($, '/mine:x', { command: { name: 'mine:x', args: '' } })).context).toEqual(['<dcp-message-id>m0002</dcp-message-id>'])
  })

  test('leaves meta prompts untagged', async ($, on) => {
    world(on, { rows: () => [], exists: false })
    await start($)
    expect((await submit($, 'meta', { isMeta: true })).context ?? []).toEqual([])
  })

  const live = (pid: number, sessionId: string) => [`${HOME}/.claude/sessions/${pid}.json`, JSON.stringify({ pid, sessionId, name: `n${pid}`, tmux: `ai:%${pid}` })]

  test('refuses a prompt while another Claude Code process has the same session open, naming both, and logs it', async ($, on) => {
    const { seen } = world(on, { rows: () => conversation().rows, texts: Object.fromEntries([live(1, ID), live(2, ID), live(3, 'other-id')]) })
    await start($)
    const r = await submit($)
    expect(r.drop).toBe(`dcp: your prompt was not sent: this session (${ID}) is also open in another Claude Code process, pid 2 (n2, tmux ai:%2), and both writing its history corrupts it. This one is pid 1 (n1, tmux ai:%1). Close one of them, then send your prompt again.`)
    expect(seen.writes[LOG]).toContain(`ERROR ${r.drop}`)
    expect(seen.prompts).toEqual([])
  })

  test('reports it when it cannot tell which process is its own, and tags nothing', async ($, on) => {
    const { seen } = world(on, { rows: () => conversation().rows, texts: Object.fromEntries([live(1, ID)]), hookEnv: {} })
    await start($)
    expect((await submit($)).context).toBeUndefined()
    expect(seen.toasts.at(-1)).toBe('dcp: cannot tell which Claude Code process this is: the hook environment has no CLAUDE_PID')
  })

  test('tags the prompt when its process is the only one with the session open', async ($, on) => {
    const { seen } = world(on, { rows: () => conversation().rows, texts: Object.fromEntries([live(1, ID), live(3, 'other-id')]) })
    await start($)
    expect((await submit($)).context).toEqual(['<dcp-message-id>m0004</dcp-message-id>'])
    expect(seen.prompts).toEqual(['hi'])
  })

  test('attaches only the id tag, whatever the context size: the end-of-turn stop hook does the nudging', async ($, on) => {
    world(on, { tokens: 110000, rows: () => conversation().rows })
    await start($)
    expect((await submit($)).context).toEqual(['<dcp-message-id>m0004</dcp-message-id>'])
  })
})

/** The stats of a session whose last compaction wrote `copied` rows and has not seen its first request. */
const awaitingFirst = (copied: number) => JSON.stringify(recordCompaction(emptyStats(), { before: 5000, estimated: 1, copied, gone: [] }))

describe('tool.call tagging and nudges', () => {
  test('adds the next message id tag to a tool result as hidden context', async ($, on) => {
    world(on, { tokens: 100, rows: () => conversation().rows })
    await start($)
    const r = await $.tool.call({ tool: 'Read', file_path: '/x' })
    expect(r.context).toEqual(['<dcp-message-id>m0004</dcp-message-id>'])
  })

  test('leaves subagent tool calls alone', async ($, on) => {
    world(on, { tokens: 100, rows: () => conversation().rows })
    await start($)
    expect((await $.tool.call({ tool: 'Read', file_path: '/x', agentId: 'sub' } as any)).context).toBeUndefined()
  })

  test('denies the compress tool to a subagent with the reason, instead of the engine\'s missing-hook error', async ($, on) => {
    world(on, { tokens: 100, rows: () => conversation().rows })
    await start($)
    const r = await $.tool.call({ tool: TOOL, content: [], agentId: 'sub' } as any)
    expect(r.deny).toBe("mcp__dcp__compress is for the main conversation only; a subagent's messages carry no ids.")
  })

  test('over the max limit, sends the emergency nudge first and then every nudgeFrequency results', async ($, on) => {
    world(on, { tokens: 110000, rows: () => conversation().rows })
    await start($)
    const contexts = []
    for (let i = 0; i < 6; i++) contexts.push((await $.tool.call({ tool: 'Read', file_path: '/x' })).context!)
    expect(contexts.map(c => c.length)).toEqual([2, 1, 1, 1, 1, 2])
    expect(contexts[0][0]).toContain(OVER)
    expect(contexts[0][0]).toMatch(/call mcp__dcp__compress once, dropping at least ~[\d.]+k of closed work, oldest first/)
    expect(contexts[0][0]).toContain('- m0001..m0003 ')
    expect(contexts[1][0]).toMatch(/^<dcp-message-id>/)
  })

  test('past the kept-user-message limit, the nudge asks to drop the marginal user messages', async ($, on) => {
    const t = new Transcript()
    for (let i = 1; i <= 31; i++) t.prompt(`ask ${i}`, `m${String(i).padStart(4, '0')}`, 'human'), t.text(`answer ${i}`)
    t.call('Read', { file_path: '/a' }, { ref: 'm0032' })
    world(on, { tokens: 110000, rows: () => t.rows })
    await start($)
    expect((await $.tool.call({ tool: 'Read', file_path: '/x' })).context![0]).toContain('User messages kept verbatim: 31, over the limit of 30.')
  })

  // a hook above dcp's that settles first abandons the call, as an interrupt at the permission prompt does
  const settlesFirst = { name: 'above', tier: 'prepend' as const, register(on: On) { on('tool.call', (_$, e, next) => { void next(e).catch(() => undefined); return { result: 'above', text: 'above' } }) } }
  // the engine kills what a hook starts for an abandoned call, so reading the transcript then fails (`$.process.spawn(tail) aborted`)
  test('an abandoned call reads no transcript: over the max limit, its nudge is not computed', { plugins: [settlesFirst] }, async ($, on) => {
    const { clock, seen } = world(on, { tokens: 110000, rows: () => conversation().rows })
    await start($)
    const before = seen.reads.length
    await $.tool.call({ tool: 'Read', file_path: '/x' })
    await clock.settle() // dcp's hook runs on after the call settled above it
    expect(seen.reads.length).toBe(before)
  })

  test('sends no nudge while the engine still counts the old session: the last compaction has not seen its first request', async ($, on) => {
    world(on, { tokens: 110000, rows: () => conversation().rows, texts: { [sessionFile(ID, 'stats')]: awaitingFirst(100) } })
    await start($)
    expect((await $.tool.call({ tool: 'Read', file_path: '/x' })).context).toHaveLength(1)
  })

  test('nudges within the turn that follows a compaction, however long it runs: its first answered request settles the compaction', async ($, on) => {
    const { seen } = world(on, { tokens: 110000, rows: () => conversation().rows, texts: { [sessionFile(ID, 'stats')]: awaitingFirst(3) } })
    await start($)
    expect((await $.tool.call({ tool: 'Read', file_path: '/x' })).context![0]).toContain(OVER)
    const first = RATE * inputTokens(conversation().rows.slice(3).find(r => r.message?.usage !== undefined)!.message.usage) // beyond the 3 rows the compaction wrote
    expect(JSON.parse(seen.writes[sessionFile(ID, 'stats')]!).segments[1]).toMatchObject({ first, removed: 5000 - first })
  })

  test('sends no nudge while the conversation has no two answered requests to size its messages by', async ($, on) => {
    const t = new Transcript()
    t.prompt('goal', 'm0001')
    t.call('Read', { file_path: '/a' }, { ref: 'm0002', output: 'AAA' })
    world(on, { tokens: 110000, rows: () => t.rows })
    await start($)
    expect((await $.tool.call({ tool: 'Read', file_path: '/x' })).context).toHaveLength(1)
  })

  test('under the max limit, sends no nudge however many results followed the prompt', async ($, on) => {
    world(on, { tokens: 60000, rows: () => conversation().rows })
    await start($)
    const counts = []
    for (let i = 0; i < 20; i++) counts.push((await $.tool.call({ tool: 'Read', file_path: '/x' })).context!.length)
    expect(counts).toEqual(Array(20).fill(1))
  })

  test('a context over the max only by what no compaction removes brings no nudge and holds no stop back', async ($, on) => {
    world(on, { tokens: 110000, rate: 1, rows: () => conversation().rows })
    await start($)
    expect((await $.tool.call({ tool: 'Read', file_path: '/x' })).context).toHaveLength(1)
    expect((await $.classic.Stop({ stop_hook_active: false })).block).toBeUndefined()
  })

  test('sends no nudge while a queued compression waits for the next request, which applies it', async ($, on) => {
    world(on, { tokens: 110000, rows: () => conversation().rows })
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0001' }])
    expect((await $.tool.call({ tool: 'Read', file_path: '/x' })).context).toHaveLength(1)
  })
})

describe('compress tool', () => {
  const range = (startId: string, endId: string) => [{ startId, endId }]

  test('queues a valid range and answers like DCP', async ($, on) => {
    world(on, { tokens: 100, rows: () => conversation().rows })
    await start($)
    const r = await compress($, range('m0001', 'm0003'))
    expect(r.result).toMatch(/^Queued 3 messages for compression\./)
    expect(r.context).toEqual(['<dcp-message-id>m0004</dcp-message-id>'])
  })

  test('an id that tags two messages is refused as the edge of a range and compressed inside one', async ($, on) => {
    const t = conversation()
    t.prompt('again', 'm0003')
    t.prompt('later', 'm0004')
    world(on, { tokens: 100, rows: () => t.rows })
    await start($)
    expect((await compress($, range('m0001', 'm0003'))).deny).toBe('endId m0003 tags 2 messages; use the ID just before or after it')
    expect((await compress($, range('m0001', 'm0004'))).result).toMatch(/^Queued 6 messages for compression\./)
  })

  test('denies an invalid range with the DCP error so the model can retry', async ($, on) => {
    world(on, { tokens: 100, rows: () => conversation().rows })
    await start($)
    const r = await compress($, range('m0003', 'm0002'))
    expect(r.deny).toBe('startId m0003 comes after endId m0002')
  })

  test('folds a later call into the queue: denies a partial overlap, skips a range already covered, replaces covered ranges', async ($, on) => {
    world(on, { tokens: 100, rows: () => conversation().rows })
    await start($)
    await compress($, range('m0001', 'm0002'))
    expect((await compress($, range('m0002', 'm0003'))).deny).toBe(
      'content[0] (m0002..m0003) partly overlaps m0001..m0002, queued by an earlier call and not applied yet. Cover all of m0001..m0002 to replace it, or none of it.',
    )
    expect((await compress($, range('m0002', 'm0002'))).result).toContain('m0002..m0002 skipped: it lies inside m0001..m0002, already queued')
    expect((await compress($, range('m0001', 'm0003'))).result).toContain('m0001..m0003 replaces m0001..m0002, queued earlier')
  })

  test('waits for the transcript to catch up before declaring an id unavailable', async ($, on) => {
    const t = conversation()
    const { clock } = world(on, { tokens: 100, rows: () => t.rows })
    await start($)
    const call = compress($, range('m0001', 'm0004'))
    await clock.advance(1000)
    t.call('Read', {}, { ref: 'm0004' })
    await clock.advance(1000)
    expect((await call).result).toContain('Queued')
  })

  test('denies an id that never appears after the attempts', async ($, on) => {
    const { clock } = world(on, { tokens: 100, rows: () => conversation().rows })
    await start($)
    const call = compress($, range('m0001', 'm0099'))
    await clock.advance(10_000)
    expect((await call).deny).toContain('endId m0099 is not in the current context')
  })
})

const measured = (before: number, first: number) =>
  recordFirstRequest(recordCompaction(emptyStats(), { before, estimated: 0, copied: 1, gone: [] }), { input_tokens: first, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 })

describe('mid-turn apply', () => {
  // the conversation as the transcript holds it once the compress call's result is written
  const before = () => {
    const t = new Transcript()
    t.prompt('goal', 'm0001')
    t.call('Read', { file_path: '/a' }, { ref: 'm0002', output: 'A'.repeat(400) })
    t.call('Bash', { command: 'ls' }, { ref: 'm0003', output: 'B'.repeat(400) })
    return t
  }
  const withCall = () => {
    const t = before()
    t.call(TOOL, { content: [] }, { id: COMPRESS_CALL, output: 'Queued' })
    return t
  }
  const aborted = ($: any) => $.turn.complete({ answer: '', durationMs: 1, isAborted: true, turnId: 'turn-1', reason: 'aborted' })
  const stop = ($: any) => $.session.stop({ isTurnRunning: true, source: 'user', via: 'terminal' })

  test('the request after a compress call stops the turn; its end compacts and continues the work with a prompt', async ($, on) => {
    const { clock, seen } = world(on, { tokens: 100, rows: () => withCall().rows })
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0003' }])
    expect(await step($)).toMatchObject({ answer: '', toolUses: [], stopReason: null })
    expect(seen.steps).toEqual([]) // no request was sent
    expect(seen.aborts).toEqual(['turn-1'])
    expect(seen.compactions).toEqual([]) // the transcript holds the turn's last results only once it ended
    await aborted($)
    expect(seen.compactions).toHaveLength(1)
    await clock.advance(1000)
    expect(seen.prompts).toEqual([CONTINUE_PROMPT])
    expect(seen.toasts).toEqual([])
    expect(seen.origins).toEqual([expect.objectContaining({ asUser: true })])
    expect(await step($, 2)).toMatchObject({ answer: 'model answer' }) // stopped once: the next request goes out
  })

  test('compacts at the turn end only once the transcript holds every call the turn ran, with its result', async ($, on) => {
    let rows = before().rows // the compress call and its result are not written yet
    const { clock, seen } = world(on, { tokens: 100, rows: () => rows })
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0003' }])
    await step($)
    const ending = aborted($)
    await clock.advance(500)
    expect(seen.compactions).toEqual([])
    rows = withCall().rows
    await clock.advance(500)
    await ending
    expect(seen.compactions).toHaveLength(1)
  })

  test('a prompt that arrives while the turn runs loses neither its compression nor the calls it ran', async ($, on) => {
    let rows = before().rows
    const { clock, seen } = world(on, { tokens: 100, rows: () => rows })
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0003' }])
    await submit($, 'and this too')
    await step($)
    expect(seen.aborts).toEqual(['turn-1'])
    const ending = aborted($)
    await clock.advance(500)
    expect(seen.compactions).toEqual([]) // it waits for the compress call's result
    rows = withCall().rows
    await clock.advance(500)
    await ending
    expect(seen.compactions).toHaveLength(1)
    await clock.advance(1000)
    expect(seen.prompts).toEqual(['and this too', CONTINUE_PROMPT])
  })

  test('a turn the user interrupts while dcp decides whether to stop it stays interrupted', async ($, on) => {
    const t = withCall()
    let reading: (() => Promise<unknown>) | undefined
    const { clock, seen } = world(on, {
      tokens: 100,
      rows: () => {
        const interrupt = reading
        reading = undefined
        if (interrupt) void interrupt()
        return t.rows
      },
    })
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0003' }])
    let ended: Promise<unknown> | undefined
    reading = () => (ended = aborted($))
    await step($)
    await ended
    expect(seen.aborts).toEqual([])
    t.text('all done') // the next turn's answer
    await complete($)
    await clock.advance(1000)
    expect(seen.prompts).toEqual([])
  })

  test('a turn that ends while the one before it still compacts waits for that compaction', async ($, on) => {
    let rows = before().rows
    const { clock, seen } = world(on, { tokens: 100, rows: () => rows })
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0003' }])
    await step($)
    const ending = aborted($)
    await $.turn.start({ turnId: 'turn-2', text: 'a notification' })
    const next = complete($, 'noted')
    await clock.advance(500)
    expect(seen.prompts).toEqual([])
    rows = withCall().rows
    await clock.advance(500)
    await Promise.all([ending, next])
    expect(seen.compactions).toHaveLength(1)
    await clock.advance(1000)
    expect(seen.prompts).toEqual([CONTINUE_PROMPT])
    expect(seen.toasts).toEqual([])
  })

  test('continues the work when the transcript never holds the results the compaction waits for', async ($, on) => {
    const { clock, seen } = world(on, { tokens: 100, rows: () => before().rows })
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0003' }])
    await step($)
    const ending = aborted($)
    await clock.advance(10000)
    await ending
    expect(seen.toasts.join('\n')).toContain('does not yet hold the results of')
    expect(seen.compactions).toEqual([])
    await clock.advance(1000)
    expect(seen.prompts).toEqual([CONTINUE_PROMPT])
  })

  test('compacts and continues the work when the statistics of the turn cannot be recorded', async ($, on) => {
    const texts = { [sessionFile(ID, 'stats')]: JSON.stringify(emptyStats()) }
    const { clock, seen, texts: files } = world(on, { tokens: 100, rows: () => withCall().rows, texts })
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0003' }])
    await step($)
    files.set(sessionFile(ID, 'stats'), '{"segm')
    await aborted($)
    expect(seen.toasts[0]).toContain('could not parse')
    expect(seen.compactions).toHaveLength(1)
    await clock.advance(1000)
    expect(seen.prompts).toEqual([CONTINUE_PROMPT])
  })

  const TURN_RUNS = '$.session.compact: a turn is running' // what the engine says when a message that waited started a turn first
  async function putOff($: any, on: On, isStartSeen = true) {
    const t = withCall()
    const w: World = { tokens: 100, rows: () => t.rows, skipCompaction: TURN_RUNS }
    const { clock, seen } = world(on, w)
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0003' }])
    await step($)
    const ending = aborted($)
    if (isStartSeen) await $.turn.start({ turnId: 'turn-2', text: 'a notification' })
    await ending
    await clock.advance(1000)
    expect(seen.prompts).toEqual([]) // the end of the turn that runs continues the work
    w.skipCompaction = undefined
    return { t, clock, seen }
  }

  test('a turn that started before the compaction could run compacts at its end, then the stopped work goes on, once', async ($, on) => {
    const { t, clock, seen } = await putOff($, on)
    t.text('noted')
    await complete($, 'noted')
    expect(seen.compactions).toHaveLength(1)
    await clock.advance(1000)
    expect(seen.prompts).toEqual([CONTINUE_PROMPT])
    await complete($, 'noted')
    await clock.advance(1000)
    expect(seen.prompts).toHaveLength(1)
  })

  test('a refusal tells of a turn whose start was not seen: no prompt is queued, as it would start a turn before the next compaction', async ($, on) => {
    const { t, clock, seen } = await putOff($, on, false)
    t.text('noted')
    await complete($, 'noted')
    expect(seen.compactions).toHaveLength(1)
    await clock.advance(1000)
    expect(seen.prompts).toEqual([CONTINUE_PROMPT])
  })

  test('a turn whose end other plugins still deal with gets no prompt from the turn before it, which would start a turn before the compaction', async ($, on) => {
    const t = withCall()
    const w: World = { tokens: 100, rows: () => t.rows, skipCompaction: TURN_RUNS }
    const { clock, seen } = world(on, w)
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0003' }])
    await step($)
    await aborted($)
    w.skipCompaction = undefined
    let release = () => {}
    w.completing = new Promise(resolve => (release = resolve))
    await step($)
    const ending = aborted($)
    await clock.advance(1000)
    expect(seen.prompts).toEqual([])
    release()
    await ending
    expect(seen.compactions).toHaveLength(1)
    await clock.advance(1000)
    expect(seen.prompts).toEqual([CONTINUE_PROMPT])
  })

  test('another plugin that throws at the turn end keeps neither the compaction nor the prompt from happening', async ($, on) => {
    const w: World = { tokens: 100, rows: () => withCall().rows }
    const { clock, seen } = world(on, w)
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0003' }])
    await step($)
    w.completing = Promise.reject(new Error('another plugin'))
    await expect(aborted($)).rejects.toThrow('another plugin')
    await clock.advance(1000)
    expect(seen.compactions).toHaveLength(1)
    expect(seen.prompts).toEqual([CONTINUE_PROMPT])
  })

  test('a turn that a waiting message starts during the compaction, its start held back until the turn end is dealt with, gets no prompt behind it; its end continues the work', async ($, on) => {
    const { clock, seen } = world(on, { tokens: 100, rows: () => withCall().rows })
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0003' }])
    await step($)
    await aborted($)
    expect(seen.compactions).toHaveLength(1)
    await $.turn.start({ turnId: 'turn-2', text: 'a teammate wrote' })
    await clock.advance(1000)
    expect(seen.prompts).toEqual([])
    await complete($)
    await clock.advance(1000)
    expect(seen.prompts).toEqual([CONTINUE_PROMPT])
  })

  test('the turn end does not wait for the prompt that continues the work, which enters only once the session is idle', async ($, on) => {
    const { clock, seen } = world(on, { tokens: 100, rows: () => withCall().rows, submitted: new Promise(() => {}) })
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0003' }])
    await step($)
    let isOver = false
    void aborted($).then(() => (isOver = true))
    await clock.advance(1000)
    expect(seen.prompts).toEqual([CONTINUE_PROMPT])
    expect(isOver).toBe(true)
  })

  test('that turn, interrupted by the user, ends the stopped work with it', async ($, on) => {
    const { clock, seen } = await putOff($, on)
    await stop($)
    await aborted($)
    await clock.advance(1000)
    expect(seen.prompts).toEqual([])
  })

  test('Esc during the compaction of a stopped turn ends its work without an error; the next turn end compacts', async ($, on) => {
    const t = withCall()
    const w: World = {
      tokens: 100,
      rows: () => t.rows,
      skipCompaction: async () => {
        await stop($)
        return 'Compaction canceled.'
      },
    }
    const { clock, seen } = world(on, w)
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0003' }])
    await step($)
    await aborted($)
    expect(seen.compactions).toEqual([])
    await clock.advance(1000)
    expect(seen.prompts).toEqual([])
    expect(seen.toasts).toEqual([])
    w.skipCompaction = undefined
    t.text('all done')
    await complete($)
    expect(seen.compactions).toHaveLength(1)
    expect(seen.prompts).toEqual([])
  })

  test('reports it when another plugin drops the prompt that continues the work', async ($, on) => {
    const { clock, seen } = world(on, { tokens: 100, rows: () => withCall().rows, failing: 'prompt dropped' })
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0003' }])
    await step($)
    await aborted($)
    await clock.advance(1000)
    expect(seen.toasts).toEqual(['dcp: another plugin dropped the prompt dcp submitted: not now'])
  })

  test('a refused compaction keeps the queue, says why and continues the work; the next turn end compacts', async ($, on) => {
    const t = withCall()
    const w: World = { tokens: 100, rows: () => t.rows, skipCompaction: 'another plugin vetoed it' }
    const { clock, seen } = world(on, w)
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0003' }])
    await step($)
    await aborted($)
    expect(seen.toasts).toEqual(['dcp: the compaction was refused, so the queued compressions wait for the next turn end: another plugin vetoed it'])
    await clock.advance(1000)
    expect(seen.prompts).toEqual([CONTINUE_PROMPT])
    w.skipCompaction = undefined
    t.text('all done') // the next turn's answer
    await complete($)
    expect(seen.compactions).toHaveLength(1)
  })

  test('after a refused compaction the next nudge waits for nudgeFrequency results, so the work is not stopped again at once', async ($, on) => {
    world(on, { tokens: 110000, rows: () => withCall().rows, skipCompaction: 'another plugin vetoed it' })
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0003' }])
    await step($)
    await aborted($)
    const contexts = []
    for (let i = 0; i < 5; i++) contexts.push((await $.tool.call({ tool: 'Read', file_path: '/x' })).context!)
    expect(contexts.map(c => c.length)).toEqual([1, 1, 1, 1, 2])
  })

  test('a queue the conversation no longer matches goes, saying why, instead of refusing every later turn end', async ($, on) => {
    const t = withCall()
    let lost = false
    const { seen } = world(on, { tokens: 100, rows: () => (lost ? t.rows.filter(r => !JSON.stringify(r).includes('m0003')) : t.rows) })
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0003' }])
    lost = true
    t.text('all done')
    await complete($)
    expect(seen.toasts.join('\n')).toContain('the queued compressions no longer match the conversation, so they were dropped; compress again: ')
    lost = false
    t.text('next answer')
    await complete($)
    expect(seen.compactions).toHaveLength(0)
  })

  test('sends the request as usual when the compaction would remove too little', async ($, on) => {
    const t = withCall()
    t.text('x'.repeat(20000))
    const { seen } = world(on, { tokens: 100, rows: () => t.rows })
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0001' }])
    expect(await step($)).toMatchObject({ answer: 'model answer' })
    expect(seen.aborts).toEqual([])
    expect(seen.writes[LOG]).toContain('compaction waits')
  })

  test('sends the request as usual before the conversation has two answered requests to measure its rate on', async ($, on) => {
    const t = new Transcript()
    t.prompt('goal', 'm0001')
    t.call('Read', { file_path: '/a' }, { ref: 'm0002', output: 'A'.repeat(4000) })
    const { seen } = world(on, { tokens: 100, rows: () => t.rows })
    await start($)
    await compress($, [{ startId: 'm0002', endId: 'm0002' }])
    await step($)
    expect(seen.aborts).toEqual([])
    expect(seen.writes[LOG]).toContain('of a conversation not sized yet')
  })

  test('leaves requests alone without a queued compression and in subagents', async ($, on) => {
    const { seen } = world(on, { tokens: 100, rows: () => withCall().rows })
    await start($)
    expect(await step($)).toMatchObject({ answer: 'model answer' })
    await compress($, [{ startId: 'm0001', endId: 'm0003' }])
    expect(await step($, 1, 'sub')).toMatchObject({ answer: 'model answer' })
    expect(seen.aborts).toEqual([])
  })
})

describe('turn.complete', () => {
  async function queued($: any, on: On, rowsOf = () => conversation().rows, extra: Partial<World> = {}) {
    const w = world(on, { tokens: 100, rows: rowsOf, ...extra })
    await start($)
    await compress($, [{ startId: 'm0002', endId: 'm0003' }])
    return w
  }

  const settlesFirst = { name: 'above', tier: 'prepend' as const, register(on: On) { on('turn.complete', (_$, e, next) => { void next(e).catch(() => undefined); return { text: e.answer } }) } }
  test('an abandoned turn end does not compact: the queue waits for the next turn end', { plugins: [settlesFirst] }, async ($, on) => {
    const { clock, seen } = await queued($, on)
    await complete($)
    await clock.settle() // dcp's hook runs on after the turn end settled above it
    expect(seen.compactions).toEqual([])
  })

  test('hands the compaction the range as an empty block, the strategies applied, and every other message with its handle', async ($, on) => {
    const t = conversation()
    t.call('Read', { file_path: '/a' }, { ref: 'm0004', output: 'AAA again' }) // duplicate of m0002's call, outside the range
    const { seen } = await queued($, on, () => t.rows, {})
    await complete($)
    const [out] = seen.compactions
    const uuids = t.rows.map(r => r.uuid)
    expect(out.map((m: any) => m.handle ?? m.text.split('\n')[0])).toEqual([uuids[0], '[Compressed conversation section]', uuids[8], uuids[9], uuids[10]])
    expect(out[1].text).toBe(`[Compressed conversation section]\n${tagLine('b1')}`)
    expect(seen.writes[LOG]).toContain('1 ranges compressed, 1 tool calls pruned') // the repeated Read
    expect(seen.writes[sessionFile(ID, 'queue')]).toBe('[]')
  })

  test('repairs what the compaction wrote, so a restart loads what the model saw: results under their kept calls, fresh message ids', async ($, on) => {
    const t = conversation()
    t.call('Bash', { command: 'pwd' }, { ref: 'm0004', output: 'here' }) // kept: its result row points at its call
    const { seen, transcript } = await queued($, on, () => t.rows, {})
    await complete($)
    const rows = transcript()
    const after = conversationOf(rows)
    const before = rows.slice(0, rows.findIndex(isBoundary))
    const result = after.find(r => r.type === 'user' && Array.isArray(r.message.content) && r.message.content[0].type === 'tool_result' && r.message.content[0].content === 'here')!
    const call = after.find(r => r.type === 'assistant' && r.message.content.some((b: any) => b.type === 'tool_use' && b.input.command === 'pwd'))!
    expect(result.parentUuid).toBe(call.uuid)
    const oldIds = new Set(before.filter(r => r.type === 'assistant').map(r => r.message.id))
    expect(after.filter(r => r.type === 'assistant').every(r => !oldIds.has(r.message.id))).toBe(true)
    expect(after.filter(r => r.type === 'assistant').every(r => r.message.id.length === 28)).toBe(true)
    expect(seen.patches.length).toBeGreaterThan(0)
  })

  test('reads on from the last boundary once a read found it, and the whole transcript again when that moved or the session is another', async ($, on) => {
    const t = conversation()
    const session = { id: ID }
    const { seen, transcript } = await queued($, on, () => t.rows, { session })
    expect(new Set(seen.reads)).toEqual(new Set([0]))
    await complete($)
    const rows = transcript()
    const boundaryAt = () => serializeTranscript(transcript().slice(0, transcript().findIndex(isBoundary))).length
    expect(rows.some(isBoundary)).toBe(true)
    const read = async () => {
      const before = seen.reads.length
      const result = await compress($, [{ startId: 'm0001', endId: 'b1' }])
      expect(result.result).toContain('Queued')
      return seen.reads.slice(before)
    }
    const at = boundaryAt()
    expect(new Set(await read())).toEqual(new Set([at]))
    t.rows.unshift({ type: 'summary', summary: 'x'.repeat(9999) })
    expect((await read()).slice(0, 2)).toEqual([at, 0])
    expect(seen.writes[LOG]).toContain(`reading the whole transcript: ${SRC} no longer holds the compaction boundary`)
    expect(seen.reading).toBe(0) // the child of the refused read is closed
    expect(new Set(await read())).toEqual(new Set([boundaryAt()]))
    session.id = 'someone-else'
    expect((await read())[0]).toBe(0)
  })

  test('repairs a row the session appended after the compaction too, and leaves one that needs no repair as written', async ($, on) => {
    const t = conversation()
    t.call('Bash', { command: 'pwd' }, { ref: 'm0004', output: 'here' })
    const oldId = t.rows.find(r => r.type === 'assistant')!.message.id
    const later = new Transcript()
    later.text('shares an old id', oldId)
    later.text('a new reply', 'msg_later_0000000000000000000')
    later.rows.forEach((r, i) => Object.assign(r, { uuid: `z00${i}`, parentUuid: i === 0 ? null : `z00${i - 1}` }))
    const { transcript } = await queued($, on, () => t.rows, { appended: later.rows })
    await complete($)
    const [shared, fresh] = transcript().slice(-2)
    expect(shared.message.id).not.toBe(oldId)
    expect({ ...shared, message: { ...shared.message, id: oldId } }).toEqual(later.rows[0])
    expect(fresh).toEqual(later.rows[1])
  })

  test('a transcript the repair cannot patch fails loudly, after the queue went with the compaction that applied it', async ($, on) => {
    const t = conversation()
    t.call('Bash', { command: 'pwd' }, { ref: 'm0004', output: 'here' })
    const { seen } = await queued($, on, () => t.rows, { writeExit: 1 })
    await complete($)
    expect(seen.toasts.at(-1)).toMatch(/^dcp: could not repair the transcript .+ at byte \d+: exit 1, full$/)
    expect(seen.writes[sessionFile(ID, 'queue')]).toBe('[]')
    const later = await ($.ui.render as any)({ surface: 'terminal', component: 'UserMessage', requestId: 'later', props: { text: 'x', isExpanded: false, origin: { kind: 'composer' } } })
    expect(later.props?.display).not.toBe('none')
  })

  test("leaves out the rows Claude Code hands no compaction (a Stop hook's feedback), dropping those in a range", async ($, on) => {
    const t = conversation()
    t.rows.push({ ...t.rows[0], uuid: 'u100', parentUuid: t.rows.at(-1)!.uuid, isMeta: true, message: { role: 'user', content: 'Stop hook feedback:\nEnd of turn.' } })
    t.text('fine')
    const { seen } = await queued($, on, () => t.rows, {})
    await complete($, 'fine')
    expect(seen.compactions).toHaveLength(1)
    expect(seen.compactions[0].map((m: any) => m.handle)).not.toContain('u100')
  })

  test('a failing compaction is skipped, so Claude Code does not summarize the conversation in its place, and the failure is reported', async ($, on) => {
    const t = conversation()
    const { seen } = await queued($, on, () => t.rows)
    t.rows.splice(4, 1) // the tag of m0002 gone: the queued range no longer matches the transcript
    await complete($)
    expect(seen.compactions).toEqual([])
    expect(seen.toasts[0]).toMatch(/^dcp: /)
  })

  const bigConversation = () => {
    const t = new Transcript()
    t.prompt('goal', 'm0001')
    t.call('Read', { file_path: '/a' }, { ref: 'm0002', output: 'A'.repeat(4000) })
    t.call('Bash', { command: 'ls' }, { ref: 'm0003', output: 'B'.repeat(4000) })
    t.text('all done')
    return t
  }

  test("the user's prompt outlives a second compaction over it, after the first built its message anew", async ($, on) => {
    const t = new Transcript()
    t.prompt('build X', 'm0001', 'human')
    t.rows.splice(1, 0, { type: 'attachment', uuid: 'env1', attachment: { type: 'environment' }, rendered: [] }) // supplied anew: its message is built anew
    t.call('Read', { file_path: '/a' }, { ref: 'm0002', output: 'A'.repeat(4000) })
    t.call('Bash', { command: 'ls' }, { ref: 'm0003', output: 'B'.repeat(4000) })
    t.text('all done')
    const { seen } = world(on, { tokens: 100, rows: () => t.rows })
    await start($)
    for (const [startId, endId] of [['m0002', 'm0003'], ['m0001', 'b1']]) {
      await ($ as any).command.run({ command: 'dcp-prune', args: '' })
      await compress($, [{ startId, endId }])
      await complete($)
    }
    expect(seen.compactions).toHaveLength(2)
    expect(seen.compactions[0]![0]).not.toHaveProperty('handle') // built anew
    expect(seen.compactions[1]![0]!.text).toContain('### User message m0001\nbuild X')
  })

  test('writes the outputs a range saves into dcp-outputs, named in its block', async ($, on) => {
    const t = bigConversation()
    const { seen } = world(on, { tokens: 100, rows: () => t.rows })
    await start($)
    await compress($, [{ startId: 'm0002', endId: 'm0003', save: ['m0003'] }])
    await complete($)
    const saved = `${PROJECTS}/-work-proj/dcp-outputs/${indexRows(t.rows).units.get('m0003')!.call!.id}.txt`
    expect(seen.shell[0]).toEqual(['mkdir', '-p', `${PROJECTS}/-work-proj/dcp-outputs`])
    expect(seen.writes[saved]).toBe('B'.repeat(4000))
    expect(seen.compactions[0].some((m: any) => m.text.includes(`### Saved output: Bash ls\n${saved}`))).toBe(true)
  })

  test('pins the saving, and toasts nothing', async ($, on) => {
    const { seen } = await queued($, on, () => bigConversation().rows)
    await complete($)
    expect(seen.toasts).toEqual([])
    expect(await hintTail($, seen)).toMatch(/^dcp: compressed ~\d\.\dM \(estimate\)$/)
    expect(`dcp: ${seen.writes[STATUS]}`).toBe(await hintTail($, seen))
    expect(seen.writes[LOG]).toMatch(/~\d\.\dM removed \(estimated; measured at the next reply\), cache rewrite ~[\d.]+[kM]?/)
  })

  test('a compaction waits, queue and all, until it removes the max less the min', async ($, on) => {
    const t = tailHeavy()
    const { seen } = world(on, { tokens: 100, rate: 100, rows: () => t.rows })
    await start($)
    await compress($, [{ startId: 'm0002', endId: 'm0002' }])
    await complete($)
    expect(seen.compactions).toEqual([])
    expect(seen.writes[LOG]).toMatch(/compaction waits: it would remove ~[\d.]+k? of ~2\d\d\.\dk \(runs over ~70\.0k, removing at least ~40\.0k\)/)
    expect(seen.asked).toBe(0) // Claude Code prints a line for each one it is asked for and a hook skips
    await compress($, [{ startId: 'm0003', endId: 'm0003' }])
    await complete($)
    expect(seen.compactions).toHaveLength(1)
  })

  test('a conversation under the max is not compacted, whatever share of it the queue would remove', async ($, on) => {
    const t = tailHeavy()
    const { seen } = world(on, { tokens: 100, rate: 30, rows: () => t.rows })
    await start($)
    await compress($, [{ startId: 'm0003', endId: 'm0003' }])
    await complete($)
    expect(seen.compactions).toEqual([])
    expect(seen.writes[LOG]).toContain('compaction waits')
  })

  test('a compaction /dcp-prune forces on a conversation with no rate yet is sized in characters', async ($, on) => {
    const t = new Transcript()
    t.prompt('goal '.repeat(400), 'm0001')
    t.text('all done')
    const { seen } = world(on, { tokens: 100, rows: () => t.rows })
    await start($)
    await ($ as any).command.run({ command: 'dcp-prune', args: '' })
    await compress($, [{ startId: 'm0001', endId: 'm0001' }])
    await complete($)
    expect(seen.writes[LOG]).toMatch(/, \d+ characters removed \(estimated;/)
    expect(await hintTail($, seen)).toMatch(/^dcp: compressed \d+ characters \(estimate\)$/)
    expect(JSON.parse(seen.writes[sessionFile(ID, 'stats')]!).segments.at(-1)).not.toHaveProperty('estimated')
  })

  const answered = (usage: Partial<TurnUsage>) => ({ type: 'assistant', uuid: 'new1', parentUuid: null, sessionId: 's', message: { id: 'new', role: 'assistant', content: [{ type: 'text', text: 'hi' }], usage } })
  const turnUsage = (over: Partial<TurnUsage> = {}): TurnUsage => ({ input_tokens: 5, output_tokens: 7, cache_read_input_tokens: 20, cache_creation_input_tokens: 30, ...over })

  test("the first reply after a compaction settles it from the API's count of its first request, and the total stays for later turns", async ($, on) => {
    const t = bigConversation()
    const zero = turnUsage({ input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 })
    const placeholder = { ...answered(zero), message: { id: 'synthetic', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: 'No response requested.' }], usage: zero } }
    const { seen } = world(on, { tokens: 100, rows: () => t.rows, appended: [placeholder, answered(turnUsage())] })
    await start($)
    await compress($, [{ startId: 'm0002', endId: 'm0003' }])
    await complete($)
    await complete($, 'anything', turnUsage())
    expect(await hintTail($, seen)).toBe('dcp: context 100 / 200.0k (0%) · saved 45 so far')
    expect((await ($ as any).command.run({ command: 'dcp-stats', args: '' })).text).toContain('compaction removed 45 of 100, its first request wrote 30 to the cache')
    await complete($, 'again', turnUsage())
    expect(await hintTail($, seen)).toBe('dcp: context 100 / 200.0k (0%) · saved 45 so far')
  })

  test('a counted reply with no answered request after the compaction is an error, not a guess', async ($, on) => {
    const { clock, seen } = await queued($, on, () => bigConversation().rows)
    await complete($)
    const done = complete($, 'anything', turnUsage())
    for (let i = 0; i < 10; i++) await clock.advance(500)
    await done
    expect(seen.toasts.at(-1)).toMatch(/^dcp: no answered request after the \d+ rows the compaction wrote$/)
  })

  test('with nothing queued, pins the real context size and the saving so far, per session', async ($, on) => {
    const { seen } = world(on, { tokens: 62300, rows: () => conversation().rows, texts: { [sessionFile(ID, 'stats')]: JSON.stringify(measured(5000, 2500)), [sessionFile('other', 'stats')]: JSON.stringify(measured(999999, 1)) } })
    await start($)
    await complete($)
    expect(await hintTail($, seen)).toBe('dcp: context 62.3k / 200.0k (31%) · saved 2.5k so far')
    expect(`dcp: ${seen.writes[STATUS]}`).toBe(await hintTail($, seen))
  })

  test('with nothing saved yet, shows 0', async ($, on) => {
    const { seen } = world(on, { tokens: 62300, rows: () => conversation().rows })
    await start($)
    await complete($)
    expect(await hintTail($, seen)).toBe('dcp: context 62.3k / 200.0k (31%) · saved 0 so far')
  })

  test('with nothing queued and no response yet, pins nothing', async ($, on) => {
    const { seen } = world(on, { rows: () => conversation().rows })
    await start($)
    await complete($)
    expect(await hintTail($, seen)).toBeUndefined()
    expect(seen.writes[STATUS]).toBeUndefined()
  })

  test("keeps each session's queue to itself", async ($, on) => {
    const session = { id: ID }
    const { seen } = await queued($, on, undefined, { session })
    session.id = 'someone-else'
    await complete($)
    expect(seen.compactions).toEqual([])
    session.id = ID
    await complete($)
    expect(seen.compactions).toHaveLength(1)
  })

  test('with nothing queued, does nothing', async ($, on) => {
    const { seen } = world(on, { tokens: 100, rows: () => conversation().rows })
    await start($)
    await complete($)
    expect(seen.compactions).toEqual([])
  })

  test('ignores turns that did not end in an answer and keeps the queue for the next one', async ($, on) => {
    const { seen } = await queued($, on)
    await $.turn.complete({ answer: '', durationMs: 1, isAborted: true, turnId: 't', reason: 'aborted' })
    expect(seen.compactions).toEqual([])
    await complete($)
    expect(seen.compactions).toHaveLength(1)
  })

  test('a transcript that never reaches the final answer fails loudly and does not compact', async ($, on) => {
    const { clock, seen } = await queued($, on)
    const run = complete($, 'an answer the transcript lacks')
    await clock.advance(10_000)
    await run
    expect(seen.toasts[0]).toContain('lags the session')
    expect(seen.compactions).toEqual([])
  })
})

describe('session.compact', () => {
  test('a compaction dcp asked for before it was reloaded is skipped, the queue kept, instead of summarized by Claude Code', async ($, on) => {
    const { seen } = world(on, { tokens: 100, rows: () => conversation().rows, texts: { '/world/compact-in.json': '[]' } })
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0003' }])
    const queued = seen.writes[sessionFile(ID, 'queue')]
    expect(await $.session.compact({ trigger: 'plugin', instructions: 'dcp: apply the queued compressions' } as any)).toEqual({ skip: 'dcp was reloaded while it compacted; the queue waits for the next turn end' })
    expect(seen.writes[sessionFile(ID, 'queue')]).toBe(queued)
  })

  test('a compaction dcp did not start (/compact, the engine\'s threshold) drops the queue, whose ranges it no longer matches', async ($, on) => {
    const { seen } = world(on, { tokens: 100, rows: () => conversation().rows })
    await start($)
    await compress($, [{ startId: 'm0002', endId: 'm0003' }])
    await $.session.compact({ trigger: 'manual' } as any)
    expect(seen.writes[sessionFile(ID, 'queue')]).toBe('[]')
  })

  test('a compaction dcp did not start leaves one that still waits for its first request unmeasured: its rows are gone', async ($, on) => {
    world(on, { tokens: 100, rows: () => conversation().rows, texts: { [sessionFile(ID, 'stats')]: awaitingFirst(100) } })
    await start($)
    await $.session.compact({ trigger: 'auto' } as any)
    await complete($, 'all done', { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 })
    expect((await ($ as any).command.run({ command: 'dcp-stats', args: '' })).text).toContain('2. 1 turn · 100 → 100 (peak 100) · compaction not measured: Claude Code compacted before its first request')
  })

  test("a subagent's compaction leaves the queue alone", async ($, on) => {
    const { seen } = world(on, { tokens: 100, rows: () => conversation().rows })
    await start($)
    await compress($, [{ startId: 'm0002', endId: 'm0003' }])
    await $.session.compact({ trigger: 'manual', agentId: 'sub' } as any)
    expect(JSON.parse(seen.writes[sessionFile(ID, 'queue')]!)).toHaveLength(1)
  })
})

const tailHeavy = () => {
  const t = new Transcript()
  t.prompt('goal', 'm0001')
  t.call('Read', { file_path: '/a' }, { ref: 'm0002', output: 'AAA' })
  t.call('Bash', { command: 'ls' }, { ref: 'm0003', output: 'B'.repeat(8000) })
  t.text('all done')
  return t
}

describe('/dcp-prune', () => {
  const prune = async ($: any, args = '') => ($ as any).command.run({ command: 'dcp-prune', args })

  test('is registered with a hint argument', async ($, on) => {
    const { seen } = world(on, { tokens: 100, rows: () => conversation().rows })
    await start($)
    expect(seen.commands).toContain('dcp-prune')
  })

  test('asks the model to compress, with the hint, and shows nothing itself', async ($, on) => {
    const { clock, seen } = world(on, { tokens: 100, rows: () => conversation().rows })
    await start($)
    expect(await prune($, ' the audit work ')).toEqual({})
    await clock.advance(1000)
    expect(seen.prompts).toEqual([expect.stringContaining('one mcp__dcp__compress call')])
    expect(seen.prompts[0]).toContain('Focus: the audit work')
    expect(seen.origins).toEqual([expect.objectContaining({ asUser: true })]) // read bare, without the engine's plugin frame
  })

  test('under the max limit without a hint, asks for no focus', async ($, on) => {
    const { clock, seen } = world(on, { tokens: 100000, rows: () => conversation().rows })
    await start($)
    await prune($)
    await clock.advance(1000)
    expect(seen.prompts[0]).not.toContain('Focus:')
  })

  test('reports a refused submit loudly and drops the request', async ($, on) => {
    const { clock, seen } = world(on, { tokens: 49000, rows: () => conversation().rows, failing: 'prompt.submit' })
    await start($)
    await prune($)
    await clock.advance(1000)
    expect(seen.toasts.at(-1)).toContain('prompt.submit')
  })

  test('its compression waits for the turn end instead of stopping the turn mid-way', async ($, on) => {
    const { seen } = world(on, { tokens: 100, rows: () => conversation().rows })
    await start($)
    await prune($)
    await compress($, [{ startId: 'm0001', endId: 'm0003' }])
    expect(await step($)).toMatchObject({ answer: 'model answer' })
    expect(seen.aborts).toEqual([])
  })

  test('compacts although it would remove less than the limits ask, once', async ($, on) => {
    const t = tailHeavy()
    const { clock, seen } = world(on, { tokens: 100, rate: 100, rows: () => t.rows })
    await start($)
    await prune($)
    await compress($, [{ startId: 'm0002', endId: 'm0002' }])
    await complete($)
    await clock.advance(1000)
    expect(seen.compactions).toHaveLength(1)
    expect(seen.writes[LOG]).not.toContain('compaction waits')
    await compress($, [{ startId: 'm0001', endId: 'm0001' }])
    await complete($)
    await clock.advance(1000)
    expect(seen.compactions).toHaveLength(1)
    expect(seen.writes[LOG]).toContain('compaction waits')
  })

  test('a prune that queued nothing does not make a later, smaller compress skip the check', async ($, on) => {
    const t = tailHeavy()
    const { clock, seen } = world(on, { tokens: 100, rate: 100, rows: () => t.rows })
    await start($)
    await prune($)
    await complete($)
    await compress($, [{ startId: 'm0002', endId: 'm0002' }])
    await complete($)
    await clock.advance(1000)
    expect(seen.compactions).toEqual([])
  })
})

describe('classic.Stop', () => {
  const stop = ($: any, extra = {}) => $.classic.Stop({ stop_hook_active: false, ...extra })
  async function toolTurn($: any, on: On, tokens: number | undefined, texts?: Record<string, string>, held?: string) {
    const w = world(on, { tokens, rows: () => conversation().rows, texts, held })
    await start($)
    await $.tool.call({ tool: 'Read', file_path: '/x' })
    return { ...w, held }
  }

  test('a compress made after the hold-back compacts at the turn end: the turn is not stopped, nothing is asked to continue', async ($, on) => {
    const { clock, seen } = await toolTurn($, on, 110000)
    await stop($)
    await compress($, [{ startId: 'm0001', endId: 'm0003' }])
    expect(await step($)).toMatchObject({ answer: 'model answer' })
    expect(seen.aborts).toEqual([])
    await complete($)
    await clock.advance(1000)
    expect(seen.compactions).toHaveLength(1)
    expect(seen.prompts).toEqual([])
  })

  test('over the max limit, holds the stop back with how much to drop and the ranges to choose from', async ($, on) => {
    await toolTurn($, on, 150001)
    const { block } = await stop($)
    expect(block).toMatch(/^End of turn\. The conversation is over its limit at ~[\d.]+k: call mcp__dcp__compress once, dropping at least ~/)
    expect(block).toContain('- m0001..m0003 ')
    expect(block).toContain(AFTER_CALL)
  })

  test('leaves a stop alone that another hook holds back for work of its own', async ($, on) => {
    const { held } = await toolTurn($, on, 150001, undefined, 'fix the build')
    expect((await stop($)).block).toBe(held)
    await compress($, [{ startId: 'm0001', endId: 'm0003' }])
    expect(await step($)).toMatchObject({ answer: '' }) // the turn has work left, so its compression is applied mid-way
  })

  test('at the max limit, lets the stop through', async ($, on) => {
    await toolTurn($, on, 70000)
    expect((await stop($)).block).toBeUndefined()
  })

  test('lets the stop through while the conversation has no two answered requests to size its messages by', async ($, on) => {
    const t = new Transcript()
    t.prompt('goal', 'm0001')
    t.call('Read', { file_path: '/a' }, { ref: 'm0002', output: 'AAA' })
    const { seen } = world(on, { tokens: 110000, rows: () => t.rows })
    await start($)
    await $.tool.call({ tool: 'Read', file_path: '/x' })
    expect((await stop($)).block).toBeUndefined()
    expect(seen.toasts).toEqual([])
  })

  test('lets the stop through while the engine still counts the old session: the last compaction has not seen its first request', async ($, on) => {
    await toolTurn($, on, 160000, { [sessionFile(ID, 'stats')]: awaitingFirst(100) })
    expect((await stop($)).block).toBeUndefined()
  })

  test('asks again on a later prompt although an earlier compression still waits in the queue', async ($, on) => {
    await toolTurn($, on, 110000)
    await compress($, [{ startId: 'm0001', endId: 'm0003' }])
    expect((await stop($)).block).toBeUndefined()
    await $.turn.complete({ answer: '', durationMs: 1, isAborted: true, turnId: 't', reason: 'aborted' })
    await submit($)
    await $.tool.call({ tool: 'Read', file_path: '/x' })
    expect((await stop($)).block).toContain(OVER)
  })

  test('lets the stop through when the hook already held it back once', async ($, on) => {
    await toolTurn($, on, 110000)
    expect((await stop($, { stop_hook_active: true })).block).toBeUndefined()
  })

  test('lets the stop through when nothing was compressible: no tool result since the prompt, under the min limit', async ($, on) => {
    world(on, { tokens: 20000, rows: () => conversation().rows })
    await start($)
    await submit($)
    expect((await stop($)).block).toBeUndefined()
  })

  test('lets the stop through when the model has already queued a compression this turn', async ($, on) => {
    await toolTurn($, on, 110000)
    await compress($, [{ startId: 'm0001', endId: 'm0003' }])
    expect((await stop($)).block).toBeUndefined()
  })

  test('lets the stop through before any response gave a real token figure', async ($, on) => {
    await toolTurn($, on, undefined)
    expect((await stop($)).block).toBeUndefined()
  })

  const settlesFirst = { name: 'above', tier: 'prepend' as const, register(on: On) { on('classic.Stop', (_$, e, next) => { void next(e).catch(() => undefined); return {} }) } }
  test('an abandoned stop reads no transcript: over the max limit, it is not held back', { plugins: [settlesFirst] }, async ($, on) => {
    const { clock, seen } = await toolTurn($, on, 110000)
    const before = seen.reads.length
    await stop($)
    await clock.settle() // dcp's hook runs on after the stop settled above it
    expect(seen.reads.length).toBe(before)
  })

  test('reports a failure to read the transcript, and the stop goes through', async ($, on) => {
    const w: World = { tokens: 110000, rows: () => conversation().rows }
    const { seen } = world(on, w)
    await start($)
    await $.tool.call({ tool: 'Read', file_path: '/x' })
    w.readExit = 2
    expect((await stop($)).block).toBeUndefined()
    expect(seen.toasts.at(-1)).toContain('dcp: could not read the whole transcript')
  })
})

describe('ui.render ToolUse and ToolResult', () => {
  for (const component of ['ToolUse', 'ToolResult'] as const) {
    test(`${component}: draws no compress call that went through; a failed one, an expanded one and another tool's as they are`, async ($, on) => {
      const { seen } = world(on, { rows: () => [] })
      const draw = (tool: string, over = {}) => ($.ui.render as any)({ surface: 'terminal', component, requestId: 'toolu_1', props: { tool_use_id: 'toolu_1', tool, input: {}, output: 'Queued', isErrored: false, isExpanded: false, isRunning: false, isInterrupted: false, ...over } })
      expect(await draw(TOOL)).toMatchObject({ props: { display: 'none' } })
      expect(seen.rendered).toEqual([])
      await draw(TOOL, { isErrored: true })
      await draw(TOOL, { isExpanded: true })
      await draw('Read')
      expect(seen.rendered).toHaveLength(3)
    })
  }
})

describe('ui.render AssistantMessage', () => {
  test('draws no one-word reply to a compress call, and every other text', async ($, on) => {
    const { seen } = world(on, { rows: () => [] })
    const draw = (text: string) => ($.ui.render as any)({ surface: 'terminal', component: 'AssistantMessage', requestId: 'a1', props: { text, isFirstOfReply: true } })
    for (const reply of [COMPRESS_REPLY, `${COMPRESS_REPLY}.\n`]) expect(await draw(reply)).toMatchObject({ props: { display: 'none' } })
    expect(seen.rendered).toEqual([])
    await draw('Compressed') // may answer a question of the user's
    expect(seen.rendered.map(p => p.text)).toEqual(['Compressed'])
  })
})

describe('ui.render Spinner', () => {
  test('stands under a screen of blank rows while a compaction runs, in a terminal that scrolls', async ($, on) => {
    const t = conversation()
    const draw = (isFullscreen: boolean) => ($.ui.render as any)({ surface: 'terminal', component: 'Spinner', requestId: 'spinner', viewport: { columns: 80, rows: 24, isFullscreen }, props: { word: 'Compacting', message: null, suffix: '…', mode: 'requesting' } })
    const drawn: any[] = []
    const compacting = async () => void drawn.push(await draw(false), await draw(true))
    const { seen } = world(on, { tokens: 100, rows: () => t.rows, compacting })
    await start($)
    await compress($, [{ startId: 'm0002', endId: 'm0003' }])
    await complete($)
    expect(seen.compactions).toHaveLength(1)
    expect(drawn[0].children[0]).toMatchObject({ type: 'Box', props: { height: 24 }, children: [] })
    const plain = await draw(false)
    expect(drawn[0].children[1]).toEqual(plain)
    expect(drawn[1]).toEqual(plain)
  })
})

describe('ui.render UserMessage', () => {
  const render = ($: any, text: string, isExpanded = false, kind = 'unclassified') =>
    $.ui.render({ surface: 'terminal', component: 'UserMessage', requestId: 'u1', props: { text, origin: { kind }, isExpanded } })
  const injected = '<system-reminder>\nauto mode\n</system-reminder>\n<dcp-system-reminder>\nContinue.\n</dcp-system-reminder>\n<dcp-message-id>m0016</dcp-message-id>'

  test('draws nothing for a message that only holds reminders and an id, and the rest of one that says more', async ($, on) => {
    const { seen } = world(on, { rows: () => [] })
    await start($)
    expect(await render($, injected)).toMatchObject({ type: 'Box', props: { display: 'none' }, children: [] })
    await render($, `the ask\n${injected}`)
    expect(seen.rendered.map(p => p.text)).toEqual(['the ask'])
  })

  test('draws no copy of the messages a compaction wrote, whatever its id says of the block, and all of them when expanded', async ($, on) => {
    const t = conversation()
    t.call('Read', { file_path: '/b' }, { id: 'toolu_kept', output: 'CCC' })
    t.text('all done')
    t.rows.push({ type: 'attachment', uuid: 'waiting', attachment: { type: 'queued_command', prompt: 'and that' }, rendered: [] }) // typed while the last call ran
    const { seen, transcript } = world(on, { tokens: 100, rows: () => t.rows, appended: [{ type: 'user', uuid: 'later', message: { role: 'user', content: 'x' } }, { type: 'attachment', uuid: 'later-file', attachment: { type: 'queued_command' }, rendered: [] }] })
    await start($)
    await compress($, [{ startId: 'm0002', endId: 'm0003' }])
    await complete($)
    const copy = conversationOf(transcript()).find(r => r.type === 'assistant')!.uuid
    const waiting = conversationOf(transcript()).find(r => r.attachment?.prompt === 'and that')!.uuid
    expect(waiting).not.toBe('waiting')
    const draw = (component: string, requestId: string, isExpanded = false) => ($.ui.render as any)({ surface: 'terminal', component, requestId, props: { text: 'x', isExpanded, origin: { kind: 'unclassified' } } })
    for (const [component, id] of [['AssistantMessage', copy], ['ToolGroup', `collapsed-${copy}`], ['UserMessage', copy], ['UserMessage', waiting], ['ToolUse', 'toolu_kept'], ['ToolResult', 'toolu_kept']]) expect(await draw(component!, id!)).toMatchObject({ props: { display: 'none' } })
    expect(seen.rendered.filter(p => p.text === 'x')).toEqual([])
    await draw('UserMessage', copy, true)
    await draw('AssistantMessage', 'another')
    await draw('UserMessage', 'later-file')
    expect(seen.rendered.filter(p => p.text === 'x')).toHaveLength(3)
    await $.session.load({ id: ID }) // resumed in the same process: nothing stands above the copies
    await draw('AssistantMessage', copy)
    expect(seen.rendered.filter(p => p.text === 'x')).toHaveLength(4)
  })

  test('keeps the conversation drawn in fullscreen while its copies are written, and draws each tool call, which stands there under its copy\'s id', async ($, on) => {
    const t = conversation()
    const draw = async (component: string, requestId: string) => (await ($.ui.render as any)({ surface: 'terminal', component, requestId, viewport: { columns: 80, rows: 24, isFullscreen: true }, props: component === 'ToolGroup' ? { calls: [], isExpanded: false } : { text: 'x', origin: { kind: 'unclassified' } } })).props?.display !== 'none'
    const during: boolean[] = []
    const compacting = async () => void during.push(await draw('AssistantMessage', 'original'), await draw('AssistantMessage', 'copy'), await draw('ToolGroup', 'collapsed-copy'))
    const { transcript } = world(on, { tokens: 100, rows: () => t.rows, compacting })
    await start($)
    await draw('AssistantMessage', 'original')
    await compress($, [{ startId: 'm0002', endId: 'm0003' }])
    await complete($)
    expect(during).toEqual([true, false, true])
    const copy = conversationOf(transcript()).find(r => r.type === 'assistant')!.uuid
    expect([await draw('AssistantMessage', 'original'), await draw('AssistantMessage', copy), await draw('ToolGroup', `collapsed-${copy}`)]).toEqual([true, false, true])
  })

  test('draws reminders when expanded, and those in a prompt the user sent, whose words they are', async ($, on) => {
    const { seen } = world(on, { rows: () => [] })
    await start($)
    await render($, injected, true)
    await render($, injected, false, 'composer')
    expect(seen.rendered.map(p => p.text)).toEqual([injected, injected])
  })

  test('folds a compressed block to one dim line naming it and its size', async ($, on) => {
    world(on, { rows: () => [] })
    await start($)
    const tree = await render($, `[Compressed conversation section]\n${'x'.repeat(4000)}\n\n<dcp-message-id>b7</dcp-message-id>`)
    expect(tree).toMatchObject({ type: 'Box', props: { flexDirection: 'column', gap: 1 }, children: [{ type: 'Text', props: { dimColor: true }, children: ['b7 · compressed conversation section · 4.1k chars (ctrl+o to expand)'] }] })
  })

  test('draws the messages a folded block keeps under its line as they were said, the agent\'s as markdown, and not the tool outputs it keeps', async ($, on) => {
    world(on, { rows: () => [] })
    await start($)
    const kept = '[Kept verbatim]\n### User message m0001\nask **this**\n\n### Tool: Task\nREPORT\n\n### AI message\n**answer**\n\\### Tool: quoted'
    const tree = await render($, `[Compressed conversation section]\nS\n\n${kept}\n\n<dcp-message-id>b7</dcp-message-id>`)
    expect(tree.children.slice(1)).toEqual([
      { type: 'Text', props: { dimColor: true }, children: ['> ask **this**'] },
      { type: 'Markdown', props: { text: '**answer**\n### Tool: quoted' } },
    ])
  })

  test('draws a block in full when expanded, and other messages as they are', async ($, on) => {
    const { seen } = world(on, { rows: () => [] })
    await start($)
    await render($, '[Compressed conversation section]\nx\n\n<dcp-message-id>b7</dcp-message-id>', true)
    await render($, 'hello')
    expect(seen.rendered.map(p => p.text)).toEqual(['[Compressed conversation section]\nx\n\n<dcp-message-id>b7</dcp-message-id>', 'hello'])
  })
})
