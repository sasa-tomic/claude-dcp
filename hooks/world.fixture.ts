import { expect, mock, test as runTest } from 'claude-code/testing'
import type { TestRest } from 'claude-code/testing'
import type { On, SessionMessage } from 'claude-code'

import { assistantText } from './model'
import type { Row } from './rows'
import { Transcript } from './rows.fixture'
import { conversationRows, serializeTranscript, transcriptReader } from './transcript'

/** Claude Code's compaction, as a plugin above dcp: it hands dcp the conversation's messages, which the world serves at COMPACT_IN, and
    gives what dcp answers to the world at COMPACT_OUT, which writes it after a boundary as Claude Code would. The kit runs a test
    plugin's hooks without the scope they were written in, so the two meet through `$.fs`. */
const engine = {
  name: 'compaction',
  tier: 'prepend' as const,
  register(on: On) {
    on('session.compact', async ($, e, next) => {
      // a hook above dcp's that vetoes the compaction: the world serves its skip instead of the messages
      const input = JSON.parse(await $.fs.read('/world/compact-in.json'))
      if (!Array.isArray(input)) return input
      const result = await next({ ...e, messages: input })
      await $.fs.write('/world/compact-out.json', JSON.stringify(result))
      return result
    })
  },
}
const COMPACT_IN = '/world/compact-in.json'
const COMPACT_OUT = '/world/compact-out.json'

export function test(name: string, ...rest: TestRest) {
  const [options, body] = rest.length === 1 ? [{}, rest[0]] : rest
  runTest(name, { ...options, plugins: [engine, ...(options.plugins ?? [])] }, body)
}

export const HOME = '/home/u'
export const CWD = '/somewhere/else/entirely' // the session's cwd moves with every `cd`; the transcript does not
export const ID = 'old-id'
export const PROJECTS = `${HOME}/.claude/projects`
export const SRC = `${PROJECTS}/-work-proj/${ID}.jsonl`
export const TOOL = 'mcp__dcp__compress'
export const PROJECT = `${PROJECTS}/-work-proj`
export const OLD = '00000000-0000-4000-8000-000000000001'
export const LOG = `${HOME}/.claude/dcp.log`
export const STATUS = `${HOME}/.claude/dcp-status-${ID}`
/** What the hint line under the prompt ends with, as the terminal would draw it now. */
export async function hintTail($: any, seen: { rendered: any[] }): Promise<string | undefined> {
  await $.ui.render({ surface: 'terminal', component: 'PromptHint', requestId: 'hint', props: { isDraft: false, isWorking: false, hint: '? for shortcuts' } })
  return seen.rendered.at(-1).tail
}
/** The rows of a transcript's `text`, those before its boundaries too. */
const parse = (text: string): Row[] => text.split('\n').filter(line => line !== '').map(line => JSON.parse(line))

/** The transcript as dcp reads it from its start, `text` in one piece. */
export function readWhole(text: string) {
  const reader = transcriptReader(SRC)
  reader.take(text)
  return reader.end()
}
/** The conversation as it stands in a transcript of `rows`. */
export const conversationOf = (rows: readonly Row[]) => conversationRows(readWhole(serializeTranscript(rows)))
export const sessionFile = (id: string, kind: 'queue' | 'stats') => `${HOME}/.claude/dcp/${id}.${kind}.json`

/** How many times the tokens a Transcript counts the world's API reports, so a conversation of a few rows weighs as much as a long one. */
export const RATE = 2000
const weighed = (rows: Row[], rate = RATE): Row[] => rows.map(r => (r.message?.usage && r.message.usage.output_tokens !== 0 && /^u\d{3}$/.test(r.uuid) ? { ...r, message: { ...r.message, usage: Object.fromEntries(Object.entries(r.message.usage).map(([k, v]) => [k, (v as number) * rate])) } } : r))

