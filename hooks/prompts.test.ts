import { describe, expect, test } from 'claude-code/testing'

import { AFTER_CALL, CONTINUE_PROMPT, limitNudge, prunePrompt, queuedResult, stopPrompt, systemPrompt, toolDescription } from './prompts'

const TOOL = 'mcp__dcp__compress'

describe('systemPrompt', () => {
  test('names the tool, marks injected tags as metadata, and lists protected tools last', () => {
    const text = systemPrompt(TOOL, ['Task', 'Skill'], true)
    expect(text).toContain(`${TOOL} is your only context tool`)
    expect(text).toContain('DROP a range once nothing in it is needed for the upcoming tasks')
    expect(text).toContain('KEEP every message the upcoming tasks need')
    expect(text).toContain('<dcp-message-id> tags')
    expect(text.endsWith('The outputs of `Task`, `Skill` survive compression.')).toBe(true)
    expect(text).not.toMatch(/\n\n\n/)
  })

  test('steers ranges to start and end at tool outputs, leaving prompts and final answers outside', () => {
    const text = systemPrompt(TOOL, [], false)
    expect(text).toContain("Compression always keeps verbatim: the user's messages (up to 30; past that, list marginal ones in drop), your last 10 text messages, and the answers of the last 2 turns.")
    expect(text).toContain("Never compress a turn's final answer: end each range at a tool-output id.")
  })

  test('leaves the timing to the reminders and the recent thread whole, and says nothing about subagents', () => {
    const text = systemPrompt(TOOL, [], false)
    expect(text).toContain('A <dcp-system-reminder> says when it is due and how much to drop; until then, just work.')
    expect(text).toContain('leave the recent thread whole')
    expect(text).not.toMatch(/subagent/i)
  })

  test('adds no protected-tools paragraph without protected tools', () => {
    expect(systemPrompt(TOOL, [], false)).not.toContain('survive compression')
  })

  test('with memory on, asks to save what later sessions need to memory before each call', () => {
    const text = systemPrompt(TOOL, [], true)
    expect(text).toContain(`Before every ${TOOL} call, including those reminders ask for, save densely to memory`)
    expect(text).toContain('(see the Memory section)')
  })

  test('with memory off, asks for no memory writes', () => {
    expect(systemPrompt(TOOL, [], false)).not.toMatch(/memory/i)
  })
})

describe('toolDescription', () => {
  test('carries the id grammar, how blocks merge, save and drop, with the tool name', () => {
    const text = toolDescription(TOOL)
    expect(text).toContain('mNNNN for a message and bN for an earlier compressed block')
    expect(text).toContain('is carried over into the range')
    expect(text).toContain('save: IDs of tool outputs')
    expect(text).toContain('drop: once the conversation keeps more than 30 user messages')
    expect(text).toContain(`one ${TOOL} call`)
  })

  test('asks for ids only and to keep what the upcoming tasks need outside every range', () => {
    const text = toolDescription(TOOL)
    expect(text).toContain('You write IDs only, never content')
    expect(text).toContain('a message the upcoming tasks need must stay outside every range')
  })
})

describe('limitNudge', () => {
  test('is a system-reminder that names the tool and carries the guidance before the closing tag', () => {
    const text = limitNudge(TOOL, 82000, 52000, 'G')
    expect(text.startsWith('<dcp-system-reminder>\n')).toBe(true)
    expect(text).toContain(`over its limit at ~82.0k: call ${TOOL} once, dropping at least ~52.0k of closed work, oldest first`)
    expect(text.endsWith('\n\nG\n</dcp-system-reminder>')).toBe(true)
  })

  test('has no blank guidance slot when there is no guidance', () => {
    expect(limitNudge(TOOL, 82000, 52000, '')).not.toContain('\n\n')
  })
})

describe('stopPrompt', () => {
  test('asks the same of a turn that ends, and for no text around the call', () => {
    const text = stopPrompt(TOOL, 82000, 52000)
    expect(text).toContain('dropping at least ~52.0k')
    expect(text.endsWith(AFTER_CALL)).toBe(true)
  })
})

describe('queuedResult', () => {
  test('says how many messages were queued, when they are removed, and what an earlier call already covered', () => {
    expect(queuedResult(1, ['a skipped'])).toMatch(/^Queued 1 message for compression\. .*once the queue adds up to what the reminder asked for.*\na skipped$/s)
    expect(queuedResult(2, [])).toMatch(/^Queued 2 messages /)
  })
})

describe('CONTINUE_PROMPT', () => {
  test('is one line that claims no compaction, which may have failed', () => {
    expect(CONTINUE_PROMPT).toMatch(/^<dcp-system-reminder>Continue the task[^\n]*<\/dcp-system-reminder>$/)
    expect(CONTINUE_PROMPT).not.toMatch(/compress/i)
  })
})

describe('prunePrompt', () => {
  test('asks for one dropping compress call and a one-word answer, naming the tool', () => {
    const text = prunePrompt(TOOL, '')
    expect(text).toContain(`one ${TOOL} call`)
    expect(text).toContain('Keep every message the upcoming tasks need.')
    expect(text.endsWith(`${AFTER_CALL}</dcp-system-reminder>`)).toBe(true)
    expect(text).not.toContain('Focus')
  })

  test('puts the hint in before the closing instruction', () => {
    expect(prunePrompt(TOOL, 'the audit work')).toContain('Focus: the audit work Write no text before the call;')
  })
})
