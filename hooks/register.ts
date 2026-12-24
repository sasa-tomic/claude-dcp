import type { Hook, Register, RenderElement, SessionMessage } from 'claude-code'

import { type Compaction, compactionMessages, isMessage, isResupplied, isTurnRunning, planCompaction, repairPatches } from './apply'
import { API_REQUEST, claudeDir, commands, exec, run } from './platform'
import { type CompressArgs, type CompressConfig, type Plan, PlanError, type Queued, UNKNOWN_ID, isCompressReply, itemBody, keptOf, keptUserCount, mergeQueue, planCompression } from './compress'
import { messageRef, tagLine, trailingRef } from './ids'
import { COMPRESS_TOOL, COMPRESSED_BLOCK_HEADER, type Index, indexRows, tagOf } from './model'
import { CONTINUE_PROMPT, limitNudge, prunePrompt, queuedResult, stopPrompt, systemPrompt, toolDescription } from './prompts'
import { answeredRequests, approxTokens, blockReport, formatTokens, historyReport, resolveLimit, rowChars, tokensOf, tokensPerChar, userReport } from './nudges'
import { isProtected } from './protected'
import { applyPrunes, callSignature, markPruned, staleReminders, type StrategyConfig } from './strategies'
import { emptyStats, hashSignature, isAwaitingFirst, leaveUnmeasured, recordCall, recordCompaction, recordFirstRequest, recordTurn, renderStats, savedTokens, type Stats, type TurnUsage } from './stats'
import { assertAnswered, assertCurrent, conversationRows, isBoundary, type Known, maxTagRef, MovedError, type Transcript, transcriptReader, utf8Length } from './transcript'
import type { Row } from './rows'

/** The number of the last message id given out, held by Claude Code: a reload of dcp's code loses its memory while the transcript may
    not hold the newest ids yet, and numbering from the transcript alone would give them out again. */
const LAST_REF = { plugin: 'dcp', key: 'lastRef' } as const

export type Dollar = Parameters<Hook<'turn.complete'>>[0]
type Config = CompressConfig &
  StrategyConfig & {
    maxContextLimit: string
    minContextLimit: string
    nudgeFrequency: number
    outputDays: number
  }

const TOOL_NAME = 'compress'
const LOG_LINES = 200
const READ_ATTEMPTS = 10
const READ_INTERVAL_MS = 500
/** The host refuses a prompt submitted from inside a command hook, which holds the turn the prompt would wait for. */
const SUBMIT_DELAY_MS = 1000
/** Time for the turn events that dcp's `turn.complete` hook held back to come in once it has returned. Those another plugin's slow hook
    holds longer are missed: the prompt then waits behind another turn, and the next compaction may be
    refused once per waiting message, which submits no prompt. */
const HELD_EVENTS_MS = 200
/** Where compress calls save tool outputs: beside the transcripts, outside any session folder. */
const OUTPUTS = 'dcp-outputs'
/** The most bytes one read or one write of the transcript moves: `$.fs.read` and `$.process.run`'s stdin copy at most 4 MiB. */
const CHUNK_BYTES = 1 << 20
// what this plugin and Claude Code add to a message for the model alone
const INJECTED = /<(system-reminder|dcp-system-reminder|dcp-message-id)>[\s\S]*?<\/\1>\s*/g
const shown = (text: string) => text.replace(INJECTED, '').trim()
const HIDDEN = { type: 'Box' as const, props: { display: 'none' as const }, children: [] }
/** A row's id as every drawing of it carries it: a tool group is prefixed, and one block of several has its index at the end. */
const drawnId = (id: string) => id.replace('collapsed-', '').slice(0, 23)
/** What a row is drawn under: its own id, and for each tool call it holds the call's, which the call's result shares. */
const drawnIds = ({ uuid, message }: Row): string[] => [
  ...(uuid ? [uuid] : []),
  ...(Array.isArray(message?.content) ? message.content.filter((b: Row) => b.type === 'tool_use').map((b: Row) => b.id) : []),
]
/** A prompt the user sent: whatever tags it holds are the user's own words. */
const isTyped = (origin: { kind: string }) => origin.kind === 'composer' || origin.kind === 'bridge'

const INPUT_SCHEMA = {
  type: 'object',
  properties: {
    content: {
      type: 'array',
      description: 'Ranges to drop, each by its two boundary IDs',
      items: {
        type: 'object',
        properties: {
          startId: { type: 'string', description: 'First ID of the range: mNNNN or bN' },
          endId: { type: 'string', description: 'Last ID of the range: mNNNN or bN' },
          save: { type: 'array', items: { type: 'string' }, description: 'IDs of tool outputs in the range to keep in files instead of dropping' },
          drop: { type: 'array', items: { type: 'string' }, description: 'IDs of user messages in the range to drop; allowed only past the kept-user-message limit' },
        },
        required: ['startId', 'endId'],
      },
    },
  },
  required: ['content'],
}

async function log($: Dollar, line: string) {
  const path = `${await claudeDir($)}/dcp.log`
  const lines = (await $.fs.exists(path)) ? (await $.fs.read(path)).split('\n').slice(0, -1) : []
  lines.push(`${new Date(await $.clock.now()).toISOString()} ${line}`)
  await $.fs.write(path, lines.slice(-LOG_LINES).join('\n') + '\n')
}

async function report($: Dollar, err: unknown) {
  const message = `dcp: ${err instanceof Error ? err.message : String(err)}`
  await $.ui.toast(message)
  await log($, `ERROR ${message}`)
}

/** A session's queue and stats, each in its own file named by session id: the plugin store is one capped (4 MiB) value shared
    by every session, where one full session would refuse every other's writes. */
const sessionFile = async ($: Dollar, id: string, kind: 'queue' | 'stats') => `${await claudeDir($)}/dcp/${id}.${kind}.json`

async function readSession<T>($: Dollar, id: string, kind: 'queue' | 'stats', empty: () => T): Promise<T> {
  const path = await sessionFile($, id, kind)
  if (!(await $.fs.exists(path))) return empty()
  const text = await $.fs.read(path)
  try {
    return JSON.parse(text) as T
  } catch (err) {
    throw new Error(`could not parse ${path}: ${(err as Error).message}`)
  }
}