/** `rows`: the transcript as the session writes it before any compaction; `appended`: what it writes after the first one; `compacting`: runs before a compaction is written.; `submitted`: settles when a submitted prompt enters; `completing`: settles when the other plugins' turn.complete hooks are done. */
export type World = { tokens?: number; appended?: unknown[]; rows: () => unknown[]; exists?: boolean; texts?: Record<string, string>; session?: { id: string }; readExit?: number; writeExit?: number; failing?: string; env?: Record<string, string>; saved?: boolean; folder?: string; memory?: boolean; hookEnv?: Record<string, string>; skipCompaction?: string | (() => Promise<string>); held?: string; rate?: number; compacting?: () => Promise<void>; submitted?: Promise<void>; completing?: Promise<void> }

/** Whether Claude Code hands a session.compact hook the row as a message (2.1.355): not a meta row nor one shown only in the transcript, save a summary. */
const handed = (row: Row) => (row.type === 'user' || row.type === 'assistant') && row.isMeta !== true && (row.isVisibleInTranscriptOnly !== true || row.isCompactSummary === true)

/** The message the engine hands a session.compact hook for a transcript row. */
const asMessage = (row: Row): SessionMessage => ({ role: row.type, text: row.type === 'assistant' ? assistantText(row) : typeof row.message.content === 'string' ? row.message.content : '', toolUses: [], handle: row.uuid })

/** The rows Claude Code writes for a compaction's `out` over `rows`: the boundary, then each message, a kept one copied with the rows
    it owns (new uuids as long as the old, the mistakes kept), a built one as one new row. `epoch` makes this compaction's uuids its own. */
