import type * as FsPromises from 'node:fs/promises'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspect } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ColabCli, processCommand } from './cli'
import { COLAB_GPU_MISMATCH, colabSd15Recipe } from './recipe'
import { Commands, failed, ok, png, SAID } from './testing'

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
  vi.useRealTimers()
  vi.unstubAllEnvs()
  await rm(dir, { recursive: true, force: true })
})

/** Runs a job to its end, however it ends, and waits for what comes of its GPU. */
async function run(colab: ColabCli, id: string, signal?: AbortSignal) {
  await Promise.allSettled([colab.execute(id, png(), { prompt: '海', seed: 0 }, signal)])
  await colab.settled()
}

/** The jobs that left a GPU, as far as `colab` knows. */
const left = async (colab: ColabCli) => (await colab.pending()).map(({ id }) => id)

/** What is said of a GPU that may still be there. */
const UNCLEAR = '无法确认是否已释放，请在 Colab 的「管理会话」中查看'

/** A runtime of the person's own beside the task's, which the CLI has no name for. */
const notebook = (variant: 'GPU' | 'DEFAULT') => ({ endpoint: 'm-s-abc', account: 'someone@example.com', variant })
/** What `stop` answers for a session the CLI does not know. */
const notFound = (session: string) => failed(`[colab] Session '${session}' not found.\n`)
/** The list of `names`, each a session with a GPU. */
const listed = (...names: string[]) =>
  ok(names.map((name, i) => `[${name}] gpu-t4-s-${i} | Hardware: T4 | Shape: Standard | Variant: GPU\n`).join(''))

