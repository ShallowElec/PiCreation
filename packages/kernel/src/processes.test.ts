import { ChildProcess } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LogLevel } from '@picreation/plugin-api'
import { oomKills } from './oomKills'
import { jsonLines } from './plugin-host/process'
import {
  pluginEnvironment,
  processSpecSchema,
  ProcessSupervisor,
  stderrLevel,
  unlockedInstall,
  type ProcessDeps,
  type SupervisedProcess,
} from './processes'

vi.mock('./oomKills', { spy: true })

let dir: string
let supervisor: ProcessSupervisor | undefined
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-processes-'))
  await writeFile(join(dir, 'web.mjs'), WEB)
  await writeFile(join(dir, 'lines.mjs'), LINES)
  await writeFile(join(dir, 'env.mjs'), 'console.log(JSON.stringify(process.env))')
  await writeFile(join(dir, 'chunks.mjs'), CHUNKS)
  await writeFile(join(dir, 'json.mjs'), JSON_LINES)
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await supervisor?.close()
  supervisor = undefined
  await rm(dir, { recursive: true, force: true })
})

/** A server on the port in its first argument whose /health answers 503 at first, then 200; /asked counts those. */
const WEB = `import { createServer } from 'node:http'
let asked = 0
createServer((request, response) => {
  if (request.url === '/asked') return response.end(String(asked))
  asked++
  response.statusCode = asked > 1 ? 200 : 503
  response.end()
}).listen(Number(process.argv[2]), '127.0.0.1')`

/**
 * Says \`loading\`, then echoes each line of stdin as \`line:<line>\`: \`go\` also says \`listening\`, \`crash\` writes \`boom\`
 * to stderr and exits with 1, \`bye\` exits. SIGTERM says \`term\` and exits; nothing else ends it, not even stdin closing.
 */
const LINES = `import { createInterface } from 'node:readline'
setInterval(() => {}, 1 << 30)
process.on('SIGTERM', () => { console.log('term'); process.exit(0) })
console.log('loading')
createInterface({ input: process.stdin }).on('line', (line) => {
  console.log('line:' + line)
  if (line === 'go') console.log('listening')
  if (line === 'crash') { console.error('boom'); process.exit(1) }
  if (line === 'bye') process.exit(0)
})`

/** Writes each chunk of the JSON array in its first argument to stdout once the one before has gone out. */
const CHUNKS = `const chunks = JSON.parse(process.argv[2])
const next = () => chunks.length && process.stdout.write(chunks.shift(), next)
next()`

/** Answers each JSON-lines request with its method's name. */
const JSON_LINES = `import { createInterface } from 'node:readline'
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line)
  console.log(JSON.stringify({ id, result: method }))
})`

/** Plugin `test.a`, which declares the kernel's token too, which it still never gets. */
const A = { id: 'test.a' }
const B = { id: 'test.b' }

function start(deps: Partial<ProcessDeps> = {}): ProcessSupervisor {
  supervisor = new ProcessSupervisor({
    log: () => {},
    net: { env: async () => ({}) },
    components: { need: () => Promise.reject(new Error('no components here')) },
    changed: () => {},
    ...deps,
  })
  return supervisor
}

const json = (more: object = {}) => ({ name: 'json', command: process.execPath, args: [join(dir, 'json.mjs')], ...more })
const lines = (more: object = {}) => ({ name: 'lines', command: process.execPath, args: [join(dir, 'lines.mjs')], ...more })

/** A program that is not there. */
const absent = () => ({ name: 'absent', command: join(dir, 'absent'), args: [] })
const ABSENT = /^absent 无法启动：找不到要用的文件或文件夹，它可能已被移走或删除\nspawn \S+ ENOENT$/

/** Makes the program crash and resolves with why it ended. */
function crash(program: SupervisedProcess): Promise<Error> {
  return new Promise((resolve) => {
    const off = program.onExit((error) => {
      off()
      resolve(error)
    })
    program.write('crash')
  })
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    // ESRCH: no such process, which is the answer.
    return false
  }
}