function compacted(rows: readonly Row[], out: readonly SessionMessage[], epoch: number): Row[] {
  const fresh = (uuid: string) => `${String.fromCharCode(106 + epoch)}${uuid.slice(1)}`
  const boundary: Row = { parentUuid: null, logicalParentUuid: rows.at(-1)?.uuid ?? null, type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', uuid: fresh('b000'), sessionId: 's1' }
  const written: Row[] = [boundary]
  let built = 0
  for (const message of out) {
    const at = rows.findIndex(r => r.uuid === message.handle)
    if (at < 0) {
      const content = message.role === 'assistant'
        ? [{ type: 'text', text: message.text }, ...message.toolUses.map(u => ({ type: 'tool_use', id: u.tool_use_id, name: u.tool, input: u.input }))]
        : [...(message.toolResults ?? []).map(r => ({ type: 'tool_result', tool_use_id: r.tool_use_id, content: r.text, ...(r.isError ? { is_error: true } : {}) })), { type: 'text', text: message.text }]
      written.push({ parentUuid: written.at(-1)!.uuid, type: message.role, uuid: `n${epoch}${String(++built).padStart(2, '0')}`, sessionId: 's1', message: { ...(message.role === 'assistant' ? { id: `msg_01B${epoch}${String(built).padStart(20, '0')}` } : {}), role: message.role, content } })
      continue
    }
    let end = at + 1
    while (end < rows.length && !handed(rows[end])) end++
    for (const row of rows.slice(at, end)) {
      const result = row.type === 'user' && Array.isArray(row.message.content) && row.message.content.some((b: Row) => b.type === 'tool_result')
      written.push({ ...row, uuid: fresh(row.uuid), parentUuid: result ? row.parentUuid : written.at(-1)!.uuid })
    }
  }
  return written
}

export function world(on: On, w: World) {
  const clock = mock.clock(on)
  mock.env(on, { HOME, ...w.env })
  const seen = { asked: 0, writes: {} as Record<string, string>, toasts: [] as string[], aborts: [] as string[], steps: [] as number[], tools: [] as any[], rendered: [] as any[], prompts: [] as string[], origins: [] as any[], shell: [] as string[][], scripts: [] as string[], commands: [] as string[], reads: [] as number[], reading: 0, compactions: [] as SessionMessage[][], patches: [] as { offset: number; text: string }[] }
  const files = new Map<string, { size: number }>([[SRC, { size: 1 }]])
  if (w.saved) files.set(`${PROJECT}/dcp-outputs/toolu_x.txt`, { size: 1 })
  const texts = new Map(Object.entries(w.texts ?? {}))
  // what Claude Code wrote at its compactions, patched in place by dcp, then what the session wrote after them
  let written = ''
  const transcript = () => serializeTranscript(weighed(w.rows() as Row[], w.rate)) + written
  // Claude Code's compaction: the messages it hands over, and what it writes for the answer, with both its mistakes
  const handOver = async () => {
    seen.asked++
    if (w.skipCompaction !== undefined) return JSON.stringify({ skip: typeof w.skipCompaction === 'string' ? w.skipCompaction : await w.skipCompaction() })
    return JSON.stringify(conversationRows(readWhole(transcript())).filter(handed).map(asMessage))
  }
  const write = (text: string) => {
    const result = JSON.parse(text)
    if (result.skip !== undefined) return
    seen.compactions.push(result.messages)
    written += serializeTranscript(compacted(conversationRows(readWhole(transcript())), result.messages, seen.compactions.length))
    if (seen.compactions.length === 1 && w.appended) written += serializeTranscript(w.appended as Row[])
  }
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.load', () => ({ skip: 'no session to load in a test' }))
  on('session.stop', (_$, e) => ({ isTurnRunning: e.isTurnRunning }))
  on('session.compact', (_$, e) => ({ messages: e.messages })) // core's summary, for a compaction no plugin answered
  on('classic.Stop', () => (w.held === undefined ? {} : { block: w.held }))
  on('ui.render', (_$, e) => {
    seen.rendered.push(e.props)
    return { type: 'engine', ref: 1 } as any
  })
  on('turn.complete', async (_$, e) => {
    await w.completing
    return { text: e.answer }
  })
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.abort', (_$, e) => {
    seen.aborts.push(e.turnId)
    return { value: undefined }
  })
  on('turn.step', async function* (_$, e) {
    seen.steps.push(e.index)
    yield { kind: 'text' as const, index: 0, text: 'model answer' }
    return { turnId: e.turnId, index: e.index, answer: 'model answer', toolUses: [], stopReason: 'end_turn' as const, usage: null }
  })
  on('prompt.compose', () => ({ sections: [{ id: 'base', text: 'BASE', scope: 'shared' }, ...(w.memory ? [{ id: 'memory', text: 'MEMORY', scope: 'session' as const }] : [])] }))
  on('prompt.submit', async (_$, e) => {
    if (w.failing === 'prompt.submit') throw new Error('refused')
    seen.prompts.push(e.text)
    seen.origins.push(e.origin)
    await w.submitted
    if (w.failing === 'prompt dropped') return { drop: 'not now' }
    return { text: e.text, context: e.context }
  })
  on('tool.call', (_$, e) => ({ result: `out of ${e.tool}`, text: `out of ${e.tool}` }) as any)
  const session = w.session ?? { id: ID }
  on('session.id', () => ({ value: session.id }))
  on('session.cwd', () => ({ value: CWD }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: w.tokens, window: 200000 }, rateLimits: [] } }))
  on('fs.list', async (_$, e) => {
    // any other folder: the files in it that fs.exists finds
    if (e.path !== PROJECTS) return { value: [...new Set([...files.keys(), ...texts.keys(), ...Object.keys(seen.writes), live()])].filter(p => p.slice(0, p.lastIndexOf('/')) === e.path && isFile(p)).map(p => ({ name: p.slice(e.path.length + 1), kind: 'file' as const, size: 0, mtimeMs: 0, isLink: false })) }
    const entry = (name: string, kind: 'dir' | 'file') => ({ name, kind, size: 0, mtimeMs: 0, isLink: false })
    return { value: [entry('-other', 'dir'), entry('README', 'file'), entry('-work-proj', 'dir'), ...(w.folder ? [entry(w.folder, 'dir')] : [])] }
  })
  // a folder exists while a file in it does
  const exists = (path: string) => [...files.keys(), ...texts.keys(), ...Object.keys(seen.writes)].some(p => p === path || p.startsWith(`${path}/`))
  // Claude Code moves the transcript to the project folder of a worktree the session enters, and back when it leaves
  const live = () => `${PROJECTS}/${w.folder ?? '-work-proj'}/${session.id}.jsonl`
  const isFile = (path: string) => w.exists !== false && (path === live() || (path !== SRC && exists(path)))
  // the transcript's text is ASCII here, so its characters are its bytes
  const ascii = (text: string) => {
    expect(text).toMatch(/^[\x00-\x7f]*$/)
    return text
  }
  on('fs.exists', (_$, e) => ({ value: isFile(e.path) }))
  on('fs.stat', (_$, e) => {
    expect(e.path).toBe(live())
    return { value: { kind: 'file' as const, size: ascii(transcript()).length, mtimeMs: 0, isLink: false } }
  })
  on('fs.read', async (_$, e) => {
    if (e.path === COMPACT_IN) return { value: await handOver() }
    if (e.path === live()) {
      expect(e.as).toBe('text')
      return { value: ascii(transcript()).slice(e.offset ?? 0, e.length === undefined ? undefined : (e.offset ?? 0) + e.length) }
    }
    const text = seen.writes[e.path] ?? texts.get(e.path)
    if (text === undefined) throw new Error(`ENOENT: ${e.path}`)
    return { value: text }
  })
  on('fs.write', async (_$, e) => {
    if (e.path === COMPACT_OUT) {
      await w.compacting?.()
      write(e.text)
      return { value: undefined }
    }
    seen.writes[e.path] = e.text
    return { value: undefined }
  })
  on('process.spawn', async function* (_$, e) {
    const argv = unixOf(e.argv, e.env, w, seen)
    const path = argv.at(-1)!
    expect(argv).toEqual(['tail', '-c', expect.stringMatching(/^\+\d+$/), path])
    const offset = Number(argv[2]) - 1
    seen.reads.push(offset)
    expect(e.cwd).toMatch(/\.claude$/) // the session's cwd may be gone
    if (path !== live()) return { value: { code: 2, signal: null } }
    const text = ascii(transcript()).slice(offset)
    const middle = Math.floor(text.length / 2) // a piece ends wherever the child's write did, mid-line included
    seen.reading++
    try {
      for (const piece of [text.slice(0, middle), text.slice(middle)]) if (piece !== '') yield { stream: 'stdout' as const, text: piece }
      yield { stream: 'stderr' as const, text: 'boom' }
    } finally {
      seen.reading--
    }
    return { value: { code: w.readExit ?? 0, signal: null } }
  })
  on('process.run', (_$, e) => {
    const [cmd, ...args] = unixOf(e.argv, e.init?.env, w, seen)
    expect(e.init?.cwd).toMatch(/\.claude$/) // the session's cwd may be gone
    const result = (exitCode: number, stdout = '', stderr = '') => ({ value: { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false } })
    if (cmd === 'dd') {
      expect(args).toEqual([`of=${live()}`, expect.stringMatching(/^bs=\d+$/), 'seek=1', 'conv=notrunc', 'status=none'])
      const offset = Number(args[1]!.slice(3))
      const text = ascii(e.init!.stdin!)
      seen.patches.push({ offset, text })
      if (w.writeExit) return result(w.writeExit, '', 'full')
      const before = serializeTranscript(weighed(w.rows() as Row[], w.rate)).length
      expect(offset).toBeGreaterThanOrEqual(before) // only what the compaction wrote is patched
      expect(offset + text.length).toBeLessThanOrEqual(before + written.length)
      written = written.slice(0, offset - before) + text + written.slice(offset - before + text.length)
      return result(0)
    }
    seen.shell.push([cmd!, ...args])
    if (cmd === w.failing) return result(1, '', 'denied')
    if (cmd === 'rm') for (const path of args.slice(2)) files.delete(path) || texts.delete(path)
    return result(0)
  })
  on('command.register', (_$, e) => {
    seen.commands.push(e.name)
    return { value: { command: e.name } }
  })
  on('tool.register', (_$, e) => {
    seen.tools.push(e)
    return { value: { tool: TOOL } }
  })
  on('ui.toast', (_$, e) => {
    seen.toasts.push(e.text)
    return { value: undefined }
  })
  on('process.hookEnv', () => ({ value: w.hookEnv ?? { CLAUDE_PID: '1' } }))
  return { clock, seen, files, texts, transcript: () => parse(transcript()) }
}

