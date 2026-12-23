import type { SessionMessage } from 'claude-code'
import type { Plan } from './compress'
import { tagLine } from './ids'
import { COMPRESSED_BLOCK_HEADER, assistantText, blockText, isQueuedCommand, tagOf } from './model'
import type { Row } from './rows'

export function wrapBlock(blockId: number, kept: string): string {
  const footer = tagLine(`b${blockId}`)
  const body = kept.trim()
  return body.length === 0 ? `${COMPRESSED_BLOCK_HEADER}\n${footer}` : `${COMPRESSED_BLOCK_HEADER}\n${body}\n\n${footer}`
}

/** A row Claude Code hands a compaction as a message (verified on 2.1.355): not a meta row (a Stop hook's feedback) nor a row shown only
    in the transcript, save the summary of Claude Code's own compaction, which is marked so and handed over all the same. */
export const isMessage = (row: Row) => (row.type === 'user' || row.type === 'assistant') && row.isMeta !== true && (row.isVisibleInTranscriptOnly !== true || row.isCompactSummary === true)

/** What the compaction makes of the transcript's message rows, by row: absent, the message stays as Claude Code has it, with the rows
    after it that it owns (attachments); else the messages built in its place, none to drop it. `rows` is the transcript as it would read
    after, to size it; `firstChanged` the first row whose message changes, from which on the cache is written again. */
export type Compaction = { fates: Map<number, SessionMessage[]>; rows: Row[]; firstChanged: number }

/** The message row each row belongs to: itself, or for any other row (an attachment) the message row before it; -1 before the first. */
function owners(rows: readonly Row[]): number[] {
  let last = -1
  return rows.map((row, i) => (isMessage(row) ? (last = i) : last))
}

/** A message built anew from `edited`'s rows `group`: one user row, or the rows of one assistant message no range holds (results may
    stand between its calls, so a range may hold some of them). */
function built(edited: readonly Row[], group: readonly number[]): SessionMessage {
  const first = edited[group[0]]
  if (first.type === 'assistant') {
    const blocks = group.flatMap(i => (Array.isArray(edited[i].message.content) ? edited[i].message.content : []))
    const toolUses = blocks.filter((b: Row) => b.type === 'tool_use').map((b: Row) => ({ tool_use_id: b.id, tool: b.name, input: b.input ?? {} }))
    return { role: 'assistant', text: group.map(i => assistantText(edited[i])).join(''), toolUses }
  }
  const content = first.message.content
  const blocks: Row[] = typeof content === 'string' ? [{ type: 'text', text: content }] : content
  const toolResults = blocks.filter(b => b.type === 'tool_result').map(b => ({ tool_use_id: b.tool_use_id, text: blockText(b.content), isError: b.is_error === true }))
  return { role: 'user', text: blocks.filter(b => b.type === 'text').map(b => b.text).join(''), toolUses: [], ...(toolResults.length > 0 ? { toolResults } : {}) }
}

/** What a range removes of the attachments in it: this plugin's id tags, the messages the user sent while a turn ran and the token-count
    reminders, stale once the next arrives. Other attachments (an environment change on a `cd`, a file's diagnostics after an edit, the
    instructions and tool listings Claude Code supplies) are state the model still needs. */
const isRemovable = (row: Row) => tagOf(row) !== null || isQueuedCommand(row) || row.attachment?.type === 'total_tokens_reminder'

/** The session context Claude Code attaches anew after every compaction (seen after its boundary in a live session): carried into a
    message's text it would reach the model twice. */
const RESUPPLIED = new Set(['environment', 'model', 'deferred_tools_delta', 'agent_listing_delta', 'mcp_instructions_delta', 'skill_listing', 'instructions', 'session_context', 'date', 'remote_session_change', 'prompt_snapshot'])
export const isResupplied = (row: Row) => RESUPPLIED.has(row.attachment?.type) || String(row.attachment?.hookName ?? '').startsWith('SessionStart')

/** The compaction of `rows` that replaces each plan's range with a block (numbered from `nextBlockId` in range order) and
    builds anew each message whose rows, or rows it owns, `edited` (the rows with the strategies applied, same length) changed or a
    range removes. Claude Code drops every attachment of a message it does not keep, so what they said is carried: a message the user
    sent while a turn ran becomes a message of its own, an id tag ends the text of the message before it, any other attachment the
    model read goes into that text before the id. */