const writeSession = async ($: Dollar, id: string, kind: 'queue' | 'stats', value: unknown) => $.fs.write(await sessionFile($, id, kind), JSON.stringify(value))
const readQueue = ($: Dollar, id: string) => readSession<Queued[]>($, id, 'queue', () => [])
const writeQueue = ($: Dollar, id: string, queue: Queued[]) => writeSession($, id, 'queue', queue)
const readStats = ($: Dollar, id: string) => readSession<Stats>($, id, 'stats', emptyStats)
const writeStats = ($: Dollar, id: string, stats: Stats) => writeSession($, id, 'stats', stats)
const SESSION_FILE = /^(?:dcp-status-(.+)|(.+)\.(?:queue|stats)\.json)$/

/** Deletes the session files and status files of sessions without a transcript, which Claude Code deletes when old, and the saved
    outputs written more than `days` days ago. */
async function sweepSessions($: Dollar, days: number) {
  const home = await claudeDir($)
  const projects = `${home}/projects`
  const known = new Set<string>()
  for (const dir of await $.fs.list(projects)) {
    if (dir.kind !== 'dir') continue
    for (const file of await $.fs.list(`${projects}/${dir.name}`)) if (file.kind === 'file' && file.name.endsWith('.jsonl')) known.add(file.name.slice(0, -6))
    if (await $.fs.exists(`${projects}/${dir.name}/${OUTPUTS}`)) await run($, (await commands($)).removeOlder(`${projects}/${dir.name}/${OUTPUTS}`, days * 24 * 60))
  }
  const gone = (dir: string, names: string[]) =>
    names.flatMap(name => {
      const match = SESSION_FILE.exec(name)
      return match && !known.has(match[1] ?? match[2]!) ? [`${dir}/${name}`] : []
    })
  const fileNames = async (dir: string) => (await $.fs.list(dir)).filter(e => e.kind === 'file').map(e => e.name)
  const stale = [...gone(home, (await fileNames(home)).filter(name => name.startsWith('dcp-status-'))), ...((await $.fs.exists(`${home}/dcp`)) ? gone(`${home}/dcp`, await fileNames(`${home}/dcp`)) : [])]
  if (stale.length === 0) return
  await run($, (await commands($)).remove(stale))
  await log($, `deleted ${stale.length} file(s) of sessions without a transcript`)
}

const outputsDir = (path: string) => `${path.slice(0, path.lastIndexOf('/'))}/${OUTPUTS}`

// The session's cwd moves with every `cd` the model runs, and Claude Code moves the transcript between project folders when
// the session enters or leaves a worktree; so the transcript is looked up by session id at every read, never derived or kept.
async function findTranscript($: Dollar, id: string): Promise<string | undefined> {
  const projects = `${await claudeDir($)}/projects`
  for (const entry of await $.fs.list(projects)) {
    if (entry.kind === 'dir' && (await $.fs.exists(`${projects}/${entry.name}/${id}.jsonl`))) return `${projects}/${entry.name}/${id}.jsonl`
  }
  return undefined
}

/** The transcript as it stands, read from the last compaction's boundary on, where the read before this one found it; a file rewritten
    since is read whole. It exceeds what `$.fs.read` and `$.process.run` copy (4 MiB), so an outside command streams it. */
async function readTranscript($: Dollar, state: State, path: string): Promise<Transcript> {
  const id = await $.session.id()
  const known = state.known?.id === id ? state.known : undefined
  let transcript
  try {
    transcript = await streamTranscript($, path, known)
  } catch (err) {
    if (!(err instanceof MovedError)) throw err
    state.known = undefined
    await log($, `reading the whole transcript: ${err.message}`)
    return readTranscript($, state, path)
  }
  const { offset, rows, earlier } = transcript
  if (rows.length > 0 && isBoundary(rows[0])) state.known = { id, offset, uuid: rows[0].uuid, earlier }
  return transcript
}

async function streamTranscript($: Dollar, path: string, known: Known | undefined): Promise<Transcript> {
  const reader = transcriptReader(path, known)
  const { argv, env } = (await commands($)).readFrom(path, known?.offset ?? 0)
  const child = $.process.spawn({ argv, env, cwd: await claudeDir($) })
  let stderr = ''
  try {
    for (let step = await child.next(); ; step = await child.next()) {
      if (step.done) {
        if (step.value.code !== 0) throw new Error(`could not read the whole transcript ${path}: exit ${step.value.code}, signal ${step.value.signal}, ${stderr}`)
        return reader.end()
      }
      if (step.value.stream === 'stdout') reader.take(step.value.text)
      else stderr += step.value.text
    }
  } finally {
    await child.return({ code: null, signal: null }) // kills a child whose output the reader refused; nothing once it ended
  }
}

/** The transcript's lines from byte `offset` (a line start) to its current end; a line Claude Code is still writing is left out. Read
    in whole lines, so no read ends inside a character. */
async function readTail($: Dollar, path: string, offset: number): Promise<string[]> {
  const lines: string[] = []
  for (;;) {
    const text = await $.fs.read(path, { offset, length: CHUNK_BYTES })
    const whole = text.slice(0, text.lastIndexOf('\n') + 1)
    if (whole === '') {
      if (text.length >= CHUNK_BYTES / 4) throw new Error(`${path} has a line of over ${CHUNK_BYTES} bytes at byte ${offset}, longer than one read`)
      return lines
    }
    lines.push(...whole.split('\n').slice(0, -1))
    offset += utf8Length(whole)
  }
}

/** Writes `lines` over the transcript's bytes from `offset`, each as long as the line it replaces, in chunks of whole lines; a chunk
    without a changed line is not written. Claude Code only appends to the file, so the bytes it may write meanwhile are untouched. */
async function patchTranscript($: Dollar, path: string, offset: number, old: readonly string[], lines: readonly string[]) {
  let [at, start, chunk, size, changed] = [offset, offset, '', 0, false]
  const flush = async () => {
    if (changed) {
      const { exitCode, stderr } = await exec($, (await commands($)).patchTranscript(path, start), { stdin: chunk, timeoutMs: 120_000 })
      if (exitCode !== 0) throw new Error(`could not repair the transcript ${path} at byte ${start}: exit ${exitCode}, ${stderr}`)
    }
    ;[start, chunk, size, changed] = [at, '', 0, false]
  }
  for (const [i, line] of lines.entries()) {
    const length = utf8Length(old[i]) + 1
    if (utf8Length(line) + 1 !== length) throw new Error(`a repaired transcript line would change length: ${old[i].slice(0, 200)}`)
    if (size > 0 && size + length > CHUNK_BYTES) await flush()
    chunk += `${line}\n`
    size += length
    changed ||= line !== old[i]
    at += length
  }
  await flush()
}

