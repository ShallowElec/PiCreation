/** For the tests of Google Colab's tasks: a stand-in for the official CLI, which reaches nothing, and an image to send. */
import { readFile, writeFile } from 'node:fs/promises'
import type { ColabCommand, ColabCommandResult } from './cli'
import { colabSd15Recipe } from './recipe'

/** The start of a PNG that says it is `width` by `height`, which is all the adapter reads of one. */
export const png = (width = 512, height = 512) => {
  const image = new Uint8Array(24)
  image.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
  new DataView(image.buffer).setUint32(16, width)
  new DataView(image.buffer).setUint32(20, height)
  return image
}

/** The CLI, doing as a test tells it. */
export class Commands implements ColabCommand {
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
  /** What an action waits for before it does anything. */
  before: (action: string) => Promise<void> | undefined = () => undefined
  /** Called as an action ends. */
  after: (action: string) => void = () => undefined
  /** The base image of the last task, which comes back as its picture. */
  private image: Uint8Array = png()

  async run(_: string, args: readonly string[]): Promise<ColabCommandResult> {
    this.calls.push([...args])
    const action = args.find((arg) => ['version', 'new', 'upload', 'exec', 'download', 'stop', 'sessions'].includes(arg))!
    const session = args[args.indexOf('--session') + 1]!
    await this.before(action)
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
    if (action === 'upload' && args.at(-1)!.endsWith(`/${colabSd15Recipe.input}`)) this.image = await readFile(args.at(-2)!)
    if (action === 'exec') {
      const file = args[args.indexOf('--file') + 1]!
      this.scripts.push(await readFile(file, 'utf8'))
    }
    if (action === 'download') {
      await writeFile(args.at(-1)!, this.image)
      return { code: 0, stdout: '', stderr: '' }
    }
    if (action === 'sessions') return this.sessions
    if (action === 'stop' && !this.stop) return { code: 1, stdout: '', stderr: this.stopText }
    const session = args[args.indexOf('--session') + 1]!
    if (action === 'stop' && !this.held.has(session)) return { code: 1, stdout: '', stderr: `[colab] Session '${session}' not found.\n` }
    return { code: 0, stdout: '', stderr: '' }
  }
}
