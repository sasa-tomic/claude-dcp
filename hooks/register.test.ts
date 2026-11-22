import { describe, expect, test as withoutDispatcher } from 'claude-code/testing'
import type { On } from 'claude-code'

import { test, COMPRESS_CALL, CWD, HOME, ID, LOG, OLD, PROJECTS, SRC, STATUS, TOOL, clones, complete, compress, hintTail, conversation, sessionFile, start, step, submit, world } from './world.fixture'
import type { World } from './world.fixture'
import { indexRows } from './model'
import { AFTER_CALL, MERGE_HINT } from './prompts'
import { emptyStats, recordFirstRequest, recordFork, type TurnUsage } from './stats'
import { Transcript } from './rows.fixture'
import { parseTranscript, serializeTranscript } from './transcript'

describe('session.start', () => {
  for (const isInteractive of [true, false]) withoutDispatcher(`refuses to activate without dcp-dispatcher (${isInteractive ? 'interactive' : 'DCP_HEADLESS=1'})`, async ($, on) => {
    const { seen } = world(on, { rows: () => conversation().rows, env: { DCP_HEADLESS: '1' } })
    await start($, isInteractive)
    expect(seen.toasts).toHaveLength(1)
    expect(seen.toasts[0]).toMatch(/^dcp: dcp-dispatcher startup check failed: .+; see README\.md#install$/)
    expect(seen.writes[LOG]).toContain(`ERROR ${seen.toasts[0]}`)
    expect(seen.tools).toEqual([])
    expect(seen.commands).toEqual([])
    expect((await submit($)).context).toBeUndefined()
    await step($)
    expect(seen.aborts).toEqual([])
  })

  withoutDispatcher('refuses activation when the dispatcher reports a pending failure', { plugins: [{ name: 'dcp-dispatcher', register(on) {
    on('engine.create', async (_$, e, next) => {
      const beneath = await next(e)
      const dcpDispatch = { resume: async () => {}, failure: async () => 'dispatch unavailable' }
      return { ...beneath, dcpDispatch }
    })
  } }] }, async ($, on) => {
    const { seen } = world(on, { rows: () => conversation().rows })
    await start($)
    expect(seen.toasts[0]).toBe('dcp: dcp-dispatcher startup check failed: dispatch unavailable; see README.md#install')
    expect(seen.tools).toEqual([])
  })

  test('registers the compress tool with the DCP description, schema and its schema in the tool list', async ($, on) => {
    const { seen } = world(on, { rows: () => conversation().rows })
    await start($)
    const [spec] = seen.tools
    expect(spec.name).toBe('compress')
    expect(spec.isDeferred).toBe(false)
    expect(spec.description.startsWith('Replace spans of the conversation with summaries.')).toBe(true)
    expect(spec.inputSchema.required).toEqual(['topic', 'content'])
    expect(spec.inputSchema.properties.content.items.required).toEqual(['startId', 'endId'])
  })

  test('a headless run (-p, SDK) gets no tool, system prompt, id tag or stop hold-back unless DCP_HEADLESS=1', async ($, on) => {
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

  test('DCP_HEADLESS=1 makes a headless run use dcp as an interactive one does', async ($, on) => {
    const { seen } = world(on, { rows: () => conversation().rows, env: { DCP_HEADLESS: '1' } })
    await start($, false)
    expect(seen.tools.map((t: any) => t.name)).toEqual(['compress'])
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

  test('starts numbering at 1 for a session without a transcript yet', async ($, on) => {
    const { seen } = world(on, { rows: () => [], exists: false })
    await start($)
    expect(await submit($)).toMatchObject({ text: 'hi', context: ['<dcp-message-id>m0001</dcp-message-id>'] })
    expect(seen.writes[LOG]).toContain('no transcript for session old-id yet: numbering messages from 1')
  })
})

describe('the session files', () => {
  test('at session start deletes the files of sessions with no transcript, live or archived, and keeps the rest', async ($, on) => {
    const kept = [sessionFile(ID, 'stats'), sessionFile(OLD, 'queue'), `${HOME}/.claude/dcp-status-${OLD}`]
    const gone = [sessionFile('gone-id', 'stats'), sessionFile('gone-id', 'queue'), `${HOME}/.claude/dcp-status-gone-id`]
    const { seen } = world(on, { rows: () => conversation().rows, archived: { [OLD]: { ageDays: 1 } }, texts: Object.fromEntries([...kept, ...gone, `${HOME}/.claude/settings.json`].map(p => [p, '[]'])) })
    await start($)
    expect(seen.shell).toEqual([['rm', '-rf', '--', ...gone.slice(2), ...gone.slice(0, 2)]])
    expect(seen.writes[LOG]).toContain('deleted 3 file(s) of sessions without a transcript')
  })

  test('a fork that switched deletes the queue of the session it replaced and keeps the stats it had, for a restore', async ($, on) => {
    const { clock, seen } = world(on, { tokens: 100, rows: () => conversation().rows, session: { id: ID, switchOnResume: true } })
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0003', summary: 'GOAL: did the thing' }])
    expect(JSON.parse(seen.writes[sessionFile(ID, 'queue')]!)).toHaveLength(1)
    await complete($)
    await clock.advance(1000)
    const to = seen.resumes[0]!.replace('resume ', '')
    expect(JSON.parse(seen.writes[sessionFile(to, 'stats')]!).segments).toHaveLength(2)
    expect(seen.shell).toContainEqual(['rm', '-rf', '--', STATUS, sessionFile(ID, 'queue')])
    expect(seen.shell.flat()).not.toContain(sessionFile(ID, 'stats'))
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
    expect(context![0]).toContain('CRITICAL: the context is over the maximum limit.')
  })

  test('follows the transcript when Claude Code moves it to another project folder mid-session', async ($, on) => {
    const w: World = { tokens: 110000, rows: () => conversation().rows }
    const { seen } = world(on, w)
    await start($)
    await $.tool.call({ tool: 'Read', file_path: '/x' })
    w.folder = '-work-proj--claude-worktrees-wt'
    expect((await $.classic.Stop({ stop_hook_active: false })).block).toContain('context over max')
    expect(seen.toasts).toEqual([])
  })

  test('looks in USERPROFILE on Windows, as Claude Code does, not in HOME', async ($, on) => {
    world(on, { tokens: 110000, rows: () => conversation().rows, env: { OS: 'Windows_NT', USERPROFILE: HOME, HOME: '/c/Users/u', SystemRoot: 'C:\\Windows' } })
    await start($)
    const { context } = await $.tool.call({ tool: 'Read', file_path: '/x' })
    expect(context![0]).toContain('CRITICAL: the context is over the maximum limit.')
  })

  test('looks in CLAUDE_CONFIG_DIR when it is set, as Claude Code does', async ($, on) => {
    world(on, { tokens: 110000, rows: () => conversation().rows, env: { CLAUDE_CONFIG_DIR: `${HOME}/.claude`, HOME: '/elsewhere' } })
    await start($)
    const { context } = await $.tool.call({ tool: 'Read', file_path: '/x' })
    expect(context![0]).toContain('CRITICAL: the context is over the maximum limit.')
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
    const r = await $.tool.call({ tool: TOOL, topic: 'T', content: [], agentId: 'sub' } as any)
    expect(r.deny).toBe("mcp__dcp__compress is for the main conversation only; a subagent's messages carry no ids.")
  })

  test('over the max limit, sends the emergency nudge first and then every nudgeFrequency results', async ($, on) => {
    world(on, { tokens: 110000, rows: () => conversation().rows })
    await start($)
    const contexts = []
    for (let i = 0; i < 6; i++) contexts.push((await $.tool.call({ tool: 'Read', file_path: '/x' })).context!)
    expect(contexts.map(c => c.length)).toEqual([2, 1, 1, 1, 1, 2])
    expect(contexts[0][0]).toContain('CRITICAL: the context is over the maximum limit.')
    expect(contexts[0][0]).toContain('You MUST call mcp__dcp__compress now')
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
  // the engine kills what a hook starts for an abandoned call, so reading the transcript then fails (`$.process.spawn(grep) aborted`)
  test('an abandoned call reads no transcript: over the max limit, its nudge is not computed', { plugins: [settlesFirst] }, async ($, on) => {
    const { clock, seen } = world(on, { tokens: 110000, rows: () => conversation().rows })
    await start($)
    const before = seen.reads.length
    await $.tool.call({ tool: 'Read', file_path: '/x' })
    await clock.settle() // dcp's hook runs on after the call settled above it
    expect(seen.reads.length).toBe(before)
  })

  test('sends no nudge while the engine still counts the old session: the last fork has not seen its first request', async ($, on) => {
    world(on, { tokens: 110000, rows: () => conversation().rows, texts: { [sessionFile(ID, 'stats')]: JSON.stringify(recordFork(emptyStats(), { before: 1, estimated: 1, copied: 1, gone: [] })) } })
    await start($)
    expect((await $.tool.call({ tool: 'Read', file_path: '/x' })).context).toHaveLength(1)
  })

  test('sends no nudge while the conversation has no two answered requests to size its messages by', async ($, on) => {
    const t = new Transcript()
    t.prompt('goal', 'm0001')
    t.call('Read', { file_path: '/a' }, { ref: 'm0002', output: 'AAA' })
    world(on, { tokens: 110000, rows: () => t.rows })
    await start($)
    expect((await $.tool.call({ tool: 'Read', file_path: '/x' })).context).toHaveLength(1)
  })

  test('between the limits, sends the iteration nudge from the 15th result of a turn on, every nudgeFrequency results', async ($, on) => {
    world(on, { tokens: 70000, rows: () => conversation().rows })
    await start($)
    const contexts = []
    for (let i = 0; i < 20; i++) contexts.push((await $.tool.call({ tool: 'Read', file_path: '/x' })).context!)
    expect(contexts.map(c => c.length)).toEqual([...Array(14).fill(1), 2, 1, 1, 1, 1, 2])
    expect(contexts[14][0]).toContain('working for a while since the last user message')
    await submit($)
    expect((await $.tool.call({ tool: 'Read', file_path: '/x' })).context).toHaveLength(1)
  })

  test('under the min limit, sends no nudge however many results followed the prompt', async ($, on) => {
    world(on, { tokens: 40000, rows: () => conversation().rows })
    await start($)
    const counts = []
    for (let i = 0; i < 20; i++) counts.push((await $.tool.call({ tool: 'Read', file_path: '/x' })).context!.length)
    expect(counts).toEqual(Array(20).fill(1))
  })

  test('sends no nudge while a queued compression waits for the next request, which applies it', async ($, on) => {
    world(on, { tokens: 110000, rows: () => conversation().rows })
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0001', summary: 'S' }])
    expect((await $.tool.call({ tool: 'Read', file_path: '/x' })).context).toHaveLength(1)
  })
})

describe('compress tool', () => {
  const summary = (startId: string, endId: string) => [{ startId, endId, summary: 'did the thing' }]

  test('queues a valid range and answers like DCP', async ($, on) => {
    world(on, { tokens: 100, rows: () => conversation().rows })
    await start($)
    const r = await compress($, summary('m0001', 'm0003'))
    expect(r.result).toMatch(/^Queued 3 messages for compression\./)
    expect(r.context).toEqual(['<dcp-message-id>m0004</dcp-message-id>'])
  })

  test('under the min limit, denies a summary longer than a stub so nothing is paraphrased', async ($, on) => {
    world(on, { tokens: 49000, rows: () => conversation().rows })
    await start($)
    const r = await compress($, [{ startId: 'm0001', endId: 'm0003', summary: 'x'.repeat(301) }])
    expect(r.deny).toBe('Context is 49.0k, under the 50000 limit: summaries must be stubs of about 200 characters, 300 at most (what was dropped and why). m0001..m0003 has 301.')
    expect((await compress($, [{ startId: 'm0001', endId: 'm0003', summary: 'x'.repeat(300) }])).result).toContain('Queued')
    expect((await compress($, [{ startId: 'm0001', endId: 'm0003' }])).result).toContain('Queued')
  })

  test('under the min limit, denies a range over a block, whose summary its stub would replace', async ($, on) => {
    const t = new Transcript()
    t.block(1, 'earlier work')
    t.prompt('goal', 'm0001')
    t.call('Bash', { command: 'ls' }, { ref: 'm0002' })
    world(on, { tokens: 49000, rows: () => t.rows })
    await start($)
    expect((await compress($, [{ startId: 'b1', endId: 'm0002', summary: 'stub' }])).deny).toBe(
      'Context is 49.0k, under the 50000 limit: blocks can be merged only above it, so ranges must not cover them. b1..m0002 covers b1.',
    )
    expect((await compress($, [{ startId: 'm0001', endId: 'm0002', summary: 'stub' }])).result).toContain('Queued')
  })

  test('from the min limit up, accepts a full summary', async ($, on) => {
    world(on, { tokens: 50000, rows: () => conversation().rows })
    await start($)
    expect((await compress($, [{ startId: 'm0001', endId: 'm0003', summary: 'x'.repeat(5000) }])).result).toContain('Queued')
  })

  test('denies a compress in a transcript where one id tags two messages, with the cause, instead of failing the hook', async ($, on) => {
    const t = conversation()
    t.prompt('again', 'm0003')
    world(on, { tokens: 100, rows: () => t.rows })
    await start($)
    expect((await compress($, summary('m0001', 'm0002'))).deny).toMatch(/^message id m0003 appears at rows \d+ and \d+: two Claude Code processes/)
  })

  test('denies an invalid range with the DCP error so the model can retry', async ($, on) => {
    world(on, { tokens: 100, rows: () => conversation().rows })
    await start($)
    const r = await compress($, summary('m0003', 'm0002'))
    expect(r.deny).toBe('startId m0003 comes after endId m0002')
  })

  test('folds a later call into the queue: denies a partial overlap, skips a range already covered, replaces covered ranges', async ($, on) => {
    world(on, { tokens: 100, rows: () => conversation().rows })
    await start($)
    await compress($, summary('m0001', 'm0002'))
    expect((await compress($, summary('m0002', 'm0003'))).deny).toBe(
      'content[0] (m0002..m0003) partly overlaps m0001..m0002, queued by an earlier call and not applied yet. Cover all of m0001..m0002 to replace it, or none of it.',
    )
    expect((await compress($, summary('m0002', 'm0002'))).result).toContain('m0002..m0002 skipped: it lies inside m0001..m0002, already queued')
    expect((await compress($, summary('m0001', 'm0003'))).result).toContain('m0001..m0003 replaces m0001..m0002, queued earlier')
  })

  test('waits for the transcript to catch up before declaring an id unavailable', async ($, on) => {
    const t = conversation()
    const { clock } = world(on, { tokens: 100, rows: () => t.rows })
    await start($)
    const call = compress($, summary('m0001', 'm0004'))
    await clock.advance(1000)
    t.call('Read', {}, { ref: 'm0004' })
    await clock.advance(1000)
    expect((await call).result).toContain('Queued')
  })

  test('denies an id that never appears after the attempts', async ($, on) => {
    const { clock } = world(on, { tokens: 100, rows: () => conversation().rows })
    await start($)
    const call = compress($, summary('m0001', 'm0099'))
    await clock.advance(10_000)
    expect((await call).deny).toContain('endId m0099 is not in the current context')
  })
})

const measured = (before: number, first: number) =>
  recordFirstRequest(recordFork(emptyStats(), { before, estimated: 0, copied: 1, gone: [] }), { input_tokens: first, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 })

describe('mid-turn apply', () => {
  // the conversation as the transcript holds it once the compress call's result is written
  const withCall = () => {
    const t = conversation()
    t.call(TOOL, { topic: 'T', content: [] }, { id: COMPRESS_CALL, output: 'Queued' })
    return t
  }
  const aborted = ($: any) => $.turn.complete({ answer: '', durationMs: 1, isAborted: true, turnId: 'turn-1', reason: 'aborted' })

  test('the request after a compress call stops the turn; its end forks, switches and continues the work in the fork', async ($, on) => {
    const session = { id: ID, switchOnResume: true }
    const { clock, seen } = world(on, { tokens: 100, rows: () => withCall().rows, session })
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0003', summary: 'GOAL: did the thing' }])
    expect(await step($)).toMatchObject({ answer: '', toolUses: [], stopReason: null })
    expect(seen.steps).toEqual([]) // no request was sent in the old session
    expect(seen.aborts).toEqual(['turn-1'])
    expect(clones(seen)).toEqual([]) // the transcript holds the turn's last results only once it ended
    await aborted($)
    expect(clones(seen)).toEqual([]) // no snapshot exists before the idle-time command runs
    await clock.advance(1000)
    expect(clones(seen)).toHaveLength(1)
    expect(seen.resumes).toEqual([`resume ${session.id}`])
    expect(seen.prompts).toEqual([expect.stringMatching(/^<dcp-system-reminder>\nCompressions applied \(~\d+ removed\)/)])
    expect(seen.origins).toEqual([expect.objectContaining({ asUser: true })])
    expect(await step($, 2)).toMatchObject({ answer: 'model answer' }) // stopped once: the next request goes out
  })

  test('a turn stopped again in the fork forks once the fork holds the calls of that turn alone', async ($, on) => {
    const session = { id: ID, switchOnResume: true }
    const again = new Transcript() // what the fork's own turn writes into it
    again.call('Read', { file_path: '/b' }, { id: 'toolu_b', ref: 'm0004', output: 'C'.repeat(4000) })
    again.call(TOOL, { topic: 'T', content: [] }, { id: 'toolu_again', output: 'Queued' })
    const { clock, seen } = world(on, { tokens: 100, rows: () => withCall().rows, session, appended: again.rows })
    await start($)
    await $.tool.call({ tool: 'Read', file_path: '/a', tool_use_id: 'toolu_3' }) // the call m0002 holds, which the fork compresses away
    await compress($, [{ startId: 'm0001', endId: 'm0003', summary: 'GOAL: did the thing' }])
    await step($)
    await aborted($)
    await clock.advance(1000)
    await $.turn.start({ text: '', turnId: 'turn-2' }) // the continue prompt's turn; dcp's own submit reaches none of its hooks
    await $.tool.call({ tool: 'Read', file_path: '/b', tool_use_id: 'toolu_b' })
    await $.tool.call({ tool: TOOL, topic: 'T', content: [{ startId: 'm0004', endId: 'm0004', summary: 'S' }], tool_use_id: 'toolu_again' })
    await step($, 2)
    const ending = aborted($)
    for (let i = 0; i < 10; i++) await clock.advance(500)
    await ending
    expect(seen.toasts.filter(t => t.includes('lags'))).toEqual([])
    expect(clones(seen)).toHaveLength(2)
  })

  test('forks at the turn end only once the transcript holds every call the turn ran, with its result', async ($, on) => {
    let rows = conversation().rows // the compress call and its result are not written yet
    const { clock, seen } = world(on, { tokens: 100, rows: () => rows })
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0003', summary: 'S' }])
    await step($)
    const ending = aborted($)
    await clock.advance(500)
    expect(clones(seen)).toEqual([])
    rows = withCall().rows
    await clock.advance(500)
    await ending
    expect(clones(seen)).toHaveLength(1)
  })

  test('keeps the queue when the switch fails, so the next turn end forks again', async ($, on) => {
    const { clock, seen } = world(on, { tokens: 100, rows: () => withCall().rows })
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0003', summary: 'S' }])
    await step($)
    await aborted($)
    await clock.advance(1000)
    expect(seen.toasts).toEqual([expect.stringContaining('did not happen')])
    expect(seen.prompts).toEqual([])
    await complete($)
    await clock.advance(1000)
    expect(clones(seen)).toHaveLength(2)
  })

  test('copies an intervening completed turn instead of resuming an earlier snapshot', async ($, on) => {
    const t = withCall()
    const session = { id: ID, switchOnResume: true }
    const { clock, seen } = world(on, { tokens: 100, rows: () => t.rows, session })
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0003', summary: 'S' }])
    await step($)
    await aborted($)
    expect(clones(seen)).toEqual([])
    await $.turn.start({ text: 'a scheduled task', turnId: 'turn-2' })
    t.text('INTERVENING_WORK_MUST_SURVIVE')
    await complete($, 'INTERVENING_WORK_MUST_SURVIVE')
    // The later completed turn adds context; the pending request still forces its already-stopped switch.
    await clock.advance(1000)
    expect(clones(seen)).toHaveLength(1)
    expect(seen.writes[clones(seen)[0]!]).toContain('INTERVENING_WORK_MUST_SURVIVE')
    expect(seen.resumes).toEqual([`resume ${session.id}`])
    expect(seen.prompts).toEqual([]) // the later turn finished naturally
  })

  test('keeps the fork when a turn starts in it while the resume call has not returned yet', async ($, on) => {
    const session = { id: ID, switchOnResume: true }
    const { clock, seen } = world(on, { tokens: 100, rows: () => withCall().rows, session, duringResume: () => $.turn.start({ text: 'a scheduled task', turnId: 'turn-2' }) })
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0003', summary: 'S' }])
    await step($)
    await aborted($)
    await clock.advance(1000)
    const fork = clones(seen)[0]!.split('/').pop()!.replace('.jsonl', '')
    expect(seen.resumes).toEqual([`resume ${fork}`])
    expect(session.id).toBe(fork)
    expect(seen.shell.flat()).not.toContain(clones(seen)[0])
    expect(seen.prompts).toHaveLength(1) // the continue prompt
    expect(seen.writes[LOG]).toContain(`now in ${fork}`)
  })

  test('refuses the switch if another turn starts during the idle-time check', async ($, on) => {
    const session = { id: ID, switchOnResume: true }
    const w: World = { tokens: 100, rows: () => withCall().rows, session }
    const { clock, seen } = world(on, w)
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0003', summary: 'S' }])
    await step($)
    await aborted($)
    w.duringId = async () => {
      w.duringId = undefined
      await $.turn.start({ text: 'a task notification', turnId: 'turn-2' })
    }
    await clock.advance(1000)
    expect(seen.resumes).toEqual([])
    expect(clones(seen)).toEqual([])
    expect(session.id).toBe(ID)
    expect(seen.toasts).toContainEqual(expect.stringContaining('refused'))
    expect(seen.prompts).toEqual([])
  })

  test('lets a resume that is not the pending fork through untouched', async ($, on) => {
    const session = { id: ID, switchOnResume: true }
    const { seen } = world(on, { tokens: 100, rows: () => withCall().rows, session })
    await start($)
    await $.turn.start({ text: 'a turn', turnId: 'turn-2' })
    await $.command.run({ command: 'resume', args: OLD, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
    expect(seen.resumes).toEqual([`resume ${OLD}`])
  })

  test('makes no second fork of a session while the switch to the first is pending', async ($, on) => {
    const { clock, seen } = world(on, { tokens: 100, rows: () => withCall().rows })
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0003', summary: 'S' }])
    await step($)
    await aborted($)
    await compress($, [{ startId: 'm0001', endId: 'm0003', summary: 'S2' }])
    expect(await step($, 2)).toMatchObject({ answer: 'model answer' }) // not stopped: there is no fork to stop for
    await complete($)
    expect(clones(seen)).toHaveLength(0)
    await clock.advance(1000)
    expect(clones(seen)).toHaveLength(1)
    expect(seen.writes[clones(seen)[0]!]).toContain('S2')
    await complete($)
    await clock.advance(1000)
    expect(clones(seen)).toHaveLength(2) // the switch failed in this world, so the queue forks again
  })

  test('sends the request as usual while a subagent works, leaving the compression to the turn end', async ($, on) => {
    const { seen } = world(on, { tokens: 100, rows: () => withCall().rows, agents: [{ id: 'a', status: 'running' }] })
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0003', summary: 'S' }])
    expect(await step($)).toMatchObject({ answer: 'model answer' })
    expect(seen.aborts).toEqual([])
  })

  test('the compress answer says a working subagent blocks it', async ($, on) => {
    world(on, { tokens: 100, rows: () => withCall().rows, agents: [{ id: 'a', status: 'running' }] })
    await start($)
    const r = await compress($, [{ startId: 'm0001', endId: 'm0003', summary: 'S' }])
    expect(r.result).toContain('cannot execute until all subagents finish')
  })

  test('sends the request as usual when the fork would not pay for its cache rewrite', async ($, on) => {
    const t = withCall()
    t.text('x'.repeat(20000))
    const { seen } = world(on, { tokens: 100, rows: () => t.rows })
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0001', summary: 'S' }])
    expect(await step($)).toMatchObject({ answer: 'model answer' })
    expect(seen.aborts).toEqual([])
    expect(seen.writes[LOG]).toContain('fork waits')
  })

  test('stops for a fork that pays before the conversation has two answered requests to measure its rate on', async ($, on) => {
    const t = new Transcript()
    t.prompt('goal', 'm0001')
    t.call('Read', { file_path: '/a' }, { ref: 'm0002', output: 'A'.repeat(4000) })
    const { seen } = world(on, { tokens: 100, rows: () => t.rows })
    await start($)
    await compress($, [{ startId: 'm0002', endId: 'm0002', summary: 'S' }])
    await step($)
    expect(seen.aborts).toHaveLength(1)
  })

  test('leaves requests alone without a queued compression and in subagents', async ($, on) => {
    const { seen } = world(on, { tokens: 100, rows: () => withCall().rows })
    await start($)
    expect(await step($)).toMatchObject({ answer: 'model answer' })
    await compress($, [{ startId: 'm0001', endId: 'm0003', summary: 'S' }])
    expect(await step($, 1, 'sub')).toMatchObject({ answer: 'model answer' })
    expect(seen.aborts).toEqual([])
  })
})

describe('turn.complete', () => {
  async function queued($: any, on: On, rowsOf = () => conversation().rows, session?: { id: string; switchOnResume?: boolean }) {
    const w = world(on, { tokens: 100, rows: rowsOf, session })
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0003', summary: 'GOAL: did the thing' }])
    return w
  }

  const settlesFirst = { name: 'above', tier: 'prepend' as const, register(on: On) { on('turn.complete', (_$, e, next) => { void next(e).catch(() => undefined); return { text: e.answer } }) } }
  test('an abandoned turn end does not fork: the queue waits for the next turn end', { plugins: [settlesFirst] }, async ($, on) => {
    const { clock, seen } = await queued($, on)
    await complete($)
    await clock.settle() // dcp's hook runs on after the turn end settled above it
    expect(clones(seen)).toEqual([])
    expect(seen.resumes).toEqual([])
  })

  test('forks the transcript with the range replaced by its summary, strategies applied, and resumes it', async ($, on) => {
    const t = conversation()
    t.call('Read', { file_path: '/a' }, { ref: 'm0004', output: 'AAA again' }) // duplicate of m0002's call, outside the range
    const { clock, seen } = await queued($, on, () => t.rows)
    await complete($)
    await clock.advance(1000)
    const [path] = clones(seen)
    const forkId = path.split('/').pop()!.replace('.jsonl', '')
    const rows = parseTranscript(seen.writes[path], path)
    expect(clones(seen)).toHaveLength(1)
    expect(rows[0].message.content).toContain('[Compressed conversation section]\nGOAL: did the thing')
    expect(indexRows(rows).blocks.has(1)).toBe(true)
    expect(rows.every((r: any) => r.sessionId === forkId)).toBe(true)
    expect(seen.resumes).toEqual([`resume ${forkId}`])
    expect(seen.writes[LOG]).toContain('1 ranges compressed, 1 tool calls pruned')
  })

  const bigConversation = () => {
    const t = new Transcript()
    t.prompt('goal', 'm0001')
    t.call('Read', { file_path: '/a' }, { ref: 'm0002', output: 'A'.repeat(4000) })
    t.call('Bash', { command: 'ls' }, { ref: 'm0003', output: 'B'.repeat(4000) })
    t.text('all done')
    return t
  }

  test('writes the outputs a range saves into dcp-outputs before the fork, which keeps their paths', async ($, on) => {
    const t = bigConversation()
    const { clock, seen } = world(on, { tokens: 100, rows: () => t.rows })
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0003', summary: 'GOAL', save: ['m0003'] }])
    await complete($)
    await clock.advance(1000)
    const saved = `${PROJECTS}/-work-proj/dcp-outputs/${indexRows(t.rows).units.get('m0003')!.call!.id}.txt`
    expect(seen.shell[0]).toEqual(['mkdir', '-p', `${PROJECTS}/-work-proj/dcp-outputs`])
    expect(seen.writes[saved]).toBe('B'.repeat(4000))
    expect(Object.keys(seen.writes).indexOf(saved)).toBeLessThan(Object.keys(seen.writes).indexOf(clones(seen)[0]))
    expect(seen.writes[clones(seen)[0]]).toContain(`### Saved output: Bash ls\\n${saved}`)
  })

  test('after the switch, toasts the saving and pins it for the new session, not before', async ($, on) => {
    const t = bigConversation()
    const session = { id: ID, switchOnResume: true }
    const { clock, seen } = await queued($, on, () => t.rows, session)
    await complete($)
    expect(seen.toasts).toEqual([])
    expect(await hintTail($, seen)).not.toMatch(/compressed/)
    await clock.advance(1000)
    expect(seen.toasts).toHaveLength(1)
    expect(seen.toasts[0]).toMatch(/^dcp: compressed 1 range\(s\), pruned 0 tool call\(s\): ~2\.\dk removed \(estimated; measured at the next reply\)$/)
    expect(await hintTail($, seen)).toMatch(/^dcp: compressed ~2\.\dk \(estimate\)$/)
    expect(session.id).not.toBe(ID)
    expect(`dcp: ${seen.writes[`${HOME}/.claude/dcp-status-${session.id}`]}`).toBe(await hintTail($, seen))
    expect(seen.writes[LOG]).toMatch(/~2\.\dk removed \(estimated; measured at the next reply\), cache rewrite ~\d+/)
  })


  test('a fork that would remove far less than it makes the cache rewrite waits, queue and all', async ($, on) => {
    const t = tailHeavy()
    const { clock, seen } = world(on, { tokens: 100, rows: () => t.rows })
    await start($)
    await compress($, [{ startId: 'm0002', endId: 'm0002', summary: 'read' }])
    await complete($)
    await clock.advance(1000)
    expect(clones(seen)).toEqual([])
    expect(seen.resumes).toEqual([])
    expect(seen.writes[LOG]).toMatch(/fork waits: it would remove ~\d+ and make the cache rewrite ~2\.\dk \(minRemovedShare 0\.5\)/)
    await compress($, [{ startId: 'm0003', endId: 'm0003', summary: 'listing' }])
    await complete($)
    await clock.advance(1000)
    expect(clones(seen)).toHaveLength(1)
  })

  test('a fork of a conversation with no rate to turn characters into tokens yet is made and sized in characters', async ($, on) => {
    const t = new Transcript()
    t.prompt('goal '.repeat(400), 'm0001')
    t.text('all done')
    const session = { id: ID, switchOnResume: true }
    const { clock, seen } = world(on, { tokens: 100, rows: () => t.rows, session })
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0001', summary: 'goal' }])
    await complete($)
    await clock.advance(1000)
    expect(session.id).not.toBe(ID)
    expect(seen.toasts[0]).toMatch(/: \d+ characters removed \(estimated; measured at the next reply\)$/)
    expect(await hintTail($, seen)).toMatch(/^dcp: compressed \d+ characters \(estimate\)$/)
    expect(JSON.parse(seen.writes[sessionFile(session.id, 'stats')]!).segments.at(-1)).not.toHaveProperty('estimated')
  })

  test('a fork over the max limit is made however little it removes', async ($, on) => {
    const t = tailHeavy()
    const { clock, seen } = world(on, { tokens: 110000, rows: () => t.rows })
    await start($)
    await compress($, [{ startId: 'm0002', endId: 'm0002', summary: 'read' }])
    await complete($)
    await clock.advance(1000)
    expect(clones(seen)).toHaveLength(1)
  })

  test('puts the unsent draft back in the prompt box once the switch happened, not before', async ($, on) => {
    const session = { id: ID, switchOnResume: true }
    const { clock, seen } = world(on, { tokens: 100, rows: () => conversation().rows, session, draft: 'half-typed message' })
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0003', summary: 'done' }])
    await complete($)
    expect(seen.fills).toEqual([])
    await clock.advance(1000)
    expect(seen.fills).toEqual(['half-typed message'])
  })

  test('does not overwrite a newer draft entered while resume runs', async ($, on) => {
    const session = { id: ID, switchOnResume: true }
    const w: World = { tokens: 100, rows: () => conversation().rows, session, draft: 'earlier draft' }
    w.duringResume = () => { w.draft = 'newer draft' }
    const { clock, seen } = world(on, w)
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0003', summary: 'done' }])
    await complete($)
    await clock.advance(1000)
    expect(seen.fills).toEqual([])
    expect(w.draft).toBe('newer draft')
    expect(seen.toasts).toContainEqual(expect.stringContaining('earlier draft'))
  })

  test('leaves the box alone when there was no draft', async ($, on) => {
    const session = { id: ID, switchOnResume: true }
    const { clock, seen } = world(on, { tokens: 100, rows: () => conversation().rows, session })
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0003', summary: 'done' }])
    await complete($)
    await clock.advance(1000)
    expect(seen.fills).toEqual([])
  })

  test('reports loudly, with the draft, when the box does not take it back', async ($, on) => {
    const session = { id: ID, switchOnResume: true }
    const { clock, seen } = world(on, { tokens: 100, rows: () => conversation().rows, session, draft: 'half-typed message', fillRefusal: 'dialog' })
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0003', summary: 'done' }])
    await complete($)
    await clock.advance(1000)
    expect(seen.toasts.at(-1)).toBe('dcp: could not put the unsent draft back after the switch (refused by a hook); it was: half-typed message')
  })

  test('reports growth when the summary is larger than what it replaces', async ($, on) => {
    const session = { id: ID, switchOnResume: true }
    const { clock, seen } = world(on, { tokens: 110000, rows: () => conversation().rows, session })
    await start($)
    await compress($, [{ startId: 'm0002', endId: 'm0002', summary: 'verbose '.repeat(500) }])
    await complete($)
    await clock.advance(1000)
    expect(seen.toasts[0]).toMatch(/: ~\d+ added \(estimated/)
  })

  const answered = (usage: Partial<TurnUsage>) => ({ type: 'assistant', uuid: 'new1', parentUuid: null, sessionId: 's', message: { id: 'new', role: 'assistant', content: [{ type: 'text', text: 'hi' }], usage } })
  const turnUsage = (over: Partial<TurnUsage> = {}): TurnUsage => ({ input_tokens: 5, output_tokens: 7, cache_read_input_tokens: 20, cache_creation_input_tokens: 30, ...over })

  test("the first reply after the switch settles the fork from the API's count of its first request, and the total stays for later turns", async ($, on) => {
    const t = bigConversation()
    const session = { id: ID, switchOnResume: true }
    const placeholder = { ...answered(turnUsage({ input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 })), message: { id: 'synthetic', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: 'No response requested.' }], usage: turnUsage({ input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }) } }
    const w = world(on, { tokens: 100, rows: () => t.rows, session, appended: [placeholder, answered(turnUsage())] })
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0003', summary: 'GOAL: did the thing' }])
    await complete($)
    await w.clock.advance(1000)
    await complete($, 'anything', turnUsage())
    expect(await hintTail($, w.seen)).toBe('dcp: context 100 / 200.0k (0%) · saved 45 so far')
    expect((await ($ as any).command.run({ command: 'dcp-stats', args: '' })).text).toContain('fork removed 45 of 100, its first request wrote 30 to the cache')
    await complete($, 'again', turnUsage())
    expect(await hintTail($, w.seen)).toBe('dcp: context 100 / 200.0k (0%) · saved 45 so far')
  })

  test('a counted reply with no answered request in the forked transcript is an error, not a guess', async ($, on) => {
    const t = bigConversation()
    const session = { id: ID, switchOnResume: true }
    const w = world(on, { tokens: 100, rows: () => t.rows, session })
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0003', summary: 'GOAL: did the thing' }])
    await complete($)
    await w.clock.advance(1000)
    const done = complete($, 'anything', turnUsage())
    for (let i = 0; i < 10; i++) await w.clock.advance(500)
    await done
    expect(w.seen.toasts.at(-1)).toMatch(/^dcp: no answered request after the \d+ rows the fork copied$/)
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

  test('logs a switch that happened', async ($, on) => {
    const { clock, seen } = await queued($, on, undefined, { id: ID, switchOnResume: true })
    await complete($)
    await clock.advance(1000)
    expect(seen.writes[LOG]).toMatch(/now in [0-9a-f-]{36}, forked from old-id/)
    expect(seen.toasts.filter(t => t.includes('did not happen'))).toEqual([])
  })

  test('reports a resume that left the session where it was', async ($, on) => {
    const { clock, seen } = await queued($, on)
    await complete($)
    await clock.advance(1000)
    expect(seen.toasts.at(-1)).toMatch(/^dcp: switch to [0-9a-f-]{36} did not happen; session is old-id$/)
  })

  test("keeps each session's queue to itself", async ($, on) => {
    const session = { id: ID }
    const { clock, seen } = await queued($, on, undefined, session)
    session.id = 'someone-else'
    await complete($)
    await clock.advance(1000)
    expect(clones(seen)).toEqual([])
    expect(seen.resumes).toEqual([])
    session.id = ID
    await complete($)
    await clock.advance(1000)
    expect(clones(seen)).toHaveLength(1)
  })

  test('with nothing queued, does nothing', async ($, on) => {
    const { clock, seen } = world(on, { tokens: 100, rows: () => conversation().rows })
    await start($)
    await complete($)
    await clock.advance(1000)
    expect(clones(seen)).toEqual([])
    expect(seen.resumes).toEqual([])
  })

  for (const status of ['pending', 'running', 'waiting'] as const) {
    test(`holds the queue while a subagent is ${status}, and forks once none is`, async ($, on) => {
      const w: World = { tokens: 100, rows: () => conversation().rows, agents: [{ id: 'sub', status }] }
      const { clock, seen } = world(on, w)
      await start($)
      await compress($, [{ startId: 'm0001', endId: 'm0003', summary: 'GOAL: did the thing' }])
      await complete($)
      await clock.advance(1000)
      expect(clones(seen)).toEqual([])
      w.agents = [{ id: 'sub', status: 'completed' }]
      await complete($)
      await clock.advance(1000)
      expect(clones(seen)).toHaveLength(1)
    })
  }

  test('forks while the only agents are idle or ended', async ($, on) => {
    const w: World = { tokens: 100, rows: () => conversation().rows, agents: ['idle', 'completed', 'failed', 'killed'].map((status, i) => ({ id: `a${i}`, status: status as any })) }
    const { clock, seen } = world(on, w)
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0003', summary: 'GOAL: did the thing' }])
    await complete($)
    await clock.advance(1000)
    expect(clones(seen)).toHaveLength(1)
  })

  test('ignores turns that did not end in an answer and keeps the queue for the next one', async ($, on) => {
    const { clock, seen } = await queued($, on)
    await $.turn.complete({ answer: '', durationMs: 1, isAborted: true, turnId: 't', reason: 'aborted' })
    expect(clones(seen)).toEqual([])
    await complete($)
    await clock.advance(1000)
    expect(clones(seen)).toHaveLength(1)
  })

  test('a transcript that never reaches the final answer fails loudly and does not switch', async ($, on) => {
    const { clock, seen } = await queued($, on)
    const run = complete($, 'an answer the transcript lacks')
    await clock.advance(10_000)
    await run
    expect(seen.toasts[0]).toContain('lags the session')
    expect(seen.resumes).toEqual([])
    expect(clones(seen)).toEqual([])
  })
  test('a fork that cannot be written fails loudly and does not switch', async ($, on) => {
    const w: World = { tokens: 100, rows: () => conversation().rows }
    const { clock, seen } = world(on, w)
    await start($)
    await compress($, [{ startId: 'm0001', endId: 'm0003', summary: 'GOAL: did the thing' }])
    w.writeExit = 1
    await complete($)
    await clock.advance(1000)
    expect(seen.toasts[0]).toContain('could not write the transcript')
    expect(seen.resumes).toEqual([])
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

  test('asks the model to compress, with the hint, and says so', async ($, on) => {
    const { clock, seen } = world(on, { tokens: 100, rows: () => conversation().rows })
    await start($)
    expect((await prune($, ' the audit work ')).text).toBe('Asked the model to compress closed work.')
    await clock.advance(1000)
    expect(seen.prompts).toEqual([expect.stringContaining('one mcp__dcp__compress call')])
    expect(seen.prompts[0]).toContain('Focus: the audit work')
    expect(seen.origins).toEqual([expect.objectContaining({ asUser: true })]) // read bare, without the engine's plugin frame
  })

  test('over the max limit without a hint, asks to merge all older blocks; a given hint or a context under the max keeps its own focus', async ($, on) => {
    const { clock, seen } = world(on, { tokens: 100001, rows: () => conversation().rows })
    await start($)
    await prune($)
    await clock.advance(1000)
    expect(seen.prompts[0]).toContain(`Focus: ${MERGE_HINT}`)
    await complete($)
    await prune($, 'the audit work')
    await clock.advance(1000)
    expect(seen.prompts[1]).toContain('Focus: the audit work')
    expect(seen.prompts[1]).not.toContain(MERGE_HINT)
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
    expect((await compress($, [{ startId: 'm0001', endId: 'm0001', summary: 'x'.repeat(500) }])).deny).toContain('summaries must be stubs')
  })

  test('lets a full summary through under the min limit, which the stub rule would deny, and only until its turn ends', async ($, on) => {
    const { clock } = world(on, { tokens: 49000, rows: () => conversation().rows })
    await start($)
    await prune($)
    expect((await compress($, [{ startId: 'm0001', endId: 'm0001', summary: 'x'.repeat(500) }])).result).toContain('Queued')
    await complete($)
    await clock.advance(1000)
    expect((await compress($, [{ startId: 'm0003', endId: 'm0003', summary: 'x'.repeat(500) }])).deny).toContain('summaries must be stubs')
  })

  test('its compression waits for the turn end instead of stopping the turn mid-way', async ($, on) => {
    const { seen } = world(on, { tokens: 100, rows: () => conversation().rows })
    await start($)
    await prune($)
    await compress($, [{ startId: 'm0001', endId: 'm0003', summary: 'S' }])
    expect(await step($)).toMatchObject({ answer: 'model answer' })
    expect(seen.aborts).toEqual([])
  })

  test('forks although it would remove far less than it makes the cache rewrite, once', async ($, on) => {
    const t = tailHeavy()
    const { clock, seen } = world(on, { tokens: 100, rows: () => t.rows })
    await start($)
    await prune($)
    await compress($, [{ startId: 'm0002', endId: 'm0002', summary: 'read' }])
    await complete($)
    await clock.advance(1000)
    expect(clones(seen)).toHaveLength(1)
    expect(seen.writes[LOG]).not.toContain('fork waits')
    await compress($, [{ startId: 'm0002', endId: 'm0002', summary: 'read again' }])
    await complete($)
    await clock.advance(1000)
    expect(clones(seen)).toHaveLength(1)
    expect(seen.writes[LOG]).toContain('fork waits')
  })

  test('a prune that queued nothing does not make a later, smaller compress skip the check', async ($, on) => {
    const t = tailHeavy()
    const { clock, seen } = world(on, { tokens: 100, rows: () => t.rows })
    await start($)
    await prune($)
    await complete($)
    await compress($, [{ startId: 'm0002', endId: 'm0002', summary: 'read' }])
    await complete($)
    await clock.advance(1000)
    expect(clones(seen)).toEqual([])
  })
})

describe('classic.Stop', () => {
  const stop = ($: any, extra = {}) => $.classic.Stop({ stop_hook_active: false, ...extra })
  async function toolTurn($: any, on: On, tokens: number | undefined, texts?: Record<string, string>) {
    const w = world(on, { tokens, rows: () => conversation().rows, texts })
    await start($)
    await $.tool.call({ tool: 'Read', file_path: '/x' })
    return w
  }

  test('under the min limit, holds the stop back once with the drop prompt: ranges without summaries, no paraphrase', async ($, on) => {
    await toolTurn($, on, 30000)
    const { block } = await stop($)
    expect(block).toContain('DROP')
    expect(block).toContain('no summary')
    expect(block).toContain('mcp__dcp__compress')
    expect(block).toContain('- m0001..m0003 ')
    expect(block).toContain(AFTER_CALL)
    expect(block).not.toContain('verbatim')
    expect(block).not.toContain('context over max')
  })

  test('a compress made after the hold-back forks at the turn end: the turn is not stopped, nothing is asked to continue', async ($, on) => {
    const { clock, seen } = await toolTurn($, on, 30000)
    await stop($)
    await compress($, [{ startId: 'm0001', endId: 'm0003', summary: 'S' }])
    expect(await step($)).toMatchObject({ answer: 'model answer' })
    expect(seen.aborts).toEqual([])
    await complete($)
    await clock.advance(1000)
    expect(clones(seen)).toHaveLength(1)
    expect(seen.prompts).toEqual([])
  })

  test('from the min limit up, asks to compress and merge the largest chunks', async ($, on) => {
    await toolTurn($, on, 50000)
    const { block } = await stop($)
    expect(block).toContain('context over min')
    expect(block).toContain('dead stretches without a summary')
    expect(block).not.toContain('DROP')
  })

  test('above the max limit, asks to be very aggressive', async ($, on) => {
    await toolTurn($, on, 150001)
    const { block } = await stop($)
    expect(block).toContain('context over max')
    expect(block).toContain('especially from the 2-3 most recent turns')
  })

  test('the max limit is raised by the tokens the active summaries hold', async ($, on) => {
    const t = conversation()
    t.block(1, 'S'.repeat(4000))
    world(on, { tokens: 101000, rows: () => t.rows })
    await start($)
    await $.tool.call({ tool: 'Read', file_path: '/x' })
    const { block } = await stop($)
    expect(block).toContain('context over min')
    expect(block).not.toContain('context over max')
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

  test('lets the stop through while the engine still counts the old session: the last fork has not seen its first request', async ($, on) => {
    await toolTurn($, on, 160000, { [sessionFile(ID, 'stats')]: JSON.stringify(recordFork(emptyStats(), { before: 1, estimated: 1, copied: 1, gone: [] })) })
    expect((await stop($)).block).toBeUndefined()
  })

  test('asks again on a later prompt although an earlier compression still waits in the queue', async ($, on) => {
    await toolTurn($, on, 110000)
    await compress($, [{ startId: 'm0001', endId: 'm0003', summary: 'dropped' }])
    expect((await stop($)).block).toBeUndefined()
    await submit($)
    await $.tool.call({ tool: 'Read', file_path: '/x' })
    expect((await stop($)).block).toContain('context over max')
  })

  test('lets the stop through when the hook already held it back once', async ($, on) => {
    await toolTurn($, on, 110000)
    expect((await stop($, { stop_hook_active: true })).block).toBeUndefined()
  })

  test('lets the stop through when nothing was compressible: no tool result since the prompt, under the min limit', async ($, on) => {
    world(on, { tokens: 30000, rows: () => conversation().rows })
    await start($)
    await submit($)
    expect((await stop($)).block).toBeUndefined()
  })

  test('still asks without tool results when the context is over the min limit', async ($, on) => {
    world(on, { tokens: 50000, rows: () => conversation().rows })
    await start($)
    await submit($)
    expect((await stop($)).block).toContain('context over min')
  })

  test('lets the stop through when the model has already queued a compression this turn', async ($, on) => {
    await toolTurn($, on, 110000)
    await compress($, [{ startId: 'm0001', endId: 'm0003', summary: 'dropped' }])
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
    const w: World = { tokens: 30000, rows: () => conversation().rows }
    const { seen } = world(on, w)
    await start($)
    await $.tool.call({ tool: 'Read', file_path: '/x' })
    w.readExit = 2
    expect((await stop($)).block).toBeUndefined()
    expect(seen.toasts.at(-1)).toContain('dcp: could not read the whole transcript')
  })
})

describe('ui.render ToolUse', () => {
  const render = ($: any, tool: string, input: unknown) =>
    $.ui.render({ surface: 'terminal', component: 'ToolUse', requestId: 'u1', props: { tool_use_id: 'u1', tool, input, isRunning: false, isErrored: false, isInterrupted: false } })

  test('folds each summary of a compress call to its head and size, keeping topic and ids', async ($, on) => {
    const { seen } = world(on, { rows: () => [] })
    await start($)
    await render($, TOOL, { topic: 'T', content: [{ startId: 'm0001', endId: 'm0003', summary: 'x'.repeat(500) }, { startId: 'm0004', endId: 'm0005', summary: 'short' }, { startId: 'm0006', endId: 'm0007' }] })
    expect(seen.rendered[0].input).toEqual({
      topic: 'T',
      content: [{ startId: 'm0001', endId: 'm0003', summary: `${'x'.repeat(80)}… (500 chars)` }, { startId: 'm0004', endId: 'm0005', summary: 'short' }, { startId: 'm0006', endId: 'm0007' }],
    })
  })

  test('leaves other tools, and a compress call still streaming without summaries, as they are', async ($, on) => {
    const { seen } = world(on, { rows: () => [] })
    await start($)
    await render($, 'Read', { content: [{ summary: 'y'.repeat(500) }] })
    await render($, TOOL, { topic: 'T' })
    expect(seen.rendered[0].input.content[0].summary).toHaveLength(500)
    expect(seen.rendered[1].input).toEqual({ topic: 'T' })
  })
})

describe('ui.render UserMessage', () => {
  const render = ($: any, text: string, isExpanded = false) =>
    $.ui.render({ surface: 'terminal', component: 'UserMessage', requestId: 'u1', props: { text, origin: { kind: 'unclassified' }, isExpanded } })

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
