import { execFile, execFileSync, fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, expectTypeOf, it, onTestFinished } from 'vitest'
import type { KernelReport, ShellMessage } from './cli'

/** What survives the shell's IPC channel, which is JSON: no Buffer, Map, Date or other class instance. */
type Json = string | number | boolean | null | Json[] | { [key: string]: Json | undefined }

// Keyed by type, so that a new kind of message cannot be added without an example here.
const REPORTS: { [T in KernelReport['type']]: Extract<KernelReport, { type: T }> } = {
  ready: { type: 'ready', port: 47620 },
  failed: {
    type: 'failed',
    message: '「studio-mac」可能正在使用这个数据文件夹',
    detail: "EACCES: permission denied, open '/srv/p/.lock'",
    held: { pid: 104, sure: false, host: 'studio-mac' },
    remedy: '删除 /srv/p/.lock',
  },
  proxy: { type: 'proxy', proxy: 'http://127.0.0.1:7890' },
  keychain: { type: 'keychain', id: 3, op: 'decrypt', data: Buffer.from('sealed').toString('base64') },
  busy: { type: 'busy', runs: 2, turns: 1, films: 0, exports: ['/srv/p'], unsaved: true },
  shares: { type: 'shares', ids: ['k3J9xQ2bLm0p'] },
  ask: { type: 'ask', id: 5, ask: { op: 'patch', account: '0123456789abcdef', patch: { lastProject: '/srv/p' } } },
  answer: { type: 'answer', id: 6, error: { code: 'refused', message: '这个项目正在打开：稍后再试' } },
}
const ANSWERS: { [T in ShellMessage['type']]: Extract<ShellMessage, { type: T }>[] } = {
  shutdown: [{ type: 'shutdown' }, { type: 'shutdown', closed: '阿明 删除了这个项目' }],
  keychain: [
    { type: 'keychain', id: 3, data: 'plain text' },
    { type: 'keychain', id: 4, error: 'the keychain is locked' },
  ],
  answer: [
    { type: 'answer', id: 5, value: { navigate: '/p/0123456789abcdef/' } },
    { type: 'answer', id: 6, error: { code: 'not-found', message: '没有这个项目' } },
  ],
  person: [{ type: 'person', account: '0123456789abcdef', person: { recentProjects: ['/srv/p'] } }],
  rename: [{ type: 'rename', id: 7, name: '海报' }],
  'server-closing': [{ type: 'server-closing', at: 1_765_000_000_000, reason: 'cap' }],
  cancelAccount: [{ type: 'cancelAccount', account: '0123456789abcdef' }],
  agentStopped: [{ type: 'agentStopped', account: '0123456789abcdef', accountName: '小林', agent: 'ab', name: 'Claude', at: null }],
  agentMode: [{ type: 'agentMode', agent: 'ab', mode: { is: 'bypass', until: 1_765_000_000_000, then: 'review' } }],
  revokeAccount: [
    { type: 'revokeAccount', account: '0123456789abcdef' },
    { type: 'revokeAccount', account: '0123456789abcdef', closed: '你已不能访问这个项目' },
  ],
  'worker-event': [{ type: 'worker-event', channel: 'gpu', data: '{"name":"RTX 4090"}' }],
  'worker-started': [{ type: 'worker-started' }],
}

// eslint-disable-next-line vitest/expect-expect -- the assertions are on types, which `pnpm typecheck` checks
it('every message between the shell and the kernel is plain JSON', () => {
  expectTypeOf<KernelReport>().toExtend<Json>()
  expectTypeOf<ShellMessage>().toExtend<Json>()
})

it.each([...Object.values(REPORTS), ...Object.values(ANSWERS).flat()])('a $type message arrives over JSON as it was sent', (message) => {
  expect(JSON.parse(JSON.stringify(message))).toEqual(message)
})

const cli = fileURLToPath(new URL('../test/cli.mjs', import.meta.url))

async function startup() {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-start-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'notes.txt'), '')
  const args = ['--projects', join(dir, 'projects'), '--plugin-catalog', '/nowhere/catalog.json', '--fake-backend']
  return { dir, args }
}

it('exits with code 1 when it cannot start from a terminal', { timeout: 30_000 }, async () => {
  const { dir, args } = await startup()
  await expect(promisify(execFile)(process.execPath, [cli, '--data', join(dir, 'notes.txt', 'kernel'), ...args])).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining('ENOTDIR'),
  })
})

it.each([
  ['its data folder is inside a file', 0, 'notes.txt', '需要文件夹，不是文件', /^ENOTDIR: .*notes\.txt/],
  ['its port is taken', 1, 'data', '端口已被其他程序占用', /^listen EADDRINUSE/],
])(
  'tells the shell why it cannot start as %s, in words with what the system said beside them',
  { timeout: 30_000 },
  async (_, ...given) => {
    const [taken, data, message, detail] = given
    const { dir, args } = await startup()
    const execArgv: string[] = []
    if (process.platform !== 'win32') {
      // One thread waiting for a file must not keep the failed kernel alive after it tells the shell.
      const pipe = join(dir, 'pipe')
      execFileSync('mkfifo', [pipe])
      const preload = `import { open } from 'node:fs/promises'; void open(${JSON.stringify(pipe)})`
      execArgv.push('--import', `data:text/javascript,${encodeURIComponent(preload)}`)
    }
    const other = createServer().listen(0, '127.0.0.1')
    await once(other, 'listening')
    const port = String(taken && (other.address() as AddressInfo).port)
    const kernel = fork(cli, ['--port', port, '--data', join(dir, data, 'kernel'), ...args], {
      execArgv,
      silent: true,
      env: { ...process.env, PICREATION_TOKEN: 'token' },
    })
    const exited = once(kernel, 'close')
    onTestFinished(async () => {
      kernel.kill('SIGKILL')
      await exited
      other.close()
    })
    const reports: KernelReport[] = []
    kernel.on('message', (report: KernelReport) => reports.push(report))
    let said = ''
    kernel.stderr!.on('data', (text: Buffer) => (said += String(text)))
    // Not before all it said was read, which its exit can come ahead of.
    await once(kernel, 'disconnect')
    expect(await exited, `it said: ${said}`).toEqual(process.platform === 'win32' ? [1, null] : [null, 'SIGKILL'])
    expect(reports.filter((r) => r.type === 'failed' || r.type === 'ready')).toEqual([
      { type: 'failed', message, detail: expect.stringMatching(detail) },
    ])
  },
)
