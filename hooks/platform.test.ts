import { describe, expect } from 'claude-code/testing'

import { test, HOME, PROJECT, compress, complete, conversation, start, world } from './world.fixture'

const WINDOWS = { OS: 'Windows_NT', USERPROFILE: HOME, HOME: '/c/Users/u', SystemRoot: 'C:\\Windows' }

describe('on Windows', () => {
  async function compact($: any, on: any, extra = {}) {
    const w = world(on, { tokens: 100, rows: () => conversation().rows, env: WINDOWS, saved: true, ...extra })
    await start($)
    await compress($, [{ startId: 'm0002', endId: 'm0003', summary: 'GOAL: did the thing' }])
    await complete($)

    return w
  }

  test('reads, repairs and sweeps through PowerShell scripts that take every path from the environment, none quoted in', async ($, on) => {
    const { seen } = await compact($, on)
    expect(seen.toasts.at(-1)).toContain('dcp: compressed 1 range(s)')
    expect(seen.patches.length).toBeGreaterThan(0)
    expect(seen.shell).toContainEqual(['find', `${PROJECT}/dcp-outputs`, '-type', 'f', '-mmin', '+14400', '-delete'])
    for (const script of seen.scripts) expect(script).not.toContain(HOME)
  })

  test('names the failed PowerShell command and its values', async ($, on) => {
    const { seen } = await compact($, on, { failing: 'find' })
    expect(seen.toasts[0]).toContain(`dcp: powershell removeOlder ${PROJECT}/dcp-outputs 14400 failed: exit 1, denied`)
  })

  test('reports loudly when SystemRoot is unset, so PowerShell cannot be found', async ($, on) => {
    const { seen } = world(on, { rows: () => conversation().rows, env: { ...WINDOWS, SystemRoot: '' }, saved: true })
    await start($)
    expect(seen.toasts).toEqual(['dcp: cannot find PowerShell: SystemRoot is unset'])
  })
})