/** Thrown by a `readWhen` check when the transcript has not caught up with the session yet; any other error ends the wait.
    Seen by the model as a plain refusal once the attempts run out. */
class LagError extends Error {}

/** The rows of the conversation as it stands: those after the last compaction's boundary, which the compaction wrote again. */
async function loadTranscript($: Dollar, state: State): Promise<{ rows: Row[]; path: string }> {
  const id = await $.session.id()
  const path = await findTranscript($, id)
  if (!path) throw new LagError(`no transcript found for session ${id}`)
  return { rows: conversationRows(await readTranscript($, state, path)), path }
}

/** Waits until the transcript passes `assert`, a check that it caught up with the session: each failure is a lag until the attempts run out. */
const caughtUp = ($: Dollar, state: State, assert: (rows: Row[], path: string) => void) =>
  readWhen($, state, (rows, path) => {
    try {
      assert(rows, path)
    } catch (err) {
      throw new LagError((err as Error).message)
    }
  })

/** Reads until `ready` holds (the file is written asynchronously), throwing the last failure after the attempts. */
async function readWhen<T>($: Dollar, state: State, ready: (rows: Row[], path: string) => T): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      const { rows, path } = await loadTranscript($, state)
      return ready(rows, path)
    } catch (err) {
      if (attempt === READ_ATTEMPTS || !(err instanceof LagError)) throw err
      await $.clock.sleep(READ_INTERVAL_MS)
    }
  }
}

/** What is known of one turn of the main conversation, from the end of the one before it to its own; a prompt can arrive while it runs.
    `applyPending`: a compress call queued ranges, so the next model request stops the turn to apply them.
    `stopped`: the turn was stopped for that; its end applies them.
    `ran`: the ids of its tool calls, whose results the transcript must hold before the compaction runs over it.
    `ending`: the Stop hook held the turn back to ask for a compress; the turn has no work left, so its compression applies at its end. */
type Turn = {
  running: boolean
  sinceNudge: number
  queuedThisTurn: boolean
  applyPending: boolean
  stopped: boolean
  ran: string[]
  ending: boolean
}

type TurnEnd = { reason: string; answer: string; usage?: TurnUsage }

/** `unfinished`: a stopped turn left work no prompt has continued yet.
    `settling`: what dcp does at the turn ends so far: a turn may start and end during it, and only one compaction may run.
    `compacting`: this plugin's own compaction, running, and what its hook applied.
    `copying`: a compaction is being written, so what is drawn now for the first time is its copies; `copies`: the ids of those already written;
    `drawn`: the ids of the messages drawn outside of that.
    `known`: where the last compaction's boundary stands in the transcript of the session `id`. */
type State = {
  nextRef: number
  seeded: boolean
  allocating: Promise<unknown>
  turn: Turn
  unfinished: boolean
  settling: Promise<unknown>
  compacting: { applied?: Applied; canceled?: true } | null
  pruning: boolean
  active: boolean
  copying: boolean
  copies: Set<string>
  drawn: Set<string>
  status: string | undefined
  known: (Known & { id: string }) | undefined
}

const newTurn = (): Turn => ({ running: false, sinceNudge: Infinity, queuedThisTurn: false, applyPending: false, stopped: false, ran: [], ending: false })

/** Submits a prompt of this plugin's own. */
async function submitOwn($: Dollar, text: string) {
  const { drop } = await $.prompt.submit({ text, asUser: true })
  if (drop !== undefined) throw new Error(`another plugin dropped the prompt dcp submitted: ${drop}`)
}

function guidance(idx: Index, rows: readonly Row[], scale: number) {
  return [blockReport(idx.blocks, scale), historyReport(rows, idx, scale), userReport(keptUserCount(rows, idx))].filter(s => s.length > 0).join('\n\n')
}

/** Over `max` the model is asked to compress; a compaction then removes at least `gap`, so the next one is that much conversation away. */
function limits(config: Config, window: number) {
  const [min, max] = [resolveLimit(config.minContextLimit, window), resolveLimit(config.maxContextLimit, window)]
  if (max <= min) throw new Error(`maxContextLimit (${config.maxContextLimit}) must be above minContextLimit (${config.minContextLimit})`)
  return { min, max, gap: max - min }
}

/** What the limits are compared with: the conversation without the session context Claude Code supplies anew after every compaction, nor
    the system prompt and tools, which no row holds. No compaction shrinks those, so where they alone pass a limit it would always be passed. */
const conversationTokens = (rows: readonly Row[], scale: number) => tokensOf(rowChars(rows.filter(row => !isResupplied(row))), scale)

/** Whether the engine's context figure is still the one from before the last compaction, on which nothing is decided: until `rows`
    holds the first request answered after it. That request settles the compaction here, not at the turn's end: a turn can run for hours. */
async function figuresStale($: Dollar, rows: readonly Row[]): Promise<boolean> {
  const id = await $.session.id()
  const stats = await readStats($, id)
  if (!isAwaitingFirst(stats)) return false
  const request = firstRequestAfter(rows, stats)
  if (request === undefined) return true
  await writeStats($, id, recordFirstRequest(stats, request))
  return false
}

/** What the model is to drop, once the conversation is over the max; undefined while it is not, or while its size is unknown. */
async function excess($: Dollar, config: Config, state: State): Promise<{ size: number; target: number; advice: string } | undefined> {
  const { context } = await $.session.usage()
  const { min, max } = limits(config, context.window)
  if (context.tokens === undefined || context.tokens <= max) return undefined
  const { rows } = await loadTranscript($, state)
  if (await figuresStale($, rows)) return undefined
  const scale = tokensPerChar(rows)
  if (scale === undefined) return undefined
  const size = conversationTokens(rows, scale)

  return size <= max ? undefined : { size, target: size - min, advice: guidance(indexRows(rows), rows, scale) }
}

