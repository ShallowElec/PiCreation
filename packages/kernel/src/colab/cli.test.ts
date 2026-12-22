import type * as FsPromises from 'node:fs/promises'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspect } from 'node:util'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ColabCli, type ColabCommandResult } from './cli'
import { colabSd15Recipe } from './recipe'
import { Commands, png } from './testing'

// Lets a test fill the disk, which fails every write, or have it go read-only, which fails removing too.
const disk = vi.hoisted(() => ({ now: 'fine' as 'fine' | 'full' | 'read-only' }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  const failed = (code: string) => Promise.reject(Object.assign(new Error(`${code}: ${disk.now} disk`), { code }))
  return {
    ...actual,
    writeFile: (...args: Parameters<typeof actual.writeFile>) =>
      disk.now === 'fine' ? actual.writeFile(...args) : failed(disk.now === 'full' ? 'ENOSPC' : 'EROFS'),
    rm: (...args: Parameters<typeof actual.rm>) => (disk.now === 'read-only' ? failed('EROFS') : actual.rm(...args)),
  }
})

let dir = ''

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-colab-'))
})

afterEach(async () => {
  disk.now = 'fine'
  await rm(dir, { recursive: true, force: true })
})

/** Runs a job to its end, however it ends, and waits for what comes of its GPU. */
async function run(colab: ColabCli, id: string, signal?: AbortSignal) {
  await Promise.allSettled([colab.execute(id, png(), { prompt: '海', seed: 0 }, signal)])
  await colab.settled()
}