const pids = (owner: string) => supervisor!.list(owner).map((p) => p.pid!)

/** Does `work`, and has `ms` pass while every program hangs in a driver, where not even a kill ends it; then ends them. */
async function whileHung(ms: number, work: () => unknown): Promise<void> {
  const kill = vi.spyOn(ChildProcess.prototype, 'kill').mockReturnValue(true)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  work()
  await vi.advanceTimersByTimeAsync(ms)
  vi.useRealTimers()
  const hung = new Set(kill.mock.contexts as ChildProcess[])
  kill.mockRestore()
  for (const child of hung) child.kill('SIGKILL')
}

describe('ProcessSupervisor', () => {
  it('a supervised process becomes ready on its http route', async () => {
    const processes = start()
    const web = processes.supervise(A, 'h', {
      name: 'web',
      command: process.execPath,
      args: [join(dir, 'web.mjs'), '{port}'],
      port: true,
      ready: { http: '/health' },
    })
    const { port } = await web.ready()
    expect(await (await fetch(`http://127.0.0.1:${port}/asked`)).text()).toBe('2')
    expect(processes.list('test.a')).toEqual([{ name: 'web', state: 'ready', pid: expect.any(Number), port }])
  })

  it('ready waits for a matching stdout line', async () => {
    const program = start().supervise(A, 'h', lines({ ready: { line: 'listening' } }))
    const heard = (wanted: string) => new Promise<void>((resolve) => program.onLine((_, line) => line === wanted && resolve()))
    const loading = heard('loading')
    let settled = false
    const ready = program.ready().finally(() => (settled = true))
    await loading
    // The echo comes after `loading` was taken in, so whatever that line set off has run by then.
    const echoed = heard('line:ping')
    program.write('ping')
    await echoed
    expect(settled).toBe(false)
    program.write('go')
    await ready
    expect(program.state()).toBe('ready')
  })

  it.each<[string, object, Partial<ProcessDeps>]>([
    ['never-ran', {}, { net: { env: () => Promise.reject(new Error('下载失败：网络不可用')) } }],
    ['never-ran', { command: '/no/such/program' }, {}],
    ['timed-out', { ready: { line: 'never', timeoutMs: 1 } }, {}],
    ['exited', { args: ['-e', 'process.exit(1)'], ready: { line: 'never' } }, {}],
  ])('ready tells a start that failed as %s, for %o, and so it does while it waits to start again', async (code, spec, deps) => {
    const program = start(deps).supervise(A, 'h', lines({ restart: { initialMs: 60_000 }, ...spec }))
    for (let i = 0; i < 2; i++) await expect(program.ready()).rejects.toMatchObject({ code })
  })

  it('a crash is retried only after the backoff, which doubles', async () => {
    let clock = 0
    const program = start({ now: () => clock }).supervise(
      A,
      'h',
      lines({ ready: { line: 'loading' }, restart: { initialMs: 10_000, maxMs: 40_000, stableMs: 60_000 } }),
    )
    await program.ready()
    await crash(program)
    clock += 9_999
    expect(program.state()).toBe('backoff')
    await expect(program.ready()).rejects.toThrow(/已退出（代码 1）\nboom\n/)
    clock += 1
    await program.ready()
    await crash(program)
    clock += 19_999
    await expect(program.ready()).rejects.toThrow('boom')
    clock += 1
    await program.ready()
    expect(program.state()).toBe('ready')
  })

  it('backoff resets after a stable run', async () => {
    let clock = 0
    const program = start({ now: () => clock }).supervise(
      A,
      'h',
      lines({ ready: { line: 'loading' }, restart: { initialMs: 10_000, maxMs: 40_000, stableMs: 60_000 } }),
    )
    await program.ready()
    await crash(program)
    clock += 10_000
    await program.ready()
    clock += 60_000
    await crash(program)
    clock += 10_000
    await program.ready()
    expect(program.state()).toBe('ready')
  })

  it.each([
    ['bye', ['line:bye']],
    ['please', ['line:please', 'term']],
  ])('stop sends the stop line %s before signalling', async (line, heard) => {
    const program = start().supervise(A, 'h', lines({ ready: { line: 'loading' }, stop: { line, graceMs: 200 } }))
    const said: string[] = []
    program.onLine((stream, text) => stream === 'stdout' && text !== 'loading' && said.push(text))
    await program.ready()
    await program.stop()
    expect(said).toEqual(heard)
    expect(program.state()).toBe('idle')
  })

  it('a request sent while it waits for its environment is answered once it runs', async () => {
    let environment!: () => void
    const env = () => new Promise<Record<string, string>>((resolve) => (environment = () => resolve({})))
    const program = start({ net: { env } }).supervise(A, 'h', json())
    const ready = program.ready()
    const answer = jsonLines(program).request('hello')
    environment()
    await ready
    expect(await answer).toBe('hello')
  })

  it('a request sent while it starts is refused when the start fails', async () => {
    let fail!: (error: Error) => void
    const env = () => new Promise<Record<string, string>>((_, reject) => (fail = reject))
    const program = start({ net: { env } }).supervise(A, 'h', json())
    const ready = program.ready()
    const answer = jsonLines(program).request('hello')
    fail(new Error('镜像测速失败'))
    await expect(ready).rejects.toThrow('镜像测速失败')
    await expect(answer).rejects.toThrow('镜像测速失败')
  })

  it('a program the system cannot start says why in words, and what the system said below them, in the log and not in settings', async () => {
    const logged: string[] = []
    const programs = start({ log: (_, level, message) => logged.push(`${level} ${message}`) })
    const kept = programs.supervise(A, 'kept', absent())
    await expect(kept.ready()).rejects.toThrow(ABSENT)
    expect(kept.info().lastError).toBe('absent 无法启动：找不到要用的文件或文件夹，它可能已被移走或删除')
    await expect(programs.run(A, 'once', absent(), () => {})).rejects.toThrow(ABSENT)
    expect(logged.filter((line) => /^warn spawn \S+ ENOENT$/.test(line))).toHaveLength(2)
  })

  it('children stop with their plugin', async () => {
    const processes = start()
    await Promise.all([
      processes.supervise(A, 'a1', lines()).ready(),
      processes.supervise(A, 'a2', lines()).ready(),
      processes.supervise(B, 'b1', lines()).ready(),
    ])
    const [a, b] = [pids('test.a'), pids('test.b')]
    await processes.stopOwner('test.a')
    expect([...a, ...b].map(alive)).toEqual([false, false, true])
    expect(processes.list('test.a')).toEqual([])
  })

  it('stopping a plugin’s GPU programs leaves its others and other plugins’ running, and one starts again when asked', async () => {
    const processes = start()
    const gpu = processes.supervise(A, 'gpu', lines({ gpu: true }))
    await Promise.all([
      gpu.ready(),
      processes.supervise(A, 'cpu', lines()).ready(),
      processes.supervise(B, 'b', lines({ gpu: true })).ready(),
    ])
    const [a, b] = [pids('test.a'), pids('test.b')]
    expect([...processes.pids()].sort()).toEqual([...a.map((pid) => [pid, 'test.a']), [b[0], 'test.b']].sort())
    await processes.stopGpu('test.a')
    expect([...a, ...b].map(alive)).toEqual([false, true, true])
    await gpu.ready()
    expect(processes.list('test.a').map((p) => p.state)).toEqual(['ready', 'ready'])
  })

  it('a program run to its end belongs to its plugin while it runs', async () => {
    await writeFile(join(dir, 'pid.mjs'), 'console.log(process.pid); setInterval(() => {}, 1 << 30)')
    const processes = start()
    const said = Promise.withResolvers<number>()
    const ran = processes.run(A, 'h', { name: 'pid', command: process.execPath, args: [join(dir, 'pid.mjs')] }, (stream, line) => {
      if (stream === 'stdout') said.resolve(Number(line))
    })
    const pid = await said.promise
    expect(processes.pids()).toEqual(new Map([[pid, 'test.a']]))
    await processes.stop('test.a', 'h')
    await ran
    expect(processes.pids()).toEqual(new Map())
  })

  it('a disposed program is listed no more, and refuses to start', async () => {
    const processes = start()
    const old = processes.supervise(A, 'h1', lines())
    await old.ready()
    const [pid] = pids('test.a')
    await processes.dispose('test.a', 'h1')
    processes.supervise(A, 'h2', lines())
    expect(processes.list('test.a')).toEqual([{ name: 'lines', state: 'idle' }])
    expect(alive(pid!)).toBe(false)
    await expect(old.ready()).rejects.toThrow('已停用')
  })

  it('closing leaves no child running', async () => {
    const processes = start()
    await Promise.all([processes.supervise(A, 'a1', lines()).ready(), processes.supervise(B, 'b1', lines()).ready()])
    const all = [...pids('test.a'), ...pids('test.b')]
    await processes.close()
    expect(all.map(alive)).toEqual([false, false])
  })

  it('closing waits 15 seconds at most for a program that hangs in a driver, where not even a kill ends it', async () => {
    const processes = start()
    await processes.supervise(A, 'h', lines()).ready()
    const closed = vi.fn()
    await whileHung(15_000, () => processes.close().then(closed))
    expect(closed).toHaveBeenCalled()
  })

  it('a program that hangs when its time to become ready is up does not count as ready', async () => {
    const program = start().supervise(A, 'h', lines({ ready: { line: 'never', timeoutMs: 1_000 } }))
    let ready!: Promise<unknown>
    await whileHung(20_000, () => (ready = program.ready()))
    await expect(ready).rejects.toThrow('没有就绪')
  })

  it('a child gets the Net service’s variables, its libraries’ folders and the kernel’s environment, but not its token', async () => {
    vi.stubEnv('PICREATION_TOKEN', 'the kernel’s token')
    vi.stubEnv('SOME_SETTING', 'the user’s')
    const env = vi.fn(async () => ({ HTTPS_PROXY: 'http://proxy.test:8080', HF_ENDPOINT: 'https://hf-mirror.com' }))
    const processes = start({ net: { env }, components: { need: async (id) => `/opt/${id}/lib` } })
    const out: string[] = []
    const spec = { name: 'env', command: process.execPath, args: [join(dir, 'env.mjs')], net: ['huggingface'], components: ['cuda-12'] }
    const { code } = await processes.run(A, 'h', { ...spec, env: { OWN: '1' } }, (stream, line) => stream === 'stdout' && out.push(line))
    expect(code).toBe(0)
    const seen = JSON.parse(out.join('')) as Record<string, string>
    expect(env).toHaveBeenCalledWith(['huggingface'])
    expect(seen).toMatchObject({ HTTPS_PROXY: 'http://proxy.test:8080', HF_ENDPOINT: 'https://hf-mirror.com', OWN: '1' })
    expect(seen['LD_LIBRARY_PATH']?.split(':')[0]).toBe('/opt/cuda-12/lib')
    expect([seen['PICREATION_TOKEN'], seen['SOME_SETTING']]).toEqual([undefined, 'the user’s'])
  })

  it.each(['NODE_OPTIONS', 'PYTHONHOME', 'PYTHONPATH', 'PYTHONSTARTUP', 'VIRTUAL_ENV', 'CONDA_PREFIX'])(
    'a plugin and the programs run for it do not get %s from the kernel’s environment',
    (name) => {
      vi.stubEnv(name, '/somewhere/else')
      expect(pluginEnvironment()).not.toHaveProperty(name)
    },
  )

  it('ready takes a line that looks like a pattern as plain text', async () => {
    const program = start().supervise(A, 'h', lines({ ready: { line: ['never', 'line:(go)'] } }))
    const heard = (wanted: string) => new Promise<void>((resolve) => program.onLine((_, line) => line === wanted && resolve()))
    let settled = false
    const ready = program.ready().finally(() => (settled = true))
    await heard('loading')
    // As a pattern, `line:(go)` matches `line:go`. Ping is sent only once that line came back, so its echo arrives in
    // a later read, after whatever `line:go` set off has run.
    const went = heard('line:go')
    program.write('go')
    await went
    const echoed = heard('line:ping')
    program.write('ping')
    await echoed
    expect(settled).toBe(false)
    program.write('(go)')
    await ready
    expect(program.state()).toBe('ready')
  })

  it('a plugin can hear an echoed multiline prompt without it reaching the log or the failure message', async () => {
    const logged: string[] = []
    const heard: string[] = []
    const spec = processSpecSchema.parse({
      name: 'echo',
      command: process.execPath,
      args: ['-e', 'console.error(process.argv[1]); process.exitCode = 1', 'prompt: private first line\nprivate second line'],
      ready: { line: 'never' },
      log: { skip: true },
    })
    const program = start({ log: (_, __, message) => logged.push(message) }).supervise(A, 'h', spec)
    program.onLine((stream, line) => stream === 'stderr' && heard.push(line))
    await expect(program.ready()).rejects.toThrow(/^echo 已退出（代码 1）$/)
    expect(heard).toEqual(['prompt: private first line', 'private second line'])
    expect(logged).toEqual(['echo 已退出（代码 1）'])
  })

  it('true cannot stand in for a readiness line', () => {
    expect(processSpecSchema.safeParse(lines({ ready: { line: true } })).success).toBe(false)
  })

  it('a pattern that backtracks without end is only text to skip', async () => {
    // As a RegExp, `(a+)+$` backtracks for over a second on this line, and four times as long for every two more `a`s.
    const line = 'a'.repeat(24) + '!'
    await writeFile(join(dir, 'aaa.mjs'), `console.error(${JSON.stringify(line)}); console.error('x (a+)+$')`)
    let heard = 0
    let checked = 0
    const logged: string[] = []
    const processes = start({
      log: (_, __, message) => {
        if (message.endsWith(line)) checked = performance.now()
        logged.push(message)
      },
    })
    const spec = { name: 'aaa', command: process.execPath, args: [join(dir, 'aaa.mjs')], log: { skip: '(a+)+$' } }
    await processes.run(A, 'h', spec, (stream, text) => text === line && (heard = performance.now()))
    // Between hearing the line and logging it, the kernel only checks it against `skip`.
    expect(checked - heard).toBeLessThan(100)
    expect(logged).toEqual([`aaa: ${line}`])
  })

  it.each([
    ['\\n', ['a\n', 'b\n'], ['a', 'b']],
    ['\\r\\n', ['a\r\n', 'b\r\n'], ['a', 'b']],
    ['\\r', ['10%\r', '50%\r', '100%\n'], ['10%', '50%', '100%']],
    ['\\r\\n split between writes', ['a\r', '\nb'], ['a', 'b']],
  ])('lines end at %s, as readline ends them', async (_, chunks, heard) => {
    const out: string[] = []
    const spec = { name: 'chunks', command: process.execPath, args: [join(dir, 'chunks.mjs'), JSON.stringify(chunks)] }
    await start().run(A, 'h', spec, (stream, line) => stream === 'stdout' && out.push(line))
    expect(out).toEqual(heard)
  })

  it.each([
    ['linux for want of memory', 'linux', [7, 8], 'lines 意外退出，可能是内存不足（信号 SIGKILL）'],
    [
      'linux by hand or for memory before the system does',
      'linux',
      [7, 7],
      'lines 被系统或其他程序结束，内存不足时也会这样（信号 SIGKILL）',
    ],
    ['a linux that does not count', 'linux', [undefined, undefined], 'lines 意外退出，可能是内存不足（信号 SIGKILL）'],
    ['darwin', 'darwin', [undefined, undefined], 'lines 被系统或其他程序结束，内存不足时也会这样（信号 SIGKILL）'],
  ])('a program something else killed on %s ends saying so', async (_, platform, counts, why) => {
    vi.mocked(oomKills).mockReturnValueOnce(counts[0]).mockReturnValueOnce(counts[1])
    const own = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: platform })
    try {
      const program = start().supervise(A, 'h', lines())
      await program.ready()
      const ended = new Promise<Error>((resolve) => program.onExit(resolve))
      process.kill(program.info().pid!, 'SIGKILL')
      expect((await ended).message).toBe(why)
    } finally {
      Object.defineProperty(process, 'platform', own)
      vi.mocked(oomKills).mockReset()
    }
  })

  it('a failure keeps only the start of each long stderr line', async () => {
    await writeFile(join(dir, 'long.mjs'), "console.error('x'.repeat(100_000)); process.exit(1)")
    const program = start().supervise(A, 'h', {
      name: 'long',
      command: process.execPath,
      args: [join(dir, 'long.mjs')],
      ready: { line: 'never' },
    })
    await expect(program.ready()).rejects.toThrow(/已退出（代码 1）\nx{4096}$/)
  })

  it('has a program give way to all others, and keeps what it says out of the log, as its owner asks', async () => {
    const log = vi.fn()
    const says = `console.log(os.getPriority()); console.error('Header missing')`
    const out: string[] = []
    const { tail } = await start({ log }).run(
      { ...A, nice: 19, quiet: true },
      'h',
      { name: 'ffmpeg', command: process.execPath, args: ['-e', says] },
      (stream, line) => stream === 'stdout' && out.push(line),
    )
    expect([out, tail, log.mock.calls]).toEqual([['19'], ['Header missing'], []])
  })

  it('has a program give way to all others as its spec asks', async () => {
    const out: string[] = []
    const spec = { name: 'small', command: process.execPath, args: ['-e', 'console.log(os.getPriority())'], nice: 19 }
    await start().run(A, 'h', spec, (stream, line) => stream === 'stdout' && out.push(line))
    expect(out).toEqual(['19'])
  })

  it('unlocked installs are logged', async () => {
    const logged: [string, LogLevel, string][] = []
    const processes = start({ log: (...line) => logged.push(line) })
    // The program is no installer, so nothing is installed: only its name and arguments are those of one.
    await writeFile(join(dir, 'pip'), '#!/bin/sh\n', { mode: 0o755 })
    await processes.run(A, 'h', { name: 'pip', command: join(dir, 'pip'), args: ['install', 'torch'] }, () => {})
    expect(logged).toContainEqual(['test.a', 'warn', `未锁定的运行时安装：${join(dir, 'pip')} install torch`])
  })

  it.each<[string, string[], boolean]>([
    ['uv', ['pip', 'install', 'torch'], true],
    ['uv', ['pip', 'install', '--require-hashes', '--no-deps', '-r', 'requirements.txt'], false],
    ['/home/u/.local/bin/uv', ['add', 'numpy'], true],
    ['uv', ['add', '--frozen', 'numpy'], false],
    ['uv', ['sync', '--frozen'], false],
    ['pip3', ['install', 'requests'], true],
    ['python3.12', ['-m', 'pip', 'install', 'requests'], true],
    ['python', ['main.py', 'install'], false],
    ['npm', ['install', 'left-pad'], true],
    ['pnpm', ['install', '--frozen-lockfile'], false],
    ['yarn', ['install', '--immutable'], false],
    ['node', ['install.mjs'], false],
  ])('%s %j is an unlocked install: %s', (command, args, unlocked) => {
    expect(unlockedInstall(command, args)).toBe(unlocked)
  })

  it.each<['python' | 'plain', string, LogLevel]>([
    ['python', 'Traceback (most recent call last):', 'error'],
    ['python', 'torch.OutOfMemoryError: CUDA out of memory.', 'error'],
    ['python', 'ERROR:root:the model could not be loaded', 'error'],
    ['python', 'UserWarning: TypedStorage is deprecated', 'warn'],
    ['python', 'Loading pipeline components...: 100%', 'info'],
    ['plain', 'warning: falling back to the CPU', 'warn'],
    ['plain', 'could not open the model file', 'error'],
    ['plain', 'listening on 127.0.0.1:8188', 'info'],
  ])('stderr levels are classified: %s %j is %s', (mode, line, level) => {
    expect(stderrLevel(line, mode)).toBe(level)
  })
})
