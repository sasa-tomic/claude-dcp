import type { Dollar } from './register'

/** A child to start, never through a shell: on Windows every value reaches PowerShell through `env`, not quoted into its
    script. `shown` is how errors name it. */
export type Child = { argv: string[]; env: Record<string, string>; shown: string }

async function isWindows($: Dollar) {
  return (await $.env.get('OS')) === 'Windows_NT'
}

/** Claude Code's own folder, found as Claude Code finds it: CLAUDE_CONFIG_DIR, else `.claude` in the home folder that
    Node's os.homedir() reads, USERPROFILE on Windows and HOME elsewhere. */
export async function claudeDir($: Dollar): Promise<string> {
  const config = await $.env.get('CLAUDE_CONFIG_DIR')
  if (config) return config
  const windows = await isWindows($)
  const home = windows ? await $.env.get('USERPROFILE') : await $.env.get('HOME')
  if (!home) throw new Error(`cannot find the home folder: ${windows ? 'USERPROFILE' : 'HOME'} is unset`)
  return `${home}/.claude`
}

/** Starts the child in Claude Code's own folder, which exists while it runs. A child inherits the session's cwd otherwise,
    and cannot start (ENOENT) once that directory is gone, as a removed worktree is; every path passed to a child is absolute. */
export async function exec($: Dollar, child: Child, init: { stdin?: string; timeoutMs?: number } = {}) {
  return $.process.run(child.argv, { ...init, cwd: await claudeDir($), env: child.env })
}

export async function run($: Dollar, child: Child) {
  const { exitCode, stderr } = await exec($, child)
  if (exitCode !== 0) throw new Error(`${child.shown} failed: exit ${exitCode}, ${stderr}`)
}

/** How the line of one of Claude Code's per-request API logs starts. */
export const API_REQUEST = '{"type":"api-request'

const unix = (...argv: string[]): Child => ({ argv, env: {}, shown: argv.join(' ') })

/** Every outside command dcp runs. */
const UNIX = {
  mkdir: (dir: string) => unix('mkdir', '-p', dir),
  /** Deletes files and folders; a missing one is no error. */
  remove: (paths: string[]) => unix('rm', '-rf', '--', ...paths),
  /** Deletes the files under `dir` last written more than `minutes` ago. */
  removeOlder: (dir: string, minutes: number) => unix('find', dir, '-type', 'f', '-mmin', `+${minutes}`, '-delete'),
  /** Prints `file` from byte `offset` on. */
  readFrom: (file: string, offset: number) => unix('tail', '-c', `+${offset + 1}`, file),
  /** Writes standard input over `file` from byte `offset` on, in place: the bytes before and after it stay. GNU and uutils dd both
      read `seek` in blocks of `bs`, so one block of `offset` bytes. */
  patchTranscript: (file: string, offset: number) => unix('dd', `of=${file}`, `bs=${offset}`, 'seek=1', 'conv=notrunc', 'status=none'),
}

/** PowerShell's -EncodedCommand: the script as base64 of its UTF-16LE, so no quoting rule of the Windows command line touches it. */
const encode = (script: string) => btoa(script.split('').map(c => String.fromCharCode(c.charCodeAt(0) & 255, c.charCodeAt(0) >> 8)).join(''))

// Windows PowerShell 5.1 ships with every Windows Claude Code runs on; it starts by its full path, since a bare name is looked up
// in the cwd first. Text crosses its console streams as raw UTF-8 bytes through .NET streams, since PowerShell's own pipes
// re-encode it; `trap` turns any failed step into exit 2. Paths go to .NET or to -LiteralPath, never to a wildcard pattern.
const UTF8 = '[Text.UTF8Encoding]::new($false)'
const ps = (exe: string, shown: string, script: string, env: Record<string, string>): Child => ({
  argv: [exe, '-NoProfile', '-NonInteractive', '-EncodedCommand', encode(`$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; $e = [IO.StreamWriter]::new([Console]::OpenStandardError(), ${UTF8}); trap { $e.WriteLine($_); $e.Flush(); exit 2 }; ${script}`)],
  env,
  shown: `powershell ${shown} ${Object.values(env).join(' ')}`,
})

function windows(exe: string): typeof UNIX {
  return {
    mkdir: dir => ps(exe, 'mkdir', '[IO.Directory]::CreateDirectory($env:DCP_PATH) | Out-Null', { DCP_PATH: dir }),
    remove: paths => ps(exe, 'remove', 'foreach ($p in $env:DCP_PATHS -split [char]10) { if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Recurse -Force } }', { DCP_PATHS: paths.join('\n') }),
    removeOlder: (dir, minutes) =>
      ps(exe, 'removeOlder', '$cut = (Get-Date).AddMinutes(-[int]$env:DCP_MINUTES); Get-ChildItem -LiteralPath $env:DCP_PATH -File -Recurse -Force | Where-Object { $_.LastWriteTime -lt $cut } | Remove-Item -Force', { DCP_PATH: dir, DCP_MINUTES: String(minutes) }),
    readFrom: (file, offset) =>
      ps(exe, 'readFrom', '$f = [IO.File]::Open($env:DCP_PATH, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite); $f.Seek([long]$env:DCP_OFFSET, [IO.SeekOrigin]::Begin) | Out-Null; $o = [Console]::OpenStandardOutput(); $f.CopyTo($o); $o.Flush(); $f.Close()', { DCP_PATH: file, DCP_OFFSET: String(offset) }),
    patchTranscript: (file, offset) =>
      ps(exe, 'patchTranscript', '$f = [IO.File]::Open($env:DCP_PATH, [IO.FileMode]::Open, [IO.FileAccess]::Write, [IO.FileShare]::ReadWrite); $f.Seek([long]$env:DCP_OFFSET, [IO.SeekOrigin]::Begin) | Out-Null; [Console]::OpenStandardInput().CopyTo($f); $f.Close()', { DCP_PATH: file, DCP_OFFSET: String(offset) }),
  }
}

/** The commands of the platform Claude Code runs on. */
export async function commands($: Dollar): Promise<typeof UNIX> {
  if (!(await isWindows($))) return UNIX
  const root = await $.env.get('SystemRoot')
  if (!root) throw new Error('cannot find PowerShell: SystemRoot is unset')
  return windows(`${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`)
}