/** A Windows child as the Unix one doing the same, its script kept in `seen.scripts`; a Unix child as it is. Each must be of its world's platform. */
function unixOf(argv: readonly string[], env: Record<string, string> | undefined, w: World, seen: { scripts: string[] }): string[] {
  const exe = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
  expect(argv[0] === exe).toBe(w.env?.OS === 'Windows_NT')
  if (argv[0] !== exe) return [...argv]
  expect(argv.slice(0, -1)).toEqual([exe, '-NoProfile', '-NonInteractive', '-EncodedCommand'])
  const script = String.fromCharCode(...new Uint16Array(Uint8Array.from(atob(argv.at(-1)!), c => c.charCodeAt(0)).buffer))
  seen.scripts.push(script)
  const e = env!
  const verbs: [string, () => string[]][] = [
    ['CreateDirectory', () => ['mkdir', '-p', e.DCP_PATH!]],
    ['$env:DCP_PATHS', () => ['rm', '-rf', '--', ...e.DCP_PATHS!.split('\n')]],
    ['Get-ChildItem', () => ['find', e.DCP_PATH!, '-type', 'f', '-mmin', `+${e.DCP_MINUTES}`, '-delete']],
    ['OpenStandardOutput', () => ['tail', '-c', `+${Number(e.DCP_OFFSET) + 1}`, e.DCP_PATH!]],
    ['OpenStandardInput', () => ['dd', `of=${e.DCP_PATH}`, `bs=${e.DCP_OFFSET}`, 'seek=1', 'conv=notrunc', 'status=none']],
  ]
  const verb = verbs.find(([word]) => script.includes(word))
  if (!verb) throw new Error(`no Unix twin for the PowerShell script: ${script}`)
  return verb[1]()
}