it('runs only the fixed T4 recipe and removes private state after a confirmed release', async () => {
  const commands = new Commands()
  const colab = new ColabCli({ dataDir: dir, runner: commands, id: () => 'worker-1' })

  const stages: string[] = []
  await expect(
    colab.execute('node_1', png(), { prompt: '雾中的灯塔', seed: 7 }, undefined, (event) => stages.push(event.phase ?? '')),
  ).resolves.toEqual(png())
  await colab.settled()

  expect(stages).toEqual(['申请 T4', '上传底图与参数', '生成图片', '下载图片'])
  expect(commands.actions).toEqual(['version', 'whoami', 'new', 'upload', 'upload', 'upload', 'upload', 'exec', 'download', 'stop'])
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
  commands.on.stop = () => failed(SAID.unavailable)
  const colab = new ColabCli({ dataDir: dir, runner: commands, id: () => 'worker-2' })

  await run(colab, 'node_2')
  await expect(colab.pending()).resolves.toEqual([{ id: 'node_2', error: UNCLEAR }])
  await expect(colab.status('node_2')).resolves.toMatchObject({ session: 'picreation-node_2-worker2', releaseError: UNCLEAR })
  await expect(readFile(commands.configs[0]!)).resolves.toEqual(Buffer.from('session token'))
  await expect(readFile(join(dir, 'jobs', 'node_2', 'input.png'))).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(readFile(join(dir, 'jobs', 'node_2', colabSd15Recipe.script))).rejects.toMatchObject({ code: 'ENOENT' })

  delete commands.on.stop
  await expect(colab.release('node_2')).resolves.toMatchObject({ phase: 'released' })
  await expect(readFile(commands.configs[0]!)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(colab.pending()).resolves.toEqual([])
  await expect(colab.status('node_2')).resolves.toBeNull()
})

it.each<[string, (commands: Commands) => void, string[]]>([
  ['no session, after a notice of a newer CLI', (commands) => (commands.besides.stdout = SAID.newer), []],
  ['no session, with a warning of a locked keyring', (commands) => (commands.besides.stderr = SAID.locked), []],
  ['only a notebook of the person without a GPU', (commands) => commands.running.push(notebook('DEFAULT')), []],
  ['a GPU it has no name for', (commands) => commands.running.push(notebook('GPU')), ['node_10']],
  ['nothing this app can read', (commands) => (commands.on.sessions = () => ok('[colab] Sessions:\n')), ['node_10']],
  [
    // As it answers with `--auth=adc`.
    'no session as nobody was signed in',
    (commands) => (commands.on.sessions = async (go) => ({ ...(await go()), stderr: 'No valid default credentials found.\n' })),
    ['node_10'],
  ],
])('of a session `stop` does not find, trusts a list of %s only as far as it goes', async (_, since, pending) => {
  const commands = new Commands()
  commands.on.stop = () => {
    commands.running.shift()
    since(commands)
    return notFound('picreation-node_10-worker10')
  }
  const colab = new ColabCli({ dataDir: dir, runner: commands, id: () => 'worker-10' })

  await run(colab, 'node_10')

  await expect(left(colab)).resolves.toEqual(pending)
})

it('counts a GPU as given back once Colab lists it no more, whatever `stop` failed for', async () => {
  const commands = new Commands()
  commands.on.stop = async (go) => {
    await go()
    return failed(SAID.reset)
  }
  const colab = new ColabCli({ dataDir: dir, runner: commands })

  await run(colab, 'node_30')

  await expect(left(colab)).resolves.toEqual([])
})

/** Writes `text` as the record of job `id`. */
async function recorded(id: string, text: string) {
  await mkdir(join(dir, 'records'), { recursive: true })
  await writeFile(join(dir, 'records', `${id}.json`), text)
}

const RECORD = {
  version: 1,
  id: 'broken',
  session: 'picreation-broken-abc',
  account: '',
  phase: 'running',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '',
}
const DAMAGED: [string, string][] = [
  ['an empty record', ''],
  ['a record cut short', '{"version":1,"id":"bro'],
  ['another job’s record', JSON.stringify({ ...RECORD, id: 'other', session: 'picreation-other-abc' })],
  ['a record that names another job’s session', JSON.stringify({ ...RECORD, session: 'picreation-other-abc' })],
]

it.each(DAMAGED)('lists %s beside a whole one, whose GPU can still be given back', async (_, text) => {
  const commands = new Commands()
  commands.on.stop = () => failed(SAID.unavailable)
  const colab = new ColabCli({ dataDir: dir, runner: commands })
  await recorded('broken', text)
  await run(colab, 'node_11')
  await expect(left(colab)).resolves.toEqual(['broken', 'node_11'])

  delete commands.on.stop
  await expect(colab.release('node_11')).resolves.toMatchObject({ phase: 'released' })

  await expect(left(colab)).resolves.toEqual(['broken'])
})

it.each(DAMAGED)('gives back the GPU of %s by the one session listed under its job, and no other', async (_, text) => {
  const commands = new Commands()
  commands.on.stop = () => failed(SAID.unavailable)
  const colab = new ColabCli({ dataDir: dir, runner: commands })
  await run(colab, 'broken')
  commands.running.push(notebook('GPU'))
  await recorded('broken', text)

  delete commands.on.stop
  await expect(colab.release('broken')).resolves.toEqual({ phase: 'released' })

  expect(commands.running).toEqual([notebook('GPU')])
  expect(commands.calls.flat()).not.toContain('picreation-other-abc')
  await expect(colab.pending()).resolves.toEqual([])
})

it.each([
  ['the CLI cannot list the sessions', failed(SAID.unavailable)],
  ['the only GPU running has no name', listed('?')],
  ['several sessions run under its job', listed('picreation-broken-abc', 'picreation-broken-def')],
  ['none is listed, as for another account than the job’s', ok('[colab] No active sessions found on server.\n')],
])('keeps a damaged record, and stops nothing, while %s', async (_, sessions) => {
  const commands = new Commands()
  commands.on.sessions = () => sessions
  const colab = new ColabCli({ dataDir: dir, runner: commands })
  await recorded('broken', '')

  await expect(colab.release('broken')).resolves.toEqual({ phase: 'release-unconfirmed', releaseError: UNCLEAR })

  expect(commands.actions).not.toContain('stop')
  await expect(colab.pending()).resolves.toEqual([{ id: 'broken', error: UNCLEAR }])
})

it('stops no session of another job whose id starts like that of a damaged record', async () => {
  const commands = new Commands()
  commands.on.sessions = () => listed('picreation-broken_2-abc')
  const colab = new ColabCli({ dataDir: dir, runner: commands })
  await recorded('broken', '')

  await colab.release('broken')

  expect(commands.actions).not.toContain('stop')
})

it('says in its own words that the records cannot be read, and logs the system’s', async () => {
  await writeFile(join(dir, 'records'), 'a file where the folder was')
  const logged: string[] = []
  const colab = new ColabCli({ dataDir: dir, runner: new Commands(), log: (message) => logged.push(message) })

  await expect(colab.pending()).rejects.toThrow(/^无法读取任务记录，请检查应用数据文件夹的权限$/)

  expect(logged).toEqual([expect.stringContaining('ENOTDIR')])
})

it.each([
  ['whole', undefined],
  ['damaged', ''],
])('tells no more of a GPU with a %s record once the person says they ended it', async (_, text) => {
  const commands = new Commands()
  commands.on.stop = () => failed(SAID.unavailable)
  const colab = new ColabCli({ dataDir: dir, runner: commands })
  await run(colab, 'node_29')
  if (text !== undefined) await recorded('node_29', text)
  await expect(left(colab)).resolves.toEqual(['node_29'])

  await colab.ended('node_29')

  await expect(colab.pending()).resolves.toEqual([])
  await expect(new ColabCli({ dataDir: dir, runner: commands }).pending()).resolves.toEqual([])
})

it.each([
  ['during its task', 'download'],
  ['since', 'stop'],
] as const)('leaves a GPU alone and unreleased while another Google account, signed in %s, cannot see it', async (_, action) => {
  const commands = new Commands()
  const { account } = commands
  commands.on[action] = async (go) => {
    const did = action === 'stop' ? failed(SAID.unavailable) : await go()
    commands.account = 'other@example.com'
    return did
  }
  const colab = new ColabCli({ dataDir: dir, runner: commands })
  await run(colab, 'node_31')
  await expect(left(colab)).resolves.toEqual(['node_31'])
  delete commands.on[action]

  const asked = commands.actions.length
  await expect(colab.release('node_31')).resolves.toMatchObject({ releaseError: `请登录开始任务时使用的 Google 账号。${UNCLEAR}` })
  expect(commands.actions.slice(asked)).toEqual(['whoami'])

  commands.account = account
  await expect(colab.release('node_31')).resolves.toEqual({ phase: 'released' })
  expect(commands.running).toEqual([])
})

it('asks for no GPU while the sign-in does not tell its account, as another could not be told from it later', async () => {
  const commands = new Commands()
  commands.account = '<unavailable: token has no userinfo.email scope>'

  await run(new ColabCli({ dataDir: dir, runner: commands }), 'node_36')

  expect(commands.actions).toEqual(['version', 'whoami'])
})

it('records the account a task runs under without its address', async () => {
  const commands = new Commands()
  let kept = ''
  commands.on.new = async (go) => {
    kept = await readFile(join(dir, 'records', 'node_32.json'), 'utf8')
    return go()
  }

  await run(new ColabCli({ dataDir: dir, runner: commands }), 'node_32')

  expect(kept).toContain('"account":"')
  expect(kept).not.toContain('someone')
})

it.each([
  ['nobody is signed in', SAID.signIn, '在「引擎与平台」登录 Google'],
  ['the sign-in was taken back', SAID.revoked, '在「引擎与平台」登录 Google'],
  ['Google does not answer who is', SAID.unknown, '无法连接 Google Colab，请检查网络'],
])('asks for no GPU while %s', async (_, stderr, message) => {
  const commands = new Commands()
  commands.on.whoami = () => failed(stderr)
  const colab = new ColabCli({ dataDir: dir, runner: commands })

  await expect(colab.execute('node_33', png(), { prompt: '海', seed: 0 })).rejects.toThrow(message)

  expect(commands.actions).not.toContain('new')
  expect(colab.held()).toEqual([])
  await expect(colab.pending()).resolves.toEqual([])
})

it.each<[string, (commands: Commands) => void]>([
  ['at its start', (commands) => (commands.offline = true)],
  [
    'later',
    (commands) =>
      (commands.on.upload = (go) => {
        commands.offline = true
        return go()
      }),
  ],
])('says of a task that has no network %s just that, though the CLI asks for a sign-in', async (_, cut) => {
  const commands = new Commands()
  cut(commands)
  const colab = new ColabCli({ dataDir: dir, runner: commands })

  await expect(colab.execute('node_39', png(), { prompt: '海', seed: 0 })).rejects.toThrow('无法连接 Google Colab，请检查网络')

  await colab.settled()
})

it('gives back the GPU of a `new` that failed after it got one', async () => {
  const commands = new Commands()
  commands.on.new = async (go) => {
    await go()
    return failed(SAID.diskFull)
  }
  const colab = new ColabCli({ dataDir: dir, runner: commands })

  await run(colab, 'node_3')

  expect(commands.actions).toEqual(['version', 'whoami', 'new', 'stop'])
  expect(commands.calls.flat()).not.toContain('--all')
  expect(commands.running).toEqual([])
  await expect(colab.pending()).resolves.toEqual([])
})

it.each([
  ['nobody is signed in', SAID.signIn, '在「引擎与平台」登录 Google'],
  ['Colab refuses the sign-in', SAID.unauthorized, '在「引擎与平台」登录 Google'],
  ['the account has too many sessions', SAID.tooMany, '请先关闭 Colab 中的其他会话'],
  ['the account has no quota for a T4', SAID.noQuota, 'Google Colab 当前额度不足'],
])('takes no GPU of the person’s own for one left by a task that got none, as %s', async (_, stderr, message) => {
  const commands = new Commands()
  commands.running.push(notebook('GPU'))
  commands.on.new = () => failed(stderr)
  const colab = new ColabCli({ dataDir: dir, runner: commands })

  await expect(colab.execute('node_17', png(), { prompt: '海', seed: 0 })).rejects.toThrow(message)
  await colab.settled()

  await expect(colab.pending()).resolves.toEqual([])
})

it.each(['reserve', 'task'])('cleans up a confirmed refusal before the next %s attempt, whose GPU may need recovery', async (kind) => {
  const commands = new Commands()
  commands.on.new = () => failed(SAID.tooMany)
  const colab = new ColabCli({ dataDir: dir, runner: commands })
  const allocated = vi.fn()
  const attempt = () =>
    kind === 'reserve'
      ? colab.reserve('node_40', 'H100', commands.account, new AbortController().signal)
      : colab.execute('node_40', png(), { prompt: '海', seed: 0 }, undefined, undefined, { gpu: 'H100', allocated })

  await expect(attempt()).rejects.toMatchObject({ failure: 'full', stage: 'create', message: 'Colab 暂时没有可用的 GPU，请稍后重试' })
  expect([...colab.held(), ...(await colab.pending())]).toEqual([])
  await expect(colab.status('node_40')).resolves.toBeNull()
  expect(allocated).not.toHaveBeenCalled()

  delete commands.on.new
  commands.on.stop = () => failed(SAID.unavailable)
  await attempt()
  if (kind === 'reserve') await colab.release('node_40')
  expect(allocated).toHaveBeenCalledTimes(kind === 'task' ? 1 : 0)
  await colab.settled()
  expect(commands.running).toMatchObject([{ gpu: 'H100' }])
  await expect(left(colab)).resolves.toEqual(['node_40'])
})

it.each([
  ['failed', failed(SAID.unavailable)],
  ['empty output', ok()],
  ['cut short', ok('[name] gpu-t4-s-2 | Hardware: T4\n[colab] No active sessions found on server.\n')],
  ['contradictory', ok(`${listed('mine').stdout}[colab] No active sessions found on server.\n`)],
  ['unauthenticated', { ...ok('[colab] No active sessions found on server.\n'), stderr: 'No valid default credentials found.\n' }],
] as const)('does not report a retryable capacity failure with a %s session list', async (_, result) => {
  const commands = new Commands()
  commands.on.new = () => failed(SAID.tooMany)
  commands.on.sessions = () => result
  const colab = new ColabCli({ dataDir: dir, runner: commands })

  await expect(colab.execute('node_40', png(), { prompt: '海', seed: 0 })).rejects.toMatchObject({ stage: 'check', failure: 'failed' })

  expect([...colab.held(), ...(await colab.pending())]).toEqual([])
  expect(commands.actions).not.toContain('stop')
})

it.each([
  ['new', /^创建 Google Colab 任务失败$/],
  ['upload', /^上传任务文件失败$/],
  ['exec', /^Google Colab 运行失败$/],
  ['download', /^下载生成结果失败$/],
] as const)('names the failed CLI stage without exposing its output: %s', async (action, message) => {
  const commands = new Commands()
  commands.on[action] = () => failed('internal token=do-not-show /private/path')
  const colab = new ColabCli({ dataDir: dir, runner: commands, id: () => `worker-${action}` })

  await expect(colab.execute(`node_${action}`, png(), { prompt: '海', seed: 0 })).rejects.toThrow(message)
  await expect(colab.execute(`node_${action}2`, png(), { prompt: '海', seed: 0 })).rejects.not.toThrow(/token|private\/path/)
  await colab.settled()
  expect(commands.actions).toContain('stop')
})

it('tells a first-time account to accept the terms in a browser, and one that did to try again later', async () => {
  const commands = new Commands()
  commands.on.new = () => failed(SAID.firstTime)
  const colab = new ColabCli({ dataDir: dir, runner: commands })

  const said = '请先在浏览器中打开 Colab 并接受条款；如已接受，请稍后重试'
  await expect(colab.execute('node_37', png(), { prompt: '海', seed: 0 })).rejects.toThrow(said)

  await colab.settled()
})

it.each(['whoami', 'new', 'upload', 'exec', 'download', 'stop'] as const)(
  'logs that %s failed with its exit code, never what it wrote',
  async (action) => {
    const commands = new Commands()
    commands.on[action] = async (go) => {
      await go()
      return failed('Authorization: Bearer do-not-show')
    }
    const logged: string[] = []
    const colab = new ColabCli({ dataDir: dir, runner: commands, log: (message) => logged.push(message) })

    const [ended] = await Promise.allSettled([colab.execute('node_16', png(), { prompt: '海', seed: 0 })])
    await colab.settled()

    expect(logged).toEqual([`Google Colab: colab ${action} exited with code 1`])
    // As a caller that logs the error itself prints it.
    expect(inspect(ended)).not.toContain('do-not-show')
  },
)

const SIGN_IN = `请在「引擎与平台」登录 Google，或在终端运行 colab sessions。${UNCLEAR}`
it.each([
  ['the CLI asks for a sign-in', SAID.signIn, SIGN_IN],
  ['Colab refuses the sign-in', SAID.unauthorized, SIGN_IN],
  ['Colab does not serve the account', SAID.forbidden, SIGN_IN],
  ['there is no connection', SAID.offline, `无法连接 Google Colab，请检查网络。${UNCLEAR}`],
  ['the connection breaks', SAID.reset, `无法连接 Google Colab，请检查网络。${UNCLEAR}`],
  ['Colab is down', SAID.unavailable, UNCLEAR],
  ['the CLI fails in words of no known kind', 'internal token=do-not-show', UNCLEAR],
])('keeps with the record why it cannot tell whether the GPU was given back when %s', async (_, stderr, releaseError) => {
  const commands = new Commands()
  commands.on.stop = commands.on.sessions = () => failed(stderr)
  const colab = new ColabCli({ dataDir: dir, runner: commands })

  await run(colab, 'node_25')

  await expect(colab.status('node_25')).resolves.toMatchObject({ releaseError })
})

it('tells a download the notebook could not make from a lost connection to Colab', async () => {
  const commands = new Commands()
  commands.on.exec = () => failed("ConnectionError: HTTPSConnectionPool(host='huggingface.co', port=443): Max retries exceeded\n")
  const colab = new ColabCli({ dataDir: dir, runner: commands })

  await expect(colab.execute('node_26', png(), { prompt: '海', seed: 0 })).rejects.toThrow('Google Colab 运行失败')

  await colab.settled()
})

it('reports a device mismatch without passing along the notebook output', async () => {
  const commands = new Commands()
  commands.on.exec = () => ({ code: 1, stdout: `RuntimeError: ${COLAB_GPU_MISMATCH}: T4\nprivate`, stderr: SAID.locked })
  const colab = new ColabCli({ dataDir: dir, runner: commands })

  await expect(colab.execute('wrong_gpu', png(), { prompt: '海', seed: 0 })).rejects.toMatchObject({
    stage: 'run',
    failure: 'hardware',
    message: COLAB_GPU_MISMATCH,
  })
  await colab.settled()
})

it('says that the CLI is gone when it keeps a GPU from being released', async () => {
  const commands = new Commands()
  commands.on.stop = () => failed(SAID.unavailable)
  const colab = new ColabCli({ dataDir: dir, runner: commands })
  await run(colab, 'node_18')

  vi.spyOn(commands, 'run').mockRejectedValue(Object.assign(new Error('spawn colab ENOENT'), { code: 'ENOENT' }))

  await expect(colab.release('node_18')).resolves.toEqual({
    phase: 'release-unconfirmed',
    releaseError: `未找到 Google Colab CLI。${UNCLEAR}`,
  })
})

it('asks for no GPU while the disk is full, as nothing on it could tell of one left held', async () => {
  disk.now = 'full'
  const commands = new Commands()
  const colab = new ColabCli({ dataDir: dir, runner: commands, log: () => undefined })

  await expect(colab.execute('node_19', png(), { prompt: '海', seed: 0 })).rejects.toThrow('无法保存任务文件，请检查磁盘空间')

  expect(commands.actions).not.toContain('new')
})

it('goes on with a task whose progress can no longer be written down', async () => {
  const commands = new Commands()
  commands.on.new = async (go) => {
    const did = await go()
    await rm(join(dir, 'records'), { recursive: true })
    await writeFile(join(dir, 'records'), 'a file where the folder was')
    return did
  }
  const colab = new ColabCli({ dataDir: dir, runner: commands, log: () => undefined })

  await expect(colab.execute('node_28', png(), { prompt: '海', seed: 0 })).resolves.toEqual(png())

  await colab.settled()
})

it.each(['new', 'upload', 'exec', 'download'] as const)('gives the GPU back when the disk fills up during %s', async (action) => {
  const commands = new Commands()
  commands.on[action] = async (go) => {
    const did = await go()
    disk.now = 'full'
    return did
  }
  const colab = new ColabCli({ dataDir: dir, runner: commands, log: () => undefined })

  await run(colab, 'node_7')

  expect(commands.running).toEqual([])
  await expect(colab.pending()).resolves.toEqual([])
})

it('gives the GPU back, and says so, when no file of the job can be changed or removed', async () => {
  const commands = new Commands()
  commands.on.download = async (go) => {
    const did = await go()
    disk.now = 'read-only'
    return did
  }
  const logged: string[] = []
  const colab = new ColabCli({ dataDir: dir, runner: commands, log: (message) => logged.push(message) })

  await run(colab, 'node_8')

  expect(commands.running).toEqual([])
  await expect(colab.pending()).resolves.toEqual([])
  expect(logged).toEqual([expect.stringContaining('EROFS')])
})

it('holds the GPU from the start of its task until it is given back, and says so each time', async () => {
  const commands = new Commands()
  const told: unknown[] = []
  const colab = new ColabCli({ dataDir: dir, runner: commands, now: () => new Date(5000), changed: () => told.push(colab.held()) })
  const pending: Promise<string[]>[] = []
  const unheld: string[] = []
  for (const action of ['version', 'whoami', 'new', 'upload', 'exec', 'download', 'stop'] as const)
    commands.on[action] = async (go) => {
      if (!colab.held().length) unheld.push(action)
      const did = await go()
      pending.push(left(colab))
      return did
    }

  await run(colab, 'node_9')

  expect(told).toEqual([[{ id: 'node_9', since: 5000 }], [{ id: 'node_9', since: 5000, releasing: true }], []])
  expect(unheld).toEqual([])
  // Never both held by its task and left by an earlier one.
  expect((await Promise.all(pending)).flat()).toEqual([])
})

it.each<[string, (commands: Commands, cancel: () => void) => void]>([
  ['succeeded', () => undefined],
  ['failed', (commands) => (commands.on.exec = () => failed('RuntimeError: CUDA out of memory\n'))],
  [
    'was cancelled',
    (commands, cancel) =>
      (commands.on.upload = (go) => {
        cancel()
        return go()
      }),
  ],
])('lists a job that %s without its GPU being given back, also after a restart', async (_, end) => {
  const commands = new Commands()
  commands.on.stop = () => failed(SAID.unavailable)
  const cancelled = new AbortController()
  end(commands, () => cancelled.abort())
  const colab = new ColabCli({ dataDir: dir, runner: commands })

  await run(colab, 'node_12', cancelled.signal)

  await expect(colab.pending()).resolves.toEqual([{ id: 'node_12', error: UNCLEAR }])
  await expect(new ColabCli({ dataDir: dir, runner: commands }).pending()).resolves.toEqual([{ id: 'node_12', error: UNCLEAR }])
})

it('gives a GPU back once, whoever asks for it at the same time or again later', async () => {
  const commands = new Commands()
  commands.on.stop = () => failed(SAID.unavailable)
  const colab = new ColabCli({ dataDir: dir, runner: commands })
  await run(colab, 'node_13')
  delete commands.on.stop

  const released = await Promise.all([colab.release('node_13'), colab.release('node_13')])

  expect([...released, await colab.release('node_13')]).toEqual(Array(3).fill({ phase: 'released' }))
})

it('hands over the picture while the GPU is still being given back', async () => {
  const commands = new Commands()
  const stop = Promise.withResolvers<void>()
  commands.on.stop = async (go) => {
    await stop.promise
    return go()
  }
  const colab = new ColabCli({ dataDir: dir, runner: commands })

  await expect(colab.execute('node_14', png(), { prompt: '海', seed: 0 })).resolves.toEqual(png())

  expect(colab.held()).toMatchObject([{ id: 'node_14', releasing: true }])
  stop.resolve()
  await colab.settled()
  expect([...commands.running, ...colab.held()]).toEqual([])
})

it('ends a cancelled job at once, and gives back the GPU that `new` still takes for it', async () => {
  const commands = new Commands()
  const asked = Promise.withResolvers<void>()
  const allocated = Promise.withResolvers<void>()
  commands.on.new = async (go) => {
    asked.resolve()
    await allocated.promise
    return go()
  }
  const colab = new ColabCli({ dataDir: dir, runner: commands })
  const cancelled = new AbortController()
  const job = colab.execute('node_15', png(), { prompt: '海', seed: 0 }, cancelled.signal)
  await asked.promise

  cancelled.abort(new Error('cancelled'))
  await expect(job).rejects.toThrow('cancelled')

  allocated.resolve()
  await colab.settled()
  expect(commands.running).toEqual([])
  await expect(colab.pending()).resolves.toEqual([])
})

describe('a reusable GPU', () => {
  const picture = { prompt: '海', seed: 0 }
  const external = () => ({ ...notebook('GPU'), name: 'my-gpu', gpu: 'L4' as const, busy: false })
  const binding = async (colab: ColabCli) => {
    const { email, sessions } = await colab.inspect()
    const vm = { ...sessions[0]!, owned: false }
    return { account: email, vm, gpu: vm.gpu }
  }

  it('lists only named GPUs in the default store, without the endpoint, last command or other accounts', async () => {
    const commands = new Commands()
    commands.besides.stdout = SAID.newer
    commands.besides.stderr = SAID.locked
    commands.running.push(
      external(),
      { ...external(), name: 'render', endpoint: 'gpu-a100-s-2', gpu: 'A100', busy: true },
      { ...external(), endpoint: 'different-user', account: 'elsewhere@example.com' },
      { ...notebook('DEFAULT'), name: 'cpu', endpoint: 'cpu-s-1' },
      { ...notebook('GPU'), endpoint: 'unknown' },
    )
    commands.on.status = async (go) =>
      ok(`${(await go()).stdout.replace('Standard', 'High-RAM')}  Last Execution: /private/path at 12:00\n`)
    const colab = new ColabCli({ dataDir: dir, runner: commands })
    const account = await colab.inspect()

    expect(account).toEqual({
      email: commands.account,
      sessions: [
        { id: expect.any(String), name: 'my-gpu', gpu: 'L4', busy: false },
        { id: expect.any(String), name: 'render', gpu: 'A100', busy: true },
      ],
      balance: 102.5,
      rate: 1.25,
    })
    expect(inspect(account)).not.toMatch(/gpu-a100-s-2|m-s-abc|private|other\.py/)
    expect(commands.calls.flat()).not.toContain('--config')
    await expect(colab.inspect()).resolves.toEqual(account)
    commands.running[0]!.endpoint = 'new-endpoint'
    expect((await colab.inspect()).sessions[0]!.id).not.toBe(account.sessions[0]!.id)
  })

  it('keeps usable inventory if usage fails but never turns cancellation into a warning', async () => {
    const commands = new Commands()
    const logged: string[] = []
    const colab = new ColabCli({ dataDir: dir, runner: commands, log: (message) => logged.push(message) })
    commands.on.usage = () => failed('Authorization: Bearer private')
    const account = await colab.inspect()
    expect(account).toEqual({ email: commands.account, sessions: [], warning: expect.any(String) })
    expect(inspect([logged, account.warning])).not.toMatch(/private|someone/)
    const cancel = new AbortController()
    commands.on.usage = (go) => {
      cancel.abort(new Error('cancelled'))
      return go()
    }
    await expect(colab.inspect(cancel.signal)).rejects.toThrow('cancelled')
  })

  it('runs in distinct folders on the chosen external session and never owns, allocates or stops it', async () => {
    const commands = new Commands()
    commands.running.push(external())
    const colab = new ColabCli({ dataDir: dir, runner: commands })
    const options = await binding(colab)
    const folders = new Set<string>()
    for (const id of ['task_1', 'task_2']) {
      const start = commands.calls.length
      await expect(colab.execute(id, png(), picture, undefined, undefined, options)).resolves.toEqual(png())
      const transfers = commands.calls.slice(start).filter(([action]) => ['upload', 'exec', 'download'].includes(action!))
      expect(transfers.map((args) => args.slice(1, 3))).toEqual(Array(8).fill(['--session', 'my-gpu']))
      const uploaded = transfers.filter(([action]) => action === 'upload')
      const folder = uploaded[0]!.at(-1)!.split('/').slice(0, -1).join('/')
      expect(folder).toMatch(/^\/content\/picreation-[a-f0-9-]{36}$/)
      for (const args of uploaded) expect(args.at(-1)).toMatch(new RegExp(`^${folder}/`))
      expect(transfers).toContainEqual(['download', '--session', 'my-gpu', `${folder}/result.png`, expect.any(String)])
      folders.add(folder)
      await expect(readFile(uploaded[0]!.at(-2)!)).rejects.toMatchObject({ code: 'ENOENT' })
    }
    expect(folders.size).toBe(2)
    expect(commands.actions).not.toContain('new')
    expect(commands.actions).not.toContain('stop')
    expect(commands.calls.flat()).not.toContain('--config')
    expect([...colab.held(), ...(await colab.pending())]).toEqual([])
  })

  it.each(['account', 'endpoint', 'busy', 'duplicate', 'missing'])('refuses the external VM after a change: %s', async (change) => {
    const commands = new Commands()
    const vm = external()
    commands.running.push(vm)
    const colab = new ColabCli({ dataDir: dir, runner: commands })
    const options = await binding(colab)
    if (change === 'account') commands.account = 'other@example.com'
    if (change === 'endpoint') vm.endpoint = 'replacement'
    if (change === 'busy') vm.busy = true
    if (change === 'duplicate') commands.running.push({ ...vm, endpoint: 'duplicate' })
    if (change === 'missing') commands.running.pop()

    await expect(colab.execute('task', png(), picture, undefined, undefined, options)).rejects.toThrow(/账号|虚拟机/)
    expect(commands.actions.filter((action) => ['new', 'exec', 'upload', 'stop'].includes(action))).toEqual([])
  })

  it('never sends a prompt or cleanup script to a replacement session under the same name', async () => {
    const commands = new Commands()
    const vm = external()
    commands.running.push(vm)
    commands.on.upload = async (go) => {
      const result = await go()
      vm.endpoint = 'replacement'
      return result
    }
    const colab = new ColabCli({ dataDir: dir, runner: commands, log: () => undefined })

    await expect(colab.execute('task', png(), picture, undefined, undefined, await binding(colab))).rejects.toThrow('重新选择')
    expect(commands.actions.filter((action) => ['new', 'exec', 'upload', 'stop'].includes(action))).toEqual(['exec', 'upload'])
  })

  it('cleans the task directory on cancellation without stopping a borrowed VM', async () => {
    const commands = new Commands()
    commands.running.push(external())
    const cancel = new AbortController()
    commands.on.upload = (go) => {
      cancel.abort(new Error('cancelled'))
      return go()
    }
    const colab = new ColabCli({ dataDir: dir, runner: commands })

    await expect(colab.execute('task', png(), picture, cancel.signal, undefined, await binding(colab))).rejects.toThrow('cancelled')
    expect(commands.calls.filter(([action]) => action === 'exec').map((args) => args[4])).toEqual([
      expect.stringContaining('prepare.py'),
      expect.stringContaining('cleanup.py'),
    ])
    expect(commands.actions).not.toContain('stop')
  })

  it('holds the chosen GPU between tasks and releases its exact private session once, not the caller’s display name', async () => {
    const commands = new Commands()
    commands.running.push(external())
    const colab = new ColabCli({ dataDir: dir, runner: commands })
    const vm = { id: 'lease', name: 'my-gpu', gpu: 'G4' as const, owned: true }
    await colab.reserve(vm.id, vm.gpu, commands.account, new AbortController().signal)
    const record = await colab.status(vm.id)
    expect(record).toMatchObject({ phase: 'allocated' })
    expect(inspect(record)).not.toMatch(/someone|gpu-g4-s-/)
    for (const id of ['task_1', 'task_2']) {
      const options = { account: commands.account, gpu: vm.gpu, vm }
      await expect(colab.execute(id, png(), picture, undefined, undefined, options)).resolves.toEqual(png())
      expect(colab.held()).toMatchObject([{ id: 'lease' }])
      expect(commands.running).toMatchObject([external(), { gpu: 'G4' }])
      await expect(colab.pending()).resolves.toEqual([])
    }
    await Promise.all([colab.release(vm.id), colab.release(vm.id)])
    expect(commands.actions.filter((action) => ['new', 'stop'].includes(action))).toEqual(['new', 'stop'])
    for (const args of commands.calls.filter((args) => args.includes('--session'))) {
      expect(args.slice(0, 2)).toEqual(['--config', commands.configs[0]])
      expect(args[args.indexOf('--session') + 1]).toBe(record!.session)
    }
    expect(commands.running).toEqual([external()])
    expect(colab.held()).toEqual([])
    await expect(colab.status(vm.id)).resolves.toBeNull()
    await expect(readFile(commands.configs[0]!)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each(['reserve', 'task'])(
    'keeps a %s recoverable if the account changes during allocation, without stopping as another user',
    async (kind) => {
      const commands = new Commands()
      const { account } = commands
      commands.on.new = async (go) => {
        const result = await go()
        commands.account = 'another@example.com'
        return result
      }
      const colab = new ColabCli({ dataDir: dir, runner: commands })
      const request =
        kind === 'reserve'
          ? colab.reserve('lease', 'T4', account, new AbortController().signal)
          : colab.execute('lease', png(), picture, undefined, undefined, { gpu: 'T4', account })
      await expect(request).rejects.toThrow('开始任务时使用的 Google 账号')
      await colab.settled()
      expect(commands.actions).not.toContain('upload')
      expect(commands.actions).not.toContain('stop')
      expect(commands.actions).not.toContain('status')
      await expect(left(colab)).resolves.toEqual(['lease'])
      commands.account = account
      const restarted = new ColabCli({ dataDir: dir, runner: commands })
      await expect(restarted.release('lease')).resolves.toEqual({ phase: 'released' })
      expect(commands.running).toEqual([])
    },
  )

  it('does not allocate a GPU under a different account than the one that confirmed the plan', async () => {
    const commands = new Commands()
    const colab = new ColabCli({ dataDir: dir, runner: commands })
    const account = 'another@example.com'
    await expect(colab.reserve('lease', 'T4', account, new AbortController().signal)).rejects.toThrow('Google 账号')
    await expect(colab.execute('task', png(), picture, undefined, undefined, { gpu: 'A100', account })).rejects.toThrow('Google 账号')
    expect(commands.actions).not.toContain('new')
    expect([...colab.held(), ...(await colab.pending())]).toEqual([])
  })

  it('cancels an allocating reservation on explicit release and still stops the arriving GPU', async () => {
    const commands = new Commands()
    const asked = Promise.withResolvers<void>()
    const arriving = Promise.withResolvers<void>()
    commands.on.new = async (go) => {
      asked.resolve()
      await arriving.promise
      return go()
    }
    const colab = new ColabCli({ dataDir: dir, runner: commands })
    const reserved = colab.reserve('lease', 'A100', commands.account, new AbortController().signal)
    await asked.promise
    const released = colab.release('lease')
    await expect(reserved).rejects.toMatchObject({ name: 'AbortError' })
    expect(colab.held()).toMatchObject([{ id: 'lease', releasing: true }])
    arriving.resolve()
    await expect(released).resolves.toEqual({ phase: 'released' })
    expect([...commands.running, ...colab.held(), ...(await colab.pending())]).toEqual([])
  })

  it('refuses an allocation that lost authorization before submission, without an uncertain record', async () => {
    const commands = new Commands()
    const colab = new ColabCli({ dataDir: dir, runner: commands })
    const check = () => {
      throw new Error('project changed')
    }
    await expect(colab.reserve('lease', 'L4', commands.account, new AbortController().signal, check)).rejects.toThrow('project changed')
    await expect(colab.execute('task', png(), picture, undefined, undefined, { gpu: 'L4', check })).rejects.toThrow('project changed')
    expect(commands.actions).not.toContain('new')
    expect([...colab.held(), ...(await colab.pending())]).toEqual([])
  })

  it('rechecks authorization before uploading and releases a new GPU if the project changed', async () => {
    const commands = new Commands()
    const colab = new ColabCli({ dataDir: dir, runner: commands })
    const check = () => {
      if (commands.running.length) throw new Error('project changed')
    }
    await expect(colab.execute('task', png(), picture, undefined, undefined, { gpu: 'L4', check })).rejects.toThrow('project changed')
    await colab.settled()
    expect(commands.actions).not.toContain('upload')
    expect(commands.running).toEqual([])
  })
})

describe('a `new` that did not end well', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  })

  it.each<[string, (commands: Commands) => void]>([
    ['was cut off at its limit', (commands) => (commands.takes.new = 6)],
    ['was given no answer', (commands) => (commands.on.new = () => failed(SAID.timedOut))],
    ['lost its connection', (commands) => (commands.on.new = () => failed(SAID.reset))],
    ['met a gateway’s error', (commands) => (commands.on.new = () => failed(SAID.firstTime))],
    ['also reported a rate limit', (commands) => (commands.on.new = () => failed(`${SAID.tooMany}HTTP 429 Too Many Requests\n`))],
  ])('can still get its GPU, which is then told of: it %s', async (_, end) => {
    const commands = new Commands()
    end(commands)
    const colab = new ColabCli({ dataDir: dir, runner: commands })
    await run(colab, 'node_34')
    expect(colab.held()).toMatchObject([{ id: 'node_34', releasing: true, confirming: true }])

    commands.running.push(notebook('GPU'))
    const released = colab.release('node_34')
    await vi.advanceTimersByTimeAsync(30_000)

    await expect(released).resolves.toEqual({ phase: 'release-unconfirmed', releaseError: UNCLEAR })
    await expect(left(colab)).resolves.toEqual(['node_34'])
  })

  it('does not resubmit or forget an uncertain reservation that may yet receive a GPU', async () => {
    const commands = new Commands()
    commands.takes.new = 6
    const colab = new ColabCli({ dataDir: dir, runner: commands })
    await expect(colab.reserve('lease', 'L4', commands.account, new AbortController().signal)).rejects.toMatchObject({
      stage: 'create',
      failure: 'failed',
    })
    await colab.settled()
    expect(colab.held()).toMatchObject([{ id: 'lease', releasing: true, confirming: true }])
    commands.running.push(notebook('GPU'))
    const released = colab.release('lease')
    await vi.advanceTimersByTimeAsync(30_000)
    await expect(released).resolves.toEqual({ phase: 'release-unconfirmed', releaseError: UNCLEAR })
    expect(commands.running).toEqual([notebook('GPU')])
    await expect(left(colab)).resolves.toEqual(['lease'])
  })

  it('is taken to have got none once two minutes went by without one', async () => {
    const commands = new Commands()
    commands.on.new = () => failed(SAID.timedOut)
    const colab = new ColabCli({ dataDir: dir, runner: commands })
    await run(colab, 'node_35')

    await vi.advanceTimersByTimeAsync(90_000)
    expect(colab.held()).toHaveLength(1)
    const released = colab.release('node_35')
    await vi.advanceTimersByTimeAsync(30_000)

    await expect(released).resolves.toEqual({ phase: 'released' })
  })

  it('is no longer looked for after the two minutes, also when asking takes most of them', async () => {
    const commands = new Commands()
    commands.on.new = () => failed(SAID.timedOut)
    // As on a network that swallows requests, until the CLI is killed.
    commands.on.sessions = async () => {
      await new Promise((resolve) => setTimeout(resolve, 90_000))
      return failed('')
    }
    const colab = new ColabCli({ dataDir: dir, runner: commands })
    await Promise.allSettled([colab.execute('node_38', png(), { prompt: '海', seed: 0 })])

    const released = colab.release('node_38')
    await vi.advanceTimersByTimeAsync(90_000 + 30_000 + 90_000)

    await expect(released).resolves.toEqual({ phase: 'release-unconfirmed', releaseError: UNCLEAR })
  })

  it.each([
    ['right away', 0, 15],
    ['five minutes later', 5, 5],
    ['a day later', 24 * 60, 1],
    ['with the clock set back a day', -24 * 60, 15],
  ])('may outlive its kernel, so a release %s looks for its GPU until seven minutes after it began', async (_, minutes, times) => {
    const commands = new Commands()
    const asked = Promise.withResolvers<void>()
    commands.on.new = () => {
      asked.resolve()
      return new Promise(() => undefined)
    }
    const gone = new ColabCli({ dataDir: dir, runner: commands, now: () => new Date(0) })
    void gone.execute('node_36', png(), { prompt: '海', seed: 0 })
    await asked.promise

    const colab = new ColabCli({ dataDir: dir, runner: commands, now: () => new Date(minutes * 60_000) })
    const released = colab.release('node_36')
    await vi.waitFor(() => expect(commands.actions).toContain('sessions'))
    await vi.advanceTimersByTimeAsync(10 * 60_000)

    await expect(released).resolves.toEqual({ phase: 'released' })
    expect(commands.actions.filter((action) => action === 'sessions')).toHaveLength(times)
  })
})

it('ends at once when it is cancelled while the CLI is still being checked', async () => {
  const commands = new Commands()
  const checking = Promise.withResolvers<void>()
  commands.on.version = () => {
    checking.resolve()
    return new Promise(() => undefined)
  }
  const colab = new ColabCli({ dataDir: dir, runner: commands })
  const cancelled = new AbortController()
  const job = colab.execute('node_27', png(), { prompt: '海', seed: 0 }, cancelled.signal)
  await checking.promise

  cancelled.abort(new Error('cancelled'))

  await expect(job).rejects.toThrow('cancelled')
})

it('ends the picture under way when its task is cancelled, and gives the GPU back', async () => {
  const commands = new Commands()
  const making = Promise.withResolvers<void>()
  commands.on.exec = () => {
    making.resolve()
    return new Promise(() => undefined)
  }
  const colab = new ColabCli({ dataDir: dir, runner: commands })
  const cancelled = new AbortController()
  const job = colab.execute('node_20', png(), { prompt: '海', seed: 0 }, cancelled.signal)
  await making.promise

  cancelled.abort(new Error('cancelled'))
  await expect(job).rejects.toThrow('cancelled')

  await colab.settled()
  expect(commands.running).toEqual([])
})

it.each(['the CLI is checked', 'its files are written'])('takes no GPU for a task cancelled while %s', async (when) => {
  const commands = new Commands()
  const cancelled = new AbortController()
  if (when === 'the CLI is checked')
    commands.on.version = (go) => {
      cancelled.abort()
      return go()
    }
  // Its session is named right before its files are written.
  const id = () => {
    cancelled.abort()
    return 'worker-21'
  }
  const colab = new ColabCli({ dataDir: dir, runner: commands, id })

  await run(colab, 'node_21', cancelled.signal)

  expect(commands.actions).not.toContain('new')
  await expect(colab.pending()).resolves.toEqual([])
})

it('leaves a record of the GPU while it still asks for it, for the kernel after one that ends then', async () => {
  const commands = new Commands()
  let known: string[] = []
  commands.on.new = async (go) => {
    known = await left(new ColabCli({ dataDir: dir, runner: commands }))
    return go()
  }

  await run(new ColabCli({ dataDir: dir, runner: commands }), 'node_22')

  expect(known).toEqual(['node_22'])
})

it('waits four minutes for a GPU and nineteen for a picture, as either can take', async () => {
  const commands = new Commands()
  Object.assign(commands.takes, { new: 4, exec: 19 })
  const colab = new ColabCli({ dataDir: dir, runner: commands })

  await expect(colab.execute('node_23', png(), { prompt: '海', seed: 0 })).resolves.toEqual(png())

  await colab.settled()
})

it('ends a picture that takes more than twenty minutes, and gives the GPU back', async () => {
  const commands = new Commands()
  commands.takes.exec = 21
  const colab = new ColabCli({ dataDir: dir, runner: commands })

  await expect(colab.execute('node_24', png(), { prompt: '海', seed: 0 })).rejects.toThrow('Google Colab 运行失败')

  await colab.settled()
  expect(commands.running).toEqual([])
})

it.each([
  ['its time is up', 1, false],
  ['its task is cancelled', 60_000, true],
])('kills a program once %s', async (_, timeoutMs, cancel) => {
  const cancelled = new AbortController()
  // It ends by itself after ten seconds, so that one not killed is not left behind.
  const ended = processCommand.run(process.execPath, ['-e', 'setTimeout(() => {}, 10_000)'], { signal: cancelled.signal, timeoutMs })
  if (cancel) cancelled.abort()

  await expect(ended).resolves.toMatchObject({ code: 128 })
})

it('has the CLI ask for a GPU only once per `new`', async () => {
  const { stdout } = await processCommand.run(process.execPath, ['-p', 'process.env.COLAB_CLI_ASSIGN_RETRIES'], { timeoutMs: 60_000 })

  expect(stdout.trim()).toBe('0')
})

it.each(['PICREATION_TOKEN', 'PYTHONPATH'])('does not pass %s on to the CLI', async (name) => {
  vi.stubEnv(name, '/somewhere/else')
  const { stdout } = await processCommand.run(process.execPath, ['-p', `process.env.${name}`], { timeoutMs: 60_000 })

  expect(stdout.trim()).toBe('undefined')
})

it('keeps only the end of a long output, where the error is', async () => {
  const script = 'process.stderr.write("x".repeat(100_000) + "the error")'
  const { stderr } = await processCommand.run(process.execPath, ['-e', script], { timeoutMs: 60_000 })

  expect(stderr).toMatch(/^x{1,90000}the error$/)
})

it('rejects an invalid input before allocating a session', async () => {
  const commands = new Commands()
  const colab = new ColabCli({ dataDir: dir, runner: commands })

  await expect(colab.execute('node_4', png(256, 512), { prompt: '海', seed: 0 })).rejects.toThrow('512×512 PNG')
  expect(commands.calls).toEqual([])
})

it('says why the CLI cannot be used, with what the system said behind it', async () => {
  const run = () => Promise.reject(Object.assign(new Error('spawn colab EACCES'), { code: 'EACCES' }))
  const colab = new ColabCli({ dataDir: dir, runner: { run } })

  expect(await colab.add()).toMatchObject({ available: false, reason: '无法检查 Google Colab CLI', detail: 'spawn colab EACCES' })
})

it('does not start OAuth while checking the installed CLI version', async () => {
  const commands = new Commands()
  const colab = new ColabCli({ dataDir: dir, runner: commands })

  await expect(colab.add()).resolves.toMatchObject({ available: true, authorization: 'unknown' })
  expect(commands.calls).toEqual([['version']])
})