export function planCompaction(rows: readonly Row[], edited: readonly Row[], plans: readonly Plan[], nextBlockId: number): Compaction {
  const owner = owners(rows)
  const inRange = (i: number) => plans.some(p => i >= p.s && i <= p.e)
  const fates = new Map<number, SessionMessage[]>()
  const following = new Map<number, SessionMessage>()
  ;[...plans]
    .sort((a, b) => a.s - b.s)
    .forEach((plan, k) => {
      const messages = rows.flatMap((row, i) => (i >= plan.s && i <= plan.e && isMessage(row) ? [i] : []))
      const block: SessionMessage = { role: 'user', text: wrapBlock(nextBlockId + k, plan.kept), toolUses: [] }
      if (messages.length > 0) {
        fates.set(messages[0], [block])
        for (const i of messages.slice(1)) fates.set(i, [])
        return
      }
      // a range of attachments alone (a task notification the turn took in): its block stands where it starts
      if (owner[plan.s] < 0) throw new Error(`range ${plan.entry.startId}..${plan.entry.endId} (rows ${plan.s}..${plan.e}) holds no message and follows none`)
      following.set(plan.s, block)
    })
  // a message owning context Claude Code supplies anew is built anew too, so the old copy goes instead of piling up a copy per compaction
  const changed = new Set(rows.flatMap((row, i) => ((edited[i] !== row || inRange(i) || isResupplied(row)) && owner[i] >= 0 && !fates.has(owner[i]) ? [owner[i]] : [])))
  for (const m of [...changed].sort((a, b) => a - b)) {
    if (fates.has(m)) continue
    const group = rows[m].type === 'assistant' ? rows.flatMap((row, i) => (row.type === 'assistant' && row.message?.id === rows[m].message.id && !inRange(i) ? [i] : [])) : [m]
    group.forEach((i, k) => fates.set(i, k === 0 ? [built(edited, group)] : []))
  }

  // the attachments of replaced messages, in file order, each carried into the last message built before it
  type Tail = { message: SessionMessage; notes: string[]; ids: string[] }
  let tail = null as Tail | null
  const tails: Tail[] = []
  const append = (m: number, message: SessionMessage) => {
    fates.get(m)!.push(message)
    tails.push((tail = { message, notes: [], ids: [] }))
  }
  rows.forEach((row, i) => {
    const m = owner[i]
    if (i === m) {
      const last = fates.get(m)?.at(-1)
      if (!fates.has(m)) tail = null
      else if (last) tails.push((tail = { message: last, notes: [], ids: [] }))
      return
    }
    if (following.has(i)) append(m, following.get(i)!)
    if (m < 0 || !fates.has(m) || isResupplied(row) || (inRange(i) && isRemovable(row))) return
    if (isQueuedCommand(row)) return append(m, { role: 'user', text: blockText(row.attachment.prompt), toolUses: [] })
    const tag = tagOf(row)
    const note = tag === null ? (edited[i].rendered ?? []).map((r: Row) => String(r.content ?? '')).join('') : ''
    if (tag === null && note === '') return
    if (tail === null) throw new Error(`row ${i} (${row.attachment?.type}) follows message row ${m}, which the compaction replaces, and no message carries it: ${(tag ?? note).slice(0, 200)}`)
    // after an answer (no tool use to pair with a result) or a block, whose id must end its text, a message of its own carries it
    if (tail.message.role === 'assistant' && tail.message.toolUses.length > 0) throw new Error(`row ${i} (${row.attachment?.type}) sits between tool calls and their results: ${(tag ?? note).slice(0, 200)}`)
    if (tail.message.role === 'assistant' || tail.message.text.startsWith(COMPRESSED_BLOCK_HEADER)) append(m, { role: 'user', text: '', toolUses: [] })
    if (tag !== null) tail!.ids.push(tagLine(tag).trim())
    else tail!.notes.push(note)
  })
  for (const { message, notes, ids } of tails) message.text = [message.text, ...notes, ...ids].filter(Boolean).join('\n')

  const after = rows.flatMap((row, i): Row[] => {
    const m = owner[i]
    if (!fates.has(m)) return [row]
    if (i !== m) return []
    return fates.get(m)!.map(message => ({ type: message.role, message: { role: message.role, content: [{ type: 'text', text: message.text }, ...message.toolUses.map(u => ({ type: 'tool_use', ...u })), ...(message.toolResults ?? []).map(r => ({ type: 'tool_result', ...r }))] } }))
  })

  return { fates, rows: after, firstChanged: Math.min(...fates.keys()) }
}

/** The list a session.compact hook hands back for `messages` (one per transcript message row, each with the row's uuid as its handle):
    each message as `fates` has it. Throws when a message is not in `rows`, when the list does not start at their first message (the
    engine hands over at most 4096: the rest would be lost) or when a planned message is missing. */