/** The nudge after a tool result while the conversation is over the max, at most every `nudgeFrequency` results; none while a
    compression waits for the next request to apply it. */
async function computeNudges($: Dollar, config: Config, state: State): Promise<string[]> {
  if (state.turn.sinceNudge < config.nudgeFrequency || state.turn.applyPending) return []
  const over = await excess($, config, state)
  if (over === undefined) return []
  state.turn.sinceNudge = 0

  return [limitNudge(COMPRESS_TOOL, over.size, over.target, over.advice)]
}

/** A failure here would otherwise only be a skipped hook (no tags, no nudges, no trace), so it is reported before it propagates. */
async function reported<T>($: Dollar, work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (err) {
    await report($, err)
    throw err
  }
}

/** What to tell the model when it is about to stop with the conversation over the max; undefined when there is nothing to ask. */
async function stopReason($: Dollar, config: Config, state: State): Promise<string | undefined> {
  if (state.turn.queuedThisTurn) return undefined
  const over = await excess($, config, state)

  return over && `${stopPrompt(COMPRESS_TOOL, over.size, over.target)}\n\n${over.advice}`
}

/** Validates the call against the transcript and queues its ranges for the next compaction, folded into those queued before. */
async function queueCompress($: Dollar, config: Config, state: State, args: CompressArgs): Promise<string> {
  const plans = await readWhen($, state, (rows, path) => {
    try {
      return planCompression(rows, indexRows(rows), args, config, outputsDir(path))
    } catch (err) {
      throw err instanceof PlanError && err.message.includes(UNKNOWN_ID) ? new LagError(err.message) : err
    }
  })
  const id = await $.session.id()
  const { queue, notes } = mergeQueue(await readQueue($, id), plans)
  await writeQueue($, id, queue)
  Object.assign(state.turn, { sinceNudge: 0, queuedThisTurn: true, applyPending: true })
  return queuedResult(plans.filter(p => queue.some(q => q.entry === p.entry)).reduce((n, p) => n + p.messageCount, 0), notes)
}

/** Applies the queue at a turn's end, once the transcript holds what the turn wrote. */
async function compactAtEnd($: Dollar, config: Config, state: State, turn: Turn, e: TurnEnd) {
  if (!turn.stopped && e.reason !== 'answer') return
  const forced = turn.stopped || state.pruning
  state.pruning = false
  if ((await readQueue($, await $.session.id())).length === 0) return
  await caughtUp($, state, (rows, path) => (turn.stopped ? assertAnswered(rows, turn.ran, path) : assertCurrent(rows, e.answer, path)))
  if (!forced && !(await isWorthCompacting($, config, state))) return
  await applyQueued($, config, state)
}

/** What dcp does once a turn has ended. Each step runs whatever became of the one before it: a failure is reported, and the work goes on
    all the same. */
async function settleTurn($: Dollar, config: Config, state: State, turn: Turn, e: TurnEnd) {
  try {
    await reported($, async () => {
      await recordTurnStats($, state, e.usage)
      await showStatus($, state)
    })
  } finally {
    try {
      await reported($, () => compactAtEnd($, config, state, turn, e))
    } catch (err) {
      // a reminder at the next result would have the model compress, and dcp stop the turn, before every request
      state.turn.sinceNudge = 0
      throw err
    }
  }
}

/** Continues the work of a turn dcp stopped, whatever became of its compaction. Where another turn runs or ended by now, its end does.
    No hook may wait for this: the prompt enters once the session is idle, and Claude Code holds the events of the turns that run until
    then back while a `turn.complete` hook waits, so dcp would not see them start. The wait lets the events held back so far in. */
async function continueWork($: Dollar, state: State, settling: Promise<unknown>) {
  await $.clock.sleep(HELD_EVENTS_MS)
  if (!state.unfinished || state.turn.running || state.settling !== settling) return
  state.unfinished = false
  await submitOwn($, CONTINUE_PROMPT)
}

/** The id of Claude Code's auto-memory section in the system prompt (verified on 2.1.316); absent when auto memory is off. */
const MEMORY_SECTION = 'memory'

/** Characters in tokens at the conversation's measured rate; in characters while it has no rate yet. */
const sized = (chars: number, scale: number | undefined) => (scale === undefined ? `${chars} characters` : approxTokens(tokensOf(chars, scale)))

/** `removed` and `rewritten` are characters; `scale` is undefined while the conversation has no rate to turn them into tokens. */
type Draft = { idx: Index; plans: Plan[]; pruned: Set<string>; compaction: Compaction; scale: number | undefined; size: number | undefined; removed: number; rewritten: number }

/** The compaction of the session's queue and the strategies, with what it removes and what it makes the cache rewrite: everything from
    its first change on, and the session context Claude Code supplies anew. A queue that no longer plans (the conversation changed under it since it was queued) would be refused at every
    turn end, so it goes, and the error says so. */
async function draftCompaction($: Dollar, rows: readonly Row[], path: string, config: Config): Promise<Draft> {
  const idx = indexRows(rows)
  const id = await $.session.id()
  const queued = await readQueue($, id)
  let plans: Plan[]
  try {
    plans = planCompression(rows, idx, { content: queued.map(q => q.entry) }, config, outputsDir(path))
  } catch (err) {
    if (!(err instanceof PlanError)) throw err
    await writeQueue($, id, [])
    throw new Error(`the queued compressions no longer match the conversation, so they were dropped; compress again: ${err.message}`)
  }
  const pruned = markPruned(idx, config)
  const compaction = planCompaction(rows, applyPrunes(rows, idx, pruned), plans, idx.maxBlockId + 1)
  const out = compaction.rows
  const scale = tokensPerChar(rows)
  const resupplied = rows.filter(isResupplied)
  return {
    idx, plans, pruned, compaction, scale,
    size: scale === undefined ? undefined : conversationTokens(rows, scale),
    removed: rowChars(rows) - rowChars(resupplied) - rowChars(out.filter(row => !isResupplied(row))),
    rewritten: rowChars(out.slice(compaction.firstChanged).filter(row => !isResupplied(row))) + rowChars(resupplied),
  }
}

/** Whether a compaction is worth the cache rewrite it causes: the conversation is over the max and loses at least the gap down to the
    min. Logs why it waits otherwise. */