it('runs only the fixed T4 recipe and removes private state after a confirmed release', async () => {
  const commands = new Commands()
  const colab = new ColabCli({ dataDir: dir, runner: commands, id: () => 'worker-1' })

  const stages: string[] = []
  await expect(
    colab.execute('node_1', png(), { prompt: '雾中的灯塔', seed: 7 }, undefined, (event) => stages.push(event.phase ?? '')),
  ).resolves.toEqual(png())
  await colab.settled()

  expect(stages).toEqual(['申请 T4', '上传底图与参数', '生成图片', '下载图片'])
  const actions = commands.calls.map((args) => args.find((arg) => ['version', 'new', 'upload', 'exec', 'download', 'stop'].includes(arg)))
  expect(actions).toEqual(['version', 'new', 'upload', 'upload', 'upload', 'upload', 'exec', 'download', 'stop'])
  expect(commands.calls).toContainEqual(expect.arrayContaining(['new', '--session', 'picreation-node_1-worker1', '--gpu', 'T4']))
  expect(commands.calls).toContainEqual(expect.arrayContaining(['upload', `${colabSd15Recipe.remoteDir}/${colabSd15Recipe.input}`]))
  expect(commands.calls).toContainEqual(expect.arrayContaining(['upload', `${colabSd15Recipe.remoteDir}/${colabSd15Recipe.task}`]))
  expect(commands.calls).toContainEqual(expect.arrayContaining(['upload', `${colabSd15Recipe.remoteDir}/${colabSd15Recipe.script}`]))
  expect(commands.calls).toContainEqual(expect.arrayContaining(['upload', `${colabSd15Recipe.remoteDir}/${colabSd15Recipe.requirements}`]))
  expect(commands.scripts).toEqual([expect.stringContaining('StableDiffusionImg2ImgPipeline')])
  expect(commands.calls).toContainEqual(expect.arrayContaining(['stop', '--session', 'picreation-node_1-worker1']))
  expect(commands.calls.flat()).not.toContain('--all')
  await expect(readFile(commands.configs[0]!)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(colab.status('node_1')).resolves.toBeNull()
  await expect(colab.pending()).resolves.toEqual([])
})

it('retains a task for recovery until its exact session stop succeeds', async () => {
  const commands = new Commands()
  commands.stop = false
  const colab = new ColabCli({ dataDir: dir, runner: commands, id: () => 'worker-2' })

  await run(colab, 'node_2')
  await expect(colab.pending()).resolves.toEqual(['node_2'])
  await expect(colab.status('node_2')).resolves.toMatchObject({ phase: 'release-unconfirmed', session: 'picreation-node_2-worker2' })
  await expect(readFile(commands.configs[0]!)).resolves.toEqual(Buffer.from('session token'))
  await expect(readFile(join(dir, 'jobs', 'node_2', 'input.png'))).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(readFile(join(dir, 'jobs', 'node_2', colabSd15Recipe.script))).rejects.toMatchObject({ code: 'ENOENT' })

  commands.stop = true
  await expect(colab.release('node_2')).resolves.toMatchObject({ phase: 'released' })
  await expect(readFile(commands.configs[0]!)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(colab.pending()).resolves.toEqual([])
  await expect(colab.status('node_2')).resolves.toBeNull()
})

it('clears a stale task only after the CLI confirms there are no active sessions', async () => {
  const commands = new Commands()
  commands.stop = false
  commands.stopText = "[colab] Session 'picreation-node_5-worker5' not found."
  commands.sessions = { code: 0, stdout: '[colab] No active sessions found on server.\n', stderr: '' }
  const colab = new ColabCli({ dataDir: dir, runner: commands, id: () => 'worker-5' })

  await run(colab, 'node_5')
  expect(commands.calls.map((args) => args.find((arg) => ['stop', 'sessions'].includes(arg)))).toContain('sessions')
  await expect(colab.pending()).resolves.toEqual([])
  await expect(colab.status('node_5')).resolves.toBeNull()
})

const NONE = '[colab] No active sessions found on server.\n'
const NOTICE = '\n[colab] A new version of Colab CLI is available: 0.8.2 (current: 0.8.1)\n\n'
const NOTEBOOK = '[?] m-s-abc | Hardware: CPU | Shape: Standard | Variant: DEFAULT\n'
const NAMELESS_GPU = '[?] gpu-t4-s-abc | Hardware: T4 | Shape: Standard | Variant: GPU\n'

it.each<[string, string, string[]]>([
  ['no session, after a notice of a newer CLI', NOTICE + NONE, []],
  ['only a notebook of the person without a GPU', NOTEBOOK, []],
  ['a GPU it has no name for', NOTEBOOK + NAMELESS_GPU, ['node_10']],
  ['nothing this app can read', '[colab] Sessions:\n', ['node_10']],
])('of a session `stop` does not find, trusts a list of %s only as far as it goes', async (_, stdout, pending) => {
  const commands = new Commands()
  commands.stop = false
  commands.stopText = "[colab] Session 'picreation-node_10-worker10' not found."
  commands.sessions = { code: 0, stdout, stderr: '' }
  const colab = new ColabCli({ dataDir: dir, runner: commands, id: () => 'worker-10' })

  await run(colab, 'node_10')

  await expect(colab.pending()).resolves.toEqual(pending)
})

/** Writes `text` as the record of job `id`. */
async function recorded(id: string, text: string) {
  await mkdir(join(dir, 'records'), { recursive: true })
  await writeFile(join(dir, 'records', `${id}.json`), text)
}

it.each([
  ['an empty record', ''],
  ['a record cut short', '{"version":1,"id":"bro'],
  ['another job’s record', '{"version":1,"id":"node_11"}'],
])('lists %s beside a whole one, whose GPU can still be given back', async (_, text) => {
  const commands = new Commands()
  commands.stop = false
  const colab = new ColabCli({ dataDir: dir, runner: commands })
  await recorded('broken', text)
  await run(colab, 'node_11')
  await expect(colab.pending()).resolves.toEqual(['broken', 'node_11'])

  commands.stop = true
  await expect(colab.release('node_11')).resolves.toMatchObject({ phase: 'released' })

  await expect(colab.pending()).resolves.toEqual(['broken'])
})

it('gives back the GPU of a damaged record by the one session listed under its job, and no other', async () => {
  const commands = new Commands()
  const others = ['picreation-broken_2-abc', 'picreation-other-abc']
  for (const session of ['picreation-broken-abc', ...others]) commands.held.add(session)
  commands.sessions = {
    code: 0,
    stdout: [...commands.held].map((name) => `[${name}] gpu-t4-s-${name} | Hardware: T4 | Shape: Standard | Variant: GPU\n`).join(''),
    stderr: '',
  }
  const colab = new ColabCli({ dataDir: dir, runner: commands })
  await recorded('broken', '')

  await expect(colab.release('broken')).resolves.toEqual({ phase: 'released' })

  expect([...commands.held]).toEqual(others)
  await expect(colab.pending()).resolves.toEqual([])
})

it.each<[string, ColabCommandResult]>([
  ['the CLI cannot list the sessions', { code: 1, stdout: '', stderr: 'unable to list sessions' }],
  ['the only GPU running has no name', { code: 0, stdout: NAMELESS_GPU, stderr: '' }],
])('keeps a damaged record, and stops nothing, while %s', async (_, sessions) => {
  const commands = new Commands()
  commands.held.add('picreation-other-abc')
  commands.sessions = sessions
  const colab = new ColabCli({ dataDir: dir, runner: commands })
  await recorded('broken', '')

  await expect(colab.release('broken')).resolves.toMatchObject({ phase: 'release-unconfirmed' })

  expect([...commands.held]).toEqual(['picreation-other-abc'])
  await expect(colab.pending()).resolves.toEqual(['broken'])
})

it('keeps a task when the missing-session message is not paired with a clean sessions result', async () => {
  const commands = new Commands()
  commands.stop = false
  commands.stopText = "[colab] Session 'picreation-node_6-worker6' not found."
  commands.sessions = { code: 0, stdout: '[colab] No active sessions found on server.\n', stderr: 'authentication warning' }
  const colab = new ColabCli({ dataDir: dir, runner: commands, id: () => 'worker-6' })

  await run(colab, 'node_6')
  await expect(colab.pending()).resolves.toEqual(['node_6'])
})

it('stops the recorded session when allocation fails', async () => {
  const commands = new Commands()
  commands.failNew = true
  commands.failureText = 'credentials at /private/token are expired'
  const colab = new ColabCli({ dataDir: dir, runner: commands, id: () => 'worker-3' })

  await expect(colab.execute('node_3', png(), { prompt: '海', seed: 0 })).rejects.toThrow('请在终端运行 colab sessions 登录')
  await colab.settled()
  expect(commands.calls.map((args) => args.find((arg) => ['version', 'new', 'stop'].includes(arg)))).toEqual(['version', 'new', 'stop'])
  expect(commands.calls.flat()).not.toContain('--all')
  await expect(colab.pending()).resolves.toEqual([])
})

it('tells of no GPU left behind when the CLI asked for a sign-in, as it took none', async () => {
  const commands = new Commands()
  commands.failNew = true
  commands.failureText = '\nTo authorize colab-cli, visit this URL in any browser:\n\n  https://accounts.example/auth\n'
  commands.stop = false
  const colab = new ColabCli({ dataDir: dir, runner: commands })

  await expect(colab.execute('node_17', png(), { prompt: '海', seed: 0 })).rejects.toThrow('请在终端运行 colab sessions 登录')
  await colab.settled()

  await expect(colab.pending()).resolves.toEqual([])
})

it.each([
  ['new', '创建 Google Colab 任务失败，请重试'],
  ['upload', '上传任务文件失败，请重试'],
  ['exec', 'Google Colab 运行失败，请重试'],
  ['download', '下载生成结果失败，请重试'],
] as const)('names the failed CLI stage without exposing its output: %s', async (action, message) => {
  const commands = new Commands()
  commands.failAction = action
  commands.failureText = 'internal token=do-not-show /private/path'
  const colab = new ColabCli({ dataDir: dir, runner: commands, id: () => `worker-${action}` })

  await expect(colab.execute(`node_${action}`, png(), { prompt: '海', seed: 0 })).rejects.toThrow(message)
  await expect(colab.execute(`node_${action}2`, png(), { prompt: '海', seed: 0 })).rejects.not.toThrow(/token|private\/path/)
  await colab.settled()
  expect(commands.calls.some((args) => args.includes('stop'))).toBe(true)
})

it.each(['new', 'upload', 'exec', 'download', 'stop'])('logs that %s failed with its exit code, never what it wrote', async (action) => {
  const commands = new Commands()
  commands.failAction = action
  commands.failureText = 'Authorization: Bearer do-not-show'
  const logged: string[] = []
  const colab = new ColabCli({ dataDir: dir, runner: commands, log: (message) => logged.push(message) })

  const [ended] = await Promise.allSettled([colab.execute('node_16', png(), { prompt: '海', seed: 0 })])
  await colab.settled()

  expect(logged).toEqual([`Google Colab: colab ${action} exited with code 1`])
  // As a caller that logs the error itself prints it.
  expect(inspect(ended)).not.toContain('do-not-show')
})

it('keeps the release record with a safe release-stage message', async () => {
  const commands = new Commands()
  commands.stop = false
  commands.stopText = 'internal token=do-not-show'
  const colab = new ColabCli({ dataDir: dir, runner: commands, id: () => 'worker-release' })

  await run(colab, 'node_release')
  await expect(colab.status('node_release')).resolves.toMatchObject({
    phase: 'release-unconfirmed',
    releaseError: '释放 Google Colab GPU 失败，请稍后检查',
  })
})

it('says that the CLI is gone when it keeps a GPU from being released', async () => {
  const commands = new Commands()
  const gone = Object.assign(new Error('spawn colab ENOENT'), { code: 'ENOENT' })
  commands.before = (action) => (action === 'stop' ? Promise.reject(gone) : undefined)
  const colab = new ColabCli({ dataDir: dir, runner: commands })

  await run(colab, 'node_18')

  await expect(colab.release('node_18')).resolves.toEqual({ phase: 'release-unconfirmed', releaseError: '未找到 Google Colab CLI' })
})

it('asks for no GPU while the disk is full, as nothing on it could tell of one left held', async () => {
  disk.now = 'full'
  const commands = new Commands()
  const colab = new ColabCli({ dataDir: dir, runner: commands })

  await run(colab, 'node_19')

  expect(commands.calls).toEqual([['version']])
})

it.each(['new', 'upload', 'exec', 'download'])('gives the GPU back when the disk fills up during %s', async (action) => {
  const commands = new Commands()
  commands.after = (done) => {
    if (done === action) disk.now = 'full'
  }
  const colab = new ColabCli({ dataDir: dir, runner: commands })

  await run(colab, 'node_7')

  expect([...commands.held]).toEqual([])
  await expect(colab.pending()).resolves.toEqual([])
})

it('gives the GPU back, and says so, when no file of the job can be changed or removed', async () => {
  const commands = new Commands()
  commands.after = (done) => {
    if (done === 'download') disk.now = 'read-only'
  }
  const logged: string[] = []
  const colab = new ColabCli({ dataDir: dir, runner: commands, log: (message) => logged.push(message) })

  await run(colab, 'node_8')

  expect([...commands.held]).toEqual([])
  await expect(colab.pending()).resolves.toEqual([])
  expect(logged).toEqual([expect.stringContaining('EROFS')])
})

it('holds the GPU from before it asks for one until it is given back, and says so each time', async () => {
  const commands = new Commands()
  const told: unknown[] = []
  const colab = new ColabCli({ dataDir: dir, runner: commands, now: () => new Date(5000), changed: () => told.push(colab.held()) })
  const pending: Promise<string[]>[] = []
  commands.after = () => pending.push(colab.pending())

  await run(colab, 'node_9')

  expect(told).toEqual([[{ id: 'node_9', since: 5000 }], [{ id: 'node_9', since: 5000, releasing: true }], []])
  // Never both held by its task and left by an earlier one.
  expect((await Promise.all(pending)).flat()).toEqual([])
})

it.each<[string, (commands: Commands, cancel: () => void) => void]>([
  ['succeeded', () => undefined],
  ['failed', (commands) => (commands.failAction = 'exec')],
  ['was cancelled', (commands, cancel) => (commands.after = (action) => action === 'upload' && cancel())],
])('lists a job that %s without its GPU being given back, also after a restart', async (_, end) => {
  const commands = new Commands()
  commands.stop = false
  const cancelled = new AbortController()
  end(commands, () => cancelled.abort())
  const colab = new ColabCli({ dataDir: dir, runner: commands })

  await run(colab, 'node_12', cancelled.signal)

  await expect(colab.pending()).resolves.toEqual(['node_12'])
  await expect(new ColabCli({ dataDir: dir, runner: commands }).pending()).resolves.toEqual(['node_12'])
})

it('gives a GPU back once, whoever asks for it at the same time or again later', async () => {
  const commands = new Commands()
  commands.stop = false
  const colab = new ColabCli({ dataDir: dir, runner: commands })
  await run(colab, 'node_13')
  commands.stop = true

  const released = await Promise.all([colab.release('node_13'), colab.release('node_13')])

  expect([...released, await colab.release('node_13')]).toEqual(Array(3).fill({ phase: 'released' }))
})

it('hands over the picture while the GPU is still being given back', async () => {
  const commands = new Commands()
  const stop = Promise.withResolvers<void>()
  commands.before = (action) => (action === 'stop' ? stop.promise : undefined)
  const colab = new ColabCli({ dataDir: dir, runner: commands })

  await expect(colab.execute('node_14', png(), { prompt: '海', seed: 0 })).resolves.toEqual(png())

  expect(colab.held()).toMatchObject([{ id: 'node_14', releasing: true }])
  stop.resolve()
  await colab.settled()
  expect([...commands.held, ...colab.held()]).toEqual([])
})

it('ends a cancelled job at once, and gives back the GPU that `new` still takes for it', async () => {
  const commands = new Commands()
  const asked = Promise.withResolvers<void>()
  const allocated = Promise.withResolvers<void>()
  commands.before = (action) => {
    if (action !== 'new') return undefined
    asked.resolve()
    return allocated.promise
  }
  const colab = new ColabCli({ dataDir: dir, runner: commands })
  const cancelled = new AbortController()
  const job = colab.execute('node_15', png(), { prompt: '海', seed: 0 }, cancelled.signal)
  await asked.promise

  cancelled.abort(new Error('cancelled'))
  await expect(job).rejects.toThrow('cancelled')

  allocated.resolve()
  await colab.settled()
  expect([...commands.held]).toEqual([])
  await expect(colab.pending()).resolves.toEqual([])
})

it('rejects an invalid input before allocating a session', async () => {
  const commands = new Commands()
  const colab = new ColabCli({ dataDir: dir, runner: commands })

  await expect(colab.execute('node_4', png(256, 512), { prompt: '海', seed: 0 })).rejects.toThrow('512×512 PNG')
  expect(commands.calls).toEqual([])
})

it('does not start OAuth while checking the installed CLI version', async () => {
  const commands = new Commands()
  const colab = new ColabCli({ dataDir: dir, runner: commands })

  await expect(colab.add()).resolves.toMatchObject({ available: true, authorization: 'unknown' })
  expect(commands.calls).toEqual([['version']])
})
