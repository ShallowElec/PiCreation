import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { CrashMarker } from './crashMarker'

it('writes only the allowed recovery category after consent and stops observing on withdrawal', async () => {
  const marker = new CrashMarker()
  marker.directory = await mkdtemp(join(tmpdir(), 'recovery-'))
  const file = join(marker.directory, 'last_crash.json')
  const before = process.listenerCount('uncaughtExceptionMonitor')
  try {
    marker.record('renderer_gone')
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' })
    marker.enable(true)
    marker.enable(true)
    expect(process.listenerCount('uncaughtExceptionMonitor')).toBe(before + 1)
    marker.record('kernel_gone')
    marker.enable(false)
    marker.record('main_gone')
    expect(await readFile(file, 'utf8')).toBe(JSON.stringify({ kind: 'kernel_gone' }))
    expect(process.listenerCount('uncaughtExceptionMonitor')).toBe(before)
  } finally {
    marker.enable(false)
    await rm(marker.directory, { recursive: true, force: true })
  }
})

it('leaves a bounded marker without changing an uncaught child process failure', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'marker-'))
  try {
    const worker = new URL('./crashMarker.ts', import.meta.url).href
    const script = `import {CrashMarker} from ${JSON.stringify(worker)}
      const marker=new CrashMarker()
      marker.directory=process.argv[1]
      marker.enable(true)
      throw new Error('private-canary')`
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, directory], { encoding: 'utf8' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('private-canary')
    expect(await readFile(join(directory, 'last_crash.json'), 'utf8')).toBe('{"kind":"main_gone"}')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