async function compactionPays($: Dollar, config: Config, { scale, size, removed }: Draft): Promise<boolean> {
  const { max, gap } = limits(config, (await $.session.usage()).context.window)
  if (scale !== undefined && size! > max && tokensOf(removed, scale) >= gap) return true
  await log($, `compaction waits: it would remove ${sized(removed, scale)} of ${size === undefined ? 'a conversation not sized yet' : approxTokens(size)} (runs over ${approxTokens(max)}, removing at least ${approxTokens(gap)})`)

  return false
}

/** What the session.compact hook decided, for the caller of `$.session.compact` to finish: the draft it applied, and where the
    transcript ended before it, which the compaction appends to. */
type Applied = { draft: Draft; path: string; size: number; before: number; messages: number }

/** The session.compact hook's answer to this plugin's own compaction: the transcript once it holds every message the engine hands
    over, compacted as the queue and the strategies say. */
async function answerCompaction($: Dollar, config: Config, state: State, messages: readonly SessionMessage[]) {
  const { rows, path } = await readWhen($, state, (rows, path) => {
    const known = new Set(rows.map(r => r.uuid))
    const missing = messages.filter(m => !known.has(m.handle))
    if (missing.length > 0) throw new LagError(`${path} does not yet hold ${missing.length} of the messages the compaction runs over (${missing[0].handle}…); it lags the session`)
    return { rows, path }
  })
  const draft = await draftCompaction($, rows, path, config)
  const out = compactionMessages(messages, rows, draft.compaction)
  const saves = draft.plans.flatMap(p => p.saves)
  if (saves.length > 0) await run($, (await commands($)).mkdir(outputsDir(path)))
  for (const { path: file, text } of saves) await $.fs.write(file, text)
  const { context } = await $.session.usage()
  state.compacting!.applied = { draft, path, size: (await $.fs.stat(path)).size, before: context.tokens!, messages: out.length }

  state.copying = true

  return { messages: out }
}

/** What this plugin's own compactions carry as instructions. The plugin may reload between asking for one and its session.compact hook
    (an edit, `/reload-plugins`), and the new instance would otherwise let Claude Code summarize the whole conversation. */
const OWN_COMPACTION = 'dcp: apply the queued compressions'

/** Applies the queue through the engine's compaction, then repairs what it wrote and records it. Only between turns: the engine refuses a compaction while one runs. */
async function applyQueued($: Dollar, config: Config, state: State): Promise<void> {
  try {
    await compactQueued($, config, state)
  } finally {
    // however it ended: while this is set nothing new is drawn
    if (state.copying) {
      state.copying = false
      $.ui.invalidate('ui.render')
    }
  }
}

async function compactQueued($: Dollar, config: Config, state: State): Promise<void> {
  const from = await $.session.id()
  const { turn } = state
  state.compacting = {}
  $.ui.invalidate('ui.render')
  let applied: Applied | undefined
  try {
    const result = await $.session.compact({ instructions: OWN_COMPACTION })
    applied = state.compacting.applied
    if ('skip' in result && result.skip !== undefined) {
      if (applied) throw new Error(`the compaction was skipped after dcp answered it: ${result.skip}`)
      throw new Error(`the compaction was refused, so the queued compressions wait for the next turn end: ${result.skip}`)
    }
    if (!applied) throw new Error('the compaction ran without dcp answering it: another plugin took it over, so the queue no longer matches the conversation')
  } catch (err) {
    if (state.compacting.canceled) return log($, `compaction canceled by a stop, the queue waits for the next turn end: ${(err as Error).message}`)
    // a message that waited (a teammate's, a notification's) started a turn first: that turn is stopped before its next request instead.
    // Its start may not have been seen here, and a prompt submitted now would start a turn before the next compaction, too, each time.
    if (!isTurnRunning(err)) throw err
    Object.assign(turn, { running: true, applyPending: true })
    return log($, `compaction put off to the next request: ${err.message}`)
  } finally {
    state.compacting = null
  }
  const { draft, path, size, before, messages } = applied
  // the conversation no longer holds the queue's ranges, whether or not the repair below succeeds
  await writeQueue($, from, [])
  const written = await repairTranscript($, state, path, size, messages)
  for (const id of written.flatMap(drawnIds)) state.copies.add(drawnId(id))
  const { plans, pruned, removed, rewritten, scale, idx } = draft
  const gone = idx.calls.filter(c => plans.some(p => c.useRow >= p.s && c.useRow <= p.e) && !isProtected(c.name, c.input, config.protectedTools, config.protectedFilePatterns)).map(c => hashSignature(callSignature(c.name, c.input)))
  const estimated = scale === undefined ? undefined : tokensOf(removed, scale)
  await writeStats($, from, recordCompaction(await readStats($, from), { before, estimated, copied: written.length, gone }))
  const delta = `${sized(Math.abs(removed), scale)} ${removed >= 0 ? 'removed' : 'added'}`
  await log($, `compacted ${from}: ${plans.length} ranges compressed, ${pruned.size} tool calls pruned, ${delta} (estimated; measured at the next reply), cache rewrite ${sized(rewritten, scale)}`)
  await pin($, state, `${removed >= 0 ? 'compressed' : 'grew'} ${sized(Math.abs(removed), scale)} (estimate)`)
}

/** Repairs the rows after the compaction's boundary, written after byte `size` of the transcript (see repairPatches), once its
    `messages` are all there; a row the session appended after them is repaired too, as a restart would load it after the boundary.
    Returns the rows the compaction wrote: from the boundary to its last message's attachments. */
