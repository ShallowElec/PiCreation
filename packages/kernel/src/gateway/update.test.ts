// Updates of a server installed in a temporary folder, from tarballs made here with `tar`, with no gateway running; the
// worker the gateway waits for is a fake that only says which jobs run.
import { execFile } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { JobList } from '../shared/calls/worker'
import { finishJobs, updateCommand } from './update'

const NODE = '#!/bin/sh\necho v26.13.1\n'

let dir: string
let install: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-update-'))
  install = join(dir, 'install')
  await release(install, 'v1')
})
afterEach(async () => {
  vi.useRealTimers()
  await rm(dir, { recursive: true, force: true })
})

/** Lays out release `version` under `top`: its `app/`, with a Node that answers `--version` as `node` does. */
async function release(top: string, version: string, node = NODE): Promise<void> {
  const app = join(top, 'app')
  await mkdir(join(app, 'node', 'bin'), { recursive: true })
  await mkdir(join(app, 'kernel', 'dist'), { recursive: true })
  await writeFile(join(app, 'node', 'bin', 'node'), node, { mode: 0o755 })
  await writeFile(join(app, 'kernel', 'dist', 'cli.js'), `// ${version}\n`)
}

/** The tarball of release `version`, laid out as `pnpm build:server` makes it. */
async function tarball(version: string, node = NODE): Promise<string> {
  const name = `picreation-server-${version}-linux-x64`
  await release(join(dir, 'build', name), version, node)
  const file = join(dir, `${name}.tar.gz`)
  await promisify(execFile)('tar', ['-czf', file, '-C', join(dir, 'build'), name])
  return file
}

const update = (...args: string[]) => updateCommand(['--install', install, '--root', join(dir, 'root'), ...args], () => undefined)
const versionIn = (folder: string) => readFile(join(install, folder, 'kernel', 'dist', 'cli.js'), 'utf8')

it('update keeps the version before, and --rollback puts it back', async () => {
  await update(await tarball('v2'))
  expect(await versionIn('app')).toBe('// v2\n')
  expect(await versionIn('app.previous')).toBe('// v1\n')

  await update('--rollback')
  expect(await versionIn('app')).toBe('// v1\n')
  expect(await versionIn('app.previous')).toBe('// v2\n')
})

it.each([
  [
    'cut short',
    async () => {
      const file = await tarball('v3')
      const bytes = await readFile(file)
      await writeFile(file, bytes.subarray(0, bytes.length >> 1))
      return file
    },
  ],
  [
    'unlike its .sha256',
    async () => {
      const file = await tarball('v3')
      await writeFile(`${file}.sha256`, `${'0'.repeat(64)}  picreation-server-v3-linux-x64.tar.gz\n`)
      return file
    },
  ],
  ['whose Node does not run here', () => tarball('v3', '#!/bin/sh\nexit 126\n')],
])('a tarball %s changes nothing', async (_, damaged) => {
  await update(await tarball('v2'))

  await expect(update(await damaged())).rejects.toThrow(/什么都没有改/)
  expect(await versionIn('app')).toBe('// v2\n')
  expect(await versionIn('app.previous')).toBe('// v1\n')
  await expect(access(join(install, '.staged'))).rejects.toThrow(/ENOENT/)
})

/** A worker whose one job runs until `endsAt`, recording the calls it is asked to make. */
function worker(endsAt: number) {
  const calls: string[] = []
  const call = async <T>(name: string): Promise<T> => {
    calls.push(name)
    const running = Date.now() < endsAt
    return {
      jobs: [],
      queue: running ? [{ id: 'j1', account: { id: 'a', name: 'A' }, kind: 'image', model: 'm', state: 'running' }] : [],
    } as JobList as T
  }
  return { calls, call }
}

it('the gateway stopping for an update pauses the queue and waits until no job runs', async () => {
  vi.useFakeTimers({ now: 0 })
  const { calls, call } = worker(60_000)
  let finished = false
  void finishJobs(call, true, () => undefined).then(() => (finished = true))

  await vi.advanceTimersByTimeAsync(55_000)
  expect(finished).toBe(false)
  await vi.advanceTimersByTimeAsync(10_000)
  expect(finished).toBe(true)
  expect(calls[0]).toBe('queuePause')
})

it('--now stops without waiting for the job running', async () => {
  const { calls, call } = worker(Infinity)

  await finishJobs(call, false, () => undefined)
  expect(calls).toEqual(['queuePause'])
})

it('the gateway stops for an update after 10 minutes with a job still running', async () => {
  vi.useFakeTimers({ now: 0 })
  const { call } = worker(Infinity)
  const lines: string[] = []
  let finished = false
  void finishJobs(call, true, (line) => lines.push(line)).then(() => (finished = true))

  await vi.advanceTimersByTimeAsync(9 * 60_000)
  expect(finished).toBe(false)
  await vi.advanceTimersByTimeAsync(2 * 60_000)
  expect(finished).toBe(true)
  expect(lines).toEqual([expect.stringContaining('1 jobs still running')])
})
