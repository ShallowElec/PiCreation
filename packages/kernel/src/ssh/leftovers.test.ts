import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { SshHome } from '../machines/ssh'
import { forward } from './command'

describe.skipIf(process.platform === 'win32')('an ssh that forwards for a kernel', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'leftovers-'))
    // One that is logged in, and stays until it is ended.
    await writeFile(join(dir, 'ssh'), '#!/bin/sh\nexec sleep 600\n')
    await chmod(join(dir, 'ssh'), 0o755)
    vi.stubEnv('PATH', `${dir}${delimiter}${process.env.PATH ?? ''}`)
  })
  afterEach(async () => {
    vi.unstubAllEnvs()
    await rm(dir, { recursive: true, force: true })
  })

  const kept = join('data', 'forwards')
  /** What a kernel on the data folder keeps of ssh, closed with the test. */
  function home() {
    const made = new SshHome(join(dir, 'data'), { get: async () => ({}), set: async () => undefined }, () => undefined)
    onTestFinished(() => made.close())
    return made
  }
  /** A tunnel of such a kernel's, with nothing in the folder but that it runs. */
  async function tunnel() {
    const connection = await home().connection('m-test000000', { host: 'box.example', port: 22, user: 'root' })
    const running = forward(connection, 4242, 8443)
    onTestFinished(() => running.kill())
    await vi.waitFor(async () => expect(await readdir(join(dir, kept))).toHaveLength(1))
    return running
  }

  it('is ended by the next kernel on its data folder when its own was killed', async () => {
    const left = await tunnel()
    home()
    expect(await left.exited).toMatchObject({ code: 128 })
    await vi.waitFor(async () => expect(await readdir(join(dir, kept))).toEqual([]))
  })

  it('is kept no longer once it ended', async () => {
    const running = await tunnel()
    running.kill()
    await vi.waitFor(async () => expect(await readdir(join(dir, kept))).toEqual([]))
  })

  it('is not mistaken for another process that has its pid by now', async () => {
    const other = spawn('sleep', ['600'])
    onTestFinished(() => void other.kill())
    await once(other, 'spawn')
    await mkdir(join(dir, kept), { recursive: true })
    await writeFile(join(dir, kept, String(other.pid)), 'the start of an ssh long gone')
    await home().authorizedKey()
    expect(await readdir(join(dir, kept))).toEqual([])
    expect(other.signalCode).toBeNull()
  })
})
