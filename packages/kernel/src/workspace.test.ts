import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Workspace } from './workspace'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-workspace-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('Workspace.prefs', () => {
  it('keeps preferences saved before a newer one existed', async () => {
    await writeFile(join(dir, 'prefs.json'), JSON.stringify({ preferences: { wheel: 'pan', sky: false }, backend: 'moss' }))
    expect(await new Workspace(dir, join(dir, 'prefs.json')).prefs()).toEqual({
      preferences: { wheel: 'pan', sky: false },
      backend: 'moss',
    })
  })
})
