import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { IMAGE } from './shared/image'

let dir: string
let running: ChildProcessWithoutNullStreams | undefined
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-cli-'))
})
afterEach(async () => {
  if (running?.exitCode === null) {
    running.kill('SIGKILL')
    await once(running, 'exit')
  }
  await rm(dir, { recursive: true, force: true })
})

/** The command line's process with `args`, what it said so far, and its exit code to come. */
function run(...args: string[]) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../test/cli.mjs', import.meta.url)), ...args], {
    env: { ...process.env, PICREATION_TOKEN: 'token' },
  })
  running = child
  const exited = once(child, 'exit').then(([code]) => code as number | null)
  let said = ''
  for (const out of [child.stdout, child.stderr]) out.on('data', (text: Buffer) => (said += text.toString()))
  /** What `pattern` finds in what it said, once it does. */
  const says = (pattern: RegExp) =>
    vi.waitFor(() => {
      const found = pattern.exec(said)
      if (!found) throw new Error(`it said no ${String(pattern)}, but ${said}`)
      return found
    }, 25_000)
  return { child, exited, says }
}
const CATALOG = ['--plugin-catalog', '/nowhere/catalog.json']

/** A kernel's process, what adds a picture to its project, and what the project's file says. */
async function opened() {
  const kernel = run('--port', '0', '--data', join(dir, 'data'), '--projects', join(dir, 'projects'), ...CATALOG)
  const [, url] = await kernel.says(/on (http:\/\/127\.0\.0\.1:\d+)\//)
  const call = async (name: string, ...args: unknown[]) => {
    const headers = { authorization: 'Bearer token', 'content-type': 'application/json' }
    return (await fetch(`${url}/rpc/${name}`, { method: 'POST', headers, body: JSON.stringify(args) })).json()
  }
  const add = (name: string) => {
    const params = { name, recipe: null, results: [], current: 0, size: 100, steps: [], outputs: {} }
    return call('execute', { command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
  }
  const { project } = (await call('session')) as { project: { dir: string } }
  return { kernel, add, file: () => readFile(join(project.dir, 'project.json'), 'utf8') }
}

it('saves what was done before a fault that ends the kernel, and takes nothing done after it', { timeout: 30_000 }, async () => {
  const { kernel, add, file } = await opened()
  expect(await add('灯塔')).toMatchObject({ ok: true })
  kernel.child.stdin.write('broken\n')
  await kernel.says(/ending, as nothing caught this: Error: broken/)
  await expect(add('海')).rejects.toThrow('fetch failed')
  expect(await kernel.exited).toBe(1)
  const saved = await file()
  expect([saved.includes('灯塔'), saved.includes('海')]).toEqual([true, false])
  expect(await readFile(join(dir, 'data', 'logs', 'kernel.log'), 'utf8')).toContain('Error: broken')
})

it.each(['before', 'after'])('saves what was done also when it is told to stop just %s the fault', { timeout: 30_000 }, async (when) => {
  const { kernel, add, file } = await opened()
  expect(await add('灯塔')).toMatchObject({ ok: true })
  if (when === 'before') kernel.child.kill('SIGTERM')
  kernel.child.stdin.write('broken\n')
  await kernel.says(/ending, as nothing caught this/)
  if (when === 'after') kernel.child.kill('SIGTERM')
  await kernel.exited
  expect(await file()).toContain('灯塔')
})

it('writes a fault that ends the gateway to its log first', { timeout: 30_000 }, async () => {
  const gateway = run('serve', '--root', dir, '--port', '0', ...CATALOG)
  // While the line that says where it is reached may still be on its way there.
  gateway.child.stdout.once('data', () => gateway.child.stdin.write('broken\n'))
  expect(await gateway.exited).toBe(1)
  expect(await readFile(join(dir, 'gateway.log'), 'utf8')).toMatch(/ending, as nothing caught this: Error: broken/)
})