export function conversation() {
  const t = new Transcript()
  t.prompt('goal', 'm0001') // 0
  t.call('Read', { file_path: '/a' }, { ref: 'm0002', output: 'AAA' }) // 1-3
  t.call('Bash', { command: 'ls' }, { ref: 'm0003', output: 'BBB' }) // 4-6
  t.text('all done') // 7
  return t
}
export const complete = ($: any, answer = 'all done', usage?: unknown) => $.turn.complete({ answer, durationMs: 1, isAborted: false, turnId: 't', reason: 'answer', usage })
export const start = ($: any, isInteractive = true) => $.session.start({ cwd: CWD, surface: isInteractive ? 'terminal' : null, isInteractive })
export const submit = ($: any, text = 'hi', extra = {}) => $.prompt.submit({ text, ...extra })
export const COMPRESS_CALL = 'toolu_compress'
export const compress = ($: any, content: unknown[]) => $.tool.call({ tool: TOOL, content, tool_use_id: COMPRESS_CALL })
/** One model request, read to its end; the kit's stream returns the result when done (its `result` is unset). */
export async function step($: any, index = 1, agentId?: string) {
  const stream = $.turn.step({ turnId: 'turn-1', index, model: 'm', messageCount: 1, agentId })
  for (let r = await stream.next(); ; r = await stream.next()) if (r.done) return r.value
}

