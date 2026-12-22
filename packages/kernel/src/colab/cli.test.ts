import type * as FsPromises from 'node:fs/promises'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ColabCli, type ColabCommand, type ColabCommandResult } from './cli'
import { colabSd15Recipe } from './recipe'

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

const png = (width = 512, height = 512) => {
  const image = new Uint8Array(24)
  image.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
  new DataView(image.buffer).setUint32(16, width)
  new DataView(image.buffer).setUint32(20, height)
  return image
}

class Commands implements ColabCommand {
  readonly calls: string[][] = []
  readonly scripts: string[] = []
  readonly configs: string[] = []
  failNew = false
  failAction: string | undefined
  failureText = 'allocation denied'
  stop = true
  stopText = 'session unavailable'
  sessions: ColabCommandResult = { code: 1, stdout: '', stderr: 'unable to list sessions' }
  /** The sessions holding a GPU: taken by `new`, even one that fails, and not yet given back by `stop`. */
  readonly held = new Set<string>()
  /** Called as an action ends. */
  after: (action: string) => void = () => undefined

  async run(_: string, args: readonly string[]): Promise<ColabCommandResult> {
    this.calls.push([...args])
    const action = args.find((arg) => ['version', 'new', 'upload', 'exec', 'download', 'stop', 'sessions'].includes(arg))!
    const session = args[args.indexOf('--session') + 1]!
    if (action === 'new') this.held.add(session)
    const result = await this.answer(action, args)
    if (action === 'stop' && result.code === 0) this.held.delete(session)
    this.after(action)
    return result
  }

  private async answer(action: string, args: readonly string[]): Promise<ColabCommandResult> {
    if (action === 'version') return { code: 0, stdout: 'Version: 0.8.1\n', stderr: '' }
    if (args.includes('--logtostderr')) {
      const debug = '2026-12-21 14:14:20,716 - colab_cli.auth - DEBUG - Loading keyring\n'
      if (action === 'stop' && !this.stop) return { code: 1, stdout: '', stderr: debug + this.stopText }
      if (action === 'sessions') return { ...this.sessions, stderr: debug + this.sessions.stderr }
    }
    if (action === this.failAction) return { code: 1, stdout: '', stderr: this.failureText }
    if (action === 'new') {
      const config = args[args.indexOf('--config') + 1]!
      this.configs.push(config)
      await writeFile(config, 'session token')
      if (this.failNew) return { code: 1, stdout: '', stderr: this.failureText }
    }
    if (action === 'exec') {
      const file = args[args.indexOf('--file') + 1]!
      this.scripts.push(await readFile(file, 'utf8'))
    }
    if (action === 'download') {
      await writeFile(args.at(-1)!, png())
      return { code: 0, stdout: '', stderr: '' }
    }
    if (action === 'sessions') return this.sessions
    if (action === 'stop' && !this.stop) return { code: 1, stdout: '', stderr: this.stopText }
    const session = args[args.indexOf('--session') + 1]!
    if (action === 'stop' && !this.held.has(session)) return { code: 1, stdout: '', stderr: `[colab] Session '${session}' not found.\n` }
    return { code: 0, stdout: '', stderr: '' }
  }
}

it('runs only the fixed T4 recipe and removes private state after a confirmed release', async () => {
  const commands = new Commands()
  const colab = new ColabCli({ dataDir: dir, runner: commands, id: () => 'worker-1' })

  const stages: string[] = []
  await expect(
    colab.execute('node_1', png(), { prompt: '雾中的灯塔', seed: 7 }, undefined, (event) => stages.push(event.phase ?? '')),
  ).resolves.toMatchObject({
    image: png(),
    release: 'released',
  })

  expect(stages).toEqual(['申请 T4', '上传底图与参数', '生成图片', '下载图片', '释放 GPU'])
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

  await expect(colab.execute('node_2', png(), { prompt: '潮汐', seed: 8 })).resolves.toMatchObject({ release: 'release-unconfirmed' })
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

  await expect(colab.execute('node_5', png(), { prompt: '渡口', seed: 9 })).resolves.toMatchObject({ release: 'released' })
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

  await colab.execute('node_10', png(), { prompt: '海', seed: 0 })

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
  await colab.execute('node_11', png(), { prompt: '海', seed: 0 })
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

  await expect(colab.execute('node_6', png(), { prompt: '礁石', seed: 10 })).resolves.toMatchObject({ release: 'release-unconfirmed' })
  await expect(colab.pending()).resolves.toEqual(['node_6'])
})

it('stops the recorded session when allocation fails', async () => {
  const commands = new Commands()
  commands.failNew = true
  commands.failureText = 'credentials at /private/token are expired'
  const colab = new ColabCli({ dataDir: dir, runner: commands, id: () => 'worker-3' })

  await expect(colab.execute('node_3', png(), { prompt: '海', seed: 0 })).rejects.toThrow('请在终端运行 colab sessions 登录')
  expect(commands.calls.map((args) => args.find((arg) => ['version', 'new', 'stop'].includes(arg)))).toEqual(['version', 'new', 'stop'])
  expect(commands.calls.flat()).not.toContain('--all')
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
  expect(commands.calls.some((args) => args.includes('stop'))).toBe(true)
})

it('keeps the release record with a safe release-stage message', async () => {
  const commands = new Commands()
  commands.stop = false
  commands.stopText = 'internal token=do-not-show'
  const colab = new ColabCli({ dataDir: dir, runner: commands, id: () => 'worker-release' })

  await expect(colab.execute('node_release', png(), { prompt: '海', seed: 0 })).resolves.toMatchObject({ release: 'release-unconfirmed' })
  await expect(colab.status('node_release')).resolves.toMatchObject({
    phase: 'release-unconfirmed',
    releaseError: '释放 Google Colab GPU 失败，请稍后检查',
  })
})

it.each(['new', 'upload', 'exec', 'download'])('gives the GPU back when the disk fills up during %s', async (action) => {
  const commands = new Commands()
  commands.after = (done) => {
    if (done === action) disk.now = 'full'
  }
  const colab = new ColabCli({ dataDir: dir, runner: commands })

  await Promise.allSettled([colab.execute('node_7', png(), { prompt: '海', seed: 0 })])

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

  await expect(colab.execute('node_8', png(), { prompt: '海', seed: 0 })).resolves.toMatchObject({ release: 'released' })

  expect([...commands.held]).toEqual([])
  await expect(colab.pending()).resolves.toEqual([])
  expect(logged).toEqual([expect.stringContaining('EROFS')])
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