export function compactionMessages(messages: readonly SessionMessage[], rows: readonly Row[], { fates }: Compaction): SessionMessage[] {
  const at = new Map(rows.map((row, i) => [row.uuid, i]))
  const first = rows.find(isMessage)?.uuid
  if (messages[0]?.handle !== first) throw new Error(`the compaction's messages start at ${messages[0]?.handle}, not at the transcript's first message ${first}: the messages before would be lost`)
  const pending = new Set(fates.keys())
  const out = messages.flatMap(message => {
    const i = at.get(message.handle)
    if (i === undefined) throw new Error(`the compaction's message ${message.handle} is not in the transcript`)
    if (!fates.has(i)) return [message]
    pending.delete(i)
    return fates.get(i)!
  })
  if (pending.size > 0) {
    const handed = messages.map(m => at.get(m.handle)!)
    const near = (row: number) => {
      const k = handed.findIndex(i => i > row)
      return handed.slice(Math.max(0, (k < 0 ? handed.length : k) - 2), k < 0 ? handed.length : k + 2).map(i => `${i} ${rows[i].type} ${rows[i].uuid}`).join(', ')
    }
    throw new Error(`the compaction's messages lack transcript rows ${[...pending].map(i => `${i} (${rows[i].type} ${rows[i].uuid}; handed around it: ${near(i)})`).join(', ')}, which it was to replace`)
  }
  return out
}

/** Where `value` stands in `line`, which must hold it once. */
function onlyAt(line: string, value: string): number {
  const at = line.indexOf(value)
  if (at < 0 || line.indexOf(value, at + 1) >= 0) throw new Error(`expected ${value} once in a transcript row: ${line.slice(0, 200)}`)
  return at
}

/** A message id as long as `old`, so the row keeps its length. */
export function freshMessageId(old: string, random: () => string): string {
  const prefix = 'msg_dcp'
  if (old.length <= prefix.length) throw new Error(`message id ${old} is too short to replace in place`)
  let id = prefix
  while (id.length < old.length) id += random()
  return id.slice(0, old.length)
}

/** `text` written over line `line` from its character `at`, as long as what it replaces. */
export type Patch = { line: number; at: number; text: string }

/** What sets right Claude Code's compaction's mistakes in the rows it keeps (`lines`, the transcript lines after its boundary), which a
    `--resume` would load wrong: a kept tool result still points at its call's row before the boundary (the compressed range comes back),
    and a kept assistant row keeps its message id (Claude Code merges every row sharing one, its copies before the boundary included).
    `before` holds the uuids and the message ids of the rows before the boundary. Each patch overwrites an id with one as long, so it is
    written in place over a file Claude Code may append to meanwhile. */
export function repairPatches(lines: readonly string[], before: { uuids: ReadonlySet<string>; ids: ReadonlySet<string> }, random: () => string): Patch[] {
  const rows: Row[] = lines.map(line => JSON.parse(line))
  const callRow = new Map<string, string>(rows.flatMap(row => (row.type === 'assistant' && Array.isArray(row.message?.content) ? row.message.content.filter((b: Row) => b.type === 'tool_use').map((b: Row): [string, string] => [b.id, row.uuid]) : [])))
  const fresh = new Map<string, string>()
  return rows.flatMap((row, line) => {
    const patches: Patch[] = []
    if (typeof row.parentUuid === 'string' && before.uuids.has(row.parentUuid)) {
      const results = Array.isArray(row.message?.content) ? row.message.content.filter((b: Row) => b.type === 'tool_result') : []
      const parent = results.length === 1 ? callRow.get(results[0].tool_use_id) : undefined
      if (parent === undefined || parent.length !== row.parentUuid.length) throw new Error(`row ${row.uuid} after the compaction points at ${row.parentUuid} before it, and is no tool result whose call it kept`)
      const field = `"parentUuid":"${row.parentUuid}"`
      patches.push({ line, at: onlyAt(lines[line], field) + field.length - parent.length - 1, text: parent })
    }
    const id = row.type === 'assistant' ? row.message?.id : undefined
    if (typeof id === 'string' && before.ids.has(id)) {
      if (!fresh.has(id)) fresh.set(id, freshMessageId(id, random))
      const field = `"id":"${id}"`
      patches.push({ line, at: onlyAt(lines[line], field) + field.length - id.length - 1, text: fresh.get(id)! })
    }
    return patches
  })
}

/** Whether `$.session.compact` refused because a turn runs, which it says in its message alone (verified on 2.1.355). */
export const isTurnRunning = (err: unknown): err is Error => err instanceof Error && err.message.includes('$.session.compact: a turn is running')