async function repairTranscript($: Dollar, state: State, path: string, size: number, messages: number): Promise<Row[]> {
  const { lines, start, end } = await (async () => {
    for (let attempt = 1; ; attempt++) {
      const lines = await readTail($, path, size)
      const rows = lines.map(line => JSON.parse(line))
      const start = rows.findIndex(isBoundary)
      const last = start < 0 ? [] : rows.slice(start + 1).flatMap((row, i) => (isMessage(row) ? [i] : []))
      if (last.length >= messages) {
        // the last message's attachments, one of which may be a message that waited, are the compaction's, too
        const next = rows.findIndex((row, i) => i > start + 1 + last[messages - 1] && row.type !== 'attachment')
        return { lines, start, end: next < 0 ? rows.length : next }
      }
      if (attempt === READ_ATTEMPTS) throw new Error(`${path} holds ${start < 0 ? 'no compaction boundary' : `${last.length} of the ${messages} messages of the compaction`} after byte ${size}`)
      await $.clock.sleep(READ_INTERVAL_MS)
    }
  })()
  const boundary = JSON.parse(lines[start]).uuid
  const { rows, earlier } = await readTranscript($, state, path)
  if (rows[0]?.uuid !== boundary) throw new Error(`${path} lost the compaction boundary ${boundary} while it was read`)
  const after = lines.slice(start + 1)
  const fixed = [...after]
  for (const { line, at, text } of repairPatches(after, { uuids: earlier.uuids, ids: earlier.messageIds }, () => crypto.randomUUID().replaceAll('-', ''))) fixed[line] = fixed[line].slice(0, at) + text + fixed[line].slice(at + text.length)
  const offset = size + lines.slice(0, start + 1).reduce((n, line) => n + utf8Length(line) + 1, 0)
  await patchTranscript($, path, offset, after, fixed)

  return lines.slice(start + 1, end).filter(line => !line.startsWith(API_REQUEST)).map(line => JSON.parse(line))
}

/** Whether the turn should stop before its next request so the queued compressions apply now: the compaction pays.
    Judged on the transcript as it stands, which may lag the latest tool results; they weigh little against the ranges. */
async function isWorthCompacting($: Dollar, config: Config, state: State): Promise<boolean> {
  const { rows, path } = await loadTranscript($, state)
  return compactionPays($, config, await draftCompaction($, rows, path, config))
}

/** The usage of the first request the model answered after the compaction `stats` waits to settle: the first one beyond the rows the
    compaction wrote. */
const firstRequestAfter = (rows: readonly Row[], stats: Stats): TurnUsage | undefined => answeredRequests(rows).find(r => r.first >= stats.segments.at(-1)!.copied!)?.usage

/** Adds the finished turn to the lineage's stats; a turn that counted nothing (an interrupt, an API error) has no usage.
    The first turn after a compaction also settles what it removed, from its first request. */
async function recordTurnStats($: Dollar, state: State, usage: TurnUsage | undefined) {
  const { context } = await $.session.usage()
  if (usage === undefined || context.tokens === undefined) return
  const id = await $.session.id()
  const stats = await readStats($, id)
  const settled = !isAwaitingFirst(stats) ? stats : await readWhen($, state, rows => {
    const request = firstRequestAfter(rows, stats)
    if (request === undefined) throw new LagError(`no answered request after the ${stats.segments.at(-1)!.copied} rows the compaction wrote`)
    return recordFirstRequest(stats, request)
  })
  await writeStats($, id, recordTurn(settled, context.tokens, usage))
}

/** Notes a call of the main loop that repeats one compressed away; `input` carries the tool's arguments beside the engine's own keys. */
async function noteCall($: Dollar, tool: string, input: Record<string, any>) {
  const { tool: _tool, tool_use_id: _id, consent: _consent, agentId: _agent, ...args } = input
  const id = await $.session.id()
  const stats = await readStats($, id)
  const noted = recordCall(stats, hashSignature(callSignature(tool, args)))
  if (noted !== stats) await writeStats($, id, noted)
}

const statusFile = async ($: Dollar, id: string) => `${await claudeDir($)}/dcp-status-${id}`

/** Shows the text at the end of the hint line under the prompt and writes it where the user's statusLine command can read it.
    Not `$.ui.status`: the terminal draws that one as a warning, with a ⚠. */
async function pin($: Dollar, state: State, text: string) {
  state.status = text
  $.ui.invalidate('ui.render')
  await $.fs.write(await statusFile($, await $.session.id()), text)
}

/** Pins the real context size and the saving measured so far of this session's lineage under the prompt. */
async function showStatus($: Dollar, state: State) {
  const { context } = await $.session.usage()
  if (context.tokens === undefined) return
  await pin($, state, `context ${formatTokens(context.tokens)} / ${formatTokens(context.window)} (${Math.round((context.tokens / context.window) * 100)}%) · saved ${formatTokens(savedTokens(await readStats($, await $.session.id())))} so far`)
}

/** A command's output; a failure is its output too, since the engine would skip a hook that throws and print nothing. */
async function answer($: Dollar, work: () => Promise<string | undefined>) {
  try {
    return { text: await work() }
  } catch (err) {
    await log($, `ERROR dcp: ${err instanceof Error ? err.message : String(err)}`)

    return { text: `dcp: ${err instanceof Error ? err.message : String(err)}`, exitCode: 1 }
  }
}

/** The project folder that holds this session's transcript, and with it the archive. */
async function projectDir($: Dollar): Promise<string> {
  const id = await $.session.id()
  const path = await findTranscript($, id)
  if (!path) throw new Error(`no transcript found for session ${id}`)

  return path.slice(0, path.lastIndexOf('/'))
}

/** The next message id, continuing after the highest one in the session's transcript. The transcript is read at the first tag
    that finds it, not at session start, when a resumed session's file may not be resolvable yet; a new session has none.
    Parallel tool results ask at once, so each waits for the one before it: two reading the transcript would take the same id. */
function nextMessageRef($: Dollar, state: State): Promise<string> {
  const ref = state.allocating.then(() => allocateRef($, state))
  state.allocating = ref.catch(() => undefined)
  return ref
}

async function allocateRef($: Dollar, state: State): Promise<string> {
  if (!state.seeded) {
    const { value: last = 0 } = await $.state.get(LAST_REF)
    state.nextRef = Math.max(state.nextRef, last)
    const id = await $.session.id()
    const path = await findTranscript($, id)
    if (path) {
      // ids a compaction dropped stay taken: the model may still quote them
      const transcript = await readTranscript($, state, path)
      state.nextRef = Math.max(state.nextRef, indexRows(conversationRows(transcript)).maxMessageRef, maxTagRef(transcript))
      state.seeded = true
    } else await log($, `no transcript for session ${id} yet: numbering messages from ${state.nextRef + 1}`)
  }

  const ref = messageRef(++state.nextRef)
  await $.state.set(LAST_REF, state.nextRef)

  return ref
}

/** Every live Claude Code process keeps `sessions/<pid>.json` naming its session. Two on one session (a `--resume` of a
    session still open elsewhere) append two branches to one transcript, each numbering its own messages, so ids repeat. */
