import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { recordInstall, Workspace } from './workspace'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-workspace-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('Workspace.prefs', () => {
  it('keeps preferences saved before a newer one existed', async () => {
    await writeFile(join(dir, 'prefs.json'), JSON.stringify({ preferences: { wheel: 'pan', sky: false } }))
    expect(await new Workspace(dir, join(dir, 'prefs.json')).prefs()).toEqual({ preferences: { wheel: 'pan', sky: false } })
  })

  it('ignores the main backend an older version saved, keeping where each model runs', async () => {
    await writeFile(join(dir, 'prefs.json'), JSON.stringify({ backend: 'moss', runsOn: { xl: 'comfyui' } }))
    expect(await new Workspace(dir, join(dir, 'prefs.json')).prefs()).toEqual({ runsOn: { xl: 'comfyui' } })
  })

  it.each([true, false])('reads a minimap saved as on or off (%s) as auto, keeping the other preferences', async (minimap) => {
    await writeFile(join(dir, 'prefs.json'), JSON.stringify({ preferences: { sky: false, minimap } }))
    expect((await new Workspace(dir, join(dir, 'prefs.json')).prefs()).preferences).toEqual({ sky: false, minimap: 'auto' })
  })

  it('keeps where the person had a small tool run, saved before its price was, and all beside it', async () => {
    const preferences = { sky: false, taskModels: { segment: { on: 'fal', model: 'cloud:fal:sam' } } }
    await writeFile(join(dir, 'prefs.json'), JSON.stringify({ preferences }))
    expect((await new Workspace(dir, join(dir, 'prefs.json')).prefs()).preferences).toEqual(preferences)
  })

  it('keeps the preferences saved beside the switch between the old canvas and the 2D one, which is gone', async () => {
    await writeFile(join(dir, 'prefs.json'), JSON.stringify({ preferences: { sky: true, canvas2d: true } }))
    expect((await new Workspace(dir, join(dir, 'prefs.json')).prefs()).preferences).toEqual({ sky: true })
  })

  it('moves the machine’s preferences, which older apps kept with the owner’s, to the machine’s', async () => {
    await writeFile(join(dir, 'prefs.json'), JSON.stringify({ preferences: { sky: false, remoteMachines: false, pluginsNoticed: true } }))
    const prefs = await new Workspace(dir, join(dir, 'prefs.json')).prefs()
    expect([prefs.preferences, prefs.machine]).toEqual([{ sky: false }, { remoteMachines: false, pluginsNoticed: true }])
  })

  it('gives network settings saved before the mirror settings existed the defaults: auto, nothing picked', async () => {
    await writeFile(join(dir, 'prefs.json'), JSON.stringify({ net: { proxy: '', bandwidth: 0, parallel: 3 } }))
    expect((await new Workspace(dir, join(dir, 'prefs.json')).prefs()).net).toEqual({
      proxy: '',
      bandwidth: 0,
      parallel: 3,
      mirrors: 'auto',
      picks: {},
    })
  })
})

describe('recordInstall', () => {
  it('remembers the ten app versions run last, each once', () => {
    let installs = Array.from({ length: 12 }, (_, n) => ({ version: `1.${n}.0`, format: 3, at: n })).reduce(recordInstall, [])
    installs = recordInstall(installs, { version: '1.5.0', format: 3, at: 99 })
    expect(installs.map((i) => i.version)).toEqual([
      '1.2.0',
      '1.3.0',
      '1.4.0',
      '1.6.0',
      '1.7.0',
      '1.8.0',
      '1.9.0',
      '1.10.0',
      '1.11.0',
      '1.5.0',
    ])
  })
})
