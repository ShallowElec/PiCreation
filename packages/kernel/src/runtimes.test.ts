import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ffmpegAsset, thisMachine } from './runtimes'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-runtimes-'))
})
afterEach(async () => {
  // The program outlives the kill it ignores, so the test ends it.
  const pid = await readFile(join(dir, 'pid'), 'utf8').catch(() => null)
  if (pid) {
    try {
      process.kill(Number(pid), 'SIGKILL')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
  }
  await rm(dir, { recursive: true, force: true })
})

describe('thisMachine', () => {
  it('rejects on time when a program does not exit when killed', async () => {
    // Stands in for nvidia-smi stuck in the kernel on a hung driver, which no signal ends.
    const stuck =
      "process.on('SIGTERM', () => {}); require('fs').writeFileSync(process.env.PID_FILE, String(process.pid)); setInterval(() => {}, 1000)"
    const ran = thisMachine.run(process.execPath, ['-e', stuck], { env: { PID_FILE: join(dir, 'pid') }, timeout: 1_000, timedOut: 'late' })
    await expect(ran).rejects.toThrow('late')
  })

  it('tells what a program that fails wrote to its standard error', async () => {
    let said = ''
    const failing = "console.error('error: 404 Not Found'); process.exit(2)"
    expect(await thisMachine.run(process.execPath, ['-e', failing], { failed: (stderr) => (said = stderr) })).toBeNull()
    expect(said).toBe('error: 404 Not Found\n')
  })
})

it.each([
  ['amd64', 'x64'],
  ['arm64', 'arm64'],
])('the server image on %s takes the FFmpeg build the app downloads', async (docker, arch) => {
  const dockerfile = await readFile(new URL('../../../tools/server/Dockerfile', import.meta.url), 'utf8')
  const asset = ffmpegAsset('linux', arch)!
  const stage = new RegExp(`^FROM scratch AS ffmpeg-${docker}\\nADD --checksum=sha256:(\\S+) (\\S+) `, 'm').exec(dockerfile)
  expect(stage?.slice(1)).toEqual([asset.sha256, asset.url])
})

it('the FFmpeg the macOS app comes with is of the version the app downloads elsewhere', async () => {
  const script = await readFile(new URL('../../../apps/desktop/scripts/ffmpeg-mac.mjs', import.meta.url), 'utf8')
  expect(ffmpegAsset('linux', 'x64')!.name).toContain(`ffmpeg-n${/^const FFMPEG = '(.+)'$/m.exec(script)?.[1]}-`)
})