async function sharedSessionError($: Dollar): Promise<string | undefined> {
  const id = await $.session.id()
  const pid = (await $.process.hookEnv()).CLAUDE_PID
  if (!pid) throw new Error('cannot tell which Claude Code process this is: the hook environment has no CLAUDE_PID')
  const own = Number(pid)
  const dir = `${await claudeDir($)}/sessions`
  const entries = (await $.fs.list(dir)).filter(f => f.kind === 'file' && f.name.endsWith('.json'))
  const live = (await Promise.all(entries.map(async f => JSON.parse(await $.fs.read(`${dir}/${f.name}`)) as { pid: number; sessionId: string; name?: string; tmux?: string })))
    .filter(p => p.sessionId === id)
  const others = live.filter(p => p.pid !== own)
  if (others.length === 0) return undefined
  const named = (p: { pid: number; name?: string; tmux?: string }) => `pid ${p.pid} (${[p.name, p.tmux && `tmux ${p.tmux}`].filter(Boolean).join(', ')})`
  const self = live.find(p => p.pid === own)

  return `your prompt was not sent: this session (${id}) is also open in another Claude Code process, ${others.map(named).join(', ')}, and both writing its history corrupts it. This one is ${self ? named(self) : `pid ${own}`}. Close one of them, then send your prompt again.`
}

/** dcp is off in a `-p` or SDK run: Claude Code refuses a plugin's compaction there (2.1.326), so no compression could apply. */
async function startSession($: Dollar, config: Config, state: State, isInteractive: boolean) {
  state.active = false
  if (!isInteractive) return
  state.active = true
  state.seeded = false // `/resume` starts another session, whose transcript has ids of its own
  Object.assign(state, { turn: newTurn(), unfinished: false })
  await $.command.register({ name: 'dcp-prune', description: 'Ask the model to compress closed work now', argumentHint: '[hint]' })
  await $.command.register({ name: 'dcp-stats', description: 'Show tokens dcp removed and the cache rewrites it caused' })
  await $.tool.register({
    name: TOOL_NAME,
    description: toolDescription(COMPRESS_TOOL),
    inputSchema: INPUT_SCHEMA,
    isDeferred: false,
  })
  await reported($, () => sweepSessions($, config.outputDays))
}

