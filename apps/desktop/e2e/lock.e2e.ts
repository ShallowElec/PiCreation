import { fork, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect } from '@playwright/test'
import { hearKernel } from '@picreation/kernel/faults'
import { catalogIn, newHome, test } from './app'

const cli = fileURLToPath(new URL('../../../packages/kernel/dist/cli.js', import.meta.url))

/** What the kernel says of its start: a `KernelReport`, whose module would have the whole kernel checked as E2E code. */
type Report = { type: string }

const kernels: ChildProcess[] = []
test.afterEach(async () => {
  for (const kernel of kernels.splice(0)) {
    if (kernel.exitCode !== null || kernel.signalCode !== null) continue
    const exited = once(kernel, 'exit')
    kernel.kill('SIGKILL')
    await exited
  }
})

/** Starts the built kernel on `home` as the app does; resolves with it and what it says of its start. */
function startKernel(home: string, args: string[] = []): Promise<{ kernel: ChildProcess; report: Report }> {
  const folders = ['--data', join(home, 'user-data'), '--projects', join(home, 'projects'), '--plugin-catalog', catalogIn(home)]
  const kernel = fork(cli, [...folders, ...args], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], serialization: 'json' })
  kernels.push(kernel)
  return new Promise((resolve, reject) => {
    const hear = (report: Report) => {
      if (report.type === 'ready' || report.type === 'failed') resolve({ kernel, report })
    }
    kernel.once('error', reject)
    hearKernel(kernel, hear, (status) => reject(new Error(`the kernel exited with ${status}`)))
  })
}

test('a kernel names who may have its folder, and with --take-over opens the project that one had open', async () => {
  const home = newHome()
  const crashed = await startKernel(home)
  expect(crashed.report.type).toBe('ready')
  crashed.kernel.kill('SIGKILL')
  await once(crashed.kernel, 'exit')
  // As a version from before the marks leaves them, with another program at that pid by now: this one.
  const locks = [join(home, 'user-data', '.lock'), join(home, 'projects', '未命名项目', '.lock')] as const
  for (const lock of locks) {
    const text = readFileSync(lock, 'utf8')
    writeFileSync(lock, text.replace(/^\d+/, String(process.pid)).replace(/^(\d+) .*$/m, '$1'))
  }
  expect((await startKernel(home)).report).toMatchObject({ type: 'failed', held: { pid: process.pid, sure: false } })
  const { kernel, report } = await startKernel(home, ['--take-over', String(process.pid)])
  expect(report.type).toBe('ready')
  expect(readFileSync(locks[1], 'utf8')).toMatch(new RegExp(`^${kernel.pid}\\n`))
})

test("a server's kernel says apart what to do about a laptop's lock on its project, as members read why it did not start", async () => {
  const home = newHome()
  const project = join(home, 'projects', '海边')
  mkdirSync(project, { recursive: true })
  writeFileSync(join(project, 'project.json'), '{}')
  const lock = join(project, '.lock')
  writeFileSync(lock, '104\nlaptop-id\n0 kernel\n笔记本\n')
  const served = ['--principal-header', '--people', join(home, 'people'), '--project', project, '--person-store', 'gateway']
  expect((await startKernel(home, served)).report).toEqual({
    type: 'failed',
    message: '「笔记本」可能正在使用这个项目',
    remedy: `确认它已经关闭这个项目后，删除 ${lock}`,
  })
})