export const register: Register = (on, options) => {
  const config = options as unknown as Config
  const state: State = { nextRef: 0, seeded: false, allocating: Promise.resolve(), turn: newTurn(), unfinished: false, settling: Promise.resolve(), compacting: null, pruning: false, active: false, copying: false, copies: new Set(), drawn: new Set(), status: undefined, known: undefined }

  on('session.start', async ($, e, next) => {
    await startSession($, config, state, e.isInteractive)

    return next(e)
  })

  // A resume, `/clear`, a branch or a rewind draws the conversation on a cleared screen, where nothing stands above the copies.
  // Claude Code reuses each drawing until told otherwise, so the copies would stay hidden.
  on('session.load', ($, e, next) => {
    state.copies.clear()
    $.ui.invalidate('ui.render')
    return next(e)
  })

  on('prompt.compose', async ($, e, next) => {
    if (!state.active) return next(e)
    const { sections } = await next(e)

    return { sections: [...sections, { id: 'dcp:system', text: systemPrompt(COMPRESS_TOOL, config.protectedTools, sections.some(s => s.id === MEMORY_SECTION)), scope: 'session' as const }] }
  })

  on('prompt.submit', async ($, e, next) => {
    if (!state.active || e.isMeta) return next(e)
    const shared = await reported($, () => sharedSessionError($))
    if (shared !== undefined) {
      await report($, new Error(shared))
      return { drop: `dcp: ${shared}` }
    }

    return next({ ...e, context: [...(e.context ?? []), tagLine(await nextMessageRef($, state)).trim()] })
  })

  on('tool.call', async ($, e, next) => {
    if (!state.active) return next(e)
    if (e.agentId !== undefined) return e.tool === COMPRESS_TOOL ? { deny: `${COMPRESS_TOOL} is for the main conversation only; a subagent's messages carry no ids.` } : next(e)
    let result
    if (e.tool !== COMPRESS_TOOL) await noteCall($, e.tool, e)
    if (e.tool === COMPRESS_TOOL) {
      try {
        result = { result: await queueCompress($, config, state, e as unknown as CompressArgs) }
      } catch (err) {
        if (err instanceof PlanError || err instanceof LagError) return { deny: err.message }
        throw err
      }
    } else result = await next(e)
    if (result.deny !== undefined || next.signal.aborted) return result
    state.turn.ran.push(e.tool_use_id)
    state.turn.sinceNudge++
    const nudges = await reported($, () => computeNudges($, config, state))

    return { ...result, context: [...(result.context ?? []), ...nudges, tagLine(await nextMessageRef($, state)).trim()] }
  })

  // This plugin's own compaction is answered here; any other (`/compact`, the engine's threshold) replaces the conversation with a summary
  // the queue knows nothing of, so the queue goes, and with it the measuring of a compaction no request followed yet.
  on('session.compact', async ($, e, next) => {
    if (!state.active || e.agentId !== undefined) return next(e)
    if (state.compacting === null && e.instructions === OWN_COMPACTION) return { skip: 'dcp was reloaded while it compacted; the queue waits for the next turn end' }
    if (state.compacting === null) {
      const result = await next(e)
      if (!('skip' in result && result.skip !== undefined)) await reported($, async () => {
        const id = await $.session.id()
        await writeQueue($, id, [])
        await writeStats($, id, leaveUnmeasured(await readStats($, id)))
      })
      return result
    }
    // a hook that throws is skipped, and Claude Code then summarizes the whole conversation with the model: a failure skips instead
    try {
      return await answerCompaction($, config, state, e.messages)
    } catch (err) {
      await report($, err)
      return { skip: `dcp: ${err instanceof Error ? err.message : String(err)}` }
    }
  })

  on('command.run', { command: 'dcp-prune' }, async ($, e) =>
    answer($, async () => {
      state.pruning = true
      const hint = e.args.trim()
      $.clock.after(SUBMIT_DELAY_MS, async () => {
        try {
          await submitOwn($, prunePrompt(COMPRESS_TOOL, hint))
        } catch (err) {
          state.pruning = false
          await report($, err)
        }
      })

      return undefined
    }),
  )

  on('command.run', { command: 'dcp-stats' }, async $ => answer($, async () => renderStats(await readStats($, await $.session.id()))))

  on('ui.render', { component: 'PromptHint' }, async ($, e, next) => (state.status === undefined ? next(e) : next({ ...e, props: { ...e.props, tail: `dcp: ${state.status}` } })))

  // A compaction clears the screen, and only what it expects not to draw again goes to the scrollback first. The copies it does draw again
  // are hidden below, so the rows on the screen would be lost: a screen of blank rows under them moves them up into the scrollback.
  on('ui.render', { component: 'Spinner' }, async (_$, e, next) => {
    const spinner = await next(e)
    if (state.compacting === null || e.viewport === undefined || e.viewport.isFullscreen !== false) return spinner
    return { type: 'Box', props: { flexDirection: 'column' }, children: [{ type: 'Box', props: { height: e.viewport.rows }, children: [] }, spinner] }
  })

  // Claude Code draws every message a compaction wrote under the ones already on the screen, so the conversation would repeat with each
  // one: the copies are not drawn.
  // Fullscreen draws the whole conversation again each time: its messages stay drawn while the copies are written, and a tool call is drawn
  // once, where it first stood but under its copy's id, so it is never hidden.
  on('ui.render', { component: ['UserMessage', 'AssistantMessage', 'ToolUse', 'ToolResult', 'ToolGroup', 'TurnDuration'] }, async (_$, e, next) => {
    const id = drawnId(e.requestId)
    const isFullscreen = e.viewport?.isFullscreen === true
    const isCopy = isFullscreen && e.component.startsWith('Tool') ? false : state.copies.has(id) || (state.copying && !(isFullscreen && state.drawn.has(id)))
    if (isCopy && e.requestId !== 'placeholder' && !('isExpanded' in e.props && e.props.isExpanded)) return HIDDEN
    if (!state.copying) state.drawn.add(id)
    return next(e)
  })

  // The compress call and its result are between dcp and the model; one that failed is drawn.
  on('ui.render', { component: ['ToolUse', 'ToolResult'] }, async (_$, e, next) => (e.props.tool === COMPRESS_TOOL && !e.props.isErrored && !e.props.isExpanded ? HIDDEN : next(e)))

  // So is the one-word reply dcp asks for after it.
  on('ui.render', { component: 'AssistantMessage' }, async (_$, e, next) => (isCompressReply(e.props.text) ? HIDDEN : next(e)))

  // A block is stored as a user row, so the terminal would draw all it keeps as one message: fold it to one line, all of it on ctrl+o.
  // The messages it keeps stay drawn under that line, user messages dim as typed input and the agent's as markdown, so the conversation reads on across the fold.
  on('ui.render', { component: 'UserMessage' }, async ($, e, next) => {
    const ref = e.props.text.startsWith(COMPRESSED_BLOCK_HEADER) ? trailingRef(e.props.text) : null
    if (e.props.isExpanded) return next(e)
    if (ref === null) {
      const text = isTyped(e.props.origin) ? e.props.text : shown(e.props.text)
      return text === '' ? HIDDEN : next({ ...e, props: { ...e.props, text } })
    }
    const line = `${ref} · compressed conversation section · ${formatTokens(e.props.text.length)} chars (ctrl+o to expand)`
    const said = keptOf(e.props.text, 0)
      .filter(k => k.kind !== 'other')
      .map((k): RenderElement => (k.kind === 'user' ? { type: 'Text', props: { dimColor: true }, children: [`> ${shown(itemBody(k))}`] } : { type: 'Markdown', props: { text: itemBody(k) } }))

    return { type: 'Box', props: { flexDirection: 'column', gap: 1 }, children: [{ type: 'Text', props: { dimColor: true }, children: [line] }, ...said] }
  })

  on('classic.Stop', async ($, e, next) => {
    const result = await next(e)
    // another hook that holds the stop back has its own work for the model, which a word on compressing would end
    if (!state.active || e.stop_hook_active || next.signal.aborted || result.block !== undefined) return result
    const block = await reported($, () => stopReason($, config, state))
    state.turn.ending = block !== undefined

    return block === undefined ? result : { ...result, block }
  })

  // A compression queued mid-turn is applied before the next request: the turn is stopped there, and its end compacts and continues the
  // work with a prompt. The transcript holds the turn's last tool results only once the turn has ended, so the compaction waits for that.
  // Without this the context would only shrink when the turn ends, however long it runs.
  on('turn.step', async function* ($, e, next) {
    // a /dcp-prune turn, or one the Stop hook held back, compacts at its end: it has no task to continue
    const { turn } = state
    if (!state.active || e.agentId !== undefined || !turn.applyPending || state.pruning || turn.ending) return yield* next(e)
    turn.applyPending = false
    // the user may have interrupted the turn meanwhile: it has ended then, and nothing continues it
    if (!(await reported($, () => isWorthCompacting($, config, state))) || state.turn !== turn) return yield* next(e)
    turn.stopped = true
    try {
      await reported($, () => $.turn.abort({ turnId: e.turnId }))
    } catch (err) {
      turn.stopped = false
      throw err
    }

    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: null, usage: null }
  })

  // Esc, on a turn or on the compaction after one: nothing goes on by itself
  on('session.stop', ($, e, next) => {
    state.unfinished = false
    if (state.compacting) state.compacting.canceled = true
    return next(e)
  })

  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) state.turn.running = true
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (!state.active || e.agentId !== undefined) return next(e)
    // closed before anything waits: the next turn may start meanwhile, and the prompt the turn before this one left to submit must see
    // that this end continues the work now, or it would start a turn before this one's compaction, which is refused then
    const { turn, settling: before } = state
    state.turn = newTurn()
    if (turn.stopped) state.unfinished = true
    // beside the other plugins' hooks, not after them: one that never ends would keep the work from going on
    // what fails in it is reported there
    const settling = before.then(() => settleTurn($, config, state, turn, e)).catch(() => undefined)
    state.settling = settling
    void settling.then(() => reported($, () => continueWork($, state, settling))).catch(() => undefined)
    const [result] = await Promise.all([next(e), settling])
    return result
  })
}
